import { Ajv } from 'ajv'
import { z } from 'zod'
import { inferGoal, documentFacts, sourceFacts, recordOrigin } from './requirements.ts'
import type { PlannerConfig } from './planner.ts'

const required = z.string().trim().min(1).max(800)
export const CONTRACT = z.strictObject({
  schema: z.record(z.string(), z.json()).optional(),
  requiredText: z.array(required).max(64).optional(),
  commands: z.array(required).max(16).optional(),
  fields: z.record(z.string().max(256).regex(/^(?:\/(?:[^~/]|~[01])*)+$/),
    z.union([z.string().max(800), z.number(), z.boolean(), z.null()])).optional(),
  numbers: z.array(z.number()).max(64).optional(),
  citations: z.array(z.strictObject({ source: z.string().regex(/^F[1-9]\d*$/), quote: required })).max(32).optional(),
  maxChars: z.number().int().positive().max(1000000).optional(),
}).refine(obj => Object.keys(obj).length > 0, 'empty answer contract')

export interface Inferred {
  schema: Record<string, unknown> | undefined
  lines: number | undefined
  markers: boolean
  filenames: boolean
  required: number
  forbidden: number
  numbers: number
  versions: number
  flags: number
  quotes: number
  provenance: number
  commands: number
}
export type Validation = { checks: string[]; attempts: { node: string; issues: string[] }[]; passed: boolean }
type Evidence = ReadonlyMap<string, string>

// Parse first, then inspect the original key tokens: JSON.parse alone silently
// overwrites duplicates, even when two differently escaped keys decode alike.
function parseAnswer(raw: string): unknown {
  const result: unknown = JSON.parse(raw)
  const stack: Set<string>[] = []
  for (const m of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/gu)) {
    const token = m[0]
    if (token === '{') stack.push(new Set())
    else if (token === '}') stack.pop()
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1)) as string
      const keys = stack.at(-1)
      if (!keys) throw new Error('unexpected key')
      if (keys.has(key)) throw new Error('duplicate key')
      keys.add(key)
    }
  }
  return result
}

function compile(schema: Record<string, unknown>) {
  // Local draft-07 only. Never fetch/execute schemas from a model or tool.
  function inspect(obj: unknown) {
    if (!obj || typeof obj !== 'object') return
    for (const [key, value] of Object.entries(obj)) {
      if (key === '$async' || (key === '$ref' && (typeof value !== 'string' || !value.startsWith('#')))) {
        throw new Error('only synchronous local JSON schemas are supported')
      }
      inspect(value)
    }
  }
  inspect(schema)
  return new Ajv({ allErrors: true, strict: true, strictRequired: false, ownProperties: true }).compile(schema)
}

function evidenceCommands(request: string, evidence: Evidence) {
  if (!/命令|指令|\bcommands?\b/i.test(request) || /(?:不必|不要|无需|不得)(?:给出|列出)?命令/.test(request)) return []
  const lines = [...evidence.values()].flatMap(body => body.split('\n'))
  const commands = new Set<string>()
  for (const line of lines) {
    // Accept a single literal test invocation from a numbered Harness read.
    // Never execute evidence, or interpret pasted shell expressions.
    const invocation = /(?:^|[|:>→\t ]\s*)((?:npm|pnpm|yarn|npx|bun) (?:exec )?(vitest|jest|playwright) (?:run|test) [\w./= -]{1,360})\s*$/i
    const match = invocation.exec(line)
    if (!match?.[1] || !match[2]) continue
    if (request.toLowerCase().includes(match[2].toLowerCase())
      || (/fork|包级|分支测试/i.test(request) && /--config\s/.test(match[1]))) commands.add(match[1].trim())
  }
  // A shorter form without trailing flags can coexist in the quick start.
  // Diverging options are ambiguous: require an explicit contract instead.
  const variants = [...commands]
  const full = variants.find(cmd => variants.every(prefix => cmd === prefix || cmd.startsWith(prefix + ' ')))
  return full ? [full] : []
}

export function answerChecker(config: PlannerConfig, request: string) {
  const spec = config.contract
  const goal = !spec && config.inference ? inferGoal(request) : undefined
  const automatic = !/(?:不要|禁止|无需|不能)(?:输出|返回)\s*JSON|(?:do not|never) (?:return|output)/i.test(request)
    && /(?:输出|返回)\s*(?:一个)?(?:合法的?|纯)?\s*JSON\s*对象|\b(?:return|output) (?:only )?(?:a |one )?(?:valid )?json object\b/i.test(request)
  const schema = spec?.schema ?? goal?.schema ?? (!goal && automatic ? { type: 'object' } : spec?.fields ? {} : undefined)
  const validate = schema && compile(schema)
  const citations = spec?.citations ?? []
  if (citations.some(c => Number(c.source.slice(1)) > config.files.length + config.sources.length)) {
    throw new Error('citation refers to an unapproved input')
  }
  const inferred: Inferred | undefined = goal && {
    schema: goal.schema, lines: goal.lines, markers: goal.markers, filenames: goal.filenames,
    required: goal.require.length, forbidden: goal.forbid.length, numbers: goal.numbers.length,
    versions: 0, flags: 0, quotes: 0, provenance: 0, commands: goal.commands.length,
  }
  const numbers = spec?.numbers ?? goal?.numbers ?? []
  const validation: Validation = { checks: [], attempts: [], passed: false }
  function literals(evidence: Evidence) {
    // Only actual ancestors may supply citations and documented literals.
    const cite = goal?.filenames ?? /引用文件名|标明文件名|cite (?:the )?file ?names/i.test(request)
    const names = cite ? config.files.filter((_, i) => evidence.has('F' + String(i + 1))) : []
    const facts = goal && !schema ? documentFacts(config, request, evidence) : undefined
    const origin = goal?.schema ? recordOrigin(config, request, evidence) : undefined
    const quotes = goal?.markers ? sourceFacts(config, request, evidence) : citations
    const versions = facts?.versions ?? []
    const flags = facts?.flags ?? []
    const list = [...new Set([...(spec?.commands ?? goal?.commands ?? []),
      ...evidenceCommands(request, evidence), ...(facts?.commands ?? [])])]
    const required = [...new Set([...(spec?.requiredText ?? goal?.require ?? []), ...names, ...flags])]
    if (inferred) Object.assign(inferred, {
      commands: list.length, versions: versions.length, flags: flags.length, quotes: quotes.length, provenance: origin ? 1 : 0,
    })
    return { versions, list, required, quotes, origin }
  }
  function reminder(evidence: Evidence, whole?: number) {
    const { versions, list, required, quotes, origin } = literals(evidence)
    const runtimes = versions.map(v => v.name + ' ' + v.value)
    const cap = Math.min(whole ?? Infinity, spec?.maxChars ?? Infinity)
    const fixed = [...new Set([...list, ...required, ...runtimes])]
      .filter((s, _, items) => !items.some(t => t !== s && t.includes(s)))
      .reduce((n, s) => n + Array.from(s).length, 0)
    // Account for literal strings before budgeting space for free prose.
    const compact = Number.isFinite(cap) && fixed > 0 && !schema
      ? [
        `全文最多 ${cap} 字符。必备原文约占 ${fixed} 字符，每项只出现一次。`,
        `其余解释力争只用 ${Math.max(1, Math.floor((cap - fixed) * 0.44))} 个字符。`,
        '不要标题、代码围栏或长句。以短语并列，命令集中列出。版本号及参数勿省略，来源放同一行。不要重复任何路径。',
        '只保留要求的事实，不要展开命令示例或背景。',
      ].join('') : ''
    const supported = quotes.filter(c => evidence.get(c.source)?.includes(c.quote))
    return [
      schema && '交付一个符合此 JSON Schema 的纯 JSON 值，不能带代码围栏或重复键。' + JSON.stringify(schema),
      origin && '核对来源字段 ' + origin.field + '，逐文件定位指定记录，按题定顺序选择实际提供该记录的文件。',
      goal?.lines && '恰好输出 ' + String(goal.lines) + ' 个非空行。',
      goal?.markers && '每行必须带半角方括号的实际编号，不能只写来源名，不能虚构。可用的编号为 '
        + [...evidence.keys()].map(key => '[' + key + ']').join('、'),
      goal?.forbid.length && '成稿中禁止出现 ' + JSON.stringify(goal.forbid),
      goal?.numbers.length && '必须保留以下数字 ' + JSON.stringify(goal.numbers),
      runtimes.length && '这些版本要求均需保留，名称和版本号相邻 ' + JSON.stringify(runtimes),
      required.length && '必须逐字保留 ' + JSON.stringify(required),
      list.length && goal && /付费|产生费用/.test(request) && '标明测试所在目录，区分免费与计费命令，保留必要参数。',
      list.length && '以下命令必须作为原文完整引用，保留参数，禁止执行。' + JSON.stringify(list),
      supported.length && '逐项原文引用证据并在同一行标注对应的 [F编号]。' + JSON.stringify(supported),
      spec?.maxChars && '全文包含空白与标点最多 ' + String(spec.maxChars) + ' 个字符。',
      compact,
    ].filter(Boolean).join('\n')
  }
  function check(node: string, text: string, evidence: Evidence, tooLong?: boolean) {
    const checks = new Set<string>()
    const issues: string[] = []
    const hints: string[] = []
    let parsed: unknown
    if (validate) {
      checks.add('schema')
      try {
        parsed = parseAnswer(text)
        if (!validate(parsed)) {
          for (const e of (validate.errors ?? []).slice(0, 12)) {
            const field = e.keyword === 'required' ? '.' + String(e.params['missingProperty']) : ''
            issues.push('schema:' + e.keyword + ':' + (e.instancePath + field).slice(0, 120))
          }
        }
      } catch {
        issues.push('json:invalid')
      }
    }
    if (spec?.fields && parsed !== undefined) {
      checks.add('field')
      for (const [pointer, expected] of Object.entries(spec.fields)) {
        let actual: unknown = parsed
        for (const part of pointer.slice(1).split('/')) {
          const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
          actual = actual && typeof actual === 'object' && Object.hasOwn(actual, key)
            ? (actual as Record<string, unknown>)[key] : undefined
        }
        if (actual === expected) continue
        issues.push('field:' + pointer)
        // Narrow a formatting error without disclosing the held-out value.
        if (typeof expected === 'string' && typeof actual === 'string' && expected.length && actual.includes(expected)) {
          const wrapped = actual.includes('(' + expected + ')') || actual.includes('（' + expected + '）')
          hints.push(pointer + (wrapped ? ' 只取当前值的括号内文字，去掉括号及外层名称。' : ' 当前值含多余文字，请提取所需片段。'))
        }
      }
    }
    function contains(kind: string, values: string[]) {
      if (values.length) checks.add(kind)
      values.forEach((v, i) => {
        const matched = kind === 'command'
          ? text.split(v).some((part, index, parts) => index > 0
            && !/[\w./-]$/.test(parts[index - 1] ?? '') && !/^[\w./-]/.test(part))
          : text.includes(v)
        if (!matched) issues.push(kind + ':' + String(i))
      })
    }
    const { versions, list, required, quotes, origin } = literals(evidence)
    if (origin && parsed && typeof parsed === 'object') {
      checks.add('provenance')
      if ((parsed as Record<string, unknown>)[origin.field] !== origin.file) {
        issues.push('provenance:' + origin.field)
        hints.push('来源字段有误。只在实际包含目标记录的文件中，根据题目指定的顺序重新核对。')
      }
    }
    contains('text', required)
    contains('command', list)
    if (versions.length) {
      checks.add('version')
      const found = new Set<string>()
      const pattern = /\b(node(?:\.js)?|pnpm|npm|yarn|python|java|go|ruby|rust|git|bun|deno)[\s*\x60:：≥>=v]*(\d+(?:\.\d+)*)\b/gi
      for (const m of text.matchAll(pattern)) {
        found.add((m[1] ?? '').toLowerCase().replace('.js', '') + ' ' + (m[2] ?? ''))
      }
      versions.forEach(({ name, value }, i) => {
        if (!found.has(name.replace('.js', '') + ' ' + value)) issues.push('version:' + String(i))
      })
    }
    if (goal?.forbid.length) {
      checks.add('forbidden')
      goal.forbid.forEach((literal, i) => { if (text.includes(literal)) issues.push('forbidden:' + String(i)) })
    }
    const lines = text.split('\n').filter(line => line.trim())
    if (goal?.lines) {
      checks.add('lines')
      if (lines.length !== goal.lines) issues.push('lines:' + String(goal.lines))
    }
    if (goal?.markers) {
      checks.add('source')
      if (!lines.length) issues.push('source:empty')
      lines.forEach((line, i) => {
        const ids = [...line.matchAll(/\[(F\d+)\]/g)]
        if (!ids.length || ids.some(m => !evidence.has(m[1] ?? ''))) issues.push('source:' + String(i + 1))
      })
    }
    if (numbers.length) {
      checks.add('number')
      const found = new Set<number>()
      if (validate) {
        // JSON keys, numeric strings and citation IDs are not numeric evidence.
        const values = [parsed]
        while (values.length) {
          const item = values.pop()
          if (typeof item === 'number') found.add(item)
          if (item && typeof item === 'object') values.push(...Object.values(item as Record<string, unknown>))
        }
      } else {
        for (const m of text.matchAll(/(?<![\w.])[-+−]?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?(?!\d)/g)) {
          found.add(Number(m[0].replace('−', '-')))
        }
      }
      numbers.forEach((n, i) => { if (!found.has(n)) issues.push('number:' + String(i)) })
    }
    if (quotes.length) checks.add('citation')
    for (const { source, quote } of quotes) {
      if (!evidence.get(source)?.includes(quote)) issues.push('evidence:' + source)
      if (!text.split('\n').some(line => line.includes('[' + source + ']') && line.includes(quote))) {
        issues.push('citation:' + source)
      }
    }
    if (spec?.maxChars || tooLong !== undefined) checks.add('length')
    if ((spec?.maxChars && Array.from(text).length > spec.maxChars) || tooLong) issues.push('length')
    validation.checks = [...checks]
    if (checks.size) validation.attempts.push({ node, issues })
    validation.passed = !issues.length
    return { issues, hints, strict: !!spec || [...checks].some(c => c !== 'length') }
  }
  return { validation, check, reminder, inferred }
}
