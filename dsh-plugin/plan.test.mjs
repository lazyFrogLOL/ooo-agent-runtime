// Offline CLI checks use the real Harness loader, filesystem and scheduler.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fieldLookup, liteRoots, nextName } from './installed/lite-roots.mjs'
import { startJob } from './installed/job.mjs'
import { collect } from './installed/resident-tools.mjs'
import { plan as residentPlan } from './installed/resident-plan.mjs'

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
    "  assert.equal(process.permission.has('fs.read', 'north.txt'), true)",
    "  assert.equal(process.permission.has('fs.read', 'south.txt'), false)",
    "})",
  ].join('\n'))
  writeFileSync(join(cwd,'sources.json'), JSON.stringify([{ kind:'test', name:'suite', file:'case.test.mjs', dataFiles:['north.txt'], expectedMs:9000 }]))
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

import { discoveryPolicy, selectEngine, nativeTask, mayDiscover } from './installed/engine.mjs'
import { apply as nativeObserver } from './installed/native.mjs'

const base = { strategy:'adaptive', files:['memo.json'], sources:[], maxNodes:16, maxRequests:8 }
test('routing separates output requirements from input names and does not reinterpret explicit policies', () => {
  for (const task of ['根据 memo.json 起草交接说明', '润色给定材料', 'Rewrite memo.json in plain English']) {
    assert.equal(selectEngine('auto',task,base).engine,'native')
  }
  for (const task of ['根据 memo.json 输出 JSON', '若命中再补查', '核算所有记录', '独立事实验证', '列出命令']) {
    assert.equal(selectEngine('auto',task,base).engine,'ooo')
  }
  for (const extra of [{ branch:{} },{ contract:{} },{ contract:null },{ semantic:'independent' },
    { semantic:'model' },{ costs:{} },{ strategy:'direct' }]) {
    assert.throws(() => selectEngine('native','写一段话',{ ...base,...extra }),/cannot enforce/)
  }
  assert.equal(selectEngine('auto','讨论材料',{ ...base,maxRequests:1 }).reason,'tight-budget')
  assert.equal(selectEngine('auto','讨论材料',{ ...base,sources:[{}] }).engine,'ooo')
  for (const task of ['先只读 a，再选文件','禁止读取 b','Read doc first.','各自独立分析再合并','独立事实核查']) {
    assert.throws(() => selectEngine('native',task,base),/cannot enforce/)
  }
  assert.throws(() => selectEngine('typo','test',base),/Expected --engine/)
  const config = { ...base,sources:[{kind:'web',name:'docs',url:'SECRET'}] }
  const task = nativeTask('test',config)
  assert.match(task,/F1.*memo\.json/)
  assert.match(task,/F2.*docs/)
  assert.doesNotMatch(task,/SECRET/)
  assert.equal(nativeTask(task,config),task)
})

test('native preview is local and explicit policies cannot silently fall back', t => {
  const { run, file } = fixture(t)
  const args = ['plan','--engine','auto','--mock','--file','north.txt','--graph',file,'--json','起草说明']
  const out = run(...args)
  if (process.env.OOO_TEST_INSTALLED !== '1') {
    assert.equal(out.status,1)
    assert.match(out.stderr,/requires the installed Harness/)
    return
  }
  assert.equal(out.status,0,out.stderr)
  const g = JSON.parse(readFileSync(file,'utf8'))
  assert.equal(g.engine,'native')
  assert.equal(g.usage.requests,0)
  assert.equal(g.nodes,undefined)
  assert.doesNotMatch(out.stdout,/PRIVATE_FIXTURE/)
  assert.equal(run('auto','--mock','--engine','auto','润色').status,1)
  assert.equal(run('plan','--engine','native','--semantic','independent','复核').status,1)
})

function nativeFixture(t, extra={}) {
  const { cwd, file } = fixture(t)
  const hooks = {}
  const ctx = { tools:{ guard(fn) { hooks.guard=fn } }, on(name,fn) { hooks[name]=fn } }
  nativeObserver(ctx,{ ...base, workspace:realpathSync(cwd), tracePath:file, files:['north.txt'],sources:[{ name:'web' }],
    timeoutMs:10000,maxTokens:50,maxOutputTokens:15,model:'test',...extra })
  const stream = async (chunks,opts={}) => {
    const options = await hooks['agent/request']({},async () => ({ provider:'deepseek-official',model:'test',...opts }))
    for await (const chunk of hooks['llm/stream'](options,async function* () { yield* chunks })) assert.ok(chunk)
  }
  return { hooks,stream,trace:() => JSON.parse(readFileSync(file,'utf8')) }
}
const usageEvent={type:'usage',usage:{ inputTokens:4,cacheReadTokens:3,cacheWriteTokens:1,outputTokens:5 }}
const stopEvent={type:'finish',reason:{kind:'stop'}}
test('native guard confines reads and source references, exports no bodies and charges cached tokens', async t => {
  const { hooks,stream,trace } = nativeFixture(t,{ maxRequests:2 })
  for (const e of [{name:'bash'},{name:'read',arguments:{file_path:'south.txt'}},
    {name:'read',host:'remote',arguments:{file_path:'north.txt'}},{name:'ooo_source',arguments:{ref:'F1'}}]) {
    assert.match(hooks.guard(e),/approved/)
  }
  for (const e of [{name:'read',arguments:{file_path:'north.txt'}},{name:'ooo_source',arguments:{ref:'F2'}}]) {
    assert.equal(hooks.guard(e),undefined)
    await hooks['tools/execute'](e,async () => ({ content:'PRIVATE_FIXTURE' }))
  }
  await stream([usageEvent,stopEvent])
  await stream([usageEvent,stopEvent])
  assert.deepEqual(trace().attemptedInputs,['F1','F2'])
  assert.equal(trace().blocked.length,4)
  assert.equal(trace().usage.inputTokens,16)
  assert.deepEqual(trace().attempts.map(a => a.maxTokens),[15,10])
  assert.doesNotMatch(JSON.stringify(trace()),/PRIVATE_FIXTURE/)
  await assert.rejects(stream([]),/request limit/)
})
test('native observer rejects incomplete streams, wrong models, missing receipts and exhausted limits', async t => {
  for (const [chunks,extra,opts,match] of [
    [[stopEvent],{},{},/missing usage/], [[usageEvent],{},{},/missing finish/],
    [[usageEvent,usageEvent],{},{},/duplicate/], [[],{},{model:'other'},/unexpected/],
    [[usageEvent,stopEvent],{maxTokens:11},{},/token limit/], [[usageEvent,stopEvent],{maxOutputTokens:4},{},/token limit/],
  ]) {
    const { stream,trace } = nativeFixture(t,extra)
    await assert.rejects(stream(chunks,opts),match)
    assert.match(trace().failure,match)
  }
})

test('discovery parsing requires complete coverage and disjoint approved candidates', () => {
  const task = '先并行读取 F1、F2。根据 F1 从 F3、F4 中选择一项。'
  const groups = [{selector:'F1',candidates:['F3','F4']}]
  assert.deepEqual(discoveryPolicy(task,[],undefined,4,true), {dispatch:'auto',groups})
  assert.deepEqual(discoveryPolicy('', ['F1=F3,F4'],'batch',4,false), {dispatch:'batch',groups})
  assert.equal(discoveryPolicy(task,[],undefined,4,false),undefined)
  assert.equal(discoveryPolicy('分析所有输入',[],undefined,4,true),undefined)
  assert.throws(() => discoveryPolicy(task,[],undefined,5,true))
  assert.throws(() => discoveryPolicy(task.replace('选择一项','选择部分'),[],undefined,4,true))
  assert.throws(() => discoveryPolicy('',[],'batch',4,true))
  for (const rows of [['F1=F3,F3'],['F1=F2,F3','F3=F4,F5'],['F1=F2,F3','F1=F3,F4'],['F1=F2'],['F1=F3,F6']]) {
    assert.throws(() => discoveryPolicy('',rows,'ready',5,true))
  }
  assert.throws(() => selectEngine('native', task, { ...base,discovery:{dispatch:'batch',groups} }))
  assert.equal(selectEngine('auto',task,{ ...base,discovery:{dispatch:'ready',groups} }).reason,'dynamic-follow-up')
})

test('native control cannot open a follow-up early or launch both candidates', async t => {
  const { hooks,trace } = nativeFixture(t, { sources:[{},{}],
    discovery:{dispatch:'ready',groups:[{selector:'F1',candidates:['F2','F3']}] } })
  const a = { name:'ooo_source',arguments:{ref:'F2'} }
  const b = { name:'ooo_source',arguments:{ref:'F3'} }
  const gate=Promise.withResolvers()
  const root=hooks['tools/execute']({name:'read',arguments:{file_path:'north.txt'}},()=>gate.promise)
  assert.match(hooks.guard(a),/approved/)
  gate.resolve({})
  await root
  assert.equal(hooks.guard(b),undefined)
  await hooks['tools/execute'](b,async () => ({}))
  assert.match(hooks.guard(a),/approved/)
  assert.match(hooks.guard(b),/approved/)
  assert.deepEqual(trace().attemptedInputs,['F1','F3'])
})

test('offline discovery preview keeps both losing and winning sources unopened', t => {
  const { cwd,run } = fixture(t)
  const sources = ['a','b'].map(name=>({name,kind:'github',repo:'example/'+name}))
  writeFileSync(join(cwd,'inputs.json'),JSON.stringify(sources))
  const args=['--mock','--json','--file','north.txt','--file','south.txt','--sources','inputs.json']
  for (const dispatch of ['ready','batch']) {
    const out=run('plan',...args,'--dispatch',dispatch,'先并行读取 F1、F2。根据 F1 从 F3、F4 中选择一项。')
    assert.equal(out.status,0,out.stderr)
    const g=out.stdout.trim().split('\n').map(s=>JSON.parse(s)).find(e=>e.type==='task_graph')
    assert.equal(g.estimate.choice,dispatch)
    assert.equal(g.usage.requests,0)
    assert.deepEqual(g.nodes.map(n=>n.id),['F1','F2','decide-1','answer'])
    assert.deepEqual(g.nodes[2].dependsOn,dispatch==='ready'?['F1']:['F1','F2'])
    assert.deepEqual(g.deferredInputs,['F3','F4'])
    assert.doesNotMatch(out.stdout,/PRIVATE_FIXTURE/)
  }
})

test('ordinary requests can trigger discovery without numbered inputs', () => {
  for (const request of [
    '根据清单中的包查对应仓库，再按其许可证选择资料',
    '按台网计数选取范围，并核对相应的基准报告',
    'Based on the package name choose the matching repo and license',
  ]) {
    assert.equal(mayDiscover(request,6),true)
    assert.equal(mayDiscover(request,2),false)
  }
  assert.equal(mayDiscover('阅读全部输入并提取数据',6),false)
  assert.equal(mayDiscover('按需选择，先只读一个文件',4),false)
  assert.equal(selectEngine('auto','查项目',{ ...base,inferDispatch:'auto' }).reason,'dynamic-follow-up')
  assert.doesNotMatch(nativeTask('查项目',{...base,inferDispatch:'auto',sources:[{name:'one',kind:'web'}]}),/分别调用|selector/)
})

test('manual chains preserve alternatives and validate every level', () => {
  const group = {selector:'F1',candidates:['F3','F4'],then:[['F5','F6'],['F7','F8']]}
  assert.deepEqual(discoveryPolicy('',['F1=F3,F4=F5,F6=F7,F8'],undefined,8,false),{dispatch:'auto',groups:[group]})
  for (const spec of ['F1=F2,F3=F3,F4','F1=F2,F3=F1,F4','F1=F2,F3=F4','F1=F2,F3=F4,F9','F1=F2,F3=']) {
    assert.throws(() => discoveryPolicy('',[spec],'ready',8,false))
  }
})

test('the stock loop may enter a later level only after one successful result from the preceding level',async t => {
  const { hooks } = nativeFixture(t,{sources:[{},{},{},{}],discovery:discoveryPolicy('', ['F1=F2,F3=F4,F5'],'ready',5,false)})
  const tool = ref => ({ name:'ooo_source',arguments:{ref} })
  const open = e => hooks['tools/execute'](e, async () => ({}))
  await open({name:'read',arguments:{file_path:'north.txt'}})
  assert.match(hooks.guard(tool('F4')),/approved/)
  await open(tool('F3'))
  assert.equal(hooks.guard(tool('F5')),undefined)
  await open(tool('F5'))
  assert.match(hooks.guard(tool('F4')),/approved/)
})

test('automatic dispatch is visible in a zero-request two-level preview',t => {
  const {cwd,run}=fixture(t)
  const sources=['slow','js','py','mit','bsd'].map(name=>({name,kind:'github',repo:'example/'+name}))
  writeFileSync(join(cwd,'sources.json'),JSON.stringify(sources))
  const out=run('plan','--mock','--json','--file','north.txt','--sources','sources.json',
    '--discover','F1=F3,F4=F5,F6','核对项目和许可证')
  assert.equal(out.status,0,out.stderr)
  const g=out.stdout.trim().split('\n').map(s=>JSON.parse(s)).find(e=>e.type==='task_graph')
  assert.equal(g.usage.requests,0)
  assert.equal(g.estimate.dispatch.requested,'auto')
  assert.equal(g.estimate.choice,'ready')
  assert.deepEqual(g.nodes.map(n=>n.id),['F1','F2','decide-1','decide-1-2','answer'])
  assert.deepEqual(g.deferredInputs,['F3','F4','F5','F6'])
})

test('lite is opt-in and refuses mandatory policies without a fallback', () => {
  const cfg = {...base, files:[], sources:[{name:'index'},{name:'slow'}]}
  const task = '读取 index。另查 slow。'
  assert.equal(selectEngine('auto',task,cfg).engine,'ooo')
  assert.equal(selectEngine('lite',task,cfg).engine,'lite')
  for (const extra of [{branch:{}},{contract:{}},{costs:{}},{semantic:'independent'},{strategy:'dag'}]) {
    assert.throws(() => selectEngine('lite',task,{...cfg,...extra}), /cannot enforce/)
  }
  assert.throws(() => selectEngine('lite',task+'交付前请独立复核。',cfg), /mandatory-review/)
})

test('lite only opens explicitly named roots and reserves a continuation slot', () => {
  const config = {
    files: [], sources: ['west','slow','east','index'].map(name => ({name})),
    maxNodes: 6, costs: { maxParallel: 3 },
  }
  const roots = { trigger: 'F4', background: ['F2'], candidates: ['F1','F3'] }
  assert.deepEqual(liteRoots('读取 index。另查 slow。',config), roots)
  assert.deepEqual(liteRoots('Read index; Also check slow',config), roots)
  for (const task of ['读取 index。', '读取 index。另查 index。', '读取 index。另查 slow。另查 slow。',
    '读取 index。另查 slow 或 west。', '读取 index。另查 unknown。', '先读取 index。另查 slow。不要查 slow。',
    '举例。读取 index。另查 slow。', '读取 index。读取 east。另查 slow。']) {
    assert.throws(() => liteRoots(task,config), /[Ll]ite|Ambiguous|planner/)
  }
  const task = '读取 index。另查 slow。'
  for (const overrides of [{costs:{maxParallel:1}}, {maxNodes:4}, {files:['index']}, {files:['report']}]) {
    assert.throws(() => liteRoots(task,{...config,...overrides}))
  }
})

test('lite follows an unambiguous field and rejects missing or plural keys', () => {
  const once = fieldLookup('根据 service 名称只查对应资料。')
  const repeat = fieldLookup('根据每次返回的 next 中的名称选对应报告，逐笔查到 next 为空。')
  assert.deepEqual(once, {field:'service', repeat:false})
  assert.deepEqual(repeat, {field:'next', repeat:true})
  assert.equal(fieldLookup('根据 a 名称和根据 b 名称只查询匹配项。'), undefined)
  assert.equal(fieldLookup('根据 service 名称分析文档。'), undefined)
  assert.equal(nextName({service:'east'}, once), 'east')
  assert.equal(nextName({next:{west:'2.0'}}, repeat), 'west')
  for (const next of [{}, '', null]) assert.equal(nextName({next},repeat), null)
  for (const next of [{a:1,b:2}, 2, [], false, undefined]) assert.throws(() => nextName({next}, repeat))
  assert.throws(() => nextName(Object.create({next:'west'}), repeat))
  assert.throws(() => nextName({service:''}, once))
})

// A gated registry stub makes ordering, cleanup and owner checks deterministic.
function registry() {
  const log = []
  let worker, state = {status:'running'}
  function check(id,owner,op) {
    assert.equal(id,'job1')
    assert.equal(owner,'agent1')
    log.push(op)
  }
  return {
    log,
    start({owner,run}) {
      assert.equal(owner,'agent1')
      worker = run()
      worker.done.then(result => { state = result })
      return 'job1'
    },
    wait(id,ms,owner) {
      check(id,owner,'wait')
      return worker.done
    },
    get(id,owner) { check(id,owner,'get'); return state },
    read(id,owner) { check(id,owner,'read'); return state },
    kill(id,owner) { check(id,owner,'kill'); worker.cancel() },
    remove(id,owner) { check(id,owner,'remove'); assert.notEqual(state.status,'running') },
  }
}

test('lite Jobs register the owner waiter before executing and remove on settlement', async () => {
  const jobs = registry()
  const signal = new AbortController().signal
  assert.throws(() => startJob(jobs,undefined,'F2',signal,500,() => 'bad'))
  assert.throws(() => startJob(undefined,'agent1','F2',signal,500,() => 'bad'))
  const job = startJob(jobs,'agent1','F2',signal,500,() => {
    assert.deepEqual(jobs.log,['wait'])
    return 'evidence'
  })
  assert.deepEqual(jobs.log,['wait'])
  assert.equal(await job.result, 'evidence')
  assert.deepEqual(jobs.log,['wait','read','get','remove'])
  for (const run of [() => '  ', () => { throw Error('unexpected failure') }]) {
    const bad = registry()
    await assert.rejects(startJob(bad,'agent1','F3',signal,500,run).result, /background/)
    assert.equal(bad.log.at(-1),'remove')
  }
})

test('lite cancellation and waiter timeout drain the Job without reading partial data', async () => {
  for (const timeout of [true,false]) {
    const jobs = registry()
    const controller = new AbortController()
    const started = Promise.withResolvers()
    if (timeout) jobs.wait = async () => { await started.promise; return {status:'running'} }
    const job = startJob(jobs,'agent1','F2',controller.signal,500,async signal => {
      started.resolve()
      await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}))
      jobs.log.push('drained')
      signal.throwIfAborted()
    })
    await started.promise
    if (!timeout) controller.abort()
    await assert.rejects(job.result, /aborted|did not complete/)
    assert.ok(jobs.log.includes('kill'))
    assert.ok(!jobs.log.includes('read'))
    assert.deepEqual(jobs.log.filter(op => op !== 'get').slice(-2),['drained','remove'])
  }
})

if (process.env.OOO_TEST_INSTALLED === '1') {
  function liteFixture(t) {
    const {run,cwd} = fixture(t)
    const names = ['root','unused','slow','middle','end']
    const sources = names.map(name => ({kind:'test',name,file:name+'.test.mjs'}))
    writeFileSync(join(cwd,'sources.json'),JSON.stringify(sources))
    function set(name,row) {
      writeFileSync(join(cwd,name+'.test.mjs'),"import test from 'node:test'\n" +
        "test('PRIVATE_FIXTURE', () => { " + (row ? 'console.log('+JSON.stringify(row)+')' : 'throw Error("unused")') + ' })\n')
    }
    set('root','{"next":"middle"}')
    set('middle','{"next":{"end":1}}')
    set('end','{"next":{}}')
    set('slow','{"amount":2}')
    set('unused')
    const args = ['--mock','--engine','lite','--allow-tests','--sources','sources.json','--json','--max-requests','1']
    function invoke(mode,...opts) {
      const task = '读取 root。根据每次返回的 next 名称查对应资料，逐笔查到 next 为空。另查 slow。'
      const child = run(mode,...args,...opts,task)
      assert.doesNotMatch(child.stdout,/PRIVATE_FIXTURE/)
      return {child, events:child.stdout.trim().split('\n').filter(Boolean).map(row=>JSON.parse(row))}
    }
    return {invoke,set}
  }

  test('lite on Harness previews without tools, executes two data-dependent reads with one final request', t => {
    const {invoke} = liteFixture(t)
    for (const mode of ['plan','auto']) {
      const {child,events} = invoke(mode)
      assert.equal(child.status,0,child.stderr)
      const g = events.find(e => e.type === 'task_graph')
      assert.equal(g.engine,'lite')
      assert.equal(g.planningRequests,0)
      assert.equal(g.usage.requests,mode === 'auto' ? 1 : 0)
      assert.deepEqual(g.background,mode === 'auto' ? [{ref:'F3',status:'completed'}] : [])
      assert.deepEqual(g.attemptedInputs.sort(),mode === 'auto' ? ['F1','F3','F4','F5'] : [])
      assert.deepEqual(g.discoveries.map(d => [d.selector,d.selected,d.via]),
        mode === 'auto' ? [['F1','F4','field'],['F4','F5','field']] : [])
    }
    for (const args of [['--dispatch','ready'],['--semantic','independent'],['--no-inference']]) {
      assert.equal(invoke('plan',...args).child.status,1)
    }
  })

  test('lite on Harness completes the exclusive file read before starting the Job', t => {
    const {run,cwd} = fixture(t)
    writeFileSync(join(cwd,'index.json'),'{"choice":"west"}')
    const sources = ['east','west','base'].map(name => ({kind:'test',name,file:name+'.test.mjs'}))
    writeFileSync(join(cwd,'sources.json'),JSON.stringify(sources))
    for (const source of sources) writeFileSync(join(cwd,source.file),
      "import test from 'node:test'\ntest('PRIVATE_FIXTURE', () => console.log('passed'))")
    const child = run('auto','--mock','--json','--engine','lite','--allow-tests','--file','index.json',
      '--sources','sources.json','--max-requests','1','读取 index.json。根据 choice 名称只查对应资料。另查 base。')
    assert.equal(child.status,0,child.stderr)
    const g = child.stdout.trim().split('\n').map(s => JSON.parse(s)).find(e=>e.type==='task_graph')
    assert.deepEqual(g.attemptedInputs.sort(),['F1','F3','F4'])
    const [file] = g.timings
    assert.equal(file.id,'F1')
    assert.ok(g.timings.find(t => t.id==='F4').startMs >= file.startMs+file.durationMs)
    assert.doesNotMatch(child.stdout,/PRIVATE_FIXTURE/)
  })

  test('lite on Harness rejects unknown and repeated keys, ambiguous JSON, and failed Jobs before answering', t => {
    const {invoke,set} = liteFixture(t)
    const limited = invoke('auto','--max-spawn-depth','1')
    assert.equal(limited.child.status,1)
    const failure = limited.events.find(e => e.type === 'task_error')
    assert.ok(failure,limited.child.stderr)
    assert.equal(failure.attemptedInputs.includes('F5'),false)
    assert.equal(failure.usage.requests,0)
    for (const root of ['{"next":"missing"}','{"next":"root"}','{"next":"unused","next":"middle"}',null]) {
      if (root) set('root',root)
      else { set('root','{"next":"middle"}'); set('slow') }
      const {child,events} = invoke('auto')
      assert.equal(child.status,1,child.stdout)
      assert.equal(events.some(e => e.type === 'final'),false)
      const g = events.find(e => e.type === 'task_error')
      assert.ok(g,child.stderr)
      assert.equal(g.usage.requests,0)
      assert.equal(g.attemptedInputs.includes('F2'),false)
      assert.equal(g.background.length,1)
      assert.notEqual(g.background[0].status,'running')
      if (!root) assert.equal(g.background[0].status,'failed')
    }
  })
}

test('resident starts dependent reads before the independent job settles', async () => {
  const jobs = registry()
  const spec = residentPlan('读取 a.json。另查 d.json。按 next 选择 b.json、c.json。只返回 JSON k=末项#/v。')
  const slow = Promise.withResolvers()
  const called = []
  const rows = await collect(spec,async ({args}) => {
    const file = args.file_path
    called.push(file)
    if (file === 'd.json') return slow.promise
    if (file === 'a.json') return {next:'b'}
    assert.equal(file,'b.json')
    assert.ok(!jobs.log.includes('read'))
    slow.resolve({v:9})
    return {v:4}
  },jobs,'agent1',AbortSignal.timeout(2000))
  assert.equal(rows.get('第1层').v,4)
  assert.equal(rows.get('另查1').v,9)
  assert.equal(called.length,3)
  assert.equal(jobs.log.at(-1),'remove')
})

test('resident drains the sibling on ambiguity, tool failure and user cancellation', async () => {
  const spec = residentPlan('读取 a.json。另查 d.json。按 next 选择 b.json、c.json。只返回 JSON k=末项#/v。')
  for (const mode of ['ambiguity','denied','cancel']) {
    const jobs = registry()
    const controller = new AbortController()
    const gate = Promise.withResolvers()
    const done = collect(spec,async ({args},signal) => {
      if (args.file_path === 'd.json') {
        gate.resolve()
        if (mode === 'denied') throw Error('denied')
      } else {
        assert.equal(args.file_path,'a.json')
        await gate.promise
        if (mode === 'ambiguity') return {next:{b:1,c:1}}
      }
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}))
      jobs.log.push('drain')
      signal.throwIfAborted()
    },jobs,'agent1',controller.signal)
    await gate.promise
    if (mode === 'cancel') controller.abort()
    await assert.rejects(done, /denied|aborted|唯一/)
    assert.ok(jobs.log.includes('drain'))
    assert.equal(jobs.log.at(-1),'remove')
    assert.ok(!jobs.log.includes('read'))
  }
})
