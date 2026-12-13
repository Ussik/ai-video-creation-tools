#!/usr/bin/env node
/**
 * Optional separate-process integration probe for the tracing branch. It is not
 * part of the default suite because the current baseline has no operation
 * correlation module. A known baseline reports `supported=false`; a module
 * that exists but fails to load is an error, not legacy compatibility.
 *
 * Run in a temporary copy that contains the tracing commit:
 *   node --import tsx scripts/workflow-replay-correlation.mjs
 *   node --import tsx scripts/workflow-replay-correlation.mjs --strict
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const strict = process.argv.includes('--strict')
const correlationPath = fileURLToPath(new URL('../backend/src/modules/observability/operation-correlation.ts', import.meta.url))
const available = existsSync(correlationPath)
const dataDir = await mkdtemp(join(tmpdir(), 'workflow-replay-correlation-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { buildApp } = await import('../backend/src/app.js')
const { db, one } = await import('../backend/src/infrastructure/database/db.js')
const { retainCandidateReview } = await import('../backend/src/modules/generation/candidate-review-evidence.js')
const { workflowReplayCoverage, workflowReplayStoryboardCandidate } = await import('../backend/test/fixtures/workflow-replay.js')

const app = buildApp()
if (!available) {
  console.log(JSON.stringify({ mode: strict ? 'strict' : 'report', supported: false,
    reason: 'operation correlation module absent in the known baseline', checks: [] }, null, 2))
  await app.close()
  db.close()
  await rm(dataDir, { recursive: true, force: true })
  process.exit(strict ? 1 : 0)
}

const correlation = await import('../backend/src/modules/observability/operation-correlation.js')
if (!one("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='operation_correlations'")) {
  console.log(JSON.stringify({ mode: strict ? 'strict' : 'report', supported: false,
    reason: 'operation correlation table unavailable', checks: [] }, null, 2))
  await app.close()
  db.close()
  await rm(dataDir, { recursive: true, force: true })
  process.exit(strict ? 1 : 0)
}

const inject = (method, url, payload, headers) => app.inject({ method, url, ...(payload === undefined ? {} : { payload }), ...(headers ? { headers } : {}) })
const ok = async (method, url, payload, headers, label) => {
  const result = await inject(method, url, payload, headers)
  if (result.statusCode !== 200) throw new Error(`${label || url} -> ${result.statusCode}: ${result.body}`)
  return result.json()
}
const checks = []
const record = (id, expected, actual) => checks.push({ id, expected, actual, verdict: actual.ok ? 'pass' : 'fail' })
const sameOperation = (left, right) => typeof left === 'string' && left.length > 0 && left === right
const expectedUnknown = new Set(['storyboard_snapshot_unknown', 'contract_version_unknown', 'validation_version_unknown',
  'environment_unknown', 'build_version_unknown', 'zero_dispatch_success', 'request_rejected', 'write_not_committed', 'ai_source_conflict',
  'unknown_delivery', 'response_lost', 'canvas_preparation_adoption_blocked', 'candidate_proposal', 'proposal_not_written',
  'cancel_confirmed', 'cancel_unconfirmed', 'recovery_child_unknown',
  'structure_valid', 'structure_invalid_contract', 'quality_passed'])
const unexpectedUnknown = value => (Array.isArray(value) ? value : []).filter(item => !expectedUnknown.has(item))

async function project(name) {
  return ok('POST', '/api/projects', { name })
}
async function setup() {
  const projectValue = await project('追踪关联')
  const scene = await ok('POST', `/api/projects/${projectValue.id}/script/scenes`, { heading: '追踪场次', episode_number: 1, action: '人物进入', duration: 8 })
  const context = await ok('POST', `/api/projects/${projectValue.id}/script/storyboard/context`, { scene_ids: [scene.id] })
  const candidate = workflowReplayStoryboardCandidate(context.scenes)
  const review = retainCandidateReview({ projectId: projectValue.id, family: 'storyboard', candidate, source: context.signature,
    modelId: 'correlation-fixture-model', status: 'passed', report: { report: { issues: [] }, repair_history: { attempted: [] } } })
  const body = { signature: context.signature, request_id: randomUUID(), mode: 'update', instructions: '', duration_mode: 'preserve',
    scenes: candidate, review_id: review.review_id }
  return { project: projectValue, scene, body }
}
function view(operationId) {
  const resolved = correlation.resolveOperationCorrelation(operationId)
  return { resolved: resolved ? { id: resolved.id, operation_id: resolved.operation_id, terminal: resolved.terminal_state, confirmation: resolved.confirmation_state,
    persistence: resolved.persistence_state, model_dispatch: resolved.model_dispatch_count, unknown: resolved.unknown_facts } : null,
    reconciled: resolved ? correlation.reconcileOperationCorrelation(resolved.id) : null }
}
const receipt = value => value.reconciled ? { state: value.reconciled.terminal.state, termination: value.reconciled.terminal.termination,
  confirmation: value.reconciled.confirmation, persistence: value.reconciled.persistence, model_dispatch: value.reconciled.model.dispatch_count,
  unknown: value.reconciled.unknown_facts } : null

try {
  const success = await setup()
  const successOp = `page-commit-success-${randomUUID()}`
  const successResponse = await ok('POST', `/api/projects/${success.project.id}/script/storyboard/commit`, success.body, { 'x-ai-operation-id': successOp })
  const successView = view(successOp)
  record('success-receipt', { ok: successResponse.replayed === false || successResponse.replayed === undefined || successResponse.replayed === true,
    terminal: 'succeeded', confirmation: 'confirmed', persistence: 'saved', modelDispatch: 0 },
  { ok: successView.reconciled?.terminal?.state === 'succeeded' && successView.reconciled?.confirmation === 'confirmed'
      && successView.reconciled?.persistence === 'saved' && successView.reconciled?.model?.dispatch_count === 0
      && sameOperation(successView.resolved?.operation_id, successOp)
      && unexpectedUnknown(successView.reconciled?.unknown_facts).length === 0,
    ...receipt(successView), operation_id: successView.resolved?.operation_id, expectedOperationId: successOp,
    unexpectedUnknown: unexpectedUnknown(successView.reconciled?.unknown_facts), responseShots: successResponse.shots?.length })

  const handoffOp = `page-canvas-handoff-${randomUUID()}`
  const shots = successResponse.shots || []
  const check = await ok('POST', `/api/projects/${success.project.id}/script/canvas/check`, { scene_ids: [success.scene.id] })
  const prepared = await ok('POST', `/api/projects/${success.project.id}/script/canvas/commit`, { scene_ids: [success.scene.id], signature: check.signature,
    profiles: [], coverage_version: 1, visual_coverage: workflowReplayCoverage(shots), reference_usage_version: 1 })
  const handoffResponse = await inject('POST', `/api/projects/${success.project.id}/script/storyboard/canvas`, { scene_ids: [success.scene.id], shot_ids: shots.map(shot => shot.id), mode: 'existing' },
    { 'x-ai-operation-id': handoffOp })
  const handoff = handoffResponse.statusCode === 200 ? handoffResponse.json() : {}
  const handoffView = view(handoffOp)
  const links = Array.isArray(handoffView.reconciled?.links) ? handoffView.reconciled.links : null
  const handoffLink = links?.find(link => link.kind === 'canvas_handoff_commit') || null
  record('canvas-handoff-link', { status: 200, link: 'canvas_handoff_commit', terminal: 'succeeded', confirmation: 'confirmed', persistence: 'saved' },
  { status: handoffResponse.statusCode, links: links?.map(link => link.kind) || null, handoffLink, ...receipt(handoffView),
    preparedShots: prepared.shots?.length, handoffShots: handoff.shots?.length,
    acceptance: handoff.plan_acceptance ? { status: handoff.plan_acceptance.status, mode: handoff.plan_acceptance.mode,
      duration_mode: handoff.plan_acceptance.duration_mode } : null,
    ok: handoffResponse.statusCode === 200 && !!handoffLink && handoffView.reconciled?.terminal?.state === 'succeeded'
      && handoffView.reconciled?.confirmation === 'confirmed' && handoffView.reconciled?.persistence === 'saved'
      && prepared.shots?.length === 2 && handoff.shots?.length === 2 })

  const retryProject = await setup()
  const retryOp = `page-commit-retry-${randomUUID()}`
  const retryResponse = await inject('POST', `/api/projects/${retryProject.project.id}/script/storyboard/commit`, retryProject.body, { 'x-ai-operation-id': retryOp })
  const retryView = view(retryOp)
  const retryResponse2 = await inject('POST', `/api/projects/${retryProject.project.id}/script/storyboard/commit`, retryProject.body, { 'x-ai-operation-id': retryOp })
  const retryView2 = view(retryOp)
  record('same-operation-retry', { first: 200, second: 200, replayed: true, sameCorrelation: true, noDuplicate: true },
  { first: retryResponse.statusCode, second: retryResponse2.statusCode, replayed: retryResponse2.statusCode === 200 ? retryResponse2.json().replayed : null,
    sameCorrelation: retryView.resolved?.id === retryView2.resolved?.id, sameOperation: retryView.resolved?.operation_id === retryView2.resolved?.operation_id,
    requests: one('SELECT COUNT(*) AS total FROM shot_plan_requests WHERE project_id=?', retryProject.project.id).total,
    shots: one('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', retryProject.project.id).total,
    terminal: retryView2.reconciled?.terminal?.state, confirmation: retryView2.reconciled?.confirmation, persistence: retryView2.reconciled?.persistence,
    ok: retryResponse.statusCode === 200 && retryResponse2.statusCode === 200 && retryResponse2.json().replayed === true
      && sameOperation(retryView.resolved?.id, retryView2.resolved?.id)
      && sameOperation(retryView.resolved?.operation_id, retryOp) && sameOperation(retryView2.resolved?.operation_id, retryOp)
      && one('SELECT COUNT(*) AS total FROM shot_plan_requests WHERE project_id=?', retryProject.project.id).total === 1
      && one('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', retryProject.project.id).total === 2 })

  const failed = await setup()
  const failedOp = `page-commit-fail-${randomUUID()}`
  const failedResponse = await inject('POST', `/api/projects/${failed.project.id}/script/storyboard/commit`, { ...failed.body, signature: 'f'.repeat(64) }, { 'x-ai-operation-id': failedOp })
  const failedView = view(failedOp)
  const failedUnknown = failedView.reconciled?.unknown_facts || []
  const rejected = failedUnknown.includes('request_rejected')
  record('failed-receipt', { status: [409, 422], terminal: 'failed or unknown without business success', confirmation: 'not confirmed', persistence: 'not saved', sameAlias: true, unexpectedUnknown: [] },
  { status: failedResponse.statusCode, ...receipt(failedView), alias: failedView.resolved?.operation_id,
    sameAlias: sameOperation(failedView.resolved?.operation_id, failedOp), rejected, unexpectedUnknown: unexpectedUnknown(failedUnknown),
    shots: one('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', failed.project.id).total,
    ok: [409, 422].includes(failedResponse.statusCode) && sameOperation(failedView.resolved?.operation_id, failedOp)
      && failedView.reconciled?.terminal?.business_success !== true
      && failedView.reconciled?.confirmation !== 'confirmed' && failedView.reconciled?.persistence !== 'saved'
      && (failedView.reconciled?.terminal?.state === 'failed' || rejected)
      && unexpectedUnknown(failedUnknown).length === 0
      && one('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', failed.project.id).total === 0 })

  const negative = {
    doubleNull: sameOperation(undefined, undefined) === false,
    singleNull: sameOperation('op-one', undefined) === false && sameOperation(undefined, 'op-one') === false,
    mismatch: sameOperation('op-one', 'op-two') === false,
    unexpectedUnknown: unexpectedUnknown(['storyboard_snapshot_unknown', 'unexpected_trace_fact']).includes('unexpected_trace_fact')
      && unexpectedUnknown(['request_rejected']).length === 0,
  }
  record('negative-controls', { doubleNull: true, singleNull: true, mismatch: true, unexpectedUnknown: true }, { ...negative, ok: Object.values(negative).every(Boolean) })


  // ---------------------------------------------------------------------------
  // Extended 9865b81 coverage: real unknown_delivery, recovery child identity,
  // isolated commit receipts, cancel controls, plan->commit linkage, and
  // candidate-only routes that must not claim dispatch or node writes.
  // Missing capabilities are reported as failures, never skipped silently.
  const has = name => typeof correlation[name] === 'function'
  const capability = {
    beginBusinessOperation: has('beginBusinessOperation'),
    beginOperationRound: has('beginOperationRound'),
    reconcileOperationCorrelation: has('reconcileOperationCorrelation'),
    listOperationCorrelations: has('listOperationCorrelations'),
    operationCorrelationMetadataForTrace: has('operationCorrelationMetadataForTrace'),
    registerOperationCorrelation: has('registerOperationCorrelation'),
  }
  const missingCapability = Object.entries(capability).filter(([, present]) => !present).map(([name]) => name)
  const traceProject = () => {
    const id = `p-trace-${randomUUID()}`
    db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)').run(id, '追踪合成', new Date().toISOString(), new Date().toISOString())
    return id
  }
  const Fastify = (await import(new URL('../backend/node_modules/fastify/fastify.js', import.meta.url).href)).default

  if (missingCapability.length) {
    record('unknown-delivery', { ok: true }, { ok: false, missingCapability })
    record('recovery-child-terminal', { ok: true }, { ok: false, missingCapability })
    record('parent-success-commit-409', { ok: true }, { ok: false, missingCapability })
    record('cancel-control', { ok: true }, { ok: false, missingCapability })
    record('plan-commit-link', { ok: true }, { ok: false, missingCapability })
    record('candidate-not-dispatch', { ok: true }, { ok: false, missingCapability })
  } else {
    // 1. Real canvas preparation run that is accepted then interrupted. The run
    //    manifest stores state 'unknown', so reconcile must surface
    //    unknown_delivery and never business success.
    const unknownProject = traceProject()
    const canvasRuns = await import('../backend/src/modules/canvas/canvas-preparation-runs.js')
    const unitStore = await import('../backend/src/modules/generation/generation-unit-store.js')
    const textUsage = await import('../backend/src/infrastructure/providers/text-request-usage.js')
    const scope = { projectId: unknownProject, sceneIds: ['scene'], signature: 'a'.repeat(64), namespaces: ['visual-profiles:offline-trace'] }
    const coordinator = canvasRuns.canvasPreparationRuns(scope), controller = new AbortController()
    let rejectUnknown
    const pending = coordinator.execute({ request_id: `canvas-unknown-${randomUUID()}` }, controller.signal, async () => {
      textUsage.beginTextRequest({ request_bytes: 10, estimated_input_tokens: 1, reserved_output_tokens: 1 })
      const history = unitStore.generationUnitStore(unknownProject, scope.namespaces[0], { raw: 1 }), state = history.read(), hash = 'b'.repeat(64)
      state.steps['response:unit:original'] = { input_hash: hash, value: { input_hash: hash, initial_started: { input_hash: hash } } }
      history.save(state)
      await new Promise((_, fail) => { rejectUnknown = fail })
      return { signature: scope.signature, scene_ids: scope.sceneIds, profiles: [], status: 'complete' }
    })
    controller.abort(); rejectUnknown(controller.signal.reason)
    await pending.catch(() => undefined)
    const caps = canvasRuns.canvasPreparationRuns(scope).snapshot()?.preparation
    const unknownRoot = correlation.beginBusinessOperation({ id: `canvas:${caps?.run_id}`, projectId: unknownProject, domain: 'canvas' })
    correlation.recordOperationOutcome(unknownRoot?.id, { terminalState: 'running', termination: 'unknown' })
    const unknownView = correlation.reconcileOperationCorrelation(unknownRoot?.id)
    const unknownStored = one('SELECT terminal_state FROM operation_correlations WHERE id=?', unknownRoot?.id)
    const unknownMeta = correlation.operationCorrelationMetadataForTrace(unknownRoot?.id)
    db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', unknownRoot?.id)
    const unknownRestart = correlation.reconcileOperationCorrelation(unknownRoot?.id)
    record('unknown-delivery', { runState: 'unknown', terminal: 'unknown', businessSuccess: false, unknown: 'unknown_delivery', stored: 'unknown', export: 'unknown', restart: 'unknown' },
    { ok: caps?.state === 'unknown' && unknownView?.terminal?.state === 'unknown' && unknownView?.terminal?.business_success === false
        && (unknownView?.unknown_facts || []).includes('unknown_delivery') && unknownStored?.terminal_state === 'unknown'
        && unknownMeta?.terminal_state === 'unknown' && unknownRestart?.terminal?.state === 'unknown',
      runState: caps?.state, terminal: unknownView?.terminal?.state, businessSuccess: unknownView?.terminal?.business_success,
      unknown: unknownView?.unknown_facts, stored: unknownStored?.terminal_state, export: unknownMeta?.terminal_state,
      restart: unknownRestart?.terminal?.state })

    // 2. A recovery child round resolves its own business identity (the durable
    //    storyboard checkpoint is keyed by the root request id), persists that
    //    terminal before restart, and a later uncertain round cannot borrow the
    //    parent's older success.
    const childProject = traceProject(), tag = randomUUID().slice(0, 8), stamp = new Date().toISOString()
    db.prepare('INSERT INTO script_step_checkpoints (project_id,namespace,cache_key,payload,updated_at) VALUES (?,?,?,?,?)')
      .run(childProject, `storyboard-planning-task:child-${tag}`, 'key', JSON.stringify({ snapshot: { id: `child-${tag}`, project_id: childProject, status: 'succeeded' } }), stamp)
    const childRoot = correlation.beginBusinessOperation({ id: `storyboard:child-${tag}`, projectId: childProject, domain: 'storyboard' })
    const childRound = correlation.beginOperationRound(childRoot.id, { domain: 'storyboard', roundKind: 'recovery', projectId: childProject })
    correlation.recordOperationOutcome(childRound.id, { terminalState: 'running', termination: 'unknown' })
    const childView = correlation.reconcileOperationCorrelation(childRound.id)
    const childStored = one('SELECT terminal_state, parent_id FROM operation_correlations WHERE id=?', childRound.id)
    const childMeta = correlation.operationCorrelationMetadataForTrace(childRound.id)
    db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', childRound.id)
    const childRestart = correlation.reconcileOperationCorrelation(childRound.id)
    correlation.recordOperationOutcome(childRoot.id, { terminalState: 'succeeded', observedAt: 10 })
    const uncertainRound = correlation.beginOperationRound(childRoot.id, { domain: 'storyboard', roundKind: 'recovery', projectId: childProject })
    correlation.recordOperationOutcome(uncertainRound.id, { terminalState: 'unknown', termination: 'unknown', observedAt: 20 })
    const uncertain = correlation.reconcileOperationCorrelation(uncertainRound.id)
    const rootAfter = correlation.reconcileOperationCorrelation(childRoot.id)
    record('recovery-child-terminal', { child: 'succeeded', parentLink: true, stored: 'succeeded', export: 'succeeded', restart: 'succeeded', laterRound: 'unknown', parent: 'succeeded' },
    { ok: childView?.terminal?.state === 'succeeded' && childView?.parent_id === childRoot.id
        && childStored?.terminal_state === 'succeeded' && childStored?.parent_id === childRoot.id
        && childStored?.parent_id !== childRound.id && childMeta?.terminal_state === 'succeeded'
        && childRestart?.terminal?.state === 'succeeded' && uncertain?.terminal?.state === 'unknown'
        && rootAfter?.terminal?.state === 'succeeded',
      child: childView?.terminal?.state, parentLink: childView?.parent_id === childRoot.id, stored: childStored?.terminal_state,
      export: childMeta?.terminal_state, restart: childRestart?.terminal?.state, laterRound: uncertain?.terminal?.state,
      parent: rootAfter?.terminal?.state })

    // 3. Commit 409 after a prepared run succeeded must stay on the isolated
    //    action receipt and never downgrade the parent outcome.
    const commitApp = Fastify(); correlation.registerOperationCorrelation(commitApp)
    commitApp.post('/api/projects/:id/script/canvas/commit', async (request, reply) => {
      const fail = request.body?.fail
      if (fail === '409') return reply.code(409).send({ code: 'canvas_preparation_adoption_blocked' })
      if (fail === '422') return reply.code(422).send({ code: 'validation_failed' })
      if (fail === '500') return reply.code(500).send({ code: 'storage_failed' })
      return { shots: [{ id: 'shot-commit' }], visual_profiles: [] }
    })
    const commitProject = traceProject(), commitSignature = 'a'.repeat(64), commitRunId = `commit-run-${randomUUID().slice(0, 8)}`
    const preparedOp = correlation.beginBusinessOperation({ id: `canvas:${commitRunId}`, projectId: commitProject, domain: 'canvas' })
    correlation.recordOperationOutcome(preparedOp.id, { terminalState: 'succeeded' })
    const action = () => correlation.listOperationCorrelations(commitProject)
      .filter(item => item.parent_id === preparedOp.id && item.id.includes(':canvas-commit:'))[0]
    try {
      await commitApp.inject({ method: 'POST', url: `/api/projects/${commitProject}/script/canvas/commit`, payload: { run_id: commitRunId, signature: commitSignature, fail: '409' } })
      const blocked = action(), parentBlocked = correlation.reconcileOperationCorrelation(preparedOp.id)
      await commitApp.inject({ method: 'POST', url: `/api/projects/${commitProject}/script/canvas/commit`, payload: { run_id: commitRunId, signature: commitSignature } })
      const confirmed = action()
      await commitApp.inject({ method: 'POST', url: `/api/projects/${commitProject}/script/canvas/commit`, payload: { run_id: commitRunId, signature: commitSignature, fail: '409' } })
      const afterRepeat = action(), parentAfter = correlation.reconcileOperationCorrelation(preparedOp.id)
      record('parent-success-commit-409', { blocked: 'unknown', blockedFact: 'canvas_preparation_adoption_blocked', parentBefore: 'succeeded', confirmed: 'succeeded', confirmedWrite: 'saved', repeat: 'succeeded', parentAfter: 'succeeded' },
      { ok: blocked?.terminal?.state === 'unknown' && (blocked?.unknown_facts || []).includes('canvas_preparation_adoption_blocked')
          && parentBlocked?.terminal?.state === 'succeeded' && confirmed?.terminal?.state === 'succeeded'
          && confirmed?.confirmation === 'confirmed' && confirmed?.persistence === 'saved'
          && afterRepeat?.terminal?.state === 'succeeded' && parentAfter?.terminal?.state === 'succeeded',
        blocked: blocked?.terminal?.state, blockedFact: (blocked?.unknown_facts || []).includes('canvas_preparation_adoption_blocked'),
        parentBefore: parentBlocked?.terminal?.state, confirmed: confirmed?.terminal?.state, confirmedWrite: confirmed?.persistence,
        repeat: afterRepeat?.terminal?.state, parentAfter: parentAfter?.terminal?.state })
    } finally { await commitApp.close() }

    // 4. Cancel controls: a confirmed cancel is cancelled and not successful;
    //    an unconfirmed cancel stays unknown.
    const cancelApp = Fastify(); correlation.registerOperationCorrelation(cancelApp)
    cancelApp.post('/api/projects/:id/script/storyboard/tasks/cancel-request', async request => ({ cancelled: request.body?.sure === true }))
    const cancelProject = traceProject()
    try {
      await cancelApp.inject({ method: 'POST', url: `/api/projects/${cancelProject}/script/storyboard/tasks/cancel-request`, headers: { 'x-ai-operation-id': 'cancel-confirmed-op' }, payload: { sure: true } })
      await cancelApp.inject({ method: 'POST', url: `/api/projects/${cancelProject}/script/storyboard/tasks/cancel-request`, headers: { 'x-ai-operation-id': 'cancel-unconfirmed-op' }, payload: {} })
      const confirmedCancel = correlation.reconcileOperationCorrelation('cancel-confirmed-op')
      const unconfirmedCancel = correlation.reconcileOperationCorrelation('cancel-unconfirmed-op')
      record('cancel-control', { confirmed: 'cancelled', confirmedFact: 'cancel_confirmed', success: false, unconfirmed: 'unknown', unconfirmedFact: 'cancel_unconfirmed' },
      { ok: confirmedCancel?.terminal?.state === 'cancelled' && confirmedCancel?.terminal?.business_success === false
          && (confirmedCancel?.unknown_facts || []).includes('cancel_confirmed')
          && unconfirmedCancel?.terminal?.state === 'unknown' && (unconfirmedCancel?.unknown_facts || []).includes('cancel_unconfirmed'),
        confirmed: confirmedCancel?.terminal?.state, confirmedFact: (confirmedCancel?.unknown_facts || []).includes('cancel_confirmed'),
        success: confirmedCancel?.terminal?.business_success, unconfirmed: unconfirmedCancel?.terminal?.state,
        unconfirmedFact: (unconfirmedCancel?.unknown_facts || []).includes('cancel_unconfirmed') })
    } finally { await cancelApp.close() }

    // 5. Plan -> commit linkage uses exact stable keys: a different commit
    //    request id links to the planned task, a mismatched signature does not.
    const linkApp = Fastify(); correlation.registerOperationCorrelation(linkApp)
    const planId = `storyboard-plan-${randomUUID().slice(0, 8)}`, linkProject = traceProject()
    const linkSignature = 'a'.repeat(64), otherSignature = 'b'.repeat(64)
    linkApp.post('/api/projects/:id/script/storyboard/tasks', async () => ({ id: planId, status: 'succeeded', result: { signature: linkSignature } }))
    linkApp.post('/api/projects/:id/script/storyboard/commit', async () => ({ shots: [{ id: 'shot-linked' }], design_id: 'design-linked' }))
    linkApp.post('/api/projects/:id/script/storyboard/canvas', async () => ({ shots: [{ id: 'shot-linked' }], design_id: 'design-linked' }))
    const commitRequestId = `commit-${randomUUID().slice(0, 8)}`, otherCommitId = `other-${randomUUID().slice(0, 8)}`
    try {
      await linkApp.inject({ method: 'POST', url: `/api/projects/${linkProject}/script/storyboard/tasks`, payload: { request_id: planId } })
      await linkApp.inject({ method: 'POST', url: `/api/projects/${linkProject}/script/storyboard/commit`, payload: { request_id: commitRequestId, signature: linkSignature } })
      await linkApp.inject({ method: 'POST', url: `/api/projects/${linkProject}/script/storyboard/canvas`, payload: { design_id: 'design-linked', shot_ids: ['shot-linked'] } })
      const commitView = correlation.reconcileOperationCorrelation(`storyboard:${commitRequestId}`)
      const planLink = (commitView?.links || []).find(link => link.kind === 'storyboard_commit_plan')
      const canvasRows = correlation.listOperationCorrelations(linkProject)
        .filter(item => item.domain === 'storyboard' && item.id !== `storyboard:${planId}` && item.id !== `storyboard:${commitRequestId}`)
      const handoff = canvasRows.find(item => (item.links || []).some(link => link.kind === 'canvas_handoff_commit'))
      const handoffLink = (handoff?.links || []).find(link => link.kind === 'canvas_handoff_commit')
      await linkApp.inject({ method: 'POST', url: `/api/projects/${linkProject}/script/storyboard/commit`, payload: { request_id: otherCommitId, signature: otherSignature } })
      const otherView = correlation.reconcileOperationCorrelation(`storyboard:${otherCommitId}`)
      record('plan-commit-link', { planLink: true, handoffLink: true, mismatchedSignatureUnlinked: true },
      { ok: !!planLink && planLink.to_id === `storyboard:${planId}` && !!handoff && handoffLink?.to_id === `storyboard:${commitRequestId}`
          && !(otherView?.links || []).some(link => link.kind === 'storyboard_commit_plan'),
        planLink: planLink?.to_id, handoffLink: handoffLink?.to_id,
        mismatchedSignatureUnlinked: !(otherView?.links || []).some(link => link.kind === 'storyboard_commit_plan') })
    } finally { await linkApp.close() }

    // 6. Control/candidate routes must not claim a model dispatch or a canvas
    //    node write. They record candidate_proposal / proposal_not_written only.
    const candidateApp = Fastify(); correlation.registerOperationCorrelation(candidateApp)
    const candidateProject = traceProject()
    candidateApp.post('/api/projects/:id/visual-profiles/analyze', async () => ({ status: 'complete', profiles: [] }))
    candidateApp.post('/api/projects/:id/canvases/:canvasId/node-proposals', async () => ({ id: 'proposal-1', created_node_id: 'node-1', prompt: '候选', changes: [] }))
    try {
      await candidateApp.inject({ method: 'POST', url: `/api/projects/${candidateProject}/visual-profiles/analyze`, headers: { 'x-ai-operation-id': 'visual-analyze-op' }, payload: { model_id: 'model', scene_ids: ['scene'] } })
      await candidateApp.inject({ method: 'POST', url: `/api/projects/${candidateProject}/canvases/canvas/node-proposals`, headers: { 'x-ai-operation-id': 'node-proposal-op' }, payload: { text_model_id: 'model' } })
      const analysisView = correlation.reconcileOperationCorrelation('visual-analyze-op')
      const proposalView = correlation.reconcileOperationCorrelation('node-proposal-op')
      const nodeCount = one('SELECT COUNT(*) AS total FROM canvas_nodes WHERE project_id=?', candidateProject)?.total || 0
      const candidateFacts = proposalView?.unknown_facts || []
      record('candidate-not-dispatch', { analysis: 'succeeded', analysisDispatch: 0, candidate: true, notWritten: true, confirmation: 'not_requested', persistence: 'not_requested', nodeWrites: 0 },
      { ok: analysisView?.terminal?.state === 'succeeded' && analysisView?.model?.dispatch_count === 0
          && analysisView?.confirmation === 'not_requested' && analysisView?.persistence === 'not_requested'
          && proposalView?.terminal?.state === 'succeeded' && candidateFacts.includes('candidate_proposal')
          && candidateFacts.includes('proposal_not_written') && proposalView?.confirmation === 'not_requested'
          && proposalView?.persistence === 'not_requested' && proposalView?.model?.dispatch_count === 0 && nodeCount === 0,
        analysis: analysisView?.terminal?.state, analysisDispatch: analysisView?.model?.dispatch_count,
        candidate: candidateFacts.includes('candidate_proposal'), notWritten: candidateFacts.includes('proposal_not_written'),
        confirmation: proposalView?.confirmation, persistence: proposalView?.persistence,
        proposalDispatch: proposalView?.model?.dispatch_count, nodeWrites: nodeCount })
    } finally { await candidateApp.close() }

    // 7. Source delivery enums: not_sent counts as neither dispatch nor
    //    settlement; rejected is classified by the delivery fact; a failed
    //    attempt with no delivery evidence only raises an evidence gap.
    const deliveryProject = traceProject(), deliveryRun = `source-delivery-${randomUUID().slice(0, 8)}`, deliveryStamp = new Date().toISOString()
    let deliveryView, deliveryError
    try {
      db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(`revision-${deliveryRun}`, deliveryProject, '{}', '正文', 'd'.repeat(64), 'v1', '{}', '{}', deliveryStamp)
      db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,'failed','{}',?,?)`).run(deliveryRun, deliveryProject, `revision-${deliveryRun}`, '{}', 'cfg', 'v1', 'p', 's', 'v', deliveryStamp, deliveryStamp)
      db.prepare(`INSERT INTO analysis_tasks (id,run_id,task_key,kind,input,input_hash,dependencies,budget,priority,status,trace_context,created_at,updated_at)
        VALUES (?,?,?,'source',?,'hash','[]','{}',0,'failed','{}',?,?)`).run(`task-${deliveryRun}`, deliveryRun, 'story:delivery', '{}', deliveryStamp, deliveryStamp)
      const rows = [['not-sent', 'failed', 'not_sent'], ['rejected', 'failed', 'rejected'], ['accepted', 'failed', 'accepted'],
        ['completed', 'completed', null], ['failed-no-evidence', 'failed', null], ['dispatched', 'dispatched', null], ['settled', 'settled', null]]
      rows.forEach(([name, status, delivery], index) => db.prepare(`INSERT INTO model_attempts (id,task_id,attempt_no,normalized_input,normalized_input_hash,model_id,contract_version,status,delivery,trace_context,created_at,updated_at)
        VALUES (?,?,?,?,?,'model','contract-v1',?,?,'{}',?,?)`).run(`delivery-${deliveryRun}-${name}`, `task-${deliveryRun}`, index + 1, '{}', `hash-${name}`, status, delivery, deliveryStamp, deliveryStamp))
      const deliveryRoot = correlation.beginBusinessOperation({ id: `source-delivery-root-${deliveryRun}`, projectId: deliveryProject, domain: 'source' })
      correlation.linkOperationAlias(deliveryRoot.id, `source:${deliveryRun}`)
      correlation.recordOperationOutcome(deliveryRoot.id, { terminalState: 'running', termination: 'unknown' })
      deliveryView = correlation.reconcileOperationCorrelation(deliveryRoot.id)
    } catch (error) { deliveryError = error instanceof Error ? error.message : String(error) }
    const deliveryFacts = deliveryView?.unknown_facts || []
    record('source-delivery-classification', { attempts: 7, dispatch: 5, settlement: 3, unknownDispatch: 1, modelSuccess: 1, rejectedFact: 'provider_rejected', gapFact: 'dispatch_evidence_missing' },
    { ok: !deliveryError && deliveryView?.model?.attempt_count === 7 && deliveryView?.model?.dispatch_count === 5
        && deliveryView?.model?.settlement_count === 3 && deliveryView?.model?.unknown_dispatch_count === 1
        && deliveryView?.model?.model_success_count === 1 && deliveryFacts.includes('provider_rejected')
        && deliveryFacts.includes('dispatch_evidence_missing'),
      error: deliveryError, attempts: deliveryView?.model?.attempt_count, dispatch: deliveryView?.model?.dispatch_count,
      settlement: deliveryView?.model?.settlement_count, unknownDispatch: deliveryView?.model?.unknown_dispatch_count,
      modelSuccess: deliveryView?.model?.model_success_count, rejectedFact: deliveryFacts.includes('provider_rejected'),
      gapFact: deliveryFacts.includes('dispatch_evidence_missing') })

    // 8. A stop is its own operation_stop stage, records local_stop_requested,
    //    and does not rewrite the parent success.
    const stopApp = Fastify(); correlation.registerOperationCorrelation(stopApp)
    stopApp.post('/api/ai-operations/:operationId/stop', async () => ({ stopped: true, remote_cancelled: false }))
    const stopProject = traceProject(), stopOperation = `stop-operation-${randomUUID().slice(0, 8)}`, stopStamp = new Date().toISOString()
    db.prepare(`INSERT INTO ai_operations (id,project_id,route,fingerprint,state,owner,lease_until,created_at,updated_at)
      VALUES (?,?,?,'hash','running','owner',0,?,?)`).run(stopOperation, stopProject, `/api/projects/${stopProject}/generate`, stopStamp, stopStamp)
    const stopRoot = correlation.beginBusinessOperation({ id: stopOperation, projectId: stopProject, domain: 'other' })
    correlation.recordOperationOutcome(stopRoot.id, { terminalState: 'succeeded' })
    try {
      const stopped = await stopApp.inject({ method: 'POST', url: `/api/ai-operations/${stopOperation}/stop`, payload: {} })
      const stopRound = correlation.listOperationCorrelations(stopProject).find(item => item.parent_id === stopRoot.id)
      const stopParent = correlation.reconcileOperationCorrelation(stopRoot.id)
      record('stop-operation-stage', { status: 200, stage: 'operation_stop', fact: 'local_stop_requested', parent: 'succeeded' },
      { ok: stopped.statusCode === 200 && stopRound?.stage === 'operation_stop'
          && (stopRound?.unknown_facts || []).includes('local_stop_requested') && stopParent?.terminal?.state === 'succeeded',
        status: stopped.statusCode, stage: stopRound?.stage,
        fact: (stopRound?.unknown_facts || []).includes('local_stop_requested'), parent: stopParent?.terminal?.state })
    } finally { await stopApp.close() }
  }

  console.log(JSON.stringify({ mode: strict ? 'strict' : 'report', supported: true, checks }, null, 2))
  if (strict && (!checks.length || checks.some(check => check.verdict === 'fail'))) process.exitCode = 1
  else process.exitCode = 0
} finally {
  await app.close()
  db.close()
  await rm(dataDir, { recursive: true, force: true })
}
