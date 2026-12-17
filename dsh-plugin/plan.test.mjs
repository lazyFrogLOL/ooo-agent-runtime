// Offline CLI checks use the real Harness loader, filesystem and scheduler.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'ooo-plan-test-'))
  const cli = fileURLToPath(new URL('../ooo', import.meta.url))
  const installed = process.env.OOO_TEST_INSTALLED === '1'
  const run = (...args) => spawnSync(cli, installed ? ['harness', ...args] : args, {
    cwd, encoding: 'utf8', timeout: 45_000,
    env: {
      PATH: process.env.PATH, HOME: cwd, DSH_HOME: join(cwd, 'dsh'), TMPDIR: cwd,
      OOO_DSH_BIN: process.env.OOO_DSH_BIN, OOO_HARNESS_TGZ: process.env.OOO_HARNESS_TGZ,
    },
  })
  t.after(() => {
    try {
      if (installed) assert.equal(existsSync(join(cwd, 'dsh')), false)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
  const file = join(cwd, 'plan.json')
  writeFileSync(join(cwd, 'north.txt'), 'PRIVATE_FIXTURE_NORTH')
  writeFileSync(join(cwd, 'south.txt'), 'PRIVATE_FIXTURE_SOUTH')
  const inputs = ['--mock', '--file', 'north.txt', '--file', 'south.txt']
  return { run, file, inputs, cwd }
}

test('preview compiles one request, omits file bodies, and never overwrites a graph', t => {
  const { run, file, inputs } = fixture(t)
  const out = run('plan', ...inputs, '--graph', file, '分析给定材料')
  assert.equal(out.status, 0, out.stderr)
  const graph = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(graph.mode, 'preview')
  assert.equal(graph.usage.requests, 1)
  assert.equal(graph.finalNodes, undefined)
  assert.deepEqual(graph.nodes.map(n => n.id), ['F1', 'inspect', 'answer'])
  assert.doesNotMatch(JSON.stringify(graph), /PRIVATE_FIXTURE/)
  const again = run('auto', ...inputs, '--graph', file, '重复写入')
  assert.equal(again.status, 1)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), graph)
})

test('automatic mode appends a subtask and a second read before continuing', t => {
  const { run, inputs } = fixture(t)
  const out = run('auto', ...inputs, '--json', '--max-requests', '5', '按需补查')
  assert.equal(out.status, 0, out.stderr)
  const events = out.stdout.trim().split('\n').map(line => JSON.parse(line))
  const graph = events.find(e => e.type === 'task_graph')
  assert.equal(graph.mock, true)
  assert.equal(graph.usage.requests, 5)
  assert.equal(graph.usage.reported, 5)
  assert.equal(graph.finalNodes.length, 6)
  assert.deepEqual(graph.finalNodes.find(n => n.id === 'answer').dependsOn, ['inspect-cont'])
  assert.deepEqual(graph.finalNodes.find(n => n.id === 'inspect-check-0').dependsOn, ['inspect', 'F2'])
  assert.equal(events.at(-1).type, 'final')
  assert.match(events.at(-1).text, /mock/)
  assert.doesNotMatch(out.stdout, /PRIVATE_FIXTURE/)
})

test('arguments cannot select an external symlink, a secret or an invalid budget', t => {
  const { cwd, run } = fixture(t)
  symlinkSync(fileURLToPath(import.meta.url), join(cwd, 'outside'))
  writeFileSync(join(cwd, '.env.local'), 'fixture')
  for (const args of [['--file', 'outside'], ['--file', '.env.local'], ['--max-requests', '1'], ['--max-nodes', '0']]) {
    const child = run('auto', '--mock', ...args, 'test')
    assert.equal(child.status, 1)
    assert.equal(child.stdout, '')
  }
})

test('adaptive routing can preview locally and complete a small task in one call', t => {
  const { run, inputs } = fixture(t)
  for (const command of ['plan','auto']) {
    const out = run(command, ...inputs, '--strategy', 'adaptive', '--max-requests', '1', '--json', '综合两份文档生成摘要')
    assert.equal(out.status, 0, out.stderr)
    const events = out.stdout.trim().split('\n').map(row => JSON.parse(row))
    const graph = events.find(e => e.type === 'task_graph')
    assert.equal(graph.strategy, 'direct')
    assert.equal(graph.planningRequests, 0)
    assert.equal(graph.usage.requests, command === 'plan' ? 0 : 1)
    assert.deepEqual(graph.nodes.map(n => n.id), ['F1','F2','answer'])
    assert.equal(graph.attempts.length, graph.usage.requests)
    assert.doesNotMatch(out.stdout,/PRIVATE_FIXTURE/)
    if (command === 'auto') assert.match(events.at(-1).text,/直接回答/)
  }
})

test('a usage overrun reports the charged call and suppresses the answer', t => {
  const { run, inputs } = fixture(t)
  const out = run('auto', ...inputs, '--json', '--strategy', 'direct', '--max-tokens','120','总结两份材料')
  assert.equal(out.status, 1)
  const failure = JSON.parse(out.stdout)
  assert.equal(failure.type,'task_error')
  assert.equal(failure.usage.requests,1)
  assert.equal(failure.usage.inputTokens,100)
  assert.equal(failure.usage.outputTokens,50)
  assert.match(out.stderr,/total token budget/)
  assert.doesNotMatch(out.stdout,/PRIVATE_FIXTURE/)
})

test('CLI rejects invalid cost ceilings and policies before startup', t => {
  const { run } = fixture(t)
  for (const args of [['--strategy','other'],['--max-repairs','2'],['--timeout-ms','0'],
    ['--max-output-tokens','-1'],['--max-tokens','1.5']]) {
    const out = run('auto','--mock',...args,'task')
    assert.equal(out.status,1)
    assert.equal(out.stdout,'')
  }
})

test('slow remote preview only exports approved aliases, estimates and zero requests', t => {
  const { cwd, run } = fixture(t)
  writeFileSync(join(cwd, 'sources.json'), JSON.stringify([
    { name: 'public', kind: 'web', url: 'https://example.com/PRIVATE_FIXTURE', expectedMs: 8000 },
  ]))
  const options = ['--mock','--strategy','adaptive','--json','--file','north.txt','--sources','sources.json']
  const preview = run('plan', ...options,'核算全部来源的数据')
  assert.equal(preview.status, 0, preview.stderr)
  const g = preview.stdout.trim().split('\n').map(l => JSON.parse(l)).find(e => e.type === 'task_graph')
  assert.equal(g.estimate.choice,'split')
  assert.equal(g.usage.requests,0)
  assert.doesNotMatch(preview.stdout,/PRIVATE_FIXTURE/)
  const blocked = run('auto', ...options,'核算全部来源的数据')
  assert.equal(blocked.status,1)
  assert.match(blocked.stderr,/cannot call remote/)
})

test('trusted Node test requires opt-in, participates in scheduling and runs without credentials', t => {
  const { cwd, run } = fixture(t)
  writeFileSync(join(cwd,'case.test.mjs'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "test('PRIVATE_FIXTURE_TAP', () => {",
    "  assert.equal(process.env.DEEPSEEK_API_KEY, undefined)",
    "  assert.equal(process.permission.has('fs.write'), false)",
    "  assert.equal(process.permission.has('child'), false)",
    "})",
  ].join('\n'))
  writeFileSync(join(cwd,'sources.json'), JSON.stringify([{ kind:'test', name:'suite', file:'case.test.mjs', expectedMs:9000 }]))
  const args = ['auto','--mock','--json','--file','north.txt','--strategy','adaptive','--sources','sources.json','核算全部输入']
  const refused = run(...args)
  assert.equal(refused.status,1)
  assert.match(refused.stderr,/--allow-tests/)
  const out = run(...args,'--allow-tests')
  assert.equal(out.status,0,out.stderr)
  const g = out.stdout.trim().split('\n').map(s => JSON.parse(s)).find(e => e.type === 'task_graph')
  assert.equal(g.estimate.choice,'split')
  assert.equal(g.usage.requests,2)
  assert.equal(g.timings.length,4)
  assert.doesNotMatch(out.stdout,/PRIVATE_FIXTURE/)
})

test('deadline cancels test processes and suppresses the answer', t => {
  const { cwd, run } = fixture(t)
  writeFileSync(join(cwd,'stall.test.mjs'), 'setInterval(() => {}, 1000)')
  writeFileSync(join(cwd,'sources.json'), JSON.stringify([{ kind:'test', name:'stall', file:'stall.test.mjs', timeoutMs:150 }]))
  const out = run('auto','--mock','--json','--strategy','direct','--sources','sources.json','--allow-tests','run')
  assert.equal(out.status,1,out.stderr)
  const failure = JSON.parse(out.stdout)
  assert.equal(failure.type,'task_error')
  assert.deepEqual(failure.attemptedInputs,['F1'])
  assert.equal(failure.usage.requests,0)
  assert.match(out.stderr,/source timeout/)
})

test('explicit contract with no repair budget does not expose a draft on failure', t => {
  const { cwd, run } = fixture(t)
  writeFileSync(join(cwd,'schema.json'), JSON.stringify({ type:'object', required:['value'] }))
  const out = run('auto','--strategy','direct','--mock','--json','--schema','schema.json','--max-requests','1','task')
  assert.equal(out.status,1,out.stderr)
  const failure = JSON.parse(out.stdout)
  assert.equal(failure.type,'task_error')
  assert.equal(failure.validation.passed,false)
  assert.deepEqual(failure.validation.attempts,[{node:'answer',issues:['json:invalid']}])
  assert.doesNotMatch(out.stdout,/直接回答，已读取/)
})

test('preview exposes inferred checks without materializing input or calibration history', t => {
  const { run, file, inputs, cwd } = fixture(t)
  const out = run('plan', ...inputs, '--graph', file, '分析全部文件。输出 JSON 对象，字段为 sku、cost（数字），禁止额外字段。')
  assert.equal(out.status, 0, out.stderr)
  const graph = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(graph.inferred.schema.required, ['sku', 'cost'])
  assert.deepEqual(graph.inferred.schema.properties.cost, { type: 'number' })
  assert.equal(graph.inferred.schema.additionalProperties, false)
  assert.equal(graph.estimate.calibration, undefined)
  assert.equal(existsSync(join(cwd, '.ooo')), false)
  assert.doesNotMatch(JSON.stringify(graph), /PRIVATE_FIXTURE/)
})

test('an explicit branch gates direct mode even without natural-language inference', t => {
  const { cwd, run, inputs } = fixture(t)
  const rule = { kind: 'number', selector: 'F1', field: 'amount', op: 'gt', threshold: 25, target: 'F2' }
  writeFileSync(join(cwd, 'branch.json'), JSON.stringify(rule))
  for (const amount of [25, 26]) {
    writeFileSync(join(cwd, 'north.txt'), JSON.stringify({ amount }))
    const out = run('auto', ...inputs, '--json', '--strategy', 'direct', '--branch', 'branch.json',
      '--no-inference', '--max-requests', '1', '根据规则概述材料')
    assert.equal(out.status, 0, out.stderr)
    const graph = out.stdout.trim().split('\n').map(line => JSON.parse(line)).find(e => e.type === 'task_graph')
    assert.equal(graph.estimate.choice, 'conditional')
    assert.equal(graph.branch.verified, true)
    assert.equal(graph.branch.selected, amount > 25 ? 'F2' : undefined)
    assert.equal(graph.usage.requests, 1)
    const tools = nodes => nodes.filter(n => n.kind === 'tool').map(n => n.id)
    assert.deepEqual(tools(graph.nodes), ['F1'])
    assert.deepEqual(tools(graph.finalNodes), amount > 25 ? ['F1', 'F2'] : ['F1'])
    assert.doesNotMatch(out.stdout, /PRIVATE_FIXTURE/)
  }
})

test('mandatory review with a single request fails before reading files', t => {
  const { run, inputs } = fixture(t)
  const out = run('auto', ...inputs, '--json', '--strategy', 'direct', '--max-requests', '1',
    '--semantic', 'model', '根据材料概述情况')
  assert.equal(out.status, 1)
  const graph = JSON.parse(out.stdout)
  assert.equal(graph.usage.requests, 0)
  assert.deepEqual(graph.attemptedInputs, [])
  assert.doesNotMatch(out.stdout, /PRIVATE_FIXTURE/)
})
