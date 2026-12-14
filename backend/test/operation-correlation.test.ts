import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import Fastify from 'fastify'
import type { LangfuseBatch, LangfuseSpan } from '../src/infrastructure/observability/langfuse-tracing.js'

const dataDir = await mkdtemp(join(tmpdir(), 'operation-correlation-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { db, initDb, now } = await import('../src/infrastructure/database/db.js')
const {
  beginBusinessOperation, beginOperationRound, listOperationCorrelations, linkOperationAlias, operationCorrelationRuntimeId,
  reconcileOperationCorrelation, recordOperationDispatch, recordOperationOutcome, recordOperationSettlement, recordOperationTrace,
  operationCorrelationsByKey, registerOperationCorrelation, resolveOperationCorrelation,
} = await import('../src/modules/observability/operation-correlation.js')
const { registerAiOperations, initAiOperations } = await import('../src/modules/generation/ai-operations.js')
const { initSourceAnalysisTaskLedger } = await import('../src/modules/script/source-analysis-task-ledger.js')
const { canvasPreparationRuns } = await import('../src/modules/canvas/canvas-preparation-runs.js')
const { generationUnitStore } = await import('../src/modules/generation/generation-unit-store.js')
const { beginTextRequest } = await import('../src/infrastructure/providers/text-request-usage.js')
const { operationCorrelationMetadataForTrace } = await import('../src/modules/observability/operation-correlation.js')
const { createModelRequestObservation, registerModelRequestObservation, initModelRequestObservation } = await import('../src/modules/generation/model-request-observation.js')
const { currentModelRequestContext } = await import('../src/modules/generation/model-task-policy.js')
const { createLangfuseTracer, readLangfuseConfig } = await import('../src/infrastructure/observability/langfuse-tracing.js')
initDb()
initModelRequestObservation()
initSourceAnalysisTaskLedger()
initAiOperations()
after(async () => { db.close(); await rm(dataDir, { recursive: true, force: true }) })

function project(name = '关联项目') {
  const id = `p-${Math.random().toString(36).slice(2)}`
  db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)').run(id, name, now(), now())
  return id
}
function metadata(span: LangfuseSpan) {
  return Object.fromEntries(span.attributes.filter(item => item.key.startsWith('langfuse.observation.metadata.'))
    .map(item => [item.key.slice('langfuse.observation.metadata.'.length), JSON.parse(item.value.stringValue!)]))
}
function enabled(overrides: NodeJS.ProcessEnv = {}) {
  return readLangfuseConfig({ LANGFUSE_TRACING: 'true', LANGFUSE_PUBLIC_KEY: 'pk-test', LANGFUSE_SECRET_KEY: 'sk-test',
    LANGFUSE_BASE_URL: 'http://localhost:3035', ...overrides })
}
function capture() {
  const batches: LangfuseBatch[] = []
  const tracer = createLangfuseTracer(enabled(), { salt: 'correlation-test-salt', random: () => 0, now: () => 1770000000000,
    clientFactory: () => ({ async send(batch) { batches.push(structuredClone(batch)) } }) })
  return { tracer, batches, spans: () => batches.flatMap(batch => batch.resourceSpans.flatMap(resource => resource.scopeSpans.flatMap(scope => scope.spans))) }
}


function otlpCapture() {
  const batches: LangfuseBatch[] = []
  const tracer = createLangfuseTracer(enabled(), { salt: 'correlation-otlp-salt', random: () => 0, now: () => 1770000000000,
    fetch: async (_input, init) => { batches.push(JSON.parse(String(init?.body)) as LangfuseBatch); return Response.json({}) } })
  return { tracer, batches, spans: () => batches.flatMap(batch => batch.resourceSpans.flatMap(resource => resource.scopeSpans.flatMap(scope => scope.spans))) }
}

test('same business operation owns two child rounds with one parent and immutable attempt facts', () => {
  const p = project(), root = beginBusinessOperation({ id: 'op-rounds', projectId: p, domain: 'storyboard', operationId: 'op-rounds', stage: 'storyboard_planning' })!
  const first = beginOperationRound(root.id, { domain: 'storyboard', roundKind: 'subtask', roundKey: 'round-one', stage: 'storyboard_generation' })!
  const second = beginOperationRound(root.id, { domain: 'storyboard', roundKind: 'recovery', roundKey: 'round-two', stage: 'storyboard_repair' })!
  assert.equal(first.parent_id, root.id); assert.equal(second.parent_id, root.id)
  assert.equal(first.round_index, 0); assert.equal(second.round_index, 1)
  recordOperationDispatch(first.id, { requestId: 'req-one', modelTaskId: 'storyboard:first', stage: 'storyboard_generation', transportKind: 'text' })
  recordOperationSettlement(first.id, { requestId: 'req-one', delivery: 'completed', httpStatus: 200 })
  recordOperationDispatch(second.id, { requestId: 'req-two', modelTaskId: 'storyboard:second', stage: 'storyboard_repair', transportKind: 'text' })
  recordOperationSettlement(second.id, { requestId: 'req-two', delivery: 'completed', httpStatus: 200 })
  recordOperationOutcome(root.id, { terminalState: 'succeeded', resultCount: 2, reuseCount: 1 })
  const parent = reconcileOperationCorrelation(root.id)!
  const one = reconcileOperationCorrelation(first.id)!, two = reconcileOperationCorrelation(second.id)!
  assert.equal(parent.terminal.state, 'succeeded')
  assert.equal(parent.model.model_success_count, 0, 'child work is not promoted to the parent count')
  assert.equal(one.parent_id, root.id); assert.equal(two.parent_id, root.id)
  assert.equal(one.model.model_success_count, 1); assert.equal(two.model.model_success_count, 1)
  assert.equal(listOperationCorrelations(p).length, 3)
})

test('a completed parent with metrics but no dispatch never counts as model success', () => {
  const p = project(), root = beginBusinessOperation({ id: 'op-metrics-only', projectId: p, domain: 'canvas', operationId: 'op-metrics-only' })!
  recordOperationSettlement(root.id, { requestId: 'metrics-only-request', delivery: 'completed', httpStatus: 200 })
  recordOperationOutcome(root.id, { terminalState: 'succeeded' })
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.terminal.state, 'succeeded'); assert.equal(view.terminal.business_success, true)
  assert.equal(view.model.dispatch_count, 0); assert.equal(view.model.model_success_count, 0)
  assert.equal(view.model.metrics_only_count, 1); assert.equal(view.attempts[0]!.model_success, false)
  assert.ok(view.unknown_facts.includes('zero_dispatch_success'))
})

test('legacy settled metric rows without dispatch evidence stay non-success', () => {
  const p = project(), root = beginBusinessOperation({ id: 'op-legacy-metric', projectId: p, domain: 'canvas', modelTaskId: 'legacy-metric-task' })!
  db.prepare(`INSERT INTO model_request_tasks(id,project_id,label,owner,state,usage,created_at,updated_at)
    VALUES('legacy-metric-task',?,'历史指标','request','succeeded','{}',?,?)`).run(p, now(), now())
  db.prepare(`INSERT INTO model_request_attempts(task_id,id,state,metrics,updated_at)
    VALUES('legacy-metric-task','legacy-request','settled',?,?)`).run(JSON.stringify({ delivery: 'completed', transport_kind: 'text' }), now())
  recordOperationOutcome(root.id, { terminalState: 'succeeded' })
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.model.legacy_attempt_count, 1); assert.equal(view.model.legacy_settled_count, 1)
  assert.equal(view.model.model_success_count, 0)
  assert.ok(view.unknown_facts.includes('dispatch_evidence_missing'))
})

test('cancellation and a missing trace are explicit, never a successful model claim', () => {
  const p = project(), root = beginBusinessOperation({ id: 'op-cancel', projectId: p, domain: 'director', operationId: 'op-cancel' })!
  recordOperationTrace(root.id, { trace_state: 'absent' })
  recordOperationDispatch(root.id, { requestId: 'cancel-request', modelTaskId: 'director:cancel', transportKind: 'text' })
  recordOperationSettlement(root.id, { requestId: 'cancel-request', delivery: 'unknown', failureReason: 'disconnected' })
  recordOperationOutcome(root.id, { terminalState: 'cancelled', termination: 'cancelled' })
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.terminal.state, 'cancelled'); assert.equal(view.terminal.termination, 'cancelled')
  assert.equal(view.terminal.business_success, false); assert.equal(view.model.model_success_count, 0)
  assert.equal(view.trace.state, 'absent'); assert.ok(view.unknown_facts.includes('trace_correlation_unknown'))
})

test('a prior validation failure remains visible after a later successful attempt', () => {
  const p = project(), root = beginBusinessOperation({ id: 'op-validation-history', projectId: p, domain: 'source', operationId: 'op-validation-history' })!
  recordOperationDispatch(root.id, { requestId: 'validation-bad', modelTaskId: 'source:one', transportKind: 'text' })
  recordOperationSettlement(root.id, { requestId: 'validation-bad', delivery: 'completed', httpStatus: 200 })
  recordOperationOutcome(root.id, { terminalState: 'running', unknownFacts: ['validation_invalid_contract'] })
  recordOperationDispatch(root.id, { requestId: 'validation-good', modelTaskId: 'source:one', transportKind: 'text' })
  recordOperationSettlement(root.id, { requestId: 'validation-good', delivery: 'completed', httpStatus: 200 })
  recordOperationOutcome(root.id, { terminalState: 'succeeded', resultCount: 1 })
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.model.dispatch_count, 2); assert.equal(view.model.model_success_count, 2)
  assert.equal(view.terminal.state, 'succeeded'); assert.ok(view.unknown_facts.includes('validation_invalid_contract'))
})

test('confirmation followed by a persistence failure is terminal failure, not success', () => {
  const p = project(), root = beginBusinessOperation({ id: 'op-save-failure', projectId: p, domain: 'canvas', operationId: 'op-save-failure' })!
  recordOperationDispatch(root.id, { requestId: 'save-request', modelTaskId: 'canvas:run', transportKind: 'text' })
  recordOperationSettlement(root.id, { requestId: 'save-request', delivery: 'completed', httpStatus: 200 })
  recordOperationOutcome(root.id, { terminalState: 'succeeded', confirmation: 'confirmed', persistence: 'saved' })
  recordOperationOutcome(root.id, { persistence: 'failed' })
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.confirmation, 'confirmed'); assert.equal(view.persistence, 'failed')
  assert.equal(view.terminal.state, 'failed'); assert.equal(view.terminal.termination, 'failed')
  assert.equal(view.terminal.business_success, false)
})

test('a process restart preserves known terminal facts and turns only running work into unknown interruption', () => {
  const p = project()
  const known = beginBusinessOperation({ id: 'op-known-restart', projectId: p, domain: 'storyboard' })!
  recordOperationOutcome(known.id, { terminalState: 'succeeded' })
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', known.id)
  assert.equal(reconcileOperationCorrelation(known.id)!.terminal.state, 'succeeded')
  const running = beginBusinessOperation({ id: 'op-running-restart', projectId: p, domain: 'storyboard' })!
  recordOperationDispatch(running.id, { requestId: 'restart-request', transportKind: 'text' })
  assert.notEqual(operationCorrelationRuntimeId.length, 0)
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', running.id)
  const view = reconcileOperationCorrelation(running.id)!
  assert.equal(view.terminal.state, 'interrupted'); assert.equal(view.terminal.termination, 'unknown')
  assert.equal(view.terminal.business_success, false); assert.ok(view.unknown_facts.includes('restart_unknown_outcome'))
})

test('trace export keeps only salted references, fixed categories and counts', async () => {
  const c = capture(), privateId = 'PRIVATE_OPERATION_ID'
  const correlation = { operation_id: privateId, parent_operation_id: 'PRIVATE_PARENT_ID', business_task_id: 'PRIVATE_BUSINESS_TASK',
    model_task_id: 'PRIVATE_MODEL_TASK', domain: 'source' as const, round_kind: 'recovery' as const, round_index: 2,
    environment: 'test' as const, build_version: '1.2.3', contract_version: 'contract-v3', validation_version: 'validator-v4',
    stage: 'source_analysis', quota_source: 'task' as const, trace_state: 'present' as const, trace_id: 'a'.repeat(32),
    root_span_id: 'b'.repeat(16), terminal_state: 'succeeded' as const, termination: 'completed' as const,
    confirmation_state: 'confirmed' as const, persistence_state: 'saved' as const, business_success: true,
    result_count: 2, reuse_count: 1, model_dispatch_count: 3, model_settlement_count: 3, model_success_count: 2, metrics_only_count: 1,
    unknown_facts: ['trace_correlation_unknown', 'PRIVATE raw error text'] }
  const observation = c.tracer.observation({ taskId: 'PRIVATE_TASK_ID', projectId: 'PRIVATE_PROJECT', owner: 'request', correlation })
  observation.dispatch({ request_id: 'PRIVATE_REQUEST_ID', transport_kind: 'text' })
  observation.metrics({ request_id: 'PRIVATE_REQUEST_ID', delivery: 'completed', input_tokens: 4, output_tokens: 2 })
  observation.finish('succeeded', correlation)
  await c.tracer.flush()
  const raw = JSON.stringify(c.batches)
  for (const secret of [privateId, 'PRIVATE_PARENT_ID', 'PRIVATE_BUSINESS_TASK', 'PRIVATE_MODEL_TASK', 'PRIVATE_TASK_ID',
    'PRIVATE_PROJECT', 'PRIVATE_REQUEST_ID', 'PRIVATE raw error text', 'a'.repeat(32), 'b'.repeat(16)]) assert.equal(raw.includes(secret), false, secret)
  const root = c.spans().find(span => !span.parentSpanId)!
  const data = metadata(root)
  assert.equal(root.name, 'ai_operation')
  for (const key of ['operation_ref', 'parent_operation_ref', 'business_task_ref', 'model_task_ref', 'trace_ref', 'root_span_ref']) assert.match(String(data[key]), /^[a-f0-9]{64}$/, key)
  assert.equal(data.correlation_domain, 'source'); assert.equal(data.correlation_round, 'recovery'); assert.equal(data.correlation_round_index, 2)
  assert.equal(data.environment, 'test'); assert.equal(data.build_version, '1.2.3'); assert.equal(data.contract_version, 'contract-v3')
  assert.equal(data.validation_version, 'validator-v4'); assert.equal(data.correlation_stage, 'source_analysis'); assert.equal(data.quota_source, 'task')
  assert.equal(data.trace_state, 'present'); assert.equal(data.terminal_state, 'succeeded'); assert.equal(data.termination, 'completed')
  assert.equal(data.confirmation_state, 'confirmed'); assert.equal(data.persistence_state, 'saved'); assert.equal(data.business_success, true)
  assert.deepEqual([data.result_count, data.reuse_count, data.operation_model_dispatch_count, data.operation_model_settlement_count,
    data.operation_model_success_count, data.operation_metrics_only_count], [2, 1, 3, 3, 2, 1])
  assert.equal(data.model_dispatch_count, 1, 'the trace keeps its own actual child dispatch count')
  assert.deepEqual(data.unknown_facts, ['trace_correlation_unknown'])
  assert.equal(root.attributes.find(item => item.key === 'langfuse.trace.name')?.value.stringValue, 'ai_operation')
})

test('an exporter failure cannot change the business result or throw', async () => {
  const tracer = createLangfuseTracer(enabled(), { clientFactory: () => { throw new Error('PRIVATE exporter failure') } })
  const observation = tracer.observation({ taskId: 'private-task', owner: 'request', correlation: { operation_id: 'safe-operation', domain: 'canvas', terminal_state: 'succeeded' } })
  assert.doesNotThrow(() => { observation.dispatch({ request_id: 'private-request' }); observation.metrics({ request_id: 'private-request' }); observation.finish('succeeded') })
  await tracer.flush()
  assert.ok(tracer.status().failed > 0)
  const p = project(), root = beginBusinessOperation({ id: 'op-export-failure', projectId: p, domain: 'canvas' })!
  recordOperationOutcome(root.id, { terminalState: 'succeeded' })
  assert.equal(reconcileOperationCorrelation(root.id)!.terminal.state, 'succeeded')
})

test('one HTTP acceptance creates a stable operation, aliases the domain id and records a dispatched model success', async () => {
  const app = Fastify()
  registerOperationCorrelation(app); registerModelRequestObservation(app); registerAiOperations(app)
  app.post('/api/projects/:id/script/source/analysis', async () => {
    const context = currentModelRequestContext()!
    context.onDispatch?.({ request_id: 'http-request', transport_kind: 'text', operation_stage: 'source_analysis' })
    context.onMetrics?.({ request_id: 'http-request', delivery: 'completed', http_status: 200 })
    return { id: 'http-analysis-id', status: 'ready' }
  })
  const p = project()
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis`, headers: { 'x-ai-operation-id': 'http-operation' }, payload: {} })
    assert.equal(response.statusCode, 200)
    assert.equal(response.headers['x-ai-operation-id'], 'http-operation')
    const view = reconcileOperationCorrelation('http-operation')!
    assert.equal(view.domain, 'source'); assert.equal(view.operation_id, 'http-operation')
    assert.equal(view.terminal.state, 'succeeded'); assert.equal(view.model.model_success_count, 1)
    assert.ok(db.prepare('SELECT 1 FROM operation_correlation_aliases WHERE alias=? AND correlation_id=?').get('source:http-analysis-id', 'http-operation'))
    assert.ok(listOperationCorrelations(p).some(item => item.id === 'http-operation'))
  } finally { await app.close() }
})

test('director, storyboard, canvas and source keep their own domain aliases and explicit unknowns', () => {
  const p = project()
  for (const [domain, alias] of [['source', 'source:one'], ['director', 'director:one'], ['storyboard', 'storyboard:one'], ['canvas', 'canvas:one']] as const) {
    const root = beginBusinessOperation({ id: `op-${domain}`, projectId: p, domain })!
    linkOperationAlias(root.id, alias)
    const view = reconcileOperationCorrelation(alias)!
    assert.equal(view.id, `op-${domain}`); assert.equal(view.domain, domain)
    assert.equal(view.trace.state, 'unknown'); assert.ok(view.unknown_facts.includes('trace_correlation_unknown'))
  }
})

test('a 2xx recovery preparation with a failed analysis cannot write a successful parent', async () => {
  const app = Fastify()
  registerOperationCorrelation(app)
  app.post('/api/projects/:id/script/source/analysis/request-recovery/prepare', async () => ({
    analysis: { status: 'failed' }, recovery: { outcome: 'stopped', phase: 'stopped' },
  }))
  const p = project(), analysisId = 'failed-analysis-route'
  const parent = beginBusinessOperation({ id: 'failed-route-parent', projectId: p, domain: 'source', operationId: 'failed-route-parent' })!
  linkOperationAlias(parent.id, `source:${analysisId}`)
  recordOperationOutcome(parent.id, { terminalState: 'running', termination: 'unknown' })
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis/request-recovery/prepare`,
      headers: { 'x-ai-operation-id': 'failed-route-operation' },
      payload: { analysis_id: analysisId, cas_token: 'a'.repeat(64), client_action_id: 'failed-route-action', decision: 'reconcile_local' } })
    assert.equal(response.statusCode, 200)
    const parentView = reconcileOperationCorrelation(parent.id)!
    assert.equal(parentView.terminal.state, 'failed')
    assert.equal(parentView.terminal.business_success, false)
    const list = listOperationCorrelations(p)
    const child = list.find(item => item.parent_id === parent.id)!
    assert.ok(child); assert.equal(child.terminal.state, 'failed'); assert.equal(child.terminal.business_success, false)
  } finally { await app.close() }
})

function directorTask(projectId: string, taskId: string, status: string) {
  const stamp = now(), conversation = `conversation-${taskId}`
  db.prepare('INSERT INTO script_conversations (id,project_id,label,created_at,updated_at) VALUES (?,?,?,?,?)').run(conversation, projectId, 'fixture', stamp, stamp)
  db.prepare(`INSERT INTO script_director_tasks (id,project_id,conversation_id,user_message_id,message_id,request_hash,status,snapshot,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(taskId, projectId, conversation, 'user', 'message', 'hash', status,
    JSON.stringify({ id: taskId, project_id: projectId, status }), stamp, stamp)
}

test('director stream, cancel, continue and discard distinguish snapshots, candidates and business completion', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  app.post('/api/projects/:id/script/director/chat/stream', async (_request, reply) => { reply.type('text/event-stream'); return 'data: {"type":"close"}\n\n' })
  app.post('/api/projects/:id/script/director/tasks/:taskId/cancel', async () => ({ status: 'cancelled' }))
  app.post('/api/projects/:id/script/director/tasks/:taskId/continue', async () => ({ status: 'running' }))
  app.post('/api/projects/:id/script/director/tasks/:taskId/discard-draft', async () => ({ status: 'running' }))
  const p = project()
  try {
    const successId = 'director-success'
    directorTask(p, successId, 'succeeded')
    const success = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/chat/stream`, payload: { task: { id: successId } } })
    assert.equal(success.statusCode, 200)
    assert.equal(reconcileOperationCorrelation(`director:${successId}`)!.terminal.state, 'succeeded')

    const failedId = 'director-failed'
    directorTask(p, failedId, 'failed')
    await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/chat/stream`, payload: { task: { id: failedId } } })
    assert.equal(reconcileOperationCorrelation(`director:${failedId}`)!.terminal.state, 'failed')

    const noSnapshot = 'director-no-snapshot'
    await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/chat/stream`, payload: { task: { id: noSnapshot } } })
    const unknown = reconcileOperationCorrelation(`director:${noSnapshot}`)!
    assert.equal(unknown.terminal.state, 'unknown')
    assert.equal(unknown.terminal.business_success, false)
    assert.ok(unknown.unknown_facts.includes('stream_terminal_unobserved'))

    const cancelId = 'director-cancel'
    directorTask(p, cancelId, 'running')
    await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/tasks/${cancelId}/cancel`, payload: {} })
    db.prepare("UPDATE script_director_tasks SET status='cancelled',snapshot=? WHERE id=?").run(JSON.stringify({ id: cancelId, project_id: p, status: 'cancelled' }), cancelId)
    assert.equal(reconcileOperationCorrelation(`director:${cancelId}`)!.terminal.state, 'cancelled')

    const continueId = 'director-continue'
    const parent = beginBusinessOperation({ id: `director:${continueId}`, projectId: p, domain: 'director', stage: 'director_creation' })!
    recordOperationOutcome(parent.id, { terminalState: 'failed', observedAt: 10 })
    directorTask(p, continueId, 'running')
    await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/tasks/${continueId}/continue`, payload: {} })
    assert.equal(reconcileOperationCorrelation(parent.id)!.terminal.state, 'running')
    db.prepare("UPDATE script_director_tasks SET status='succeeded',snapshot=? WHERE id=?").run(JSON.stringify({ id: continueId, project_id: p, status: 'succeeded' }), continueId)
    assert.equal(reconcileOperationCorrelation(parent.id)!.terminal.state, 'succeeded')

    const discardId = 'director-discard'
    const discardParent = beginBusinessOperation({ id: `director:${discardId}`, projectId: p, domain: 'director' })!
    recordOperationOutcome(discardParent.id, { terminalState: 'running', termination: 'unknown' })
    directorTask(p, discardId, 'running')
    await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/tasks/${discardId}/discard-draft`, payload: {} })
    const discard = reconcileOperationCorrelation(discardParent.id)!
    assert.equal(discard.terminal.state, 'running')
    assert.equal(discard.terminal.business_success, false)
  } finally { await app.close() }
})

test('correlation storage failure cannot change the business response', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  app.post('/api/projects/:id/script/source/analysis', async () => ({ status: 'ready' }))
  const p = project(), operation = 'storage-failure-operation'
  db.exec(`CREATE TRIGGER fail_correlation_insert BEFORE INSERT ON operation_correlations
    WHEN NEW.project_id='${p}' BEGIN SELECT RAISE(ABORT,'injected correlation storage failure'); END`)
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis`, headers: { 'x-ai-operation-id': operation }, payload: {} })
    assert.equal(response.statusCode, 200)
    assert.deepEqual(response.json(), { status: 'ready' })
    assert.equal(db.prepare('SELECT 1 FROM operation_correlations WHERE id=?').get(operation), undefined)
  } finally { db.exec('DROP TRIGGER fail_correlation_insert'); await app.close() }
})

test('storyboard request id echoed by resume and cancel never deletes or self-links the business parent', async () => {
  const app = Fastify(); registerOperationCorrelation(app); registerAiOperations(app)
  const requestId = 'storyboard-request-echo'
  app.post('/api/projects/:id/script/storyboard/tasks', async () => ({ id: requestId, status: 'running' }))
  app.post('/api/projects/:id/script/storyboard/tasks/:taskId/resume', async () => ({ id: requestId, status: 'running' }))
  app.post('/api/projects/:id/script/storyboard/tasks/:taskId/cancel', async () => ({ id: requestId, status: 'cancelled' }))
  app.post('/api/projects/:id/script/storyboard/commit', async () => ({ shots: [], replayed: false }))
  const p = project()
  try {
    const first = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/tasks`, headers: { 'x-ai-operation-id': 'storyboard-accept-op' }, payload: { request_id: requestId } })
    assert.equal(first.statusCode, 200)
    const parent = beginBusinessOperation({ id: `storyboard:${requestId}`, projectId: p, domain: 'storyboard', modelTaskId: 'storyboard:model-task' })!
    recordOperationDispatch(parent.id, { requestId: 'storyboard-model-request', modelTaskId: 'storyboard:model-task', transportKind: 'text' })
    for (let round = 0; round < 2; round++) {
      const resumed = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/tasks/${requestId}/resume`, headers: { 'x-ai-operation-id': `storyboard-resume-${round}` }, payload: {} })
      assert.equal(resumed.statusCode, 200)
    }
    const cancelled = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/tasks/${requestId}/cancel`, headers: { 'x-ai-operation-id': 'storyboard-cancel-op' }, payload: {} })
    assert.equal(cancelled.statusCode, 200)
    assert.ok(db.prepare('SELECT 1 FROM operation_correlations WHERE id=?').get(`storyboard:${requestId}`), 'the stable parent must remain')
    const rows = db.prepare('SELECT id,parent_id,model_task_id FROM operation_correlations WHERE project_id=?').all(p) as Array<{ id: string; parent_id: string | null; model_task_id: string | null }>
    assert.ok(rows.every(item => item.parent_id !== item.id), 'no round may point to itself')
    const root = rows.find(item => item.id === `storyboard:${requestId}`)!
    assert.equal(root.model_task_id, 'storyboard:model-task')
    assert.equal(rows.filter(item => item.parent_id === root.id).length, 3)
    assert.equal(resolveOperationCorrelation('storyboard-accept-op')!.id, `storyboard:${requestId}`, 'the page operation id remains an alias of the request identity')
    assert.equal(rows.find(item => item.id === 'storyboard-accept-op'), undefined, 'the operation alias does not replace the request identity row')
    const commit = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/commit`, payload: { request_id: 'storyboard-commit-request' } })
    assert.equal(commit.statusCode, 200)
    const commitView = reconcileOperationCorrelation('storyboard:storyboard-commit-request')!
    assert.equal(commitView.terminal.state, 'succeeded'); assert.equal(commitView.confirmation, 'confirmed'); assert.equal(commitView.persistence, 'saved')
  } finally { await app.close() }
})

test('real HTTP response and model observation export the final business terminal, not a stale running root', async () => {
  const c = capture(), app = Fastify()
  registerOperationCorrelation(app); registerModelRequestObservation(app, c.tracer); registerAiOperations(app)
  app.post('/api/projects/:id/script/source/analysis', async () => {
    const context = currentModelRequestContext()!
    for (const request of ['export-one', 'export-two', 'export-three']) {
      context.onDispatch?.({ request_id: request, transport_kind: 'text', operation_stage: 'source_analysis' })
      context.onMetrics?.({ request_id: request, delivery: 'completed', http_status: 200 })
    }
    return { id: 'export-analysis', status: 'ready' }
  })
  const p = project()
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis`, headers: { 'x-ai-operation-id': 'export-operation' }, payload: {} })
    assert.equal(response.statusCode, 200)
    await c.tracer.flush()
    const root = c.spans().find(span => !span.parentSpanId)!
    const data = metadata(root)
    assert.equal(data.terminal_state, 'succeeded')
    assert.equal(data.business_success, true)
    assert.equal(data.operation_model_success_count, 3)
    assert.equal(data.state, 'succeeded')
    const children = c.spans().filter(span => !!span.parentSpanId)
    assert.equal(children.length, 3)
    for (const child of children) assert.equal(metadata(child).terminal_state, undefined, 'child spans do not carry a stale business terminal')
  } finally { await app.close() }
})


test('a durable model root is exported only after the business terminal and carries the final receipt', async () => {
  const c = otlpCapture(), app = Fastify()
  registerOperationCorrelation(app); registerModelRequestObservation(app, c.tracer)
  const requestId = 'durable-export-request'
  app.post('/api/projects/:id/script/storyboard/tasks', async () => {
    const context = currentModelRequestContext()!
    context.onDispatch?.({ request_id: 'durable-model-request', transport_kind: 'text' })
    context.onMetrics?.({ request_id: 'durable-model-request', delivery: 'completed', http_status: 200 })
    return { id: requestId, status: 'running' }
  })
  const p = project()
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/tasks`, payload: { request_id: requestId } })
    assert.equal(response.statusCode, 200)
    await c.tracer.flush()
    assert.equal(c.spans().some(span => !span.parentSpanId), false, 'no root before the business terminal')
    recordOperationOutcome(`storyboard:${requestId}`, { terminalState: 'succeeded', observedAt: Date.now() })
    await c.tracer.flush()
    const root = c.spans().find(span => !span.parentSpanId)!
    const data = metadata(root)
    assert.equal(root.name, 'ai_operation')
    assert.equal(data.terminal_state, 'succeeded')
    assert.equal(data.business_success, true)
    assert.equal(data.operation_model_success_count, 1)
    assert.equal(data.state, 'succeeded')
  } finally { await app.close() }
})

test('deferred export observes a DB-only storyboard success through the real route', async () => {
  const c = otlpCapture(), app = Fastify()
  registerOperationCorrelation(app); registerModelRequestObservation(app, c.tracer)
  const requestId = 'deferred-db-request'
  app.post('/api/projects/:id/script/storyboard/tasks', async () => {
    const context = currentModelRequestContext()!
    context.onDispatch?.({ request_id: 'deferred-model-request', transport_kind: 'text' })
    context.onMetrics?.({ request_id: 'deferred-model-request', delivery: 'completed', http_status: 200 })
    return { id: requestId, status: 'running' }
  })
  const p = project()
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/tasks`, payload: { request_id: requestId } })
    assert.equal(response.statusCode, 200)
    await c.tracer.flush()
    assert.equal(c.spans().some(span => !span.parentSpanId), false)
    db.prepare('INSERT INTO script_step_checkpoints (project_id,namespace,cache_key,payload,updated_at) VALUES (?,?,?,?,?)')
      .run(p, `storyboard-planning-task:${requestId}`, 'key', JSON.stringify({ snapshot: { id: requestId, project_id: p, status: 'succeeded' } }), now())
    await new Promise(resolve => setTimeout(resolve, 2_200))
    await c.tracer.flush()
    const root = c.spans().find(span => !span.parentSpanId)!
    const data = metadata(root)
    assert.equal(data.terminal_state, 'succeeded')
    assert.equal(data.business_success, true)
    assert.equal(data.operation_model_success_count, 1)
  } finally { await app.close() }
})


test('read-only context and lookup 200 responses do not create a business operation or write receipt', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  app.post('/api/projects/:id/script/storyboard/context', async () => ({ scenes: [] }))
  app.post('/api/projects/:id/script/storyboard/tasks/lookup', async () => ({ task: null }))
  app.post('/api/projects/:id/script/source/analysis/revalidate', async () => ({ status: 'ready' }))
  const p = project()
  try {
    for (const path of ['script/storyboard/context', 'script/storyboard/tasks/lookup', 'script/source/analysis/revalidate']) {
      const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/${path}`, headers: { 'x-ai-operation-id': `readonly-${path}` }, payload: {} })
      assert.equal(response.statusCode, 200)
    }
    assert.equal(listOperationCorrelations(p).length, 0)
  } finally { await app.close() }
})

test('storyboard plan, a different commit request id and canvas handoff are linked only by exact stable keys', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const planId = 'storyboard-plan-linked', signature = 'a'.repeat(64), otherSignature = 'b'.repeat(64)
  app.post('/api/projects/:id/script/storyboard/tasks', async () => ({ id: planId, status: 'succeeded', result: { signature } }))
  app.post('/api/projects/:id/script/storyboard/commit', async () => ({ shots: [{ id: 'shot-linked' }], design_id: 'design-linked' }))
  app.post('/api/projects/:id/script/storyboard/canvas', async () => ({ shots: [{ id: 'shot-linked' }], design_id: 'design-linked' }))
  const p = project()
  try {
    await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/tasks`, payload: { request_id: planId } })
    const commit = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/commit`, payload: { request_id: 'commit-request-linked', signature } })
    assert.equal(commit.statusCode, 200)
    const commitView = reconcileOperationCorrelation('storyboard:commit-request-linked')!
    assert.ok(commitView.links.some(link => link.kind === 'storyboard_commit_plan' && link.to_id === `storyboard:${planId}`))
    const canvas = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/canvas`, payload: { design_id: 'design-linked', shot_ids: ['shot-linked'] } })
    assert.equal(canvas.statusCode, 200)
    const canvasRows = listOperationCorrelations(p).filter(item => item.domain === 'storyboard' && item.id !== `storyboard:${planId}` && item.id !== 'storyboard:commit-request-linked')
    const handoff = canvasRows.find(item => item.links.some(link => link.kind === 'canvas_handoff_commit'))!
    assert.ok(handoff)
    assert.ok(handoff.links.some(link => link.kind === 'canvas_handoff_commit' && link.to_id === 'storyboard:commit-request-linked'))
    await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/commit`, payload: { request_id: 'other-commit', signature: otherSignature } })
    const other = reconcileOperationCorrelation('storyboard:other-commit')!
    assert.equal(other.links.some(link => link.kind === 'storyboard_commit_plan'), false)
  } finally { await app.close() }
})


test('source attempts merge the task ledger with live correlation evidence and expose missing dispatch explicitly', () => {
  const p = project(), runId = 'source-count-run', stamp = now()
  db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('source-revision-count', p, '{}', '正文', 'a'.repeat(64), 'v1', '{}', '{}', stamp)
  db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'failed','{}',?,?)`).run(runId, p, 'source-revision-count', '{}', 'cfg', 'v1', 'prompt-v1', 'schema-v1', 'validator-v1', stamp, stamp)
  db.prepare(`INSERT INTO analysis_tasks (id,run_id,task_key,kind,input,input_hash,dependencies,budget,priority,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,'source',?,'hash','[]','{}',0,'failed','{}',?,?)`).run('source-count-task', runId, 'story:1', '{}', stamp, stamp)
  for (let index = 0; index < 7; index++) db.prepare(`INSERT INTO model_attempts (id,task_id,attempt_no,normalized_input,normalized_input_hash,model_id,contract_version,provider_request_id,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,? ,?,'model','contract-v1',?,?,?,?,?)`).run(`source-count-attempt-${index}`, 'source-count-task', index + 1, '{}', `hash-${index}`,
      index === 0 ? 'provider-request-1' : null, index === 0 ? 'completed' : 'failed', '{}', stamp, stamp)
  const root = beginBusinessOperation({ id: 'source-count-root', projectId: p, domain: 'source' })!
  linkOperationAlias(root.id, `source:${runId}`)
  recordOperationOutcome(root.id, { terminalState: 'running', termination: 'unknown' })
  recordOperationDispatch(root.id, { requestId: 'source-correlated-request' })
  const view = reconcileOperationCorrelation(root.id)!
  // Six ledger attempts plus the live dispatch that the ledger has no task
  // for: identity merge keeps all seven ledger rows and adds the eighth.
  assert.equal(view.model.attempt_count, 8)
  assert.equal(view.model.dispatch_count, 2)
  assert.equal(view.model.unknown_dispatch_count, 6)
  assert.equal(view.model.auxiliary_dispatch_count, 0)
  assert.equal(view.model.model_success_count, 1)
  assert.equal(view.attempts.length, 8)
  assert.ok(view.attempts.some(item => item.model_success))
  assert.ok(view.unknown_facts.includes('dispatch_evidence_missing'))
  assert.equal(view.terminal.state, 'failed')
  assert.equal(view.terminal.business_success, false)
})

test('an authoritative source success is persisted before a not-dispatched retry rejection and survives restart', async () => {
  const app = Fastify(); registerOperationCorrelation(app); registerAiOperations(app)
  app.post('/api/projects/:id/script/source/analysis', async () => ({ status: 'running' }))
  const p = project(), stamp = now(), runId = 'retry-source-run'
  try {
    const first = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis`, headers: { 'x-ai-operation-id': 'retry-source-operation' }, payload: { model_id: 'model-a' } })
    assert.equal(first.statusCode, 200)
    db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run('retry-source-revision', p, '{}', '正文', 'b'.repeat(64), 'v1', '{}', '{}', stamp)
    db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,'ready','{}',?,?)`).run(runId, p, 'retry-source-revision', '{}', 'cfg', 'v1', 'prompt-v1', 'schema-v1', 'validator-v1', stamp, stamp)
    linkOperationAlias('retry-source-operation', `source:${runId}`)
    assert.equal(db.prepare('SELECT terminal_state FROM operation_correlations WHERE id=?').get('retry-source-operation')?.terminal_state, 'running')
    const retry = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis`, headers: { 'x-ai-operation-id': 'retry-source-operation' }, payload: { model_id: 'model-b' } })
    assert.equal(retry.statusCode, 409)
    assert.equal(retry.json().code, 'ai_operation_conflict')
    const view = reconcileOperationCorrelation('retry-source-operation')!
    assert.equal(view.terminal.state, 'succeeded'); assert.equal(view.terminal.business_success, true)
    assert.ok(view.history_facts.includes('request_rejected'))
    assert.ok(view.history_facts.includes('ai_operation_conflict'))
    assert.equal((db.prepare('SELECT terminal_state FROM operation_correlations WHERE id=?').get('retry-source-operation') as { terminal_state: string }).terminal_state, 'succeeded')
    db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', 'retry-source-operation')
    assert.equal(reconcileOperationCorrelation('retry-source-operation')!.terminal.state, 'succeeded')
  } finally { await app.close() }
})

test('a current 200 running receipt is accepted after an older failure, while a genuinely late running receipt stays ignored', () => {
  const p = project(), root = beginBusinessOperation({ id: 'running-receipt-root', projectId: p, domain: 'storyboard' })!
  recordOperationOutcome(root.id, { terminalState: 'failed', observedAt: 100 })
  recordOperationOutcome(root.id, { terminalState: 'running', observedAt: 200 })
  let view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.terminal.state, 'running'); assert.equal(view.history_facts.includes('late_terminal_ignored'), false)
  recordOperationOutcome(root.id, { terminalState: 'succeeded', observedAt: 300 })
  recordOperationOutcome(root.id, { terminalState: 'running', observedAt: 250 })
  view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.terminal.state, 'succeeded')
  assert.ok(view.history_facts.includes('late_terminal_ignored'))
})

test('real plan, review, repair and async task responses distinguish candidate completion from adoption', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const planSignature = 'c'.repeat(64), reviewSignature = 'd'.repeat(64), repairSignature = 'e'.repeat(64), taskSignature = 'f'.repeat(64)
  app.post('/api/projects/:id/script/storyboard/plan', async () => ({ signature: planSignature, scenes: [{ scene_id: 'scene' }], directing_review: { status: 'passed' } }))
  app.post('/api/projects/:id/script/storyboard/review', async () => ({ signature: reviewSignature, directing_review: { status: 'warnings' } }))
  app.post('/api/projects/:id/script/storyboard/repair', async () => ({ signature: repairSignature, directing_review: { status: 'needs_work' } }))
  app.post('/api/projects/:id/script/storyboard/tasks', async () => ({ id: 'async-plan', status: 'succeeded', result: { signature: taskSignature, scenes: [], directing_review: { status: 'passed' } } }))
  const p = project()
  try {
    for (const [path, payload] of [['plan', { signature: planSignature }], ['review', { signature: reviewSignature }], ['repair', { signature: repairSignature }], ['tasks', { request_id: 'async-plan' }]] as const) {
      const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/${path}`, payload })
      assert.equal(response.statusCode, 200)
    }
    const plan = reconcileOperationCorrelation(operationCorrelationsByKey(p, 'storyboard_plan', planSignature)[0]!)!
    assert.equal(plan.terminal.state, 'succeeded'); assert.equal(plan.confirmation, 'not_requested'); assert.equal(plan.persistence, 'not_requested')
    const review = reconcileOperationCorrelation(operationCorrelationsByKey(p, 'storyboard_review_plan', reviewSignature)[0]!)!
    assert.equal(review.terminal.state, 'succeeded'); assert.equal(review.confirmation, 'not_requested')
    const repair = reconcileOperationCorrelation(operationCorrelationsByKey(p, 'storyboard_repair_plan', repairSignature)[0]!)!
    assert.equal(repair.terminal.state, 'partial'); assert.equal(repair.confirmation, 'not_requested')
    const task = reconcileOperationCorrelation('storyboard:async-plan')!
    assert.equal(task.terminal.state, 'succeeded'); assert.equal(task.confirmation, 'not_requested'); assert.equal(task.persistence, 'not_requested')
  } finally { await app.close() }
})

test('canvas and storyboard control routes attach evidence without rewriting a completed parent', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  app.post('/api/projects/:id/script/canvas/cancel', async () => ({ preparation: { state: 'cancelled' } }))
  app.post('/api/projects/:id/script/canvas/recovery', async () => ({ preparation: { state: 'running' } }))
  app.post('/api/projects/:id/script/canvas/discard', async () => ({ preparation: { state: 'complete' } }))
  app.post('/api/projects/:id/script/storyboard/tasks/cancel-request', async () => ({ cancelled: true, task: null }))
  app.post('/api/ai-operations/:operationId/stop', async () => ({ stopped: true, remote_cancelled: false }))
  const p = project(), stamp = now()
  const canvas = beginBusinessOperation({ id: 'canvas:control-run', projectId: p, domain: 'canvas' })!
  recordOperationOutcome(canvas.id, { terminalState: 'succeeded' })
  const storyboard = beginBusinessOperation({ id: 'storyboard:control-request', projectId: p, domain: 'storyboard' })!
  recordOperationOutcome(storyboard.id, { terminalState: 'succeeded' })
  db.prepare(`INSERT INTO ai_operations (id,project_id,route,fingerprint,state,owner,lease_until,created_at,updated_at)
    VALUES ('stop-operation',?,'/api/projects/${p}/generate','hash','running','owner',0,?,?)`).run(p, stamp, stamp)
  const stop = beginBusinessOperation({ id: 'stop-operation', projectId: p, domain: 'other' })!
  recordOperationOutcome(stop.id, { terminalState: 'succeeded' })
  try {
    const cancel = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/canvas/cancel`, payload: { run_id: 'control-run', scene_ids: [], owner_request_id: 'owner' } })
    assert.equal(cancel.statusCode, 200)
    const cancelRound = listOperationCorrelations(p).find(item => item.parent_id === canvas.id && item.terminal.state === 'cancelled')!
    assert.ok(cancelRound)
    assert.equal(reconcileOperationCorrelation(canvas.id)!.terminal.state, 'succeeded')
    const recovery = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/canvas/recovery`, payload: { run_id: 'control-run', scene_ids: [] } })
    assert.equal(recovery.statusCode, 200)
    assert.ok(listOperationCorrelations(p).some(item => item.parent_id === canvas.id && item.unknown_facts.includes('recovery_queried')))
    const discard = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/canvas/discard`, payload: { run_id: 'control-run', scene_ids: [], signature: 'a'.repeat(64) } })
    assert.equal(discard.statusCode, 200)
    const cancelRequest = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/tasks/cancel-request`, payload: { request_id: 'control-request' } })
    assert.equal(cancelRequest.statusCode, 200)
    assert.ok(listOperationCorrelations(p).some(item => item.parent_id === storyboard.id && item.terminal.state === 'cancelled'))
    const stopped = await app.inject({ method: 'POST', url: '/api/ai-operations/stop-operation/stop', payload: {} })
    assert.equal(stopped.statusCode, 200)
    const stopRound = listOperationCorrelations(p).find(item => item.parent_id === stop.id)!
    assert.ok(stopRound.unknown_facts.includes('local_stop_requested'))
    assert.equal(stopRound.stage, 'operation_stop')
    assert.equal(reconcileOperationCorrelation(stop.id)!.terminal.state, 'succeeded')
  } finally { await app.close() }
})

test('trace absence keeps its explicit reason instead of collapsing to disabled', () => {
  const p = project(), root = beginBusinessOperation({ id: 'trace-reason-root', projectId: p, domain: 'canvas' })!
  recordOperationTrace(root.id, { trace_state: 'unknown', trace_reason: 'missing_credentials' })
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.trace.state, 'unknown'); assert.equal(view.trace.reason, 'missing_credentials')
  assert.equal(operationCorrelationMetadataForTrace(root.id)!.trace_reason, 'missing_credentials')
})

test('a canvas run with unknown state stays unknown instead of being reported as interrupted', () => {
  const p = project(), stamp = now(), run = 'canvas-unknown-run'
  db.exec(`CREATE TABLE IF NOT EXISTS model_unit_checkpoints (
    project_id TEXT NOT NULL, namespace TEXT NOT NULL, identity_hash TEXT NOT NULL, payload TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(project_id,namespace,identity_hash))`)
  db.prepare('INSERT OR REPLACE INTO model_unit_checkpoints(project_id,namespace,identity_hash,payload,updated_at) VALUES(?,?,?,?,?)')
    .run(p, 'canvas-preparation-runs:test', 'hash', JSON.stringify({ steps: { manifest: { value: { runs: [{ id: run, state: 'unknown' }] } } } }), stamp)
  const root = beginBusinessOperation({ id: `canvas:${run}`, projectId: p, domain: 'canvas' })!
  recordOperationOutcome(root.id, { terminalState: 'running', termination: 'unknown' })
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.terminal.state, 'unknown')
  assert.notEqual(view.terminal.state, 'interrupted')
})


test('a real canvas accepted-then-interrupted run stays unknown in view, DB and export metadata', async () => {
  const p = project(), requestId = 'canvas-unknown-http-run'
  const scope = { projectId: p, sceneIds: ['scene'], signature: 'a'.repeat(64), namespaces: ['visual-profiles:offline-fixture'] }
  const plan = { signature: scope.signature, scene_ids: scope.sceneIds, profiles: [], status: 'complete' as const }
  const coordinator = canvasPreparationRuns(scope), controller = new AbortController()
  let reject!: (error: unknown) => void
  const pending = coordinator.execute({ request_id: requestId }, controller.signal, async () => {
    beginTextRequest({ request_bytes: 10, estimated_input_tokens: 1, reserved_output_tokens: 1 })
    const history = generationUnitStore(p, scope.namespaces[0]!, { raw: 1 }), state = history.read(), hash = 'b'.repeat(64)
    state.steps['response:unit:original'] = { input_hash: hash, value: { input_hash: hash, initial_started: { input_hash: hash } } }; history.save(state)
    await new Promise((_, fail) => { reject = fail }); return plan
  })
  controller.abort(); reject(controller.signal.reason); await assert.rejects(pending)
  const caps = canvasPreparationRuns(scope).snapshot()!.preparation
  assert.equal(caps.state, 'unknown'); assert.equal(caps.can_retry_failed, false); assert.equal(caps.can_restart_all, false)
  const root = beginBusinessOperation({ id: `canvas:${caps.run_id}`, projectId: p, domain: 'canvas' })!
  recordOperationOutcome(root.id, { terminalState: 'running', termination: 'unknown' })
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.terminal.state, 'unknown'); assert.equal(view.terminal.business_success, false)
  assert.ok(view.unknown_facts.includes('unknown_delivery'))
  assert.equal((db.prepare('SELECT terminal_state FROM operation_correlations WHERE id=?').get(root.id) as { terminal_state: string }).terminal_state, 'unknown')
  assert.equal(operationCorrelationMetadataForTrace(root.id)!.terminal_state, 'unknown')
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', root.id)
  assert.equal(reconcileOperationCorrelation(root.id)!.terminal.state, 'unknown')
})

test('recovery child rounds resolve their own domain identity instead of the parent id suffix', () => {
  const p = project(), stamp = now()
  // Source domain: a ready analysis run identified through the parent alias.
  db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('child-source-revision', p, '{}', '正文', 'c'.repeat(64), 'v1', '{}', '{}', stamp)
  db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'ready','{}',?,?)`).run('child-source-run', p, 'child-source-revision', '{}', 'cfg', 'v1', 'p-v1', 's-v1', 'v-v1', stamp, stamp)
  db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('child-source-own-revision', p, '{}', '正文', 'e'.repeat(64), 'v1', '{}', '{}', stamp)
  db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'ready','{}',?,?)`).run('child-source-own', p, 'child-source-own-revision', '{}', 'cfg', 'v1', 'p-v1', 's-v1', 'v-v1', stamp, stamp)
  const sourceRoot = beginBusinessOperation({ id: 'source:child-source-run', projectId: p, domain: 'source' })!
  const sourceChild = beginOperationRound(sourceRoot.id, { domain: 'source', roundKind: 'recovery', projectId: p })!
  linkOperationAlias(sourceChild.id, 'source:child-source-own')
  // Director domain: the durable task id lives in the root.
  directorTask(p, 'child-director-task', 'succeeded')
  const directorRoot = beginBusinessOperation({ id: 'director:child-director-task', projectId: p, domain: 'director' })!
  const directorChild = beginOperationRound(directorRoot.id, { domain: 'director', roundKind: 'recovery', projectId: p })!
  // Storyboard domain: the checkpoint is keyed by the root request id.
  db.prepare('INSERT INTO script_step_checkpoints (project_id,namespace,cache_key,payload,updated_at) VALUES (?,?,?,?,?)')
    .run(p, 'storyboard-planning-task:child-storyboard', 'key', JSON.stringify({ snapshot: { id: 'child-storyboard', project_id: p, status: 'succeeded' } }), stamp)
  const storyboardRoot = beginBusinessOperation({ id: 'storyboard:child-storyboard', projectId: p, domain: 'storyboard' })!
  const storyboardChild = beginOperationRound(storyboardRoot.id, { domain: 'storyboard', roundKind: 'recovery', projectId: p })!
  // Canvas domain: the run lives in the parent alias.
  db.exec(`CREATE TABLE IF NOT EXISTS model_unit_checkpoints (
    project_id TEXT NOT NULL, namespace TEXT NOT NULL, identity_hash TEXT NOT NULL, payload TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(project_id,namespace,identity_hash))`)
  db.prepare('INSERT OR REPLACE INTO model_unit_checkpoints(project_id,namespace,identity_hash,payload,updated_at) VALUES(?,?,?,?,?)')
    .run(p, 'canvas-preparation-runs:child', 'hash', JSON.stringify({ steps: { manifest: { value: { runs: [{ id: 'child-canvas', state: 'complete' }] } } } }), stamp)
  const canvasRoot = beginBusinessOperation({ id: 'canvas:child-canvas', projectId: p, domain: 'canvas' })!
  const canvasChild = beginOperationRound(canvasRoot.id, { domain: 'canvas', roundKind: 'recovery', projectId: p })!
  for (const child of [sourceChild, directorChild, storyboardChild, canvasChild]) {
    if (child !== sourceChild) recordOperationOutcome(child.id, { terminalState: 'succeeded', termination: 'completed' })
    const view = reconcileOperationCorrelation(child.id)!
    assert.equal(view.terminal.state, 'succeeded', child.id)
    assert.equal((db.prepare('SELECT terminal_state FROM operation_correlations WHERE id=?').get(child.id) as { terminal_state: string }).terminal_state, 'succeeded')
    assert.equal(operationCorrelationMetadataForTrace(child.id)!.terminal_state, 'succeeded')
    db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', child.id)
    assert.equal(reconcileOperationCorrelation(child.id)!.terminal.state, 'succeeded')
  }
  // A later uncertain round does not borrow the parent's older success.
  recordOperationOutcome(directorRoot.id, { terminalState: 'succeeded', observedAt: 10 })
  const uncertain = beginOperationRound(directorRoot.id, { domain: 'director', roundKind: 'recovery', projectId: p })!
  recordOperationOutcome(uncertain.id, { terminalState: 'unknown', termination: 'unknown', observedAt: 20 })
  assert.equal(reconcileOperationCorrelation(uncertain.id)!.terminal.state, 'unknown')
  assert.equal(reconcileOperationCorrelation(directorRoot.id)!.terminal.state, 'succeeded')
})

test('canvas commit action receipts separate pre-write rejection, true write failure and repeated success from the prepared run', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  app.post('/api/projects/:id/script/canvas/commit', async (request, reply) => {
    const fail = (request.body as { fail?: string } | undefined)?.fail
    if (fail === '409') return reply.code(409).send({ code: 'canvas_preparation_adoption_blocked' })
    if (fail === '422') return reply.code(422).send({ code: 'validation_failed' })
    if (fail === '500') return reply.code(500).send({ code: 'storage_failed' })
    return { shots: [{ id: 'shot-commit' }], visual_profiles: [] }
  })
  const p = project(), signature = 'a'.repeat(64)
  const prepared = beginBusinessOperation({ id: 'canvas:commit-run', projectId: p, domain: 'canvas' })!
  recordOperationOutcome(prepared.id, { terminalState: 'succeeded' })
  const action = () => {
    const rows = listOperationCorrelations(p).filter(item => item.parent_id === prepared.id && item.id.includes(':canvas-commit:'))
    return rows[0]
  }
  try {
    for (const [fail, expected] of [['409', 'unknown'], ['422', 'unknown'], ['500', 'failed']] as const) {
      await app.inject({ method: 'POST', url: `/api/projects/${p}/script/canvas/commit`, payload: { run_id: 'commit-run', signature, fail } })
      const view = action()!
      assert.equal(view.terminal.state, expected)
      if (fail === '409') assert.ok(view.history_facts.includes('canvas_preparation_adoption_blocked'))
      if (fail === '500') { assert.equal(view.persistence, 'failed'); assert.equal(view.confirmation, 'failed') }
      assert.equal(reconcileOperationCorrelation(prepared.id)!.terminal.state, 'succeeded')
    }
    await app.inject({ method: 'POST', url: `/api/projects/${p}/script/canvas/commit`, payload: { run_id: 'commit-run', signature } })
    assert.equal(action()!.terminal.state, 'succeeded')
    assert.equal(action()!.confirmation, 'confirmed')
    assert.equal(action()!.persistence, 'saved')
    await app.inject({ method: 'POST', url: `/api/projects/${p}/script/canvas/commit`, payload: { run_id: 'commit-run', signature, fail: '409' } })
    assert.equal(action()!.terminal.state, 'succeeded')
    assert.equal(reconcileOperationCorrelation(prepared.id)!.terminal.state, 'succeeded')
  } finally { await app.close() }
})

test('real visual analyze and node proposal routes record candidates without claiming canvas node writes', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  app.post('/api/projects/:id/visual-profiles/analyze', async () => ({ status: 'complete', profiles: [] }))
  app.post('/api/projects/:id/canvases/:canvasId/node-proposals', async () => ({ id: 'proposal-1', created_node_id: 'node-1', prompt: '候选', changes: [] }))
  const p = project()
  try {
    const analyzed = await app.inject({ method: 'POST', url: `/api/projects/${p}/visual-profiles/analyze`, headers: { 'x-ai-operation-id': 'visual-analyze-op' }, payload: { model_id: 'model', scene_ids: ['scene'] } })
    assert.equal(analyzed.statusCode, 200)
    const analysisView = reconcileOperationCorrelation('visual-analyze-op')!
    assert.equal(analysisView.terminal.state, 'succeeded')
    assert.equal(analysisView.confirmation, 'not_requested')
    assert.equal(analysisView.persistence, 'not_requested')
    const proposed = await app.inject({ method: 'POST', url: `/api/projects/${p}/canvases/canvas/node-proposals`, headers: { 'x-ai-operation-id': 'node-proposal-op' }, payload: { text_model_id: 'model' } })
    assert.equal(proposed.statusCode, 200)
    const proposalView = reconcileOperationCorrelation('node-proposal-op')!
    assert.equal(proposalView.terminal.state, 'succeeded')
    assert.equal(proposalView.confirmation, 'not_requested')
    assert.equal(proposalView.persistence, 'not_requested')
    assert.ok(proposalView.unknown_facts.includes('candidate_proposal'))
    assert.ok(proposalView.unknown_facts.includes('proposal_not_written'))
  } finally { await app.close() }
})

test('validation failures and later success are recorded automatically without replacing the final stop reason', async () => {
  const app = Fastify(); registerOperationCorrelation(app); registerModelRequestObservation(app)
  app.post('/api/projects/:id/script/source/analysis', async () => {
    const context = currentModelRequestContext()!
    context.onResult?.({ phase: 'structure', status: 'invalid_contract' })
    context.onResult?.({ phase: 'structure', status: 'valid' })
    context.onResult?.({ phase: 'quality', status: 'passed' })
    return { status: 'ready' }
  })
  const p = project()
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis`, headers: { 'x-ai-operation-id': 'validation-chain-op' }, payload: {} })
    assert.equal(response.statusCode, 200)
    const view = reconcileOperationCorrelation('validation-chain-op')!
    assert.equal(view.terminal.state, 'succeeded')
    assert.ok(view.unknown_facts.includes('structure_invalid_contract'))
    assert.ok(view.unknown_facts.includes('structure_valid'))
    assert.ok(view.unknown_facts.includes('quality_passed'))
  } finally { await app.close() }
})

test('real HTTP canvas prepare aborted before a run id keeps unknown delivery and survives restart', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  let started!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  app.post('/api/projects/:id/script/canvas/prepare', async () => { started(); await new Promise(() => {}); return { preparation: { run_id: 'never-returned' } } })
  const p = project()
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  try {
    const controller = new AbortController()
    const pending = fetch(address + `/api/projects/${p}/script/canvas/prepare`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: 'lost-response-run' }), signal: controller.signal }).catch(() => undefined)
    await entered; controller.abort(); await pending
    for (let i = 0; i < 100; i++) { const row = db.prepare('SELECT terminal_state FROM operation_correlations WHERE id=?').get('canvas:lost-response-run') as { terminal_state: string } | undefined; if (row && row.terminal_state !== 'running') break; await new Promise(r => setImmediate(r)) }
    const root = 'canvas:lost-response-run'
    const view = reconcileOperationCorrelation(root)!
    assert.equal(view.terminal.state, 'unknown'); assert.equal(view.terminal.business_success, false)
    assert.ok(view.unknown_facts.includes('unknown_delivery')); assert.ok(view.unknown_facts.includes('response_lost'))
    assert.equal((db.prepare('SELECT terminal_state FROM operation_correlations WHERE id=?').get(root) as { terminal_state: string }).terminal_state, 'unknown')
    db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', root)
    assert.equal(reconcileOperationCorrelation(root)!.terminal.state, 'unknown')
    assert.equal(operationCorrelationMetadataForTrace(root)!.terminal_state, 'unknown')
  } finally { await app.close() }
})

test('source dispatch and settlement follow delivery enums, not failed status or arbitrary strings', () => {
  const p = project(), runId = 'source-delivery-run', stamp = now()
  db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('source-delivery-revision', p, '{}', '正文', 'd'.repeat(64), 'v1', '{}', '{}', stamp)
  db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'failed','{}',?,?)`).run(runId, p, 'source-delivery-revision', '{}', 'cfg', 'v1', 'p', 's', 'v', stamp, stamp)
  db.prepare(`INSERT INTO analysis_tasks (id,run_id,task_key,kind,input,input_hash,dependencies,budget,priority,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,'source',?,'hash','[]','{}',0,'failed','{}',?,?)`).run('source-delivery-task', runId, 'story:delivery', '{}', stamp, stamp)
  const rows = [
    ['not-sent', 'failed', 'not_sent'],
    ['rejected', 'failed', 'rejected'],
    ['accepted', 'failed', 'accepted'],
    ['completed', 'completed', null],
    ['failed-no-evidence', 'failed', null],
    ['dispatched', 'dispatched', null],
    ['settled', 'settled', null],
  ] as const
  for (const [name, status, delivery] of rows) db.prepare(`INSERT INTO model_attempts (id,task_id,attempt_no,normalized_input,normalized_input_hash,model_id,contract_version,status,delivery,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,'model','contract-v1',?,?,'{}',?,?)`).run(`delivery-${name}`, 'source-delivery-task',
      rows.findIndex(item => item[0] === name) + 1, '{}', `hash-${name}`, status, delivery, stamp, stamp)
  const root = beginBusinessOperation({ id: 'source-delivery-root', projectId: p, domain: 'source' })!
  linkOperationAlias(root.id, `source:${runId}`)
  recordOperationOutcome(root.id, { terminalState: 'running', termination: 'unknown' })
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.model.attempt_count, 7)
  assert.equal(view.model.dispatch_count, 5)
  assert.equal(view.model.settlement_count, 3)
  assert.equal(view.model.unknown_dispatch_count, 1)
  assert.equal(view.model.auxiliary_dispatch_count, 0)
  assert.equal(view.model.model_success_count, 1)
  assert.equal(view.attempts.length, 7)
  assert.ok(view.attempts.some(item => item.delivery === 'not_sent' && item.dispatch === 'not_dispatched' && item.settlement === 'unknown'))
  assert.ok(view.attempts.some(item => item.delivery === 'rejected' && item.dispatch === 'dispatched' && item.settlement === 'settled' && item.failure === 'provider_rejected'))
  assert.ok(view.attempts.some(item => item.delivery === 'accepted' && item.dispatch === 'dispatched' && item.settlement === 'unknown'))
  assert.ok(view.unknown_facts.includes('provider_rejected'))
  assert.ok(view.unknown_facts.includes('dispatch_evidence_missing'))
})

test('director tool-draft commit and discard are separate actions and late conflicts cannot undo success', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  app.post('/api/projects/:id/script/director/chat', async () => ({ reply: '候选', tool_draft: { id: 'draft-one', documents: Array.from({ length: 9 }, (_, index) => ({ id: index })) } }))
  app.post('/api/projects/:id/script/director/tool-drafts/:draftId/commit', async (request, reply) => {
    const fail = (request.body as { fail?: string } | undefined)?.fail
    if (fail === '409') return reply.code(409).send({ code: 'draft_changed' })
    if (fail === '500') return reply.code(500).send({ code: 'storage_failed' })
    return { status: 'saved', documents: Array.from({ length: 9 }, (_, index) => ({ id: index })) }
  })
  app.post('/api/projects/:id/script/director/tool-drafts/:draftId/discard', async () => ({ status: 'discarded' }))
  const p = project()
  try {
    await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/chat`, headers: { 'x-ai-operation-id': 'director-chat-op' }, payload: {} })
    const commit = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/tool-drafts/draft-one/commit`, payload: {} })
    assert.equal(commit.statusCode, 200)
    let view = reconcileOperationCorrelation('director-draft:draft-one:commit')!
    assert.equal(view.terminal.state, 'succeeded'); assert.equal(view.confirmation, 'confirmed'); assert.equal(view.persistence, 'saved')
    assert.ok(view.links.some(link => link.kind === 'director_tool_draft' && link.to_id === 'director-chat-op'))
    assert.equal(view.model.result_count, 9)
    assert.equal(reconcileOperationCorrelation('director-chat-op')!.model.result_count, 9)
    assert.equal(view.unknown_facts.includes('zero_dispatch_success'), false)
    assert.equal(view.unknown_facts.includes('director_task_not_persisted'), false)
    const late = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/tool-drafts/draft-one/commit`, payload: { fail: '409' } })
    assert.equal(late.statusCode, 409)
    view = reconcileOperationCorrelation('director-draft:draft-one:commit')!
    assert.equal(view.terminal.state, 'succeeded'); assert.ok(view.history_facts.includes('request_rejected'))
    const firstConflict = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/tool-drafts/draft-three/commit`, payload: { fail: '409' } })
    assert.equal(firstConflict.statusCode, 409)
    const rejectedView = reconcileOperationCorrelation('director-draft:draft-three:commit')!
    assert.equal(rejectedView.terminal.state, 'unknown'); assert.notEqual(rejectedView.terminal.state, 'running')
    db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', 'director-draft:draft-three:commit')
    assert.equal(reconcileOperationCorrelation('director-draft:draft-three:commit')!.terminal.state, 'unknown')
    await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/tool-drafts/draft-three/commit`, payload: {} })
    const recovered = reconcileOperationCorrelation('director-draft:draft-three:commit')!
    assert.equal(recovered.terminal.state, 'succeeded')
    assert.equal(recovered.unknown_facts.includes('write_not_committed'), false)
    assert.equal(recovered.unknown_facts.includes('request_rejected'), false)
    assert.ok(recovered.history_facts.includes('request_rejected'))
    assert.ok(recovered.history_facts.includes('write_not_committed'))
    const writeFailure = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/tool-drafts/draft-four/commit`, payload: { fail: '500' } })
    assert.equal(writeFailure.statusCode, 500)
    const failedView = reconcileOperationCorrelation('director-draft:draft-four:commit')!
    assert.equal(failedView.terminal.state, 'failed'); assert.equal(failedView.persistence, 'failed')
    assert.equal(failedView.model.model_success_count, 0)
    await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/tool-drafts/draft-four/commit`, payload: {} })
    const recoveredWrite = reconcileOperationCorrelation('director-draft:draft-four:commit')!
    assert.equal(recoveredWrite.terminal.state, 'succeeded'); assert.equal(recoveredWrite.confirmation, 'confirmed'); assert.equal(recoveredWrite.persistence, 'saved')
    assert.equal(recoveredWrite.model.result_count, 9); assert.equal(recoveredWrite.unknown_facts.includes('write_not_committed'), false)
    assert.ok(recoveredWrite.history_facts.includes('write_failed'))
    const discard = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/tool-drafts/draft-two/discard`, payload: {} })
    assert.equal(discard.statusCode, 200)
    const discarded = reconcileOperationCorrelation('director-draft:draft-two:discard')!
    assert.equal(discarded.terminal.state, 'cancelled'); assert.equal(discarded.terminal.business_success, false)
    assert.equal(discarded.model.model_success_count, 0)
  } finally { await app.close() }
})

test('trace reason whitelist is preserved in local view and serialized OTLP metadata', async () => {
  const p = project(), root = beginBusinessOperation({ id: 'trace-export-root', projectId: p, domain: 'other' })!
  recordOperationTrace(root.id, { trace_state: 'unknown', trace_reason: 'missing_credentials' })
  assert.equal(reconcileOperationCorrelation(root.id)!.trace.reason, 'missing_credentials')
  recordOperationTrace(root.id, { trace_state: 'unknown', trace_reason: 'PRIVATE_provider_error' })
  assert.equal(reconcileOperationCorrelation(root.id)!.trace.reason, 'missing_credentials')
  const c = capture(), observation = c.tracer.observation({ taskId: 'trace-export-task', owner: 'request',
    correlation: operationCorrelationMetadataForTrace(root.id) })
  observation.dispatch({ request_id: 'trace-export-request' })
  observation.metrics({ request_id: 'trace-export-request', delivery: 'completed' })
  observation.finish('succeeded', operationCorrelationMetadataForTrace(root.id))
  await c.tracer.flush()
  const rootSpan = c.spans().find(span => !span.parentSpanId)!
  assert.equal(metadata(rootSpan).trace_reason, 'missing_credentials')
  assert.equal(JSON.stringify(c.batches).includes('PRIVATE_provider_error'), false)
})

test('cross-project operation aliases cannot merge, delete or resolve another project record', () => {
  const a = project('alias-project-a'), b = project('alias-project-b')
  const left = beginBusinessOperation({ id: 'alias-left', projectId: a, domain: 'canvas' })!
  const right = beginBusinessOperation({ id: 'alias-right', projectId: b, domain: 'canvas' })!
  linkOperationAlias(left.id, 'shared-alias')
  linkOperationAlias(right.id, 'shared-alias')
  assert.ok(db.prepare('SELECT 1 FROM operation_correlations WHERE id=?').get(left.id))
  assert.ok(db.prepare('SELECT 1 FROM operation_correlations WHERE id=?').get(right.id))
  assert.equal(resolveOperationCorrelation('shared-alias')!.id, left.id)
  assert.equal(resolveOperationCorrelation('shared-alias', b)!.id, right.id)
  assert.equal(resolveOperationCorrelation('shared-alias', a)!.id, left.id)
  const sameA = beginBusinessOperation({ id: 'same-operation-id', projectId: a, domain: 'director' })!
  const sameB = beginBusinessOperation({ id: 'same-operation-id', projectId: b, domain: 'director' })!
  assert.notEqual(sameA.id, sameB.id)
  assert.ok(db.prepare('SELECT 1 FROM operation_correlations WHERE id=? AND project_id=?').get(sameA.id, a))
  assert.ok(db.prepare('SELECT 1 FROM operation_correlations WHERE id=? AND project_id=?').get(sameB.id, b))
  assert.equal(resolveOperationCorrelation('same-operation-id', a)!.id, sameA.id)
  assert.equal(resolveOperationCorrelation('same-operation-id', b)!.id, sameB.id)
})

test('production shape dispatched with delivery unknown is dispatched but not missing dispatch evidence', () => {
  const p = project(), runId = 'source-dispatched-unknown', stamp = now()
  db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('source-dispatched-revision', p, '{}', '正文', 'f'.repeat(64), 'v1', '{}', '{}', stamp)
  db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'running','{}',?,?)`).run(runId, p, 'source-dispatched-revision', '{}', 'cfg', 'v1', 'p', 's', 'v', stamp, stamp)
  db.prepare(`INSERT INTO analysis_tasks (id,run_id,task_key,kind,input,input_hash,dependencies,budget,priority,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,'source',?,'hash','[]','{}',0,'running','{}',?,?)`).run('source-dispatched-task', runId, 'story:1', '{}', stamp, stamp)
  db.prepare(`INSERT INTO model_attempts (id,task_id,attempt_no,normalized_input,normalized_input_hash,model_id,contract_version,status,delivery,trace_context,created_at,updated_at)
    VALUES (?,?,1,?,'hash','model','contract-v1','dispatched','unknown','{}',?,?)`).run('source-dispatched-attempt', 'source-dispatched-task', '{}', stamp, stamp)
  const root = beginBusinessOperation({ id: 'source-dispatched-root', projectId: p, domain: 'source' })!
  linkOperationAlias(root.id, `source:${runId}`)
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.model.dispatch_count, 1)
  assert.equal(view.model.unknown_dispatch_count, 0)
  assert.equal(view.model.settlement_count, 0)
  assert.equal(view.model.model_success_count, 0)
  assert.equal(view.attempts[0]!.dispatch, 'dispatched')
  assert.equal(view.attempts[0]!.delivery, 'unknown')
  assert.equal(view.unknown_facts.includes('dispatch_evidence_missing'), false)
})

test('a first rejected cross-project operation closes as a known refusal and never becomes unknown after restart', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const a = project('拒绝来源 A'), b = project('拒绝来源 B'), shared = 'shared-rejected-operation'
  app.post('/api/projects/:id/script/director/chat', async (request, reply) => {
    if ((request.params as { id: string }).id === b) return reply.code(409).send({ code: 'ai_operation_conflict', outcome_certainty: 'not_dispatched' })
    return { status: 'completed', classification_version: 8, reply: '已受理' }
  })
  try {
    const accepted = await app.inject({ method: 'POST', url: `/api/projects/${a}/script/director/chat`, headers: { 'x-ai-operation-id': shared }, payload: {} })
    assert.equal(accepted.statusCode, 200)
    const rejected = await app.inject({ method: 'POST', url: `/api/projects/${b}/script/director/chat`, headers: { 'x-ai-operation-id': shared }, payload: {} })
    assert.equal(rejected.statusCode, 409)
    const aView = reconcileOperationCorrelation(resolveOperationCorrelation(shared, a)!.id)!
    assert.equal(aView.terminal.state, 'succeeded')
    assert.equal(aView.validation_version, '8'); assert.equal(aView.unknown_facts.includes('validation_version_unknown'), false)
    const bRow = resolveOperationCorrelation(shared, b)!
    assert.notEqual(bRow.id, resolveOperationCorrelation(shared, a)!.id)
    const refused = reconcileOperationCorrelation(bRow.id)!
    assert.equal(refused.terminal.state, 'failed'); assert.equal(refused.terminal.business_success, false)
    assert.equal(refused.model.dispatch_count, 0); assert.equal(refused.model.settlement_count, 0); assert.equal(refused.model.model_success_count, 0)
    assert.ok(refused.history_facts.includes('request_rejected')); assert.ok(refused.history_facts.includes('ai_operation_conflict'))
    assert.equal(refused.unknown_facts.includes('restart_unknown_outcome'), false)
    db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', bRow.id)
    const restarted = reconcileOperationCorrelation(bRow.id)!
    assert.equal(restarted.terminal.state, 'failed'); assert.equal(restarted.unknown_facts.includes('restart_unknown_outcome'), false)
    assert.equal(reconcileOperationCorrelation(resolveOperationCorrelation(shared, a)!.id)!.terminal.state, 'succeeded')
  } finally { await app.close() }
})

test('a non-durable director stream cancelled by the viewer is cancelled, not an unknown terminal', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  app.post('/api/projects/:id/script/director/chat/stream', async (_request, reply) => {
    reply.hijack()
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    reply.raw.write('data: {"type":"progress","stage":"preparing","text":"准备中"}\n\n')
    await new Promise<void>(resolve => reply.raw.once('close', resolve))
    return reply
  })
  const p = project('取消流项目')
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 }), controller = new AbortController()
    const response = await fetch(address + `/api/projects/${p}/script/director/chat/stream`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ai-operation-id': 'cancelled-stream-op' }, body: '{}', signal: controller.signal })
    assert.equal(response.status, 200)
    const pending = response.body?.getReader().read().catch(() => undefined)
    await new Promise(resolve => setTimeout(resolve, 100)); controller.abort(); await pending
    let view = reconcileOperationCorrelation('cancelled-stream-op')!
    for (let index = 0; index < 40 && view.terminal.state === 'running'; index++) {
      await new Promise(resolve => setTimeout(resolve, 25)); view = reconcileOperationCorrelation('cancelled-stream-op')!
    }
    assert.equal(view.terminal.state, 'cancelled'); assert.equal(view.terminal.termination, 'cancelled')
    assert.equal(view.unknown_facts.includes('stream_terminal_unobserved'), false)
  } finally { app.server.closeAllConnections(); await app.close() }
})

test('a streamed director done collects the reply classification version instead of leaving it unknown', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  app.post('/api/projects/:id/script/director/chat/stream', async (_request, reply) => {
    reply.hijack()
    reply.raw.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    reply.raw.write('data: {"type":"done","classification_version":8,"reply":"完成"}\n\n')
    reply.raw.end()
    return reply
  })
  const p = project('流式版本项目')
  try {
    const address = await app.listen({ host: '127.0.0.1', port: 0 })
    const response = await fetch(address + `/api/projects/${p}/script/director/chat/stream`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ai-operation-id': 'stream-version-op' }, body: '{}' })
    assert.equal(response.status, 200); await response.text()
    const view = reconcileOperationCorrelation('stream-version-op')!
    assert.equal(view.terminal.state, 'succeeded'); assert.equal(view.validation_version, '8')
    assert.equal(view.unknown_facts.includes('validation_version_unknown'), false)
    assert.ok(view.unknown_facts.includes('contract_version_unknown'))
  } finally { app.server.closeAllConnections(); await app.close() }
})

test('a durable director export waits for the business task terminal and then records success, not the viewer disconnect', async () => {
  const p = project('导出对账项目'), taskId = 'export-reconcile-task'
  directorTask(p, taskId, 'running')
  const root = beginBusinessOperation({ id: `director:${taskId}`, projectId: p, domain: 'director', modelTaskId: `director:${taskId}`, httpAccepted: true })!
  const finishes: Array<{ value: string; metadata?: { terminal_state?: string } }> = []
  const tracer = { observation: () => ({ dispatch() {}, metrics() {},
    finish(value: string, metadata?: { terminal_state?: string }) { finishes.push({ value, metadata }) } }) }
  const observation = createModelRequestObservation({ taskId: `director:${taskId}`, projectId: p, owner: 'request' }, tracer as never)
  observation.finish('succeeded')
  assert.equal(finishes.length, 0, 'export waits while the durable task is still running')
  db.prepare("UPDATE script_director_tasks SET status='succeeded',snapshot=? WHERE id=?").run(JSON.stringify({ id: taskId, project_id: p, status: 'succeeded' }), taskId)
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.terminal.state, 'succeeded')
  assert.equal(finishes.length, 1); assert.equal(finishes[0]!.value, 'succeeded')
  assert.equal(finishes[0]!.metadata?.terminal_state, 'succeeded')
})

test('direct task lookups cannot borrow another project director terminal, result count or links', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const a = project('隔离导演 A'), b = project('隔离导演 B'), shared = 'shared-director-task'
  directorTask(b, shared, 'succeeded')
  db.prepare("UPDATE script_director_tasks SET snapshot=? WHERE id=?").run(JSON.stringify({ id: shared, project_id: b, status: 'succeeded',
    events: [{ type: 'done', classification_version: 8, tool_draft: { id: 'b-draft', documents: Array.from({ length: 9 }, (_, index) => ({ id: index })) } }] }), shared)
  app.post('/api/projects/:id/script/director/tasks/:taskId/cancel', async (_request, reply) => reply.code(404).send({ code: 'task_not_found' }))
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${a}/script/director/tasks/${shared}/cancel`, payload: {} })
    assert.equal(response.statusCode, 404)
    const view = reconcileOperationCorrelation(`director:${shared}`)!
    assert.equal(view.project_id, a)
    assert.equal(view.terminal.state, 'failed'); assert.equal(view.terminal.business_success, false)
    assert.equal(view.model.result_count, 0)
    assert.equal(view.validation_version, undefined)
    assert.equal(view.links.length, 0)
    assert.ok(view.unknown_facts.includes('director_task_not_persisted'))
    assert.equal(view.unknown_facts.includes('candidate_ready'), false)
  } finally { await app.close() }
})

test('storyboard direct ids and request ids stay inside their project and use the business scene count', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const a = project('隔离分镜 A'), b = project('隔离分镜 B'), shared = 'shared-storyboard-task', stamp = now()
  const record = (projectId: string, status: string, scenes: number) => db.prepare(`INSERT INTO script_step_checkpoints
    (project_id,namespace,cache_key,payload,updated_at) VALUES (?,?,?,?,?)`).run(projectId, `storyboard-planning-task:${shared}`, 'key',
    JSON.stringify({ version: 1, request_ids: [shared], snapshot: { id: shared, project_id: projectId, status, result: { scenes: Array.from({ length: scenes }, (_, index) => ({ id: index })) } }, steps: {} }), stamp)
  record(b, 'succeeded', 3)
  app.post('/api/projects/:id/script/storyboard/plan', async () => ({ status: 'succeeded', scenes: [{ id: 'one' }, { id: 'two' }] }))
  try {
    const foreign = beginBusinessOperation({ id: `storyboard:${shared}`, projectId: a, domain: 'storyboard' })!
    const refused = reconcileOperationCorrelation(foreign.id)!
    assert.equal(refused.terminal.state, 'running'); assert.equal(refused.model.result_count, 0)
    assert.ok(refused.unknown_facts.includes('storyboard_snapshot_unknown'))
    record(a, 'succeeded', 2)
    const local = reconcileOperationCorrelation(foreign.id)!
    assert.equal(local.terminal.state, 'succeeded'); assert.equal(local.model.result_count, 2)
    const direct = await app.inject({ method: 'POST', url: `/api/projects/${a}/script/storyboard/plan`, headers: { 'x-ai-operation-id': 'storyboard-direct-scenes' }, payload: {} })
    assert.equal(direct.statusCode, 200)
    const directView = reconcileOperationCorrelation('storyboard-direct-scenes')!
    assert.equal(directView.terminal.state, 'succeeded'); assert.equal(directView.model.result_count, 2)
  } finally { await app.close() }
})

test('initial unknown facts stay current facts while history starts empty', () => {
  const p = project('初始事实项目')
  const root = beginBusinessOperation({ id: 'initial-unknown-root', projectId: p, domain: 'canvas', unknownFacts: ['begin_fact_a'] })!
  const row = db.prepare('SELECT unknown_facts,historical_facts FROM operation_correlations WHERE id=?').get(root.id) as { unknown_facts: string; historical_facts: string }
  assert.deepEqual(JSON.parse(row.unknown_facts), ['begin_fact_a']); assert.deepEqual(JSON.parse(row.historical_facts), [])
  const round = beginOperationRound(root.id, { domain: 'canvas', roundKind: 'recovery', unknownFacts: ['commit_action'] })!
  const roundRow = db.prepare('SELECT unknown_facts,historical_facts FROM operation_correlations WHERE id=?').get(round.id) as { unknown_facts: string; historical_facts: string }
  assert.deepEqual(JSON.parse(roundRow.unknown_facts), ['commit_action']); assert.deepEqual(JSON.parse(roundRow.historical_facts), [])
})

test('source request contract, validator, reuse and evidence gaps persist across reads, restart and export', () => {
  const p = project('源版本持久化'), runId = 'source-version-run', stamp = now()
  db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('source-version-revision', p, '{}', '正文', 'e'.repeat(64), 'v1', '{}', '{}', stamp)
  db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'ready','{}',?,?)`).run(runId, p, 'source-version-revision', '{}', 'cfg', 'parser-v1', 'prompt-v2', 'pipeline-v3', 'validator-v4', stamp, stamp)
  db.prepare(`INSERT INTO analysis_tasks (id,run_id,task_key,kind,input,input_hash,dependencies,budget,priority,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,'source',?,'hash','[]','{}',0,'ready','{}',?,?)`).run('source-version-task', runId, 'story:version', '{}', stamp, stamp)
  db.prepare(`INSERT INTO model_attempts (id,task_id,attempt_no,normalized_input,normalized_input_hash,model_id,contract_version,provider_request_id,status,delivery,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,'model','attempt-contract-v9','request-version','completed','completed',?,?,?)`).run('source-version-attempt-completed', 'source-version-task', 1, '{}', 'hash-one', JSON.stringify({ local_replay: true }), stamp, stamp)
  db.prepare(`INSERT INTO model_attempts (id,task_id,attempt_no,normalized_input,normalized_input_hash,model_id,contract_version,provider_request_id,status,delivery,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,'model','attempt-contract-v9',NULL,'failed',NULL,'{}',?,?)`).run('source-version-attempt-unknown', 'source-version-task', 2, '{}', 'hash-two', stamp, stamp)
  const root = beginBusinessOperation({ id: 'source-version-root', projectId: p, domain: 'source' })!
  linkOperationAlias(root.id, `source:${runId}`)
  recordOperationOutcome(root.id, { terminalState: 'running', termination: 'unknown' })
  const first = reconcileOperationCorrelation(root.id)!
  assert.equal(first.terminal.state, 'succeeded'); assert.equal(first.terminal.source, 'domain')
  assert.equal(first.contract_version, 'attempt-contract-v9'); assert.equal(first.validation_version, 'validator-v4')
  assert.equal(first.source_fingerprint, 'e'.repeat(64)); assert.match(first.input_fingerprint || '', /^[a-f0-9]{64}$/)
  assert.equal(first.unknown_facts.includes('source_fingerprint_unknown'), false)
  assert.equal(first.unknown_facts.includes('input_fingerprint_unknown'), false)
  assert.equal(first.model.reuse_count, 1); assert.equal(first.model.unknown_dispatch_count, 1)
  assert.ok(first.unknown_facts.includes('dispatch_evidence_missing'))
  const row = db.prepare('SELECT contract_version,validation_version,source_fingerprint,input_fingerprint,result_count,reuse_count,unknown_facts,terminal_source FROM operation_correlations WHERE id=?').get(root.id) as Record<string, unknown>
  assert.equal(row.contract_version, 'attempt-contract-v9'); assert.equal(row.validation_version, 'validator-v4')
  assert.equal(row.source_fingerprint, 'e'.repeat(64)); assert.match(String(row.input_fingerprint), /^[a-f0-9]{64}$/)
  assert.equal(row.reuse_count, 1); assert.equal(row.terminal_source, 'domain')
  assert.ok(JSON.parse(String(row.unknown_facts)).includes('dispatch_evidence_missing'))
  assert.equal(JSON.stringify(row).includes('pipeline-v3'), false)
  const second = reconcileOperationCorrelation(root.id)!
  assert.equal(second.terminal.source, 'domain'); assert.equal(second.contract_version, 'attempt-contract-v9')
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', root.id)
  const restarted = reconcileOperationCorrelation(root.id)!
  assert.equal(restarted.terminal.state, 'succeeded'); assert.equal(restarted.contract_version, 'attempt-contract-v9')
  const exported = operationCorrelationMetadataForTrace(root.id)!
  assert.equal(exported.terminal_state, 'succeeded'); assert.equal(exported.contract_version, 'attempt-contract-v9'); assert.equal(exported.validation_version, 'validator-v4')
  assert.equal(exported.source_fingerprint, 'e'.repeat(64)); assert.match(exported.input_fingerprint || '', /^[a-f0-9]{64}$/)
})

test('a durable business failure exports a failed root even when the model request itself succeeded', () => {
  const p = project('失败导出项目'), taskId = 'export-failed-task'
  directorTask(p, taskId, 'running')
  const root = beginBusinessOperation({ id: `director:${taskId}`, projectId: p, domain: 'director', modelTaskId: `director:${taskId}`, httpAccepted: true })!
  const finishes: Array<{ value: string; metadata?: { terminal_state?: string } }> = []
  const tracer = { observation: () => ({ dispatch() {}, metrics() {},
    finish(value: string, metadata?: { terminal_state?: string }) { finishes.push({ value, metadata }) } }) }
  const observation = createModelRequestObservation({ taskId: `director:${taskId}`, projectId: p, owner: 'request' }, tracer as never)
  observation.finish('succeeded')
  db.prepare("UPDATE script_director_tasks SET status='failed',snapshot=? WHERE id=?").run(JSON.stringify({ id: taskId, project_id: p, status: 'failed' }), taskId)
  assert.equal(reconcileOperationCorrelation(root.id)!.terminal.state, 'failed')
  assert.equal(finishes.length, 1); assert.equal(finishes[0]!.value, 'failed')
  assert.equal(finishes[0]!.metadata?.terminal_state, 'failed')
})

test('a synchronous 2xx partial business result exports a failed root state, not HTTP success', () => {
  const p = project('同步部分成功项目'), taskId = 'sync-partial-model-task'
  const root = beginBusinessOperation({ id: 'sync-partial-operation', projectId: p, domain: 'director', modelTaskId: taskId, httpAccepted: true })!
  recordOperationOutcome(root.id, { terminalState: 'partial', termination: 'partial', observedAt: Date.now(), allowTerminalChange: true })
  const finishes: Array<{ value: string; metadata?: { terminal_state?: string; business_success?: boolean } }> = []
  const tracer = { observation: () => ({ dispatch() {}, metrics() {},
    finish(value: string, metadata?: { terminal_state?: string; business_success?: boolean }) { finishes.push({ value, metadata }) } }) }
  const observation = createModelRequestObservation({ taskId, projectId: p, owner: 'request' }, tracer as never)
  observation.finish('succeeded')
  assert.equal(finishes.length, 1); assert.equal(finishes[0]!.value, 'failed')
  assert.equal(finishes[0]!.metadata?.terminal_state, 'partial'); assert.equal(finishes[0]!.metadata?.business_success, false)
})

test('a recovery child that advances its parent also advances terminal_source', () => {
  const p = project('父来源项目')
  const parent = beginBusinessOperation({ id: 'parent-source-parent', projectId: p, domain: 'source' })!
  recordOperationOutcome(parent.id, { terminalState: 'failed', observedAt: 10 })
  const child = beginOperationRound(parent.id, { domain: 'source', roundKind: 'recovery', projectId: p })!
  recordOperationOutcome(child.id, { terminalState: 'succeeded', termination: 'completed', observedAt: 20, allowTerminalChange: true,
    propagate: true, terminalSource: 'domain' })
  assert.equal(reconcileOperationCorrelation(parent.id)!.terminal.state, 'succeeded')
  assert.equal(reconcileOperationCorrelation(parent.id)!.terminal.source, 'domain')
})

test('ledger evidence retracts only the solved current gap while history and other gaps remain', () => {
  const p = project('补证撤销项目'), runId = 'evidence-retract-run', stamp = now()
  db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('evidence-retract-revision', p, '{}', '正文', 'f'.repeat(64), 'v1', '{}', '{}', stamp)
  db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'ready','{}',?,?)`).run(runId, p, 'evidence-retract-revision', '{}', 'cfg', 'v1', 'p', 's', 'v', stamp, stamp)
  db.prepare(`INSERT INTO analysis_tasks (id,run_id,task_key,kind,input,input_hash,dependencies,budget,priority,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,'source',?,'hash','[]','{}',0,'ready','{}',?,?)`).run('evidence-retract-task', runId, 'story:retract', '{}', stamp, stamp)
  for (const id of ['one', 'two']) db.prepare(`INSERT INTO model_attempts (id,task_id,attempt_no,normalized_input,normalized_input_hash,model_id,contract_version,provider_request_id,status,delivery,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,'model','contract-v1',NULL,'failed',NULL,'{}',?,?)`).run(`evidence-${id}`, 'evidence-retract-task', id === 'one' ? 1 : 2, '{}', `hash-${id}`, stamp, stamp)
  const root = beginBusinessOperation({ id: 'evidence-retract-root', projectId: p, domain: 'source' })!
  linkOperationAlias(root.id, `source:${runId}`)
  const first = reconcileOperationCorrelation(root.id)!
  assert.equal(first.model.dispatch_count, 0); assert.equal(first.model.unknown_dispatch_count, 2)
  assert.ok(first.unknown_facts.includes('dispatch_evidence_missing'))
  db.prepare("UPDATE model_attempts SET status='completed',delivery='completed',provider_request_id='request-now' WHERE id='evidence-one'").run()
  const partial = reconcileOperationCorrelation(root.id)!
  assert.equal(partial.model.dispatch_count, 1); assert.equal(partial.model.unknown_dispatch_count, 1)
  assert.ok(partial.unknown_facts.includes('dispatch_evidence_missing'), 'another attempt still lacks evidence')
  assert.equal(partial.history_facts.includes('dispatch_evidence_missing_resolved'), false)
  db.prepare("UPDATE model_attempts SET status='completed',delivery='completed',provider_request_id='request-two' WHERE id='evidence-two'").run()
  const solved = reconcileOperationCorrelation(root.id)!
  assert.equal(solved.model.dispatch_count, 2); assert.equal(solved.model.unknown_dispatch_count, 0)
  assert.equal(solved.unknown_facts.includes('dispatch_evidence_missing'), false)
  assert.ok(solved.history_facts.includes('dispatch_evidence_missing_resolved'))
  const repeated = reconcileOperationCorrelation(root.id)!
  assert.equal(repeated.unknown_facts.includes('dispatch_evidence_missing'), false)
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', root.id)
  const restarted = reconcileOperationCorrelation(root.id)!
  assert.equal(restarted.unknown_facts.includes('dispatch_evidence_missing'), false)
  assert.ok(restarted.history_facts.includes('dispatch_evidence_missing_resolved'))
})

test('storyboard replay is visible as reuse, and a review without scenes reports an explicit result-count gap', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('分镜复用项目')
  app.post('/api/projects/:id/script/storyboard/commit', async () => ({ shots: [{ id: 'shot-one' }], replayed: true }))
  app.post('/api/projects/:id/script/storyboard/review', async () => ({ directing_review: { status: 'passed', content_signature: 'a'.repeat(64) } }))
  try {
    const commit = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/commit`, headers: { 'x-ai-operation-id': 'storyboard-replay-commit' }, payload: { request_id: 'replay-request' } })
    assert.equal(commit.statusCode, 200)
    const replayed = reconcileOperationCorrelation('storyboard-replay-commit')!
    assert.equal(replayed.terminal.state, 'succeeded'); assert.equal(replayed.model.result_count, 1); assert.equal(replayed.model.reuse_count, 1)
    assert.ok(replayed.history_facts.includes('write_replayed'))
    const review = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/review`, headers: { 'x-ai-operation-id': 'storyboard-review-no-scenes' }, payload: {} })
    assert.equal(review.statusCode, 200)
    const reviewed = reconcileOperationCorrelation('storyboard-review-no-scenes')!
    assert.equal(reviewed.terminal.state, 'succeeded'); assert.equal(reviewed.model.result_count, 0)
    assert.ok(reviewed.unknown_facts.includes('result_count_unknown'))
    db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', 'storyboard-review-no-scenes')
    assert.ok(reconcileOperationCorrelation('storyboard-review-no-scenes')!.unknown_facts.includes('result_count_unknown'))
  } finally { await app.close() }
})

test('a synchronous model observation waits for the later HTTP business receipt and exports its partial state', () => {
  const p = project('同步迟到业务态项目'), taskId = 'sync-late-model-task'
  const root = beginBusinessOperation({ id: 'sync-late-operation', projectId: p, domain: 'storyboard', modelTaskId: taskId, httpAccepted: true })!
  const finishes: Array<{ value: string; metadata?: { terminal_state?: string } }> = []
  const tracer = { observation: () => ({ dispatch() {}, metrics() {},
    finish(value: string, metadata?: { terminal_state?: string }) { finishes.push({ value, metadata }) } }) }
  const observation = createModelRequestObservation({ taskId, projectId: p, owner: 'request' }, tracer as never)
  observation.finish('succeeded')
  assert.equal(finishes.length, 0)
  recordOperationOutcome(root.id, { terminalState: 'partial', termination: 'partial', observedAt: Date.now(), allowTerminalChange: true })
  assert.equal(finishes.length, 1); assert.equal(finishes[0]!.value, 'failed')
  assert.equal(finishes[0]!.metadata?.terminal_state, 'partial')
})

test('a synchronous partial business terminal is serialized as a failed root, not an HTTP success', async () => {
  const p = project('同步根状态项目'), taskId = 'sync-root-model-task', root = beginBusinessOperation({ id: 'sync-root-operation', projectId: p, domain: 'storyboard', modelTaskId: taskId, httpAccepted: true })!
  recordOperationOutcome(root.id, { terminalState: 'partial', termination: 'partial', observedAt: Date.now(), allowTerminalChange: true })
  const c = capture(), observation = createModelRequestObservation({ taskId, projectId: p, owner: 'request' }, c.tracer)
  observation.run(() => {
    const context = currentModelRequestContext()
    context?.onDispatch?.({ request_id: 'sync-root-request' })
    context?.onMetrics?.({ request_id: 'sync-root-request', delivery: 'completed' })
    return null
  })
  observation.finish('succeeded')
  await c.tracer.flush()
  const span = c.spans().find(item => !item.parentSpanId)!
  assert.equal(metadata(span).state, 'failed'); assert.equal(metadata(span).final_state, 'failed')
  assert.equal(metadata(span).terminal_state, 'partial'); assert.equal(metadata(span).business_success, false)
})

test('real synchronous HTTP partial business response exports a failed root while keeping the model success count', async () => {
  const c = capture(), app = Fastify()
  registerOperationCorrelation(app); registerModelRequestObservation(app, c.tracer)
  app.post('/api/projects/:id/script/storyboard/repair', async () => {
    const context = currentModelRequestContext()!
    context.onDispatch?.({ request_id: 'sync-partial-model-request', transport_kind: 'text' })
    context.onMetrics?.({ request_id: 'sync-partial-model-request', delivery: 'completed', http_status: 200 })
    return { directing_review: { status: 'needs_work' } }
  })
  const p = project('同步分镜部分状态')
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/repair`, headers: { 'x-ai-operation-id': 'sync-partial-http-operation' }, payload: {} })
    assert.equal(response.statusCode, 200)
    await c.tracer.flush()
    const root = c.spans().find(span => !span.parentSpanId)!
    const data = metadata(root)
    assert.equal(data.state, 'failed'); assert.equal(data.final_state, 'failed')
    assert.equal(data.terminal_state, 'partial'); assert.equal(data.business_success, false)
    assert.equal(data.operation_model_success_count, 1)
    assert.equal(data.unknown_facts.includes('result_count_unknown'), true)
  } finally { await app.close() }
})

test('real synchronous HTTP 200 with a failed source analysis exports a failed root', async () => {
  const c = capture(), app = Fastify()
  registerOperationCorrelation(app); registerModelRequestObservation(app, c.tracer)
  app.post('/api/projects/:id/script/source/analysis', async () => {
    const context = currentModelRequestContext()!
    context.onDispatch?.({ request_id: 'sync-failed-source-request', transport_kind: 'text', operation_stage: 'source_analysis' })
    context.onMetrics?.({ request_id: 'sync-failed-source-request', delivery: 'completed', http_status: 200 })
    return { id: 'sync-failed-analysis', status: 'failed' }
  })
  const p = project('同步原稿失败状态')
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis`, headers: { 'x-ai-operation-id': 'sync-failed-source-operation' }, payload: {} })
    assert.equal(response.statusCode, 200)
    await c.tracer.flush()
    const data = metadata(c.spans().find(span => !span.parentSpanId)!)
    assert.equal(data.state, 'failed'); assert.equal(data.terminal_state, 'failed'); assert.equal(data.business_success, false)
  } finally { await app.close() }
})

test('both independent review routes map their top-level conclusion to the business root', async () => {
  const cases = [
    ['/api/projects/:id/script/storyboard/review', 'passed', 'succeeded', 'succeeded'],
    ['/api/projects/:id/script/storyboard/review', 'warnings', 'succeeded', 'succeeded'],
    ['/api/projects/:id/script/storyboard/review', 'needs_work', 'partial', 'failed'],
    ['/api/projects/:id/storyboard/clip/review', 'passed', 'succeeded', 'succeeded'],
    ['/api/projects/:id/storyboard/clip/review', 'warnings', 'succeeded', 'succeeded'],
    ['/api/projects/:id/storyboard/clip/review', 'needs_work', 'partial', 'failed'],
  ] as const
  for (const [route, status, terminal, rootState] of cases) {
    const c = capture(), app = Fastify(), p = project(`评审 ${status}`), operation = `review-${status}-${route.includes('clip') ? 'clip' : 'storyboard'}`
    registerOperationCorrelation(app); registerModelRequestObservation(app, c.tracer)
    app.post(route, async () => {
      const context = currentModelRequestContext()!
      context.onDispatch?.({ request_id: `${operation}-request`, transport_kind: 'text' })
      context.onMetrics?.({ request_id: `${operation}-request`, delivery: 'completed', http_status: 200 })
      return { review_id: `${operation}-review`, content_signature: 'a'.repeat(64), source_signature: 'b'.repeat(64),
        status, reviewed_at: now(), repaired: false, issues: status === 'needs_work' ? [{ severity: 'error' }] : [] }
    })
    try {
      const response = await app.inject({ method: 'POST', url: `/api/projects/${p}${route.replace('/api/projects/:id', '')}`, headers: { 'x-ai-operation-id': operation }, payload: {} })
      assert.equal(response.statusCode, 200)
      let view = reconcileOperationCorrelation(operation)!
      assert.equal(view.terminal.state, terminal)
      assert.equal(view.confirmation, 'not_requested'); assert.equal(view.persistence, 'not_requested')
      assert.equal(view.model.result_count, 0); assert.ok(view.unknown_facts.includes('result_count_unknown'))
      assert.equal(view.terminal.business_success, terminal === 'succeeded')
      await c.tracer.flush()
      const data = metadata(c.spans().find(span => !span.parentSpanId)!)
      assert.equal(data.state, rootState); assert.equal(data.terminal_state, terminal)
      assert.equal(data.business_success, terminal === 'succeeded')
      db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', operation)
      view = reconcileOperationCorrelation(operation)!
      assert.equal(view.terminal.state, terminal)
      assert.equal(view.terminal.state === 'partial' && view.terminal.business_success, false)
    } finally { await app.close() }
  }
})

test('source prepare counts actual local validation work, not its idempotent receipt', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('原稿准备复用项目')
  let reused = false, localTasks = 1
  app.post('/api/projects/:id/script/source/analysis/request-recovery/prepare', async () => ({ reused,
    recovery: { outcome: 'completed', model_requests_started: false },
    analysis: { status: 'ready', ...(localTasks ? { local_validation: { reused_tasks: localTasks } } : {}) } }))
  app.post('/api/projects/:id/script/source/analysis/request-recovery/reconcile', async () => ({ reused: false, recovery: { outcome: 'completed' }, analysis: { status: 'ready' } }))
  try {
    const first = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis/request-recovery/prepare`, headers: { 'x-ai-operation-id': 'source-prepare-reused' }, payload: {} })
    assert.equal(first.statusCode, 200)
    const reusedView = reconcileOperationCorrelation('source-prepare-reused')!
    assert.equal(reusedView.terminal.state, 'succeeded'); assert.equal(reusedView.model.reuse_count, 1)
    assert.equal(reusedView.model.dispatch_count, 0); assert.equal(reusedView.model.model_success_count, 0)
    assert.equal(reusedView.unknown_facts.includes('zero_dispatch_success'), false)
    assert.ok(reusedView.history_facts.includes('local_validation_reused'))
    assert.equal(reusedView.history_facts.includes('idempotent_receipt'), false)
    assert.equal((db.prepare('SELECT model_expected FROM operation_correlations WHERE id=?').get(reusedView.id) as { model_expected: number }).model_expected, 0)
    reused = true
    const repeated = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis/request-recovery/prepare`, headers: { 'x-ai-operation-id': 'source-prepare-reused' }, payload: {} })
    assert.equal(repeated.statusCode, 200)
    const repeatedView = reconcileOperationCorrelation('source-prepare-reused')!
    assert.equal(repeatedView.model.reuse_count, 1, 'an idempotent receipt adds no new local work')
    assert.ok(repeatedView.history_facts.includes('idempotent_receipt'))
    assert.equal(repeatedView.history_facts.filter(fact => fact === 'local_validation_reused').length, 1)
    const fresh = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis/request-recovery/reconcile`, headers: { 'x-ai-operation-id': 'source-prepare-fresh' }, payload: {} })
    assert.equal(fresh.statusCode, 200)
    const freshView = reconcileOperationCorrelation('source-prepare-fresh')!
    assert.equal(freshView.model.reuse_count, 0); assert.equal(freshView.model.dispatch_count, 0)
    assert.ok(freshView.unknown_facts.includes('zero_dispatch_success'))
    recordOperationDispatch('source-prepare-fresh', { requestId: 'source-prepare-real-dispatch', transportKind: 'text' })
    const dispatched = reconcileOperationCorrelation('source-prepare-fresh')!
    assert.equal(dispatched.model.dispatch_count, 1); assert.equal(dispatched.unknown_facts.includes('zero_dispatch_success'), false)
  } finally { await app.close() }
})

test('source input fingerprints group the same manuscript and configuration across runs but change with real input changes', () => {
  const p = project('跨运行指纹项目'), stamp = now()
  db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('cross-run-revision', p, '{}', '正文', '1'.repeat(64), 'v1', '{}', '{}', stamp)
  const createRun = (runId: string, taskId: string, configHash: string) => {
    db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,'ready','{}',?,?)`).run(runId, p, 'cross-run-revision', '{}', configHash, 'v1', 'p', 's', 'v', stamp, stamp)
    db.prepare(`INSERT INTO analysis_tasks (id,run_id,task_key,kind,input,input_hash,dependencies,budget,priority,status,trace_context,created_at,updated_at)
      VALUES (?,?,?,'source',?,'task-input-hash','[]','{}',0,'ready','{}',?,?)`).run(taskId, runId, 'story:1', '{}', stamp, stamp)
    const root = beginBusinessOperation({ id: `source-fingerprint-${runId}`, projectId: p, domain: 'source' })!
    linkOperationAlias(root.id, `source:${runId}`)
    return reconcileOperationCorrelation(root.id)!
  }
  const first = createRun('cross-run-one', 'cross-run-task-one', 'config-one')
  const second = createRun('cross-run-two', 'cross-run-task-two', 'config-one')
  assert.equal(first.source_fingerprint, '1'.repeat(64)); assert.equal(second.source_fingerprint, first.source_fingerprint)
  assert.equal(first.input_fingerprint, second.input_fingerprint)
  const changed = createRun('cross-run-three', 'cross-run-task-three', 'config-two')
  assert.equal(changed.source_fingerprint, first.source_fingerprint)
  assert.notEqual(changed.input_fingerprint, first.input_fingerprint)
})

test('canvas recovery, discard and cancel use the recovery stage without rewriting old rows', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('画布恢复阶段项目')
  app.post('/api/projects/:id/script/canvas/recovery', async () => ({ preparation: { state: 'cancelled' } }))
  app.post('/api/projects/:id/script/canvas/discard', async () => ({ discarded: true }))
  app.post('/api/projects/:id/script/canvas/cancel', async () => ({ preparation: { state: 'cancelled' } }))
  try {
    for (const action of ['recovery', 'discard', 'cancel']) {
      const operation = `canvas-stage-${action}`
      const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/canvas/${action}`, headers: { 'x-ai-operation-id': operation }, payload: {} })
      assert.equal(response.statusCode, 200)
      assert.equal(reconcileOperationCorrelation(operation)!.stage, 'canvas_recovery')
    }
  } finally { await app.close() }
})

test('an unrelated route top-level status is not treated as a review conclusion', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('无关状态项目')
  app.post('/api/projects/:id/script/director/chat', async () => ({ status: 'needs_work', reply: '普通回复' }))
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/chat`, headers: { 'x-ai-operation-id': 'unrelated-top-level-status' }, payload: {} })
    assert.equal(response.statusCode, 200)
    const view = reconcileOperationCorrelation('unrelated-top-level-status')!
    assert.equal(view.terminal.state, 'running')
    assert.equal(view.terminal.state !== 'partial', true)
  } finally { await app.close() }
})

test('clip plan, commit and canvas are linked through the clip identity without claiming node saves', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('片段关联项目'), clip = 'clip-shared-design'
  app.post('/api/projects/:id/storyboard/clip/plan', async () => ({ directing_review: { status: 'passed' }, signature: 'a'.repeat(64),
    source_text: '片段原文', total_duration: 10, instructions: '保持原文动作', shots: [{ id: 'one' }] }))
  app.post('/api/projects/:id/storyboard/clip/commit', async () => ({ shots: [{ id: 'one' }], replayed: false }))
  app.post('/api/projects/:id/storyboard/clip/canvas', async () => ({ shots: [{ id: 'one' }] }))
  try {
    const plan = await app.inject({ method: 'POST', url: `/api/projects/${p}/storyboard/clip/plan`, headers: { 'x-ai-operation-id': 'clip-plan-op' },
      payload: { signature: 'c'.repeat(64), source_text: '片段原文', total_duration: 10, instructions: '保持原文动作' } })
    assert.equal(plan.statusCode, 200)
    const planId = 'clip-plan-op'
    assert.equal(reconcileOperationCorrelation(planId)!.terminal.state, 'succeeded')
    const commit = await app.inject({ method: 'POST', url: `/api/projects/${p}/storyboard/clip/commit`, headers: { 'x-ai-operation-id': 'clip-commit-op' },
      payload: { request_id: clip, plan_operation_id: planId, signature: 'a'.repeat(64), source_text: '片段原文', total_duration: 10, instructions: '保持原文动作', shots: [{ id: 'one' }] } })
    assert.equal(commit.statusCode, 200)
    const commitView = reconcileOperationCorrelation('storyboard-clip:clip-shared-design:commit')!
    assert.equal(commitView.terminal.state, 'succeeded'); assert.equal(commitView.confirmation, 'confirmed'); assert.equal(commitView.persistence, 'saved')
    assert.equal(commitView.model.result_count, 1)
    assert.ok(commitView.links.some(link => link.kind === 'storyboard_clip_adopt' && link.to_id === planId))
    const canvas = await app.inject({ method: 'POST', url: `/api/projects/${p}/storyboard/clip/canvas`, headers: { 'x-ai-operation-id': 'clip-canvas-op' }, payload: { design_id: clip } })
    assert.equal(canvas.statusCode, 200)
    const canvasView = reconcileOperationCorrelation('storyboard-clip:clip-shared-design:canvas')!
    assert.equal(canvasView.terminal.state, 'succeeded'); assert.equal(canvasView.confirmation, 'not_requested'); assert.equal(canvasView.persistence, 'not_requested')
    assert.ok(canvasView.unknown_facts.includes('canvas_nodes_not_confirmed'))
    assert.ok(canvasView.links.some(link => link.kind === 'storyboard_clip_design' && link.to_id === commitView.id))
  } finally { await app.close() }
})

test('explicit 499 cancellation is cancelled while ordinary review 4xx stays failed', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('取消终态项目')
  for (const path of ['/api/projects/:id/script/storyboard/review', '/api/projects/:id/storyboard/clip/plan', '/api/projects/:id/storyboard/clip/review']) {
    app.post(path, async (request, reply) => {
      if (request.headers['x-ai-operation-id'] === 'ordinary-422-review') return reply.code(422).send({ code: 'validation_failed' })
      if (request.headers['x-ai-operation-id'] === 'cancel-clip-review-dispatched') recordOperationDispatch('cancel-clip-review-dispatched', { requestId: 'cancel-dispatched-request', transportKind: 'text' })
      if (request.headers['x-ai-operation-id'] === 'cancel-clip-review-settled-unknown') {
        recordOperationDispatch('cancel-clip-review-settled-unknown', { requestId: 'cancel-settled-request', transportKind: 'text' })
        recordOperationSettlement('cancel-clip-review-settled-unknown', { requestId: 'cancel-settled-request', delivery: 'unknown' })
      }
      throw Object.assign(new Error('复核已取消'), { statusCode: 499 })
    })
  }
  try {
    for (const [path, operation] of [['/api/projects/:id/script/storyboard/review', 'cancel-storyboard-review'],
      ['/api/projects/:id/storyboard/clip/plan', 'cancel-clip-plan'], ['/api/projects/:id/storyboard/clip/review', 'cancel-clip-review']] as const) {
      const response = await app.inject({ method: 'POST', url: `/api/projects/${p}${path.replace('/api/projects/:id', '')}`, headers: { 'x-ai-operation-id': operation }, payload: {} })
      assert.equal(response.statusCode, 499)
      const view = reconcileOperationCorrelation(operation)!
      assert.equal(view.terminal.state, 'cancelled'); assert.equal(view.terminal.business_success, false)
      assert.ok(view.history_facts.includes('request_cancelled'))
      assert.equal(view.history_facts.includes('request_rejected'), false)
    }
    const cancellation = await app.inject({ method: 'POST', url: `/api/projects/${p}/storyboard/clip/review`, headers: { 'x-ai-operation-id': 'cancel-clip-review-dispatched' }, payload: {} })
    assert.equal(cancellation.statusCode, 499)
    const cancelled = reconcileOperationCorrelation('cancel-clip-review-dispatched')!
    assert.equal(cancelled.terminal.state, 'cancelled'); assert.equal(cancelled.model.model_success_count, 0)
    assert.ok(cancelled.unknown_facts.includes('provider_delivery_unknown'))
    const settledUnknown = await app.inject({ method: 'POST', url: `/api/projects/${p}/storyboard/clip/review`, headers: { 'x-ai-operation-id': 'cancel-clip-review-settled-unknown' }, payload: {} })
    assert.equal(settledUnknown.statusCode, 499)
    const settledView = reconcileOperationCorrelation('cancel-clip-review-settled-unknown')!
    assert.equal(settledView.terminal.state, 'cancelled'); assert.ok(settledView.unknown_facts.includes('provider_delivery_unknown'))
    const rejected = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/review`, headers: { 'x-ai-operation-id': 'ordinary-422-review' }, payload: {} })
    assert.equal(rejected.statusCode, 422)
    const failed = reconcileOperationCorrelation('ordinary-422-review')!
    assert.equal(failed.terminal.state, 'failed'); assert.ok(failed.history_facts.includes('request_rejected'))
  } finally { await app.close() }
})

test('director generation-progress and resolution discards end as cancelled actions', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('导演丢弃项目')
  app.post('/api/projects/:id/script/director/generation-progress/discard', async () => ({ discarded: true }))
  app.post('/api/projects/:id/script/director/resolutions/:resolutionId/discard', async () => ({ discarded: true }))
  try {
    const progress = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/generation-progress/discard`,
      headers: { 'x-ai-operation-id': 'discard-progress-op' }, payload: { checkpoint_key: 'checkpoint-one', updated_at: now() } })
    assert.equal(progress.statusCode, 200)
    const progressView = reconcileOperationCorrelation('director-progress:checkpoint-one:discard')!
    assert.equal(progressView.terminal.state, 'cancelled'); assert.equal(progressView.terminal.business_success, false)
    assert.ok(progressView.history_facts.includes('candidate_discarded'))
    assert.equal((db.prepare('SELECT model_expected FROM operation_correlations WHERE id=?').get(progressView.id) as { model_expected: number }).model_expected, 0)
    const resolution = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/resolutions/resolution-one/discard`,
      headers: { 'x-ai-operation-id': 'discard-resolution-op' }, payload: { version: 'v1' } })
    assert.equal(resolution.statusCode, 200)
    const resolutionView = reconcileOperationCorrelation('director-resolution:resolution-one:discard')!
    assert.equal(resolutionView.terminal.state, 'cancelled'); assert.equal(resolutionView.terminal.business_success, false)
    assert.ok(resolutionView.history_facts.includes('candidate_discarded'))
  } finally { await app.close() }
})

test('build version uses injected build identity and package version is a separate field', () => {
  const p = project('构建版本项目'), oldBuild = process.env.VIDEO_STUDIO_BUILD_VERSION,
    oldEnvBuild = process.env.BUILD_VERSION, oldPackage = process.env.npm_package_version
  try {
    process.env.VIDEO_STUDIO_BUILD_VERSION = 'build-2026-12-14'; delete process.env.BUILD_VERSION; process.env.npm_package_version = '0.1.0'
    const built = beginBusinessOperation({ id: 'build-version-operation', projectId: p, domain: 'other' })!
    const row = db.prepare('SELECT build_version,package_version FROM operation_correlations WHERE id=?').get(built.id) as { build_version: string; package_version: string }
    assert.equal(row.build_version, 'build-2026-12-14'); assert.equal(row.package_version, '0.1.0')
    assert.equal(reconcileOperationCorrelation(built.id)!.package_version, '0.1.0')
    assert.equal(reconcileOperationCorrelation(built.id)!.unknown_facts.includes('package_version_unknown'), false)
    delete process.env.npm_package_version
    const missingPackage = beginBusinessOperation({ id: 'package-version-unknown', projectId: p, domain: 'other' })!
    const missingView = reconcileOperationCorrelation(missingPackage.id)!
    assert.equal(missingView.package_version, undefined)
    assert.ok(missingView.unknown_facts.includes('package_version_unknown'))
    assert.ok(operationCorrelationMetadataForTrace(missingPackage.id)!.unknown_facts?.includes('package_version_unknown'))
    delete process.env.VIDEO_STUDIO_BUILD_VERSION; delete process.env.BUILD_VERSION
    const unknown = beginBusinessOperation({ id: 'build-version-unknown', projectId: p, domain: 'other' })!
    assert.equal((db.prepare('SELECT build_version FROM operation_correlations WHERE id=?').get(unknown.id) as { build_version: string }).build_version, 'unknown')
    assert.ok(reconcileOperationCorrelation(unknown.id)!.unknown_facts.includes('build_version_unknown'))
  } finally {
    if (oldBuild === undefined) delete process.env.VIDEO_STUDIO_BUILD_VERSION; else process.env.VIDEO_STUDIO_BUILD_VERSION = oldBuild
    if (oldEnvBuild === undefined) delete process.env.BUILD_VERSION; else process.env.BUILD_VERSION = oldEnvBuild
    if (oldPackage === undefined) delete process.env.npm_package_version; else process.env.npm_package_version = oldPackage
  }
})

test('a succeeded parent with dispatched child rounds does not report zero dispatch', () => {
  const p = project('父轮派发项目')
  const parent = beginBusinessOperation({ id: 'parent-with-child-dispatch', projectId: p, domain: 'storyboard' })!
  const first = beginOperationRound(parent.id, { domain: 'storyboard', roundKind: 'subtask', projectId: p })!
  const second = beginOperationRound(parent.id, { domain: 'storyboard', roundKind: 'subtask', projectId: p })!
  for (const [round, request] of [[first, 'child-one'], [second, 'child-two']] as const) {
    recordOperationDispatch(round.id, { requestId: request, transportKind: 'text' })
    recordOperationSettlement(round.id, { requestId: request, delivery: 'completed', httpStatus: 200 })
  }
  recordOperationOutcome(parent.id, { terminalState: 'succeeded', termination: 'completed', observedAt: Date.now() })
  const view = reconcileOperationCorrelation(parent.id)!
  assert.equal(view.terminal.state, 'succeeded')
  assert.equal(view.model.model_success_count, 0, 'child successes are not promoted into the parent count')
  assert.equal(view.unknown_facts.includes('zero_dispatch_success'), false)
})

test('inconclusive review conclusions are partial and distinct from explicit needs_work', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('不确定复核项目')
  for (const path of ['/api/projects/:id/script/storyboard/review', '/api/projects/:id/storyboard/clip/review']) {
    app.post(path, async request => ({ review_id: 'review', content_signature: 'a'.repeat(64), source_signature: 'b'.repeat(64),
      status: String((request.body as { status?: string } | undefined)?.status || 'inconclusive'), issues: [] }))
  }
  app.post('/api/projects/:id/storyboard/clip/plan', async () => ({ directing_review: { status: 'inconclusive' } }))
  try {
    for (const route of ['/api/projects/:id/script/storyboard/review', '/api/projects/:id/storyboard/clip/review']) {
      for (const status of ['inconclusive', 'review_inconclusive_no_action', 'review_inconclusive_needs_user']) {
        const operation = `inconclusive-${status}-${route.includes('clip') ? 'clip' : 'storyboard'}`
        const response = await app.inject({ method: 'POST', url: `/api/projects/${p}${route.replace('/api/projects/:id', '')}`,
          headers: { 'x-ai-operation-id': operation }, payload: { status } })
        assert.equal(response.statusCode, 200)
        const view = reconcileOperationCorrelation(operation)!
        assert.equal(view.terminal.state, 'partial'); assert.equal(view.terminal.business_success, false)
        assert.ok(view.unknown_facts.includes(status === 'inconclusive' ? 'review_inconclusive' : status))
        assert.equal(view.unknown_facts.includes('candidate_needs_work'), false)
      }
    }
    const nested = await app.inject({ method: 'POST', url: `/api/projects/${p}/storyboard/clip/plan`, headers: { 'x-ai-operation-id': 'clip-plan-inconclusive' }, payload: {} })
    assert.equal(nested.statusCode, 200)
    const nestedView = reconcileOperationCorrelation('clip-plan-inconclusive')!
    assert.equal(nestedView.terminal.state, 'partial'); assert.ok(nestedView.unknown_facts.includes('review_inconclusive'))
  } finally { await app.close() }
})

test('two clip plans with different instructions do not cross-link when committed out of order', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('片段乱序项目')
  app.post('/api/projects/:id/storyboard/clip/plan', async request => {
    const body = request.body as { signature: string; source_text: string; total_duration: number; instructions: string }
    return { plan_operation_id: request.headers['x-ai-operation-id'], directing_review: { status: 'passed' }, signature: body.signature,
      source_text: body.source_text, total_duration: body.total_duration, instructions: body.instructions, shots: [{ id: body.instructions }] }
  })
  app.post('/api/projects/:id/storyboard/clip/commit', async () => ({ shots: [{ id: 'one' }], replayed: false }))
  const base = { signature: 'b'.repeat(64), source_text: '同一片段原文', total_duration: 10 }
  try {
    for (const [instructions, operation] of [['动作甲', 'clip-plan-a'], ['动作乙', 'clip-plan-b']] as const) {
      const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/storyboard/clip/plan`, headers: { 'x-ai-operation-id': operation },
        payload: { ...base, instructions } })
      assert.equal(response.statusCode, 200)
    }
    for (const [design, instructions, planOperation] of [['design-b', '动作乙', 'clip-plan-b'], ['design-a', '动作甲', 'clip-plan-a']] as const) {
      const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/storyboard/clip/commit`, headers: { 'x-ai-operation-id': `clip-commit-${design}` },
        payload: { ...base, request_id: design, plan_operation_id: planOperation, instructions, shots: [{ id: 'one' }] } })
      assert.equal(response.statusCode, 200)
    }
    const commitB = reconcileOperationCorrelation('storyboard-clip:design-b:commit')!
    const commitA = reconcileOperationCorrelation('storyboard-clip:design-a:commit')!
    assert.ok(commitB.links.some(link => link.kind === 'storyboard_clip_adopt' && link.to_id === 'clip-plan-b'))
    assert.equal(commitB.links.some(link => link.kind === 'storyboard_clip_adopt' && link.to_id === 'clip-plan-a'), false)
    assert.ok(commitA.links.some(link => link.kind === 'storyboard_clip_adopt' && link.to_id === 'clip-plan-a'))
    assert.equal(commitA.links.some(link => link.kind === 'storyboard_clip_adopt' && link.to_id === 'clip-plan-b'), false)
  } finally { await app.close() }
})

test('a rejected plan does not become a candidate source for a later commit', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('拒绝规划来源项目'), requestId = 'rejected-plan-source', signature = 'c'.repeat(64)
  app.post('/api/projects/:id/script/storyboard/plan', async (_request, reply) => reply.code(422).send({ code: 'plan_invalid' }))
  app.post('/api/projects/:id/script/storyboard/commit', async () => ({ shots: [{ id: 'one' }], replayed: false }))
  try {
    const plan = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/plan`, headers: { 'x-ai-operation-id': 'rejected-plan-op' },
      payload: { request_id: requestId, signature } })
    assert.equal(plan.statusCode, 422)
    const rejected = reconcileOperationCorrelation('rejected-plan-op')!
    assert.equal(rejected.terminal.state, 'failed'); assert.ok(rejected.history_facts.includes('request_rejected'))
    assert.equal(db.prepare('SELECT count(*) AS n FROM operation_correlation_keys WHERE correlation_id=?').get(rejected.id)!.n, 0)
    const commit = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/commit`, headers: { 'x-ai-operation-id': 'commit-after-rejected-plan' },
      payload: { request_id: requestId, signature, shots: [{ id: 'one' }] } })
    assert.equal(commit.statusCode, 200)
    const commitView = reconcileOperationCorrelation('commit-after-rejected-plan')!
    assert.equal(commitView.links.some(link => link.kind === 'storyboard_plan' && link.to_id === rejected.id), false)
  } finally { await app.close() }
})

test('source reconcile records saved-answer reuse once and a repeat receipt adds nothing', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('原稿对账复用项目')
  let reused = false
  app.post('/api/projects/:id/script/source/analysis/request-recovery/reconcile', async () => ({ reused,
    recovery: { outcome: 'completed', model_requests_started: false },
    analysis: { status: 'ready', local_validation: { reused_tasks: 1 } } }))
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis/request-recovery/reconcile`, headers: { 'x-ai-operation-id': 'source-reconcile-reused' }, payload: {} })
    assert.equal(response.statusCode, 200)
    const first = reconcileOperationCorrelation('source-reconcile-reused')!
    assert.equal(first.terminal.state, 'succeeded'); assert.equal(first.model.reuse_count, 1)
    assert.equal(first.model.dispatch_count, 0); assert.equal(first.model.model_success_count, 0)
    assert.equal(first.unknown_facts.includes('zero_dispatch_success'), false)
    assert.ok(first.history_facts.includes('local_validation_reused'))
    reused = true
    const repeated = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/source/analysis/request-recovery/reconcile`, headers: { 'x-ai-operation-id': 'source-reconcile-reused' }, payload: {} })
    assert.equal(repeated.statusCode, 200)
    const second = reconcileOperationCorrelation('source-reconcile-reused')!
    assert.equal(second.model.reuse_count, 1)
    assert.equal(second.history_facts.filter(fact => fact === 'local_validation_reused').length, 1)
    assert.ok(second.history_facts.includes('idempotent_receipt'))
  } finally { await app.close() }
})

test('a rejected clip plan is not linked as a candidate source', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('拒绝片段规划项目'), base = { signature: 'd'.repeat(64), source_text: '片段原文', total_duration: 10, instructions: '动作' }
  app.post('/api/projects/:id/storyboard/clip/plan', async (_request, reply) => reply.code(422).send({ code: 'clip_plan_invalid' }))
  app.post('/api/projects/:id/storyboard/clip/commit', async () => ({ shots: [{ id: 'one' }], replayed: false }))
  try {
    const plan = await app.inject({ method: 'POST', url: `/api/projects/${p}/storyboard/clip/plan`, headers: { 'x-ai-operation-id': 'rejected-clip-plan' }, payload: base })
    assert.equal(plan.statusCode, 422)
    const commit = await app.inject({ method: 'POST', url: `/api/projects/${p}/storyboard/clip/commit`, headers: { 'x-ai-operation-id': 'clip-commit-after-reject' },
      payload: { ...base, request_id: 'design-after-reject', shots: [{ id: 'one' }] } })
    assert.equal(commit.statusCode, 200)
    const commitView = reconcileOperationCorrelation('storyboard-clip:design-after-reject:commit')!
    assert.equal(commitView.links.some(link => link.kind === 'storyboard_clip_adopt' && link.to_id === 'rejected-clip-plan'), false)
  } finally { await app.close() }
})

test('saved-answer replay attempts are local reuse, never dispatch, settlement or model success', () => {
  const p = project('来源重放项目'), stamp = now(), runId = 'source-replay-run'
  db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('source-replay-revision', p, '{}', '正文', 'a'.repeat(64), 'v1', '{}', '{}', stamp)
  db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'ready','{}',?,?)`).run(runId, p, 'source-replay-revision', '{}', 'cfg', 'v1', 'p', 's', 'v', stamp, stamp)
  db.prepare(`INSERT INTO analysis_tasks (id,run_id,task_key,kind,input,input_hash,dependencies,budget,priority,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,'source',?,'hash','[]','{}',0,'completed','{}',?,?)`).run('source-replay-task', runId, 'story:replay', '{}', stamp, stamp)
  const attempt = (id: string, no: number, provider: string | null, context: Record<string, unknown>) =>
    db.prepare(`INSERT INTO model_attempts (id,task_id,attempt_no,normalized_input,normalized_input_hash,model_id,contract_version,provider_request_id,status,delivery,trace_context,created_at,updated_at)
      VALUES (?,?,?,?,?,'model','contract-v1',?,'completed','completed',?,?,?)`)
      .run(id, 'source-replay-task', no, '{}', `hash-${id}`, provider, JSON.stringify(context), stamp, stamp)
  attempt('source-replay-original', 1, 'upstream-original', {})
  const flags = ['local_replay', 'replay', 'legacy_checkpoint_replay', 'local_projection', 'completed_request_read']
  flags.forEach((flag, index) => attempt(`source-replay-${flag}`, index + 2, null, { [flag]: true }))
  const root = beginBusinessOperation({ id: 'source-replay-root', projectId: p, domain: 'source' })!
  linkOperationAlias(root.id, `source:${runId}`)
  recordOperationOutcome(root.id, { terminalState: 'running', termination: 'unknown' })
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.terminal.state, 'succeeded'); assert.equal(view.terminal.source, 'domain')
  assert.equal(view.model.dispatch_count, 1, 'the genuinely dispatched original keeps its remote fact')
  assert.equal(view.model.settlement_count, 1)
  assert.equal(view.model.model_success_count, 1)
  assert.equal(view.model.reuse_count, flags.length)
  assert.equal(view.attempts.filter(item => item.result_reused).length, flags.length)
  for (const item of view.attempts.filter(item => item.result_reused)) {
    assert.equal(item.dispatch, 'not_dispatched'); assert.equal(item.settlement, 'unknown'); assert.equal(item.model_success, false)
  }
  assert.equal(view.unknown_facts.includes('zero_dispatch_success'), false)
  const exported = operationCorrelationMetadataForTrace(root.id)!
  assert.equal(exported.model_dispatch_count, 1); assert.equal(exported.model_settlement_count, 1)
  assert.equal(exported.model_success_count, 1); assert.equal(exported.reuse_count, flags.length)
  const stored = db.prepare('SELECT reuse_count,terminal_source FROM operation_correlations WHERE id=?').get(root.id) as { reuse_count: number; terminal_source: string }
  assert.equal(stored.reuse_count, flags.length); assert.equal(stored.terminal_source, 'domain')
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', root.id)
  assert.deepEqual(reconcileOperationCorrelation(root.id)!.model, view.model, 'a restart adds no dispatch or reuse')
})

test('a ready run with only a replay attempt is business success with reuse and no model success', () => {
  const p = project('仅有重放项目'), stamp = now(), runId = 'source-replay-only-run'
  db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run('source-replay-only-revision', p, '{}', '正文', 'b'.repeat(64), 'v1', '{}', '{}', stamp)
  db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'ready','{}',?,?)`).run(runId, p, 'source-replay-only-revision', '{}', 'cfg', 'v1', 'p', 's', 'v', stamp, stamp)
  db.prepare(`INSERT INTO analysis_tasks (id,run_id,task_key,kind,input,input_hash,dependencies,budget,priority,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,'source',?,'hash','[]','{}',0,'completed','{}',?,?)`).run('source-replay-only-task', runId, 'story:replay', '{}', stamp, stamp)
  db.prepare(`INSERT INTO model_attempts (id,task_id,attempt_no,normalized_input,normalized_input_hash,model_id,contract_version,provider_request_id,status,delivery,trace_context,created_at,updated_at)
    VALUES (?,?,1,'{}','hash','model','contract-v1',NULL,'completed','completed',?,?,?)`)
    .run('source-replay-only-attempt', 'source-replay-only-task', JSON.stringify({ local_replay: true }), stamp, stamp)
  const root = beginBusinessOperation({ id: 'source-replay-only-root', projectId: p, domain: 'source' })!
  linkOperationAlias(root.id, `source:${runId}`)
  const view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.terminal.state, 'succeeded')
  assert.equal(view.model.dispatch_count, 0); assert.equal(view.model.settlement_count, 0)
  assert.equal(view.model.model_success_count, 0); assert.equal(view.model.reuse_count, 1)
  assert.equal(view.unknown_facts.includes('zero_dispatch_success'), false)
  assert.equal(operationCorrelationMetadataForTrace(root.id)!.model_success_count, 0)
})

test('a completed synchronous 2xx without a recognizable terminal records the missing evidence', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('无终态回执项目')
  app.post('/api/projects/:id/script/storyboard/plan', async () => ({ accepted: true }))
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/storyboard/plan`, headers: { 'x-ai-operation-id': 'no-terminal-receipt' }, payload: {} })
    assert.equal(response.statusCode, 200)
    const view = reconcileOperationCorrelation('no-terminal-receipt')!
    assert.equal(view.terminal.state, 'running')
    assert.ok(view.unknown_facts.includes('terminal_unobserved'))
    db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', 'no-terminal-receipt')
    const restarted = reconcileOperationCorrelation('no-terminal-receipt')!
    assert.equal(restarted.terminal.state, 'interrupted')
    assert.ok(restarted.unknown_facts.includes('terminal_unobserved'))
    assert.ok(restarted.unknown_facts.includes('restart_unknown_outcome'))
  } finally { await app.close() }
})

test('a durable director snapshot terminal records the domain as its terminal source', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('导演终态来源项目'), taskId = 'director-domain-source'
  directorTask(p, taskId, 'succeeded')
  app.post('/api/projects/:id/script/director/tasks/:taskId/continue', async () => ({ status: 'running' }))
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${p}/script/director/tasks/${taskId}/continue`,
      headers: { 'x-ai-operation-id': 'director-domain-source-op' }, payload: {} })
    assert.equal(response.statusCode, 200)
    const view = reconcileOperationCorrelation(`director:${taskId}`)!
    assert.equal(view.terminal.state, 'succeeded'); assert.equal(view.terminal.source, 'domain')
  } finally { await app.close() }
})

test('a duplicated candidate identity is ambiguous instead of linking by guess', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  const p = project('片段歧义项目')
  app.post('/api/projects/:id/storyboard/clip/plan', async request => ({ plan_operation_id: request.headers['x-ai-operation-id'],
    directing_review: { status: 'passed' }, signature: 'e'.repeat(64), source_text: '片段原文', total_duration: 10, instructions: '动作', shots: [{ id: 'one' }] }))
  app.post('/api/projects/:id/storyboard/clip/commit', async () => ({ shots: [{ id: 'one' }] }))
  const commit = (design: string) => app.inject({ method: 'POST', url: `/api/projects/${p}/storyboard/clip/commit`, headers: { 'x-ai-operation-id': `commit-${design}` },
    payload: { request_id: design, plan_operation_id: 'ambiguous-plan', signature: 'e'.repeat(64), source_text: '片段原文', total_duration: 10, instructions: '动作', shots: [{ id: 'one' }] } })
  try {
    assert.equal((await app.inject({ method: 'POST', url: `/api/projects/${p}/storyboard/clip/plan`, headers: { 'x-ai-operation-id': 'ambiguous-plan' }, payload: {} })).statusCode, 200)
    const copy = beginBusinessOperation({ id: 'ambiguous-plan-copy', projectId: p, domain: 'storyboard' })!
    db.prepare('INSERT INTO operation_correlation_keys (project_id,correlation_id,kind,key_hash,created_at) VALUES (?,?,?,?,?)')
      .run(p, copy.id, 'storyboard_clip_plan', createHash('sha256').update('ambiguous-plan').digest('hex'), now())
    assert.equal((await commit('ambiguous-design')).statusCode, 200)
    const ambiguous = reconcileOperationCorrelation('storyboard-clip:ambiguous-design:commit')!
    assert.equal(ambiguous.links.length, 0)
    assert.ok(ambiguous.unknown_facts.includes('clip_plan_identity_ambiguous'))
    db.prepare('DELETE FROM operation_correlation_keys WHERE correlation_id=?').run(copy.id)
    assert.equal((await commit('unambiguous-design')).statusCode, 200)
    const resolved = reconcileOperationCorrelation('storyboard-clip:unambiguous-design:commit')!
    assert.deepEqual(resolved.links.map(link => ({ kind: link.kind, to: link.to_id })), [{ kind: 'storyboard_clip_adopt', to: 'ambiguous-plan' }])
    assert.equal(resolved.unknown_facts.includes('clip_plan_identity_ambiguous'), false)
  } finally { await app.close() }
})
