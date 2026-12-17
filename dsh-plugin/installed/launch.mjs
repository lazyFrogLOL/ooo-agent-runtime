import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pack, versions } from './pack.mjs'

const desktop = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh'

export async function launchInstalled({ dir, settings, script, task, model }) {
  const dsh = process.env.OOO_DSH_BIN || (existsSync(desktop) ? desktop : 'dsh')
  // Do not inherit the user's profiles, credentials or sessions. The key, when
  // needed, is passed only to the final headless process, never the installer.
  const env = {
    PATH: process.env.PATH, LANG: process.env.LANG || 'en_US.UTF-8',
    HOME: dir, TMPDIR: dir, DSH_HOME: join(dir, 'dsh'),
  }
  const opts = { env, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024 }
  function run(...args) {
    const out = spawnSync(dsh, args, opts)
    if (out.error) throw out.error
    if (out.status !== 0) throw Error((out.stderr || out.stdout || 'dsh failed').slice(-1800))
    return out.stdout.trim()
  }
  const actual = run('--version')
  if (!versions.includes(actual)) throw Error('Expected Harness ' + versions.join(' or ') + ', got ' + actual)
  const file = process.env.OOO_HARNESS_TGZ ? resolve(process.env.OOO_HARNESS_TGZ) : await pack(dir)
  const profile = ['--profile', 'ooo-trial']
  run(...profile, '--from-default-profile', 'headless', '--dump-config')
  run('plugin', ...profile, 'add', file, '--offline', '--ignore-scripts')
  const patch = join(dir, 'task.yml')
  writeFileSync(patch, JSON.stringify([
    { id: 'agent-default-model', config: { provider: 'ooo-planner', model: model ?? 'deepseek-v4-flash' } },
    { id: 'ooo-planner', config: { planner: settings.planner, script } },
    { id: 'session-title-llm', disabled: true },
    { id: 'llm-retry', disabled: true },
    { id: 'session-log-deepseek', config: { enabled: false } },
    { id: 'plugin-package-inventory-deepseek', config: { enabled: false } },
  ]), { mode: 0o600 })
  if (!script && process.env.DEEPSEEK_API_KEY) env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY
  const out = spawnSync(dsh, [
    ...profile, '--patch', patch, '--permission-mode', 'read-only', '--approval-policy', 'never',
    '--json', '--', task,
  ], { ...opts, timeout: settings.planner.timeoutMs + 5000, killSignal: 'SIGKILL' })
  if (out.stderr && (out.status !== 0 || out.stderr.includes('dsh: warning:'))) process.stderr.write(out.stderr)
  return out
}
