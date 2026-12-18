// Opt in with OOO_TEST_INSTALLED=1 on the supported local release. No API key.
import { once } from 'node:events'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { digestInputs } from './test-policy.mjs'
import { pack, residentVersions } from './pack.mjs'

const cli = process.env.OOO_DSH_BIN || '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'
const observer = `
import {appendFileSync} from 'node:fs'
export const name = 'resident-test'
export const inject = ['jobs','tools','commands','llm']
export function apply(ctx,c) {
  const log = (event,owner,id) => appendFileSync(c.log,JSON.stringify({event,owner,id})+'\\n')
  ctx.jobs.events.subscribe({owners:'scope'},e => {
    if (['registered','removed'].includes(e.type)) log(e.type,e.job.owner,e.job.id)
  })
  ctx.on('ooo/prefetch',e => log('spec-'+e.event,e.session,e.tool))
  // Replace provider I/O only. Tool definitions, execution and ordered commits
  // come from the installed SDK. There is no key in the child environment.
  const fake = async function*(req,next) {
    if (req.sessionId?.startsWith('test-history')) {
      const index=req.messages.filter(m=>m.role==='assistant').length
      const block=index>=2?{type:'text',text:'done'}:
        {type:'tool-call',id:'call_history_'+index,name:'grep',arguments:JSON.stringify({path:index?'b.json':'a.json',pattern:'exampleId'})}
      yield {type:'block-start',index:0,blockType:block.type}
      yield {type:'block-end',index:0,block}
      yield {type:'finish',reason:{kind:index>=2?'stop':'tool-calls'}}
      return
    }
    if (['test-background','test-narrow'].includes(req.sessionId)) {
      const index=req.messages.filter(m=>m.role==='assistant').length
      const bg=req.sessionId==='test-background'
      const job_id=JSON.stringify(req.messages).match(/started background job ([a-z0-9-]+)/)?.[1]
      const name=bg ? (index===0?'bash':'job_output') : 'grep'
      const args=bg ? (index===0?{command:c.command,run_in_background:true,description:'Background test'}:{job_id,wait:true}):
        {path:'b.json',pattern:index===0?'sample':'sampleFinal'}
      const block=index>=2?{type:'text',text:'done'}:
        {type:'tool-call',id:'call_seq_'+index,name,arguments:JSON.stringify(args)}
      yield {type:'block-start',index:0,blockType:block.type}
      yield {type:'block-end',index:0,block}
      yield {type:'finish',reason:{kind:index>=2?'stop':'tool-calls'}}
      return
    }
    if (req.sessionId==='test-bash-repeat') {
      const index=req.messages.filter(m=>m.role==='assistant').length
      const block=index>=2?{type:'text',text:'done'}:
        {type:'tool-call',id:'call_test_'+index,name:'bash',arguments:JSON.stringify({command:c.command,timeoutMs:15000,description:'Test call '+index})}
      yield {type:'block-start',index:0,blockType:block.type}
      yield {type:'block-end',index:0,block}
      yield {type:'finish',reason:{kind:index>=2?'stop':'tool-calls'}}
      return
    }
    if (!req.sessionId?.startsWith('test-transparent')) return yield* next()
    const round = req.messages.filter(m => m.source?.kind === 'user').length
    const second = req.messages.at(-1).role !== 'user'
    const block = second ? {type:'text',text:'done'} :
      {type:'tool-call',id:'call_grep_'+round,name:'grep',arguments:JSON.stringify({path:'b.json',pattern:'sample'})}
    yield {type:'block-start',index:0,blockType:block.type}
    yield {type:'block-end',index:0,block}
    yield {type:'finish',reason:{kind:second?'stop':'tool-calls'}}
  }
  ctx.tools.guard(e => {
    if (e.arguments.file_path === 'denied.json') return 'blocked for offline test'
    if (e.name === 'grep' && e.agent.id === 'test-transparent-denied' && e.toolStep)
      return 'foreground blocked for offline test'
    if (e.name === 'grep' && e.agent.id === 'test-transparent-fallback' && !e.toolStep)
      return 'speculative call blocked for offline test'
  })
  ctx.on('tools/execute',async (e,next) => {
    log('read',e.agent.id,e.arguments.file_path)
    if (e.arguments.file_path === 'cancel.json') e.agent.cancel({kind:'user'})
    return next()
  })
  ctx.on('agent/pre-step',async (e,next) => {
    if (e.agent.id === 'test-transparent' && e.step === 1 && e.turn === 1) ctx.on('llm/stream',fake)
    if (e.agent.id === 'test-command' && e.turn === 1 && e.step === 1) {
      const r = await ctx.commands.execute(e.agent,'/ooo 读取 b.json。只返回 JSON v=起点#/v。',[],e.signal)
      if (r) log('command',e.agent.id,'ooo')
    }
    return next()
  })
}
`

test('resident SDK keeps turns isolated, honors commands, denial, cancellation and job disposal',
  { skip:process.env.OOO_TEST_INSTALLED !== '1', timeout:60000 },async t => {
    const root = realpathSync(mkdtempSync(join(tmpdir(),'resident-sdk-')))
    t.after(() => rmSync(root,{recursive:true,force:true}))
    const cwd = join(root,'workspace')
    mkdirSync(cwd)
    for (const v of ['a','b','cancel','denied']) writeFileSync(join(cwd,v+'.json'),JSON.stringify({v}))
    const env = { PATH:process.env.PATH, HOME:root, TMPDIR:root, DSH_HOME:join(root,'dsh'), LANG:'en_US.UTF-8' }
    const run = (...args) => execFileSync(cli,args,{env,cwd,encoding:'utf8',stdio:'pipe',timeout:30000})
    const version = run('--version').trim()
    assert.ok(residentVersions.includes(version),'Unsupported Harness '+version)
    t.diagnostic('Harness '+version)
    const profile = ['--profile','test-ooo']
    run(...profile,'--from-default-profile','sdk','--dump-config')
    run('plugin',...profile,'add',await pack(root,{resident:true}),'--offline','--ignore-scripts')
    const name = join(root,'observer.mjs')
    const log = join(root,'events.log')
    const overlay = join(root,'test.yml')
    writeFileSync(name,observer)
    const inputs=['fixture.test.mjs']
    const command='node --test fixture.test.mjs'
    writeFileSync(join(cwd,inputs[0]),[
      "import {appendFileSync} from 'node:fs'",
      "import {test} from 'node:test'",
      "test('counter',()=>appendFileSync('started.txt','x'))",
    ].join('\n'))
    const sha256=await digestInputs(cwd,inputs)
    const earlyTests=[{command,cwd,inputs,sha256,action:"项目回归",allowBackground:true,timeoutMs:15000}]
    writeFileSync(overlay,JSON.stringify([{insert:[{id:'resident-observer',name,config:{log,command}}]},
      {id:'ooo-resident',name:'dsh-ooo',config:{earlyTests,history:'active'}}]))
    const child = spawn(cli,[...profile,'--patch',overlay],{cwd,env,stdio:'pipe'})
    const exited = once(child,'close')
    const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
    child.stderr.resume()
    let id = 0
    const events = []
    async function rpc(method,params) {
      child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})+'\n')
      for (;;) {
        const line = await lines.next()
        assert.ok(!line.done,'Harness exited unexpectedly')
        const reply = JSON.parse(line.value)
        if (reply.method) {
          assert.equal(reply.id,undefined,'unexpected client request')
          if (reply.params.event) events.push(reply.params.event)
          continue
        }
        assert.equal(reply.id,id)
        assert.equal(reply.error,undefined)
        return reply.result
      }
    }
    async function ask(sessionId,text,prefix='/ooo ') {
      events.length = 0
      await rpc('session/query',{sessionId,contentBlocks:[{type:'text',text:prefix+text}]})
      await rpc('session/wait',{sessionId})
      return events.filter(e => e.type === 'assistant/message').map(e => e.data.message.content[0].text)
    }
    try {
      await rpc('initialize',{cwd,provider:'deepseek-official',model:'deepseek-v4-flash',reasoningEffort:'off',approvalRequests:true})
      const query = '读取 a.json。另查 b.json。只返回 JSON a=起点#/v，b=另查1#/v。'
      const answer = ['{"a":"a","b":"b"}']
      assert.deepEqual(await ask('test-alpha',query),answer)
      assert.deepEqual(await ask('test-beta',query.replace('a.json','b.json').replace('另查 b','另查 a')),['{"a":"b","b":"a"}'])
      writeFileSync(join(cwd,'a.json'),'{"v":"updated"}')
      assert.deepEqual(await ask('test-alpha',query),['{"a":"updated","b":"b"}'])
      const rejected = await ask('test-alpha',query.replace('b.json','denied.json'))
      assert.equal(rejected.length,1)
      assert.match(rejected[0],/^OOO 已停止/)
      assert.ok(!events.some(e => e.type === 'step/start' && e.data.step > 1))
      assert.deepEqual(await ask('test-alpha',query.replace('b.json','cancel.json')),[])
      assert.ok(events.some(e => e.type === 'turn/end' && e.data.reason.kind === 'aborted'))
      assert.deepEqual(await ask('test-alpha',query),['{"a":"updated","b":"b"}'])
      const replies = await ask('test-command','help')
      assert.equal(replies.length,2)
      assert.equal(replies[1],'{"v":"b"}')
      const ordinary = '请在 b.json 中搜索 sample。'
      const grep = async (id,round = 1) => {
        await ask(id,ordinary,'')
        const results = events.filter(e => e.type === 'tool/result')
        assert.deepEqual(results.map(e => e.data.message.toolCallId),['call_grep_'+round])
        return results[0].data.message
      }
      const turns = Number(process.env.OOO_STRESS_TURNS ?? 3)
      assert.ok(Number.isInteger(turns) && turns>=3 && turns<=150)
      for (let turn = 1; turn <= turns; ++turn) {
        writeFileSync(join(cwd,'b.json'),JSON.stringify({v:'sample-'+turn}))
        const result = await grep('test-transparent',turn)
        assert.equal(result.isError,false)
        assert.ok(JSON.stringify(result.content).includes('sample-'+turn))
      }
      const denied = await grep('test-transparent-denied')
      assert.equal(denied.isError,true)
      assert.ok(!JSON.stringify(denied.content).includes('sample-'+turns))
      const fallback = await grep('test-transparent-fallback')
      assert.equal(fallback.isError,false)
      assert.ok(JSON.stringify(fallback.content).includes('sample-'+turns))
      await ask('test-bash-repeat','请在根目录运行一次 '+command+'，超时 15 秒。','')
      const commands = events.filter(e=>e.type==='tool/result').map(e=>e.data.message)
      assert.deepEqual(commands.map(m=>m.toolCallId),['call_test_0','call_test_1'])
      assert.ok(commands.every(m=>!m.isError && JSON.stringify(m.content).includes('exitCode=0')),
        JSON.stringify(commands.map(m=>m.content)).slice(-1200))
      assert.equal(readFileSync(join(cwd,'started.txt'),'utf8'),'x')
      const trace = readFileSync(log,'utf8').trim().split('\n').map(l => JSON.parse(l))
      const by = type => trace.filter(e => e.event === type).map(e => e.owner+'/'+e.id).sort()
      assert.deepEqual(by('command'),['test-command/ooo'])
      assert.equal(by('spec-start').length,turns+3)
      assert.deepEqual(by('spec-hit'),['test-bash-repeat/bash',...Array(turns).fill('test-transparent/grep')])
      assert.deepEqual(by('spec-reuse'),['test-bash-repeat/bash'])
      assert.equal(by('registered').filter(x=>x.startsWith('test-bash-repeat/bash-')).length,1)
      assert.equal(by('registered').length,turns+9)
      assert.deepEqual(by('registered'),by('removed'))
      assert.ok(!by('read').includes('test-alpha/denied.json'))
      assert.equal(by('spec-commit').length,turns+2,JSON.stringify(trace.filter(x=>x.owner==='test-bash-repeat')))
      writeFileSync(join(cwd,'b.json'),'sampleFinal\nsampleTwo\n')
      await ask('test-narrow','请在 b.json 中搜索 sample。','')
      const narrow=events.filter(e=>e.type==='tool/result').map(e=>e.data.message)
      assert.equal(narrow.length,2)
      assert.match(JSON.stringify(narrow[1]),/sampleFinal/)
      assert.doesNotMatch(JSON.stringify(narrow[1]),/sampleTwo/)
      await ask('test-background','请跑一遍项目回归。','')
      const bg=events.filter(e=>e.type==='tool/result').map(e=>e.data.message)
      const extra=readFileSync(log,'utf8').trim().split('\n').map(l=>JSON.parse(l)).slice(trace.length)
      assert.ok(extra.some(e=>e.event==='spec-subset'),JSON.stringify(extra))
      assert.equal(bg.length,2,JSON.stringify(bg))
      assert.match(JSON.stringify(bg[0]),/started background job ooo-/)
      assert.match(JSON.stringify(bg[1]),/exitCode=0/,JSON.stringify(extra))
      assert.equal(readFileSync(join(cwd,'started.txt'),'utf8'),'xx')
      assert.equal(extra.filter(e=>e.event==='registered' && e.id.startsWith('bash-')).length,1)
      assert.equal(extra.filter(e=>e.event==='spec-delivered').length,1)
      for (let i=1;i<=3;i++) {
        await ask('test-history-'+i,'请在 a.json 和 b.json 中搜索 exampleId。','')
        const result=events.filter(e=>e.type==='tool/result').map(e=>e.data.message)
        assert.equal(result.length,2)
        assert.ok(result.every(x=>!x.isError))
      }
      const learned=readFileSync(log,'utf8').trim().split('\n').map(l=>JSON.parse(l)).filter(e=>e.owner?.startsWith('test-history'))
      assert.ok(learned.some(e=>e.event==='spec-observed'),JSON.stringify(learned))
      assert.ok(learned.some(e=>e.event==='spec-rank' && e.owner==='test-history-3'),JSON.stringify(learned))
      assert.ok(!learned.some(e=>e.event==='spec-start' && e.owner==='test-history-1'))
      assert.ok(!learned.some(e=>e.event==='spec-start' && e.owner==='test-history-2'),JSON.stringify(learned))
      assert.ok(learned.some(e=>e.event==='spec-commit' && e.owner==='test-history-3'),JSON.stringify(learned))
      await rpc('shutdown',{})
    } finally {
      child.stdin.end()
      const timer = setTimeout(() => child.kill(),3000)
      try { await exited } finally { clearTimeout(timer) }
    }
  })
