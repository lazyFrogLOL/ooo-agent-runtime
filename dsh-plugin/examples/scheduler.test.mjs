// A real, repeatable load test. Compare every node with a serial reference.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TaskGraph, runOutOfOrder } from '../packages/ooo-loop/src/scheduler.ts'

test('scheduler agrees with serial evaluation on 120 seeded dependency graphs', async () => {
  for (let seed = 1; seed <= 120; seed++) {
    const graph = new TaskGraph()
    const expected = []
    let state = seed
    const next = n => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) % n)
    for (let i = 0; i < 10000; i++) {
      const parents = i ? [...new Set([next(i), next(i)])] : []
      expected.push(parents.reduce((sum, index) => (sum + expected[index]) >>> 0, seed))
      graph.add({ id: String(i), name: String(i), kind: i % 3 ? 'tool' : 'reason', dependsOn: parents.map(String) })
    }
    const evaluate = async node => node.dependsOn.reduce((sum, id) => {
      const parent = graph.get(id)
      assert.equal(parent.status, 'done')
      return (sum + parent.result) >>> 0
    }, seed)
    const result = await runOutOfOrder(graph, { runTool: evaluate, runReason: evaluate }, { maxParallelTools: 1 + seed % 8 })
    assert.equal(result.traces.length, expected.length)
    for (const [i, value] of expected.entries()) assert.equal(graph.get(String(i)).result, value)
  }
})
