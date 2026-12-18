import { keyOf, searchIntent } from './predict.mjs'
import { hash } from './versions.mjs'

// Additional scopes must occur literally in the current instruction.
// Never reconstruct parameters, shell commands or URLs from history.
export function scopes(text,cwd) {
  if (!searchIntent(text)) return []
  const m=/^请?在 ([^\s]+) (?:和|与) ([^\s]+) 中(?:搜索|查找) ([A-Za-z_]\w{2,63})。?$/u.exec(text.trim())
  if (!m || m[1]===m[2]) return []
  const items=m.slice(1,3).map(path=>({name:'grep',args:{path,pattern:m[3]},phase:'history'}))
  return items.every(x=>!x.args.path.startsWith('/') && keyOf(x.name,x.args,cwd)) ? items : []
}

// Only a committed, successful call is positive evidence. The model estimates
// overlap, not counterfactual end-to-end latency. All costs are milliseconds.
export function estimate(r) {
  if (!r || r.n<2) return
  const p=(r.hits+1)/(r.n+2)
  return p*Math.min(r.duration,r.lead)-r.check-(1-p)*r.waste-0.5
}

export function history(mode) {
  const records=new Map()
  const id=(cwd,key)=>hash([cwd,key])
  function learn(cwd,key,outcome) {
    if (mode==='off' || !key) return
    const k=id(cwd,key)
    const r=records.get(k) ?? {n:0,hits:0,duration:0,lead:0,check:0,waste:0}
    records.delete(k)
    if (records.size>=256) records.delete(records.keys().next().value)
    const mix=(x,n)=>r[x]+(Math.min(180000,Math.max(0,outcome[x]??0))-r[x])/Math.min(8,n+1)
    if (outcome.hit) {
      r.duration=mix('duration',r.hits)
      r.lead=mix('lead',r.hits)
      r.hits++
    } else r.waste=mix('waste',r.n-r.hits)
    r.check=mix('check',r.n++)
    records.set(k,r)
  }
  function rank(t,items) {
    return items.map(tool=>{
      const key=keyOf(tool.name,tool.args,t.cwd)
      const r=records.get(id(t.cwd,key))
      const score=estimate(r)
      const extra=tool.phase==='history'
      const launch=extra ? mode==='active' && r?.hits>=2 && score>0 : items.length<=2 || !(score<=0)
      return {tool,key,score,samples:r?.n??0,launch}
    }).sort((a,b)=>(b.score??0)-(a.score??0))
  }
  return {rank,learn,extra:mode==='off'?()=>[]:scopes}
}
