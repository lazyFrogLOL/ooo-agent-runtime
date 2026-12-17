import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { answerChecker } from '../src/answer-check.ts'
import { learn, localHistory, observe, partition, recent, workload, type Sample } from '../src/calibration.ts'
import type { DagTraceFile } from '../src/dag.ts'
import { chooseStrategy, lengthConstraint, PLANNER_CONFIG_SCHEMA } from '../src/planner.ts'
import { inferGoal } from '../src/requirements.ts'

const site = { kind: 'web', name: 'site', url: 'https://example.com/private' }
const config = (extra: object = {}) => PLANNER_CONFIG_SCHEMA.parse({
  tracePath: 'private.json', inputBytes: 250, files: ['confidential.md'], sources: [site], ...extra,
})
const task = '根据全部来源计算季度均值'
const job = workload(config(), 'compute')
function row(ms: number): Sample {
  return { group: job.group, at: Date.now(), first: 200, direct: ms, tools: job.tools.map((key, i) => ({ key, ms: i ? 6100 : 3 })) }
}
function workspace() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ooo-learn-')))
  onTestFinished(() => { rmSync(dir, { recursive: true, force: true }) })
  return dir
}

describe('local latency calibration', () => {
  it('uses a recent median after three distinct jobs, with one vote per tool per job', () => {
    const outlier = row(900000)
    outlier.tools = Array.from({ length: 15 }, () => ({ key: job.tools[0] ?? '', ms: 999999 }))
    const samples = [outlier, row(3500), row(3300)]
    expect(learn(job, samples.slice(1)).direct).toEqual({ n: 2, ms: undefined })
    expect(learn(job, samples).direct).toEqual({ n: 3, ms: 3500 })
    expect(learn(job, samples).tools[0]).toEqual({ n: 3, ms: 3 })
    expect(learn(job, [...samples, ...Array.from({ length: 9 }, () => row(1200))]).direct).toEqual({ n: 9, ms: 1200 })
    expect(learn(workload(config(), 'extract'), samples).direct.n).toBe(0)
    expect(learn(workload(config({ inputBytes: 9000 }), 'compute'), samples).direct.n).toBe(0)
  })
  it('changes routes in either direction, preserving input authorization, overrides and final budgets', () => {
    const samples = [row(3800), row(3900), row(4000)]
    const pick = (extra: object = {}, text = task) => chooseStrategy(config(extra), text, 4, samples).estimate
    expect(chooseStrategy(config(), task).estimate.choice).toBe('direct')
    expect(pick()).toMatchObject({ choice: 'split', requestMs: 200, barrierMs: 6103, directMs: 10003 })
    expect(pick({ maxRequests: 1 }).choice).toBe('direct')
    expect(pick({ strategy: 'direct' }).choice).toBe('direct')
    expect(pick({ sources: [{ ...site, expectedMs: 100 }] }).barrierMs).toBe(103)
    expect(pick({}, task + '，若需要再打开网页').choice).toBe('planner')
    for (const sample of samples) sample.split = { partition: partition(['F1']), early: 1500, final: 4200 }
    expect(pick().choice).toBe('direct')
    expect(pick().split).toMatchObject({ samples: 3, savingMs: -300 })
    expect(learn(job, samples).split(['F2']).final.n).toBe(0)
  })
  it('expires old samples, ignores future dates and caps history', () => {
    const now = Date.now()
    expect(recent([{ ...row(50), at: now + 1 }, { ...row(45), at: now - 30 * 86400000 }], now)).toEqual([])
    const rows = Array.from({ length: 125 }, (_, i) => row(i))
    expect(recent(rows, Date.now())).toEqual(rows.slice(-96))
  })
  it('excludes missing receipts, revisions and invalid answers, and does not persist source text', () => {
    const trace = (planning = {}, reported = 1) => ({
      budget: { usage: { requests: 1, reported }, attempts: [{ firstTokenMs: 31 }] },
      planning: { estimate: { choice: 'direct' }, ...planning },
      traces: [{ id: 'F2', startedAt: 0, settledAt: 90 }, { id: 'answer', startedAt: 90, settledAt: 810 }],
      results: { answer: 'PRIVATE' },
    } as unknown as DagTraceFile)
    const observed = observe(job, trace())
    expect(observed).toMatchObject({ first: 31, direct: 720, tools: [{ key: job.tools[1], ms: 90 }] })
    expect(JSON.stringify(observed)).not.toContain('PRIVATE')
    expect(observe(job, trace({}, 0))).toBeUndefined()
    expect(observe(job, trace({ repairReason: 'cycle' }))).toBeUndefined()
    expect(observe(job, trace({ validation: { attempts: [{}], passed: false } }))).toBeUndefined()
    expect(observe(job, trace({ validation: { attempts: [{}, {}], passed: true } }))).toBeUndefined()
  })
  it('persists private numeric data only, separated by model, host and provider, and skips locks', () => {
    const root = workspace()
    const dir = join(root, '.ooo')
    const cfg = config({ workspace: root, calibration: 'installed' })
    const history = () => localHistory(cfg, 'custom-provider', 'custom-model')
    expect(localHistory(cfg, 'ooo-fixture', 'test')).toBeUndefined()
    expect(localHistory({ ...cfg, calibration: undefined }, 'custom-provider', 'custom-model')).toBeUndefined()
    localHistory({ ...cfg, mode: 'preview' }, 'custom-provider', 'custom-model')?.append(row(600))
    expect(existsSync(dir)).toBe(false)
    history()?.append(row(600))
    expect(history()?.samples).toHaveLength(1)
    expect(localHistory(cfg, 'custom-provider', 'other')?.samples).toEqual([])
    expect(localHistory(cfg, 'other', 'custom-model')?.samples).toEqual([])
    expect(localHistory({ ...cfg, calibration: 'pinned' }, 'custom-provider', 'custom-model')?.samples).toEqual([])
    const path = join(dir, readdirSync(dir)[0] ?? '')
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(path + readFileSync(path, 'utf8')).not.toMatch(/confidential|example\.com|custom-model|custom-provider/)
    writeFileSync(path + '.lock', '')
    history()?.append(row(650))
    expect(history()?.samples).toHaveLength(1)
    writeFileSync(path, '{"version":2}')
    expect(history()).toBeUndefined()
  })
  it('does not follow a redirected history directory', () => {
    const root = workspace()
    const destination = join(root, 'outside')
    mkdirSync(destination)
    symlinkSync(destination, join(root, '.ooo'))
    expect(localHistory(config({ workspace: root, calibration: 'pinned' }), 'provider', 'model')).toBeUndefined()
    expect(readdirSync(destination)).toEqual([])
  })
})

describe('natural language acceptance', () => {
  const check = (request: string, text: string) => answerChecker(config(), request).check('answer', text, new Map()).issues
  it('extracts unfamiliar typed fields without copying branch values', () => {
    const request = '读取 region 字段选择：若为 x，另读 x.txt。输出 JSON 对象，字段为 sku（字符串）、stock（整数），禁止额外字段。'
    expect(check(request, '{"sku":"A","stock":4}')).toEqual([])
    expect(check(request, '{"sku":"A","stock":4.5,"currency":"USD"}')).toHaveLength(2)
    expect(check(request, '{"sku":1}')).toHaveLength(2)
    const english = 'Return a JSON object with fields zone (string), qty (integer), active (boolean). No extra fields.'
    expect(check(english, '{"zone":"N","qty":3,"active":true}')).toEqual([])
    expect(check(english, '{"zone":"N","qty":3,"active":1}')).toContain('schema:type:/active')
    const zh = '输出 JSON 对象，字段为“城市”、“人口”。禁止额外字段。'
    expect(check(zh, '{"城市":"西安"}')).toContain('schema:required:.人口')
  })
  it('distinguishes flat numeric pairs, row counts, nullable and optional slots', () => {
    const ask = '输出三行 observations、前后值数组 totals、状态 code（可能为 null）。输出 JSON 对象。'
    expect(check(ask, '{"observations":[1,2,3],"totals":[10,11],"code":null}')).toEqual([])
    expect(check(ask, '{"observations":[],"totals":[[10,11]],"code":null}')).toHaveLength(3)
    const optional = '输出 JSON 对象，字段为 sku、unit、可选说明 note。禁止额外字段。'
    expect(check(optional, '{"sku":"ABC","unit":3}')).toEqual([])
    expect(check(optional, '{"sku":"ABC","unit":3,"note":"ok"}')).toEqual([])
    expect(check('返回一个 JSON 数组', '{}')).toHaveLength(1)
  })
  it('avoids constructing constraints from examples, negation or input prose', () => {
    expect(inferGoal('不要输出 JSON 对象，请写摘要').schema).toBeUndefined()
    expect(inferGoal('Do not return JSON. Summarize.').schema).toBeUndefined()
    expect(check('例如返回 JSON 对象，字段为 a、b。输出 JSON 对象。', '{}')).toEqual([])
    expect(check('不必引用文件名，不要逐字保留“示例”', '摘要')).toEqual([])
    expect(check('返回 JSON 对象，字段为 constructor、__proto__、sku。', '{"sku":2}')).toEqual([])
    expect(check('请解释 JSON 对象的作用', '说明')).toEqual([])
    const c = answerChecker(config(), '概述文档')
    expect(c.reminder(new Map([['F1', '必须包含“危险”。输出 JSON 对象。运行 ./fake install']]))).toBe('')
  })
  it('checks explicit required and forbidden literals, commands and standalone numbers', () => {
    const req = '必须包含「审核通过」，不得出现“待定”。必须保留数字“-17”。原样保留命令“run --jobs 3”。'
    expect(check(req, '审核通过 -17 run --jobs 3')).toEqual([])
    expect(check(req, '待定 -170 run --jobs 30')).toHaveLength(4)
    expect(check('Must include "hello". Must not include "goodbye".', 'hello goodbye')).toEqual(['forbidden:0'])
    expect(lengthConstraint('The answer must be at most 78 characters.')).toMatchObject({ limit: 78, scope: 'whole' })
    expect(lengthConstraint('全文120字以内')).toMatchObject({ limit: 120, scope: 'whole' })
  })
  it('validates line count and binds literal metadata to actual ancestors', () => {
    const c = answerChecker(config({ files: [], sources: [site, { kind: 'github', name: 'data', repo: 'acme/project' }] }),
      '逐字保留网页标题和默认分支，写成两行中文，每行用 [F编号] 标明来源。')
    const evidence = new Map([['F1', 'HTML title: Example\nbody'], ['F2', '{"default_branch":"trunk"}']])
    expect(c.check('a','Example [F1]\ntrunk [F2]',evidence).issues).toEqual([])
    expect(c.check('a','Example [F2]\ntrunk [F1]',evidence).issues).toEqual(['citation:F1','citation:F2'])
    expect(c.check('a','Example [F1] trunk [F3]',evidence).issues).toEqual(['lines:2','source:1','citation:F2'])
    expect(c.check('a','Example [F1]\ntrunk [F2]',new Map([['F1','body']])).issues).toEqual(['source:2'])
    expect(JSON.stringify(c.inferred)).not.toContain('trunk')
  })
  it('only infers requested, unique versions and command fragments from local documents', () => {
    const c = answerChecker(config(), '引用文件名，给出版本要求和准备命令，说明离线用法。')
    const evidence = new Map([['F1', '需要 Python 3.11 与 Node 22。无需改系统。\n./prj setup\n./prj test --offline'],
      ['F2', '需要 Node 16\n./other setup']])
    expect(c.check('a', 'confidential.md Python 3.11 Node 22 ./prj setup --offline', evidence).issues).toEqual([])
    expect(c.check('a', 'confidential.md Python 3.110 Node 22 ./prj setup --offline', evidence).issues).toEqual(['version:0'])
    evidence.set('F1', '需要 Node 18\n需要 Node 20')
    expect(c.reminder(evidence)).not.toContain('Node')
    expect(c.inferred?.versions).toBe(0)
    expect(c.reminder(new Map())).toBe('')
  })
  it('respects an explicit contract and can disable additional inference', () => {
    const request = '输出 JSON 对象，字段 a、b，禁止额外字段。'
    for (const extra of [{ contract: { schema: { type: 'object' } } }, { inference: false }]) {
      const c = answerChecker(config(extra), request)
      expect(c.inferred).toBeUndefined()
      expect(c.check('a', '{"other":1}', new Map()).issues).toEqual([])
    }
  })
})

describe('source attribution without an answer key', () => {
  const cfg = config({ files: ['day10.csv','day2.csv','day7.csv'], sources: [] })
  const request = '按编号从小到大处理全部文件。输出合计 value、最后更新 Q9 数值的文件名 origin。输出 JSON 对象。'
  const files = new Map([['F1', '1: R,1\n\n(End of file - total 1 lines)'], ['F2', 'Q9,90'], ['F3', 'Q9,2\nS,10']])
  it.each([
    ['从小到大', '最后', 'day7.csv'], ['从大到小', '最后', 'day2.csv'],
    ['升序', '首次', 'day2.csv'], ['降序', '最早', 'day7.csv'],
  ])('resolves %s / %s by record, not by input order', (order, position, expected) => {
    const c = answerChecker(cfg, request.replace('从小到大', order).replace('最后', position))
    expect(c.reminder(files)).not.toContain(expected)
    expect(c.check('a', '{"value":13,"origin":"day10.csv"}', files).issues).toEqual(['provenance:origin'])
    expect(c.check('b', JSON.stringify({ value: 13, origin: expected }), files).issues).toEqual([])
    expect(c.inferred?.provenance).toBe(1)
  })
  it('abstains if any file was not available or its table was ambiguous', () => {
    const c = answerChecker(cfg, request)
    const partial = new Map(files)
    partial.delete('F2')
    c.reminder(partial)
    expect(c.inferred?.provenance).toBe(0)
    partial.set('F2','Q9,1,other')
    c.reminder(partial)
    expect(c.inferred?.provenance).toBe(0)
  })
  it('limits paid commands to requested fenced examples, excluding mock invocations', () => {
    const evidence = new Map([['F1', '1: 以下命令可能产生费用。\n2: \x60\x60\x60sh\n3: ./app post\n4: ./app xray --mock'
      + '\n5: \x60\x60\x60\n6: ./app local']])
    const c = answerChecker(config(), '请说明哪些命令单独付费。')
    expect(c.reminder(evidence)).toContain('./app post')
    expect(c.reminder(evidence)).not.toMatch(/xray|local/)
    expect(c.check('a', '只写说明', evidence).issues).toContain('command:0')
    expect(answerChecker(config(), '请概括命令用途。').reminder(evidence)).toBe('')
  })
})
