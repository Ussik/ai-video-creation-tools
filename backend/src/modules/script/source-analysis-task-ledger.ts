import { createHash, randomUUID } from 'node:crypto'
import { canonicalAiValue } from '@video-studio/shared/api/ai-operations'
import { db, newId, now } from '../../infrastructure/database/db.js'
import { AsyncLocalStorage } from 'node:async_hooks'

export type AnalysisRunStatus = 'queued' | 'running' | 'partial' | 'paused' | 'ready' | 'failed' | 'recovery_required' | 'cancelled'
export type AnalysisTaskStatus = 'pending' | 'running' | 'response_ready' | 'validating' | 'ready' | 'retryable' | 'blocked' | 'unknown'
export type ModelAttemptStatus = 'prepared' | 'dispatched' | 'output_started' | 'settled' | 'completed' | 'failed' | 'unknown' | 'superseded'

export type SourceRevisionInput = {
  projectId: string
  sourceRef: unknown
  extractedText: string
  parserVersion: string
  locator?: unknown
  extractionQuality?: unknown
}

export type AnalysisRunInput = {
  id?: string
  projectId: string
  sourceRevisionId: string
  config: unknown
  parserVersion: string
  promptVersion: string
  schemaVersion: string
  validatorVersion: string
  traceContext?: unknown
}

export type AnalysisTaskInput = {
  runId: string
  taskKey: string
  kind: string
  input: unknown
  dependencies?: string[]
  budget?: unknown
  priority?: number
  traceContext?: unknown
}

export type ModelAttemptInput = {
  attemptId?: string
  taskId: string
  normalizedInput: unknown
  modelId: string
  contractVersion: string
  providerRequestId?: string
  traceContext?: unknown
}

export type AnalysisAttemptDispatch = {
  sourceScope?: string
  sourceRequestKey?: string
  responseKey?: string
  providerRequestId?: string
  delivery?: string
}

export type ResponseArtifactInput = {
  attemptId: string
  payload: string
  complete: boolean
  contentType?: string
  delivery?: string
  reconciled?: boolean
}

export type ValidationReportInput = {
  attemptId: string
  responseArtifactId: string
  validatorVersion: string
  syntax?: unknown
  evidence?: unknown
  domain?: unknown
  passed: boolean
}

export type AnalysisArtifactInput = {
  taskId: string
  responseArtifactId: string
  validationReportId: string
  artifactType: string
  value: unknown
  provenance: unknown
  expectedLeaseVersion?: number
  workerId?: string
}

const hash = (value: unknown) => createHash('sha256').update(canonicalAiValue(value)).digest('hex')
const textHash = (value: string) => createHash('sha256').update(value).digest('hex')
const json = (value: unknown) => JSON.stringify(value ?? null)
const activeAttempt = new AsyncLocalStorage<string>()

function requiredHex(value: string, label: string) {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error(`${label} 必须是 sha256`)
}

let taskTablesReady = false

/** Schema creation and the legacy input-version backfill run once per process.
 * Directory and story ledger calls used to replay both, and the backfill
 * scanned every task row each time. A long manuscript then spent the analysis
 * rechecking an unchanged schema. */
function ensureTaskTables() {
  if (taskTablesReady) return
  db.exec(`CREATE TABLE IF NOT EXISTS source_revisions (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    source_ref TEXT NOT NULL, extracted_text TEXT NOT NULL, content_hash TEXT NOT NULL,
    parser_version TEXT NOT NULL, locator TEXT NOT NULL, extraction_quality TEXT NOT NULL,
    created_at TEXT NOT NULL, UNIQUE(project_id, content_hash, parser_version)
  );
  CREATE INDEX IF NOT EXISTS idx_source_revisions_project ON source_revisions(project_id, created_at);
  CREATE TABLE IF NOT EXISTS analysis_runs (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    source_revision_id TEXT NOT NULL REFERENCES source_revisions(id), config TEXT NOT NULL,
    config_hash TEXT NOT NULL, parser_version TEXT NOT NULL, prompt_version TEXT NOT NULL,
    schema_version TEXT NOT NULL, validator_version TEXT NOT NULL, status TEXT NOT NULL,
    dag_version INTEGER NOT NULL DEFAULT 1, trace_context TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_analysis_runs_revision ON analysis_runs(source_revision_id, created_at);
  CREATE TABLE IF NOT EXISTS analysis_tasks (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES analysis_runs(id) ON DELETE CASCADE,
    task_key TEXT NOT NULL, kind TEXT NOT NULL, input TEXT NOT NULL, input_hash TEXT NOT NULL,
    input_version INTEGER NOT NULL DEFAULT 1,
    dependencies TEXT NOT NULL, budget TEXT NOT NULL, priority INTEGER NOT NULL, status TEXT NOT NULL,
    lease_version INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_expires_at TEXT,
    result_artifact_id TEXT, trace_context TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(run_id, task_key)
  );
  CREATE INDEX IF NOT EXISTS idx_analysis_tasks_run_status ON analysis_tasks(run_id, status, priority);
  CREATE TABLE IF NOT EXISTS analysis_task_input_versions (
    task_id TEXT NOT NULL REFERENCES analysis_tasks(id) ON DELETE CASCADE, version INTEGER NOT NULL,
    input TEXT NOT NULL, input_hash TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(task_id,version)
  );
  CREATE TABLE IF NOT EXISTS model_attempts (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES analysis_tasks(id) ON DELETE CASCADE,
    attempt_no INTEGER NOT NULL, normalized_input TEXT NOT NULL, normalized_input_hash TEXT NOT NULL,
    task_input_version INTEGER NOT NULL DEFAULT 1,
    model_id TEXT NOT NULL, contract_version TEXT NOT NULL, provider_request_id TEXT,
    status TEXT NOT NULL, trace_context TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(task_id, attempt_no)
  );
  CREATE INDEX IF NOT EXISTS idx_model_attempts_task ON model_attempts(task_id, attempt_no DESC);
  CREATE TABLE IF NOT EXISTS analysis_task_attempt_links (
    task_id TEXT NOT NULL REFERENCES analysis_tasks(id) ON DELETE CASCADE,
    attempt_id TEXT NOT NULL REFERENCES model_attempts(id) ON DELETE CASCADE,
    link_kind TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(task_id,attempt_id)
  );
  CREATE TABLE IF NOT EXISTS model_attempt_events (
    id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES model_attempts(id) ON DELETE CASCADE,
    status TEXT NOT NULL, details TEXT NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS response_artifacts (
    id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES model_attempts(id) ON DELETE CASCADE,
    payload TEXT NOT NULL, response_hash TEXT NOT NULL, complete INTEGER NOT NULL,
    content_type TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(attempt_id, response_hash)
  );
  CREATE INDEX IF NOT EXISTS idx_response_artifacts_hash ON response_artifacts(response_hash);
  CREATE TABLE IF NOT EXISTS validation_reports (
    id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES model_attempts(id) ON DELETE CASCADE,
    response_artifact_id TEXT NOT NULL REFERENCES response_artifacts(id) ON DELETE CASCADE,
    response_hash TEXT NOT NULL, validator_version TEXT NOT NULL, syntax TEXT NOT NULL,
    evidence TEXT NOT NULL, domain TEXT NOT NULL, passed INTEGER NOT NULL, created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS analysis_artifacts (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES analysis_tasks(id) ON DELETE CASCADE,
    response_artifact_id TEXT NOT NULL REFERENCES response_artifacts(id), validation_report_id TEXT NOT NULL REFERENCES validation_reports(id),
    artifact_type TEXT NOT NULL, value TEXT NOT NULL, value_hash TEXT NOT NULL, provenance TEXT NOT NULL,
    created_at TEXT NOT NULL, UNIQUE(task_id, value_hash)
  );
  CREATE INDEX IF NOT EXISTS idx_analysis_artifacts_task ON analysis_artifacts(task_id, created_at);
  CREATE TRIGGER IF NOT EXISTS source_revisions_are_immutable
    BEFORE UPDATE ON source_revisions BEGIN SELECT RAISE(ABORT,'source revisions are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS response_artifacts_are_immutable
    BEFORE UPDATE ON response_artifacts BEGIN SELECT RAISE(ABORT,'response artifacts are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS validation_reports_are_immutable
    BEFORE UPDATE ON validation_reports BEGIN SELECT RAISE(ABORT,'validation reports are immutable'); END;
  CREATE TRIGGER IF NOT EXISTS analysis_artifacts_are_immutable
    BEFORE UPDATE ON analysis_artifacts BEGIN SELECT RAISE(ABORT,'analysis artifacts are immutable'); END;
  `)
  const taskColumns = db.prepare('PRAGMA table_info(analysis_tasks)').all() as Array<{ name: string }>
  if (!taskColumns.some(column => column.name === 'input_version')) db.exec('ALTER TABLE analysis_tasks ADD COLUMN input_version INTEGER NOT NULL DEFAULT 1')
  db.exec(`INSERT OR IGNORE INTO analysis_task_input_versions(task_id,version,input,input_hash,created_at)
    SELECT id,1,input,input_hash,created_at FROM analysis_tasks`)
  const columns = db.prepare('PRAGMA table_info(model_attempts)').all() as Array<{ name: string }>
  if (!columns.some(column => column.name === 'task_input_version')) db.exec('ALTER TABLE model_attempts ADD COLUMN task_input_version INTEGER NOT NULL DEFAULT 1')
  if (!columns.some(column => column.name === 'source_scope')) db.exec('ALTER TABLE model_attempts ADD COLUMN source_scope TEXT')
  if (!columns.some(column => column.name === 'source_request_key')) db.exec('ALTER TABLE model_attempts ADD COLUMN source_request_key TEXT')
  if (!columns.some(column => column.name === 'response_key')) db.exec('ALTER TABLE model_attempts ADD COLUMN response_key TEXT')
  if (!columns.some(column => column.name === 'delivery')) db.exec('ALTER TABLE model_attempts ADD COLUMN delivery TEXT')
  taskTablesReady = true
}

export function initSourceAnalysisTaskLedger() {
  ensureTaskTables()
}

export function createSourceRevision(input: SourceRevisionInput) {
  ensureTaskTables()
  const contentHash = textHash(input.extractedText)
  const existing = db.prepare('SELECT id FROM source_revisions WHERE project_id=? AND content_hash=? AND parser_version=?')
    .get(input.projectId, contentHash, input.parserVersion) as { id: string } | undefined
  if (existing) return existing.id
  const id = newId()
  db.prepare(`INSERT INTO source_revisions
    (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(id, input.projectId, json(input.sourceRef), input.extractedText, contentHash,
    input.parserVersion, json(input.locator), json(input.extractionQuality), now())
  return id
}

export function createAnalysisRun(input: AnalysisRunInput) {
  ensureTaskTables()
  if (!db.prepare('SELECT 1 FROM source_revisions WHERE id=? AND project_id=?').get(input.sourceRevisionId, input.projectId)) throw new Error('source revision 不属于项目')
  const id = input.id || newId(), stamp = now()
  db.prepare(`INSERT OR IGNORE INTO analysis_runs
    (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, input.projectId, input.sourceRevisionId, json(input.config), hash(input.config), input.parserVersion,
    input.promptVersion, input.schemaVersion, input.validatorVersion, 'queued', json(input.traceContext), stamp, stamp)
  const saved = db.prepare('SELECT project_id,source_revision_id,config_hash FROM analysis_runs WHERE id=?').get(id) as
    { project_id: string; source_revision_id: string; config_hash: string } | undefined
  if (!saved || saved.project_id !== input.projectId || saved.source_revision_id !== input.sourceRevisionId || saved.config_hash !== hash(input.config)) {
    throw new Error('analysis run identity 已绑定其他输入')
  }
  return id
}

export function updateAnalysisRunStatus(runId: string, status: AnalysisRunStatus) {
  ensureTaskTables()
  db.prepare('UPDATE analysis_runs SET status=?,updated_at=? WHERE id=?').run(status, now(), runId)
}

export function analysisRunExists(runId: string) {
  ensureTaskTables()
  return !!db.prepare('SELECT 1 FROM analysis_runs WHERE id=?').get(runId)
}

export function updateAnalysisTaskStatus(runId: string, taskKey: string, status: AnalysisTaskStatus) {
  ensureTaskTables()
  db.prepare(`UPDATE analysis_tasks SET status=?,updated_at=? WHERE run_id=? AND task_key=?
    AND (status<>'unknown' OR ?='unknown')`).run(status, now(), runId, taskKey, status)
}

export function ensureAnalysisTask(input: AnalysisTaskInput) {
  ensureTaskTables()
  const existing = db.prepare('SELECT id,input_hash FROM analysis_tasks WHERE run_id=? AND task_key=?').get(input.runId, input.taskKey) as { id: string; input_hash: string } | undefined
  const inputHash = hash(input.input)
  if (existing) {
    if (existing.input_hash !== inputHash) throw new Error(`task ${input.taskKey} input hash 已变化，请创建新 run 或显式版本`)
    return existing.id
  }
  const id = newId(), stamp = now()
  db.prepare(`INSERT INTO analysis_tasks
    (id,run_id,task_key,kind,input,input_hash,input_version,dependencies,budget,priority,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,1,?,?,?,?,?,?,?)`).run(id, input.runId, input.taskKey, input.kind, json(input.input), inputHash,
    json(input.dependencies || []), json(input.budget), input.priority ?? 0, 'pending', json(input.traceContext), stamp, stamp)
  db.prepare('INSERT INTO analysis_task_input_versions(task_id,version,input,input_hash,created_at) VALUES (?,1,?,?,?)')
    .run(id, json(input.input), inputHash, stamp)
  return id
}

export function updateAnalysisTaskInputVersion(taskId: string, input: unknown) {
  ensureTaskTables()
  const serialized = json(input), inputHash = hash(input), stamp = now()
  return db.transaction(() => {
    const row = db.prepare('SELECT input_hash,input_version,status,task_key FROM analysis_tasks WHERE id=?').get(taskId) as
      { input_hash: string; input_version: number; status: AnalysisTaskStatus; task_key: string } | undefined
    if (!row) throw new Error('analysis task 不存在')
    if (row.input_hash === inputHash) return row.input_version
    if (row.status === 'unknown') throw new Error(`未知派发任务不允许更改输入版本: ${row.task_key}`)
    const version = row.input_version + 1
    db.prepare('INSERT INTO analysis_task_input_versions(task_id,version,input,input_hash,created_at) VALUES (?,?,?,?,?)')
      .run(taskId, version, serialized, inputHash, stamp)
    db.prepare(`UPDATE analysis_tasks SET input=?,input_hash=?,input_version=?,status='pending',result_artifact_id=NULL,
      lease_version=lease_version+1,lease_owner=NULL,lease_expires_at=NULL,updated_at=? WHERE id=? AND input_version=?`)
      .run(serialized, inputHash, version, stamp, taskId, row.input_version)
    return version
  }).immediate()
}

export function acquireAnalysisTaskLease(taskId: string, workerId: string, leaseMs = 60_000,
  reconciliation?: { providerRequestId: string; sourceScope: string; sourceRequestKey: string }) {
  ensureTaskTables()
  const stamp = now(), expires = new Date(Date.now() + leaseMs).toISOString()
  const result = db.transaction(() => {
    const row = db.prepare('SELECT lease_version,lease_owner,lease_expires_at,status FROM analysis_tasks WHERE id=?').get(taskId) as { lease_version: number; lease_owner: string | null; lease_expires_at: string | null; status: AnalysisTaskStatus } | undefined
    if (!row) throw new Error('analysis task 不存在')
    if (row.status === 'unknown') {
      const matchingAttempt = reconciliation && db.prepare(`SELECT 1 FROM model_attempts WHERE task_id=? AND status='unknown'
        AND provider_request_id=? AND source_scope=? AND source_request_key=?`).get(taskId, reconciliation.providerRequestId,
        reconciliation.sourceScope, reconciliation.sourceRequestKey)
      if (!matchingAttempt) throw new Error('analysis task 有未知派发结果，须先核实原 provider identity')
    }
    if (row.lease_owner && row.lease_owner !== workerId && row.lease_expires_at && row.lease_expires_at > stamp) return undefined
    const version = row.lease_version + 1
    db.prepare(`UPDATE analysis_tasks SET status=?,lease_version=?,lease_owner=?,lease_expires_at=?,updated_at=? WHERE id=? AND lease_version=?`)
      .run(row.status === 'unknown' ? 'unknown' : 'running', version, workerId, expires, stamp, taskId, row.lease_version)
    return version
  }).immediate()
  return result
}

export function createModelAttempt(input: ModelAttemptInput) {
  ensureTaskTables()
  const attempt = db.transaction(() => {
    const task = db.prepare('SELECT id,status,input_version FROM analysis_tasks WHERE id=?').get(input.taskId) as { id: string; status: AnalysisTaskStatus; input_version: number } | undefined
    if (!task) throw new Error('analysis task 不存在')
    const unknownDispatch = Object.assign(new Error('analysis task 有未知派发结果，不能创建新 attempt'), {
      code: 'source_request_unknown', statusCode: 409, delivery: 'unknown',
    })
    if (task.status === 'unknown') throw unknownDispatch
    const identity = db.prepare(`SELECT t.task_key, r.source_revision_id FROM analysis_tasks t
      JOIN analysis_runs r ON r.id=t.run_id WHERE t.id=?`).get(input.taskId) as { task_key: string; source_revision_id: string } | undefined
    const sameInputUnknown = identity && db.prepare(`SELECT 1 FROM model_attempts m
      JOIN analysis_tasks t ON t.id=m.task_id JOIN analysis_runs r ON r.id=t.run_id
      WHERE r.source_revision_id=? AND t.task_key=? AND m.normalized_input_hash=? AND m.status='unknown' LIMIT 1`)
      .get(identity.source_revision_id, identity.task_key, hash(input.normalizedInput))
    if (sameInputUnknown) throw unknownDispatch
    const row = db.prepare('SELECT max(attempt_no) AS attempt_no FROM model_attempts WHERE task_id=?').get(input.taskId) as { attempt_no: number | null }
    const attemptNo = (row.attempt_no ?? 0) + 1
    const id = input.attemptId || randomUUID(), stamp = now()
    db.prepare(`INSERT INTO model_attempts
      (id,task_id,attempt_no,normalized_input,normalized_input_hash,task_input_version,model_id,contract_version,provider_request_id,status,trace_context,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, input.taskId, attemptNo, json(input.normalizedInput), hash(input.normalizedInput), task.input_version, input.modelId,
      input.contractVersion, input.providerRequestId ?? null, 'prepared', json(input.traceContext), stamp, stamp)
    db.prepare('INSERT INTO model_attempt_events(id,attempt_id,status,details,created_at) VALUES (?,?,?,?,?)')
      .run(randomUUID(), id, 'prepared', '{}', stamp)
    return { id, attemptNo }
  }).immediate()
  return attempt
}

export function analysisTaskId(runId: string, taskKey: string) {
  ensureTaskTables()
  return (db.prepare('SELECT id FROM analysis_tasks WHERE run_id=? AND task_key=?').get(runId, taskKey) as { id: string } | undefined)?.id
}

export function analysisSourceRevisionId(runId: string) {
  ensureTaskTables()
  return (db.prepare('SELECT source_revision_id FROM analysis_runs WHERE id=?').get(runId) as { source_revision_id: string } | undefined)?.source_revision_id
}

export function analysisRunMatchesSource(runId: string, sourceVersion: string) {
  ensureTaskTables()
  const row = db.prepare(`SELECT r.source_ref FROM analysis_runs a JOIN source_revisions r ON r.id=a.source_revision_id WHERE a.id=?`).get(runId) as { source_ref: string } | undefined
  if (!row) return false
  try { return (JSON.parse(row.source_ref) as { source_version?: string }).source_version === sourceVersion } catch { return false }
}

export function findReplayableAttempt(sourceRevisionId: string, taskKey: string, normalizedInput: unknown) {
  ensureTaskTables()
  const inputHash = hash(normalizedInput)
  return db.prepare(`SELECT m.id AS attempt_id,a.id AS response_artifact_id,a.payload,a.response_hash,a.complete,a.content_type
    FROM model_attempts m JOIN analysis_tasks t ON t.id=m.task_id JOIN analysis_runs r ON r.id=t.run_id
    JOIN response_artifacts a ON a.attempt_id=m.id
    WHERE r.source_revision_id=? AND t.task_key=? AND m.normalized_input_hash=? AND a.complete=1
    ORDER BY m.created_at DESC,a.created_at DESC LIMIT 1`).get(sourceRevisionId, taskKey, inputHash) as
    { attempt_id: string; response_artifact_id: string; payload: string; response_hash: string; complete: number; content_type: string } | undefined
}

export function findAttemptForInput(sourceRevisionId: string, taskKey: string, normalizedInput: unknown) {
  ensureTaskTables()
  return db.prepare(`SELECT m.id AS attempt_id,m.task_id,m.status,m.provider_request_id,m.source_scope,m.source_request_key,m.response_key
    FROM model_attempts m JOIN analysis_tasks t ON t.id=m.task_id JOIN analysis_runs r ON r.id=t.run_id
    WHERE r.source_revision_id=? AND t.task_key=? AND m.normalized_input_hash=?
    ORDER BY m.created_at DESC LIMIT 1`).get(sourceRevisionId, taskKey, hash(normalizedInput)) as
    { attempt_id: string; task_id: string; status: ModelAttemptStatus; provider_request_id: string | null; source_scope: string | null;
      source_request_key: string | null; response_key: string | null } | undefined
}

export function linkAnalysisTaskAttempt(taskId: string, attemptId: string, linkKind = 'response_replay') {
  ensureTaskTables()
  const attempt = db.prepare(`SELECT 1 FROM model_attempts WHERE id=? AND task_id IN (
    SELECT t.id FROM analysis_tasks t JOIN analysis_runs r ON r.id=t.run_id
    WHERE r.source_revision_id=(SELECT r2.source_revision_id FROM analysis_tasks t2 JOIN analysis_runs r2 ON r2.id=t2.run_id WHERE t2.id=?)
      AND t.task_key=(SELECT task_key FROM analysis_tasks WHERE id=?))`).get(attemptId, taskId, taskId)
  if (!attempt) throw new Error('不能跨来源版本或人物任务复用 response attempt')
  db.prepare(`INSERT OR IGNORE INTO analysis_task_attempt_links(task_id,attempt_id,link_kind,created_at) VALUES (?,?,?,?)`)
    .run(taskId, attemptId, linkKind, now())
}

export function withAnalysisAttempt<T>(attemptId: string, work: () => T): T {
  return activeAttempt.run(attemptId, work)
}

export function currentAnalysisAttempt() {
  return activeAttempt.getStore()
}

export function recordModelAttemptState(attemptId: string, status: ModelAttemptStatus, details: unknown = {}) {
  ensureTaskTables()
  const stamp = now()
  db.transaction(() => writeModelAttemptState(attemptId, status, details, stamp)).immediate()
}

/** Called inside the existing source_model_requests dispatch transaction. */
export function recordModelAttemptDispatch(attemptId: string, details: AnalysisAttemptDispatch) {
  ensureTaskTables()
  writeModelAttemptState(attemptId, 'dispatched', details, now())
}

export function bindModelAttemptResponseKey(attemptId: string, responseKey: string) {
  ensureTaskTables()
  const row = db.prepare('SELECT response_key FROM model_attempts WHERE id=?').get(attemptId) as { response_key: string | null } | undefined
  if (!row) throw new Error('model attempt 不存在')
  if (row.response_key && row.response_key !== responseKey) throw new Error('model attempt response key identity changed')
  db.prepare('UPDATE model_attempts SET response_key=coalesce(response_key,?),updated_at=? WHERE id=?').run(responseKey, now(), attemptId)
}

function writeModelAttemptState(attemptId: string, status: ModelAttemptStatus, details: unknown, stamp: string) {
    const row = db.prepare('SELECT id,task_id,status FROM model_attempts WHERE id=?').get(attemptId) as { id: string; task_id: string; status: ModelAttemptStatus } | undefined
    if (!row) throw new Error('model attempt 不存在')
    if (row.status === 'unknown' && status !== 'unknown' && !(details && typeof details === 'object' && (details as Record<string, unknown>).reconciled === true)) {
      throw new Error('未知派发结果必须先完成精确 provider 核实')
    }
    db.prepare('INSERT INTO model_attempt_events(id,attempt_id,status,details,created_at) VALUES (?,?,?,?,?)')
      .run(randomUUID(), attemptId, status, json(details), stamp)
    const providerRequestId = details && typeof details === 'object'
      ? typeof (details as Record<string, unknown>).provider_request_id === 'string' ? (details as Record<string, unknown>).provider_request_id as string
        : typeof (details as Record<string, unknown>).providerRequestId === 'string' ? (details as Record<string, unknown>).providerRequestId as string : undefined
      : undefined
    const dispatch = details && typeof details === 'object' ? details as Record<string, unknown> : {}
    const sourceScope = dispatch.source_scope ?? dispatch.sourceScope
    const sourceRequestKey = dispatch.source_request_key ?? dispatch.sourceRequestKey
    const responseKey = dispatch.response_key ?? dispatch.responseKey
    db.prepare(`UPDATE model_attempts SET status=?,provider_request_id=coalesce(provider_request_id,?),
      source_scope=coalesce(source_scope,?),source_request_key=coalesce(source_request_key,?),
      response_key=coalesce(response_key,?),delivery=coalesce(?,delivery),updated_at=? WHERE id=?`)
      .run(status, providerRequestId ?? null, typeof sourceScope === 'string' ? sourceScope : null,
        typeof sourceRequestKey === 'string' ? sourceRequestKey : null,
        typeof responseKey === 'string' ? responseKey : null,
        typeof dispatch.delivery === 'string' ? dispatch.delivery : null, stamp, attemptId)
    const taskStatus: AnalysisTaskStatus | undefined = status === 'unknown' ? 'unknown'
      : status === 'completed' ? 'response_ready'
        : status === 'failed' || status === 'superseded' ? 'retryable'
          : status === 'prepared' || status === 'dispatched' || status === 'output_started' ? 'running' : undefined
    if (taskStatus) db.prepare('UPDATE analysis_tasks SET status=?,updated_at=? WHERE id=?').run(taskStatus, stamp, row.task_id)
}

export function saveResponseArtifact(input: ResponseArtifactInput) {
  ensureTaskTables()
  const attempt = db.prepare('SELECT status FROM model_attempts WHERE id=?').get(input.attemptId) as { status: ModelAttemptStatus } | undefined
  if (!attempt) throw new Error('model attempt 不存在')
  if (attempt.status === 'unknown' && input.complete && !input.reconciled) throw new Error('未知派发结果不能直接写入响应 artifact')
  if (attempt.status === 'unknown' && input.complete && input.reconciled) recordModelAttemptState(input.attemptId, 'completed', { reconciled: true, delivery: input.delivery })
  const responseHash = textHash(input.payload), id = newId()
  requiredHex(responseHash, 'response hash')
  db.prepare(`INSERT OR IGNORE INTO response_artifacts(id,attempt_id,payload,response_hash,complete,content_type,created_at)
    VALUES (?,?,?,?,?,?,?)`).run(id, input.attemptId, input.payload, responseHash, input.complete ? 1 : 0, input.contentType || 'text/plain', now())
  recordModelAttemptState(input.attemptId, input.complete ? 'completed' : attempt.status === 'unknown' ? 'unknown' : 'settled', {
    response_hash: responseHash, complete: input.complete, delivery: input.delivery, reconciled: input.reconciled,
  })
  if (!input.complete) {
    const row = db.prepare('SELECT task_id FROM model_attempts WHERE id=?').get(input.attemptId) as { task_id: string }
    db.prepare("UPDATE analysis_tasks SET status='retryable',updated_at=? WHERE id=? AND status<>'unknown'").run(now(), row.task_id)
  }
  const saved = db.prepare('SELECT id FROM response_artifacts WHERE attempt_id=? AND response_hash=?').get(input.attemptId, responseHash) as { id: string }
  return { id: saved.id, responseHash }
}

export function responseArtifactForAttempt(attemptId: string, responseHash?: string) {
  ensureTaskTables()
  return db.prepare(`SELECT id,attempt_id,payload,response_hash,complete,content_type
    FROM response_artifacts WHERE attempt_id=? ${responseHash ? 'AND response_hash=?' : ''}
    ORDER BY created_at DESC LIMIT 1`).get(...(responseHash ? [attemptId, responseHash] : [attemptId])) as
    { id: string; attempt_id: string; payload: string; response_hash: string; complete: number; content_type: string } | undefined
}

export function saveValidationReport(input: ValidationReportInput) {
  ensureTaskTables()
  const artifact = db.prepare('SELECT attempt_id,response_hash,complete FROM response_artifacts WHERE id=?').get(input.responseArtifactId) as { attempt_id: string; response_hash: string; complete: number } | undefined
  if (!artifact || artifact.attempt_id !== input.attemptId) throw new Error('validation report 与 response artifact 不匹配')
  if (!artifact.complete) throw new Error('部分响应不能进入业务校验')
  const id = newId()
  db.prepare(`INSERT INTO validation_reports
    (id,attempt_id,response_artifact_id,response_hash,validator_version,syntax,evidence,domain,passed,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, input.attemptId, input.responseArtifactId, artifact.response_hash, input.validatorVersion,
    json(input.syntax), json(input.evidence), json(input.domain), input.passed ? 1 : 0, now())
  return id
}

export function commitAnalysisArtifact(input: AnalysisArtifactInput) {
  ensureTaskTables()
  return db.transaction(() => {
    const task = db.prepare('SELECT run_id,status,lease_version,lease_owner,input_version FROM analysis_tasks WHERE id=?').get(input.taskId) as { run_id: string; status: AnalysisTaskStatus; lease_version: number; lease_owner: string | null; input_version: number } | undefined
    if (!task) throw new Error('analysis task 不存在')
    if (input.workerId && task.lease_owner !== input.workerId || input.expectedLeaseVersion !== undefined && task.lease_version !== input.expectedLeaseVersion) throw new Error('analysis task lease 已过期')
    const report = db.prepare(`SELECT r.response_artifact_id,r.attempt_id,r.passed,m.task_id AS attempt_task_id FROM validation_reports r
      JOIN model_attempts m ON m.id=r.attempt_id WHERE r.id=?`).get(input.validationReportId) as
      { response_artifact_id: string; attempt_id: string; passed: number; attempt_task_id: string } | undefined
    const linkedReplay = report && !!db.prepare('SELECT 1 FROM analysis_task_attempt_links WHERE task_id=? AND attempt_id=?').get(input.taskId, report.attempt_id)
    if (!report || !report.passed || report.response_artifact_id !== input.responseArtifactId ||
      report.attempt_task_id !== input.taskId && !linkedReplay) throw new Error('未通过校验或未绑定当前人物任务的响应不能提交 artifact')
    const id = newId(), stamp = now(), valueHash = hash([task.input_version, input.value])
    db.prepare(`INSERT OR IGNORE INTO analysis_artifacts
      (id,task_id,response_artifact_id,validation_report_id,artifact_type,value,value_hash,provenance,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id, input.taskId, input.responseArtifactId, input.validationReportId, input.artifactType,
      json(input.value), valueHash, json(input.provenance), stamp)
    const saved = db.prepare('SELECT id FROM analysis_artifacts WHERE task_id=? AND value_hash=?').get(input.taskId, valueHash) as { id: string }
    db.prepare('UPDATE analysis_tasks SET status=\'ready\',result_artifact_id=?,updated_at=? WHERE id=?').run(saved.id, stamp, input.taskId)
    return saved.id
  }).immediate()
}

export function committedAnalysisArtifact(taskId: string) {
  ensureTaskTables()
  return db.prepare('SELECT id,artifact_type,value,provenance FROM analysis_artifacts WHERE task_id=? ORDER BY created_at DESC LIMIT 1').get(taskId) as
    { id: string; artifact_type: string; value: string; provenance: string } | undefined
}

export function analysisReadiness(runId: string) {
  ensureTaskTables()
  const rows = db.prepare('SELECT status,COUNT(*) AS count FROM analysis_tasks WHERE run_id=? GROUP BY status').all(runId) as Array<{ status: AnalysisTaskStatus; count: number }>
  const counts = Object.fromEntries(rows.map(row => [row.status, row.count])) as Record<string, number>
  const total = rows.reduce((sum, row) => sum + row.count, 0), ready = counts.ready || 0
  const unknown = counts.unknown || 0, blocked = counts.blocked || 0
  return { runId, total, ready, partial: ready > 0 && ready < total, needsRecovery: unknown > 0, blocked: blocked > 0, readyAll: total > 0 && ready === total }
}

export function replayableResponseArtifact(taskId: string) {
  ensureTaskTables()
  return db.prepare(`SELECT a.id,a.attempt_id,a.payload,a.response_hash,a.complete,a.content_type
    FROM response_artifacts a JOIN model_attempts m ON m.id=a.attempt_id
    WHERE m.task_id=? AND a.complete=1 ORDER BY m.attempt_no DESC,a.created_at DESC LIMIT 1`).get(taskId) as
    { id: string; attempt_id: string; payload: string; response_hash: string; complete: number; content_type: string } | undefined
}

export function replayableResponseArtifactForTaskKey(sourceRevisionId: string, taskKey: string) {
  ensureTaskTables()
  return db.prepare(`SELECT a.id,a.attempt_id,a.payload,a.response_hash,a.complete,a.content_type
    FROM response_artifacts a JOIN model_attempts m ON m.id=a.attempt_id
    JOIN analysis_tasks t ON t.id=m.task_id JOIN analysis_runs r ON r.id=t.run_id
    WHERE r.source_revision_id=? AND t.task_key=? AND a.complete=1
    ORDER BY m.created_at DESC LIMIT 1`).get(sourceRevisionId, taskKey) as
    { id: string; attempt_id: string; payload: string; response_hash: string; complete: number; content_type: string } | undefined
}
