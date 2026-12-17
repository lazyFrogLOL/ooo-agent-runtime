/**
 * Static-DAG benchmark driver (M1b).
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

import { writeFile } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionEventMap } from '@deepseek-ai/dsh-session'
import {
  assembleAssistantStream, AssistantStreamAccumulator, createAssistantMessage, createUserMessage,
  ToolCallId, type GenerateOptions, type LlmCallConfig, type PreparedLlmCall, type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { TOOL_ABORTED_BEFORE_DISPATCH, TOOL_RUNTIME_SCHEDULER, type ToolExecutionInput, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { runOutOfOrder, TaskGraph, type NodeTrace, type OooNode } from './scheduler.ts'

const dagNodeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  kind: z.enum(['reason', 'tool']),
  /** kind=tool: registered tool name to invoke. */
  tool: z.string().min(1).optional(),
  /** Only pure input tools may be used for dynamic queries. */
  effect: z.enum(['pure', 'idempotent', 'irreversible']).optional(),
  /** Unique business key for a statically planned effect. */
  operationId: z.string().min(1).optional(),
  /** A restriction on this node's eligible ancestors. An empty list disables calls. */
  spawnTools: z.array(z.string().min(1)).optional(),
  /** Include the triggering user messages in this reasoning branch. */
  useInput: z.boolean().optional(),
  /** kind=tool: parsed tool arguments. */
  arguments: z.record(z.string(), z.unknown()).default({}),
  /** kind=reason: instruction text; dependency results are appended as context. */
  prompt: z.string().optional(),
  dependsOn: z.array(z.string().min(1)).default([]),
})

/** Schema of the plugin config's `dag` section. */
export const DAG_CONFIG_SCHEMA = z.object({
  /** Only this terminal reasoning result enters the durable conversation. */
  outputNode: z.string().min(1).optional(),
  /** Path of the trace JSON written when the DAG settles. */
  tracePath: z.string().min(1),
  nodes: z.array(dagNodeSchema).min(1),
  maxSpawnDepth: z.number().int().nonnegative().optional(),
  maxSpawnedCalls: z.number().int().nonnegative().optional(),
})

export type DagNodeConfig = z.infer<typeof dagNodeSchema>
export type DagConfig = z.infer<typeof DAG_CONFIG_SCHEMA>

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
}

type DagAnswer = Omit<SessionEventMap['assistant/message'], 'turn' | 'step'>

interface Dependency {
  id: string
  name: string
  result: string
  call?: { id: string; name: string; arguments: DagNodeConfig['arguments'] }
}

/** Static graphs cannot refer to future model choices. Check before the first tool starts. */
function validatePlan({ nodes, outputNode }: DagConfig): Map<string, DagNodeConfig> {
  const byId = new Map<string, DagNodeConfig>()
  const operations = new Set<string>()
  const edges = new Map<string, string[]>()
  const missing = new Map<string, number>()
  const ready: string[] = []
  for (const node of nodes) {
    if (byId.has(node.id)) throw new Error(`duplicate node id: ${node.id}`)
    byId.set(node.id, node)
    if (node.kind === 'tool' && !node.tool) throw new Error(`dag node "${node.id}": kind=tool requires 'tool'`)
    if (node.kind === 'reason' && (node.operationId !== undefined || node.effect !== undefined)) {
      throw new Error(`dag node "${node.id}": only tools can declare effects`)
    }
    if (node.operationId !== undefined) {
      if (operations.has(node.operationId)) throw new Error(`duplicate operation id: ${node.operationId}`)
      operations.add(node.operationId)
    }
    if (node.dependsOn.length === 0) ready.push(node.id)
    missing.set(node.id, node.dependsOn.length)
    for (const dep of node.dependsOn) {
      const children = edges.get(dep) ?? []
      children.push(node.id)
      edges.set(dep, children)
    }
  }
  if (outputNode !== undefined && (byId.get(outputNode)?.kind !== 'reason' || edges.has(outputNode))) {
    throw new Error('outputNode must name a terminal REASON node')
  }
  for (const dep of edges.keys()) {
    if (!byId.has(dep)) throw new Error(`unknown DAG dependency: ${dep}`)
  }
  for (const id of ready) {
    for (const child of edges.get(id) ?? []) {
      const count = missing.get(child)
      if (count === undefined) throw new Error('unregistered child')
      const left = count - 1
      missing.set(child, left)
      if (left === 0) ready.push(child)
    }
  }
  if (ready.length !== nodes.length) throw new Error('cycle in configured DAG')
  return byId
}

/** Build the same explicit tool input for admission classification and execution. */
function toolInput(ctx: Context, config: DagNodeConfig, signal: AbortSignal): ToolExecutionInput {
  if (config.tool === undefined) throw new Error(`dag node "${config.id}": kind=tool requires 'tool'`)
  return {
    callId: ToolCallId(config.operationId === undefined ? `ooo-${config.id}` : `ooo:op:${config.operationId}`),
    name: config.tool,
    arguments: config.arguments,
    agent: ctx.agents.requireInitiator(),
    signal,
  }
}

/** Execute one TOOL node through the real tool runtime pipeline. */
async function runToolNode(ctx: Context, config: DagNodeConfig, signal: AbortSignal): Promise<string> {
  const scheduler = ctx.tools[TOOL_RUNTIME_SCHEDULER]
  const exec = toolInput(ctx, config, signal)
  const prepared = await scheduler.prepare(exec)
  // finalize/finish take the prepared run context, not the caller's input.
  const runExec = prepared.exec
  let result: ToolExecutionResult
  let needsPost: boolean
  switch (prepared.kind) {
    case 'dispatch': {
      if (signal.aborted) {
        // A cancellation between prepare and dispatch still owes one settlement.
        result = {
          isError: true,
          content: [{ type: 'text', text: 'Error: tool call aborted before dispatch' }],
          error: {
            message: 'tool call aborted before dispatch',
            info: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH },
          },
        }
        needsPost = true
        break
      }
      const outcome = await scheduler.dispatch(prepared.exec)
      result = outcome.result
      needsPost = outcome.kind === 'post-result'
      break
    }
    case 'post-result':
      result = prepared.result
      needsPost = true
      break
    case 'final-result':
      result = prepared.result
      needsPost = false
      break
  }
  const settled = needsPost
    ? await scheduler.finalize(runExec, result)
    : scheduler.finish(runExec, result)
  signal.throwIfAborted()
  if (settled.isError) {
    throw new Error(`dag node "${config.id}": tool failed: ${settled.error.message}`, { cause: settled.error })
  }
  return settled.content
    .flatMap(block => block.type === 'text' ? [block.text] : [])
    .join('\n')
}

/**
 * Execute one REASON node as a one-shot model request. Dependency results
 * ride in the user message, so a scripted adapter can match on the prompt
 * and a real model sees the same content a conversational loop would feed it.
 * Tool-call blocks are collected into the result instead of being executed
 * inline — executing them as spawned nodes is what keeps the core free.
 */
async function runReasonNode(
  ctx: Context,
  config: DagNodeConfig,
  deps: readonly Dependency[],
  route: { config: LlmCallConfig; preparedCall?: PreparedLlmCall },
  sessionId: GenerateOptions['sessionId'],
  signal: AbortSignal,
  tools: GenerateOptions['tools'],
  input: GenerateOptions['messages'],
  capture?: AssistantStreamAccumulator,
): Promise<NodeResult> {
  const instruction = config.prompt ?? config.name
  const text = deps.length === 0 ? instruction
    : instruction + '\n\nDependency data (JSON):\n' + JSON.stringify(deps)
  const message = createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
  const request: GenerateOptions = {
    ...route.config,
    ...sessionId === undefined ? {} : { sessionId },
    messages: [...input, message],
    ...tools !== undefined && tools.length > 0 ? { tools } : {},
    signal,
  }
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
    if (chunk.type === 'usage') usage = { ...chunk.usage }
    if (chunk.type === 'block-start') {
      if (open.has(chunk.index)) throw new Error(`dag node "${config.id}": duplicate block start`)
      open.set(chunk.index, chunk.blockType)
    }
    if (chunk.type === 'tool-call-delta' || chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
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
        throw new Error(`dag node "${config.id}": unsuccessful model finish (${chunk.reason.kind})`, { cause: chunk.reason })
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
  if (!toolCalls.length && !output.trim()) throw new Error(`dag node "${config.id}": empty model response`)
  return { text: output, ...toolCalls.length > 0 ? { toolCalls } : {}, ...usage ? { usage } : {} }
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
export async function runDagTurn(options: {
  ctx: Context
  dag: DagConfig
  provider: string
  model: string
  signal: AbortSignal
  /** Host tool concurrency limit; defaults to the scheduler limit for direct callers. */
  maxParallelTools?: number
  prepareRequest?: () => Promise<{ config: LlmCallConfig; preparedCall?: PreparedLlmCall }>
  sessionId?: GenerateOptions['sessionId']
  input?: GenerateOptions['messages']
  onAnswer?: (answer: DagAnswer) => void
}): Promise<DagTraceFile> {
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
  const offered = new Map<string, Set<string>>()
  const callsByNode = new Map<string, SpawnedCall>()
  const depth = new Map<string, number>()
  const original = new Map<string, DagNodeConfig>()
  const maxDepth = dag.maxSpawnDepth ?? 8
  const maxCalls = dag.maxSpawnedCalls ?? 64

  const resolveConfig = (id: string): DagNodeConfig => {
    const config = configById.get(id) ?? spawnedConfigs.get(id)
    if (config === undefined) throw new Error(`dag node "${id}": no config`)
    return config
  }

  /** Build the spawn hook for one REASON node (static or spawned). */
  const buildSpawn = (parent: DagNodeConfig) =>
    (result: NodeResult): OooNode<NodeResult>[] => {
      const calls = result.toolCalls ?? []
      if (calls.length === 0) return []
      const nextDepth = (depth.get(parent.id) ?? 0) + 1
      if (nextDepth > maxDepth || callsByNode.size + calls.length > maxCalls) {
        throw new Error(`dag node "${parent.id}": spawn budget exceeded`)
      }
      const root = original.get(parent.id) ?? parent
      const allowed = offered.get(parent.id)
      offered.delete(parent.id)
      const visible = new Set(ctx.tools.schemas(ctx.agents.requireInitiator()).map(tool => tool.name))
      const nodes: OooNode<NodeResult>[] = []
      const toolIds: string[] = []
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
        toolIds.push(id)
        nodes.push({ id, name: config.name, kind: 'tool', dependsOn: [parent.id] })
      })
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
        dependsOn: [parent.id, ...toolIds],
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

  graph.add(...dag.nodes.map((node): OooNode<NodeResult> => ({
    id: node.id,
    name: node.name,
    kind: node.kind,
    dependsOn: [...node.dependsOn],
    ...node.effect === undefined ? {} : { effect: node.effect },
    ...node.kind === 'reason' ? { spawn: buildSpawn(node) } : {},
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
      const route = options.prepareRequest === undefined
        ? { config: { provider: options.provider, model: options.model } }
        : await options.prepareRequest()
      signal.throwIfAborted()
      const eligible = new Set<string>()
      const deps = ancestorCone(node.id).map((id): Dependency => {
        const dep = resolveConfig(id)
        const result = resultOf(id).text
        if (dep.kind !== 'tool' || !dep.tool) return { id, name: dep.name, result }
        if (configById.has(id) && !reserved.has(dep.tool)
          && (legacy || config.spawnTools?.includes(dep.tool))) eligible.add(dep.tool)
        const call = callsByNode.get(id)
        if (!call) return { id, name: dep.name, result }
        return { id, name: dep.name, result, call: { id: call.id, name: dep.tool, arguments: dep.arguments } }
      })
      const allowCalls = (depth.get(node.id) ?? 0) < maxDepth && callsByNode.size < maxCalls
      const tools = allowCalls && eligible.size > 0
        ? ctx.tools.schemas(ctx.agents.requireInitiator()).filter(tool => eligible.has(tool.name))
        : []
      const capture = (original.get(node.id) ?? config).id === dag.outputNode
        ? new AssistantStreamAccumulator() : undefined
      const result = await runReasonNode(ctx, config, deps, route, options.sessionId, signal, tools,
        config.useInput ? options.input ?? [] : [], capture)
      if (result.toolCalls) offered.set(node.id, new Set(tools.map(tool => tool.name)))
      if (capture && !result.toolCalls) {
        const stream = [...capture.snapshot()]
        const assembled = assembleAssistantStream(stream)
        const { provider, model } = route.config
        const message = createAssistantMessage({
          content: assembled.blocks(),
          source: {
            provider, model,
            ...assembled.replayState !== undefined ? { replayState: assembled.replayState } : {},
          },
        })
        answer = { message, stream, ...assembled.usage === undefined ? {} : { usage: assembled.usage } }
      }
      return result
    },
    runTool: async (node) => {
      const config = resolveConfig(node.id)
      const call = callsByNode.get(node.id)
      if (call && !ctx.tools.schemas(ctx.agents.requireInitiator()).some(tool => tool.name === call.name)) {
        throw new Error(`dag node "${node.id}": tool ${call.name} is no longer visible`)
      }
      return { text: await runToolNode(ctx, config, signal) }
    },
  }, {
    signal,
    ...(options.maxParallelTools === undefined ? {} : { maxParallelTools: options.maxParallelTools }),
    toolMode: node => ctx.tools.executionMode(toolInput(ctx, resolveConfig(node.id), signal)).kind,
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
  }
  await writeFile(dag.tracePath, `${JSON.stringify(trace, null, 2)}\n`, 'utf8')
  signal.throwIfAborted()
  if (answer) options.onAnswer?.(answer)
  return trace
}
