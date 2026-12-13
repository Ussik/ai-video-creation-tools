import { db } from '../../infrastructure/database/db.js'
import { z } from 'zod'
import { TextOutputLimitError } from '../../infrastructure/providers/text-errors.js'

type RetainedStoryCheckpoint = { raw?: string; truncation?: { body: 'partial' | 'missing' | 'empty' } }

/** Completed output is consumed either way, but only retained text can prove
 * that a targeted follow-up has a real gap to fill. */
export function sourceStoryRetainedBody(checkpoint?: RetainedStoryCheckpoint): 'partial' | 'missing' | 'empty' {
  if (!checkpoint) return 'missing'
  if (checkpoint.truncation?.body) return checkpoint.truncation.body
  return typeof checkpoint.raw === 'string' && checkpoint.raw.trim() ? 'partial' : 'empty'
}

export function usableSourceStoryBody(checkpoint?: RetainedStoryCheckpoint): boolean {
  return sourceStoryRetainedBody(checkpoint) === 'partial' && !!checkpoint?.raw?.trim()
}

export function isSourceStoryPartContract(name?: string): boolean {
  return /^script_source_story_(overview|characters|characters_merge|timeline|threads|uncertainties|fact_verify|fact_supplement)(?:_page)?(?:_(?:structure|local)_repair)?$/.test(name || '')
}

export function initSourceStoryRequestAttempts() {
  db.exec(`CREATE TABLE IF NOT EXISTS source_story_request_attempts (
    sequence INTEGER PRIMARY KEY,
    project_id TEXT NOT NULL, scope TEXT NOT NULL, request_key TEXT NOT NULL, wire_key TEXT NOT NULL, task_key TEXT,
    UNIQUE(project_id,scope,request_key),
    FOREIGN KEY(project_id,scope,request_key) REFERENCES source_model_requests(project_id,scope,request_key) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS idx_source_story_attempt_wire
      ON source_story_request_attempts(project_id,scope,wire_key,sequence DESC);
    CREATE INDEX IF NOT EXISTS idx_source_story_attempt_task
      ON source_story_request_attempts(project_id,scope,task_key);`)
}

export function recordSourceStoryAttempt(projectId: string, scope: string, key: string, wireKey: string, taskKey?: string) {
  db.prepare('INSERT OR IGNORE INTO source_story_request_attempts(project_id,scope,request_key,wire_key,task_key) VALUES (?,?,?,?,?)')
    .run(projectId, scope, key, wireKey, taskKey ?? null)
}

/** Legacy rows used the exact wire key as their physical identity. */
export function sourceStoryAttemptKeys(projectId: string, scope: string, wireKey: string): string[] {
  const rows = db.prepare(`SELECT request_key FROM source_story_request_attempts
    WHERE project_id=? AND scope=? AND wire_key=? ORDER BY sequence DESC`)
    .all(projectId, scope, wireKey) as Array<{ request_key: string }>
  return [...new Set([...rows.map(row => row.request_key), wireKey])]
}

export function sourceStoryTaskAttemptKeys(projectId: string, scope: string, taskKey: string): string[] {
  const rows = db.prepare(`SELECT a.request_key FROM source_story_request_attempts a
    JOIN source_model_requests r USING(project_id,scope,request_key)
    WHERE a.project_id=? AND a.scope=? AND a.task_key=? AND r.state IN ('dispatched','auto_retry_timeout')`)
    .all(projectId, scope, taskKey) as Array<{ request_key: string }>
  return rows.map(row => row.request_key)
}

export function sourceAttemptResponseScope(projectId: string, scope: string, key: string): string {
  const derived = db.prepare(`SELECT 1 FROM source_story_request_attempts
    WHERE project_id=? AND scope=? AND request_key=? AND wire_key<>request_key`).get(projectId, scope, key)
  return derived ? scope + ':story-attempt:' + key : scope
}

export function sourceStoryWireKey(projectId: string, scope: string, key: string): string {
  const attempt = db.prepare(`SELECT wire_key FROM source_story_request_attempts
    WHERE project_id=? AND scope=? AND request_key=?`).get(projectId, scope, key) as { wire_key: string } | undefined
  return attempt?.wire_key ?? key
}

export function sourceStoryAttemptMatchesTask(projectId: string, scope: string, key: string, taskKey?: string): boolean {
  if (!taskKey) return true
  const attempt = db.prepare(`SELECT task_key FROM source_story_request_attempts
    WHERE project_id=? AND scope=? AND request_key=?`).get(projectId, scope, key) as { task_key: string | null } | undefined
  return !attempt?.task_key || attempt.task_key === taskKey
}

const tokenCount = z.number().int().nonnegative().optional()
const settledLimit = z.object({
  reason: z.enum(['length', 'max_output_tokens']), partialText: z.string().optional(),
  outputLimit: z.number().int().positive().optional(),
  usage: z.object({ input_tokens: tokenCount, output_tokens: tokenCount, reasoning_tokens: tokenCount }).strict().optional(),
}).strict()

export function parseSourceStoryLimit(result: string | null) {
  if (!result) return
  let value: unknown
  try { value = JSON.parse(result) } catch { return }
  const parsed = settledLimit.safeParse(value)
  if (!parsed.success) return
  const { partialText, reason, usage, outputLimit } = parsed.data
  return { error: new TextOutputLimitError(partialText ?? '', reason, usage, outputLimit), missing: partialText === undefined }
}

export function sourceStoryOutputLimit(error: TextOutputLimitError): string {
  const { partialText, reason, usage, outputLimit } = error
  return JSON.stringify({ partialText, reason, usage, outputLimit })
}

/** A settled transport can contain partial output. It must never be fed to
 * the validator as if the provider had returned a complete proposal. */
export function readSourceStoryResponse(row: { state: string; delivery: string; result: string | null }): string | undefined {
  if (row.delivery !== 'completed' || row.result === null) return
  if (row.state === 'completed') return row.result
  if (row.state === 'settled') {
    const limit = parseSourceStoryLimit(row.result)
    if (limit) throw limit.error
    throw Object.assign(new Error('原请求缺少可验证的结束原因，需核对原单'), {
      code: 'source_request_unknown', delivery: 'unknown', statusCode: 409, retryable: false,
    })
  }
}
