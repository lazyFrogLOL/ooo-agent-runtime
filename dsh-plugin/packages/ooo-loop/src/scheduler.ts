/**
 * Dependency-driven dynamic DAG scheduler.
 *
 * Ported from the Python v0.1 prototype (`ooo_runtime/core.py`). This module is
 * deliberately standalone: it knows nothing about dsh sessions, models, or
 * tools. The caller injects two executors — one for REASON nodes (a model
 * request, serialized on the single agent core) and one for TOOL nodes
 * (bounded background I/O) — and the scheduler drives the
 * dynamic task graph to completion in dependency order.
 *
 * Exclusive tools do not overlap other tools; reasoning has its own slot.
 * This is an execution barrier, not ordered retirement or rollback of effects.
 *
 * @module dsh-ooo-loop/scheduler
 */

/** REASON nodes occupy the single agent core; TOOL nodes run in the background. */
export type NodeKind = 'reason' | 'tool'

/**
 * Effect classification. IRREVERSIBLE tools always use the exclusive lane.
 * Every node requires successful dependencies before dispatch.
 */
export type EffectClass = 'pure' | 'idempotent' | 'irreversible'

/** Pending means never started, including nodes left behind on failure/abort. */
export type NodeStatus = 'pending' | 'running' | 'done' | 'failed'

/** One schedulable unit of agent work. */
export interface OooNode<R = unknown> {
  readonly id: string
  readonly name: string
  readonly kind: NodeKind
  readonly effect?: EffectClass
  /**
   * Ids that must be `done` before this node may dispatch. Mutable because a
   * spawning node reroutes its dependents onto its continuation (see
   * {@link TaskGraph.rerouteDependents}).
   */
  dependsOn?: string[]
  /**
   * Dynamic dependency discovery: after this node completes, its result may
   * spawn further nodes into the graph (e.g. a REASON node that realizes it
   * needs another tool call).
   */
  readonly spawn?: (result: R) => readonly OooNode<R>[]
  /** Produced by the executor on success. */
  result?: R
  status?: NodeStatus
  error?: unknown
}

/** Executors binding the scheduler to real work; synchronous throws are caught. */
export interface NodeExecutors<R = unknown> {
  /** Runs a REASON node; the scheduler serializes these on the agent core. */
  readonly runReason: (node: OooNode<R>) => Promise<R>
  /** Runs a TOOL node; the scheduler runs these concurrently in the background. */
  readonly runTool: (node: OooNode<R>) => Promise<R>
}

/** Per-node execution record for traces and benchmarks. */
export interface NodeTrace {
  readonly id: string
  readonly name: string
  readonly kind: NodeKind
  readonly startedAt: number
  readonly settledAt: number
}

export interface ScheduleOutcome {
  readonly traces: readonly NodeTrace[]
  /** Nodes injected at runtime via `spawn`, in discovery order. */
  readonly spawned: readonly string[]
}

/** A min heap of planner positions. A newly unlocked early node wins over a later one. */
class ReadyQueue {
  private readonly heap: number[] = []

  peek(): number | undefined { return this.heap[0] }

  push(position: number): void {
    let i = this.heap.length
    while (i > 0) {
      const parent = (i - 1) >> 1
      const value = this.heap[parent]
      if (value === undefined || value <= position) break
      this.heap[i] = value
      i = parent
    }
    this.heap[i] = position
  }

  pop(): void {
    const last = this.heap.pop()
    if (last === undefined || !this.heap.length) return
    let i = 0
    while (2 * i + 1 < this.heap.length) {
      let child = 2 * i + 1
      let value = this.heap[child]
      if (value === undefined) break
      const right = this.heap[child + 1]
      if (right !== undefined && right < value) {
        child++
        value = right
      }
      if (value >= last) break
      this.heap[i] = value
      i = child
    }
    this.heap[i] = last
  }
}

/** Reverse edges include forward references, so adding a spawned dependency is incremental. */
export class TaskGraph<R = unknown> {
  private readonly nodes = new Map<string, OooNode<R>>()
  private readonly insertionOrder: string[] = []
  private readonly positions = new Map<string, number>()
  private readonly waiting = new Map<string, Set<OooNode<R>>>()
  private readonly remaining = new Map<OooNode<R>, number>()
  private readonly queues = { tool: new ReadyQueue(), reason: new ReadyQueue() }
  readonly spawned: string[] = []

  private block(node: OooNode<R>, dep: string): void {
    let waiters = this.waiting.get(dep)
    if (!waiters) this.waiting.set(dep, waiters = new Set())
    if (waiters.has(node)) return
    waiters.add(node)
    this.remaining.set(node, (this.remaining.get(node) ?? 0) + 1)
  }

  private enqueue(node: OooNode<R>): void {
    if (this.remaining.has(node)) return
    const position = this.positions.get(node.id)
    if (position === undefined) throw new Error('cannot enqueue an unregistered node')
    this.queues[node.kind].push(position)
  }

  private release(node: OooNode<R>): void {
    const count = this.remaining.get(node)
    if (count === undefined) throw new Error('dependency released twice')
    if (count === 1) this.remaining.delete(node)
    else this.remaining.set(node, count - 1)
  }

  /** @internal Publish a successful completion only after spawn and rerouting finish. */
  complete(node: OooNode<R>): void {
    node.status = 'done'
    for (const waiter of this.waiting.get(node.id) ?? []) {
      this.release(waiter)
      this.enqueue(waiter)
    }
    this.waiting.delete(node.id)
  }

  /** @internal Select the earliest admissible node across both resources. */
  nextReady(reasonFree: boolean, toolFree: boolean): OooNode<R> | undefined {
    const reason = reasonFree ? this.queues.reason.peek() : undefined
    const tool = toolFree ? this.queues.tool.peek() : undefined
    const pos = reason === undefined ? tool : tool === undefined ? reason : Math.min(reason, tool)
    if (pos === undefined) return undefined
    const id = this.insertionOrder[pos]
    if (id === undefined) throw new Error('invalid ready queue position')
    return this.get(id)
  }

  /** @internal Reserve a READY node immediately before invoking its executor. */
  start(node: OooNode<R>): void {
    this.queues[node.kind].pop()
    node.status = 'running'
  }

  add(...nodes: readonly OooNode<R>[]): void {
    const ids = new Set<string>()
    for (const node of nodes) {
      if (this.nodes.has(node.id) || ids.has(node.id)) throw new Error(`duplicate node id: ${node.id}`)
      ids.add(node.id)
    }
    for (const node of nodes) {
      // Forward references are legal: a node may depend on a node that a
      // running task will spawn later (dynamic discovery). A misspelled dep
      // surfaces as a scheduler deadlock with diagnostics, not silently.
      node.status ??= 'pending'
      this.nodes.set(node.id, node)
      this.positions.set(node.id, this.insertionOrder.length)
      this.insertionOrder.push(node.id)
      if (node.status === 'done') this.complete(node)
      if (node.status !== 'pending') continue
      for (const dep of node.dependsOn ?? []) {
        if (this.nodes.get(dep)?.status !== 'done') this.block(node, dep)
      }
      this.enqueue(node)
    }
  }

  addSpawned(parentId: string, nodes: readonly OooNode<R>[]): void {
    this.add(...nodes)
    for (const node of nodes) this.spawned.push(`${parentId} -> ${node.id}`)
  }

  get(id: string): OooNode<R> {
    const node = this.nodes.get(id)
    if (node === undefined) throw new Error(`unknown node: ${id}`)
    return node
  }

  /** Pending nodes whose dependencies are all done, in planner (insertion) order. */
  ready(): OooNode<R>[] {
    const out: OooNode<R>[] = []
    for (const id of this.insertionOrder) {
      const node = this.nodes.get(id)
      if (node === undefined || node.status !== 'pending') continue
      const depsDone = (node.dependsOn ?? []).every(dep => this.nodes.get(dep)?.status === 'done')
      if (depsDone) out.push(node)
    }
    return out
  }

  isDone(): boolean {
    for (const node of this.nodes.values()) {
      if (node.status !== 'done') return false
    }
    return true
  }

  /** Names of nodes that never settled, for diagnostics. */
  unfinished(): string[] {
    const out: string[] = []
    for (const node of this.nodes.values()) {
      if (node.status !== 'done') out.push(`${node.name}(${node.status})`)
    }
    return out
  }

  /**
   * Dependency rerouting for dynamic discovery: when a node spawns a
   * continuation, every still-pending node that waited on the spawner must
   * wait on the continuation instead — otherwise a dependent could dispatch
   * before the spawned work (and its continuation) has settled. Spawned nodes
   * are not in the graph yet when this runs, so the continuation's own
   * legitimate dependency on the spawner is never rewritten.
   */
  rerouteDependents(fromId: string, toId: string): void {
    if (fromId === toId) return
    const waiters = this.waiting.get(fromId)
    if (!waiters) return
    this.waiting.delete(fromId)
    for (const node of waiters) {
      if (!node.dependsOn) throw new Error('missing dependency list')
      node.dependsOn = node.dependsOn.map(dep => dep === fromId ? toId : dep)
      this.release(node)
      if (this.nodes.get(toId)?.status !== 'done') this.block(node, toId)
      this.enqueue(node)
    }
  }

  /** The first failed node in planner order, if any. */
  firstFailure(): OooNode<R> | undefined {
    for (const id of this.insertionOrder) {
      const node = this.nodes.get(id)
      if (node?.status === 'failed') return node
    }
    return undefined
  }
}

/**
 * Defense-in-depth dependency assertion for irreversible effects. This does
 * not validate external state, undo effects, or provide a reorder buffer.
 */
function assertEffectDependencies<R>(graph: TaskGraph<R>, node: OooNode<R>): void {
  if (node.effect !== 'irreversible') return
  const unsettled = (node.dependsOn ?? []).filter(dep => graph.get(dep).status !== 'done')
  if (unsettled.length > 0) {
    throw new Error(`effect dependency gate rejected ${node.name}: unsettled deps [${unsettled.join(', ')}]`)
  }
}

/**
 * Event-driven out-of-order scheduler.
 *
 * Admit READY work only when its execution slot is available. A waiting
 * exclusive tool prevents later READY tools from bypassing it, while reasoning
 * can continue. Classification is re-read on each admission scan.
 * Failure/abort stops admission and drains only work already started. Executors
 * must cooperate with cancellation themselves; an unending executor delays drain.
 */
export async function runOutOfOrder<R>(
  graph: TaskGraph<R>,
  executors: NodeExecutors<R>,
  options: {
    signal?: AbortSignal
    /** Positive integer; defaults to 10. Does not count the reasoning slot. */
    maxParallelTools?: number
    /** Synchronous current policy, defaults to parallel; irreversible wins. */
    toolMode?: (node: OooNode<R>) => 'parallel' | 'exclusive'
  } = {},
): Promise<ScheduleOutcome> {
  options.signal?.throwIfAborted()
  const traces: NodeTrace[] = []
  let reasonRunning = false
  let toolsRunning = 0
  let exclusiveRunning = false
  const maxParallelTools = options.maxParallelTools ?? 10
  if (!Number.isInteger(maxParallelTools) || maxParallelTools <= 0) {
    throw new RangeError('maxParallelTools must be a positive integer')
  }
  const inflight = new Set<Promise<void>>()
  let failure = graph.firstFailure()
  let wake = Promise.withResolvers<void>()
  const stopped = () => options.signal?.aborted || failure !== undefined
  const toolAvailable = () => !exclusiveRunning && toolsRunning < maxParallelTools

  // Total by construction: never rejects, so no detached run can trigger an
  // unhandled rejection. Failures are recorded on the node and surfaced by the
  // main loop's fail-fast check.
  const exec = async (node: OooNode<R>): Promise<void> => {
    const startedAt = Date.now()
    try {
      const result = node.kind === 'reason'
        ? await executors.runReason(node)
        : await executors.runTool(node)
      const spawned = node.spawn?.(result) ?? []
      if (spawned.length > 0) {
        graph.addSpawned(node.id, spawned)
        failure ??= spawned.find(child => child.status === 'failed')
      }
      node.result = result
      graph.complete(node)
    } catch (error) {
      failure ??= node
      node.status = 'failed'
      node.error = error
    }
    traces.push({ id: node.id, name: node.name, kind: node.kind, startedAt, settledAt: Date.now() })
  }

  const track = (run: Promise<void>): void => {
    inflight.add(run)
    void run.then(() => {
      inflight.delete(run)
      wake.resolve()
    })
  }

  const dispatch = (node: OooNode<R>, exclusive = false): void => {
    assertEffectDependencies(graph, node)
    graph.start(node)
    if (node.kind === 'reason') {
      reasonRunning = true
      const run = exec(node).finally(() => { reasonRunning = false })
      track(run)
    } else {
      toolsRunning++
      exclusiveRunning = exclusive
      track(exec(node).finally(() => {
        toolsRunning--
        if (exclusive) exclusiveRunning = false
      }))
    }
  }

  try {
    while (true) {
      options.signal?.throwIfAborted()
      if (failure) {
        const failed = graph.firstFailure() ?? failure
        throw new Error(`node ${failed.name} failed: ${String(failed.error)}`, { cause: failed.error })
      }
      let toolFree = toolAvailable()
      while (!stopped()) {
        const node = graph.nextReady(!reasonRunning, toolFree)
        if (!node) break
        if (node.kind === 'reason') {
          dispatch(node)
          continue
        }
        const exclusive = node.effect === 'irreversible' || options.toolMode?.(node) === 'exclusive'
        if (exclusive && toolsRunning > 0) {
          toolFree = false
          continue
        }
        if (stopped()) break
        dispatch(node, exclusive)
        toolFree = toolAvailable()
      }
      if (stopped()) continue
      if (inflight.size === 0) {
        if (graph.isDone()) break
        throw new Error(`scheduler deadlock: unfinished nodes [${graph.unfinished().join(', ')}]`)
      }
      // One waiter per wave avoids repeated race handlers on a long-lived tool.
      await wake.promise
      wake = Promise.withResolvers<void>()
    }
  } finally {
    // All exit paths drain only admitted work, including admission-policy errors.
    await Promise.all([...inflight])
  }
  return { traces, spawned: graph.spawned }
}
