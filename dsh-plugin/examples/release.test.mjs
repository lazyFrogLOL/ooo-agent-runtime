import { test } from 'node:test'
import { readFileSync } from 'node:fs'

test('select the report by major version', () => {
  const { version } = JSON.parse(readFileSync('dsh-plugin/examples/manifest.json', 'utf8'))
  const report = Number(version.split('.')[0]) >= 12 ? 'current' : 'legacy'
  console.log(JSON.stringify({ version, report }))
})
