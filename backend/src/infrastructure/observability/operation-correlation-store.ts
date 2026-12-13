import { createHash, randomUUID } from 'node:crypto'
import { all, db, now, one } from '../../infrastructure/database/db.js'
import {
  mergeOperationFacts, operationConfirmationStates, operationDeliveries, operationEnvironment, operationEnvironments,
  operationFailureCodes, operationPersistenceStates, operationQuotaSources, operationRoundKinds, operationTerminalMap,
  operationTraceReasons,
  operationTerminalStates, operationTerminations, safeFingerprint, safeOperationCode, safeOperationCount, safeOperationFacts, safeOperationId,
  safeOperationStage, safeOperationVersion,
  type OperationConfirmationState, type OperationCorrelationMetadata, type OperationDomain, type OperationEnvironment,
  type OperationPersistenceState, type OperationQuotaSource, type OperationRoundKind, type OperationTerminalState,
  type OperationTermination, type OperationTraceState,
} from '../../infrastructure/observability/operation-correlation.js'
import { currentOperationCorrelation } from '../../infrastructure/observability/operation-correlation-context.js'

export type OperationTerminalSource = 'correlation' | 'domain' | 'operation' | 'runtime' | 'unknown'
export type OperationCorrelationRow = {
  id: string; project_id: string; domain: OperationDomain; parent_id: string | null; round_kind: OperationRoundKind;
  round_index: number; round_key: string | null; operation_id: string | null; business_task_id: string | null;
  model_task_id: string | null; stage: string | null; environment: OperationEnvironment; build_version: string; package_version: string | null;
  contract_version: string | null; validation_version: string | null; source_fingerprint: string | null; input_fingerprint: string | null;
  quota_source: OperationQuotaSource;
  trace_name: string; trace_state: OperationTraceState; trace_reason: string | null; trace_id: string | null; root_span_id: string | null;
  confirmation_state: OperationConfirmationState; persistence_state: OperationPersistenceState;
  terminal_state: OperationTerminalState; termination: OperationTermination; terminal_source: OperationTerminalSource;
  terminal_at: number; result_count: number; reuse_count: number;
  http_accepted: number; model_expected: number; unknown_facts: string; historical_facts: string; runtime_id: string; created_at: string; updated_at: string;
}
export type OperationCorrelationAttemptRow = {
  correlation_id: string; request_id: string; model_task_id: string | null; round_key: string | null; stage: string | null;
  transport: string; dispatch_state: 'not_dispatched' | 'dispatched' | 'unknown'; settlement_state: 'unknown' | 'settled';
  delivery: string | null; model_success: number; metrics_only: number; result_reused: number; result_count: number;
  reuse_count: number; facts: string; created_at: string; updated_at: string;
}
type AttemptRow = OperationCorrelationAttemptRow
type BeginOperationInput = {
  id?: string; projectId: string; domain: OperationDomain; operationId?: string; businessTaskId?: string; modelTaskId?: string;
  stage?: string; roundKind?: OperationRoundKind; parentId?: string; roundIndex?: number; roundKey?: string;
  contractVersion?: string; validationVersion?: string; quotaSource?: OperationQuotaSource;
  environment?: OperationEnvironment; buildVersion?: string; unknownFacts?: readonly string[]; httpAccepted?: boolean; modelExpected?: boolean;
}
type DispatchInput = { requestId?: unknown; modelTaskId?: unknown; projectId?: string; stage?: unknown; transportKind?: unknown;
  resultReused?: unknown; resultCount?: unknown; reuseCount?: unknown }
type SettlementInput = { requestId?: unknown; modelTaskId?: unknown; stage?: unknown; delivery?: unknown; failureReason?: unknown;
  httpStatus?: unknown; outputStarted?: unknown; resultReused?: unknown; resultCount?: unknown; reuseCount?: unknown }
type OutcomeInput = { terminalState?: OperationTerminalState; termination?: OperationTermination; confirmation?: OperationConfirmationState;
  persistence?: OperationPersistenceState; stage?: string; resultCount?: unknown; reuseCount?: unknown; unknownFacts?: readonly string[];
  businessTaskId?: string; contractVersion?: string; validationVersion?: string; quotaSource?: OperationQuotaSource;
  historicalFacts?: readonly string[];
  /** Monotonic terminal evidence time. Earlier observations cannot replace a
   * newer known terminal; explicit recovery success may replace an older one. */
  observedAt?: number; allowTerminalChange?: boolean; propagate?: boolean; terminalSource?: OperationTerminalSource; modelExpected?: boolean }

const runtimeId = randomUUID()
const terminalListeners = new Map<string, Set<() => void>>()
export function onOperationTerminal(correlationId: string, listener: () => void): () => void {
  const safeId = safeOperationId(correlationId)
  if (!safeId) return () => {}
  const listeners = terminalListeners.get(safeId) || new Set<() => void>()
  listeners.add(listener); terminalListeners.set(safeId, listeners)
  return () => { listeners.delete(listener); if (!listeners.size && terminalListeners.get(safeId) === listeners) terminalListeners.delete(safeId) }
}
function notifyOperationTerminal(correlationId: string, terminal: OperationTerminalState) {
  if (terminal === 'running') return
  const listeners = terminalListeners.get(correlationId)
  if (!listeners) return
  terminalListeners.delete(correlationId)
  for (const listener of listeners) { try { listener() } catch { /* Export listeners never own business execution. */ } }
}
let tablesReady = false, tablesAvailable = true

function buildVersion() {
  return safeOperationVersion(process.env.VIDEO_STUDIO_BUILD_VERSION) || safeOperationVersion(process.env.BUILD_VERSION) || 'unknown'
}
function packageVersion() {
  return safeOperationVersion(process.env.npm_package_version)
}

export function initOperationCorrelation() {
  if (tablesReady) return
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS operation_correlations (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    domain TEXT NOT NULL, parent_id TEXT, round_kind TEXT NOT NULL, round_index INTEGER NOT NULL DEFAULT 0,
    round_key TEXT, operation_id TEXT, business_task_id TEXT, model_task_id TEXT, stage TEXT,
    environment TEXT NOT NULL, build_version TEXT NOT NULL, package_version TEXT, contract_version TEXT, validation_version TEXT,
    source_fingerprint TEXT, input_fingerprint TEXT, quota_source TEXT NOT NULL, trace_name TEXT NOT NULL DEFAULT 'ai_operation', trace_state TEXT NOT NULL DEFAULT 'unknown', trace_reason TEXT,
    trace_id TEXT, root_span_id TEXT, confirmation_state TEXT NOT NULL DEFAULT 'unknown',
    persistence_state TEXT NOT NULL DEFAULT 'unknown', terminal_state TEXT NOT NULL DEFAULT 'running',
    termination TEXT NOT NULL DEFAULT 'unknown', terminal_source TEXT NOT NULL DEFAULT 'correlation',
    terminal_at INTEGER NOT NULL DEFAULT 0, result_count INTEGER NOT NULL DEFAULT 0, reuse_count INTEGER NOT NULL DEFAULT 0,
    http_accepted INTEGER NOT NULL DEFAULT 0, model_expected INTEGER NOT NULL DEFAULT 1, unknown_facts TEXT NOT NULL DEFAULT '[]', historical_facts TEXT NOT NULL DEFAULT '[]', runtime_id TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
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
    CREATE TABLE IF NOT EXISTS operation_correlation_keys (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, correlation_id TEXT NOT NULL REFERENCES operation_correlations(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, key_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(project_id,kind,key_hash,correlation_id));
    CREATE INDEX IF NOT EXISTS idx_operation_correlation_keys_lookup ON operation_correlation_keys(project_id,kind,key_hash);
    CREATE TABLE IF NOT EXISTS operation_correlation_links (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE, from_id TEXT NOT NULL REFERENCES operation_correlations(id) ON DELETE CASCADE,
    to_id TEXT NOT NULL REFERENCES operation_correlations(id) ON DELETE CASCADE, kind TEXT NOT NULL, key_hash TEXT NOT NULL,
    created_at TEXT NOT NULL, PRIMARY KEY(from_id,to_id,kind,key_hash));
    CREATE INDEX IF NOT EXISTS idx_operation_correlation_links_target ON operation_correlation_links(project_id,to_id,kind);
    CREATE TABLE IF NOT EXISTS operation_correlation_aliases (
    alias TEXT PRIMARY KEY, correlation_id TEXT NOT NULL REFERENCES operation_correlations(id) ON DELETE CASCADE, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_operation_correlation_aliases_target ON operation_correlation_aliases(correlation_id);`)
    const columns = db.prepare('PRAGMA table_info(operation_correlations)').all() as Array<{ name: string }>
    if (!columns.some(column => column.name === 'package_version')) db.exec('ALTER TABLE operation_correlations ADD COLUMN package_version TEXT')
    if (!columns.some(column => column.name === 'source_fingerprint')) db.exec('ALTER TABLE operation_correlations ADD COLUMN source_fingerprint TEXT')
    if (!columns.some(column => column.name === 'input_fingerprint')) db.exec('ALTER TABLE operation_correlations ADD COLUMN input_fingerprint TEXT')
    if (!columns.some(column => column.name === 'terminal_source')) db.exec("ALTER TABLE operation_correlations ADD COLUMN terminal_source TEXT NOT NULL DEFAULT 'correlation'")
    if (!columns.some(column => column.name === 'terminal_at')) db.exec('ALTER TABLE operation_correlations ADD COLUMN terminal_at INTEGER NOT NULL DEFAULT 0')
    if (!columns.some(column => column.name === 'http_accepted')) db.exec('ALTER TABLE operation_correlations ADD COLUMN http_accepted INTEGER NOT NULL DEFAULT 0')
    if (!columns.some(column => column.name === 'trace_reason')) db.exec('ALTER TABLE operation_correlations ADD COLUMN trace_reason TEXT')
    if (!columns.some(column => column.name === 'model_expected')) db.exec('ALTER TABLE operation_correlations ADD COLUMN model_expected INTEGER NOT NULL DEFAULT 1')
    if (!columns.some(column => column.name === 'historical_facts')) db.exec('ALTER TABLE operation_correlations ADD COLUMN historical_facts TEXT NOT NULL DEFAULT \'[]\'')
  } catch { tablesAvailable = false }
  tablesReady = true
}

export function operationCorrelationAvailable() {
  initOperationCorrelation()
  return tablesAvailable
}

export function operationCorrelationHttpAccepted(correlationId: string): boolean {
  return row(correlationId)?.http_accepted === 1
}

function row(id: string): OperationCorrelationRow | undefined {
  initOperationCorrelation()
  if (!tablesAvailable) return
  return one<OperationCorrelationRow>('SELECT * FROM operation_correlations WHERE id=?', id)
}

const scopedKey = (projectId: string, value: string) => `${projectId}|${value}`
const scopedCorrelationId = (projectId: string, value: string) => `scoped:${createHash('sha256').update(scopedKey(projectId, value)).digest('hex').slice(0, 32)}`
function aliasTarget(alias: string, projectId?: string): OperationCorrelationRow | undefined {
  initOperationCorrelation()
  if (!tablesAvailable) return
  const target = one<{ correlation_id: string }>('SELECT correlation_id FROM operation_correlation_aliases WHERE alias=?', projectId ? scopedKey(projectId, alias) : alias)
    || one<{ correlation_id: string }>('SELECT correlation_id FROM operation_correlation_aliases WHERE alias=?', alias)
  const result = target ? row(target.correlation_id) : undefined
  return result && (!projectId || result.project_id === projectId) ? result : undefined
}

export function resolveOperationCorrelationId(value: string): string | undefined {
  const id = safeOperationId(value)
  if (!id) return undefined
  return row(id)?.id || aliasTarget(id)?.id
}

export function resolveOperationCorrelation(value: string, projectId?: string): OperationCorrelationRow | undefined {
  const id = safeOperationId(value)
  const direct = id ? row(id) : undefined
  if (direct && (!projectId || direct.project_id === projectId)) return direct
  if (!id) return undefined
  const aliased = aliasTarget(id, projectId)
  if (aliased) return aliased
  return projectId ? row(scopedCorrelationId(projectId, id)) : undefined
}

export function beginBusinessOperation(input: BeginOperationInput, meta?: { created: boolean }): OperationCorrelationRow | undefined {
  initOperationCorrelation()
  if (!tablesAvailable) return
  const requested = safeOperationId(input.id) || randomUUID()
  const direct = row(requested)
  const crossProject = !!direct && direct.project_id !== input.projectId
  const scoped = crossProject ? scopedCorrelationId(input.projectId, requested) : requested
  const existing = row(scoped) || aliasTarget(requested, input.projectId)
  if (existing) {
    if (meta) meta.created = false
    const directRequested = row(requested)
    const crossExisting = !!directRequested && directRequested.id !== existing.id && directRequested.project_id !== existing.project_id
    const next = {
      operation_id: existing.operation_id || (crossExisting ? undefined : safeOperationId(input.operationId)),
      business_task_id: existing.business_task_id || safeOperationId(input.businessTaskId),
      model_task_id: existing.model_task_id || safeOperationId(input.modelTaskId),
      stage: existing.stage || safeOperationStage(input.stage),
      contract_version: existing.contract_version || safeOperationVersion(input.contractVersion),
      validation_version: existing.validation_version || safeOperationVersion(input.validationVersion),
      quota_source: existing.quota_source !== 'unknown' ? existing.quota_source : operationQuotaSources.includes(input.quotaSource as OperationQuotaSource) ? input.quotaSource! : existing.quota_source,
      unknown_facts: mergeOperationFacts(existing.unknown_facts, input.unknownFacts),
    }
    db.prepare(`UPDATE operation_correlations SET operation_id=?,business_task_id=?,model_task_id=?,stage=?,contract_version=?,
      validation_version=?,quota_source=?,http_accepted=max(http_accepted,?),model_expected=min(model_expected,?),unknown_facts=?,historical_facts=?,updated_at=? WHERE id=?`).run(next.operation_id || null, next.business_task_id || null,
      next.model_task_id || null, next.stage || null, next.contract_version || null, next.validation_version || null, next.quota_source,
      input.httpAccepted === true ? 1 : 0, input.modelExpected === false ? 0 : 1, JSON.stringify(next.unknown_facts), existing.historical_facts, now(), existing.id)
    return row(existing.id)
  }
  const id = scoped
  if (meta) meta.created = true
  const parent = safeOperationId(input.parentId) ? resolveOperationCorrelation(input.parentId!, input.projectId) : undefined
  const roundKind = operationRoundKinds.includes(input.roundKind as OperationRoundKind) ? input.roundKind! : 'business'
  const roundIndex = safeOperationCount(input.roundIndex) ?? (roundKind === 'business' ? 0
    : all<{ n: number }>('SELECT count(*) AS n FROM operation_correlations WHERE parent_id=?', parent?.id).at(0)?.n || 0)
  const stamp = now()
  db.prepare(`INSERT INTO operation_correlations
    (id,project_id,domain,parent_id,round_kind,round_index,round_key,operation_id,business_task_id,model_task_id,stage,
     environment,build_version,package_version,contract_version,validation_version,source_fingerprint,input_fingerprint,quota_source,trace_name,trace_state,
     confirmation_state,persistence_state,terminal_state,termination,terminal_source,terminal_at,result_count,reuse_count,
     http_accepted,model_expected,unknown_facts,historical_facts,runtime_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'ai_operation','unknown','unknown','unknown','running','unknown','correlation',0,0,0,?,?,?,'[]',?,?,?)`)
    .run(id, input.projectId, input.domain, parent?.id || safeOperationId(input.parentId) || null, roundKind, roundIndex,
      safeOperationId(input.roundKey) || null, crossProject ? null : safeOperationId(input.operationId) || null, safeOperationId(input.businessTaskId) || null,
      safeOperationId(input.modelTaskId) || null, safeOperationStage(input.stage) || null,
      operationEnvironments.includes(input.environment as OperationEnvironment) ? input.environment : operationEnvironment(),
      safeOperationVersion(input.buildVersion) || buildVersion(), packageVersion() || null,
      safeOperationVersion(input.contractVersion) || null, safeOperationVersion(input.validationVersion) || null, null, null,
      operationQuotaSources.includes(input.quotaSource as OperationQuotaSource) ? input.quotaSource : 'unknown',
      input.httpAccepted === true ? 1 : 0, input.modelExpected === false ? 0 : 1, JSON.stringify(safeOperationFacts(input.unknownFacts)), runtimeId, stamp, stamp)
  if (parent && id !== parent.id) db.prepare('INSERT OR IGNORE INTO operation_correlation_aliases(alias,correlation_id,created_at) VALUES(?,?,?)')
    .run(id, parent.id, stamp)
  return row(id)
}

export function beginOperationRound(parentId: string, input: Omit<BeginOperationInput, 'parentId' | 'projectId'> & { projectId?: string }, meta?: { created: boolean }): OperationCorrelationRow | undefined {
  const parent = resolveOperationCorrelation(parentId)
  if (!parent) return undefined
  const roundKind = input.roundKind && input.roundKind !== 'business' ? input.roundKind : 'subtask'
  const roundIndex = input.roundIndex ?? (all<{ n: number }>('SELECT count(*) AS n FROM operation_correlations WHERE parent_id=?', parent.id).at(0)?.n || 0)
  return beginBusinessOperation({ ...input, id: input.id || `${parent.id}:${roundKind}:${roundIndex}`, projectId: input.projectId || parent.project_id,
    parentId: parent.id, roundKind, roundIndex }, meta)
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
  if (!tablesAvailable) return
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
  if (!tablesAvailable) return
  const resolved = correlationId ? resolveOperationCorrelation(correlationId) : undefined
  if (!resolved) return
  const requestId = safeOperationId(input.requestId)
  if (!requestId) return
  const stamp = now(), existing = attempt(resolved.id, requestId)
  const delivery = operationDeliveries.has(String(input.delivery)) ? String(input.delivery) : 'unknown'
  const failure = operationFailureCodes.has(String(input.failureReason)) ? String(input.failureReason) : undefined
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

export function recordOperationSignal(correlationId: string | undefined, codeValue: unknown): void {
  initOperationCorrelation()
  if (!tablesAvailable) return
  const resolved = correlationId ? resolveOperationCorrelation(correlationId) : undefined
  const code = safeOperationCode(codeValue)
  if (!resolved || !code) return
  db.prepare('UPDATE operation_correlations SET unknown_facts=?,updated_at=? WHERE id=?')
    .run(JSON.stringify(mergeOperationFacts(resolved.unknown_facts, [code])), now(), resolved.id)
}

export function recordOperationTrace(correlationId: string | undefined, value: Partial<OperationCorrelationMetadata> | undefined): void {
  initOperationCorrelation()
  if (!tablesAvailable) return
  const resolved = correlationId ? resolveOperationCorrelation(correlationId) : undefined
  if (!resolved) return
  const traceId = safeOperationId(value?.trace_id)
  const rootSpanId = safeOperationId(value?.root_span_id)
  const state = ['present', 'absent', 'unsampled', 'disabled', 'unknown'].includes(String(value?.trace_state))
    ? value!.trace_state as OperationTraceState : traceId ? 'present' : resolved.trace_state
  const traceReason = operationTraceReasons.includes(value?.trace_reason as typeof operationTraceReasons[number]) ? value?.trace_reason : undefined
  db.prepare('UPDATE operation_correlations SET trace_state=?,trace_reason=coalesce(?,trace_reason),trace_id=coalesce(?,trace_id),root_span_id=coalesce(?,root_span_id),updated_at=? WHERE id=?')
    .run(state, traceReason || null, traceId || null, rootSpanId || null, now(), resolved.id)
}

export function recordOperationOutcome(correlationId: string | undefined, input: OutcomeInput): void {
  initOperationCorrelation()
  if (!tablesAvailable) return
  const resolved = correlationId ? resolveOperationCorrelation(correlationId) : undefined
  if (!resolved) return
  const requestedTerminal: OperationTerminalState = operationTerminalStates.includes(input.terminalState as OperationTerminalState)
    ? input.terminalState as OperationTerminalState : resolved.terminal_state
  const persistence = operationPersistenceStates.includes(input.persistence as OperationPersistenceState) ? input.persistence : resolved.persistence_state
  const confirmation = operationConfirmationStates.includes(input.confirmation as OperationConfirmationState) ? input.confirmation : resolved.confirmation_state
  const forcedFailure = persistence === 'failed' || confirmation === 'failed'
  const requested: OperationTerminalState = forcedFailure && !['failed', 'cancelled'].includes(String(requestedTerminal)) ? 'failed' : requestedTerminal
  const requestedTermination = operationTerminations.includes(input.termination as OperationTermination) ? input.termination
    : requested === 'running' ? 'unknown' : operationTerminalMap[requested as Exclude<OperationTerminalState, 'running'>] || 'unknown'
  const observedAt = typeof input.observedAt === 'number' && Number.isSafeInteger(input.observedAt) && input.observedAt >= 0
    ? input.observedAt : Date.now()
  const changed = requested !== resolved.terminal_state
  const knownCurrent = !['running', 'unknown'].includes(resolved.terminal_state)
  const allowChange = input.allowTerminalChange === true || forcedFailure
  const runningRegression = requested === 'running' && (resolved.terminal_state === 'succeeded'
    || knownCurrent && observedAt < resolved.terminal_at)
  // A late response for an older attempt cannot replace a newer known result.
  // An explicit recovery action may replace an older terminal with newer proof.
  const newerRunning = requested === 'running' && !runningRegression && observedAt >= resolved.terminal_at
  const replace = !runningRegression && (!changed || !knownCurrent || newerRunning || allowChange && observedAt >= resolved.terminal_at)
  const terminal = replace ? requested : resolved.terminal_state
  const termination = replace ? requestedTermination : resolved.termination
  const terminalSource = replace ? (input.terminalSource || 'correlation') : resolved.terminal_source
  const terminalAt = replace && changed ? observedAt : resolved.terminal_at
  const facts = mergeOperationFacts(resolved.unknown_facts, input.unknownFacts)
  const history = mergeOperationFacts(resolved.historical_facts, input.historicalFacts)
  if (!replace) history.push('late_terminal_ignored')
  db.prepare(`UPDATE operation_correlations SET terminal_state=?,termination=?,terminal_source=?,terminal_at=?,confirmation_state=?,persistence_state=?,stage=coalesce(?,stage),
    result_count=coalesce(?,result_count),reuse_count=coalesce(?,reuse_count),business_task_id=coalesce(?,business_task_id),
    model_expected=coalesce(?,model_expected),
    contract_version=coalesce(?,contract_version),validation_version=coalesce(?,validation_version),quota_source=coalesce(?,quota_source),
    unknown_facts=?,historical_facts=?,updated_at=? WHERE id=?`).run(terminal, termination, terminalSource, terminalAt, confirmation, persistence, safeOperationStage(input.stage) || null,
    safeOperationCount(input.resultCount) ?? null, safeOperationCount(input.reuseCount) ?? null, safeOperationId(input.businessTaskId) || null,
    input.modelExpected === undefined ? null : input.modelExpected ? 1 : 0,
    safeOperationVersion(input.contractVersion) || null, safeOperationVersion(input.validationVersion) || null,
    operationQuotaSources.includes(input.quotaSource as OperationQuotaSource) ? input.quotaSource : null,
    JSON.stringify(facts), JSON.stringify(history), now(), resolved.id)
  if (terminal !== 'running') notifyOperationTerminal(resolved.id, terminal)
  // A recovery round is still the same business operation. Intermediate
  // preparation/préflight responses disable propagation explicitly; a known
  // failure/cancel still updates a parent that has not reached a newer terminal.
  if (input.propagate !== false && resolved.parent_id && resolved.round_kind === 'recovery') {
    const parent = row(resolved.parent_id)
    if (parent) {
      const parentKnown = !['running', 'unknown'].includes(parent.terminal_state)
      const parentSame = parent.terminal_state === terminal
      const parentReplace = !(terminal === 'running' && (parent.terminal_state === 'succeeded'
        || parentKnown && observedAt < parent.terminal_at)) && (!parentKnown || parentSame
        || allowChange && observedAt >= parent.terminal_at
        || ['failed', 'cancelled'].includes(terminal) && !['succeeded', 'failed', 'cancelled'].includes(parent.terminal_state))
      if (parentReplace) {
        const parentAt = parent.terminal_state === terminal ? parent.terminal_at : observedAt
        const parentSource = input.terminalSource || 'correlation'
        db.prepare(`UPDATE operation_correlations SET terminal_state=?,termination=?,terminal_source=?,terminal_at=?,stage=coalesce(?,stage),result_count=max(result_count,?),
          reuse_count=max(reuse_count,?),unknown_facts=?,updated_at=? WHERE id=?`).run(terminal, termination, parentSource, parentAt, safeOperationStage(input.stage) || null,
          safeOperationCount(input.resultCount) ?? 0, safeOperationCount(input.reuseCount) ?? 0,
          JSON.stringify(mergeOperationFacts(parent.unknown_facts, facts)), now(), parent.id)
      } else db.prepare('UPDATE operation_correlations SET unknown_facts=?,updated_at=? WHERE id=?')
        .run(JSON.stringify(mergeOperationFacts(parent.unknown_facts, ['late_terminal_ignored'])), now(), parent.id)
      if (terminal !== 'running') notifyOperationTerminal(parent.id, terminal)
    }
  }
}

/** Persist facts derived from the business ledger without inventing a new
 * terminal. Repeated reads and restarts therefore see the same versions,
 * counts and evidence gaps as the first reconciliation view. */
export function recordOperationFacts(correlationId: string | undefined, input: {
  contractVersion?: string; validationVersion?: string; resultCount?: unknown; reuseCount?: unknown;
  sourceFingerprint?: string; inputFingerprint?: string;
  unknownFacts?: readonly string[]; replaceUnknownFacts?: readonly string[]; historicalFacts?: readonly string[]
}): void {
  initOperationCorrelation()
  if (!tablesAvailable) return
  const resolved = correlationId ? resolveOperationCorrelation(correlationId) : undefined
  if (!resolved) return
  const previous = mergeOperationFacts(resolved.unknown_facts)
  const replace = new Set(safeOperationFacts(input.replaceUnknownFacts))
  const desired = new Set(safeOperationFacts(input.unknownFacts))
  const resolvedFacts = previous.filter(fact => replace.has(fact) && !desired.has(fact)).map(fact => `${fact}_resolved`)
  const facts = mergeOperationFacts(previous.filter(fact => !replace.has(fact)), input.unknownFacts)
  const history = mergeOperationFacts(resolved.historical_facts, input.historicalFacts, resolvedFacts)
  db.prepare(`UPDATE operation_correlations SET contract_version=coalesce(contract_version,?),validation_version=coalesce(validation_version,?),
    source_fingerprint=coalesce(source_fingerprint,?),input_fingerprint=coalesce(input_fingerprint,?),
    result_count=max(result_count,?),reuse_count=max(reuse_count,?),unknown_facts=?,historical_facts=?,updated_at=? WHERE id=?`)
    .run(safeOperationVersion(input.contractVersion) || null, safeOperationVersion(input.validationVersion) || null,
      safeFingerprint(input.sourceFingerprint) || null, safeFingerprint(input.inputFingerprint) || null,
      safeOperationCount(input.resultCount) ?? 0, safeOperationCount(input.reuseCount) ?? 0,
      JSON.stringify(facts), JSON.stringify(history), now(), resolved.id)
}

export function linkOperationAlias(correlationId: string | undefined, aliasValue: unknown): void {
  initOperationCorrelation()
  if (!tablesAvailable) return
  const target = correlationId ? resolveOperationCorrelation(correlationId) : undefined
  const alias = safeOperationId(aliasValue)
  if (!target || !alias || alias === target.id) return
  const other = row(alias)
  const stamp = now()
  if (other && other.project_id !== target.project_id) {
    db.prepare('INSERT OR IGNORE INTO operation_correlation_aliases(alias,correlation_id,created_at) VALUES(?,?,?)')
      .run(scopedKey(target.project_id, alias), target.id, stamp)
    return
  }
  const lineage = (ancestorId: string, descendant: OperationCorrelationRow) => {
    let current = descendant.parent_id, seen = new Set<string>()
    while (current && !seen.has(current)) {
      if (current === ancestorId) return true
      seen.add(current)
      current = row(current)?.parent_id || null
    }
    return false
  }
  // Never merge a stable parent or an existing round into its own descendant.
  // Storyboard task ids are also request ids, so a recovery response can echo
  // the root id; deleting it here loses the original model task and self-links
  // the child. Lineage aliases are retained as separate rows instead.
  if (other && (other.id === target.id || lineage(other.id, target) || lineage(target.id, other))) return
  db.prepare('INSERT OR IGNORE INTO operation_correlation_aliases(alias,correlation_id,created_at) VALUES(?,?,?)')
    .run(scopedKey(target.project_id, alias), target.id, stamp)
  db.transaction(() => {
    if (other) {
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
        .run(other.result_count, other.reuse_count, JSON.stringify(mergeOperationFacts(target.unknown_facts, other.unknown_facts)), stamp, target.id)
      db.prepare('DELETE FROM operation_correlations WHERE id=?').run(other.id)
    }
    db.prepare('INSERT OR IGNORE INTO operation_correlation_aliases(alias,correlation_id,created_at) VALUES(?,?,?)').run(alias, target.id, stamp)
  })()
}

const linkKinds = new Set(['storyboard_plan', 'storyboard_review_plan', 'storyboard_repair_plan', 'storyboard_commit_plan', 'storyboard_clip_plan', 'storyboard_clip_review', 'storyboard_clip_adopt', 'storyboard_clip_design', 'canvas_handoff_commit', 'director_tool_draft'])
export function recordOperationKey(correlationId: string | undefined, kind: string, key: string): void {
  initOperationCorrelation()
  if (!tablesAvailable) return
  const target = correlationId ? resolveOperationCorrelation(correlationId) : undefined
  if (!target || !linkKinds.has(kind) || !key) return
  const keyHash = createHash('sha256').update(key).digest('hex')
  db.prepare('INSERT OR IGNORE INTO operation_correlation_keys(project_id,correlation_id,kind,key_hash,created_at) VALUES(?,?,?,?,?)')
    .run(target.project_id, target.id, kind, keyHash, now())
}
export function recordOperationLink(fromId: string | undefined, toId: string | undefined, kind: string, key: string): void {
  initOperationCorrelation()
  if (!tablesAvailable) return
  const from = fromId ? resolveOperationCorrelation(fromId) : undefined, to = toId ? resolveOperationCorrelation(toId) : undefined
  if (!from || !to || from.id === to.id || from.project_id !== to.project_id || !linkKinds.has(kind) || !key) return
  const keyHash = createHash('sha256').update(key).digest('hex')
  db.prepare('INSERT OR IGNORE INTO operation_correlation_links(project_id,from_id,to_id,kind,key_hash,created_at) VALUES(?,?,?,?,?,?)')
    .run(from.project_id, from.id, to.id, kind, keyHash, now())
}
export function operationCorrelationsByKey(projectId: string, kind: string, key: string): string[] {
  initOperationCorrelation()
  if (!tablesAvailable || !linkKinds.has(kind) || !key) return []
  const keyHash = createHash('sha256').update(key).digest('hex')
  return all<{ correlation_id: string }>('SELECT correlation_id FROM operation_correlation_keys WHERE project_id=? AND kind=? AND key_hash=?', projectId, kind, keyHash).map(item => item.correlation_id)
}
export function operationCorrelationLinks(correlationId: string): Array<{ kind: string; key_hash: string; from_id: string; to_id: string }> {
  initOperationCorrelation()
  if (!tablesAvailable) return []
  return all<{ kind: string; key_hash: string; from_id: string; to_id: string }>('SELECT kind,key_hash,from_id,to_id FROM operation_correlation_links WHERE from_id=? OR to_id=? ORDER BY created_at,rowid', correlationId, correlationId)
}

/** Known model-task prefixes describe durable work whose HTTP acceptance is
 * separate from its model execution. Unknown ids never create a correlation. */
export function correlationIdForModelTask(modelTaskId: unknown, projectId?: string): string | undefined {
  const id = safeOperationId(modelTaskId)
  if (!id) return currentOperationCorrelation()?.id
  initOperationCorrelation()
  if (!tablesAvailable) return currentOperationCorrelation()?.id
  const existing = one<{ id: string }>('SELECT id FROM operation_correlations WHERE model_task_id=? ORDER BY created_at LIMIT 1', id)
  if (existing) return existing.id
  const aliased = aliasTarget(id, projectId)?.id
  if (aliased) return aliased
  const current = currentOperationCorrelation()
  if (current && row(current.id)) return current.id
  const prefixed = /^(source|storyboard|director):(.+)$/.exec(id)
  if (!prefixed || !projectId) return undefined
  const domain = prefixed[1] as 'source' | 'storyboard' | 'director'
  return beginBusinessOperation({ id, projectId, domain, modelTaskId: id, stage: `${domain}_model` })?.id
}


export const operationCorrelationRuntimeId = runtimeId
export { row as operationCorrelationRow }
