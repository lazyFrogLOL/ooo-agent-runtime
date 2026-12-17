/** Infer only constrained, inspectable rules. Free prose and source material
 * are never parsed as executable schemas, expressions, URLs or instructions. */
import type { PlannerConfig } from './planner.ts'

type Evidence = ReadonlyMap<string, string>
type Kind = 'number' | 'integer' | 'string' | 'boolean' | 'array'
type Shape = {
  type?: Kind
  minItems?: number
  maxItems?: number
  items?: Shape
  description?: string
}

function count(raw?: string) {
  if (!raw) return
  const n = Number(raw) || '一二三四五六七八九十'.indexOf(raw.replace('两', '二')) + 1
  return n > 0 && n <= 1000 ? n : undefined
}

const types: [RegExp, Kind][] = [
  [/数组|列表|\barray\b/i, 'array'], [/布尔|\bboolean\b/i, 'boolean'],
  [/字符串|\bstring\b/i, 'string'], [/整数|\binteger\b/i, 'integer'], [/数字|数值型|\bnumber\b/i, 'number'],
]

function fieldShape(context: string): Shape {
  if (/\bnull\b|可空|可选/i.test(context)) return {}
  const rows = count(/([一二两三四五六七八九十]|\d{1,3})行\s*$/u.exec(context)?.[1])
  if (rows) return { type: 'array', minItems: rows, maxItems: rows }
  const type = types.find(([pattern]) => pattern.test(context))?.[1]
  if (type === 'array' && /前后值|前后两个数|before and after values/i.test(context)) {
    return { type, minItems: 2, maxItems: 2, items: { type: 'number' } }
  }
  if (type === 'array' && /标签|labels/i.test(context)) {
    return { type, items: { type: 'string' }, description: '仅填标签本身，若是括号内的指标名，去掉表头、项目名和括号。' }
  }
  return type ? { type } : {}
}

const reserved = /^(?:true|false|null|json|object|array|number|string|boolean|integer|properties|keys?|fields?|only|and|or)$/i
const dangerous = /^(?:__proto__|constructor|prototype)$/
const assignment = /(?:字段(?:名)?(?!选择|判断|决定|确定|排序|查找)|键名|(?:输出|返回|填写|提取|给出)|\b(?:fields?|keys?|output|return|extract|include)\b)/i
const outputZh = /(?:输出|返回|交付|生成|用|以)\s*(?:一个)?(?:合法的?|纯)?\s*JSON(?!\s*(?:文件|示例|范例|文本作为))/i
const outputEn = /\b(?:return|output|produce)\s+(?:only )?(?:a |an |one )?(?:valid )?json\b/i
const identifier = /(?:^|[\s：:\p{Script=Han}])([a-zA-Z_]\w{0,47})\s*$/u
const suffix = /(?:[:：]\s*|\s+)?(\([^()]*\)|字符串|布尔值?|整数|数组|数字|\b(?:string|integer|number|array|boolean))$/i

function inferSchema(request: string) {
  const negative = /(?:不要|禁止|无需|不能|不必|不)(?:输出|返回|生成|使用|用)\s*(?:一个)?\s*JSON|(?:do not|never) (?:return|output) (?:a )?json/i
  if (negative.test(request) || !(outputEn.test(request) || outputZh.test(request))) return
  if (/JSON\s*(?:数组|array)\b/i.test(request) || /JSON\s*数组/i.test(request)) return { type: 'array' }
  if (!/JSON\s*(?:对象|object)|字段|键名|各键|额外键|\b(?:fields?|keys?)\b/i.test(request)) return
  const fields = new Map<string, Shape>()
  let ambiguous = /(?:可选字段|optional (?:key|field)|嵌套|nested)/i.test(request)
  // Prefer explicit declarations. Retain descriptive clauses before a separate
  // formatting sentence (e.g. "输出得分 score、状态 status。返回 JSON 对象。").
  for (const sentence of request.split(/[。；;！？\n]|[.](?=\s|$)/)) {
    const op = assignment.exec(sentence)
    if (!op || /(?:例如|示例|比如|example|不要|禁止|不得|无需|不必|忽略|do not|never)/i.test(sentence.slice(0, op.index))) continue
    if (/^(?:字段|键名|fields?|keys?)$/i.test(op[0]) && /根据|按照|读取|查看|input|read/i.test(sentence.slice(0, op.index))) continue
    const list = sentence.slice(op.index + op[0].length)
      .replace(/\[[^\]]{1,400}]/g, ' ')
      .replace(/^(?:.*?JSON\s*(?:对象|object)?\s*[,，]?)?\s*(?:with\s+)?(?:字段(?:名)?|键名|fields?|keys?)\s*/i, '')
      .replace(/^(?:为|包括|是|仅有|are\b|include\b)?\s*[:：]?\s*/, '')
    const explicit = /字段|键名|\b(?:fields?|keys?)\b/i.test(sentence)
    const parts = list.replace(/[（(]([^()（）]{0,100})[)）]/g, (_, body: string) => '(' + body.replace(/[,，、]/g, ' ') + ')')
      .split(/[,，、]|(?:以及|和|与)(?=[\p{Script=Han} a-z])|\band\s+/iu)
    const candidates: [string, Shape][] = []
    for (const raw of parts) {
      const part = raw.trim().replace(/[\x60“”"']/g, '')
      if (!part || /(?:可选|optional|例如|比如|示例|不要|禁止|不含|不要包含)/i.test(part)) {
        if (part && !/(?:额外|其他)(?:键|字段)/.test(part)) ambiguous = true
        continue
      }
      // A field is an identifier at the end of its phrase, optionally typed.
      if (explicit && /^[\p{Script=Han}]{1,16}$/u.test(part) && /[\x60“"']/.test(raw)) {
        candidates.push([part, {}])
        continue
      }
      const typed = suffix.exec(part)
      const base = typed ? part.slice(0, typed.index) : part
      const m = identifier.exec(base)
      if (!m?.[1] || dangerous.test(m[1]) || reserved.test(m[1]) || (!explicit && /^[A-Z][A-Z0-9]*$/.test(m[1]))) {
        if (explicit && !/JSON|额外|其他|additional|extra/i.test(part)) ambiguous = true
        continue
      }
      const prefix = part.slice(0, m.index + (m[0].startsWith(m[1]) ? 0 : 1))
      if (prefix && !/[\p{Script=Han}]/u.test(prefix) && !/(?:number of |name of |total |as )/i.test(prefix)) continue
      if (/^(?:若为|如果|当|例如|输入|读取|来源于|使用的文件|按.*排序$)/.test(prefix)) continue
      candidates.push([m[1], fieldShape(prefix.trimEnd() + (typed?.[1] ?? ''))])
    }
    const all = candidates.length >= 2 || explicit || /^\s*[a-zA-Z_]\w*\s*[,，]\s*每行/.test(list)
    for (const [name, shape] of candidates) {
      const single = /^(?:输出|返回|return|output)\s+\w+$/i.test(sentence.trim())
        || /(?:输出|返回|提取)\s*(?:[\p{Script=Han}]{1,10}\s+|\x60)/u.test(sentence)
      if (!all && !shape.type && !single) continue
      fields.set(name, shape)
      if (fields.size > 32) return { type: 'object' }
    }
  }
  if (!fields.size || /嵌套|nested/i.test(request)) return { type: 'object' }
  const closed = !ambiguous && (/(?:不(?:加|要|含|允许)|禁止|不得)[^。；\n]{0,24}(?:额外|其他)(?:键|字段)/i.test(request)
    || /\bno (?:extra|additional) (?:fields|keys)/i.test(request))
  return { type: 'object', required: [...fields.keys()], properties: Object.fromEntries(fields),
    ...closed ? { additionalProperties: false } : {} }
}

export function inferGoal(request: string) {
  const text = request.length <= 8000 ? request : ''
  const require: string[] = []
  const forbid: string[] = []
  const commands: string[] = []
  const numbers: number[] = []
  const literal = /(必须包含|必须保留|逐字保留|原样保留|禁止出现|不得出现|must include|must not include|preserve)\s*(命令|数字|command|number)?/gi
  const quoted = /^\s*[:：]?\s*[\x60“"「]([^\x60”"」\n]{1,300})[\x60”"」]/
  for (const m of text.matchAll(literal)) {
    if (/(?:不要|不得|无需|不必|不|never |do not )$/i.test(text.slice(Math.max(0, m.index - 7), m.index))) continue
    const value = quoted.exec(text.slice(m.index + m[0].length))?.[1]
    if (!value) continue
    if (/禁止|不得|not/i.test(m[1] ?? '')) forbid.push(value)
    else if (/命令|command/i.test(m[2] ?? '')) commands.push(value)
    else if (/数字|number/i.test(m[2] ?? '') && Number.isFinite(Number(value))) numbers.push(Number(value))
    else require.push(value)
  }
  const lines = /(?<!不要|不得|不)(?:共|恰好|分成|写成|写|输出|用|[，,。])\s*([一二两三四五六七八九十]|\d{1,3})行(?:中文|英文|文字|[，。,]|$)/.exec(text)
  const english = /\b(?:exactly|write|return|output) (\d{1,3}) lines\b/i.exec(text)
  const schema = inferSchema(text)
  return { schema, require, forbid, commands, numbers,
    lines: schema ? undefined : count(lines?.[1] ?? english?.[1]),
    markers: !schema && !/(?:不必|不要|无需|不得)每行/.test(text) && /(?:每行|每条|分别|逐项|each).{0,30}\[F(?:编号|数字|#|\d+)\]/i.test(text),
    filenames: !schema && !/(?:不必|不要|无需|不得)(?:引用|标明)文件名/.test(text) && /引用文件名|标明文件名|cite (?:the )?file ?names/i.test(text),
  }
}

/** Evidence may fill a slot requested by the user. It can never declare a new
 * requirement. Restrict executable-looking literals to local project docs. */
export function documentFacts(config: PlannerConfig, request: string, evidence: Evidence) {
  const versions = new Map<string, Set<string>>()
  const binaries = new Set<string>()
  const flags = new Set<string>()
  const commands = new Set<string>()
  const goals: [RegExp, string[]][] = [
    [/准备|安装|初始化|setup|install/i, ['setup','install','init']],
    [/刷新|重建|重新构建|rebuild/i, ['build','rebuild']],
    [/测试|验收|检查|validate|test/i, ['check','test','verify']],
  ]
  const needsCommand = !/(?:不必|不要|无需|不得)(?:给出|列出)?命令/.test(request) && /命令|指令|\bcommands?\b/i.test(request)
  const needsVersion = !/(?:不必|不要|无需|不得)(?:给出|列出)?版本/.test(request)
    && /版本要求|版本前提|最低版本|所需版本|version requirements|prerequisites/i.test(request)
  const wantsOffline = /无需密钥|没有\s*(?:API|密钥)|离线|无密钥|付费|offline|without (?:a )?key/i.test(request)
  const wantsBilling = /付费|哪些命令.*费用|paid commands|incur charges/i.test(request)
  const wantsResume = /追问|续接|恢复会话|resume|follow.up/i.test(request)
  const pattern = /\b(Node(?:\.js)?|pnpm|npm|Yarn|Python|Java|Go|Ruby|Rust|Git|Bun|Deno)\s*(?:>=?|≥|v)?\s*(\d{1,3}(?:\.\d+){0,2})\b/gi
  if (needsCommand || needsVersion) {
    for (const [id, body] of evidence) {
      const file = config.files[Number(id.slice(1)) - 1]
      if (!file || !/\.(md|mdx|txt|rst)$/i.test(file)) continue
      let paidBlock = false
      let billingHeader = false
      for (const line of body.split('\n')) {
        if (needsVersion) for (const sentence of line.split(/[。；;!?]/)) {
          if (/无需|不需要|不支持|not required/i.test(sentence)) continue
          if (!/需要|要求|依赖|至少|使用|环境|require|prerequisite|version/i.test(sentence)) continue
          for (const m of sentence.matchAll(pattern)) {
            if (!m[1] || !m[2]) continue
            const runtime = m[1].toLowerCase().replace('.js', '')
            const values = versions.get(runtime) ?? new Set<string>()
            values.add(m[2])
            versions.set(runtime, values)
          }
        }
        if (!needsCommand) continue
        if (wantsBilling) {
          if (/\x60{3}/.test(line)) {
            paidBlock = billingHeader
            billingHeader = false
          } else if (/以下命令|following commands/i.test(line)) {
            billingHeader = /产生费用|需要付费|incur charges/i.test(line) && !/不会|无需|免费|不产生/.test(line)
          } else if (/^(?:\d+[:|]\s*)?#/.test(line)) {
            billingHeader = paidBlock = false
          }
        }
        for (const m of line.matchAll(/(?:^|[\x60|:>→\s])(\.\/[\w-]{1,48})\s+([a-z-]{2,24})(?=\s|\x60|$)/g)) {
          if (!m[1] || !m[2]) continue
          binaries.add(m[1])
          if (paidBlock && !/--(?:offline|mock|dry-run)\b/.test(line)) commands.add(m[1] + ' ' + m[2])
          if (goals.some(([wanted, verbs]) => wanted.test(request) && verbs.includes(m[2] ?? ''))) {
            commands.add(m[1] + ' ' + m[2])
          }
          for (const flag of line.match(/--(?:mock|offline|dry-run|session-id|resume|continue)\b/g) ?? []) {
            if (/--(?:mock|offline|dry-run)$/.test(flag) ? wantsOffline : wantsResume) flags.add(flag)
          }
        }
      }
    }
  }
  return {
    versions: [...versions].flatMap(([name, choices]) => choices.size === 1 ? [{ name, value: [...choices].join('') }] : []),
    commands: binaries.size === 1 && commands.size <= 8 ? [...commands] : [],
    flags: binaries.size === 1 ? [...flags] : [],
  }
}

// Bind only explicitly requested metadata to its own source.
// Never guess a title from body text or use a free-form MCP response as rules.
export function sourceFacts(config: PlannerConfig, request: string, evidence: Evidence) {
  const quotes: { source: string; quote: string }[] = []
  if (!/逐字|原样|verbatim|exact/i.test(request)) return quotes
  for (const [source, body] of evidence) {
    const input = config.sources[Number(source.slice(1)) - 1 - config.files.length]
    if (input?.kind === 'web' && /网页标题|page title|html title/i.test(request)) {
      const quote = /^HTML title: ([^\n]{1,200})\n/.exec(body)?.[1]
      if (quote && !quote.includes('&')) quotes.push({ source, quote })
    }
    if (input?.kind === 'github' && !input.issue && /默认分支|default branch/i.test(request)) {
      try {
        const data = JSON.parse(body) as { default_branch?: unknown }
        const quote = data.default_branch
        if (typeof quote === 'string' && /^[\w./-]{1,150}$/.test(quote)) quotes.push({ source, quote })
      } catch { /* Truncated metadata cannot establish a requirement. */ }
    }
  }
  return quotes
}

// For an ordered series of complete two-column numeric tables, a request for
// the file supplying a given record can be checked independently of the model.
export function recordOrigin(config: PlannerConfig, request: string, evidence: Evidence) {
  const order = /按(?:文件)?编号(?:从小到大|升序|从大到小|降序)/.exec(request)
  const match = /(最后|最先|最早|首次)(?:提供|记录|更新)\s*([\w-]{1,64})\s*(?:的)?(?:数值|值|数据)?的文件名\s+(\w{1,48})/.exec(request)
  if (!order || !match?.[2] || !match[3] || config.files.length < 2 || config.sources.length) return
  const key = match[2]
  const rows = new Map<number, string>()
  const ids = new Set<number>()
  for (const [i, file] of config.files.entries()) {
    const index = /^(?:[^/\d]*)(\d{1,9})\.csv$/i.exec(file)?.[1]
    const body = evidence.get('F' + String(i + 1))
    if (!body || !index || ids.has(Number(index))) return
    ids.add(Number(index))
    const lines = body.split('\n')
    const footer = /\(End of file - total (\d+) lines\)/.exec(body)
    const data = footer ? lines.filter(line => /^\d+[:|]\s*/.test(line)) : lines
    if (footer && Number(footer[1]) !== data.length) return
    for (const line of data) {
      if (!line.trim()) continue
      const row = /^(?:\d+[:|]\s*)?([\w-]+)\s*,\s*-?\d+(?:\.\d+)?\s*$/.exec(line)
      if (!row) return
      if (row[1] === key) rows.set(Number(index), file)
    }
  }
  const ascending = /升序|从小到大/.test(order[0])
  const pick = (match[1] === '最后') === ascending ? Math.max : Math.min
  const file = rows.get(pick(...rows.keys()))
  return file && { field: match[3], file }
}
