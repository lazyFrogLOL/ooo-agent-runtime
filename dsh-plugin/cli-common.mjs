import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { isUtf8 } from 'node:buffer'
import { basename, join, relative, sep } from 'node:path'

export function checkedFiles(paths, { metadataOnly = false } = {}) {
  const cwd = realpathSync('.')
  const files = new Set()
  for (const path of paths) {
    const full = realpathSync(path)
    const file = relative(cwd, full)
    if (!file || file.split(sep).some(part => ['..', '.git', '.ooo'].includes(part))
      || /^(\.env($|\.)|id_rsa|id_ed25519|.*\.(pem|key)$)/i.test(basename(file))) {
      throw Error('Expected a project source file: ' + path)
    }
    const stat = statSync(full)
    if (!stat.isFile() || stat.size > 50 * 1024) throw Error('Expected a regular file up to 50 KiB: ' + file)
    // Conditional inputs must remain unopened until the graph actually needs them.
    if (metadataOnly) {
      files.add(file)
      continue
    }
    const data = readFileSync(full)
    if (!isUtf8(data) || data.includes(0)) throw Error('Expected UTF-8 text: ' + file)
    const lines = data.toString().split(/\r?\n/)
    if (lines.length > 2000 || lines.some(line => line.length > 2000)) {
      throw Error('File exceeds the Harness read window: ' + file)
    }
    files.add(file)
  }
  return [...files]
}

export function launchGraph({ host, tsx, dir, settings, script, task, model, json, capture = false }) {
  const patch = join(dir, 'ooo.patch.yml')
  const plugins = [{ id: 'ooo-loop', name: '@deepseek-ai/dsh-ooo-loop', config: settings }]
  const plan = [{ id: 'agent-loop', disabled: true }, { id: 'session-title-llm', disabled: true }]
  // The graph already selects the provider-visible evidence. Do not attach
  // the host session log (including cwd) or its package inventory to requests.
  plan.push({ id: 'session-log-deepseek', config: { enabled: false } },
    { id: 'plugin-package-inventory-deepseek', config: { enabled: false } })
  const env = { ...process.env, DSH_PERMISSION_MODE: 'read-only' }
  if (model && !script) plan.push({ id: 'agent-default-model', config: { provider: 'deepseek-official', model } })
  if (script) {
    plan.push({ id: 'agent-default-model', config: { provider: 'mock', model: 'mock-1' } })
    plugins.push({ id: 'ooo-mock-lab', name: '@deepseek-ai/dsh-ooo-mock-lab', config: {
      provider: 'mock', thinkMs: 1, script,
    } })
    for (const key of Object.keys(env)) {
      if (!['PATH', 'LANG', 'TSX_TSCONFIG_PATH', 'DSH_PERMISSION_MODE'].includes(key)) delete env[key]
    }
    Object.assign(env, { HOME: dir, DSH_HOME: join(dir, 'dsh'), TMPDIR: dir })
  }
  if (settings.planner) plan.push({ id: 'llm-retry', disabled: true })
  plan.push({ insert: plugins })
  writeFileSync(patch, JSON.stringify(plan))
  return spawnSync(process.execPath, [
    '--import', tsx, join(host, 'apps/cli/src/bin.ts'), '--profile', 'headless', '--patch', patch,
    ...json ? ['--json'] : [], '--', task,
  ], { env, ...settings.planner ? { timeout: settings.planner.timeoutMs + 5000, killSignal: 'SIGKILL' } : {},
    stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
}
