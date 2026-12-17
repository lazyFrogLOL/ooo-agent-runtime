// Explicit, billable provider check. The offline suite never includes this file.
import { fileURLToPath } from 'node:url'
import base from './vitest.config.ts'

export default {
  ...base,
  test: {
    ...base.test,
    include: [fileURLToPath(new URL('./tests/request-cache.e2e.ts', import.meta.url))],
  },
}
