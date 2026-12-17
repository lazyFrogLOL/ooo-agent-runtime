// Admit only unambiguous, affirmative clauses. Never infer the complement
// of a partial list to be unconditional. No I/O or model calls in this step.
export function liteRoots(task, config) {
  const labels = [...config.files, ...config.sources.map(s => s.name)]
  if (config.files.length > 1 || !config.sources.length || new Set(labels).size !== labels.length) {
    throw Error('Lite needs at most one local file and distinct approved sources')
  }
  if (task.length > 4096) throw Error('Use the full planner for long tasks')
  const scope = task.replace(/(?:禁止|不得)(?:添加|输出)?额外(?:键|字段)(?=[，。！,\s]|$)/g, '')
  if (/请勿|不要|禁止|不得|并非|举例|示例|不查|不读|别查|跳过|除非|仅当|仅在|如果|只有|否则才|举个例子|例如|only if|never |do not /i.test(scope)) {
    throw Error('Use the full planner for restricted reads')
  }
  const background = []
  let trigger
  for (const clause of task.split(/[。；;！\n]/u)) {
    const hit = /^(?:请)?(另查询|另查|另行查询|同时查询|同时查|独立查询|独立计算|读取|先读取|先读|查看|先查询|先查|read |also check )\s*(.+)$/i.exec(clause.trim())
    if (!hit) continue
    const refs = labels.flatMap((name,i) => hit[2].startsWith(name)
      && /^(?:$|[，,、\s]|中的|里的)/.test(hit[2].slice(name.length)) ? ['F'+(i+1)] : [])
    if (refs.length !== 1 || /^(?:或者|或|、|和|与|or\b)/i.test(hit[2].slice(labels[Number(refs[0]?.slice(1))-1]?.length).trimStart())) throw Error('Ambiguous input name in lite task')
    const ref = refs[0]
    if (/^(?:另|同时|独立|also)/i.test(hit[1])) background.push(ref)
    else if (!trigger) trigger = ref
    else throw Error('Lite supports one trigger chain')
  }
  if (!trigger || !background.length || new Set([trigger,...background]).size !== background.length+1
    || (config.files.length && trigger !== 'F1')) throw Error('Lite expects “读取 <input>。另查 <source>。”')
  if (background.length >= config.costs.maxParallel) throw Error('No free tool slot for dependent work')
  const candidates = labels.map((_,i) => 'F'+(i+1)).filter(r => r !== trigger && !background.includes(r))
  if (config.maxNodes < 2 + background.length + (candidates.length ? 2 : 0)) throw Error('Insufficient lite node budget')
  return { trigger, background, candidates }
}

// Only a user-named JSON field can supply a lookup key. String values or
// single-key objects are aliases, never paths, URLs or new tool arguments.
export function fieldLookup(task) {
  const matches = [...task.matchAll(/(?:根据|按)\s*(?:每次返回的|返回的)?\s*([a-zA-Z_]\w{0,62})\s*(?:中的?)?(?:包名|名称|名字|键名|字段值|值)/gu)]
  if (matches.length !== 1) return
  const field = matches[0][1]
  const repeat = new RegExp('(?:到|至)\\s*'+field+'\\s*为空').test(task)
  if (!repeat && !/只查|只取|仅查/.test(task)) return
  return {field,repeat}
}

export function nextName(row, rule) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || !Object.hasOwn(row,rule.field)) {
    throw Error('Missing lookup field')
  }
  const value = row[rule.field]
  if (typeof value === 'string' && value.trim()) return value
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const keys = Object.keys(value)
    if (keys.length === 1) return keys[0]
    if (!keys.length && rule.repeat) return null
  }
  if ((value === null || value === '') && rule.repeat) return null
  throw Error('Ambiguous lookup value')
}
