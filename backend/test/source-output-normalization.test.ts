import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizeSourceOutput } from '../src/modules/generation/source-output-normalization.js'

test('source contracts recover only known serialized array fields', () => {
  const characters = [{ name: '林清晏' }]
  assert.deepEqual(normalizeSourceOutput('script_source_story_characters', { characters: JSON.stringify(characters), description: '[1]' }), {
    characters, description: '[1]',
  })
  assert.deepEqual(normalizeSourceOutput('script_source_map_page', { items: JSON.stringify([{ start_unit: 1 }]) }), {
    items: [{ start_unit: 1, continues_previous: false, open_threads: [] }],
  })
  assert.deepEqual(normalizeSourceOutput('script_source_story_characters', { characters: 'not-json' }), {
    characters: 'not-json',
  })
})

test('directory page entries drop undefined fields and do not promote item complete', () => {
  const page = normalizeSourceOutput('script_source_map_page', {
    items: [{
      start_unit: 1, title: '第一场', episode_number: null, summary: '林舟找到钥匙',
      characters: [{ name: '沈月', description: '接过钥匙的人', nickname: '月', evidence: { unit_id: 1, note: 'x' } }],
      events: [],
      knowledge: [{
        category: 'identity', statement: '钥匙属于沈月', kind: 'fact', holder: null, status: 'confirmed',
        at_unit_id: 1, unit_ids: [1], extra: true,
        updates: [{ status: 'confirmed', at_unit_id: 2, unit_ids: [2], aside: 1 }],
      }],
      complete: true, __drop_ignore: 1, made_up: 'x',
    }],
    complete: false,
    debug_note: 'page flag stays',
  }) as { items: Array<Record<string, unknown>>; complete: boolean; debug_note: string }
  assert.equal(page.complete, false)
  assert.equal(page.debug_note, 'page flag stays')
  const item = page.items[0]!
  assert.equal(item.complete, undefined)
  assert.equal(item.__drop_ignore, undefined)
  assert.equal(item.made_up, undefined)
  assert.equal(item.episode_number, null)
  const character = (item.characters as Array<Record<string, unknown>>)[0]!
  assert.equal(character.nickname, undefined)
  assert.deepEqual(character.evidence, { unit_id: 1 })
  const knowledge = (item.knowledge as Array<Record<string, unknown>>)[0]!
  assert.equal(knowledge.extra, undefined)
  assert.equal(knowledge.statement, '钥匙属于沈月')
  assert.equal(knowledge.holder, null)
  assert.deepEqual(knowledge.updates, [{ status: 'confirmed', at_unit_id: 2, unit_ids: [2] }])
})

test('full directory sections keep unknown fields for the repair planner', () => {
  assert.deepEqual(normalizeSourceOutput('script_source_map', {
    sections: [{ start_unit: 1, complete: true, __drop_ignore: 1 }],
  }), {
    sections: [{ start_unit: 1, complete: true, __drop_ignore: 1, continues_previous: false, open_threads: [] }],
  })
})
