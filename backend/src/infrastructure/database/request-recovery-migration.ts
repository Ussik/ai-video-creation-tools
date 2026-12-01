/** SQLite migration used by initSourceModelRecovery. The application has no
 * external migration runner, so this function is intentionally idempotent. */
export function addRequestRecoveryFields(database: {
  prepare(sql: string): { all(): unknown[] }
  exec(sql: string): void
}): void {
  const columns = database.prepare('PRAGMA table_info(source_model_requests)').all() as Array<{ name: string }>
  if (!columns.some(column => column.name === 'dispatched_at')) database.exec('ALTER TABLE source_model_requests ADD COLUMN dispatched_at INTEGER')
  if (!columns.some(column => column.name === 'expected_completion_ms')) database.exec('ALTER TABLE source_model_requests ADD COLUMN expected_completion_ms INTEGER')
  if (!columns.some(column => column.name === 'recovery_strategy')) database.exec('ALTER TABLE source_model_requests ADD COLUMN recovery_strategy TEXT')
  database.exec("CREATE INDEX IF NOT EXISTS idx_dispatched_requests ON source_model_requests(state, dispatched_at) WHERE state='dispatched'")
}

export function removeRequestRecoveryFields(database: {
  prepare(sql: string): { all(): unknown[] }
  exec(sql: string): void
}): void {
  const columns = database.prepare('PRAGMA table_info(source_model_requests)').all() as Array<{ name: string }>
  database.exec('DROP INDEX IF EXISTS idx_dispatched_requests')
  if (columns.some(column => column.name === 'recovery_strategy')) database.exec('ALTER TABLE source_model_requests DROP COLUMN recovery_strategy')
  if (columns.some(column => column.name === 'expected_completion_ms')) database.exec('ALTER TABLE source_model_requests DROP COLUMN expected_completion_ms')
  if (columns.some(column => column.name === 'dispatched_at')) database.exec('ALTER TABLE source_model_requests DROP COLUMN dispatched_at')
}
