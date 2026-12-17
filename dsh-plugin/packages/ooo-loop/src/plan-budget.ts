import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { PlannerConfig } from './planner.ts'

type Stage = 'plan' | 'repair' | 'reason'
export interface RequestLimit {
  stage: Stage
  maxTokens: number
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
  allowance(stage: Stage, pending: number): RequestLimit {
    const { usage, limits } = this.snapshot()
    if (usage.requests + 1 + pending > limits.maxRequests) throw new Error('request budget exhausted')
    if (usage.requests !== usage.reported) throw new Error('missing token usage, cannot admit another request')
    const left = Math.min(limits.maxOutputTokens - usage.outputTokens,
      limits.maxTokens - usage.inputTokens - usage.outputTokens)
    if (left <= pending) throw new Error('token budget exhausted')
    // Reserve an equal share for each known downstream step. Planning and
    // repair need only a compact JSON object. Unspent tokens roll forward.
    const maxTokens = Math.min(Math.floor(left / (1 + pending)), stage === 'reason' ? left : 2048)
    return { stage, maxTokens, effort: stage === 'reason' ? this.workerEffort : 'off' }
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
