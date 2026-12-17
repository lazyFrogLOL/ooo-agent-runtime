import { describe, expect, it } from 'vitest'
import { answerChecker } from '../src/answer-check.ts'
import { atPath, bindings, checkFacts, FACTS } from '../src/facts.ts'
import { PLANNER_CONFIG_SCHEMA } from '../src/planner.ts'

const json = { kind:'json', source:'F1', path:'/out', pointer:'/row/0/a~1b~0' }
const csv = { kind:'csv', source:'F2', path:'/value', key:'name', equals:'a,"b"', column:'cost', numeric:true }
const tap = { kind:'tap', source:'F3', path:'/passed', metric:'pass' }
const data = new Map([['F1','{"row":[{"a/b~":"secret"}]}'],['F2','name,cost\r\n"a,""b""",13\r\n'],['F3','# pass 3\n# fail 0']])
const config = (facts: unknown[]) => PLANNER_CONFIG_SCHEMA.parse({
  files:['a.json','b.csv','counts.txt'],contract:{ facts },tracePath:'unused',
})

describe('source-dependent facts', () => {
  it('checks escaped JSON pointers, CSV with doubled quotes and TAP from separate approved sources', () => {
    const checker = answerChecker(config([json,csv,tap]), 'verify')
    const answer = { out:'secret', value:13, passed:3 }
    expect(checker.check('a',JSON.stringify(answer),data).issues).toEqual([])
    expect(JSON.stringify(checker.validation)).not.toContain('secret')
    expect(checker.check('b',JSON.stringify({ ...answer,value:'13',passed:true }),data).issues)
      .toEqual(['fact:F2:/value','fact:F3:/passed'])
    expect(checker.check('c','{"value":13,"value":13}',data).issues).toContain('json:invalid')
  })
  it('requires typed values and distinguishes missing, null and false', () => {
    const rule = FACTS.parse([{ ...json,pointer:'/n' }])
    for (const n of [null,false,0,'']) {
      const original = new Map([['F1',JSON.stringify({ n })]])
      expect(checkFacts(rule,original,{ out:n })[0]?.status).toBe('matched')
      expect(checkFacts(rule,original,{})[0]?.status).toBe('mismatch')
    }
    expect(atPath({},'/constructor')).toBeUndefined()
    expect(atPath(['ok'],'/length')).toBeUndefined()
    expect(atPath(['ok'],'/00')).toBeUndefined()
  })
  it.each(['{}','{"n":[]}','{"n":1,"n":2}','{"n":9007199254740993}','{"n":1e999}','{"n":"[...truncated...]"}','<path>partial'])(
    'cannot certify unsafe, partial or non-scalar evidence %s', (body) => {
      const checker = answerChecker(config([{ ...json,pointer:'/n' }]),'verify')
      expect(checker.check('a','{"out":2}',new Map([['F1',body]])).issues).toEqual(['evidence:F1:/out'])
    })
  it('accepts only complete numbered Harness envelopes', () => {
    const value = '<path>file</path>\n<content>\n1: {"n":1}\n\n(End of file - total 1 lines)\n</content>'
    const checker = answerChecker(config([{ ...json,pointer:'/n' }]),'verify')
    expect(checker.check('a','{"out":1}',new Map([['F1',value]])).issues).toEqual([])
    expect(checker.check('b','{"out":1}',new Map([['F1',value.replace('1:','2:')]])).issues).toContain('evidence:F1:/out')
  })
  it.each(['name,cost\na,1\na,1','name,cost,cost\na,1,1','name,cost\na,1,2','name,cost\na,1\n"odd','name,cost\na,0x1'])(
    'refuses ambiguous or malformed CSV %s', (body) => {
      const checker = answerChecker(config([{ ...csv,equals:'a' }]),'verify')
      expect(checker.check('a','{"value":1}',new Map([['F2',body]])).issues).toEqual(['evidence:F2:/value'])
    })
  it('does not accept missing evidence, unrelated sources or repeated TAP counts', () => {
    const checker = answerChecker(config([tap]),'verify')
    for (const evidence of [new Map<string,string>(),new Map([['F1','# pass 3']]),new Map([['F3','# pass 3\n# pass 3']])]) {
      expect(checker.check('a','{"passed":3}',evidence).issues).toContain('evidence:F3:/passed')
    }
  })
  it('requires unambiguous, in-range rules and disables automatic bindings on opt-out', () => {
    expect(() => config([csv,csv])).toThrow()
    expect(() => config([{ ...json,pointer:'/x~q' }])).toThrow()
    expect(() => answerChecker(config([{ ...tap,source:'F4' }]),'check')).toThrow(/unapproved/)
    expect(bindings('JSON total=F1#/row/0，pass=F3#tap.pass。')).toHaveLength(2)
    expect(bindings('a=F1#/x')).toEqual([])
    const c = PLANNER_CONFIG_SCHEMA.parse({ files:['x'],inference:false,tracePath:'tmp' })
    expect(answerChecker(c,'JSON a=F1#/x').check('a','{}',new Map()).issues).toEqual([])
  })
})

describe('arithmetic over the original evidence', () => {
  const rule = { source:'F1', path:'/net', kind:'calculation', op:'difference', inputs:['/total','/void','/pending'] }
  it('does not accept a consistent fiction in the answer fields', () => {
    const checker = answerChecker(config([rule]),'check')
    const evidence = new Map([['F1','{"total":100,"void":3,"pending":17}']])
    expect(checker.check('x','{"net":81,"total":101,"void":3,"pending":17}',evidence).issues).toEqual(['fact:F1:/net'])
    expect(checker.check('y','{"net":80}',evidence).issues).toEqual([])
  })
  it.each([['sum',5,3,8],['ratio',8,2,4],['product',8,3,24]] as const)('recomputes %s', (op,a,b,n) => {
    const c = answerChecker(config([{ ...rule,op,inputs:['/a','/b'] }]),'check')
    const evidence = new Map([['F1',JSON.stringify({ a,b })]])
    expect(c.check('x',JSON.stringify({ net:n }),evidence).issues).toEqual([])
    expect(c.check('x',JSON.stringify({ net:n+1 }),evidence).issues).toEqual(['fact:F1:/net'])
  })
  it('rejects overflow before cancellation, ambiguous inputs and fractional or zero division', () => {
    expect(() => config([{ ...rule,op:'ratio' }])).toThrow()
    for (const [op,values] of [['sum',[Number.MAX_SAFE_INTEGER,1,-1]],['ratio',[3,2]],['ratio',[3,0]],
      ['difference',['2',1]],['product',[3,1.5]]] as const) {
      const c = answerChecker(config([{ ...rule,op,inputs:values.map((_,i) => '/' + String(i)) }]),'check')
      expect(c.check('x','{"net":1}',new Map([['F1',JSON.stringify(values)]])).issues).toEqual(['evidence:F1:/net'])
    }
  })
})
