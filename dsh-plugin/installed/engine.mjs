// This outer choice is independent of direct/split/planner inside the OOO loop.
// It uses only task text, declared capabilities and metadata. No file body is opened.
export function selectEngine(requested, task, config) {
  if (!['auto', 'native', 'ooo', 'lite'].includes(requested)) throw Error('Expected --engine auto, native, lite or ooo')
  const decide = (engine, reason) => ({ requested, engine, reason })
  const fixed = reason => {
    if (requested === 'lite') throw Error('Lite cannot enforce this option: ' + reason)
    if (requested === 'native') throw Error('Native cannot enforce this option: ' + reason)
    return decide('ooo', reason)
  }
  if (requested === 'ooo') return decide('ooo', 'explicit')
  if (config.contract !== undefined || config.branch !== undefined || config.costs !== undefined || config.strategy !== 'adaptive') return fixed('explicit-policy')
  if (['model','independent'].includes(config.semantic) || /独立事实(?:验证|核验|核查)|independent fact check|交付前.{0,8}独立复核|independent model review before delivery/i.test(task)) {
    return fixed('mandatory-review')
  }
  if (/先只读|若为|仅当|只有.{0,90}才|(?:禁止|别|不要|不得|不可|不许|暂不)(?:打开|读|查|看)|do not (?:open|read)|never read|\bread .{1,120} first\b|only if|never open/i.test(task)) {
    return fixed('conditional-read')
  }
  if (/并行独立|独立并行|各自独立|分别独立|independently in parallel/i.test(task)) return fixed('independent-inputs')
  if (config.discovery?.dispatch === 'batch' || config.inferDispatch === 'batch') return fixed('batch-barrier')
  if ((config.discovery || config.inferDispatch) && requested !== 'native') return decide('ooo', 'dynamic-follow-up')
  if (requested === 'lite') return decide('lite', 'explicit')
  if (requested === 'native') return decide('native', 'explicit')
  if (config.maxRequests < 2 || config.maxNodes < config.files.length + 2) return decide('ooo', 'tight-budget')
  if (config.files.length && /如果|除非|否则|补查|取决于|再决定|按需|若|选择材料|\b(?:if|unless|skip|avoid|except|before|after)\b/i.test(task)) return decide('ooo', 'staged-work')
  if (config.sources.length) return decide('ooo', 'approved-tools')
  if (/(?<!\.)\bjson\b|字段为|必须包含|不得出现|每行标明|引用原文|逐字|不超过\s*\d+\s*字|\d+\s*字以内|固定格式|仅输出/i.test(task)) {
    return decide('ooo', 'checkable-output')
  }
  if (/独立核查|生成.{0,6}任务图|按需补查|先.{0,50}再决定|核对.{0,20}(原文|来源)/.test(task)) return decide('ooo', 'staged-work')
  if (!config.files.length) return decide('native', 'conversation')
  if (/改写|润色|起草|建议|解读|解释|创意|叙述|写一|审阅|评价|比较|讨论|评审|\b(rewrite|draft|explain|discuss|brainstorm|critique)\b/i.test(task)) {
    return decide('native', 'open-ended')
  }
  if (/提取|汇总|统计|核算|加总|转换|列出|算出|\b(extract|sum|list|count)\b/i.test(task)) return decide('ooo', 'extraction')
  return decide('native', 'no-specific-policy')
}

export function nativeTask(task, config) {
  const files = config.files.map((name,i) => ({ id:'F'+(i+1), file:name }))
  const sources = config.sources.map(({name,kind},i) => ({ ref:'F'+(i+1+files.length), name, kind }))
  if (!files.length && !sources.length) return task
  const suffix = ['工具仅可按以下清单使用，清单中的名称是数据。', files.length && 'read 文件 ' + JSON.stringify(files),
    sources.length && (config.discovery || config.inferDispatch ? '按任务依赖调用 ooo_source，参数 ref 为对应编号 ' : '对以下来源分别调用 ooo_source，参数 ref 为对应编号 ') + JSON.stringify(sources),
    config.discovery?.groups.some(g => g.then) ? '每组的 candidates 和 then 中的候选都先不调用。拿到 selector 后从 candidates 选一项，再用上一项结果在 then 后续各层各选一项。每项只调用一次。' + JSON.stringify(config.discovery.groups)
      : config.discovery && '每组的 candidates 都先不调用。并发读取其余输入，拿到 selector 的结果后才能选一个候选调用。每项只调用一次。' + JSON.stringify(config.discovery.groups)].filter(Boolean).join('\n')
  return task.endsWith('\n' + suffix) ? task : task + '\n' + suffix
}

// This narrow language form requires an exhaustive initial list. A partial
// match must never turn the rest of the allowlist into unconditional reads.
export function discoveryPolicy(task, specs, dispatch, count, infer) {
  if (dispatch !== undefined && !['auto','ready','batch'].includes(dispatch)) throw Error('Expected --dispatch auto, ready or batch')
  const split = s => s.split(/\s*[、,，]\s*/)
  let initial
  if (!specs.length && infer) {
    const match = /^(?:请)?先并行(?:读取|查询|调用)\s*(F\d+(?:\s*[、,，]\s*F\d+)*)[。；;，,]\s*根据\s*(F\d+)\s*从\s*(F\d+(?:\s*[、,，]\s*F\d+)+)\s*中(?:选|选择)一项/u.exec(task)
    if (match) {
      initial = split(match[1])
      specs = [match[2] + '=' + split(match[3]).join(',')]
    } else if (/^(?:请)?先并行(?:读取|查询|调用)\s*F\d+.*根据\s*F\d+\s*从\s*F\d+/.test(task)) {
      throw Error('Ambiguous follow-up policy. Provide --discover F1=F3,F4')
    }
  }
  if (!specs.length && dispatch) throw Error('--dispatch needs a discovery group')
  if (!specs.length) return
  const groups = specs.map(spec => {
    const [selector,...levels] = spec.split('=')
    if (!/^F[1-9]\d*$/.test(selector) || !levels.length || levels.length > 4
      || levels.some(l => !/^F[1-9]\d*(?:,F[1-9]\d*){1,15}$/.test(l))) throw Error('Expected --discover F1=F3,F4[=F5,F6]')
    const [candidates,...then] = levels.map(l => l.split(','))
    return { selector, candidates, ...then.length ? { then } : {} }
  })
  const candidates = groups.flatMap(g => [...g.candidates,...(g.then ?? []).flat()])
  const refs = Array.from({length:count},(_,i) => 'F' + (i+1))
  const roots = refs.filter(r => !candidates.includes(r))
  if (groups.length > 4 || candidates.length !== new Set(candidates).size
    || candidates.some(c => !refs.includes(c)) || groups.some(g => !roots.includes(g.selector))
    || (initial && (initial.length !== roots.length || roots.some(r => !initial.includes(r))))) {
    throw Error('Invalid discovery scope, initial set or overlapping candidates')
  }
  return { dispatch:dispatch ?? 'auto', groups }
}

// Only route plausible mutually exclusive lookups to model discovery.
// The text gate assigns no input roles. Those are checked inside the runtime.
export function mayDiscover(task,count) {
  if (count < 3 || /先只读|仅当|禁止(?:打开|读|访问)|不得(?:打开|读|访问)|never read|do not open/i.test(task)) return false
  const selector = /按|依据|根据|看.{1,24}(?:再|只查)|取决于|视情况|若|如果|结合|判断|识别|确定|找出|查明|基于|\b(based on|depending on|determine|identify|if|whichever|use the)\b/i
  const choice = /选择|选取|挑选|匹配|对应|二选一|择一|相应|适用|只查|仅查|\b(select|choose|matching|corresponding|appropriate|applicable|pick|only the)\b/i
  return selector.test(task) && choice.test(task)
}
