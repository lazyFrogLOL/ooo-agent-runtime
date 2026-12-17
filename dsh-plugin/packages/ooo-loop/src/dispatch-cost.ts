import type { PlannerConfig } from './planner.ts'
import type { Learned } from './calibration.ts'
import { numericRule } from './numeric-choice.ts'
import { layout } from './discovery.ts'

type Policy = NonNullable<PlannerConfig['discovery']>
type Job = { id:string; after:string[]; kind:'model' | 'exclusive' | 'parallel'; ms:number }

/** Event simulation. Preserve queue order, including a blocked exclusive read,
 * and reserve a single model slot. Compare the time until the common answer. */
function finish(jobs: Job[], parallel: number) {
  let now = 0
  const waiting = new Set(jobs)
  const running = new Map<Job,number>()
  const done = new Set<string>()
  while (waiting.size || running.size) {
    let tools = 0
    let exclusive = false
    let model = false
    for (const job of running.keys()) {
      if (job.kind === 'model') model = true
      else {
        tools++
        if (job.kind === 'exclusive') exclusive = true
      }
    }
    for (const job of waiting) {
      if (!job.after.every(id => done.has(id))) continue
      if (job.kind === 'model') {
        if (model) continue
        model = true
      } else {
        if (exclusive || tools >= parallel) continue
        if (job.kind === 'exclusive') {
          exclusive = true
          if (tools) continue
        }
        tools++
      }
      waiting.delete(job)
      running.set(job, now + job.ms)
    }
    if (!running.size) throw new Error('cyclic dispatch estimate')
    now = Math.min(...running.values())
    for (const [job, end] of running) {
      if (end !== now) continue
      running.delete(job)
      done.add(job.id)
    }
  }
  return now
}

export function dispatchCost(config: PlannerConfig, policy: Policy, parallel: number, request:string, learned?: Learned) {
  const { roots, chains } = layout(config,policy)
  const c = config.costs
  const decisionMs = c.decisionMs ?? learned?.decision.ms ?? c.requestMs
  const local = new Set(chains.flat().filter(refs => numericRule(config,request,refs)))
  function duration(ref: string) {
    const i = Number(ref.slice(1)) - 1
    const source = config.sources[i - config.files.length]
    return source?.expectedMs ?? learned?.tools[i]?.ms ?? (source ? c[`${source.kind}Ms`] : c.fileMs)
  }
  function kind(ref:string) {
    return Number(ref.slice(1)) <= config.files.length ? 'exclusive' : 'parallel'
  }
  function predict(batch:boolean) {
    const jobs: Job[] = roots.map(id => ({ id, kind:kind(id), after:[], ms:duration(id) }))
    let wave = roots
    const tails = policy.groups.map(g => g.selector)
    for (let level = 0; level < config.maxSpawnDepth; level++) {
      const next: string[] = []
      chains.forEach((chain,i) => {
        const refs = chain[level]
        const previous = tails[i]
        if (!refs || !previous) return
        const id = 'pick-' + String(i) + '-' + String(level)
        jobs.push({ id, kind:'model', after:batch ? wave : [previous], ms:local.has(refs) ? 0 : decisionMs })
        // Never open alternatives for prediction. Use their mean duration
        // and treat a mixed group as exclusive to avoid promising a free lane.
        const child = id + '-tool'
        const ms = Math.round(refs.reduce((n,r) => n + duration(r),0) / refs.length)
        jobs.push({ id:child, kind:refs.some(r => kind(r) === 'exclusive') ? 'exclusive' : 'parallel', after:[id], ms })
        next.push(child)
        tails[i] = child
      })
      wave = next
    }
    return finish(jobs,parallel)
  }
  const readyMs = predict(false)
  const batchMs = predict(true)
  const savingMs = batchMs - readyMs
  const choice = policy.dispatch === 'auto'
    ? savingMs > 0 && savingMs >= c.minSavingMs ? 'ready' : 'batch'
    : policy.dispatch
  return { requested:policy.dispatch, choice, readyMs, batchMs, savingMs, minSavingMs:c.minSavingMs, decisionMs,
    numericRules:local.size, decisionSamples:learned?.decision.n ?? 0, tools:learned?.tools ?? [] } as const
}

export type DispatchEstimate = ReturnType<typeof dispatchCost>
