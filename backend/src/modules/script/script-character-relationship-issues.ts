import type { ColumnContractIssue } from '@video-studio/shared/script/script-column-draft'

/** Deterministic endpoint check for the Markdown relationship format already
 * used by the stage: `## 林舟与阿禾`, a bullet with a pair, or a table row whose
 * first cell names the pair. Free prose without a locatable pair is left alone;
 * it is not evidence for a fabricated endpoint and not silently rewritten. */
export type CharacterIndex = { byKey: Map<string, Set<string>>; names: string[]; duplicates: Set<string> }

const normalize = (value: string) => value.trim().replace(/\s+/g, '').replace(/[。；;，,]+$/u, '')
const heading = (line: string) => line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u)?.[1]
const generic = /^(人物关系|全剧人物关系|关系|人物设定|人物小传|角色关系|主要关系)$/u

export function indexCharacters(content: string | undefined): CharacterIndex {
  const byKey = new Map<string, Set<string>>(), names: string[] = [], duplicates = new Set<string>(), counts = new Map<string, number>()
  if (!content?.trim()) return { byKey, names, duplicates }
  const lines = content.split(/\r?\n/)
  let current: { name: string; aliases: string[] } | undefined
  const register = () => {
    if (!current) return
    const canonical = normalize(current.name)
    if (!canonical || generic.test(canonical)) { current = undefined; return }
    names.push(canonical)
    const count = (counts.get(canonical) || 0) + 1
    counts.set(canonical, count)
    if (count > 1) duplicates.add(canonical)
    for (const name of [current.name, ...current.aliases]) {
      const key = normalize(name)
      if (!key) continue
      const set = byKey.get(key) || new Set<string>()
      set.add(canonical)
      byKey.set(key, set)
    }
    current = undefined
  }
  for (const line of lines) {
    const title = heading(line)
    if (title) {
      register()
      const aliasMatch = title.match(/^(.*?)[（(]\s*别名\s*[:：]\s*([^）)]+)[）)]\s*$/u)
      const base = (aliasMatch ? aliasMatch[1]! : title).replace(/^\s*\d+[.、]\s*/u, '').trim()
      current = { name: base, aliases: aliasMatch ? aliasMatch[2]!.split(/[、,，;；/]/u).map(item => item.trim()).filter(Boolean) : [] }
      continue
    }
    const alias = line.match(/^\s*(?:别名|又称|别称)\s*[:：]\s*(.+?)\s*$/u)?.[1]
    if (alias && current) current.aliases.push(...alias.split(/[、,，;；/]/u).map(item => item.trim()).filter(Boolean))
  }
  register()
  return { byKey, names, duplicates }
}

function pairFrom(text: string): [string, string] | null {
  const cleaned = text.replace(/^\s*(?:[-*+]|\d+[.、])\s*/u, '')
    .replace(/^\|/u, '').replace(/\|.*$/u, '').trim()
  if (!cleaned || generic.test(normalize(cleaned))) return null
  const match = cleaned.match(/^(.+?)\s*(?:与|和|、|＆|&|\/|VS|vs)\s*(.+?)(?:\s*[:：].*)?$/u)
  if (!match) return null
  const left = normalize(match[1]!)
  const right = normalize(match[2]!).replace(/的?(?:关系线|关系变化|关系)$/u, '')
  return left && right && left !== right ? [left, right] : null
}

function entries(content: string): Array<{ index: number; pair: [string, string] }> {
  const found: Array<{ index: number; pair: [string, string] }> = []
  const relationships = content.split(/\r?\n/).filter(line => !/^\s*\|?\s*:?-{3,}/u.test(line))
  for (const line of relationships) {
    const title = heading(line)
    const candidate = title || (/^\s*(?:\||[-*+]\s)/u.test(line) ? line : undefined)
    const pair = candidate ? pairFrom(candidate) : null
    if (!pair) continue
    const index = found.length
    if (!found.some(item => item.pair[0] === pair[0] && item.pair[1] === pair[1])) found.push({ index, pair })
  }
  return found
}

export function relationshipEndpointIssues(charactersContent: string | undefined, relationshipsContent: string | undefined): ColumnContractIssue[] {
  if (!charactersContent?.trim() || !relationshipsContent?.trim()) return []
  const index = indexCharacters(charactersContent)
  const issues: ColumnContractIssue[] = []
  for (const entry of entries(relationshipsContent)) {
    for (const endpoint of entry.pair) {
      const canonical = index.byKey.get(endpoint)
      if (!canonical?.size) {
        issues.push({ category: 'relationship_endpoint_unverified', index: entry.index, artifact_type: 'relationships',
          message: `关系端点「${endpoint}」在人物小传或别名中没有依据；请补充小传、改用有依据的别名，或修正该关系` })
      } else if (canonical.size > 1 || index.duplicates.has([...canonical][0]!)) {
        issues.push({ category: 'relationship_endpoint_ambiguous', index: entry.index, artifact_type: 'relationships',
          message: `关系端点「${endpoint}」对应多个同名人物（${[...canonical].join('、')}），不能自动合并；请写出可定位的身份或修正端点` })
      }
    }
  }
  return issues
}
