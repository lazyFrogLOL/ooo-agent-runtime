// The installed Agent Loop retains control. This headless-only observer enforces
// the caller's input allowlist and ceilings and exports receipts, never bodies.
import { realpathSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

export const name = 'ooo-native-limits'
export const inject = ['tools', 'llm']

export function apply(ctx, c) {
  const files = c.files.map(file => resolve(c.workspace, file))
  const refs = c.sources.map((_, i) => 'F' + (files.length + i + 1))
  const deferred = new Map()
  const completed = new Set()
  for (const group of c.discovery?.groups ?? []) {
    let previous = [group.selector]
    for (const candidates of [group.candidates,...(group.then ?? [])]) {
      for (const id of candidates) deferred.set(id, { previous, candidates })
      previous = candidates
    }
  }
  const usage = { requests: 0, reported: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 }
  const { maxRequests, maxOutputTokens, maxTokens, timeoutMs, maxNodes } = c
  const limits = { maxRequests, maxOutputTokens, maxTokens, timeoutMs, maxNodes }
  const started = Date.now()
  const blocked = [], attemptedInputs = [], timings = [], attempts = []
  let failure
  function save() {
    writeFileSync(c.tracePath, JSON.stringify({ usage, limits, blocked, attemptedInputs, timings, attempts, failure,
      executionMs: Date.now() - started }), { mode: 0o600 })
  }
  function reject(message) {
    failure ??= message
    save()
    throw Error(failure)
  }
  const remaining = () => Math.min(maxOutputTokens - usage.outputTokens, maxTokens - usage.inputTokens - usage.outputTokens)
  function admit() {
    if (failure) throw Error(failure)
    if (Date.now() - started >= timeoutMs) reject('native deadline exceeded')
    if (attempts.length + attemptedInputs.length >= maxNodes) reject('native node limit reached')
    if (usage.requests !== usage.reported || remaining() <= 0) reject('native token limit or missing usage')
  }
  function ref(e) {
    if (e.host) return
    if (e.name === 'ooo_source' && refs.includes(e.arguments?.ref)) return e.arguments.ref
    if (e.name !== 'read' || typeof e.arguments?.file_path !== 'string') return
    const path = resolve(c.workspace, e.arguments.file_path)
    const index = files.indexOf(path)
    if (index < 0) return
    try {
      if (realpathSync(path) !== path) return
      const stat = statSync(path)
      if (stat.isFile() && stat.size <= 50 * 1024) return 'F' + (index + 1)
    } catch { return }
  }
  function permitted(e) {
    const id = ref(e)
    const group = deferred.get(id)
    if (group && (!group.previous.some(ref => completed.has(ref)) || group.candidates.some(r => attemptedInputs.includes(r)))) return
    return id
  }
  save()
  ctx.tools.guard(e => {
    if (permitted(e)) return
    blocked.push(e.name)
    save()
    return 'Only approved inputs through read and ooo_source are available.'
  })
  ctx.on('tools/execute', async (e, next) => {
    admit()
    const id = permitted(e)
    if (!id) reject('unapproved native input')
    attemptedInputs.push(id)
    const startMs = Date.now() - started
    save()
    try {
      const r = await next()
      if (r.isError) reject('native input failed')
      completed.add(id)
      return r
    } catch (err) {
      failure ??= 'native input failed'
      throw err
    } finally {
      timings.push({ id, kind:'tool', startMs, durationMs: Date.now() - started - startMs })
      save()
    }
  })
  ctx.on('agent/request', async (_, next) => {
    const options = await next()
    admit()
    return { ...options, maxTokens: Math.min(remaining(), options.maxTokens ?? remaining()) }
  })
  ctx.on('llm/stream', async function* (opts, next) {
    admit()
    if (opts.provider !== 'deepseek-official' || opts.model !== c.model) reject('unexpected native model')
    if (usage.requests >= maxRequests) reject('native request limit reached')
    if (!(opts.maxTokens > 0 && opts.maxTokens <= remaining())) reject('invalid native output limit')
    const startMs = Date.now() - started
    const node = 'turn-' + (++usage.requests)
    const attempt = { stage:'native', node, maxTokens: opts.maxTokens, effort: opts.reasoningEffort }
    attempts.push(attempt)
    save()
    let finished = false
    try {
      for await (const ch of next()) {
        if (Date.now() - started >= timeoutMs) reject('native deadline exceeded')
        if (ch.type === 'usage') {
          if (attempt.usage) reject('duplicate usage')
          const u = ch.usage
          const input = u.inputTokens + (u.cacheReadTokens ?? 0) + (u.cacheWriteTokens ?? 0)
          if (![input, u.inputTokens, u.cacheReadTokens ?? 0, u.cacheWriteTokens ?? 0, u.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0)) reject('invalid usage')
          usage.inputTokens += input
          usage.cachedInputTokens += u.cacheReadTokens ?? 0
          usage.outputTokens += u.outputTokens
          usage.reported++
          attempt.usage = { inputTokens:u.inputTokens, cacheReadTokens:u.cacheReadTokens ?? 0,
            cacheWriteTokens:u.cacheWriteTokens ?? 0, outputTokens:u.outputTokens }
          if (u.outputTokens > opts.maxTokens || remaining() < 0) reject('native token limit exceeded')
        }
        if (ch.type === 'finish' && (!['stop','tool-calls'].includes(ch.reason.kind) || !attempt.usage)) {
          reject('native incomplete finish or missing usage')
        }
        if (ch.type === 'finish') finished = true
        yield ch
      }
      if (!finished) reject('native missing finish')
    } catch (err) {
      failure ??= 'native model stream failed'
      throw err
    } finally {
      timings.push({ id:node, kind:'reason', startMs, durationMs:Date.now()-started-startMs })
      save()
    }
  })
}
