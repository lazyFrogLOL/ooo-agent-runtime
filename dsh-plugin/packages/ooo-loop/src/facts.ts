import { z } from 'zod'
import { bodyOf } from './branches.ts'
import { parseAnswer } from './parse-json.ts'

const pointer = z.string().max(256).regex(/^(?:\/(?:[^~/]|~[01])*)+$/)
const common = { path: pointer, source: z.string().regex(/^F[1-9]\d*$/) }
const column = z.string().min(1).max(128)
export const operation = z.enum(['sum','difference','product','ratio'])
export function calculate(op: z.infer<typeof operation>, a: number, b: number) {
  switch (op) {
    case 'sum': return a + b
    case 'difference': return a - b
    case 'product': return a * b
    case 'ratio': return a / b
  }
}

export const FACTS = z.array(z.discriminatedUnion('kind', [
  z.strictObject({ ...common, kind: z.literal('json'), pointer }),
  z.strictObject({ ...common, kind: z.literal('calculation'), op: operation, inputs: z.array(pointer).min(2).max(32) })
    .refine(r => r.op !== 'ratio' || r.inputs.length === 2, 'ratio requires two operands'),
  z.strictObject({ ...common, kind: z.literal('csv'), key: column, equals: z.string().max(512),
    column, numeric: z.boolean().optional() }),
  z.strictObject({ ...common, kind: z.literal('tap'), metric: z.enum(['pass','fail','tests','skipped','cancelled','todo']) }),
])).min(1).max(64).refine(rows => new Set(rows.map(r => r.path)).size === rows.length, 'duplicate fact path')
type Rule = z.infer<typeof FACTS>[number]

// Infer only explicit source bindings, never guess from a coincidental key.
export function bindings(request: string) {
  if (!/\bjson\b/i.test(request)) return []
  const rows: unknown[] = []
  for (const m of request.matchAll(/(?:^|[，,。；;\s])([a-zA-Z_]\w*)\s*=\s*(F[1-9]\d*)#(\/[\w.~/-]+|tap\.\w+)(?=[，,。；;\s]|$)/g)) {
    const value = m[3] ?? ''
    rows.push({ path: '/' + String(m[1]), source: m[2], ...value.startsWith('/')
      ? { kind: 'json', pointer: value } : { kind: 'tap', metric: value.slice(4) } })
  }
  return rows.length ? FACTS.parse(rows) : []
}

export function atPath(value: unknown, path: string) {
  for (const part of path.slice(1).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, key)
      || (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key))) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

// Strict single-line CSV records. Reject malformed or ambiguous tables.
function cells(line: string) {
  const row: string[] = []
  const field = /(?:"((?:[^"]|"")*)"|([^",]*))(,|$)/y
  for (;;) {
    const match = field.exec(line)
    if (!match) throw new Error('invalid CSV')
    row.push(match[1]?.replaceAll('""','"') ?? match[2] ?? '')
    if (!match[3]) return row
  }
}

function extract(rule: Rule, source: string) {
  const body = bodyOf(source)
  if (!body.trim() || body.includes('[...truncated...]')) return
  if (rule.kind === 'json') return atPath(parseAnswer(body), rule.pointer)
  if (rule.kind === 'calculation') {
    const record = parseAnswer(body)
    const values = rule.inputs.map(p => atPath(record, p))
    // Exact integer arithmetic only. Reject an unsafe intermediate even
    // when cancellation would bring the final value back into range.
    if (!values.every((v): v is number => typeof v === 'number' && Number.isSafeInteger(v))) return
    const computed = values.reduce((a, b) => {
      const next = calculate(rule.op, a, b)
      return Number.isSafeInteger(next) ? next : NaN
    })
    return Number.isSafeInteger(computed) ? computed : undefined
  }
  if (rule.kind === 'tap') {
    const values = [...body.matchAll(/^# (\w+) (\d+)\r?$/gm)].filter(m => m[1] === rule.metric)
    return values.length === 1 ? Number(values[0]?.[2]) : undefined
  }
  const [header, ...rows] = body.replace(/^\uFEFF/, '').replace(/\r?\n$/, '').split(/\r?\n/).map(cells)
  if (!header || header.includes('') || new Set(header).size !== header.length
    || rows.some(row => row.length !== header.length)) return
  const key = header.indexOf(rule.key)
  const field = header.indexOf(rule.column)
  if (key < 0 || field < 0) return
  const found = rows.filter(row => row[key] === rule.equals)
  if (found.length !== 1) return
  const value = found[0]?.[field]
  if (!rule.numeric) return value
  return value && /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value) ? Number(value) : undefined
}

export function checkFacts(rules: Rule[], evidence: ReadonlyMap<string, string>, answer: unknown) {
  return rules.map((rule) => {
    const { path, source } = rule
    let expected: unknown
    try { expected = extract(rule, evidence.get(source) ?? '') } catch { expected = undefined }
    const supported = expected === null || typeof expected === 'string' || typeof expected === 'boolean'
      || (typeof expected === 'number' && Number.isFinite(expected) && Math.abs(expected) <= Number.MAX_SAFE_INTEGER)
    const status = !supported ? 'unavailable' : atPath(answer, path) === expected ? 'matched' : 'mismatch'
    return { path, source, status }
  })
}
