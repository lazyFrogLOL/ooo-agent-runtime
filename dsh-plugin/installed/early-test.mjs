import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { digestInputs, exactTest, completeReceipt, receiptSummary } from './test-policy.mjs'

const now = () => performance.now()
const reads = new Set(['read','grep','glob','read_image','web_fetch'])
const sameInputs = async e => {
  try { return e.pin.sha256===await digestInputs(e.pin.cwd,e.pin.inputs) }
  catch { return false }
}

export function earlyTests(ctx,pending,inScope,note) {
  const running = new Map()
  const published = new WeakMap()

  // Host output remains authoritative. Add a compact, numeric receipt only
  // to an accepted, model-requested result, never to a hidden invocation.
  ctx.on('tools/post-execute', async (exec,result,next) => {
    const decision=await next()
    const value=published.get(exec)
    if (!value || decision.kind!=='accept' || 'content' in decision || 'value' in decision ||
        result.isError || !result.content?.length || result.value?.exitCode!==value.exitCode) return decision
    const summary=receiptSummary(result.value)
    if (!summary) return decision
    return {...decision,content:[...result.content,{type:'text',text:'[OOO] '+summary}]}
  })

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
      stop:new AbortController(),definition,uses:0}
    t.test=e
    pending.set(id,e)
    running.set(t.cwd,e)
    note(t,'start',e)
    // Foreground Bash is already a tracked, cancellable native job. No
    // detached process, custom shell, environment override or wrapper job.
    const signal=AbortSignal.any([t.stop.signal,e.stop.signal,AbortSignal.timeout(timeoutMs-250)])
    e.done=Promise.resolve().then(async () => {
      const batch=await ctx.tools.execute({agent:t.agent,signal,maxParallelToolCalls:1,
        calls:[{type:'tool-call',id,name:'bash',arguments:JSON.stringify(args)}]})
      const row=batch.results[0]
      const result=row?.result
      if (signal.aborted || !inScope(t) || !e.dispatched || batch.results.length!==1 ||
          batch.additionalContexts?.length || batch.concluded || row?.callId!==id ||
          result?.isError!==false || result.additionalContexts?.length || result.concludesTurn ||
          !completeReceipt(result.value,t.cwd) || !await sameInputs(e) || signal.aborted) throw Error('No stable test receipt')
      e.ready=now()
      e.value=result.value
      note(t,'ready',e,{ms:e.ready-e.start})
    }).catch(() => note(t,signal.aborted?'cancel':'miss',e)).finally(() => {
      pending.delete(id)
      if (running.get(t.cwd)===e) running.delete(t.cwd)
    })
  }

  async function dispatch(e,exec,next) {
    if (exec.name!=='bash' || exec.parent || exec.toolStep || !exactTest(exec.arguments,e.pin) ||
        exec.arguments.timeoutMs!==e.pin.timeoutMs || !await sameInputs(e) ||
        !inScope(e.owner) || e.invalid || exec.signal.aborted) throw Error('Test authorization changed')
    e.dispatched=true
    const result=await next()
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
      await e.done
      exec.signal.throwIfAborted()
      // Only a refusal BEFORE dispatch is safe to retry automatically.
      if (!e.dispatched) return next()
      if (!exec.toolStep || exec.host || exec.parent || e.definition!==exec.definition ||
          !exactTest(exec.arguments,e.pin) || !e.value || (e.uses && e.value.exitCode!==0) || e.invalid || !inScope(t) ||
          !await sameInputs(e) || !inScope(t) || e.invalid || exec.signal.aborted)
        throw Error('The test already started. No matching verified receipt. It was not run again.')
      note(t,e.uses++?'reuse':'hit',e,{callId:exec.callId,leadMs:arrived-e.start,waitMs:now()-arrived})
      published.set(exec,e.value)
      return {isError:false,value:e.value,content:[]}
    } finally { exec.signal.removeEventListener('abort',abort) }
  }
  return {start,dispatch,foreground}
}
