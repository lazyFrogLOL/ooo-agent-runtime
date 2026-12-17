// Node 24. One core, no I/O. Include building the queues in the end-to-end cost.
import { performance } from 'node:perf_hooks'
import { runOutOfOrder, TaskGraph } from '../dsh-plugin/packages/ooo-loop/src/scheduler.ts'

async function run(n) {
  const nodes = Array.from({ length: n }, (_, i) => ({ name: String(i), id: String(i), kind: 'reason' }))
  const start = performance.now()
  const graph = new TaskGraph()
  graph.add(...nodes)
  const built = performance.now()
  let checks = 0
  const actual = graph.firstFailure.bind(graph)
  graph.firstFailure = () => { checks++; return actual() }
  const result = await runOutOfOrder(graph, { runTool: async () => {}, runReason: async () => {} })
  const end = performance.now()
  if (result.traces.length !== n) throw Error('incomplete run')
  // In this all-success workload each firstFailure call traverses all n nodes.
  return { n, checks, visits: checks * n, dispatchMs: +(end - built).toFixed(3), totalMs: +(end - start).toFixed(3) }
}
await run(45)
for (const n of [100, 200, 400, 800]) {
  const samples = []
  for (let i = 0; i < 3; i++) samples.push(await run(n))
  console.log(JSON.stringify({ n, medianMs: samples.map(s => s.totalMs).sort((a, b) => a - b)[1], samples }))
}
