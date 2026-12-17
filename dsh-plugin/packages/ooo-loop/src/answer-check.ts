import type { Branch } from './branches.ts'
import { branchEvidence, branchFacts, commandContext, metricArrays, metricIssues, metricRows,
  misplaced, RELATIONS, relationIssues, tableFacts } from './semantics.ts'
import { atPath, bindings, checkFacts, FACTS } from './facts.ts'
import { parseAnswer } from './parse-json.ts'
import { Ajv } from 'ajv'
import { z } from 'zod'
import { inferGoal, documentFacts, sourceFacts, recordOrigin } from './requirements.ts'
import type { PlannerConfig } from './planner.ts'

const required = z.string().trim().min(1).max(800)
export const CONTRACT = z.strictObject({
  facts: FACTS.optional(),
  relations: RELATIONS.optional(),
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
export interface Validation {
  checks: string[]
  attempts: { node: string; issues: string[] }[]
  passed: boolean
  facts?: ReturnType<typeof checkFacts>
  reference?: { sources: string[]; count: number }
  audit?: 'pending' | 'passed' | 'rejected' | 'unavailable'
}
type Evidence = ReadonlyMap<string, string>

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

export function answerChecker(config: PlannerConfig, request: string, branch?: Branch) {
  const spec = config.contract
  const goal = !spec && config.inference ? inferGoal(request) : undefined
  const automatic = !/(?:不要|禁止|无需|不能)(?:输出|返回)\s*JSON|(?:do not|never) (?:return|output)/i.test(request)
    && /(?:输出|返回)\s*(?:一个)?(?:合法的?|纯)?\s*JSON\s*对象|\b(?:return|output) (?:only )?(?:a |one )?(?:valid )?json object\b/i.test(request)
  const rules = spec?.facts ?? (goal ? bindings(request) : [])
  if (rules.some(r => Number(r.source.slice(1)) > config.files.length + config.sources.length)) {
    throw new Error('fact refers to an unapproved input')
  }
  const schema = spec?.schema ?? goal?.schema ?? (!goal && automatic ? { type: 'object' } : spec?.fields || spec?.relations || rules.length ? {} : undefined)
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
    const context = goal && !schema ? commandContext(request, evidence, config.files, list) : undefined
    const rows = goal && !schema ? metricRows(request, evidence, config.files) : []
    const required = [...new Set([...(spec?.requiredText ?? goal?.require ?? []), ...names, ...flags])]
    if (inferred) Object.assign(inferred, {
      commands: list.length, versions: versions.length, flags: flags.length, quotes: quotes.length, provenance: origin ? 1 : 0,
    })
    return { versions, list, required, quotes, origin, context, rows }
  }
  function reminder(evidence: Evidence, whole?: number) {
    const { versions, list, required, quotes, origin, context, rows } = literals(evidence)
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
    const selected = branch?.record.selected
    const supported = quotes.filter(c => evidence.get(c.source)?.includes(c.quote))
    return [
      schema && '交付一个符合此 JSON Schema 的纯 JSON 值，不能带代码围栏或重复键。' + JSON.stringify(schema),
      rules.length && '从对应原始证据提取这些字段，保留类型。' + JSON.stringify(rules),
      branch && (selected ? '已核实条件成立，依据分支 ' + selected + ' 回答。' : '已核实未触发条件，不要猜测后续材料。'),
      branch?.rule.kind === 'spawn-duration' && '仅检查 spawned 边箭头右侧的 tool，区分总时长差与工具重叠时长。',
      context && '分别写清两个运行位置。根目录执行 ' + JSON.stringify(context.local)
        + '。在 ' + context.dir + ' 内运行包级测试。运行位置与命令放在同一短句。',
      rows.length && '按原表标题逐行列出每个项目，写明两列原值及百分点差。项目名及两份材料中需对照的不同指标标签 '
        + JSON.stringify(rows.map(r => [r.name, ...r.labels])),
      rows.length && /最后/.test(request) && '最后一句独立一行，尽量只写一句简短结论，不重复前面的数字或长英文名。',
      origin && '核对来源字段 ' + origin.field + '，逐文件定位指定记录，按题定顺序选择实际提供该记录的文件。',
      goal?.lines && '恰好输出 ' + String(goal.lines) + ' 个非空行。',
      goal?.markers && '每行必须带半角方括号的实际编号，不能只写来源名，不能虚构。可用的编号为 '
        + [...evidence.keys()].map(key => '[' + key + ']').join('、'),
      goal?.forbid.length && '成稿中禁止出现 ' + JSON.stringify(goal.forbid),
      goal?.numbers.length && '必须保留以下数字 ' + JSON.stringify(goal.numbers),
      runtimes.length && '这些版本要求均需保留，名称和版本号相邻 ' + JSON.stringify(runtimes),
      required.length && '必须逐字保留 ' + JSON.stringify(required),
      list.length && goal && /付费|产生费用/.test(request)
        && '按实际运行目录分行，特别区分仓库入口与单独测试。分清免费命令、真实付费命令和需单独启用的测试。保留全部要求的文件名。',
      list.length && '以下命令必须作为原文完整引用，保留参数，禁止执行。' + JSON.stringify(list),
      supported.length && '逐项原文引用证据并在同一行标注对应的 [F编号]。' + JSON.stringify(supported),
      spec?.maxChars && '全文包含空白与标点最多 ' + String(spec.maxChars) + ' 个字符。',
      compact && goal && '用最简短的清单。只写必要的命令和短语，文件名集中在末行。禁止添加命令参数示例和背景说明。',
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
    if (rules.length) {
      checks.add('fact')
      validation.facts = checkFacts(rules, evidence, parsed)
      for (const { path, source, status } of validation.facts) {
        if (status === 'matched') continue
        issues.push((status === 'unavailable' ? 'evidence:' : 'fact:') + source + ':' + path)
        const rule = rules.find(r => r.path === path)
        hints.push(rule?.kind === 'calculation'
          ? '从 ' + source + ' 按输入顺序重新计算 ' + path + '，操作和输入为 ' + JSON.stringify([rule.op, rule.inputs])
          : '从 ' + source + ' 原始结果重新提取 ' + path + '，核对类型与值。')
      }
    }
    if (spec?.relations?.length) {
      checks.add('relation')
      const invalid = relationIssues(parsed, spec.relations)
      issues.push(...invalid)
      if (invalid.length) hints.push('检查数字字段间的计算关系和单位，重新核算。')
    }
    const decision = branch ? branchEvidence(branch, evidence) : undefined
    if (branch) checks.add('branch')
    if (goal?.schema && 'required' in goal.schema && parsed && typeof parsed === 'object') {
      const facts = branch && decision ? branchFacts(request, branch, decision, evidence)
        : [...tableFacts(request, config.files, evidence), ...metricArrays(request, evidence, config.files)]
      for (const fact of facts) {
        if (!goal.schema.required.includes(fact.field)) continue
        checks.add('semantic')
        const actual = (parsed as Record<string, unknown>)[fact.field]
        const equal = Array.isArray(fact.value)
          ? Array.isArray(actual) && actual.length === fact.value.length && fact.value.every((v, i) => actual[i] === v)
          : actual === fact.value
        if (!equal) {
          issues.push('semantic:' + fact.field)
          hints.push(fact.field + ' ' + fact.reason)
        }
      }
    }
    if (spec?.fields && parsed !== undefined) {
      checks.add('field')
      for (const [pointer, expected] of Object.entries(spec.fields)) {
        const actual = atPath(parsed, pointer)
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
    const { versions, list, required, quotes, origin, context, rows } = literals(evidence)
    if (context) {
      checks.add('directory')
      if (misplaced(text, context)) {
        issues.push('directory:conflict')
        hints.push('将根目录入口与宿主包级测试拆成两句，分别标明工作目录。')
      }
    }
    if (rows.length) {
      checks.add('metric')
      const errors = metricIssues(rows, text)
      issues.push(...errors)
      for (const error of errors) {
        const row = rows[Number(error.split(':')[1])]
        if (row) hints.push('检查此项，将两列原值及百分点差放在同一行，保留指标标签。绝对差以百分点表示，不要与相对增幅混用。' + JSON.stringify([row.name, ...row.labels]))
      }
    }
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
