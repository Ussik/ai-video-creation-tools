import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { aiOperationHeader } from '@video-studio/shared/api/ai-operations'
import { all, db, now, one, required, type Project } from '../../infrastructure/database/db.js'
import {
  correlationMetadata, operationConfirmationStates, operationDomains, operationEnvironment, operationEnvironments,
  operationPersistenceStates, operationQuotaSources, operationRoundKinds, operationTerminalStates, operationTerminations,
  safeOperationCode, safeOperationCount, safeOperationFacts, safeOperationId, safeOperationStage, safeOperationVersion,
  type OperationConfirmationState, type OperationCorrelationMetadata, type OperationDomain, type OperationEnvironment,
  type OperationPersistenceState, type OperationQuotaSource, type OperationRoundKind, type OperationTerminalState,
  type OperationTermination, type OperationTraceState,
} from '../../infrastructure/observability/operation-correlation.js'
import { currentOperationCorrelation, withOperationCorrelation, type ActiveOperationCorrelation } from '../../infrastructure/observability/operation-correlation-context.js'

export type OperationCorrelationRow = {
  id: string; project_id: string; domain: OperationDomain; parent_id: string | null; round_kind: OperationRoundKind;
  round_index: number; round_key: string | null; operation_id: string | null; business_task_id: string | null;
  model_task_id: string | null; stage: string | null; environment: OperationEnvironment; build_version: string;
  contract_version: string | null; validation_version: string | null; quota_source: OperationQuotaSource;
  trace_name: string; trace_state: OperationTraceState; trace_id: string | null; root_span_id: string | null;
  confirmation_state: OperationConfirmationState; persistence_state: OperationPersistenceState;
  terminal_state: OperationTerminalState; termination: OperationTermination; result_count: number; reuse_count: number;
  unknown_facts: string; runtime_id: string; created_at: string; updated_at: string;
}
type AttemptRow = {
  correlation_id: string; request_id: string; model_task_id: string | null; round_key: string | null; stage: string | null;
  transport: string; dispatch_state: 'not_dispatched' | 'dispatched' | 'unknown'; settlement_state: 'unknown' | 'settled';
  delivery: string | null; model_success: number; metrics_only: number; result_reused: number; result_count: number;
  reuse_count: number; facts: string; created_at: string; updated_at: string;
}
export type OperationAttemptReconciliation = {
  request_id: string; model_task_id?: string; stage?: string; transport: string; dispatch: 'not_dispatched' | 'dispatched' | 'unknown';
  settlement: 'unknown' | 'settled'; delivery?: string; model_success: boolean; metrics_only: boolean; result_reused: boolean;
  failure?: string; result_count: number; reuse_count: number; legacy: boolean;
}
export type OperationReconciliation = {
  id: string; project_id: string; domain: OperationDomain; parent_id?: string; round_kind: OperationRoundKind; round_index: number;
  round_key?: string; operation_id?: string; business_task_id?: string; model_task_id?: string; environment: OperationEnvironment;
  build_version: string; contract_version?: string; validation_version?: string; stage?: string; quota_source: OperationQuotaSource;
  trace: { name: string; state: OperationTraceState; trace_id?: string; root_span_id?: string };
  terminal: { state: OperationTerminalState; termination: OperationTermination; source: 'correlation' | 'domain' | 'operation' | 'runtime' | 'unknown'; business_success: boolean };
  confirmation: OperationConfirmationState; persistence: OperationPersistenceState;
  model: { dispatch_count: number; settlement_count: number; model_success_count: number; metrics_only_count: number;
    auxiliary_dispatch_count: number; legacy_attempt_count: number; legacy_settled_count: number; result_count: number; reuse_count: number };
  attempts: OperationAttemptReconciliation[]; unknown_facts: string[]; created_at: string; updated_at: string;
}
type BeginOperationInput = {
  id?: string; projectId: string; domain: OperationDomain; operationId?: string; businessTaskId?: string; modelTaskId?: string;
  stage?: string; roundKind?: OperationRoundKind; parentId?: string; roundIndex?: number; roundKey?: string;
  contractVersion?: string; validationVersion?: string; quotaSource?: OperationQuotaSource;
  environment?: OperationEnvironment; buildVersion?: string; unknownFacts?: readonly string[];
}
type DispatchInput = { requestId?: unknown; modelTaskId?: unknown; projectId?: string; stage?: unknown; transportKind?: unknown;
  resultReused?: unknown; resultCount?: unknown; reuseCount?: unknown }
type SettlementInput = { requestId?: unknown; modelTaskId?: unknown; stage?: unknown; delivery?: unknown; failureReason?: unknown;
  httpStatus?: unknown; outputStarted?: unknown; resultReused?: unknown; resultCount?: unknown; reuseCount?: unknown }
type OutcomeInput = { terminalState?: OperationTerminalState; termination?: OperationTermination; confirmation?: OperationConfirmationState;
  persistence?: OperationPersistenceState; stage?: string; resultCount?: unknown; reuseCount?: unknown; unknownFacts?: readonly string[];
  businessTaskId?: string; contractVersion?: string; validationVersion?: string; quotaSource?: OperationQuotaSource }

const runtimeId = randomUUID()
const deliveries = new Set(['not_sent', 'rejected', 'accepted', 'output_started', 'completed', 'unknown'])
const failureCodes = new Set(['output_limit', 'context_overflow', 'disconnected', 'refusal', 'invalid_tool', 'invalid_response',
  'upstream_error', 'cancelled', 'network', 'rate_limit', 'timeout', 'http_error', 'unknown'])
const terminalMap: Record<Exclude<OperationTerminalState, 'running'>, OperationTermination> = {
  succeeded: 'completed', failed: 'failed', cancelled: 'cancelled', interrupted: 'unknown', partial: 'partial', unknown: 'unknown',
}
let tablesReady = false
const requestCorrelations = new WeakMap<FastifyRequest, string>()

function buildVersion() {
  return safeOperationVersion(process.env.VIDEO_STUDIO_BUILD_VERSION) || safeOperationVersion(process.env.npm_package_version) || 'unknown'
}

export function initOperationCorrelation() {
  if (tablesReady) return
  db.exec(`CREATE TABLE IF NOT EXISTS operation_correlations (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    domain TEXT NOT NULL, parent_id TEXT, round_kind TEXT NOT NULL, round_index INTEGER NOT NULL DEFAULT 0,
    round_key TEXT, operation_id TEXT, business_task_id TEXT, model_task_id TEXT, stage TEXT,
    environment TEXT NOT NULL, build_version TEXT NOT NULL, contract_version TEXT, validation_version TEXT,
    quota_source TEXT NOT NULL, trace_name TEXT NOT NULL DEFAULT 'ai_operation', trace_state TEXT NOT NULL DEFAULT 'unknown',
    trace_id TEXT, root_span_id TEXT, confirmation_state TEXT NOT NULL DEFAULT 'unknown',
    persistence_state TEXT NOT NULL DEFAULT 'unknown', terminal_state TEXT NOT NULL DEFAULT 'running',
    termination TEXT NOT NULL DEFAULT 'unknown', result_count INTEGER NOT NULL DEFAULT 0, reuse_count INTEGER NOT NULL DEFAULT 0,
    unknown_facts TEXT NOT NULL DEFAULT '[]', runtime_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_operation_correlations_project ON operation_correlations(project_id,created_at);
    CREATE INDEX IF NOT EXISTS idx_operation_correlations_parent ON operation_correlations(parent_id,round_index);
    CREATE TABLE IF NOT EXISTS operation_correlation_attempts (
    correlation_id TEXT NOT NULL REFERENCES operation_correlations(id) ON DELETE CASCADE, request_id TEXT NOT NULL,
    model_task_id TEXT, round_key TEXT, stage TEXT, transport TEXT NOT NULL,
    dispatch_state TEXT NOT NULL, settlement_state TEXT NOT NULL, delivery TEXT,
    model_success INTEGER NOT NULL DEFAULT 0, metrics_only INTEGER NOT NULL DEFAULT 0,
    result_reused INTEGER NOT NULL DEFAULT 0, result_count INTEGER NOT NULL DEFAULT 0, reuse_count INTEGER NOT NULL DEFAULT 0,
    facts TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(correlation_id,request_id));
    CREATE INDEX IF NOT EXISTS idx_operation_correlation_attempts_request ON operation_correlation_attempts(request_id);
    CREATE TABLE IF NOT EXISTS operation_correlation_aliases (
    alias TEXT PRIMARY KEY, correlation_id TEXT NOT NULL REFERENCES operation_correlations(id) ON DELETE CASCADE, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_operation_correlation_aliases_target ON operation_correlation_aliases(correlation_id);`)
  tablesReady = true
}

function row(id: string): OperationCorrelationRow | undefined {
  initOperationCorrelation()
  return one<OperationCorrelationRow>('SELECT * FROM operation_correlations WHERE id=?', id)
}

function aliasTarget(alias: string): OperationCorrelationRow | undefined {
  initOperationCorrelation()
  const target = one<{ correlation_id: string }>('SELECT correlation_id FROM operation_correlation_aliases WHERE alias=?', alias)
  return target ? row(target.correlation_id) : undefined
}

export function resolveOperationCorrelationId(value: string): string | undefined {
  const id = safeOperationId(value)
  if (!id) return undefined
  return row(id)?.id || aliasTarget(id)?.id
}

export function resolveOperationCorrelation(value: string): OperationCorrelationRow | undefined {
  const id = safeOperationId(value)
  return id ? row(id) || aliasTarget(id) : undefined
}

function mergeFacts(...values: Array<readonly string[] | string | undefined>): string[] {
  return safeOperationFacts(values.flatMap(value => typeof value === 'string' ? (() => { try { return JSON.parse(value) as unknown } catch { return [] } })() : value))
}

export function beginBusinessOperation(input: BeginOperationInput): OperationCorrelationRow | undefined {
  initOperationCorrelation()
  const requested = safeOperationId(input.id) || randomUUID()
  const existing = row(requested) || aliasTarget(requested)
  if (existing) {
    const next = {
      operation_id: existing.operation_id || safeOperationId(input.operationId),
      business_task_id: existing.business_task_id || safeOperationId(input.businessTaskId),
      model_task_id: existing.model_task_id || safeOperationId(input.modelTaskId),
      stage: existing.stage || safeOperationStage(input.stage),
      contract_version: existing.contract_version || safeOperationVersion(input.contractVersion),
      validation_version: existing.validation_version || safeOperationVersion(input.validationVersion),
      quota_source: existing.quota_source !== 'unknown' ? existing.quota_source : operationQuotaSources.includes(input.quotaSource as OperationQuotaSource) ? input.quotaSource! : existing.quota_source,
      unknown_facts: mergeFacts(existing.unknown_facts, input.unknownFacts),
    }
    db.prepare(`UPDATE operation_correlations SET operation_id=?,business_task_id=?,model_task_id=?,stage=?,contract_version=?,
      validation_version=?,quota_source=?,unknown_facts=?,updated_at=? WHERE id=?`).run(next.operation_id || null, next.business_task_id || null,
      next.model_task_id || null, next.stage || null, next.contract_version || null, next.validation_version || null, next.quota_source,
      JSON.stringify(next.unknown_facts), now(), existing.id)
    return row(existing.id)
  }
  const id = requested
  const parent = safeOperationId(input.parentId) ? resolveOperationCorrelation(input.parentId!) : undefined
  const roundKind = operationRoundKinds.includes(input.roundKind as OperationRoundKind) ? input.roundKind! : 'business'
  const roundIndex = safeOperationCount(input.roundIndex) ?? (roundKind === 'business' ? 0
    : all<{ n: number }>('SELECT count(*) AS n FROM operation_correlations WHERE parent_id=?', parent?.id).at(0)?.n || 0)
  const stamp = now()
  db.prepare(`INSERT INTO operation_correlations
    (id,project_id,domain,parent_id,round_kind,round_index,round_key,operation_id,business_task_id,model_task_id,stage,
     environment,build_version,contract_version,validation_version,quota_source,trace_name,trace_state,
     confirmation_state,persistence_state,terminal_state,termination,result_count,reuse_count,unknown_facts,runtime_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'ai_operation','unknown','unknown','unknown','running','unknown',0,0,?,?,?,?)`)
    .run(id, input.projectId, input.domain, parent?.id || safeOperationId(input.parentId) || null, roundKind, roundIndex,
      safeOperationId(input.roundKey) || null, safeOperationId(input.operationId) || null, safeOperationId(input.businessTaskId) || null,
      safeOperationId(input.modelTaskId) || null, safeOperationStage(input.stage) || null,
      operationEnvironments.includes(input.environment as OperationEnvironment) ? input.environment : operationEnvironment(),
      safeOperationVersion(input.buildVersion) || buildVersion(),
      safeOperationVersion(input.contractVersion) || null, safeOperationVersion(input.validationVersion) || null,
      operationQuotaSources.includes(input.quotaSource as OperationQuotaSource) ? input.quotaSource : 'unknown',
      JSON.stringify(safeOperationFacts(input.unknownFacts)), runtimeId, stamp, stamp)
  if (parent && id !== parent.id) db.prepare('INSERT OR IGNORE INTO operation_correlation_aliases(alias,correlation_id,created_at) VALUES(?,?,?)')
    .run(id, parent.id, stamp)
  return row(id)
}

export function beginOperationRound(parentId: string, input: Omit<BeginOperationInput, 'parentId' | 'projectId'> & { projectId?: string }): OperationCorrelationRow | undefined {
  const parent = resolveOperationCorrelation(parentId)
  if (!parent) return undefined
  const roundKind = input.roundKind && input.roundKind !== 'business' ? input.roundKind : 'subtask'
  const roundIndex = input.roundIndex ?? (all<{ n: number }>('SELECT count(*) AS n FROM operation_correlations WHERE parent_id=?', parent.id).at(0)?.n || 0)
  return beginBusinessOperation({ ...input, id: input.id || `${parent.id}:${roundKind}:${roundIndex}`, projectId: input.projectId || parent.project_id,
    parentId: parent.id, roundKind, roundIndex })
}

function attempt(correlationId: string, requestId: string): AttemptRow | undefined {
  return one<AttemptRow>('SELECT * FROM operation_correlation_attempts WHERE correlation_id=? AND request_id=?', correlationId, requestId)
}

function updateRootModelTask(correlationId: string, modelTaskId?: unknown) {
  const safe = safeOperationId(modelTaskId)
  if (safe) db.prepare('UPDATE operation_correlations SET model_task_id=coalesce(model_task_id,?),updated_at=? WHERE id=?').run(safe, now(), correlationId)
}

export function recordOperationDispatch(correlationId: string | undefined, input: DispatchInput): void {
  initOperationCorrelation()
  const resolved = correlationId ? resolveOperationCorrelation(correlationId) : undefined
  if (!resolved) return
  const requestId = safeOperationId(input.requestId)
  if (!requestId) return
  const stamp = now(), transport = safeOperationCode(input.transportKind) || 'unknown'
  const existing = attempt(resolved.id, requestId)
  if (existing) {
    const modelSuccess = existing.delivery === 'completed' && existing.dispatch_state === 'dispatched' ? 1 : existing.model_success
    db.prepare(`UPDATE operation_correlation_attempts SET dispatch_state='dispatched',settlement_state=CASE WHEN delivery IS NULL THEN settlement_state ELSE 'settled' END,
      model_task_id=coalesce(model_task_id,?),stage=coalesce(stage,?),transport=?,model_success=?,metrics_only=0,
      result_reused=max(result_reused,?),result_count=max(result_count,?),reuse_count=max(reuse_count,?),updated_at=?
      WHERE correlation_id=? AND request_id=?`).run(safeOperationId(input.modelTaskId) || null, safeOperationStage(input.stage) || null, transport,
      modelSuccess, input.resultReused === true ? 1 : 0, safeOperationCount(input.resultCount) || 0, safeOperationCount(input.reuseCount) || 0, stamp, resolved.id, requestId)
  } else {
    db.prepare(`INSERT INTO operation_correlation_attempts
      (correlation_id,request_id,model_task_id,stage,transport,dispatch_state,settlement_state,model_success,metrics_only,result_reused,result_count,reuse_count,facts,created_at,updated_at)
      VALUES (?,?,?,?,?,'dispatched','unknown',0,0,?,?,?,'{}',?,?)`)
      .run(resolved.id, requestId, safeOperationId(input.modelTaskId) || null, safeOperationStage(input.stage) || null, transport,
        input.resultReused === true ? 1 : 0, safeOperationCount(input.resultCount) || 0, safeOperationCount(input.reuseCount) || 0, stamp, stamp)
  }
  updateRootModelTask(resolved.id, input.modelTaskId)
}

export function recordOperationSettlement(correlationId: string | undefined, input: SettlementInput): void {
  initOperationCorrelation()
  const resolved = correlationId ? resolveOperationCorrelation(correlationId) : undefined
  if (!resolved) return
  const requestId = safeOperationId(input.requestId)
  if (!requestId) return
  const stamp = now(), existing = attempt(resolved.id, requestId)
  const delivery = deliveries.has(String(input.delivery)) ? String(input.delivery) : 'unknown'
  const failure = failureCodes.has(String(input.failureReason)) ? String(input.failureReason) : undefined
  const httpStatus = safeOperationCount(input.httpStatus)
  const dispatched = existing?.dispatch_state === 'dispatched'
  const modelSuccess = dispatched && delivery === 'completed' && !failure && (httpStatus === undefined || httpStatus < 400)
  const modelTaskId = safeOperationId(input.modelTaskId) || existing?.model_task_id || null
  const stage = safeOperationStage(input.stage) || existing?.stage || null
  const transport = existing?.transport || 'unknown'
  const resultReused = input.resultReused === true || existing?.result_reused === 1
  const resultCount = safeOperationCount(input.resultCount) ?? existing?.result_count ?? 0
  const reuseCount = safeOperationCount(input.reuseCount) ?? existing?.reuse_count ?? 0
  const facts = JSON.stringify({ ...(failure ? { failure } : {}), ...(delivery !== 'completed' ? { delivery } : {}) })
  if (existing) {
    db.prepare(`UPDATE operation_correlation_attempts SET model_task_id=?,stage=?,settlement_state='settled',delivery=?,model_success=?,
      metrics_only=?,result_reused=?,result_count=?,reuse_count=?,facts=?,updated_at=? WHERE correlation_id=? AND request_id=?`)
      .run(modelTaskId, stage, delivery, modelSuccess ? 1 : 0, dispatched ? 0 : 1, resultReused ? 1 : 0, resultCount, reuseCount,
        JSON.stringify({ ...(failure ? { failure } : {}), ...(delivery !== 'completed' ? { delivery } : {}) }), stamp, resolved.id, requestId)
  } else {
    // A settlement without a dispatch event is a metric-only observation. It
    // can describe usage, but it may never become a model success.
    db.prepare(`INSERT INTO operation_correlation_attempts
      (correlation_id,request_id,model_task_id,stage,transport,dispatch_state,settlement_state,delivery,model_success,metrics_only,
       result_reused,result_count,reuse_count,facts,created_at,updated_at)
      VALUES (?,?,?,?,?,'not_dispatched','settled',?,0,1,?,?,?,?,?,?)`)
      .run(resolved.id, requestId, modelTaskId, stage, transport, delivery, resultReused ? 1 : 0, resultCount, reuseCount, facts, stamp, stamp)
  }
  updateRootModelTask(resolved.id, input.modelTaskId)
}

export function recordOperationTrace(correlationId: string | undefined, value: Partial<OperationCorrelationMetadata> | undefined): void {
  initOperationCorrelation()
  const resolved = correlationId ? resolveOperationCorrelation(correlationId) : undefined
  if (!resolved) return
  const traceId = safeOperationId(value?.trace_id)
  const rootSpanId = safeOperationId(value?.root_span_id)
  const state = ['present', 'absent', 'unsampled', 'disabled', 'unknown'].includes(String(value?.trace_state))
    ? value!.trace_state as OperationTraceState : traceId ? 'present' : resolved.trace_state
  db.prepare('UPDATE operation_correlations SET trace_state=?,trace_id=coalesce(?,trace_id),root_span_id=coalesce(?,root_span_id),updated_at=? WHERE id=?')
    .run(state, traceId || null, rootSpanId || null, now(), resolved.id)
}

export function recordOperationOutcome(correlationId: string | undefined, input: OutcomeInput): void {
  initOperationCorrelation()
  const resolved = correlationId ? resolveOperationCorrelation(correlationId) : undefined
  if (!resolved) return
  const terminal = operationTerminalStates.includes(input.terminalState as OperationTerminalState) ? input.terminalState : resolved.terminal_state
  const persistence = operationPersistenceStates.includes(input.persistence as OperationPersistenceState) ? input.persistence : resolved.persistence_state
  const confirmation = operationConfirmationStates.includes(input.confirmation as OperationConfirmationState) ? input.confirmation : resolved.confirmation_state
  const forcedFailure = persistence === 'failed' || confirmation === 'failed'
  const finalTerminal = forcedFailure && !['failed', 'cancelled'].includes(String(terminal)) ? 'failed' : terminal
  const termination = operationTerminations.includes(input.termination as OperationTermination) ? input.termination
    : finalTerminal === 'running' ? 'unknown' : terminalMap[finalTerminal as Exclude<OperationTerminalState, 'running'>] || 'unknown'
  db.prepare(`UPDATE operation_correlations SET terminal_state=?,termination=?,confirmation_state=?,persistence_state=?,stage=coalesce(?,stage),
    result_count=coalesce(?,result_count),reuse_count=coalesce(?,reuse_count),business_task_id=coalesce(?,business_task_id),
    contract_version=coalesce(?,contract_version),validation_version=coalesce(?,validation_version),quota_source=coalesce(?,quota_source),
    unknown_facts=?,updated_at=? WHERE id=?`).run(finalTerminal, termination, confirmation, persistence, safeOperationStage(input.stage) || null,
    safeOperationCount(input.resultCount) ?? null, safeOperationCount(input.reuseCount) ?? null, safeOperationId(input.businessTaskId) || null,
    safeOperationVersion(input.contractVersion) || null, safeOperationVersion(input.validationVersion) || null,
    operationQuotaSources.includes(input.quotaSource as OperationQuotaSource) ? input.quotaSource : null,
    JSON.stringify(mergeFacts(resolved.unknown_facts, input.unknownFacts)), now(), resolved.id)
  // A recovery round is still the same business operation: its acceptance or
  // terminal result must be visible from the stable parent without inventing a
  // second list row. Subtask rounds keep their own independent state.
  if (resolved.parent_id && resolved.round_kind === 'recovery') {
    const parent = row(resolved.parent_id)
    if (parent) db.prepare(`UPDATE operation_correlations SET terminal_state=?,termination=?,stage=coalesce(?,stage),result_count=max(result_count,?),
      reuse_count=max(reuse_count,?),unknown_facts=?,updated_at=? WHERE id=?`).run(finalTerminal, termination, safeOperationStage(input.stage) || null,
      safeOperationCount(input.resultCount) ?? 0, safeOperationCount(input.reuseCount) ?? 0,
      JSON.stringify(mergeFacts(parent.unknown_facts, resolved.unknown_facts, input.unknownFacts)), now(), parent.id)
  }
}

export function linkOperationAlias(correlationId: string | undefined, aliasValue: unknown): void {
  initOperationCorrelation()
  const target = correlationId ? resolveOperationCorrelation(correlationId) : undefined
  const alias = safeOperationId(aliasValue)
  if (!target || !alias || alias === target.id) return
  const other = row(alias)
  const stamp = now()
  db.transaction(() => {
    if (other && other.id !== target.id) {
      for (const item of all<AttemptRow>('SELECT * FROM operation_correlation_attempts WHERE correlation_id=?', other.id)) {
        db.prepare(`INSERT OR IGNORE INTO operation_correlation_attempts
          (correlation_id,request_id,model_task_id,stage,transport,dispatch_state,settlement_state,delivery,model_success,metrics_only,
           result_reused,result_count,reuse_count,facts,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(target.id, item.request_id, item.model_task_id, item.stage, item.transport, item.dispatch_state, item.settlement_state,
            item.delivery, item.model_success, item.metrics_only, item.result_reused, item.result_count, item.reuse_count, item.facts, item.created_at, item.updated_at)
      }
      db.prepare('UPDATE operation_correlations SET parent_id=? WHERE parent_id=?').run(target.id, other.id)
      db.prepare('UPDATE operation_correlation_aliases SET correlation_id=? WHERE correlation_id=?').run(target.id, other.id)
      db.prepare('UPDATE operation_correlations SET result_count=max(result_count,?),reuse_count=max(reuse_count,?),unknown_facts=?,updated_at=? WHERE id=?')
        .run(other.result_count, other.reuse_count, JSON.stringify(mergeFacts(target.unknown_facts, other.unknown_facts)), stamp, target.id)
      db.prepare('DELETE FROM operation_correlations WHERE id=?').run(other.id)
    }
    db.prepare('INSERT OR IGNORE INTO operation_correlation_aliases(alias,correlation_id,created_at) VALUES(?,?,?)').run(alias, target.id, stamp)
  })()
}

/** Known model-task prefixes describe durable work whose HTTP acceptance is
 * separate from its model execution. Unknown ids never create a correlation. */
export function correlationIdForModelTask(modelTaskId: unknown, projectId?: string): string | undefined {
  const id = safeOperationId(modelTaskId)
  if (!id) return currentOperationCorrelation()?.id
  initOperationCorrelation()
  const existing = one<{ id: string }>('SELECT id FROM operation_correlations WHERE model_task_id=? ORDER BY created_at LIMIT 1', id)
  if (existing) return existing.id
  const aliased = aliasTarget(id)?.id
  if (aliased) return aliased
  const current = currentOperationCorrelation()
  if (current && row(current.id)) return current.id
  const prefixed = /^(source|storyboard|director):(.+)$/.exec(id)
  if (!prefixed || !projectId) return undefined
  const domain = prefixed[1] as 'source' | 'storyboard' | 'director'
  return beginBusinessOperation({ id, projectId, domain, modelTaskId: id, stage: `${domain}_model` })?.id
}

export function operationCorrelationForRequest(request: FastifyRequest): string | undefined {
  return requestCorrelations.get(request)
}

function counts(correlationId: string) {
  const attempts = all<AttemptRow>('SELECT * FROM operation_correlation_attempts WHERE correlation_id=? ORDER BY created_at,rowid', correlationId)
  return { attempts,
    dispatch: attempts.filter(item => item.dispatch_state === 'dispatched').length,
    settlement: attempts.filter(item => item.settlement_state === 'settled').length,
    success: attempts.filter(item => item.model_success === 1).length,
    metricsOnly: attempts.filter(item => item.metrics_only === 1).length,
    auxiliary: attempts.filter(item => item.dispatch_state === 'dispatched' && item.transport !== 'text').length,
    result: attempts.reduce((sum, item) => sum + item.result_count, 0),
    reused: attempts.reduce((sum, item) => sum + item.reuse_count, 0) }
}

function attemptView(item: AttemptRow): OperationAttemptReconciliation {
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
  dispatchCount?: number; settlementCount?: number; modelSuccessCount?: number; unknown: string[];
}

function sourceFacts(input: { analysisId?: string; operationId?: string; operationResult?: Record<string, unknown> }): DomainFacts | undefined {
  const analysisId = input.analysisId || safeOperationId((input.operationResult as { id?: unknown } | undefined)?.id)
  if (!analysisId) return
  if (!hasTable('analysis_runs') || !hasTable('analysis_tasks') || !hasTable('model_attempts')) {
    return { modelTaskIds: [`source:${analysisId}`], unknown: ['source_ledger_unavailable'] }
  }
  const run = one<{ id: string; status: string; trace_context: string; prompt_version: string; schema_version: string; validator_version: string }>(
    'SELECT id,status,trace_context,prompt_version,schema_version,validator_version FROM analysis_runs WHERE id=?', analysisId)
  if (!run) return { modelTaskIds: [`source:${analysisId}`], unknown: ['source_run_not_persisted'] }
  const trace = traceFrom(safeJson(run.trace_context))
  const tasks = all<{ id: string; task_key: string; status: string; trace_context: string }>('SELECT id,task_key,status,trace_context FROM analysis_tasks WHERE run_id=?', analysisId)
  const attempts = tasks.length ? all<{ id: string; status: string; trace_context: string; provider_request_id: string | null; delivery: string | null }>(
    `SELECT m.id,m.status,m.trace_context,m.provider_request_id,m.delivery FROM model_attempts m JOIN analysis_tasks t ON t.id=m.task_id WHERE t.run_id=?`, analysisId) : []
  const attemptTrace = attempts.map(item => traceFrom(safeJson(item.trace_context))).find((item): item is NonNullable<typeof item> => !!item?.trace_id)
  const dispatch = attempts.filter(item => item.status !== 'prepared').length
  const success = attempts.filter(item => item.status === 'completed').length
  const artifacts = hasTable('analysis_artifacts') ? one<{ n: number }>('SELECT count(*) AS n FROM analysis_artifacts a JOIN analysis_tasks t ON t.id=a.task_id WHERE t.run_id=?', analysisId)?.n || 0 : 0
  const reuse = attempts.filter(item => {
    const context = safeJson(item.trace_context) as { local_replay?: unknown; replay?: unknown; legacy_checkpoint_replay?: unknown; local_projection?: unknown; completed_request_read?: unknown } | undefined
    return context?.local_replay === true || context?.replay === true || context?.legacy_checkpoint_replay === true || context?.local_projection === true || context?.completed_request_read === true
  }).length
  const terminal: OperationTerminalState = run.status === 'ready' ? 'succeeded' : run.status === 'failed' ? 'failed'
    : run.status === 'cancelled' ? 'cancelled' : run.status === 'paused' ? 'interrupted'
      : ['queued', 'running'].includes(run.status) ? 'running' : 'unknown'
  return { terminal, trace: trace || attemptTrace, modelTaskIds: [`source:${analysisId}`],
    resultCount: artifacts, reuseCount: reuse, contractVersion: safeOperationVersion(run.schema_version),
    validationVersion: safeOperationVersion(run.validator_version), dispatchCount: dispatch, settlementCount: attempts.filter(item => item.status !== 'prepared').length,
    modelSuccessCount: success, unknown: [] }
}

function directorFacts(input: { taskId?: string; operationResult?: Record<string, unknown> }): DomainFacts | undefined {
  const taskId = input.taskId || safeOperationId((input.operationResult as { id?: unknown; task_id?: unknown } | undefined)?.id)
    || safeOperationId((input.operationResult as { task_id?: unknown } | undefined)?.task_id)
  if (!taskId) return
  if (!hasTable('script_director_tasks')) return { modelTaskIds: [`director:${taskId}`], unknown: ['director_task_unavailable'] }
  const task = one<{ id: string; status: string; snapshot: string }>('SELECT id,status,snapshot FROM script_director_tasks WHERE id=?', taskId)
  if (!task) return { modelTaskIds: [`director:${taskId}`], unknown: ['director_task_not_persisted'] }
  const snapshot = safeJson(task.snapshot)
  const status = String(snapshot?.status || task.status)
  const terminal: OperationTerminalState = status === 'succeeded' ? 'succeeded' : status === 'failed' ? 'failed'
    : status === 'cancelled' ? 'cancelled' : status === 'paused' || status === 'interrupted' ? 'interrupted'
      : status === 'running' ? 'running' : 'unknown'
  return { terminal, modelTaskIds: [`director:${taskId}`], unknown: [] }
}

function storyboardFacts(input: { taskId?: string; requestIds?: string[]; operationResult?: Record<string, unknown> }): DomainFacts | undefined {
  const result = input.operationResult as { id?: unknown; task?: { id?: unknown }; task_id?: unknown } | undefined
  const taskId = input.taskId || safeOperationId(result?.id) || safeOperationId(result?.task?.id) || safeOperationId(result?.task_id)
  if (!taskId && !input.requestIds?.length) return
  if (!hasTable('script_step_checkpoints')) return { modelTaskIds: taskId ? [`storyboard:${taskId}`] : [], unknown: ['storyboard_task_unavailable'] }
  let rowValue: { payload: string } | undefined
  if (taskId) rowValue = one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE namespace=?', `storyboard-planning-task:${taskId}`)
  if (!rowValue && taskId) rowValue = one<{ payload: string }>(`SELECT payload FROM script_step_checkpoints WHERE namespace LIKE 'storyboard-planning-task:%' AND json_valid(payload)
    AND EXISTS(SELECT 1 FROM json_each(payload,'$.request_ids') WHERE value=?) LIMIT 1`, taskId)
  if (!rowValue) for (const requestId of input.requestIds || []) {
    rowValue = one<{ payload: string }>(`SELECT payload FROM script_step_checkpoints WHERE namespace LIKE 'storyboard-planning-task:%' AND json_valid(payload)
      AND EXISTS(SELECT 1 FROM json_each(payload,'$.request_ids') WHERE value=?) LIMIT 1`, requestId)
    if (rowValue) break
  }
  const state = safeJson(rowValue?.payload)
  const snapshot = state?.snapshot && typeof state.snapshot === 'object' ? state.snapshot as Record<string, unknown> : undefined
  const id = taskId || safeOperationId(snapshot?.id)
  const status = String(snapshot?.status || '')
  const terminal: OperationTerminalState = status === 'succeeded' ? 'succeeded' : status === 'failed' ? 'failed'
    : status === 'cancelled' ? 'cancelled' : status === 'interrupted' ? 'interrupted' : status === 'running' ? 'running' : 'unknown'
  const resultObject = snapshot?.result && typeof snapshot.result === 'object' ? snapshot.result as Record<string, unknown> : undefined
  const scenes = Array.isArray(resultObject?.scenes) ? resultObject.scenes.length : undefined
  const modelTaskIds = id ? [`storyboard:${id}`] : []
  let trace: DomainFacts['trace']
  for (const modelTaskId of modelTaskIds) {
    if (!hasTable('model_request_tasks')) break
    const task = one<{ trace_context: string }>('SELECT trace_context FROM model_request_tasks WHERE id=?', modelTaskId)
    trace = task ? traceFrom(safeJson(task.trace_context)) : undefined
    if (trace?.trace_id) break
  }
  return { terminal, trace, modelTaskIds, ...(scenes !== undefined ? { resultCount: scenes } : {}), unknown: snapshot ? [] : ['storyboard_snapshot_unknown'] }
}

function canvasFacts(input: { runId?: string; projectId: string; operationResult?: Record<string, unknown> }): DomainFacts | undefined {
  const preparation = input.operationResult?.preparation && typeof input.operationResult.preparation === 'object'
    ? input.operationResult.preparation as Record<string, unknown> : undefined
  const runId = input.runId || safeOperationId(preparation?.run_id) || safeOperationId(input.operationResult?.run_id)
  if (!runId) return
  if (!hasTable('model_unit_checkpoints')) return { modelTaskIds: [], unknown: ['canvas_run_unavailable'] }
  let status: string | undefined, resultCount: number | undefined
  for (const rowValue of all<{ payload: string }>(`SELECT payload FROM model_unit_checkpoints WHERE project_id=? AND namespace LIKE 'canvas-preparation-runs:%'`, input.projectId)) {
    const manifest = safeJson(rowValue.payload)?.steps as Record<string, unknown> | undefined
    const value = manifest && typeof manifest.manifest === 'object' ? (manifest.manifest as Record<string, unknown>).value as Record<string, unknown> | undefined : undefined
    const runs = Array.isArray(value?.runs) ? value!.runs as Array<Record<string, unknown>> : []
    const found = runs.find(item => item.id === runId)
    if (found) { status = String(found.state || ''); const profiles = (found.plan as { profiles?: unknown[] } | undefined)?.profiles; resultCount = Array.isArray(profiles) ? profiles.length : undefined; break }
  }
  const terminal: OperationTerminalState = status === 'complete' ? 'succeeded' : status === 'failed' ? 'failed'
    : status === 'cancelled' ? 'cancelled' : status === 'partial' ? 'partial' : status === 'unknown' || status === 'interrupted' ? 'interrupted'
      : status === 'running' || status === 'idle' ? 'running' : 'unknown'
  return { terminal, ...(resultCount !== undefined ? { resultCount } : {}), modelTaskIds: [], unknown: status ? [] : ['canvas_run_not_persisted'] }
}

function operationFacts(operationId?: string) {
  if (!operationId || !hasTable('ai_operations')) return undefined
  return one<{ id: string; state: string; status_code: number | null; result: string | null; model_task_id: string | null; lease_until: number }>(
    'SELECT id,state,status_code,result,model_task_id,lease_until FROM ai_operations WHERE id=?', operationId)
}

function businessFacts(operationId: string, aliases: string[]) {
  if (!one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='business_tasks'")) return undefined
  const direct = one<{ id: string; state: string; domain_task_id: string | null; model_task_ids: string; operation_ids: string; summary: string }>(
    `SELECT id,state,domain_task_id,model_task_ids,operation_ids,summary FROM business_tasks WHERE id=? OR domain_task_id IN (${aliases.map(() => '?').join(',') || 'NULL'})
      OR EXISTS(SELECT 1 FROM json_each(business_tasks.operation_ids) WHERE value=?) ORDER BY created_at DESC LIMIT 1`,
    `operation:${operationId}`, ...aliases, operationId)
  return direct
}

function legacyModelFacts(modelTaskIds: string[], correlated: Set<string>) {
  const ids = [...new Set(modelTaskIds)].filter(Boolean)
  if (!ids.length || !one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='model_request_tasks'")) return { attempts: [] as OperationAttemptReconciliation[], settled: 0, count: 0 }
  let attempts: OperationAttemptReconciliation[] = []
  let count = 0, settled = 0
  for (const id of ids) {
    const task = one<{ id: string; trace_context: string }>('SELECT id,trace_context FROM model_request_tasks WHERE id=?', id)
    if (!task) continue
    for (const item of all<{ id: string; state: string; metrics: string }>('SELECT id,state,metrics FROM model_request_attempts WHERE task_id=?', id)) {
      if (correlated.has(item.id)) continue
      count++
      if (item.state === 'settled') settled++
      let metrics: Record<string, unknown> = {}
      try { metrics = JSON.parse(item.metrics) as Record<string, unknown> } catch { /* categories only */ }
      const delivery = deliveries.has(String(metrics.delivery)) ? String(metrics.delivery) : undefined
      const failure = failureCodes.has(String(metrics.failure_reason)) ? String(metrics.failure_reason) : undefined
      attempts.push({ request_id: item.id, model_task_id: id, transport: safeOperationCode(metrics.transport_kind) || 'unknown',
        dispatch: 'unknown', settlement: item.state === 'settled' ? 'settled' : 'unknown', ...(delivery ? { delivery } : {}),
        model_success: false, metrics_only: item.state === 'settled', result_reused: false, ...(failure ? { failure } : {}),
        result_count: 0, reuse_count: 0, legacy: true })
    }
  }
  return { attempts, settled, count }
}

export function reconcileOperationCorrelation(value: string): OperationReconciliation | undefined {
  initOperationCorrelation()
  const resolved = resolveOperationCorrelation(value)
  if (!resolved) return undefined
  const aliases = all<{ alias: string }>('SELECT alias FROM operation_correlation_aliases WHERE correlation_id=?', resolved.id).map(item => item.alias)
  const aliasOperationId = aliases.find(item => !!operationFacts(item))
  const operationId = resolved.operation_id || aliasOperationId
  const operation = operationFacts(operationId)
  const operationResult = safeJson(operation?.result)
  const business = businessFacts(operationId || resolved.id, aliases)
  const businessModelIds = business ? (() => { try { const parsed = JSON.parse(business.model_task_ids) as unknown; return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [] } catch { return [] } })() : []
  const sourceId = aliases.find(item => item.startsWith('source:'))?.slice(7) || (resolved.id.startsWith('source:') ? resolved.id.slice(7) : undefined)
    || safeOperationId((operationResult as { id?: unknown } | undefined)?.id)
  const directorId = aliases.find(item => item.startsWith('director:'))?.slice(9) || (resolved.id.startsWith('director:') ? resolved.id.slice(9) : undefined)
  const storyboardId = aliases.find(item => item.startsWith('storyboard:'))?.slice(11) || (resolved.id.startsWith('storyboard:') ? resolved.id.slice(11) : undefined)
    || business?.domain_task_id || undefined
  const canvasId = aliases.find(item => item.startsWith('canvas:'))?.slice(7) || (resolved.id.startsWith('canvas:') ? resolved.id.slice(7) : undefined)
    || business?.domain_task_id || undefined
  const domainFacts = resolved.domain === 'source' ? sourceFacts({ analysisId: sourceId, operationId: resolved.operation_id || undefined, operationResult })
    : resolved.domain === 'director' ? directorFacts({ taskId: directorId, operationResult })
      : resolved.domain === 'storyboard' ? storyboardFacts({ taskId: storyboardId, requestIds: aliases.filter(item => item.startsWith('request:')).map(item => item.slice(8)), operationResult })
        : resolved.domain === 'canvas' ? canvasFacts({ runId: canvasId, projectId: resolved.project_id, operationResult })
          : undefined
  const correlated = counts(resolved.id)
  const correlatedIds = new Set(correlated.attempts.map(item => item.request_id))
  const modelTaskIds = [...new Set([resolved.model_task_id, operation?.model_task_id, ...(domainFacts?.modelTaskIds || []), ...businessModelIds].filter((item): item is string => !!item))]
  const legacy = legacyModelFacts(modelTaskIds, correlatedIds)
  const allAttempts = [...correlated.attempts.map(attemptView), ...legacy.attempts]
  let terminal = resolved.terminal_state, terminalSource: OperationReconciliation['terminal']['source'] = 'correlation'
  if (resolved.persistence_state === 'failed' || resolved.confirmation_state === 'failed') { terminal = 'failed'; terminalSource = 'correlation' }
  else if (terminal === 'running' || terminal === 'unknown') {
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
    ? resolved.termination : terminal === 'running' ? 'unknown' : terminalMap[terminal as Exclude<OperationTerminalState, 'running'>] || 'unknown'
  const trace = resolved.trace_id ? { name: 'ai_operation', state: 'present' as const, trace_id: resolved.trace_id, ...(resolved.root_span_id ? { root_span_id: resolved.root_span_id } : {}) }
    : domainFacts?.trace?.trace_id ? { name: 'ai_operation', ...domainFacts.trace }
      : { name: 'ai_operation', state: resolved.trace_state === 'unknown' ? 'unknown' as const : resolved.trace_state }
  const unknown = mergeFacts(resolved.unknown_facts, domainFacts?.unknown, [])
  if (trace.state === 'unknown' || trace.state === 'absent') unknown.push('trace_correlation_unknown')
  if (!resolved.contract_version && !domainFacts?.contractVersion) unknown.push('contract_version_unknown')
  if (!resolved.validation_version && !domainFacts?.validationVersion) unknown.push('validation_version_unknown')
  if (resolved.environment === 'unknown') unknown.push('environment_unknown')
  if (resolved.build_version === 'unknown') unknown.push('build_version_unknown')
  if (legacy.count) unknown.push('dispatch_evidence_missing')
  if (terminal === 'succeeded' && correlated.dispatch === 0 && !domainFacts?.dispatchCount) unknown.push('zero_dispatch_success')
  if (terminal === 'interrupted' && resolved.runtime_id !== runtimeId) unknown.push('restart_unknown_outcome')
  if (terminal === 'partial') unknown.push('partial_result')
  const modelSuccess = domainFacts?.modelSuccessCount ?? correlated.success
  const dispatch = domainFacts?.dispatchCount ?? correlated.dispatch
  const settlement = domainFacts?.settlementCount ?? correlated.settlement
  const effectiveOperationId = operation?.id || resolved.operation_id || undefined
  return { id: resolved.id, project_id: resolved.project_id, domain: resolved.domain, ...(resolved.parent_id ? { parent_id: resolved.parent_id } : {}),
    round_kind: resolved.round_kind, round_index: resolved.round_index, ...(resolved.round_key ? { round_key: resolved.round_key } : {}),
    ...(effectiveOperationId ? { operation_id: effectiveOperationId } : {}), ...(resolved.business_task_id || business?.id ? { business_task_id: resolved.business_task_id || business?.id } : {}),
    ...(modelTaskIds.length ? { model_task_id: modelTaskIds[0] } : {}), environment: resolved.environment, build_version: resolved.build_version,
    ...(resolved.contract_version || domainFacts?.contractVersion ? { contract_version: resolved.contract_version || domainFacts?.contractVersion } : {}),
    ...(resolved.validation_version || domainFacts?.validationVersion ? { validation_version: resolved.validation_version || domainFacts?.validationVersion } : {}),
    ...(resolved.stage ? { stage: resolved.stage } : {}), quota_source: resolved.quota_source, trace,
    terminal: { state: terminal, termination, source: terminalSource,
      business_success: terminal === 'succeeded' && resolved.confirmation_state !== 'failed' && resolved.persistence_state !== 'failed' },
    confirmation: resolved.confirmation_state, persistence: resolved.persistence_state,
    model: { dispatch_count: dispatch, settlement_count: settlement, model_success_count: modelSuccess,
      metrics_only_count: correlated.metricsOnly, auxiliary_dispatch_count: correlated.auxiliary,
      legacy_attempt_count: legacy.count, legacy_settled_count: legacy.settled,
      result_count: Math.max(resolved.result_count, domainFacts?.resultCount || 0), reuse_count: Math.max(resolved.reuse_count, domainFacts?.reuseCount || 0) },
    attempts: allAttempts, unknown_facts: mergeFacts(unknown), created_at: resolved.created_at, updated_at: resolved.updated_at }
}

export function operationCorrelationMetadataForTrace(value: string): OperationCorrelationMetadata | undefined {
  const result = reconcileOperationCorrelation(value)
  if (!result) return undefined
  return correlationMetadata({ operation_id: result.id, parent_operation_id: result.parent_id, business_task_id: result.business_task_id,
    model_task_id: result.model_task_id, domain: result.domain, round_kind: result.round_kind, round_index: result.round_index,
    environment: result.environment, build_version: result.build_version, contract_version: result.contract_version,
    validation_version: result.validation_version, stage: result.stage, quota_source: result.quota_source, trace_name: 'ai_operation',
    trace_state: result.trace.state, trace_id: result.trace.trace_id, root_span_id: result.trace.root_span_id,
    terminal_state: result.terminal.state, termination: result.terminal.termination, confirmation_state: result.confirmation,
    persistence_state: result.persistence, business_success: result.terminal.business_success, result_count: result.model.result_count,
    reuse_count: result.model.reuse_count, model_dispatch_count: result.model.dispatch_count, model_settlement_count: result.model.settlement_count,
    model_success_count: result.model.model_success_count, metrics_only_count: result.model.metrics_only_count, unknown_facts: result.unknown_facts })
}

export function listOperationCorrelations(projectId: string): OperationReconciliation[] {
  required<Project>('projects', projectId)
  initOperationCorrelation()
  return all<{ id: string }>('SELECT id FROM operation_correlations WHERE project_id=? ORDER BY created_at DESC,rowid DESC LIMIT 200', projectId)
    .map(item => reconcileOperationCorrelation(item.id)).filter((item): item is OperationReconciliation => !!item)
}

function domainForRoute(route: string): OperationDomain | undefined {
  const path = route.split('?')[0] || ''
  if (/\/script\/source\/analysis(?:\/|$)/.test(path)) return 'source'
  if (/\/script\/director\//.test(path)) return 'director'
  if (/\/script\/storyboard\//.test(path) || /\/storyboard\/clip\//.test(path)) return 'storyboard'
  if (/\/script\/canvas\/prepare$/.test(path) || /\/visual-profiles\/analyze$/.test(path) || /\/canvases\/[^/]+\/node-proposals$/.test(path)) return 'canvas'
  return undefined
}

function stageForRoute(domain: OperationDomain, route: string) {
  const path = route.split('?')[0] || ''
  if (domain === 'source') return /retry|request-recovery|pause/.test(path) ? 'source_recovery' : 'source_analysis'
  if (domain === 'director') return /continue|cancel/.test(path) ? 'director_recovery' : 'director_creation'
  if (domain === 'storyboard') return /resume|cancel/.test(path) ? 'storyboard_recovery' : /clip/.test(path) ? 'clip_storyboard' : 'storyboard_planning'
  return /visual-profiles/.test(path) ? 'visual_organization' : /node-proposals/.test(path) ? 'canvas_adjustment' : 'canvas_preparation'
}

function projectIdForRequest(request: FastifyRequest): string | undefined {
  const direct = /^\/api\/projects\/([^/]+)(?:\/|$)/.exec(request.url)
  return direct ? decodeURIComponent(direct[1]!) : undefined
}

function bodyValue(request: FastifyRequest): Record<string, unknown> {
  return request.body && typeof request.body === 'object' && !Array.isArray(request.body) ? request.body as Record<string, unknown> : {}
}

function stableRequestId(domain: OperationDomain, request: FastifyRequest, headerId?: string): { id: string; operationId?: string; parentId?: string; roundKind: OperationRoundKind } | undefined {
  const body = bodyValue(request), params = (request.params || {}) as Record<string, unknown>
  const task = body.task && typeof body.task === 'object' ? body.task as Record<string, unknown> : undefined
  const recovery = /retry|request-recovery|pause/.test(request.url) || /continue|cancel/.test(request.url) || /resume/.test(request.url)
    || body.restart_from_run_id !== undefined || body.prepare_current_from_run_id !== undefined || body.retry_unit !== undefined || body.retry_units !== undefined
  if (domain === 'source') {
    const analysisId = safeOperationId(body.analysis_id)
    if (analysisId) return { id: `source:${analysisId}`, parentId: `source:${analysisId}`, roundKind: recovery ? 'recovery' : 'business' }
  }
  if (domain === 'director') {
    const taskId = safeOperationId(params.taskId) || safeOperationId(task?.id)
    if (taskId) return { id: `director:${taskId}`, parentId: `director:${taskId}`, roundKind: recovery ? 'recovery' : 'business' }
  }
  if (domain === 'storyboard') {
    const taskId = safeOperationId(params.taskId)
    if (taskId) return { id: `storyboard:${taskId}`, parentId: `storyboard:${taskId}`, roundKind: recovery ? 'recovery' : 'business' }
    const requestId = safeOperationId(body.request_id)
    if (requestId) return { id: `storyboard:${requestId}`, roundKind: 'business' }
  }
  if (domain === 'canvas') {
    const runId = safeOperationId(body.run_id) || safeOperationId(body.restart_from_run_id) || safeOperationId(body.prepare_current_from_run_id)
    const requestId = safeOperationId(body.request_id)
    if (runId) return { id: `canvas:${runId}`, parentId: `canvas:${runId}`, roundKind: recovery ? 'recovery' : 'business' }
    if (requestId) return { id: `canvas:${requestId}`, roundKind: 'business' }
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

function terminalFromPayload(statusCode: number, payload: Record<string, unknown> | undefined, aborted: boolean): { terminal: OperationTerminalState; termination: OperationTermination } | undefined {
  if (aborted || statusCode === 499) return { terminal: 'cancelled', termination: 'cancelled' }
  if (statusCode >= 400) return { terminal: 'failed', termination: 'failed' }
  if (!payload) return
  const nested = (value: unknown) => value && typeof value === 'object' ? value as Record<string, unknown> : undefined
  const status = String(payload.status || nested(payload.task)?.status || nested(payload.snapshot)?.status
    || nested(payload.preparation)?.state || payload.state || '')
  if (['succeeded', 'completed', 'complete', 'ready'].includes(status)) return { terminal: 'succeeded', termination: 'completed' }
  if (status === 'failed') return { terminal: 'failed', termination: 'failed' }
  if (status === 'cancelled') return { terminal: 'cancelled', termination: 'cancelled' }
  if (status === 'partial') return { terminal: 'partial', termination: 'partial' }
  if (['paused', 'interrupted', 'unknown'].includes(status)) return { terminal: 'interrupted', termination: 'unknown' }
  if (['queued', 'running', 'idle', 'pending', 'preparing', 'generating', 'reviewing', 'repairing', 'rechecking'].includes(status)) return { terminal: 'running', termination: 'unknown' }
  return { terminal: 'succeeded', termination: 'completed' }
}

function linkBusinessTask(correlationId: string, operationId: string | undefined, aliases: string[]) {
  if (!one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='business_tasks'")) return
  const business = businessFacts(operationId || correlationId, aliases)
  if (!business) return
  db.prepare('UPDATE operation_correlations SET business_task_id=coalesce(business_task_id,?),updated_at=? WHERE id=?').run(business.id, now(), correlationId)
}

function safe(work: () => void) {
  try { work() } catch { /* Observation never owns business execution. */ }
}

export function registerOperationCorrelation(app: FastifyInstance) {
  initOperationCorrelation()
  app.addHook('preHandler', (request, reply, done) => {
    try {
      const route = request.routeOptions.url || request.url
      if (request.method !== 'POST') return done()
      const domain = domainForRoute(route)
      if (!domain) return done()
      const projectId = projectIdForRequest(request)
      if (!projectId) return done()
      const headerValue = request.headers[aiOperationHeader]
      const headerId = safeOperationId(Array.isArray(headerValue) ? headerValue[0] : headerValue)
      const stable = stableRequestId(domain, request, headerId)!
      let correlation: OperationCorrelationRow | undefined
      if (stable.parentId) {
        const parent = resolveOperationCorrelation(stable.parentId)
        if (parent && stable.roundKind !== 'business') {
          correlation = beginOperationRound(parent.id, { domain, operationId: headerId, stage: stageForRoute(domain, route),
            roundKind: stable.roundKind, roundKey: safeOperationId(`${domain}:${request.method}:${route}`) || undefined,
            projectId })
        } else {
          correlation = beginBusinessOperation({ id: stable.id, projectId, domain, operationId: headerId,
            stage: stageForRoute(domain, route) })
        }
      } else {
        correlation = beginBusinessOperation({ id: stable.id, projectId, domain, operationId: headerId,
          stage: stageForRoute(domain, route) })
      }
      if (!correlation) return done()
      requestCorrelations.set(request, correlation.id)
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
        const outcome = terminalFromPayload(reply.statusCode, parsed, request.raw.aborted)
        if (outcome) {
          const confirmation = parsed.saved === true || parsed.committed === true ? 'confirmed'
            : parsed.saved === false ? 'failed' : target.confirmation_state
          const persistence = parsed.saved === true || parsed.committed === true ? 'saved'
            : parsed.saved === false ? 'failed' : target.persistence_state
          recordOperationOutcome(target.id, { terminalState: outcome.terminal, termination: outcome.termination,
            ...(confirmation !== target.confirmation_state ? { confirmation } : {}),
            ...(persistence !== target.persistence_state ? { persistence } : {}),
            ...(safeOperationCount(parsed.result_count) !== undefined ? { resultCount: parsed.result_count } : {}),
            ...(safeOperationCount(parsed.reuse_count) !== undefined ? { reuseCount: parsed.reuse_count } : {}) })
        }
      }
    })
    done(null, payload)
  })
  app.addHook('onResponse', (request, reply, done) => {
    safe(() => {
      const id = requestCorrelations.get(request), target = id ? resolveOperationCorrelation(id) : undefined
      if (!target) return
      const operationHeader = reply.getHeader(aiOperationHeader)
      if (typeof operationHeader === 'string') linkOperationAlias(target.id, operationHeader)
      const aliases = all<{ alias: string }>('SELECT alias FROM operation_correlation_aliases WHERE correlation_id=?', target.id).map(item => item.alias)
      linkBusinessTask(target.id, target.operation_id || undefined, aliases)
      if (reply.statusCode >= 400 && target.terminal_state === 'running') {
        recordOperationOutcome(target.id, { terminalState: request.raw.aborted ? 'cancelled' : 'failed',
          termination: request.raw.aborted ? 'cancelled' : 'failed' })
      }
    })
    done()
  })
  app.addHook('onError', (request, _reply, _error, done) => {
    safe(() => {
      const id = requestCorrelations.get(request), target = id ? resolveOperationCorrelation(id) : undefined
      if (target && target.terminal_state === 'running') recordOperationOutcome(target.id, { terminalState: 'failed', termination: 'failed' })
    })
    done()
  })
  // Explicit confirmation/save of a prepared canvas run reuses the run alias,
  // so the same business operation owns its persistence result.
  app.addHook('onResponse', (request, reply, done) => {
    safe(() => {
      if (request.method !== 'POST' || request.routeOptions.url !== '/api/projects/:id/script/canvas/commit') return
      const body = bodyValue(request), runId = safeOperationId(body.run_id)
      const target = runId ? resolveOperationCorrelation(`canvas:${runId}`) : undefined
      if (!target) return
      recordOperationOutcome(target.id, { confirmation: reply.statusCode < 400 ? 'confirmed' : 'failed',
        persistence: reply.statusCode < 400 ? 'saved' : 'failed' })
    })
    done()
  })
  app.get('/api/projects/:id/operation-correlations', async request => listOperationCorrelations((request.params as { id: string }).id))
  const read = (request: FastifyRequest, reply: { code: (code: number) => { send: (value: unknown) => unknown } }) => {
    const value = reconcileOperationCorrelation((request.params as { correlationId: string }).correlationId)
    return value || reply.code(404).send({ detail: '操作关联不存在', code: 'operation_correlation_not_found' })
  }
  app.get('/api/operation-correlations/:correlationId', async (request, reply) => read(request, reply))
  app.get('/api/projects/:id/operation-correlations/:correlationId', async (request, reply) => {
    const value = reconcileOperationCorrelation((request.params as { correlationId: string }).correlationId)
    return value && value.project_id === (request.params as { id: string }).id ? value
      : reply.code(404).send({ detail: '操作关联不存在', code: 'operation_correlation_not_found' })
  })
}

export const operationCorrelationRuntimeId = runtimeId
export { operationDomains }
