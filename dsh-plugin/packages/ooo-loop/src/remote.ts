import { request } from 'node:https'
import { lookup } from 'node:dns'
import type { IncomingMessage } from 'node:http'
import ipaddr from 'ipaddr.js'
import { z } from 'zod'
import type { Source } from './source-config.ts'

export function publicAddress(address: string, proxy: boolean) {
  const ip = ipaddr.parse(address)
  return ip.range() === 'unicast' || (proxy && /^198\.1[89]\./.test(address))
}

const limit = 512 * 1024
type Reply = { body: string; session?: string }
type Send = (url: URL, rpc?: { body: string; headers: Record<string, string>; id?: number }) => Promise<Reply>

/** A streamable HTTP response can stay open after the matching RPC reply.
 * Ignore notifications. Never accept server-initiated requests or callbacks. */
export function eventReply(event: string, id: number) {
  const data = event.split(/\r?\n/).filter(s => s.startsWith('data:'))
    .map(s => s.slice(5).trimStart()).join('\n')
  if (!data) return
  const obj = JSON.parse(data) as { id?: unknown; method?: unknown }
  if (obj.id === id && !obj.method) return data
}

async function readBody(res: IncomingMessage, id?: number) {
  const type = res.headers['content-type'] ?? ''
  const streaming = /^text\/event-stream\b/i.test(type)
  if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error('source HTTP ' + String(res.statusCode))
  }
  if (res.statusCode === 202 || res.statusCode === 204) return ''
  if (!/^(?:text\/|application\/(?:[^;]+\+)?(?:json|xml)\b)/i.test(type)) throw new Error('unsupported source type')
  let bytes = 0
  let buf = ''
  res.setEncoding('utf8')
  for await (const chunk of res) {
    bytes += Buffer.byteLength(chunk as string)
    if (bytes > limit) throw new Error('source exceeds 512 KiB')
    buf += chunk as string
    if (!streaming || id === undefined) continue
    const events = buf.split(/\r?\n\r?\n/)
    buf = events.pop() ?? ''
    for (const event of events) {
      const matched = eventReply(event, id)
      if (matched) return matched
    }
  }
  if (streaming && id !== undefined) return eventReply(buf, id) ?? ''
  return buf
}

function transport(signal: AbortSignal, proxy: boolean): Send {
  return (url, rpc) => new Promise((resolve, reject) => {
    signal.throwIfAborted()
    // Validate the very address used by the connection. Keep normal TLS/SNI,
    // never follow redirects, send cookies, or reuse a different agent/socket.
    const req = request(url, {
      signal, agent: false, method: rpc ? 'POST' : 'GET', ...{ autoSelectFamily: false },
      headers: { 'User-Agent': 'ooo-dsh/0.1', 'Accept-Encoding': 'identity', ...rpc?.headers },
      lookup(name, _options, done) {
        lookup(name, { all: true, order: 'ipv4first' }, (error, addresses) => {
          if (error) {
            done(error, '', 4)
            return
          }
          const selected = addresses.find(row => publicAddress(row.address, proxy))
          if (!selected) {
            done(new Error('source DNS is not public'), '', 4)
            return
          }
          done(null, selected.address, selected.family)
        })
      },
    }, (res) => {
      const session = res.headers['mcp-session-id']
      readBody(res, rpc?.id).then((body) => {
        resolve({ body, ...typeof session === 'string' ? { session } : {} })
      }, reject).finally(() => res.destroy())
    })
    req.on('error', reject)
    req.end(rpc?.body)
  })
}

const rpcResult = z.object({ jsonrpc: z.literal('2.0'), id: z.number(), result: z.record(z.string(), z.unknown()) })
const listing = z.object({ tools: z.array(z.object({
  name: z.string(), annotations: z.object({
    readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional(),
  }).optional(),
})) })
const content = z.object({ isError: z.boolean().optional(), content: z.array(z.object({
  type: z.string(), text: z.string().optional(),
})) })

export async function queryMcp(source: Extract<Source, { kind: 'mcp' }>, send: Send) {
  const url = new URL(source.url)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
  }
  async function call(id: number, method: string, params: object) {
    const reply = await send(url, { id, headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) })
    if (id === 1 && reply.session) headers['MCP-Session-Id'] = reply.session
    const msg = rpcResult.safeParse(JSON.parse(reply.body))
    if (!msg.success || msg.data.id !== id) throw new Error('MCP failed at ' + method)
    return msg.data.result
  }
  const init = await call(1, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'ooo-dsh', version: '0.1' },
  })
  const version = z.enum(['2025-11-25', '2025-06-18', '2025-03-26']).parse(init['protocolVersion'])
  headers['MCP-Protocol-Version'] = version
  await send(url, { headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) })
  const tools = listing.parse(await call(2, 'tools/list', {})).tools.filter(t => t.name === source.tool)
  const meta = tools[0]?.annotations
  if (tools.length !== 1 || !meta?.readOnlyHint || meta.destructiveHint) {
    throw new Error('MCP tool is missing or not explicitly read-only')
  }
  const result = content.parse(await call(3, 'tools/call', { name: source.tool, arguments: source.arguments }))
  if (result.isError) throw new Error('MCP tool returned an error')
  return result.content.filter(item => item.type === 'text').map(item => item.text).join('\n')
}

export async function remoteSource(source: Exclude<Source, { kind: 'test' }>, signal: AbortSignal, proxy: boolean) {
  const send = transport(signal, proxy)
  if (source.kind === 'mcp') return queryMcp(source, send)
  if (source.kind === 'github') {
    const url = new URL('https://api.github.com/repos/' + source.repo + (source.issue ? '/issues/' + String(source.issue) : ''))
    const { body } = await send(url)
    const obj = JSON.parse(body) as Record<string, unknown>
    const keys = source.issue ? ['number', 'title', 'state', 'html_url', 'created_at', 'body']
      : ['full_name', 'description', 'html_url', 'language', 'archived', 'default_branch', 'license', 'stargazers_count', 'pushed_at']
    return JSON.stringify(obj, [...keys, 'spdx_id', 'name'])
  }
  const { body } = await send(new URL(source.url))
  const clean = body.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
  const title = /<title\b[^>]*>([^<>]{1,200})<\/title\s*>/i.exec(clean)?.[1]?.replace(/\s+/g, ' ').trim()
  const text = clean.replace(/<[^>]{1,2048}>/g, ' ').replace(/\s+/g, ' ').trim()
  return title ? 'HTML title: ' + title + '\n' + text : text
}
