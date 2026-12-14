import { createHash, randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { aiOperationHeader } from '@video-studio/shared/api/ai-operations'
import { all, db, now, one, required, type Project } from '../../infrastructure/database/db.js'
import {
  correlationMetadata, mergeOperationFacts, operationConfirmationStates, operationDeliveries, operationFailureCodes,
  operationPersistenceStates, operationTerminalMap, operationTerminations, operationTraceReasons, safeFingerprint, safeOperationCount, safeOperationCode, safeOperationId,
  safeOperationStage, safeOperationVersion,
  type OperationCorrelationMetadata, type OperationDomain, type OperationEnvironment, type OperationQuotaSource,
  type OperationConfirmationState, type OperationPersistenceState, type OperationRoundKind, type OperationTerminalState,
  type OperationTermination, type OperationTraceState,
} from '../../infrastructure/observability/operation-correlation.js'
import { withOperationCorrelation } from '../../infrastructure/observability/operation-correlation-context.js'
import {
  beginBusinessOperation, beginOperationRound, initOperationCorrelation, linkOperationAlias, operationCorrelationAvailable,
  operationCorrelationLinks, operationCorrelationRuntimeId, operationCorrelationsByKey, recordOperationFacts, recordOperationKey, recordOperationLink,
  recordOperationOutcome, recordOperationTrace, resolveOperationCorrelation, operationCorrelationRow as row,
  type OperationCorrelationAttemptRow, type OperationCorrelationRow, type OperationTerminalSource,
} from '../../infrastructure/observability/operation-correlation-store.js'

export type OperationAttemptReconciliation = {
  request_id: string; model_task_id?: string; stage?: string; transport: string; dispatch: 'not_dispatched' | 'dispatched' | 'unknown';
  settlement: 'unknown' | 'settled'; delivery?: string; model_success: boolean; metrics_only: boolean; result_reused: boolean;
  failure?: string; result_count: number; reuse_count: number; legacy: boolean;
}
export type OperationReconciliation = {
  id: string; project_id: string; domain: OperationDomain; parent_id?: string; round_kind: OperationRoundKind; round_index: number;
  round_key?: string; operation_id?: string; business_task_id?: string; model_task_id?: string; environment: OperationEnvironment;
  build_version: string; package_version?: string; contract_version?: string; validation_version?: string;
  source_fingerprint?: string; input_fingerprint?: string;
  stage?: string; quota_source: OperationQuotaSource;
  trace: { name: string; state: OperationTraceState; reason?: string; trace_id?: string; root_span_id?: string };
  terminal: { state: OperationTerminalState; termination: OperationTermination; source: OperationTerminalSource; business_success: boolean };
  confirmation: OperationConfirmationState; persistence: OperationPersistenceState;
  model: { attempt_count: number; dispatch_count: number; settlement_count: number; model_success_count: number; metrics_only_count: number;
    auxiliary_dispatch_count: number; unknown_dispatch_count: number; legacy_attempt_count: number; legacy_settled_count: number; result_count: number; reuse_count: number };
  attempts: OperationAttemptReconciliation[]; links: Array<{ kind: string; key_hash: string; from_id: string; to_id: string }>;
  unknown_facts: string[]; history_facts: string[]; created_at: string; updated_at: string;
}
const requestCorrelations = new WeakMap<FastifyRequest, string>()
const requestStartedAt = new WeakMap<FastifyRequest, number>()
const requestStableKeys = new WeakMap<FastifyRequest, StableKeys>()
const requestRejections = new WeakSet<FastifyRequest>()
const preexistingCorrelations = new WeakSet<FastifyRequest>()
const canvasCommitCodes = new WeakMap<FastifyRequest, string>()
type StableKeys = { signature?: string; designId?: string; shotIds?: string[]; draftId?: string; clipId?: string; clipPlanOperationId?: string }
const runtimeId = operationCorrelationRuntimeId
export function operationCorrelationForRequest(request: FastifyRequest): string | undefined {
  return requestCorrelations.get(request)
}

function counts(correlationId: string) {
  const attempts = all<OperationCorrelationAttemptRow>('SELECT * FROM operation_correlation_attempts WHERE correlation_id=? ORDER BY created_at,rowid', correlationId)
  return { attempts,
    dispatch: attempts.filter(item => item.dispatch_state === 'dispatched').length,
    settlement: attempts.filter(item => item.settlement_state === 'settled').length,
    success: attempts.filter(item => item.model_success === 1).length,
    metricsOnly: attempts.filter(item => item.metrics_only === 1).length,
    auxiliary: attempts.filter(item => item.dispatch_state === 'dispatched' && !['text', 'unknown'].includes(item.transport)).length,
    result: attempts.reduce((sum, item) => sum + item.result_count, 0),
    reused: attempts.reduce((sum, item) => sum + item.reuse_count, 0) }
}

function attemptView(item: OperationCorrelationAttemptRow): OperationAttemptReconciliation {
  let facts: Record<string, unknown> = {}
  try { facts = JSON.parse(item.facts) as Record<string, unknown> } catch { /* Fixed categories only. */ }
  const failure = safeOperationCode(facts.failure)
  return { request_id: item.request_id, ...(item.model_task_id ? { model_task_id: item.model_task_id } : {}),
    ...(item.stage ? { stage: item.stage } : {}), transport: item.transport, dispatch: item.dispatch_state as OperationAttemptReconciliation['dispatch'],
    settlement: item.settlement_state as OperationAttemptReconciliation['settlement'], ...(item.delivery ? { delivery: item.delivery } : {}),
    model_success: item.model_success === 1, metrics_only: item.metrics_only === 1, result_reused: item.result_reused === 1,
    ...(failure ? { failure } : {}), result_count: item.result_count, reuse_count: item.reuse_count, legacy: false }
}

function safeJson(value: string | null | undefined): Record<string, unknown> | undefined {
  if (!value) return undefined
  try { const parsed: unknown = JSON.parse(value); return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined }
  catch { return undefined }
}

/** One attempt can be witnessed by both the analysis ledger and the live
 * correlation ledger. Identity is the request id; the two rows describe the
 * same provider request and must be merged, never added or maxed. Local reuse
 * stays local even when the other witness saw a transport event. */
function mergeAttemptViews(authoritative: OperationAttemptReconciliation[], observed: OperationAttemptReconciliation[]): OperationAttemptReconciliation[] {
  const merged: OperationAttemptReconciliation[] = []
  const positions = new Map<string, number>()
  for (const item of [...authoritative, ...observed]) {
    const position = positions.get(item.request_id)
    if (position === undefined) { positions.set(item.request_id, merged.length); merged.push({ ...item }); continue }
    const existing = merged[position]!
    const resultReused = existing.result_reused || item.result_reused
    const dispatch: OperationAttemptReconciliation['dispatch'] = resultReused ? 'not_dispatched'
      : existing.dispatch === 'dispatched' || item.dispatch === 'dispatched' ? 'dispatched'
        : existing.dispatch === 'unknown' || item.dispatch === 'unknown' ? 'unknown' : 'not_dispatched'
    const settlement: OperationAttemptReconciliation['settlement'] = resultReused ? 'unknown'
      : existing.settlement === 'settled' || item.settlement === 'settled' ? 'settled' : 'unknown'
    const delivery = existing.delivery || item.delivery
    const failure = existing.failure || item.failure
    const modelTaskId = existing.model_task_id || item.model_task_id
    const stage = existing.stage || item.stage
    merged[position] = { request_id: item.request_id, ...(modelTaskId ? { model_task_id: modelTaskId } : {}), ...(stage ? { stage } : {}),
      transport: existing.transport !== 'unknown' ? existing.transport : item.transport, dispatch, settlement,
      ...(delivery ? { delivery } : {}), model_success: !resultReused && (existing.model_success || item.model_success),
      metrics_only: dispatch === 'not_dispatched' && settlement === 'settled',
      result_reused: resultReused, ...(failure ? { failure } : {}),
      // The same identity owns one workload, so its counts are kept once.
      result_count: existing.result_count || item.result_count, reuse_count: existing.reuse_count || item.reuse_count,
      legacy: existing.legacy && item.legacy }
  }
  return merged
}

function hasTable(name: string) {
  return !!one("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name)
}

function traceFrom(value: unknown): { state: OperationTraceState; trace_id?: string; root_span_id?: string } | undefined {
  const context = value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  if (!context) return undefined
  const traceId = safeOperationId(context.trace_id), rootSpanId = safeOperationId(context.root_span_id)
  if (traceId) return { state: 'present', trace_id: traceId, ...(rootSpanId ? { root_span_id: rootSpanId } : {}) }
  const reason = String(context.reason || '')
  if (context.enabled === false) return { state: reason === 'disabled' ? 'disabled' : 'unknown' }
  if (context.sampled === false) return { state: reason === 'not_sampled' ? 'unsampled' : 'unknown' }
  return { state: 'unknown' }
}

type DomainFacts = {
  terminal?: OperationTerminalState; trace?: { state: OperationTraceState; trace_id?: string; root_span_id?: string };
  modelTaskIds: string[]; resultCount?: number; reuseCount?: number; contractVersion?: string; validationVersion?: string;
  sourceFingerprint?: string; inputFingerprint?: string;
  attemptCount?: number; dispatchCount?: number; settlementCount?: number; modelSuccessCount?: number;
  auxiliaryDispatchCount?: number; unknownDispatchCount?: number; attempts?: OperationAttemptReconciliation[]; unknown: string[];
}

function sourceAttemptFact(item: { id: string; status: string; provider_request_id: string | null; source_request_key: string | null;
  response_key: string | null; delivery: string | null; trace_context: string; task_key: string }, analysisId: string): { view: OperationAttemptReconciliation; dispatch: boolean; settled: boolean; success: boolean; unknownDispatch: boolean; rejected: boolean } {
  const delivery = operationDeliveries.has(String(item.delivery)) ? String(item.delivery) : undefined
  const context = safeJson(item.trace_context) as { local_replay?: unknown; replay?: unknown; legacy_checkpoint_replay?: unknown; local_projection?: unknown; completed_request_read?: unknown } | undefined
  // A saved-answer read is local work. It may report a completed delivery, but
  // it never dispatched, settled or succeeded at the provider by itself. A
  // genuinely dispatched original attempt is a separate ledger row and keeps
  // its own remote facts.
  const reused = context?.local_replay === true || context?.replay === true || context?.legacy_checkpoint_replay === true || context?.local_projection === true || context?.completed_request_read === true
  const dispatch = reused ? false
    : delivery === 'not_sent' ? false
      : delivery && ['rejected', 'accepted', 'output_started', 'completed'].includes(delivery) ? true
        : ['dispatched', 'output_started', 'settled', 'completed'].includes(item.status)
  const settled = reused ? false
    : delivery === 'not_sent' ? false
      : delivery && ['rejected', 'completed'].includes(delivery) ? true
        : ['settled', 'completed'].includes(item.status)
  const success = !reused && item.status === 'completed' && dispatch
  const unknownDispatch = !reused && !dispatch && (delivery === 'unknown' || !delivery && ['failed', 'unknown'].includes(item.status))
  const rejected = !reused && delivery === 'rejected'
  const view: OperationAttemptReconciliation = { request_id: safeOperationId(item.provider_request_id) || safeOperationId(item.id) || `attempt:${item.id}`,
    model_task_id: `source:${analysisId}`, ...(safeOperationStage(item.task_key) ? { stage: item.task_key } : {}), transport: 'text',
    dispatch: dispatch ? 'dispatched' : unknownDispatch ? 'unknown' : 'not_dispatched', settlement: settled ? 'settled' : 'unknown',
    ...(delivery ? { delivery } : {}), model_success: success, metrics_only: false, result_reused: reused,
    ...(rejected ? { failure: 'provider_rejected' } : {}), result_count: 0, reuse_count: reused ? 1 : 0, legacy: false }
  return { view, dispatch, settled, success, unknownDispatch, rejected }
}

function sourceFacts(input: { analysisId?: string; projectId: string; operationId?: string; operationResult?: Record<string, unknown> }): DomainFacts | undefined {
  const analysisId = input.analysisId || safeOperationId((input.operationResult as { id?: unknown } | undefined)?.id)
  if (!analysisId) return
  if (!hasTable('analysis_runs') || !hasTable('analysis_tasks') || !hasTable('model_attempts')) {
    return { modelTaskIds: [`source:${analysisId}`], unknown: ['source_ledger_unavailable'] }
  }
  const run = one<{ id: string; status: string; trace_context: string; prompt_version: string; schema_version: string; validator_version: string; source_revision_id: string; config_hash: string; parser_version: string }>(
    'SELECT id,status,trace_context,prompt_version,schema_version,validator_version,source_revision_id,config_hash,parser_version FROM analysis_runs WHERE id=? AND project_id=?', analysisId, input.projectId)
  if (!run) return { modelTaskIds: [`source:${analysisId}`], unknown: ['source_run_not_persisted'] }
  const revision = hasTable('source_revisions') ? one<{ content_hash: string }>('SELECT content_hash FROM source_revisions WHERE id=? AND project_id=?', run.source_revision_id, input.projectId) : undefined
  const sourceFingerprint = safeFingerprint(revision?.content_hash)
  const trace = traceFrom(safeJson(run.trace_context))
  const tasks = all<{ id: string; task_key: string; status: string; trace_context: string; input_hash: string }>('SELECT id,task_key,status,trace_context,input_hash FROM analysis_tasks WHERE run_id=?', analysisId)
  // Reuse the ledger's actual task input hashes. The run id is deliberately
  // excluded so the same manuscript/config in a new run groups together;
  // run identity remains a separate operation/model reference.
  const taskInputs = tasks.map(task => [task.task_key, task.input_hash] as const).sort((a, b) => a[0].localeCompare(b[0]))
  const inputFingerprint = createHash('sha256').update(JSON.stringify([input.projectId, run.source_revision_id, run.config_hash,
    run.parser_version, run.prompt_version, taskInputs])).digest('hex')
  const attempts = tasks.length ? all<{ id: string; status: string; trace_context: string; provider_request_id: string | null;
    source_request_key: string | null; response_key: string | null; delivery: string | null; task_key: string; contract_version: string }>(
    `SELECT m.id,m.status,m.trace_context,m.provider_request_id,m.source_request_key,m.response_key,m.delivery,m.contract_version,t.task_key
      FROM model_attempts m JOIN analysis_tasks t ON t.id=m.task_id WHERE t.run_id=?`, analysisId) : []
  const attemptTrace = attempts.map(item => traceFrom(safeJson(item.trace_context))).find((item): item is NonNullable<typeof item> => !!item?.trace_id)
  // Two ledger rows can describe one provider request. Identity is the request
  // id, so classify and count each attempt once.
  const classified: ReturnType<typeof sourceAttemptFact>[] = []
  const attemptViews: OperationAttemptReconciliation[] = []
  const seenAttempts = new Set<string>()
  for (const item of attempts.map(entry => sourceAttemptFact(entry, analysisId))) {
    if (seenAttempts.has(item.view.request_id)) continue
    seenAttempts.add(item.view.request_id); classified.push(item); attemptViews.push(item.view)
  }
  const dispatch = classified.filter(item => item.dispatch).length
  const success = classified.filter(item => item.success).length
  const unknownDispatch = classified.filter(item => item.unknownDispatch).length
  const settled = classified.filter(item => item.settled).length
  const providerRejected = classified.some(item => item.rejected)
  const artifacts = hasTable('analysis_artifacts') ? one<{ n: number }>('SELECT count(*) AS n FROM analysis_artifacts a JOIN analysis_tasks t ON t.id=a.task_id WHERE t.run_id=?', analysisId)?.n || 0 : 0
  const reuse = attemptViews.filter(item => item.result_reused).length
  const terminal = statusTerminal(run.status)?.terminal || 'unknown'
  const contracts = [...new Set(attempts.map(item => safeOperationVersion(item.contract_version)).filter((item): item is string => !!item))]
  return { terminal, trace: trace || attemptTrace, modelTaskIds: [`source:${analysisId}`],
    resultCount: artifacts, reuseCount: reuse, ...(contracts.length === 1 ? { contractVersion: contracts[0] } : {}),
    ...(sourceFingerprint ? { sourceFingerprint } : {}), inputFingerprint,
    validationVersion: safeOperationVersion(run.validator_version), attemptCount: attemptViews.length, dispatchCount: dispatch,
    settlementCount: settled, modelSuccessCount: success, auxiliaryDispatchCount: 0, unknownDispatchCount: unknownDispatch,
    attempts: attemptViews, unknown: providerRejected ? ['provider_rejected'] : [] }
}

function directorFacts(input: { taskId?: string; projectId: string; operationResult?: Record<string, unknown> }): DomainFacts | undefined {
  const taskId = input.taskId || safeOperationId((input.operationResult as { id?: unknown; task_id?: unknown } | undefined)?.id)
    || safeOperationId((input.operationResult as { task_id?: unknown } | undefined)?.task_id)
  if (!taskId) return
  if (!hasTable('script_director_tasks')) return { modelTaskIds: [`director:${taskId}`], unknown: ['director_task_unavailable'] }
  const task = one<{ id: string; status: string; snapshot: string; request_hash: string }>('SELECT id,status,snapshot,request_hash FROM script_director_tasks WHERE id=? AND project_id=?', taskId, input.projectId)
  if (!task) return { modelTaskIds: [`director:${taskId}`], unknown: ['director_task_not_persisted'] }
  const snapshot = safeJson(task.snapshot)
  const status = String(snapshot?.status || task.status)
  const terminal = statusTerminal(status)?.terminal || 'unknown'
  const events = Array.isArray(snapshot?.events) ? snapshot!.events as Array<Record<string, unknown>> : []
  const done = events.find(event => event?.type === 'done')
  const classification = done?.classification_version
  const validationVersion = safeOperationVersion(typeof classification === 'number' ? String(classification) : classification)
  const checkpoint = checkpointFacts(input.projectId, taskId)
  const resultCount = businessResultCount(done) ?? checkpoint.resultCount
  const candidate = !!done && (businessResultCount(done) !== undefined || done.draft !== undefined || done.tool_draft !== undefined)
  return { terminal, ...(validationVersion ? { validationVersion } : {}), ...(resultCount !== undefined ? { resultCount } : {}),
    ...(checkpoint.sourceFingerprint ? { sourceFingerprint: checkpoint.sourceFingerprint } : {}),
    ...(safeFingerprint(task.request_hash) ? { inputFingerprint: safeFingerprint(task.request_hash) } : {}),
    modelTaskIds: [`director:${taskId}`], unknown: terminal === 'succeeded' ? [candidate ? 'candidate_ready' : 'reply_completed'] : [] }
}

function directorToolDraftFacts(correlationId: string, projectId: string): DomainFacts | undefined {
  const draftId = /^director-draft:([^:]+):(?:commit|discard|view)$/.exec(correlationId)?.[1]
  if (!draftId || !hasTable('script_tool_drafts')) return
  const draft = one<{ payload: string }>('SELECT payload FROM script_tool_drafts WHERE project_id=? AND id=?', projectId, draftId)
  const payload = safeJson(draft?.payload)
  const sourceVersion = payload && typeof payload === 'object' ? (payload as { source_version?: unknown }).source_version : undefined
  return { ...(safeFingerprint(sourceVersion) ? { sourceFingerprint: safeFingerprint(sourceVersion) } : {}), modelTaskIds: [], unknown: [] }
}

function storyboardFacts(input: { taskId?: string; projectId: string; requestIds?: string[]; operationResult?: Record<string, unknown> }): DomainFacts | undefined {
  const result = input.operationResult as { id?: unknown; task?: { id?: unknown }; task_id?: unknown } | undefined
  const taskId = input.taskId || safeOperationId(result?.id) || safeOperationId(result?.task?.id) || safeOperationId(result?.task_id)
  if (!taskId && !input.requestIds?.length) return
  if (!hasTable('script_step_checkpoints')) return { modelTaskIds: taskId ? [`storyboard:${taskId}`] : [], unknown: ['storyboard_task_unavailable'] }
  let rowValue: { payload: string } | undefined
  if (taskId) rowValue = one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?', input.projectId, `storyboard-planning-task:${taskId}`)
  if (!rowValue && taskId) rowValue = one<{ payload: string }>(`SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace LIKE 'storyboard-planning-task:%' AND json_valid(payload)
    AND EXISTS(SELECT 1 FROM json_each(payload,'$.request_ids') WHERE value=?) LIMIT 1`, input.projectId, taskId)
  if (!rowValue) for (const requestId of input.requestIds || []) {
    rowValue = one<{ payload: string }>(`SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace LIKE 'storyboard-planning-task:%' AND json_valid(payload)
      AND EXISTS(SELECT 1 FROM json_each(payload,'$.request_ids') WHERE value=?) LIMIT 1`, input.projectId, requestId)
    if (rowValue) break
  }
  const state = safeJson(rowValue?.payload)
  const snapshot = state?.snapshot && typeof state.snapshot === 'object' ? state.snapshot as Record<string, unknown> : undefined
  const id = taskId || safeOperationId(snapshot?.id)
  const status = String(snapshot?.status || '')
  const terminal: OperationTerminalState | undefined = !snapshot ? undefined : statusTerminal(status)?.terminal || 'unknown'
  const resultObject = snapshot?.result && typeof snapshot.result === 'object' ? snapshot.result as Record<string, unknown> : undefined
  const scenes = Array.isArray(resultObject?.scenes) ? resultObject.scenes.length : undefined
  const inputFingerprint = safeFingerprint(snapshot?.input_key)
  const sourceFingerprint = safeFingerprint(snapshot?.source_signature) || safeFingerprint(resultObject?.source_signature)
  const modelTaskIds = id ? [`storyboard:${id}`] : []
  let trace: DomainFacts['trace']
  for (const modelTaskId of modelTaskIds) {
    if (!hasTable('model_request_tasks')) break
    const task = one<{ trace_context: string }>('SELECT trace_context FROM model_request_tasks WHERE id=? AND project_id=?', modelTaskId, input.projectId)
    trace = task ? traceFrom(safeJson(task.trace_context)) : undefined
    if (trace?.trace_id) break
  }
  return { ...(terminal ? { terminal } : {}), trace, modelTaskIds, ...(scenes !== undefined ? { resultCount: scenes } : {}),
    ...(sourceFingerprint ? { sourceFingerprint } : {}), ...(inputFingerprint ? { inputFingerprint } : {}),
    unknown: snapshot ? [] : ['storyboard_snapshot_unknown'] }
}

function canvasFacts(input: { runId?: string; projectId: string; operationResult?: Record<string, unknown> }): DomainFacts | undefined {
  const preparation = input.operationResult?.preparation && typeof input.operationResult.preparation === 'object'
    ? input.operationResult.preparation as Record<string, unknown> : undefined
  const runId = input.runId || safeOperationId(preparation?.run_id) || safeOperationId(input.operationResult?.run_id)
  if (!runId) return
  if (!hasTable('model_unit_checkpoints')) return { modelTaskIds: [], unknown: ['canvas_run_unavailable'] }
  let status: string | undefined, resultCount: number | undefined, inputFingerprint: string | undefined
  for (const rowValue of all<{ payload: string; identity_hash: string }>(`SELECT payload,identity_hash FROM model_unit_checkpoints WHERE project_id=? AND namespace LIKE 'canvas-preparation-runs:%'`, input.projectId)) {
    const manifest = safeJson(rowValue.payload)?.steps as Record<string, unknown> | undefined
    const value = manifest && typeof manifest.manifest === 'object' ? (manifest.manifest as Record<string, unknown>).value as Record<string, unknown> | undefined : undefined
    const runs = Array.isArray(value?.runs) ? value!.runs as Array<Record<string, unknown>> : []
    const found = runs.find(item => item.id === runId)
    if (found) { status = String(found.state || ''); const profiles = (found.plan as { profiles?: unknown[] } | undefined)?.profiles; resultCount = Array.isArray(profiles) ? profiles.length : undefined; inputFingerprint = safeFingerprint(rowValue.identity_hash); break }
  }
  const terminal: OperationTerminalState | undefined = !status ? undefined : statusTerminal(status)?.terminal || 'unknown'
  return { ...(terminal ? { terminal } : {}), ...(resultCount !== undefined ? { resultCount } : {}), ...(inputFingerprint ? { inputFingerprint } : {}), modelTaskIds: [],
    unknown: status === 'unknown' ? ['unknown_delivery'] : status ? [] : ['canvas_run_not_persisted'] }
}

function operationFacts(operationId: string | undefined, projectId: string) {
  if (!operationId || !hasTable('ai_operations')) return undefined
  return one<{ id: string; state: string; status_code: number | null; result: string | null; model_task_id: string | null; lease_until: number }>(
    'SELECT id,state,status_code,result,model_task_id,lease_until FROM ai_operations WHERE id=? AND project_id=?', operationId, projectId)
}

function businessFacts(operationId: string, projectId: string, aliases: string[]) {
  if (!one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='business_tasks'")) return undefined
  const direct = one<{ id: string; state: string; domain_task_id: string | null; model_task_ids: string; operation_ids: string; summary: string }>(
    `SELECT id,state,domain_task_id,model_task_ids,operation_ids,summary FROM business_tasks WHERE project_id=? AND (id=? OR domain_task_id IN (${aliases.map(() => '?').join(',') || 'NULL'})
      OR EXISTS(SELECT 1 FROM json_each(business_tasks.operation_ids) WHERE value=?)) ORDER BY created_at DESC LIMIT 1`,
    projectId, `operation:${operationId}`, ...aliases, operationId)
  return direct
}

function legacyModelFacts(modelTaskIds: string[], correlated: Set<string>, projectId: string) {
  const ids = [...new Set(modelTaskIds)].filter(Boolean)
  if (!ids.length || !one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='model_request_tasks'")) return { attempts: [] as OperationAttemptReconciliation[], settled: 0, count: 0 }
  let attempts: OperationAttemptReconciliation[] = []
  let count = 0, settled = 0
  for (const id of ids) {
    const task = one<{ id: string; trace_context: string }>('SELECT id,trace_context FROM model_request_tasks WHERE id=? AND project_id=?', id, projectId)
    if (!task) continue
    for (const item of all<{ id: string; state: string; metrics: string }>('SELECT id,state,metrics FROM model_request_attempts WHERE task_id=?', id)) {
      if (correlated.has(item.id)) continue
      count++
      if (item.state === 'settled') settled++
      let metrics: Record<string, unknown> = {}
      try { metrics = JSON.parse(item.metrics) as Record<string, unknown> } catch { /* categories only */ }
      const delivery = operationDeliveries.has(String(metrics.delivery)) ? String(metrics.delivery) : undefined
      const failure = operationFailureCodes.has(String(metrics.failure_reason)) ? String(metrics.failure_reason) : undefined
      attempts.push({ request_id: item.id, model_task_id: id, transport: safeOperationCode(metrics.transport_kind) || 'unknown',
        dispatch: 'unknown', settlement: item.state === 'settled' ? 'settled' : 'unknown', ...(delivery ? { delivery } : {}),
        model_success: false, metrics_only: item.state === 'settled', result_reused: false, ...(failure ? { failure } : {}),
        result_count: 0, reuse_count: 0, legacy: true })
    }
  }
  return { attempts, settled, count }
}

function operationLineage(resolved: OperationCorrelationRow): OperationCorrelationRow[] {
  const rows: OperationCorrelationRow[] = []
  const seen = new Set<string>()
  let current: OperationCorrelationRow | undefined = resolved
  while (current && !seen.has(current.id)) {
    rows.push(current); seen.add(current.id)
    current = current.parent_id ? row(current.parent_id) : undefined
  }
  return rows
}
function businessIdFor(domain: OperationDomain, rows: OperationCorrelationRow[], aliases: string[], operationResult: Record<string, unknown> | undefined, business: { domain_task_id: string | null } | undefined): string | undefined {
  const prefix = `${domain}:`
  const values = [...rows.map(item => item.id), ...aliases]
  const candidates = values.map(value => value.startsWith(prefix) ? value.slice(prefix.length) : undefined)
    .filter((value): value is string => !!value && !/:(?:recovery|subtask):/.test(value))
  if (domain === 'source') candidates.push(safeOperationId((operationResult as { id?: unknown } | undefined)?.id) || '')
  if (domain === 'storyboard' || domain === 'canvas') candidates.push(safeOperationId(business?.domain_task_id) || '')
  return candidates.find(value => safeOperationId(value))
}

export function reconcileOperationCorrelation(value: string): OperationReconciliation | undefined {
  initOperationCorrelation()
  const resolved = resolveOperationCorrelation(value)
  if (!resolved) return undefined
  const lineage = operationLineage(resolved)
  const aliases = [...new Set(lineage.flatMap(item => all<{ alias: string }>('SELECT alias FROM operation_correlation_aliases WHERE correlation_id=?', item.id).map(entry => entry.alias)))]
  const aliasOperationId = aliases.find(item => !!operationFacts(item, resolved.project_id))
  const root = lineage.at(-1)!
  const operationId = resolved.round_kind === 'business'
    ? resolved.operation_id || root.operation_id || aliasOperationId
    : resolved.operation_id || undefined
  const operation = operationFacts(operationId, resolved.project_id)
  const operationResult = safeJson(operation?.result)
  const business = businessFacts(operationId || root.id, resolved.project_id, aliases)
  const businessModelIds = business ? (() => { try { const parsed = JSON.parse(business.model_task_ids) as unknown; return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [] } catch { return [] } })() : []
  const identityRows = resolved.round_kind === 'business' ? lineage : [resolved]
  const identityAliases = resolved.round_kind === 'business' ? aliases
    : all<{ alias: string }>('SELECT alias FROM operation_correlation_aliases WHERE correlation_id=?', resolved.id).map(item => item.alias)
  const sourceId = businessIdFor('source', identityRows, identityAliases, operationResult, business)
  const directorId = businessIdFor('director', identityRows, identityAliases, operationResult, business)
  const storyboardId = businessIdFor('storyboard', identityRows, identityAliases, operationResult, business)
  const canvasId = businessIdFor('canvas', identityRows, identityAliases, operationResult, business)
  const domainFacts = resolved.domain === 'source' ? sourceFacts({ analysisId: sourceId, projectId: resolved.project_id, operationId: resolved.operation_id || undefined, operationResult })
    : resolved.domain === 'director' && resolved.stage === 'director_tool_draft' ? directorToolDraftFacts(resolved.id, resolved.project_id)
      : resolved.domain === 'director' ? directorFacts({ taskId: directorId, projectId: resolved.project_id, operationResult })
      : resolved.domain === 'storyboard' ? storyboardFacts({ taskId: storyboardId, projectId: resolved.project_id, requestIds: aliases.filter(item => item.startsWith('request:')).map(item => item.slice(8)), operationResult })
        : resolved.domain === 'canvas' ? canvasFacts({ runId: canvasId, projectId: resolved.project_id, operationResult })
          : undefined
  const correlated = counts(resolved.id)
  const familyIds = [resolved.id, ...all<{ id: string }>('SELECT id FROM operation_correlations WHERE parent_id=?', resolved.id).map(item => item.id)]
  const lineageDispatch = familyIds.reduce((sum, id) => sum + (id === resolved.id ? correlated.dispatch : counts(id).dispatch), 0)
  const correlatedIds = new Set(correlated.attempts.map(item => item.request_id))
  const modelTaskIds = [...new Set([resolved.model_task_id, root.model_task_id, operation?.model_task_id, ...(domainFacts?.modelTaskIds || []), ...businessModelIds].filter((item): item is string => !!item))]
  const legacy = legacyModelFacts(modelTaskIds, correlatedIds, resolved.project_id)
  const hasDomainAttempts = domainFacts?.attemptCount !== undefined
  const domainAttemptViews = domainFacts?.attempts || []
  const allAttempts = [...mergeAttemptViews(domainAttemptViews, correlated.attempts.map(attemptView)),
    ...(hasDomainAttempts ? [] : legacy.attempts)]
  const evidenceAttempts = allAttempts.filter(item => !item.legacy)
  const dispatch = evidenceAttempts.filter(item => item.dispatch === 'dispatched').length
  const settlement = evidenceAttempts.filter(item => item.settlement === 'settled').length
  const modelSuccess = evidenceAttempts.filter(item => item.model_success).length
  const metricsOnly = evidenceAttempts.filter(item => item.metrics_only).length
  const auxiliaryDispatch = evidenceAttempts.filter(item => item.dispatch === 'dispatched' && !['text', 'unknown'].includes(item.transport)).length
  const unknownDispatch = allAttempts.filter(item => item.dispatch === 'unknown').length
  const attemptReuse = evidenceAttempts.reduce((sum, item) => sum + item.reuse_count, 0)
  let terminal = resolved.terminal_state, terminalSource: OperationTerminalSource = resolved.terminal_source || 'correlation'
  if (resolved.persistence_state === 'failed' || resolved.confirmation_state === 'failed') { terminal = 'failed'; terminalSource = 'correlation' }
  else if (terminal === 'running' || terminal === 'unknown' && resolved.terminal_at === 0) {
    if (domainFacts?.terminal) { terminal = domainFacts.terminal; terminalSource = 'domain' }
    else if (operation) {
      terminal = operation.state === 'completed' ? operation.status_code && operation.status_code >= 400 ? 'failed' : 'succeeded'
        : operation.state === 'failed' ? 'failed' : operation.state === 'running' && operation.lease_until < Date.now() ? 'interrupted' : 'running'
      terminalSource = 'operation'
    }
    if (terminal === 'running' && resolved.runtime_id !== runtimeId) { terminal = 'interrupted'; terminalSource = 'runtime' }
  }
  if (terminal === 'running' && resolved.runtime_id !== runtimeId) { terminal = 'interrupted'; terminalSource = 'runtime' }
  const termination = operationTerminations.includes(resolved.termination) && resolved.termination !== 'unknown'
    ? resolved.termination : terminal === 'running' ? 'unknown' : operationTerminalMap[terminal as Exclude<OperationTerminalState, 'running'>] || 'unknown'
  const traceReasonValue = resolved.trace_reason || root.trace_reason
  const traceReason = operationTraceReasons.includes(traceReasonValue as typeof operationTraceReasons[number]) ? traceReasonValue : undefined
  const trace = resolved.trace_id || root.trace_id ? {
    name: 'ai_operation', state: 'present' as const,
    ...(traceReason ? { reason: traceReason } : {}),
    trace_id: resolved.trace_id || root.trace_id || undefined,
    ...(resolved.root_span_id || root.root_span_id ? { root_span_id: resolved.root_span_id || root.root_span_id || undefined } : {}) }
    : domainFacts?.trace?.trace_id ? { name: 'ai_operation', ...domainFacts.trace }
      : { name: 'ai_operation', state: resolved.trace_state === 'unknown' ? 'unknown' as const : resolved.trace_state,
        ...(traceReason ? { reason: traceReason } : {}) }
  const unknown = mergeOperationFacts(resolved.unknown_facts, domainFacts?.unknown, [])
  if (trace.state === 'unknown' || trace.state === 'absent') unknown.push('trace_correlation_unknown')
  if (!resolved.contract_version && !domainFacts?.contractVersion) unknown.push('contract_version_unknown')
  if (!resolved.validation_version && !domainFacts?.validationVersion) unknown.push('validation_version_unknown')
  if (!safeFingerprint(resolved.source_fingerprint) && !domainFacts?.sourceFingerprint) unknown.push('source_fingerprint_unknown')
  if (!safeFingerprint(resolved.input_fingerprint) && !domainFacts?.inputFingerprint) unknown.push('input_fingerprint_unknown')
  if (resolved.environment === 'unknown') unknown.push('environment_unknown')
  if (resolved.build_version === 'unknown') unknown.push('build_version_unknown')
  if (!resolved.package_version) unknown.push('package_version_unknown')
  if (legacy.count && !hasDomainAttempts) unknown.push('dispatch_evidence_missing')
  if (unknownDispatch) unknown.push('dispatch_evidence_missing')
  // Local reuse is real evidence of how a result was obtained, so a ready
  // business result with reused work is not a zero-dispatch success.
  const evidenceReuse = resolved.reuse_count || domainFacts?.reuseCount || attemptReuse
  if (terminal === 'succeeded' && resolved.model_expected === 1 && evidenceReuse === 0
    && dispatch === 0 && lineageDispatch === 0) unknown.push('zero_dispatch_success')
  if (terminal === 'interrupted' && resolved.runtime_id !== runtimeId) unknown.push('restart_unknown_outcome')
  if (terminal === 'partial') unknown.push('partial_result')
  let managedUnknownFacts: string[] = []
  if (domainFacts) {
    // Domain evidence and gaps belong to the persisted record as well as the
    // view. Only authoritative domain facts are written here; derived facts
    // such as environment/build/trace remain view-time so they can recover.
    const persistentDomainFacts = domainFacts.unknown.filter(fact => !/(?:_not_persisted|_unavailable|_snapshot_unknown)$/.test(fact))
    managedUnknownFacts = [
      ...(resolved.domain === 'source' && domainFacts.dispatchCount !== undefined ? ['provider_rejected', 'dispatch_evidence_missing'] : []),
      ...(resolved.domain === 'director' && domainFacts.terminal !== undefined ? ['candidate_ready', 'reply_completed'] : []),
      ...(resolved.domain === 'canvas' && domainFacts.terminal !== undefined ? ['unknown_delivery'] : []),
      ...(domainFacts.resultCount !== undefined ? ['result_count_unknown'] : []),
    ]
    recordOperationFacts(resolved.id, { contractVersion: domainFacts.contractVersion, validationVersion: domainFacts.validationVersion,
      sourceFingerprint: domainFacts.sourceFingerprint, inputFingerprint: domainFacts.inputFingerprint,
      resultCount: domainFacts.resultCount, reuseCount: domainFacts.reuseCount, replaceUnknownFacts: managedUnknownFacts,
      unknownFacts: [...persistentDomainFacts, ...(unknownDispatch ? ['dispatch_evidence_missing'] : [])] })
    if (domainFacts.trace?.trace_id && resolved.trace_state !== 'present') {
      recordOperationTrace(resolved.id, { trace_state: 'present', trace_id: domainFacts.trace.trace_id, root_span_id: domainFacts.trace.root_span_id })
    }
  }
  if (['running', 'unknown'].includes(resolved.terminal_state) && terminal !== 'running'
    && (terminalSource === 'domain' || terminalSource === 'operation')) {
    recordOperationOutcome(resolved.id, { terminalState: terminal, termination, observedAt: Date.now(), allowTerminalChange: true, terminalSource })
  }
  const persisted = row(resolved.id) || resolved
  const visibleUnknown = mergeOperationFacts(persisted.unknown_facts, unknown.filter(fact => !managedUnknownFacts.includes(fact)))
  const effectiveOperationId = operation?.id || resolved.operation_id || undefined
  return { id: resolved.id, project_id: resolved.project_id, domain: resolved.domain, ...(resolved.parent_id ? { parent_id: resolved.parent_id } : {}),
    round_kind: resolved.round_kind, round_index: resolved.round_index, ...(resolved.round_key ? { round_key: resolved.round_key } : {}),
    ...(effectiveOperationId ? { operation_id: effectiveOperationId } : {}), ...(resolved.business_task_id || business?.id ? { business_task_id: resolved.business_task_id || business?.id } : {}),
    ...(modelTaskIds.length ? { model_task_id: modelTaskIds[0] } : {}), environment: resolved.environment, build_version: resolved.build_version,
    ...(resolved.package_version ? { package_version: resolved.package_version } : {}),
    ...(resolved.contract_version || domainFacts?.contractVersion ? { contract_version: resolved.contract_version || domainFacts?.contractVersion } : {}),
    ...(resolved.validation_version || domainFacts?.validationVersion ? { validation_version: resolved.validation_version || domainFacts?.validationVersion } : {}),
    ...(safeFingerprint(resolved.source_fingerprint || domainFacts?.sourceFingerprint) ? { source_fingerprint: safeFingerprint(resolved.source_fingerprint || domainFacts?.sourceFingerprint) } : {}),
    ...(safeFingerprint(resolved.input_fingerprint || domainFacts?.inputFingerprint) ? { input_fingerprint: safeFingerprint(resolved.input_fingerprint || domainFacts?.inputFingerprint) } : {}),
    ...(resolved.stage ? { stage: resolved.stage } : {}), quota_source: resolved.quota_source, trace,
    terminal: { state: terminal, termination, source: terminalSource,
      business_success: terminal === 'succeeded' && resolved.confirmation_state !== 'failed' && resolved.persistence_state !== 'failed' },
    confirmation: resolved.confirmation_state, persistence: resolved.persistence_state,
    model: { attempt_count: allAttempts.length, dispatch_count: dispatch, settlement_count: settlement,
      model_success_count: modelSuccess, metrics_only_count: metricsOnly,
      auxiliary_dispatch_count: auxiliaryDispatch,
      unknown_dispatch_count: unknownDispatch,
      legacy_attempt_count: legacy.count, legacy_settled_count: legacy.settled,
      result_count: persisted.result_count, reuse_count: persisted.reuse_count || attemptReuse },
    attempts: allAttempts, links: operationCorrelationLinks(resolved.id), unknown_facts: visibleUnknown,
    history_facts: mergeOperationFacts(persisted.historical_facts), created_at: resolved.created_at, updated_at: persisted.updated_at }
}

export function operationCorrelationMetadataForTrace(value: string): OperationCorrelationMetadata | undefined {
  const result = reconcileOperationCorrelation(value)
  if (!result) return undefined
  return correlationMetadata({ operation_id: result.id, parent_operation_id: result.parent_id, business_task_id: result.business_task_id,
    model_task_id: result.model_task_id, domain: result.domain, round_kind: result.round_kind, round_index: result.round_index,
    environment: result.environment, build_version: result.build_version, package_version: result.package_version, contract_version: result.contract_version,
    validation_version: result.validation_version, source_fingerprint: result.source_fingerprint, input_fingerprint: result.input_fingerprint,
    stage: result.stage, quota_source: result.quota_source, trace_name: 'ai_operation',
    trace_state: result.trace.state, trace_reason: result.trace.reason, trace_id: result.trace.trace_id, root_span_id: result.trace.root_span_id,
    terminal_state: result.terminal.state, termination: result.terminal.termination, confirmation_state: result.confirmation,
    persistence_state: result.persistence, business_success: result.terminal.business_success, result_count: result.model.result_count,
    reuse_count: result.model.reuse_count, model_dispatch_count: result.model.dispatch_count, model_settlement_count: result.model.settlement_count,
    model_success_count: result.model.model_success_count, metrics_only_count: result.model.metrics_only_count, unknown_facts: result.unknown_facts })
}

export function listOperationCorrelations(projectId: string): OperationReconciliation[] {
  required<Project>('projects', projectId)
  initOperationCorrelation()
  if (!operationCorrelationAvailable()) return []
  return all<{ id: string }>('SELECT id FROM operation_correlations WHERE project_id=? ORDER BY created_at DESC,rowid DESC LIMIT 200', projectId)
    .map(item => reconcileOperationCorrelation(item.id)).filter((item): item is OperationReconciliation => !!item)
}

function domainForRoute(route: string): OperationDomain | undefined {
  const path = route.split('?')[0] || ''
  if (/\/script\/source\/analysis(?:\/|$)/.test(path)) return 'source'
  if (/\/script\/director\//.test(path)) return 'director'
  if (/\/script\/storyboard\//.test(path) || /\/storyboard\/clip\//.test(path)) return 'storyboard'
  if (/\/script\/canvas\/(?:prepare|recovery|discard|cancel)$/.test(path) || /\/visual-profiles\/analyze$/.test(path) || /\/canvases\/[^/]+\/node-proposals$/.test(path)) return 'canvas'
  if (/\/ai-operations\/[^/]+\/stop$/.test(path)) return 'other'
  return undefined
}

function quotaSourceForDomain(domain: OperationDomain): OperationQuotaSource {
  if (domain === 'director') return 'workflow'
  if (domain === 'source' || domain === 'storyboard' || domain === 'canvas') return 'task'
  return 'unknown'
}

function stageForRoute(domain: OperationDomain, route: string) {
  const path = route.split('?')[0] || ''
  if (domain === 'source') return /retry|request-recovery|pause/.test(path) ? 'source_recovery' : 'source_analysis'
  if (domain === 'director') return /tool-drafts\//.test(path) ? 'director_tool_draft' : /continue|cancel/.test(path) ? 'director_recovery' : 'director_creation'
  if (domain === 'storyboard') return /resume|cancel/.test(path) ? 'storyboard_recovery' : /clip/.test(path) ? 'clip_storyboard' : 'storyboard_planning'
  if (domain === 'other') return /ai-operations\/[^/]+\/stop$/.test(path) ? 'operation_stop' : 'other'
  if (/\/script\/canvas\/(?:recovery|discard|cancel)$/.test(path)) return 'canvas_recovery'
  return /visual-profiles/.test(path) ? 'visual_organization' : /node-proposals/.test(path) ? 'canvas_adjustment' : 'canvas_preparation'
}

function projectIdForRequest(request: FastifyRequest): string | undefined {
  const direct = /^\/api\/projects\/([^/]+)(?:\/|$)/.exec(request.url)
  if (direct) return decodeURIComponent(direct[1]!)
  const stop = /^\/api\/ai-operations\/([^/]+)\/stop$/.exec(request.url)
  if (!stop) return undefined
  const operation = safeOperationId(decodeURIComponent(stop[1]!))
  return operation ? (one<{ project_id: string }>('SELECT project_id FROM ai_operations WHERE id=?', operation)?.project_id) : undefined
}

function bodyValue(request: FastifyRequest): Record<string, unknown> {
  return request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {}
}

function stableRequestId(domain: OperationDomain, request: FastifyRequest, headerId?: string): { id: string; operationId?: string; parentId?: string; roundKind: OperationRoundKind } | undefined {
  const body = bodyValue(request), params = (request.params || {}) as Record<string, unknown>
  const task = body.task && typeof body.task === 'object' ? body.task as Record<string, unknown> : undefined
  const recovery = /retry|request-recovery|pause/.test(request.url) || /continue|cancel/.test(request.url) || /resume/.test(request.url)
    || body.restart_from_run_id !== undefined || body.prepare_current_from_run_id !== undefined || body.retry_unit !== undefined || body.retry_units !== undefined
    || /\/script\/canvas\/(?:recovery|discard|cancel)$/.test(request.url)
  if (domain === 'source') {
    const analysisId = safeOperationId(body.analysis_id)
    if (analysisId) return { id: `source:${analysisId}`, parentId: `source:${analysisId}`, roundKind: recovery ? 'recovery' : 'business' }
  }
  if (domain === 'director') {
    if (/\/script\/director\/generation-progress\/discard$/.test(request.url)) {
      const key = safeOperationId(body.checkpoint_key) || randomUUID()
      return { id: `director-progress:${key}:discard`, roundKind: 'business' }
    }
    const resolutionId = safeOperationId(params.resolutionId)
    if (resolutionId && /\/script\/director\/resolutions\/[^/]+\/discard$/.test(request.url)) {
      return { id: `director-resolution:${resolutionId}:discard`, roundKind: 'business' }
    }
    const draftId = safeOperationId(params.draftId)
    if (draftId) {
      const action = /\/tool-drafts\/[^/]+\/(commit|discard)$/.exec(request.url)?.[1] || 'view'
      return { id: `director-draft:${draftId}:${action}`, roundKind: 'business' }
    }
    const taskId = safeOperationId(params.taskId) || safeOperationId(task?.id)
    if (taskId) return { id: `director:${taskId}`, parentId: `director:${taskId}`, roundKind: recovery ? 'recovery' : 'business' }
  }
  if (domain === 'storyboard') {
    const clipAction = /\/storyboard\/clip\/(commit|canvas)$/.exec(request.url)?.[1]
    if (clipAction) {
      const clipId = safeOperationId(body.request_id) || safeOperationId(body.design_id) || randomUUID()
      return { id: `storyboard-clip:${clipId}:${clipAction}`, roundKind: 'business' }
    }
    const taskId = safeOperationId(params.taskId)
    if (taskId) return { id: `storyboard:${taskId}`, parentId: `storyboard:${taskId}`, roundKind: recovery ? 'recovery' : 'business' }
    const requestId = safeOperationId(body.request_id)
    if (requestId) return { id: `storyboard:${requestId}`, parentId: `storyboard:${requestId}`, roundKind: recovery ? 'recovery' : 'business' }
  }
  if (domain === 'canvas') {
    const runId = safeOperationId(body.run_id) || safeOperationId(body.restart_from_run_id) || safeOperationId(body.prepare_current_from_run_id)
    const requestId = safeOperationId(body.request_id)
    if (runId) return { id: `canvas:${runId}`, parentId: `canvas:${runId}`, roundKind: recovery ? 'recovery' : 'business' }
    if (requestId) return { id: `canvas:${requestId}`, roundKind: 'business' }
  }
  if (domain === 'other') {
    const operationId = safeOperationId(params.operationId)
    if (operationId) return { id: operationId, parentId: operationId, roundKind: 'recovery' }
  }
  if (headerId) return { id: headerId, operationId: headerId, roundKind: 'business' }
  return { id: randomUUID(), roundKind: 'business' }
}

function idsFromPayload(domain: OperationDomain, payload: Record<string, unknown>): string[] {
  const values: unknown[] = [payload.id, payload.task_id, payload.run_id, payload.analysis_id,
    payload.task && typeof payload.task === 'object' ? (payload.task as Record<string, unknown>).id : undefined,
    payload.preparation && typeof payload.preparation === 'object' ? (payload.preparation as Record<string, unknown>).run_id : undefined]
  return [...new Set(values.map(safeOperationId).filter((item): item is string => !!item))].map(id => `${domain}:${id}`)
}

type RouteSemantics = {
  terminal: boolean; propagate: boolean; allowTerminalChange: boolean; prepare: boolean;
  directorTask: boolean; stream: boolean; discard: boolean; proposal?: boolean
}

/** Route semantics are code-owned. A generic POST prefix must never turn an
 * acknowledgement, a query or a draft candidate into a completed business task. */
function routeSemantics(route: string): RouteSemantics | undefined {
  const path = route.split('?')[0] || ''
  const base = { terminal: true, propagate: true, allowTerminalChange: false, prepare: false, directorTask: false, stream: false, discard: false }
  if (/\/script\/source\/analysis\/request-recovery\/prepare$/.test(path)) return { ...base, propagate: false, prepare: true }
  if (/\/script\/source\/analysis\/(?:request-recovery|request-recovery\/reconcile|retry|pause)$/.test(path)) return { ...base, allowTerminalChange: true }
  if (/\/script\/source\/analysis$/.test(path)) return base
  if (/\/script\/director\//.test(path)) {
    if (/\/director\/(?:generation-progress|resolutions\/[^/]+)\/discard$/.test(path)) return { ...base, directorTask: false }
    if (/\/tool-drafts\/[^/]+\/(?:commit|discard)$/.test(path)) return { ...base, directorTask: false }
    if (/\/tasks\/[^/]+\/discard-draft$/.test(path)) return { ...base, terminal: false, propagate: false, directorTask: true, discard: true }
    if (/\/tasks\/[^/]+\/cancel$/.test(path)) return { ...base, directorTask: true }
    if (/\/tasks\/[^/]+\/continue$/.test(path)) return { ...base, allowTerminalChange: true, directorTask: true }
    if (/\/chat\/stream$/.test(path)) return { ...base, directorTask: true, stream: true }
    if (/\/tasks\/[^/]+\/stream$/.test(path)) return { ...base, terminal: false, propagate: false, directorTask: true, stream: true }
    return { ...base, directorTask: true }
  }
  if (/\/storyboard\/clip\/commit$/.test(path)) return { ...base, allowTerminalChange: true, directorTask: false }
  if (/\/storyboard\/clip\/canvas$/.test(path)) return { ...base, terminal: true, propagate: false, directorTask: false }
  if (/\/script\/storyboard\/(?:tasks|tasks\/[^/]+\/(?:resume|cancel)|tasks\/cancel-request|plan|review|repair|commit|canvas)$/.test(path) || /\/storyboard\/clip\/(?:plan|review)$/.test(path)) {
    return { ...base, allowTerminalChange: /resume|cancel|commit|canvas/.test(path) }
  }
  if (/\/script\/canvas\/(?:recovery|discard|cancel)$/.test(path)) return { ...base, terminal: false, propagate: false }
  if (/\/script\/canvas\/prepare$/.test(path)) return { ...base, allowTerminalChange: true }
  if (/\/visual-profiles\/analyze$/.test(path)) return { ...base, allowTerminalChange: true }
  if (/\/canvases\/[^/]+\/node-proposals$/.test(path)) return { ...base, allowTerminalChange: true, proposal: true }
  if (/\/ai-operations\/[^/]+\/stop$/.test(path)) return { ...base, terminal: false, propagate: false }
  return undefined
}

function stableKeysFrom(value: Record<string, unknown> | undefined): StableKeys {
  if (!value) return {}
  const nested = (item: unknown) => item && typeof item === 'object' ? item as Record<string, unknown> : undefined
  const result = nested(value.result), snapshot = nested(value.snapshot), snapshotResult = nested(snapshot?.result)
  const signature = [value.signature, result?.signature, snapshot?.signature, snapshotResult?.signature]
    .find(item => typeof item === 'string' && /^[a-f0-9]{64}$/.test(item)) as string | undefined
  const toolDraft = nested(value.tool_draft), draft = nested(value.draft)
  const draftId = [value.tool_draft_id, toolDraft?.id, draft?.id].find(item => typeof item === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(item)) as string | undefined
  const designId = [value.design_id, result?.design_id, snapshot?.design_id].find(item => typeof item === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(item)) as string | undefined
  const shots = Array.isArray(value.shots) ? value.shots : Array.isArray(result?.shots) ? result.shots : []
  const shotIds = [...new Set([...(Array.isArray(value.shot_ids) ? value.shot_ids : []), ...shots.map(item => nested(item)?.id)]
    .filter((item): item is string => typeof item === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(item)))].sort()
  const clipId = [value.request_id, value.design_id].find(item => typeof item === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(item)) as string | undefined
  // Candidate identity is the plan operation that produced this exact output,
  // echoed by the page through review and commit. Input fields alone cannot
  // distinguish two plans with identical requests but different shots.
  const clipPlanOperationId = safeOperationId(value.plan_operation_id)
  return { ...(signature ? { signature } : {}), ...(designId ? { designId } : {}), ...(shotIds.length ? { shotIds } : {}),
    ...(draftId ? { draftId } : {}), ...(clipId ? { clipId } : {}), ...(clipPlanOperationId ? { clipPlanOperationId } : {}) }
}
function payloadVersion(value: unknown): string | undefined {
  return safeOperationVersion(typeof value === 'number' ? String(value) : value)
}

function payloadReuse(payload: Record<string, unknown>): number | undefined {
  const explicit = safeOperationCount(payload.reuse_count)
  if (explicit !== undefined) return explicit
  return payload.replayed === true || payload.cache_hit === true || payload.local_reuse === true ? 1 : undefined
}

/** Actual local-validation workload reported by source recovery. It is not
 * the idempotent `reused` receipt: a repeated request does no new work. */
function localValidationReuse(payload: Record<string, unknown>): number | undefined {
  const analysis = payload.analysis && typeof payload.analysis === 'object' ? payload.analysis as Record<string, unknown> : undefined
  const local = analysis?.local_validation && typeof analysis.local_validation === 'object' ? analysis.local_validation as Record<string, unknown> : undefined
  return safeOperationCount(local?.reused_tasks)
}

function expectsResultCount(route: string): boolean {
  const path = route.split('?')[0] || ''
  return /\/script\/storyboard\/(?:plan|review|repair)$/.test(path) || /\/storyboard\/clip\/(?:plan|review)$/.test(path)
}

function businessResultCount(payload: Record<string, unknown> | undefined): number | undefined {
  if (!payload) return
  const nested = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  for (const value of [payload.created_shots, payload.result_count]) { const count = safeOperationCount(value); if (count !== undefined) return count }
  for (const list of [payload.shots, payload.scenes, payload.documents, payload.artifacts,
    nested(payload.tool_draft)?.documents, nested(payload.draft)?.documents, nested(payload.draft)?.artifacts,
    nested(payload.result)?.documents, nested(payload.result)?.scenes])
    if (Array.isArray(list)) return list.length
}

/** Count distinct candidate documents kept in the project generation
 * checkpoint for this task and expose the checkpoint's source fingerprint.
 * Accepted formal artifacts are never counted here. */
function checkpointFacts(projectId: string, taskId: string): { resultCount?: number; sourceFingerprint?: string } {
  if (!hasTable('script_generation_checkpoints')) return {}
  const row = one<{ payload: string }>('SELECT payload FROM script_generation_checkpoints WHERE project_id=?', projectId)
  const state = safeJson(row?.payload)
  const steps = state?.steps && typeof state.steps === 'object' ? state.steps as Record<string, { value?: unknown }> : undefined
  if (!steps) return {}
  const source = steps['progress:source']?.value as { task_id?: unknown; source_version?: unknown } | undefined
  // The checkpoint must be bound to this exact durable task. Historical
  // checkpoints without a task id cannot prove this round's facts.
  if (!source || typeof source.task_id !== 'string' || source.task_id !== taskId) return {}
  const documents = new Set<string>()
  for (const [key, entry] of Object.entries(steps)) {
    if (key !== 'draft' && key !== 'draft:whole' && !/^work:(?:document:)?[^/]+\/draft$/.test(key)) continue
    const value = entry?.value
    const artifacts = value && typeof value === 'object' ? (value as { artifacts?: unknown }).artifacts : undefined
    if (!Array.isArray(artifacts)) continue
    for (const artifact of artifacts) if (artifact && typeof artifact === 'object') {
      const item = artifact as { artifact_type?: unknown; episode_number?: unknown }
      if (typeof item.artifact_type === 'string') documents.add(`${item.artifact_type}:${safeOperationCount(item.episode_number) || 0}`)
    }
  }
  const sourceFingerprint = safeFingerprint(source.source_version)
  return { ...(documents.size ? { resultCount: documents.size } : {}), ...(sourceFingerprint ? { sourceFingerprint } : {}) }
}

function stableCanvasKey(keys: StableKeys): string | undefined {
  if (keys.designId) return `design:${keys.designId}`
  if (keys.shotIds?.length) return `shots:${keys.shotIds.join(',')}`
}
type StableLinkGaps = { clipPlanMissing?: boolean; clipPlanAmbiguous?: boolean }
function recordStableLinks(target: OperationCorrelationRow, route: string, keys: StableKeys, options: { replayed?: boolean } = {}): StableLinkGaps {
  const path = route.split('?')[0] || '', gaps: StableLinkGaps = {}
  if (keys.signature) {
    const commit = /\/script\/storyboard\/commit$/.test(path)
    const plan = /\/script\/storyboard\/(?:tasks|plan)$/.test(path)
    const review = /\/script\/storyboard\/review$/.test(path)
    const repair = /\/script\/storyboard\/repair$/.test(path)
    if (plan) recordOperationKey(target.id, 'storyboard_plan', keys.signature)
    if (review || repair) recordOperationKey(target.id, review ? 'storyboard_review_plan' : 'storyboard_repair_plan', keys.signature)
    if (commit) recordOperationKey(target.id, 'storyboard_commit_plan', keys.signature)
    if (commit || review || repair) for (const source of operationCorrelationsByKey(target.project_id, 'storyboard_plan', keys.signature)) {
      recordOperationLink(target.id, source, commit ? 'storyboard_commit_plan' : review ? 'storyboard_review_plan' : 'storyboard_repair_plan', keys.signature)
    }
  }
  if (keys.draftId) {
    if (/\/script\/director\/(?:chat|chat\/stream)$/.test(path)) recordOperationKey(target.id, 'director_tool_draft', keys.draftId)
    if (/\/script\/director\/tool-drafts\/[^/]+\/(?:commit|discard)$/.test(path)) {
      for (const source of operationCorrelationsByKey(target.project_id, 'director_tool_draft', keys.draftId)) {
        recordOperationLink(target.id, source, 'director_tool_draft', keys.draftId)
      }
    }
  }
  if (/\/storyboard\/clip\/plan$/.test(path)) {
    // The plan operation is the candidate identity; its own id is authoritative
    // even when an older response did not echo it.
    recordOperationKey(target.id, 'storyboard_clip_plan', keys.clipPlanOperationId || target.id)
  } else if (/\/storyboard\/clip\/(?:review|commit)$/.test(path)) {
    const planId = keys.clipPlanOperationId, commit = /\/commit$/.test(path)
    if (!planId) gaps.clipPlanMissing = true
    else if (commit && options.replayed) {
      // A replay writes nothing: the saved design keeps the candidate it
      // adopted, and the plan echoed by this page is only a receipt.
      if (!operationCorrelationLinks(target.id).some(link => link.kind === 'storyboard_clip_adopt')) gaps.clipPlanMissing = true
    } else {
      // Only a plan that actually registered this operation id may be the
      // candidate source; resolving an arbitrary operation id is a guess.
      const sources = operationCorrelationsByKey(target.project_id, 'storyboard_clip_plan', planId)
        .filter(id => resolveOperationCorrelation(id)?.project_id === target.project_id)
      if (sources.length > 1) gaps.clipPlanAmbiguous = true
      else if (!sources.length) gaps.clipPlanMissing = true
      else recordOperationLink(target.id, sources[0], commit ? 'storyboard_clip_adopt' : 'storyboard_clip_review', planId)
    }
  }
  if (keys.clipId) {
    if (/\/storyboard\/clip\/commit$/.test(path)) recordOperationKey(target.id, 'storyboard_clip_design', keys.clipId)
    if (/\/storyboard\/clip\/canvas$/.test(path)) {
      for (const commit of operationCorrelationsByKey(target.project_id, 'storyboard_clip_design', keys.clipId)) {
        recordOperationLink(target.id, commit, 'storyboard_clip_design', keys.clipId)
      }
    }
  }
  const canvasKey = stableCanvasKey(keys)
  if (!canvasKey) return gaps
  if (/\/script\/storyboard\/commit$/.test(path)) recordOperationKey(target.id, 'canvas_handoff_commit', canvasKey)
  if (/\/script\/storyboard\/canvas$/.test(path)) for (const commit of operationCorrelationsByKey(target.project_id, 'canvas_handoff_commit', canvasKey)) {
    recordOperationLink(target.id, commit, 'canvas_handoff_commit', canvasKey)
  }
  return gaps
}

function isActionOnlyRoute(route: string) {
  const path = route.split('?')[0] || ''
  return /\/script\/director\/tool-drafts\/[^/]+\/(?:commit|discard)$/.test(path) || /\/script\/canvas\/commit$/.test(path)
}

function isNonModelRoute(route: string, url: string) {
  const path = route.split('?')[0] || ''
  return isWriteReceiptRoute(route) || /\/script\/director\/tool-drafts\/[^/]+\/(?:commit|discard)$/.test(path)
    || /\/script\/director\/(?:generation-progress|resolutions\/[^/]+)\/discard$/.test(path)
    || /\/storyboard\/clip\/(?:commit|canvas)$/.test(path)
    || /\/script\/canvas\/(?:recovery|discard|cancel)$/.test(path) || /\/ai-operations\/[^/]+\/stop$/.test(url)
}

function isWriteReceiptRoute(route: string) {
  const path = route.split('?')[0] || ''
  return /\/script\/storyboard\/(?:commit|canvas)$/.test(path) || /\/script\/canvas\/commit$/.test(path)
    || /\/storyboard\/clip\/commit$/.test(path)
    || /\/script\/director\/tool-drafts\/[^/]+\/commit$/.test(path)
}

function statusTerminal(status: string): { terminal: OperationTerminalState; termination: OperationTermination } | undefined {
  if (['succeeded', 'completed', 'complete', 'ready', 'saved', 'committed'].includes(status)) return { terminal: 'succeeded', termination: 'completed' }
  if (status === 'discarded') return { terminal: 'cancelled', termination: 'cancelled' }
  if (status === 'failed') return { terminal: 'failed', termination: 'failed' }
  if (status === 'cancelled') return { terminal: 'cancelled', termination: 'cancelled' }
  if (status === 'partial') return { terminal: 'partial', termination: 'partial' }
  if (['paused', 'interrupted'].includes(status)) return { terminal: 'interrupted', termination: 'unknown' }
  if (status === 'unknown' || status === 'stopped') return { terminal: 'unknown', termination: 'unknown' }
  if (['queued', 'running', 'idle', 'pending', 'preparing', 'generating', 'reviewing', 'repairing', 'rechecking'].includes(status)) return { terminal: 'running', termination: 'unknown' }
  return undefined
}

/** Two independent review endpoints return their conclusion as a top-level
 * `status`. The route is part of the contract; a generic top-level status on
 * unrelated routes must never be interpreted as a business terminal. */
function reviewConclusion(route: string, payload: Record<string, unknown> | undefined): { terminal: OperationTerminalState; termination: OperationTermination; unknownFacts?: string[] } | undefined {
  const path = route.split('?')[0] || ''
  if (!/\/script\/storyboard\/review$/.test(path) && !/\/storyboard\/clip\/review$/.test(path)) return
  const status = String(payload?.status || '')
  if (['passed', 'warnings'].includes(status)) return { terminal: 'succeeded', termination: 'completed', unknownFacts: ['candidate_ready'] }
  if (status === 'needs_work') return { terminal: 'partial', termination: 'partial', unknownFacts: ['candidate_needs_work'] }
  if (status === 'inconclusive') return { terminal: 'partial', termination: 'partial', unknownFacts: ['review_inconclusive'] }
  if (status === 'review_inconclusive_needs_user') return { terminal: 'partial', termination: 'partial', unknownFacts: ['review_inconclusive_needs_user'] }
  if (status === 'review_inconclusive_no_action') return { terminal: 'partial', termination: 'partial', unknownFacts: ['review_inconclusive_no_action'] }
}

function clipCanvasConclusion(route: string, payload: Record<string, unknown> | undefined): { terminal: OperationTerminalState; termination: OperationTermination; unknownFacts?: string[] } | undefined {
  const path = route.split('?')[0] || ''
  if (!/\/storyboard\/clip\/canvas$/.test(path) || !payload) return
  return { terminal: 'succeeded', termination: 'completed', unknownFacts: ['canvas_handoff_completed', 'canvas_nodes_not_confirmed'] }
}

function directorDiscardConclusion(route: string, payload: Record<string, unknown> | undefined): { terminal: OperationTerminalState; termination: OperationTermination; unknownFacts?: string[] } | undefined {
  const path = route.split('?')[0] || ''
  if (!/\/script\/director\/(?:generation-progress|resolutions\/[^/]+)\/discard$/.test(path)) return
  if (payload?.discarded === true) return { terminal: 'cancelled', termination: 'cancelled', unknownFacts: [] }
}

function terminalFromPayload(statusCode: number, payload: Record<string, unknown> | undefined,
  aborted: boolean, semantics: RouteSemantics): { terminal: OperationTerminalState; termination: OperationTermination; unknownFacts?: string[] } | undefined {
  if (aborted || statusCode === 499) return { terminal: 'cancelled', termination: 'cancelled' }
  if (statusCode >= 400) return { terminal: 'failed', termination: 'failed' }
  if (!payload) return
  const nested = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  const analysisStatus = String(nested(payload.analysis)?.status || nested(payload.analysis)?.phase || '')
  const recovery = nested(payload.recovery)
  const recoveryOutcome = String(recovery?.outcome || '')
  const recoveryPhase = String(recovery?.phase || '')
  const directStatus = String(payload.status || nested(payload.task)?.status || nested(payload.snapshot)?.status
    || nested(payload.preparation)?.state || payload.state || '')
  // A known failure, cancel or pause is retained even when a preparation
  // response is otherwise HTTP 200. This is a business fact, not success.
  const failed = statusTerminal(analysisStatus)
  if (failed && ['failed', 'cancelled', 'partial', 'interrupted'].includes(failed.terminal)) return failed
  if (recoveryOutcome === 'completed') {
    if (analysisStatus === 'ready' || analysisStatus === '') return { terminal: 'succeeded', termination: 'completed' }
    return statusTerminal(analysisStatus) || { terminal: 'unknown', termination: 'unknown', unknownFacts: ['recovery_result_unverified'] }
  }
  if (recoveryOutcome === 'running' || recoveryPhase === 'local_recovery' || recoveryPhase === 'queued') return { terminal: 'running', termination: 'unknown' }
  if (recoveryOutcome === 'risk_required' || recoveryPhase === 'awaiting_risk') {
    return { terminal: 'interrupted', termination: 'unknown', unknownFacts: ['recovery_awaiting_confirmation'] }
  }
  if (recoveryOutcome === 'stopped' || recoveryPhase === 'stopped') {
    const known = statusTerminal(analysisStatus)
    if (known && ['failed', 'cancelled', 'interrupted', 'partial'].includes(known.terminal)) return known
    if (analysisStatus === 'ready') return statusTerminal(analysisStatus)
    if (['queued', 'running'].includes(analysisStatus)) return { terminal: 'running', termination: 'unknown' }
    return { terminal: 'unknown', termination: 'unknown', unknownFacts: ['recovery_stopped_without_business_result'] }
  }
  const reviewStatus = String(nested(payload.directing_review)?.status
    || nested(nested(payload.result)?.directing_review)?.status || '')
  if (['passed', 'warnings'].includes(reviewStatus)) return { terminal: 'succeeded', termination: 'completed', unknownFacts: ['candidate_ready'] }
  if (reviewStatus === 'needs_work') return { terminal: 'partial', termination: 'partial', unknownFacts: ['candidate_needs_work'] }
  if (reviewStatus === 'inconclusive') return { terminal: 'partial', termination: 'partial', unknownFacts: ['review_inconclusive'] }
  if (reviewStatus === 'review_inconclusive_needs_user') return { terminal: 'partial', termination: 'partial', unknownFacts: ['review_inconclusive_needs_user'] }
  if (reviewStatus === 'review_inconclusive_no_action') return { terminal: 'partial', termination: 'partial', unknownFacts: ['review_inconclusive_no_action'] }
  const direct = statusTerminal(directStatus)
  if (direct) return direct
  // No explicit business status: a 2xx response is only an API receipt. Do not
  // turn it into success or parent completion.
  if (semantics.directorTask) {
    const outcome = nested(payload.execution)?.outcome
    const kind = String(nested(outcome)?.kind || '')
    if (payload.tool_draft || payload.draft || ['draft', 'partial', 'review', 'question', 'next_step'].includes(kind)) {
      return { terminal: 'unknown', termination: 'unknown', unknownFacts: ['candidate_awaiting_confirmation'] }
    }
  }
  return
}

function requestRejectionCode(payload: Record<string, unknown>): string {
  const code = safeOperationCode(payload.code)
  return code || 'request_rejected'
}

function controlFromPayload(route: string, payload: Record<string, unknown>): { terminalState?: OperationTerminalState; termination?: OperationTermination; unknownFacts: string[] } | undefined {
  const path = route.split('?')[0] || ''
  const nested = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  if (/\/script\/canvas\/cancel$/.test(path)) {
    const state = String(nested(payload.preparation)?.state || '')
    if (state === 'cancelled') return { terminalState: 'cancelled', termination: 'cancelled', unknownFacts: ['cancel_confirmed'] }
    return { terminalState: 'unknown', termination: 'unknown', unknownFacts: ['cancel_requested', 'remote_cancellation_unknown'] }
  }
  if (/\/script\/canvas\/discard$/.test(path)) return { terminalState: 'unknown', termination: 'unknown', unknownFacts: ['run_discarded'] }
  if (/\/script\/canvas\/recovery$/.test(path)) return { terminalState: 'unknown', termination: 'unknown', unknownFacts: ['recovery_queried'] }
  if (/\/script\/storyboard\/tasks\/cancel-request$/.test(path)) {
    if (payload.cancelled === true) return { terminalState: 'cancelled', termination: 'cancelled', unknownFacts: ['cancel_confirmed'] }
    return { terminalState: 'unknown', termination: 'unknown', unknownFacts: ['cancel_unconfirmed'] }
  }
  if (/\/ai-operations\/[^/]+\/stop$/.test(path)) {
    if (payload.stopped === true) return { terminalState: 'unknown', termination: 'unknown', unknownFacts: ['local_stop_requested', 'remote_cancellation_unknown'] }
    return { unknownFacts: ['stop_unavailable'] }
  }
}

function directorTaskIdFor(request: FastifyRequest, target: OperationCorrelationRow): string | undefined {
  const params = (request.params || {}) as Record<string, unknown>, body = bodyValue(request)
  const task = body.task && typeof body.task === 'object' ? body.task as Record<string, unknown> : undefined
  return safeOperationId(params.taskId) || safeOperationId(task?.id)
    || (target.id.startsWith('director:') ? target.id.slice(9) : undefined)
    || (target.parent_id?.startsWith('director:') ? target.parent_id.slice(9) : undefined)
}

function directorSnapshotStatus(taskId: string): string | undefined {
  if (!one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='script_director_tasks'")) return
  const row = one<{ status: string; snapshot: string }>('SELECT status,snapshot FROM script_director_tasks WHERE id=?', taskId)
  if (!row) return
  try { const snapshot = JSON.parse(row.snapshot) as { status?: unknown }; return typeof snapshot.status === 'string' ? snapshot.status : row.status }
  catch { return row.status }
}

function linkBusinessTask(correlationId: string, projectId: string, operationId: string | undefined, aliases: string[]) {
  if (!one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='business_tasks'")) return
  const business = businessFacts(operationId || correlationId, projectId, aliases)
  if (!business) return
  db.prepare('UPDATE operation_correlations SET business_task_id=coalesce(business_task_id,?),updated_at=? WHERE id=?').run(business.id, now(), correlationId)
}

function safe(work: () => void) {
  try { work() } catch { /* Observation never owns business execution. */ }
}

function observeDirectorStream(reply: { raw: { write: (...args: any[]) => any; once: (event: string, listener: () => void) => unknown; writableEnded?: boolean } }, target: OperationCorrelationRow, durable: () => boolean) {
  if (typeof reply.raw.write !== 'function' || typeof reply.raw.once !== 'function') return
  let done = false, failed = false, buffer = ''
  const record = (event: Record<string, unknown>) => {
    const type = String(event.type || '')
    if (type === 'done') {
      done = true
      const keys = stableKeysFrom(event)
      if (keys.draftId) recordOperationKey(target.id, 'director_tool_draft', keys.draftId)
      // A durable task owns the business terminal. Its done event is only a
      // candidate/UI receipt: the status write may still fail after this event.
      if (durable()) return
      recordOperationOutcome(target.id, { terminalState: 'succeeded', termination: 'completed', confirmation: 'not_requested',
        persistence: 'not_requested', propagate: false, ...(businessResultCount(event) !== undefined ? { resultCount: businessResultCount(event) } : {}),
        ...(payloadVersion(event.classification_version) ? { validationVersion: payloadVersion(event.classification_version) } : {}),
        unknownFacts: keys.draftId ? ['candidate_ready'] : ['reply_completed'] })
    } else if (type === 'error') {
      failed = true
      const status = statusTerminal(String(event.task_status || ''))
      if (status?.terminal === 'succeeded') return
      const knownFailure = status && ['failed', 'cancelled', 'interrupted', 'partial'].includes(status.terminal)
      recordOperationOutcome(target.id, { terminalState: knownFailure ? status!.terminal : 'failed',
        termination: knownFailure ? status!.termination : 'failed', propagate: false, unknownFacts: ['stream_error'] })
    }
  }
  const inspect = (chunk: unknown) => {
    try {
      buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
      const lines = buffer.split('\n'); buffer = lines.pop() || ''
      for (const line of lines) {
        if (!line.startsWith('data:')) continue
        const value: unknown = JSON.parse(line.slice(5).trim())
        if (value && typeof value === 'object' && !Array.isArray(value)) record(value as Record<string, unknown>)
      }
    } catch { /* Never parse or retain response text beyond fixed event fields. */ }
  }
  const write = reply.raw.write.bind(reply.raw)
  reply.raw.write = ((chunk: unknown, ...args: unknown[]) => { inspect(chunk); return write(chunk, ...args) })
  reply.raw.once('close', () => {
    if (done || failed) return
    if (durable()) { recordOperationOutcome(target.id, { propagate: false, historicalFacts: ['stream_view_disconnected'] }); return }
    // A viewer that goes away before the server ends the response is an
    // explicit cancellation, not an unknown execution. A clean close still
    // has no done/error receipt and remains unknown in onResponse.
    if (!reply.raw.writableEnded) recordOperationOutcome(target.id, { terminalState: 'cancelled', termination: 'cancelled', propagate: false })
  })
}

export function registerOperationCorrelation(app: FastifyInstance) {
  initOperationCorrelation()
  app.addHook('preHandler', (request, reply, done) => {
    try {
      const route = request.routeOptions.url || request.url
      if (request.method !== 'POST') return done()
      const domain = domainForRoute(route)
      const semantics = routeSemantics(route)
      if (!domain || !semantics) return done()
      const projectId = projectIdForRequest(request)
      if (!projectId) return done()
      const headerValue = request.headers[aiOperationHeader]
      const headerId = safeOperationId(Array.isArray(headerValue) ? headerValue[0] : headerValue)
      const stable = stableRequestId(domain, request, headerId)!
      const creation = { created: false }
      let correlation: OperationCorrelationRow | undefined
      if (stable.parentId) {
        const parent = resolveOperationCorrelation(stable.parentId, projectId)
        if (parent && stable.roundKind !== 'business') {
          correlation = beginOperationRound(parent.id, { domain, operationId: headerId, stage: stageForRoute(domain, route),
            roundKind: stable.roundKind, roundKey: safeOperationId(`${domain}:${request.method}:${route}`) || undefined,
            projectId, quotaSource: quotaSourceForDomain(domain), httpAccepted: true, modelExpected: !isNonModelRoute(route, request.url) }, creation)
        } else {
          correlation = beginBusinessOperation({ id: stable.id, projectId, domain, operationId: headerId,
            stage: stageForRoute(domain, route), quotaSource: quotaSourceForDomain(domain), httpAccepted: true, modelExpected: !isNonModelRoute(route, request.url) }, creation)
        }
      } else {
        correlation = beginBusinessOperation({ id: stable.id, projectId, domain, operationId: headerId,
          stage: stageForRoute(domain, route), quotaSource: quotaSourceForDomain(domain), httpAccepted: true, modelExpected: !isNonModelRoute(route, request.url) }, creation)
      }
      if (!correlation) return done()
      if (!creation.created) preexistingCorrelations.add(request)
      requestCorrelations.set(request, correlation.id)
      if (headerId) linkOperationAlias(correlation.id, headerId)
      const requestKeys = { ...stableKeysFrom((request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body : undefined) as Record<string, unknown> | undefined),
        ...(safeOperationId((request.params as Record<string, unknown> | undefined)?.draftId) ? { draftId: safeOperationId((request.params as Record<string, unknown>).draftId) } : {}) }
      requestStableKeys.set(request, requestKeys)
      requestStartedAt.set(request, Date.now())
      try { reconcileOperationCorrelation(correlation.id) } catch { /* Persist only authoritative facts. */ }
      if (/\/script\/canvas\/prepare$/.test(route)) {
        const lost = () => { try {
          const latest = resolveOperationCorrelation(correlation.id)
          if (latest?.terminal_state !== 'running' || reply.raw.writableEnded && !request.raw.aborted) return
          recordOperationOutcome(correlation.id, { terminalState: 'unknown', termination: 'unknown', observedAt: requestStartedAt.get(request),
            propagate: false, unknownFacts: ['unknown_delivery', 'response_lost'] })
        } catch { /* A lost response still leaves the business path untouched. */ } }
        request.raw.once('aborted', lost); reply.raw.once('close', lost)
      }
      if (/\/script\/director\/chat\/stream$/.test(route)) {
        try { observeDirectorStream(reply, correlation, () => {
          const taskId = correlation!.id.startsWith('director:') ? correlation!.id.slice(9) : directorTaskIdFor(request, correlation!)
          return !!taskId && directorSnapshotStatus(taskId) !== undefined
        }) } catch { /* Observation never blocks the stream. */ }
      }
      return withOperationCorrelation({ id: correlation.id, projectId, domain, stage: stageForRoute(domain, route), operationId: headerId,
        roundKind: correlation.round_kind, parentId: correlation.parent_id || undefined }, done)
    } catch { return done() }
  })
  app.addHook('onSend', (request, reply, payload, done) => {
    safe(() => {
      const id = requestCorrelations.get(request), correlation = id ? row(id) : undefined
      if (!correlation && !(id && resolveOperationCorrelation(id))) return
      const target = correlation || resolveOperationCorrelation(id!)!
      const operationHeader = reply.getHeader(aiOperationHeader)
      if (typeof operationHeader === 'string') linkOperationAlias(target.id, operationHeader)
      if (typeof payload !== 'string' || !String(reply.getHeader('content-type') || '').includes('application/json')) return
      let parsed: Record<string, unknown> | undefined
      try { const value: unknown = JSON.parse(payload); if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown> } catch { return }
      if (parsed) {
        for (const alias of idsFromPayload(target.domain, parsed)) linkOperationAlias(target.id, alias)
        const semantics = routeSemantics(request.routeOptions.url || request.url)
        const control = controlFromPayload(request.routeOptions.url || request.url, parsed)
        if (control) {
          recordOperationOutcome(target.id, { observedAt: requestStartedAt.get(request), propagate: false,
            ...(control.terminalState ? { terminalState: control.terminalState } : {}),
            ...(control.termination ? { termination: control.termination } : {}), unknownFacts: control.unknownFacts })
          return
        }
        if (!semantics || !semantics.terminal) return
        const writeReceipt = isWriteReceiptRoute(request.routeOptions.url || request.url)
        if (reply.statusCode === 499) {
          // An explicit client/business cancellation is not a validation
          // rejection. A dispatched-but-unsettled attempt remains unknown for
          // provider billing, but it is never counted as a model success.
          requestRejections.add(request)
          const remoteUnknown = counts(target.id).attempts.some(item => item.dispatch_state === 'dispatched' && (item.settlement_state === 'unknown' || item.delivery === 'unknown'))
          recordOperationOutcome(target.id, { terminalState: 'cancelled', termination: 'cancelled', observedAt: requestStartedAt.get(request),
            propagate: false, historicalFacts: ['request_cancelled'], ...(remoteUnknown ? { unknownFacts: ['provider_delivery_unknown'] } : {}) })
          return
        }
        if (reply.statusCode >= 400 && reply.statusCode < 500) {
          // A rejected request or a not-dispatched retry is evidence, not a
          // new business terminal. Keep the original success/failure intact.
          // A first rejected action, however, is a known refusal: it must not
          // stay running and turn into an unknown execution after a restart.
          requestRejections.add(request)
          const freshOperationRejected = !preexistingCorrelations.has(request)
            && ['running', 'unknown'].includes(target.terminal_state)
          recordOperationOutcome(target.id, { observedAt: requestStartedAt.get(request), propagate: false,
            ...(isActionOnlyRoute(request.routeOptions.url || request.url) ? { terminalState: 'unknown', termination: 'unknown' }
              : freshOperationRejected ? { terminalState: 'failed', termination: 'failed' } : {}),
            historicalFacts: ['request_rejected', requestRejectionCode(parsed), ...(writeReceipt ? ['write_not_committed'] : [])] })
          return
        }
        const route = request.routeOptions.url || request.url
        const stableKeys = { ...requestStableKeys.get(request), ...stableKeysFrom(parsed) }
        const replayed = parsed.replayed === true || parsed.cache_hit === true || parsed.local_reuse === true
        // Only a successful response may become a candidate source. A rejected
        // or aborted plan keeps its failure row but must not be linked from a
        // later commit/review.
        const stableGaps: StableLinkGaps = {}
        if (reply.statusCode < 400) Object.assign(stableGaps, recordStableLinks(target, route, stableKeys, { replayed }))
        const discardedAction = parsed.discarded === true && /\/script\/director\/(?:generation-progress|resolutions\/[^/]+)\/discard$/.test(route)
        const outcome = directorDiscardConclusion(route, parsed)
          || clipCanvasConclusion(route, parsed)
          || reviewConclusion(route, parsed)
          || terminalFromPayload(reply.statusCode, parsed, request.raw.aborted, semantics)
          || (writeReceipt && reply.statusCode < 400 ? { terminal: 'succeeded' as const, termination: 'completed' as const } : undefined)
          || (semantics.proposal && reply.statusCode < 400 ? { terminal: 'succeeded' as const, termination: 'completed' as const,
            unknownFacts: ['candidate_proposal', 'proposal_not_written'] } : undefined)
        if (outcome) {
          const writeFailure = writeReceipt && reply.statusCode >= 500
          const candidateOnly = !writeReceipt && (/\/script\/storyboard\/(?:tasks|plan|review|repair)$/.test(request.routeOptions.url || request.url)
            || /\/storyboard\/clip\/(?:plan|review|canvas)$/.test(request.routeOptions.url || request.url)
            || /\/visual-profiles\/analyze$/.test(request.routeOptions.url || request.url)
            || /\/canvases\/[^/]+\/node-proposals$/.test(request.routeOptions.url || request.url))
          const confirmation = writeReceipt ? (reply.statusCode < 400 ? 'confirmed' : 'failed')
            : parsed.saved === true || parsed.committed === true ? 'confirmed'
              : parsed.saved === false ? 'failed' : candidateOnly ? 'not_requested' : target.confirmation_state
          const persistence = writeReceipt ? (writeFailure ? 'failed' : 'saved')
            : parsed.saved === true || parsed.committed === true ? 'saved'
              : parsed.saved === false ? 'failed' : candidateOnly ? 'not_requested' : target.persistence_state
          const receiptResultCount = businessResultCount(parsed)
          const resultCountUnknown = receiptResultCount === undefined && expectsResultCount(request.routeOptions.url || request.url)
          const clipPlanGap = stableGaps.clipPlanMissing === true
          const clipPlanAmbiguous = stableGaps.clipPlanAmbiguous === true
          const clipDesignGap = /\/storyboard\/clip\/(?:commit|canvas)$/.test(route) && !stableKeys.clipId
          const sourcePrepare = /\/script\/source\/analysis\/request-recovery\/prepare$/.test(request.routeOptions.url || request.url)
          const sourceReconcile = /\/script\/source\/analysis\/request-recovery\/reconcile$/.test(request.routeOptions.url || request.url)
          const sourceLocal = sourcePrepare || sourceReconcile
          // `reused` only confirms an idempotent receipt of the same action. The
          // actual local work is the analyzer's saved-answer reuse count, and a
          // repeat or restart must not add another unit.
          const localValidationCount = sourceLocal ? localValidationReuse(parsed) : undefined
          const idempotentReceipt = sourceLocal && parsed.reused === true
          const recovery = parsed.recovery && typeof parsed.recovery === 'object' ? parsed.recovery as Record<string, unknown> : undefined
          const noModelStarted = sourceLocal && recovery?.model_requests_started === false
          // Saved-answer work is a business fact of the operation root. A
          // recovery round is a request receipt: repeating prepare must not add
          // another unit when root and rounds are summed.
          const reuseEvidence = localValidationCount ?? payloadReuse(parsed) ?? 0
          const reuseOwner = sourceLocal && target.round_kind !== 'business' && target.parent_id
            ? resolveOperationCorrelation(target.parent_id) : undefined
          if (reuseOwner && reuseEvidence > 0) recordOperationFacts(reuseOwner.id, { reuseCount: reuseEvidence })
          const reuseCount = reuseOwner ? 0 : reuseEvidence
          const propagate = semantics.prepare ? ['failed', 'cancelled'].includes(outcome.terminal) : semantics.propagate
          if (receiptResultCount !== undefined) recordOperationFacts(target.id, { replaceUnknownFacts: ['result_count_unknown'] })
          recordOperationOutcome(target.id, { terminalState: outcome.terminal, termination: outcome.termination,
            observedAt: requestStartedAt.get(request),
            allowTerminalChange: semantics.allowTerminalChange || (outcome.terminal === 'succeeded' && (writeReceipt || isActionOnlyRoute(request.routeOptions.url || request.url))),
            propagate,
            unknownFacts: [...(outcome.unknownFacts || []), ...(resultCountUnknown ? ['result_count_unknown'] : []),
              ...(clipPlanGap ? ['clip_plan_key_unknown'] : []), ...(clipPlanAmbiguous ? ['clip_plan_identity_ambiguous'] : []),
              ...(clipDesignGap ? ['clip_design_key_unknown'] : [])],
            ...(confirmation !== target.confirmation_state ? { confirmation } : {}),
            ...(persistence !== target.persistence_state ? { persistence } : {}),
            historicalFacts: [
              ...(writeFailure ? ['write_failed'] : []),
              ...(replayed ? [writeReceipt ? 'write_replayed' : 'result_reused'] : []),
              ...(idempotentReceipt ? ['idempotent_receipt'] : []),
              ...(localValidationCount ? ['local_validation_reused'] : []),
              ...(discardedAction ? ['candidate_discarded'] : []),
            ],
            ...(receiptResultCount !== undefined ? { resultCount: receiptResultCount } : {}),
            ...(payloadVersion(parsed.classification_version) ? { validationVersion: payloadVersion(parsed.classification_version) } : {}),
            ...(reuseCount > 0 ? { reuseCount } : {}),
            ...(noModelStarted ? { modelExpected: false } : {}) })
        } else if (semantics.terminal && !semantics.stream && !semantics.directorTask && reply.statusCode < 400
          && ['running', 'unknown'].includes(target.terminal_state)) {
          // A completed 2xx with no recognizable business status is an API
          // receipt, not proof of success or of a still-running task. Keep the
          // state open but make the missing evidence explicit.
          recordOperationOutcome(target.id, { observedAt: requestStartedAt.get(request), propagate: false, unknownFacts: ['terminal_unobserved'] })
        }
      }
    })
    done(null, payload)
  })
  app.addHook('onRequestAbort', (request, done) => {
    safe(() => {
      const id = requestCorrelations.get(request), target = id ? resolveOperationCorrelation(id) : undefined
      if (!target || target.terminal_state !== 'running') return
      const route = request.routeOptions.url || request.url
      if (!/\/script\/canvas\/prepare$/.test(route)) return
      // The request was accepted but the response (and possibly its run id)
      // was lost. Keep the delivery unknown; do not claim a cancellation.
      recordOperationOutcome(target.id, { terminalState: 'unknown', termination: 'unknown', observedAt: requestStartedAt.get(request),
        propagate: false, unknownFacts: ['unknown_delivery', 'response_lost'] })
    })
    done()
  })
  app.addHook('onSend', (request, reply, payload, done) => {
    if (request.method === 'POST' && request.routeOptions.url === '/api/projects/:id/script/canvas/commit'
      && typeof payload === 'string' && String(reply.getHeader('content-type') || '').includes('application/json')) {
      try { const value: unknown = JSON.parse(payload); const code = value && typeof value === 'object' && !Array.isArray(value)
        ? safeOperationCode((value as Record<string, unknown>).code) : undefined; if (code) canvasCommitCodes.set(request, code) } catch { /* status still classifies the action. */ }
    }
    done(null, payload)
  })
  app.addHook('onResponse', (request, reply, done) => {
    safe(() => {
      const id = requestCorrelations.get(request), target = id ? resolveOperationCorrelation(id) : undefined
      if (!target) return
      const operationHeader = reply.getHeader(aiOperationHeader)
      if (typeof operationHeader === 'string') linkOperationAlias(target.id, operationHeader)
      const aliases = all<{ alias: string }>('SELECT alias FROM operation_correlation_aliases WHERE correlation_id=?', target.id).map(item => item.alias)
      linkBusinessTask(target.id, target.project_id, target.operation_id || undefined, aliases)
      const semantics = routeSemantics(request.routeOptions.url || request.url)
      const observedAt = requestStartedAt.get(request)
      if (requestRejections.has(request)) return
      if (semantics?.directorTask && !semantics.discard) {
        const taskId = directorTaskIdFor(request, target)
        const status = taskId ? directorSnapshotStatus(taskId) : undefined
        const mapped = status ? statusTerminal(status) : undefined
        if (mapped && mapped.terminal !== 'running') {
          recordOperationOutcome(target.id, { terminalState: mapped.terminal, termination: mapped.termination, observedAt,
            allowTerminalChange: semantics.allowTerminalChange, propagate: semantics.propagate, terminalSource: 'domain' })
          return
        }
      }
      if (reply.statusCode >= 400) {
        recordOperationOutcome(target.id, { terminalState: request.raw.aborted ? 'cancelled' : 'failed',
          termination: request.raw.aborted ? 'cancelled' : 'failed', observedAt,
          allowTerminalChange: semantics?.allowTerminalChange === true,
          propagate: semantics?.prepare ? true : semantics?.propagate !== false })
      } else if (semantics?.stream && target.terminal_state === 'running') {
        // A durable task survives the viewer. Its stream close is only a viewer
        // disconnect recorded as history; the business terminal is reconciled
        // from the task/snapshot later. A stream without a persistent task is
        // only an API receipt: an aborted one is a cancellation, a clean close
        // is an explicit unknown, never a success.
        const taskId = directorTaskIdFor(request, target)
        if (taskId ? directorSnapshotStatus(taskId) !== undefined : target.id.startsWith('director:') && semantics.directorTask) {
          recordOperationOutcome(target.id, { observedAt, propagate: false, historicalFacts: ['stream_view_disconnected'] })
        } else recordOperationOutcome(target.id, { terminalState: request.raw.aborted ? 'cancelled' : 'unknown',
          termination: request.raw.aborted ? 'cancelled' : 'unknown', observedAt,
          ...(request.raw.aborted ? {} : { unknownFacts: ['stream_terminal_unobserved'] }), propagate: false })
      }
    })
    done()
  })
  app.addHook('onError', (request, _reply, error, done) => {
    safe(() => {
      const id = requestCorrelations.get(request), target = id ? resolveOperationCorrelation(id) : undefined
      if (!target || target.terminal_state !== 'running') return
      const value = error as { statusCode?: unknown; code?: unknown }
      const status = typeof value?.statusCode === 'number' ? value.statusCode : undefined
      const code = safeOperationCode(value?.code)
      if (status === 499) {
        const remoteUnknown = counts(target.id).attempts.some(item => item.dispatch_state === 'dispatched' && (item.settlement_state === 'unknown' || item.delivery === 'unknown'))
        recordOperationOutcome(target.id, { terminalState: 'cancelled', termination: 'cancelled', observedAt: requestStartedAt.get(request),
          propagate: false, historicalFacts: ['request_cancelled'], ...(remoteUnknown ? { unknownFacts: ['provider_delivery_unknown'] } : {}) })
      } else if (status && status >= 400 && status < 500) {
        if (target.parent_id) recordOperationOutcome(target.id, { terminalState: 'failed', termination: 'failed',
          observedAt: requestStartedAt.get(request), propagate: false, historicalFacts: ['request_rejected', code || 'request_rejected'] })
        else recordOperationOutcome(target.id, { observedAt: requestStartedAt.get(request), propagate: false,
          historicalFacts: ['request_rejected', code || 'request_rejected'] })
      } else recordOperationOutcome(target.id, { terminalState: 'failed', termination: 'failed',
        observedAt: requestStartedAt.get(request), propagate: target.parent_id ? false : true })
    })
    done()
  })
  // A commit is its own action receipt. It may observe the prepared run, but
  // a pre-write 409/422 must never rewrite an already successful preparation.
  app.addHook('onResponse', (request, reply, done) => {
    safe(() => {
      if (request.method !== 'POST' || request.routeOptions.url !== '/api/projects/:id/script/canvas/commit') return
      const body = bodyValue(request), runId = safeOperationId(body.run_id)
      const target = runId ? resolveOperationCorrelation(`canvas:${runId}`) : undefined
      if (!target) return
      const signature = safeOperationId(body.signature) || runId || 'unknown'
      const action = beginOperationRound(target.id, { id: `${target.id}:canvas-commit:${signature}`, domain: 'canvas',
        roundKind: 'recovery', roundKey: 'canvas_commit', projectId: target.project_id, stage: 'canvas_confirmation',
        quotaSource: 'task', httpAccepted: true, modelExpected: false, unknownFacts: ['commit_action'] })
      if (!action) return
      if (reply.statusCode >= 400 && reply.statusCode < 500) {
        recordOperationOutcome(action.id, { terminalState: 'unknown', termination: 'unknown', observedAt: Date.now(),
          propagate: false, historicalFacts: ['commit_rejected', canvasCommitCodes.get(request) || 'commit_rejected'] })
      } else if (reply.statusCode >= 500) {
        recordOperationOutcome(action.id, { terminalState: 'failed', termination: 'failed', confirmation: 'failed',
          persistence: 'failed', observedAt: Date.now(), propagate: false })
      } else {
        recordOperationOutcome(action.id, { terminalState: 'succeeded', termination: 'completed', confirmation: 'confirmed',
          persistence: 'saved', observedAt: Date.now(), propagate: false, allowTerminalChange: true,
          ...(safeOperationCount(body.result_count) !== undefined ? { resultCount: body.result_count } : {}) })
      }
    })
    done()
  })
}

export { operationCorrelationRuntimeId }
export {
  beginBusinessOperation, beginOperationRound, correlationIdForModelTask, linkOperationAlias,
  operationCorrelationsByKey, recordOperationDispatch, recordOperationOutcome, recordOperationSettlement, recordOperationSignal, recordOperationTrace, resolveOperationCorrelation,
} from '../../infrastructure/observability/operation-correlation-store.js'
