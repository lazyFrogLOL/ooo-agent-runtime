import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { hash } from './versions.mjs'
import { digestInputs, exactTest, completeReceipt, receiptSummary } from './test-policy.mjs'

const now = () => performance.now()
const reads = new Set(['read','grep','glob','read_image','web_fetch'])
export const sameInputs = async e => {
  try { return e.pin.sha256===await digestInputs(e.pin.cwd,e.pin.inputs) }
  catch { return false }
}

export function earlyTests(ctx,pending,inScope,note,adopt) {
  const running = new Map()
  const transfers=new Set()
  const valid=e=>!e.invalid && !e.stop.signal.aborted && (inScope(e.owner) ||
    (e.transferred && ctx.workingDirectory.get(e.owner.agent.session)===e.pin.cwd))

  // A foreground Bash job removes itself at completion. Its id cannot safely
  // be given to a background caller. A native result job tracks the same
  // process, with its own cancellation hook and no second shell invocation.
  function bridge(t,e,exec) {
    const gate=Promise.withResolvers()
    e.release=accepted=>{
      if (accepted) e.transferred=true
      else e.stop.abort()
      gate.resolve(accepted)
    }
    const jobId=ctx.jobs.start({
      kind:'ooo',owner:t.agent.id,label:'Requested test',
      toolCall:{callId:exec.callId,rootCallId:exec.rootCallId??exec.callId},
      run(handle) {
        const done=Promise.all([gate.promise,e.done]).then(async ([allowed])=>{
          if (!allowed || e.stop.signal.aborted) return {status:'killed'}
          if (!e.value || e.seal!==hash(e.value) || !await sameInputs(e) || !valid(e)) {
            note(t,'reject',e,{reason:'unstable-job'})
            return {status:'failed',detail:'unverified test output'}
          }
          const v=e.value
          handle.append(v.stdout.text,{channel:'stdout'})
          handle.append(v.stderr.text,{channel:'stderr'})
          const summary=receiptSummary(v)
          if (summary) handle.append('\n[OOO] '+summary+'\n')
          note(t,'delivered',e,{callId:exec.callId})
          return {status:'completed',detail:'exit code: '+v.exitCode,exitCode:v.exitCode}
        }).catch(()=>({status:'failed'})).finally(()=>transfers.delete(e))
        e.delivery=done
        return {done,cancel:()=>e.release(false)}
      },
    })
    transfers.add(e)
    return {kind:'background',jobId,cwd:t.cwd}
  }

  function close(e) {
    if (!e || e.transferred) return
    e.stop.abort()
    e.release?.(false)
  }

  async function dispose() {
    for (const e of transfers) e.release(false)
    await Promise.allSettled([...transfers].map(e=>e.delivery))
  }

  function invalidate(cwd) {
    for (const e of transfers) if (e.pin.cwd===cwd) {
      e.invalid=true
      e.stop.abort()
    }
  }

  async function stopPromoted(v,owner) {
    if (!v?.jobId || !['promoted','background'].includes(v.kind)) return
    const waiting=ctx.jobs.wait(v.jobId,10000,owner)
    ctx.jobs.kill(v.jobId,owner,'early test deadline')
    const settled=await waiting
    if (!['running','stopping'].includes(settled.status)) ctx.jobs.remove(v.jobId,owner)
  }

  function start(t,visible) {
    if (!t.pin || t.test || t.mutated || !visible.has('bash') || !inScope(t) || running.has(t.cwd)) return
    const definition=ctx.tools.get('bash',t.agent)
    if (!definition) return
    const {command,timeoutMs}=t.pin
    const id='ooo-test-'+randomUUID()
    const args={command,timeoutMs,description:'Run the requested test once'}
    const e={owner:t,pin:t.pin,id,seq:0,tool:{name:'bash',args},phase:'test',start:now(),
      stop:new AbortController(),definition,uses:0,started:Promise.withResolvers()}
    t.test=e
    pending.set(id,e)
    running.set(t.cwd,e)
    note(t,'start',e)
    // Foreground Bash is already a tracked, cancellable native job. No
    // detached process, custom shell, or environment override.
    const signal=AbortSignal.any([e.stop.signal,AbortSignal.timeout(timeoutMs-250)])
    e.done=Promise.resolve().then(async () => {
      const batch=await ctx.tools.execute({agent:t.agent,signal,maxParallelToolCalls:1,
        calls:[{type:'tool-call',id,name:'bash',arguments:JSON.stringify(args)}]})
      const row=batch.results[0]
      const result=row?.result
      if (signal.aborted || !valid(e) || !e.dispatched || batch.results.length!==1 ||
          batch.additionalContexts?.length || batch.concluded || row?.callId!==id ||
          result?.isError!==false || result.additionalContexts?.length || result.concludesTurn ||
          e.seal!==hash(result.value) || !completeReceipt(result.value,t.cwd) || !await sameInputs(e) || signal.aborted) throw Error('No stable test receipt')
      e.ready=now()
      e.value=result.value
      note(t,'ready',e,{ms:e.ready-e.start})
    }).catch(() => note(t,signal.aborted?'cancel':'miss',e)).finally(() => {
      e.started.resolve(false)
      pending.delete(id)
      if (running.get(t.cwd)===e) running.delete(t.cwd)
    })
  }

  async function dispatch(e,exec,next) {
    if (exec.name!=='bash' || exec.parent || exec.toolStep || !exactTest(exec.arguments,e.pin) ||
        exec.arguments.timeoutMs!==e.pin.timeoutMs || !await sameInputs(e) ||
        !inScope(e.owner) || e.invalid || exec.signal.aborted) throw Error('Test authorization changed')
    e.dispatched=true
    e.started.resolve(true)
    const result=await next()
    e.seal=hash(result.value)
    await stopPromoted(result.value,e.owner.agent.id)
    return result
  }

  async function foreground(t,exec,next) {
    const e=t.test
    if (!e) return next()
    const match=exec.name==='bash' && exec.arguments.command===e.pin.command
    if (!match) {
      // A wrapper is a different command. Do not fabricate its output.
      if (exec.name==='bash' && exec.arguments.command.includes(e.pin.command)) {
        await e.done
        if (e.dispatched) throw Error('The requested test already started. Use the original foreground command without wrappers.')
        return next()
      }
      if (!reads.has(exec.name)) {
        e.invalid=true
        if (!e.dispatched) e.stop.abort()
        await e.done
      }
      return next()
    }
    const arrived=now()
    const abort=() => e.stop.abort()
    exec.signal.addEventListener('abort',abort,{once:true})
    try {
      if (exec.signal.aborted) abort()
      const bg=exec.arguments.run_in_background===true
      if (bg && e.pin.allowBackground===true && !/前台/.test(t.text) &&
          exec.toolStep && !exec.host && !exec.parent && exec.definition===e.definition &&
          exactTest({...exec.arguments,run_in_background:false},e.pin) && await e.started.promise &&
          await sameInputs(e) && valid(e) && !exec.signal.aborted && !e.uses) {
        const value=bridge(t,e,exec)
        e.uses++
        note(t,'handoff',e,{callId:exec.callId,leadMs:arrived-e.start,waitMs:now()-arrived})
        return adopt(t,exec,e,value,true)
      }
      await e.done
      exec.signal.throwIfAborted()
      // Only a refusal BEFORE dispatch is safe to retry automatically.
      if (!e.dispatched) return next()
      if (!exec.toolStep || exec.host || exec.parent || e.definition!==exec.definition ||
          !exactTest(exec.arguments,e.pin) || !e.value || hash(e.value)!==e.seal || (e.uses && e.value.exitCode!==0) || e.invalid || !inScope(t) ||
          !await sameInputs(e) || !inScope(t) || e.invalid || exec.signal.aborted)
        throw Error('The test already started. No matching verified receipt. It was not run again.')
      note(t,e.uses++?'reuse':'hit',e,{callId:exec.callId,leadMs:arrived-e.start,waitMs:now()-arrived})
      return adopt(t,exec,e,e.value)
    } finally { exec.signal.removeEventListener('abort',abort) }
  }
  return {start,dispatch,foreground,close,dispose,invalidate}
}
