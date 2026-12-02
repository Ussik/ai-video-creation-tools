import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { ScriptSourceAnalysis } from '@video-studio/shared/script/script-source-document'

const dataDir = await mkdtemp(join(tmpdir(), 'studio-source-consistency-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { db, initDb, newId, now, run } = await import('../src/infrastructure/database/db.js')
const ledger = await import('../src/modules/script/source-analysis-task-ledger.js')
const { readSourceAnalysisConsistency, readSourceAnalysisAttemptTrace } = await import('../src/modules/script/source-analysis-consistency.js')
const { initSourceModelRecovery, sourceModelRecovery } = await import('../src/modules/script/source-model-recovery.js')
const { notifyTextRequest } = await import('../src/infrastructure/providers/text-request-plan.js')
initDb()
after(async () => { db.close(); await rm(dataDir, { recursive: true, force: true }) })

const kinds = ['overview', 'directory', 'characters', 'characters_merge', 'timeline',
  'threads', 'uncertainties', 'fact_verify', 'fact_supplement']
const keys = kinds.map(kind => kind === 'overview' ? kind : `${kind}:0`)

function fixture() {
  const projectId = newId(), runId = newId(), stamp = now()
  const content = '林舟回家。'
  run('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)', projectId, 'consistency', stamp, stamp)
  run('INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)', projectId, 'script.txt', content, stamp)
  const snapshot: ScriptSourceAnalysis = { id: runId, status: 'running', source_version: 'v1', model_id: 'synthetic',
    completed_chunks: 0, total_chunks: 1, sections: [], updated_at: stamp, error: null,
    story_work: { input_hash: 'fixture', tasks: keys.filter(key => key !== 'directory:0').map(key => ({ key })) } }
  const persist = () => run(`INSERT OR REPLACE INTO script_source_analyses
    (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)`,
    projectId, runId, snapshot.source_version, snapshot.status, JSON.stringify(snapshot), stamp)
  const createRun = (id = runId) => {
    const sourceRevisionId = ledger.createSourceRevision({ projectId, sourceRef: { source_version: 'v1' },
      extractedText: content, parserVersion: 'v1' })
    return ledger.createAnalysisRun({ id, projectId, sourceRevisionId, config: {},
      parserVersion: 'v1', promptVersion: 'v1', schemaVersion: 'v1', validatorVersion: 'v1' })
  }
  const read = () => readSourceAnalysisConsistency(projectId, runId)!
  return { projectId, runId, snapshot, persist, createRun, read }
}

function commit(taskId: string, attemptId: string, leaseVersion: number, kind: string) {
  const response = ledger.responseArtifactForAttempt(attemptId)!
  const report = ledger.saveValidationReport({ attemptId, responseArtifactId: response.id, validatorVersion: 'v1', passed: true })
  return ledger.commitAnalysisArtifact({ taskId, responseArtifactId: response.id, validationReportId: report, artifactType: kind,
    value: JSON.parse(response.payload), provenance: [{ section_id: 0 }], workerId: 'worker', expectedLeaseVersion: leaseVersion })
}

test('reads a legacy-only snapshot without initializing the task ledger', () => {
  const f = fixture()
  f.snapshot.completed_chunks = 1
  f.persist()
  db.pragma('query_only = ON')
  try {
    const report = f.read()
    assert.equal(report.legacy?.completedDirectoryPages, 1)
    assert.equal(report.ledgerStatus, null)
    assert.equal(report.readiness.readyAll, false)
    assert.deepEqual(report.diagnostics.slice(0, 1), [{ code: 'ledger_run_missing' }])
    assert.equal(readSourceAnalysisAttemptTrace(f.projectId, 'no-attempt'), undefined)
  } finally { db.pragma('query_only = OFF') }
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='analysis_runs'").get(), undefined)
})

test('all nine task kinds report ready, partial, blocked, and recovery with independent sibling artifacts', () => {
  const f = fixture()
  f.createRun()
  f.persist()
  ledger.updateAnalysisRunStatus(f.runId, 'running')
  const tasks = kinds.map((kind, index) => ({
    kind, key: keys[index]!,
    id: ledger.ensureAnalysisTask({ runId: f.runId, kind, taskKey: keys[index]!, input: { batch: 0 } }),
  }))
  for (const { kind, key, id } of tasks) {
    ledger.updateAnalysisTaskStatus(f.runId, key, 'blocked')
    const report = f.read()
    assert.equal(report.byKind[kind]!.blocked, 1)
    assert.ok(report.diagnostics.some(issue => issue.code === 'task_blocked_mismatch' && issue.taskKey === key))
    const lease = ledger.acquireAnalysisTaskLease(id, 'worker')!
    const attempt = ledger.createModelAttempt({ taskId: id, normalizedInput: { batch: 0 }, modelId: 'synthetic', contractVersion: 'v1' })
    ledger.recordModelAttemptState(attempt.id, 'unknown')
    const pending = f.read().byKind[kind]!
    assert.equal(pending.unknown, 1)
    assert.equal(pending.needsRecovery, true)
    assert.equal(pending.readyAll, false)
    ledger.saveResponseArtifact({ attemptId: attempt.id, payload: '{"value":"accepted"}', complete: true, reconciled: true })
    commit(id, attempt.id, lease, kind)
    const legacyTask = f.snapshot.story_work!.tasks.find(task => task.key === key)
    if (legacyTask) legacyTask.result = { value: 'accepted' }
    else f.snapshot.completed_chunks = 1
    f.persist()
    assert.equal(f.read().byKind[kind]!.readyAll, true)
  }
  const ready = f.read()
  assert.equal(ready.readiness.artifacts, 9)
  assert.equal(ready.readiness.readyAll, true)
  assert.deepEqual(ready.diagnostics, [])

  for (const { kind, key } of tasks) {
    const siblingKey = `${key}:sibling`
    const sibling = ledger.ensureAnalysisTask({ runId: f.runId, kind, taskKey: siblingKey, input: { batch: 1 } })
    ledger.updateAnalysisTaskStatus(f.runId, siblingKey, 'blocked')
    const summary = f.read().byKind[kind]!
    assert.equal(summary.partial, true)
    assert.equal(summary.ready, 1)
    assert.equal(summary.currentArtifacts, 1)
    assert.equal(summary.blocked, 1)
    const attempt = ledger.createModelAttempt({ taskId: sibling, normalizedInput: {}, modelId: 'synthetic', contractVersion: 'v1' })
    ledger.recordModelAttemptState(attempt.id, 'unknown')
    assert.equal(f.read().byKind[kind]!.needsRecovery, true)
  }
  assert.equal(f.read().readiness.ready, 9)
  assert.equal(f.read().readiness.partial, true)
  assert.equal(f.read().readiness.unknown, 9)
})

test('diagnoses missing artifacts, legacy unknown checkpoints, and compacted story snapshots', () => {
  const f = fixture()
  f.createRun()
  ledger.ensureAnalysisTask({ runId: f.runId, kind: 'directory', taskKey: 'directory:0', input: {} })
  ledger.updateAnalysisTaskStatus(f.runId, 'directory:0', 'ready')
  f.snapshot.completed_chunks = 1
  f.snapshot.status = 'ready'
  f.snapshot.story_work!.tasks[0]!.output_candidate = { context_hash: 'binding', checkpoint: {
    input_hash: 'input', initial_started: { input_hash: 'input', intent_id: 'intent' },
  } }
  f.persist()
  db.pragma('query_only = ON')
  try {
    const report = f.read()
    assert.equal(report.recovery.unknownCheckpoints, 1)
    assert.equal(report.readiness.needsRecovery, true)
    assert.ok(report.diagnostics.some(issue => issue.code === 'ready_task_missing_artifact' && issue.taskKey === 'directory:0'))
    assert.ok(report.diagnostics.some(issue => issue.code === 'run_status_mismatch'))
    assert.ok(report.diagnostics.some(issue => issue.code === 'legacy_ready_with_incomplete_ledger'))
    assert.equal(readSourceAnalysisConsistency('another project', f.runId), null)
  } finally { db.pragma('query_only = OFF') }
  delete f.snapshot.story_work
  f.persist()
  assert.equal(f.read().legacy?.storyTasksAvailable, false)
  assert.equal(f.read().diagnostics.some(issue => issue.taskKey === 'overview'), false)
})

test('traces a dispatched attempt and observes complete replay and an unknown single-POST barrier', async () => {
  initSourceModelRecovery()
  const f = fixture()
  f.createRun()
  const taskKey = 'fact_verify:0'
  const taskId = ledger.ensureAnalysisTask({ runId: f.runId, kind: 'fact_verify', taskKey, input: {} })
  const signal = new AbortController().signal
  const contract = { name: 'script_source_story_fact_verify', schema: {} }
  const identity = { source: 'consistency', model: 'synthetic' }
  const normalizedInput = { prompt: 'complete' }
  const lease = ledger.acquireAnalysisTaskLease(taskId, 'worker')!
  const attempt = ledger.createModelAttempt({ taskId, normalizedInput, modelId: 'synthetic', contractVersion: 'v1' })
  let posts = 0
  const provider = async (_project: string, _model: string, prompt: string) => {
    posts++
    notifyTextRequest('dispatch', { request_id: `provider-${posts}`, delivery: 'unknown' })
    if (prompt === 'lost') throw new Error('connection lost after dispatch')
    notifyTextRequest('metrics', { request_id: `provider-${posts}`, delivery: 'completed' })
    return '{"verdicts":[]}'
  }
  const makeRecovery = (attemptId: string) => sourceModelRecovery(f.projectId, f.runId, identity, provider, {
    onLedgerDispatch: details => ledger.recordModelAttemptDispatch(attemptId, { sourceScope: details.scope,
      sourceRequestKey: details.requestKey, providerRequestId: details.providerRequestId, delivery: 'unknown' }),
    onLedgerComplete: payload => ledger.saveResponseArtifact({ attemptId, payload, complete: true }),
    onLedgerSettled: details => ledger.recordModelAttemptState(attemptId, details.unknown ? 'unknown' : 'settled'),
  })
  const raw = await makeRecovery(attempt.id)(f.projectId, 'synthetic', 'complete', contract, signal)
  commit(taskId, attempt.id, lease, 'fact_verify')
  const trace = readSourceAnalysisAttemptTrace(f.projectId, attempt.id)!
  assert.equal(trace.analysis_run_id, f.runId)
  assert.equal(trace.task_id, taskId)
  assert.equal(trace.task_key, taskKey)
  assert.equal(trace.provider_request_id, 'provider-1')
  assert.ok(db.prepare('SELECT 1 FROM source_model_requests WHERE project_id=? AND scope=? AND request_key=?')
    .get(f.projectId, trace.source_scope, trace.source_request_key))
  assert.equal(readSourceAnalysisAttemptTrace('another project', attempt.id), undefined)

  const nextRun = f.createRun(newId())
  const continuation = ledger.ensureAnalysisTask({ runId: nextRun, kind: 'fact_verify', taskKey, input: {} })
  const replay = ledger.findReplayableAttempt(ledger.analysisSourceRevisionId(nextRun)!, taskKey, normalizedInput)!
  assert.equal(replay.payload, raw)
  ledger.linkAnalysisTaskAttempt(continuation, replay.attempt_id)
  commit(continuation, replay.attempt_id, ledger.acquireAnalysisTaskLease(continuation, 'worker')!, 'fact_verify')
  assert.equal(readSourceAnalysisConsistency(f.projectId, nextRun)?.readiness.readyAll, true)
  assert.equal(posts, 1)

  const pendingId = ledger.ensureAnalysisTask({ runId: f.runId, kind: 'fact_supplement', taskKey: 'fact_supplement:0', input: {} })
  const pending = ledger.createModelAttempt({ taskId: pendingId, normalizedInput: { prompt: 'lost' }, modelId: 'synthetic', contractVersion: 'v1' })
  await assert.rejects(makeRecovery(pending.id)(f.projectId, 'synthetic', 'lost', contract, signal), /connection lost/)
  await assert.rejects(sourceModelRecovery(f.projectId, nextRun, identity, provider, { completedStoryRunIds: [f.runId] })
    (f.projectId, 'synthetic', 'lost', contract, signal), { code: 'source_request_unknown' })
  assert.equal(posts, 2)
  const audit = f.read()
  assert.equal(audit.readiness.partial, true)
  assert.equal(audit.readiness.unknownAttempts, 1)
  assert.equal(audit.recovery.requestBlockers, 1)
  assert.equal(audit.readiness.needsRecovery, true)
})

test('an expired lease replaced by another worker cannot publish an artifact', () => {
  const f = fixture()
  f.createRun()
  const taskId = ledger.ensureAnalysisTask({ runId: f.runId, kind: 'timeline', taskKey: 'timeline:0', input: {} })
  const expired = ledger.acquireAnalysisTaskLease(taskId, 'worker', -1)!
  assert.ok(f.read().diagnostics.some(issue => issue.code === 'active_task_lease_expired' && issue.taskKey === 'timeline:0'))
  const attempt = ledger.createModelAttempt({ taskId, normalizedInput: {}, modelId: 'synthetic', contractVersion: 'v1' })
  ledger.saveResponseArtifact({ attemptId: attempt.id, payload: '{"timeline":[]}', complete: true })
  assert.ok(ledger.acquireAnalysisTaskLease(taskId, 'successor')! > expired)
  assert.throws(() => commit(taskId, attempt.id, expired, 'timeline'), /lease/)
  assert.equal(f.read().readiness.currentArtifacts, 0)
})
