import type { ScriptSourceAnalysis, ScriptSourceCharacterEvidenceIssue, ScriptSourceStory } from '@video-studio/shared/script/script-source-document'

import { scriptSourcePassages } from './script-source-map.js'
import { sourceRoleTableDeclarations } from './script-source-role-table.js'

const nameKey = (name: string) => name.normalize('NFKC').trim()
// Only a pair of complete name-shaped labels can be represented as name + alias.
// Ages, lists, nested annotations and explicit unknowns are not alias labels.
// This syntax check never establishes an identity; the model supplies that
// interpretation in one character record, and the independent audit retains it.
export function compoundNames(label: string): [string, string] | undefined {
  const match = /^([^()/]+)\(([^()/]+)\)$/u.exec(label) || /^([^()/]+)\/([^()/]+)$/u.exec(label)
  if (!match) return
  const pair = [match[1]!.trim(), match[2]!.trim()] as [string, string]
  const name = /^[\p{L}\p{M}·・.'’\-]+(?: [\p{L}\p{M}·・.'’\-]+)*$/u
  if (pair.some(value => value.length < 2 || !name.test(value) ||
    /^(?:[零〇一二三四五六七八九十百两]+(?:余|多)?岁(?:半)?|(?:身份|姓名|本名|原名|真名|年龄)(?:不明|不详|未知|待定)|不明|未知|待定)$/u.test(value))) return
  return pair[0] !== pair[1] ? pair : undefined
}

/** Directory mentions and the exact source ranges are alternative evidence.
 * A directory omission must never hide a name actually present in that range.
 * These matches locate names; they do not prove that two names are one person. */
export function createSourceCharacterEvidence(state: Pick<ScriptSourceAnalysis, 'sections'>, source: { content: string }) {
  const sections = state.sections.map(section => ({
    text: source.content.slice(section.offset, section.offset + section.length).normalize('NFKC'),
    names: new Set(section.characters.map(character => character.name.normalize('NFKC').trim())),
  }))
  const matches = new Map<string, number[]>()
  const sectionsFor = (name: string): number[] => {
    const key = name.normalize('NFKC').trim()
    if (!key) return []
    let ids = matches.get(key)
    if (!ids) {
      ids = sections.flatMap((section, id) => section.names.has(key) || section.text.includes(key) ? [id] : [])
      matches.set(key, ids)
    }
    return [...ids]
  }
  const supports = (name: string, sectionIds: number[]) => {
    if (!sectionIds.length || new Set(sectionIds).size !== sectionIds.length ||
      sectionIds.some(id => !Number.isInteger(id) || id < 0 || id >= sections.length)) return false
    const candidates = new Set(sectionsFor(name))
    return sectionIds.some(id => candidates.has(id))
  }
  let roleUnits: Array<{ id: number; offset: number; text: string; line: string; heading: string; sectionId: number;
    table: boolean; declarations: Array<{ name: string; text: string }> }> | undefined
  const indexedRoleUnits = () => {
    if (roleUnits) return roleUnits
    roleUnits = []
    const { declarations, ranges } = sourceRoleTableDeclarations(source.content)
    let sectionId = 0, heading = '', rangeIndex = 0, declarationIndex = 0
    for (const unit of scriptSourcePassages(source.content).flatMap(passage => passage.units)) {
      while (state.sections[sectionId] && unit.offset >= state.sections[sectionId]!.offset + state.sections[sectionId]!.length) {
        sectionId++
        heading = ''
      }
      const section = state.sections[sectionId]
      if (!section || unit.offset < section.offset || unit.offset + unit.text.length > section.offset + section.length) continue
      const line = nameKey(unit.text)
      if (/^#{1,6}\s/.test(line)) heading = line
      const end = unit.offset + unit.text.length
      while (ranges[rangeIndex] && ranges[rangeIndex]!.end <= unit.offset) rangeIndex++
      while (declarations[declarationIndex] && declarations[declarationIndex]!.start < unit.offset) declarationIndex++
      const contained = []
      for (let index = declarationIndex; declarations[index] && declarations[index]!.start < end; index++) {
        const item = declarations[index]!
        if (item.end <= end) contained.push(item)
      }
      roleUnits.push({ ...unit, line, heading, sectionId, declarations: contained,
        table: !!ranges[rangeIndex] && ranges[rangeIndex]!.start < end })
    }
    return roleUnits
  }
  const locateRole = (character: Pick<ScriptSourceStory['characters'][number], 'name' | 'aliases'>,
    role: { text: string; section_ids: number[] }, allowedSections?: ReadonlySet<number>, citedUnit?: number) => {
    const label = nameKey(role.text)
    const names = [character.name, ...character.aliases].map(nameKey).filter(Boolean)
    if (label.length < 2) return
    const matchesRoleValue = (text: string) => text.split(/[、,。;；]/u).some(part => {
      const value = part.trim()
      return value === label || /^([^()]+)\(([^()]+)\)([^()]+)$/u.exec(value)?.slice(2).join('') === label
    })
    const candidates = indexedRoleUnits().filter(unit => {
      if (allowedSections && !allowedSections.has(unit.sectionId)) return false
      if (unit.table) return unit.declarations.some(declaration => names.includes(declaration.name) && matchesRoleValue(declaration.text))
      const { line, heading } = unit
      // Quotes that deny, speculate about or impersonate a role need review.
      if (/(?:并非|不再是|不是|假扮|冒充|自称|疑似|可能是|假如|如果)/u.test(line)) return false
      const roleLine = /^(?:[-*]\s*)?\*{0,2}(?:身份|职业|职位)\*{0,2}\s*:\s*/u.test(line)
      const declaredUnderName = roleLine && names.some(name => heading.includes(name))
      if (declaredUnderName) {
        return matchesRoleValue(line.replace(/^(?:[-*]\s*)?\*{0,2}(?:身份|职业|职位)\*{0,2}\s*:\s*/u, ''))
      }
      // Bind a role in prose to the named person, or to an explicitly named
      // member of a list. A matching job title elsewhere in the scene is insufficient.
      const at = line.indexOf(label)
      if (at === -1) return false
      const before = line.slice(0, at), after = line.slice(at + label.length)
      const titleStartsHere = !before || /(?:[：:，,。；;、\s]|汇报给|通知|交给|告诉|由|向|见到|请|找)$/u.test(before)
      return names.some(name => titleStartsHere && after.startsWith(name) || before.endsWith(name + '(') ||
        ['是', '担任', '曾任', '任职为'].some(verb => before.endsWith(name + verb)) ||
        before.includes('(' + name + ')') && /(?:竟是|原是|是)\s*$/u.test(before) && /^(?:[。；;，,、]|$)/u.test(after) ||
        after.startsWith(':') && after.slice(1).split(/[、,]/u)
          .some(member => member.trim().replace(/[“”「」"。]/gu, '') === name))
    })
    const cited = candidates.filter(unit => citedUnit === undefined ? role.section_ids.includes(unit.sectionId) : unit.id === citedUnit)
    const located = cited[0] ?? (citedUnit === undefined && candidates.length === 1 ? candidates[0] : undefined)
    return located && { section_id: located.sectionId, unit_id: located.id, offset: located.offset, quote: located.text }
  }
  const directoryNames = new Set(state.sections.flatMap(section => section.characters.map(character => nameKey(character.name))))
  const isLikelyOccupationalSuffix = (suffix: string) => {
    // Heuristic: likely occupational if contains common role-indicating suffixes
    // and is not an explicit identity clarification
    const hasRoleIndicator = /(?:长|主|柜|官|员|师|手|者|人|工)$/.test(suffix)
    const notIdentityClarification = !/(?:又名|真名|本名|化名|实为|即为|未知|不详|本人|就是|[,，、;；]|岁)/.test(suffix)
    const reasonableLength = suffix.length >= 2 && suffix.length <= 8
    return hasRoleIndicator && notIdentityClarification && reasonableLength
  }

  const coversDirectoryName = (character: Pick<ScriptSourceStory['characters'][number], 'name' | 'aliases' | 'section_ids' | 'roles'>, target: string) => {
    const key = nameKey(target), names = new Set([character.name, ...character.aliases].map(nameKey))
    if (names.has(key)) return true
    if (!directoryNames.has(key)) return false
    const role = /^([^()/]+)\(([^()/]+)\)$/u.exec(key)
    // Exact head + exact source heading in the record's own cited section.
    // Use heuristic validation for occupational suffixes instead of hardcoded whitelist.
    // This accepts "实习调查员", "副科长", "资深掌柜" etc.
    if (role && isLikelyOccupationalSuffix(role[2]!.trim()) &&
      names.has(role[1]!.trim()) &&
      supports(role[1]!.trim(), character.section_ids) && character.section_ids.some(id => sections[id]?.text.includes(key))) return true
    const pair = compoundNames(key)
    // Do not split targets or combine different characters. The entire label
    // must be literal source in this model record's own cited sections, and
    // both complete spellings must already occur in that same record.
    if (pair && pair.every(name => names.has(name) && supports(name, character.section_ids)) &&
      character.section_ids.some(id => sections[id]?.text.includes(key))) return true

    // Compatibility for saved labels containing an identity pair and a role.
    // Both names and the role must account for the entire literal source label.
    const annotation = /^(.*?)\s*[\p{Ps}\p{Pi}](.+)[\p{Pe}\p{Pf}]$/u.exec(target.trim())
    const annotationHead = annotation && nameKey(annotation[1]!)
    const annotationTail = annotation && nameKey(annotation[2]!)
    const directPair = annotationHead && annotationTail ? compoundNames(annotationHead + '/' + annotationTail) : undefined
    if (directPair?.every(name => names.has(name) && supports(name, character.section_ids)) &&
      character.section_ids.some(id => sections[id]?.text.includes(key))) return true
    const annotatedPair = annotation && compoundNames(annotationHead!)
    if (!annotatedPair?.every(name => names.has(name) && supports(name, character.section_ids))) return false
    for (const role of character.roles || []) {
      const note = nameKey(role.text)
      if (!note || names.has(note) || annotationTail !== note) continue
      if (role.section_ids.some(id => character.section_ids.includes(id) && sections[id]?.text.includes(key))) return true
    }
    return false
  }
  const explicitAliasSection = (characterName: string, alias: string, allowedSections?: ReadonlySet<number>) => {
    const name = nameKey(characterName), alternate = nameKey(alias)
    if (name.length < 2 || alternate.length < 2 || name === alternate) return
    // An explicit paired label in a heading or profile entry is a stronger
    // identity signal than two names appearing in the same paragraph.
    const pair = new Set([name + '/' + alternate, alternate + '/' + name])
    const matches = indexedRoleUnits().filter(({ line, sectionId }) => {
      if (allowedSections && !allowedSections.has(sectionId)) return false
      const label = /^(?:#{1,6}\s+|[-*]\s+)?\*\*([^*]+)\*\*\s*:?\s*$/u.exec(line)?.[1]
        ?? /^#{1,6}\s+([^:]+)$/u.exec(line)?.[1]
      return !!label && pair.has(label.replace(/\([^()]*\)$/, '').trim())
    })
    const ids = [...new Set(matches.map(unit => unit.sectionId))]
    return ids.length === 1 ? ids[0] : undefined
  }
  const describe = (ids: number[]) => ids.slice(0, 8).map(id => `${id}「${state.sections[id]?.title.slice(0, 48) || '未知章节'}」`).join('、') +
    (ids.length > 8 ? `等共 ${ids.length} 处` : '')
  const issue = (taskKey: string, characterName: string, name: string, sectionIds: number[]) => {
    const evidenceIds = sectionsFor(name)
    const details: ScriptSourceCharacterEvidenceIssue = { task_key: taskKey, character_name: characterName, name,
      section_ids: [...sectionIds], evidence_section_ids: evidenceIds }
    const message = `人物任务「${taskKey}」中「${characterName}」的姓名或别名「${name}」没有所引章节的原文或目录证据。` +
      `已引用章节ID：${describe(sectionIds) || '无'}。` + (evidenceIds.length
        ? `可核验该名称的章节ID：${describe(evidenceIds)}。请依据完整原文核对身份关系，修正或补齐真实来源章节；名称出现不代表属于同一人物。`
        : '完整原文与目录中均未找到该名称，请核对名称写法、来源和身份关系。')
    return { message, details }
  }
  return { sectionsFor, supports, coversDirectoryName, issue, locateRole, explicitAliasSection,
    roleReferences: (allowed?: ReadonlySet<number>) => indexedRoleUnits()
      .filter(unit => unit.line && (!allowed || allowed.has(unit.sectionId)))
      .map(unit => ({ unit_id: unit.id, section_id: unit.sectionId, text: unit.text.trim() })),
  }
}
