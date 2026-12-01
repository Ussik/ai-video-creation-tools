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
