import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const testData = await mkdtemp(join(tmpdir(), 'studio-source-task-ledger-'))
process.env.VIDEO_STUDIO_DATA_DIR = testData
const { db, initDb, newId, now, run } = await import('../src/infrastructure/database/db.js')
const ledger = await import('../src/modules/script/source-analysis-task-ledger.js')
initDb()
ledger.initSourceAnalysisTaskLedger()
after(async () => { db.close(); await rm(testData, { recursive: true, force: true }) })

function project() {
  const id = newId(), stamp = now()
  run('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)', id, 'task ledger', stamp, stamp)
  return id
}

function fixture() {
  const projectId = project()
  const sourceRevisionId = ledger.createSourceRevision({ projectId, sourceRef: { filename: 'script.txt' }, extractedText: '林舟回家。', parserVersion: 'extract-v1' })
  const runId = ledger.createAnalysisRun({ projectId, sourceRevisionId, config: { model: 'synthetic' }, parserVersion: 'extract-v1', promptVersion: 'prompt-v1', schemaVersion: 'schema-v1', validatorVersion: 'validator-v1' })
  const taskId = ledger.ensureAnalysisTask({ runId, taskKey: 'characters:0', kind: 'characters', input: { section_ids: [0], names: ['林舟'] }, dependencies: ['directory'] })
  return { projectId, sourceRevisionId, runId, taskId }
}

test('source revisions deduplicate by content and reject mutation', () => {
  const f = fixture()
  assert.equal(ledger.createSourceRevision({ projectId: f.projectId, sourceRef: { filename: 'renamed.txt' }, extractedText: '林舟回家。', parserVersion: 'extract-v1' }), f.sourceRevisionId)
  assert.throws(() => db.prepare('UPDATE source_revisions SET extracted_text=? WHERE id=?').run('changed', f.sourceRevisionId), /immutable/)
})

test('character task attempts increase monotonically and incomplete output cannot validate or commit', () => {
  const f = fixture(), task = db.prepare('SELECT lease_version FROM analysis_tasks WHERE id=?').get(f.taskId) as { lease_version: number }
  assert.equal(ledger.updateAnalysisTaskInputVersion(f.taskId, { prompt: 'synthetic prompt' }), 2)
  let leaseVersion = ledger.acquireAnalysisTaskLease(f.taskId, 'worker-a')!
  assert.equal(leaseVersion, task.lease_version + 2)
  assert.equal(ledger.acquireAnalysisTaskLease(f.taskId, 'worker-b'), undefined)
  const first = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { prompt: 'synthetic prompt' }, modelId: 'synthetic', contractVersion: 'schema-v1' })
  const partial = ledger.saveResponseArtifact({ attemptId: first.id, payload: '{"characters":', complete: false })
  assert.throws(() => ledger.saveValidationReport({ attemptId: first.id, responseArtifactId: partial.id, validatorVersion: 'validator-v1', passed: true }), /部分响应/)
  assert.throws(() => ledger.commitAnalysisArtifact({ taskId: f.taskId, responseArtifactId: partial.id, validationReportId: 'missing', artifactType: 'characters', value: {}, provenance: [] }), /未通过校验/)

  const second = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { prompt: 'synthetic prompt' }, modelId: 'synthetic', contractVersion: 'schema-v1' })
  assert.equal(second.attemptNo, first.attemptNo + 1)
  assert.equal(ledger.updateAnalysisTaskInputVersion(f.taskId, { prompt: 'synthetic prompt', schema: 'v2' }), 3)
  leaseVersion = ledger.acquireAnalysisTaskLease(f.taskId, 'worker-a')!
  const third = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { prompt: 'synthetic prompt', schema: 'v2' }, modelId: 'synthetic', contractVersion: 'schema-v2' })
  assert.equal(third.attemptNo, second.attemptNo + 1, 'prompt or contract changes create a distinct immutable attempt')
  assert.equal((db.prepare('SELECT task_input_version FROM model_attempts WHERE id=?').get(third.id) as { task_input_version: number }).task_input_version, 3)
  ledger.recordModelAttemptState(third.id, 'superseded', { reason: 'contract changed' })
  ledger.recordModelAttemptState(second.id, 'unknown', { reason: 'dispatch result unavailable' })
  ledger.updateAnalysisTaskStatus(f.runId, 'characters:0', 'pending')
  assert.equal(ledger.analysisReadiness(f.runId).needsRecovery, true)
  assert.throws(() => ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { prompt: 'must not post' }, modelId: 'synthetic', contractVersion: 'schema-v1' }), /未知派发结果/)
  assert.throws(() => ledger.saveResponseArtifact({ attemptId: second.id, payload: '{"characters":[]}', complete: true }), /未知派发结果/)
  ledger.recordModelAttemptState(second.id, 'completed', { reconciled: true, provider_request_id: 'provider-123' })
  assert.equal((db.prepare('SELECT provider_request_id FROM model_attempts WHERE id=?').get(second.id) as { provider_request_id: string }).provider_request_id, 'provider-123')
  const complete = ledger.saveResponseArtifact({ attemptId: second.id, payload: '{"characters":[{"name":"林舟"}]}', complete: true })
  const rejected = ledger.saveValidationReport({ attemptId: second.id, responseArtifactId: complete.id, validatorVersion: 'validator-v1', syntax: { passed: true }, evidence: { passed: true }, domain: { passed: false, error: '角色与原文不一致' }, passed: false })
  assert.ok(rejected)
  const report = ledger.saveValidationReport({ attemptId: second.id, responseArtifactId: complete.id, validatorVersion: 'validator-v2', syntax: { passed: true }, evidence: { passed: true }, domain: { passed: true }, passed: true })
  assert.equal(ledger.replayableResponseArtifact(f.taskId)?.response_hash, complete.responseHash)
  const artifact = ledger.commitAnalysisArtifact({ taskId: f.taskId, responseArtifactId: complete.id, validationReportId: report,
    artifactType: 'characters', value: { characters: [{ name: '林舟' }] }, provenance: [{ source_offset: 0, length: 5 }],
    expectedLeaseVersion: leaseVersion, workerId: 'worker-a' })
  assert.ok(artifact)
  assert.deepEqual(ledger.analysisReadiness(f.runId), { runId: f.runId, total: 1, ready: 1, partial: false, needsRecovery: false, blocked: false, readyAll: true })
  assert.throws(() => db.prepare('UPDATE response_artifacts SET payload=? WHERE id=?').run('replacement', complete.id), /immutable/)
  const nextRun = ledger.createAnalysisRun({ projectId: f.projectId, sourceRevisionId: f.sourceRevisionId, config: { model: 'synthetic', retry: true }, parserVersion: 'extract-v1', promptVersion: 'prompt-v1', schemaVersion: 'schema-v1', validatorVersion: 'validator-v2' })
  const nextTaskId = ledger.ensureAnalysisTask({ runId: nextRun, taskKey: 'characters:0', kind: 'characters', input: { section_ids: [0], names: ['林舟'] } })
  assert.equal(ledger.replayableResponseArtifactForTaskKey(f.sourceRevisionId, 'characters:0')?.response_hash, complete.responseHash)
  ledger.linkAnalysisTaskAttempt(nextTaskId, second.id)
  const nextLease = ledger.acquireAnalysisTaskLease(nextTaskId, 'worker-c')!
  ledger.commitAnalysisArtifact({ taskId: nextTaskId, responseArtifactId: complete.id, validationReportId: report, artifactType: 'characters',
    value: { characters: [{ name: '林舟' }] }, provenance: [{ source_offset: 0, length: 5 }], expectedLeaseVersion: nextLease, workerId: 'worker-c' })
  assert.equal(ledger.analysisReadiness(nextRun).readyAll, true)
})

test('stale worker cannot commit after another worker takes the expired lease', async () => {
  const f = fixture()
  const firstLease = ledger.acquireAnalysisTaskLease(f.taskId, 'worker-a', 1)!
  const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { source: 'text' }, modelId: 'synthetic', contractVersion: 'v1' })
  const response = ledger.saveResponseArtifact({ attemptId: attempt.id, payload: '{"ok":true}', complete: true })
  const report = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: 'v1', passed: true })
  await new Promise(resolve => setTimeout(resolve, 5))
  const secondLease = ledger.acquireAnalysisTaskLease(f.taskId, 'worker-b', 60_000)!
  assert.ok(secondLease > firstLease)
  assert.throws(() => ledger.commitAnalysisArtifact({ taskId: f.taskId, responseArtifactId: response.id, validationReportId: report,
    artifactType: 'characters', value: { ok: true }, provenance: [], expectedLeaseVersion: firstLease, workerId: 'worker-a' }), /lease/)
  assert.equal(ledger.analysisReadiness(f.runId).readyAll, false)
})

test('source recovery dispatches through the legacy request ledger while recording the character attempt', async () => {
  const f = fixture(), leaseVersion = ledger.acquireAnalysisTaskLease(f.taskId, 'source-story:worker')!
  const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { prompt: 'character prompt', contract: 'characters-v1' }, modelId: 'synthetic', contractVersion: 'characters-v1' })
  const { initSourceModelRecovery, sourceModelRecovery } = await import('../src/modules/script/source-model-recovery.js')
  const { notifyTextRequest } = await import('../src/infrastructure/providers/text-request-plan.js')
  initSourceModelRecovery()
  let posts = 0, dispatchObserved = false, dispatchDetails: unknown
  const generate = sourceModelRecovery(f.projectId, f.runId, { source: 'ledger-test', model: 'synthetic' }, async () => {
    posts++
    notifyTextRequest('dispatch', { request_id: 'character-dispatch', delivery: 'unknown' })
    notifyTextRequest('metrics', { request_id: 'character-dispatch', delivery: 'completed' })
    return '{"characters":[{"name":"林舟","aliases":[],"description":"原文人物","section_ids":[0]}]}'
  }, {
    onLedgerDispatch: details => { dispatchObserved = true; dispatchDetails = details; ledger.recordModelAttemptDispatch(attempt.id, { sourceScope: details.scope, sourceRequestKey: details.requestKey, providerRequestId: details.providerRequestId, delivery: 'unknown' }) },
    onLedgerComplete: payload => ledger.saveResponseArtifact({ attemptId: attempt.id, payload, complete: true, delivery: 'completed' }),
  })
  const output = await ledger.withAnalysisAttempt(attempt.id, () => generate(f.projectId, 'synthetic', 'character prompt', { name: 'script_source_story_characters', schema: {} }, new AbortController().signal))
  assert.match(output, /林舟/)
  assert.equal(posts, 1)
  assert.equal(dispatchObserved, true)
  assert.ok(dispatchDetails, JSON.stringify(dispatchDetails))
  const row = db.prepare('SELECT status,source_request_key,provider_request_id FROM model_attempts WHERE id=?').get(attempt.id) as { status: string; source_request_key: string; provider_request_id: string }
  assert.equal(row.status, 'completed')
  assert.ok(row.source_request_key, JSON.stringify(row))
  assert.equal(row.provider_request_id, 'character-dispatch')
  const response = ledger.responseArtifactForAttempt(attempt.id)!
  const validation = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: 'characters-domain-v1',
    syntax: { passed: true }, evidence: { passed: true }, domain: { passed: true }, passed: true })
  ledger.commitAnalysisArtifact({ taskId: f.taskId, responseArtifactId: response.id, validationReportId: validation,
    artifactType: 'characters', value: JSON.parse(output), provenance: [{ section_id: 0, offset: 0, length: 5 }],
    expectedLeaseVersion: leaseVersion, workerId: 'source-story:worker' })
  assert.equal(ledger.analysisReadiness(f.runId).readyAll, true)
  assert.ok(leaseVersion)
})

test('unknown character dispatch keeps one provider POST and blocks a new attempt until reconciliation', async () => {
  const f = fixture(), { initSourceModelRecovery, sourceModelRecovery } = await import('../src/modules/script/source-model-recovery.js')
  const { notifyTextRequest } = await import('../src/infrastructure/providers/text-request-plan.js')
  initSourceModelRecovery()
  const leaseVersion = ledger.acquireAnalysisTaskLease(f.taskId, 'source-story:unknown')!
  const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { prompt: 'unknown character prompt' }, modelId: 'synthetic', contractVersion: 'characters-v1' })
  let posts = 0
  const generate = sourceModelRecovery(f.projectId, f.runId, { source: 'unknown-character', model: 'synthetic' }, async () => {
    posts++
    notifyTextRequest('dispatch', { request_id: 'unknown-character-request', delivery: 'unknown' })
    throw new Error('connection lost after dispatch')
  }, {
    onLedgerDispatch: details => ledger.recordModelAttemptDispatch(attempt.id, { sourceScope: details.scope, sourceRequestKey: details.requestKey, providerRequestId: details.providerRequestId, delivery: 'unknown' }),
    onLedgerSettled: details => ledger.recordModelAttemptState(attempt.id, details.unknown ? 'unknown' : 'settled', { delivery: details.delivery }),
  })
  await assert.rejects(ledger.withAnalysisAttempt(attempt.id, () => generate(f.projectId, 'synthetic', 'unknown character prompt', { name: 'script_source_story_characters', schema: {} }, new AbortController().signal)), /connection lost/)
  assert.equal(posts, 1)
  assert.equal((db.prepare('SELECT status FROM model_attempts WHERE id=?').get(attempt.id) as { status: string }).status, 'unknown')
  assert.throws(() => ledger.acquireAnalysisTaskLease(f.taskId, 'source-story:new'), /未知派发结果/)
  assert.ok(leaseVersion)
})
