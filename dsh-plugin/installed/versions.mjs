import { createHash } from 'node:crypto'
import { resolve, relative } from 'node:path'
import { readFile } from 'node:fs/promises'
import { fingerprint, searchFile, usable, pinned } from './predict.mjs'

export const hash = v => createHash('sha256').update(JSON.stringify(v) ?? '').digest('hex')

// The read passed host approval. Keep a digest, not another copy of the file.
export async function snapshot(t,path,id) {
  const file=resolve(t.cwd,path)
  if (!searchFile(relative(t.cwd,file)) || t.mutated) return
  const version=await fingerprint(t.cwd,file)
  if (!version) return
  const body=(await readFile(file,'utf8')).replaceAll('\r\n','\n').replace(/\n$/,'')
  if (body.includes('\uFFFD') || version!==await fingerprint(t.cwd,file)) return
  return {path:file,version,id,digest:hash(body),epoch:t.epoch}
}

export function matchesRead(t,source,meta) {
  return !!source && !t.mutated && source.epoch===t.epoch && meta?.path===source.path &&
    Array.isArray(meta.lines) && hash(meta.lines.map(l=>l.text).join('\n').replace(/\n$/,''))===source.digest
}

export async function validVersion(t,e) {
  const source=e.tool.source
  if (!source && !e.version) return true
  if (t.mutated || e.epoch!==t.epoch) return false
  if (source?.path && (source.epoch!==t.epoch || (await snapshot(t,source.path,source.id))?.digest!==source.digest ||
    await fingerprint(t.cwd,source.path)!==source.version)) return false
  if (source?.parent && (source.digest!==hash(source.parent.value) ||
    source.parent.stop.signal.aborted || !await validVersion(t,source.parent))) return false
  return (!e.version || await fingerprint(t.cwd,e.tool.args.path)===e.version) && !t.mutated
}

// Parse the entire versioned document once. Project exact own fields only.
// One hop from a user-named package, no ranges, aliases or document URLs.
export function releaseDependencies(names,parent,parse) {
  const {tool,value}=parent
  if (tool.name!=='web_fetch' || !tool.args.url.startsWith('https://registry.npmjs.org/') ||
    !names.length || !usable(tool,{isError:false,value}) || tool.source?.parent) return []
  const doc=parse(value.body.content)
  if (tool.args.url!=='https://registry.npmjs.org/'+doc?.name+'/'+doc?.version ||
    !/^\d+\.\d+\.\d+$/.test(doc.version) || !doc.dependencies || typeof doc.dependencies!=='object') return []
  return names.flatMap(name=>{
    const version=Object.hasOwn(doc.dependencies,name) && doc.dependencies[name]
    if (name===doc.name || typeof version!=='string' || !/^\d+\.\d+\.\d+$/.test(version)) return []
    const url='https://registry.npmjs.org/'+name+'/'+version
    return pinned(url) ? [{name:'web_fetch',args:{url}}] : []
  })
}

// Plain identifier substrings entail the shorter literal. Native grep
// reports whole lines, not captures. Both calls target the same file.
export function narrower(parent,tool,cwd) {
  const a=parent.tool.args,b=tool.args
  if (tool.name!=='grep' || parent.tool.name!=='grep' || !parent.version ||
      resolve(cwd,a.path)!==resolve(cwd,b.path) || a.pattern===b.pattern || !b.pattern.includes(a.pattern) ||
      !usable(parent.tool,{isError:false,value:parent.value})) return
  const {matches}=parent.value
  if (matches.some(m=>!Number.isSafeInteger(m.lineNumber) || m.lineNumber<1 || !m.line.includes(a.pattern)
    || m.line.includes('\uFFFD') || m.line.includes('\0') || m.line.includes('\n'))) return
  return {matches:matches.filter(m=>m.line.includes(b.pattern)).map(m=>({...m,path:b.path}))}
}
