import assert from 'node:assert/strict'
import { test } from 'node:test'
import { normalizePagedResponse } from '../src/modules/script/script-review-pagination.js'

test('directory continuation retains entries without inferring that a short batch is complete', () => {
  const items = [{ id: 1 }, { id: 2 }]
  assert.deepEqual(normalizePagedResponse({ items }), { items, complete: false })
  assert.deepEqual(normalizePagedResponse({ items, complete: true }), { items, complete: true })
  assert.deepEqual(normalizePagedResponse({ items: [] }), { items: [] })
  assert.deepEqual(normalizePagedResponse({ items, complete: 'true' }), { items, complete: 'true' })
})
