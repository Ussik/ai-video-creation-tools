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

function fixture(taskKey = 'characters:0', kind = 'characters') {
  const projectId = project()
  const sourceRevisionId = ledger.createSourceRevision({ projectId, sourceRef: { filename: 'script.txt' }, extractedText: '林舟回家。', parserVersion: 'extract-v1' })
  const runId = ledger.createAnalysisRun({ projectId, sourceRevisionId, config: { model: 'synthetic' }, parserVersion: 'extract-v1', promptVersion: 'prompt-v1', schemaVersion: 'schema-v1', validatorVersion: 'validator-v1' })
  const taskId = ledger.ensureAnalysisTask({ runId, taskKey, kind, input: { section_ids: [0], names: ['林舟'] }, dependencies: ['directory'] })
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

test('an unknown attempt with the same input hash cannot be dispatched again', () => {
  const first = fixture('directory:0', 'directory')
  const input = { prompt: 'same' }
  ledger.acquireAnalysisTaskLease(first.taskId, 'worker-a')
  const completed = ledger.createModelAttempt({ taskId: first.taskId, normalizedInput: input, modelId: 'synthetic', contractVersion: 'v1' })
  ledger.recordModelAttemptState(completed.id, 'completed')
  const artifact = ledger.saveResponseArtifact({ attemptId: completed.id, payload: '{"sections":[]}', complete: true })
  const replay = ledger.findReplayableAttempt(first.sourceRevisionId, 'directory:0', input)
  assert.equal(replay?.attempt_id, completed.id)
  assert.equal(replay?.response_artifact_id, artifact.id)
  const unknown = ledger.createModelAttempt({ taskId: first.taskId, normalizedInput: input, modelId: 'synthetic', contractVersion: 'v1' })
  ledger.recordModelAttemptState(unknown.id, 'unknown')
  const secondRun = ledger.createAnalysisRun({ projectId: first.projectId, sourceRevisionId: first.sourceRevisionId, config: { model: 'synthetic', pass: 'unknown-guard' },
    parserVersion: 'extract-v1', promptVersion: 'prompt-v1', schemaVersion: 'schema-v1', validatorVersion: 'validator-v1' })
  const secondTask = ledger.ensureAnalysisTask({ runId: secondRun, taskKey: 'directory:0', kind: 'directory', input: { page: 0 } })
  const before = db.prepare('SELECT count(*) AS count FROM model_attempts WHERE task_id=?').get(secondTask) as { count: number }
  assert.throws(() => ledger.createModelAttempt({ taskId: secondTask, normalizedInput: input, modelId: 'synthetic', contractVersion: 'v1' }), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'source_request_unknown')
    assert.match((error as Error).message, /未知派发结果/)
    return true
  })
  const after = db.prepare('SELECT count(*) AS count FROM model_attempts WHERE task_id=?').get(secondTask) as { count: number }
  assert.equal(after.count, before.count)
  assert.equal(ledger.findReplayableAttempt(first.sourceRevisionId, 'directory:0', input)?.attempt_id, completed.id)
})

test('stale worker cannot commit after another worker takes the expired lease', async () => {
  const f = fixture('timeline:0', 'timeline')
  const firstLease = ledger.acquireAnalysisTaskLease(f.taskId, 'worker-a', 1)!
  const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { source: 'text' }, modelId: 'synthetic', contractVersion: 'v1' })
  const response = ledger.saveResponseArtifact({ attemptId: attempt.id, payload: '{"ok":true}', complete: true })
  const report = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: 'v1', passed: true })
  await new Promise(resolve => setTimeout(resolve, 5))
  const secondLease = ledger.acquireAnalysisTaskLease(f.taskId, 'worker-b', 60_000)!
  assert.ok(secondLease > firstLease)
  assert.throws(() => ledger.commitAnalysisArtifact({ taskId: f.taskId, responseArtifactId: response.id, validationReportId: report,
    artifactType: 'timeline', value: { ok: true }, provenance: [], expectedLeaseVersion: firstLease, workerId: 'worker-a' }), /lease/)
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

test('overview response completes a durable task, replays across runs, and revalidates locally', async () => {
  const f = fixture('overview', 'overview'), { initSourceModelRecovery, sourceModelRecovery } = await import('../src/modules/script/source-model-recovery.js')
  const { notifyTextRequest } = await import('../src/infrastructure/providers/text-request-plan.js')
  initSourceModelRecovery()
  const workerId = 'source-overview:first'
  const input = { task_key: 'overview', prompt: 'synthetic overview prompt', contract: { name: 'overview-v1', schema: { summary: 'string' } } }
  ledger.updateAnalysisTaskInputVersion(f.taskId, input)
  const leaseVersion = ledger.acquireAnalysisTaskLease(f.taskId, workerId)!
  const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: input, modelId: 'synthetic', contractVersion: 'overview-v1',
    traceContext: { analysis_run_id: f.runId, task_key: 'overview', attempt_no: 1 } })
  let posts = 0
  const payload = JSON.stringify({ summary: '林舟回家。', covered_section_ids: [0] })
  const generate = sourceModelRecovery(f.projectId, f.runId, { source: 'overview-ledger-test', model: 'synthetic' }, async () => {
    posts++
    notifyTextRequest('dispatch', { request_id: 'overview-dispatch-1', delivery: 'unknown' })
    notifyTextRequest('metrics', { request_id: 'overview-dispatch-1', delivery: 'completed' })
    return payload
  }, {
    onLedgerDispatch: details => ledger.recordModelAttemptDispatch(attempt.id, { sourceScope: details.scope, sourceRequestKey: details.requestKey,
      providerRequestId: details.providerRequestId, delivery: 'unknown' }),
    onLedgerComplete: response => ledger.saveResponseArtifact({ attemptId: attempt.id, payload: response, complete: true, delivery: 'completed' }),
  })
  const output = await ledger.withAnalysisAttempt(attempt.id, () => generate(f.projectId, 'synthetic', input.prompt,
    { name: 'script_source_story_overview', schema: input.contract.schema }, new AbortController().signal))
  assert.equal(output, payload)
  assert.equal(posts, 1)
  const response = ledger.responseArtifactForAttempt(attempt.id)!
  const failedReport = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: 'overview-v1',
    syntax: { passed: true }, evidence: { passed: false, error: '目录章节覆盖不完整' }, domain: { passed: false }, passed: false })
  assert.ok(failedReport)
  const passingReport = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: 'overview-v2',
    syntax: { passed: true }, evidence: { passed: true }, domain: { passed: true }, passed: true })
  ledger.commitAnalysisArtifact({ taskId: f.taskId, responseArtifactId: response.id, validationReportId: passingReport,
    artifactType: 'overview', value: JSON.parse(payload), provenance: [{ section_id: 0, source_offset: 0, source_length: 5 }],
    expectedLeaseVersion: leaseVersion, workerId })
  assert.equal(ledger.analysisReadiness(f.runId).readyAll, true)

  const nextRun = ledger.createAnalysisRun({ projectId: f.projectId, sourceRevisionId: f.sourceRevisionId, config: { model: 'synthetic', continuation: true },
    parserVersion: 'extract-v1', promptVersion: 'prompt-v1', schemaVersion: 'schema-v1', validatorVersion: 'overview-v2' })
  const nextTaskId = ledger.ensureAnalysisTask({ runId: nextRun, taskKey: 'overview', kind: 'overview', input })
  const replay = ledger.findReplayableAttempt(f.sourceRevisionId, 'overview', input)!
  ledger.linkAnalysisTaskAttempt(nextTaskId, replay.attempt_id)
  const replayLease = ledger.acquireAnalysisTaskLease(nextTaskId, 'source-overview:replay')!
  const replayReport = ledger.saveValidationReport({ attemptId: replay.attempt_id, responseArtifactId: replay.response_artifact_id,
    validatorVersion: 'overview-v3', syntax: { passed: true }, evidence: { passed: true }, domain: { passed: true }, passed: true })
  ledger.commitAnalysisArtifact({ taskId: nextTaskId, responseArtifactId: replay.response_artifact_id, validationReportId: replayReport,
    artifactType: 'overview', value: JSON.parse(replay.payload), provenance: [{ section_id: 0, source_offset: 0, source_length: 5 }],
    expectedLeaseVersion: replayLease, workerId: 'source-overview:replay' })
  assert.equal(replay.payload, payload)
  assert.equal(posts, 1, 'a complete matching overview is replayed locally across runs')
  assert.equal(ledger.analysisReadiness(nextRun).readyAll, true)
})

test('overview partial and unknown responses remain non-committable and unknown blocks another attempt', () => {
  const f = fixture('overview', 'overview'), taskInput = { task_key: 'overview', prompt: 'overview' }
  ledger.updateAnalysisTaskInputVersion(f.taskId, taskInput)
  const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: taskInput, modelId: 'synthetic', contractVersion: 'v1' })
  ledger.recordModelAttemptState(attempt.id, 'unknown', { provider_request_id: 'overview-unknown', source_scope: 'scope', source_request_key: 'key' })
  assert.throws(() => ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { prompt: 'overview retry' }, modelId: 'synthetic', contractVersion: 'v1' }), /未知派发结果/)
  ledger.recordModelAttemptState(attempt.id, 'completed', { reconciled: true, provider_request_id: 'overview-unknown' })
  const partial = ledger.saveResponseArtifact({ attemptId: attempt.id, payload: '{"summary":', complete: false, delivery: 'completed', reconciled: true })
  assert.throws(() => ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: partial.id, validatorVersion: 'v1', passed: true }), /部分响应/)
  assert.equal(ledger.committedAnalysisArtifact(f.taskId), undefined)
})

test('unknown overview dispatch makes one provider POST and blocks automatic redispatch', async () => {
  const f = fixture('overview', 'overview'), leaseVersion = ledger.acquireAnalysisTaskLease(f.taskId, 'overview:unknown')!
  const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { task_key: 'overview', prompt: 'uncertain overview' },
    modelId: 'synthetic', contractVersion: 'overview-v1' })
  const { initSourceModelRecovery, sourceModelRecovery } = await import('../src/modules/script/source-model-recovery.js')
  const { notifyTextRequest } = await import('../src/infrastructure/providers/text-request-plan.js')
  initSourceModelRecovery()
  let posts = 0
  const generate = sourceModelRecovery(f.projectId, f.runId, { source: 'overview-unknown-test', model: 'synthetic' }, async () => {
    posts++
    notifyTextRequest('dispatch', { request_id: 'overview-unknown-request', delivery: 'unknown' })
    throw new Error('connection lost after provider dispatch')
  }, {
    onLedgerDispatch: details => ledger.recordModelAttemptDispatch(attempt.id, { sourceScope: details.scope,
      sourceRequestKey: details.requestKey, providerRequestId: details.providerRequestId, delivery: 'unknown' }),
    onLedgerSettled: details => ledger.recordModelAttemptState(attempt.id, details.unknown ? 'unknown' : 'settled', { delivery: details.delivery }),
  })
  await assert.rejects(ledger.withAnalysisAttempt(attempt.id, () => generate(f.projectId, 'synthetic', 'uncertain overview',
    { name: 'script_source_story_overview', schema: {} }, new AbortController().signal)), /connection lost/)
  assert.equal(posts, 1)
  assert.throws(() => ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { prompt: 'retry overview' },
    modelId: 'synthetic', contractVersion: 'overview-v1' }), /未知派发结果/)
  assert.throws(() => ledger.acquireAnalysisTaskLease(f.taskId, 'overview:retry'), /未知派发结果/)
  assert.equal(ledger.analysisReadiness(f.runId).needsRecovery, true)
  assert.ok(leaseVersion)
})

test('overview prompt and contract changes preserve the old attempt and advance task input version', () => {
  const f = fixture('overview', 'overview')
  const initialInput = { task_key: 'overview', prompt: 'prompt v1', schema: { summary: 'string' } }
  ledger.updateAnalysisTaskInputVersion(f.taskId, initialInput)
  const first = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: initialInput, modelId: 'synthetic', contractVersion: 'schema-v1' })
  ledger.recordModelAttemptState(first.id, 'failed', { delivery: 'not_sent' })
  const changedInput = { task_key: 'overview', prompt: 'prompt v2', schema: { summary: 'string', ending: 'string' } }
  assert.equal(ledger.updateAnalysisTaskInputVersion(f.taskId, changedInput), 3)
  const second = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: changedInput, modelId: 'synthetic', contractVersion: 'schema-v2' })
  assert.equal(second.attemptNo, first.attemptNo + 1)
  assert.equal((db.prepare('SELECT status FROM model_attempts WHERE id=?').get(first.id) as { status: string }).status, 'failed')
  const firstHash = (db.prepare('SELECT normalized_input_hash FROM model_attempts WHERE id=?').get(first.id) as { normalized_input_hash: string }).normalized_input_hash
  const secondHash = (db.prepare('SELECT normalized_input_hash FROM model_attempts WHERE id=?').get(second.id) as { normalized_input_hash: string }).normalized_input_hash
  assert.notEqual(firstHash, secondHash)
})

test('timeline task closes the durable loop and preserves completed siblings after one task fails', () => {
  const f = fixture('timeline:0', 'timeline')
  const siblingId = ledger.ensureAnalysisTask({ runId: f.runId, taskKey: 'timeline:1', kind: 'timeline', input: { section_ids: [1] } })
  const timelineInput = { task_key: 'timeline:0', prompt: 'timeline prompt', contract: { name: 'timeline-v1', schema: { timeline: 'array' } } }
  ledger.updateAnalysisTaskInputVersion(f.taskId, timelineInput)
  const lease = ledger.acquireAnalysisTaskLease(f.taskId, 'timeline-worker')!
  const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: timelineInput, modelId: 'synthetic', contractVersion: 'timeline-v1',
    traceContext: { analysis_run_id: f.runId, task_key: 'timeline:0' } })
  const payload = JSON.stringify({ covered_section_ids: [0], timeline: [{ summary: '林舟回家。', section_ids: [0] }] })
  const response = ledger.saveResponseArtifact({ attemptId: attempt.id, payload, complete: true, delivery: 'completed' })
  const rejected = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: 'timeline-v1',
    syntax: { passed: true }, evidence: { passed: false, error: 'section 0 evidence missing' }, domain: { passed: false }, passed: false })
  assert.ok(rejected)
  const accepted = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: 'timeline-v2',
    syntax: { passed: true }, evidence: { passed: true }, domain: { passed: true, causal_order: 'consistent' }, passed: true })
  ledger.commitAnalysisArtifact({ taskId: f.taskId, responseArtifactId: response.id, validationReportId: accepted,
    artifactType: 'timeline', value: JSON.parse(payload), provenance: [{ section_id: 0, offset: 0, length: 5, event: '林舟回家。' }],
    expectedLeaseVersion: lease, workerId: 'timeline-worker' })
  ledger.updateAnalysisTaskStatus(f.runId, 'timeline:1', 'retryable')
  const readiness = ledger.analysisReadiness(f.runId)
  assert.equal(readiness.ready, 1)
  assert.equal(readiness.partial, true)
  assert.equal((db.prepare('SELECT status FROM analysis_tasks WHERE id=?').get(siblingId) as { status: string }).status, 'retryable')
  assert.equal(ledger.committedAnalysisArtifact(f.taskId)?.artifact_type, 'timeline')
})

test('timeline complete response replays across runs without another POST and accepts a newer validator', () => {
  const f = fixture('timeline:0', 'timeline')
  const input = { task_key: 'timeline:0', prompt: 'timeline replay prompt', contract: { name: 'timeline-v1', schema: { timeline: 'array' } } }
  ledger.updateAnalysisTaskInputVersion(f.taskId, input)
  const lease = ledger.acquireAnalysisTaskLease(f.taskId, 'timeline:first')!
  const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: input, modelId: 'synthetic', contractVersion: 'timeline-v1' })
  const payload = JSON.stringify({ covered_section_ids: [0], timeline: [{ summary: '林舟回家。', section_ids: [0] }] })
  const response = ledger.saveResponseArtifact({ attemptId: attempt.id, payload, complete: true, delivery: 'completed' })
  const report = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: 'timeline-v1',
    syntax: { passed: true }, evidence: { passed: true }, domain: { passed: true }, passed: true })
  ledger.commitAnalysisArtifact({ taskId: f.taskId, responseArtifactId: response.id, validationReportId: report, artifactType: 'timeline',
    value: JSON.parse(payload), provenance: [{ section_id: 0, offset: 0, length: 5 }], expectedLeaseVersion: lease, workerId: 'timeline:first' })
  const nextRun = ledger.createAnalysisRun({ projectId: f.projectId, sourceRevisionId: f.sourceRevisionId, config: { model: 'synthetic', retry: true },
    parserVersion: 'extract-v1', promptVersion: 'prompt-v1', schemaVersion: 'schema-v1', validatorVersion: 'timeline-v2' })
  const nextTaskId = ledger.ensureAnalysisTask({ runId: nextRun, taskKey: 'timeline:0', kind: 'timeline', input })
  const replay = ledger.findReplayableAttempt(f.sourceRevisionId, 'timeline:0', input)!
  assert.equal(replay.payload, payload)
  ledger.linkAnalysisTaskAttempt(nextTaskId, replay.attempt_id)
  const replayLease = ledger.acquireAnalysisTaskLease(nextTaskId, 'timeline:replay')!
  const replayReport = ledger.saveValidationReport({ attemptId: replay.attempt_id, responseArtifactId: replay.response_artifact_id, validatorVersion: 'timeline-v2',
    syntax: { passed: true }, evidence: { passed: true }, domain: { passed: true }, passed: true })
  ledger.commitAnalysisArtifact({ taskId: nextTaskId, responseArtifactId: replay.response_artifact_id, validationReportId: replayReport,
    artifactType: 'timeline', value: JSON.parse(payload), provenance: [{ section_id: 0, offset: 0, length: 5 }], expectedLeaseVersion: replayLease, workerId: 'timeline:replay' })
  assert.equal(ledger.analysisReadiness(nextRun).readyAll, true)
})

test('timeline partial and unknown dispatches stay blocked and never create a second attempt', () => {
  const f = fixture('timeline:0', 'timeline')
  const input = { task_key: 'timeline:0', prompt: 'timeline uncertain prompt' }
  ledger.updateAnalysisTaskInputVersion(f.taskId, input)
  const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: input, modelId: 'synthetic', contractVersion: 'timeline-v1' })
  ledger.recordModelAttemptState(attempt.id, 'unknown', { provider_request_id: 'timeline-unknown', source_scope: 'scope', source_request_key: 'key' })
  assert.throws(() => ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { ...input, prompt: 'retry' }, modelId: 'synthetic', contractVersion: 'timeline-v1' }), /未知派发结果/)
  ledger.recordModelAttemptState(attempt.id, 'completed', { reconciled: true, provider_request_id: 'timeline-unknown' })
  const partial = ledger.saveResponseArtifact({ attemptId: attempt.id, payload: '{"timeline":', complete: false, delivery: 'completed', reconciled: true })
  assert.throws(() => ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: partial.id, validatorVersion: 'timeline-v1', passed: true }), /部分响应/)
  assert.equal(ledger.committedAnalysisArtifact(f.taskId), undefined)
})

test('timeline prompt or contract changes create a new attempt while retaining the old one', () => {
  const f = fixture('timeline:0', 'timeline')
  const firstInput = { task_key: 'timeline:0', prompt: 'timeline v1', schema: { timeline: 'array' } }
  ledger.updateAnalysisTaskInputVersion(f.taskId, firstInput)
  const first = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: firstInput, modelId: 'synthetic', contractVersion: 'timeline-v1' })
  ledger.recordModelAttemptState(first.id, 'failed', { delivery: 'not_sent' })
  const changedInput = { task_key: 'timeline:0', prompt: 'timeline v2', schema: { timeline: 'array', causal_order: 'string' } }
  assert.equal(ledger.updateAnalysisTaskInputVersion(f.taskId, changedInput), 3)
  const second = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: changedInput, modelId: 'synthetic', contractVersion: 'timeline-v2' })
  assert.equal(second.attemptNo, first.attemptNo + 1)
  assert.equal((db.prepare('SELECT status FROM model_attempts WHERE id=?').get(first.id) as { status: string }).status, 'failed')
  assert.notEqual(
    (db.prepare('SELECT normalized_input_hash FROM model_attempts WHERE id=?').get(first.id) as { normalized_input_hash: string }).normalized_input_hash,
    (db.prepare('SELECT normalized_input_hash FROM model_attempts WHERE id=?').get(second.id) as { normalized_input_hash: string }).normalized_input_hash,
  )
})

test('thread and uncertainty tasks commit independent validated artifacts with section provenance', () => {
  const f = fixture('threads:0', 'threads')
  const uncertaintyId = ledger.ensureAnalysisTask({ runId: f.runId, taskKey: 'uncertainties:0', kind: 'uncertainties', input: { section_ids: [0] } })
  for (const [taskId, kind, payload, value] of [
    [f.taskId, 'threads', JSON.stringify({ threads: [{ setup: '失落信物', payoff: null, section_ids: [0] }] }), { threads: [{ setup: '失落信物', payoff: null, section_ids: [0] }] }],
    [uncertaintyId, 'uncertainties', JSON.stringify({ uncertainties: [{ description: '来历未说明', section_ids: [0] }] }), { uncertainties: [{ description: '来历未说明', section_ids: [0] }] }],
  ] as const) {
    const input = { task_key: kind + ':0', prompt: `${kind} prompt`, contract: { name: `${kind}-v1`, schema: { [kind]: 'array' } } }
    ledger.updateAnalysisTaskInputVersion(taskId, input)
    const worker = `source-story:${kind}`, lease = ledger.acquireAnalysisTaskLease(taskId, worker)!
    const attempt = ledger.createModelAttempt({ taskId, normalizedInput: input, modelId: 'synthetic', contractVersion: `${kind}-v1`,
      traceContext: { analysis_run_id: f.runId, task_key: kind + ':0' } })
    const response = ledger.saveResponseArtifact({ attemptId: attempt.id, payload, complete: true, delivery: 'completed' })
    const rejected = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: `${kind}-v1`,
      syntax: { passed: true }, evidence: { passed: false, error: '范围引用待补充' }, domain: { passed: false }, passed: false })
    assert.ok(rejected)
    const report = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: `${kind}-v2`,
      syntax: { passed: true }, evidence: { passed: true, covered_sections: [0] }, domain: { passed: true, lifecycle: 'consistent' }, passed: true })
    ledger.commitAnalysisArtifact({ taskId, responseArtifactId: response.id, validationReportId: report, artifactType: kind, value,
      provenance: [{ section_id: 0, offset: 0, length: 5, span: '原文证据' }], expectedLeaseVersion: lease, workerId: worker })
  }
  assert.equal(ledger.analysisReadiness(f.runId).ready, 2)
  assert.equal(ledger.analysisReadiness(f.runId).readyAll, true)
})

test('thread and uncertainty exact responses replay across runs without another provider request', () => {
  const f = fixture('threads:0', 'threads')
  const input = { task_key: 'threads:0', prompt: 'thread replay', contract: { name: 'threads-v1', schema: { threads: 'array' } } }
  ledger.updateAnalysisTaskInputVersion(f.taskId, input)
  const lease = ledger.acquireAnalysisTaskLease(f.taskId, 'threads:first')!
  const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: input, modelId: 'synthetic', contractVersion: 'threads-v1' })
  const payload = JSON.stringify({ threads: [{ setup: '失落信物', payoff: null, section_ids: [0] }] })
  const response = ledger.saveResponseArtifact({ attemptId: attempt.id, payload, complete: true })
  const report = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: 'threads-v1', passed: true })
  ledger.commitAnalysisArtifact({ taskId: f.taskId, responseArtifactId: response.id, validationReportId: report, artifactType: 'threads', value: JSON.parse(payload), provenance: [{ section_id: 0 }], expectedLeaseVersion: lease, workerId: 'threads:first' })
  const nextRun = ledger.createAnalysisRun({ projectId: f.projectId, sourceRevisionId: f.sourceRevisionId, config: { replay: true }, parserVersion: 'v1', promptVersion: 'v1', schemaVersion: 'v1', validatorVersion: 'threads-v2' })
  const nextTask = ledger.ensureAnalysisTask({ runId: nextRun, taskKey: 'threads:0', kind: 'threads', input })
  const replay = ledger.findReplayableAttempt(f.sourceRevisionId, 'threads:0', input)!
  ledger.linkAnalysisTaskAttempt(nextTask, replay.attempt_id)
  const replayLease = ledger.acquireAnalysisTaskLease(nextTask, 'threads:replay')!
  const replayReport = ledger.saveValidationReport({ attemptId: replay.attempt_id, responseArtifactId: replay.response_artifact_id, validatorVersion: 'threads-v2', passed: true })
  ledger.commitAnalysisArtifact({ taskId: nextTask, responseArtifactId: replay.response_artifact_id, validationReportId: replayReport, artifactType: 'threads', value: JSON.parse(payload), provenance: [{ section_id: 0 }], expectedLeaseVersion: replayLease, workerId: 'threads:replay' })
  assert.equal(ledger.analysisReadiness(nextRun).readyAll, true)
})

test('fact verification and supplement tasks preserve evidence-gated artifacts and sibling isolation', () => {
  const f = fixture('fact_verify:batch-0', 'fact_verify')
  const supplementId = ledger.ensureAnalysisTask({ runId: f.runId, taskKey: 'fact_supplement:gap-0', kind: 'fact_supplement', input: { gap: 'event-1' } })
  const complete = (taskId: string, key: string, value: unknown, artifactType: string, provenance: unknown) => {
    const input = { task_key: key, prompt: `${key} prompt`, contract: { name: `${artifactType}-v1`, schema: { verdicts: 'array' } } }
    ledger.updateAnalysisTaskInputVersion(taskId, input)
    const worker = `source-facts:${key}`, lease = ledger.acquireAnalysisTaskLease(taskId, worker)!
    const attempt = ledger.createModelAttempt({ taskId, normalizedInput: input, modelId: 'synthetic', contractVersion: `${artifactType}-v1`,
      traceContext: { analysis_run_id: f.runId, task_key: key } })
    const response = ledger.saveResponseArtifact({ attemptId: attempt.id, payload: JSON.stringify(value), complete: true, delivery: 'completed' })
    const rejected = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: `${artifactType}-v1`,
      syntax: { passed: true }, evidence: { passed: false, reason: 'source span missing' }, domain: { passed: false }, passed: false })
    assert.ok(rejected)
    const report = ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: response.id, validatorVersion: `${artifactType}-v2`,
      syntax: { passed: true }, evidence: { passed: true, spans: provenance }, domain: { passed: true, admissible: true }, passed: true })
    ledger.commitAnalysisArtifact({ taskId, responseArtifactId: response.id, validationReportId: report, artifactType, value, provenance,
      expectedLeaseVersion: lease, workerId: worker })
  }
  complete(f.taskId, 'fact_verify:batch-0', { verdicts: [{ id: 'fact-1', verdict: 'supported', units: [0] }] }, 'fact_verify', [{ unit_id: 0, offset: 0, length: 5 }])
  complete(supplementId, 'fact_supplement:gap-0', { events: [{ id: 'event-1', summary: '林舟回家。', units: [0] }] }, 'fact_supplement', [{ unit_id: 0, offset: 0, length: 5 }])
  assert.equal(ledger.analysisReadiness(f.runId).ready, 2)
  assert.equal(ledger.analysisReadiness(f.runId).readyAll, true)
})

test('fact supplement partial and unknown responses never create a second attempt', () => {
  const f = fixture('fact_supplement:gap-1', 'fact_supplement')
  const input = { task_key: 'fact_supplement:gap-1', prompt: 'supplement', contract: { name: 'supplement-v1' } }
  ledger.updateAnalysisTaskInputVersion(f.taskId, input)
  const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: input, modelId: 'synthetic', contractVersion: 'supplement-v1' })
  ledger.recordModelAttemptState(attempt.id, 'unknown', { provider_request_id: 'fact-provider-1', source_scope: 'scope', source_request_key: 'fact-key' })
  assert.throws(() => ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { ...input, prompt: 'retry' }, modelId: 'synthetic', contractVersion: 'supplement-v1' }), /未知派发结果/)
  ledger.recordModelAttemptState(attempt.id, 'completed', { reconciled: true, provider_request_id: 'fact-provider-1' })
  const partial = ledger.saveResponseArtifact({ attemptId: attempt.id, payload: '{"events":', complete: false, delivery: 'completed', reconciled: true })
  assert.throws(() => ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: partial.id, validatorVersion: 'supplement-v1', passed: true }), /部分响应/)
  assert.equal(ledger.committedAnalysisArtifact(f.taskId), undefined)
})

test('thread and uncertainty unknown dispatches issue one POST and partial output cannot commit', async () => {
  for (const [kind, key] of [['threads', 'threads:0'], ['uncertainties', 'uncertainties:0']] as const) {
    const f = fixture(key, kind), taskInput = { task_key: key, prompt: `${kind} unknown prompt` }
    ledger.updateAnalysisTaskInputVersion(f.taskId, taskInput)
    const attempt = ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: taskInput, modelId: 'synthetic', contractVersion: `${kind}-v1` })
    const { initSourceModelRecovery, sourceModelRecovery } = await import('../src/modules/script/source-model-recovery.js')
    const { notifyTextRequest } = await import('../src/infrastructure/providers/text-request-plan.js')
    initSourceModelRecovery()
    let posts = 0
    const generate = sourceModelRecovery(f.projectId, f.runId, { source: `d3-${kind}`, model: 'synthetic' }, async () => {
      posts++
      notifyTextRequest('dispatch', { request_id: `${kind}-unknown-request`, delivery: 'unknown' })
      throw new Error(`${kind} connection lost after dispatch`)
    }, {
      onLedgerDispatch: details => ledger.recordModelAttemptDispatch(attempt.id, { sourceScope: details.scope,
        sourceRequestKey: details.requestKey, providerRequestId: details.providerRequestId, delivery: 'unknown' }),
      onLedgerSettled: details => ledger.recordModelAttemptState(attempt.id, details.unknown ? 'unknown' : 'settled', { delivery: details.delivery }),
    })
    await assert.rejects(ledger.withAnalysisAttempt(attempt.id, () => generate(f.projectId, 'synthetic', taskInput.prompt,
      { name: `script_source_story_${kind}`, schema: {} }, new AbortController().signal)), /connection lost after dispatch/)
    assert.equal(posts, 1)
    assert.throws(() => ledger.createModelAttempt({ taskId: f.taskId, normalizedInput: { ...taskInput, prompt: 'retry' }, modelId: 'synthetic', contractVersion: `${kind}-v1` }), /未知派发结果/)
    ledger.recordModelAttemptState(attempt.id, 'completed', { reconciled: true, provider_request_id: `${kind}-unknown-request` })
    const partial = ledger.saveResponseArtifact({ attemptId: attempt.id, payload: `{"${kind}":[`, complete: false, reconciled: true })
    assert.throws(() => ledger.saveValidationReport({ attemptId: attempt.id, responseArtifactId: partial.id, validatorVersion: `${kind}-v1`, passed: true }), /部分响应/)
    assert.equal(ledger.committedAnalysisArtifact(f.taskId), undefined)
  }
})
