import { readFile } from 'node:fs/promises'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { chooseStrategy, compilePlan, lengthConstraint, workerEffort, PLANNER_CONFIG_SCHEMA, type PlannerConfig } from '../src/planner.ts'
import { input, setup } from './dag-fixture.ts'
import { maxTokensResponse, textResponse, toolCallResponse } from './mock-adapter.ts'
import type { DagTraceFile } from '../src/dag.ts'

const files = ['north.txt', 'south.txt']
const config = PLANNER_CONFIG_SCHEMA.parse({ files, tracePath: 'trace.json' })
const task = (id: string, ...dependsOn: string[]) => ({ id, name: id, prompt: 'perform ' + id, dependsOn })
const plan = (...nodes: ReturnType<typeof task>[]) => JSON.stringify({ nodes, outputNode: 'answer' })
const two = plan(task('north', 'F1'), task('answer', 'north'))
const ask = (inputs: string[]) => toolCallResponse('follow', 'ooo_expand', { name: 'verify', prompt: 'cross-check', inputs })

async function setupPlan(script: Parameters<typeof setup>[1], options: Partial<PlannerConfig> = {}, register = true) {
  const f = await setup(undefined, script, 256, {}, { files, ...options })
  const reads: string[] = []
  if (register) {
    f.agent.ctx.tools.register(defineContentToolFixture({
      name: 'read', description: 'read a fixture file',
      parameters: { file_path: { type: 'string', required: true } },
      async execute(args) {
        const file = args.file_path
        reads.push(file)
        return [{ type: 'text', text: 'evidence from ' + file }]
      },
    }))
  }
  const trace = async () => JSON.parse(await readFile(f.tracePath, 'utf8')) as DagTraceFile
  return { ...f, reads, trace }
}

describe('untrusted plan compiler', () => {
  it('binds file references once and accepts out-of-order tasks', () => {
    const json = plan(task('answer', 'a', 'b'), task('a', 'F1'), task('b', 'F1'))
    const dag = compilePlan('```json\n' + json + '\n```', config)
    expect(dag.nodes.map(node => node.id)).toEqual(['F1', 'answer', 'a', 'b'])
    expect(dag.nodes[0]).toMatchObject({ tool: 'read', arguments: { file_path: 'north.txt' }, effect: 'pure' })
    expect(dag.nodes[1]).toMatchObject({ kind: 'reason', useInput: true, spawnTools: [] })
  })
  it.each([
    ['invalid JSON', 'not json'],
    ['prefixed prose', 'Plan: ' + two],
    ['duplicate task', plan(task('answer'), task('answer'))],
    ['cycle', plan(task('a', 'b'), task('b', 'a'), task('answer', 'a'))],
    ['unreachable work', plan(task('unneeded', 'F1'), task('answer'))],
    ['unknown reference', plan(task('answer', 'bad'))],
    ['duplicate reference', plan(task('answer', 'F1', 'F1'))],
    ['reserved ID', plan(task('F1'), task('answer', 'F1'))],
    ['invented input', plan(task('answer', 'F3'))],
    ['no output task', plan(task('a'))],
    ['non-terminal output', plan(task('answer'), task('next', 'answer'))],
    ['malicious tool', JSON.stringify({ outputNode: 'answer', nodes: [{ ...task('answer'), tool: 'bash' }] })],
    ['permission injection', JSON.stringify({ outputNode: 'answer', nodes: [{ ...task('answer'), spawnTools: ['read'] }] })],
    ['destination injection', JSON.stringify({ outputNode: 'answer', nodes: [task('answer')], tracePath: 'elsewhere' })],
  ])('rejects %s', (_name, json) => {
    expect(() => compilePlan(json, config)).toThrow()
  })
  it.each(['../private', '/tmp/escape', '.git/config', 'src/.env.local', 'key.pem', 'a\\b', '.ooo/host/a'])(
    'rejects unsafe configured path %s', (file) => {
      expect(() => PLANNER_CONFIG_SCHEMA.parse({ ...config, files: [file] })).toThrow()
    })
  it('never schedules an input explicitly marked as conditional in the initial graph', () => {
    const proposal = { outputNode: 'answer', nodes: [task('answer', 'F1')], deferredInputs: ['F2'] }
    const dag = compilePlan(JSON.stringify(proposal), config)
    expect(dag.nodes.map(n => n.id)).toEqual(['F1', 'answer'])
    expect(dag.deferredInputs).toEqual(['F2'])
    expect(() => compilePlan(JSON.stringify({ ...proposal, deferredInputs: ['F1'] }), config)).toThrow(/conditional/)
    expect(() => compilePlan(JSON.stringify({ ...proposal, deferredInputs: ['F3'] }), config)).toThrow(/unapproved/)
  })
  it('counts reads against the total and reserves the planning request', () => {
    expect(() => compilePlan(two, { ...config, maxNodes: 2 })).toThrow(/node budget/)
    expect(() => compilePlan(two, { ...config, maxRequests: 2 })).toThrow(/request budget/)
  })
})

describe('Agent first-turn planner', () => {
  it('previews with a single tool-free request and no reads', async () => {
    const f = await setupPlan([textResponse(two)], { mode: 'preview' })
    await f.run()
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual([])
    expect(f.adapter.requests).toHaveLength(1)
    const request = f.adapter.requests[0]!
    expect(request.tools).toBeUndefined()
    expect(request.system).toContain('north.txt')
    expect(JSON.stringify(request.messages)).toContain('trigger')
    expect(f.agent.session.deriveMessages().map(m => m.role)).toEqual(['user', 'assistant'])
    expect((await f.trace()).planning?.outputNode).toBe('answer')
  })

  it('executes the model proposal, publishes only the answer and does not replan on followup', async () => {
    const f = await setupPlan([
      textResponse(plan(task('north', 'F1'), task('south', 'F2'), task('answer', 'north', 'south'))),
      textResponse('north value'), textResponse('south value'), textResponse('sum'), textResponse('second answer'),
    ])
    await f.run()
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual(files)
    const req = f.adapter.requests
    expect(req).toHaveLength(4)
    for (const r of req) {
      expect(r.maxTokens).toBe(256)
      expect(r.sessionId).toBe(f.agent.session.id)
      expect(JSON.stringify(r.messages)).toContain('trigger')
    }
    expect(JSON.stringify(req[1]?.messages)).toContain('evidence from north.txt')
    expect(JSON.stringify(req[1]?.messages)).not.toContain('evidence from south.txt')
    expect(JSON.stringify(req[2]?.messages)).not.toContain('north value')
    expect(JSON.stringify(req[3]?.messages)).toContain('south value')
    expect((await f.trace()).planning?.usage?.inputTokens).toBe(10)
    f.agent.followup(input('followup'))
    await f.agent.whenIdle()
    expect(req).toHaveLength(5)
    expect(JSON.stringify(req[4]?.messages)).toContain('sum')
    expect(JSON.stringify(req[4]?.messages)).not.toContain('evidence from')
    expect(f.errors).toEqual([])
  })

  it('discovers an extra file and reroutes pending consumers after the new check', async () => {
    const f = await setupPlan([
      textResponse(two), ask(['F1', 'F2']), textResponse('checked'), textResponse('revised'), textResponse('final answer'),
    ], { maxNodes: 6, maxRequests: 5 })
    await f.run()
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual(files)
    const req = f.adapter.requests
    expect(req[1]?.tools?.map(t => t.name)).toEqual(['ooo_expand'])
    expect(req[2]?.tools).toBeUndefined()
    expect(JSON.stringify(req[2]?.messages)).toContain('evidence from south.txt')
    expect(req[3]?.tools).toBeUndefined()
    expect(JSON.stringify(req[3]?.messages)).toContain('cross-check')
    expect(JSON.stringify(req[3]?.messages)).toContain('perform north')
    expect(JSON.stringify(req[4]?.messages)).toContain('revised')
    const trace = await f.trace()
    expect(trace.graph?.find(n => n.id === 'answer')?.dependsOn).toEqual(['north-cont'])
    expect(trace.planning?.nodes.find(n => n.id === 'answer')?.dependsOn).toEqual(['north'])
    expect(trace.traces.map(t => t.id)).toEqual(['F1', 'north', 'F2', 'north-check-0', 'north-cont', 'answer'])
    expect(JSON.stringify(f.agent.session.deriveMessages())).toContain('final answer')
  })

  it('returns the last continuation when the output itself expands', async () => {
    const f = await setupPlan([textResponse(plan(task('answer'))), ask([]), textResponse('check'), textResponse('corrected')])
    await f.run()
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual([])
    const history = f.agent.session.deriveMessages()
    expect(history.map(m => m.role)).toEqual(['user', 'assistant'])
    expect(JSON.stringify(history)).toContain('corrected')
    expect(JSON.stringify(history)).not.toContain('check')
  })

  it('refuses hidden tools and any invalid graph before reading a single file', async () => {
    const f = await setupPlan([textResponse(two)], {}, false)
    await f.run()
    expect(f.errors[0]).toContain('visible read tool')
    expect(f.adapter.requests).toHaveLength(1)
    const invalid = await setupPlan([textResponse(plan(task('answer', 'F1', 'typo')))], { maxRepairs: 0 })
    await invalid.run()
    expect(invalid.reads).toEqual([])
    expect(invalid.errors[0]).toContain('unknown DAG dependency')
  })

  it('never executes planner tool calls, even for a visible tool', async () => {
    const f = await setupPlan([toolCallResponse('call', 'read', { file_path: 'north.txt' })])
    await f.run()
    expect(f.reads).toEqual([])
    expect(f.errors[0]).toContain('planner cannot invoke tools')
  })

  it.each([
    { response: toolCallResponse('bad', 'read', { file_path: 'north.txt' }), error: 'unapproved planner tool' },
    { response: ask(['F3']), error: 'unapproved planner input' },
    { response: ask(['answer']), error: 'unapproved planner input' },
    { response: ask(['F2']), error: 'node budget', options: { maxNodes: 3 } },
    { response: ask([]), error: 'unavailable', options: { maxRequests: 3 } },
    { response: ask([]), error: 'spawn budget', options: { maxSpawnedCalls: 0 } },
  ])('denies invalid runtime expansions ($error)', async ({ response, error, options }) => {
    const f = await setupPlan([textResponse(plan(task('answer'))), response], options)
    await f.run()
    expect(f.errors[0]).toContain(error)
    expect(f.reads).toEqual([])
    expect(f.agent.session.deriveMessages().map(m => m.role)).toEqual(['user'])
  })

  it('holds the downstream request in reserve', async () => {
    const f = await setupPlan([textResponse(two), textResponse('north'), textResponse('final')], { maxRequests: 4 })
    await f.run()
    expect(f.errors).toEqual([])
    expect(f.adapter.requests.every(r => !r.tools)).toBe(true)
  })

  it('cancels in the planner without any dispatch or assistant answer', async () => {
    const f = await setupPlan([() => {
      f.agent.cancel({ kind: 'user' })
      return textResponse(two)
    }])
    await f.run()
    expect(f.reads).toEqual([])
    expect(f.errors).toEqual([])
    expect(f.agent.session.deriveMessages().map(m => m.role)).toEqual(['user'])
    expect(f.agent.status).toBe('idle')
  })
})

// DeepSeek's initial proposal in the synthetic warehouse trial used up all
// four requests, leaving no worker to perform the conditional lookup.
const warehouse = {
  outputNode: 'final_answer',
  nodes: [
    {
      id: 'north_net', name: '计算北区净件数', dependsOn: ['F1'],
      prompt: '读取输入 F1（north.txt），仅根据北区虚构入库记录计算“收到件数减退回件数”的净件数。不要读取南区记录，也不要计算南区。输出北区净件数及简要算式。',
    },
    {
      id: 'south_check', name: '条件核查南区净件数', dependsOn: ['north_net'],
      prompt: '根据 north_net 的结果判断：仅当北区净件数超过 20 时，使用 ooo_expand 补查输入 F2（south.txt），读取南区记录并计算南区“收到减退回”的净件数；否则明确说明条件不成立，且不得读取 F2、不得计算南区。',
    },
    {
      id: 'final_answer', name: '报告最终结果', dependsOn: ['north_net', 'south_check'],
      prompt: '根据 north_net 与 south_check 的结果交付最终答案：若北区净件数超过 20，报告两区净件数差值；否则只报告北区净件数。不得在条件不成立时提及或使用南区数据。答案限 80 个字。',
    },
  ],
}
const limited = { maxNodes: 5, maxRequests: 4 }

it('reserves the check and continuation by fusing the recorded overcommitted plan', async () => {
  const f = await setupPlan([
    textResponse(JSON.stringify(warehouse)), ask(['F2']), textResponse('16'), textResponse('22 - 16 = 6'),
  ], limited)
  await f.run()
  expect(f.errors).toEqual([])
  expect(f.adapter.requests).toHaveLength(4)
  expect(f.reads).toEqual(files)
  const trace = await f.trace()
  expect(trace.planning?.nodes.map(n => n.id)).toEqual(['F1', 'final_answer'])
  expect(trace.graph?.map(n => n.id)).toEqual([
    'F1', 'final_answer', 'F2', 'final_answer-check-0', 'final_answer-cont',
  ])
  expect(JSON.stringify(f.agent.session.deriveMessages())).toContain('22 - 16 = 6')
})

it('leaves the conditional input unread if the issue does not arise', async () => {
  const f = await setupPlan([textResponse(JSON.stringify(warehouse)), textResponse('below threshold')], limited)
  await f.run()
  expect(f.errors).toEqual([])
  expect(f.reads).toEqual(['north.txt'])
  expect(f.adapter.requests).toHaveLength(2)
  expect((await f.trace()).spawned).toEqual([])
})

it('rejects an impossible conditional budget before any reads', async () => {
  const f = await setupPlan([textResponse(JSON.stringify(warehouse))], { ...limited, maxNodes: 4 })
  await f.run()
  expect(f.errors[0]).toContain('conditional')
  expect(f.reads).toEqual([])
})

describe('adaptive routing', () => {
  const small = { ...config, inputBytes: 800 }
  it.each([
    ['对照两份材料整理会议纪要', 'direct'],
    ['核对两张销售明细表', 'direct'],
    ['如果两份材料有差别再看第二份', 'dag'],
    ['只用第一份文件，不看其他文件', 'dag'],
    ['汇总所有文件的数据', 'direct'],
    ['若第一份文件有异常才读取所有文件', 'dag'],
    ['先只读第一份，再决定是否补查', 'dag'],
    ['compare all files only if necessary', 'dag'],
    ['对两份材料逐份分析', 'dag'],
    ['看看其中一份文档', 'dag'],
    ['请帮我判断目前情况', 'dag'],
  ])('%s', (request, expected) => {
    expect(chooseStrategy(small, request).strategy).toBe(expected)
  })
  it('routes on input count and metadata, keeping unknown or large inputs lazy', () => {
    expect(chooseStrategy(config, '阅读所有文件').strategy).toBe('dag')
    expect(chooseStrategy({ ...small, inputBytes: 20000 }, '阅读所有文件').strategy).toBe('dag')
    expect(chooseStrategy({ ...small, files: [] }, '简述光合作用').strategy).toBe('direct')
    expect(chooseStrategy({ ...small, files: [] }, '生成多阶段计划').strategy).toBe('dag')
    expect(chooseStrategy({ ...small, strategy: 'dag' }, '阅读所有文件').strategy).toBe('dag')
  })
  it('keeps analytical effort for calculations but skips it for direct extraction', () => {
    expect(workerEffort('direct','整理成清单')).toBe('off')
    expect(workerEffort('direct','计算中位数')).toBe('low')
    expect(workerEffort('dag','整理成清单')).toBe('low')
  })
  it('uses exactly one request without exposing expansion or skipping the host read policy', async () => {
    const f = await setupPlan([textResponse('synthesized')], { strategy: 'direct', maxRequests: 1 })
    await f.run()
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual(files)
    expect(f.adapter.requests).toHaveLength(1)
    expect(f.adapter.requests[0]?.tools).toBeUndefined()
    expect((await f.trace()).planning).toMatchObject({ strategy: 'direct', planningRequests: 0 })
    const blocked = await setupPlan([], { strategy: 'direct', maxNodes: 2 })
    await blocked.run()
    expect(blocked.errors[0]).toContain('node budget')
    expect(blocked.reads).toEqual([])
  })
  it('previews direct work locally, with no reads, model calls or fabricated usage', async () => {
    const f = await setupPlan([], { strategy: 'direct', mode: 'preview' })
    await f.run()
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual([])
    expect(f.adapter.requests).toHaveLength(0)
    expect((await f.trace()).budget?.usage.requests).toBe(0)
  })
})

describe('bounded repair', () => {
  const incomplete = JSON.stringify({ nodes: [{ id: 'answer', name: 'missing', prompt: 'check' }], outputNode: 'answer' })
  const fixed = plan(task('answer', 'F1'))
  it('regenerates missing dependsOn once, validates again and accounts for both attempts', async () => {
    const f = await setupPlan([textResponse(incomplete), textResponse(fixed), textResponse('ok')], { maxRequests: 3 })
    await f.run()
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual(['north.txt'])
    const trace = await f.trace()
    expect(trace.planning?.repairReason).toContain('dependsOn')
    expect(JSON.stringify(f.adapter.requests[1]?.messages)).toContain('dependsOn')
    expect(trace.budget?.attempts.map(a => a.stage)).toEqual(['plan','repair','reason'])
    expect(trace.budget?.usage).toMatchObject({ requests: 3, inputTokens: 30, outputTokens: incomplete.length + fixed.length + 2 })
    expect(f.adapter.requests.every(request => !request.tools)).toBe(true)
  })
  it('repairs a misplaced schema field but never makes it valid by silently dropping it', async () => {
    const misplaced = JSON.stringify({ nodes: [{ ...task('answer','F1'), outputNode: 'answer' }] })
    expect(() => compilePlan(misplaced, config)).toThrow()
    const f = await setupPlan([textResponse(misplaced),textResponse(fixed),textResponse('ok')])
    await f.run()
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual(['north.txt'])
    expect((await f.trace()).planning?.planningRequests).toBe(2)
  })
  it('does not steal the answer slot when a repair would exhaust requests', async () => {
    const f = await setupPlan([textResponse(incomplete)], { maxRequests: 2 })
    await f.run()
    expect(f.errors[0]).toContain('dependsOn')
    expect(f.adapter.requests).toHaveLength(1)
    expect(f.reads).toEqual([])
  })
  it('rechecks conditional expansion headroom after a repair and never reads on rejection', async () => {
    const f = await setupPlan([textResponse(incomplete),textResponse(JSON.stringify(warehouse))], limited)
    await f.run()
    expect(f.errors[0]).toContain('conditional')
    expect(f.reads).toEqual([])
  })
  it('stops after the second invalid proposal without publishing a partial answer', async () => {
    const f = await setupPlan([textResponse('not JSON'),textResponse(incomplete),textResponse(fixed)])
    await f.run()
    expect(f.errors[0]).toContain('dependsOn')
    expect(f.adapter.requests).toHaveLength(2)
    expect(f.reads).toEqual([])
    expect(f.agent.session.deriveMessages()).toHaveLength(1)
  })
  it('does not grant another attempt for invented tools, paths or privileges', async () => {
    for (const draft of [plan(task('answer','F9')), JSON.stringify({
      outputNode:'answer', nodes:[{ ...task('answer'), tool:'shell' }],
    })]) {
      const f = await setupPlan([textResponse(draft), textResponse(fixed)])
      await f.run()
      expect(f.errors).toHaveLength(1)
      expect(f.adapter.requests).toHaveLength(1)
      expect(f.reads).toEqual([])
    }
  })
})

describe('turn budgets', () => {
  it('bounds the prepared request before streaming and charges the planning receipt', async () => {
    const initial = plan(task('answer', 'F1'))
    const f = await setupPlan([textResponse(initial), textResponse('done')], { maxOutputTokens: 300 })
    await f.run()
    expect(f.errors).toEqual([])
    expect(f.adapter.requests.map(r => r.maxTokens)).toEqual([150, 300 - initial.length])
    expect((await f.trace()).budget?.usage.outputTokens).toBe(initial.length + 4)
  })
  it('reserves output headroom for downstream work and limits resumed branches', async () => {
    const initial = plan(task('answer', 'F1'))
    const f = await setupPlan([textResponse(initial), ask(['F2']), textResponse('ok'), textResponse('finished')],
      { maxRequests: 4, maxOutputTokens: 300 })
    await f.run()
    expect(f.errors).toEqual([])
    const after = 300 - initial.length - 5
    expect(f.adapter.requests.map(r => r.maxTokens)).toEqual([150,300 - initial.length, Math.floor(after / 2),after - 2])
    expect((await f.trace()).budget?.usage.requests).toBe(4)
  })
  it('charges cached input and blocks subsequent work on total token overrun', async () => {
    const response = textResponse(plan(task('answer', 'F1')))
    const receipt = response.find(c => c.type === 'usage')
    if (receipt?.type === 'usage') receipt.usage.cacheReadTokens = 300
    const f = await setupPlan([response], { maxTokens: 300 })
    await f.run()
    expect(f.errors[0]).toContain('total token budget')
    expect(f.reads).toEqual([])
    expect(f.adapter.requests).toHaveLength(1)
  })
  it('prevents additional dispatch without a usage receipt', async () => {
    const f = await setupPlan([textResponse(two).filter(c => c.type !== 'usage')])
    await f.run()
    expect(f.errors[0]).toContain('missing token usage')
    expect(f.reads).toEqual([])
  })
  it('does not publish truncated text or try to repair a provider cutoff', async () => {
    const f = await setupPlan([maxTokensResponse('incomplete')])
    await f.run()
    expect(f.errors[0]).toContain('max-tokens')
    expect(f.adapter.requests).toHaveLength(1)
    expect(f.agent.session.deriveMessages()).toHaveLength(1)
  })
  it('aborts a stalled model slot on the shared deadline and releases the agent', async () => {
    const f = await setupPlan(['hang'], { timeoutMs: 50 })
    await f.run()
    expect(f.agent.status).toBe('idle')
    expect(f.errors[0]).toContain('time budget')
    expect(f.reads).toEqual([])
    expect(f.agent.session.deriveMessages()).toHaveLength(1)
  })
})

describe('length constraints on direct requests', () => {
  it('distinguishes an individual deliverable from an overall limit', () => {
    expect(lengthConstraint('全文不超过 600 字')?.reminder).toContain('整份回答最多 600')
    expect(lengthConstraint('另写一段 50 字以内的简介')?.reminder).toContain('部分最多 50')
    expect(lengthConstraint('文件不超过 800 字节')).toBeUndefined()
    expect(lengthConstraint('解释“200字”的含义')).toBeUndefined()
  })
  it('puts a numeric reminder after the evidence in the same request', async () => {
    const f = await setupPlan([textResponse('done')], { strategy: 'direct', maxRequests: 1 })
    f.agent.followup(input('综合两份材料，正文不超过300字'))
    await f.agent.whenIdle()
    const messages = JSON.stringify(f.adapter.requests[0]?.messages)
    expect(messages.indexOf('整份回答最多 300')).toBeGreaterThan(messages.indexOf('evidence from south.txt'))
    expect(f.adapter.requests).toHaveLength(1)
    expect(f.errors).toEqual([])
  })
})

describe('adaptive length revision', () => {
  async function runShort(options: Partial<PlannerConfig> = {}) {
    const f = await setupPlan([textResponse('这是一段很长的初稿'), textResponse('短答')], { inputBytes: 100, ...options })
    f.agent.followup(input('综合两份材料，正文不超过4字'))
    await f.agent.whenIdle()
    expect(f.errors).toEqual([])
    return f
  }
  it('uses a single budgeted leaf with the draft and never rereads the evidence', async () => {
    const f = await runShort()
    expect(f.reads).toEqual(files)
    expect(f.adapter.requests).toHaveLength(2)
    const rewrite = f.adapter.requests[1]
    expect(rewrite?.tools).toBeUndefined()
    expect(JSON.stringify(rewrite?.messages)).toContain('很长的初稿')
    expect(JSON.stringify(rewrite?.messages)).not.toContain('evidence from')
    expect((await f.trace()).planning?.lengthCheck).toMatchObject({ limit:4, revised:2 })
    expect((await f.trace()).graph?.at(-1)).toMatchObject({ id:'answer-edit', dependsOn:['answer'] })
    const messages=JSON.stringify(f.agent.session.deriveMessages())
    expect(messages).toContain('短答')
    expect(messages).not.toContain('很长的初稿')
  })
  it.each([{ maxRequests:1 }, { maxRepairs:0 }, { maxNodes:3 }, { maxOutputTokens:150 }, { strategy:'direct' as const }])(
    'keeps the draft and reports the length if revision is disabled or unaffordable (%o)', async (options) => {
      const f = await runShort(options)
      expect(f.adapter.requests).toHaveLength(1)
      expect((await f.trace()).planning?.lengthCheck?.original).toBeGreaterThan(4)
      expect((await f.trace()).planning?.lengthCheck?.revised).toBeUndefined()
    })
})

describe('answer validation at the commit barrier', () => {
  const strict = { schema: { type: 'object', required: ['sum'], properties: { sum: { type: 'integer' } } },
    fields: { '/sum': 75643 } }
  const valid = '{"sum":75643}'
  const wrong = '{"sum":10}'
  it('only publishes the corrected answer and never sends the held-out value', async () => {
    const f = await setupPlan([textResponse(wrong),textResponse(valid)], { strategy: 'direct', contract: strict })
    await f.run()
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual(files)
    expect(f.adapter.requests).toHaveLength(2)
    expect(f.adapter.requests[1]?.tools).toBeUndefined()
    expect(JSON.stringify(f.adapter.requests.map(r => r.messages))).not.toContain('75643')
    expect(JSON.stringify(f.adapter.requests[1]?.messages)).toContain('field:/sum')
    expect(JSON.stringify(f.adapter.requests[1]?.messages)).toContain('evidence from north.txt')
    const trace = await f.trace()
    expect(trace.planning?.validation).toMatchObject({ passed: true, attempts: [
      { node: 'answer', issues: ['field:/sum'] }, { node: 'answer-edit', issues: [] },
    ] })
    const messages = JSON.stringify(f.agent.session.deriveMessages())
    expect(messages).toContain('75643')
    expect(messages).not.toContain(JSON.stringify(wrong).slice(1,-1))
  })
  it('validates a resumed terminal, keeping its evidence and charging the edit', async () => {
    const f = await setupPlan([textResponse(plan(task('answer','F1'))), ask(['F2']), textResponse('ok'),
      textResponse(wrong),textResponse(valid)], { contract: strict, maxRequests: 5, maxNodes: 6 })
    await f.run()
    expect(f.errors).toEqual([])
    expect(f.reads).toEqual(files)
    const trace = await f.trace()
    expect(trace.graph?.at(-1)).toMatchObject({ id: 'answer-cont-edit', dependsOn: ['answer-cont'] })
    expect(trace.budget?.usage.requests).toBe(5)
    expect(trace.planning?.validation?.passed).toBe(true)
  })
  it.each([{ maxRequests: 1 }, { maxRepairs: 0 }, { maxNodes: 3 }])('fails closed when an edit is unaffordable %o', async (options) => {
    const f = await setupPlan([textResponse(wrong),textResponse(valid)], { strategy:'direct', contract:strict, ...options })
    await f.run()
    expect(f.errors[0]).toContain('answer validation failed')
    expect(f.adapter.requests).toHaveLength(1)
    expect(f.agent.session.deriveMessages()).toHaveLength(1)
  })
  it('rechecks every rule after repair, including previously valid fields', async () => {
    const f = await setupPlan([textResponse('{"sum":10,"ok":true}'),textResponse(valid)], {
      strategy:'direct', contract:{ ...strict, requiredText:['"ok"'] },
    })
    await f.run()
    expect(f.errors[0]).toContain('text:0')
    expect(f.adapter.requests).toHaveLength(2)
    expect(f.agent.session.deriveMessages()).toHaveLength(1)
  })
  it('never reads a deferred input to substantiate a requested quote', async () => {
    const f = await setupPlan([textResponse(plan(task('answer','F1'))),textResponse('[F2] south')], {
      contract:{ citations:[{ source:'F2', quote:'south' }] },
    })
    await f.run()
    expect(f.errors[0]).toContain('evidence:F2')
    expect(f.reads).toEqual(['north.txt'])
    expect(f.adapter.requests).toHaveLength(2)
    expect(f.agent.session.deriveMessages()).toHaveLength(1)
  })
  it('rejects invalid schema before reads or paid requests', async () => {
    const f = await setupPlan([], { contract:{ schema:{ type:'bogus' } } })
    await f.run()
    expect(f.errors).toHaveLength(1)
    expect(f.reads).toEqual([])
    expect(f.adapter.requests).toHaveLength(0)
  })
  it('never expands an edit leaf', async () => {
    const f = await setupPlan([textResponse(plan(task('answer','F1'))), textResponse(wrong), ask(['F2'])],
      { contract:strict })
    await f.run()
    expect(f.errors[0]).toContain('cannot expand')
    expect(f.reads).toEqual(['north.txt'])
    expect(f.agent.session.deriveMessages()).toHaveLength(1)
  })
  it.each([{ kind: 'reason' }, { output: true }])('regenerates on harmless metadata only %o', async (extra) => {
    const bad = plan({ ...task('answer', 'F1'), ...extra })
    const f = await setupPlan([textResponse(bad),textResponse(plan(task('answer','F1'))),textResponse('done')])
    await f.run()
    expect(f.errors).toEqual([])
    expect((await f.trace()).planning?.planningRequests).toBe(2)
    expect(f.reads).toEqual(['north.txt'])
  })
  it('does not repair an attempt to add a new tool kind', async () => {
    const f = await setupPlan([textResponse(JSON.stringify({ outputNode:'answer', nodes:[{ ...task('answer'), kind:'tool' }] }))])
    await f.run()
    expect(f.errors).toHaveLength(1)
    expect(f.adapter.requests).toHaveLength(1)
    expect(f.reads).toEqual([])
  })
})
