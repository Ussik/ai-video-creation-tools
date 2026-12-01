import { createHash } from 'node:crypto'

/** IDs are bound to the caller's frozen scope and to exact source text. */
export function modelEvidenceReferences(scope: unknown, values: readonly string[], limit = 3000) {
  if (!Number.isSafeInteger(limit) || limit < 2) throw new RangeError('证据片段长度无效')
  const references = new Map<string, string>()
  const scopeHash = createHash('sha256').update(JSON.stringify(scope)).digest('hex')
  for (const value of new Set(values)) {
    for (const line of value.matchAll(/[^\r\n]+/g)) {
      const quote = line[0].trim()
      for (let start = 0; start < quote.length;) {
        let end = Math.min(start + limit, quote.length)
        if (end < quote.length && /[\uD800-\uDBFF]/u.test(quote[end - 1]!)) end--
        const fragment = quote.slice(start, end)
        const id = 'src_' + createHash('sha256').update(JSON.stringify([scopeHash, fragment])).digest('hex').slice(0, 20)
        references.set(id, fragment)
        start = end
      }
    }
  }
  return {
    entries: [...references].map(([ref_id, quote]) => ({ ref_id, quote })),
    resolve: (refId: string) => references.get(refId),
  }
}
