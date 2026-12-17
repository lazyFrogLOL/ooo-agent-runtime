// This outer choice is independent of direct/split/planner inside the OOO loop.
// It uses only task text, declared capabilities and metadata. No file body is opened.
export function selectEngine(requested, task, config) {
  if (!['auto', 'native', 'ooo'].includes(requested)) throw Error('Expected --engine auto, native or ooo')
  const decide = (engine, reason) => ({ requested, engine, reason })
  const fixed = reason => {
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
    sources.length && '对以下来源分别调用 ooo_source，参数 ref 为对应编号 ' + JSON.stringify(sources)].filter(Boolean).join('\n')
  return task.endsWith('\n' + suffix) ? task : task + '\n' + suffix
}
