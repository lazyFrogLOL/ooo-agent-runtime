// Original b465cc6 review reproductions. Seven failed on that revision.
import { expect, it } from 'vitest'
import { input, reason, setup, tool } from './dag-fixture.ts'
import { textResponse, toolCallResponse } from './mock-adapter.ts'

it('keeps the configured record operation behind review and executes it at most once', async () => {
  const events: string[] = []
  const f = await setup([reason('draft'), reason('review', ['draft']), tool('record-final', 'record', ['review'], 'report')], [
    toolCallResponse('id1', 'record', { topic: 'report' }),
    textResponse('draft ready'),
    () => { events.push('review'); return textResponse('reviewed') },
  ])
  f.register('record')
  f.ctx.on('tools/result', (exec) => { events.push(String(exec.callId)) })
  await f.run()
  // Rejecting this model request before either write is also a valid outcome.
  if (f.errors.length) {
    expect(f.calls).toEqual([])
  } else {
    expect({ events, calls: f.calls }).toEqual({
      events: ['review', 'ooo-record-final'], calls: ['record/report'],
    })
  }
})

it('preserves original task and call arguments across continuation', async () => {
  const f = await setup([tool('start', 'lookup'), reason('compare', ['start'], 'Return net_Q3 as one JSON object')], [
    toolCallResponse('id1', 'lookup', { topic: 'region-Z' }),
    textResponse('answer'),
  ])
  f.register('lookup')
  await f.run()
  expect(f.errors).toEqual([])
  const content = JSON.stringify(f.adapter.requests[1]?.messages)
  expect.soft(content).toContain('net_Q3')
  expect(content).toContain('region-Z')
})

it('runs a followup enqueued at the first microtask after successful turn/end', async () => {
  const f = await setup([reason('first')], [textResponse('ok'), textResponse('two')])
  f.ctx.on('session/event', (_s, ev) => {
    if (ev.type === 'turn/end' && ev.data.turn === 1)
      queueMicrotask(() => { f.agent.followup(input('new prompt')) })
  })
  await f.run()
  expect({ calls: f.adapter.requests.length, pending: f.agent.inbox.nextTurn.length,
    status: f.agent.status, errors: f.errors }).toEqual({ calls: 2, pending: 0, status: 'idle', errors: [] })
})

it('notifies tools/result for pre-execute cancellation without invoking a tool body', async () => {
  const f = await setup([tool('read', 'lookup')], [])
  f.register('lookup')
  const events: string[] = []
  f.ctx.on('tools/pre-execute', async (_exec, next) => {
    events.push('pre')
    f.agent.cancel({ kind: 'user' }, { keepInbox: true })
    return next()
  })
  f.ctx.on('tools/post-execute', async (_exec, _result, next) => { events.push('post'); return next() })
  f.ctx.on('tools/result', (_exec, result) => { events.push(result.isError ? 'error' : 'ok') })
  await f.run()
  expect(f.calls).toEqual([])
  expect(events).toEqual(['pre', 'post', 'error'])
})

it('advertises the same scoped tool used by the static node to the reason node', async () => {
  const f = await setup([tool('fetch', 'local_lookup'), reason('read', ['fetch'])], [
    toolCallResponse('id1', 'local_lookup', { topic: 'follow-up' }), textResponse('done'),
  ])
  f.register('local_lookup', f.agent.ctx)
  await f.run()
  expect({ tools: f.adapter.requests[0]?.tools?.map(t => t.name), calls: f.calls, errors: f.errors })
    .toEqual({ tools: ['local_lookup'], calls: ['local_lookup/seed', 'local_lookup/follow-up'], errors: [] })
})

it('respects the agent maxTokens on first-turn DAG and ordinary followup', async () => {
  const f = await setup([reason('first')], [textResponse('one'), textResponse('two')], 64)
  await f.run()
  f.agent.followup(input('second turn'))
  await f.agent.whenIdle()
  expect(f.errors).toEqual([])
  expect(f.adapter.requests.map(r => r.maxTokens)).toEqual([64, 64])
})

it('does not run a downstream tool when finish requests calls but no call was assembled', async () => {
  const f = await setup([reason('incomplete'), tool('next', 'record', ['incomplete'])], [
    [{ type: 'finish', reason: { kind: 'tool-calls' } }],
  ])
  f.register('record')
  await f.run()
  expect(f.calls).toEqual([])
  expect(f.errors).toHaveLength(1)
})

it('control: a followup sent before the DAG finishes is delivered', async () => {
  const f = await setup([reason('first')], [
    () => { f.agent.followup(input('followup')); return textResponse('ok') },
    textResponse('two'),
  ])
  await f.run()
  expect(f.errors).toEqual([])
  expect(f.adapter.requests).toHaveLength(2)
  expect([...f.agent.inbox.nextTurn, ...f.agent.inbox.nextStep]).toEqual([])
})
