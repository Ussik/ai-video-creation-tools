import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScriptSourceAnalysis, ScriptSourceSection } from '@video-studio/shared/script/script-source-document'
import { createSourceCharacterEvidence } from '../src/modules/script/script-source-character-evidence.js'

function fixture(entries: Array<{ title: string; text: string; names?: string[] }>) {
  let content = ''
  const sections: ScriptSourceSection[] = entries.map(entry => {
    const offset = content.length
    content += entry.text
    return {
      offset, length: entry.text.length, title: entry.title, episode_number: null, summary: '', events: [],
      characters: (entry.names || []).map(name => ({ name, description: '', evidence: { offset, quote: entry.text } })),
    }
  })
  const state: Pick<ScriptSourceAnalysis, 'sections'> = { sections }
  return { state, source: { content }, evidence: createSourceCharacterEvidence(state, { content }) }
}

test('a known name remains supported by cited original text when the directory records it only in another chapter', () => {
  const { evidence } = fixture([
    { title: '第一集', text: '赵缜：我来带路。', names: ['赵师傅', '赵缜'] },
    { title: '第二集', text: '程晏：赵师傅，左轮给我。', names: ['程晏'] },
  ])
  assert.deepEqual(evidence.sectionsFor('赵师傅'), [0, 1])
  assert.equal(evidence.supports('赵师傅', [1]), true)
})

test('original text supports a name omitted from every directory entry', () => {
  const { evidence } = fixture([
    { title: '前章', text: '程晏检查轮轴。', names: ['程晏'] },
    { title: '后章', text: '赵师傅：把工具递给我。' },
  ])
  assert.deepEqual(evidence.sectionsFor('赵师傅'), [1])
  assert.equal(evidence.supports('赵师傅', [1]), true)
})

test('a legal directory association remains valid even when the section body uses a different address', () => {
  const { evidence } = fixture([
    { title: '维修棚', text: '师傅转过身，示意众人离开。', names: ['赵缜'] },
  ])
  assert.equal(evidence.supports('赵缜', [0]), true)
  assert.deepEqual(evidence.sectionsFor('赵缜'), [0])
})

test('wrong citations fail and diagnostics identify available evidence without treating missing citations as invention', () => {
  const { evidence } = fixture([
    { title: '轮轴交接', text: '程晏：赵师傅，左轮给我。' },
    { title: '夜间医院', text: '闻溪等待检查结果。', names: ['闻溪'] },
    { title: '独立回路', text: '程晏：赵师傅，哪条是原本的独立回路？' },
  ])
  assert.equal(evidence.supports('赵师傅', [1]), false)
  const issue = evidence.issue('characters:2', '赵缜', '赵师傅', [1])
  assert.deepEqual(issue.details, {
    task_key: 'characters:2', character_name: '赵缜', name: '赵师傅', section_ids: [1], evidence_section_ids: [0, 2],
  })
  for (const expected of ['characters:2', '赵缜', '赵师傅', '夜间医院', '轮轴交接', '独立回路']) {
    assert.ok(issue.message.includes(expected), `missing diagnostic context: ${expected}`)
  }
  assert.doesNotMatch(issue.message, /凭空|编造|虚构/)
})

test('a name with no directory or original-text evidence reports an empty evidence location list', () => {
  const { evidence } = fixture([{ title: '开篇', text: '程晏进入维修棚。', names: ['程晏'] }])
  assert.equal(evidence.supports('凭空新增的人名', [0]), false)
  assert.deepEqual(evidence.sectionsFor('凭空新增的人名'), [])
  const issue = evidence.issue('characters:0', '程晏', '凭空新增的人名', [0])
  assert.deepEqual(issue.details.evidence_section_ids, [])
  assert.match(issue.message, /未找到|没有找到|未检出|未发现|无可核验|没有可核验/)
})

test('NFKC normalization supports matching both directory names and original-text names', () => {
  const { evidence } = fixture([
    { title: '目录称呼', text: '技师整理仪器。', names: ['Ａｌｉｃｅ'] },
    { title: '原文称呼', text: 'Ａｌｉｃｅ：先断电。' },
  ])
  assert.deepEqual(evidence.sectionsFor('Alice'), [0, 1])
  assert.deepEqual(evidence.sectionsFor('  Ａｌｉｃｅ  '), [0, 1])
  assert.equal(evidence.supports('Alice', [0]), true)
  assert.equal(evidence.supports('Ａｌｉｃｅ', [1]), true)
})

test('invalid chapter IDs and empty references cannot establish evidence', () => {
  const { evidence } = fixture([{ title: '开篇', text: '赵师傅进入维修棚。' }])
  for (const sectionIds of [[], [-1], [1], [999], [0.5], [Number.NaN]]) {
    assert.equal(evidence.supports('赵师傅', sectionIds), false, `unexpected support for ${JSON.stringify(sectionIds)}`)
  }
})

test('every alias must have its own cited evidence rather than inheriting support from the canonical name', () => {
  const { evidence } = fixture([
    { title: '正式称呼', text: '赵缜推开维修棚。', names: ['赵缜'] },
    { title: '口头称呼', text: '程晏：赵师傅，哪条是独立回路？' },
  ])
  assert.equal(evidence.supports('赵缜', [0]), true)
  assert.equal(evidence.supports('赵师傅', [0]), false)
  assert.equal(evidence.supports('赵师傅', [0, 1]), true)
  assert.equal(evidence.supports('老赵头', [0, 1]), false)
})

test('evidence indexing is isolated by name and cannot make another character pass', () => {
  const { evidence } = fixture([
    { title: '程晏行动', text: '程晏进入医院。', names: ['程晏'] },
    { title: '闻溪行动', text: '闻溪离开医院。', names: ['闻溪'] },
  ])
  assert.deepEqual(evidence.sectionsFor('程晏'), [0])
  assert.equal(evidence.supports('闻溪', [0]), false)
  assert.deepEqual(evidence.sectionsFor('闻溪'), [1])
  assert.equal(evidence.supports('程晏', [1]), false)
  assert.deepEqual(evidence.sectionsFor('不存在的人'), [])
})

test('matches must occur inside a real section and empty normalized names never count as evidence', () => {
  const { evidence } = fixture([
    { title: '前章', text: '信上只留下赵' },
    { title: '后章', text: '师傅两个字。' },
  ])
  assert.deepEqual(evidence.sectionsFor('赵师傅'), [])
  assert.equal(evidence.supports('赵师傅', [0, 1]), false)
  assert.deepEqual(evidence.sectionsFor('  '), [])
  assert.equal(evidence.supports('', [0]), false)
})

test('evidence locations are deterministic, deduplicated and returned without exposing mutable cached arrays', () => {
  const { evidence } = fixture([
    { title: '第一集', text: '赵师傅：收到。赵师傅转身。', names: ['赵师傅', '赵师傅'] },
    { title: '第二集', text: '赵师傅归还工具。', names: ['赵师傅'] },
  ])
  const ids = evidence.sectionsFor('赵师傅')
  assert.deepEqual(ids, [0, 1])
  ids.push(999)
  assert.deepEqual(evidence.sectionsFor('赵师傅'), [0, 1])
  assert.equal(evidence.supports('赵师傅', [999]), false)
})

test('a supported occupational abbreviation resolves to the original unit and corrects a stale chapter', () => {
  const { source, evidence } = fixture([
    { title: '人物设定', text: '### 林清晏\n- **身份**：民俗民调专案组（第七科）实习调查员、民俗学研究生。\n' },
    { title: '后章', text: '沈国栋担任第七科科长。\n林清晏出现在调查现场。\n' },
  ])
  const person = { name: '林清晏', aliases: [] }
  const match = evidence.locateRole(person, { text: '第七科实习调查员', section_ids: [1] })
  assert.equal(match?.section_id, 0)
  assert.equal(match?.quote, source.content.slice(match!.offset, match!.offset + match!.quote.length))
  assert.match(match!.quote, /民俗民调专案组（第七科）实习调查员/)
  assert.equal(evidence.locateRole(person, { text: '第七科科长', section_ids: [1] }), undefined)
  assert.equal(evidence.locateRole(person, { text: '第七科实习调查员', section_ids: [0] }, new Set([1])), undefined)
  assert.deepEqual(evidence.locateRole(person, { text: '第七科实习调查员', section_ids: [] }, undefined, match!.unit_id), match)
  assert.equal(evidence.locateRole(person, { text: '第七科实习调查员', section_ids: [0] }, undefined, match!.unit_id + 1), undefined)
})

test('a profile naming the same character twice can repair missing alias evidence without merging co-occurrences', () => {
  const { evidence } = fixture([
    { title: '人物设定', text: '- **黑水龙王/九门尸魁（幕后大Boss）**：\n' },
    { title: '对话', text: '九门尸魁遇见了沈国栋。\n' },
  ])
  assert.equal(evidence.explicitAliasSection('九门尸魁', '黑水龙王'), 0)
  assert.equal(evidence.explicitAliasSection('黑水龙王', '九门尸魁'), 0)
  assert.equal(evidence.explicitAliasSection('九门尸魁', '沈国栋'), undefined)
  assert.equal(evidence.explicitAliasSection('九门尸魁', '黑水龙王', new Set([1])), undefined)
})

test('a Markdown identity comparison binds the declaration to its own project and source unit', () => {
  const row = '| **主角身份** | **前任港务长“顾川”**。旧稿说明。 | **末代巡灯使兼守钟人“顾川”**。他刚接任，旁人可能是帮手。 |\n'
  const { source, evidence } = fixture([{ title: '项目设定', text:
    '| 要素 | 原参考剧本 | 本剧原创设计 |\n| :--- | :--- | :--- |\n' + row }])
  const character = { name: '顾川', aliases: [] }
  const role = { text: '末代巡灯使兼守钟人', section_ids: [0] }
  const match = evidence.locateRole(character, role)
  assert.ok(match)
  assert.equal(match.quote, source.content.slice(match.offset, match.offset + match.quote.length))
  assert.match(match.quote, /末代巡灯使兼守钟人“顾川”/)
  assert.deepEqual(evidence.locateRole(character, role, new Set([0]), match.unit_id), match)
  assert.equal(evidence.locateRole(character, role, new Set([0]), match.unit_id - 1), undefined)
  assert.equal(evidence.locateRole(character, { text: '前任港务长', section_ids: [0] }), undefined)
  assert.equal(evidence.locateRole(character, { text: '守钟人', section_ids: [0] }), undefined)
})

test('only explicit role columns and complete name cells bind table identities', () => {
  const text = '姓名 | 身份 | 备注\n--- | --- | ---\n' +
    '| 顾川 | **守灯人** | 桑宁是守灯人 |\n| 桑宁 | 可能是守灯人 | |\n' +
    '| 小川 | 引路人 | |\n| 顾川、桑宁 | 巡河官 | |\n'
  const { evidence } = fixture([{ title: '人物表', text }])
  assert.ok(evidence.locateRole({ name: '顾川', aliases: [] }, { text: '守灯人', section_ids: [0] }))
  assert.ok(evidence.locateRole({ name: '顾川', aliases: ['小川'] }, { text: '引路人', section_ids: [0] }))
  assert.equal(evidence.locateRole({ name: '桑宁', aliases: [] }, { text: '守灯人', section_ids: [0] }), undefined)
  assert.equal(evidence.locateRole({ name: '顾川', aliases: [] }, { text: '巡河官', section_ids: [0] }), undefined)
})
