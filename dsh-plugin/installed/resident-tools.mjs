import { randomUUID } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import { resolve } from 'node:path'
import { startJob } from './job.mjs'
import { local, parseJSON, requireThat, select } from './resident-plan.mjs'

const incomplete = '工具回执不完整或来源不匹配'
const clipped = text => /(?:line truncated to |… \[truncated|… \(truncated)/i.test(text)

export function decode({name,args}, result, cwd) {
  requireThat(result?.isError === false && !result.additionalContexts?.length && !result.concludesTurn,
    '工具未成功，或要求由原生会话继续处理')
  const {value:v, meta:m} = result
  requireThat(v && !m?.truncated && !v.truncated && !v.incomplete && !m?.incomplete
    && Buffer.byteLength(JSON.stringify(v)) <= 65536, incomplete)
  switch (name) {
    case 'read': {
      requireThat(v.path === resolve(cwd,args.file_path) && v.offset === 1 && Array.isArray(v.lines)
        && v.lines.length === v.totalLines && v.lines.every((l,i) => l.number === i+1
        && typeof l.text === 'string' && !clipped(l.text)), incomplete)
      const lines = v.lines.map(l => l.text)
      return /\.json$/i.test(args.file_path) ? parseJSON(lines.join('\n')) : {lines,count:lines.length}
    }
    case 'glob':
      requireThat(v.root === '.' && Array.isArray(v.paths) && m?.truncated === false
        && m.total === v.paths.length && new Set(v.paths).size === m.total
        && v.paths.every(p => local(p)), incomplete)
      return { paths:v.paths, count:m.total }
    case 'grep':
      requireThat(Array.isArray(v.matches) && m?.truncated === false && m.total === v.matches.length
        && v.matches.every(x => x.path === args.path && Number.isSafeInteger(x.lineNumber)
        && x.lineNumber > 0 && typeof x.line === 'string' && !clipped(x.line)), incomplete)
      return { matches:v.matches, count:m.total }
    case 'web_fetch': {
      requireThat(v.url === args.url && v.statusCode === 200 && v.truncated === false
        && v.body?.kind === 'text' && typeof v.body.content === 'string', incomplete)
      if (args.url.startsWith('https://registry.npmjs.org/')) {
        const data = parseJSON(v.body.content)
        requireThat(data?.name === args.url.split('/').at(-2) && data.version === args.url.split('/').at(-1), incomplete)
        return data
      }
      if (/\.json$/i.test(args.url)) return parseJSON(v.body.content)
      const lines = v.body.content.split(/\r?\n/)
      return {lines,count:lines.length}
    }
    default: throw Error('Unsupported tool')
  }
}

export function nativeReader(ctx, agent, request) {
  const cwd = ctx.workingDirectory.get(agent.session)
  const available = new Set(request.tools?.map(t => t.name))
  return async (tool,signal) => {
    signal.throwIfAborted()
    const {name,args} = tool
    const definition = ctx.tools.get(name,agent)
    requireThat(available.has(name) && definition?.isConcurrencySafe?.(args) === true,
      '当前会话不允许并发调用该工具')
    const file = args.file_path ?? args.path ?? (args.pattern?.includes('/') ? args.pattern.slice(0,args.pattern.lastIndexOf('/')) : null)
    // The host reads content. Resolve only the path, rejecting symlink aliases.
    if (file) {
      const full = resolve(cwd,file)
      requireThat(await realpath(full) === full, '路径包含符号链接')
    }
    requireThat(ctx.tools.get(name,agent) === definition, '工具定义已改变')
    const id = 'ooo-'+randomUUID()
    const same = () => requireThat(ctx.workingDirectory.get(agent.session) === cwd, '工作目录已改变')
    same()
    signal.throwIfAborted()
    const batch = await ctx.tools.execute({
      agent, signal, maxParallelToolCalls:1,
      calls:[{type:'tool-call',id,name,arguments:JSON.stringify(args)}],
    })
    signal.throwIfAborted()
    same()
    requireThat(!batch.concluded && !batch.additionalContexts?.length && batch.results.length === 1
      && batch.results[0].callId === id, incomplete)
    return decode(tool,batch.results[0].result,cwd)
  }
}

// One turn owns all receipts. Only a completion marker enters the Jobs registry.
export async function collect(plan, read, jobs, owner, signal) {
  const abort = new AbortController()
  const work = AbortSignal.any([signal,abort.signal])
  const pending = []
  const rows = new Map()
  async function take(label,tool,s) {
    try {
      const row = await read(tool,s)
      s.throwIfAborted()
      rows.set(label,row)
      return row
    } catch (error) {
      abort.abort(error)
      throw error
    }
  }
  try {
    for (const [i,tool] of plan.independent.entries()) {
      const label = '另查'+(i+1)
      const {result} = startJob(jobs,owner,label,work,60000,async s => {
        await take(label,tool,s)
        return 'ok'
      })
      pending.push(result)
      result.catch(error => abort.abort(error))
    }
    let row = await take('起点',plan.first,work)
    for (const [i,step] of plan.steps.entries()) {
      work.throwIfAborted()
      row = await take('第'+(i+1)+'层',select(row,step),work)
    }
    await Promise.all(pending)
    work.throwIfAborted()
    requireThat(rows.size === 1 + plan.steps.length + pending.length, incomplete)
    return rows
  } catch (error) {
    abort.abort(error)
    await Promise.allSettled(pending)
    throw work.reason
  }
}
