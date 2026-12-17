/**
 * Execute a trusted static graph or a validated model-generated plan.
 *
 * A second execution path for {@link ReactLoopAgent}: when the plugin config
 * carries a `dag`, the first turn executes that declared task graph through
 * {@link runOutOfOrder} instead of the conversational step loop. TOOL nodes
 * run through the real tool runtime pipeline (prepare → dispatch →
 * finalize/finish, the same path `tool-calls.ts` uses); REASON nodes are
 * one-shot model requests serialized on the scheduler's single agent core,
 * each receiving its dependencies' results as context.
 *
 * Instrumentation is a side-channel trace JSON (`dag.tracePath`), NOT session
 * events: `Session.append()` cannot mark events `ignorable`, so custom
 * `ooo/*` log entries would make the session unresumable for any reader that
 * does not know the type. The turn still emits the standard `turn/start` /
 * `turn/end` pair, so the session log stays valid.
 *
 * @module dsh-ooo-loop/dag
 */

import { realpath, stat, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEventMap } from '@deepseek-ai/dsh-session'
import {
  assembleAssistantStream, AssistantStreamAccumulator, createAssistantMessage, createUserMessage,
  type GenerateOptions, type LlmCallConfig, type PreparedLlmCall, type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { runToolNode, toolMode, visibleTools } from './dag-tools.ts'
import { z } from 'zod'
import { runOutOfOrder, TaskGraph, type NodeTrace, type OooNode } from './scheduler.ts'
import { localHistory, observe, workload } from './calibration.ts'
import { auditInstruction, needsAudit, needsReference, referenceInputs, referenceInstruction, referenceQuotes, verdict } from './audit.ts'
import { numericPairs, numericRule, numericValues } from './numeric-choice.ts'
import { discoveryPlan, decisionInstruction, resolveDecision, UnmatchedQuote, discoveryInstructions, inferPolicy } from './discovery.ts'
import { isolatedWorkers, branchRule, evaluate, type Branch } from './branches.ts'
import { answerChecker, type Validation } from './answer-check.ts'
import { PlanBudget, type RequestLimit } from './plan-budget.ts'
import { validatePlan, type DagConfig, type DagNodeConfig } from './graph-config.ts'
import {
  inputNode, chooseStrategy, compilePlan, directPlan, familyOf, RepairablePlanError, expansionTool, expandSubtasks,
  lengthConstraint, measuredLength, plannerInstructions, workerEffort, workerInstructions,
  type PlannerConfig, type PlanningRecord,
} from './planner.ts'

export { DAG_CONFIG_SCHEMA, type DagNodeConfig, type DagConfig } from './graph-config.ts'

/** A tool call a REASON node's model emitted mid-DAG — a spawn request. */
export interface SpawnedCall {
  readonly id: string
  readonly name: string
  /** Raw JSON arguments, exactly as the model produced them. */
  readonly arguments: string
}

/**
 * Every node's result. A REASON node that emitted tool calls is only
 * provisionally done: its text is the partial conclusion, and `toolCalls`
 * drives the spawn of tool nodes plus a continuation (see runDagTurn).
 */
export interface NodeResult {
  readonly text: string
  readonly toolCalls?: readonly SpawnedCall[]
  readonly usage?: TokenUsage
}

/** The trace artifact one DAG turn writes to `dag.tracePath`. */
export interface DagTraceFile {
  readonly startedAt: number
  readonly endedAt: number
  readonly makespanMs: number
  /** Wall time the single agent core spent on REASON nodes. */
  readonly coreBusyMs: number
  readonly traces: readonly NodeTrace[]
  readonly spawned: readonly string[]
  /** Per-node result text, keyed by node id. */
  readonly results: Record<string, string>
  /** Missing entries mean the provider did not report usage for this request. */
  readonly usageByNode: Record<string, TokenUsage>
  /** Generated graphs retain the accepted plan and the actual final dependencies. */
  readonly budget?: ReturnType<PlanBudget['snapshot']>
  readonly planning?: PlanningRecord
  readonly graph?: Pick<DagNodeConfig, 'id' | 'kind' | 'name' | 'dependsOn'>[]
}

type DagAnswer = Omit<SessionEventMap['assistant/message'], 'turn' | 'step'>

interface Dependency {
  id: string
  name: string
  result: string
  call?: { id: string; name: string; arguments: DagNodeConfig['arguments'] }
}

/**
 * Execute one REASON node as a one-shot model request. Dependency results
 * ride in the user message, so a scripted adapter can match on the prompt
 * and a real model sees the same content a conversational loop would feed it.
 * Tool-call blocks are collected into the result instead of being executed
 * inline — executing them as spawned nodes is what keeps the core free.
 */
class WorkerCutoff extends Error {}
class EmptyAnswer extends Error {}

export async function runReasonNode(
  ctx: Context,
  config: DagNodeConfig,
  deps: readonly Dependency[],
  route: { config: LlmCallConfig; preparedCall?: PreparedLlmCall },
  sessionId: GenerateOptions['sessionId'],
  signal: AbortSignal,
  tools: GenerateOptions['tools'],
  input: GenerateOptions['messages'],
  capture?: AssistantStreamAccumulator,
  system?: string,
  meter?: { budget: PlanBudget; limit: RequestLimit },
  reminder?: string,
): Promise<NodeResult> {
  const instruction = config.prompt ?? config.name
  const text = deps.length === 0 ? instruction
    : instruction + '\n\nDependency data (JSON):\n' + JSON.stringify(deps)
  const message = createUserMessage({
    content: [{ type: 'text', text: reminder ? text + '\n\n' + reminder : text }],
    source: { kind: 'user' },
  })
  const request: GenerateOptions = {
    ...route.config,
    ...sessionId === undefined ? {} : { sessionId },
    messages: [...input, message],
    ...system === undefined ? {} : { system },
    ...tools !== undefined && tools.length > 0 ? { tools } : {},
    signal,
  }
  signal.throwIfAborted()
  const charge = meter?.budget.begin(config.id, meter.limit)
  const stream = route.preparedCall?.stream(request) ?? ctx.llm.stream(request)
  let output = ''
  const toolCalls: SpawnedCall[] = []
  let finished = false
  let usage: TokenUsage | undefined
  const open = new Map<number, string>()
  const callIds = new Set<string>()
  for await (const chunk of stream) {
    signal.throwIfAborted()
    if (finished) throw new Error(`dag node "${config.id}": chunk after finish`)
    capture?.push({ time: Date.now(), chunk })
    if (chunk.type === 'usage') {
      usage = { ...chunk.usage }
      charge?.receipt(usage)
    }
    if (chunk.type === 'block-start') {
      if (open.has(chunk.index)) throw new Error(`dag node "${config.id}": duplicate block start`)
      open.set(chunk.index, chunk.blockType)
    }
    if (chunk.type === 'tool-call-delta' || chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
      charge?.firstToken()
      const kind = chunk.type.slice(0, -'-delta'.length)
      const expected = open.get(chunk.index)
      if (expected && expected !== kind) throw new Error(`dag node "${config.id}": mismatched block delta`)
      open.set(chunk.index, kind)
    }
    if (chunk.type === 'finish') {
      if (open.size || (chunk.reason.kind === 'tool-calls' && !toolCalls.length)) {
        throw new Error(`dag node "${config.id}": incomplete model finish (${chunk.reason.kind})`)
      }
      if (chunk.reason.kind !== 'stop' && chunk.reason.kind !== 'tool-calls') {
        if (chunk.reason.kind === 'max-tokens' && !toolCalls.length && usage && !open.size && meter?.limit.stage === 'reason') {
          throw new WorkerCutoff('dag node "' + config.id + '": unsuccessful model finish (max-tokens)')
        }
        const detail = chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted'
          ? ` [${chunk.reason.failure.code}] ${chunk.reason.failure.message}` : ''
        throw new Error(`dag node "${config.id}": unsuccessful model finish (${chunk.reason.kind})${detail}`)
      }
      finished = true
    }
    if (chunk.type !== 'block-end') continue
    const expected = open.get(chunk.index)
    if (expected && expected !== chunk.block.type) throw new Error(`dag node "${config.id}": mismatched block end`)
    open.delete(chunk.index)
    if (chunk.block.type === 'text') output += chunk.block.text
    if (chunk.block.type === 'tool-call') {
      if (!chunk.block.id || callIds.has(chunk.block.id)) {
        throw new Error(`dag node "${config.id}": missing or duplicate tool call id`)
      }
      callIds.add(chunk.block.id)
      toolCalls.push({ id: chunk.block.id, name: chunk.block.name, arguments: chunk.block.arguments })
    }
  }
  signal.throwIfAborted()
  if (!finished) throw new Error(`dag node "${config.id}": missing model finish`)
  if (!toolCalls.length && !output.trim()) {
    const Failure = usage && meter?.limit.stage === 'reason' ? EmptyAnswer : Error
    throw new Failure(`dag node "${config.id}": empty model response`)
  }
  return { text: output, ...toolCalls.length > 0 ? { toolCalls } : {}, ...usage ? { usage } : {} }
}

interface DagRuntime {
  ctx: Context
  provider: string
  model: string
  signal: AbortSignal
  /** Host tool concurrency limit; defaults to the scheduler limit for direct callers. */
  maxParallelTools?: number
  prepareRequest?: (limit?: RequestLimit, signal?: AbortSignal) => Promise<{ config: LlmCallConfig; preparedCall?: PreparedLlmCall }>
  sessionId?: GenerateOptions['sessionId']
  input?: GenerateOptions['messages']
  onAnswer?: (answer: DagAnswer) => void
}

export function capturedAnswer(capture: AssistantStreamAccumulator, route: LlmCallConfig): DagAnswer {
  const stream = [...capture.snapshot()]
  const assembled = assembleAssistantStream(stream)
  const message = createAssistantMessage({
    content: assembled.blocks(),
    source: {
      provider: route.provider, model: route.model,
      ...assembled.replayState !== undefined ? { replayState: assembled.replayState } : {},
    },
  })
  return { message, stream, ...assembled.usage === undefined ? {} : { usage: assembled.usage } }
}

function requireInputs(ctx: Context, nodes: DagNodeConfig[]): void {
  for (const node of nodes) {
    if (node.kind === 'tool' && !visibleTools(ctx).some(tool => tool.name === node.tool)) {
      throw new Error('planner requires a visible ' + String(node.tool) + ' tool for the selected inputs')
    }
  }
}

type GeneratedPlan = ReturnType<typeof compilePlan>
type PlannedRun = {
  config: PlannerConfig
  planning: PlanningRecord
  budget: PlanBudget
  attemptedInputs: string[]
  branch: Branch | undefined
  audit: boolean
  independent: boolean
  request: string
  checker: ReturnType<typeof answerChecker>
  length: ReturnType<typeof lengthConstraint>
}

async function routeFor(runtime: DagRuntime, limit?: RequestLimit) {
  const route = runtime.prepareRequest
    ? await runtime.prepareRequest(limit, runtime.signal)
    : { config: { provider: runtime.provider, model: runtime.model, ...limit ? { maxTokens: limit.maxTokens } : {} } }
  runtime.signal.throwIfAborted()
  if (limit && (route.config.maxTokens === undefined || route.config.maxTokens > limit.maxTokens)) {
    throw new Error('host did not bind the output token limit')
  }
  return route
}

/** Validate or regenerate once. No file reads, partial plan execution or
 * general-purpose tools are admitted during either attempt. */
async function generatePlan(
  runtime: DagRuntime, config: PlannerConfig, budget: PlanBudget, preview: boolean, reviews: number,
) {
  const { ctx, signal } = runtime
  let repairReason: string | undefined
  for (let i = 0; ; i++) {
    const limit = budget.allowance(i ? 'repair' : 'plan', preview ? 0 : 1 + reviews)
    const route = await routeFor(runtime, limit)
    const capture = preview ? new AssistantStreamAccumulator() : undefined
    const instruction = i
      ? '上一次计划未通过结构校验。错误信息仅供诊断：' + JSON.stringify(repairReason)
        + '。重新根据原始任务输出完整 JSON，每个节点都必须包含正确的 dependsOn 数组，不能丢失文件依赖或条件。'
      : '为上面的用户任务生成执行计划。仅返回指定的 JSON。'
    const proposal = await runReasonNode(ctx, {
      id: 'planner', name: instruction, kind: 'reason', arguments: {}, dependsOn: [],
    }, [], route, runtime.sessionId, signal, [], runtime.input ?? [], capture,
    plannerInstructions({ ...config, maxRequests: (config.maxRequests ?? config.maxNodes + 1) - i }),
    { budget, limit })
    if (proposal.toolCalls) throw new Error('planner cannot invoke tools')
    try {
      const dag = compilePlan(proposal.text, config, i + 1)
      return {
        dag, planningRequests: i + 1,
        ...repairReason ? { repairReason } : {},
        ...proposal.usage ? { usage: proposal.usage } : {},
        ...capture ? { answer: capturedAnswer(capture, route.config) } : {},
      }
    } catch (error) {
      const required = i + 2 + (preview ? 0 : 1)
      if (!(error instanceof RepairablePlanError) || i >= config.maxRepairs
        || required > (config.maxRequests ?? config.maxNodes + 1)) throw error
      repairReason = error.message.slice(0, 320)
    }
  }
}

// The direct route has a locally known graph. A preview should cost zero calls.
function conditionalPlan(config: PlannerConfig, branch: Branch): GeneratedPlan {
  const selector = inputNode(config, branch.rule.selector)
  if (config.maxNodes < 2) throw new Error('conditional plan exceeds node budget')
  return {
    tracePath: config.tracePath, outputNode: 'answer', deferredInputs: branch.record.candidates,
    nodes: [selector, { id: 'answer', name: '条件核对与交付', kind: 'reason', useInput: true, spawnTools: [],
      prompt: '结合已提供的材料直接完成用户任务。条件已由执行器核查。只使用实际返回的分支证据。',
      arguments: {}, dependsOn: [selector.id] }],
    maxSpawnDepth: config.maxSpawnDepth, maxSpawnedCalls: config.maxSpawnedCalls,
  }
}

function directPreview(dag: GeneratedPlan, runtime: DagRuntime): DagAnswer {
  return previewAnswer(JSON.stringify({ outputNode: dag.outputNode, nodes: dag.nodes }),runtime)
}

export function previewAnswer(text: string, runtime: DagRuntime): DagAnswer {
  const capture = new AssistantStreamAccumulator()
  const time = Date.now()
  capture.push({ time, chunk: { type: 'block-start', index: 0, blockType: 'text' } })
  capture.push({ time, chunk: { type: 'text-delta', index: 0, text } })
  capture.push({ time, chunk: { type: 'block-end', index: 0, block: { type: 'text', text } } })
  capture.push({ time, chunk: { type: 'finish', reason: { kind: 'stop' } } })
  return capturedAnswer(capture, { provider: runtime.provider, model: runtime.model })
}

async function discover(runtime: DagRuntime, config: PlannerConfig, budget: PlanBudget, reviews: number, task:string) {
  const pairs = numericPairs(config,task)
  const reserve = config.mode === 'preview' ? 0 : 2 + reviews
  if (config.discovery || config.branch || config.strategy !== 'adaptive' || !config.maxSpawnDepth || !config.maxSpawnedCalls
    || config.maxNodes < 4 || config.files.length + config.sources.length < 3) throw new Error('incompatible discovery request')
  for (let i = 0; ; i++) {
    const limit = budget.allowance(i ? 'repair' : 'plan', reserve)
    limit.maxTokens = Math.min(limit.maxTokens, 512)
    const route = await routeFor(runtime,limit)
    const output = await runReasonNode(runtime.ctx, {
      id:'discover', name:i ? '上一方案无效。重新检查所有输入的唯一归属、角色与层次。' : '列出依赖关系。只返回 JSON。',
      kind:'reason', arguments:{}, dependsOn:[],
    }, [], route, runtime.sessionId, runtime.signal, [], runtime.input ?? [], undefined,
    discoveryInstructions(config,pairs), { budget, limit })
    if (output.toolCalls || !output.usage) throw new Error('invalid dependency proposal')
    try {
      const discovery = inferPolicy(output.text, config, pairs)
      return { discovery, planningRequests:i + 1, ...i ? { repairReason:'invalid dependency proposal' } : {} }
    } catch {
      if (i >= config.maxRepairs || budget.snapshot().limits.maxRequests < i + 2 + reserve) {
        throw new Error('cannot infer safe dependencies. Provide explicit --discover groups')
      }
    }
  }
}

export async function runPlannedTurn(runtime: DagRuntime, config: PlannerConfig): Promise<void> {
  const startedAt = Date.now()
  const deadline = new AbortController()
  const timer = setTimeout(() => { deadline.abort(new Error('task time budget exceeded')) }, config.timeoutMs)
  const signal = AbortSignal.any([runtime.signal, deadline.signal])
  const bounded = { ...runtime, signal }
  const request = (runtime.input ?? []).flatMap(m => m.role === 'user'
    ? m.content.flatMap(b => b.type === 'text' ? [b.text] : []) : []).join('\n')

  const audit = needsAudit(config, request)
  const independent = needsReference(config, request)
  const reviews = Number(audit) + Number(independent)
  // Reserve the required review before considering splits or planning repairs.
  let routing = audit ? { ...config, maxRequests: (config.maxRequests ?? config.maxNodes + 1) - reviews } : config
  let history = config.inferDispatch ? undefined : localHistory(config, runtime.provider, runtime.model)
  let decision = config.discovery || config.inferDispatch ? undefined
    : chooseStrategy(routing, request, runtime.maxParallelTools, history?.samples)
  const effort = workerEffort(decision?.estimate.choice === 'planner' ? 'dag' : 'direct', request)
  const budget = new PlanBudget(config, effort)
  let branch: Branch | undefined
  let inferred: PlanningRecord['inferred']
  let validation: Validation | undefined
  const attemptedInputs: string[] = []
  let record: PlanningRecord | undefined
  try {
    signal.throwIfAborted()
    const preview = config.mode === 'preview'
    branch = branchRule(config, request)
    if (branch && config.discovery) throw new Error('branch and discovery are mutually exclusive')
    const inferredPlan = config.inferDispatch && !branch ? await discover(bounded,config,budget,reviews,request) : undefined
    if (inferredPlan) {
      config = { ...config, discovery:inferredPlan.discovery }
      routing = { ...routing, discovery:inferredPlan.discovery }
      history = localHistory(config, runtime.provider, runtime.model)
    }
    decision ??= chooseStrategy(routing, request, runtime.maxParallelTools, history?.samples)
    const discovery = config.discovery ? discoveryPlan(config, id => inputNode(config, id), decision.estimate.choice === 'batch') : undefined
    if (branch && config.strategy !== 'dag') {
      decision.estimate.choice = 'conditional'
      decision.strategy = 'dag'
      decision.routeReason = '本地条件判断，只读取命中的分支'
    }
    const checker = answerChecker(config, request, branch)
    inferred = checker.inferred
    validation = checker.validation
    if (independent && !config.files.length && !config.sources.length) throw new Error('independent review requires source evidence')
    if (!preview && audit && (routing.maxRequests ?? 0) < (decision.estimate.choice === 'planner' ? 2 : 1)) {
      throw new Error('request budget cannot cover mandatory review')
    }
    if (audit) validation.audit = 'pending'
    const { choice, split } = decision.estimate
    const generated = discovery ? { dag:discovery.dag as GeneratedPlan, planningRequests:inferredPlan?.planningRequests ?? 0,
      ...inferredPlan?.repairReason ? { repairReason:inferredPlan.repairReason } : {} }
      : choice === 'conditional' && branch
        ? { dag: conditionalPlan(config, branch), planningRequests: 0 }
        : choice !== 'planner'
          ? { dag: directPlan(config, choice === 'split' ? split?.early : []) as GeneratedPlan, planningRequests: 0 }
          : await generatePlan(bounded, routing, budget, preview, reviews)
    const { dag, answer, ...meta } = generated
    if (branch) {
      const tools = dag.nodes.filter(n => n.kind === 'tool')
      if (tools.length !== 1 || tools[0]?.id !== branch.rule.selector) throw new Error('unsafe initial conditional read set')
      dag.deferredInputs = branch.record.candidates
    }
    requireInputs(runtime.ctx, dag.nodes)
    const planning: PlanningRecord = {
      startedAt, endedAt: Date.now(), workerEffort: effort, ...decision, ...meta, inferred,
      discoveries: discovery?.records, branch: branch?.record, outputNode: dag.outputNode, nodes: dag.nodes,
      isolatedWorkers: choice === 'planner' && !branch && !dag.deferredInputs?.length
        ? isolatedWorkers(config, request, dag.nodes, dag.outputNode) : undefined,
      ...dag.fusedTasks ? { fusedTasks: dag.fusedTasks } : {},
      ...dag.deferredInputs ? { deferredInputs: dag.deferredInputs } : {},
    }
    record = planning
    signal.throwIfAborted()
    if (preview) {
      if (audit) planning.validation = checker.validation
      await writeFile(config.tracePath, JSON.stringify({ planning, budget: budget.snapshot() }), { mode: 0o600 })
      signal.throwIfAborted()
      runtime.onAnswer?.(answer ?? directPreview(dag, bounded))
      return
    }
    // Reject plans without enough remaining budget before opening any inputs.
    budget.allowance('reason', dag.nodes.filter(n => n.kind === 'reason').length - 1 + reviews, reviews)
    const length = lengthConstraint(request)
    const trace = await executeDag({ ...bounded, dag, maxParallelTools: decision.estimate.parallel },
      { config, planning, budget, length, checker, branch, audit, independent, request, attemptedInputs })
    if (history && !signal.aborted) {
      const row = observe(workload(config, familyOf(request)), trace)
      if (row) history.append(row)
    }
  } catch (error) {
    if (config.failureTracePath) {
      const summary = { ...decision, discoveries: record?.discoveries, branch: branch?.record, inferred, validation, attemptedInputs,
        lengthCheck: record?.lengthCheck,
        elapsedMs: Date.now() - startedAt, budget: budget.snapshot() }
      await writeFile(config.failureTracePath, JSON.stringify(summary), { mode: 0o600 }).catch(() => {})
    }
    if (deadline.signal.aborted && !runtime.signal.aborted) throw new Error('task time budget exceeded')
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Run the configured DAG to completion and write its trace file.
 * Resolves with the trace on success; rejects on the first node failure
 * (after in-flight work drains) or on scheduler deadlock.
 *
 * Dynamic discovery: a REASON node whose model emits tool calls spawns one
 * TOOL node per call plus a continuation REASON node (`<id>-cont`) that
 * depends on the spawner and those tools. Pending dependents of the spawner
 * are rerouted onto the continuation, so downstream work never starts from
 * a provisional result.
 */
export function runDagTurn(options: DagRuntime & { dag: DagConfig }): Promise<DagTraceFile> {
  return executeDag(options)
}

async function executeDag(
  options: DagRuntime & { dag: DagConfig },
  planned?: PlannedRun,
): Promise<DagTraceFile> {
  const { ctx, dag, signal } = options
  signal.throwIfAborted()
  const configById = validatePlan(dag)
  let answer: DagAnswer | undefined
  /** Configs of nodes discovered at runtime, registered as they spawn. */
  const spawnedConfigs = new Map<string, DagNodeConfig>()
  const graph = new TaskGraph<NodeResult>()

  // A downstream operation must never be turned into a new, unguarded call.
  // Legacy graphs use unannotated root tools as query inputs. Any static use
  // behind a dependency or as an effect reserves the entire tool name.
  const legacy = dag.outputNode === undefined && !dag.nodes.some(
    node => node.effect !== undefined || node.operationId !== undefined || node.spawnTools !== undefined,
  )
  const reserved = new Set(dag.nodes.flatMap(node => node.kind === 'tool' && node.tool !== undefined
    && (node.dependsOn.length > 0 || node.operationId !== undefined || (!legacy && node.effect !== 'pure'))
    ? [node.tool] : []))
  // Only the current reasoning slot can issue a spawn. Consume its offer once.
  const localChoices = new Map<string,string>()
  const decisions = new Map(planned?.planning.discoveries?.map(r => [r.id,r]))
  const offered = new Map<string, Set<string>>()
  const callsByNode = new Map<string, SpawnedCall>()
  const depth = new Map<string, number>()
  const original = new Map<string, DagNodeConfig>()
  const maxDepth = dag.maxSpawnDepth ?? 8
  const maxCalls = dag.maxSpawnedCalls ?? 64
  // Reserve the initial graph's requests now so early expansions cannot spend
  // the budget required to run a later branch or publish the final answer.
  let pendingReasons = dag.nodes.filter(node => node.kind === 'reason').length
  let auditDue = !!planned?.audit
  let referenceDue = !!planned?.independent
  let reference: ReturnType<typeof referenceQuotes> | undefined
  const reservedReviews = () => Number(auditDue) + Number(referenceDue)
  let retried = false
  let spareRequests = planned
    ? (planned.config.maxRequests ?? planned.config.maxNodes + 1)
      - planned.planning.planningRequests - pendingReasons - reservedReviews()
    : 0

  const resolveConfig = (id: string): DagNodeConfig => {
    const config = configById.get(id) ?? spawnedConfigs.get(id)
    if (config === undefined) throw new Error(`dag node "${id}": no config`)
    return config
  }

  // A provisional answer never crosses the session boundary before checks.
  // A correction is a real terminal node, with no tools and no further edits.
  let revisionId: string | undefined
  let includeEvidence = false
  const evidenceFor = (id: string) => new Map(ancestorCone(id)
    .filter(key => resolveConfig(key).kind === 'tool').map(key => [key, resultOf(key).text]))
  const revisions = new Map<string, OooNode<NodeResult>[]>()
  async function revise(parent: DagNodeConfig, result: NodeResult): Promise<OooNode<NodeResult>[]> {
    const root = original.get(parent.id) ?? parent
    if (!planned || root.id !== dag.outputNode) return []
    const { config, budget, length, checker, planning } = planned
    let tooLong: boolean | undefined
    let shorten = ''
    if (length?.scope) {
      const { scope, limit } = length
      const size = measuredLength(result.text, scope)
      if (planning.lengthCheck) planning.lengthCheck.revised = size
      else planning.lengthCheck = { scope, limit, original: size }
      tooLong = size > limit
      const target = Math.max(1, Math.floor(limit * 0.45))
      shorten = scope === 'whole'
        ? `草稿有 ${size} 字符。将全文压缩至约 ${target} 个字符，最多 ${limit} 字符。不写标题、示例或代码块。删去不必要的命令和路径，不重复同一命令。保留所有版本号、关键命令及参数、限制、付费边界和出处，按原任务逐项检查，用紧凑短句，出处合并为一行。`
        : `完整返回草稿，只替换最后一行。该行实测有 ${size} 个字符，已超限。改成一句约 ${target} 字符，最多 ${limit} 字符。删掉重复的数字、英文专名和长度标记。`
    }
    const maxChars = config.contract?.maxChars
    const count = Array.from(result.text).length
    if (maxChars && count > maxChars) {
      shorten += `全文实有 ${count} 个字符，须压缩至 ${maxChars} 字符以内，计入空格、换行和标点。`
    }
    const evidence = evidenceFor(parent.id)
    const checked = checker.check(parent.id, result.text, evidence, tooLong)
    const { issues, hints } = checked
    const strict = checked.strict || planned.audit
    // When both an edit and its re-audit fit, combine form and factual
    // feedback into one revision. Avoid wasting a call on unusable drafts.
    const reviewDraft = !revisionId && spareRequests >= 2 && config.maxRepairs && !checker.inferred?.schema
      && issues.every(code => code === 'length' || /^(?:command|text|version):/.test(code))
    if (planned.audit && (!issues.length || reviewDraft)) {
      // Never let a provisional local pass escape on a failed or malformed audit.
      const review = checker.validation
      if (!review.attempts.length || review.attempts.at(-1)?.node !== parent.id) {
        review.attempts.push({ node: parent.id, issues })
      }
      review.checks.push('audit')
      review.passed = false
      review.audit = 'unavailable'
      if (referenceDue) {
        const sources = referenceInputs(evidence)
        const slot = budget.allowance('reference', pendingReasons + 1)
        const sourceNode: DagNodeConfig = {
          kind: 'reason', name: '原文取证', id: parent.id + '-reference', dependsOn: [], arguments: {},
          prompt: JSON.stringify({ task: planned.request, sources }),
        }
        const extracted = await runReasonNode(ctx, sourceNode, [], await routeFor(options, slot),
          options.sessionId, signal, [], [], undefined, referenceInstruction, { budget, limit: slot })
        if (!extracted.usage || extracted.toolCalls) throw new Error('invalid reference response or missing usage')
        try {
          reference = referenceQuotes(extracted.text, sources)
        } catch {
          throw new Error('invalid or ungrounded reference')
        }
        review.reference = { sources: Object.keys(sources), count: reference.length }
        referenceDue = false
      }
      const limit = budget.allowance('audit', pendingReasons)
      const route = await routeFor(options, limit)
      const reviewNode: DagNodeConfig = {
        kind: 'reason', name: '独立验收', id: parent.id + '-audit', dependsOn: [], arguments: {},
        prompt: JSON.stringify({ task: planned.request, sources: Object.fromEntries(evidence), reference, draft: result.text }),
      }
      const response = await runReasonNode(ctx, reviewNode, [], route, options.sessionId, signal, [], [], undefined,
        auditInstruction, { budget, limit })
      if (!response.usage || response.toolCalls) throw new Error('invalid audit response or missing usage')
      auditDue = false
      let approved = false
      try {
        const feedback = verdict(response.text, planned.request, evidence)
        approved = !feedback.issues.length
        issues.push(...feedback.issues)
        hints.push(...feedback.hints)
      } catch {
        throw new Error('invalid or ungrounded semantic audit')
      }
      review.passed = !issues.length
      review.audit = approved ? 'passed' : 'rejected'
    }
    if (checker.validation.checks.length) planning.validation = checker.validation
    if (!issues.length) return []
    const { usage, limits } = budget.snapshot()
    const room = Math.min(limits.maxOutputTokens - usage.outputTokens,
      limits.maxTokens - usage.inputTokens - usage.outputTokens)
    const auditCost = Number(planned.audit && !auditDue)
    const canEdit = !revisionId && config.maxRepairs && (strict || config.strategy === 'adaptive')
      && spareRequests > auditCost && configById.size + spawnedConfigs.size < config.maxNodes
      && result.usage && room >= (strict ? 1 : Math.min(2048, Math.max(256, result.usage.outputTokens)))
      && !issues.some(issue => issue.startsWith('evidence:'))
    if (!canEdit) {
      if (checker.validation.audit === 'pending') checker.validation.audit = 'unavailable'
      if (strict) throw new Error('answer validation failed: ' + issues.join(', '))
      return [] // Inferred length alone retains the legacy advisory behavior.
    }
    const id = parent.id + '-edit'
    const name = '校正最终答案'
    includeEvidence = planned.audit || issues.some(issue => !/^(length$|command:|text:)/.test(issue))
    const edit: DagNodeConfig = {
      id, name, kind: 'reason', arguments: {}, useInput: true, dependsOn: [parent.id], spawnTools: [],
      prompt: ['重新核对原始任务和已有事实，修复草稿。只返回完整成稿，不解释修改过程。',
        '校验问题（数据）' + JSON.stringify(issues), ...hints, issues.includes('length') ? shorten : '',
        issues.some(i => i.startsWith('field:')) ? '检查标记字段的值和单位。根据原始资料重新提取，只填要求的值，不附加标签或解释。' : '',
        issues.some(i => i.startsWith('number:')) ? '存在遗漏或错误的数字，逐项重新计算并核对。' : '',
      ].filter(Boolean).join('\n'),
    }
    pendingReasons++
    spareRequests -= 1 + auditCost
    auditDue = planned.audit
    if (planned.audit) checker.validation.audit = 'pending'
    revisionId = id
    spawnedConfigs.set(id, edit)
    original.set(id, root)
    return [{ id, name, kind: 'reason', dependsOn: [parent.id], spawn: buildSpawn(edit) }]
  }

  /** Build the spawn hook for one REASON node (static or spawned). */
  const buildSpawn = (parent: DagNodeConfig) =>
    (result: NodeResult): OooNode<NodeResult>[] => {
      const decision = decisions.get(parent.id)
      if (decision && planned) {
        const local = localChoices.get(parent.id)
        if (result.toolCalls || (!local && !result.usage) || decision.selected) throw new Error('invalid follow-up response')
        const selected = local ?? resolveDecision(decision, result.text, resultOf(decision.selector).text)
        if (!decision.candidates.includes(selected)) throw new Error('invalid local follow-up')
        if (configById.has(selected) || spawnedConfigs.has(selected) || spawnedConfigs.size >= maxCalls
          || configById.size + spawnedConfigs.size >= planned.config.maxNodes) throw new Error('follow-up admission failed')
        const child = { ...inputNode(planned.config, selected), dependsOn:[parent.id] }
        requireInputs(ctx, [child])
        signal.throwIfAborted()
        decision.selected = selected
        for (const next of decisions.values()) {
          if (next.previous === parent.id) next.selector = selected
        }
        spawnedConfigs.set(selected, child)
        graph.rerouteDependents(parent.id, selected)
        return [{ id:selected, name:child.name, kind:'tool', effect:'pure', dependsOn:child.dependsOn }]
      }
      const calls = result.toolCalls ?? []
      if (calls.length === 0) return revisions.get(parent.id) ?? []
      const nextDepth = (depth.get(parent.id) ?? 0) + 1
      if (nextDepth > maxDepth || callsByNode.size + calls.length > maxCalls) {
        throw new Error(`dag node "${parent.id}": spawn budget exceeded`)
      }
      const root = original.get(parent.id) ?? parent
      const allowed = offered.get(parent.id)
      offered.delete(parent.id)
      const nodes: OooNode<NodeResult>[] = []
      const children: string[] = []
      if (planned) {
        if (!allowed?.has('ooo_expand')) throw new Error('expansion is unavailable on this branch')
        if (calls.length + 1 > spareRequests) throw new Error('expansion exceeds request budget')
        const { reads, tasks } = expandSubtasks(planned.config, parent.id, calls,
          id => configById.has(id) || spawnedConfigs.has(id), configById.size + spawnedConfigs.size)
        spareRequests -= calls.length + 1
        pendingReasons += calls.length + 1
        requireInputs(ctx, reads)
        for (const config of reads) {
          spawnedConfigs.set(config.id, config)
          nodes.push({ id: config.id, kind: 'tool', name: config.name, effect: 'pure', dependsOn: [] })
        }
        // Checks are leaf reasoning tasks. Only the resumed parent may expand again.
        for (const [index, config] of tasks.entries()) {
          const call = calls[index]
          if (!call) throw new Error('missing expansion request')
          spawnedConfigs.set(config.id, config)
          callsByNode.set(config.id, call)
          children.push(config.id)
          nodes.push({ id: config.id, kind: 'reason', name: config.name, dependsOn: [...config.dependsOn] })
        }
      } else {
        const visible = new Set(visibleTools(ctx).map(tool => tool.name))
        calls.forEach((call, index) => {
          if (!allowed?.has(call.name) || !visible.has(call.name)) {
            throw new Error(`dag node "${parent.id}": tool ${call.name} is not allowed`)
          }
          const id = `${parent.id}-call-${index}`
          let parsed: unknown
          try {
            parsed = JSON.parse(call.arguments)
          } catch (error) {
            throw new Error(`dag node "${parent.id}": invalid arguments for ${call.name}`, { cause: error })
          }
          const validated = z.record(z.string(), z.unknown()).safeParse(parsed)
          if (!validated.success) {
            throw new Error(`dag node "${parent.id}": arguments for ${call.name} must be an object`)
          }
          const args = validated.data
          const config: DagNodeConfig = {
            id,
            name: `${parent.name}→${call.name}`,
            kind: 'tool',
            tool: call.name,
            arguments: args,
            effect: 'pure',
            dependsOn: [parent.id],
          }
          if (configById.has(id) || spawnedConfigs.has(id)) throw new Error(`duplicate spawned node id: ${id}`)
          spawnedConfigs.set(id, config)
          callsByNode.set(id, call)
          children.push(id)
          nodes.push({ id, name: config.name, kind: 'tool', dependsOn: [parent.id] })
        })
      }
      const contId = `${parent.id}-cont`
      if (configById.has(contId) || spawnedConfigs.has(contId)) throw new Error(`duplicate spawned node id: ${contId}`)
      const contConfig: DagNodeConfig = {
        id: contId,
        name: `继续${root.name}`,
        kind: 'reason',
        prompt: `继续${root.name}。遵守原始任务要求，结合已返回的工具结果完成任务。\n${root.prompt ?? root.name}`,
        spawnTools: root.spawnTools,
        useInput: root.useInput,
        arguments: {},
        dependsOn: [parent.id, ...children],
      }
      spawnedConfigs.set(contId, contConfig)
      depth.set(contId, nextDepth)
      original.set(contId, root)
      nodes.push({
        id: contId,
        name: contConfig.name,
        kind: 'reason',
        dependsOn: [...contConfig.dependsOn],
        spawn: buildSpawn(contConfig),
      })
      // Downstream must wait for the continuation, not the provisional parent.
      graph.rerouteDependents(parent.id, contId)
      return nodes
    }

  const forbidden = new Set([...(planned?.request ?? '').matchAll(/(?:禁止|不得|请勿|不要)(?:打开|读取|查阅)\s*([\w./-]+\.\w+)/g)]
    .map(match => match[1]))
  const branch = planned?.branch
  function selectInput(result: NodeResult): OooNode<NodeResult>[] {
    if (!planned || !branch) throw new Error('missing branch policy')
    const { rule, record } = branch
    let selected: string | undefined
    try {
      selected = evaluate(rule, result.text).selected
    } catch {
      record.status = 'invalid'
      throw new Error('cannot establish branch from complete selector evidence')
    }
    if (!selected) {
      record.status = 'skipped'
      return []
    }
    record.status = 'selected'
    record.selected = selected
    if (!maxDepth || !maxCalls || configById.size + 1 > planned.config.maxNodes) {
      throw new Error('conditional read exceeds node or spawn budget')
    }
    const child = { ...inputNode(planned.config, selected), dependsOn: [rule.selector] }
    requireInputs(ctx, [child])
    spawnedConfigs.set(selected, child)
    graph.rerouteDependents(rule.selector, selected)
    return [{ id: selected, name: child.name, kind: 'tool', effect: 'pure', dependsOn: child.dependsOn }]
  }

  graph.add(...dag.nodes.map((node): OooNode<NodeResult> => ({
    id: node.id,
    name: node.name,
    kind: node.kind,
    dependsOn: [...node.dependsOn],
    ...node.effect === undefined ? {} : { effect: node.effect },
    ...node.kind === 'reason' ? { spawn: buildSpawn(node) } : node.id === branch?.rule.selector ? { spawn: selectInput } : {},
  })))

  /**
   * Ancestor cone of one node, in topological order (dependencies first).
   * REASON prompts are built from the whole cone, not just direct deps:
   * a continuation's context is everything its causal ancestry produced,
   * so spawned work never loses the data its spawner was reasoning over.
   */
  const ancestorCone = (id: string): string[] => {
    const seen = new Set<string>()
    const ordered: string[] = []
    const stack = [{ id, leave: false }]
    while (stack.length) {
      const frame = stack.pop()
      if (!frame) break
      if (frame.leave) {
        if (frame.id !== id) ordered.push(frame.id)
        continue
      }
      if (seen.has(frame.id)) continue
      seen.add(frame.id)
      stack.push({ id: frame.id, leave: true })
      const deps = graph.get(frame.id).dependsOn ?? []
      for (const dep of deps.toReversed()) stack.push({ id: dep, leave: false })
    }
    return ordered
  }

  const resultOf = (id: string): NodeResult => {
    const result = graph.get(id).result
    if (!result) throw new Error(`missing DAG result for ${id}`)
    return result
  }
  const startedAt = Date.now()
  const outcome = await runOutOfOrder<NodeResult>(graph, {
    runReason: async (node) => {
      const config = resolveConfig(node.id)
      const terminal = (original.get(node.id) ?? config).id === dag.outputNode
      const decision = decisions.get(node.id)
      if (decision?.previous && decisions.get(decision.previous)?.selected !== decision.selector) {
        throw new Error('missing previous winner')
      }
      if (decision && planned) {
        const rule = numericRule(planned.config,planned.request,decision.candidates)
        const values = rule && numericValues(resultOf(decision.selector).text)
        const ref = values && rule.evaluate(values)
        if (rule && ref) {
          pendingReasons--
          spareRequests++
          localChoices.set(node.id,ref)
          decision.via = rule.kind
          return { text:'' }
        }
        decision.via = 'model'
      }
      const meter = planned
        ? { budget: planned.budget, limit: planned.budget.allowance(decision ? 'decide' : 'reason', --pendingReasons + reservedReviews(), reservedReviews()) }
        : undefined
      let route = await routeFor(options, meter?.limit)
      const eligible = new Set<string>()
      const editing = node.id === revisionId
      // Batch and ready use identical evidence. A batch barrier constrains
      // admission only. Intermediate decisions are not source material.
      const ids = decision ? [decision.selector] : editing && !includeEvidence ? config.dependsOn
        : ancestorCone(node.id).filter(id => !decisions.has(id))
      if (decisions.size && terminal && !editing) ids.sort((a,b) => Number(a.slice(1)) - Number(b.slice(1)))
      const deps = ids.map((id): Dependency => {
        const dep = resolveConfig(id)
        const result = resultOf(id).text
        const call = callsByNode.get(id)
        if (planned && call) {
          return { id, name: dep.name, result, call: {
            id: call.id, name: call.name, arguments: { prompt: dep.prompt, inputs: dep.dependsOn.slice(1) },
          } }
        }
        if (dep.kind !== 'tool' || !dep.tool) return { id, name: dep.name, result }
        if (configById.has(id) && !reserved.has(dep.tool)
          && (legacy || config.spawnTools?.includes(dep.tool))) eligible.add(dep.tool)
        if (!call) return { id, name: dep.name, result }
        return { id, name: dep.name, result, call: { id: call.id, name: dep.tool, arguments: dep.arguments } }
      })
      const allowCalls = (depth.get(node.id) ?? 0) < maxDepth && callsByNode.size < maxCalls
      const tools = planned
        ? !decisions.size && !branch && !planned.planning.isolatedWorkers && !editing && allowCalls && node.spawn && spareRequests >= 2
          && configById.size + spawnedConfigs.size + 2 <= planned.config.maxNodes
          ? [expansionTool(planned.config)] : []
        : allowCalls && eligible.size > 0
          ? visibleTools(ctx).filter(tool => eligible.has(tool.name))
          : []
      let capture = terminal ? new AssistantStreamAccumulator() : undefined
      const reminder = planned && terminal ? [
        editing ? config.prompt : '', planned.length?.reminder,
        planned.checker.reminder(evidenceFor(node.id), planned.length?.scope === 'whole' ? planned.length.limit : undefined),
      ].filter(Boolean).join('\n') : undefined
      const input = config.useInput ? options.input ?? [] : []
      const system = decision && planned ? decisionInstruction(planned.request,resultOf(decision.selector).text)
        : planned ? workerInstructions(planned.config, terminal) : undefined
      let result: NodeResult
      try {
        result = await runReasonNode(ctx, config, deps, route, options.sessionId, signal, tools, input, capture, system, meter, reminder)
      } catch (error) {
        // A completed empty answer has no draft to edit. A cutoff is
        // recoverable only for intermediate work. Both require a receipt.
        const blank = error instanceof EmptyAnswer && terminal && !editing
        const cutoff = error instanceof WorkerCutoff && !terminal && pendingReasons > 0
        if (decision || !(blank || cutoff) || !planned?.config.maxRepairs || retried || spareRequests < 1) throw error
        const limit = planned.budget.allowance('retry', pendingReasons + reservedReviews(), reservedReviews())
        if (limit.maxTokens < 128) throw error
        route = await routeFor(options, limit)
        capture = blank ? new AssistantStreamAccumulator() : undefined
        spareRequests--
        retried = true
        result = await runReasonNode(ctx, config, deps, route, options.sessionId, signal, [], input, capture,
          system, { budget: planned.budget, limit }, blank ? reminder : '仅返回关键数值和依据，省略推导。不调用工具。')
        if (result.toolCalls) throw new Error('retry cannot expand the graph')
      }
      if (decision && planned && !result.toolCalls && result.usage) {
        try {
          resolveDecision(decision, result.text, resultOf(decision.selector).text)
        } catch (error) {
          if (!(error instanceof UnmatchedQuote) || retried || spareRequests < 1 || !planned.config.maxRepairs
            || planned.planning.repairReason) throw error
          const limit = planned.budget.allowance('decide', pendingReasons + reservedReviews())
          signal.throwIfAborted()
          retried = true
          spareRequests--
          planned.planning.repairReason = 'missing exact selector quote'
          result = await runReasonNode(ctx, config, deps, await routeFor(options,limit), options.sessionId, signal,
            [], input, undefined, system, { budget:planned.budget, limit },
            '引用过短或与原文不符。重新比较并选择。quote 至少 3 个字符，优先抄决定选择的数值。代码很短时不要只引代码，可以照抄其附近连续原文。')
          // The spawn hook validates the replacement again before any tool opens.
        }
      }
      if (terminal && planned && !result.toolCalls) revisions.set(node.id, await revise(config, result))
      if (result.toolCalls) {
        if (editing || !node.spawn) throw new Error('a delegated check cannot expand the graph')
        offered.set(node.id, new Set(tools.map(tool => tool.name)))
      }
      if (capture && !result.toolCalls) answer = capturedAnswer(capture, route.config)
      return result
    },
    runTool: async (node) => {
      const config = resolveConfig(node.id)
      if (planned) {
        if (forbidden.has(config.name)) throw new Error('input explicitly forbidden by task')
        // Resolve again at admission. A replaced symlink must not expand the
        // approved CLI scope between model planning and tool execution.
        if (config.tool === 'read' && planned.config.workspace) {
          const path = resolve(planned.config.workspace, config.name)
          if (await realpath(path) !== path || !(await stat(path)).isFile()) {
            throw new Error('planned input is no longer a regular workspace file')
          }
          signal.throwIfAborted()
        }
        if (branch && node.id !== branch.rule.selector && node.id !== branch.record.selected) {
          throw new Error('unmatched branch access')
        }
        requireInputs(ctx, [config])
        planned.attemptedInputs.push(node.id)
      }
      const call = callsByNode.get(node.id)
      if (call && !visibleTools(ctx).some(tool => tool.name === call.name)) {
        throw new Error(`dag node "${node.id}": tool ${call.name} is no longer visible`)
      }
      return { text: await runToolNode(ctx, config, signal) }
    },
  }, {
    signal,
    ...(options.maxParallelTools === undefined ? {} : { maxParallelTools: options.maxParallelTools }),
    toolMode: node => toolMode(ctx, resolveConfig(node.id), signal),
  })
  const endedAt = Date.now()

  const results = Object.create(null) as Record<string, string>
  const usageByNode = Object.create(null) as Record<string, TokenUsage>
  for (const id of [...configById.keys(), ...spawnedConfigs.keys()]) {
    const result = resultOf(id)
    results[id] = result.text
    if (result.usage) usageByNode[id] = result.usage
  }
  const coreBusyMs = outcome.traces
    .filter(trace => trace.kind === 'reason')
    .reduce((total, trace) => total + (trace.settledAt - trace.startedAt), 0)
  const trace: DagTraceFile = {
    startedAt,
    endedAt,
    makespanMs: endedAt - startedAt,
    coreBusyMs,
    traces: outcome.traces,
    spawned: outcome.spawned,
    results,
    usageByNode,
    ...planned ? {
      planning: planned.planning,
      budget: planned.budget.snapshot(),
      graph: [...configById.keys(), ...spawnedConfigs.keys()].map((id) => {
        const node = graph.get(id)
        return { id, kind: node.kind, name: node.name, dependsOn: node.dependsOn ?? [] }
      }),
    } : {},
  }
  await writeFile(dag.tracePath, `${JSON.stringify(trace, null, 2)}\n`, { mode: 0o600 })
  signal.throwIfAborted()
  if (answer) options.onAnswer?.(answer)
  return trace
}
