/** Input admission is decided by local code, never by text returned by a tool.
 * Rules refer only to pre-approved local inputs. A branch has at most one winner. */
import { parseAnswer } from './parse-json.ts'
import { z } from 'zod'
import type { DagNodeConfig } from './graph-config.ts'
import type { PlannerConfig } from './planner.ts'

const id = z.string().regex(/^F[1-9]\d*$/)
const field = z.string().regex(/^[A-Za-z_]\w{0,63}$/)
const comparison = z.enum(['gt', 'gte', 'lt', 'lte'])
const threshold = { selector: id, target: id, op: comparison, threshold: z.number() }
export const BRANCH = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('field'), selector: id, field,
    cases: z.array(z.strictObject({ equals: z.union([z.string().max(128), z.boolean(), z.number()]), target: id })).min(1).max(31) }),
  z.strictObject({ kind: z.literal('number'), field, ...threshold }),
  z.strictObject({ kind: z.literal('percentile'), percentile: z.number().int().min(1).max(100), ...threshold }),
  z.strictObject({ kind: z.literal('spawn-duration'), ...threshold }),
])
export type Rule = z.infer<typeof BRANCH>
export type BranchRecord = {
  kind: Rule['kind']
  selector: string
  candidates: string[]
  status: 'pending' | 'selected' | 'skipped' | 'complete' | 'invalid'
  selected?: string
  verified?: boolean
}
const span = z.object({ id: z.string(), kind: z.enum(['reason', 'tool']),
  startedAt: z.number().int(), settledAt: z.number().int() }).refine(t => t.settledAt >= t.startedAt)
const trace = z.object({ makespanMs: z.number().int().nonnegative(), traces: z.array(span), spawned: z.array(z.string()) })
export type Decision = {
  selected?: string | undefined
  value?: unknown
  count?: number
  trace?: z.infer<typeof trace>
  hits?: z.infer<typeof span>[]
}

/** Decode complete Harness reads only. Never treat a clipped prefix as evidence of absence. */
export function bodyOf(text: string) {
  if (!text.startsWith('<path>')) return text
  const content = /<content>\r?\n([\s\S]*?)\r?\n\r?\n\(End of file - total (\d+) lines\)\r?\n<\/content>\s*$/.exec(text)
  if (!content?.[1]) throw new Error('branch requires a complete file')
  const lines = content[1].split(/\r?\n/)
  if (Number(content[2]) !== lines.length) throw new Error('incomplete input')
  return lines.map((line, i) => {
    const prefix = String(i + 1) + ': '
    if (!line.startsWith(prefix)) throw new Error('invalid read envelope')
    return line.slice(prefix.length)
  }).join('\n')
}

function compare(op: z.infer<typeof comparison>, n: number, threshold: number) {
  switch (op) {
    case 'gt': return n > threshold
    case 'gte': return n >= threshold
    case 'lt': return n < threshold
    case 'lte': return n <= threshold
  }
}

export function evaluate(rule: Rule, text: string): Decision {
  const body = bodyOf(text)
  if (rule.kind === 'percentile') {
    const rows = body.trim().split(/\r?\n/).map(line => line.trim())
    if (/^[a-zA-Z_]\w*$/.test(rows[0] ?? '')) rows.shift()
    if (!rows.length || rows.some(s => !/^-?\d+(?:\.\d+)?$/.test(s) || !Number.isFinite(Number(s)))) {
      throw new Error('expected a single numeric column')
    }
    const value = rows.map(Number).sort((a, b) => a - b)[Math.ceil(rows.length * rule.percentile / 100) - 1]
    if (value === undefined) throw new Error('no samples')
    return { value, count: rows.length, selected: compare(rule.op, value, rule.threshold) ? rule.target : undefined }
  }
  const data: unknown = parseAnswer(body)
  if (rule.kind === 'spawn-duration') {
    const graph = trace.parse(data)
    const ids = new Set(graph.traces.map(t => t.id))
    if (ids.size !== graph.traces.length) throw new Error('duplicate trace id')
    const children = new Set<string>()
    for (const edge of graph.spawned) {
      const parts = edge.split(' -> ')
      if (parts.length !== 2 || !parts[1] || parts.some(k => !ids.has(k)) || parts[0] === parts[1]) {
        throw new Error('invalid spawn edge')
      }
      children.add(parts[1])
    }
    const hits = graph.traces.filter(t => t.kind === 'tool' && children.has(t.id)
      && compare(rule.op, t.settledAt - t.startedAt, rule.threshold))
    return { trace: graph, hits, selected: hits.length ? rule.target : undefined }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.hasOwn(data, rule.field)) {
    throw new Error('missing selector field')
  }
  const value: unknown = (data as Record<string, unknown>)[rule.field]
  if (rule.kind === 'field') {
    const match = rule.cases.find(item => item.equals === value)
    if (!match) throw new Error('unknown branch value')
    return { selected: match.target, value }
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('selector must be numeric')
  return { value, selected: compare(rule.op, value, rule.threshold) ? rule.target : undefined }
}

function ref(config: PlannerConfig, name: string) {
  const i = config.files.indexOf(name)
  if (i < 0) throw new Error('unapproved conditional input')
  return 'F' + String(i + 1)
}

const operator: Record<string, z.infer<typeof comparison>> = {
  大于等于: 'gte', 小于等于: 'lte', 大于: 'gt', 小于: 'lt', 超过: 'gt', '>=': 'gte', '<=': 'lte', '>': 'gt', '<': 'lt',
}
function infer(config: PlannerConfig, request: string): Rule | undefined {
  const head = /^(?:请)?先只读\s*([\w./-]+\.\w+)[，。,\s]/.exec(request)
    ?? /^Read\s+([\w./-]+\.\w+) first[.,]/i.exec(request)
  if (!head?.[1]) return
  const select = /根据\s*(\w+)\s*字段选择[：:]/.exec(request)
  if (select?.[1]) {
    const matches = [...request.matchAll(/若为\s*([\w-]+)\s*[，,]\s*(?:补查|读取)\s*([\w./-]+\.\w+)/g)]
    if (!matches.length) return
    const cases = matches.map(m => ({ equals: m[1] ?? '', target: ref(config, m[2] ?? '') }))
    return { kind: 'field', selector: ref(config, head[1]), field: select[1], cases }
  }
  const spawn = /只有(?:运行时)?动态追加的\s*tool\s*耗时(超过|至少|大于等于|小于)\s*(\d+(?:\.\d+)?)\s*(毫秒|秒)时[，,]\s*才(?:独立)?补查\s*([\w./-]+\.\w+)/i
  const duration = spawn.exec(request)
  if (duration?.[4]) return {
    kind: 'spawn-duration', selector: ref(config, head[1]), target: ref(config, duration[4]),
    op: duration[1] === '超过' ? 'gt' : duration[1] === '小于' ? 'lt' : 'gte',
    threshold: Number(duration[2]) * (duration[3] === '秒' ? 1000 : 1),
  }
  const ranked = /only if p(\d{1,3}) (?:strictly )?(exceeds|is at least|is below) (\d+(?:\.\d+)?)\s*(?:ms)?, read ([\w./-]+\.\w+)/i
  const pct = ranked.exec(request)
  if (pct?.[4] && /nearest[- ]rank/i.test(request)) return {
    kind: 'percentile', selector: ref(config, head[1]), target: ref(config, pct[4]),
    percentile: Number(pct[1]), threshold: Number(pct[3]),
    op: pct[2]?.toLowerCase() === 'exceeds' ? 'gt' : pct[2]?.toLowerCase() === 'is below' ? 'lt' : 'gte',
  }
  const numeric = /(?:仅当|只有)\s*(\w+)\s*(大于等于|小于等于|大于|小于|超过|>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)\s*时?\s*[，,]\s*才?(?:补查|读取)\s*([\w./-]+\.\w+)/
  const test = numeric.exec(request)
  if (test?.[4] && test[1]) return {
    kind: 'number', selector: ref(config, head[1]), target: ref(config, test[4]), field: test[1],
    op: operator[test[2] ?? ''] ?? 'gt', threshold: Number(test[3]),
  }
}

export function branchRule(config: PlannerConfig, request: string) {
  const raw = config.branch ?? (config.inference ? infer(config, request.trim()) : undefined)
  if (!raw) return
  const rule = BRANCH.parse(raw)
  const candidates = rule.kind === 'field' ? rule.cases.map(c => c.target) : [rule.target]
  if (rule.kind === 'field' && new Set(rule.cases.map(c => c.equals)).size !== rule.cases.length) {
    throw new Error('ambiguous branch selector')
  }
  const scope = new Set([rule.selector, ...candidates])
  if (scope.size !== candidates.length + 1 || config.sources.length || scope.size !== config.files.length
    || config.files.some((_, i) => !scope.has('F' + String(i + 1)))) {
    throw new Error('conditional inputs must match the approved files exactly')
  }
  const record: BranchRecord = { kind: rule.kind, selector: rule.selector, candidates, status: 'pending' }
  return { rule, record }
}
export type Branch = NonNullable<ReturnType<typeof branchRule>>

/** For an explicit per-file parallel reduction, check the input ancestry
 * before dispatch. No worker may later request its sibling's evidence. */
export function isolatedWorkers(config: PlannerConfig, request: string, nodes: DagNodeConfig[], output: string) {
  if (!config.inference || config.files.length < 2 || config.sources.length
    || !/(?:并行独立|独立并行|各自独立|分别独立|independently in parallel)/i.test(request)
    || !/(?:再合并|最后汇总|然后合并|then (?:merge|combine))/i.test(request)
    || !config.files.every(file => request.includes(file))) return
  const byId = new Map(nodes.map(n => [n.id, n]))
  // The plan is already acyclic. Each pre-merge node and each immediate
  // operand of the merge must belong to exactly one distinct input cone.
  const memo = new Map<string, Set<string>>()
  function inputs(id: string): Set<string> {
    const cached = memo.get(id)
    if (cached) return cached
    const node = byId.get(id)
    const result = new Set(node?.kind === 'tool' ? [id] : node?.dependsOn.flatMap(dep => [...inputs(dep)]))
    memo.set(id, result)
    return result
  }
  const merge = byId.get(output)
  const workers = nodes.filter(n => n.kind === 'reason' && n.id !== output).map(n => n.id)
  if (!merge || merge.dependsOn.length !== config.files.length || inputs(output).size !== config.files.length
    || merge.dependsOn.some(id => !workers.includes(id)) || workers.some(id => inputs(id).size !== 1)) {
    throw new Error('independent file branches must stay separate until the final merge')
  }
  return workers
}
