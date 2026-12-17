/** Local latency observations. Nothing here is input to the provider. */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import type { PlannerConfig } from './planner.ts'
import type { DagTraceFile } from './dag.ts'

const ms = z.number().int().min(0).max(3_600_000)
const key = z.string().regex(/^[a-f0-9]{24}$/)
const sample = z.strictObject({
  at: z.number().int().positive(), group: key,
  tools: z.array(z.strictObject({ key, ms })).max(32),
  decision: ms.optional(), first: ms.optional(), direct: ms.optional(),
  split: z.strictObject({ partition: key, early: ms, final: ms }).optional(),
})
const profile = z.strictObject({ version: z.literal(1), samples: z.array(sample).max(96) })
export type Sample = z.infer<typeof sample>
export type Family = 'extract' | 'compute' | 'general'
const hash = (...values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 24)
const maxAge = 30 * 86400000

/** The partition matters: doing half the work early is different from doing a quarter. */
export const partition = (ids: string[]) => hash(ids.toSorted())

export function workload(config: PlannerConfig, family: Family) {
  const size = config.inputBytes ?? 0
  const tools = [...config.files.map(() => hash('read')), ...config.sources.map((s) => {
    if (config.discovery) return hash('follow-up', s.kind, s.name, s.kind === 'github' ? s.repo
      : s.kind === 'test' ? s.file : s.url, s.kind === 'mcp' ? s.tool : '')
    if (s.kind === 'test') return hash(s.kind, s.file)
    if (s.kind === 'github') return hash(s.kind, !!s.issue)
    return hash(s.kind, new URL(s.url).origin, s.kind === 'mcp' ? s.tool : '')
  })]
  return { family, tools, group: hash(family, size === 0 ? 0 : size < 2048 ? 1 : size < 8192 ? 2 : 3, tools) }
}

type Workload = ReturnType<typeof workload>
export function recent(samples: Sample[], now: number) {
  return samples.filter(s => s.at > now - maxAge && s.at <= now).slice(-96)
}

/** One vote per task. A single spike or a large batch cannot dominate the estimate. */
function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  return Math.round(((sorted[Math.floor((sorted.length - 1) / 2)] ?? 0) + (sorted[Math.floor(sorted.length / 2)] ?? 0)) / 2)
}

function measure(values: number[]) {
  const window = values.slice(-9)
  return { n: window.length, ms: window.length >= 3 ? median(window) : undefined }
}

export function learn(job: Workload, samples: Sample[]) {
  const matched = samples.filter(s => s.group === job.group)
  const tools = job.tools.map(id => measure(samples.flatMap((s) => {
    const rows = s.tools.filter(t => t.key === id)
    return rows.length ? [median(rows.map(t => t.ms))] : []
  })))
  const decision = measure(matched.flatMap(s => s.decision ?? []))
  const first = measure(matched.flatMap(s => s.first ?? []))
  const direct = measure(matched.flatMap(s => s.direct ?? []))
  function split(ids: string[]) {
    const k = partition(ids)
    const rows = matched.flatMap(s => s.split?.partition === k ? [s.split] : [])
    return { early: measure(rows.map(s => s.early)), final: measure(rows.map(s => s.final)) }
  }
  return { family: job.family, tools, decision, first, direct, split }
}
export type Learned = ReturnType<typeof learn>

export function observe(job: Workload, trace: DagTraceFile, now = Date.now()): Sample | undefined {
  const { budget, planning } = trace
  const estimate = planning?.estimate
  if (!budget || !estimate || !budget.usage.requests || budget.usage.reported !== budget.usage.requests
    || budget.attempts.some(a => a.stage === 'retry' || a.stage === 'audit' || a.stage === 'reference')
    || planning.validation?.passed === false || planning.repairReason || (planning.validation?.attempts.length ?? 0) > 1) return
  const elapsed = new Map(trace.traces.map(t => [t.id, t.settledAt - t.startedAt]))
  const tools = job.tools.flatMap((id, i) => {
    const duration = elapsed.get('F' + String(i + 1))
    return duration === undefined ? [] : [{ key: id, ms: duration }]
  })
  const row: Sample = { at: now, group: job.group, tools }
  if (planning.discoveries?.length) {
    const decisions = planning.discoveries.filter(r => r.via === 'model')
    const times = decisions.flatMap(r => elapsed.get(r.id) ?? [])
    if (times.length && times.length === decisions.length) row.decision = median(times)
  }
  const answer = elapsed.get('answer')
  // Only compare like-for-like local topologies. Planner/expansion calls have
  // different prompts, context and output lengths. Their tool timings still count.
  if ((estimate.choice === 'direct' || estimate.choice === 'split') && answer !== undefined) {
    const times = budget.attempts.flatMap(a => a.firstTokenMs === undefined ? [] : [a.firstTokenMs])
    if (times.length) row.first = median(times)
    if (estimate.choice === 'direct') row.direct = answer
    const early = elapsed.get('early')
    if (estimate.choice === 'split' && estimate.split && early !== undefined) {
      row.split = { partition: partition(estimate.split.early), early, final: answer }
    }
  }
  if (!tools.length && row.direct === undefined && !row.split) return
  return sample.safeParse(row).data
}

/** The directory is fixed by the trusted launcher. Never follow symlinks.
 * A missing, stale, malformed or unwritable cache cannot fail a valid task. */
export function localHistory(config: PlannerConfig, provider: string, model: string) {
  if (!config.calibration || !config.workspace || provider === 'mock' || provider === 'ooo-fixture') return
  const dir = join(config.workspace, '.ooo')
  const file = join(dir, 'latency-v1-' + hash(config.calibration, provider, model, ...(config.discovery ? ['dispatch'] : [])) + '.json')
  function read() {
    if (!existsSync(dir)) return []
    if (realpathSync(dir) !== dir || !lstatSync(dir).isDirectory()) throw new Error('unsafe calibration root')
    if (!existsSync(file)) return []
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 256 * 1024) throw new Error('invalid calibration data')
    const data = profile.parse(JSON.parse(readFileSync(file, 'utf8')))
    return recent(data.samples, Date.now())
  }
  function append(row: Sample) {
    if (config.mode !== 'execute') return
    const lock = file + '.lock'
    const tmp = file + '.' + randomUUID()
    try {
      if (!existsSync(dir)) mkdirSync(dir, { mode: 0o700 })
      if (realpathSync(dir) !== dir) return
      // No waiting on the critical path. Skip contention and recover abandoned locks.
      if (existsSync(lock) && Date.now() - lstatSync(lock).mtimeMs > 60000) unlinkSync(lock)
      writeFileSync(lock, '', { flag: 'wx', mode: 0o600 })
      try {
        const samples = [...read(), row].slice(-96)
        writeFileSync(tmp, JSON.stringify({ version: 1, samples }), { flag: 'wx', mode: 0o600 })
        renameSync(tmp, file)
      } finally {
        if (existsSync(tmp)) unlinkSync(tmp)
        unlinkSync(lock)
      }
    } catch { /* Calibration is best effort. */ }
  }
  try {
    return { samples: read(), append }
  } catch {
    return
  }
}
