import { randomUUID } from 'node:crypto'
import { safeModelResult, modelOperationStages, type ModelOperationStage, type ModelResultEvent } from './model-result-observation.js'
import { getLangfuseTracer, type LangfuseTracer } from '../../infrastructure/observability/langfuse-tracing.js'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { all, db, now, required, type Project } from '../../infrastructure/database/db.js'
import { createScriptRequestUsage, withTextRequestUsage, type ScriptRequestUsage } from '../../infrastructure/providers/text-request-usage.js'
import { currentModelRequestContext, modelTaskPolicies, withModelRequestContext, type ModelTaskPolicy, type ModelUnitProgress } from './model-task-policy.js'
import { currentOperationCorrelation } from '../../infrastructure/observability/operation-correlation-context.js'
import { correlationIdForModelTask, onOperationTerminal, operationCorrelationHttpAccepted, recordOperationDispatch, recordOperationSettlement, recordOperationSignal, recordOperationTrace } from '../../infrastructure/observability/operation-correlation-store.js'
import { operationCorrelationMetadataForTrace } from '../observability/operation-correlation.js'

type Owner = 'request' | 'job' | 'director'
type ObservationOptions = { taskId?: string; projectId?: string; modelId?: string; providerId?: string; route?: string; label: string; owner: Owner; signal?: AbortSignal; policy?: ModelTaskPolicy; operationStage?: ModelOperationStage }
const active = new Map<string, AbortController>()
// Only a live observation may write a reusable durable task ID. Entries are
// removed on finish/abort, so historical task IDs do not accumulate here.
const observationOwners = new Map<string, symbol>()
// These auxiliary requests do not enter the text token-reservation ledger.
const mediaTransports = new Set(['media_create', 'media_poll', 'media_download', 'speech_create'])
/** Stops local execution only; provider cancellation/charging is independent. */
export function stopObservedModelTask(id: string): boolean {
  const controller = active.get(id)
  if (!controller) return false
  controller.abort(new DOMException('已请求停止本地处理，上游状态仍需核对提供商记录', 'AbortError'))
  return true
}
const numericFields = ['request_bytes', 'response_chars', 'first_event_ms', 'first_text_ms', 'queue_latency_ms', 'model_latency_ms', 'input_tokens', 'output_tokens', 'reasoning_tokens', 'output_limit',
  'request_elapsed_ms', 'received_events', 'last_event_ms', 'event_silence_ms',
  'cache_read_tokens', 'cache_write_tokens', 'estimated_input_tokens', 'context_window_tokens', 'reserved_output_tokens', 'http_status', 'framing_reserve_tokens', 'input_source_chars', 'input_index_chars', 'encoded_image_bytes', 'duplicate_image_occurrences', 'correction_items', 'reused_items', 'unit_index', 'unit_count']
const protocolCountFields = ['request_tool_count', 'response_text_blocks', 'response_thinking_blocks', 'response_tool_use_blocks', 'response_other_blocks']
const stringFields = ['kind', 'transport_kind', 'task_id', 'step_id', 'attempt_id', 'request_id', 'model_id', 'remote_id', 'failure_reason', 'raw_reason', 'delivery',
  'output_parameter', 'budget_mode', 'input_count_method', 'capacity_status', 'output_source', 'capability_source', 'request_purpose', 'upstream_request_id', 'output_limit_reason', 'output_limit_kind', 'estimate_source', 'context_source', 'scene_id', 'shot_id', 'field_path']
/** Store diagnostics only; prompts, media, API keys and private reasoning never
 * enter the task history. Unknown token use remains in the estimate ledger. */
export function safeModelMetrics(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') return {}
  const source = value as Record<string, unknown>, result: Record<string, unknown> = {}
  for (const key of numericFields) if (typeof source[key] === 'number' && Number.isFinite(source[key]) && source[key] >= 0) result[key] = source[key]
  for (const key of protocolCountFields) if (typeof source[key] === 'number' && Number.isSafeInteger(source[key]) && source[key] >= 0) result[key] = source[key]
  for (const key of stringFields) if (typeof source[key] === 'string') result[key] = source[key].slice(0, 300)
  if (source.usage_admitted === true) result.usage_admitted = true
  if (source.checkpoint_reused === true) result.checkpoint_reused = true
  if (modelOperationStages.includes(source.operation_stage as ModelOperationStage)) result.operation_stage = source.operation_stage
  if (typeof source.output_started === 'boolean') result.output_started = source.output_started
  if (typeof source.structured_enforcement === 'string' && /^[a-z0-9_.-]{1,80}$/i.test(source.structured_enforcement)) result.structured_enforcement = source.structured_enforcement
  if (typeof source.response_terminated === 'boolean') result.response_terminated = source.response_terminated
  for (const key of ['request_has_tools', 'response_complete', 'response_blocks_closed', 'response_protocol_terminal', 'response_json_valid']) if (typeof source[key] === 'boolean') result[key] = source[key]
  for (const key of ['request_prompt_hash', 'request_body_hash', 'response_body_hash', 'response_text_hash']) if (typeof source[key] === 'string' && /^[a-f0-9]{64}$/.test(source[key])) result[key] = source[key]
  if (typeof source.request_structured_mode === 'string' && ['none', 'prompt', 'json_schema', 'json_object', 'tool_call'].includes(source.request_structured_mode)) result.request_structured_mode = source.request_structured_mode
  const resultDetails = safeModelResult({ ...source, phase: 'structure', status: 'valid' }); if (resultDetails) { const { phase, status, ...details } = resultDetails; Object.assign(result, details) }
  if (['configured', 'declared', 'default'].includes(String(source.structured_strategy_source))) result.structured_strategy_source = source.structured_strategy_source
  if (source.structured_enforcement === 'unverified') result.structured_enforcement = 'unverified'
  if (typeof source.endpoint === 'string') { try { const url = new URL(source.endpoint); result.endpoint = url.origin + url.pathname } catch { /* no arbitrary text */ } }
  return result
}
/** Activity deliberately excludes tokens, payloads and arbitrary event types.
 * It may update only an already-dispatched request, never create or settle one. */
function safeModelActivity(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object') return
  const source = value as Record<string, unknown>
  if (typeof source.request_id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(source.request_id) ||
    !['headers', 'first_event', 'event', 'first_text'].includes(String(source.activity))) return
  const result: Record<string, unknown> = { request_id: source.request_id, activity: source.activity }
  for (const key of ['activity_elapsed_ms', 'received_events', 'last_event_ms', 'http_status', 'first_event_ms', 'first_text_ms', 'response_chars']) {
    const number = source[key]
    if (typeof number === 'number' && Number.isFinite(number) && number >= 0) result[key] = number
  }
  if (['accepted', 'rejected', 'unknown'].includes(String(source.delivery))) result.delivery = source.delivery
  if (typeof source.output_started === 'boolean') result.output_started = source.output_started
  return result
}
export function initModelRequestObservation() {
  db.exec(`CREATE TABLE IF NOT EXISTS model_request_tasks (
    id TEXT PRIMARY KEY, project_id TEXT REFERENCES projects(id) ON DELETE CASCADE, model_id TEXT, provider_id TEXT,
    route TEXT, operation_stage TEXT,
    label TEXT NOT NULL, owner TEXT NOT NULL, state TEXT NOT NULL, usage TEXT NOT NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, progress TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE IF NOT EXISTS model_request_attempts (
    task_id TEXT NOT NULL REFERENCES model_request_tasks(id) ON DELETE CASCADE,
    id TEXT NOT NULL, state TEXT NOT NULL, metrics TEXT NOT NULL, updated_at TEXT NOT NULL,
    PRIMARY KEY(task_id,id));
    CREATE TABLE IF NOT EXISTS model_request_content (
      task_id TEXT NOT NULL, request_id TEXT NOT NULL, part TEXT NOT NULL,
      text TEXT NOT NULL, truncated INTEGER NOT NULL,
      PRIMARY KEY(task_id,request_id,part),
      FOREIGN KEY(task_id,request_id) REFERENCES model_request_attempts(task_id,id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS model_request_task_links (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      parent_id TEXT NOT NULL,
      child_id TEXT NOT NULL REFERENCES model_request_tasks(id) ON DELETE CASCADE,
      PRIMARY KEY(project_id,parent_id,child_id)
    );
    CREATE INDEX IF NOT EXISTS idx_model_request_tasks_project ON model_request_tasks(project_id,created_at);`)
  if (!(db.prepare('PRAGMA table_info(model_request_tasks)').all() as Array<{ name: string }>).some(column => column.name === 'progress')) {
    db.exec("ALTER TABLE model_request_tasks ADD COLUMN progress TEXT NOT NULL DEFAULT '[]'")
  }
  if (!(db.prepare('PRAGMA table_info(model_request_tasks)').all() as Array<{ name: string }>).some(column => column.name === 'results')) {
    db.exec("ALTER TABLE model_request_tasks ADD COLUMN results TEXT NOT NULL DEFAULT '[]'")
  }
  if (!(db.prepare('PRAGMA table_info(model_request_tasks)').all() as Array<{ name: string }>).some(column => column.name === 'trace_context')) {
    db.exec("ALTER TABLE model_request_tasks ADD COLUMN trace_context TEXT NOT NULL DEFAULT '{}'")
  }
  const columns = db.prepare('PRAGMA table_info(model_request_tasks)').all() as Array<{ name: string }>
  if (!columns.some(column => column.name === 'provider_id')) db.exec('ALTER TABLE model_request_tasks ADD COLUMN provider_id TEXT')
  if (!columns.some(column => column.name === 'route')) db.exec('ALTER TABLE model_request_tasks ADD COLUMN route TEXT')
  if (!columns.some(column => column.name === 'operation_stage')) db.exec('ALTER TABLE model_request_tasks ADD COLUMN operation_stage TEXT')
}
export function createModelRequestObservation(options: ObservationOptions, tracer: LangfuseTracer = getLangfuseTracer()) {
  const id = options.taskId || randomUUID()
  const parentId = currentModelRequestContext()?.taskId
  const correlationId = currentOperationCorrelation()?.id || correlationIdForModelTask(id, options.projectId)
  const correlationForTrace = () => {
    try { return correlationId ? operationCorrelationMetadataForTrace(correlationId) : undefined } catch { return undefined }
  }
  let parentLinked = false
  // Export is subordinate to the existing local observation. A failed client
  // or exporter cannot prevent dispatch, change its result or create a retry.
  const quietTrace = (work: () => void) => { try { work() } catch { /* Tracing never owns execution. */ } }
  const safelyCorrelation = (work: () => void) => { try { work() } catch { /* Correlation never owns execution. */ } }
  let trace: ReturnType<LangfuseTracer['observation']> | undefined
  quietTrace(() => { trace = tracer.observation({ taskId: id, projectId: options.projectId, modelId: options.modelId, providerId: options.providerId, route: options.route, operationStage: options.operationStage, owner: options.owner, label: options.label, correlation: correlationForTrace() }) })
  const previous = options.taskId ? db.prepare('SELECT usage,progress,results FROM model_request_tasks WHERE id=?').get(id) as {usage: string; progress: string; results: string} | undefined : undefined
  let usage = createScriptRequestUsage()
  if (previous) { try { usage = JSON.parse(previous.usage) as ScriptRequestUsage } catch { throw new Error('任务用量记录损坏，不能丢弃后重新派发') } }
  const countedMediaRequests = new Set(previous ? (db.prepare(`SELECT id FROM model_request_attempts WHERE task_id=?
    AND json_extract(metrics,'$.transport_kind') IN ('media_create','media_poll','media_download','speech_create')`)
    .all(id) as Array<{ id: string }>).map(row => row.id) : [])
  const progress = new Map<string, ModelUnitProgress>()
  if (previous) for (const item of JSON.parse(previous.progress) as ModelUnitProgress[]) progress.set(item.phase_id, item)
  const results: ModelResultEvent[] = previous ? (JSON.parse(previous.results || '[]') as unknown[]).map(safeModelResult).filter((value): value is ModelResultEvent => !!value).slice(-128) : []
  const owner = Symbol(id)
  observationOwners.set(id, owner)
  const dispatchedRequests = new Set<string>()
  let state = 'running', recorded = false, closed = false
  const isCurrent = () => !closed && observationOwners.get(id) === owner
  const canObserve = () => isCurrent() && !options.signal?.aborted
  const persistTrace = () => {
    const traceContext = trace?.correlation?.()
    if (traceContext && isCurrent()) db.prepare('UPDATE model_request_tasks SET trace_context=? WHERE id=?').run(JSON.stringify(traceContext), id)
    if (correlationId) safelyCorrelation(() => recordOperationTrace(correlationId, { ...traceContext,
      trace_state: traceContext?.trace_id ? 'present' : traceContext?.reason === 'not_sampled' ? 'unsampled'
        : traceContext?.reason === 'disabled' ? 'disabled' : 'unknown', trace_reason: traceContext?.reason }))
  }
  const persist = () => {
    if (!isCurrent()) return
    if (!recorded && !usage.requests && !usage.transport_requests) return
    recorded = true
    db.prepare(`INSERT INTO model_request_tasks (id,project_id,model_id,provider_id,route,operation_stage,label,owner,state,usage,created_at,updated_at,progress,results) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET state=excluded.state,usage=excluded.usage,updated_at=excluded.updated_at,progress=excluded.progress,results=excluded.results,
      model_id=coalesce(excluded.model_id,model_request_tasks.model_id),provider_id=coalesce(excluded.provider_id,model_request_tasks.provider_id),
      route=coalesce(excluded.route,model_request_tasks.route),operation_stage=coalesce(excluded.operation_stage,model_request_tasks.operation_stage)`)
      .run(id, options.projectId || null, options.modelId || null, options.providerId || null, options.route || null, options.operationStage || null, options.label, options.owner, state, JSON.stringify(usage), now(), now(), JSON.stringify([...progress.values()]), JSON.stringify(results))
    if (!parentLinked && options.projectId && parentId && parentId !== id) {
      db.prepare('INSERT OR IGNORE INTO model_request_task_links(project_id,parent_id,child_id) VALUES(?,?,?)')
        .run(options.projectId, parentId, id)
      parentLinked = true
    }
  }
  const observe = (value: unknown, complete: boolean) => {
    if (!canObserve()) return
    const metrics = safeModelMetrics(value), requestId = typeof metrics.request_id === 'string' ? metrics.request_id : undefined
    if (!complete && metrics.usage_admitted !== true && requestId && mediaTransports.has(String(metrics.transport_kind)) && !countedMediaRequests.has(requestId)) {
      countedMediaRequests.add(requestId)
      const bytes = Number.isSafeInteger(metrics.request_bytes) ? Number(metrics.request_bytes) : 0
      if (metrics.kind === 'generation') { usage.requests++; usage.request_bytes += bytes }
      else { usage.transport_requests++; usage.transport_request_bytes += bytes }
      // A media request has no text-token reservation. Unknown media pricing
      // must not fabricate pending text requests or token estimates.
    }
    recorded = true; persist()
    if (!requestId) return
    db.prepare(`INSERT INTO model_request_attempts (task_id,id,state,metrics,updated_at) VALUES (?,?,?,?,?)
      ON CONFLICT(task_id,id) DO UPDATE SET state=excluded.state,metrics=json_patch(model_request_attempts.metrics,excluded.metrics),updated_at=excluded.updated_at`)
      .run(id, requestId, complete ? 'settled' : 'dispatched', JSON.stringify(metrics), now())
  }
  // Logging after a remote side effect must never turn a valid result into a
  // retryable failure. Reservations are persisted by onUpdate before dispatch.
  const safely = (work: () => void) => { try { work() } catch (error) { console.error('模型请求记录保存失败', error) } }
  const finish = (next: 'succeeded' | 'failed' | 'cancelled') => {
    if (closed) return
    state = next; safely(persist)
    quietTrace(() => {
      const metadata = correlationForTrace()
      let finalized = false
      const finalize = (timedOut = false, alignBusiness = false) => {
        if (finalized) return; finalized = true
        quietTrace(() => {
          const latest = correlationForTrace()
          const finalMetadata = timedOut && latest?.terminal_state === 'running'
            ? { ...latest, terminal_state: 'unknown' as const, termination: 'unknown' as const, business_success: false,
              unknown_facts: [...(latest.unknown_facts || []), 'terminal_export_timeout'] }
            : latest
          // The durable ai_operation root is the business root. A persisted
          // task failure/cancel/interruption must not export as a model success.
          const businessState = finalMetadata?.terminal_state === 'cancelled' ? 'cancelled' as const
            : finalMetadata?.terminal_state && finalMetadata.terminal_state !== 'succeeded' ? 'failed' as const : next
          trace?.finish(alignBusiness ? businessState : next, finalMetadata); persistTrace()
        })
      }
      if (correlationId && trace && metadata?.terminal_state === 'running' && operationCorrelationHttpAccepted(correlationId)) {
        // A durable request can finish before its business task. Export the
        // immutable root only after the same correlation reaches a terminal,
        // then reconcile the final receipt in that root. A bounded poll keeps
        // DB-only task completion observable without changing the task path.
        let timer: ReturnType<typeof setInterval> | undefined
        let off = () => {}
        const stop = () => { if (timer) { clearInterval(timer); timer = undefined } off() }
        const deadline = Date.now() + 10 * 60_000
        timer = setInterval(() => {
          const latest = correlationForTrace()
          if (latest?.terminal_state && latest.terminal_state !== 'running') { stop(); finalize(false, true) }
          else if (Date.now() >= deadline) { stop(); finalize(true, true) }
        }, 2_000)
        timer.unref()
        off = onOperationTerminal(correlationId, () => { stop(); finalize(false, true) })
      } else finalize()
    })
    closed = true
    if (observationOwners.get(id) === owner) observationOwners.delete(id)
    options.signal?.removeEventListener('abort', aborted)
  }
  const aborted = () => {
    const code = (options.signal?.reason as { code?: unknown } | undefined)?.code
    finish(code === 'storyboard_planning_budget_exceeded' || code === 'text_request_budget_exceeded' || code === 'model_workflow_budget_exceeded' ? 'failed' : 'cancelled')
  }
  options.signal?.addEventListener('abort', aborted, { once: true })
  if (options.signal?.aborted) aborted()
  return {
    id,
    run<T>(work: () => T): T {
      options.signal?.throwIfAborted()
      const inherited = currentModelRequestContext()
      return withModelRequestContext({ operationStage: options.operationStage || inherited?.operationStage,
        operationStartedAt: inherited?.operationStartedAt ?? Date.now(), operationUnit: inherited?.operationUnit,
        onResult: value => {
          if (!canObserve()) return
          const event = safeModelResult(value); if (!event) return
          results.push(event); if (results.length > 128) results.shift()
          safelyCorrelation(() => recordOperationSignal(correlationId, event.phase + '_' + event.status))
          recorded = true; safely(persist); quietTrace(() => { trace?.result?.(event); persistTrace() })
        }, taskId: id, policy: options.policy || modelTaskPolicies.text, signal: options.signal,
        onProgress: value => { if (canObserve()) safely(() => { progress.delete(value.phase_id); progress.set(value.phase_id, value); recorded = true; persist() }) },
        onDispatch: value => {
          if (!canObserve()) return
          const context = currentModelRequestContext()
          const stage = context?.operationStage === 'format_correction' && context.correctionKind === 'business' ? 'content_repair' : context?.operationStage
          const unit = Object.fromEntries(Object.entries(context?.operationUnit || {}).filter(([, value]) => value !== undefined))
          const metrics = safeModelMetrics({ ...safeModelMetrics(value), ...unit, ...(stage ? { operation_stage: stage } : {}) })
          if (typeof metrics.request_id === 'string') dispatchedRequests.add(metrics.request_id)
          safely(() => observe(metrics, false)); safelyCorrelation(() => recordOperationDispatch(correlationId, { requestId: metrics.request_id,
            modelTaskId: id, projectId: options.projectId, stage: metrics.operation_stage, transportKind: metrics.transport_kind,
            resultReused: metrics.checkpoint_reused, resultCount: metrics.unit_count, reuseCount: metrics.checkpoint_reused === true ? 1 : 0 }))
          quietTrace(() => { const traceStage = context?.traceStage; trace?.dispatch({ ...metrics, ...(traceStage ? { trace_stage: traceStage } : {}) }); persistTrace() })
        },
        onActivity: value => {
          if (!canObserve()) return
          const activity = safeModelActivity(value)
          if (!activity || !dispatchedRequests.has(String(activity.request_id))) return
          safely(() => db.prepare(`UPDATE model_request_attempts SET metrics=json_patch(metrics,?),updated_at=?
            WHERE task_id=? AND id=? AND state='dispatched'`)
            .run(JSON.stringify(activity), now(), id, activity.request_id))
        },
        onContent: value => {
          if (!dispatchedRequests.has(value.request_id)) return
          safely(() => {
            db.prepare(`INSERT INTO model_request_content(task_id,request_id,part,text,truncated)
              VALUES(?,?,?,?,?) ON CONFLICT(task_id,request_id,part) DO UPDATE SET text=excluded.text,truncated=excluded.truncated`)
              .run(id, value.request_id, value.part, value.text, Number(value.truncated))
            db.exec(`DELETE FROM model_request_content WHERE rowid <=
              (SELECT rowid FROM model_request_content ORDER BY rowid DESC LIMIT 1 OFFSET 1999) - 1`)
          })
        },
        onMetrics: value => {
          const metrics = safeModelMetrics(value)
          if (canObserve()) safely(() => observe(value, true))
          else {
            // A finished root may still receive a dispatched child's final
            // usage. Settle only that attempt; never save the stale aggregate
            // over a resumed execution or create a new rejected dispatch.
            const requestId = typeof metrics.request_id === 'string' ? metrics.request_id : undefined
            if (requestId && dispatchedRequests.has(requestId)) safely(() => db.prepare(`UPDATE model_request_attempts SET state='settled',metrics=json_patch(metrics,?),updated_at=?
              WHERE task_id=? AND id=? AND (state='dispatched' OR json_extract(metrics,'$.delivery')='unknown')`)
              .run(JSON.stringify(metrics), now(), id, requestId))
          }
          safelyCorrelation(() => recordOperationSettlement(correlationId, { requestId: metrics.request_id, modelTaskId: id,
            stage: metrics.operation_stage, delivery: metrics.delivery, failureReason: metrics.failure_reason,
            httpStatus: metrics.http_status, outputStarted: metrics.output_started, resultReused: metrics.checkpoint_reused,
            resultCount: metrics.unit_count, reuseCount: metrics.checkpoint_reused === true ? 1 : 0 }))
          quietTrace(() => trace?.metrics(metrics))
        } },
      () => withTextRequestUsage({ usage, signal: options.signal, onUpdate(_usage, phase) {
        if (!canObserve()) return
        if (phase === 'reservation') persist()
        else safely(persist)
      } }, work))
    },
    finish,
  }
}
export async function observeModelTask<T>(options: ObservationOptions, work: () => Promise<T>): Promise<T> {
  const controller = new AbortController(), parent = currentModelRequestContext()?.signal
  const signals = [options.signal, parent, controller.signal].filter((value): value is AbortSignal => !!value)
  const signal = AbortSignal.any(signals)
  const observation = createModelRequestObservation({ ...options, signal })
  active.set(observation.id, controller)
  const releaseActive = () => { if (active.get(observation.id) === controller) active.delete(observation.id) }
  signal.addEventListener('abort', releaseActive, { once: true })
  if (signal.aborted) releaseActive()
  try { const result = await observation.run(work); observation.finish('succeeded'); return result }
  catch (error) {
    // Execution guardrails abort their signal to stop the provider, but they
    // are failures rather than a creator's cancellation. Keep this generic
    // observer independent of the owning business workflow.
    const code = (signal.reason as { code?: unknown } | undefined)?.code
    const budgetStopped = code === 'storyboard_planning_budget_exceeded' || code === 'text_request_budget_exceeded' || code === 'model_workflow_budget_exceeded'
    observation.finish(signal.aborted && !budgetStopped ? 'cancelled' : 'failed'); throw error
  }
  finally { signal.removeEventListener('abort', releaseActive); releaseActive() }
}
function requestStage(path: string, body: unknown): ModelOperationStage | undefined {
  if (/\/models\/[^/]+\/structured-output-check$/.test(path)) return 'model_configuration'
  if (/model-catalog/.test(path)) return 'model_configuration'
  if (/speech/.test(path)) return 'speech_generation'
  if (/source/.test(path)) return 'source_analysis'
  if (/visual-profiles|themes\/visuals|canvas\/prepare/.test(path)) return 'visual_organization'
  if (/refine-prompt|optimize-prompt|asset-prompt/.test(path)) return 'prompt_optimization'
  if (/continuity/.test(path)) return 'continuity_review'
  if (/video-reviews|video-prompt-analysis/.test(path)) return 'video_understanding'
  if (/image-prompt-analysis/.test(path)) return 'image_understanding'
  if (/node-proposals/.test(path)) return 'canvas_adjustment'
  const stage = body && typeof body === 'object' ? (body as { stage?: string; task?: { stage?: string } }).stage || (body as { task?: { stage?: string } }).task?.stage : undefined
  if (/script/.test(path) && ['outline', 'characters', 'locations', 'props', 'episode'].includes(stage || '')) return `script_${stage}` as ModelOperationStage
  return undefined
}
function requestLabel(path: string) {
  const names: Array<[string,string]> = [['model-catalog','模型目录检查'], ['structured-output-check','结构化输出检查'], ['plan-shots','场次分镜'], ['storyboard','分镜规划'], ['visual','视觉设定'], ['prepare','画布准备'], ['refine','提示词精炼'], ['optim','提示词优化'], ['video','视频分析'], ['image','图片分析'], ['source','原稿分析'], ['classif','回复分类'], ['continuity','连续性检查'], ['speech','配音处理'], ['script','剧本处理'], ['skill','创作技能'], ['generate','素材生成']]
  return names.find(([part]) => path.includes(part))?.[1] || '模型处理'
}
function projectId(request: FastifyRequest) {
  const params = request.params as Record<string, string> | undefined
  const route = request.routeOptions.url || ''
  const directParam = /^\/api\/projects\/:([a-zA-Z_][a-zA-Z_0-9]*)(?:\/|$)/.exec(route)?.[1]
  if (directParam) return params?.[directParam]
  const table = route.startsWith('/api/visual-profiles/:id/') ? 'visual_profiles'
    : route.startsWith('/api/asset-tasks/:id/') ? 'asset_tasks'
    : route.startsWith('/api/jobs/:id/') ? 'jobs' : undefined
  if (!table || !params?.id) return undefined
  return (db.prepare(`SELECT project_id FROM ${table} WHERE id=?`).get(params.id) as { project_id: string } | undefined)?.project_id
}
/** Check runtime ownership too: historical running rows after restart must
 * not permanently lock model settings. Include auxiliary model attempts. */
export function activeModelRequestUsesModel(modelId: string): boolean {
  for (const taskId of active.keys()) {
    if (db.prepare(`SELECT 1 FROM model_request_tasks WHERE id=? AND model_id=?
      UNION ALL SELECT 1 FROM model_request_attempts WHERE task_id=? AND json_extract(metrics,'$.model_id')=? LIMIT 1`)
      .get(taskId, modelId, taskId, modelId)) return true
  }
  return false
}
export function registerModelRequestObservation(app: FastifyInstance, tracer: LangfuseTracer = getLangfuseTracer()) {
  initModelRequestObservation()
  app.get('/api/diagnostics/langfuse', async () => {
    const current = tracer as LangfuseTracer & { status?: () => unknown }
    return current.status?.() || { enabled: false, reason: 'status_unavailable' }
  })
  const observations = new WeakMap<FastifyRequest, {
    observation: ReturnType<typeof createModelRequestObservation>; controller: AbortController; cleanup: () => void; incomplete?: boolean
  }>()
  app.addHook('preHandler', (request, reply, done) => {
    // Durable tasks own their controller. Losing an SSE subscriber must not
    // cancel a server-owned run or finish its usage ledger early.
    if (request.routeOptions.url?.includes('/script/director/tasks/') || request.routeOptions.url?.endsWith('/script/director/chat/stream') && !!(request.body as { task?: unknown } | undefined)?.task) { done(); return }
    const controller = new AbortController()
    const body = request.body as { model_id?: unknown; provider_id?: unknown } | undefined
    const route = request.routeOptions.url || ''
    const params = request.params as { id?: unknown } | undefined
    const modelFromPath = route.startsWith('/api/models/:id/') && typeof params?.id === 'string'
      ? db.prepare('SELECT id,provider_id FROM models WHERE id=?').get(params.id) as { id: string; provider_id: string } | undefined : undefined
    const providerFromPath = route.startsWith('/api/providers/:id/') && typeof params?.id === 'string' ? params.id : undefined
    const providerId = typeof body?.provider_id === 'string' ? body.provider_id : modelFromPath?.provider_id || providerFromPath
    const observation = createModelRequestObservation({ projectId: projectId(request), modelId: typeof body?.model_id === 'string' ? body.model_id : modelFromPath?.id,
      providerId, route: route.split('?')[0] || undefined, operationStage: requestStage(route, request.body),
      label: requestLabel(route), owner: 'request', signal: controller.signal }, tracer)
    const abort = () => { if (!reply.raw.writableEnded) { controller.abort(new DOMException('请求已停止；远端计费结果仍以提供商记录为准', 'AbortError')); observation.finish('cancelled'); active.delete(observation.id) } }
    request.raw.once('aborted', abort); reply.raw.once('close', abort)
    active.set(observation.id, controller)
    observations.set(request, { observation, controller, cleanup: () => { request.raw.off('aborted', abort); reply.raw.off('close', abort); active.delete(observation.id) } })
    reply.header('x-model-task-id', observation.id)
    observation.run(done)
  })
  app.addHook('onSend', (request, reply, payload, done) => {
    const item = observations.get(request)
    if (item && reply.statusCode >= 200 && reply.statusCode < 300 && typeof payload === 'string'
      && request.routeOptions.url === '/api/projects/:id/script/canvas/prepare'
      && String(reply.getHeader('content-type')).includes('application/json')) {
      try {
        const result = JSON.parse(payload) as { status?: string; failed_units?: unknown[]; preparation?: { state?: string } } | null
        item.incomplete = result?.status === 'partial' || !!result?.failed_units?.length
          || ['partial', 'unknown', 'running', 'failed', 'cancelled'].includes(result?.preparation?.state || '')
      } catch { /* The observation does not change the response. */ }
    }
    done(null, payload)
  })
  app.addHook('onResponse', (request, reply, done) => {
    const item = observations.get(request)
    if (item) { item.observation.finish(item.controller.signal.aborted ? 'cancelled' : reply.statusCode >= 400 || item.incomplete ? 'failed' : 'succeeded'); item.cleanup() }
    done()
  })
  app.addHook('onError', (request, _reply, _error, done) => { const item = observations.get(request); if (item) item.observation.finish(item.controller.signal.aborted ? 'cancelled' : 'failed'); done() })
  type TaskRow = { id: string; project_id: string | null; owner: Owner; state: string; usage: string; progress: string; results: string; trace_context: string }
  const jobResult = (row: TaskRow) => {
    if (row.owner !== 'job' || !row.project_id || !row.id.startsWith('job:')) return
    return db.prepare(`SELECT jobs.id AS job_id,jobs.status,jobs.result_asset_id,
      assets.kind AS asset_kind,assets.deleted_at AS asset_deleted_at FROM jobs
      LEFT JOIN assets ON assets.id=jobs.result_asset_id AND assets.project_id=jobs.project_id
      WHERE jobs.id=? AND jobs.project_id=? AND jobs.job_type='generation'`)
      .get(row.id.slice(4), row.project_id) as { job_id: string; status: string; result_asset_id: string | null; asset_kind: string | null; asset_deleted_at: string | null } | undefined
  }
  const serialize = (row: TaskRow) => ({ ...row, usage: JSON.parse(row.usage) as ScriptRequestUsage, progress: JSON.parse(row.progress) as ModelUnitProgress[], results: JSON.parse(row.results || '[]') as ModelResultEvent[], trace_context: JSON.parse(row.trace_context || '{}'),
    job_result: jobResult(row),
    state: row.state === 'running' && !active.has(row.id) ? 'interrupted' : row.state,
    can_cancel: active.has(row.id), attempts: all<{ id: string; state: string; metrics: string }>('SELECT id,state,metrics FROM model_request_attempts WHERE task_id=? ORDER BY rowid', row.id).map(attempt => ({ ...attempt, metrics: JSON.parse(attempt.metrics) as Record<string, unknown> })) })
  const rowsFor = (request: FastifyRequest, project: string | null) => {
    const selection = (request.query as { task_id?: unknown }).task_id
    const taskIds = (Array.isArray(selection) ? selection : [selection])
      .filter((id): id is string => typeof id === 'string' && /^[a-zA-Z0-9_.:-]{1,160}$/.test(id)).slice(0, 100)
    if (selection !== undefined && !taskIds.length) return []
    const filter = taskIds.length ? 'AND id IN (SELECT value FROM json_each(?))' : ''
    return all<TaskRow>(`SELECT * FROM model_request_tasks WHERE project_id IS ? ${filter} ORDER BY created_at DESC,rowid DESC LIMIT 100`,
      project, ...(taskIds.length ? [JSON.stringify(taskIds)] : [])).map(serialize)
  }
  app.get('/api/projects/:id/model-requests', async request => {
    const id = (request.params as { id: string }).id
    required<Project>('projects', id)
    return rowsFor(request, id)
  })
  app.get('/api/model-requests', async request => rowsFor(request, null))
  const readContent = (project: string | null, taskId: string, requestId: string) => ({
    parts: all<{ part: 'request' | 'response'; text: string; truncated: number }>(`SELECT content.part,content.text,content.truncated
      FROM model_request_content content JOIN model_request_tasks task ON task.id=content.task_id
      WHERE task.project_id IS ? AND task.id=? AND content.request_id=? ORDER BY content.part`, project, taskId, requestId)
      .map(part => ({ ...part, truncated: !!part.truncated })),
  })
  app.get('/api/projects/:id/model-requests/:taskId/attempts/:requestId/content', async (request, reply) => {
    const { id, taskId, requestId } = request.params as { id: string; taskId: string; requestId: string }
    reply.header('Cache-Control', 'no-store')
    return readContent(id, taskId, requestId)
  })
  app.get('/api/model-requests/:taskId/attempts/:requestId/content', async (request, reply) => {
    const { taskId, requestId } = request.params as { taskId: string; requestId: string }
    reply.header('Cache-Control', 'no-store')
    return readContent(null, taskId, requestId)
  })
  app.post('/api/projects/:id/model-requests/:taskId/stop', async (request, reply) => {
    const { id, taskId } = request.params as { id: string; taskId: string }
    const row = db.prepare('SELECT project_id,owner FROM model_request_tasks WHERE id=?').get(taskId) as { project_id: string; owner: Owner } | undefined
    if (!row || row.project_id !== id) return reply.code(404).send({ detail: '模型任务不存在' })
    if (row.owner === 'director') return reply.code(409).send({ detail: '请从剧本任务停止当前任务' })
    active.get(taskId)?.abort(new DOMException('本地已停止；远端是否计费仍需核对提供商记录', 'AbortError'))
    return { stopped: true, remote_cancelled: false }
  })
  app.post('/api/model-requests/:taskId/stop', async (request, reply) => {
    const { taskId } = request.params as { taskId: string }
    const row = db.prepare('SELECT owner FROM model_request_tasks WHERE id=? AND project_id IS NULL').get(taskId) as { owner: Owner } | undefined
    if (!row) return reply.code(404).send({ detail: '模型任务不存在' })
    if (row.owner === 'director') return reply.code(409).send({ detail: '请从原任务停止当前任务' })
    active.get(taskId)?.abort(new DOMException('本地已停止；远端是否计费仍需核对提供商记录', 'AbortError'))
    return { stopped: true, remote_cancelled: false }
  })
}
