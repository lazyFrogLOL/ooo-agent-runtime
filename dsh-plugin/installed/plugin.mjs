// An explicit headless provider route. The stock Agent Loop remains installed.
// Inner model calls use the host adapter, never our own route.
import { LlmAdapter, createUserMessage, expandAssistantStream } from '@deepseek-ai/dsh-llm'
import { runPlannedTurn } from '../packages/ooo-loop/src/dag.ts'
import { runLite } from './lite.mjs'
import { registerSources } from '../packages/ooo-loop/src/sources.ts'
import { PLANNER_CONFIG_SCHEMA } from '../packages/ooo-loop/src/planner.ts'
import { MockAdapter } from '../packages/ooo-mock-lab/src/index.ts'

export const name = 'ooo-planner'
export const inject = ['llm', 'agents', 'tools', 'headlessStartup']

export function apply(ctx, settings) {
  if (!settings?.planner) return
  const config = PLANNER_CONFIG_SCHEMA.parse(settings.planner)
  if (config.sources.length) registerSources(ctx, config)
  if (settings.toolsOnly) return
  const provider = settings.script ? 'ooo-fixture' : 'deepseek-official'
  if (settings.script) {
    const mock = new MockAdapter({ script: settings.script, thinkMs: 1 })
    ctx.llm.registerAdapter([provider], mock)
  }
  const { task, sessionId } = ctx.headlessStartup
  let started = false
  class Planner extends LlmAdapter {
    async *stream(options) {
      if (!task || sessionId || started || config.workspace !== process.cwd()) {
        throw Error('OOO requires one fresh headless task in the approved directory')
      }
      started = true
      const { model, signal } = options
      const user = createUserMessage({ content: [{ type: 'text', text: task }], source: { kind: 'user' } })
      let answer
      const execute = settings.lite ? runLite : runPlannedTurn
      await execute({
        ctx, signal, provider, model, sessionId: options.sessionId, input: [user],
        async prepareRequest(limit, requestSignal) {
          const preparedCall = await ctx.llm.prepareCall({
            provider, model, maxTokens: limit.maxTokens,
            ...settings.script ? {} : { reasoningEffort: limit.effort },
          }, requestSignal)
          return { config: preparedCall.config, preparedCall }
        },
        onAnswer(value) { answer = value },
      }, config)
      if (!answer) throw Error('Missing OOO answer')
      for (const { chunk } of expandAssistantStream(answer.stream)) yield chunk
    }
  }
  ctx.llm.registerAdapter(['ooo-planner'], new Planner())
}
