import { readFile } from 'node:fs/promises'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, vi } from 'vitest'
import { discoveryPlan, resolveDecision } from '../src/discovery.ts'
import { PLANNER_CONFIG_SCHEMA, inputNode, type PlannerConfig } from '../src/planner.ts'
import type { DagTraceFile } from '../src/dag.ts'
import { input, setup } from './dag-fixture.ts'
import { textResponse, toolCallResponse } from './mock-adapter.ts'

const group = { selector:'F1', candidates:['F3','F4'] }
const files = ['select.txt','slow.txt','left.txt','right.txt']
const valid = '{"ref":"F4","quote":"right"}'
async function trial(dispatch: 'ready' | 'batch', extra: Partial<PlannerConfig> = {},
  decision = textResponse(valid), fail = false) {
  const f = await setup(undefined,[decision,textResponse('done')],undefined,{},
    { files, discovery:{ groups:[group],dispatch },maxRequests:2,...extra })
  const slow = Promise.withResolvers<undefined>()
  const child = Promise.withResolvers<undefined>()
  const events: string[] = []
  f.ctx.tools.register(defineContentToolFixture({
    name:'read', description:'read', parameters:{ file_path:{ type:'string',required:true } },
    isConcurrencySafe: () => true,
    async execute({ file_path: file }) {
      events.push('start-' + file)
      if (file === files[1]) await slow.promise
      if (file === files[3]) {
        await child.promise
        if (fail) throw new Error('failed input')
      }
      events.push('end-' + file)
      return [{ type:'text',text: ['take right','SLOW_PRIVATE','FORBIDDEN','RIGHT_VALUE'][files.indexOf(file)] ?? '' }]
    },
  }))
  f.agent.followup(input('choose the matching source'))
  const idle = f.agent.whenIdle()
  return { ...f, idle, slow, child, events, trace:async () => JSON.parse(await readFile(f.tracePath,'utf8')) as DagTraceFile }
}
describe('dependency-triggered tool dispatch', () => {
  it.each(['ready','batch'] as const)('holds publication until both branches finish in %s mode', async (mode) => {
    const t = await trial(mode)
    try {
      await vi.waitFor(() => { expect(t.events).toContain('start-slow.txt') })
      if (mode === 'batch') {
        expect(t.adapter.requests).toHaveLength(0)
        expect(t.events).not.toContain('start-right.txt')
        t.slow.resolve(undefined)
      }
      await vi.waitFor(() => { expect(t.events).toContain('start-right.txt') })
      expect(t.events).not.toContain('start-left.txt')
      expect(t.events.includes('end-slow.txt')).toBe(mode === 'batch')
      expect(t.adapter.requests).toHaveLength(1)
      expect(JSON.stringify(t.adapter.requests[0])).not.toContain('SLOW_PRIVATE')
      expect(t.agent.session.deriveMessages()).toHaveLength(1)
      if (mode === 'ready') {
        t.child.resolve(undefined)
        await vi.waitFor(() => { expect(t.events).toContain('end-right.txt') })
        expect(t.adapter.requests).toHaveLength(1)
      }
    } finally {
      t.child.resolve(undefined)
      t.slow.resolve(undefined)
      await t.idle
    }
    expect(t.errors).toEqual([])
    const trace = await t.trace()
    expect(trace.spawned).toEqual(['decide-1 -> F4'])
    expect(trace.graph?.find(n => n.id === 'F4')?.dependsOn).toEqual(['decide-1'])
    expect(trace.graph?.find(n => n.id === 'answer')?.dependsOn).toContain('F4')
    expect(trace.planning?.discoveries?.[0]?.selected).toBe('F4')
    expect(trace.budget?.attempts.map(a => a.stage)).toEqual(['decide','reason'])
    expect(t.adapter.requests.every(r => !r.tools)).toBe(true)
    expect(JSON.stringify(t.adapter.requests[1])).toContain('RIGHT_VALUE')
    expect(JSON.stringify(t.adapter.requests[1])).toContain('SLOW_PRIVATE')
    expect(JSON.stringify(t.adapter.requests[1])).not.toContain('FORBIDDEN')
  })
  it('previews candidates without running the decision or any tools', async () => {
    const t = await trial('ready',{ mode:'preview' })
    await t.idle
    expect(t.events).toEqual([])
    expect(t.adapter.requests).toHaveLength(0)
    expect((await t.trace()).planning?.deferredInputs).toEqual(['F3','F4'])
  })
  it.each([{ maxRequests:1 },{ maxNodes:4 },{ maxSpawnDepth:0 },{ maxSpawnedCalls:0 },{ strategy:'direct' as const },
    { semantic:'independent' as const,maxRequests:3 }])('preflights %o before any reads', async (opts) => {
    const t = await trial('ready',opts)
    t.slow.resolve(undefined)
    t.child.resolve(undefined)
    await t.idle
    expect(t.errors.length).toBeGreaterThan(0)
    expect(t.events).toHaveLength(0)
    expect(t.adapter.requests).toHaveLength(0)
  })
  it.each([textResponse('{}'),textResponse(valid.replace('right','invented')),textResponse(valid.replace('F4','F2')),
    toolCallResponse('a','ooo_expand',{})].map(decision => ({ decision })))('blocks invalid decisions before candidate admission', async ({ decision }) => {
    const t = await trial('ready',{},decision)
    t.slow.resolve(undefined)
    t.child.resolve(undefined)
    await t.idle
    expect(t.errors.length).toBeGreaterThan(0)
    expect(t.events).not.toContain('start-right.txt')
    expect(t.events).not.toContain('start-left.txt')
    expect(t.agent.session.deriveMessages()).toHaveLength(1)
  })
  it('does not publish after a selected tool fails', async () => {
    const t = await trial('ready',{},textResponse(valid),true)
    t.slow.resolve(undefined)
    t.child.resolve(undefined)
    await t.idle
    expect(t.errors.length).toBeGreaterThan(0)
    expect(t.agent.session.deriveMessages()).toHaveLength(1)
  })
  it('uses the decision, not a fixed first candidate, and rejects duplicate JSON keys', () => {
    const r = { ...group,id:'d' }
    expect(resolveDecision(r,valid,'right')).toBe('F4')
    expect(resolveDecision(r,valid.replace('F4','F3').replace('right','left'),'left')).toBe('F3')
    expect(() => resolveDecision(r,'{"ref":"F3","ref":"F4","quote":"right"}','right')).toThrow()
  })
  it.each([[group,group],[{ ...group,selector:'F3' }],[{ ...group,candidates:['F3','F5'] }]].map(groups => ({ groups })))(
    'refuses overlapping, cyclic or missing candidates', ({ groups }) => {
      const cfg = PLANNER_CONFIG_SCHEMA.parse({ files,tracePath:'none',discovery:{ dispatch:'ready',groups } })
      expect(() => discoveryPlan(cfg,id => inputNode(cfg,id))).toThrow(/discovery/)
    })
})

describe('independent decision groups', () => {
  it('admits the later selector first and joins exactly its chosen child and the other branch', async () => {
    const gate = Promise.withResolvers<undefined>()
    const log: string[] = []
    const f = await setup(undefined, [
      textResponse('{"ref":"F6","quote":"blue"}'),
      textResponse('{"ref":"F3","quote":"red"}'), textResponse('joined'),
    ], undefined, {}, {
      files:['first','second','red-report','pink-report','green-report','blue-report'],maxRequests:3,
      discovery:{ dispatch:'ready',groups:[group,{ selector:'F2',candidates:['F5','F6'] }] },
    })
    f.ctx.tools.register(defineContentToolFixture({
      name:'read',description:'select',parameters:{ file_path:{ type:'string',required:true } },
      isConcurrencySafe:() => true,
      async execute({ file_path: path }) {
        if (path === 'first') await gate.promise
        log.push(path)
        return [{ type:'text',text:path === 'first' ? 'red value' : path === 'second' ? 'blue value' : path }]
      },
    }))
    f.agent.followup(input('pick one source per group'))
    try {
      await vi.waitFor(() => { expect(log).toEqual(['second','blue-report']) })
      expect(f.adapter.requests).toHaveLength(1)
    } finally {
      gate.resolve(undefined)
      await f.agent.whenIdle()
    }
    expect(f.errors).toEqual([])
    expect(log).toEqual(['second','blue-report','first','red-report'])
    const trace = JSON.parse(await readFile(f.tracePath,'utf8')) as DagTraceFile
    expect(trace.spawned).toEqual(['decide-2 -> F6','decide-1 -> F3'])
    expect(trace.graph?.find(n => n.id === 'answer')?.dependsOn).toEqual(['F3','F6'])
    expect(JSON.stringify(f.adapter.requests[1])).not.toContain('blue value')
    expect(f.adapter.requests).toHaveLength(3)
  })

  it('respects the tool cap even when the model has already selected a child', async () => {
    const t = await trial('ready',{ costs:PLANNER_CONFIG_SCHEMA.parse({ tracePath:'x',costs:{ maxParallel:1 } }).costs })
    try {
      await vi.waitFor(() => { expect(t.adapter.requests).toHaveLength(1) })
      expect(t.events).not.toContain('start-right.txt')
    } finally {
      t.slow.resolve(undefined)
      t.child.resolve(undefined)
      await t.idle
    }
    expect(t.events.indexOf('end-slow.txt')).toBeLessThan(t.events.indexOf('start-right.txt'))
    expect(t.errors).toEqual([])
  })
})
