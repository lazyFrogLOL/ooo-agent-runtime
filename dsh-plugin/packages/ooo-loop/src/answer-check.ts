import { Ajv } from 'ajv'
import { z } from 'zod'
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
  if (!/命令|指令|\bcommands?\b/i.test(request)) return []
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
  const automatic = !/(?:不要|禁止|无需|不能)(?:输出|返回)\s*JSON|(?:do not|never) (?:return|output)/i.test(request)
    && /(?:输出|返回)\s*(?:一个)?(?:合法的?|纯)?\s*JSON\s*对象|\b(?:return|output) (?:only )?(?:a |one )?(?:valid )?json object\b/i.test(request)
  const schema = spec?.schema ?? (automatic ? { type: 'object' } : spec?.fields ? {} : undefined)
  const validate = schema && compile(schema)
  const citations = spec?.citations ?? []
  if (citations.some(c => Number(c.source.slice(1)) > config.files.length + config.sources.length)) {
    throw new Error('citation refers to an unapproved input')
  }
  // Filename citations can only refer to files present in the answer's ancestry.
  function requiredText(evidence: Evidence) {
    const names = /引用文件名|标明文件名|cite (?:the )?file ?names/i.test(request)
      ? config.files.filter((_, i) => evidence.has('F' + String(i + 1))) : []
    return [...new Set([...(spec?.requiredText ?? []), ...names])]
  }
  const validation: Validation = { checks: [], attempts: [], passed: false }
  function commands(evidence: Evidence) {
    return [...new Set([...(spec?.commands ?? []), ...evidenceCommands(request, evidence)])]
  }
  function reminder(evidence: Evidence, whole?: number) {
    const list = commands(evidence)
    const required = requiredText(evidence)
    const cap = Math.min(whole ?? Infinity, spec?.maxChars ?? Infinity)
    const fixed = [...new Set([...list, ...required])]
      .filter((s, _, items) => !items.some(t => t !== s && t.includes(s)))
      .reduce((n, s) => n + Array.from(s).length, 0)
    // Account for literal strings before budgeting space for free prose.
    const compact = Number.isFinite(cap) && fixed > 0 && !schema
      ? [
        `全文最多 ${cap} 字符。必备原文约占 ${fixed} 字符，每项只出现一次。`,
        `其余解释力争只用 ${Math.max(1, Math.floor((cap - fixed) * 0.44))} 个字符。`,
        '不要标题或长句。每个要点用一个极短短语，命令集中列出。版本号及参数勿省略，来源放同一行。不要重复任何路径。',
      ].join('') : ''
    const supported = citations.filter(c => evidence.get(c.source)?.includes(c.quote))
    return [
      schema && '交付一个符合此 JSON Schema 的纯 JSON 值，不能带代码围栏或重复键。' + JSON.stringify(schema),
      required.length && '必须逐字保留 ' + JSON.stringify(required),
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
    contains('text', requiredText(evidence))
    contains('command', commands(evidence))
    if (spec?.numbers?.length) {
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
      spec.numbers.forEach((n, i) => { if (!found.has(n)) issues.push('number:' + String(i)) })
    }
    if (citations.length) checks.add('citation')
    for (const { source, quote } of citations) {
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
    return { issues, hints, strict: !!spec || !!schema || checks.has('command') || checks.has('text') }
  }
  return { validation, check, reminder }
}
