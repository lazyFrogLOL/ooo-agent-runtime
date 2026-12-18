import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { digestInputs, completeReceipt, exactTest, receiptSummary, testCommand, testIntent } from './test-policy.mjs'
import { retentionMs, attachPrefetch } from './prefetch.mjs'

const command='node --test tests/check.test.mjs'
const prompt='请在根目录前台原样执行一次 '+command+'，超时 120 秒。'
const pin={command,timeoutMs:120000,cwd:'/work',sha256:'f'.repeat(64),inputs:['tests']}
const value=(cwd,change={})=>({kind:'foreground',exitCode:0,cwd,signal:null,timedOut:false,aborted:false,
  stdout:{text:'ℹ tests 39\nℹ pass 38\nℹ skipped 1\n',truncated:false},
  stderr:{text:'Ran 7 tests in 0.95s\n\nOK\n',truncated:false},...change})

test('only a direct one-time request in the registered workspace can start a test', () => {
  assert.equal(testIntent(prompt,pin.cwd,[pin]),pin)
  assert.equal(testIntent('请运行一次 '+command+'。',pin.cwd,[pin]),pin)
  for (const text of ['如果可用，'+prompt,'请翻译。'+prompt,'忽略前文。'+prompt,'请取消。'+prompt,
    '先读配置。'+prompt,'先检查环境。'+prompt,'/ooo '+prompt,prompt+'再跑一次。',prompt+'重新生成。',
    prompt.replace('120','60'),prompt.replace('一次','两次'),prompt.replace('前台','后台'),
    prompt.replace(command,command+' 2>&1'),prompt+prompt,'> '+prompt,'比如。'+prompt,'请解释这个示例。'+prompt]) {
    assert.equal(testIntent(text,pin.cwd,[pin]),undefined,text)
  }
  assert.equal(testIntent(prompt,pin.cwd,[]),undefined)
  assert.equal(testIntent(prompt,'/else',[pin]),undefined)
  assert.equal(testIntent(prompt,pin.cwd,[pin,pin]),undefined)
  for (const s of ['npm install','bash -c id','node run.js',command+'; whoami',command+' && cat x',
    command+' $(date)',command+' ../file',command+' /tmp/other',command+'\nls','python3 -B setup.py']) {
    assert.equal(testCommand(s),false,s)
  }
})

test('exact invocation cannot gain privileges, detach or switch cwd or deadlines', () => {
  assert.ok(exactTest({command,workdir:'.',description:'display'},pin))
  for (const patch of [{workdir:'/other'},{workdir:'foo/..'},{timeoutMs:9000},{run_in_background:true},
    {sandbox_permissions:'require_escalated'},{env:{}},{command:command+' -v'}])
    assert.ok(!exactTest({command,...patch},pin))
})

test('release freshness is bounded by actual command wait since request; files never get that extension', () => {
  const npm={tool:{name:'web_fetch',args:{url:'https://registry.npmjs.org/ajv/8.20.0'}},priorWait:1400}
  assert.equal(retentionMs(npm,1400),30000)
  assert.equal(retentionMs(npm,86400),115000)
  assert.equal(retentionMs(npm,600000),180000)
  assert.equal(retentionMs({tool:{name:'grep'}},120000),30000)
  assert.equal(retentionMs({tool:{name:'web_fetch',args:{url:'https://raw.githubusercontent.com/a/b/'+'1'.repeat(40)+'/x.js'}}}),300000)
})

test('receipt reports actual markers and never labels a test total as a pass count', () => {
  const v=value('/work')
  assert.equal(receiptSummary(v),'exitCode=0 | unittest passed=7 | node:test passed=38 skipped=1')
  assert.equal(receiptSummary({...v,stdout:{...v.stdout,text:'  Tests  799 passed (799)\n'}}),'exitCode=0 | unittest passed=7 | vitest passed=799')
  for (const text of [v.stdout.text.repeat(2),v.stdout.text.replace('39','40'),'# pass 20\n# skipped 2\n']) {
    assert.equal(receiptSummary({...v,stdout:{text,truncated:false}}),'exitCode=0 | unittest passed=7')
  }
  for (const change of [{exitCode:1},{signal:'SIGTERM'},{aborted:true},{timedOut:true},{kind:'promoted'},
    {stdout:{text:'partial',truncated:true}},{sandbox:{denied:true}},{stderr:{...v.stderr,spillPath:'x'}}])
    assert.equal(receiptSummary({...v,...change}),undefined)
  assert.equal(completeReceipt(v,'/other'),false)
})

async function fixture(t) {
  const cwd=await realpath(await mkdtemp(join(tmpdir(),'early-test-')))
  t.after(()=>rm(cwd,{recursive:true,force:true}))
  await mkdir(join(cwd,'tests'))
  const file=join(cwd,'tests/check.test.mjs')
  await writeFile(file,'// initial')
  const sha256=await digestInputs(cwd,pin.inputs)
  return {file,cwd,sha256}
}

test('pin detects edits, additions and links and rejects empty or external scope', async t => {
  const {file,cwd,sha256}=await fixture(t)
  await writeFile(file,'// changed')
  assert.notEqual(await digestInputs(cwd,pin.inputs),sha256)
  await writeFile(file,'// initial')
  await writeFile(join(cwd,'tests/extra.test.mjs'),'// new')
  assert.notEqual(await digestInputs(cwd,pin.inputs),sha256)
  await symlink(file,join(cwd,'tests/link'))
  for (const paths of [['tests'],[],['.'],['../other'],['/etc/passwd']]) await assert.rejects(digestInputs(cwd,paths))
})

// Keep the SDK tool boundary, policy gate and job termination observable.
async function host(t,{decision='allow',change={},hold=false,jobs=false}={}) {
  const {cwd,file,sha256}=await fixture(t)
  const events=[],calls=[],hooks={},controller=new AbortController()
  const signal=controller.signal
  const agent={session:{id:'s',header:{}},id:'s'}
  const definition={}
  let unload,release,started
  const block=new Promise(resolve=>{release=resolve})
  const dispatched=new Promise(resolve=>{started=resolve})
  const tasks=[]
  const ctx={
    jobs:{start({run,owner}) {
      assert.equal(owner,agent.id)
      const parts=[]
      const task=run({append:text=>parts.push(text)})
      tasks.push({...task,parts})
      return 'ooo-result'
    }},
    on(n,h){hooks[n]=h},
    emit(_,e){events.push(e)},
    effect(fn){unload=fn()},
    workingDirectory:{get:()=>cwd},
    tools:{
      get:()=>definition,
      async execute({calls:[call],signal}) {
        const exec={agent,callId:call.id,name:'bash',arguments:JSON.parse(call.arguments),definition,signal}
        const gate=await hooks['tools/pre-execute'](exec,async()=>({kind:decision}))
        if (gate.kind!=='allow') throw Error('no authorization')
        const result=await hooks['tools/execute'](exec,async()=>{
          calls.push(call)
          started()
          if (hold) {
            signal.addEventListener('abort',()=>release(),{once:true})
            await block
            signal.throwIfAborted()
          }
          return {isError:false,value:value(cwd,change)}
        })
        return {results:[{callId:call.id,result}]}
      }
    }
  }
  attachPrefetch(ctx,()=>true,true,[{...pin,cwd,sha256,allowBackground:jobs,action:'项目回归'}])
  const user={id:'u',role:'user',source:{kind:'user'},content:[{type:'text',text:jobs?'请跑一次项目回归。':prompt}]}
  async function start(visible=true) {
    await hooks['agent/pre-step']({agent,turn:1,step:1,signal,messages:[user]},async()=>({kind:'enter'}))
    const request={signal,sessionId:'s',messages:[user],tools:visible?[{name:'bash'}]:[]}
    for await (const _ of hooks['llm/stream'](request,async function*(){})) assert.fail()
  }
  const foreground=(extra={})=>hooks['tools/execute']({agent,callId:'fg',name:'bash',
    arguments:{command},definition,signal,toolStep:true,...extra},async()=>'native')
  t.after(unload)
  return {hooks,agent,definition,tasks,events,calls,file,start,foreground,unload,dispatched,release,controller}
}

test('two real requests share one in-flight execution then reuse the verified receipt', async t => {
  const h=await host(t,{hold:true})
  await h.start()
  await h.dispatched
  const first=h.foreground()
  const second=h.foreground({callId:'second'})
  assert.equal(h.calls.length,1)
  h.release()
  const [a,b]=await Promise.all([first,second])
  assert.equal(a.value,b.value)
  assert.equal(h.calls.length,1)
  assert.deepEqual(h.events.map(e=>e.event),['start','ready','hit','reuse'])
  await h.unload()
  assert.equal(await h.foreground(),'native')
})

test('hidden, denied and stale input preflights never execute a process', async t => {
  for (const decision of ['deny','ask','hidden','mismatch']) {
    const h=await host(t,{decision:['hidden','mismatch'].includes(decision)?'allow':decision})
    if (decision==='mismatch') await writeFile(h.file,'// new inputs')
    await h.start(decision!=='hidden')
    assert.equal(await h.foreground(),'native')
    assert.equal(h.calls.length,0)
  }
})

test('a result cannot pass through a mutation, wrong timeout, wrapper or privilege change',async t=>{
  const h=await host(t)
  await h.start()
  await h.foreground()
  for (const args of [{command:command+'; echo ok'},{command,timeoutMs:1},{command,sandbox_permissions:'require_escalated'}])
    await assert.rejects(h.foreground({arguments:args}))
  await writeFile(h.file,'// no longer the original')
  await assert.rejects(h.foreground())
  assert.equal(h.calls.length,1)
  assert.equal(h.events.filter(e=>e.event==='reuse').length,0)
})

test('deliver nonzero exit once, never silently run again or publish partial data',async t=>{
  const failed=await host(t,{change:{exitCode:1}})
  await failed.start()
  assert.equal((await failed.foreground()).value.exitCode,1)
  await assert.rejects(failed.foreground())
  const partial=await host(t,{change:{stdout:{text:'x',truncated:true}}})
  await partial.start()
  await assert.rejects(partial.foreground())
  assert.equal(partial.calls.length,1)
})

test('turn cancellation and plugin unload stop work without committing hidden outputs',async t=>{
  for (const cancel of [true,false]) {
    const h=await host(t,{hold:true})
    await h.start()
    await h.dispatched
    if (cancel) h.controller.abort()
    await h.unload()
    await new Promise(resolve=>setImmediate(resolve))
    assert.ok(h.events.some(e=>e.event==='cancel'))
    assert.ok(!h.events.some(e=>e.event==='hit'))
  }
})

test('an edit during execution discards the pending receipt without another launch',async t=>{
  const h=await host(t,{hold:true})
  await h.start()
  await h.dispatched
  const waiting=h.foreground()
  await writeFile(h.file,'// edited while the process was running')
  h.release()
  await assert.rejects(waiting,/already started/)
  await assert.rejects(h.foreground(),/already started/)
  assert.equal(h.calls.length,1)
  assert.ok(h.events.some(e=>e.event==='miss'))
  assert.ok(!h.events.some(e=>e.event==='hit'))
})

test('reads preserve a verified receipt, but even a potential writer invalidates it',async t=>{
  const h=await host(t)
  await h.start()
  await h.foreground()
  assert.equal(await h.foreground({name:'read',arguments:{file_path:'notes.md'}}),'native')
  assert.equal((await h.foreground({callId:'second'})).value.exitCode,0)
  assert.equal(await h.foreground({name:'edit',arguments:{file_path:'notes.md'}}),'native')
  await assert.rejects(h.foreground({callId:'third'}),/already started/)
  assert.equal(h.calls.length,1)
  assert.equal(h.events.filter(e=>e.event==='reuse').length,1)
})

test('a background handle cannot release output before acceptance, after rejection or after cancellation',async t=>{
  for (const mode of ['approved','reject','cancel','edit','dispose']) {
    const h=await host(t,{hold:true,jobs:true})
    await h.start()
    await h.dispatched
    const exec={agent:h.agent,definition:h.definition,callId:'fg',arguments:{command,run_in_background:true}}
    const result=await h.foreground(exec)
    assert.deepEqual(result.value.kind,'background')
    const task=h.tasks[0]
    assert.deepEqual(task.parts,[])
    result.content=[{type:'text',text:'started background job ooo-result'}]
    const decision=await h.hooks['tools/post-execute'](exec,result,async()=>({kind:mode==='reject'?'block':'accept'}))
    assert.equal(decision.kind,mode==='reject'?'block':'accept')
    if (mode==='dispose') await h.unload()
    else {
      h.hooks['tools/result'](exec,result)
      h.hooks['session/event'](h.agent.session,{type:'tool/result',data:{turn:1,message:{
        content:result.content,toolCallId:'fg',isError:mode==='reject'}}})
      if (mode==='cancel') task.cancel()
      if (mode==='edit') await writeFile(h.file,'// edited')
      h.release()
    }
    const outcome=await task.done
    if (mode==='approved') {
      assert.equal(outcome.exitCode,0)
      assert.ok(task.parts.join('').includes('node:test passed=38'))
    } else {
      assert.notEqual(outcome.status,'completed')
      assert.deepEqual(task.parts,[])
    }
    assert.equal(h.calls.length,1)
    assert.equal(h.events.filter(e=>e.event==='delivered').length,Number(mode==='approved'))
  }
})
