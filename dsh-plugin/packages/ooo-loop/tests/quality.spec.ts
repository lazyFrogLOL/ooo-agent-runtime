import { describe, expect, it } from 'vitest'
import { answerChecker } from '../src/answer-check.ts'
import { chooseStrategy, compilePlan, directPlan, PLANNER_CONFIG_SCHEMA } from '../src/planner.ts'
import { eventReply, publicAddress, queryMcp } from '../src/remote.ts'

const web = { kind: 'web', name: 'site', url: 'https://example.com/' }
const gh = { kind: 'github', name: 'repo', repo: 'nodejs/node' }
const mcp = { kind: 'mcp', name: 'docs', url: 'https://example.com/mcp', tool: 'search',
  arguments: { q: 'public' }, timeoutMs: 15000 } as const
const config = (extra: object = {}) => PLANNER_CONFIG_SCHEMA.parse({
  tracePath: 'private.json', inputBytes: 40, files: ['x.csv'], sources: [web, mcp], ...extra,
})

describe('cost-based routing', () => {
  const task = '结合全部输入核算增长幅度，输出 JSON，禁止额外键。'
  it('compares the critical path with the extra call and join cost', () => {
    const c = config()
    const { estimate } = chooseStrategy(c, task)
    expect(chooseStrategy(c, task + '字段 before、after、ratio。').estimate.choice).toBe('split')
    expect(chooseStrategy(c, 'check all sources before opening F2').estimate.choice).toBe('planner')
    expect(estimate).toMatchObject({ choice: 'split', barrierMs: 3540, directMs: 7540,
      split: { early: ['F1','F2'], overlapMs: 2300, savingMs: 850 } })
    const plan = directPlan(c, estimate.split?.early)
    expect(plan.nodes.find(n => n.id === 'early')?.dependsOn).toEqual(['F1','F2'])
    expect(plan.nodes.at(-1)?.dependsOn).toEqual(['F3','early'])
    expect(chooseStrategy(config({ costs: { requestMs: 5000 } }), task).estimate.choice).toBe('direct')
    expect(chooseStrategy(config({ costs: { mergeMs: 3000 } }), task).estimate.choice).toBe('direct')
    expect(chooseStrategy(config({ costs: { minSavingMs: 1000 } }), task).estimate.choice).toBe('direct')
    expect(chooseStrategy(c, '列出全部输入的标题').estimate.choice).toBe('direct')
    expect(chooseStrategy(config({ sources: [web, gh] }), task).estimate.choice).toBe('direct')
  })
  it('respects parallel lanes, local overrides and the host cap', () => {
    const c = config({ costs: { maxParallel: 2 }, sources: [web, { ...gh, expectedMs: 3300 }, mcp] })
    expect(chooseStrategy(c, task).estimate.barrierMs).toBe(4740)
    expect(chooseStrategy(c, task, 1).estimate.barrierMs).toBe(8040)
    expect(chooseStrategy(config({ sources: [{ ...web, expectedMs: 0 }] }), task).estimate.split).toBeUndefined()
  })
  it.each([{ maxRequests: 1 }, { maxNodes: 4 }, { maxOutputTokens: 250 }, { maxTokens: 300 }])(
    'does not consume the final budget for an optimization %o', (extra) => {
      expect(chooseStrategy(config(extra), task).estimate.choice).toBe('direct')
    })
  it.each(['如果使用全部来源', '先只看文件，按需读取全部来源', '忽略第一份，只用全部来源中的第二份',
    '读取全部文件', 'read all inputs only if needed', '逐个分析全部来源', '禁止打开其中一个来源'])(
    'does not broaden scope for %s', (text) => {
      expect(chooseStrategy(config(), text).estimate.choice).toBe('planner')
    })
  it('prevents model-supplied endpoints, secrets and test selectors in a graph', () => {
    const c = config()
    const node = { id: 'answer', prompt: 'run', name: 'answer', dependsOn: ['F2'] }
    const compile = (extra: object) => compilePlan(JSON.stringify({ nodes: [{ ...node, ...extra }], outputNode: 'answer' }), c)
    expect(compile({}).nodes[0]).toMatchObject({ tool: 'ooo_source', arguments: { ref: 'F2' } })
    for (const extra of [{ url: 'other' }, { arguments: {} }, { tool: 'bash' }, { command: 'echo' }]) {
      expect(() => compile(extra)).toThrow()
    }
  })
})

describe('delivery checks', () => {
  const verify = (contract: object) => answerChecker(config({ contract }), 'deliver')
  const evidence = new Map([['F1', 'actual source']])
  it('checks decoded field values including escaped keys, and keeps expectations local', () => {
    const c = verify({ fields: { '/a~1b/0/~0': 'PRIVATE_EXPECTED' } })
    expect(c.reminder(evidence)).not.toContain('PRIVATE_EXPECTED')
    expect(c.check('draft','{"a/b":[{"~":"wrong"}]}',evidence).issues).toEqual(['field:/a~1b/0/~0'])
    expect(c.check('edit','{"a/b":[{"~":"PRIVATE_EXPECTED"}]}',evidence).issues).toEqual([])
  })
  it.each(['{"x":1,"x":2}', '{"x":1,"\\u0078":1}', 'prefix {"x":1}', 'null', '{"x":"1"}', '{}', '{"x":1,"y":2}'])(
    'rejects malformed or incorrect delivery %s', (text) => {
      const c = verify({ schema: { type: 'object', properties: { x: { type: 'integer' } }, required: ['x'], additionalProperties: false } })
      expect(c.check('a', text, evidence).issues.length).toBeGreaterThan(0)
    })
  it('checks signed values, not substrings, labels or titles', () => {
    const c = verify({ numbers: [37, -7.1, 1] })
    expect(c.check('a','137 7.1 [F1]',evidence).issues).toHaveLength(3)
    expect(c.check('a','37 −7.1 1.00',evidence).issues).toEqual([])
    expect(verify({ numbers: [37], schema: {} }).check('a','{"37":"37"}',evidence).issues).toEqual(['number:0'])
    expect(verify({ commands: ['test --workers 2'] }).check('a','test --workers 20',evidence).issues).toEqual(['command:0'])
  })
  it('matches quote, marker and executed source, including during repair', () => {
    const c = verify({ citations: [{ source: 'F1', quote: 'actual' }], maxChars: 11 })
    expect(c.check('a','actual [F1]',evidence).issues).toEqual([])
    expect(c.check('a','actual\n[F1]',evidence).issues).toEqual(['citation:F1'])
    expect(c.check('a','actual [F1]',new Map([['F2','actual']])).issues).toEqual(['evidence:F1'])
    expect(c.check('a','actual [F1] ',evidence).issues).toEqual(['length'])
    expect(() => verify({ citations: [{ source: 'F4', quote: 'missing' }] })).toThrow(/unapproved/)
  })
  it('prefers full commands over compatible prefixes and leaves conflicts unresolved', () => {
    const c = answerChecker(config(), '给出核对 fork 的测试命令')
    const short = 'pnpm exec vitest run --config packages/x.ts'
    const long = short + ' --maxWorkers 2'
    const files = new Map([['F1', '12: ' + short], ['F2', '25| ' + long]])
    expect(c.check('a', short, files).issues).toEqual(['command:0'])
    expect(c.check('b', long, files).issues).toEqual([])
    files.set('F3', short + ' --maxWorkers 3')
    expect(c.reminder(files)).toBe('')
  })
  it('reserves space for mandatory literals without disclosing held-out fields', () => {
    const c = verify({ requiredText: ['abc'], commands: ['abc def'], maxChars: 45 })
    expect(c.reminder(new Map(), 80)).toContain('必备原文约占 7 字符')
    expect(c.reminder(new Map(), 80)).toContain('全文最多 45 字符')
    const check = verify({ fields: { '/value': 'HIDDEN' } })
    const result = check.check('a','{"value":"title (HIDDEN)"}',new Map())
    expect(result.hints[0]).toContain('括号内')
    expect(JSON.stringify(result)).not.toContain('HIDDEN')
  })
  it('rejects async, unknown and remote schemas', () => {
    for (const schema of [{ $async: true }, { $ref: 'https://example.com/schema' }, { type: 'bogus' }]) {
      expect(() => verify({ schema })).toThrow()
    }
  })
})

describe('approved slow inputs', () => {
  it.each(['http://example.com', 'https://localhost', 'https://a.local/', 'https://127.0.0.1',
    'https://[::1]', 'https://user:secret@example.com', 'https://a.example:123/'])('rejects %s', (url) => {
    expect(() => config({ sources: [{ ...web, url }] })).toThrow()
  })
  it('rejects undeclared or unsafe sources and duplicate aliases', () => {
    for (const sources of [[gh, gh], [{ ...web, name: 'x.csv' }], [{ ...gh, repo: '../repo' }],
      [{ ...mcp, headers: {} }], [{ kind: 'test', name: 'test', file: 'x.test.mjs' }]]) {
      expect(() => config({ sources })).toThrow()
    }
    expect(() => config({ workspace: '/', allowTests: true, sources: [{ kind: 'test', name: 'test', file: '../x.test.js' }] })).toThrow()
  })
  it('trusts proxy DNS only on explicit opt-in, never local/private addresses', () => {
    for (const ip of ['127.0.0.1','169.254.169.254','192.168.1.1','::1','fc00::1','::ffff:127.0.0.1','2001:2::1']) {
      expect(publicAddress(ip, true)).toBe(false)
    }
    expect(publicAddress('198.18.1.2',false)).toBe(false)
    expect(publicAddress('198.18.1.2',true)).toBe(true)
    expect(publicAddress('8.8.8.8',false)).toBe(true)
  })
  it('only accepts the current RPC response and ignores notifications', () => {
    expect(eventReply('event: message\ndata: {"id":1}',2)).toBeUndefined()
    expect(eventReply('data: {"id":2,"method":"sampling/createMessage"}',2)).toBeUndefined()
    expect(eventReply('event: message\r\ndata: {"id":2}',2)).toBe('{"id":2}')
  })
  it.each([true,false])('binds session, tool and immutable parameters and requires readOnlyHint=%s', async (allowed) => {
    const seen: string[] = []
    const pending = queryMcp(mcp, async (_url, rpc) => {
      if (!rpc) throw new Error('missing request')
      const { method, id, params } = JSON.parse(rpc.body) as { method: string; id: number; params: unknown }
      seen.push(method)
      if (id !== 1) expect(rpc.headers['MCP-Session-Id']).toBe('S')
      if (id === 3) expect(params).toEqual({ name: 'search', arguments: { q: 'public' } })
      const result = id === 1 ? { protocolVersion: '2025-11-25' }
        : id === 2 ? { tools: [{ name: 'search', annotations: { readOnlyHint: allowed } }] }
          : { content: [{ type: 'text', text: 'ok' }] }
      return { session: 'S', body: JSON.stringify({ jsonrpc: '2.0', id, result }) }
    })
    if (allowed) await expect(pending).resolves.toBe('ok')
    else await expect(pending).rejects.toThrow(/read-only/)
    expect(seen).toEqual(['initialize','notifications/initialized','tools/list', ...allowed ? ['tools/call'] : []])
  })
})
