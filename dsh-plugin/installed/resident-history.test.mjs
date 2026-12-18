import { test } from 'node:test'
import assert from 'node:assert/strict'
import { history, estimate, scopes } from './history.mjs'
import { keyOf } from './predict.mjs'
import { hash, narrower, releaseDependencies } from './versions.mjs'
import { testIntent } from './test-policy.mjs'
import { parseAnswer } from '../packages/ooo-loop/src/parse-json.ts'

const cwd='/work'
const text='请在 a.ts 和 b.ts 中搜索 startJob。'
const [a,b]=scopes(text,cwd)
const key=tool=>keyOf(tool.name,tool.args,cwd)

test('only one trusted name in an unconditional, affirmative request can select a pinned test',()=>{
  const item={cwd,action:'项目回归',command:'node --test tests/smoke.mjs',inputs:['tests'],sha256:'a'.repeat(64),timeoutMs:10000}
  const run='请跑一遍项目回归。'
  assert.equal(testIntent(run,cwd,[item]),item)
  assert.equal(testIntent(run,cwd,[item,item]),undefined)
  assert.equal(testIntent(run,cwd,[{...item,cwd:'/tmp'}]),undefined)
  for (const request of ['如果可用。'+run,run+'跑一次别的测试。','改代码之后再测。'+run,
    '先修复问题。'+run,'请考虑。'+run,'请翻译。'+run,'这是示范。'+run,run+run,'> '+run,
    run+'超时 9 秒。','请跑一遍项目回归，带参数。','如果分支为空才跑一遍项目回归。'])
    assert.equal(testIntent(request,cwd,[item]),undefined,request)
})

test('local history ranks paid overlap, not raw duration, with no cross-directory authorization',()=>{
  assert.equal(estimate({n:1}),undefined)
  for (const mode of ['off','shadow','active']) {
    const model=history(mode)
    const extra=model.extra(text,cwd)
    assert.equal(extra.length,mode==='off'?0:2)
    assert.ok(model.rank({cwd},extra).every(p=>!p.launch))
    for (let i=0;i<2;i++) {
      model.learn(cwd,key(a),{hit:true,duration:40000,lead:2,check:4})
      model.learn(cwd,key(b),{hit:true,duration:8000,lead:5000,check:1})
    }
    const ranked=model.rank({cwd},extra)
    assert.equal(ranked.filter(p=>p.launch).length,mode==='active'?1:0)
    if (mode==='active') {
      assert.equal(ranked[0].key,key(b))
      assert.ok(ranked[0].score>3000 && ranked[1].score<0)
      assert.ok(model.rank({cwd:'/other'},extra).every(p=>!p.launch))
      model.learn(cwd,key(b),{hit:false,waste:60000})
      assert.ok(model.rank({cwd},extra).every(p=>!p.launch))
      for (let n=0;n<256;n++) model.learn(cwd,'other'+n,{hit:false,waste:0})
      assert.equal(model.rank({cwd},extra)[0].samples,0)
    }
  }
  for (const ask of ['请翻译'+text,'请在 .env 和 b.ts 中搜索 secret。',text+' 运行一次测试。',text.replace('b.ts','../b.ts'),text.replace('startJob','.*')])
    assert.deepEqual(scopes(ask,cwd),[])
})

test('one versioned release yields several exact named children, never new authority from text',()=>{
  const url='https://registry.npmjs.org/example/2.0.1'
  const doc={name:'example',version:'2.0.1',dependencies:{a:'1.2.3',b:'2.1.2',c:'^3.0.0',d:'https://malformed'}}
  const value={url,statusCode:200,truncated:false,body:{kind:'text',content:JSON.stringify(doc)}}
  const parent={tool:{name:'web_fetch',args:{url}},value}
  const names=['a','b','c','d','__proto__']
  let n=0
  const urls=releaseDependencies(names,parent,s=>{n++;return parseAnswer(s)}).map(t=>t.args.url)
  assert.equal(n,1)
  assert.deepEqual(urls,['https://registry.npmjs.org/a/1.2.3','https://registry.npmjs.org/b/2.1.2'])
  assert.deepEqual(releaseDependencies(['c'],parent,parseAnswer),[])
  assert.deepEqual(releaseDependencies(names,{...parent,value:{...value,truncated:true}},parseAnswer),[])
  value.body.content=JSON.stringify({...doc,version:'2.0.2'})
  assert.deepEqual(releaseDependencies(names,parent,parseAnswer),[])
})

test('line projection proves containment and refuses incomplete, cross-file and malformed input',()=>{
  const hits=['startJobNow()', 'startJob()', 'startJobNow()'].map((line,i)=>({path:'a.ts',line,lineNumber:i+1}))
  const value={matches:hits}
  const parent={tool:a,value,version:'v',seal:hash(value)}
  const ask={name:'grep',args:{path:'a.ts',pattern:'startJobNow'}}
  assert.deepEqual(narrower(parent,ask,cwd).matches,[hits[0],hits[2]])
  for (const tool of [a,b,{...ask,args:{...ask.args,path:'b.ts'}},{...ask,args:{...ask.args,pattern:'Job'}}])
    assert.equal(narrower(parent,tool,cwd),undefined)
  assert.equal(narrower({...parent,value:{...value,incomplete:true}},ask,cwd),undefined)
  hits[0].line='(line is not valid UTF-8)'
  assert.equal(narrower(parent,ask,cwd),undefined)
})
