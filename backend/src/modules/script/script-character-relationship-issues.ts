import type { ColumnContractIssue } from '@video-studio/shared/script/script-column-draft'

/** Deterministic endpoint check for the actual relationship formats used by the
 * stage: headings, numbered/bold entries, table rows, bullets and paragraph
 * labels. Names and aliases are indexed first so separators inside a name (for
 * example 「阿和」) are never guessed as an edge boundary. Free prose without a
 * locatable pair is left alone; it is not evidence for a fabricated endpoint. */
export type CharacterIndex = { byKey: Map<string, Set<string>>; names: string[]; duplicates: Set<string> }

const normalize = (value: string) => value.trim().replace(/\s+/g, '').replace(/[。；;，,]+$/u, '').replace(/^[：:]+|[：:]+$/gu, '')
const heading = (line: string) => line.match(/^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/u)?.[1]
const generic = /^(人物关系|全剧人物关系|关系|人物设定|人物小传|角色关系|主要关系|角色|人物)$/u
const aliasLine = (line: string) => line.match(/^\s*(?:(?:\d+[.、]|[-*+])\s*)?(?:\*\*)?(?:别名|又称|别称)(?:\*\*)?\s*[:：]\s*(.+?)\s*$/u)?.[1]
const separators = /(?:VS|vs|与|和|、|＆|&|—|–|\/)/gu
const separatorRank = (value: string) => ({ '与': 0, '、': 1, '—': 2, '–': 3, '&': 4, '＆': 4, '/': 5, 'VS': 6, 'vs': 6, '和': 7 })[value] ?? 9

function characterEntry(line: string): string | undefined {
  const title = heading(line)
  if (title) return title
  const bold = line.match(/^\s*(?:(?:\d+[.、]|[-*+])\s*)?\*\*(.+?)\*\*\s*(?:[:：].*)?$/u)?.[1]
  if (bold && !/^(?:别名|又称|别称)$/u.test(normalize(bold))) return bold
  return line.match(/^\s*\d+[.、]\s*([^：:，,。]{1,40})\s*[:：]/u)?.[1]
}

export function indexCharacters(content: string | undefined): CharacterIndex {
  const byKey = new Map<string, Set<string>>(), names: string[] = [], duplicates = new Set<string>(), counts = new Map<string, number>()
  if (!content?.trim()) return { byKey, names, duplicates }
  let current: { name: string; aliases: string[] } | undefined
  const register = () => {
    if (!current) return
    const canonical = normalize(current.name.replace(/^\s*\d+[.、]\s*/u, ''))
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
  for (const line of content.split(/\r?\n/)) {
    const entry = characterEntry(line)
    if (entry) {
      register()
      const aliasMatch = entry.match(/^(.*?)[（(]\s*别名\s*[:：]\s*([^）)]+)[）)]\s*$/u)
      const base = (aliasMatch ? aliasMatch[1]! : entry).replace(/^\s*\d+[.、]\s*/u, '')
        .replace(/^\*\*(.+?)\*\*$/u, '$1').trim()
      current = { name: base, aliases: aliasMatch ? aliasMatch[2]!.split(/[、,，;；/]/u).map(item => item.trim()).filter(Boolean) : [] }
      continue
    }
    const alias = aliasLine(line)
    if (alias && current) current.aliases.push(...alias.split(/[、,，;；/]/u).map(item => item.trim()).filter(Boolean))
  }
  register()
  return { byKey, names, duplicates }
}

type Split = { left: string; right: string; rank: number }
function splitCandidates(text: string): Split[] {
  const body = text.replace(/\*\*/gu, '').replace(/^\s*(?:[-*+]\s+|\d+[.、]\s*)/u, '')
    .replace(/^\|/u, '').replace(/\|.*$/u, '').replace(/\s*[：:].*$/u, '').trim()
  if (!body || generic.test(normalize(body))) return []
  const splits: Split[] = []
  for (const found of body.matchAll(separators)) {
    const at = found.index!
    const separator = found[0]
    const left = normalize(body.slice(0, at))
    const right = normalize(body.slice(at + separator.length)).replace(/的?(?:关系线|关系变化|关系)$/u, '')
    if (left && right && left !== right) splits.push({ left, right, rank: separatorRank(separator) })
  }
  return splits
}

function chooseSplit(splits: Split[], index: CharacterIndex, headingEntry = false): [string, string] | null {
  if (!splits.length) return null
  // Prefer a split where both sides are known names/aliases; this resolves
  // 「阿和与林舟」 at 与 rather than at the 和 inside 阿和.
  const known = splits.find(split => index.byKey.has(split.left) && index.byKey.has(split.right))
  if (known) return [known.left, known.right]
  const structural = /^(?:人物关系|关系|冲突|人物|角色|其他|其他人物|主要人物|关系变化)$/u
  const fallback = [...splits].sort((a, b) => a.rank - b.rank)
    .find(split => !structural.test(split.left) && !structural.test(split.right))
  if (!fallback) return null
  // A heading is a pure section title only when one side reads as a section
  // word (「人物关系与冲突」). A heading that names two unknown endpoints
  // (「许宁与阿禾」) is an edge exactly like the same text in a bullet, and is
  // reported instead of being waved through as structure.
  if (headingEntry && index.names.length && !index.byKey.has(fallback.left) && !index.byKey.has(fallback.right)
    && (structural.test(fallback.left) || structural.test(fallback.right))) return null
  return [fallback.left, fallback.right]
}

function tableCells(text: string): string[] | undefined {
  if (!/^\s*\|/u.test(text)) return undefined
  return text.trim().replace(/^\|/u, '').replace(/\|$/u, '').split('|').map(cell => cell.trim())
}

function pairFrom(text: string, index: CharacterIndex, headingEntry = false): [string, string] | null {
  const cells = tableCells(text)
  if (cells) {
    const header = /^(关系|人物|姓名|角色|端点|对方)$/u
    if (cells.some(cell => header.test(normalize(cell)))) return null
    const first = cells[0] ? chooseSplit(splitCandidates(cells[0]), index) : null
    if (first) return first
    return chooseSplit(splitCandidates(`${cells[0] || ''}与${cells[1] || ''}`), index)
  }
  return chooseSplit(splitCandidates(text), index, headingEntry)
}

function entries(content: string, index: CharacterIndex): { pairs: Array<{ index: number; pair: [string, string] }>; missing: number[] } {
  const pairs: Array<{ index: number; pair: [string, string] }> = [], missing: number[] = []
  let slot = 0
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*\|?\s*:?-{3,}/u.test(line)) continue
    const title = heading(line)
    const table = /^\s*\|/u.test(line)
    const bullet = /^\s*[-*+]\s/u.test(line)
    const paragraph = line.match(/^\s*([^：:\n]{1,80})\s*[：:]/u)?.[1]
    const candidate = title || (table || bullet ? line : paragraph)
    if (!candidate) continue
    const pair = pairFrom(candidate, index, Boolean(title))
    if (pair) {
      if (!pairs.some(item => item.pair[0] === pair[0] && item.pair[1] === pair[1])) pairs.push({ index: slot, pair })
      slot++
      continue
    }
    // A heading/table/bullet that names a known character but has no pair is a
    // locatable missing-endpoint entry, not silently ignored prose.
    const cleaned = normalize(candidate.replace(/\*\*/gu, '').replace(/^\s*(?:[-*+]\s+|\d+[.、]\s*)/u, '').replace(/^\|/u, '').replace(/\|.*$/u, ''))
    if ((title || table || bullet) && index.names.some(name => cleaned.includes(name))) { missing.push(slot); slot++ }
  }
  return { pairs, missing }
}

export function relationshipEndpointIssues(charactersContent: string | undefined, relationshipsContent: string | undefined): ColumnContractIssue[] {
  if (!relationshipsContent?.trim()) return []
  const index = indexCharacters(charactersContent)
  const parsed = entries(relationshipsContent, index)
  const issues: ColumnContractIssue[] = []
  for (const slot of parsed.missing) {
    issues.push({ category: 'relationship_endpoint_missing', index: slot, artifact_type: 'relationships',
      message: '关系条目未写出可定位的双方端点；请补成可识别的两个人物或别名，不能直接采用' })
  }
  for (const entry of parsed.pairs) {
    for (const endpoint of entry.pair) {
      const canonical = index.byKey.get(endpoint)
      if (!canonical?.size) {
        issues.push({ category: 'relationship_endpoint_unverified', index: entry.index, artifact_type: 'relationships',
          message: charactersContent?.trim()
            ? `关系端点「${endpoint}」在人物小传或别名中没有依据；请补充小传、改用有依据的别名，或修正该关系`
            : `关系端点「${endpoint}」缺少人物小传或可靠别名依据；请先补齐小传后再采用关系` })
      } else if (canonical.size > 1 || index.duplicates.has([...canonical][0]!)) {
        issues.push({ category: 'relationship_endpoint_ambiguous', index: entry.index, artifact_type: 'relationships',
          message: `关系端点「${endpoint}」对应多个同名人物（${[...canonical].join('、')}），不能自动合并；请写出可定位的身份或修正端点` })
      }
    }
  }
  return issues
}
