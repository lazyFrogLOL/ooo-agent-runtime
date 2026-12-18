import { parseAnswer } from '../packages/ooo-loop/src/parse-json.ts'

export const help = [
  '/ooo 读取 package.json。另查 glob *.json。只返回 JSON name=起点#/name，files=另查1#/count。',
  '按 dependencies 选择 a.json、b.json 可追加到读取之后。只跟随唯一命中的候选。',
  '支持相对路径、grep 关键词 文件、glob 文件模式、固定版本 npm 或固定提交的 GitHub 原文。',
  '结果来源为起点、第1层、第2层、末项或另查1 等。用 #/字段 精确取值，或用“末项的版本”让模型定位字段。',
].join('\n')

export class Rejected extends Error {}
export function requireThat(ok, reason = '指令有歧义，请用 /ooo 查看格式') {
  if (!ok) throw new Rejected(reason)
}

const alias = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/
const sensitive = /(?:^|[._-])(?:secrets?|credentials?|passwords?|private|tokens?|id_rsa|id_ed25519|auth|env|pem|p12|key|keystore)(?:$|[._-])/i
export function local(path) {
  requireThat(path.length <= 240 && path.split('/').every(p => alias.test(p) && !sensitive.test(p)),
    '仅支持工作目录内明确指定的非敏感相对路径')
  return path
}

function source(spec) {
  const grep = /^grep\s+([A-Za-z0-9_-]{1,64})\s+(\S+)$/.exec(spec)
  if (grep) return { name:'grep', args:{ pattern:grep[1], path:local(grep[2]) } }
  if (spec.startsWith('glob ')) {
    const pattern = spec.slice(5).trim()
    requireThat(/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]*\*\.[a-zA-Z0-9_-]+$/.test(pattern))
    local(pattern.replace('*', 'x'))
    return { name:'glob', args:{ pattern } }
  }
  if (spec.startsWith('https://')) {
    const npm = /^https:\/\/registry\.npmjs\.org\/([a-z0-9_-][a-z0-9_.-]*)\/\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.exec(spec)
    const raw = /^https:\/\/raw\.githubusercontent\.com\/[\w.-]+\/[\w.-]+\/[0-9a-f]{40}\/[\w./-]+$/.test(spec)
    requireThat((npm || raw) && new URL(spec).href === spec, '请使用明确的公开 npm 版本或 GitHub 提交原文 URL')
    return { name:'web_fetch', args:{ url:spec }, key:npm?.[1] }
  }
  return { name:'read', args:{ file_path:local(spec) } }
}

function pointer(path) {
  requireThat(/^(?:\/(?:[^~/\s#]|~[01])+){1,16}$/.test(path), '字段路径无效')
  return path.slice(1).split('/').map(x => x.replaceAll('~1','/').replaceAll('~0','~'))
}

function lookup(row, path) {
  for (const key of pointer(path)) {
    requireThat(row !== null && typeof row === 'object' && Object.hasOwn(row,key)
      && (!Array.isArray(row) || /^(0|[1-9]\d*)$/.test(key)), '回执缺少请求的字段')
    row = row[key]
  }
  return row
}

export function plan(task) {
  requireThat(task.length <= 4096)
  const clauses = task.trim().replace(/[。；;]$/, '').split(/[。；;\n]/).map(s => s.trim()).filter(Boolean)
  const start = /^(?:请)?(?:先)?(?:读取|查询|读|查)\s+(.+)$/.exec(clauses.shift())
  const output = /^(?:只返回|返回|提取)\s*(?:纯\s*)?JSON(?:\s*对象)?(?:[，,]不加代码围栏)?[，,\s]+(.+)$/i.exec(clauses.pop())
  requireThat(start && output)
  const seen = new Set()
  function add(spec) {
    const tool = source(spec.trim())
    const id = JSON.stringify(tool)
    requireThat(!seen.has(id), '来源重复或可能循环')
    seen.add(id)
    return tool
  }
  const first = add(start[1])
  const steps = [], independent = []
  for (const clause of clauses) {
    if (/^(?:每个|各)(?:必需)?来源(?:仅|只)查一次(?:，每层只读命中项)?$/.test(clause)) continue
    const also = /^(?:另查|同时查|另读|同时读取)\s+(.+)$/.exec(clause)
    if (also) {
      requireThat(independent.length < 3)
      independent.push(add(also[1]))
      continue
    }
    const threshold = /^按\s+(\S+)\s+达到\s+(\d+)\s+选择\s+(\S+)[，,]否则\s+(\S+)$/.exec(clause)
    if (threshold) {
      requireThat(steps.length < 3 && Number.isSafeInteger(Number(threshold[2])))
      const path = threshold[1].startsWith('/') ? threshold[1] : '/' + threshold[1]
      pointer(path)
      steps.push({ path, limit:Number(threshold[2]), yes:add(threshold[3]), no:add(threshold[4]) })
      continue
    }
    const match = /^按\s+(\S+)\s+(?:选择|只查)\s+(.+)$/.exec(clause)
    requireThat(match && steps.length < 3)
    const min = match[1] === '最小值对应的键'
    const path = min ? undefined : match[1].startsWith('/') ? match[1] : '/' + match[1]
    if (!min) pointer(path)
    const choices = new Map()
    for (const item of match[2].split(/[、,，]/)) {
      const parts = item.trim().split('=')
      requireThat(parts.length <= 2)
      const tool = add(parts.at(-1))
      const key = parts.length === 2 ? parts[0].trim() :
        tool.key ?? tool.args.file_path?.split('/').at(-1).replace(/\.[^.]+$/, '')
      requireThat(key && alias.test(key) && !choices.has(key) && choices.size < 8, '请指定唯一候选名')
      choices.set(key,tool)
    }
    steps.push({path,choices})
  }
  const labels = ['起点', ...steps.map((_,i) => '第'+(i+1)+'层'), ...independent.map((_,i) => '另查'+(i+1))]
  const fields = new Map()
  for (const item of output[1].split(/[，,、]/)) {
    const m = /^([A-Za-z_]\w{0,49})\s*=\s*(起点|第[1-3]层|末项|另查[1-3])\s*(?:#(\/\S+)|的\s*([^#=]{1,96}))$/.exec(item.trim())
    requireThat(m && !fields.has(m[1]) && fields.size < 16, '每个输出键需唯一，并明确来源及字段')
    const label = m[2] === '末项' ? labels[steps.length] : m[2]
    requireThat(labels.includes(label), '指定的来源不存在')
    if (m[3]) pointer(m[3])
    else requireThat(m[4].trim().length > 0)
    fields.set(m[1],{label, path:m[3], description:m[4]})
  }
  return { first, steps, independent, fields }
}

// Neither a model nor a tool response may invent a path, URL or operation.
export function select(row, step) {
  if (step.limit !== undefined) {
    const n = lookup(row,step.path)
    requireThat(Number.isSafeInteger(n), '条件字段必须是安全整数')
    return n >= step.limit ? step.yes : step.no
  }
  if (!step.path) {
    requireThat(row && typeof row === 'object' && !Array.isArray(row)
      && Object.keys(row).length === step.choices.size
      && [...step.choices.keys()].every(k => Object.hasOwn(row,k) && Number.isSafeInteger(row[k])),
      '候选与计数键不完全匹配')
    const entries = Object.entries(row).sort((a,b) => a[1]-b[1])
    requireThat(entries.length >= 2 && entries[0][1] < entries[1][1], '没有唯一最小值')
    return step.choices.get(entries[0][0])
  }
  const v = lookup(row, step.path)
  const keys = v && typeof v === 'object' && !Array.isArray(v) ? Object.keys(v) : []
  const key = typeof v === 'string' ? v : keys.length === 1 ? keys[0] : undefined
  requireThat(step.choices.has(key), '无法唯一确定下一项，请明确选择条件或候选名')
  return step.choices.get(key)
}

export function parseJSON(text) {
  try { return parseAnswer(text) } catch { throw new Rejected('JSON 无效或字段重复') }
}

// Give the model a bounded inventory, not raw file contents or scalar values.
function inventory(row) {
  const paths = []
  function visit(value,path,depth) {
    if (depth > 16) return
    if (value !== null && typeof value === 'object') {
      for (const [key,item] of Object.entries(value)) {
        if (/^[\p{L}\p{N}_@.-]{1,100}$/u.test(key)) visit(item,path+'/'+key,depth+1)
      }
    } else if (path) {
      requireThat(paths.length < 512, '候选字段过多，请改用精确字段路径')
      paths.push(path)
    }
  }
  visit(row,'',0)
  requireThat(paths.length, '无可供定位的字段')
  return paths
}

// The model may point only into the named receipt. It never supplies a value.
// Exact pointers bypass inference. Semantic pointers still require interpretation.
export async function project(fields, evidence, infer) {
  const questions = Object.create(null)
  const rows = new Map()
  for (const [key,field] of fields) {
    if (field.path) continue
    questions[key] = field
    if (!rows.has(field.label)) rows.set(field.label,inventory(evidence.get(field.label)))
  }
  let proposed = {}
  if (rows.size) {
    proposed = parseJSON(await infer(questions, Object.fromEntries(rows)))
    requireThat(proposed && typeof proposed === 'object' && !Array.isArray(proposed)
      && Object.keys(proposed).length === Object.keys(questions).length, '模型未返回完整字段映射')
  }
  const result = Object.create(null)
  const bySource = new Map()
  const bySchema = new Map()
  for (const [key,field] of fields) {
    const path = field.path ?? (Object.hasOwn(proposed,key) ? proposed[key] : undefined)
    requireThat(typeof path === 'string' && (field.path || rows.get(field.label).includes(path)), '模型未能唯一定位字段')
    // A valid pointer can still belong to a different question. Reject
    // inconsistent bindings instead of guessing which answer should win.
    const slot = JSON.stringify([field.label,path])
    const duplicate = bySource.get(slot)
    requireThat(!duplicate || duplicate.description === field.description,
      '不同含义的字段指向同一位置，请用精确路径分别指定')
    bySource.set(slot,field)
    if (field.description) {
      const schema = JSON.stringify([field.description,[...rows.get(field.label)].sort()])
      requireThat(!bySchema.has(schema) || bySchema.get(schema) === path,
        '同一结构中的相同字段描述对应了不同路径')
      bySchema.set(schema,path)
    }
    const value = lookup(evidence.get(field.label),path)
    requireThat(typeof value === 'string' && value.length <= 2048 || typeof value === 'boolean'
      || typeof value === 'number' && Number.isSafeInteger(value) || value === null, '只支持短文本、布尔值、安全整数或 null')
    result[key] = value
  }
  return JSON.stringify(result)
}
