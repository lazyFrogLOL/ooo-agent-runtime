import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { earlyTests } from './early-test.mjs'
import { history } from './history.mjs'
import { receipts } from './receipts.mjs'
import { hash, matchesRead, narrower, snapshot, validVersion } from './versions.mjs'
import { testIntent } from './test-policy.mjs'
import { startJob } from './job.mjs'
import { predict, searchIntent, namedPackages, fromManifest, keyOf, fingerprint, usable } from './predict.mjs'
import { parseAnswer } from '../packages/ooo-loop/src/parse-json.ts'

const hidden = 'ooo-prefetch-'
const publicRead = new Set(['read','read_image','grep','glob','web_fetch','job_list','job_output'])
const current = m => m?.role === 'user' && m.source?.kind === 'user'
const now = () => performance.now()

// Each turn is a separate owner, even when a session is resumed with the
// same name. Only approved tool invocations can consume a speculative value.
export function retentionMs(e,waitMs=0) {
  if (e.tool.name!=='web_fetch') return 30000
  if (e.tool.args.url.startsWith('https://raw.githubusercontent.com/')) return 300000
  // A release's registry metadata can change. Allow only actual time spent
  // waiting on an approved test, never an unbounded turn-wide extension.
  return 30000+Math.min(150000,Math.max(0,waitMs-(e.priorWait??0)))
}

export function attachPrefetch(ctx,isLoop,network = true,pins=[],mode='shadow') {
  const active = new Map()
  const requests = new WeakMap()
  const pending = new Map()
  const model=history(mode)
  const inScope = t => !t.stop.signal.aborted && ctx.workingDirectory.get(t.agent.session) === t.cwd
  function note(t,event,entry,fields = {}) {
    // No URLs, file names, prompts, tool outputs or model replies in diagnostics.
    try {
      ctx.emit('ooo/prefetch',{session:t.agent.id,turn:t.turn,event,seq:entry.seq,specId:entry.id,
        tool:entry.tool.name,phase:entry.phase,parentId:entry.tool.source?.id,...fields})
    } catch { /* telemetry cannot affect a foreground result */ }
  }
  const ledger=receipts(ctx,active,pending,inScope,note,model)
  const tests=earlyTests(ctx,pending,inScope,note,ledger.adopt)
  function close(t) {
    if (!t) return
    if (t.closing) return t.closing
    active.delete(t.agent)
    requests.delete(t.signal)
    t.signal.removeEventListener('abort',t.cancel)
    ledger.finish(t)
    tests.close(t.test)
    t.stop.abort()
    t.closing = Promise.allSettled([t.test?.transferred ? undefined : t.test?.done,...[...t.entries.values()].map(e => e.done)]).then(() => {
      if (t.test && !t.test.transferred) {
        if (!t.test.committed) note(t,'discard',t.test)
        t.test.value=undefined
      }
      for (const e of t.entries.values()) {
        if (!e.committed) note(t,'discard',e)
        e.value = undefined
      }
      t.entries.clear()
    })
    return t.closing
  }
  ctx.effect(() => async () => {
    await Promise.allSettled([...active.values()].map(close))
    await tests.dispose()
  })
  ctx.on('session/event',(session,e) => {
    if (!['turn/end','tool/result'].includes(e.type)) return
    for (const t of active.values()) {
      if (t.agent.session !== session || t.turn !== e.data.turn) continue
      if (e.type === 'turn/end') void close(t)
      else {
        try {
          ledger.commit(t,e.data)
          const id=e.data.message?.toolCallId
          const source=t.reads.get(id)
          t.reads.delete(id)
          if (!matchesRead(t,source,e.data.meta)) continue
          for (const hint of fromManifest(t.packages,e.data,parseAnswer)) {
            if (t.hints.length < 4) t.hints.push({...hint,source,phase:'manifest'})
          }
        } catch { /* incomplete or ambiguous manifests cannot authorize guesses */ }
      }
    }
  })
  ctx.on('agent/turn-stopping',async e => { await close(active.get(e.agent)) })
  ctx.on('agent/pre-step',async (e,next) => {
    const result = await next()
    const {agent,signal,messages,turn} = e
    const prior = active.get(agent)
    if (prior && (prior.turn!==turn || prior.signal !== signal || messages.some(m=>m.source?.kind!=='tool-jobs'))) await close(prior)
    if (prior && active.get(agent)===prior) return result
    if (e.step !== 1 || messages.length !== 1 || signal.aborted || result.kind !== 'enter'
      || agent.session.header.origin === 'subagent') return result
    const m = messages[0]
    if (!current(m) || m.content.length !== 1 || m.content[0].type !== 'text') return result
    const text = m.content[0].text
    const cwd=ctx.workingDirectory.get(agent.session)
    const pin=testIntent(text,cwd,pins)
    const fresh=/(?:重新|实时|最新|即时|此刻|再取|再做一次|刷新|\b(?:fresh|latest|recheck|again|refresh)\b)/iu.test(text)
    const hints = predict(text).filter(h => (network && !fresh) || h.name !== 'web_fetch')
    const extra=model.extra(text,cwd)
    hints.push(...extra)
    const packages = network && !fresh ? namedPackages(text) : []
    if (!pin && !hints.length && !packages.length && !searchIntent(text)) return result
    const t = {agent,turn,signal,hints,packages,reads:new Map(),epoch:0,forecasts:new Map(),claims:new Map(),
      follow:/按(?:线上|注册表)(?:结果|回执|元数据)/.test(text),formal:new Map(),parents:[],projections:0,text,id:m.id,entries:new Map(),stop:new AbortController(),
      cwd,pin,waitMs:0,running:0}
    t.cancel = () => {
      t.test?.release?.(false)
      void close(t)
    }
    active.set(agent,t)
    requests.set(signal,t)
    signal.addEventListener('abort',t.cancel,{once:true})
    return result
  })

  // The normal host approval chain runs for both dispatches. Never ask for
  // an extra permission on behalf of a prediction.
  ctx.on('tools/pre-execute',async (exec,next) => {
    const entry = pending.get(exec.callId)
    if (!entry) return next()
    const decision = await next()
    if (decision.kind !== 'allow' || exec.host || exec.agent !== entry.owner.agent
      || exec.definition !== entry.definition || !inScope(entry.owner)) return {kind:'cancel'}
    return decision
  },{prepend:true})

  function launch(t,tool,phase,visible) {
    if ((t.mutated && (tool.name === 'grep' || tool.source)) || !inScope(t) || t.running >= 2 || t.entries.size >= 4 || !visible.has(tool.name)) return
    const key = keyOf(tool.name,tool.args,t.cwd)
    if (!key || t.entries.has(key)) return
    const definition = ctx.tools.get(tool.name,t.agent)
    if (definition?.isConcurrencySafe?.(tool.args) !== true) return
    const id = hidden+randomUUID()
    const entry = {owner:t,epoch:t.epoch,tool,phase,definition,priorWait:t.waitMs,seq:t.entries.size+1,start:now(),id,stop:new AbortController()}
    t.entries.set(key,entry)
    t.running++
    pending.set(id,entry)
    note(t,'start',entry)
    const signal = AbortSignal.any([t.stop.signal,entry.stop.signal,AbortSignal.timeout(8000)])
    const work = async s => {
      s.throwIfAborted()
      const batch = await ctx.tools.execute({agent:t.agent,signal:s,maxParallelToolCalls:1,
        calls:[{type:'tool-call',id,name:tool.name,arguments:JSON.stringify(tool.args)}]})
      s.throwIfAborted()
      const row = batch.results[0]
      if (!inScope(t) || batch.results.length !== 1 || batch.additionalContexts?.length || batch.concluded
        || row?.callId !== id || !entry.dispatched || entry.invalid || !usable(tool,row.result)
        || entry.seal!==hash(row.result.value) || !await validVersion(t,entry)) throw Error('No usable receipt')
      entry.value = row.result.value
      return 'ready'
    }
    try {
      const job = startJob(ctx.jobs,t.agent.id,'prefetch '+entry.seq,signal,10000,work)
      entry.done = job.result.then(() => {
        entry.ready = now()
        note(t,'ready',entry,{ms:entry.ready-entry.start,bytes:Buffer.byteLength(JSON.stringify(entry.value))})
      },() => {
        entry.value = undefined
        note(t,signal.aborted ? 'cancel' : 'miss',entry)
      }).finally(() => {
        pending.delete(id)
        t.running--
      })
    } catch {
      pending.delete(id)
      t.running--
      note(t,'miss',entry)
    }
  }

  ctx.on('llm/stream',async function* (req,next) {
    const t = requests.get(req.signal)
    if (!t || !isLoop(req) || req.sessionId !== t.agent.session.id) return yield* next()
    const m = req.messages.findLast(current)
    if (m?.id !== t.id || m.content.length !== 1 || m.content[0].text !== t.text) {
      await close(t)
      return yield* next()
    }
    const visible = new Set(req.tools?.map(d => d.name))
    try {
      tests.start(t,visible)
      for (const {tool,key,score,samples,launch:allowed} of model.rank(t,t.hints)) {
        if (!key || !visible.has(tool.name) || t.entries.has(key) || t.mutated && tool.source) continue
        const phase=tool.phase??'prompt'
        if (!t.forecasts.has(key)) {
          const pred={tool,phase,seq:t.forecasts.size+1,start:now(),shadow:!allowed}
          t.forecasts.set(key,pred)
          if (!allowed || samples>=2) note(t,allowed?'rank':'shadow',pred,{scoreMs:score,samples})
        }
        // A commit inside this turn can update the next turn's ranking.
        // Never retroactively promote a shadow candidate or repeat demand.
        const forecast=t.forecasts.get(key)
        if (allowed && !forecast.shadow && !forecast.hit) launch(t,tool,phase,visible)
      }
    } catch { void close(t) }
    // Preserve the exact outgoing prompt, tool definitions and stream. A later
    // block can promote another authorized candidate as a parallel slot opens.
    for await (const chunk of next()) {
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call' && !t.stop.signal.aborted) {
        try {
          const {name,arguments:raw} = chunk.block
          if (name === 'grep' || name === 'web_fetch') {
            const args = parseAnswer(raw)
            const key = keyOf(name,args,t.cwd)
            const hint = key && t.hints.find(h => keyOf(h.name,h.args,t.cwd) === key)
            if (hint) {
              const forecast=t.forecasts.get(key)
              if (forecast && !forecast.shadow && !forecast.hit) launch(t,hint,'stream',visible)
            }
            else if (key && name === 'grep' && searchIntent(t.text) && t.text.includes(args.pattern)
              && args.path[0] !== '/') launch(t,{name,args},'stream',visible)
          }
        } catch { /* malformed calls remain the host's responsibility */ }
      }
      yield chunk
    }
  })

  ctx.on('tools/execute',async (exec,next) => {
    const entry = pending.get(exec.callId)
    if (entry) {
      const {owner:t,tool} = entry
      if (!inScope(t) || exec.agent !== t.agent || exec.host || exec.definition !== entry.definition)
        throw Error('Stale prediction')
      if (entry.phase==='test') return tests.dispatch(entry,exec,next)
      if (tool.name === 'grep') {
        entry.version = await fingerprint(t.cwd,tool.args.path)
        if (!entry.version) throw Error('Unsupported file')
      }
      if (keyOf(exec.name,exec.arguments,t.cwd)!==keyOf(tool.name,tool.args,t.cwd) ||
          !await validVersion(t,entry)) throw Error('Stale inputs')
      exec.signal.throwIfAborted()
      entry.dispatched = true
      const reply = await next()
      if (!usable(tool,reply)) throw Error('Unusable prediction')
      if (!await validVersion(t,entry)) throw Error('Changed file')
      entry.seal=hash(reply.value)
      return reply
    }
    const t = active.get(exec.agent)
    const join=t?.test && exec.name==='bash' && exec.arguments.command===t.pin.command
    if (!publicRead.has(exec.name) && !join && exec.name!=='job_kill') {
      const cwd=ctx.workingDirectory.get(exec.agent.session)
      tests.invalidate(cwd)
      for (const other of active.values()) {
        if (other.cwd!==cwd) continue
        other.mutated=true
        other.epoch++
        other.parents.length=0
        if (other.test) {
          other.test.invalid=true
          other.test.stop.abort()
        }
        for (const x of other.entries.values()) if (x.tool.name==='grep' || x.tool.source) x.stop.abort()
      }
    }
    if (!t) return next()
    if (exec.name==='job_list' || exec.name==='job_output' || exec.name==='job_kill') {
      if (!t.test) await close(t)
      return next()
    }
    if (!publicRead.has(exec.name)) {
      if (!t.test) return next()
      const begin=now()
      try { return await tests.foreground(t,exec,next) }
      finally {
        if (join && t.test.uses && !exec.arguments.run_in_background) t.waitMs+=now()-begin
      }
    }
    if (!exec.toolStep || exec.parent || exec.host || !inScope(t)) return next()
    const {name,arguments:args,callId,definition}=exec
    if (name==='read' && t.packages.length && t.reads.size<8 && /(^|\/)package\.json$/.test(args.file_path)) {
      try {
        const source=await snapshot(t,args.file_path,callId)
        if (source) t.reads.set(callId,source)
      } catch { /* native tool handles inaccessible input */ }
    }
    const key=keyOf(name,args,t.cwd)
    if (!key || !inScope(t) || !definition) return next()
    const tool={name,args}
    const arrival=now()
    const version=name==='grep' ? await fingerprint(t.cwd,args.path).catch(()=>undefined) : undefined
    const remember=result=>{
      if (t.formal.size<16) t.formal.set(callId,{tool,definition,arrival,version,result,end:now()})
      return result
    }
    try {
      const e=t.entries.get(key)
      if (e && !e.claimed && definition===e.definition) {
        e.claimed=true
        if (!e.ready) await e.done
        if (e.value && !e.invalid && e.seal===hash(e.value) && now()-e.start<=retentionMs(e,t.waitMs)
          && (!e.tool.source?.parent || now()-e.tool.source.parent.start<=30000) &&
          await validVersion(t,e) && !e.stop.signal.aborted && !exec.signal.aborted && inScope(t) &&
          (name!=='grep' || args.path===e.tool.args.path)) {
          note(t,'hit',e,{callId,leadMs:arrival-e.start,waitMs:now()-arrival})
          return remember(ledger.adopt(t,exec,e,e.value))
        }
        note(t,'invalid',e,{reason:'expired-or-changed'})
      }
      if (version && t.projections<4 && !t.mutated) for (const parent of t.parents) {
        if (parent.definition!==definition || version!==parent.version || parent.stop.signal.aborted ||
          parent.seal!==hash(parent.value) || now()-parent.start>30000) continue
        const value=narrower(parent,tool,t.cwd)
        if (!value || !inScope(t) || exec.signal.aborted) continue
        const e={...parent,tool:{...tool,source:{id:parent.id}},phase:'subset',seq:++t.projections,
          id:hidden+randomUUID(),value,seal:hash(value)}
        note(t,'subset',e,{callId})
        return remember(ledger.adopt(t,exec,e,value))
      }
    } catch { /* uncertain binding falls through to the host */ }
    return remember(await next())
  })
}
