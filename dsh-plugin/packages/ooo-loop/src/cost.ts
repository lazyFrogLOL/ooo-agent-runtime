import { z } from 'zod'
import type { Learned } from './calibration.ts'
import type { PlannerConfig } from './planner.ts'

// User-tunable latency assumptions in milliseconds, never billed amounts.
// Conservative defaults: small reads rarely justify a second model request.
const ms = z.number().int().min(0).max(3_600_000)
export const COSTS = z.strictObject({
  decisionMs: ms.optional(), requestMs: ms.default(800), reasoningMs: ms.optional(), mergeMs: ms.default(650),
  minSavingMs: ms.default(400), fileMs: ms.default(40), webMs: ms.default(1200),
  githubMs: ms.default(1200), mcpMs: ms.default(3500), testMs: ms.default(5000),
  maxParallel: z.number().int().min(1).max(10).default(4),
}).prefault({})

/** Estimate the join barrier for one model slot, serialized local reads and
 * bounded concurrent sources. Each candidate moves a prefix of ready inputs
 * to one early reasoning node. No extra planning call for this known topology. */
export function estimate(config: PlannerConfig, hostLimit = 10, simpleExtraction = false, history?: Learned) {
  const c = config.costs
  const requestMs = history?.first.ms ?? c.requestMs
  const direct = history?.direct.ms
  const reasoningMs = c.reasoningMs ?? (direct === undefined ? (simpleExtraction ? 1200 : 3200)
    : Math.max(0, direct - requestMs))
  const parallel = Math.min(hostLimit, c.maxParallel)
  const fileMs = history?.tools[0]?.ms ?? c.fileMs
  const inputs = config.files.map((_, i) => ({ id: 'F' + String(i + 1), readyMs: (i + 1) * fileMs }))
  const lanes = Array<number>(parallel).fill(config.files.length * fileMs)
  for (const source of config.sources) {
    const start = Math.min(...lanes)
    const readyMs = start + (source.expectedMs ?? history?.tools[inputs.length]?.ms ?? c[`${source.kind}Ms`])
    lanes[lanes.indexOf(start)] = readyMs
    inputs.push({ id: 'F' + String(inputs.length + 1), readyMs })
  }
  const barrierMs = Math.max(...lanes)
  const directMs = barrierMs + (direct ?? requestMs + reasoningMs)
  const sorted = inputs.toSorted((a, b) => a.readyMs - b.readyMs)
  let split: {
    early: string[]
    splitMs: number
    overlapMs: number
    savingMs: number
    earlyMs: number
    finalMs: number
    samples: number
  } | undefined
  for (let i = 1; i < inputs.length; i++) {
    const start = sorted[i - 1]?.readyMs
    if (start === undefined || sorted[i]?.readyMs === start) continue
    const early = sorted.slice(0, i).map(n => n.id)
    const measured = history?.split(early)
    const share = Math.round(reasoningMs * i / inputs.length)
    const earlyMs = measured?.early.ms ?? requestMs + share
    const finalMs = measured?.final.ms ?? requestMs + reasoningMs - share + c.mergeMs
    const overlapMs = Math.min(barrierMs - start, earlyMs)
    const splitMs = Math.max(barrierMs, start + earlyMs) + finalMs
    if (!split || splitMs < split.splitMs) {
      split = { early, splitMs, overlapMs, savingMs: directMs - splitMs, earlyMs, finalMs, samples: measured?.early.n ?? 0 }
    }
  }
  const calibration = history ? {
    family: history.family, first: history.first, direct: history.direct, tools: history.tools,
  } : undefined
  return { inputs, parallel, barrierMs, directMs, requestMs, calibration,
    reasoningMs, mergeMs: c.mergeMs, minSavingMs: c.minSavingMs, split }
}

export type Estimate = ReturnType<typeof estimate> & { dispatch?: import('./dispatch-cost.ts').DispatchEstimate; choice: 'direct' | 'split' | 'planner' | 'conditional' | 'batch' | 'ready' }
