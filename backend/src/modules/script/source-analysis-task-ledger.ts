import { createHash, randomUUID } from 'node:crypto'
import { canonicalAiValue } from '@video-studio/shared/api/ai-operations'
import { db, newId, now } from '../../infrastructure/database/db.js'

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
  taskId: string
  normalizedInput: unknown
  modelId: string
  contractVersion: string
  providerRequestId?: string
  traceContext?: unknown
}

export type ResponseArtifactInput = {
  attemptId: string
  payload: string
  complete: boolean
  contentType?: string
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

function requiredHex(value: string, label: string) {
  if (!/^[a-f0-9]{64}$/.test(value)) throw new Error(`${label} 必须是 sha256`)
}

function ensureTaskTables() {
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
    dependencies TEXT NOT NULL, budget TEXT NOT NULL, priority INTEGER NOT NULL, status TEXT NOT NULL,
    lease_version INTEGER NOT NULL DEFAULT 0, lease_owner TEXT, lease_expires_at TEXT,
    result_artifact_id TEXT, trace_context TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(run_id, task_key)
  );
  CREATE INDEX IF NOT EXISTS idx_analysis_tasks_run_status ON analysis_tasks(run_id, status, priority);
  CREATE TABLE IF NOT EXISTS model_attempts (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES analysis_tasks(id) ON DELETE CASCADE,
    attempt_no INTEGER NOT NULL, normalized_input TEXT NOT NULL, normalized_input_hash TEXT NOT NULL,
    model_id TEXT NOT NULL, contract_version TEXT NOT NULL, provider_request_id TEXT,
    status TEXT NOT NULL, trace_context TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(task_id, attempt_no)
  );
  CREATE INDEX IF NOT EXISTS idx_model_attempts_task ON model_attempts(task_id, attempt_no DESC);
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
    (id,run_id,task_key,kind,input,input_hash,dependencies,budget,priority,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, input.runId, input.taskKey, input.kind, json(input.input), inputHash,
    json(input.dependencies || []), json(input.budget), input.priority ?? 0, 'pending', json(input.traceContext), stamp, stamp)
  return id
}

export function acquireAnalysisTaskLease(taskId: string, workerId: string, leaseMs = 60_000) {
  ensureTaskTables()
  const stamp = now(), expires = new Date(Date.now() + leaseMs).toISOString()
  const result = db.transaction(() => {
    const row = db.prepare('SELECT lease_version,lease_owner,lease_expires_at,status FROM analysis_tasks WHERE id=?').get(taskId) as { lease_version: number; lease_owner: string | null; lease_expires_at: string | null; status: AnalysisTaskStatus } | undefined
    if (!row) throw new Error('analysis task 不存在')
    if (row.status === 'unknown') throw new Error('analysis task 有未知派发结果，须先核实原 provider identity')
    if (row.lease_owner && row.lease_owner !== workerId && row.lease_expires_at && row.lease_expires_at > stamp) return undefined
    const version = row.lease_version + 1
    db.prepare(`UPDATE analysis_tasks SET status='running',lease_version=?,lease_owner=?,lease_expires_at=?,updated_at=? WHERE id=? AND lease_version=?`)
      .run(version, workerId, expires, stamp, taskId, row.lease_version)
    return version
  }).immediate()
  return result
}

export function createModelAttempt(input: ModelAttemptInput) {
  ensureTaskTables()
  const attempt = db.transaction(() => {
    const task = db.prepare('SELECT id,status FROM analysis_tasks WHERE id=?').get(input.taskId) as { id: string; status: AnalysisTaskStatus } | undefined
    if (!task) throw new Error('analysis task 不存在')
    if (task.status === 'unknown') throw new Error('analysis task 有未知派发结果，不能创建新 attempt')
    const row = db.prepare('SELECT max(attempt_no) AS attempt_no FROM model_attempts WHERE task_id=?').get(input.taskId) as { attempt_no: number | null }
    const attemptNo = (row.attempt_no ?? 0) + 1
    const id = randomUUID(), stamp = now()
    db.prepare(`INSERT INTO model_attempts
      (id,task_id,attempt_no,normalized_input,normalized_input_hash,model_id,contract_version,provider_request_id,status,trace_context,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, input.taskId, attemptNo, json(input.normalizedInput), hash(input.normalizedInput), input.modelId,
      input.contractVersion, input.providerRequestId ?? null, 'prepared', json(input.traceContext), stamp, stamp)
    db.prepare('INSERT INTO model_attempt_events(id,attempt_id,status,details,created_at) VALUES (?,?,?,?,?)')
      .run(randomUUID(), id, 'prepared', '{}', stamp)
    return { id, attemptNo }
  }).immediate()
  return attempt
}

export function recordModelAttemptState(attemptId: string, status: ModelAttemptStatus, details: unknown = {}) {
  ensureTaskTables()
  const stamp = now()
  db.transaction(() => {
    const row = db.prepare('SELECT id,task_id,status FROM model_attempts WHERE id=?').get(attemptId) as { id: string; task_id: string; status: ModelAttemptStatus } | undefined
    if (!row) throw new Error('model attempt 不存在')
    if (row.status === 'unknown' && status !== 'unknown' && !(details && typeof details === 'object' && (details as Record<string, unknown>).reconciled === true)) {
      throw new Error('未知派发结果必须先完成精确 provider 核实')
    }
    db.prepare('INSERT INTO model_attempt_events(id,attempt_id,status,details,created_at) VALUES (?,?,?,?,?)')
      .run(randomUUID(), attemptId, status, json(details), stamp)
    const providerRequestId = details && typeof details === 'object' && typeof (details as Record<string, unknown>).provider_request_id === 'string'
      ? (details as Record<string, unknown>).provider_request_id as string : undefined
    db.prepare('UPDATE model_attempts SET status=?,provider_request_id=coalesce(provider_request_id,?),updated_at=? WHERE id=?')
      .run(status, providerRequestId ?? null, stamp, attemptId)
    const taskStatus: AnalysisTaskStatus | undefined = status === 'unknown' ? 'unknown'
      : status === 'completed' ? 'response_ready'
        : status === 'failed' || status === 'superseded' ? 'retryable'
          : status === 'prepared' || status === 'dispatched' || status === 'output_started' ? 'running' : undefined
    if (taskStatus) db.prepare('UPDATE analysis_tasks SET status=?,updated_at=? WHERE id=?').run(taskStatus, stamp, row.task_id)
  }).immediate()
}

export function saveResponseArtifact(input: ResponseArtifactInput) {
  ensureTaskTables()
  const attempt = db.prepare('SELECT status FROM model_attempts WHERE id=?').get(input.attemptId) as { status: ModelAttemptStatus } | undefined
  if (!attempt) throw new Error('model attempt 不存在')
  if (attempt.status === 'unknown') throw new Error('未知派发结果不能直接写入响应 artifact')
  const responseHash = textHash(input.payload), id = newId()
  requiredHex(responseHash, 'response hash')
  db.prepare(`INSERT INTO response_artifacts(id,attempt_id,payload,response_hash,complete,content_type,created_at)
    VALUES (?,?,?,?,?,?,?)`).run(id, input.attemptId, input.payload, responseHash, input.complete ? 1 : 0, input.contentType || 'text/plain', now())
  recordModelAttemptState(input.attemptId, input.complete ? 'completed' : 'settled', { response_hash: responseHash, complete: input.complete })
  return { id, responseHash }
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
    const task = db.prepare('SELECT run_id,status,lease_version,lease_owner FROM analysis_tasks WHERE id=?').get(input.taskId) as { run_id: string; status: AnalysisTaskStatus; lease_version: number; lease_owner: string | null } | undefined
    if (!task) throw new Error('analysis task 不存在')
    if (input.workerId && task.lease_owner !== input.workerId || input.expectedLeaseVersion !== undefined && task.lease_version !== input.expectedLeaseVersion) throw new Error('analysis task lease 已过期')
    const report = db.prepare('SELECT response_artifact_id,passed FROM validation_reports WHERE id=?').get(input.validationReportId) as { response_artifact_id: string; passed: number } | undefined
    if (!report || !report.passed || report.response_artifact_id !== input.responseArtifactId) throw new Error('未通过校验的响应不能提交 artifact')
    const id = newId(), stamp = now(), valueHash = hash(input.value)
    db.prepare(`INSERT INTO analysis_artifacts
      (id,task_id,response_artifact_id,validation_report_id,artifact_type,value,value_hash,provenance,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(id, input.taskId, input.responseArtifactId, input.validationReportId, input.artifactType,
      json(input.value), valueHash, json(input.provenance), stamp)
    db.prepare('UPDATE analysis_tasks SET status=\'ready\',result_artifact_id=?,updated_at=? WHERE id=?').run(id, stamp, input.taskId)
    return id
  }).immediate()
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
