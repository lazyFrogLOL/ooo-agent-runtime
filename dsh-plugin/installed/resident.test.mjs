import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { plan, select, parseJSON, project } from './resident-plan.mjs'
import { collect, decode, nativeReader } from './resident-tools.mjs'

const request = '读取 a.json。按 dependencies 选择 b.json、c.json。另查 d.json。只返回 JSON v=末项#/version，d=另查1#/version。'
const spec = plan(request)
const version = version => ({version})
const fresh = () => new AbortController().signal

test('only affirmative, non-recurring, bounded local and pinned remote inputs', () => {
  for (const input of ['../a','a/../b','/etc/passwd','.env','k.pem','foo/.git/config','dir/secrets.txt',
    'grep .* a.json','glob **/*','多读 b.json','a.json 或 b.json','https://localhost/a',
    'https://registry.npmjs.org/a/latest','https://registry.npmjs.org/a/1.0.0?token=x',
    'https://registry.npmjs.org@evil.com/a/1.0.0','bash whoami','d.json']) {
    assert.throws(() => plan(request.replace('a.json',input)),input)
  }
  for (const phrase of ['如果成功另查 d.json','除非先查 d.json','不另查 d.json','另查 a.json','另查 d.json。另查 e。另查 f。另查 g']) {
    assert.throws(() => plan(request.replace('另查 d.json',phrase)))
  }
  assert.throws(() => plan(request.replace('，d=', '，v=')))
  assert.throws(() => plan(request.replace('另查1','另查2')))
  assert.throws(() => plan(request.replace('b.json、c.json','b.json、b=c.json')))
})

test('the selected tool must have an exact unique key in a user-named branch', () => {
  for (const dependencies of [{a:1,b:2},{x:1},null,[],{},'../b','b.json','B','toString']) {
    assert.throws(() => select({dependencies},spec.steps[0]))
  }
  assert.equal(select({dependencies:{b:'^1'}},spec.steps[0]).args.file_path,'b.json')
  assert.equal(select({dependencies:'c'},spec.steps[0]).args.file_path,'c.json')
  assert.throws(() => select(Object.create({dependencies:'b'}),spec.steps[0]))
})

test('minimum must be unique and threshold includes equality, radius comes from selected receipt', async () => {
  const p = plan('读取 stations.json。按 最小值对应的键 选择 ak.json、nc.json。按 pairs 达到 50000 选择 3km.json，否则 7km.json。只返回 JSON radius=末项#/km。')
  for (const x of [{ak:1,nc:1},{ak:2},{ak:2,nc:1,x:2},{ak:1,nc:'1'}]) assert.throws(() => select(x,p.steps[0]))
  for (const pairs of [49999,50000]) {
    const km = pairs === 50000 ? 3 : 7
    const files = {'stations.json':{ak:3052,nc:1957},'nc.json':{pairs},[km+'km.json']:{km}}
    const rows = await collect(p, async t => files[t.args.file_path],null,'owner',fresh())
    assert.equal(await project(p.fields,rows,assert.fail),JSON.stringify({radius:km}))
  }
  assert.throws(() => select({pairs:'50000'},p.steps[1]))
})

test('projection is receipt scoped, omits raw values from inference and rejects hallucinated mappings', async () => {
  const rows = new Map([['起点',version('6.0.1')],['第1层',version('5.0.1')],['另查1',version('4.0.0')]])
  assert.equal(await project(spec.fields,rows,assert.fail),'{"v":"5.0.1","d":"4.0.0"}')
  const {fields} = plan(request.replace('末项#/version','末项的版本'))
  const result = await project(fields,rows,(q,paths) => {
    assert.deepEqual(Object.keys(q),['v'])
    assert.deepEqual(paths,{'第1层':['/version']})
    return '{"v":"/version"}'
  })
  assert.equal(result,'{"v":"5.0.1","d":"4.0.0"}')
  for (const reply of ['null','{}','{"v":null}','{"v":"/version","v":"/version"}','{"v":"6.0.1"}',
    '{"v":"/version","d":"/version"}','{"v":"/起点/version"}','{"v":"/constructor"}']) {
    await assert.rejects(project(fields,rows,() => reply))
  }
  assert.throws(() => parseJSON('{"a":2,"\\u0061":3}'))
  for (const invalid of [[],{},9007199254740992,'x'.repeat(2049)]) {
    rows.set('第1层',version(invalid))
    await assert.rejects(project(spec.fields,rows,assert.fail))
  }
})

test('conflicting semantic pointers cannot reuse the version as the package name', async () => {
  const {fields} = plan('读取 a.json。另查 b.json。返回 JSON direct=起点的包名，leaf=另查1的包名，version=另查1的版本。')
  const rows = new Map([['起点',{name:'a',version:'1'}],['另查1',{version:'2',name:'b'}]])
  for (const paths of [
    {direct:'/name',leaf:'/version',version:'/version'},
    {direct:'/version',leaf:'/name',version:'/version'},
    {direct:'/name',leaf:'/name',version:'/name'},
  ]) await assert.rejects(project(fields,rows,() => JSON.stringify(paths)))
  const result = await project(fields,rows,() => JSON.stringify({direct:'/name',leaf:'/name',version:'/version'}))
  assert.deepEqual(JSON.parse(result),{direct:'a',leaf:'b',version:'2'})
})

test('native receipt rejection covers redirects, wrong versions, clipped data and missing lines', () => {
  const web = plan(request.replace('a.json','https://registry.npmjs.org/demo/1.2.3')).first
  const v = {url:web.args.url,statusCode:200,truncated:false,body:{kind:'text',content:'{"name":"demo","version":"1.2.3"}'}}
  const result = value => ({isError:false,value})
  assert.equal(decode(web,result(v)).version,'1.2.3')
  for (const change of [{statusCode:302},{truncated:true},{url:'https://elsewhere'},{body:{kind:'text',content:'{"name":"demo","version":"2"}'}}]) {
    assert.throws(() => decode(web,result({...v,...change})))
  }
  const row = {path:'/tmp/a.json',offset:1,totalLines:1,lines:[{number:1,text:'{"k":2}'}]}
  assert.equal(decode(spec.first,result(row),'/tmp').k,2)
  for (const change of [{totalLines:2},{offset:2},{path:'/tmp/b.json'},{lines:[{number:1,text:'line truncated to 10'}]}]) {
    assert.throws(() => decode(spec.first,result({...row,...change}),'/tmp'))
  }
  for (const name of ['glob','grep']) {
    assert.throws(() => decode({name,args:{}},{...result({paths:[],matches:[]}),meta:{truncated:true}}))
  }
})

test('a hidden tool, non-parallel definition, symlink or mismatched call never yields evidence', async t => {
  const cwd = await mkdtemp(join(await realpath(tmpdir()),'ooo-reader-'))
  t.after(() => rm(cwd,{recursive:true,force:true}))
  await writeFile(join(cwd,'b.json'),'{}')
  await symlink('b.json',join(cwd,'a.json'))
  let calls = 0
  const def = {isConcurrencySafe:() => true}
  const ctx = {workingDirectory:{get:() => cwd}, tools:{
    get:() => def,
    execute:() => { calls++; return {results:[{callId:'stale'}]} },
  }}
  const read = tools => nativeReader(ctx,{}, {tools})
  const enabled = read([{name:'read'}])
  const file = spec.steps[0].choices.get('b')
  await assert.rejects(enabled(spec.first,fresh()),/符号链接/)
  await assert.rejects(read([])(file,fresh()))
  def.isConcurrencySafe = () => false
  await assert.rejects(enabled(file,fresh()))
  assert.equal(calls,0)
  def.isConcurrencySafe = () => true
  await assert.rejects(enabled(file,fresh()),/回执/)
  assert.equal(calls,1)
})
