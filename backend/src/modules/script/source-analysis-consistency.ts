import type { ScriptSourceAnalysis } from '@video-studio/shared/script/script-source-document'
import { sourceCheckpointLeaf, sourceCheckpointResponseFact } from '@video-studio/shared/script/script-source-request-recovery'
import { db, now } from '../../infrastructure/database/db.js'
import { sourceAnalysisRecoveryCheckpoints } from './script-source-checkpoints.js'
import type { AnalysisRunStatus, AnalysisTaskStatus } from './source-analysis-task-ledger.js'
import { sourceRequestBlockers } from './source-request-recovery.js'

const taskKinds = ['overview', 'directory', 'characters', 'characters_merge', 'timeline',
  'threads', 'uncertainties', 'fact_verify', 'fact_supplement'] as const
type TaskRow = {
  task_key: string
  kind: string
  status: AnalysisTaskStatus
  current_artifact: string | null
  artifact_count: number
  unknown_attempts: number
  lease_expired: 0 | 1
}
type SnapshotRow = { status: ScriptSourceAnalysis['status']; snapshot: string }

const ledgerInstalled = () => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='analysis_runs'").get()

function legacyTaskStates(snapshot: ScriptSourceAnalysis) {
  const states = new Map<string, AnalysisTaskStatus>()
  const unknownCheckpoints = new Set()
  function observe(checkpoint: Parameters<typeof sourceCheckpointLeaf>[0]) {
    const leaf = sourceCheckpointLeaf(checkpoint)
    const response = sourceCheckpointResponseFact(leaf)
    if (response.response === 'unknown_response') unknownCheckpoints.add(leaf)
    return response
  }
  for (const { checkpoint } of sourceAnalysisRecoveryCheckpoints(snapshot)) observe(checkpoint)

  for (let index = 0; index < snapshot.total_chunks; index++) {
    const page = snapshot.work?.[index]
    const response = observe(page?.output_checkpoint)
    const status = response.response === 'unknown_response' ? 'unknown'
      : index < snapshot.completed_chunks ? 'ready'
        : page?.boundary_repair ? 'validating'
          : page?.result || response.saved ? 'response_ready' : 'pending'
    states.set(`directory:${index}`, status)
  }
  for (const task of snapshot.story_work?.tasks || []) {
    const checkpoint = task.output_candidate?.checkpoint || task.output_checkpoint
    const response = observe(checkpoint && !('steps' in checkpoint) ? checkpoint : undefined)
    const status = response.response === 'unknown_response' || task.failure?.code === 'source_request_unknown' ? 'unknown'
      : task.result !== undefined ? 'ready'
        : task.execution?.status === 'blocked' ? 'blocked'
          : task.failure || task.execution?.status === 'failed' ? 'retryable'
            : response.saved ? 'response_ready' : task.execution?.status === 'running' ? 'running' : 'pending'
    states.set(task.key, status)
  }
  return { states, unknownCheckpoints: unknownCheckpoints.size }
}

function summarize(tasks: Array<TaskRow & { legacyStatus: AnalysisTaskStatus | null }>) {
  const counts: Partial<Record<AnalysisTaskStatus, number>> = {}
  let ready = 0, artifacts = 0, currentArtifacts = 0, unknownAttempts = 0
  let unknown = 0
  for (const task of tasks) {
    counts[task.status] = (counts[task.status] || 0) + 1
    artifacts += task.artifact_count
    currentArtifacts += Number(task.current_artifact !== null)
    unknownAttempts += task.unknown_attempts
    if (task.status === 'unknown' || task.unknown_attempts || task.legacyStatus === 'unknown') unknown++
    else if (task.status === 'ready' && task.current_artifact !== null) ready++
  }
  const total = tasks.length
  return { total, counts, ready, artifacts, currentArtifacts, unknown, unknownAttempts,
    blocked: counts.blocked || 0, needsRecovery: unknown > 0, partial: ready > 0 && ready < total,
    readyAll: total > 0 && ready === total }
}

/** Internal diagnostics. All queries share one read snapshot and return metadata only. */
export function readSourceAnalysisConsistency(projectId: string, runId: string) {
  return db.transaction(() => {
    const legacy = db.prepare('SELECT status,snapshot FROM script_source_analyses WHERE project_id=? AND id=?')
      .get(projectId, runId) as SnapshotRow | undefined
    const ledger = ledgerInstalled() ? db.prepare('SELECT status FROM analysis_runs WHERE project_id=? AND id=?')
      .get(projectId, runId) as { status: AnalysisRunStatus } | undefined : undefined
    if (!ledger && !legacy) return null

    let snapshot: ScriptSourceAnalysis | undefined
    let legacyTasks: ReturnType<typeof legacyTaskStates> | undefined
    try {
      if (legacy) {
        const value = JSON.parse(legacy.snapshot) as ScriptSourceAnalysis
        if (value?.id === runId && value.status && Number.isSafeInteger(value.total_chunks) &&
          Number.isSafeInteger(value.completed_chunks) && (!value.story_work || Array.isArray(value.story_work.tasks))) {
          legacyTasks = legacyTaskStates(value)
          snapshot = value
        }
      }
    } catch { /* The snapshot row is still reported when its JSON or checkpoint cannot be read. */ }

    const diagnostics: Array<{ code: string; taskKey?: string }> = []
    if (!ledger) diagnostics.push({ code: 'ledger_run_missing' })
    if (!legacy) diagnostics.push({ code: 'legacy_snapshot_missing' })
    else if (!snapshot) diagnostics.push({ code: 'legacy_snapshot_invalid' })
    else if (legacy.status !== snapshot.status) diagnostics.push({ code: 'legacy_snapshot_status_mismatch' })

    const rows = ledger ? db.prepare(`
      SELECT t.task_key,t.kind,t.status,a.id AS current_artifact,
        CASE WHEN t.status IN ('running','validating') AND t.lease_expires_at<=? THEN 1 ELSE 0 END AS lease_expired,
        (SELECT COUNT(*) FROM analysis_artifacts h WHERE h.task_id=t.id) AS artifact_count,
        (SELECT COUNT(*) FROM model_attempts m WHERE m.task_id=t.id AND m.status='unknown') AS unknown_attempts
      FROM analysis_tasks t
      LEFT JOIN analysis_artifacts a ON a.id=t.result_artifact_id AND a.task_id=t.id
      WHERE t.run_id=? ORDER BY t.task_key`).all(now(), runId) as TaskRow[] : []
    const taskKeys = new Set(rows.map(task => task.task_key))
    const tasks = rows.map(task => ({ ...task, legacyStatus: legacyTasks?.states.get(task.task_key) ?? null }))
    for (const task of tasks) {
      const taskKey = task.task_key
      if (task.lease_expired) diagnostics.push({ code: 'active_task_lease_expired', taskKey })
      if (task.status === 'ready' && !task.current_artifact) diagnostics.push({ code: 'ready_task_missing_artifact', taskKey })
      if (task.legacyStatus && (task.legacyStatus === 'ready') !== (task.status === 'ready' && !!task.current_artifact)) {
        diagnostics.push({ code: 'task_readiness_mismatch', taskKey })
      }
      if (task.legacyStatus && (task.legacyStatus === 'unknown') !== (task.status === 'unknown' || task.unknown_attempts > 0)) {
        diagnostics.push({ code: 'task_recovery_mismatch', taskKey })
      }
      if (task.legacyStatus && (task.legacyStatus === 'blocked') !== (task.status === 'blocked')) {
        diagnostics.push({ code: 'task_blocked_mismatch', taskKey })
      }
      if (!task.legacyStatus && snapshot && (snapshot.story_work || task.kind === 'directory')) {
        diagnostics.push({ code: 'legacy_task_missing', taskKey })
      }
    }
    const legacyTasksWithoutLedger = [...(legacyTasks?.states || [])].filter(([key]) => !taskKeys.has(key))
      .map(([taskKey, status]) => ({ taskKey, status }))
    for (const { taskKey } of legacyTasksWithoutLedger) diagnostics.push({ code: 'ledger_task_missing', taskKey })

    const summary = summarize(tasks)
    const unknownCheckpoints = legacyTasks?.unknownCheckpoints || 0
    const requestBlockers = sourceRequestBlockers(projectId, [runId, ...(snapshot?.story_response_run_ids || [])]).length
    const needsRecovery = summary.unknown > 0 || unknownCheckpoints > 0 || requestBlockers > 0 ||
      legacyTasksWithoutLedger.some(task => task.status === 'unknown') || ledger?.status === 'recovery_required'
    const readyAll = summary.readyAll && !needsRecovery && !legacyTasksWithoutLedger.length
    if (ledger && legacy && ledger.status !== legacy.status) diagnostics.push({ code: 'run_status_mismatch' })
    if (legacy?.status === 'ready' && !readyAll) diagnostics.push({ code: 'legacy_ready_with_incomplete_ledger' })
    if (ledger?.status === 'ready' && !readyAll) diagnostics.push({ code: 'ledger_run_ready_with_incomplete_tasks' })
    return {
      runId, ledgerStatus: ledger?.status ?? null,
      legacy: legacy ? { status: legacy.status, snapshotStatus: snapshot?.status ?? null,
        phase: snapshot?.phase ?? null, storyTasksAvailable: !!snapshot?.story_work,
        completedDirectoryPages: snapshot?.completed_chunks ?? null, totalDirectoryPages: snapshot?.total_chunks ?? null } : null,
      tasks, legacyTasksWithoutLedger, byKind: Object.fromEntries(taskKinds.map(kind => [kind, summarize(tasks.filter(task => task.kind === kind))])),
      readiness: { ...summary, needsRecovery, readyAll, partial: summary.ready > 0 && !readyAll },
      recovery: { unknownCheckpoints, requestBlockers },
      diagnostics,
    }
  })()
}

/** The attempt's owner is its origin run, including when another run links its response. */
export function readSourceAnalysisAttemptTrace(projectId: string, attemptId: string) {
  if (!ledgerInstalled()) return
  return db.prepare(`
    SELECT m.id AS attempt_id,t.id AS task_id,t.task_key,r.id AS analysis_run_id,
      m.source_scope,m.source_request_key,m.provider_request_id,m.response_key
    FROM model_attempts m
    JOIN analysis_tasks t ON t.id=m.task_id
    JOIN analysis_runs r ON r.id=t.run_id
    WHERE r.project_id=? AND m.id=?`).get(projectId, attemptId) as {
      attempt_id: string; task_id: string; task_key: string; analysis_run_id: string
      source_scope: string | null; source_request_key: string | null
      provider_request_id: string | null; response_key: string | null
    } | undefined
}
