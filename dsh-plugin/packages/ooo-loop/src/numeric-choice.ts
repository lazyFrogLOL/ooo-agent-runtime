import { bodyOf } from './branches.ts'
import { parseAnswer } from './parse-json.ts'
import type { PlannerConfig } from './planner.ts'

type Rule = {
  alternatives:string[]
  kind: 'rank' | 'threshold'
  evaluate: (values: Map<string,number>) => string | undefined
}

/** Inference is partial. Accept exactly two named alternatives and one
 * unambiguous comparison. Conditions come from the task, never the tool. */
export function numericRule(config: PlannerConfig, request: string, candidates: string[]) {
  if (candidates.length !== 2) return
  return findRule(config,request,candidates)
}

/** Bind against the whole approved catalog, before any proposal can admit
 * inputs. Duplicate labels are ambiguous and must not invent a constraint. */
export function numericPairs(config:PlannerConfig, request:string) {
  const ids = Array.from({ length:config.files.length + config.sources.length }, (_,i) => 'F' + String(i+1))
  return [findRule(config,request,ids,'rank'), findRule(config,request,ids,'threshold')]
    .flatMap(rule => rule ? [rule.alternatives] : [])
}

function findRule(config:PlannerConfig, request:string, candidates:string[], kind?:Rule['kind']): Rule | undefined {
  if (!config.inference || request.length > 4096) return
  // Output-only constraints do not negate an earlier input condition.
  const scope = request.replace(/(?:禁止|不得)(?:添加|输出)?额外(?:键|字段)(?=[，。！,\s]|$)/g, '')
  if (/请勿|不要|禁止|不得|并非|举例|示例|不在|不选/.test(scope)) return
  const labels = candidates.map((ref) => {
    const i = Number(ref.slice(1)) - 1
    const name = config.files[i] ?? config.sources[i - config.files.length]?.name ?? ''
    return { ref, label:name.split('/').at(-1)?.toLowerCase().replace(/\s/g,'') ?? '' }
  })
  function bind(a:string,b:string) {
    function match(term:string) {
      const t = term.toLowerCase().replace(/\s/g,'')
      const rows = labels.filter(({ label }) => {
        const ix = label.indexOf(t)
        if (ix < 0 || !t) return false
        const left = label[ix - 1] ?? ''
        const right = label[ix + t.length] ?? ''
        return !(/[a-z0-9]/.test(t[0] ?? '') && /[a-z0-9.]/.test(left))
          && !(/[a-z0-9]/.test(t.at(-1) ?? '') && /[a-z0-9]/.test(right))
      })
      return rows.length === 1 ? rows[0]?.ref : undefined
    }
    const yes = match(a)
    const no = match(b)
    return yes && no && yes !== no ? { yes,no } : undefined
  }
  const ranks = [...request.matchAll(
    /在\s*(\w+)\s*[、,，和与]\s*(\w+)\s*中(?:找出|选取|选择|取|选)(?:[\p{Script=Han}]{0,10}?)较(多|少|大|小|高|低)/gu,
  )]
  const rank = ranks[0]
  if (kind !== 'threshold' && ranks.length === 1 && rank?.[1] && rank[2] && rank[3]) {
    const a = rank[1]
    const b = rank[2]
    const refs = bind(a,b)
    const max = /多|大|高/.test(rank[3])
    if (refs) return { kind:'rank', alternatives:[refs.yes,refs.no], evaluate(values) {
      const x = values.get(a)
      const y = values.get(b)
      if (x === undefined || y === undefined) return
      if (x === y) throw new Error('ambiguous rank without a tie breaker')
      return (x > y) === max ? refs.yes : refs.no
    } }
  }
  if (kind === 'rank') return
  // Bind the immediately preceding output alias to an exact key or an
  // unambiguous camelCase suffix. Never select an arbitrary numeric field.
  const condition = /([A-Za-z_]\w{0,63})[。；，,]\s*(?:按(?:这个数|该值|此值)[^。；，,]{0,32}[，,]\s*)?(达到|超过|低于|至少|至多|不超过)\s*(\d+)/
  const unit = /\s*(?:次|项|对|个|件|条|份|人|行|分|秒|元)?(?:就|则)?/
  const alternatives = /(?:查|选|用|取)\s*([^，,。；]{1,24})[，,]\s*否则(?:查|选|用|取)?\s*([^，,。；]{1,24})/
  const rules = [...request.matchAll(new RegExp(condition.source + unit.source + alternatives.source,'gu'))]
  const rule = rules[0]
  if (rules.length !== 1 || !rule?.[1] || !rule[2] || !rule[4] || !rule[5]) return
  const alias = rule[1]
  const op = rule[2]
  const limit = Number(rule[3])
  const refs = bind(rule[4],rule[5])
  if (!refs || !Number.isSafeInteger(limit)) return
  return { kind:'threshold', alternatives:[refs.yes,refs.no], evaluate(values) {
    const parts = alias.split(/_|(?=[A-Z])/)
    const keys = [...values.keys()].filter(k => k === alias || (parts.length > 1 && parts.at(-1)?.toLowerCase() === k))
    const n = keys.length === 1 && keys[0] ? values.get(keys[0]) : undefined
    if (n === undefined) return
    const yes = op === '低于' ? n < limit : op === '超过' ? n > limit : op === '不超过' || op === '至多' ? n <= limit : n >= limit
    return yes ? refs.yes : refs.no
  } }
}

export function numericValues(text:string) {
  const body = bodyOf(text).trim()
  const lines = body.split(/\r?\n/).filter(line => line.trimStart().startsWith('{'))
  if (lines.length !== 1 || !lines[0] || lines[0].length > 2048) return
  if (lines[0] !== body && !body.startsWith(lines[0] + '\nTAP version 13\n')) return
  let row:unknown
  try {
    row = parseAnswer(lines[0])
  } catch { return }
  if (!row || typeof row !== 'object' || Array.isArray(row)) return
  const values = Object.entries(row).filter((pair): pair is [string,number] =>
    /^[\p{L}_][\p{L}\d_-]{0,31}$/u.test(pair[0]) && typeof pair[1] === 'number' && Number.isSafeInteger(pair[1]))
  if (!values.length || values.length > 6) return
  return new Map(values)
}
