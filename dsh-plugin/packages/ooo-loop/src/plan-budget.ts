import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { PlannerConfig } from './planner.ts'

type Stage = 'plan' | 'repair' | 'reason' | 'retry' | 'audit' | 'reference' | 'decide'
export interface RequestLimit {
  stage: Stage
  maxTokens: number
  allocation?: { remaining: number; pending: number; reserved: number; equalShare: number }
  effort: 'low' | 'off'
}
interface Attempt extends RequestLimit {
  node: string
  firstTokenMs?: number
  usage?: TokenUsage
}

function input(u: TokenUsage): number {
  return u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
}

/** One ledger per turn. The scheduler has exactly one model slot. Attach the
 * receipt in the stream, before checking finish, so failures are costed too. */
export class PlanBudget {
  private readonly attempts: Attempt[] = []
  private readonly limits
  constructor(config: PlannerConfig, private readonly workerEffort: RequestLimit['effort']) {
    this.limits = {
      maxRequests: config.maxRequests ?? config.maxNodes + 1,
      maxOutputTokens: config.maxOutputTokens,
      maxTokens: config.maxTokens,
      timeoutMs: config.timeoutMs,
    }
  }

  snapshot() {
    const receipts = this.attempts.flatMap(a => a.usage ? [a.usage] : [])
    const usage = {
      requests: this.attempts.length, reported: receipts.length,
      inputTokens: receipts.reduce((sum, u) => sum + input(u), 0),
      cachedInputTokens: receipts.reduce((sum, u) => sum + (u.cacheReadTokens ?? 0), 0),
      outputTokens: receipts.reduce((sum, u) => sum + u.outputTokens, 0),
    }
    return { limits: this.limits, usage, attempts: this.attempts }
  }

  /** Output is capped on the wire. Total usage includes prompt and cached
   * tokens, known only after a call. Never estimate a missing receipt as 0. */
  allowance(stage: Stage, pending: number, auditPending: boolean | number = false): RequestLimit {
    const { usage, limits } = this.snapshot()
    if (usage.requests + 1 + pending > limits.maxRequests) throw new Error('request budget exhausted')
    if (usage.requests !== usage.reported) throw new Error('missing token usage, cannot admit another request')
    const left = Math.min(limits.maxOutputTokens - usage.outputTokens,
      limits.maxTokens - usage.inputTokens - usage.outputTokens)
    if (left <= pending) throw new Error('token budget exhausted')
    const equalShare = Math.floor(left / (pending + 1))
    if (stage === 'decide') return { stage, maxTokens: Math.min(equalShare, 192), effort: 'off' }
    if (stage === 'plan' || stage === 'repair' || stage === 'audit' || stage === 'reference') {
      return { stage, maxTokens: Math.min(equalShare, stage === 'audit' || stage === 'reference' ? 768 : 2048), effort: 'off' }
    }
    // The last worker needs a real delivery slot. Give other pending workers
    // headroom based on receipts, sharing equally when the budget is tiny.
    const workers = pending - Number(auditPending)
    const previous = this.attempts.filter(a => a.stage === 'reason' || a.stage === 'retry')
    const spent = previous.map(a => a.usage?.outputTokens ?? 0)
    const typical = spent.length ? Math.ceil(spent.reduce((a, b) => a + b, 0) / spent.length) : equalShare
    const downstream = Math.min(equalShare, Math.max(384, Math.ceil(typical * 1.25)))
    const reserved = workers > 0 ? Math.min(equalShare, 1024) + (workers - 1) * downstream : 0
    const hold = reserved + Number(auditPending) * Math.min(768, equalShare)
    // Bound borrowing to avoid starving later branches. Every new call
    // recalculates this from actual output, total usage and newly spawned work.
    const cap = workers === 0 ? left : Math.floor(equalShare * (stage === 'retry' ? 1.5 : 1.35))
    const maxTokens = left < 1024 ? equalShare : Math.min(cap, left - hold)
    // With a small worker allocation hidden reasoning can consume the
    // entire slot before any evidence reaches its dependents.
    const compact = workers > 0 && maxTokens < 768
    return { stage, maxTokens, effort: stage === 'retry' || compact ? 'off' : this.workerEffort,
      allocation: { remaining: left, pending, reserved: left - maxTokens, equalShare } }
  }

  begin(node: string, limit: RequestLimit) {
    const started = performance.now()
    const attempt: Attempt = { node, ...limit }
    this.attempts.push(attempt)
    const receipt = (usage: TokenUsage) => {
      attempt.usage = usage
      if (usage.outputTokens > limit.maxTokens) throw new Error('provider exceeded output token budget')
      const total = this.snapshot().usage
      if (total.inputTokens + total.outputTokens > this.limits.maxTokens) {
        throw new Error('total token budget exceeded after provider usage report')
      }
    }
    return { receipt, firstToken() {
      attempt.firstTokenMs ??= Math.round(performance.now() - started)
    } }
  }
}
