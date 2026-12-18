import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { startJob } from './job.mjs'
import { predict, searchIntent, namedPackages, fromManifest, keyOf, fingerprint, usable } from './predict.mjs'
import { parseAnswer } from '../packages/ooo-loop/src/parse-json.ts'

const hidden = 'ooo-prefetch-'
const publicRead = new Set(['read','read_image','grep','glob','web_fetch','job_list','job_output'])
const current = m => m?.role === 'user' && m.source?.kind === 'user'
const now = () => performance.now()

// Each turn is a separate owner, even when a session is resumed with the
// same name. Only approved tool invocations can consume a speculative value.
export function attachPrefetch(ctx,isLoop,network = true) {
  const active = new Map()
  const requests = new WeakMap()
  const pending = new Map()
  const inScope = t => !t.stop.signal.aborted && ctx.workingDirectory.get(t.agent.session) === t.cwd
  function note(t,event,entry,fields = {}) {
    // No URLs, file names, prompts, tool outputs or model replies in diagnostics.
    try {
      ctx.emit('ooo/prefetch',{session:t.agent.id,turn:t.turn,event,seq:entry.seq,specId:entry.id,
        tool:entry.tool.name,phase:entry.phase,...fields})
    } catch { /* telemetry cannot affect a foreground result */ }
  }
  function close(t) {
    if (!t) return
    if (t.closing) return t.closing
    active.delete(t.agent)
    requests.delete(t.signal)
    t.signal.removeEventListener('abort',t.cancel)
    t.stop.abort()
    t.closing = Promise.allSettled([...t.entries.values()].map(e => e.done)).then(() => {
      for (const e of t.entries.values()) {
        if (!e.used) note(t,'discard',e)
        e.value = undefined
      }
      t.entries.clear()
    })
    return t.closing
  }
  ctx.effect(() => async () => {
    await Promise.allSettled([...active.values()].map(close))
  })
  ctx.on('session/event',(session,e) => {
    if (!['turn/end','tool/result'].includes(e.type)) return
    for (const t of active.values()) {
      if (t.agent.session !== session || t.turn !== e.data.turn) continue
      if (e.type === 'turn/end') void close(t)
      else if (t.reads.delete(e.data.message?.toolCallId)) {
        try {
          for (const hint of fromManifest(t.packages,e.data,parseAnswer)) {
            if (t.hints.length < 4) t.hints.push({...hint,phase:'manifest'})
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
    if (prior && (prior.signal !== signal || messages.length)) await close(prior)
    if (e.step !== 1 || messages.length !== 1 || signal.aborted || result.kind !== 'enter'
      || agent.session.header.origin === 'subagent') return result
    const m = messages[0]
    if (!current(m) || m.content.length !== 1 || m.content[0].type !== 'text') return result
    const text = m.content[0].text
    const hints = predict(text).filter(h => network || h.name !== 'web_fetch')
    const packages = network ? namedPackages(text) : []
    if (!hints.length && !packages.length && !searchIntent(text)) return result
    const t = {agent,turn,signal,hints,packages,reads:new Set(),text,id:m.id,entries:new Map(),stop:new AbortController(),
      cwd:ctx.workingDirectory.get(agent.session),running:0}
    t.cancel = () => { void close(t) }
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
    if ((t.mutated && tool.name === 'grep') || !inScope(t) || t.running >= 2 || t.entries.size >= 4 || !visible.has(tool.name)) return
    const key = keyOf(tool.name,tool.args,t.cwd)
    if (!key || t.entries.has(key)) return
    const definition = ctx.tools.get(tool.name,t.agent)
    if (definition?.isConcurrencySafe?.(tool.args) !== true) return
    const id = hidden+randomUUID()
    const entry = {owner:t,tool,phase,definition,seq:t.entries.size+1,start:now(),id,stop:new AbortController()}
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
        || row?.callId !== id || !entry.dispatched || !usable(tool,row.result)) throw Error('No usable receipt')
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
      for (const hint of t.hints) launch(t,hint,hint.phase ?? 'prompt',visible)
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
            if (hint) launch(t,hint,'stream',visible)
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
      if (tool.name === 'grep') {
        entry.version = await fingerprint(t.cwd,tool.args.path)
        if (!entry.version) throw Error('Unsupported file')
      }
      exec.signal.throwIfAborted()
      entry.dispatched = true
      const reply = await next()
      if (!usable(tool,reply)) throw Error('Unusable prediction')
      if (entry.version && entry.version !== await fingerprint(t.cwd,tool.args.path)) throw Error('Changed file')
      return reply
    }
    const t = active.get(exec.agent)
    if (!t) return next()
    if (exec.name === 'job_list' || exec.name === 'job_output') {
      await close(t)
      return next()
    }
    if (!publicRead.has(exec.name)) {
      // A shell or another effectful call can change local files. Invalidate
      // even on unsuccessful execution, but keep immutable release evidence.
      t.mutated = true
      const local = [...t.entries.values()].filter(e => e.tool.name === 'grep')
      for (const e of local) e.stop.abort()
      await Promise.allSettled(local.map(e => e.done))
      return next()
    }
    if (!exec.toolStep || exec.parent || exec.host) return next()
    if (exec.name === 'read' && t.packages.length && t.reads.size < 8 &&
      /(^|\/)package\.json$/.test(exec.arguments?.file_path)) t.reads.add(exec.callId)
    try {
      const e = t.entries.get(keyOf(exec.name,exec.arguments,t.cwd))
      if (!e || e.claimed || exec.definition !== e.definition || !inScope(t)) return next()
      e.claimed = true
      const arrived = now()
      if (!e.ready) await e.done
      if (e.value && !e.stop.signal.aborted && inScope(t) && !exec.signal.aborted && now()-e.start <= 30000
        && (!e.version || e.version === await fingerprint(t.cwd,e.tool.args.path)) && !e.stop.signal.aborted && inScope(t)) {
        e.used = true
        note(t,'hit',e,{callId:exec.callId,leadMs:arrived-e.start,waitMs:now()-arrived})
        // Harness validates the value and renders it afresh for this call;
        // foreground policy, ordered commit and post-processing still run.
        return {isError:false,value:e.value,content:[]}
      }
    } catch { /* any uncertain binding falls back to a fresh native call */ }
    return next()
  })
}
