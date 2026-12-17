import { z } from 'zod'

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

/** Static graphs cannot refer to future model choices. Check before the first tool starts. */
export function validatePlan({ nodes, outputNode }: DagConfig): Map<string, DagNodeConfig> {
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
