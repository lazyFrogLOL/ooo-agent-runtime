import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const versions = ['0.3.0-rc.2', '0.3.0-rc.3']
export const residentVersions = ['0.3.0-rc.3', '0.3.0-rc.4']
const compatible = versions.join(' || ')
const here = import.meta.dirname
const root = resolve(here, '../..')
const host = join(root, '.ooo/host')

export async function pack(dir, { resident = false } = {}) {
  const range = resident ? residentVersions.join(' || ') : compatible
  const work = join(dir, 'bundle')
  mkdirSync(work)
  const modules = join(host, 'packages/experimental/ooo-loop/node_modules')
  if (!['zod', 'ajv', 'ipaddr.js'].every(name => existsSync(join(modules, name, 'LICENSE')))) {
    throw Error('Set OOO_HARNESS_TGZ to a trusted local bundle or run ./ooo setup for build dependencies')
  }
  const workspace = createRequire(join(host, 'package.json'))
  const { build } = createRequire(workspace.resolve('tsx'))('esbuild')
  const built = await build({
    absWorkingDir: root, tsconfigRaw: {},
    entryPoints: [join(here, resident ? 'resident.mjs' : 'plugin.mjs')], outfile: join(work, 'index.js'),
    platform: 'node', target: 'node24', format: 'esm', bundle: true, write: false,
    external: ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-tools'], nodePaths: [modules],
    plugins: [{
      name: 'harness-0.3-tools',
      setup(builder) {
        builder.onResolve({ filter: /^\.\/dag-tools\.ts$/ }, () => ({ path: join(here, 'tools.mjs') }))
      },
    }],
  })
  const js = built.outputFiles[0].text
  if (js.includes('TOOL_RUNTIME_SCHEDULER')) throw Error('Unexpected legacy tool import')
  writeFileSync(join(work, 'index.js'), js)
  const manifest = {
    name: resident ? 'dsh-ooo' : 'dsh-ooo-local',
    version: resident ? '0.0.1-alpha.16' : '0.0.1-alpha.12', type: 'module', main: 'index.js',
    private: true, license: 'MIT', engines: { dsh: range },
    peerDependencies: { '@deepseek-ai/dsh-llm': range, '@deepseek-ai/dsh-tools': range },
    dsh: { bundle: { patch: './cordis.patch.yml' } },
  }
  writeFileSync(join(work, 'package.json'), JSON.stringify(manifest, null, 2))
  writeFileSync(join(work, 'cordis.patch.yml'), JSON.stringify([
    { insert: [{ id: resident ? 'ooo-resident' : 'ooo-planner', name: manifest.name }] },
  ]))
  const notices = [join(root, 'LICENSE'), join(host, 'LICENSE'), join(modules, 'zod/LICENSE')]
  const ajv = realpathSync(join(modules, 'ajv'))
  const dependencies = Object.keys(JSON.parse(readFileSync(join(ajv, 'package.json'))).dependencies)
  for (const path of [ajv, join(modules, 'ipaddr.js'), ...dependencies.map(name => join(ajv, '..', name))]) {
    const license = readdirSync(path).find(entry => /^licen[sc]e(\.md)?$/i.test(entry))
    if (!license) throw Error('Missing license for ' + path)
    notices.push(join(path, license))
  }
  writeFileSync(join(work, 'LICENSE'), notices.map(file => readFileSync(file, 'utf8')).join('\n'))
  const file = execFileSync('npm', ['pack', '--offline', '--ignore-scripts', '--silent', '--pack-destination', dir],
    { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir } }).trim()
  return join(dir, file)
}
