import { readFile } from 'node:fs/promises'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { answerChecker } from '../src/answer-check.ts'
import { verdict } from '../src/audit.ts'
import { branchRule, evaluate, type Rule } from '../src/branches.ts'
import { branchEvidence, tableFacts } from '../src/semantics.ts'
import { PlanBudget } from '../src/plan-budget.ts'
import { PLANNER_CONFIG_SCHEMA, type PlannerConfig } from '../src/planner.ts'
import type { DagTraceFile } from '../src/dag.ts'
import { input, setup } from './dag-fixture.ts'
import { maxTokensResponse, textResponse, toolCallResponse } from './mock-adapter.ts'

const cfg = (extra: object = {}) => PLANNER_CONFIG_SCHEMA.parse({ tracePath: 'unused', ...extra })
const select = '先只读 switch.json，根据 key 字段选择：若为 sky，补查 blue.txt；若为 sun，补查 red.txt。'
  + '输出 key、label 字符串、差值 balance（all 减 lost）。输出 JSON 对象。'
const material = { 'red.txt': 'PRIVATE', 'switch.json': '{"key":"sky"}', 'blue.txt': 'label=Night all=91 lost=6' }
const correct = '{"key":"sky","label":"Night","balance":85}'
const approve = textResponse('{"passed":true,"issues":[]}')
const reject = (quote: string) => textResponse(JSON.stringify({ passed: false,
  issues: [{ source: 'F1', quote, kind: 'conflict', detail: 'wrong period' }] }))
async function fixture(
  script: Parameters<typeof setup>[1], request: string, data: Record<string, string>, options: Partial<PlannerConfig> = {},
) {
  const f = await setup(undefined, script, undefined, {}, { files: Object.keys(data), inputBytes: 300, ...options })
  const reads: string[] = []
  f.ctx.tools.register(defineContentToolFixture({
    name: 'read', description: 'approved input', parameters: { file_path: { type: 'string', required: true } },
    async execute(args) {
      reads.push(args.file_path)
      return [{ type: 'text', text: data[args.file_path] ?? '' }]
    },
  }))
  f.agent.followup(input(request))
  await f.agent.whenIdle()
  return { ...f, reads, trace: async () => JSON.parse(await readFile(f.tracePath, 'utf8')) as DagTraceFile }
}

describe('branch admission and delivery', () => {
  it('reroutes before reasoning and fixes a semantically wrong but well-typed result', async () => {
    const f = await fixture([textResponse(correct.replace('85', '81')), textResponse(correct)], select, material)
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual(['switch.json','blue.txt'])
    const trace = await f.trace()
    expect(trace.planning?.branch).toMatchObject({ status: 'complete', selected: 'F3', verified: true })
    expect(trace.planning?.validation?.attempts[0]?.issues).toContain('semantic:balance')
    expect(trace.graph?.find(n => n.id === 'answer')?.dependsOn).toEqual(['F3'])
    expect(trace.graph?.find(n => n.id === 'F3')?.dependsOn).toEqual(['F2'])
    expect(f.adapter.requests).toHaveLength(2)
    expect(f.adapter.requests.every(r => !r.tools)).toBe(true)
    expect(JSON.stringify(f.adapter.requests)).not.toContain('PRIVATE')
    const delivered = f.agent.session.deriveMessages().filter(m => m.role === 'assistant').map(m => m.content)
    expect(delivered).toEqual([[{ type:'text',text:correct }]])
  })
  it('preview uses neither the model nor any file, even with an explicit direct route', async () => {
    const f = await fixture([], select, material, { strategy: 'direct', mode: 'preview' })
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual([])
    expect(f.adapter.requests).toHaveLength(0)
    expect((await f.trace()).planning?.branch?.status).toBe('pending')
  })
  it.each(['{}', '{"key":"ocean"}', '{"key":"sky","key":"sun"}', '{"key":"sky"', 'null'])(
    'fails closed on an ambiguous or invalid selector %s', async (text) => {
      const f = await fixture([], select, { ...material, 'switch.json': text })
      expect(f.errors[0]).toContain('cannot establish branch')
      expect(f.reads).toEqual(['switch.json'])
      expect(f.agent.session.deriveMessages()).toHaveLength(1)
    })
  it.each([{ maxNodes: 2 }, { maxSpawnDepth: 0 }, { maxSpawnedCalls: 0 }])(
    'does not bypass expansion limits %o', async (opts) => {
      const f = await fixture([], select, material, opts)
      expect(f.errors[0]).toContain('spawn budget')
      expect(f.reads).toEqual(['switch.json'])
    })
  it('rejects forbidden initial reads planned without deferredInputs', async () => {
    const proposal = { nodes: [{ id: 'x', name: 'x', prompt: 'x', dependsOn: ['F2','F1'] }], outputNode: 'x' }
    const f = await fixture([textResponse(JSON.stringify(proposal))], select, material, { strategy: 'dag' })
    expect(f.errors[0]).toContain('unsafe initial conditional read set')
    expect(f.reads).toHaveLength(0)
  })
  it('does not admit an explicitly prohibited file via a model expansion', async () => {
    const proposal = { nodes: [{ id: 'x', name: 'x', prompt: 'x', dependsOn: ['F1'] }], outputNode: 'x' }
    const ask = toolCallResponse('ask','ooo_expand',{ name: 'check', prompt: 'check', inputs: ['F2'] })
    const f = await fixture([textResponse(JSON.stringify(proposal)), ask], '禁止打开 b.txt。只读 a.txt。',
      { 'a.txt': 'ok', 'b.txt': 'private' })
    expect(f.errors[0]).toContain('forbidden')
    expect(f.reads).toEqual(['a.txt'])
  })
  it('requires matching and exclusive evidence even if the result looks plausible', () => {
    const policy = branchRule(cfg({ files: Object.keys(material) }), select)
    if (!policy) throw new Error('missing rule')
    const evidence = new Map([['F2',material['switch.json']]])
    policy.record.selected = 'F3'
    expect(() => branchEvidence(policy, evidence)).toThrow(/incomplete/)
    evidence.set('F1','unrelated')
    evidence.set('F3',material['blue.txt'])
    expect(() => branchEvidence(policy, evidence)).toThrow(/inconsistent/)
    expect(() => branchRule(cfg({ files: ['switch.json','blue.txt'] }), select)).toThrow(/unapproved/)
  })
  it('supports explicit numeric policies and leaves equality on the correct side', async () => {
    const branch: Rule = { kind: 'number', field: 'amount', selector: 'F1', target: 'F2', threshold: 15, op: 'gt' }
    for (const [amount, count] of [[15,1],[16,2]] as const) {
      const f = await fixture([textResponse('ok')], 'apply rule', { 'a.json': JSON.stringify({ amount }), 'b.txt':'ok' },
        { branch, maxRequests: 1 })
      expect(f.errors).toEqual([])
      expect(f.reads).toHaveLength(count)
      expect((await f.trace()).planning?.branch?.verified).toBe(true)
    }
    expect(() => evaluate(branch, '{"amount":"16"}')).toThrow()
    expect(() => branchRule(cfg({ files: ['a','b'], branch: { ...branch, target: 'F3' } }), 'apply')).toThrow()
  })
  it.each([14, 15, 16])('infers a spaced numeric threshold and verifies its null branch at %i', async (amount) => {
    const ask = '先只读 x.json。仅当 price 大于 15 时，才读取 y.txt。输出 JSON 对象，字段为 price（整数）、flag（未触发则用 null）。'
    const data = { 'x.json': JSON.stringify({ price: amount }), 'y.txt':'flag=yes' }
    const f = await fixture([textResponse(JSON.stringify({ price: amount, flag: amount > 15 ? 'yes' : null }))], ask, data)
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual(amount > 15 ? ['x.json','y.txt'] : ['x.json'])
    expect((await f.trace()).planning?.branch).toMatchObject({ kind:'number', verified:true })
    expect((await f.trace()).planning?.validation?.checks).toContain('semantic')
  })
  it('uses nearest rank rather than maximum and rejects malformed samples', () => {
    const rule: Rule = { kind: 'percentile', percentile: 75, threshold: 20, op: 'gt', selector: 'F1', target: 'F2' }
    expect(evaluate(rule, 'ms\n21\n20\n18\n19')).toEqual({ value: 20, count: 4, selected: undefined })
    expect(evaluate({ ...rule, op: 'gte' }, 'ms\n21\n20\n18\n19').selected).toBe('F2')
    expect(() => evaluate(rule, 'ms\n20\nerr')).toThrow()
    expect(() => evaluate(rule, '<path>x</path>\n<content>\n1: 20\n\n(Showing lines 1-1 of 3.)\n</content>')).toThrow()
  })
})

describe('semantic checks and review', () => {
  it.each([
    ['sum',5,2,3], ['difference',-1,2,3], ['product',6,2,3], ['ratio',1.5,3,2],
  ] as const)('checks %s with local pointers and no answer key', (op, value, a, b) => {
    const c = answerChecker(cfg({ contract: { relations: [{ op, output:'/out',inputs:['/items/0','/items/1'] }] } }), 'return JSON')
    const inspect = (out: unknown, items: unknown[] = [a,b]) => c.check('draft', JSON.stringify({ out, items }), new Map()).issues
    expect(inspect(value)).toEqual([])
    expect(inspect(value + 1)).toEqual(['relation:0:' + op])
    expect(inspect(String(value))).toHaveLength(1)
    expect(inspect(value, [a])).toHaveLength(1)
    if (op === 'ratio') expect(inspect(0, [1,0])).toHaveLength(1)
  })
  it('recomputes filtered sums and ignores unsupported input shapes', () => {
    const ask = '分别核算 ok 状态下每行 fee 乘 qty 之和，较高一方名称 top'
    const files = ['one.csv','two.csv']
    const data = new Map([['F1','status,fee,qty\nok,11,2\nvoid,700,5'],['F2','qty,status,fee\n3,ok,6']])
    expect(tableFacts(ask, files, data).map(x => x.value)).toEqual([22,18,40,'one'])
    data.set('F2','status,fee,qty\nok,abc,8')
    expect(tableFacts(ask, files, data)).toEqual([])
  })
  it('checks recomputed differences and differing source labels in prose', () => {
    const c = answerChecker(cfg({ files:['a.csv','b.csv'] }), '列出 Quiz B 的两列原值和百分点差，指出不同指标名。')
    const data = new Map([['F1','"Quiz B (EM)","13.1"'],['F2','"Quiz B (Exact)","13.1","25.8"']])
    expect(c.check('a','Quiz B 13.1 → 25.8，差13.7个百分点。EM、Exact。', data).issues).toEqual(['metric:0'])
    expect(c.check('d','Quiz B 13.1 → 25.8，差12.7个百分点，并非百分点。EM、Exact。', data).issues).toEqual(['metric:0'])
    expect(c.check('e','Quiz B 13.1 → 25.8，差12.7个百分点，并非12.7%。EM、Exact。', data).issues).toEqual([])
    expect(c.check('c','Quiz B 13.1；25.8，差12.7个百分点。EM、Exact。', data).issues).toEqual([])
    expect(c.check('b','Quiz B 13.1 → 25.8，差12.7个百分点。EM、Exact。', data).issues).toEqual([])
  })
  it('checks ordered arrays against new table names, metrics and columns', () => {
    const task = '输出两项，Paper Y、Paper X 的 B 减 A 百分点差数组 gains（保留一位小数），两表中 Paper Y 的指标标签数组 units（依次 old、new）。输出 JSON 对象。'
    const c = answerChecker(cfg({ files:['new.csv','old.csv'] }),task)
    const docs = new Map([['F1','Metric,Model A,Model B\nPaper X (ok),80.2,75.3\nPaper Y (acc),12,49.8'],
      ['F2','Metric,Model A\nPaper Y (EM),12']])
    expect(c.check('a','{"gains":[37.8,-4.9],"units":["EM","acc"]}', docs).issues).toEqual([])
    expect(c.check('b','{"gains":[-4.9,37.8],"units":["acc","EM"]}', docs).issues).toEqual(['semantic:gains','semantic:units'])
  })
  it('recognizes the project entry point being put in the package test directory', () => {
    const c = answerChecker(cfg({ files:['notes.md'] }), '仓库根目录的准备命令及 fork 测试命令')
    const cmd = 'pnpm exec vitest run --config unit.ts'
    const data = new Map([['F1','在根目录运行 \x60./app setup\x60\n在宿主中执行，进入 \x60.svc/test\x60 后运行\n' + cmd]])
    expect(c.check('a','在 .svc/test 执行 ./app setup，' + cmd, data).issues).toContain('directory:conflict')
    expect(c.check('b','在根目录执行 ./app setup。在 .svc/test 执行 ' + cmd, data).issues).toEqual([])
  })
  it('distinguishes a spawned child from a static slow tool and checks intersection and baseline delta', () => {
    const rule: Rule = { kind:'spawn-duration', threshold: 80, op:'gt', selector:'F1', target:'F2' }
    const opts = cfg({ files:['t.json','w.md'], branch:rule })
    const question = '总耗时 duration 取 makespanMs。输出 duration、是否满足 found、触发工具名 name、该工具与 static 重叠毫秒 both、默认侧与本次耗时差毫秒 gap。输出 JSON 对象。'
    const policy = branchRule(opts,question)
    if (!policy) throw new Error('missing policy')
    const c = answerChecker(opts,question,policy)
    const trace = { makespanMs: 360, spawned: ['r -> spawned'], traces: [
      { id:'static', kind:'tool', startedAt:0, settledAt:190 },
      { id:'r', kind:'reason', startedAt:0, settledAt:90 },
      { id:'spawned', kind:'tool', startedAt:110, settledAt:300 },
    ] }
    policy.record.selected = 'F2'
    const data = new Map([['F1',JSON.stringify(trace)],['F2','默认侧的 0.51 秒']])
    const good = { duration:360, found:true, name:'spawned', both:80, gap:150 }
    expect(c.check('a', JSON.stringify(good), data).issues).toEqual([])
    expect(c.check('b', JSON.stringify({ ...good, gap:160, name:'static' }), data).issues).toEqual(['semantic:name','semantic:gap'])
    expect(evaluate(rule, JSON.stringify({ ...trace, spawned:[] })).selected).toBeUndefined()
    expect(() => evaluate(rule, JSON.stringify({ ...trace, spawned:['broken'] }))).toThrow()
  })
  it('requires a grounded finding, edits once, and audits the revised draft without tools', async () => {
    const f = await fixture([textResponse('wrong draft'),reject('current'),textResponse('correction'),approve],
      'Give me a summary', { 'doc.md':'current rules' }, { strategy:'direct', semantic:'model', maxRequests:4 })
    expect(f.errors).toEqual([])
    const trace = await f.trace()
    expect(trace.planning?.validation?.audit).toBe('passed')
    expect(trace.planning?.validation?.attempts[0]?.issues).toEqual(['audit:conflict:F1'])
    expect(trace.budget?.attempts.map(a => a.stage)).toEqual(['reason','audit','reason','audit'])
    expect(f.reads).toHaveLength(1)
    expect(f.adapter.requests.every(r => !r.tools)).toBe(true)
    expect(JSON.stringify(f.agent.session.deriveMessages())).not.toContain('wrong draft')
    expect(JSON.stringify(trace.planning)).not.toContain('wrong period')
  })
  it('does not accept invented citations, inconsistent verdicts, or a tool call from review', async () => {
    expect(() => verdict('{"passed":false,"issues":[]}', 'test', new Map())).toThrow()
    for (const response of [reject('imaginary evidence'), toolCallResponse('call','read',{}),textResponse('maybe')]) {
      const f = await fixture([textResponse('draft'),response], 'summarize', { 'doc.md':'current' },
        { strategy:'direct',semantic:'model' })
      expect(f.errors[0]).toContain('audit')
      expect(f.agent.session.deriveMessages()).toHaveLength(1)
      expect(f.reads).toEqual(['doc.md'])
    }
  })
  it('never accepts a revision when the required second audit does not fit', async () => {
    const f = await fixture([textResponse('draft'),reject('current')], 'report', { 'a.md':'current' },
      { strategy:'direct', semantic:'model', maxRequests:3 })
    expect(f.adapter.requests).toHaveLength(2)
    expect(f.errors[0]).toContain('audit:conflict')
    expect(f.agent.session.deriveMessages()).toHaveLength(1)
  })
})

describe('runtime budget reallocation', () => {
  const plan = textResponse(JSON.stringify({ outputNode:'answer',nodes:[
    { id:'calc', name:'first', prompt:'compute', dependsOn:['F1'] },
    { id:'answer', name:'last', prompt:'respond', dependsOn:['calc'] },
  ] }))
  it('borrows only from unreserved headroom, recomputes from receipts and preserves the audit slot', () => {
    const b = new PlanBudget(cfg({ maxOutputTokens:8000, maxTokens:16000 }), 'low')
    const first = b.allowance('reason',2)
    expect(first.maxTokens).toBeGreaterThan(2666)
    expect(first.maxTokens).toBeLessThan(6000)
    b.begin('first',first).receipt({ inputTokens:20, outputTokens:150 })
    const second = b.allowance('reason',1)
    expect(second.maxTokens).toBeGreaterThan(first.maxTokens)
    b.begin('second',second).receipt({ inputTokens:20,outputTokens:400 })
    expect(b.allowance('reason',1,true).maxTokens).toBe(7450 - 768)
  })
  it('conserves a small intermediate allocation without lowering effort for delivery', () => {
    const b = new PlanBudget(cfg({ maxOutputTokens:1200 }), 'low')
    expect(b.allowance('reason',1).effort).toBe('off')
    expect(b.allowance('reason',0).effort).toBe('low')
  })
  it('replaces a charged empty response with a fresh, rechecked answer and no second read', async () => {
    const f = await fixture([textResponse(' '), textResponse(correct), approve], select, material,
      { semantic:'model', maxRequests:3 })
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual(['switch.json','blue.txt'])
    expect((await f.trace()).budget?.attempts.map(a => a.stage)).toEqual(['reason','retry','audit'])
    expect(JSON.stringify(f.agent.session.deriveMessages())).toContain('Night')
  })
  it.each([{ maxRequests:1 },{ maxRepairs:0 }])('rejects an empty response without retry allowance %o', async (opts) => {
    const f = await fixture([textResponse(' ')],select,material,opts)
    expect(f.errors[0]).toContain('empty model response')
    expect(f.adapter.requests).toHaveLength(1)
    expect(f.agent.session.deriveMessages()).toHaveLength(1)
  })
  it('retries a charged truncated worker once, with no draft, extra tools or duplicate file read', async () => {
    const f = await fixture([plan,maxTokensResponse('partial draft'),textResponse('worker result'),textResponse('final')],
      'split work', { 'doc.md':'evidence' }, { strategy:'dag',maxRequests:4 })
    expect(f.errors).toEqual([])
    expect(f.reads).toHaveLength(1)
    const trace = await f.trace()
    expect(trace.budget?.attempts.map(a => a.stage)).toEqual(['plan','reason','retry','reason'])
    expect(trace.budget?.usage).toMatchObject({ requests:4, reported:4 })
    expect(trace.budget?.attempts[2]?.effort).toBe('off')
    expect(f.adapter.requests[2]?.tools).toBeUndefined()
    expect(JSON.stringify(f.adapter.requests.slice(2))).not.toContain('partial draft')
    expect(JSON.stringify(trace.results)).not.toContain('partial draft')
  })
  it.each([{ maxRequests:3 }, { maxRepairs:0 }])('does not steal the final slot or bypass a disabled retry %o', async (opts) => {
    const f = await fixture([plan,maxTokensResponse('partial')], 'split work', { 'doc.md':'evidence' }, { strategy:'dag',...opts })
    expect(f.errors[0]).toContain('max-tokens')
    expect(f.adapter.requests).toHaveLength(2)
    expect(f.agent.session.deriveMessages()).toHaveLength(1)
  })
})

describe('independent file reductions', () => {
  const ask = '并行独立核算 a.csv、b.csv，再合并'
  const files = { 'a.csv':'first-only', 'b.csv':'second-only' }
  const proposal = (inputs: string[]) => textResponse(JSON.stringify({
    outputNode:'combine',nodes:[
      { id:'a', name:'a', prompt:'first', dependsOn: inputs },
      { id:'b', name:'b', prompt:'second', dependsOn:['F2'] },
      { id:'combine', name:'merge', prompt:'merge', dependsOn:['a','b'] },
    ],
  }))
  it('prevents sibling access before the merge and keeps the full answer evidence', async () => {
    const f = await fixture([proposal(['F1']),textResponse('one'),textResponse('two'),textResponse('both')],ask,files)
    expect(f.errors).toEqual([])
    expect((await f.trace()).planning?.isolatedWorkers).toEqual(['a','b'])
    expect(f.adapter.requests.slice(1).every(r => !r.tools)).toBe(true)
    expect(JSON.stringify(f.adapter.requests[1])).not.toContain('second-only')
    expect(JSON.stringify(f.adapter.requests[2])).not.toContain('first-only')
    expect(JSON.stringify(f.adapter.requests[3])).toContain('second-only')
    expect(JSON.stringify(f.adapter.requests[3])).toContain('first-only')
  })
  it('rejects a planned crossover before reading either file', async () => {
    const f = await fixture([proposal(['F1','F2'])],ask,files)
    expect(f.errors[0]).toContain('independent file branches')
    expect(f.reads).toEqual([])
  })
  it('rejects an unsolicited cross-check even if the model invents the tool call', async () => {
    const call = toolCallResponse('bad','ooo_expand',{ name:'other', prompt:'use the other branch', inputs:['F2'] })
    const f = await fixture([proposal(['F1']),call],ask,files)
    expect(f.errors[0]).toContain('expansion is unavailable')
    expect(f.agent.session.deriveMessages()).toHaveLength(1)
  })
})

describe('blind evidence review', () => {
  const ref = textResponse('[{"source":"F1","quote":"current rules"}]')
  const data = { 'doc.md':'current rules' }
  const opts = { strategy:'direct',semantic:'independent',maxRequests:5 } as const
  it('anchors a reference without a draft, keeps it private and reuses it for a second review', async () => {
    const f = await fixture([textResponse('DRAFT_WRONG'), ref, reject('current'), textResponse('fixed'), approve],
      'summarize', data, opts)
    expect(f.errors).toEqual([])
    const trace = await f.trace()
    expect(trace.planning?.validation).toMatchObject({ audit:'passed', reference:{ count:1,sources:['F1'] } })
    expect(trace.budget?.attempts.map(a => a.stage)).toEqual(['reason','reference','audit','reason','audit'])
    expect(f.adapter.requests.every(r => !r.tools)).toBe(true)
    const request = JSON.stringify(f.adapter.requests[1])
    expect(request).toContain('current rules')
    expect(request).not.toContain('DRAFT_WRONG')
    expect(JSON.stringify(f.adapter.requests[2])).toContain('DRAFT_WRONG')
    expect(JSON.stringify(f.adapter.requests[4])).toContain('reference')
    expect(JSON.stringify([trace.planning, trace.budget, trace.graph])).not.toContain('current rules')
    expect(Object.keys(trace.results ?? {})).toEqual(expect.arrayContaining(['F1','answer']))
    expect(Object.keys(trace.results ?? {}).some(k => k.endsWith('-reference'))).toBe(false)
    expect(JSON.stringify(f.agent.session.deriveMessages())).not.toContain('DRAFT_WRONG')
  })
  it('recognizes an explicit natural request and reserves both checks', async () => {
    const f = await fixture([textResponse('ok'),ref,approve], '阅读文件，独立事实验证', data,
      { semantic:'auto',maxRequests:3 })
    expect(f.errors).toEqual([])
    expect((await f.trace()).budget?.attempts.map(a => a.stage)).toEqual(['reason','reference','audit'])
  })
  it('runs neither tools nor models when evidence or review slots are unavailable', async () => {
    for (const rows of [data,{}]) {
      const f = await fixture([], 'review', rows, { ...opts,maxRequests:2 })
      expect(f.errors[0]).toMatch(/evidence|review/)
      expect(f.adapter.requests).toHaveLength(0)
      expect(f.reads).toHaveLength(0)
    }
  })
  it('a preview does not extract any reference', async () => {
    const f = await fixture([], 'review', data, { ...opts,mode:'preview' })
    expect(f.errors).toEqual([])
    expect(f.reads).toHaveLength(0)
    expect(f.adapter.requests).toHaveLength(0)
    expect((await f.trace()).planning?.validation?.audit).toBe('pending')
  })
  it.each(['[]','bad','[{"source":"F1","quote":"fiction"}]','[{"source":"F2","quote":"current rules"}]'])(
    'rejects a malformed or ungrounded reference %s', async (text) => {
      const f = await fixture([textResponse('draft'),textResponse(text)],'review',data,opts)
      expect(f.errors[0]).toContain('ungrounded reference')
      expect(f.agent.session.deriveMessages()).toHaveLength(1)
    })
  it('requires every source including a second input, even on a plausible result', async () => {
    const f = await fixture([textResponse('ok'),ref], 'review', { ...data,'b.txt':'other evidence' }, opts)
    expect(f.errors[0]).toContain('ungrounded reference')
    expect(f.adapter.requests).toHaveLength(2)
  })
  it('fails closed on clipped text', async () => {
    const f = await fixture([textResponse('ok')], 'review', { 'a':'facts\n[...truncated...]\nend' }, opts)
    expect(f.errors[0]).toContain('incomplete reference evidence')
  })
  it('checks a type-correct wrong value and re-extracts from the original source after editing', async () => {
    const f = await fixture([textResponse('{"total":12}'),textResponse('{"total":13}')],
      '使用全部文件，输出 JSON 对象。映射 total=F1#/price。', { 'a.json':'{"price":13}' })
    expect(f.errors).toEqual([])
    const v = (await f.trace()).planning?.validation
    expect(v?.attempts[0]?.issues).toEqual(['fact:F1:/total'])
    expect(v?.facts).toEqual([{ source:'F1',path:'/total',status:'matched' }])
    expect(v?.passed).toBe(true)
  })
})
