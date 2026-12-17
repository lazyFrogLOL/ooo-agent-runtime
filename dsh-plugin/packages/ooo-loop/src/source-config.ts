import { isIP } from 'node:net'
import { z } from 'zod'

const common = {
  name: z.string().min(1).max(80).regex(/^[\p{L}\p{N}._ -]+$/u),
  expectedMs: z.number().int().min(0).max(3_600_000).optional(),
  timeoutMs: z.number().int().min(1).max(300_000).default(30000),
}
const url = z.string().max(2048).refine((raw) => {
  if (!URL.canParse(raw)) return false
  const u = new URL(raw)
  return u.protocol === 'https:' && !u.username && !u.password && !u.port && !u.hash
    && /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname) && !isIP(u.hostname)
    && !/\.(localhost|internal|local|home|lan|invalid|onion)$/i.test(u.hostname)
}, 'expected an explicit public HTTPS URL on port 443')
const path = z.string().max(400).regex(/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*$/)
const source = z.discriminatedUnion('kind', [
  z.strictObject({ ...common, kind: z.literal('web'), url }),
  z.strictObject({ ...common, kind: z.literal('github'),
    repo: z.string().regex(/^[\w-]{1,100}\/[\w-][\w.-]{0,99}$/),
    issue: z.number().int().positive().optional() }),
  z.strictObject({ ...common, kind: z.literal('mcp'), url,
    tool: z.string().regex(/^[\w.-]{1,120}$/), arguments: z.record(z.string(), z.json()) }),
  z.strictObject({ ...common, kind: z.literal('test'), file: path.refine(s => /\.test\.[cm]?js$/.test(s)),
    // Optional local module dependencies for the test process, never directories.
    dataFiles: z.array(path.refine(s => /\.(csv|tsv|json|jsonl|txt)$/.test(s))).max(8).optional(),
    modules: z.array(path.refine(s => /\.[cm]?[jt]s$/.test(s))).max(16).default([]) }),
])
export const SOURCES = z.array(source).max(16)
  .refine(rows => new Set(rows.map(r => r.name)).size === rows.length, 'duplicate source name').default([])
export type Source = z.infer<typeof source>
