import { z } from 'zod'
import { bodyOf, evaluate, type Branch, type Decision } from './branches.ts'

type Evidence = ReadonlyMap<string, string>
type Fact = { field: string; value: unknown; reason: string }
type Fields = Record<string, unknown>

const path = z.string().max(256).regex(/^(?:\/(?:[^~/]|~[01])*)+$/)
export const RELATIONS = z.array(z.strictObject({
  op: z.enum(['sum', 'difference', 'product', 'ratio']),
  inputs: z.array(path).min(2).max(32), output: path, tolerance: z.number().nonnegative().default(0),
}).refine(r => r.inputs.every(p => p !== r.output)
  && (r.op === 'sum' || r.op === 'product' || r.inputs.length === 2), 'invalid relation')).max(32)

function numberAt(answer: unknown, pointer: string) {
  let current = answer
  for (const part of pointer.slice(1).split('/')) {
    const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, key)) return NaN
    current = (current as Fields)[key]
  }
  return typeof current === 'number' && Number.isFinite(current) ? current : NaN
}

export function relationIssues(answer: unknown, rules: z.infer<typeof RELATIONS>) {
  return rules.flatMap((rule, i) => {
    const values = rule.inputs.map(p => numberAt(answer, p))
    const expected = values.reduce((a, b) => {
      switch (rule.op) {
        case 'sum': return a + b
        case 'product': return a * b
        case 'difference': return a - b
        case 'ratio': return a / b
      }
    })
    const actual = numberAt(answer, rule.output)
    const rounding = 4 * Number.EPSILON * Math.max(Math.abs(expected), Math.abs(actual))
    const equal = Number.isFinite(expected) && Number.isFinite(actual)
      && Math.abs(expected - actual) <= Math.max(rule.tolerance, rounding)
    return equal ? [] : ['relation:' + String(i) + ':' + rule.op]
  })
}

export function branchEvidence(branch: Branch, evidence: Evidence) {
  const { rule, record } = branch
  const root = evidence.get(rule.selector)
  if (!root) throw new Error('branch selector missing from output ancestry')
  const decision = evaluate(rule, root)
  const expected = decision.selected
  if (expected !== record.selected || (expected && !evidence.has(expected))
    || record.candidates.some(key => key !== expected && evidence.has(key))) {
    throw new Error('incomplete or inconsistent branch evidence')
  }
  record.verified = true
  record.status = expected ? 'complete' : 'skipped'
  return decision
}

// Bind result fields from the task itself. Numeric values never come from a
// grading file, a planner's instructions or a previous draft.
export function branchFacts(request: string, branch: Branch, decision: Decision, evidence: Evidence) {
  const facts: Fact[] = []
  const add = (field: string | undefined, value: unknown, reason: string) => {
    if (field && value !== undefined) facts.push({ field, value, reason })
  }
  const { rule } = branch
  const chosen = decision.selected ? bodyOf(evidence.get(decision.selected) ?? '') : ''
  if (rule.kind === 'field' || rule.kind === 'number') {
    add(rule.field, decision.value, '核对选择器字段，不能使用旧值。')
    const attrs = new Map<string, string>()
    for (const pair of chosen.matchAll(/(?:^|\s)(\w+)=([^\s,，。]+)/g)) {
      if (!pair[1] || !pair[2]) continue
      if (attrs.has(pair[1])) return facts
      attrs.set(pair[1], pair[2])
    }
    if (rule.kind === 'number') {
      for (const m of request.matchAll(/(\w+)\s*[（(]未触发(?:时|则)?(?:用|为)?\s*null[)）]/gi)) {
        if (m[1]) add(m[1], decision.selected ? attrs.get(m[1]) : null, '核对阈值和所选分支。未触发时该项应为 null。')
      }
    }
    for (const m of request.matchAll(/(\w+)\s*字符串/g)) {
      if (m[1]) add(m[1], attrs.get(m[1]), '从命中分支逐字提取字段值。')
    }
    for (const m of request.matchAll(/(\w+)\s*[（(](\w+)\s*(减|加|乘|-|\+|\*)\s*(\w+)[)）]/g)) {
      const a = Number(attrs.get(m[2] ?? ''))
      const b = Number(attrs.get(m[4] ?? ''))
      const v = m[3] === '减' || m[3] === '-' ? a - b : m[3] === '乘' || m[3] === '*' ? a * b : a + b
      if (Number.isFinite(v)) add(m[1], v, '按指定的操作数顺序重新核算命中分支中的数值。')
    }
  }
  if (rule.kind === 'percentile') {
    const field = /\breturn\s+(p\d{1,3}(?:_\w+)?)/i.exec(request)?.[1]
    if (field && Number(/^p(\d+)/i.exec(field)?.[1]) === rule.percentile) {
      add(field, decision.value, '使用升序样本的最近秩，排名从 1 开始。')
    }
    add(/number of samples\s+(\w+)/i.exec(request)?.[1], decision.count, '检查有效样本数。')
    if (!decision.selected) add(/(\w+)\s*\(or null\)/i.exec(request)?.[1], null, '未触发条件时可空字段应为 null。')
  }
  if (decision.trace && decision.hits) {
    const graph = decision.trace
    const trigger = decision.hits[0]
    const total = /(?:总耗时\s*)?(\w+)\s*取\s*makespanMs/.exec(request)?.[1]
    const flag = /是否满足\s*(\w+)/.exec(request)?.[1]
    const tool = /触发工具(?:名|编号)?\s*(\w+)/.exec(request)?.[1]
    const overlap = /与\s*([\w.-]+)\s*重叠毫秒\s*(\w+)/.exec(request)
    const saving = /默认侧与本次耗时差毫秒\s*(\w+)/.exec(request)?.[1]
    add(total, graph.makespanMs, '读取轨迹的总耗时字段。')
    add(flag, !!trigger, '仅统计 spawned 边的目标中 kind 为 tool 的记录，排除初始慢工具。')
    if (!trigger && /不满足时为\s*null/i.test(request)) {
      for (const key of [tool, overlap?.[2], saving]) add(key, null, '条件未触发，该项应为 null。')
    }
    if (trigger && decision.hits.length === 1) {
      add(tool, trigger.id, '核对唯一命中条件的工具节点 ID。')
      const other = graph.traces.find(t => t.id === overlap?.[1])
      if (other) {
        const start = Math.max(trigger.startedAt, other.startedAt)
        const end = Math.min(trigger.settledAt, other.settledAt)
        add(overlap?.[2], Math.max(0, end - start), '重叠时长用较早的结束时间减去较晚的开始时间，最小为零。')
      }
      const defaults = [...chosen.matchAll(/默认侧(?:的|总耗时为?)?\s*(\d+(?:\.\d+)?)\s*(毫秒|秒)/g)]
      const source = defaults[0]
      if (defaults.length === 1 && source) {
        const ms = Math.round(Number(source[1]) * (source[2] === '秒' ? 1000 : 1))
        add(saving, ms - graph.makespanMs, '把文档中的默认侧总时长换算成毫秒，再减本次 makespanMs。')
      }
    }
  }
  return facts
}

/** Support explicit, unambiguous filtered sum-of-products over simple CSV.
 * Quoted tables, duplicate keys, partial rows and nonnumeric cells abstain. */
export function tableFacts(request: string, files: string[], evidence: Evidence) {
  const pattern = /(?:计算|核算)\s*(\w+)\s*状态下每行\s*(\w+)\s*(?:乘|\*)\s*(\w+)\s*之和/
  const m = pattern.exec(request)
  if (!m || !m[2] || !m[3] || files.length < 2) return []
  const facts: Fact[] = []
  const totals = new Map<string, number>()
  for (const [index, file] of files.entries()) {
    const name = /^(\w+)\.csv$/i.exec(file)?.[1]
    const text = evidence.get('F' + String(index + 1))
    if (!name || totals.has(name) || !text) return []
    let lines: string[]
    try { lines = bodyOf(text).trim().split(/\r?\n/) } catch { return [] }
    const headers = lines.shift()?.split(',').map(s => s.trim()) ?? []
    if (headers.some(h => !/^\w+$/.test(h)) || new Set(headers).size !== headers.length) return []
    const status = headers.indexOf('status')
    const x = headers.indexOf(m[2])
    const y = headers.indexOf(m[3])
    if (Math.min(status, x, y) < 0) return []
    let total = 0
    for (const line of lines) {
      const cells = line.split(',').map(s => s.trim())
      if (cells.length !== headers.length || line.includes('"')) return []
      if (cells[status] !== m[1]) continue
      if (![x, y].every(i => /^-?\d+$/.test(cells[i] ?? ''))) return []
      total += Number(cells[x]) * Number(cells[y])
      if (!Number.isSafeInteger(total)) return []
    }
    totals.set(name, total)
    facts.push({ field: name, value: total, reason: '逐行检查状态，先乘再加，排除不匹配行。' })
  }
  const values = [...totals.values()]
  const sum = values.reduce((a, b) => a + b, 0)
  if (Number.isSafeInteger(sum)) facts.push({ field: 'total', value: sum, reason: '合计必须等于所有分支金额之和。' })
  const high = [...totals].filter(([, n]) => n === Math.max(...values))
  const field = /较高一方名称\s*(\w+)/.exec(request)?.[1]
  if (field && high.length === 1) facts.push({ field, value: high[0]?.[0], reason: '检查数值最高的分支。' })
  return facts
}

// An explicit root-level invocation and a unique separate working directory
// documented for the package tests are different places. Reject inversions,
// without inventing a working directory from the name of a command.
export function commandContext(request: string, evidence: Evidence, files: string[], commands: string[]) {
  if (!/仓库根目录|项目根目录|repository root/i.test(request) || !/包级|fork|宿主|package test/i.test(request)) return
  const roots = new Set<string>()
  const dirs = new Set<string>()
  const test = commands.find(c => /(?:vitest|jest|playwright) .*--config /.test(c))
  if (!test) return
  for (const [id, body] of evidence) {
    if (!/\.(?:md|mdx|rst|txt)$/i.test(files[Number(id.slice(1)) - 1] ?? '')) continue
    for (const m of body.matchAll(/根目录(?:运行|执行)\s*\x60(\.\/[\w-]{1,48})\s/g)) if (m[1]) roots.add(m[1])
    if (body.includes(test) && /宿主/.test(body)) {
      for (const m of body.matchAll(/(?:进入\s*\x60|# 在 )(\.?[\w-]+\/[\w/-]+)(?:\x60| 中)/g)) if (m[1]) dirs.add(m[1])
    }
  }
  const root = [...roots][0]
  const dir = [...dirs][0]
  if (!root || !dir || roots.size !== 1 || dirs.size !== 1) return
  const local = commands.filter(c => c.startsWith(root + ' ') && / (setup|install|init|check|test|verify|build|rebuild)$/.test(c))
  if (!local.length) return
  return { root, dir, test, local }
}

export function misplaced(text: string, ctx: NonNullable<ReturnType<typeof commandContext>>) {
  for (const part of text.replaceAll('\x60', '').split(/[。；;\n]/)) {
    const relative = part.lastIndexOf(ctx.dir)
    const root = Math.max(part.lastIndexOf('根目录'), part.lastIndexOf('仓库根'), part.lastIndexOf('项目根'))
    if (relative > root && ctx.local.some((c) => {
      const index = part.indexOf(c)
      return index > relative && !part.slice(relative, index).includes(ctx.test)
    })) return true
    if (root > relative && part.indexOf(ctx.test) > root && !part.slice(root).includes('宿主')) return true
  }
  return false
}

type Metric = { name: string; a: number; b: number; headers: string[] }
// Only handle unambiguous CSV rows of the form "name (unit)",x,y.
// Other shapes are left to an explicit relation or a model review.
export function metricRows(request: string, evidence: Evidence, files: string[]) {
  if (!/百分点差/.test(request) || !(/原值/.test(request) && /两列/.test(request) || /百分点差数组/.test(request))) return []
  const rows = new Map<string, Metric[]>()
  const labels = new Map<string, Map<string, string>>()
  for (const [id, text] of evidence) {
    if (!/\.csv$/i.test(files[Number(id.slice(1)) - 1] ?? '')) continue
    let content: string
    try { content = bodyOf(text) } catch { return [] }
    const lines = content.split(/\r?\n/)
    const headers = (lines[0] ?? '').split(',').slice(1).map(s => s.replaceAll('"', '').trim())
    const file = files[Number(id.slice(1)) - 1]?.replace(/\.csv$/i, '')
    if (!file) return []
    for (const line of lines) {
      const m = /^"?([^",()]{2,100}) \(([^"(),]{1,40})\)"?,(.+)$/.exec(line.trim())
      if (!m?.[1] || !m[2] || !m[3] || !request.includes(m[1])) continue
      const [name, label] = [m[1], m[2]]
      const units = labels.get(name) ?? new Map<string, string>()
      if (units.has(file)) return []
      units.set(file, label)
      labels.set(name, units)
      const values = m[3].split(',').map(s => s.trim().replace(/^"([^"]+)"$/, '$1'))
      if (values.length !== 2 || !values.every(v => /^\d+(?:\.\d{1,4})?$/.test(v) && Number(v) <= 100)) continue
      const entries = rows.get(name) ?? []
      entries.push({ name, headers, a: Number(values[0]), b: Number(values[1]) })
      rows.set(name, entries)
    }
  }
  return [...rows.values()].flatMap((entries) => {
    const row = entries[0]
    if (!row || entries.length !== 1) return []
    const units = labels.get(row.name) ?? new Map<string, string>()
    const changed = /不同指标|指标名|指标差异/.test(request) && new Set(units.values()).size > 1
    return [{ ...row, units, labels: changed ? [...units.values()] : [] }]
  })
}

export function metricIssues(rows: ReturnType<typeof metricRows>, text: string) {
  const lines = text.replace(/[\x60*]/g, '').split(/[。\n]/).filter(s => s.trim())
  return rows.flatMap((row, index) => {
    const candidates = lines.filter(s => s.includes(row.name))
    const expected = [row.a, row.b, Math.round(Math.abs(row.a - row.b) * 10000) / 10000]
    const complete = candidates.some((line) => {
      const values = [...line.replaceAll(row.name, '').matchAll(/(?<![\w.@])\d+(?:\.\d+)?(?![\d.])/g)].map(m => Number(m[0]))
      return expected.every((n) => {
        const i = values.indexOf(n)
        if (i < 0) return false
        values.splice(i, 1)
        return true
      })
    })
    const missing = row.labels.some(unit => !text.toLowerCase().split(unit.toLowerCase()).some((part, i, parts) =>
      i > 0 && !/[a-z0-9]$/.test(parts[i - 1] ?? '') && !/^[a-z0-9]/.test(part)))
    // Reject an explicit denial of the very unit used for a reported
    // difference. Quoting a mistaken percentage elsewhere is legitimate.
    const denial = /(\d+(?:\.\d+)?)\s*个?百分点[^。；;]{0,30}(?:并非|而非|不是|不属于|不能算作)\s*个?百分点/g
    const conflict = candidates.some(line => [...line.matchAll(denial)].some(m => Number(m[1]) === expected[2]))
    return complete && !missing && !conflict ? [] : ['metric:' + String(index)]
  })
}

// Order is taken from the requested list, not CSV row order. A direction
// must resolve to both distinct headers, otherwise no assertion is made.
export function metricArrays(request: string, evidence: Evidence, files: string[]): Fact[] {
  const delta = /([\w-]+)\s*减\s*([\w-]+)\s*百分点差数组\s*(\w+)/.exec(request)
  if (!delta?.[1] || !delta[2] || !delta[3]) return []
  const rows = metricRows(request, evidence, files)
  const start = request.slice(0, delta.index).trim().replace(/的$/, '').trim().split(/[，。；\n]/).at(-1)
  const list = start?.split('、').map(item => rows.find(r => r.name === item.trim())) ?? []
  const facts: Fact[] = []
  const difference: number[] = []
  const precision = /保留([一二三四1-4])位小数/.exec(request)?.[1]
  const factor = 10 ** (precision ? Number(precision) || '一二三四'.indexOf(precision) + 1 : 4)
  for (const row of list) {
    if (!row || row.headers.length !== 2) break
    const headers = row.headers.map(h => h.split(/\s+/).at(-1))
    const [a, b] = [headers.indexOf(delta[1]), headers.indexOf(delta[2])]
    if (a < 0 || b < 0 || a === b) break
    const diff = a === 0 ? row.a - row.b : row.b - row.a
    difference.push(Math.sign(diff) * Math.round((Math.abs(diff) + 1e-10) * factor) / factor)
  }
  if (list.length && difference.length === list.length) {
    facts.push({ field: delta[3], value: difference, reason: '按题目列举顺序逐行相减，核对表头方向及百分点单位。' })
  }
  const labels = /指标标签数组\s*(\w+)[（(]依次\s*([\w-]+)[、,]\s*([\w-]+)/.exec(request)
  if (labels?.[1] && labels[2] && labels[3]) {
    const row = rows.find(r => request.slice(0, labels.index).trimEnd().endsWith(r.name + ' 的')
      || request.slice(0, labels.index).trimEnd().endsWith(r.name + '的'))
    const pair = [row?.units.get(labels[2]), row?.units.get(labels[3])]
    if (pair.every(Boolean)) facts.push({ field: labels[1], value: pair, reason: '逐表核对该行的括号内标签，注意两份表可能不同。' })
  }
  return facts
}
