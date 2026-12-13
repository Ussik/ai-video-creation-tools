import { createHash } from 'node:crypto'
import { canonicalAiValue } from '@video-studio/shared/api/ai-operations'
import { db, now } from '../../infrastructure/database/db.js'
import { withTextResponseRecovery, type BackgroundResponse } from '../../infrastructure/providers/text-background.js'
import { currentModelRequestContext, withModelRequestContext, modelTaskPolicies } from '../generation/model-task-policy.js'
import { TextOutputLimitError, TextProviderError } from '../../infrastructure/providers/text-errors.js'
import { currentStructuredDispatchIntent, protectStructuredDispatchIntent, type StructuredDispatchIntent } from '../generation/model-request-admission.js'
import { initSourceModelAdmission, recordSourceModelAdmission, sourceModelAdmissionDenied, verifiedStoryDelivery, verifiedStoryTruncation } from './source-model-admission.js'
export { sourceModelAdmissionFact, applyTrustedNotSentToCheckpoint } from './source-model-admission.js'
export type { SourceModelAdmissionFact, SourceModelAdmissionQuery } from './source-model-admission.js'
import { isSourceAnalysisContract } from '../generation/source-analysis-contracts.js'
import { initSourceRequestRecovery, sourceRequestBlockers, latestSourceRecoveryEpoch, pendingSourceRecoveryEpoch, pendingSourceRecoveryEpochs, frozenSourceRequest, recordLateSourceRequest, recordSourceDispatch, recordSourceUpstream, sourceRecoveryConflict, sourceRecoveryEpochCurrent, nextOrdinarySourceEpoch, validateSupersededSourceCheckpoint, supersedeSourceCheckpoint, validateSourceRepairContractUpgrade, supersedeSourceRepairContract, unsettledSourceRepairUpgradeEpoch, type SupersededSourceCheckpoint } from './source-request-recovery.js'
import { currentInitialSourceRepairRequest, currentDerivedSourceRepairCorrectionRequest, currentFrozenSourceCorrectionRead, sourceRepairReferencePolicy,
  type SourceRepairContractUpgrade, type SourceRepairUpgradeBinding, type InitialSourceRepairRequest,
  type DerivedSourceRepairCorrectionRequest } from './source-repair-request-identity.js'
import type { SourceAnalyzer } from './script-source-analysis.js'
import { currentInitialSourceStoryRequest, currentInitialSourceQualityRequest, currentDerivedSourceCorrectionRequest,
  type InitialSourceStoryRequest, type InitialSourceQualityRequest, type DerivedSourceCorrectionRequest } from './source-story-dispatch-identity.js'
import { estimateCompletionTime } from './smart-recovery-decision.js'
import { addRequestRecoveryFields } from '../../infrastructure/database/request-recovery-migration.js'
import { initSourceStoryRequestAttempts, isSourceStoryPartContract, readSourceStoryResponse, recordSourceStoryAttempt,
  sourceStoryAttemptKeys, sourceStoryAttemptMatchesTask, sourceStoryOutputLimit, sourceStoryTaskAttemptKeys } from './source-story-request-attempts.js'
import { bindTruncatedDelivery, SettledOutputReplayMiss } from '../generation/model-output.js'
import { initSourceAnalysisTaskLedger } from './source-analysis-task-ledger.js'

/** Directory-page transport that never produced a body. `retry` may buy the
 * same page again; `stop` stays continuable but must not purchase another call. */
export const directoryPageSilentTransport = Symbol.for('video-studio.directory-page-silent-transport')
export type DirectoryPageSilentTransport = { action: 'retry' | 'stop'; taskKey?: string }

const directoryPageContracts = new Set(['script_source_map', 'script_source_map_page'])

function observedDirectoryOutput(issue: TextProviderError, metrics: { outputStarted: boolean; responseChars: number; outputTokens: number }) {
  const diagnostics = issue.providerDiagnostics
  return metrics.outputStarted || metrics.responseChars > 0 || metrics.outputTokens > 0 || issue.outputStarted || !!issue.partialText
    || issue.delivery === 'output_started' || issue.delivery === 'completed'
    || (diagnostics?.response_chars ?? 0) > 0 || (diagnostics?.output_tokens ?? 0) > 0
}

/** Zero-output rejection or a disconnect before the first character, only for
 * one directory page. Body text, output that already started, and every other
 * contract keep the original unknown-request barrier. */
function directorySilentTransport(contract: string | undefined, issue: unknown, ledgerDelivery: string,
  metrics: { outputStarted: boolean; responseChars: number; outputTokens: number; httpStatus?: number }, taskKey?: string): DirectoryPageSilentTransport | undefined {
  if (!directoryPageContracts.has(contract || '') || !(issue instanceof TextProviderError) || observedDirectoryOutput(issue, metrics)) return
  if (typeof (issue as { code?: unknown }).code === 'string') return
  const status = issue.upstreamStatus ?? metrics.httpStatus
  const effective = ledgerDelivery !== 'unknown' ? ledgerDelivery : issue.delivery !== 'unknown' ? issue.delivery : ledgerDelivery
  const rejected = effective === 'rejected' || effective === 'not_sent'
    || (typeof status === 'number' && status >= 400 && effective !== 'accepted' && effective !== 'output_started' && effective !== 'completed')
  const disconnected = (effective === 'accepted' || issue.delivery === 'accepted' || ledgerDelivery === 'accepted')
    && (issue.failureReason === 'disconnected' || issue.upstreamCode === 'stream_disconnected' || issue.rawReason === 'stream_disconnected' || issue.rawReason === 'disconnected')
  if (!rejected && !disconnected) return
  return { action: issue.retryable ? 'retry' : 'stop', ...(typeof taskKey === 'string' && /^directory:\d+$/.test(taskKey) ? { taskKey } : {}) }
}

type RequestRow = { state: string; run_id: string; result: string | null; delivery: string; response_key?: string | null;
  dispatched_at?: number | null; expected_completion_ms?: number | null; recovery_strategy?: string | null }
const digest = (value: unknown) => createHash('sha256').update(canonicalAiValue(value)).digest('hex')
const requestScope = (identity: unknown, namespace?: string) => digest(namespace ? { identity, controlled_recovery: namespace } : identity)
const ledgerKey = (base: string, namespace?: string) => namespace ? digest(['source-controlled-request-v1', namespace, base]) : base
const storyTaskKey = () => currentInitialSourceStoryRequest()?.task_key ?? currentModelRequestContext()?.resultDetails?.task_key
/** Internal gap-round identity keeps the semantic prompt unchanged while the
 * wire/ledger identity changes only for an explicitly confirmed retry. */
const gapRequestNamespace = (fallback?: string) => {
  const context = currentModelRequestContext()
  const round = context?.resultDetails?.gap_round
  return context?.resultDetails?.request_category === 'targeted' && Number.isSafeInteger(round) && (round as number) > 0
    ? `${fallback ? fallback + ':' : ''}gap-round:${round}` : fallback
}
const readRequest = (projectId: string, scope: string, key: string) => db.prepare(`SELECT state,run_id,result,delivery,
  response_key,dispatched_at,expected_completion_ms,recovery_strategy FROM source_model_requests WHERE project_id=? AND scope=? AND request_key=?`)
  .get(projectId, scope, key) as RequestRow | undefined

function storyAttemptForRun(projectId: string, scope: string, wireKey: string, runs: string[]) {
  const keys = sourceStoryAttemptKeys(projectId, scope, wireKey)
  const intent = currentStructuredDispatchIntent()
  const taskKey = storyTaskKey()
  const targeted = currentModelRequestContext()?.resultDetails?.request_category === 'targeted'
  if (targeted && intent) {
    if (!taskKey) sourceUnknownRequest()
    const proof = verifiedStoryDelivery(projectId, { scope, runs, taskKey, wireKey, intent })
    if (!proof) sourceUnknownRequest()
    if (proof.state === 'completed') return { state: proof.state, delivery: 'completed', result: proof.result }
  }
  const links = intent ? db.prepare(`SELECT DISTINCT request_key FROM source_model_admission_events
    WHERE project_id=? AND scope=? AND intent_id=? AND input_hash=? AND phase=? AND outcome='dispatched'`)
    .all(projectId, scope, intent.intent_id, intent.input_hash, intent.phase) as Array<{ request_key: string }> : []
  // A deployed prompt change may leave a marker for different wire bytes.
  // Prove termination from the old intent, without reading it as a new answer.
  if (links.length === 1 && !keys.includes(links[0]!.request_key)) {
    const oldKey = links[0]!.request_key
    const prior = latestSourceRecoveryEpoch(projectId, scope, oldKey, runs) ?? readRequest(projectId, scope, oldKey)
    if (prior && runs.includes(prior.run_id) && sourceStoryAttemptMatchesTask(projectId, scope, oldKey, storyTaskKey()) &&
      (prior.state === 'completed' && typeof prior.result === 'string' || prior.state === 'failed' ||
        prior.state === 'settled' && ['not_sent', 'rejected'].includes(prior.delivery))) {
      throw new SettledOutputReplayMiss('原契约对应的请求已结束，完整响应已按原身份保留')
    }
  }
  for (const key of keys) {
    if (links.length && !links.some(link => link.request_key === key)) continue
    if (!sourceStoryAttemptMatchesTask(projectId, scope, key, storyTaskKey())) continue
    const row = latestSourceRecoveryEpoch(projectId, scope, key, runs) ?? readRequest(projectId, scope, key)
    if (!row || !runs.includes(row.run_id)) continue
    if (intent && row.state === 'settled' && row.delivery === 'completed')
      throwVerifiedStoryLimit(projectId, scope, runs, wireKey, taskKey, key, intent)
    if (links.length === 1 && (row.state === 'failed' || row.state === 'settled' && row.result === null &&
      ['not_sent', 'rejected'].includes(row.delivery))) {
      throw new SettledOutputReplayMiss('上次模型请求已结束，可按当前任务继续')
    }
    return row
  }
}

function sourceUnknownRequest(): never {
  throw Object.assign(new Error('上次原稿分析请求的受理结果未知，不能自动重新生成。'), {
    statusCode: 409, code: 'source_request_unknown', outcome_certainty: 'unknown', failure_stage: 'recovery', delivery: 'unknown', retryable: false,
  })
}

/** A settled limit is still only evidence for the attempt that actually sent
 * it. Unmatched identity stays unknown and cannot be replayed as new work. */
function throwVerifiedStoryLimit(projectId: string, scope: string, runs: string[], wireKey: string,
  taskKey: string | undefined, key: string, intent: StructuredDispatchIntent): never {
  const proof = taskKey && verifiedStoryTruncation(projectId, { scope, runs, taskKey, wireKey, intent })
  if (!proof || proof.dispatch.request_key !== key) sourceUnknownRequest()
  throw bindTruncatedDelivery(proof.error, intent, proof.dispatch, proof.missing)
}

/** A completed recovery can outlive its analysis run. Read only the latest
 * epoch for the exact directory request, keeping the original ledger intact. */
function completedDirectoryRecovery(projectId: string, scope: string, key: string,
  base: RequestRow | undefined, contractName: string | undefined): string | undefined {
  if (base?.state !== 'dispatched' || contractName !== 'script_source_map') return
  const latest = db.prepare(`SELECT state,delivery,result,consumed_at,local_request_id FROM source_request_recovery_epochs
    WHERE project_id=? AND scope=? AND request_key=? ORDER BY sequence DESC LIMIT 1`)
    .get(projectId, scope, key) as Pick<RequestRow, 'state' | 'delivery' | 'result'> & {
      consumed_at: string | null; local_request_id: string | null
    } | undefined
  if (latest?.state === 'completed' && latest.delivery === 'completed' && latest.consumed_at && latest.local_request_id) {
    return latest.result ?? undefined
  }
}
export function initSourceModelRecovery() {
  db.exec(`CREATE TABLE IF NOT EXISTS source_model_runs (id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS source_model_requests (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,request_key TEXT NOT NULL,run_id TEXT NOT NULL,state TEXT NOT NULL,delivery TEXT NOT NULL,
    result TEXT,response_key TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(project_id,scope,request_key));
    CREATE TABLE IF NOT EXISTS source_model_responses (project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scope TEXT NOT NULL,response_key TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(project_id,scope,response_key));`)
  const columns = db.prepare('PRAGMA table_info(source_model_requests)').all() as Array<{ name: string }>
  if (!columns.some(column => column.name === 'response_key')) db.exec('ALTER TABLE source_model_requests ADD COLUMN response_key TEXT')
  addRequestRecoveryFields(db)
  initSourceStoryRequestAttempts()
  initSourceRequestRecovery()
  initSourceModelAdmission()
  // The task ledger is additive. Existing checkpoints and request rows remain
  // the execution source of truth while migrations are rolled out per stage.
  initSourceAnalysisTaskLedger()
}

/** UI eligibility is read-only; actual re-entry still verifies the exact request. */
export function sourceModelRecoveryBlocked(projectId: string, runIds: string[]): boolean {
  return sourceRequestBlockers(projectId, runIds).length > 0
}

/** Find the outstanding response for the current directory request by its
 * actual wire identity. Shared earlier pages do not establish ownership. */
export function sourceBlockedDirectoryRunIds(projectId: string, identity: unknown, requestKey: string): string[] {
  const scope = requestScope(identity)
  const base = db.prepare("SELECT run_id FROM source_model_requests WHERE project_id=? AND scope=? AND request_key=? AND state='dispatched'")
    .get(projectId, scope, requestKey) as { run_id: string } | undefined
  if (!base) return []
  const latest = db.prepare('SELECT run_id FROM source_request_recovery_epochs WHERE project_id=? AND scope=? AND request_key=? ORDER BY sequence DESC LIMIT 1')
    .get(projectId, scope, requestKey) as { run_id: string } | undefined
  return sourceRequestBlockers(projectId, [base.run_id, ...(latest ? [latest.run_id] : [])])
    .filter(blocker => blocker.scope === scope && blocker.request_key === requestKey)
    .map(blocker => blocker.run_id)
}
export function markSourceModelRun(projectId: string, id: string) {
  initSourceModelRecovery()
  db.prepare('INSERT OR IGNORE INTO source_model_runs (id,project_id) VALUES (?,?)').run(id, projectId)
}
export function hasSourceModelRun(projectId: string, id: string) {
  initSourceModelRecovery()
  return !!db.prepare('SELECT 1 FROM source_model_runs WHERE id=? AND project_id=?').get(id, projectId)
}
/** Local validation may look up complete bytes, but must not register a run,
 * promote a response, prepare a request or enter the provider adapter. */
export function sourceModelCompletedReader(projectId: string, runId: string, identity: unknown,
  completedStoryRunIds: string[] = [], requestNamespace?: string): NonNullable<SourceAnalyzer['readCompleted']> {
  const scope = requestScope(identity, requestNamespace)
  const inherited = new Set(completedStoryRunIds)
  return async (...args) => {
    args[4].throwIfAborted()
    if (!isSourceAnalysisContract(args[3]?.name)) return
    const baseKey = digest([args[1], args[2], args[3]]), key = ledgerKey(baseKey, gapRequestNamespace(requestNamespace))
    if (isSourceStoryPartContract(args[3]?.name)) {
      const row = storyAttemptForRun(projectId, scope, key, [runId, ...inherited])
      if (row?.state === 'dispatched' || row?.state === 'auto_retry_timeout') sourceUnknownRequest()
      return row && readSourceStoryResponse(row)
    }
    const base = db.prepare('SELECT state,run_id,result,delivery FROM source_model_requests WHERE project_id=? AND scope=? AND request_key=?')
      .get(projectId, scope, key) as RequestRow | undefined
    const row = latestSourceRecoveryEpoch(projectId, scope, key, [runId, ...inherited]) ?? base
    const correctionRead = currentFrozenSourceCorrectionRead()
    if (correctionRead) {
      const model = identity && typeof identity === 'object' ? (identity as { model?: unknown }).model : undefined
      const hashes = [correctionRead.base_input_hash, correctionRead.initial_request_key, correctionRead.initial_response_hash,
        correctionRead.correction_input_hash, correctionRead.request_key]
      const repair = correctionRead.kind === 'repair' && args[3]?.name === 'script_source_quality_repair' &&
        correctionRead.binding.policy === sourceRepairReferencePolicy && Number.isSafeInteger(correctionRead.binding.finding_index) &&
        correctionRead.binding.finding_index >= 0 && ['checkpoint_hash', 'finding_hash', 'review_hash', 'findings_hash', 'current_hash']
          .every(field => /^[a-f0-9]{64}$/.test(correctionRead.binding[field as keyof SourceRepairUpgradeBinding] as string))
      const quality = correctionRead.kind === 'quality' && args[3]?.name === 'script_source_quality' &&
        /^[a-f0-9]{64}$/.test(correctionRead.candidate_hash)
      if (model !== args[1] || !repair && !quality || !hashes.every(value => /^[a-f0-9]{64}$/.test(value)) ||
        correctionRead.request_key !== baseKey || correctionRead.initial_request_key === baseKey ||
        correctionRead.correction_input_hash !== createHash('sha256').update(JSON.stringify([args[2], args[3]])).digest('hex') ||
        correctionRead.initial_run_id !== runId && !inherited.has(correctionRead.initial_run_id) ||
        frozenSourceRequest(projectId, scope, ledgerKey(correctionRead.initial_request_key, requestNamespace))) return
      const initial = db.prepare('SELECT state,run_id,result,delivery FROM source_model_requests WHERE project_id=? AND scope=? AND request_key=?')
        .get(projectId, scope, ledgerKey(correctionRead.initial_request_key, requestNamespace)) as RequestRow | undefined
      if (!initial || initial.run_id !== correctionRead.initial_run_id || initial.state !== 'completed' || initial.delivery !== 'completed' ||
        initial.result === null || createHash('sha256').update(initial.result).digest('hex') !== correctionRead.initial_response_hash ||
        !db.prepare('SELECT 1 FROM source_request_dispatch_links WHERE project_id=? AND scope=? AND request_key=? AND run_id=?')
          .get(projectId, scope, ledgerKey(correctionRead.initial_request_key, requestNamespace), initial.run_id)) return
      if (!row || row.run_id !== runId && !inherited.has(row.run_id)) return
      if (row.state === 'dispatched') throw Object.assign(new Error('已冻结纠正请求的最终结果未知，不能自动重新派发。'), {
        statusCode: 409, code: 'source_request_unknown', outcome_certainty: 'unknown',
      })
      if (row.state === 'completed' && row.delivery === 'completed' && row.result !== null) return row.result
      return
    }
    const directoryReply = completedDirectoryRecovery(projectId, scope, key, base, args[3]?.name)
    if (directoryReply !== undefined) return directoryReply
    const story = ['script_source_normalize', 'script_source_story', 'script_source_story_structure_repair', 'script_source_story_local_repair'].includes(args[3]?.name || '') ||
      /^script_source_story_(overview|characters|characters_merge|timeline|threads|uncertainties|fact_verify|fact_supplement)(?:_(?:structure|local)_repair)?$/.test(args[3]?.name || '')
    const initialQuality = ['script_source_quality', 'script_source_quality_repair', 'script_source_quality_repair_batch'].includes(args[3]?.name || '') &&
      !args[2].includes('\n【一次格式修正】\n') && currentModelRequestContext()?.operationStage !== 'format_correction' &&
      !currentDerivedSourceCorrectionRequest() && !currentDerivedSourceRepairCorrectionRequest()
    if (!row || row.run_id !== runId && !((story || initialQuality) && inherited.has(row.run_id))) return
    if (row.state === 'dispatched') throw Object.assign(new Error('上次原稿分析请求的受理结果未知，不能自动重新生成。'), {
      statusCode: 409, code: 'source_request_unknown', outcome_certainty: 'unknown',
    })
    if (row.state === 'completed' && row.delivery === 'completed' && row.result !== null) return row.result
  }
}
export function sourceModelRecovery(projectId: string, runId: string, identity: unknown, generate: SourceAnalyzer,
  options: { completedStoryRunId?: string; completedStoryRunIds?: string[]; supersededCheckpoint?: SupersededSourceCheckpoint;
    requestNamespace?: string;
    onControlledDispatch?: (request: { scope: string; request_key: string; base_request_key: string;
      local_request_id: string; contract_name?: string; intent?: StructuredDispatchIntent }) => void;
    repairContractUpgrade?: () => SourceRepairContractUpgrade | undefined;
    ordinaryStoryDispatch?: (request: InitialSourceStoryRequest) => boolean;
    ordinaryQualityDispatch?: (request: InitialSourceQualityRequest) => boolean;
    ordinaryCorrectionDispatch?: (request: DerivedSourceCorrectionRequest, initialRunId: string) => boolean;
    ordinaryRepairDispatch?: (request: InitialSourceRepairRequest) => boolean;
    ordinaryRepairCorrectionDispatch?: (request: DerivedSourceRepairCorrectionRequest, initialRunId: string) => boolean;
    onLedgerDispatch?: (details: { scope: string; requestKey: string; responseKey?: string; providerRequestId?: string }) => void;
    onLedgerResponseKey?: (responseKey: string) => void;
    onLedgerMetrics?: (details: { providerRequestId?: string; delivery?: string; outputStarted?: boolean }) => void;
    onLedgerSettled?: (details: { delivery: string; unknown: boolean; sent: boolean; releaseUnknown?: boolean }) => void;
    onLedgerPartial?: (payload: string, delivery: string) => void;
    onLedgerComplete?: (payload: string, identity: { scope: string; requestKey: string; responseKey?: string; providerRequestId?: string }) => void } = {}) {
  markSourceModelRun(projectId, runId)
  const scope = requestScope(identity, options.requestNamespace)
  const completedStoryRuns = new Set([...(options.completedStoryRunIds || []),
    ...(options.completedStoryRunId ? [options.completedStoryRunId] : [])])
  const recovery = {
    read(responseScope: string, key: string): BackgroundResponse | undefined {
      const row = db.prepare('SELECT payload FROM source_model_responses WHERE project_id=? AND scope=? AND response_key=?').get(projectId, responseScope, key) as { payload: string } | undefined
      if (!row) return
      const value = JSON.parse(row.payload) as BackgroundResponse
      if (!['creating', 'accepted'].includes(value.state) || value.id !== undefined && !/^resp_[a-zA-Z0-9_-]+$/.test(value.id)) throw Object.assign(new Error('原稿分析的上游响应身份损坏，已停止自动派发'), { statusCode: 409 })
      return value
    },
    save(responseScope: string, key: string, value?: BackgroundResponse) {
      if (!value) { db.prepare('DELETE FROM source_model_responses WHERE project_id=? AND scope=? AND response_key=?').run(projectId, responseScope, key); return }
      db.prepare(`INSERT INTO source_model_responses (project_id,scope,response_key,payload) VALUES (?,?,?,?)
        ON CONFLICT(project_id,scope,response_key) DO UPDATE SET payload=excluded.payload`).run(projectId, responseScope, key, JSON.stringify(value))
    },
  }
  const linkedProviderRequestId = (requestScopeValue: string, requestKey: string, requestRunIds: string[]) => {
    const rows = db.prepare(`SELECT local_request_id FROM source_request_dispatch_links
      WHERE project_id=? AND scope=? AND request_key=? ORDER BY rowid DESC LIMIT 2`).all(projectId, requestScopeValue, requestKey) as Array<{ local_request_id: string }>
    const matching = rows.filter(item => requestRunIds.some(candidate => {
      const row = db.prepare('SELECT 1 FROM source_request_dispatch_links WHERE project_id=? AND scope=? AND request_key=? AND run_id=? AND local_request_id=?')
        .get(projectId, requestScopeValue, requestKey, candidate, item.local_request_id)
      return !!row
    }))
    return matching.length === 1 ? matching[0]!.local_request_id : undefined
  }
  // A process reconstruction may consume the last complete upstream reply once.
  // Repeated semantic work inside the same live run remains intentional new work.
  const delivered = new Set<string>()
  const wrapped: SourceAnalyzer = async (...args) => {
    args[4].throwIfAborted()
    const baseKey = digest([args[1], args[2], args[3]]), wireKey = ledgerKey(baseKey, gapRequestNamespace(options.requestNamespace))
    const storyPart = isSourceStoryPartContract(args[3]?.name)
    const taskKey = storyPart ? storyTaskKey() : undefined
    const runs = [runId, ...completedStoryRuns]
    let key = storyPart ? sourceStoryAttemptKeys(projectId, scope, wireKey)[0]! : wireKey
    const intent = currentStructuredDispatchIntent()
    let enteredProvider = false, completedDispatch = false, dispatchDenied = false, existingBarrier = false
    let cleanupUnsentBackground: (() => void) | undefined
    try {
    if (options.requestNamespace && !options.onControlledDispatch) sourceRecoveryConflict('独立恢复请求缺少本次授权的原子派发门禁，未发起请求')
    const baseRow = readRequest(projectId, scope, key)
    let epoch = latestSourceRecoveryEpoch(projectId, scope, key, [runId, ...completedStoryRuns])
    let row = epoch ?? baseRow
    const correctionAttempt = currentModelRequestContext()?.operationStage === 'format_correction'
    const priorPreparedKey = storyPart && !epoch && row?.state === 'prepared' && row.delivery === 'not_sent' &&
      row.run_id !== runId && !row.response_key && !frozenSourceRequest(projectId, scope, key) ? key : undefined
    if (storyPart && row && runs.includes(row.run_id) && (!epoch || !delivered.has(key)) &&
      sourceStoryAttemptMatchesTask(projectId, scope, key, taskKey)) {
      if (intent && row.state === 'settled' && row.delivery === 'completed')
        throwVerifiedStoryLimit(projectId, scope, runs, wireKey, taskKey, key, intent)
      const result = readSourceStoryResponse(row)
      if (result !== undefined) { delivered.add(key); return result }
    }
    if (storyPart && !epoch && baseRow && !frozenSourceRequest(projectId, scope, key) &&
      (priorPreparedKey || baseRow.state === 'completed' && !correctionAttempt || baseRow.state === 'failed' ||
        baseRow.state === 'settled' && ['not_sent', 'rejected', 'completed'].includes(baseRow.delivery))) {
      key = digest(['source-story-request-attempt-v1', wireKey, key])
      row = undefined
    }
    if (!epoch && !delivered.has(key)) {
      const directoryReply = completedDirectoryRecovery(projectId, scope, key, baseRow, args[3]?.name)
      if (directoryReply !== undefined) {
        delivered.add(key)
        return directoryReply
      }
    }
    if (row?.state === 'dispatched' || row?.state === 'auto_retry_timeout') {
      existingBarrier = true
      protectStructuredDispatchIntent(intent)
      if (!row.response_key || row.state === 'auto_retry_timeout' || storyPart && !runs.includes(row.run_id)) sourceUnknownRequest()
      const responseScope = epoch ? scope + ':epoch:' + epoch.id
        : storyPart && key !== wireKey ? scope + ':story-attempt:' + key : scope
      const saved = recovery.read(responseScope, row.response_key)
      if (saved?.state !== 'accepted' || !saved.id) sourceUnknownRequest()
    }
    const assertNoUnresolvedStoryAttempt = () => {
      if (!taskKey) return
      const other = sourceStoryTaskAttemptKeys(projectId, scope, taskKey).find(attempt => {
        if (attempt === key) return false
        const prior = latestSourceRecoveryEpoch(projectId, scope, attempt, runs) ?? readRequest(projectId, scope, attempt)
        return prior && runs.includes(prior.run_id) && ['dispatched', 'auto_retry_timeout'].includes(prior.state)
      })
      if (other) {
        existingBarrier = true
        protectStructuredDispatchIntent(intent)
        sourceUnknownRequest()
      }
    }
    assertNoUnresolvedStoryAttempt()
    // A failed row is an explicitly terminated attempt. Its delivery records
    // how far that previous attempt got, not whether this attempt was sent.
    existingBarrier = row?.state === 'dispatched' || !!row && row.state !== 'failed' &&
      ['accepted', 'output_started', 'unknown'].includes(row.delivery)
    if (existingBarrier) protectStructuredDispatchIntent(intent)
    // A compatible explicit continuation may recover an exact directory page, whole-story or
    // initial quality-repair reply. Correction prompts and quality-repair
    // structure patches remain new work; all replies still require the same
    // scope and request identity and pass the caller's full validation again.
    const inheritedStory = row !== undefined && completedStoryRuns.has(row.run_id) &&
      (['script_source_normalize', 'script_source_map', 'script_source_map_page', 'script_source_story', 'script_source_story_structure_repair'].includes(args[3]?.name || '') ||
        ['script_source_quality_repair', 'script_source_quality_repair_batch'].includes(args[3]?.name || '') && !args[2].includes('\n【一次格式修正】\n') &&
          currentModelRequestContext()?.operationStage !== 'format_correction' && !currentDerivedSourceRepairCorrectionRequest())
    if (row?.state === 'completed' && (row.run_id === runId || inheritedStory) && row.result !== null && !delivered.has(key)) {
      if (row.run_id !== runId) {
        // Promote before delivery so a crash before the business checkpoint
        // can replay this complete reply under the new execution identity.
        // A failed write stops locally without issuing another provider call.
        if (epoch) db.prepare("UPDATE source_request_recovery_epochs SET run_id=?,updated_at=? WHERE id=? AND run_id=? AND state='completed'").run(runId, now(), epoch.id, row.run_id)
        else db.prepare(`UPDATE source_model_requests SET run_id=?,updated_at=?
          WHERE project_id=? AND scope=? AND request_key=? AND run_id=? AND state='completed'`)
          .run(runId, now(), projectId, scope, key, row.run_id)
      }
      options.onLedgerComplete?.(row.result, { scope, requestKey: key,
        ...(row.response_key ? { responseKey: row.response_key } : {}),
        ...(linkedProviderRequestId(scope, key, runs) ? { providerRequestId: linkedProviderRequestId(scope, key, runs) } : {}) })
      delivered.add(key)
      return row.result
    }
    if (epoch?.state === 'superseded') sourceRecoveryConflict('原请求的恢复许可已因检查点失效而作废，不能重新派发该请求')
    let dispatched = row?.state === 'dispatched', delivery = row?.delivery || 'not_sent'
    let outputStarted = false, responseChars = 0, outputTokens = 0, httpStatus: number | undefined
    const pendingEpoch = pendingSourceRecoveryEpoch(projectId, [runId, ...completedStoryRuns]) ??
      (currentInitialSourceRepairRequest() && options.repairContractUpgrade ? unsettledSourceRepairUpgradeEpoch(projectId, runId) : undefined)
    const differsFromPending = pendingEpoch && (pendingEpoch.scope !== scope || pendingEpoch.request_key !== key)
    const supersession = differsFromPending ? options.supersededCheckpoint : undefined
    const repairRequest = differsFromPending ? currentInitialSourceRepairRequest() : undefined
    const repairUpgrade = () => {
      const current = options.repairContractUpgrade?.()
      const model = identity && typeof identity === 'object' ? (identity as { model?: unknown }).model : undefined
      if (!current || !repairRequest || repairRequest.requestKey !== baseKey || args[3]?.name !== 'script_source_quality_repair' ||
        model !== args[1] || canonicalAiValue(current.binding) !== canonicalAiValue(repairRequest.binding)) {
        sourceRecoveryConflict('待恢复请求的提示词或契约已变化；已有结果已保留，不能把旧许可用于另一请求')
      }
      return current
    }
    // A sibling's permit is not authority for this task. A code-owned initial
    // request may instead hold its own explicit ordinary grant, which must not
    // consume, replace or retire any sibling's exact recovery permission.
    const repairBindingValid = (binding: SourceRepairUpgradeBinding) => binding.policy === sourceRepairReferencePolicy &&
      Number.isSafeInteger(binding.finding_index) && binding.finding_index >= 0 &&
      ['checkpoint_hash', 'finding_hash', 'review_hash', 'findings_hash', 'current_hash'].every(field =>
        /^[a-f0-9]{64}$/.test(binding[field as keyof SourceRepairUpgradeBinding] as string))
    const repairInitialGate = !!options.ordinaryRepairDispatch &&
      (args[3]?.name === 'script_source_quality_repair' || args[3]?.name === 'script_source_quality_repair_batch' && !!currentInitialSourceRepairRequest()?.batch) &&
      currentModelRequestContext()?.operationStage !== 'format_correction'
    const repairCorrectionGate = !!options.ordinaryRepairCorrectionDispatch && args[3]?.name === 'script_source_quality_repair' &&
      currentModelRequestContext()?.operationStage === 'format_correction'
    const ordinaryDispatchAllowed = () => {
      const proof = currentInitialSourceStoryRequest(), qualityProof = currentInitialSourceQualityRequest()
      const correctionProof = currentDerivedSourceCorrectionRequest(), repairProof = currentInitialSourceRepairRequest()
      const repairCorrectionProof = currentDerivedSourceRepairCorrectionRequest()
      const model = identity && typeof identity === 'object' ? (identity as { model?: unknown }).model : undefined
      if (model !== args[1] || epoch || row?.state === 'dispatched' || frozenSourceRequest(projectId, scope, key)) return false
      const story = proof && proof.request_key === baseKey && options.ordinaryStoryDispatch &&
        /^script_source_story_(overview|characters|characters_merge|timeline|threads|uncertainties|fact_verify|fact_supplement)$/.test(args[3]?.name || '') &&
        /^[a-f0-9]{64}$/.test(proof.candidate_hash) &&
        proof.task_key.split(':')[0] === args[3]!.name.replace('script_source_story_', '')
      const quality = qualityProof && qualityProof.request_key === baseKey && options.ordinaryQualityDispatch &&
        /^[a-f0-9]{64}$/.test(qualityProof.candidate_hash) &&
        (qualityProof.task_key === 'quality:initial' && args[3]?.name === 'script_source_quality' ||
          qualityProof.task_key === 'quality:page' && args[3]?.name === 'script_source_quality_page') &&
        currentModelRequestContext()?.operationStage !== 'format_correction'
      const correction = correctionProof && correctionProof.request_key === baseKey && options.ordinaryCorrectionDispatch &&
        ['candidate_hash', 'base_input_hash', 'initial_request_key', 'initial_response_hash', 'correction_input_hash'].every(field =>
          /^[a-f0-9]{64}$/.test(correctionProof[field as keyof DerivedSourceCorrectionRequest])) &&
        correctionProof.initial_request_key !== baseKey && currentModelRequestContext()?.operationStage === 'format_correction' &&
        (correctionProof.task_key === 'quality:initial' && args[3]?.name === 'script_source_quality' ||
          /^script_source_story_(overview|characters|characters_merge|timeline|threads|uncertainties)(?:_local_repair)?$/.test(args[3]?.name || '') &&
          correctionProof.task_key.split(':')[0] === args[3]!.name.replace('script_source_story_', '').replace(/_local_repair$/, '')) &&
        correctionProof.correction_input_hash === createHash('sha256').update(JSON.stringify([args[2], args[3]])).digest('hex')
      const repair = repairInitialGate && repairProof && repairProof.requestKey === baseKey && repairBindingValid(repairProof.binding) &&
        (repairProof.batch ? args[3]?.name === 'script_source_quality_repair_batch' : args[3]?.name === 'script_source_quality_repair')
      const repairCorrection = repairCorrectionGate && repairCorrectionProof && repairCorrectionProof.request_key === baseKey &&
        repairBindingValid(repairCorrectionProof.binding) &&
        ['base_input_hash', 'initial_request_key', 'initial_response_hash', 'correction_input_hash'].every(field =>
          /^[a-f0-9]{64}$/.test(repairCorrectionProof[field as keyof DerivedSourceRepairCorrectionRequest] as string)) &&
        repairCorrectionProof.initial_request_key !== baseKey &&
        repairCorrectionProof.correction_input_hash === createHash('sha256').update(JSON.stringify([args[2], args[3]])).digest('hex')
      if (!story && !quality && !correction && !repair && !repairCorrection) return false
      const latest = db.prepare('SELECT state,delivery FROM source_model_requests WHERE project_id=? AND scope=? AND request_key=?')
        .get(projectId, scope, key) as { state: string; delivery: string } | undefined
      // Recheck the live owner as well as the captured row: concurrent callers
      // cannot both turn an ordinary grant into a POST for the same identity.
      if (latest?.state === 'dispatched' && !(dispatched && ['not_sent', 'rejected'].includes(delivery))) return false
      if (correction || repair || repairCorrection) {
        // A repair/derived grant never authorizes another POST once this exact
        // identity completed or was accepted, including a concurrent owner.
        if (latest && !(latest.state === 'prepared' && latest.delivery === 'not_sent' ||
          latest.state === 'settled' && ['not_sent', 'rejected'].includes(latest.delivery) ||
          latest.state === 'dispatched' && dispatched && ['not_sent', 'rejected'].includes(delivery)) ||
          row && !(row.state === 'prepared' && row.delivery === 'not_sent' || row.state === 'settled' && ['not_sent', 'rejected'].includes(row.delivery))) return false
        if (repair) return options.ordinaryRepairDispatch!(repairProof!) === true
        const derived = repairCorrection ? repairCorrectionProof! : correctionProof!
        // A correction's original bytes must be an ordinary complete dispatch,
        // not an unknown request or a dedicated recovery response.
        if (frozenSourceRequest(projectId, scope, ledgerKey(derived.initial_request_key, options.requestNamespace))) return false
        const initialWire = ledgerKey(derived.initial_request_key, options.requestNamespace)
        const initialKey = storyPart ? sourceStoryAttemptKeys(projectId, scope, initialWire)[0]! : initialWire
        const initial = readRequest(projectId, scope, initialKey)
        if (frozenSourceRequest(projectId, scope, initialKey)) return false
        if (!initial || initial.state !== 'completed' || initial.delivery !== 'completed' || initial.result === null ||
          createHash('sha256').update(initial.result).digest('hex') !== derived.initial_response_hash ||
          !db.prepare('SELECT 1 FROM source_request_dispatch_links WHERE project_id=? AND scope=? AND request_key=? AND run_id=?')
            .get(projectId, scope, initialKey, initial.run_id)) return false
        return repairCorrection ? options.ordinaryRepairCorrectionDispatch!(repairCorrectionProof!, initial.run_id) === true
          : options.ordinaryCorrectionDispatch!(correctionProof!, initial.run_id) === true
      }
      return story ? options.ordinaryStoryDispatch!(proof!) === true : options.ordinaryQualityDispatch!(qualityProof!) === true
    }
    const blockSibling = (requireOrdinary = false) => {
      const otherPending = pendingSourceRecoveryEpochs(projectId, [runId, ...completedStoryRuns])
        .some(pending => pending.scope !== scope || pending.request_key !== key)
      // An unknown response belongs to one exact request. It blocks that
      // request's replay, while unrelated tasks keep their own checkpoints
      // and may continue. A sibling prepared permit still requires explicit
      // lifecycle handling because it can authorize a different request.
      const sameRequestUnknown = sourceRequestBlockers(projectId, [runId, ...completedStoryRuns])
        .some(item => item.run_id !== runId && item.scope === scope && item.request_key === key)
      const independent = ordinaryDispatchAllowed()
      if ((storyPart || currentInitialSourceQualityRequest() || currentDerivedSourceCorrectionRequest() ||
        currentDerivedSourceRepairCorrectionRequest() || repairCorrectionGate || requireOrdinary && repairInitialGate) &&
        (sameRequestUnknown || otherPending && !independent || requireOrdinary && !independent ||
          (currentDerivedSourceCorrectionRequest() || currentDerivedSourceRepairCorrectionRequest() || repairCorrectionGate) && !independent)) throw Object.assign(new Error('其他全剧整合子任务仍有待核对请求或专属恢复许可；当前子任务须有独立的新任务授权，不能借用旧请求的许可派发'), {
        statusCode: 409, code: 'source_request_sibling_pending', failure_stage: 'recovery', delivery: 'not_sent', retryable: false,
      })
      return (otherPending || repairInitialGate || repairCorrectionGate) && independent
    }
    // A genuine same-finding protocol upgrade retains its existing strict
    // recovery path. Marked ordinary finding work requires its own grant even
    // without a sibling; unmarked legacy repairs retain their existing path.
    const independentOrdinary = blockSibling(repairCorrectionGate || repairInitialGate &&
      currentInitialSourceRepairRequest()?.ordinary === true && !epoch && !differsFromPending)
    if (differsFromPending && !independentOrdinary) {
      if (options.requestNamespace) sourceRecoveryConflict('本次新授权不能借用、替换或消耗旧请求恢复许可，未派发请求')
      const model = identity && typeof identity === 'object' ? (identity as { model?: unknown }).model : undefined
      if (supersession && args[3]?.name === 'script_source_quality' && model === args[1]) {
        validateSupersededSourceCheckpoint(pendingEpoch, scope, key, [runId, ...completedStoryRuns], supersession)
      } else validateSourceRepairContractUpgrade(pendingEpoch, scope, key, runId, [runId, ...completedStoryRuns], repairUpgrade())
    }
    if (epoch && ['completed', 'settled', 'failed'].includes(epoch.state)) { epoch = nextOrdinarySourceEpoch(epoch, runId); row = epoch }
    if (epoch && epoch.run_id !== runId) {
      const saved = epoch.response_key ? db.prepare('SELECT payload FROM source_model_responses WHERE project_id=? AND scope=? AND response_key=?').get(projectId, scope + ':epoch:' + epoch.id, epoch.response_key) as { payload: string } | undefined : undefined
      let accepted = false
      try { const value = saved && JSON.parse(saved.payload); accepted = value?.state === 'accepted' && /^resp_[a-zA-Z0-9_-]+$/.test(value.id) } catch { /* Cannot infer acceptance. */ }
      const allowed = epoch.state === 'prepared' && !epoch.consumed_at || epoch.state === 'dispatched' && accepted
      if (!allowed || !sourceRecoveryEpochCurrent(epoch)) sourceRecoveryConflict('恢复执行身份已变化，不能重复派发')
      const changed = db.prepare('UPDATE source_request_recovery_epochs SET run_id=? WHERE id=? AND run_id=? AND state=?').run(runId, epoch.id, epoch.run_id, epoch.state)
      if (changed.changes !== 1) sourceRecoveryConflict('恢复执行身份已变化，不能重复派发')
      epoch = { ...epoch, run_id: runId }; row = epoch
    }
    const parent = currentModelRequestContext()
    const ownerRun = storyPart && !epoch && row?.state === 'dispatched' ? row.run_id : runId
    const backgroundScope = epoch ? scope + ':epoch:' + epoch.id
      : storyPart && key !== wireKey ? scope + ':story-attempt:' + key : scope
    let backgroundKey = row?.response_key || null, backgroundPending = false
    let ownedRequestId: string | null = null
    const createdBackgrounds = new Map<string, { scope: string; payload: string }>()
    cleanupUnsentBackground = () => {
      for (const [responseKey, own] of createdBackgrounds) {
        const removed = db.prepare('DELETE FROM source_model_responses WHERE project_id=? AND scope=? AND response_key=? AND payload=?')
          .run(projectId, own.scope, responseKey, own.payload)
        if (removed.changes !== 1) sourceRecoveryConflict('本次未发送请求的后台标记已变化，已保留现场停止本地释放')
      }
    }
    const upsert = (state: string, delivery: string, result: string | null = null,
      dispatchMetadata?: { dispatchedAt: number; expectedCompletionMs: number; recoveryStrategy?: string }) => {
      if (epoch) {
        if (!sourceRecoveryEpochCurrent({ ...epoch, run_id: runId })) { recordLateSourceRequest(projectId, scope, key, runId, state, delivery, result, epoch.id); return false }
        const owner = db.prepare('SELECT consumed_at,local_request_id FROM source_request_recovery_epochs WHERE id=?').get(epoch.id) as { consumed_at: string | null; local_request_id: string | null }
        if (owner.consumed_at && owner.local_request_id !== ownedRequestId) { recordLateSourceRequest(projectId, scope, key, runId, state, delivery, result, epoch.id); return false }
        const changed = db.prepare('UPDATE source_request_recovery_epochs SET state=?,delivery=?,result=?,response_key=?,updated_at=? WHERE id=? AND run_id=?')
          .run(state, delivery, result, backgroundKey, now(), epoch.id, runId)
        if (changed.changes !== 1) recordLateSourceRequest(projectId, scope, key, runId, state, delivery, result, epoch.id)
        return changed.changes === 1
      }
      if (frozenSourceRequest(projectId, scope, key)) { recordLateSourceRequest(projectId, scope, key, runId, state, delivery, result); return false }
      if (storyPart && !completedDispatch && row?.state !== 'dispatched' && state !== 'prepared' && state !== 'dispatched' &&
        readRequest(projectId, scope, key)?.state !== 'prepared') return false
      const changed = db.prepare(`INSERT INTO source_model_requests
        (project_id,scope,request_key,run_id,state,delivery,result,response_key,updated_at,dispatched_at,expected_completion_ms,recovery_strategy)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(project_id,scope,request_key) DO UPDATE SET
          run_id=excluded.run_id,state=excluded.state,delivery=excluded.delivery,result=excluded.result,
          response_key=excluded.response_key,updated_at=excluded.updated_at,
          dispatched_at=COALESCE(excluded.dispatched_at,source_model_requests.dispatched_at),
          expected_completion_ms=COALESCE(excluded.expected_completion_ms,source_model_requests.expected_completion_ms),
          recovery_strategy=COALESCE(excluded.recovery_strategy,source_model_requests.recovery_strategy)
        WHERE (source_model_requests.run_id=excluded.run_id AND
          (?=0 OR source_model_requests.state IN ('prepared','dispatched') AND excluded.state<>'prepared')) OR
          (?=0 AND excluded.state='prepared' AND source_model_requests.state IN ('failed','settled'))`)
        .run(projectId, scope, key, ownerRun, state, delivery, result, backgroundKey, now(),
          dispatchMetadata?.dispatchedAt ?? null, dispatchMetadata?.expectedCompletionMs ?? null, dispatchMetadata?.recoveryStrategy ?? null,
          Number(storyPart), Number(storyPart))
      if (changed.changes !== 1) {
        recordLateSourceRequest(projectId, scope, key, runId, state, delivery, result)
        return false
      }
      return true
    }
    // Only a background identity for THIS exact request permits re-entry to
    // the provider wrapper; that wrapper then queries, never blindly POSTs.
    const requestRecovery = {
      read(responseKey: string) {
        if (epoch && !sourceRecoveryEpochCurrent({ ...epoch, run_id: runId })) sourceRecoveryConflict('恢复许可已变化，不能沿用原执行查询后台响应')
        if (row?.state === 'dispatched' && row.response_key !== responseKey) sourceUnknownRequest()
        const value = recovery.read(backgroundScope, responseKey)
        if (value) { existingBarrier = true; protectStructuredDispatchIntent(intent) }
        if (value && (!['creating', 'accepted'].includes(value.state) || value.id !== undefined && !/^resp_[a-zA-Z0-9_-]+$/.test(value.id))) sourceRecoveryConflict('原稿分析的上游响应身份损坏，已停止自动派发')
        backgroundPending = !!value
        if (value) backgroundKey = responseKey
        if (row?.state === 'dispatched' && !value) { blockedDispatch = true; throw Object.assign(new Error('上次原稿分析请求的受理结果未知，已保留完成步骤；请先核对提供商记录，不能自动重新生成。'), { statusCode: 409, code: 'source_request_unknown', outcome_certainty: 'unknown' }) }
        if (value?.state === 'accepted' && value.id) {
          if (epoch) ownedRequestId = epoch.local_request_id
          backgroundKey = responseKey
          if (epoch && sourceRecoveryEpochCurrent({ ...epoch, run_id: runId })) db.prepare('UPDATE source_request_recovery_epochs SET response_key=? WHERE id=? AND run_id=?').run(responseKey, epoch.id, runId)
          else if (!frozenSourceRequest(projectId, scope, key)) db.prepare('UPDATE source_model_requests SET response_key=? WHERE project_id=? AND scope=? AND request_key=?').run(responseKey, projectId, scope, key)
          options.onLedgerResponseKey?.(responseKey)
        }
        return value
      },
      save(responseKey: string, value?: BackgroundResponse) {
        const responseScope = backgroundScope
        const previous = value?.state === 'creating' ? db.prepare('SELECT payload FROM source_model_responses WHERE project_id=? AND scope=? AND response_key=?')
          .get(projectId, responseScope, responseKey) : undefined
        backgroundPending = !!value
        if (value) backgroundKey = responseKey
        if (epoch ? sourceRecoveryEpochCurrent({ ...epoch, run_id: runId }) : !frozenSourceRequest(projectId, scope, key)) {
          recovery.save(responseScope, responseKey, value)
        }
        if (value?.state === 'accepted' && value.id) {
          existingBarrier = true; protectStructuredDispatchIntent(intent)
          backgroundKey = responseKey
          if (epoch && sourceRecoveryEpochCurrent({ ...epoch, run_id: runId })) db.prepare('UPDATE source_request_recovery_epochs SET response_key=? WHERE id=? AND run_id=?').run(responseKey, epoch.id, runId)
          else if (!frozenSourceRequest(projectId, scope, key)) db.prepare('UPDATE source_model_requests SET response_key=? WHERE project_id=? AND scope=? AND request_key=?').run(responseKey, projectId, scope, key)
          options.onLedgerResponseKey?.(responseKey)
        }
        if (value?.state === 'creating' && !previous) createdBackgrounds.set(responseKey, { scope: responseScope, payload: JSON.stringify(value) })
        else if (!value || value.state === 'accepted') createdBackgrounds.delete(responseKey)
      },
    }
    if (!epoch && (!row || row.state !== 'dispatched')) {
      if (!storyPart) upsert('prepared', 'not_sent')
      else db.transaction(() => {
        if (row?.state === 'prepared' && row.run_id === runId) {
          recordSourceStoryAttempt(projectId, scope, key, wireKey, taskKey)
          return
        }
        if (priorPreparedKey) {
          const changed = db.prepare(`UPDATE source_model_requests SET state='settled',updated_at=?
            WHERE project_id=? AND scope=? AND request_key=? AND run_id=? AND state='prepared' AND delivery='not_sent' AND response_key IS NULL`)
            .run(now(), projectId, scope, priorPreparedKey, baseRow!.run_id)
          if (changed.changes !== 1) sourceRecoveryConflict('原未发送请求的准备身份已变化，已停止请求')
        }
        if (!upsert('prepared', 'not_sent')) sourceRecoveryConflict('当前请求的准备身份已变化，已停止请求')
        recordSourceStoryAttempt(projectId, scope, key, wireKey, taskKey)
      }).immediate()
    }
    let enteredRecovery = false, blockedDispatch = false
    const scopedRecovery = { ...requestRecovery, read(key: string) { enteredRecovery = true; return requestRecovery.read(key) } }
    const upgradingRepair = !!differsFromPending && !independentOrdinary && !(supersession && args[3]?.name === 'script_source_quality')
    enteredProvider = true
    return await withTextResponseRecovery(scopedRecovery, () => withModelRequestContext({ ...parent, policy: parent?.policy || modelTaskPolicies.generation,
      onDispatch: value => {
        const metric = value && typeof value === 'object' ? value as Record<string, unknown> : {}
        if (metric.kind !== 'transport') {
          try {
            db.transaction(() => {
              assertNoUnresolvedStoryAttempt()
              blockSibling(independentOrdinary)
              // This callback must finish synchronously before the provider
              // can POST. A rejection rolls back this attempt's journal and
              // permit consumption together, without settling another owner.
              if (row?.state === 'dispatched' && (storyPart || !enteredRecovery)) sourceUnknownRequest()
              const live = epoch ? undefined : db.prepare('SELECT state,delivery FROM source_model_requests WHERE project_id=? AND scope=? AND request_key=?').get(projectId, scope, key) as { state: string; delivery: string } | undefined
              if (live?.state === 'dispatched' && !(dispatched && ['not_sent', 'rejected'].includes(delivery))) {
                existingBarrier = true; protectStructuredDispatchIntent(intent)
                sourceRecoveryConflict('同一请求已有派发身份，不能由另一次尝试覆盖')
              }
              if (!epoch && frozenSourceRequest(projectId, scope, key)) sourceRecoveryConflict('原请求已冻结；当前执行没有新的恢复许可')
              if (epoch) recordSourceDispatch(projectId, scope, key, runId, now(), metric.request_id, epoch.id)
              else {
                if (upgradingRepair && pendingEpoch) supersedeSourceRepairContract(pendingEpoch, scope, key, runId, [runId, ...completedStoryRuns], metric.request_id, repairUpgrade())
                else if (!independentOrdinary && supersession && pendingEpoch) supersedeSourceCheckpoint(pendingEpoch, scope, key, runId, [runId, ...completedStoryRuns], metric.request_id, supersession)
                if (!upsert('dispatched', 'unknown', null, { dispatchedAt: Date.now(), expectedCompletionMs: estimateCompletionTime(args[3]?.name || '') })) sourceRecoveryConflict('当前请求的派发身份已变化，已停止请求')
                const stamp = (db.prepare('SELECT updated_at FROM source_model_requests WHERE project_id=? AND scope=? AND request_key=?').get(projectId, scope, key) as { updated_at: string }).updated_at
                recordSourceDispatch(projectId, scope, key, runId, stamp, metric.request_id)
              }
              parent?.onDispatch?.(value)
              options.onLedgerDispatch?.({ scope, requestKey: key,
                ...(typeof backgroundKey === 'string' ? { responseKey: backgroundKey } : {}),
                ...(typeof metric.request_id === 'string' ? { providerRequestId: metric.request_id } : {}) })
              recordSourceModelAdmission(projectId, runId, scope, key, intent, 'dispatched')
              if (options.requestNamespace) {
                if (typeof metric.request_id !== 'string' || !metric.request_id) sourceRecoveryConflict('受控恢复请求缺少精确派发身份')
                options.onControlledDispatch!({ scope, request_key: key, base_request_key: baseKey,
                  local_request_id: metric.request_id, contract_name: args[3]?.name, intent })
              }
            }).immediate()
          } catch (issue) {
            blockedDispatch = true; dispatchDenied = true
            throw issue
          }
          // Never claim a possible send until every synchronous admission
          // observer and durable journal has completed successfully.
          completedDispatch = true; dispatched = true; delivery = 'unknown'; protectStructuredDispatchIntent(intent)
          if (typeof metric.request_id === 'string') ownedRequestId = metric.request_id
        }
        else parent?.onDispatch?.(value)
      },
      onMetrics: value => {
        const metric = value && typeof value === 'object' ? value as Record<string, unknown> : {}
        if (metric.kind !== 'transport') recordSourceUpstream(metric.request_id, metric.upstream_request_id, epoch?.id)
        if (!blockedDispatch && metric.kind !== 'transport' && typeof metric.delivery === 'string') delivery = metric.delivery
        if (metric.output_started === true || typeof metric.first_text_ms === 'number') outputStarted = true
        if (typeof metric.response_chars === 'number' && metric.response_chars > responseChars) responseChars = metric.response_chars
        if (typeof metric.output_tokens === 'number' && metric.output_tokens > outputTokens) outputTokens = metric.output_tokens
        if (typeof metric.http_status === 'number') httpStatus = metric.http_status
        options.onLedgerMetrics?.({
          ...(typeof metric.request_id === 'string' ? { providerRequestId: metric.request_id } : {}),
          ...(typeof metric.delivery === 'string' ? { delivery: metric.delivery } : {}), outputStarted: metric.output_started === true,
        })
        parent?.onMetrics?.(value)
      },
    }, async () => {
      let result: string
      try { result = await generate(...args) } catch (issue) {
        const terminated = !args[4].aborted && !blockedDispatch && parent?.policy.readOnly !== false &&
          !['tool', 'paid'].includes(parent?.policy.recovery || '') && isSourceAnalysisContract(args[3]?.name) &&
          issue instanceof TextProviderError && (storyPart || issue.retryable) && issue.responseTerminated
        const taskKey = currentModelRequestContext()?.resultDetails?.task_key
        const silent = !args[4].aborted && !blockedDispatch && !backgroundPending
          ? directorySilentTransport(args[3]?.name, issue, delivery, { outputStarted, responseChars, outputTokens, httpStatus }, typeof taskKey === 'string' ? taskKey : undefined)
          : undefined
        if (storyPart && issue instanceof TextOutputLimitError) {
          if (!completedDispatch || blockedDispatch || args[4].aborted || issue.delivery !== 'completed' ||
            ['not_sent', 'rejected'].includes(delivery)) {
            if (completedDispatch) recordLateSourceRequest(projectId, scope, key, runId, 'settled', issue.delivery, sourceStoryOutputLimit(issue), epoch?.id)
            options.onLedgerSettled?.({ delivery: 'unknown', unknown: true, sent: completedDispatch, releaseUnknown: false })
            args[4].throwIfAborted()
            sourceUnknownRequest()
          }
          if (!upsert('settled', 'completed', sourceStoryOutputLimit(issue))) sourceRecoveryConflict('当前请求的输出上限结果保存失败')
          if (intent && ownedRequestId) bindTruncatedDelivery(issue, intent, {
            run_id: runId, request_key: key, local_request_id: ownedRequestId, ...(epoch ? { epoch_id: epoch.id } : {}),
          })
          delivery = 'completed'
          options.onLedgerPartial?.(issue.partialText, delivery)
        } else if (backgroundPending && dispatched && !blockedDispatch) upsert('dispatched', delivery === 'completed' ? 'accepted' : delivery)
        else if (silent) {
          const recorded = delivery !== 'unknown' ? delivery : issue instanceof TextProviderError && issue.delivery !== 'unknown' ? issue.delivery : delivery
          upsert('failed', recorded)
          Object.defineProperty(issue, directoryPageSilentTransport, { value: silent, enumerable: false })
        } else if (terminated) upsert('failed', delivery)
        else if (!blockedDispatch && (!dispatched || delivery === 'not_sent' || delivery === 'rejected' || delivery === 'completed')) upsert('settled', delivery)
        options.onLedgerSettled?.({ delivery, unknown: !silent && (delivery === 'unknown' || delivery === 'accepted'), sent: completedDispatch, releaseUnknown: !!silent })
        // Unknown/accepted dispatch identity remains durable across automatic
        // startup recovery and an explicit retry with a new analyzer run ID.
        throw issue
      }
      // Completion persistence is outside the provider-failure catch. A failed
      // write must preserve the dispatch barrier even if upstream completed.
      if (storyPart && completedDispatch && args[4].aborted) {
        recordLateSourceRequest(projectId, scope, key, runId, 'completed', 'completed', result, epoch?.id)
        args[4].throwIfAborted()
      }
      if (!upsert('completed', 'completed', result)) sourceRecoveryConflict('原执行结果晚于新的恢复决定，已隔离保存而未采用')
      options.onLedgerComplete?.(result, { scope, requestKey: key,
        ...(typeof backgroundKey === 'string' ? { responseKey: backgroundKey } : {}),
        ...(linkedProviderRequestId(scope, key, runs) ? { providerRequestId: linkedProviderRequestId(scope, key, runs) } : {}) })
      delivered.add(key)
      args[4].throwIfAborted()
      return result
    }))
    } catch (issue) {
      if (issue instanceof TextOutputLimitError && !enteredProvider) throw issue
      // Only these code-owned synchronous windows prove this exact attempt
      // could not reach the provider. Existing accepted/unknown work and any
      // post-response failure retain their original durable barrier.
      if (!existingBarrier && !completedDispatch && (!enteredProvider || dispatchDenied)) {
        const denied = db.transaction(() => {
          cleanupUnsentBackground?.()
          return sourceModelAdmissionDenied(projectId, runId, scope, key, intent,
            dispatchDenied ? 'source_dispatch_journal' : 'source_admission_gate', issue)
        }).immediate()
        throw denied
      }
      throw issue
    }
  }
  // Probe legacy complete part replies without touching their execution identity.
  // All business validation happens again at the caller before any adoption.
  wrapped.readCompleted = async (...args) => {
    args[4].throwIfAborted()
    const boundary = args[3]?.name === 'script_source_map_boundary_repair'
    const key = ledgerKey(digest([args[1], args[2], args[3]]), gapRequestNamespace(options.requestNamespace))
    if (isSourceStoryPartContract(args[3]?.name)) {
      const row = storyAttemptForRun(projectId, scope, key, [runId, ...completedStoryRuns])
      if (row?.state === 'dispatched' || row?.state === 'auto_retry_timeout') sourceUnknownRequest()
      return row && readSourceStoryResponse(row)
    }
    if (!boundary && !['script_source_normalize', 'script_source_story', 'script_source_story_structure_repair', 'script_source_story_local_repair'].includes(args[3]?.name || '')) return
    const row = latestSourceRecoveryEpoch(projectId, scope, key, [runId, ...completedStoryRuns]) ?? readRequest(projectId, scope, key)
    if (!row || row.run_id !== runId && (boundary || !completedStoryRuns.has(row.run_id))) return
    if (row.state === 'dispatched' || row.state === 'auto_retry_timeout') sourceUnknownRequest()
    if (row.state === 'completed' && row.delivery === 'completed' && row.result !== null) return row.result
  }
  return wrapped
}
