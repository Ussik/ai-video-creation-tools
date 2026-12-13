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
  'environment_unknown', 'build_version_unknown', 'zero_dispatch_success', 'request_rejected', 'write_not_committed', 'ai_source_conflict'])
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

  console.log(JSON.stringify({ mode: strict ? 'strict' : 'report', supported: true, checks }, null, 2))
  if (strict && (!checks.length || checks.some(check => check.verdict === 'fail'))) process.exitCode = 1
  else process.exitCode = 0
} finally {
  await app.close()
  db.close()
  await rm(dataDir, { recursive: true, force: true })
}
