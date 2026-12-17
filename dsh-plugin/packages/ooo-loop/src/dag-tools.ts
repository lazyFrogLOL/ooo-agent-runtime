/** Tool adapter for the pinned 0.1.x host. The headless bundle uses the 0.3 batch API. */
import type { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { TOOL_ABORTED_BEFORE_DISPATCH, TOOL_RUNTIME_SCHEDULER, type ToolExecutionInput, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { DagNodeConfig } from './graph-config.ts'

export function visibleTools(ctx: Context) {
  return ctx.tools.schemas(ctx.agents.requireInitiator())
}

export function toolMode(ctx: Context, config: DagNodeConfig, signal: AbortSignal) {
  return ctx.tools.executionMode(toolInput(ctx, config, signal)).kind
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
export async function runToolNode(ctx: Context, config: DagNodeConfig, signal: AbortSignal): Promise<string> {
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
