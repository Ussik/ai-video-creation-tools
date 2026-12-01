import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addRequestRecoveryFields, removeRequestRecoveryFields } from '../src/infrastructure/database/request-recovery-migration.js'

test('request recovery schema migration is repeatable and reversible', () => {
  const columns = new Set(['project_id', 'state'])
  const indexes = new Set<string>()
  const database = {
    prepare(sql: string) {
      assert.equal(sql, 'PRAGMA table_info(source_model_requests)')
      return { all: () => [...columns].map(name => ({ name })) }
    },
    exec(sql: string) {
      const addColumn = /ALTER TABLE source_model_requests ADD COLUMN ([a-z_]+)/.exec(sql)
      const dropColumn = /ALTER TABLE source_model_requests DROP COLUMN ([a-z_]+)/.exec(sql)
      if (addColumn) columns.add(addColumn[1]!)
      if (dropColumn) columns.delete(dropColumn[1]!)
      if (sql.startsWith('CREATE INDEX')) indexes.add('idx_dispatched_requests')
      if (sql.startsWith('DROP INDEX')) indexes.delete('idx_dispatched_requests')
    },
  }

  addRequestRecoveryFields(database)
  addRequestRecoveryFields(database)
  assert.deepEqual([...columns].sort(), ['dispatched_at', 'expected_completion_ms', 'project_id', 'recovery_strategy', 'state'])
  assert.deepEqual([...indexes], ['idx_dispatched_requests'])

  removeRequestRecoveryFields(database)
  removeRequestRecoveryFields(database)
  assert.deepEqual([...columns].sort(), ['project_id', 'state'])
  assert.deepEqual([...indexes], [])
})
