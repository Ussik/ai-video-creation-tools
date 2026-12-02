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
  const leaseVersion = ledger.acquireAnalysisTaskLease(f.taskId, 'worker-a')!
  assert.equal(leaseVersion, task.lease_version + 1)
  assert.equal(ledger.acquireAnalysisTaskLease(f.taskId, 'worker-b'), undefined)
  const first = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { prompt: 'synthetic prompt' }, modelId: 'synthetic', contractVersion: 'schema-v1' })
  const partial = ledger.saveResponseArtifact({ attemptId: first.id, payload: '{"characters":', complete: false })
  assert.throws(() => ledger.saveValidationReport({ attemptId: first.id, responseArtifactId: partial.id, validatorVersion: 'validator-v1', passed: true }), /部分响应/)
  assert.throws(() => ledger.commitAnalysisArtifact({ taskId: f.taskId, responseArtifactId: partial.id, validationReportId: 'missing', artifactType: 'characters', value: {}, provenance: [] }), /未通过校验/)

  const second = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { prompt: 'synthetic prompt' }, modelId: 'synthetic', contractVersion: 'schema-v1' })
  assert.equal(second.attemptNo, first.attemptNo + 1)
  ledger.recordModelAttemptState(second.id, 'unknown', { reason: 'dispatch result unavailable' })
  ledger.updateAnalysisTaskStatus(f.runId, 'characters:0', 'pending')
  assert.equal(ledger.analysisReadiness(f.runId).needsRecovery, true)
  assert.throws(() => ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { prompt: 'must not post' }, modelId: 'synthetic', contractVersion: 'schema-v1' }), /未知派发结果/)
  assert.throws(() => ledger.saveResponseArtifact({ attemptId: second.id, payload: '{"characters":[]}', complete: true }), /未知派发结果/)
  ledger.recordModelAttemptState(second.id, 'completed', { reconciled: true, provider_request_id: 'provider-123' })
  const complete = ledger.saveResponseArtifact({ attemptId: second.id, payload: '{"characters":[{"name":"林舟"}]}', complete: true })
  const report = ledger.saveValidationReport({ attemptId: second.id, responseArtifactId: complete.id, validatorVersion: 'validator-v2', syntax: { passed: true }, evidence: { passed: true }, domain: { passed: true }, passed: true })
  assert.equal(ledger.replayableResponseArtifact(f.taskId)?.response_hash, complete.responseHash)
  const artifact = ledger.commitAnalysisArtifact({ taskId: f.taskId, responseArtifactId: complete.id, validationReportId: report,
    artifactType: 'characters', value: { characters: [{ name: '林舟' }] }, provenance: [{ source_offset: 0, length: 5 }],
    expectedLeaseVersion: leaseVersion, workerId: 'worker-a' })
  assert.ok(artifact)
  assert.deepEqual(ledger.analysisReadiness(f.runId), { runId: f.runId, total: 1, ready: 1, partial: false, needsRecovery: false, blocked: false, readyAll: true })
  assert.throws(() => db.prepare('UPDATE response_artifacts SET payload=? WHERE id=?').run('replacement', complete.id), /immutable/)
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
