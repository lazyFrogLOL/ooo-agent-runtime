import { execFile } from 'node:child_process'
import { realpath, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { PlannerConfig } from './planner.ts'
import { remoteSource } from './remote.ts'
import type { Source } from './source-config.ts'

/** Explicit opt-in for trusted local code only. The permission model reduces
 * accidental access. It cannot make adversarial tests safe to run. */
export async function runTests(source: Extract<Source, { kind: 'test' }>, workspace: string, signal: AbortSignal) {
  const permissions: string[] = []
  for (const entry of [source.file, ...source.modules, ...(source.dataFiles ?? [])]) {
    const file = resolve(workspace, entry)
    if (await realpath(file) !== file || !(await stat(file)).isFile()) throw new Error('invalid test file')
    permissions.push('--allow-fs-read=' + file)
  }
  signal.throwIfAborted()
  try {
    const { stdout } = await promisify(execFile)('node', ['--permission', ...permissions,
      '--test-reporter=tap', source.file], {
      cwd: workspace, signal, killSignal: 'SIGKILL', maxBuffer: 512 * 1024,
      env: { PATH: process.env['PATH'], LANG: 'C', NO_COLOR: '1' }, encoding: 'utf8',
    })
    if (!/^# pass [1-9]\d*$/m.test(stdout) || !/^# fail 0$/m.test(stdout)) throw new Error('missing test report')
    return stdout.replaceAll(workspace, '.')
  } catch {
    signal.throwIfAborted()
    throw new Error('Node test failed or produced no passing TAP results')
  }
}

export function registerSources(ctx: Context, config: PlannerConfig) {
  const approved = new Map(config.sources.map((s, i) => ['F' + String(config.files.length + i + 1), s]))
  return ctx.tools.register(defineTool({
    name: 'ooo_source', description: 'Retrieve an explicitly approved source by its immutable input ID',
    parameters: { ref: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const source = approved.get(args.ref)
      if (!source) throw new Error('unapproved source')
      const timeout = AbortSignal.timeout(source.timeoutMs)
      const signal = AbortSignal.any([exec.signal, timeout])
      signal.throwIfAborted()
      try {
        let text: string
        if (source.kind === 'test') {
          if (!config.workspace || !config.allowTests) throw new Error('test source disabled')
          text = await runTests(source, config.workspace, signal)
        } else {
          text = await remoteSource(source, signal, config.allowProxyDns)
        }
        signal.throwIfAborted()
        if (!text.trim()) throw new Error('empty source')
        if (text.length <= 12000) return text
        return text.slice(0, 10000) + '\n[...truncated...]\n' + text.slice(-1900)
      } catch (error) {
        if (timeout.aborted) throw new Error('source timeout: ' + args.ref)
        throw error
      }
    },
  }))
}
