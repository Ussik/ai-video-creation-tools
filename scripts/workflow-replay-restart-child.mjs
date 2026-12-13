#!/usr/bin/env node
/**
 * Separate-process recovery probe used by
 * backend/test/workflow-offline-restart-process.test.ts.
 *
 * The parent leaves one analysis request in the unknown delivery state, closes
 * its database, then starts this process against the same temporary database.
 * Any provider call here would increment `dispatches`; the expected value is 0.
 */
const [projectId, modelId, sourceUpdatedAt] = process.argv.slice(2)
if (!projectId || !modelId || !sourceUpdatedAt) {
  console.error('usage: workflow-replay-restart-child.mjs <projectId> <modelId> <sourceUpdatedAt>')
  process.exit(2)
}

const { buildApp } = await import('../backend/src/app.js')
const { db, one } = await import('../backend/src/infrastructure/database/db.js')
const app = buildApp()
let dispatches = 0
globalThis.fetch = async () => { dispatches++; throw new TypeError('restart child must not dispatch') }

try {
  const before = await app.inject({ method: 'GET', url: `/api/projects/${projectId}/script/source` })
  const recovery = await app.inject({ method: 'GET', url: `/api/projects/${projectId}/script/source/analysis/request-recovery` })
  const retried = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/script/source/analysis`, payload: {
    model_id: modelId, source_updated_at: sourceUpdatedAt, text_generation_options: undefined } })
  const requests = one('SELECT COUNT(*) AS total FROM source_model_requests WHERE project_id=?', projectId).total
  const attempts = one('SELECT COUNT(*) AS total FROM model_request_attempts a JOIN model_request_tasks t ON t.id=a.task_id WHERE t.project_id=?', projectId).total
  const runs = one('SELECT COUNT(*) AS total FROM analysis_runs WHERE project_id=?', projectId).total
  const tasks = one('SELECT COUNT(*) AS total FROM analysis_tasks WHERE run_id IN (SELECT id FROM analysis_runs WHERE project_id=?) AND status IN (?,?)',
    projectId, 'completed', 'succeeded').total
  console.log(JSON.stringify({
    sourceStatus: before.statusCode === 200 ? before.json().analysis?.status : null,
    recoveryStatus: recovery.statusCode,
    recoveryUnknown: /unknown|blocked|blockers/i.test(recovery.body || ''),
    retryStatus: retried.statusCode,
    retryCode: (() => { try { return retried.json().code } catch { return null } })(),
    dispatches, requests, attempts, runs, completedTasks: tasks,
  }))
} catch (error) {
  console.log(JSON.stringify({ error: error instanceof Error ? error.message : String(error), dispatches }))
  process.exitCode = 1
} finally {
  await app.close()
  db.close()
}
