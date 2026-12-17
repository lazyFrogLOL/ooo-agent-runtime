// Parse first, then inspect the original key tokens: JSON.parse alone silently
// overwrites duplicates, even when two differently escaped keys decode alike.
export function parseAnswer(raw: string): unknown {
  const result: unknown = JSON.parse(raw)
  const stack: Set<string>[] = []
  for (const m of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:?|[{}]/gu)) {
    const token = m[0]
    if (token === '{') stack.push(new Set())
    else if (token === '}') stack.pop()
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1)) as string
      const keys = stack.at(-1)
      if (!keys) throw new Error('unexpected key')
      if (keys.has(key)) throw new Error('duplicate key')
      keys.add(key)
    }
  }
  return result
}
