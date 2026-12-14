import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

// Isolated SQLite only: the source ledger and the correlation ledger are
// written as the real routes write them, then reconciled through the real view.
const dataDir = await mkdtemp(join(tmpdir(), 'operation-attempt-merge-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { db, initDb, now } = await import('../src/infrastructure/database/db.js')
const {
  beginBusinessOperation, linkOperationAlias, operationCorrelationMetadataForTrace, reconcileOperationCorrelation,
  recordOperationDispatch, recordOperationOutcome, recordOperationSettlement,
} = await import('../src/modules/observability/operation-correlation.js')
const { initSourceAnalysisTaskLedger } = await import('../src/modules/script/source-analysis-task-ledger.js')
initDb()
initSourceAnalysisTaskLedger()
after(async () => { db.close(); await rm(dataDir, { recursive: true, force: true }) })

function project(name: string) {
  const id = `p-${Math.random().toString(36).slice(2)}`
  db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)').run(id, name, now(), now())
  return id
}
function sourceRun(p: string, runId: string, taskId: string) {
  const stamp = now()
  db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(`revision-${runId}`, p, '{}', '正文', 'a'.repeat(64), 'v1', '{}', '{}', stamp)
  db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'ready','{}',?,?)`).run(runId, p, `revision-${runId}`, '{}', 'cfg', 'v1', 'prompt-v1', 'schema-v1', 'validator-v1', stamp, stamp)
  db.prepare(`INSERT INTO analysis_tasks (id,run_id,task_key,kind,input,input_hash,dependencies,budget,priority,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,'source',?,'hash','[]','{}',0,'completed','{}',?,?)`).run(taskId, runId, 'story:1', '{}', stamp, stamp)
}
function ledgerAttempt(taskId: string, id: string, attemptNo: number, provider: string | null, status: string,
  delivery: string | null, context: Record<string, unknown> = {}) {
  db.prepare(`INSERT INTO model_attempts (id,task_id,attempt_no,normalized_input,normalized_input_hash,model_id,contract_version,provider_request_id,status,delivery,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,'model','contract-v1',?,?,?,?,?,?)`).run(id, taskId, attemptNo, '{}', `hash-${id}`, provider, status, delivery,
    JSON.stringify(context), now(), now())
}
function correlated(id: string, requestId: string, options: { dispatch?: boolean; delivery?: string } = {}) {
  if (options.dispatch !== false) recordOperationDispatch(id, { requestId, transportKind: 'text' })
  if (options.delivery) recordOperationSettlement(id, { requestId, delivery: options.delivery, httpStatus: 200 })
}

test('a normalize dispatch absent from the analysis ledger stays one attempt in the view and export', () => {
  const p = project('逐尝试对账项目'), runId = 'merge-run', taskId = 'merge-task'
  sourceRun(p, runId, taskId)
  for (let index = 1; index <= 5; index++) ledgerAttempt(taskId, `ledger-${index}`, index, `provider-${index}`, 'completed', 'completed')
  // A saved-answer read is local reuse: no dispatch, no settlement, no success.
  ledgerAttempt(taskId, 'ledger-local-replay', 6, null, 'completed', 'completed', { local_replay: true })
  const root = beginBusinessOperation({ id: 'merge-root', projectId: p, domain: 'source' })!
  linkOperationAlias(root.id, `source:${runId}`)
  for (let index = 1; index <= 5; index++) correlated(root.id, `provider-${index}`, { delivery: 'completed' })
  // The unified-source normalization call is a real provider dispatch that the
  // analysis ledger never records as an analysis task.
  correlated(root.id, 'normalize-request', { delivery: 'completed' })
  recordOperationOutcome(root.id, { terminalState: 'succeeded' })

  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.model.attempt_count, 7)
  assert.equal(view.model.dispatch_count, 6)
  assert.equal(view.model.settlement_count, 6)
  assert.equal(view.model.model_success_count, 6)
  assert.equal(view.model.reuse_count, 1)
  assert.equal(view.model.legacy_attempt_count, 0)
  assert.equal(view.attempts.filter(item => item.result_reused).length, 1)
  assert.equal(view.attempts.find(item => item.result_reused)!.dispatch, 'not_dispatched')
  assert.equal(view.attempts.find(item => item.result_reused)!.model_success, false)
  const exported = operationCorrelationMetadataForTrace(root.id)!
  assert.equal(exported.model_dispatch_count, view.model.dispatch_count)
  assert.equal(exported.model_settlement_count, view.model.settlement_count)
  assert.equal(exported.model_success_count, view.model.model_success_count)
  assert.equal(exported.reuse_count, view.model.reuse_count)
})

test('attempts merge by identity instead of taking the larger ledger', () => {
  const p = project('合并身份项目'), runId = 'union-run', taskId = 'union-task'
  sourceRun(p, runId, taskId)
  ledgerAttempt(taskId, 'union-a', 1, 'request-a', 'completed', 'completed')
  ledgerAttempt(taskId, 'union-b', 2, 'request-b', 'completed', 'completed')
  const root = beginBusinessOperation({ id: 'union-root', projectId: p, domain: 'source' })!
  linkOperationAlias(root.id, `source:${runId}`)
  correlated(root.id, 'request-b', { delivery: 'completed' })
  correlated(root.id, 'request-c', { delivery: 'completed' })
  const view = reconcileOperationCorrelation(root.id)!
  // request-b appears in both ledgers once; a and c are disjoint evidence.
  assert.equal(view.model.attempt_count, 3)
  assert.equal(view.model.dispatch_count, 3)
  assert.equal(view.model.model_success_count, 3)
  assert.deepEqual(view.attempts.map(item => item.request_id).sort(), ['request-a', 'request-b', 'request-c'])
})

test('unknown delivery and cancellation stay explicit while local reuse is not a model success', () => {
  const p = project('未知与取消项目'), runId = 'unknown-run', taskId = 'unknown-task'
  sourceRun(p, runId, taskId)
  ledgerAttempt(taskId, 'unknown-attempt', 1, null, 'failed', null)
  ledgerAttempt(taskId, 'reused-attempt', 2, null, 'completed', 'completed', { local_replay: true })
  const root = beginBusinessOperation({ id: 'unknown-root', projectId: p, domain: 'source' })!
  linkOperationAlias(root.id, `source:${runId}`)
  recordOperationOutcome(root.id, { terminalState: 'cancelled', termination: 'cancelled' })
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.terminal.state, 'cancelled'); assert.equal(view.terminal.business_success, false)
  assert.equal(view.model.dispatch_count, 0); assert.equal(view.model.model_success_count, 0)
  assert.equal(view.model.unknown_dispatch_count, 1)
  assert.equal(view.model.reuse_count, 1)
  assert.ok(view.unknown_facts.includes('dispatch_evidence_missing'))
  assert.ok(view.unknown_facts.includes('zero_dispatch_success') === false)
})

test('a settled unknown delivery stays unknown and never becomes a model success', () => {
  const p = project('未知投递项目')
  const root = beginBusinessOperation({ id: 'delivery-unknown-root', projectId: p, domain: 'source' })!
  recordOperationDispatch(root.id, { requestId: 'delivery-unknown', transportKind: 'text' })
  recordOperationSettlement(root.id, { requestId: 'delivery-unknown', delivery: 'unknown', failureReason: 'disconnected' })
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.model.dispatch_count, 1)
  assert.equal(view.model.model_success_count, 0)
  assert.equal(view.attempts[0]!.delivery, 'unknown')
  assert.equal(view.attempts[0]!.failure, 'disconnected')
})
