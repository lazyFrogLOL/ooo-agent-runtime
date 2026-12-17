import { mkdtempSync, readFileSync, rmSync, writeFileSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { discoveryPolicy, mayDiscover, selectEngine } from './installed/engine.mjs'
import { checkedFiles, launchGraph } from './cli-common.mjs'

// A repeatable offline transport fixture. This plan deliberately leaves the
// second input for discovery during execution. Real runs receive no template.
function fixture(files) {
  const plan = {
    nodes: [
      { id: 'inspect', name: '分析材料', prompt: '提取可核对的事实', dependsOn: files.length ? ['F1'] : [] },
      { id: 'answer', name: '汇总结论', prompt: '根据证据回答用户问题', dependsOn: ['inspect'] },
    ], outputNode: 'answer',
  }
  return [
    { text: JSON.stringify(plan) },
    { toolCalls: [{ name: 'ooo_expand', arguments: {
      name: '追加核查', prompt: '独立核对关键事实', inputs: files.length > 1 ? ['F2'] : [],
    } }] },
    { text: '核查结果（模拟）' }, { text: '已结合追加核查（模拟）' },
    { text: '[mock] 已生成并执行任务图，包含一次运行中追加的核查。' },
    { match: '只分析已就绪的材料', text: '已先处理就绪输入（模拟）' },
    { match: '结合已提供的材料直接完成用户任务', text: '[mock] 直接回答，已读取全部指定材料。' },
  ]
}

function dispatchReport(planning, spans) {
  if (!planning.discoveries || !spans) return planning.discoveries
  const times = new Map(spans.map(s => [s.id,s]))
  const initial = Math.max(...planning.nodes.filter(n => n.kind === 'tool').map(n => times.get(n.id).settledAt))
  return planning.discoveries.map(d => {
    const wave = planning.discoveries.filter(p => p.level === d.level - 1)
    const barrier = wave.length ? Math.max(...wave.map(p => times.get(p.selected).settledAt)) : initial
    const child = times.get(d.selected)
    const trigger = times.get(d.selector)
    const decision = times.get(d.id)
    return { ...d, decisionMs:decision.settledAt - decision.startedAt,
      afterSelectorMs:child.startedAt - trigger.settledAt,
      beforeWaveMs:Math.max(0,barrier - child.startedAt),
      beforeBarrierMs:Math.max(0,initial - child.startedAt),
      overlapMs:Math.max(0,Math.min(child.settledAt,initial) - child.startedAt) }
  })
}

function report(trace, mode, mock) {
  const { planning, graph, budget, makespanMs, spawned } = trace
  const { startedAt, endedAt, outputNode, nodes, strategy, routeReason, planningRequests, repairReason } = planning
  // Keep raw file contents, tool results and model responses out of graph exports.
  return {
    version: 3, mode, mock, outputNode, strategy, routeReason, planningRequests, repairReason, workerEffort: planning.workerEffort,
    discoveries: dispatchReport(planning,trace.traces), isolatedWorkers: planning.isolatedWorkers, branch: planning.branch, inferred: planning.inferred, lengthCheck: planning.lengthCheck, validation: planning.validation,
    estimate: planning.discoveries ? { choice:planning.estimate.choice, parallel:planning.estimate.parallel, dispatch:planning.estimate.dispatch } : planning.estimate,
    timings: trace.traces?.map(({ id, kind, startedAt, settledAt }) => ({
      id, kind, startMs: startedAt - trace.startedAt, durationMs: settledAt - startedAt,
    })),
    deferredInputs: planning.deferredInputs ?? [], fusedTasks: planning.fusedTasks ?? [],
    nodes: nodes.map(({ id, kind, name, dependsOn, prompt }) => ({ id, kind, name, dependsOn, prompt })),
    ...graph ? { finalNodes: graph, spawned,
      finalOutputNode: graph.find(n => !graph.some(other => other.dependsOn.includes(n.id)))?.id } : {},
    planningMs: endedAt - startedAt, executionMs: makespanMs ?? 0,
    ...budget,
  }
}

function format(graph) {
  if (graph.engine === 'lite') return 'lite  ' + graph.routeReason + '  ' + graph.attemptedInputs.join(' → ')
  if (graph.engine === 'native') return 'native  ' + graph.engineDecision.reason
  const all = graph.finalNodes ?? graph.nodes
  const ordered = new Map()
  while (ordered.size < all.length) {
    const next = all.filter(n => !ordered.has(n.id) && n.dependsOn.every(id => ordered.has(id)))
    if (!next.length) throw Error('Invalid graph in execution trace')
    for (const node of next) ordered.set(node.id, node)
  }
  const lines = [...ordered.values()].map(n =>
    `  ${n.id}  ${n.name}${n.dependsOn.length ? '  ← ' + n.dependsOn.join(', ') : ''}`)
  if (graph.fusedTasks.length) lines.push('为补查合并任务  ' + graph.fusedTasks.join(', '))
  if (graph.deferredInputs.length) lines.push('条件输入  ' + graph.deferredInputs.join(', '))
  if (graph.lengthCheck) {
    const { original, revised, limit } = graph.lengthCheck
    const length = revised ?? original
    lines.push(`篇幅 ${length} / ${limit} 字符${length > limit ? '（仍超限）' : ''}`)
  }
  for (const d of graph.discoveries ?? []) lines.push('动态选择  ' + d.selector + ' → ' + (d.selected ?? d.candidates.join(' / ')))
  const cost = graph.estimate
  if (cost?.dispatch) {
    const d = cost.dispatch
    lines.push('调度 ' + d.choice + '，预计乱序 ' + d.readyMs + ' ms，等齐 ' + d.batchMs + ' ms，最低收益 ' + d.minSavingMs + ' ms')
  }
  if (graph.branch) lines.push(`条件分支 ${graph.branch.selector} → ${graph.branch.selected ?? graph.branch.status}`)
  if (cost?.split && !graph.branch && !graph.discoveries) lines.push(`预计一次汇总 ${cost.directMs} ms，提前分析 ${cost.split.splitMs} ms，选择 ${cost.choice}`)
  if (graph.validation?.audit === 'pending') lines.push('交付前需模型复核')
  else if (graph.validation) lines.push(`答案校验 ${graph.validation.passed ? '通过' : '仍有偏差'}，共 ${graph.validation.attempts.length} 次`)
  if (graph.repairReason) lines.push('已重新规划  ' + graph.repairReason)
  return [(graph.mock ? '[mock] ' : '') + graph.strategy + '  ' + graph.routeReason, ...lines,
    '输出节点  ' + (graph.finalOutputNode ?? graph.outputNode)].join('\n')
}

async function main(host, tsx, action, args) {
  const installed = host === '--installed'
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    'max-spawn-depth':{type:'string'}, 'max-spawned-calls':{type:'string'}, discover:{ type:'string', multiple:true, default:[] }, dispatch:{ type:'string' },
    engine: { type: 'string' }, branch: { type: 'string' }, semantic: { type: 'string' },
    'no-calibration': { type: 'boolean' }, 'no-inference': { type: 'boolean' },
    sources: { type: 'string' }, costs: { type: 'string' }, contract: { type: 'string' }, schema: { type: 'string' },
    'allow-tests': { type: 'boolean' }, 'allow-proxy-dns': { type: 'boolean' },
    'max-requests': { type: 'string' }, strategy: { type: 'string' },
    'max-output-tokens': { type: 'string' }, 'max-tokens': { type: 'string' },
    'max-repairs': { type: 'string' }, 'timeout-ms': { type: 'string' },
    file: { type: 'string', multiple: true, default: [] },
    model: { type: 'string' }, graph: { type: 'string' }, 'max-nodes': { type: 'string', default: '16' },
    help: { type: 'boolean' }, mock: { type: 'boolean' }, json: { type: 'boolean' },
  } })
  if (values.help) {
    console.log(`Usage: ./ooo ${installed ? 'harness ' : ''}${action} [--file FILE]... [--model ID] [--max-nodes N] [--max-requests N] [--graph NEW.json] [--json] [--mock] "task"`)
    if (installed) console.log('Runs the installed Harness CLI in a temporary profile. No session resume.')
    if (installed) console.log('--engine auto|native|ooo|lite. Lite uses one named trigger, independent Jobs and just-in-time reads. Auto uses the stock loop for open tasks and OOO for policies, structured results or approved external tools.')
    console.log('--discover auto infers dependencies from task and approved names. Manual chain: --discover F1=F3,F4=F5,F6. Repeat for independent groups.')
    console.log('--dispatch auto|ready|batch. Auto compares estimated durations. Depth defaults to 2 (--max-spawn-depth 1..4, --max-spawned-calls 1..16).')
    console.log('--sources inputs.json adds approved public HTTPS, GitHub, read-only MCP and Node tests (requires --allow-tests).')
    console.log('--allow-proxy-dns additionally trusts 198.18.0.0/15 from a local DNS proxy. Never use on untrusted networks.')
    console.log('--branch file.json enforces an exclusive local branch. The selector is the only initial input.')
    console.log('--semantic auto|local|model|independent. Independent extracts source facts blind to the draft before auditing. Auto adds a model audit for explicitly requested independent review. Local never does.')
    console.log('Use --no-inference to disable additional local answer rules. Explicit --schema or --contract takes precedence.')
    console.log('Uses local latency history under .ooo. --no-calibration or --costs disables reading and learning.')
    console.log('--costs profile.json sets latency estimates. --contract checks.json or --schema draft07.json validates final output.')
    console.log('--strategy adaptive|dag|direct. Direct reads all inputs unless protected by a branch rule. Direct preview uses no model.')
    console.log('In DAG mode the provider receives the task and file names. Execution sends selected contents.')
    console.log('--max-requests counts planning, repairs and execution. --max-repairs 0|1 (default 1).')
    console.log('--max-output-tokens 8192 limits generated tokens across calls. --max-tokens 32768 stops on reported total.')
    console.log('--timeout-ms 120000 includes planning and execution. --max-nodes counts reads, reasoning and continuations.')
    console.log('--mock defaults to a fixed local DAG. Use --strategy adaptive to test local routing. --graph saves the graph without raw tool results.')
    return
  }
  if (values.model !== undefined && !/^[a-z0-9][a-z0-9._:/-]*$/i.test(values.model)) throw Error('Invalid model ID')
  const task = positionals.join(' ').trim()
  if (!task || task === '-') throw Error(`Provide the task as text. See ./ooo ${action} --help`)
  const previewDiscovery = values.discover.length || values.dispatch || /^请?先并行(?:读取|查询|调用)\s*F\d+/.test(task)
  const strategy = values.strategy ?? (values.mock && !values.engine && !previewDiscovery ? 'dag' : 'adaptive')
  if (!['direct', 'dag', 'adaptive'].includes(strategy)) throw Error('Expected --strategy adaptive, direct or dag')
  function limit(key, fallback, max, min = 1) {
    const n = values[key] === undefined ? fallback : Number(values[key])
    if (!Number.isInteger(n) || n < min || n > max || values[key] === '') throw Error(`Expected --${key} from ${min} to ${max}`)
    return n
  }
  const maxNodes = limit('max-nodes', 16, 48)
  const limits = {
    maxSpawnDepth:limit('max-spawn-depth',2,4), maxSpawnedCalls:limit('max-spawned-calls',4,16),
    maxNodes, maxRequests: limit('max-requests', maxNodes + 1, 49, strategy === 'dag' ? 2 : 1),
    maxRepairs: limit('max-repairs', 1, 1, 0), timeoutMs: limit('timeout-ms', 120000, 3600000),
    maxOutputTokens: limit('max-output-tokens', 8192, 1000000), maxTokens: limit('max-tokens', 32768, 10000000),
  }
  if (values.graph !== undefined && (!values.graph || existsSync(values.graph))) throw Error('Provide a new graph file path')
  const files = checkedFiles(values.file, { metadataOnly: true })
  function readConfig(path) {
    const [file] = checkedFiles([path])
    return JSON.parse(readFileSync(file, 'utf8'))
  }
  if (values.contract !== undefined && values.schema !== undefined) throw Error('Choose --contract or --schema')
  const contract = values.schema !== undefined ? { schema: readConfig(values.schema) }
    : values.contract !== undefined ? readConfig(values.contract) : undefined
  const costs = values.costs !== undefined ? readConfig(values.costs) : undefined
  const sources = values.sources !== undefined ? readConfig(values.sources) : []
  if (!Array.isArray(sources) || files.length + sources.length > 32) throw Error('Expected at most 32 inputs')
  if (values.mock && action === 'auto' && sources.some(s => s.kind !== 'test')) throw Error('Mock execution cannot call remote sources')
  if (sources.some(s => s.kind === 'test') && !values['allow-tests']) throw Error('Trusted Node tests require --allow-tests')
  const calibration = values.mock || values['no-calibration'] || costs !== undefined ? undefined : installed ? 'installed' : 'pinned'
  const branch = values.branch === undefined ? undefined : readConfig(values.branch)
  const semantic = values.semantic ?? (values.mock ? 'local' : 'auto')
  const count = files.length + sources.length
  const infer = !values['no-inference']
  const force = values.discover.includes('auto')
  if (force && (values.discover.length !== 1 || count < 3 || !infer || branch || strategy !== 'adaptive')) {
    throw Error('Automatic discovery requires inference, adaptive strategy, at least three inputs and no other policy')
  }
  const explicit = force ? [] : values.discover
  const local = !force && discoveryPolicy(task, explicit, undefined, count, infer)
  const auto = force || (!local && infer && !branch && strategy === 'adaptive' && mayDiscover(task,count))
  if (auto && values.dispatch !== undefined && !['auto','ready','batch'].includes(values.dispatch)) throw Error('Invalid dispatch')
  const inferDispatch = auto ? values.dispatch ?? 'auto' : undefined
  const discovery = auto ? undefined : discoveryPolicy(task,explicit,values.dispatch,count,infer)
  if (values.engine === 'lite' && (values.discover.length || values.dispatch || discovery || !infer)) throw Error('Lite needs implicit routing, no --dispatch or --discover')
  if (auto && values.mock && values.engine !== 'lite') throw Error('Dependency inference requires a model. For offline preview supply explicit --discover groups')
  if (discovery) {
    const depths = discovery.groups.map(g => 1 + (g.then?.length ?? 0))
    if (Math.max(...depths) > limits.maxSpawnDepth || depths.reduce((a,b) => a+b,0) > limits.maxSpawnedCalls) throw Error('Discovery exceeds spawn limits')
  }
  if (discovery && (branch !== undefined || strategy !== 'adaptive')) throw Error('Discovery requires adaptive strategy and no --branch')
  if (discovery && values.mock && action === 'auto') throw Error('Use plan --mock to preview discovery. Execution needs a real decision')
  const extensions = { inferDispatch: values.engine === 'lite' ? undefined : inferDispatch, discovery, branch, semantic, contract, costs, sources, calibration, inference: !values['no-inference'], allowTests: !!values['allow-tests'], allowProxyDns: !!values['allow-proxy-dns'] }
  const workspace = process.cwd()
  const mode = action === 'plan' ? 'preview' : 'execute'
  if (!['auto','local','model','independent'].includes(semantic)) throw Error('Unknown --semantic mode')
  const requested = values.engine ?? (installed && !values.mock ? 'auto' : 'ooo')
  if (!installed && requested !== 'ooo') throw Error('--engine auto/native/lite requires the installed Harness')
  const engineDecision = selectEngine(requested, task, { ...extensions, ...limits, files, strategy })
  const { engine } = engineDecision
  const native = engine === 'native'
  const meta = { engine, engineDecision }
  if (native && mode === 'preview') {
    const graph = { ...meta, version:3, mode, strategy:engine, discovery, limits, usage:{requests:0,reported:0,inputTokens:0,outputTokens:0} }
    if (values.graph) writeFileSync(values.graph, JSON.stringify(graph,null,2)+'\n',{flag:'wx',mode:0o600})
    if (values.json) {
      console.log(JSON.stringify({ type:'task_graph', ...graph }))
      console.log(JSON.stringify({ type:'final', text:format(graph) }))
    } else console.log(format(graph))
    return
  }
  if (native && values.mock) throw Error('Use plan for native preview. Mock execution requires --engine ooo')
  const dir = mkdtempSync(join(tmpdir(), 'ooo-plan-'))
  try {
    const tracePath = join(dir, 'trace.json')
    const failureTracePath = join(dir, 'failed.json')
    const inputBytes = files.reduce((size, file) => size + statSync(file).size, 0)
    const launch = installed ? (await import('./installed/launch.mjs')).launchInstalled : launchGraph
    const child = await launch({
      host, tsx, dir, task, model: values.model, json: true, capture: true,
      settings: { engine, agents: [], planner: { mode, files, inputBytes, strategy, ...limits, ...extensions, tracePath, failureTracePath, workspace } },
      script: values.mock ? engine === 'lite' ? [{text:'[mock] lite'}] : fixture([...files, ...sources]) : undefined,
    })
    const receipt = native && existsSync(tracePath) ? JSON.parse(readFileSync(tracePath, 'utf8')) : undefined
    const incomplete = native && discovery && discovery.groups.some(g =>
      [g.candidates,...(g.then ?? [])].some(ids => ids.filter(ref => receipt?.attemptedInputs?.includes(ref)).length !== 1))
    if (native && (incomplete || child.error || child.status !== 0 || receipt?.failure || !receipt?.usage?.reported
      || receipt.usage.requests !== receipt.usage.reported || receipt.executionMs > limits.timeoutMs)) {
      if (values.json) console.log(JSON.stringify({ type:'task_error', ...meta, ...receipt }))
      throw child.error ?? Error(receipt?.failure ?? 'Native run incomplete or over deadline')
    }
    if (child.error) throw child.error
    if (child.status !== 0) {
      if (existsSync(failureTracePath)) {
        const { strategy, routeReason, estimate, discoveries, branch, inferred, validation, attemptedInputs, lengthCheck, elapsedMs, budget, background, timings, planningRequests } = JSON.parse(readFileSync(failureTracePath, 'utf8'))
        if (values.json) console.log(JSON.stringify({ type: 'task_error', ...meta, strategy, routeReason, estimate, discoveries, branch, inferred, validation, attemptedInputs, lengthCheck, elapsedMs, background, timings, planningRequests, ...budget }))
        console.error(`失败前模型请求 ${budget.usage.requests} 次，已上报 ${budget.usage.reported} 次，输入 ${budget.usage.inputTokens} / 输出 ${budget.usage.outputTokens} tokens`)
      }
      if (child.stdout) {
        for (const line of child.stdout.trim().split('\n')) {
          const event = JSON.parse(line)
          if (event.phase === 'turn_end' && event.reason?.kind === 'error') console.error(event.reason.error.message)
        }
      }
      process.exitCode = child.status ?? 1
      return
    }
    const events = child.stdout.trim().split('\n').map(line => JSON.parse(line))
    const last = events.at(-1)
    if (last?.type !== 'final' || !last.text?.trim()) throw Error('Missing final answer')
    const graph = engine === 'lite' ? { ...meta, version:3, mode, strategy:engine, ...JSON.parse(readFileSync(tracePath,'utf8')) }
      : native ? { ...meta, version:3, mode, strategy:engine, ...receipt }
      : { ...meta, ...report(JSON.parse(readFileSync(tracePath, 'utf8')), mode, !!values.mock) }
    if (values.graph) writeFileSync(values.graph, JSON.stringify(graph, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
    if (values.json) {
      for (const event of events.slice(0, -1)) {
        if (!native && event.type !== 'thinking') console.log(JSON.stringify(event))
      }
      console.log(JSON.stringify({ type: 'task_graph', ...graph }))
      console.log(JSON.stringify(last))
    } else {
      if (mode === 'preview') console.log(format(graph))
      else {
        console.error(format(graph))
        console.log(last.text)
      }
      const usage = graph.usage
      console.error(`模型请求 ${usage.requests} 次，已上报 ${usage.reported} 次，输入 ${usage.inputTokens} / 输出 ${usage.outputTokens} tokens`)
      if (!values.mock && !installed) console.error('会话 ' + events.find(event => event.type === 'session')?.sessionId)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

try {
  await main(...process.argv.slice(2, 5), process.argv.slice(5))
} catch (error) {
  console.error('ooo:', error.message)
  process.exitCode = 1
}
