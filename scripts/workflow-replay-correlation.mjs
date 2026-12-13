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
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readExpectedInventory, inventoryDiff, unknownViolations, unknownPolicyOk, forbiddenFacts, businessCodeMatches, countMatches } from './workflow-replay-assertions.mjs'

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
// Independent fixed inventory. Strict compares this list with the actual
// records; it is never derived from what happened to run.
const expectedChecks = readExpectedInventory().correlation
const record = (id, expected, actual) => checks.push({ id, expected, actual, verdict: actual.ok ? 'pass' : 'fail' })
const sameOperation = (left, right) => typeof left === 'string' && left.length > 0 && left === right
const successUnknownPolicy = {
  allowed: new Set(['structure_valid', 'storyboard_snapshot_unknown', 'contract_version_unknown', 'validation_version_unknown',
    'environment_unknown', 'build_version_unknown', 'zero_dispatch_success', 'trace_correlation_unknown',
    'source_fingerprint_unknown', 'input_fingerprint_unknown']),
  required: ['storyboard_snapshot_unknown', 'contract_version_unknown', 'validation_version_unknown', 'environment_unknown', 'build_version_unknown'],
}
// 7d5492c moves rejection reasons to the view's history_facts (persisted in the
// historical_facts column). Current unknown_facts must not carry them.
const rejectionFacts = ['request_rejected', 'ai_source_conflict', 'write_not_committed', 'cancel_confirmed', 'cancel_unconfirmed',
  'unknown_delivery', 'provider_rejected', 'canvas_preparation_adoption_blocked', 'commit_rejected', 'ai_output_contract']
const rejectionHistoryPolicy = {
  allowed: new Set([...rejectionFacts, 'late_terminal_ignored']),
  required: ['request_rejected', 'ai_source_conflict', 'write_not_committed'],
}
const forbiddenCurrent = new Set(rejectionFacts)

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
    persistence: resolved.persistence_state, model_dispatch: resolved.model_dispatch_count, unknown: resolved.unknown_facts,
    historical: resolved.historical_facts } : null,
    reconciled: resolved ? correlation.reconcileOperationCorrelation(resolved.id) : null }
}
const receipt = value => value.reconciled ? { state: value.reconciled.terminal.state, termination: value.reconciled.terminal.termination,
  confirmation: value.reconciled.confirmation, persistence: value.reconciled.persistence, model_dispatch: value.reconciled.model.dispatch_count,
  unknown: value.reconciled.unknown_facts, history: value.reconciled.history_facts } : null
const hasTable = name => !!one("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?", name)
const tableCount = (name, sql, ...params) => hasTable(name) ? one(sql, ...params).total : 0
const withProviderCounter = async work => {
  const original = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls += 1; throw new Error('unexpected provider fetch') }
  try { return { result: await work(), calls } } finally { globalThis.fetch = original }
}
const writeSnapshot = projectId => ({
  plans: tableCount('shot_plan_requests', 'SELECT COUNT(*) AS total FROM shot_plan_requests WHERE project_id=?', projectId),
  shots: tableCount('shots', 'SELECT COUNT(*) AS total FROM shots WHERE project_id=?', projectId),
  acceptances: tableCount('storyboard_plan_acceptances', 'SELECT COUNT(*) AS total FROM storyboard_plan_acceptances WHERE project_id=?', projectId),
})

try {
  const success = await setup()
  const successOp = `page-commit-success-${randomUUID()}`
  const successResponse = await ok('POST', `/api/projects/${success.project.id}/script/storyboard/commit`, success.body, { 'x-ai-operation-id': successOp })
  const successView = view(successOp)
  const successUnknown = unknownViolations(successView.reconciled?.unknown_facts, successUnknownPolicy)
  const successForbidden = forbiddenFacts(successView.reconciled?.unknown_facts, forbiddenCurrent)
  const successHistoryForbidden = forbiddenFacts(successView.reconciled?.history_facts, forbiddenCurrent)
  record('success-receipt', { terminal: 'succeeded', termination: 'completed', confirmation: 'confirmed', persistence: 'saved', modelDispatch: 0, unknownPolicy: 'success', currentForbidden: [] },
  { ok: successView.reconciled?.terminal?.state === 'succeeded' && successView.reconciled?.terminal?.termination === 'completed'
      && successView.reconciled?.confirmation === 'confirmed' && successView.reconciled?.persistence === 'saved'
      && successView.reconciled?.model?.dispatch_count === 0 && sameOperation(successView.resolved?.operation_id, successOp)
      && successUnknown.unexpected.length === 0 && successUnknown.missing.length === 0
      && successForbidden.length === 0 && successHistoryForbidden.length === 0,
    ...receipt(successView), operation_id: successView.resolved?.operation_id, expectedOperationId: successOp,
    unknownPolicy: successUnknown, currentForbidden: successForbidden, historyForbidden: successHistoryForbidden,
    responseShots: successResponse.shots?.length })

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
  const retryBefore = writeSnapshot(retryProject.project.id)
  let retryAfterFirst
  const retryRun = await withProviderCounter(async () => {
    const first = await inject('POST', `/api/projects/${retryProject.project.id}/script/storyboard/commit`, retryProject.body, { 'x-ai-operation-id': retryOp })
    const firstView = view(retryOp)
    retryAfterFirst = writeSnapshot(retryProject.project.id)
    const second = await inject('POST', `/api/projects/${retryProject.project.id}/script/storyboard/commit`, retryProject.body, { 'x-ai-operation-id': retryOp })
    const secondView = view(retryOp)
    return { first, firstView, second, secondView }
  })
  const retryResponse = retryRun.result.first, retryView = retryRun.result.firstView
  const retryResponse2 = retryRun.result.second, retryView2 = retryRun.result.secondView
  const retryProviderCalls = retryRun.calls
  const retryAfterSecond = writeSnapshot(retryProject.project.id)
  record('same-operation-retry', { first: 200, second: 200, replayed: true, sameCorrelation: true, noDuplicate: true, providerCalls: 0 },
  { first: retryResponse.statusCode, second: retryResponse2.statusCode, replayed: retryResponse2.statusCode === 200 ? retryResponse2.json().replayed : null,
    sameCorrelation: retryView.resolved?.id === retryView2.resolved?.id, sameOperation: retryView.resolved?.operation_id === retryView2.resolved?.operation_id,
    writeBefore: retryBefore, writeAfterFirst: retryAfterFirst, writeAfterSecond: retryAfterSecond, providerCalls: retryProviderCalls,
    terminal: retryView2.reconciled?.terminal?.state, confirmation: retryView2.reconciled?.confirmation, persistence: retryView2.reconciled?.persistence,
    ok: retryResponse.statusCode === 200 && retryResponse2.statusCode === 200 && retryResponse2.json().replayed === true
      && sameOperation(retryView.resolved?.id, retryView2.resolved?.id)
      && sameOperation(retryView.resolved?.operation_id, retryOp) && sameOperation(retryView2.resolved?.operation_id, retryOp)
      && countMatches(retryProviderCalls, 0)
      && JSON.stringify(retryBefore) === JSON.stringify({ plans: 0, shots: 0, acceptances: 0 })
      && countMatches(retryAfterFirst?.plans, 1) && countMatches(retryAfterFirst?.shots, 2) && countMatches(retryAfterFirst?.acceptances, 1)
      && JSON.stringify(retryAfterFirst) === JSON.stringify(retryAfterSecond) })

  const failed = await setup()
  const failedOp = `page-commit-fail-${randomUUID()}`
  const failedBefore = writeSnapshot(failed.project.id)
  const failedRun = await withProviderCounter(() => inject('POST', `/api/projects/${failed.project.id}/script/storyboard/commit`, { ...failed.body, signature: 'f'.repeat(64) }, { 'x-ai-operation-id': failedOp }))
  const failedResponse = failedRun.result
  const failedProviderCalls = failedRun.calls
  const failedAfter = writeSnapshot(failed.project.id)
  const failedBody = failedResponse.statusCode === 409 ? failedResponse.json() : null
  const failedView = view(failedOp)
  const failedHistory = unknownViolations(failedView.reconciled?.history_facts, rejectionHistoryPolicy)
  const failedCurrentForbidden = forbiddenFacts(failedView.reconciled?.unknown_facts, forbiddenCurrent)
  const failedBusinessCode = businessCodeMatches({ statusCode: failedResponse.statusCode, code: failedBody?.code },
    { statusCode: 409, code: 'ai_source_conflict' })
  const failedShots = failedAfter.shots
  const failedPlans = failedAfter.plans
  const failedAcceptances = failedAfter.acceptances
  // A first known rejection has no dispatched work and no write: persisted terminal
  // must be failed/failed, and a real restart in the same DB must keep it failed.
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', failedView.resolved?.id)
  const failedRestart = view(failedOp)
  const failedRestartHistory = unknownViolations(failedRestart.reconciled?.history_facts, rejectionHistoryPolicy)
  const failedRestartCurrentForbidden = forbiddenFacts(failedRestart.reconciled?.unknown_facts, forbiddenCurrent)
  // Real same-DB restart in a separate process: read the persisted record again.
  const childPath = fileURLToPath(new URL('./workflow-replay-correlation-restart-child.mjs', import.meta.url))
  const child = spawnSync(process.execPath, ['--import', 'tsx', childPath, failedOp], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, VIDEO_STUDIO_DATA_DIR: process.env.VIDEO_STUDIO_DATA_DIR || dataDir },
    encoding: 'utf8',
  })
  let realRestart
  try { realRestart = JSON.parse(String(child.stdout || '').trim().split('\n').at(-1) || '') } catch { realRestart = undefined }
  const realRestartHistory = unknownViolations(realRestart?.history, rejectionHistoryPolicy)
  const realRestartCurrentForbidden = forbiddenFacts(realRestart?.unknown, forbiddenCurrent)
  record('failed-receipt', { status: 409, code: 'ai_source_conflict', terminal: 'failed', termination: 'failed', confirmation: 'unknown', persistence: 'unknown',
    rejectedHistory: ['request_rejected', 'ai_source_conflict', 'write_not_committed'], currentForbidden: [], dispatch: 0, officialWrites: 0, sameAlias: true, restart: 'failed' },
  { status: failedResponse.statusCode, bodyCode: failedBody?.code, ...receipt(failedView), alias: failedView.resolved?.operation_id,
    sameAlias: sameOperation(failedView.resolved?.operation_id, failedOp), historyPolicy: failedHistory,
    currentForbidden: failedCurrentForbidden, businessCode: failedBusinessCode,
    shots: failedShots, planRequests: failedPlans, acceptances: failedAcceptances,
    providerCalls: failedProviderCalls, writeBefore: failedBefore, writeAfter: failedAfter,
    restart: failedRestart.reconciled?.terminal?.state, restartTermination: failedRestart.reconciled?.terminal?.termination,
    restartHistory: failedRestartHistory, restartCurrentForbidden: failedRestartCurrentForbidden,
    realRestart, realRestartStatus: child.status, realRestartError: child.status === 0 ? undefined : String(child.stderr || '').slice(0, 400),
    realRestartHistory, realRestartCurrentForbidden,
    ok: failedResponse.statusCode === 409 && failedBody?.code === 'ai_source_conflict'
      && sameOperation(failedView.resolved?.operation_id, failedOp)
      && failedView.reconciled?.terminal?.state === 'failed' && failedView.reconciled?.terminal?.termination === 'failed'
      && failedView.reconciled?.terminal?.business_success === false
      && failedView.reconciled?.confirmation === 'unknown' && failedView.reconciled?.persistence === 'unknown'
      && failedView.reconciled?.model?.dispatch_count === 0
      && failedHistory.unexpected.length === 0 && failedHistory.missing.length === 0
      && failedCurrentForbidden.length === 0
      && countMatches(failedProviderCalls, 0)
      && JSON.stringify(failedBefore) === JSON.stringify(failedAfter)
      && countMatches(failedShots, 0) && countMatches(failedPlans, 0) && countMatches(failedAcceptances, 0)
      && failedRestart.reconciled?.terminal?.state === 'failed' && failedRestart.reconciled?.terminal?.termination === 'failed'
      && failedRestartHistory.unexpected.length === 0 && failedRestartHistory.missing.length === 0
      && failedRestartCurrentForbidden.length === 0
      && child.status === 0 && realRestart?.terminal === 'failed' && realRestart?.termination === 'failed'
      && realRestartHistory.unexpected.length === 0 && realRestartHistory.missing.length === 0
      && realRestartCurrentForbidden.length === 0 })

  const rejectThenSuccess = await setup()
  const rejectThenSuccessOp = `page-reject-success-${randomUUID()}`
  const rejectThenSuccessBefore = writeSnapshot(rejectThenSuccess.project.id)
  const rejectThenSuccessRun = await withProviderCounter(async () => {
    const reject = await inject('POST', `/api/projects/${rejectThenSuccess.project.id}/script/storyboard/commit`,
      { ...rejectThenSuccess.body, signature: 'f'.repeat(64) }, { 'x-ai-operation-id': rejectThenSuccessOp })
    const rejectView = view(rejectThenSuccessOp)
    const success = await inject('POST', `/api/projects/${rejectThenSuccess.project.id}/script/storyboard/commit`,
      rejectThenSuccess.body, { 'x-ai-operation-id': rejectThenSuccessOp })
    const successView = view(rejectThenSuccessOp)
    return { reject, rejectView, success, successView }
  })
  const rejectResponse = rejectThenSuccessRun.result.reject, rejectView = rejectThenSuccessRun.result.rejectView
  const successAfterReject = rejectThenSuccessRun.result.success, successAfterRejectView = rejectThenSuccessRun.result.successView
  const rejectThenSuccessProviderCalls = rejectThenSuccessRun.calls
  const rejectThenSuccessAfter = writeSnapshot(rejectThenSuccess.project.id)
  const successHistory = unknownViolations(successAfterRejectView.reconciled?.history_facts, rejectionHistoryPolicy)
  const successCurrentForbidden = forbiddenFacts(successAfterRejectView.reconciled?.unknown_facts, forbiddenCurrent)
  record('same-operation-reject-then-success', { reject: 409, success: 200, terminal: 'succeeded', confirmation: 'confirmed', persistence: 'saved',
    history: ['request_rejected', 'ai_source_conflict', 'write_not_committed'], currentForbidden: [], requests: 1, shots: 2, providerCalls: 0 },
  { rejectStatus: rejectResponse.statusCode, rejectTerminal: rejectView.reconciled?.terminal?.state,
    successStatus: successAfterReject.statusCode, ...receipt(successAfterRejectView),
    historyPolicy: successHistory, currentForbidden: successCurrentForbidden,
    providerCalls: rejectThenSuccessProviderCalls, writeBefore: rejectThenSuccessBefore, writeAfter: rejectThenSuccessAfter,
    ok: rejectResponse.statusCode === 409 && successAfterReject.statusCode === 200
      && successAfterRejectView.reconciled?.terminal?.state === 'succeeded'
      && successAfterRejectView.reconciled?.confirmation === 'confirmed' && successAfterRejectView.reconciled?.persistence === 'saved'
      && successHistory.unexpected.length === 0 && successHistory.missing.length === 0
      && successCurrentForbidden.length === 0 && countMatches(rejectThenSuccessProviderCalls, 0)
      && JSON.stringify(rejectThenSuccessBefore) === JSON.stringify({ plans: 0, shots: 0, acceptances: 0 })
      && countMatches(rejectThenSuccessAfter.plans, 1) && countMatches(rejectThenSuccessAfter.shots, 2) })

  const late = await setup()
  const lateOp = `page-late-conflict-${randomUUID()}`
  let lateAfterSuccess
  const lateRun = await withProviderCounter(async () => {
    const success = await inject('POST', `/api/projects/${late.project.id}/script/storyboard/commit`, late.body, { 'x-ai-operation-id': lateOp })
    lateAfterSuccess = writeSnapshot(late.project.id)
    const conflict = await inject('POST', `/api/projects/${late.project.id}/script/storyboard/commit`,
      { ...late.body, signature: 'f'.repeat(64) }, { 'x-ai-operation-id': lateOp })
    return { success, conflict }
  })
  const lateSuccess = lateRun.result.success, lateConflict = lateRun.result.conflict
  const lateProviderCalls = lateRun.calls
  const lateAfterConflict = writeSnapshot(late.project.id)
  const lateBody = lateConflict.statusCode === 409 ? lateConflict.json() : null
  const lateView2 = view(lateOp)
  const lateHistory = unknownViolations(lateView2.reconciled?.history_facts, rejectionHistoryPolicy)
  const lateCurrentForbidden = forbiddenFacts(lateView2.reconciled?.unknown_facts, forbiddenCurrent)
  record('late-conflict-after-success', { success: 200, lateConflict: 409, lateCode: 'ai_source_conflict', terminal: 'succeeded', confirmation: 'confirmed', persistence: 'saved',
    history: ['request_rejected', 'ai_source_conflict', 'write_not_committed'], currentForbidden: [], requests: 1, shots: 2, providerCalls: 0 },
  { successStatus: lateSuccess.statusCode, lateStatus: lateConflict.statusCode, lateCode: lateBody?.code, ...receipt(lateView2),
    historyPolicy: lateHistory, currentForbidden: lateCurrentForbidden,
    providerCalls: lateProviderCalls, writeAfterSuccess: lateAfterSuccess, writeAfterConflict: lateAfterConflict,
    ok: lateSuccess.statusCode === 200 && lateConflict.statusCode === 409 && lateBody?.code === 'ai_source_conflict'
      && lateView2.reconciled?.terminal?.state === 'succeeded'
      && lateView2.reconciled?.confirmation === 'confirmed' && lateView2.reconciled?.persistence === 'saved'
      && lateHistory.missing.length === 0 && lateHistory.unexpected.length === 0
      && lateCurrentForbidden.length === 0 && countMatches(lateProviderCalls, 0)
      && countMatches(lateAfterSuccess?.plans, 1) && countMatches(lateAfterSuccess?.shots, 2)
      && JSON.stringify(lateAfterSuccess) === JSON.stringify(lateAfterConflict) })

  const inventoryMissing = inventoryDiff(expectedChecks, expectedChecks.filter(id => id !== 'unknown-delivery'))
  const inventoryDuplicate = inventoryDiff(expectedChecks, [...expectedChecks, 'unknown-delivery'])
  const inventoryExpectedDuplicate = inventoryDiff([...expectedChecks, expectedChecks[0]], expectedChecks)
  const inventoryExtra = inventoryDiff(expectedChecks, [...expectedChecks, 'extra-check'])
  const cleanSuccessFacts = [...successUnknownPolicy.required]
  const pollutedSuccess = ['cancel_confirmed', 'unknown_delivery', 'provider_rejected', 'ai_output_contract']
    .map(fact => ({ fact, rejected: !unknownPolicyOk([...cleanSuccessFacts, fact], successUnknownPolicy) }))
  const wrongBusinessCode = businessCodeMatches({ statusCode: 422, code: 'ai_source_conflict' },
    { statusCode: 422, code: 'storyboard_production_shot_duration_changed' })
  const rightBusinessCode = businessCodeMatches({ statusCode: 422, code: 'storyboard_production_shot_duration_changed' },
    { statusCode: 422, code: 'storyboard_production_shot_duration_changed' })
  const negative = {
    missingDetected: inventoryMissing.missing.length === 1 && inventoryMissing.missing[0] === 'unknown-delivery',
    duplicateDetected: inventoryDuplicate.duplicates.includes('unknown-delivery'),
    extraDetected: inventoryExtra.extra.includes('extra-check'),
    expectedDuplicateDetected: inventoryExpectedDuplicate.duplicates.includes(expectedChecks[0]),
    currentRejectionRejected: forbiddenFacts(['request_rejected'], forbiddenCurrent).length === 1,
    rejectionHistoryMissingDetected: !unknownPolicyOk(['request_rejected'], rejectionHistoryPolicy),
    historyRejectionAccepted: unknownPolicyOk(['request_rejected', 'ai_source_conflict', 'write_not_committed'], rejectionHistoryPolicy),
    countMismatchRejected: !countMatches(0, 1) && countMatches(0, 0),
    aiOutputContractCurrentRejected: forbiddenFacts(['ai_output_contract'], forbiddenCurrent).length === 1,
    successHistoryAiOutputRejected: forbiddenFacts([...cleanSuccessFacts, 'ai_output_contract'], forbiddenCurrent).length === 1,
    doubleNull: sameOperation(undefined, undefined) === false,
    singleNull: sameOperation('op-one', undefined) === false && sameOperation(undefined, 'op-one') === false,
    mismatch: sameOperation('op-one', 'op-two') === false,
    cleanUnknownAccepted: unknownPolicyOk(cleanSuccessFacts, successUnknownPolicy),
    pollutedUnknownRejected: pollutedSuccess.every(item => item.rejected),
    wrongBusinessCodeRejected: !wrongBusinessCode && rightBusinessCode,
  }
  record('negative-controls', { missingDetected: true, duplicateDetected: true, expectedDuplicateDetected: true, extraDetected: true,
    currentRejectionRejected: true, rejectionHistoryMissingDetected: true, historyRejectionAccepted: true,
    countMismatchRejected: true, aiOutputContractCurrentRejected: true, successHistoryAiOutputRejected: true,
    doubleNull: true, singleNull: true, mismatch: true, cleanUnknownAccepted: true, pollutedUnknownRejected: true, wrongBusinessCodeRejected: true },
    { ...negative, pollutedSuccess, ok: Object.values(negative).every(Boolean) })

  // Real buildApp integration (not a synthetic Fastify instance): plan -> commit
  // -> canvas handoff with operation headers, so the links come from the app.
  {
    const { withStoryboardDirecting, storyboardBatchFixture, storyboardOutlineFixture, storyboardScopeReviewFixture } = await import('../backend/test/helpers/storyboard-directing.js')
    const originalFetch = globalThis.fetch
    const reply = value => Response.json({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: 'stop' }] })
    const shot = (duration, title = '推近镜头') => ({ shot_id: null, title, duration, prompt: '人物沿通道移动',
      image_prompt: '日漫，人物站在通道左侧，近景', video_prompt: '人物向前移动，镜头跟随',
      audio_plan: { version: 1, speech: [], sound_effects: [], music: '', silent: true }, start_state: '在通道左侧', end_state: '走到门口', cut_note: '接前一镜' })
    const realProvider = await ok('POST', '/api/providers', { name: '追踪真实供应商', base_url: 'https://trace.invalid/v1' })
    const realModel = await ok('POST', '/api/models', { provider_id: realProvider.id, name: '追踪真实文本', remote_id: 'fixture', modality: 'text',
      protocol: 'chat_completions', settings: { structured_output_mode: 'json_schema', request_path: 'chat/completions',
        request_template: { model: '{{model}}', messages: [{ role: 'user', content: '{{prompt}}' }] }, text_path: 'choices.0.message.content' } })
    const realProject = await ok('POST', '/api/projects', { name: '追踪真实规划' })
    const realScene = await ok('POST', `/api/projects/${realProject.id}/script/scenes`, { heading: '真实规划场', episode_number: 1, action: '人物进入', duration: 8 })
    const planFixture = withStoryboardDirecting({ scenes: [{ scene_id: realScene.id, scene_duration: 8, shots: [shot(4), shot(4, '收束')] }] })
    globalThis.fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)), name = body.response_format?.json_schema?.name
      if (name === 'storyboard_directing_review' || name === 'storyboard_outline_review') return reply({ issues: [] })
      if (name === 'storyboard_repair_scope_review') return reply(storyboardScopeReviewFixture(String(body.messages?.[0]?.content || body.input || '')))
      if (name === 'storyboard_scene_plan' || (name && name.endsWith('_structure_repair'))) return reply(withStoryboardDirecting(structuredClone(planFixture)))
      if (name === 'storyboard_shot_batch') return reply(storyboardBatchFixture(withStoryboardDirecting(structuredClone(planFixture)), body.response_format?.json_schema))
      if (name === 'visual_profiles') return reply({ profiles: [] })
      throw new Error(`unexpected provider request: ${name}`)
    }
    try {
      const planContext = await ok('POST', `/api/projects/${realProject.id}/script/storyboard/context`, { scene_ids: [realScene.id] })
      const planned = await ok('POST', `/api/projects/${realProject.id}/script/storyboard/plan`, { signature: planContext.signature,
        scene_ids: [realScene.id], model_id: realModel.id, mode: 'update', duration_mode: 'preserve', instructions: '', document_ids: [], skill_ids: [] })
      const scenes = planned.scenes.map(({ scene_heading, ...scene }) => scene)
      const commitOp = `real-commit-${randomUUID()}`
      const committedResponse = await inject('POST', `/api/projects/${realProject.id}/script/storyboard/commit`, { signature: planned.signature, request_id: randomUUID(),
        mode: 'update', instructions: '', duration_mode: 'preserve', review_id: planned.plan_credential_id, scenes }, { 'x-ai-operation-id': commitOp })
      const committed = committedResponse.json()
      const check = await ok('POST', `/api/projects/${realProject.id}/script/canvas/check`, { scene_ids: [realScene.id] })
      const preparedResponse = await inject('POST', `/api/projects/${realProject.id}/script/canvas/commit`, { scene_ids: [realScene.id], signature: check.signature,
        profiles: [], coverage_version: 1, visual_coverage: workflowReplayCoverage(committed.shots), reference_usage_version: 1 })
      const handoffOp = `real-handoff-${randomUUID()}`
      const handed = await inject('POST', `/api/projects/${realProject.id}/script/storyboard/canvas`, { scene_ids: [realScene.id],
        shot_ids: committed.shots.map(item => item.id), mode: 'existing' }, { 'x-ai-operation-id': handoffOp })
      const commitView = view(commitOp), handoffView = view(handoffOp)
      const commitLinks = Array.isArray(commitView.reconciled?.links) ? commitView.reconciled.links : []
      const handoffLinks = Array.isArray(handoffView.reconciled?.links) ? handoffView.reconciled.links : []
      const planLink = commitLinks.find(link => link.kind === 'storyboard_commit_plan')
      const handoffLink = handoffLinks.find(link => link.kind === 'canvas_handoff_commit')
      record('real-plan-commit-handoff', { plan: 200, commit: 200, handoff: 200, planLink: true, handoffLink: true, verified: 'verified' },
      { ok: planned && committedResponse.statusCode === 200 && preparedResponse.statusCode === 200 && handed.statusCode === 200
          && handed.json().plan_acceptance?.status === 'verified' && !!planLink && planLink.to_id
          && !!handoffLink && handoffLink.to_id === commitView.reconciled?.id,
        planStatus: 200, commitStatus: committedResponse.statusCode, handoffStatus: handed.statusCode,
        acceptance: handed.json().plan_acceptance?.status, planLink: planLink?.to_id, handoffLink: handoffLink?.to_id,
        commitId: commitView.reconciled?.id, preparedShots: preparedResponse.json()?.shots?.length, handoffShots: handed.json().shots?.length })
    } finally { globalThis.fetch = originalFetch }
  }

  // Real buildApp source recovery: a 422 preparation rejection stays on its own
  // action, an already successful parent is not rewritten, and a still-running
  // parent later succeeds from its own run facts.
  {
    const { scriptSourceVersion } = await import('../backend/src/modules/script/script-source-identity.js')
    const { sourceAnalysisPipelineVersion } = await import('../backend/src/modules/script/script-source-map.js')
    const { sourceAnalysisConfiguration } = await import('../backend/src/modules/script/script-source-analysis.js')
    const { sourceAnalysisConfigurationHash } = await import('../backend/src/modules/script/script-source-revision-reuse.js')
    const recoveryProvider = await ok('POST', '/api/providers', { name: '恢复拒绝供应商', base_url: 'https://recovery.invalid' })
    const recoveryModel = await ok('POST', '/api/models', { provider_id: recoveryProvider.id, name: '恢复拒绝模型', remote_id: 'recovery', modality: 'text',
      protocol: 'responses', settings: { request_path: 'responses', request_template: { model: '{{model}}', input: '{{prompt}}' }, text_path: 'output_text' } })
    const modelRow = one('SELECT * FROM models WHERE id=?', recoveryModel.id)
    const providerRow = one('SELECT * FROM providers WHERE id=?', recoveryProvider.id)
    let counter = 0
    const sourceFixture = status => {
      const id = `recovery-project-${randomUUID().slice(0, 8)}-${++counter}`, stamp = new Date().toISOString()
      db.prepare('INSERT INTO projects (id,name,brief,ratio,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, id, '', '16:9', stamp, stamp)
      const content = '甲辰在雨夜归还铜钥匙。钟楼为何停摆，原稿仍未说明。'
      db.prepare('INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)').run(id, 'story.txt', content, stamp)
      const state = { id: `analysis-${id}`, source_version: scriptSourceVersion({ filename: 'story.txt', content }), model_id: recoveryModel.id,
        configuration_hash: sourceAnalysisConfigurationHash(sourceAnalysisConfiguration(modelRow, providerRow)),
        status: 'failed', phase: 'synthesis', completed_chunks: 1, total_chunks: 1, pipeline_version: sourceAnalysisPipelineVersion,
        error: '原回答未通过本地校验', updated_at: stamp,
        sections: [{ offset: 0, length: content.length, title: '第一章', summary: '甲辰归还铜钥匙。', characters: [],
          events: [{ summary: '甲辰归还铜钥匙。', evidence: { offset: 0, quote: content } }] }] }
      db.prepare('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)')
        .run(id, state.id, state.source_version, state.status, JSON.stringify(state), stamp)
      db.prepare('INSERT INTO source_model_runs (id,project_id) VALUES (?,?)').run(state.id, id)
      db.prepare(`INSERT INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(`revision-${id}`, id, '{}', '正文', 'a'.repeat(64), 'v1', '{}', '{}', stamp)
      db.prepare(`INSERT INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,'{}',?,?)`).run(state.id, id, `revision-${id}`, '{}', 'cfg', 'v1', 'p', 's', 'v', status, stamp, stamp)
      return { id, analysisId: state.id }
    }
    const ready = sourceFixture('ready')
    const readyParent = correlation.beginBusinessOperation({ id: `parent-${ready.id}`, projectId: ready.id, domain: 'source' })
    correlation.linkOperationAlias(readyParent.id, `source:${ready.analysisId}`)
    correlation.recordOperationOutcome(readyParent.id, { terminalState: 'succeeded', observedAt: 10 })
    const rejected = await inject('POST', `/api/projects/${ready.id}/script/source/analysis/request-recovery/prepare`,
      { analysis_id: ready.analysisId, cas_token: 'bad', client_action_id: `action-${ready.id}`, decision: 'reconcile_local' },
      { 'x-ai-operation-id': `rejected-${ready.id}` })
    const rejectedBody = rejected.statusCode === 422 ? rejected.json() : null
    const readyChild = correlation.listOperationCorrelations(ready.id).find(item => item.parent_id === readyParent.id)
    const childHistory = unknownViolations(readyChild?.history_facts, { allowed: rejectionHistoryPolicy.allowed, required: ['request_rejected', rejectedBody?.code || 'request_rejected'] })
    const childCurrentForbidden = forbiddenFacts(readyChild?.unknown_facts, forbiddenCurrent)
    const readyParentView = correlation.reconcileOperationCorrelation(readyParent.id)
    const readyMeta = correlation.operationCorrelationMetadataForTrace(readyParent.id)
    db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', readyParent.id)
    const readyRestart = correlation.reconcileOperationCorrelation(readyParent.id)
    const running = sourceFixture('running')
    const runningParent = correlation.beginBusinessOperation({ id: `parent-${running.id}`, projectId: running.id, domain: 'source' })
    correlation.linkOperationAlias(runningParent.id, `source:${running.analysisId}`)
    correlation.recordOperationOutcome(runningParent.id, { terminalState: 'running', termination: 'unknown' })
    const rejectedRunning = await inject('POST', `/api/projects/${running.id}/script/source/analysis/request-recovery/prepare`,
      { analysis_id: running.analysisId, cas_token: 'bad', client_action_id: `action-${running.id}`, decision: 'reconcile_local' },
      { 'x-ai-operation-id': `rejected-running-${running.id}` })
    const rejectedRunningBody = rejectedRunning.statusCode === 422 ? rejectedRunning.json() : null
    const runningBefore = correlation.reconcileOperationCorrelation(runningParent.id)
    db.prepare("UPDATE analysis_runs SET status='ready' WHERE id=?").run(running.analysisId)
    const runningAfter = correlation.reconcileOperationCorrelation(runningParent.id)
    const lateDispatchBefore = runningBefore?.model?.dispatch_count, lateDispatchAfter = runningAfter?.model?.dispatch_count
    const lateAttemptsBefore = runningBefore?.model?.attempt_count, lateAttemptsAfter = runningAfter?.model?.attempt_count
    record('source-recovery-422-real', { rejected: 422, child: 'failed', parentBefore: 'succeeded', parentRestart: 'succeeded', runningBefore: 'running', runningAfter: 'succeeded' },
    { ok: rejected.statusCode === 422 && rejectedRunning.statusCode === 422
        && rejectedBody?.code === 'ai_output_contract' && rejectedRunningBody?.code === 'ai_output_contract'
        && readyChild?.terminal?.state === 'failed' && readyChild?.terminal?.business_success === false
        && childHistory.missing.length === 0 && childHistory.unexpected.length === 0 && childCurrentForbidden.length === 0
        && readyParentView?.terminal?.state === 'succeeded' && forbiddenFacts(readyParentView?.unknown_facts, forbiddenCurrent).length === 0
        && readyMeta?.terminal_state === 'succeeded' && readyRestart?.terminal?.state === 'succeeded'
        && runningBefore?.terminal?.state === 'running' && runningAfter?.terminal?.state === 'succeeded'
        && runningAfter?.terminal?.business_success === true
        && lateDispatchBefore === lateDispatchAfter && lateAttemptsBefore === lateAttemptsAfter,
      rejected: rejected.statusCode, rejectedBodyCode: rejectedBody?.code, rejectedRunning: rejectedRunning.statusCode,
      rejectedRunningBodyCode: rejectedRunningBody?.code,
      child: readyChild?.terminal?.state, childSuccess: readyChild?.terminal?.business_success,
      childHistory, childCurrentForbidden,
      parentBefore: readyParentView?.terminal?.state, parentCurrentForbidden: forbiddenFacts(readyParentView?.unknown_facts, forbiddenCurrent),
      parentExport: readyMeta?.terminal_state, parentRestart: readyRestart?.terminal?.state,
      runningBefore: runningBefore?.terminal?.state, runningAfter: runningAfter?.terminal?.state,
      runningSuccess: runningAfter?.terminal?.business_success,
      lateDispatchBefore, lateDispatchAfter, lateAttemptsBefore, lateAttemptsAfter })
  }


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
    const childOwn = `child-own-${tag}`
    db.prepare('INSERT INTO script_step_checkpoints (project_id,namespace,cache_key,payload,updated_at) VALUES (?,?,?,?,?)')
      .run(childProject, `storyboard-planning-task:${childOwn}`, 'key', JSON.stringify({ snapshot: { id: childOwn, project_id: childProject, status: 'succeeded' } }), stamp)
    const childRoot = correlation.beginBusinessOperation({ id: `storyboard:child-${tag}`, projectId: childProject, domain: 'storyboard' })
    const childRound = correlation.beginOperationRound(childRoot.id, { domain: 'storyboard', roundKind: 'recovery', projectId: childProject })
    // 3691b7e isolates a recovery round's identity: it must resolve through its
    // own alias/checkpoint, never borrow the parent's successful identity.
    correlation.linkOperationAlias(childRound.id, `storyboard:${childOwn}`)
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
    const actionHistoryPolicy = { allowed: new Set([...rejectionHistoryPolicy.allowed, 'commit_action']), required: ['commit_rejected', 'canvas_preparation_adoption_blocked'] }
    try {
      const blockedResponse = await commitApp.inject({ method: 'POST', url: `/api/projects/${commitProject}/script/canvas/commit`, payload: { run_id: commitRunId, signature: commitSignature, fail: '409' } })
      const blockedBody = blockedResponse.json()
      const blocked = action(), parentBlocked = correlation.reconcileOperationCorrelation(preparedOp.id)
      const blockedHistory = unknownViolations(blocked?.history_facts, actionHistoryPolicy)
      const blockedCurrentForbidden = forbiddenFacts(blocked?.unknown_facts, forbiddenCurrent)
      const confirmedResponse = await commitApp.inject({ method: 'POST', url: `/api/projects/${commitProject}/script/canvas/commit`, payload: { run_id: commitRunId, signature: commitSignature } })
      const confirmed = action()
      const confirmedCurrentForbidden = forbiddenFacts(confirmed?.unknown_facts, forbiddenCurrent)
      const confirmedHistory = Array.isArray(confirmed?.history_facts) ? confirmed.history_facts : []
      const confirmedHistoryRetained = ['commit_rejected', 'canvas_preparation_adoption_blocked'].every(fact => confirmedHistory.includes(fact))
      const repeatResponse = await commitApp.inject({ method: 'POST', url: `/api/projects/${commitProject}/script/canvas/commit`, payload: { run_id: commitRunId, signature: commitSignature, fail: '409' } })
      const afterRepeat = action(), parentAfter = correlation.reconcileOperationCorrelation(preparedOp.id)
      const repeatCurrentForbidden = forbiddenFacts(afterRepeat?.unknown_facts, forbiddenCurrent)
      record('parent-success-commit-409', { blockedStatus: 409, blockedCode: 'canvas_preparation_adoption_blocked', blockedTerminal: 'unknown',
        history: ['commit_rejected', 'canvas_preparation_adoption_blocked'], currentForbidden: [], parent: 'succeeded',
        successStatus: 200, confirmed: 'succeeded', confirmedWrite: 'saved', repeat: 'succeeded' },
      { ok: blockedResponse.statusCode === 409 && blockedBody?.code === 'canvas_preparation_adoption_blocked'
          && blocked?.terminal?.state === 'unknown' && blockedHistory.missing.length === 0 && blockedHistory.unexpected.length === 0
          && blockedCurrentForbidden.length === 0 && parentBlocked?.terminal?.state === 'succeeded'
          && confirmedResponse.statusCode === 200 && confirmed?.terminal?.state === 'succeeded'
          && confirmed?.confirmation === 'confirmed' && confirmed?.persistence === 'saved' && confirmedCurrentForbidden.length === 0
          && confirmedHistoryRetained
          && repeatResponse.statusCode === 409 && afterRepeat?.terminal?.state === 'succeeded'
          && afterRepeat?.confirmation === 'confirmed' && afterRepeat?.persistence === 'saved'
          && repeatCurrentForbidden.length === 0 && parentAfter?.terminal?.state === 'succeeded',
        blockedStatus: blockedResponse.statusCode, blockedCode: blockedBody?.code, blocked: blocked?.terminal?.state,
        blockedHistory, blockedCurrentForbidden, parentBefore: parentBlocked?.terminal?.state,
        confirmed: confirmed?.terminal?.state, confirmedWrite: confirmed?.persistence, confirmedCurrentForbidden,
        confirmedHistory, confirmedHistoryRetained,
        repeatStatus: repeatResponse.statusCode, repeat: afterRepeat?.terminal?.state, repeatWrite: afterRepeat?.persistence,
        repeatCurrentForbidden, parentAfter: parentAfter?.terminal?.state })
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
        ['completed', 'completed', null], ['failed-no-evidence', 'failed', null], ['dispatched', 'dispatched', null],
        ['settled', 'settled', null], ['dispatched-unknown-delivery', 'dispatched', 'unknown']]
      rows.forEach(([name, status, delivery], index) => db.prepare(`INSERT INTO model_attempts (id,task_id,attempt_no,normalized_input,normalized_input_hash,model_id,contract_version,status,delivery,trace_context,created_at,updated_at)
        VALUES (?,?,?,?,?,'model','contract-v1',?,?,'{}',?,?)`).run(`delivery-${deliveryRun}-${name}`, `task-${deliveryRun}`, index + 1, '{}', `hash-${name}`, status, delivery, deliveryStamp, deliveryStamp))
      const deliveryRoot = correlation.beginBusinessOperation({ id: `source-delivery-root-${deliveryRun}`, projectId: deliveryProject, domain: 'source' })
      correlation.linkOperationAlias(deliveryRoot.id, `source:${deliveryRun}`)
      correlation.recordOperationOutcome(deliveryRoot.id, { terminalState: 'running', termination: 'unknown' })
      deliveryView = correlation.reconcileOperationCorrelation(deliveryRoot.id)
    } catch (error) { deliveryError = error instanceof Error ? error.message : String(error) }
    const deliveryFacts = deliveryView?.unknown_facts || []
    const attemptList = Array.isArray(deliveryView?.attempts) ? deliveryView.attempts : []
    const attempt = delivery => attemptList.find(item => item.delivery === delivery)
    const dispatchedNoDelivery = attemptList.find(item => item.delivery === undefined && item.dispatch === 'dispatched' && item.settlement === 'unknown')
    const dispatchedUnknownDelivery = attempt('unknown')
    const perAttempt = {
      notSent: attemptList.some(item => item.delivery === 'not_sent' && item.dispatch === 'not_dispatched' && item.settlement === 'unknown' && !item.model_success),
      rejected: attemptList.some(item => item.delivery === 'rejected' && item.dispatch === 'dispatched' && item.settlement === 'settled' && !item.model_success && item.failure === 'provider_rejected'),
      accepted: attemptList.some(item => item.delivery === 'accepted' && item.dispatch === 'dispatched' && item.settlement === 'unknown' && !item.model_success),
      completed: attemptList.some(item => item.delivery === undefined && item.dispatch === 'dispatched' && item.settlement === 'settled' && item.model_success),
      failedNoEvidence: attemptList.some(item => item.delivery === undefined && item.dispatch === 'unknown' && !item.model_success),
      dispatchedNoDelivery: !!dispatchedNoDelivery && !dispatchedNoDelivery.model_success,
      dispatchedUnknownDelivery: !!dispatchedUnknownDelivery && dispatchedUnknownDelivery.dispatch === 'dispatched'
        && dispatchedUnknownDelivery.settlement === 'unknown' && !dispatchedUnknownDelivery.model_success,
    }
    record('source-delivery-classification', { attempts: 8, dispatch: 6, settlement: 3, unknownDispatch: 1, modelSuccess: 1, rejectedFact: 'provider_rejected', gapFact: 'dispatch_evidence_missing', perAttempt: 'not_sent/rejected/accepted/completed/failed-no-evidence/dispatched/unknown-delivery' },
    { ok: !deliveryError && deliveryView?.model?.attempt_count === 8 && deliveryView?.model?.dispatch_count === 6
        && deliveryView?.model?.settlement_count === 3 && deliveryView?.model?.unknown_dispatch_count === 1
        && deliveryView?.model?.model_success_count === 1 && deliveryFacts.includes('provider_rejected')
        && deliveryFacts.includes('dispatch_evidence_missing') && Object.values(perAttempt).every(Boolean),
      error: deliveryError, attempts: deliveryView?.model?.attempt_count, dispatch: deliveryView?.model?.dispatch_count,
      settlement: deliveryView?.model?.settlement_count, unknownDispatch: deliveryView?.model?.unknown_dispatch_count,
      modelSuccess: deliveryView?.model?.model_success_count, rejectedFact: deliveryFacts.includes('provider_rejected'),
      gapFact: deliveryFacts.includes('dispatch_evidence_missing'), perAttempt })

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

  const executionByCheck = {
    'success-receipt': 'buildApp-real-route', 'canvas-handoff-link': 'buildApp-real-route',
    'same-operation-retry': 'buildApp-real-route', 'failed-receipt': 'buildApp-real-route',
    'same-operation-reject-then-success': 'buildApp-real-route', 'late-conflict-after-success': 'buildApp-real-route',
    'negative-controls': 'harness-logic',
    'unknown-delivery': 'real-canvas-run-direct-business-op',
    'recovery-child-terminal': 'direct-db-correlation-api',
    'parent-success-commit-409': 'synthetic-fastify-plugin-only',
    'cancel-control': 'synthetic-fastify-plugin-only',
    'plan-commit-link': 'synthetic-fastify-plugin-only',
    'candidate-not-dispatch': 'synthetic-fastify-plugin-only',
    'stop-operation-stage': 'synthetic-fastify-plugin-only',
    'source-delivery-classification': 'direct-db-source-ledger',
    'real-plan-commit-handoff': 'buildApp-real-route',
    'source-recovery-422-real': 'buildApp-real-route',
  }
  for (const check of checks) {
    check.execution = executionByCheck[check.id] || 'unknown'
    check.integration = check.execution === 'buildApp-real-route'
  }
  const realIntegration = checks.filter(check => check.integration)
  const pluginOnly = checks.filter(check => check.execution === 'synthetic-fastify-plugin-only')
  const inventory = inventoryDiff(expectedChecks, checks.map(check => check.id))
  console.log(JSON.stringify({ mode: strict ? 'strict' : 'report', supported: true, expectedChecks, inventory,
    realIntegrationChecks: realIntegration.map(check => check.id), pluginOnlyChecks: pluginOnly.map(check => check.id), checks }, null, 2))
  const inventoryBad = inventory.missing.length > 0 || inventory.duplicates.length > 0 || inventory.extra.length > 0
  if (strict && (inventoryBad || checks.some(check => check.verdict === 'fail'))) process.exitCode = 1
  else process.exitCode = 0
} finally {
  await app.close()
  db.close()
  await rm(dataDir, { recursive: true, force: true })
}
