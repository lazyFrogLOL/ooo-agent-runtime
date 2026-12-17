// Native 0.3 root registry. Only the planner's approved inputs reach this adapter.
import { resolve } from 'node:path'
import { ToolCallId } from '@deepseek-ai/dsh-llm'

export function visibleTools(ctx) {
  return ctx.tools.getAll(ctx.agents.requireInitiator()).filter(tool => tool.name === 'read' || tool.name === 'ooo_source')
}

// Serialize native reads. Only our own parallel-safe source batches overlap.
export function toolMode(_ctx, node) {
  return node.tool === 'ooo_source' ? 'parallel' : 'exclusive'
}

export async function runToolNode(ctx, node, signal) {
  const source = node.tool === 'ooo_source' && node.arguments.ref === node.id
  if (!source && (node.tool !== 'read' || node.arguments.file_path !== node.name)) throw Error('Expected a planned input')
  const args = source ? { ref: node.id } : { file_path: node.name }
  const agent = ctx.agents.requireInitiator()
  const id = ToolCallId('ooo-' + node.id)
  signal.throwIfAborted()
  const batch = await ctx.tools.execute({
    agent, signal, maxParallelToolCalls: 1,
    calls: [{ type: 'tool-call', id, name: node.tool, arguments: JSON.stringify(args) }],
  })
  signal.throwIfAborted()
  const [item] = batch.results
  if (batch.results.length !== 1 || item.callId !== id) throw Error('Unexpected Harness read result')
  const { result } = item
  if (result.isError) throw Error('Harness input failed: ' + result.error.message)
  const text = result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
  if (source) return text
  // The native reader includes the absolute workspace path in its markup.
  const prefix = '<path>' + resolve(node.name) + '</path>'
  return text.startsWith(prefix) ? '<path>' + node.name + '</path>' + text.slice(prefix.length) : text
}
