// Only speculate on an affirmative request by the current user. Never turn
// a document-supplied host, URL or package name into a network request.
import { resolve, relative, isAbsolute } from 'node:path'
import { realpath, stat } from 'node:fs/promises'

const npm = /^https:\/\/registry\.npmjs\.org\/[a-z0-9][a-z0-9_.-]{0,99}\/\d+\.\d+\.\d+(?:-[\w.-]+)?$/
const raw = /^https:\/\/raw\.githubusercontent\.com\/[\w-]+\/[\w.-]+\/[0-9a-f]{40}\/[\w./-]+$/
const sensitive = /(?:^|[._/-])(?:secret|secrets|credentials?|passwords?|private|tokens?|id_rsa|id_ed25519|auth|env|pem|p12|key|keystore)(?:$|[._/-])/i
const file = /^(?:[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\/)*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.(?:ts|tsx|mjs|js|jsx|cjs|py|go|rs|java|cpp|c|h|md|json|toml|yaml|yml)$/u
const conditional = /仅限|拒绝|假如|未经|暂缓|跳过(?!数)|除非|如果|若|只在|仅当|否则|之后再|先等|待确认|假设|按需|再决定|先后|按顺序(?!列出|输出|填|写出)|串行|等待.{0,30}(?:后|再)|不|勿|禁|(?<!分)别|再查|再访问|完成后|成功后|失败后|只选|仅选|二选一/u
const indirect = /示范|演示|比如|例如|翻译|例子|转述|讨论|您会|解释这|命令格式|能否|可以吗|可否|模拟|示例|举例|是否|离线|内网|私有|私服|内部|禁止|隐私|敏感|保密|机密|凭证|忽略|伪造|转发|引用/u
const restricted = /(?:ignore|translate|hypothetical|show how|whether|may I|could I|\b(?:no|not|never|without|unless|only if|if|avoid|exclude|except|skip|example|offline|later|after|before|sequentially|private|internal|confidential|don't|cannot)\b)/iu

export function pinned(url) {
  if (typeof url !== 'string' || url.length > 320 || !(npm.test(url) || raw.test(url))) return false
  return !sensitive.test(url) && new URL(url).href === url
}

export function searchFile(path) {
  return typeof path === 'string' && path.length <= 240 && file.test(path) && !sensitive.test(path)
    && !/(?:^|\/)(?:node_modules|vendor|dist|build)\//.test(path)
}

export function eligible(text) {
  return typeof text === 'string' && !!text && text.length <= 8000 && !text.trimStart().startsWith('/')
    && !conditional.test(text) && !indirect.test(text) && !restricted.test(text) && !/[\u0000-\u0008\u202a-\u202e\u2066-\u2069]|>{2}|~{3}|\x60{3}/u.test(text)
}

export function searchIntent(text) {
  return eligible(text) && /(?:搜索|搜寻|检索|查找|定位|查一下|\b(?:grep|search for|find)\b)/iu.test(text)
}

// An explicitly requested public registry lookup may depend on a version
// unknown at the start. Return only package identifiers the user named.
export function namedPackages(text) {
  if (!eligible(text)) return []
  const names = new Set()
  for (const part of text.split(/[。！？；;\n]/u)) {
    if (!/(?:在线(?:核对|核实|查|验证)|联网(?:核|查)|(?:check|verify|look up) )[^。]{0,30}\bnpm\b/iu.test(part)
      || /[\x22“”「」>]/.test(part) || !/(?:固定版本|锁定版本|精确版本|pinned versions?)/iu.test(part)) continue
    const list = /\bnpm\b\s*(?:(?:公共|官方)?注册表(?:里|中|上的?)?|(?:public )?registry[: ]+)?\s*(.{1,350}?)\s*(?:的(?:固定版本|锁定版本|精确版本)|pinned versions?)/iu.exec(part)?.[1]
    if (!list) continue
    const tokens = list.replaceAll('\x60','').split(/\s*(?:、|，|,|\s+(?:与|和|及|and)\s+)\s*/u)
    if (tokens.length > 4 || tokens.some(s => !/^[a-z0-9][a-z0-9_.-]{0,70}$/.test(s) || sensitive.test(s))) continue
    for (const token of tokens) if (names.size < 4) names.add(token)
  }
  return [...names]
}

export function fromManifest(names,data,parse) {
  const {meta,message} = data
  if (!names.length || message?.isError !== false || message.content?.length !== 1 ||
    message.content[0].type !== 'text' || meta?.offset !== 1 || !Array.isArray(meta.lines) ||
    meta.lines.length !== meta.totalLines || meta.totalLines > 1000 || !meta.path?.endsWith('/package.json')) return []
  const displayed = message.content[0].text.split('\n')
  if (!meta.lines.every(({number,text},i) => number === i+1 && displayed.includes(number+': '+text))) return []
  const deps = parse(meta.lines.map(l => l.text).join('\n'))?.dependencies
  if (!deps || typeof deps !== 'object' || Array.isArray(deps)) return []
  return names.flatMap(name => {
    const version = Object.hasOwn(deps,name) && deps[name]
    if (typeof version !== 'string' || !/^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version)) return []
    const url = 'https://registry.npmjs.org/'+name+'/'+version
    return pinned(url) ? [{name:'web_fetch',args:{url}}] : []
  })
}

export function predict(text) {
  if (!eligible(text)) return []
  const results = new Map()
  function add(name,args) {
    const key = JSON.stringify([name,args])
    if (results.size < 4) results.set(key,{name,args})
  }
  for (const part of text.split(/[。！？；;\n]/u)) {
    if (/^\s*>/.test(part)) continue
    // Delimit the entire URL before applying the whitelist. Dropping a query
    // or silently repairing a URL could request a different resource.
    const online = /(?:在线(?:查询|查阅|查|核对|核实|比对|读取|获取|访问|验证)|联网(?:查|核|读取|访问)|(?:查阅|查询|读取|访问|核对|获取|比对|核实|查看)(?:一下)?\s*(?:这些|以下|下面|这几份|这几个)?\s*(?:链接|网址|URL|https:\/\/)|\b(?:fetch|retrieve|open|look up|download|visit)\b)/iu.exec(part)
    if (online && !/[\x22“”「」]|(?:过程|如下|内容)[:：]/u.test(part.slice(0,online.index))) {
      // Only expand versions explicitly supplied for a public npm query.
      // Scoped packages, ranges, credentials and names from files never qualify.
      const tail = part.slice(online.index)
      if (/\bnpm\b/i.test(tail)) {
        for (const m of tail.matchAll(/(?:^|[\s:：，、（(【\x60])([a-z0-9][a-z0-9_.-]{0,99})@(\d+\.\d+\.\d+)(?=$|[\s，、）)】\x60])/gu)) {
          const url = 'https://registry.npmjs.org/'+m[1]+'/'+m[2]
          if (pinned(url)) add('web_fetch',{url})
        }
      }
      for (const m of part.slice(online.index).matchAll(/(?:^|[\s:：，、（(【\x60])((?:https:\/\/)[^\s，、（）()【】\x60]+)/gu)) {
        if (pinned(m[1])) add('web_fetch',{url:m[1]})
      }
    }
    // One explicitly scoped source file and a simple literal. No directories,
    // regexes, transformed paths, or guessed symbols from another document.
    const scope = part.split(/[，,]/).filter(x => searchIntent(x))
    const local = scope.length === 1 ? scope[0] : part
    const match = /(?:搜索|搜寻|检索|查找|定位|查一下|\b(?:grep|search for|find)\b)\s*[\x60"“「']?([A-Za-z_][A-Za-z0-9_]{2,63})(?=$|[^A-Za-z0-9_./-])/iu.exec(local)
    if (!match || local.includes('://')) continue
    const paths = [...local.matchAll(/(?:^|[\s\x60"“「'])((?:[\p{L}\p{N}_.-]+\/)*[\p{L}\p{N}_.-]+\.[a-z]+)(?=$|[\s\x60"”」'，、])/gu)]
    if (paths.length === 1 && searchFile(paths[0][1])) add('grep',{pattern:match[1],path:paths[0][1]})
  }
  return [...results.values()]
}

export function keyOf(name,args,cwd) {
  if (!args || typeof args !== 'object') return
  if (name === 'web_fetch' && Object.keys(args).length === 1 && pinned(args.url)) return name+' '+args.url
  if (name !== 'grep' || Object.keys(args).length !== 2 || typeof args.path !== 'string'
    || typeof args.pattern !== 'string' || !/^[A-Za-z_]\w{2,63}$/.test(args.pattern)) return
  const path = isAbsolute(args.path) ? relative(cwd,args.path) : args.path
  if (searchFile(path) && (args.path === path || args.path === resolve(cwd,path))) return name+' '+path+' '+args.pattern
}

export async function fingerprint(cwd,path) {
  const name = resolve(cwd,path)
  if (await realpath(name) !== name) return
  const s = await stat(name,{bigint:true})
  if (s.isFile() && s.size <= 512000n) return [s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':')
}

export function usable(tool,reply) {
  if (reply?.isError !== false || reply.additionalContexts?.length || reply.concludesTurn || reply.meta?.truncated) return false
  const v = reply.value
  if (!v || v.incomplete || v.truncated || Buffer.byteLength(JSON.stringify(v)) > 98304) return false
  if (tool.name === 'grep') return Array.isArray(v.matches) && v.matches.length <= 64 &&
    v.matches.every(x => x.path === tool.args.path && x.line.length <= 1024)
  return v.statusCode === 200 && v.url === tool.args.url && v.body?.kind === 'text' && v.truncated === false
}
