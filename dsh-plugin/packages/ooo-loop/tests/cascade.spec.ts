import { readFile } from 'node:fs/promises'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import { observe, workload } from '../src/calibration.ts'
import { numericPairs, numericRule, numericValues } from '../src/numeric-choice.ts'
import { comparisons, discoveryPlan, inferPolicy } from '../src/discovery.ts'
import { chooseStrategy, PLANNER_CONFIG_SCHEMA, inputNode, type PlannerConfig } from '../src/planner.ts'
import type { DagTraceFile } from '../src/dag.ts'
import { input, setup } from './dag-fixture.ts'
import { textResponse, toolCallResponse } from './mock-adapter.ts'

const files = ['manifest','slow','js','py','mit','bsd']
const group = { selector:'F1',candidates:['F3','F4'],then:[['F5','F6']] }
const plan = { roots:['F1','F2'],groups:[group] }
const task = '按清单找到对应项目，再按仓库的许可证查具体资料，另取独立统计。'
const select = (ref:string, quote:string) => JSON.stringify({ ref, quote })
const first = select('F4','python')
const second = select('F5','MIT')
const config = (opts:object = {}) => PLANNER_CONFIG_SCHEMA.parse({ tracePath:'x', files, ...opts })
const proposal = JSON.stringify(plan)

async function fixture(script:string[], extra:Partial<PlannerConfig> = {}, hold = false) {
  const cfg = { files, inferDispatch:'ready' as const, maxRequests:4, ...extra }
  const f = await setup(undefined,script.map(s => s === 'call' ? toolCallResponse('x','ooo_expand',{}) : textResponse(s)),undefined,{},cfg)
  const gate = Promise.withResolvers<undefined>()
  const log: string[] = []
  f.ctx.tools.register(defineContentToolFixture({
    name:'read', description:'read', parameters:{ file_path:{ type:'string',required:true } },
    isConcurrencySafe:() => true,
    async execute({ file_path: path }) {
      log.push(path)
      if (path === 'slow' && hold) await gate.promise
      return [{ type:'text',text: ['python-package','secret-baseline','never-js','MIT-repo','winner-data','never-bsd'][files.indexOf(path)] ?? '' }]
    },
  }))
  f.agent.followup(input(task))
  const idle = f.agent.whenIdle()
  return { ...f, gate, log, idle, cfg, trace:async () => JSON.parse(await readFile(f.tracePath,'utf8')) as DagTraceFile }
}

describe('inferred multi-level follow-ups', () => {
  it.each(['ready','batch'] as const)('binds later decisions to the actual winner and honors %s admission', async (mode) => {
    const f = await fixture([proposal,first,second,'done'],{ inferDispatch:mode },true)
    try {
      await vi.waitFor(() => { expect(f.log).toContain(mode === 'ready' ? 'mit' : 'slow') })
      expect(f.adapter.requests).toHaveLength(mode === 'ready' ? 3 : 1)
      expect(f.agent.session.deriveMessages()).toHaveLength(1)
    } finally {
      f.gate.resolve(undefined)
      await f.idle
    }
    expect(f.errors).toEqual([])
    expect(f.log).toEqual(['manifest','slow','py','mit'])
    const trace = await f.trace()
    expect(trace.spawned).toEqual(['decide-1 -> F4','decide-1-2 -> F5'])
    expect(trace.graph?.find(n => n.id === 'decide-1-2')?.dependsOn).toEqual(['F4'])
    expect(trace.planning?.discoveries?.[1]).toMatchObject({ level:2, selector:'F4', selected:'F5' })
    expect(trace.graph?.find(n => n.id === 'answer')?.dependsOn).toEqual(mode === 'ready' ? ['F2','F5'] : ['F5'])
    expect(trace.budget?.attempts.map(a => a.stage)).toEqual(['plan','decide','decide','reason'])
    const [planning, a, b, answer] = f.adapter.requests.map(r => JSON.stringify(r))
    expect(planning).not.toMatch(/python-package|secret-baseline|MIT-repo/)
    expect(a).toContain('python-package')
    expect(b).toContain('MIT-repo')
    expect(b).not.toMatch(/python-package|secret-baseline/)
    for (const x of ['secret-baseline','MIT-repo','winner-data']) expect(answer).toContain(x)
    expect(answer).not.toMatch(/never-js|never-bsd|decide-1/)
    const row = observe(workload(config(f.cfg),'general'),trace)
    expect(row?.decision).toBeTypeOf('number')
    expect(row?.tools).toHaveLength(4)
    expect(JSON.stringify(row)).not.toMatch(/manifest|slow|secret-baseline/)
  })

  it.each([{ maxNodes:6 },{ maxRequests:3 },{ maxSpawnDepth:1 },{ maxSpawnedCalls:1 },
    { maxRequests:2 },{ semantic:'independent' as const, maxRequests:5 }])('checks the full chain before any read for %o',async (opts) => {
    const f = await fixture([proposal,proposal],opts)
    await f.idle
    expect(f.errors.length).toBeGreaterThan(0)
    expect(f.log).toEqual([])
  })

  it.each(['{}','call',proposal.replace('"F1","F2"','"F1"'),proposal.replace('"F6"','"F3"'),
    proposal.replace('"F6"','"F7"'),proposal.replace('"F6"','"F2"'),proposal.replace('"selector":"F1"','"selector":"F5"'),
    proposal.replace('"roots":','"roots":[],"roots":'),proposal.replace('"roots":','"cmd":"test","roots":')])(
    'refuses incomplete or unsafe planning proposals %s',async (bad) => {
      const f = await fixture([bad,bad])
      await f.idle
      expect(f.errors.length).toBeGreaterThan(0)
      expect(f.log).toEqual([])
    })

  it('does not open omitted alternatives marked unused', () => {
    const cfg = config()
    const discovery = inferPolicy(JSON.stringify({ ...plan,roots:['F1'],unused:['F2'] }),cfg)
    const graph = discoveryPlan({ ...cfg,discovery },id => inputNode(cfg,id))
    expect(graph.dag.nodes.filter(n => n.kind === 'tool').map(n => n.id)).toEqual(['F1'])
    expect(graph.dag.deferredInputs).toContain('F2')
  })

  it('repairs the shape before any reads and charges it to the same ledger', async () => {
    const f = await fixture(['{}',proposal,first,second,'answer'],{ maxRequests:5 })
    await f.idle
    expect(f.errors).toEqual([])
    expect((await f.trace()).budget?.attempts.map(a => a.stage)).toEqual(['plan','repair','decide','decide','reason'])
  })

  it('reserves the final answer when correcting a missing quote', async () => {
    const f = await fixture([proposal,first,select('F5','wrong'),second,'answer'],{ maxRequests:5 })
    await f.idle
    expect(f.errors).toEqual([])
    expect(f.log).toEqual(['manifest','slow','py','mit'])
    expect((await f.trace()).budget?.usage.requests).toBe(5)
  })

  it.each([select('F5','python'),select('F3','MIT'),'call'])('blocks cross-layer evidence and rogue calls %s',async (invalid) => {
    const f = await fixture([proposal,first,invalid])
    await f.idle
    expect(f.errors.length).toBeGreaterThan(0)
    expect(f.log).toEqual(['manifest','slow','py'])
  })

  it('uses the guarded decision graph only in a real inference preview',async () => {
    const f = await fixture([proposal],{ mode:'preview',maxRequests:1 })
    await f.idle
    expect(f.errors).toEqual([])
    expect(f.log).toEqual([])
    expect((await f.trace()).planning?.discoveries).toHaveLength(2)
  })
})

describe('choosing the dispatch barrier',() => {
  const sources = ['slow','A','B','C','D'].map(name => ({ kind:'web', name, url:'https://example.com/' + name }))
  const policy = { dispatch:'auto', groups:[group] }
  const base = { files:['index'], discovery:policy, sources }
  it('compares full chains, including exclusive reads, slot contention, cutoffs and overrides', () => {
    const pick = (opts:object, slots=4) => chooseStrategy(config({ ...base,...opts }),task,slots).estimate.dispatch
    expect(pick({})).toMatchObject({ choice:'ready', savingMs:1200, batchMs:5240, readyMs:4040 })
    expect(pick({ files,sources:[] })?.choice).toBe('batch')
    expect(pick({ costs:{ minSavingMs:1300 } })?.choice).toBe('batch')
    expect(pick({ costs:{ decisionMs:30 } },1)).toMatchObject({ choice:'batch',savingMs:30 })
    expect(pick({ costs:{ decisionMs:500 } },1)).toMatchObject({ choice:'ready',savingMs:500 })
    expect(pick({ discovery:{ ...policy,dispatch:'batch' } })?.choice).toBe('batch')
    expect(pick({ files,sources:[],discovery:{ ...policy,dispatch:'ready' } })?.choice).toBe('ready')
  })

  it('switches after three independent samples, while keeping the same candidate set', () => {
    const cfg = config(base)
    const job = workload(cfg,'general')
    const samples = [85,90,70000].map(ms => ({
      at:Date.now(),group:job.group,decision:ms + 300,tools:job.tools.map(key => ({ key,ms })),
    }))
    const pick = (n:number) => chooseStrategy(cfg,task,4,samples.slice(0,n)).estimate.dispatch
    expect(pick(2)?.choice).toBe('ready')
    expect(pick(3)).toMatchObject({ choice:'batch',decisionMs:390,decisionSamples:3 })
    expect(cfg.discovery).toEqual(policy)
  })
})

describe('evidence limits on retries', () => {
  it.each([['py',true],['python-forged',true],['',false]] as const)('checks replacement evidence for %s',async (quote,repairable) => {
    const f = await fixture([proposal,select('F3',quote),first,second,'done'],{ maxRequests:5 })
    await f.idle
    expect(f.errors.length === 0).toBe(repairable)
    expect(f.log).not.toContain('js')
    expect(f.log.includes('py')).toBe(repairable)
  })
  it('cannot accept the second short quote or attempt a third decision',async () => {
    const f = await fixture([proposal,select('F4','py'),select('F4','py'),first],{ maxRequests:6 })
    await f.idle
    expect(f.log).toEqual(['manifest','slow'])
    expect(f.errors.length).toBeGreaterThan(0)
    expect(f.adapter.requests).toHaveLength(3)
  })
})

describe('numeric evidence for decisions', () => {
  it('compares input integers without adding example candidate ids', () => {
    expect(comparisons('选价格较低的套餐','{"standard":260,"basic":30}')).toEqual(['standard(260) > basic(30)'])
    expect(comparisons('超过 40 次', '{"hits":40}\nTAP version 13\n# pass 1')).toEqual(['hits(40) = 40'])
    expect(comparisons('at least 1000 users','{"users":200}')).toEqual(['users(200) < 1000'])
  })
  it.each(['{"x":7,"x":9}','{"x":"8"}','{"a":1}\n{"a":2}','{"x":9.25}','{"x":1e100}'])(
    'does not interpret ambiguous evidence %s', (text) => { expect(comparisons('超过 40 次',text)).toEqual([]) })
})

describe('deterministic comparisons on approved data', () => {
  const inputs = ['loads','slow','west-table','east-table','range-20','range-40']
  const request = '在 west、east 中选择数量较少的区域，读取记录数 totalRows，达到 80 条则取 40，否则取 20，另取基线。只返回纯 JSON 对象。不得额外键。'
  const cfg = config({ files:inputs })
  const key = (question:string) => numericRule(cfg,question,['F3','F4'])
  const range = (question:string) => numericRule(cfg,question,['F5','F6'])
  it('keeps all identifiable alternatives deferred even when the catalog is shuffled', () => {
    const order = config({ files:['loads','range-40','east-table','range-20','slow','west-table'] })
    const pairs = numericPairs(order,request)
    expect(pairs).toEqual([['F6','F3'],['F2','F4']])
    const bad = { roots:['F1','F5','F6','F2'], groups:[{ selector:'F1', candidates:['F3','F4'] }] }
    expect(() => inferPolicy(JSON.stringify(bad),order,pairs)).toThrow(/exclusive/)
    const good = { roots:['F1','F5'], groups:[{ selector:'F1', candidates:['F3','F6'], then:[['F2','F4']] }] }
    expect(inferPolicy(JSON.stringify(good),order,pairs).groups).toEqual(good.groups)
  })

  it('rejects premature reads before opening even the trigger',async () => {
    const f = await setup(undefined, [textResponse(proposal.replace('F3','temp').replace('F6','F3').replace('temp','F6'))],
      undefined, {}, { files:inputs, inferDispatch:'auto', maxRepairs:0 })
    const log:string[] = []
    f.ctx.tools.register(defineContentToolFixture({
      name:'read', description:'fixture', parameters:{ file_path:{ type:'string',required:true } },
      async execute({ file_path:path }) {
        log.push(path)
        return [{ type:'text', text:'input' }]
      },
    }))
    f.agent.followup(input(request))
    await f.agent.whenIdle()
    expect(f.errors.length).toBeGreaterThan(0)
    expect(log).toEqual([])
  })

  it('compares both ways without relying on order or tie breaking', () => {
    const counts = new Map([['east',12],['west',23]])
    expect(key(request)?.evaluate(counts)).toBe('F4')
    expect(key(request.replace('较少','较多'))?.evaluate(counts)).toBe('F3')
    expect(key(request)?.evaluate(new Map())).toBeUndefined()
    expect(() => key(request)?.evaluate(new Map([['east',9],['west',9]]))).toThrow(/tie/)
  })

  it.each([['达到',80,'F6'],['超过',80,'F5'],['不超过',81,'F5'],['低于',79,'F6']] as const)(
    'binds the named field and threshold %s', (op,n,winner) => {
      const pred = range(request.replace('达到',op))
      expect(pred?.evaluate(new Map([['rows',n],['other',1]]))).toBe(winner)
      expect(pred?.evaluate(new Map([['size',n]]))).toBeUndefined()
      expect(pred?.evaluate(new Map([['rows',n],['totalRows',1]]))).toBeUndefined()
    })

  it('does not bind to overlapping names, repeated conditions, non-JSON text or disabled inference', () => {
    expect(numericRule(config({ files:inputs,inference:false }),request,['F3','F4'])).toBeUndefined()
    expect(numericRule(config({ files:['east-west','east'] }),request,['F1','F2'])).toBeUndefined()
    expect(range(request + '不得查此项。')).toBeUndefined()
    expect(range(request.replace('不得额外键','禁止输出额外字段'))?.kind).toBe('threshold')
    expect(range(request + request)).toBeUndefined()
    expect(range(request.replace('80','80.2'))).toBeUndefined()
    expect(numericValues('not a test\n{"rows":8}')).toBeUndefined()
    expect(numericValues('{"rows":8,"rows":9}')).toBeUndefined()
  })

  it.each(['ready','batch'] as const)('skips two model decisions while preserving %s ordering', async (mode) => {
    const f = await setup(undefined,[textResponse(proposal),textResponse('{"totalRows":80}')],undefined,{},
      { files:inputs, inferDispatch:mode, maxRequests:4 })
    const log:string[] = []
    const slow = Promise.withResolvers<undefined>()
    f.ctx.tools.register(defineContentToolFixture({
      name:'read',description:'fixture',parameters:{ file_path:{ type:'string',required:true } },isConcurrencySafe:() => true,
      async execute({ file_path:path }) {
        log.push(path)
        if (path === 'slow') await slow.promise
        const text = path === 'loads' ? '{"east":600,"west":800}'
          : path === 'east-table' ? '{"rows":80}\nTAP version 13\n# pass 1' : path
        return [{ type:'text',text }]
      },
    }))
    f.agent.followup(input(request))
    try {
      await vi.waitFor(() => { expect(log).toContain(mode === 'batch' ? 'slow' : 'range-40') })
      expect(f.adapter.requests).toHaveLength(1)
      if (mode === 'batch') expect(log).toEqual(['loads','slow'])
    } finally {
      slow.resolve(undefined)
      await f.agent.whenIdle()
    }
    expect(f.errors).toEqual([])
    expect(log).toEqual(['loads','slow','east-table','range-40'])
    const trace = JSON.parse(await readFile(f.tracePath,'utf8')) as DagTraceFile
    expect(trace.planning?.discoveries?.map(d => d.via)).toEqual(['rank','threshold'])
    expect(trace.planning?.estimate?.dispatch?.numericRules).toBe(2)
    expect(trace.budget?.attempts.map(a => a.stage)).toEqual(['plan','reason'])
    expect(observe(workload(cfg,'general'),trace)?.decision).toBeUndefined()
  })
})
