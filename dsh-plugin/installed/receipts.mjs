import { performance } from 'node:perf_hooks'
import { sameInputs } from './early-test.mjs'
import { receiptSummary } from './test-policy.mjs'
import { keyOf, usable } from './predict.mjs'
import { hash, releaseDependencies, validVersion } from './versions.mjs'
import { parseAnswer } from '../packages/ooo-loop/src/parse-json.ts'

const now=()=>performance.now()
const block=()=>({kind:'block',feedback:[{type:'text',text:'The selected result changed before acceptance.'}]})

// Selection, the native post-policy, and the ordered session commit are
// distinct. Only the last stage creates positive training data or children.
export function receipts(ctx,active,pending,inScope,note,model) {
  function adopt(t,exec,entry,value,bg=false) {
    t.claims.set(exec.callId,{entry,bg,seal:hash(value)})
    return {isError:false,value,content:[]}
  }
  ctx.on('tools/post-execute',async (exec,result,next)=>{
    const decision=await next()
    const t=active.get(exec.agent)
    const hidden=pending.get(exec.callId)
    const claim=t?.claims.get(exec.callId)
    const e=hidden??claim?.entry
    if (!e || decision.kind!=='accept' || result.isError) return decision
    // A redaction on the speculative path may never be bypassed by re-rendering.
    if ('content' in decision || 'value' in decision || decision.additionalContexts?.length) {
      if (hidden) e.invalid=true
      else claim.replaced=true
      return decision
    }
    const owner=e.owner
    const seal=claim?.seal??e.seal
    if (e.invalid || hash(result.value)!==seal || exec.definition!==e.definition ||
        (e.phase==='test' ? !await sameInputs(e) : !await validVersion(owner,e)) ||
        (!inScope(owner) && !e.transferred) || e.stop.signal.aborted || e.invalid) return block()
    if (claim) {
      claim.accepted=true
      if (e.phase==='test' && !claim.bg && result.content?.length) {
        const summary=receiptSummary(result.value)
        if (summary) return {...decision,content:[...result.content,{type:'text',text:'[OOO] '+summary}]}
      }
    }
    return decision
  },{prepend:true})

  ctx.on('tools/result',(exec,result)=>{
    const t=active.get(exec.agent)
    const obs=t?.formal.get(exec.callId)
    if (obs && !result.isError && hash(obs.result?.value)===hash(result.value))
      obs.final=hash(result.content)
    const claim=t?.claims.get(exec.callId)
    if (claim && claim.accepted && !result.isError && claim.seal===hash(result.value))
      claim.content=hash(result.content)
  })

  function commit(t,data) {
    const {message,meta}=data
    const id=message?.toolCallId
    const claim=t.claims.get(id)
    const obs=t.formal.get(id)
    t.formal.delete(id)
    const ok=message?.isError===false && inScope(t)
    if (claim) {
      t.claims.delete(id)
      const {entry:e}=claim
      const accepted=ok && !e.invalid && !e.stop.signal.aborted && claim.accepted &&
        !claim.replaced && claim.content===hash(message.content)
      if (claim.bg) e.release(accepted)
      if (accepted) e.committed=true
      note(t,accepted?(claim.bg?'job-commit':'commit'):'reject',e,{callId:id})
      if (!accepted) return
    }
    if (!obs || !ok || !obs.result || obs.final!==hash(message.content) || !usable(obs.tool,obs.result) || meta?.truncated || meta?.incomplete) return
    const {tool,result,arrival,end,version,definition}=obs
    const key=keyOf(tool.name,tool.args,t.cwd)
    const pred=t.forecasts.get(key)
    const hit=claim?.entry
    if (pred && !pred.hit) {
      pred.hit=true
      const duration=hit ? hit.ready-hit.start : end-arrival
      const lead=Math.max(0,arrival-pred.start)
      const check=hit ? Math.max(0,end-Math.max(arrival,hit.ready)) : 0
      model.learn(t.cwd,key,{duration,lead,check,hit:true})
      if (pred.shadow) note(t,'observed',pred,{leadMs:lead,overlapMs:Math.min(lead,duration)})
    }
    const entry=hit??{tool,value:result.value,start:arrival,version,epoch:t.epoch,
      stop:new AbortController(),definition,owner:t,ready:end}
    if (tool.name==='grep' && version && meta?.truncated===false && meta.total===result.value.matches.length &&
      result.value.matches.every(m=>message.content?.some(x=>x.type==='text' && x.text.includes('Line '+m.lineNumber+': '+m.line))) &&
      t.parents.length<4 && !t.mutated) t.parents.push({...entry,tool,version,id,value:result.value,seal:hash(result.value)})
    if (tool.name==='web_fetch' && t.follow && !meta?.truncated && !t.mutated &&
      message.content?.some(x=>x.type==='text' && x.text.includes(result.value.body.content))) {
      for (const h of releaseDependencies(t.packages,entry,parseAnswer)) {
        if (t.hints.length<4) t.hints.push({...h,phase:'release',source:{id,parent:entry,digest:hash(entry.value)}})
      }
    }
  }

  function finish(t) {
    for (const [id,{entry,bg}] of t.claims) {
      if (bg) entry.release(false)
      note(t,'reject',entry,{callId:id,reason:'no-commit'})
    }
    for (const [key,p] of t.forecasts) if (!p.hit) {
      const e=t.entries.get(key)
      const waste=e ? (e.ready??now())-e.start : 0
      model.learn(t.cwd,key,{hit:false,waste})
      if (p.shadow) note(t,'unobserved',p,{reason:t.mutated?'invalidated':'unused'})
    }
    t.formal.clear()
    t.parents.length=0
    t.claims.clear()
  }
  return {adopt,commit,finish}
}
