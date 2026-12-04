import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canonicalizeSourceMapEvidence, resolveSourceSections, scriptSourcePassages, settleSourceMapPage, sourceDirectorySliceBounds, sourceMapSchema,
  sourcePromptUnits, sourceWorkPlan, validateSourceCoverage, workPassages } from '../src/modules/script/script-source-map.js'

test('canonicalizes duplicate supporting evidence without changing primary evidence', () => {
  const result = sourceMapSchema.parse({
    sections: [{
      start_unit: 0, title: '第一集', episode_number: 1, summary: '林舟回家', continues_previous: false, open_threads: [],
      characters: [{ name: '林舟', description: '回家', evidence: { unit_id: 1, supporting_unit_ids: [1, 2, 2, 3] } }],
      events: [],
    }],
  })
  const canonical = canonicalizeSourceMapEvidence(result)
  assert.deepEqual(canonical.sections[0]!.characters[0]!.evidence, { unit_id: 1, supporting_unit_ids: [2, 3] })
})

test('omits supporting evidence when every support reference duplicates the primary', () => {
  const result = sourceMapSchema.parse({
    sections: [{
      start_unit: 0, title: '第一集', episode_number: 1, summary: '林舟回家', continues_previous: false, open_threads: [],
      characters: [{ name: '林舟', description: '回家', evidence: { unit_id: 1, supporting_unit_ids: [1, 1] } }],
      events: [],
    }],
  })
  assert.deepEqual(canonicalizeSourceMapEvidence(result).sections[0]!.characters[0]!.evidence, { unit_id: 1 })
})

test('resolves a map with duplicate supporting evidence after canonicalization', () => {
  const passages = scriptSourcePassages('林舟回到故乡。')
  const result = sourceMapSchema.parse({
    sections: [{
      start_unit: passages[0]!.units[0]!.id, title: '第一集', episode_number: 1, summary: '林舟回家',
      continues_previous: false, open_threads: [],
      characters: [{ name: '林舟', description: '回家', evidence: { unit_id: passages[0]!.units[0]!.id, supporting_unit_ids: [passages[0]!.units[0]!.id, passages[0]!.units[0]!.id] } }],
      events: [],
    }],
  })
  const resolved = resolveSourceSections(result, passages)
  assert.deepEqual(resolved.problems, [])
  assert.equal(resolved.sections[0]!.characters[0]!.evidence.supporting, undefined)
})

test('dense headings, long paragraphs, episodes and Unicode retain exact source coordinates across output pages', () => {
  for (const content of [
    Array.from({ length: 160 }, (_, index) => `## ${index} 世界规则\r\n### 人物设定\r\n${'江河有灵，😀渡舟。'.repeat(25)}\r\n`).join(''),
    `第1集\n${'😀连续对白。'.repeat(3000)}\n第2集\n终章`,
  ]) {
    const passages = scriptSourcePassages(content), work = sourceWorkPlan(passages)
    assert.equal(passages.map(passage => passage.units.map(unit => unit.text).join('')).join(''), content)
    assert.equal(passages.map(passage => sourcePromptUnits(passage.units).map(unit => unit.text).join('')).join(''), content)
    assert.equal(work.map(item => workPassages(passages, item).map(p => p.content).join('')).join(''), content)
    assert.ok(work.length > 1)
    assert.ok(work.every(item => item.length > 0 && item.length <= sourceDirectorySliceBounds().maximum && item.depth === 0))
    const starts = new Set(passages.flatMap(passage => passage.units.map(unit => unit.offset)))
    let end = 0
    for (const item of work) {
      assert.equal(item.offset, end); assert.ok(starts.has(item.offset)); end += item.length
    }
    assert.equal(end, content.length)
    for (const unit of passages.flatMap(passage => passage.units)) {
      assert.equal(content.slice(unit.offset, unit.offset + unit.text.length), unit.text)
      assert.doesNotMatch(unit.text, /^[\udc00-\udfff]|[\ud800-\udbff]$/)
    }
  }
})

test('short manuscripts keep one output page and long manuscripts have deterministic bounded output windows', () => {
  const bounds = sourceDirectorySliceBounds()
  for (const length of [1, bounds.target, bounds.maximum]) {
    assert.deepEqual(sourceWorkPlan(scriptSourcePassages('文'.repeat(length))), [{ offset: 0, length, depth: 0 }])
  }
  assert.deepEqual(sourceWorkPlan([]), [])
  const content = '文'.repeat(bounds.maximum + 1), passages = scriptSourcePassages(content)
  const work = sourceWorkPlan(passages)
  assert.ok(work.length > 1)
  assert.ok(work.every(item => item.length <= bounds.maximum))
  assert.deepEqual(work, sourceWorkPlan(passages))
})

test('a 65,594-character 59-episode manuscript uses episode boundaries and every completed page contributes exact verified coverage', () => {
  const headings = Array.from({ length: 59 }, (_, id) => `第${id + 1}集\n`)
  const bodyCharacters = 65594 - headings.join('').length
  const ending = '终场，沈月归还信物，城市恢复流动。\n'
  const content = headings.map((heading, id) => {
    const bodyLength = Math.floor(bodyCharacters / headings.length) + (id < bodyCharacters % headings.length ? 1 : 0)
    const suffix = id === headings.length - 1 ? ending : '😀\n \t\n'
    return heading + '林舟与沈月沿旧城寻找信物。\n'.repeat(100).slice(0, bodyLength - suffix.length) + suffix
  }).join('')
  assert.equal(content.length, 65594)
  const passages = scriptSourcePassages(content), work = sourceWorkPlan(passages), bounds = sourceDirectorySliceBounds()
  assert.ok(work.length >= Math.ceil(content.length / bounds.maximum))
  assert.equal(work.map(item => workPassages(passages, item).map(passage => passage.content).join('')).join(''), content)
  const sections = work.flatMap(item => {
    assert.match(content.slice(item.offset), /^第\d+集\n/, 'pages prefer a complete episode heading over a nearby arbitrary passage')
    assert.ok(item.length <= bounds.maximum)
    const selected = workPassages(passages, item), units = selected.flatMap(passage => passage.units)
    const lastEvidence = units.filter(unit => unit.text.trim()).at(-1)!
    const resolved = resolveSourceSections(sourceMapSchema.parse({ sections: [{
      start_unit: units[0]!.id, title: '本页目录', episode_number: null, summary: '保留本页事件', characters: [],
      events: [{ summary: '本页最后的原文事实', evidence: { unit_id: lastEvidence.id } }],
    }] }), selected)
    assert.deepEqual(resolved.problems, [])
    return resolved.sections
  })
  validateSourceCoverage(content, sections)
  assert.match(sections.at(-1)!.events[0]!.evidence.quote, /城市恢复流动/)
  assert.throws(() => validateSourceCoverage(content, sections.filter((_, id) => id !== 1)), /未完整连续覆盖/)
  assert.throws(() => validateSourceCoverage(content, [sections[0]!, ...sections]), /未完整连续覆盖/)
})

test('one very long episode pages on existing passage boundaries without cutting Unicode or whitespace', () => {
  const content = `\n \t第1集\n${'😀连续对白。\n\n \t'.repeat(4000)}终章，完整保留。\n\n`
  const passages = scriptSourcePassages(content), work = sourceWorkPlan(passages), maximum = sourceDirectorySliceBounds().maximum
  const starts = new Set(passages.map(passage => passage.offset))
  assert.ok(work.length >= 3)
  assert.equal(work.map(item => workPassages(passages, item).map(passage => passage.content).join('')).join(''), content)
  for (const item of work) {
    assert.ok(starts.has(item.offset))
    assert.ok(item.length > 0 && item.length <= maximum)
    assert.doesNotMatch(content.slice(item.offset, item.offset + item.length), /^[\udc00-\udfff]|[\ud800-\udbff]$/)
  }
})

test('a heading at the target boundary starts the following output page with its body', () => {
  const target = sourceDirectorySliceBounds().target
  const line = '序幕。\n'
  const whole = line.repeat(Math.floor(target / line.length))
  const rest = target - whole.length
  const opening = whole + (rest ? `${'幕'.repeat(rest - 1)}\n` : '')
  assert.equal(opening.length, target)
  assert.equal(opening.endsWith('\n'), true)
  const content = `${opening}第2集\n${'河岸行动。\n'.repeat(3000)}`
  const passages = scriptSourcePassages(content), work = sourceWorkPlan(passages)
  assert.equal(work[0]!.length, opening.length)
  assert.equal(work[1]!.offset, opening.length)
  assert.match(workPassages(passages, work[1]!).map(passage => passage.content).join(''), /^第2集\n河岸行动/)
  assert.equal(work.map(item => workPassages(passages, item).map(passage => passage.content).join('')).join(''), content)
})

test('compact prompt units preserve whitespace and stable evidence IDs without sending a blank-line ID for every newline', () => {
  const content = '\n\n开场。\n\n\n河岸。\n\n结尾。\n\n'
  const units = scriptSourcePassages(content).flatMap(passage => passage.units), compact = sourcePromptUnits(units)
  assert.equal(compact.map(unit => unit.text).join(''), content)
  assert.ok(compact.length < units.length / 2)
  for (const unit of compact) {
    assert.ok(unit.text.startsWith(units.find(original => original.id === unit.id)!.text))
    assert.equal(unit.text.trimEnd(), units.find(original => original.id === unit.id)!.text.trimEnd())
  }
})

test('local evidence ranges retain exact text without becoming additional source-understanding work', () => {
  const content = '第一句已经分析。第二句还有未完成的内容。第三句结尾。', from = content.indexOf('还有')
  const passages = scriptSourcePassages(content)
  const selected = workPassages(passages, { offset: from, length: content.length - from, depth: 0 })
  assert.equal(selected[0]!.units[0]!.offset, from)
  assert.equal(selected.map(p => p.content).join(''), content.slice(from))
})

test('whole-source semantic maps support more than forty real chapters', () => {
  const content = Array.from({ length: 120 }, (_, index) => `第${index + 1}集\n人物完成本集事件。\n`).join('')
  const passages = scriptSourcePassages(content), units = passages.flatMap(passage => passage.units)
  const sections = units.filter(unit => /^第\d+集/.test(unit.text)).map((unit, index) => ({
    start_unit: unit.id, title: `第${index + 1}集`, summary: '人物完成本集事件', episode_number: index + 1, characters: [], events: [],
  }))
  const resolved = resolveSourceSections(sourceMapSchema.parse({ sections }), passages)
  assert.equal(resolved.sections.length, 120)
  validateSourceCoverage(content, resolved.sections)
})

test('only evidence IDs inside their semantic section can become literal source quotes', () => {
  const content = '主角回到故乡。\n转场：伙伴来到河岸。结尾归还钥匙。', passages = scriptSourcePassages(content)
  const units = passages.flatMap(passage => passage.units), turn = units.find(unit => unit.text.startsWith('转场'))!
  const result = sourceMapSchema.parse({ sections: [
    { start_unit: units[0]!.id, title: '返乡', summary: '主角返乡', episode_number: null, characters: [], events: [{ summary: '返乡', evidence: { unit_id: units[0]!.id } }] },
    { start_unit: turn.id, title: '归还', summary: '伙伴归还钥匙', episode_number: null, characters: [], events: [{ summary: '归还', evidence: { unit_id: units.at(-1)!.id } }] },
  ] })
  const valid = resolveSourceSections(result, passages)
  assert.deepEqual(valid.problems, []); validateSourceCoverage(content, valid.sections)
  assert.equal(valid.sections[1]!.events[0]!.evidence.quote, '结尾归还钥匙。')
  result.sections[0]!.events[0]!.evidence.unit_id = turn.id
  assert.equal(resolveSourceSections(result, passages).problems.length, 1)
  result.sections[0]!.events[0]!.evidence.unit_id = units.find(unit => !unit.text.trim())!.id
  assert.equal(resolveSourceSections(result, passages).problems.length, 1)
  result.sections[1]!.start_unit = result.sections[0]!.start_unit
  assert.throws(() => resolveSourceSections(result, passages), /不能遗漏、重复或重叠/)
  assert.throws(() => validateSourceCoverage(content, valid.sections.slice(0, 1)), /未分析的原文/)
})


test('dense output windows retain exact UTF-16 coverage and stable unit boundaries', () => {
  const content = Array.from({ length: 60 }, (_, i) => `第${i + 1}集 河岸😀\r\n${'林舟寻找伙伴。'.repeat(32)}\r\n`).join('')
  const passages = scriptSourcePassages(content), windows = sourceWorkPlan(passages, true)
  const starts = new Set(passages.flatMap(p => p.units.map(u => u.offset)))
  assert.ok(windows.length > sourceWorkPlan(passages).length)
  assert.deepEqual(sourceWorkPlan(passages, true), windows)
  assert.ok(windows.every(w => w.length > 0 && w.length <= sourceDirectorySliceBounds(true).maximum && starts.has(w.offset)))
  assert.equal(windows.map(w => workPassages(passages, w).map(p => p.content).join('')).join(''), content)
  let end = 0
  for (const window of windows) { assert.equal(window.offset, end); end += window.length }
  assert.equal(end, content.length)
})

test('a page still commits when one quote is missing or ambiguous', () => {
  const content = '林舟回到故乡。铜钥匙只能开锁。林舟回到故乡。'
  const passages = scriptSourcePassages(content)
  const first = passages[0]!.units[0]!
  const settled = settleSourceMapPage({
    sections: [{
      start_unit: first.id, title: '归乡', episode_number: null, summary: '林舟回乡并见到铜钥匙',
      continues_previous: false, open_threads: [],
      characters: [
        { name: '林舟', description: '回到故乡', evidence: { unit_id: first.id } },
        { name: '钥匙', description: '只能开锁', evidence: { quote: '铜钥匙只能开锁' } },
        { name: '重复', description: '摘句重复', evidence: { quote: '林舟回到故乡' } },
      ],
      events: [{ summary: '没有对应摘句', evidence: { quote: '这段原文并不存在' } }],
    }],
  }, passages, passages, 0)
  const names = settled.sections.flatMap(section => section.characters.map(character => character.name))
  assert.deepEqual(names, ['林舟', '钥匙'])
  assert.equal(settled.sections.flatMap(section => section.events).length, 0)
  const adopted = settled.sections.flatMap(section => section.characters).find(character => character.name === '钥匙')!
  assert.equal(adopted.evidence.quote, '铜钥匙只能开锁')
  assert.equal(content.slice(adopted.evidence.offset, adopted.evidence.offset + adopted.evidence.quote.length), '铜钥匙只能开锁')
  assert.equal(settled.pending.length, 2)
  assert.ok(settled.pending.every(item => item.status === 'pending'))
  assert.ok(settled.pending.some(item => item.message.includes('多处')))
  assert.ok(settled.pending.some(item => item.message.includes('没有唯一匹配')))
  validateSourceCoverage(content, settled.sections, content, settled.pending)
})
