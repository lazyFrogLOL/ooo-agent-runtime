import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { parseAnswer } from '../packages/ooo-loop/src/parse-json.ts'
import { predict, pinned, namedPackages, fromManifest, fingerprint, keyOf, usable } from './predict.mjs'
import { attachPrefetch } from './prefetch.mjs'

const url = 'https://registry.npmjs.org/ajv/8.20.0'
const raw = 'https://raw.githubusercontent.com/a/b/'+'1'.repeat(40)+'/index.js'
const task = '请在线核对 npm 注册表里的 ajv@8.20.0 。'
const dynamic = '请在线核对 npm 公共注册表里 ajv 和 ipaddr.js 的固定版本。'
const web = url => ({name:'web_fetch',args:{url}})
const search = {name:'grep',args:{path:'lib.ts',pattern:'hello'}}
const local = '请在 lib.ts 中搜索 hello。'
const ok = value => ({isError:false,value})
const payload = url => ({url,statusCode:200,truncated:false,body:{kind:'text',content:'{}'}})

test('speculate only on bounded direct inputs, never on arbitrary URLs, ranges or commands', () => {
  assert.deepEqual(predict(task),[web(url)])
  assert.deepEqual(predict('请在线比对 '+url+'、'+raw+'、'+url+'。'),[web(url),web(raw)])
  assert.deepEqual(predict(local),[search])
  for (const t of ['不要','例如','只在周一','如果成功','是否','离线','涉及隐私','公司内部','/ooo ','请翻译','skip ','only if allowed ','never ','do not ']) {
    assert.deepEqual(predict(t+task),[],t)
    assert.deepEqual(namedPackages(t+dynamic),[],t)
  }
  for (const forbidden of [url+'?k=v',url+'#x',url+'/../',raw.replace('index','secret'),
    raw.replace('1'.repeat(40),'main'),url.replace('/ajv/','/@group/x/'),url.replace('/ajv/','/private/'),
    'http://127.0.0.1',url.replace('org','org@evil.org'),url.replace('8.20.0','latest')]) {
    assert.equal(pinned(forbidden),false)
    assert.deepEqual(predict('请在线查阅 '+forbidden+'。'),[],forbidden)
  }
  for (const t of ['运行测试。','请读取 foo.json。','> '+task,'请在线核对 npm @acme/ajv@8.20.0 。',
    '请在线核对 npm ajv@^8.20.0 。','在 ../lib.ts 中搜索 hello','在 .env.json 中搜索 hello']) {
    assert.deepEqual(predict(t),[],t)
  }
  assert.equal(predict(Array(100).fill('请在线查阅 '+url+'。').join('')).length,1)
})

function receipt(body) {
  return {message:{isError:false,content:[{type:'text',text:'1: '+body}]},
    meta:{path:'/work/package.json',lines:[{number:1,text:body}],offset:1,totalLines:1}}
}
test('only bind user-selected names to exact versions in complete, committed manifests', () => {
  assert.deepEqual(namedPackages(dynamic),['ajv','ipaddr.js'])
  const names = namedPackages(dynamic)
  const valid = receipt('{"dependencies":{"ajv":"8.20.0","ipaddr.js":"~2.0.0","unrequested":"1.0.0"}}')
  assert.deepEqual(fromManifest(names,valid,parseAnswer),[web(url)])
  assert.deepEqual(fromManifest([],valid,parseAnswer),[])
  for (const patch of [{offset:2},{totalLines:2},{path:'/work/other.json'}]) {
    assert.deepEqual(fromManifest(names,{...valid,meta:{...valid.meta,...patch}},parseAnswer),[])
  }
  assert.throws(() => fromManifest(names,receipt('{"dependencies":{"ajv":"1.1.1","ajv":"8.20.0"}}'),parseAnswer))
  for (const v of ['latest','https://evil.example/a','1.2.3?query','>=2','file:/etc/hosts',null]) {
    assert.deepEqual(fromManifest(names,receipt(JSON.stringify({dependencies:{ajv:v}})),parseAnswer),[])
  }
  valid.message.content[0].text = 'not the same receipt'
  assert.deepEqual(fromManifest(names,valid,parseAnswer),[])
})

test('keys and result filters reject option changes, partial data and aliases', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(),'ooo-file-')))
  t.after(() => rm(cwd,{recursive:true,force:true}))
  const file = join(cwd,'lib.ts')
  await writeFile(file,'hello')
  const id = await fingerprint(cwd,'lib.ts')
  await symlink(file,join(cwd,'alias.ts'))
  assert.equal(await fingerprint(cwd,'alias.ts'),undefined)
  await writeFile(file,'changed')
  assert.notEqual(await fingerprint(cwd,'lib.ts'),id)
  assert.equal(keyOf('grep',search.args,cwd),keyOf('grep',{...search.args,path:file},cwd))
  assert.equal(keyOf('grep',{...search.args,limit:3},cwd),undefined)
  assert.equal(keyOf('web_fetch',{url,method:'GET'},cwd),undefined)
  assert.equal(usable(web(url),ok(payload(url))),true)
  for (const patch of [{statusCode:302},{url:raw},{truncated:true},{incomplete:true},{body:{kind:'bytes'}}])
    assert.equal(usable(web(url),ok({...payload(url),...patch})),false)
  for (const patch of [{isError:true},{additionalContexts:[{}]},{concludesTurn:true},{meta:{truncated:true}}])
    assert.equal(usable(web(url),{...ok(payload(url)),...patch}),false)
  assert.equal(usable(search,ok({matches:[{path:'other.ts',line:'hello'}]})),false)
})

// Simulate host boundaries, including an actual waiter, guards and teardown.
// The separate opt-in SDK test exercises a real file and a real Jobs controller.
function harness({network=true,decision='allow',cwd='/work',wait=false}={}) {
  const hooks = {}, events = [], jobs = new Map(), requests = []
  const agent = {id:'s',session:{id:'s',header:{}}}
  const user = {id:'u',role:'user',source:{kind:'user'},content:[]}
  const controller = new AbortController()
  const definition = {isConcurrencySafe:() => true}
  let seq=0,cleanup
  const ctx = {
    on(name,handler) { hooks[name]=handler },
    emit(name,e) { events.push(e) },
    effect(fn) { cleanup=fn() },
    workingDirectory:{get:()=>cwd},
    jobs:{
      start({run}) { jobs.set(++seq,run());return seq },
      wait(id) { return jobs.get(id).done.then(r => Object.assign(jobs.get(id),r)) },
      get:id=>jobs.get(id),read:id=>jobs.get(id),kill:id=>jobs.get(id).cancel(),remove:id=>jobs.delete(id),
    },
    tools:{
      get:()=>definition,
      async execute({calls:[call],signal}) {
        const args = JSON.parse(call.arguments)
        const exec = {name:call.name,arguments:args,callId:call.id,agent,definition,signal}
        const d = await hooks['tools/pre-execute'](exec,async()=>({kind:decision}))
        if (d.kind!=='allow') throw Error('blocked')
        const result = await hooks['tools/execute'](exec,async()=>{
          requests.push(call)
          if (wait) await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('stop')),{once:true}))
          return ok(call.name==='grep'?{matches:[]}:payload(args.url))
        })
        return {results:[{callId:call.id,result}]}
      },
    },
  }
  attachPrefetch(ctx,()=>true,network)
  const signal = controller.signal
  async function begin(text=task) {
    user.content = [{type:'text',text}]
    const decision = {kind:'enter'}
    assert.equal(await hooks['agent/pre-step']({agent,turn:1,step:1,signal,messages:[user]},async()=>decision),decision)
  }
  async function stream(chunks=[],tools=['web_fetch','grep']) {
    const req = {messages:[user],sessionId:'s',tools:tools.map(name=>({name})),signal}
    const before = JSON.stringify(req)
    const out = []
    for await (const ch of hooks['llm/stream'](req,async function*(){yield* chunks})) out.push(ch)
    assert.deepEqual(out,chunks)
    assert.equal(JSON.stringify(req),before)
    await setImmediate()
  }
  async function foreground(tool=web(url),patch={}) {
    return hooks['tools/execute']({name:tool.name,arguments:tool.args,callId:'fg',agent,definition,signal,toolStep:true,...patch},async()=>'native')
  }
  return {hooks,definition,agent,user,controller,events,requests,jobs,begin,stream,foreground,cleanup}
}
test('a hit is scoped to one matching foreground request without changing model I/O', async () => {
  const h = harness()
  await h.begin()
  await h.stream([{type:'text',text:'unchanged'}])
  assert.equal(h.requests.length,1)
  assert.equal(await h.foreground(undefined,{definition:{}}),'native')
  assert.equal(await h.foreground(web(raw)),'native')
  assert.equal(await h.foreground(undefined,{agent:{id:'s'}}),'native')
  assert.equal(await h.foreground(undefined,{parent:{}}),'native')
  const result=await h.foreground()
  assert.deepEqual(result.value,payload(url))
  const exec={callId:'fg',agent:h.agent,definition:h.definition}
  result.content=[{type:'text',text:'verified'}]
  const decision=await h.hooks['tools/post-execute'](exec,result,async()=>({kind:'accept'}))
  assert.equal(decision.kind,'accept')
  h.hooks['tools/result'](exec,result)
  h.hooks['session/event'](h.agent.session,{type:'tool/result',data:{turn:1,message:{...result,toolCallId:'fg'}}})
  assert.equal(await h.foreground(),'native')
  await h.cleanup()
  assert.deepEqual(h.events.map(e=>e.event),['start','ready','hit','commit'])
  assert.ok(!JSON.stringify(h.events).includes(url))
  assert.equal(h.jobs.size,0)
})
test('no speculative permission prompt, no reuse outside a direct visible user request', async () => {
  for (const mode of ['deny','ask','child','disabled','hidden','replaced','quoted']) {
    const h = harness({network:mode!=='disabled',decision:['deny','ask'].includes(mode)?mode:'allow'})
    if (mode==='child') h.agent.session.header.origin='subagent'
    if (mode==='quoted') h.user.source.kind='internal'
    await h.begin()
    if (mode==='replaced') h.user.id='replaced'
    await h.stream([],mode==='hidden'?[]:undefined)
    assert.equal(await h.foreground(),'native')
    await h.cleanup()
    assert.equal(h.requests.length,0,mode)
    assert.equal(h.jobs.size,0)
  }
})
test('abort in flight or unload drains both slots, without launching other candidates', async () => {
  for (const cancel of [true,false]) {
    const h = harness({wait:true})
    await h.begin('在线查阅 npm a@1.2.3、b@1.2.3、c@1.2.3、d@1.2.3、e@1.2.3 。')
    await h.stream()
    assert.equal(h.requests.length,2)
    if (cancel) h.controller.abort()
    await h.cleanup()
    await setImmediate()
    assert.equal(h.jobs.size,0)
    assert.equal(h.events.filter(e=>e.event==='cancel').length,2)
    assert.equal(await h.foreground(),'native')
  }
})
test('only the matching committed read unlocks a dynamic public lookup', async t => {
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'ooo-doc-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  await writeFile(join(cwd,'package.json'),'{"dependencies":{"ajv":"8.20.0"}}')
  const h = harness({cwd})
  await h.begin(dynamic)
  await h.stream()
  const commit = id => {
    const data = receipt('{"dependencies":{"ajv":"8.20.0"}}')
    data.meta.path=join(cwd,'package.json')
    data.turn=1
    data.message.toolCallId=id
    h.hooks['session/event'](h.agent.session,{type:'tool/result',data})
  }
  commit('other')
  await h.stream()
  assert.equal(h.requests.length,0)
  await h.foreground({name:'read',args:{file_path:'package.json'}})
  commit('fg')
  await h.stream()
  await Promise.all([...h.jobs.values()].map(j=>j.done))
  assert.equal(h.requests.length,1)
  assert.deepEqual((await h.foreground()).value,payload(url))
  await h.cleanup()
})
test('a file change or possibly effectful call invalidates local speculation', async t => {
  const cwd = await realpath(await mkdtemp(join(tmpdir(),'ooo-grep-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  for (const cause of ['write','bash']) {
    const h = harness({cwd})
    await writeFile(join(cwd,'lib.ts'),'hello')
    await h.begin(local)
    await h.stream()
    await Promise.all([...h.jobs.values()].map(j=>j.done))
    await setImmediate()
    assert.equal(h.events[1].event,'ready')
    if (cause==='write') await writeFile(join(cwd,'lib.ts'),'hello 2')
    else await h.foreground({name:'bash',args:{}})
    assert.equal(await h.foreground(search),'native')
    await h.cleanup()
  }
})

test('cap and deduplicate candidates across steps, release on job inspection', async () => {
  const h = harness()
  await h.begin('在线查阅 npm a@1.2.3、b@1.2.3、c@1.2.3、d@1.2.3、e@1.2.3 。')
  for (let i=0;i<4;++i) await h.stream()
  assert.equal(h.requests.length,4)
  assert.equal(new Set(h.requests.map(x=>x.arguments)).size,4)
  assert.equal(await h.foreground({name:'job_list',args:{}}),'native')
  assert.equal(await h.foreground(web('https://registry.npmjs.org/a/1.2.3')),'native')
  assert.equal(h.events.filter(e=>e.event==='discard').length,4)
  await h.cleanup()
})

test('an in-flight request joins once and a failed prediction falls back to native execution', async () => {
  const h = harness({wait:true})
  await h.begin()
  await h.stream()
  const waiting = h.foreground()
  assert.equal(await h.foreground(),'native')
  assert.equal(h.requests.length,1)
  for (const job of h.jobs.values()) job.cancel()
  assert.equal(await waiting,'native')
  assert.equal(h.jobs.size,0)
  await h.cleanup()
})

test('ignore mismatched and malformed streamed requests and suppress launches on other turns', async () => {
  const h = harness()
  await h.begin('请搜索 hello。')
  const chunk = (name,args) => ({type:'block-end',block:{type:'tool-call',name,arguments:args}})
  await h.stream([chunk('grep','{'),chunk('grep','{"pattern":"hello","path":"lib.ts","path":"other.ts"}'),
    chunk('grep','{"pattern":"invented","path":"lib.ts"}'),chunk('web_fetch',JSON.stringify({url})),
    chunk('read','{"file_path":"lib.ts"}'),chunk('bash','{"command":"pwd"}')])
  assert.equal(h.requests.length,0)
  await h.hooks['agent/pre-step']({agent:h.agent,turn:2,step:2,signal:h.controller.signal,messages:[h.user]},async()=>({kind:'enter'}))
  await h.stream([chunk('grep',JSON.stringify(search.args))])
  assert.equal(h.events.length,0)
  await h.cleanup()
})

test('a fresh lookup skips both explicit and manifest-derived web requests', async () => {
  for (const text of [task+'要求实时结果。',dynamic+'请刷新。',task+'请重新核实。']) {
    const h=harness()
    await h.begin(text)
    await h.stream()
    await h.foreground({name:'read',args:{file_path:'package.json'}})
    const data=receipt('{"dependencies":{"ajv":"8.20.0"}}')
    data.turn=1
    data.message.toolCallId='fg'
    h.hooks['session/event'](h.agent.session,{type:'tool/result',data})
    await h.stream()
    assert.equal(await h.foreground(),'native')
    assert.equal(h.requests.length,0)
    await h.cleanup()
  }
})

test('committed manifests bind identity, content, epoch and path through final use', async t=>{
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'ooo-source-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const file=join(cwd,'package.json')
  const body='{"dependencies":{"ajv":"8.20.0"}}'
  for (const mode of ['forged','path','write','shell','replace','reject','change-at-commit']) {
    await writeFile(file,body)
    const h=harness({cwd})
    await h.begin(dynamic)
    await h.stream()
    await h.foreground({name:'read',args:{file_path:'package.json'}},{callId:'parent'})
    const data=receipt(mode==='forged'?body.replace('20','21'):body)
    data.meta.path=mode==='path'?join(cwd,'other/package.json'):file
    data.turn=1
    data.message.toolCallId='parent'
    h.hooks['session/event'](h.agent.session,{type:'tool/result',data})
    if (mode==='shell') await h.foreground({name:'bash',args:{command:'true'}})
    await h.stream([{type:'block-end',block:{type:'tool-call',name:'web_fetch',arguments:JSON.stringify({url})}}])
    await Promise.all([...h.jobs.values()].map(j=>j.done))
    if (['path','forged','shell'].includes(mode)) {
      assert.equal(h.requests.length,0,mode)
      assert.equal(h.events.filter(e=>e.event==='start').length,0,mode)
    } else {
      assert.equal(h.requests.length,1,mode)
      assert.equal(h.events[0].parentId,'parent')
      if (mode==='write') {
        await writeFile(file,body.replace('20','21'))
        assert.equal(await h.foreground(),'native')
      } else {
        const result=await h.foreground()
        const exec={agent:h.agent,definition:h.definition,callId:'fg'}
        result.content=[{type:'text',text:'ok'}]
        if (mode==='change-at-commit') await writeFile(file,body+' ')
        if (mode==='replace') result.value.body.content='forged'
        const post=await h.hooks['tools/post-execute'](exec,result,async()=>({kind:mode==='reject'?'block':'accept'}))
        assert.equal(post.kind,'block',mode)
        h.hooks['session/event'](h.agent.session,{type:'tool/result',data:{turn:1,message:{toolCallId:'fg',isError:true}}})
        assert.ok(h.events.some(e=>e.event==='reject'))
      }
    }
    await h.cleanup()
    assert.ok(!h.events.some(e=>e.event==='commit'))
  }
})

test('shadow predictions do not execute I/O, even when both grep blocks stream',async t=>{
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'ooo-scopes-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  const h=harness({cwd})
  await h.begin('请在 a.ts 和 b.ts 中搜索 startJob。')
  const files=['a.ts','b.ts']
  for (const path of files) await writeFile(join(cwd,path),'startJob()')
  await h.stream(files.map(path=>({type:'block-end',block:{type:'tool-call',name:'grep',arguments:JSON.stringify({path,pattern:'startJob'})}})))
  assert.equal(h.requests.length,0)
  assert.deepEqual(h.events.map(e=>e.event),['shadow','shadow'])
  await h.cleanup()
  assert.equal(h.events.filter(e=>e.event==='unobserved').length,2)
  assert.ok(!JSON.stringify(h.events).includes('a.ts'))
})

test('a second agent in the same workspace revokes a previous local read',async t=>{
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'ooo-revoke-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  await writeFile(join(cwd,'lib.ts'),'hello\n')
  const h=harness({cwd})
  await h.begin(local)
  await h.stream()
  await Promise.all([...h.jobs.values()].map(j=>j.done))
  await setImmediate()
  assert.ok(h.events.some(e=>e.event==='ready'))
  const other={session:{id:'other',header:{}},id:'other'}
  assert.equal(await h.foreground({name:'edit',args:{file_path:'lib.ts'}},{agent:other}),'native')
  assert.equal(await h.foreground(search),'native')
  await h.cleanup()
  assert.equal(h.events.filter(e=>e.event==='commit').length,0)
})

test('a cancelled network job cannot supply a later foreground receipt',async()=>{
  const h=harness({wait:true})
  await h.begin()
  await h.stream()
  assert.equal(h.jobs.size,1)
  const [job]=h.jobs.values()
  job.cancel()
  await job.done
  await setImmediate()
  assert.equal(await h.foreground(),'native')
  await h.cleanup()
  assert.equal(h.jobs.size,0)
  assert.ok(h.events.some(e=>e.event==='discard'))
  assert.ok(!h.events.some(e=>e.event==='hit'))
})
