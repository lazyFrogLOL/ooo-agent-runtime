import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { nativeTask } from './engine.mjs'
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
  const native = settings.engine === 'native'
  const useTools = !native || settings.planner.sources.length
  model ??= 'deepseek-v4-flash'
  const profile = ['--profile', 'ooo-trial']
  run(...profile, '--from-default-profile', 'headless', '--dump-config')
  if (useTools) {
    const file = process.env.OOO_HARNESS_TGZ ? resolve(process.env.OOO_HARNESS_TGZ) : await pack(dir)
    run('plugin', ...profile, 'add', file, '--offline', '--ignore-scripts')
  }
  const quantitative = /计算|核算|算出|推导|证明|中位数|均值|方差|比率|估算|求解|换算|\b(calculate|median|variance|derive|prove|solve)\b/i
  const route = native
    ? { provider:'deepseek-official', model, reasoningEffort: quantitative.test(task) ? 'low' : 'off' }
    : { provider:'ooo-planner', model }
  const patch = join(dir, 'task.yml')
  writeFileSync(patch, JSON.stringify([
    { id: 'agent-default-model', config: route },
    ...useTools ? [{ id: 'ooo-planner', config: { planner: settings.planner, script, toolsOnly: native, lite: settings.engine === 'lite' } }] : [],
    ...native ? [{ insert: [{ id:'ooo-native-limits', name:join(import.meta.dirname,'native.mjs'),
      config:{ ...settings.planner, model } }] }] : [],
    { id: 'agent-instructions', disabled: true },
    { id: 'session-title-llm', disabled: true },
    { id: 'llm-retry', disabled: true },
    { id: 'session-log-deepseek', config: { enabled: false } },
    { id: 'plugin-package-inventory-deepseek', config: { enabled: false } },
  ]), { mode: 0o600 })
  if (!script && process.env.DEEPSEEK_API_KEY) env.DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY
  const out = spawnSync(dsh, [
    ...profile, '--patch', patch, '--permission-mode', 'read-only', '--approval-policy', 'never',
    '--json', '--', native ? nativeTask(task,settings.planner) : task,
  ], { ...opts, timeout: settings.planner.timeoutMs + 5000, killSignal: 'SIGKILL' })
  if (out.stderr && (out.status !== 0 || out.stderr.includes('dsh: warning:'))) process.stderr.write(out.stderr)
  return out
}
