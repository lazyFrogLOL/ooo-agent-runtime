import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { runOutOfOrder, TaskGraph, type OooNode } from '../src/scheduler.ts'
import { input, reason, setup, tool } from './dag-fixture.ts'
import { textResponse, toolCallResponse } from './mock-adapter.ts'

const lookup = { ...tool('read', 'lookup'), effect: 'pure' as const }
const query = { ...reason('query', ['read'], 'Return net_Q3 in JSON'), spawnTools: ['lookup'], useInput: true }
const record = { ...tool('save', 'record', ['review']), operationId: 'report:42', effect: 'irreversible' as const }
const ask = (id: string, topic: string) => toolCallResponse(id, 'lookup', { topic })

function pair(secondId: string): StreamChunk[] {
  return [
    ...ask('a', 'east').slice(0, -2),
    ...ask(secondId, 'west').map(chunk => 'index' in chunk ? { ...chunk, index: 1 } : chunk),
  ]
}

it('runs a declared effect exactly once after its own prerequisite', async () => {
  const events: string[] = []
  const f = await setup([reason('draft'), reason('review', ['draft']), record], [
    textResponse('draft ready'), () => { events.push('review'); return textResponse('approved') },
  ])
  f.register('record')
  f.ctx.on('tools/result', (exec) => { events.push(String(exec.callId)) })
  await f.run()
  expect(f.errors).toEqual([])
  expect(events).toEqual(['review', 'ooo:op:report:42'])
  expect(f.calls).toEqual(['record/seed'])
  expect(f.adapter.requests.every(r => !r.tools?.length)).toBe(true)
})

it.each([
  { nodes: [reason('review'), record, { ...record, id: 'duplicate' }], error: 'duplicate operation' },
  { nodes: [reason('review', ['save']), record], error: 'cycle' },
  { nodes: [record], error: 'unknown DAG dependency' },
  { nodes: [reason('review'), record], outputNode: 'review', error: 'terminal REASON' },
  { nodes: [reason('review'), record], outputNode: 'save', error: 'terminal REASON' },
  { nodes: [reason('review'), record], outputNode: 'missing', error: 'terminal REASON' },
])('rejects $error before any unrelated work can start', async ({ nodes, error, outputNode }) => {
  const f = await setup([lookup, ...nodes], [], undefined, { outputNode })
  f.register('lookup')
  await f.run()
  expect(f.errors[0]).toContain(error)
  expect(f.calls).toEqual([])
  expect(f.adapter.requests).toHaveLength(0)
})

it.each([
  [lookup, { ...query, spawnTools: [] }],
  [lookup, reason('query', ['read'])],
  [tool('read', 'lookup'), query],
  [{ ...lookup, effect: 'idempotent' as const }, query],
  [{ ...lookup, effect: 'irreversible' as const }, query],
  [{ ...lookup, operationId: 'unique' }, query],
  [lookup, query, tool('downstream', 'lookup', ['query'])],
  [lookup, { ...query, dependsOn: [] }],
].map(nodes => ({ nodes })))('cannot spawn outside the branch policy ($#)', async ({ nodes }) => {
  const f = await setup(nodes, [ask('rogue', 'unauthorized')])
  f.register('lookup')
  await f.run()
  expect(f.errors[0]).toContain('not allowed')
  expect(f.adapter.requests[0]?.tools ?? []).toEqual([])
  expect(f.calls).toEqual(['lookup/seed'])
})

it('rechecks scoped tool visibility after receiving a model decision', async () => {
  const f = await setup([lookup, query], [() => { dispose(); return ask('c', 'late') }])
  const dispose = f.register('lookup', f.agent.ctx)
  await f.run()
  expect(f.adapter.requests[0]?.tools?.map(t => t.name)).toEqual(['lookup'])
  expect(f.errors[0]).toContain('not allowed')
  expect(f.calls).toEqual(['lookup/seed'])
})

it('preserves the goal, arguments and identities across branches of a multi-hop query', async () => {
  const f = await setup([lookup, query], [
    pair('b'), ask('c', 'north'), textResponse('final answer'), textResponse('followup'),
  ], 64, { outputNode: 'query' })
  f.register('lookup')
  f.ctx.on('agent/request', async ({ turn }, next) => ({ ...await next(), maxTokens: turn === 1 ? 45 : 50 }))
  await f.run()
  expect(f.errors).toEqual([])
  expect(f.calls).toEqual(['lookup/seed', 'lookup/east', 'lookup/west', 'lookup/north'])
  for (const r of f.adapter.requests) {
    expect(JSON.stringify(r.messages)).toContain('net_Q3')
    expect(JSON.stringify(r.messages)).toContain('trigger')
    expect(r.sessionId).toEqual(f.agent.session.id)
  }
  const text = f.adapter.requests[2]!.messages.at(-1)!.content.find(block => block.type === 'text')!.text
  const deps = JSON.parse(text.split('Dependency data (JSON):\n')[1]!) as { call?: unknown }[]
  expect(deps.flatMap(d => d.call ? [d.call] : [])).toEqual([
    { id: 'a', name: 'lookup', arguments: { topic: 'east' } },
    { id: 'b', name: 'lookup', arguments: { topic: 'west' } },
    { id: 'c', name: 'lookup', arguments: { topic: 'north' } },
  ])
  const history = f.agent.session.deriveMessages()
  expect(history.map(message => message.role)).toEqual(['user', 'assistant'])
  expect(JSON.stringify(history)).toContain('final answer')
  expect(JSON.stringify(history)).not.toContain('north')
  f.agent.followup(input('question'))
  await f.agent.whenIdle()
  expect(f.errors).toEqual([])
  expect(f.adapter.requests.map(r => r.maxTokens)).toEqual([45, 45, 45, 50])
  expect(JSON.stringify(f.adapter.requests[3]?.messages)).toContain('final answer')
})

it('holds back a successful answer if another branch later fails', async () => {
  const f = await setup([reason('early'), reason('broken')], [textResponse('not final'), textResponse('  ')],
    undefined, { outputNode: 'early' })
  await f.run()
  expect(f.errors[0]).toContain('empty model response')
  expect(f.agent.session.deriveMessages().map(m => m.role)).toEqual(['user'])
})

it('does not publish the answer on cancellation', async () => {
  const f = await setup([reason('early'), reason('slow')], [textResponse('not final'), () => {
    f.agent.cancel({ kind: 'user' })
    return textResponse('cancelled')
  }], undefined, { outputNode: 'early' })
  await f.run()
  expect(f.agent.session.deriveMessages().map(m => m.role)).toEqual(['user'])
  expect(f.agent.status).toBe('idle')
})

it.each([
  { script: [pair('b')], budget: { maxSpawnedCalls: 1 }, expected: ['lookup/seed'] },
  { script: [ask('a', 'east'), ask('b', 'west')], budget: { maxSpawnDepth: 1 }, expected: ['lookup/seed', 'lookup/east'] },
])('stops the entire next batch at the configured limit $budget', async ({ script, budget, expected }) => {
  const f = await setup([lookup, query], script, undefined, budget)
  f.register('lookup')
  await f.run()
  expect(f.errors[0]).toContain('spawn budget')
  expect(f.calls).toEqual(expected)
})

it.each([
  { chunks: pair('a'), error: 'duplicate tool call id' },
  { chunks: [...ask('a', 'east').slice(0, 1), ...textResponse('bad').slice(-3)], error: 'mismatched block' },
  { chunks: [...ask('a', 'east').slice(0, 2), ...ask('a', 'east').slice(-1)], error: 'incomplete' },
  { chunks: [...ask('a', 'east').slice(1, 2), ...textResponse('answer').slice(-1)], error: 'incomplete' },
  { chunks: [...textResponse('ok'), ...textResponse('bad')], error: 'chunk after finish' },
])('rejects invalid stream ($error) before starting new work', async ({ chunks, error }) => {
  const f = await setup([lookup, query, tool('save', 'write', ['query'])], [chunks])
  f.register('lookup')
  f.register('write')
  await f.run()
  expect(f.errors[0]).toContain(error)
  expect(f.calls).toEqual(['lookup/seed'])
})

it('consumes a turn-end microtask followup in ordinary chat as well', async () => {
  const f = await setup(undefined, [textResponse('one'), textResponse('two')])
  f.ctx.on('session/event', (_, ev) => {
    if (ev.type === 'turn/end' && ev.data.turn === 1) queueMicrotask(() => { f.agent.followup(input('two')) })
  })
  await f.run()
  expect(f.adapter.requests).toHaveLength(2)
  expect(f.errors).toEqual([])
  expect([...f.agent.inbox.nextTurn, ...f.agent.inbox.nextStep]).toEqual([])
})

const task = (id: string, dependsOn: string[] = []): OooNode<string> =>
  ({ id, name: id, kind: 'reason', dependsOn })
const execute = async (node: OooNode<string>) => node.id
const executors = { runReason: execute, runTool: execute }

it('retains planner priority for unlocked nodes with duplicate and forward dependencies', async () => {
  const g = new TaskGraph<string>()
  g.add(task('early', ['late', 'late', 'cached']), task('late'), task('last'), { ...task('cached'), status: 'done' })
  expect((await runOutOfOrder(g, executors)).traces.map(t => t.id)).toEqual(['late', 'early', 'last'])
})

it('publishes neither a failed spawn batch nor its parent result', async () => {
  const g = new TaskGraph<string>()
  g.add({ ...task('first'), spawn: () => [task('new'), task('first')] }, task('child', ['first']))
  await expect(runOutOfOrder(g, executors)).rejects.toThrow(/duplicate/)
  expect(g.spawned).toEqual([])
  expect(g.get('first')).toMatchObject({ status: 'failed' })
  expect(g.get('first').result).toBeUndefined()
  expect(() => g.get('new')).toThrow(/unknown/)
  expect(g.get('child').status).toBe('pending')
})

it('avoids full scans in the wide ready-queue hot path', async () => {
  const g = new TaskGraph<string>()
  g.add(...Array.from({ length: 1000 }, (_, i) => task(String(i))))
  const ready = vi.spyOn(g, 'ready')
  const failure = vi.spyOn(g, 'firstFailure')
  const result = await runOutOfOrder(g, executors)
  expect(result.traces).toHaveLength(1000)
  expect(ready).not.toHaveBeenCalled()
  expect(failure.mock.calls.length).toBeLessThanOrEqual(2)
})

it('stops before new admissions when a spawned dependency is already failed', async () => {
  const g = new TaskGraph<string>()
  g.add({ ...task('first'), spawn: () => [{ ...task('bad'), status: 'failed', error: 'broken' }] }, task('later'))
  await expect(runOutOfOrder(g, executors)).rejects.toThrow(/broken/)
  expect(g.get('later').status).toBe('pending')
})
