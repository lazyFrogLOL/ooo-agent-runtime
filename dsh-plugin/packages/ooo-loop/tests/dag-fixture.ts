import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineContentToolFixture } from '@deepseek-ai/dsh-tools'
import { afterEach } from 'vitest'
import type { DagConfig, DagNodeConfig } from '../src/dag.ts'
import AgentLoop from '../src/index.ts'
import type { PlannerConfig } from '../src/planner.ts'
import { MockAdapter } from './mock-adapter.ts'

const close: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of close.splice(0).reverse()) await cleanup()
})
export const input = (text: string) => createUserMessage({
  content: [{ type: 'text', text }], source: { kind: 'user' },
})
export const reason = (id: string, dependsOn: string[] = [], prompt = id) =>
  ({ id, kind: 'reason' as const, name: id, prompt, dependsOn, arguments: {} })
export const tool = (id: string, name: string, dependsOn: string[] = [], topic = 'seed') =>
  ({ id, kind: 'tool' as const, name: id, tool: name, dependsOn, arguments: { topic } })
export async function setup(
  nodes: DagNodeConfig[] | undefined,
  script: (StreamChunk[] | (() => StreamChunk[]) | 'hang')[],
  maxTokens?: number,
  dag: Partial<DagConfig> = {},
  planner?: Partial<PlannerConfig>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'ooo-review-test-'))
  close.push(() => rm(dir, { recursive: true, force: true }))
  const ctx = new Context()
  close.push(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const adapter = new MockAdapter(script)
  ctx.effect(() => ctx.llm.registerAdapter(['mock'], adapter))
  const tracePath = join(dir, 'trace.json')
  await ctx.plugin(AgentLoop, {
    agents: [], ...nodes ? { dag: { tracePath, nodes, ...dag } } : {},
    ...planner ? { planner: { tracePath, ...planner } } : {},
  })
  const agent = await ctx.agentLoop.create(SessionId('test-review'), {
    provider: 'mock', model: 'mock', ...(maxTokens == null ? {} : { maxTokens }),
  })
  const errors: string[] = []
  ctx.on('agent/error', ({ error }) => { errors.push(String(error)) })
  const calls: string[] = []
  function register(name: string, scope = ctx) {
    return scope.tools.register(defineContentToolFixture({
      name, description: name, parameters: { topic: { type: 'string', required: true } },
      async execute(args) {
        calls.push(name + '/' + args.topic)
        return [{ type: 'text', text: '42' }]
      },
    }))
  }
  async function run() {
    agent.followup(input('trigger'))
    await agent.whenIdle()
  }
  return { ctx, agent, adapter, errors, calls, register, run, tracePath }
}
