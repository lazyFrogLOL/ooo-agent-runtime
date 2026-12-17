// Run with Node 24 from the prepared Harness root. No provider or user profile is used.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

const home = mkdtempSync(join(tmpdir(), 'ooo-cli-'))
const patch = join(home, 'bench.patch.yml')
const trace = join(home, 'trace.json')
const read = path => readFileSync(path, 'utf8')
const scenario = name => read(join('packages/experimental/ooo-mock-lab', name + '.patch.yml'))
  .replace(/tracePath: .+/, 'tracePath: ' + JSON.stringify(trace))

function run(name, config, sessionId) {
  writeFileSync(patch, config)
  const start = performance.now()
  const child = spawnSync(process.execPath, [
    '--import', 'tsx/esm', 'apps/cli/src/bin.ts', '--profile', 'headless', '--patch', patch,
    '--json', ...sessionId ? ['--session-id', sessionId, '继续分析'] : ['分析这家公司'],
  ], {
    encoding: 'utf8', timeout: 45_000,
    env: { PATH: process.env.PATH, LANG: 'en_US.UTF-8', HOME: home, DSH_HOME: join(home, 'dsh'), TMPDIR: home },
  })
  if (child.error) throw child.error
  assert.equal(child.status, 0, child.stdout + child.stderr)
  const events = child.stdout.trim().split('\n').map(line => JSON.parse(line))
  const id = events.find(e => e.type === 'session')?.sessionId
  assert.ok(id)
  if (sessionId) assert.equal(id, sessionId)
  const ends = events.filter(e => e.phase === 'turn_end')
  assert.deepEqual(ends.map(e => [e.turn, e.reason.kind]), [[sessionId ? 2 : 1, 'completed']])
  const answer = events.at(-1)
  assert.equal(answer.type, 'final')
  assert.ok(answer.text.trim())
  console.log(JSON.stringify({ name, wallMs: Math.round(performance.now() - start), turn: ends[0].turn, text: answer.text }))
  return { id, text: answer.text }
}

try {
  assert.match(run('baseline', scenario('bench')).text, /四路数据/)
  for (const [name, n] of [['bench-ooo', 9], ['bench-spawn', 11]]) {
    const config = scenario(name)
    const result = run(name, config)
    const raw = read(trace)
    const { traces, results, makespanMs, usageByNode } = JSON.parse(raw)
    assert.equal(traces.length, n)
    assert.deepEqual(Object.keys(usageByNode).sort(), traces.filter(t => t.kind === 'reason').map(t => t.id).sort())
    assert.equal(Object.values(usageByNode).reduce((sum, usage) => sum + usage.totalTokens, 0), n === 11 ? 900 : 750)
    assert.equal(result.text, results.synthesize)
    console.log(JSON.stringify({ name, nodes: n, makespanMs }))
    if (n === 11) {
      const time = id => traces.find(t => t.id === id)
      assert.ok(time('synthesize').startedAt >= time('analyze-report-cont').settledAt)
      assert.ok(time('analyze-report-cont').startedAt >= time('analyze-report-call-0').settledAt)
      const resumed = run('resume', config.replace(/        script:[\s\S]*/, '        script:\n          - text: 追问已收到\n'), result.id)
      assert.equal(resumed.text, '追问已收到')
      assert.equal(read(trace), raw)
    }
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
