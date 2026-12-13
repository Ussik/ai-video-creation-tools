import { randomUUID } from 'node:crypto'
import { all, db, now, one, run } from '../../infrastructure/database/db.js'
import type { StoryboardProductionJudgment } from '@video-studio/shared/storyboard/storyboard-planning-types'
import { reviewModelSignature } from '../generation/candidate-review-evidence.js'
import { storyboardValueSignature } from './storyboard-review-scope.js'

/** The finished-draft review is optional. These values never mean that a model
 * independently reviewed the finished draft. */
export const storyboardCredentialStatuses = ['not_reviewed', 'passed', 'warnings', 'needs_work',
  'review_inconclusive_no_action', 'review_inconclusive_needs_user', 'inconclusive'] as const
export type StoryboardCredentialStatus = typeof storyboardCredentialStatuses[number]
/** Statuses that may enter production after an explicit review pass or a
 * rule-checked draft. `needs_work` never passes; save-only also allows a
 * review that ended without a usable conclusion, without calling it passed. */
export const storyboardAcceptedReviewStatuses: StoryboardCredentialStatus[] = ['not_reviewed', 'passed', 'warnings']
export const storyboardSaveOnlyReviewStatuses: StoryboardCredentialStatus[] = [...storyboardAcceptedReviewStatuses,
  'review_inconclusive_no_action', 'review_inconclusive_needs_user', 'inconclusive']
export type StoryboardCredentialKind = 'draft' | 'independent'

/** Server-owned planning target. It is captured from the project state at
 * planning/review time and is never derived from the candidate sum. */
export type StoryboardPlanTarget = {
  version: 1
  scene_ids: string[]
  scene_durations: Record<string, number>
  source_fingerprints: Record<string, string>
  /** Existing shot identities per scene before this target is saved. */
  old_shots: Array<{ scene_id: string; shot_ids: string[] }>
  mode: 'update' | 'redesign'
  duration_mode: 'preserve' | 'reestimate'
  target_duration: number | null
  source_signature: string
  target_video_model?: string
}
export type StoryboardCredentialRecord = {
  credential_id: string
  project_id: string
  candidate_signature: string
  source_signature: string
  target_signature: string
  target: StoryboardPlanTarget
  kind: StoryboardCredentialKind
  status: StoryboardCredentialStatus
  report: unknown
  model_id: string
  /** SHA-256 of the planning/review text model and provider configuration. */
  model_signature: string
  /** Commit request that saved this plan; empty for an unsaved draft. */
  saved_request_id: string
  created_at: string
}
export type StoryboardPlanAcceptance = {
  acceptance_id: string
  project_id: string
  scene_ids: string[]
  shot_ids: string[]
  shot_scenes: Record<string, string>
  design_id: string | null
  mode: 'update' | 'redesign'
  duration_mode: 'preserve' | 'reestimate'
  target_duration: number | null
  source_signature: string
  source_fingerprints: Record<string, string>
  scene_durations: Record<string, number>
  /** Per-shot durations at save time. Empty for acceptances created before this field. */
  shot_durations: Record<string, number>
  /** Design that owned each saved shot. A cross-design update is still bound
   * per scene instead of becoming one ambiguous project-wide design. */
  shot_designs: Record<string, string | null>
  /** Review-relevant shot content at save time. Empty for older acceptances. */
  shot_content_signatures: Record<string, string>
  original_target: StoryboardPlanTarget
  credential_id: string | null
  credential_status: StoryboardCredentialStatus | null
  /** Commit request that created this acceptance; empty for old history. */
  saved_request_id: string
  save_only: boolean
  created_at: string
}
const problem = (message: string, code = 'storyboard_target_changed', statusCode = 409): never => {
  throw Object.assign(new Error(message), { statusCode, code })
}
const sorted = (values: Iterable<string>) => [...new Set(values)].sort()
export const storyboardTargetSignature = (target: StoryboardPlanTarget) => storyboardValueSignature(target)
type StoryboardShotContent = {
  title: string; prompt: string; image_prompt: string; video_prompt: string
  duration: number; start_state: string; end_state: string; cut_note: string
  audio_plan?: unknown; continuity_plan?: unknown
}
/** Content an independent review would have looked at. Manual edits after the
 * saved review make only the affected shots un-reviewed. */
export const storyboardShotContentSignature = (shot: StoryboardShotContent) => storyboardValueSignature({
  title: shot.title, prompt: shot.prompt, image_prompt: shot.image_prompt, video_prompt: shot.video_prompt,
  duration: shot.duration, start_state: shot.start_state, end_state: shot.end_state, cut_note: shot.cut_note,
  audio_plan: shot.audio_plan ?? null, continuity_plan: shot.continuity_plan ?? null,
})

export function storyboardTargetFromState(input: {
  scenes: Array<{ id: string; duration: number }>
  shots: Array<{ id: string; source_scene_id: string | null }>
  sourceFingerprints: Map<string, string>
  signature: string
  mode: 'update' | 'redesign'
  durationMode: 'preserve' | 'reestimate'
  targetDuration?: number
  targetVideoModel?: string
}): StoryboardPlanTarget {
  const sceneIds = sorted(input.scenes.map(scene => scene.id))
  return { version: 1, scene_ids: sceneIds,
    scene_durations: Object.fromEntries(input.scenes.map(scene => [scene.id, scene.duration])),
    source_fingerprints: Object.fromEntries(sceneIds.flatMap(id => {
      const fingerprint = input.sourceFingerprints.get(id)
      return fingerprint ? [[id, fingerprint] as const] : []
    })),
    old_shots: sorted(sceneIds).map(sceneId => ({ scene_id: sceneId,
      shot_ids: sorted(input.shots.filter(shot => shot.source_scene_id === sceneId).map(shot => shot.id)) })),
    mode: input.mode, duration_mode: input.durationMode,
    target_duration: input.targetDuration ?? null,
    source_signature: input.signature,
    ...(input.targetVideoModel ? { target_video_model: input.targetVideoModel } : {}) }
}

/** Explain the first target fact that changed, so the creator is not asked to
 * guess why an old draft or credential no longer applies. */
export function storyboardTargetDifference(stored: StoryboardPlanTarget, current: StoryboardPlanTarget): { code: string; message: string } | null {
  if (sorted(stored.scene_ids).join(',') !== sorted(current.scene_ids).join(',')) {
    return { code: 'storyboard_target_scenes_changed', message: '原规划所选场次已变化，请重新规划后保存。' }
  }
  for (const sceneId of sorted(stored.scene_ids)) {
    if (stored.source_fingerprints[sceneId] !== undefined && stored.source_fingerprints[sceneId] !== current.source_fingerprints[sceneId]) {
      return { code: 'storyboard_target_source_changed', message: '剧本正文、场次或项目设定已更新，原分镜草稿已过期，请重新规划后保存。' }
    }
    if (stored.scene_durations[sceneId] !== current.scene_durations[sceneId]) {
      return { code: 'storyboard_target_source_changed', message: '场次时长或来源版本已更新，原分镜草稿已过期，请重新规划后保存。' }
    }
  }
  const oldShots = new Map(stored.old_shots.map(entry => [entry.scene_id, sorted(entry.shot_ids).join(',')]))
  for (const entry of current.old_shots) {
    if (oldShots.has(entry.scene_id) && oldShots.get(entry.scene_id) !== sorted(entry.shot_ids).join(',')) {
      return { code: 'storyboard_target_shots_changed', message: '原方案的已有镜头已变化（丢失、增加或换号），请重新规划后保存。' }
    }
  }
  if (stored.mode !== current.mode || stored.duration_mode !== current.duration_mode) {
    return { code: 'storyboard_target_mode_changed', message: '分镜方案方式或时长方式已变化，请重新规划后保存。' }
  }
  if ((stored.target_duration ?? null) !== (current.target_duration ?? null)) {
    return { code: 'storyboard_target_duration_changed', message: '原规划的总时长目标已变化，请重新规划后保存。' }
  }
  if ((stored.target_video_model || '') !== (current.target_video_model || '')) {
    return { code: 'storyboard_target_model_changed', message: '原规划的目标视频模型已变化，请重新规划后保存。' }
  }
  // Instructions and the effective source are part of the server-owned plan
  // signature. A commit that recomputes the context for a new source or new
  // instructions cannot keep writing under the old credential.
  if ((stored.source_signature || '') !== (current.source_signature || '')) {
    return { code: 'storyboard_target_source_changed', message: '来源版本、规划要求或有效稿已更新，请重新规划后保存。' }
  }
  return null
}

function initialize() {
  db.exec(`CREATE TABLE IF NOT EXISTS storyboard_plan_credentials (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    candidate_signature TEXT NOT NULL, source_signature TEXT NOT NULL, target_signature TEXT NOT NULL,
    target TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, report TEXT NOT NULL, model_id TEXT NOT NULL,
    model_signature TEXT NOT NULL DEFAULT '', saved_request_id TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_storyboard_plan_credentials_candidate
    ON storyboard_plan_credentials(project_id, candidate_signature, target_signature);
  CREATE TABLE IF NOT EXISTS storyboard_plan_acceptances (
    acceptance_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    acceptance_key TEXT NOT NULL, design_id TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL,
    UNIQUE(project_id, acceptance_key));
  CREATE INDEX IF NOT EXISTS idx_storyboard_plan_acceptances_project
    ON storyboard_plan_acceptances(project_id, created_at);
  CREATE TABLE IF NOT EXISTS storyboard_plan_acceptance_scenes (
    acceptance_id TEXT NOT NULL REFERENCES storyboard_plan_acceptances(acceptance_id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scene_id TEXT NOT NULL,
    PRIMARY KEY (acceptance_id, scene_id));
  CREATE INDEX IF NOT EXISTS idx_storyboard_plan_acceptance_scenes_lookup
    ON storyboard_plan_acceptance_scenes(project_id, scene_id);
  CREATE TABLE IF NOT EXISTS storyboard_plan_acceptance_scene_backfill (id TEXT PRIMARY KEY);
  CREATE TABLE IF NOT EXISTS storyboard_plan_credential_scenes (
    credential_id TEXT NOT NULL REFERENCES storyboard_plan_credentials(id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    scene_id TEXT NOT NULL,
    PRIMARY KEY (credential_id, scene_id));
  CREATE INDEX IF NOT EXISTS idx_storyboard_plan_credential_scenes_lookup
    ON storyboard_plan_credential_scenes(project_id, scene_id);`)
  // Databases created by the first credential version have no model binding.
  // Add the hashed signature column; existing rows stay empty and are handled
  // as explicit legacy history on read.
  const columns = db.pragma('table_info(storyboard_plan_credentials)') as Array<{ name: string }>
  if (!columns.some(column => column.name === 'model_signature')) {
    db.exec("ALTER TABLE storyboard_plan_credentials ADD COLUMN model_signature TEXT NOT NULL DEFAULT ''")
  }
  if (!columns.some(column => column.name === 'saved_request_id')) {
    db.exec("ALTER TABLE storyboard_plan_credentials ADD COLUMN saved_request_id TEXT NOT NULL DEFAULT ''")
  }
  // Old projects already store scene ids in the acceptance payload. Backfill
  // the per-scene lookup once so selected-scene queries never need a global
  // LIMIT; later saves write the lookup atomically.
  if (!one("SELECT 1 FROM storyboard_plan_acceptance_scene_backfill WHERE id='v1'")) {
    db.exec(`INSERT OR IGNORE INTO storyboard_plan_acceptance_scenes (acceptance_id, project_id, scene_id)
      SELECT a.acceptance_id, a.project_id, j.value
      FROM storyboard_plan_acceptances a, json_each(a.payload, '$.scene_ids') j
      WHERE json_valid(a.payload)
        AND NOT EXISTS (SELECT 1 FROM storyboard_plan_acceptance_scenes s WHERE s.acceptance_id=a.acceptance_id);
      INSERT OR IGNORE INTO storyboard_plan_acceptance_scene_backfill (id) VALUES ('v1');`)
  }
  if (!one("SELECT 1 FROM storyboard_plan_acceptance_scene_backfill WHERE id='credential-v1'")) {
    db.exec(`INSERT OR IGNORE INTO storyboard_plan_credential_scenes (credential_id, project_id, scene_id)
      SELECT c.id, c.project_id, j.value
      FROM storyboard_plan_credentials c, json_each(CASE WHEN json_valid(c.target) THEN c.target ELSE '{}' END, '$.scene_ids') j
      WHERE NOT EXISTS (SELECT 1 FROM storyboard_plan_credential_scenes s WHERE s.credential_id=c.id);
      INSERT OR IGNORE INTO storyboard_plan_acceptance_scene_backfill (id) VALUES ('credential-v1');`)
  }
}
function parseCredential(row: { id: string; project_id: string; candidate_signature: string; source_signature: string; target_signature: string;
  target: string; kind: string; status: string; report: string; model_id: string; model_signature: string; saved_request_id: string; created_at: string }): StoryboardCredentialRecord | undefined {
  if (!storyboardCredentialStatuses.includes(row.status as StoryboardCredentialStatus) || !['draft', 'independent'].includes(row.kind)) return undefined
  try {
    const target = JSON.parse(row.target) as StoryboardPlanTarget
    if (!target || typeof target !== 'object' || !Array.isArray(target.scene_ids)) return undefined
    return { credential_id: row.id, project_id: row.project_id, candidate_signature: row.candidate_signature,
      source_signature: row.source_signature, target_signature: row.target_signature, target,
      kind: row.kind as StoryboardCredentialKind, status: row.status as StoryboardCredentialStatus,
      report: JSON.parse(row.report) as unknown, model_id: row.model_id, model_signature: row.model_signature,
      saved_request_id: row.saved_request_id, created_at: row.created_at }
  } catch { return undefined }
}

/** Immutable evidence for one exact candidate and one server-owned target.
 * `kind` distinguishes a rule-checked draft from an independent review. */
export function retainStoryboardCredential(input: {
  projectId: string; candidate: unknown; target: StoryboardPlanTarget; kind: StoryboardCredentialKind
  status: StoryboardCredentialStatus; report: unknown; modelId: string
}) {
  initialize()
  const contentSignature = storyboardValueSignature(input.candidate), targetSignature = storyboardTargetSignature(input.target)
  const modelSignature = reviewModelSignature(input.modelId), createdAt = now(), id = randomUUID()
  const existing = one<{ id: string }>(`SELECT id FROM storyboard_plan_credentials
    WHERE project_id=? AND candidate_signature=? AND target_signature=? AND kind=? AND status=? AND report=? AND model_id=? AND model_signature=?
    ORDER BY created_at DESC`, input.projectId, contentSignature, targetSignature, input.kind, input.status,
  JSON.stringify(input.report), input.modelId, modelSignature)
  if (existing) {
    const parsed = findStoryboardCredential(input.projectId, existing.id)
    if (parsed) return parsed
  }
  run(`INSERT INTO storyboard_plan_credentials
    (id, project_id, candidate_signature, source_signature, target_signature, target, kind, status, report, model_id, model_signature, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, id, input.projectId, contentSignature, input.target.source_signature,
  targetSignature, JSON.stringify(input.target), input.kind, input.status, JSON.stringify(input.report), input.modelId, modelSignature, createdAt)
  for (const sceneId of input.target.scene_ids) run('INSERT OR IGNORE INTO storyboard_plan_credential_scenes (credential_id, project_id, scene_id) VALUES (?,?,?)',
    id, input.projectId, sceneId)
  return { credential_id: id, project_id: input.projectId, candidate_signature: contentSignature,
    source_signature: input.target.source_signature, target_signature: targetSignature, target: input.target,
    kind: input.kind, status: input.status, report: input.report, model_id: input.modelId,
    model_signature: modelSignature, saved_request_id: '', created_at: createdAt }
}

export function findStoryboardCredential(projectId: string, credentialId: string): StoryboardCredentialRecord | undefined {
  initialize()
  const row = one<{ id: string; project_id: string; candidate_signature: string; source_signature: string; target_signature: string;
    target: string; kind: string; status: string; report: string; model_id: string; model_signature: string; saved_request_id: string; created_at: string }>(
    'SELECT * FROM storyboard_plan_credentials WHERE id=? AND project_id=?', credentialId, projectId)
  return row ? parseCredential(row) : undefined
}

/** Resolve an opaque credential. A missing id returns undefined so callers can
 * fall back to explicit legacy evidence; a forged or stale one never does. */
export function readStoryboardCredential(input: {
  projectId: string; credentialId?: string; candidate: unknown; target: StoryboardPlanTarget
  accepted?: StoryboardCredentialStatus[]
}): StoryboardCredentialRecord | undefined {
  if (!input.credentialId) return undefined
  const credential = findStoryboardCredential(input.projectId, input.credentialId)
  if (!credential) return undefined
  if (credential.candidate_signature !== storyboardValueSignature(input.candidate)) {
    problem('当前草稿已修改，原复核记录不再适用，请重新复查后保存。', 'storyboard_candidate_changed')
  }
  // Match the existing candidate-review-evidence rule: the exact text model
  // and provider configuration that produced this credential must still be in
  // effect. Only the signature is stored, never the raw provider settings.
  if (credential.model_signature && credential.model_signature !== reviewModelSignature(credential.model_id)) {
    problem('分镜使用的文本模型或供应商配置已变更，请重新规划或复查当前草稿后保存。', 'storyboard_model_changed')
  }
  const difference = storyboardTargetDifference(credential.target, input.target)
  if (difference) problem(difference.message, difference.code)
  const accepted = input.accepted || storyboardAcceptedReviewStatuses
  if (!accepted.includes(credential.status)) {
    problem(credential.status === 'needs_work'
      ? '复核发现待修复问题，不能保存或转制作；请先修复并复查当前草稿。'
      : '当前草稿尚未获得可用的复核结论，请先复查当前草稿。', 'storyboard_review_not_accepted')
  }
  return credential
}

/** Recover the original planning target for the same source and scene set
 * when the client omitted the credential. Multiple distinct target intents are
 * ambiguous and must be rejected rather than guessed. */
export function resolveStoryboardPlanningTarget(input: {
  projectId: string; sceneIds: string[]; sourceSignature: string
  mode: 'update' | 'redesign'; durationMode: 'preserve' | 'reestimate'; targetVideoModel?: string
}): { target: StoryboardPlanTarget; credentialIds: string[] } | undefined {
  initialize()
  const wantedScenes = sorted(input.sceneIds).join(',')
  const selected = sorted(input.sceneIds)
  const placeholders = selected.map(() => '?').join(',')
  const rows = selected.length ? all<{ id: string; target: string }>(`SELECT DISTINCT c.id, c.target
    FROM storyboard_plan_credentials c
    JOIN storyboard_plan_credential_scenes s ON s.credential_id=c.id AND s.project_id=c.project_id
    WHERE c.project_id=? AND s.scene_id IN (${placeholders})`, input.projectId, ...selected) : []
  const intents = new Map<string, { target: StoryboardPlanTarget; credentialIds: string[] }>()
  for (const row of rows) {
    let target: StoryboardPlanTarget
    try { target = JSON.parse(row.target) as StoryboardPlanTarget } catch { continue }
    if (!target || !Array.isArray(target.scene_ids) || sorted(target.scene_ids).join(',') !== wantedScenes) continue
    if (target.source_signature !== input.sourceSignature || target.mode !== input.mode || target.duration_mode !== input.durationMode) continue
    if ((target.target_video_model || '') !== (input.targetVideoModel || '')) continue
    const key = storyboardValueSignature({ target_duration: target.target_duration, duration_mode: target.duration_mode,
      mode: target.mode, target_video_model: target.target_video_model || '' })
    const current = intents.get(key) || { target, credentialIds: [] }
    current.credentialIds.push(row.id)
    intents.set(key, current)
  }
  if (intents.size > 1) {
    problem('同一场次存在多个不同的规划目标（例如不同指定总时长），请重新规划或使用原规划的凭据复核/保存。',
      'storyboard_target_ambiguous')
  }
  return [...intents.values()][0]
}

/** Latest independent review for this exact candidate/source, used to restore
 * review status and issues when the preview checkpoint is reopened. */
export function findLatestStoryboardReviewCredential(projectId: string, candidateSignature: string, sourceSignature: string): StoryboardCredentialRecord | undefined {
  initialize()
  const row = one<{ id: string }>(`SELECT id FROM storyboard_plan_credentials
    WHERE project_id=? AND candidate_signature=? AND source_signature=? AND kind='independent'
    ORDER BY created_at DESC LIMIT 1`, projectId, candidateSignature, sourceSignature)
  return row ? findStoryboardCredential(projectId, row.id) : undefined
}

/** Legacy candidate-review evidence used by previews before storyboard
 * credentials existed. The row keeps the review model signature and report. */
export function findStoryboardLegacyEvidence(projectId: string, reviewId: string): { model_id: string; model_signature: string; report: unknown } | undefined {
  if (!one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='candidate_review_evidence'")) return undefined
  const row = one<{ model_id: string; model_signature: string; report: string }>(
    "SELECT model_id,model_signature,report FROM candidate_review_evidence WHERE id=? AND project_id=? AND family='storyboard'",
    reviewId, projectId)
  if (!row) return undefined
  try { return { model_id: row.model_id, model_signature: row.model_signature, report: JSON.parse(row.report) as unknown } }
  catch { return undefined }
}

/** Mark the credentials that actually produced a saved plan. Unsaved previews
 * keep an empty request id so an unrelated preview never blocks real history. */
export function markStoryboardCredentialsSaved(projectId: string, credentialIds: string[], requestId: string): void {
  initialize()
  for (const id of new Set(credentialIds)) {
    run('UPDATE storyboard_plan_credentials SET saved_request_id=? WHERE id=? AND project_id=? AND saved_request_id=?',
      requestId, id, projectId, '')
  }
}

/** Legacy planning results recorded a rule pass as a model review. Never show
 * that as an independent pass; keep the old evidence id so compatibility saves
 * still work through the explicit legacy path. */
export function normalizeLegacyStoryboardReview<T extends { directing_review?: {
  status: string; review_id?: string; independent_review?: string; outline_reviewed?: boolean
  outline_issues?: number; rules_passed?: boolean; issues: unknown[]
} }>(value: T): T {
  const review = value.directing_review
  if (!review || review.independent_review !== undefined) return value
  if (review.status === 'needs_work' || review.status === 'review_inconclusive_no_action'
    || review.status === 'review_inconclusive_needs_user' || review.status === 'inconclusive') return value
  return { ...value, directing_review: { ...review, status: 'not_reviewed', rules_passed: true,
    independent_review: 'not_performed', outline_reviewed: review.outline_reviewed ?? false } }
}

/** A candidate must not borrow a larger planning intent by recomputing the
 * context signature for a subset of its scenes. An exact-scope planning
 * artifact (preview or task) legitimizes the request; a matching scene from a
 * strictly larger artifact is rejected. Manual/legacy requests with no
 * planning artifact keep working. */
export function assertStoryboardCandidateScope(projectId: string, sceneIds: string[], candidate: Array<{ scene_id: string }>): void {
  initialize()
  const requested = new Set(sceneIds)
  const candidateSignature = new Map(candidate.map(scene => [scene.scene_id, storyboardValueSignature(scene)]))
  const rows = db.prepare(`SELECT namespace, payload FROM script_step_checkpoints
    WHERE project_id=? AND (namespace='storyboard-planning-preview' OR namespace LIKE 'storyboard-planning-task:%')`).all(projectId) as Array<{ namespace: string; payload: string }>
  let borrowed = false
  for (const row of rows) {
    let data: any
    try { data = JSON.parse(row.payload) } catch { continue }
    const scenes = row.namespace === 'storyboard-planning-preview' ? data?.scenes
      : data?.snapshot?.result?.scenes || data?.snapshot?.candidate?.scenes
    if (!Array.isArray(scenes) || !scenes.every(scene => scene && typeof scene.scene_id === 'string')) continue
    const artifactIds = scenes.map((scene: any) => scene.scene_id)
    if (artifactIds.length === requested.size && artifactIds.every((id: string) => requested.has(id))) return
    if (artifactIds.length <= requested.size || ![...requested].every(id => artifactIds.includes(id))) continue
    if ([...requested].every(id => {
      const scene = scenes.find((item: any) => item.scene_id === id)
      if (!scene) return false
      const { scene_heading: _heading, ...content } = scene
      return candidateSignature.get(id) === storyboardValueSignature(content)
    })) borrowed = true
  }
  if (borrowed) problem('本次候选来自更大的规划范围，不能缩成部分场次保存；请按当前选场重新规划，或恢复原选场后提交。',
    'storyboard_candidate_scope_shrunk')
}

type SavedShotEvidence = { source_scene_id: string | null; design_id: string | null }
function savedShotEvidence(projectId: string, shotIds: string[]): Map<string, SavedShotEvidence> {
  if (!shotIds.length) return new Map()
  const placeholders = shotIds.map(() => '?').join(',')
  return new Map(all<{ id: string; source_scene_id: string | null; design_id: string | null }>(
    `SELECT id,source_scene_id,design_id FROM shots WHERE project_id=? AND id IN (${placeholders})`, projectId, ...shotIds)
    .map(row => [row.id, { source_scene_id: row.source_scene_id, design_id: row.design_id || null }]))
}
function designConflict(message: string): never {
  throw Object.assign(new Error(message), { statusCode: 409, code: 'storyboard_production_acceptance_ambiguous' })
}
function acceptanceSceneShots(acceptance: StoryboardPlanAcceptance, sceneId: string, evidence: Map<string, SavedShotEvidence>): string[] {
  if (Object.keys(acceptance.shot_scenes || {}).length) return acceptance.shot_ids.filter(id => acceptance.shot_scenes[id] === sceneId)
  return acceptance.shot_ids.filter(id => evidence.get(id)?.source_scene_id === sceneId)
}
function knownShotDesign(acceptance: StoryboardPlanAcceptance, shotId: string, evidence: Map<string, SavedShotEvidence>): string | null | undefined {
  if (Object.prototype.hasOwnProperty.call(acceptance.shot_designs, shotId)) return acceptance.shot_designs[shotId] ?? null
  const saved = evidence.get(shotId)
  return saved ? saved.design_id : undefined
}
/** Resolve the design for one scene of a saved acceptance. A cross-design
 * update can cover several designs; its scenes remain independently bound.
 * Only a scene whose own shots mix designs, or whose evidence is missing, is
 * ambiguous, and only a handoff for that scene is rejected. */
function acceptanceSceneDesign(projectId: string, acceptance: StoryboardPlanAcceptance, sceneId: string): { design: string | null; ambiguous: boolean } | undefined {
  const evidence = savedShotEvidence(projectId, acceptance.shot_ids)
  const ids = acceptanceSceneShots(acceptance, sceneId, evidence)
  if (!ids.length) return acceptance.design_id ? { design: acceptance.design_id, ambiguous: false } : undefined
  const designs = new Set<string | null>()
  let unknown = false
  for (const id of ids) {
    const design = knownShotDesign(acceptance, id, evidence)
    if (design === undefined) unknown = true
    else designs.add(design)
  }
  if (acceptance.design_id) {
    return { design: acceptance.design_id, ambiguous: [...designs].some(design => design && design !== acceptance.design_id) }
  }
  if (designs.size > 1) return { design: null, ambiguous: true }
  if (designs.size === 1) return { design: [...designs][0]!, ambiguous: false }
  return unknown ? undefined : { design: null, ambiguous: false }
}
function requestSceneDesign(projectId: string, requestId: string, sceneId: string, shotIds: string[], evidence: Map<string, SavedShotEvidence>): { design: string | null; ambiguous: boolean } | undefined {
  const ids = shotIds.filter(id => evidence.get(id)?.source_scene_id === sceneId)
  const designs = new Set(ids.map(id => evidence.get(id)!.design_id))
  if (designs.size > 1) return { design: null, ambiguous: true }
  if (designs.size === 1) return { design: [...designs][0]!, ambiguous: false }
  return one<{ id: string }>('SELECT id FROM storyboard_designs WHERE id=? AND project_id=?', requestId, projectId)
    ? { design: requestId, ambiguous: false } : undefined
}
function designAttributionProblem(sceneId: string): never {
  designConflict(`场次 ${sceneId} 的已保存验收无法唯一确定设计归属；请重新保存该场次后再加入画布，其他场次不受影响。`)
}
function acceptanceRowsForScenes(projectId: string, sceneIds: string[]): Array<{ payload: string }> {
  const selected = sorted(sceneIds)
  if (!selected.length) return []
  const placeholders = selected.map(() => '?').join(',')
  return all<{ payload: string }>(`SELECT DISTINCT a.acceptance_id, a.payload, a.created_at, a.rowid AS sequence
    FROM storyboard_plan_acceptances a
    JOIN storyboard_plan_acceptance_scenes s ON s.acceptance_id=a.acceptance_id AND s.project_id=a.project_id
    WHERE a.project_id=? AND s.scene_id IN (${placeholders})
    ORDER BY a.created_at DESC, a.rowid DESC`, projectId, ...selected)
}

/** Newest acceptance that covers each requested scene, independent of whether
 * one acceptance covers the whole selection. Design matching is per scene so a
 * cross-design update is not treated as one project-wide conflict. */
export function findStoryboardPlanAcceptancesByScene(input: {
  projectId: string; sceneIds: string[]; designId: string | null
}): Map<string, StoryboardPlanAcceptance> {
  initialize()
  const rows = acceptanceRowsForScenes(input.projectId, input.sceneIds)
  const acceptances: StoryboardPlanAcceptance[] = []
  for (const row of rows) {
    let parsed: unknown
    try { parsed = JSON.parse(row.payload) } catch { continue }
    const acceptance = parseAcceptance(parsed)
    if (!acceptance || acceptance.project_id !== input.projectId) continue
    acceptances.push(acceptance)
  }
  const byScene = new Map<string, StoryboardPlanAcceptance>()
  const wantedDesign = input.designId ?? null
  for (const sceneId of input.sceneIds) {
    for (const acceptance of acceptances) {
      if (!acceptance.scene_ids.includes(sceneId)) continue
      const attribution = acceptanceSceneDesign(input.projectId, acceptance, sceneId)
      if (!attribution || attribution.ambiguous) designAttributionProblem(sceneId)
      if (attribution.design !== wantedDesign) continue
      byScene.set(sceneId, acceptance)
      break
    }
  }
  return byScene
}

/** Validate each scene against its applicable saved acceptance and compose a
 * mixed historical/verified judgment instead of downgrading everything. */
export function composeStoryboardProduction(input: {
  projectId: string; sceneIds: string[]; designId: string | null
  shots: Array<StoryboardShotContent & { id: string; source_scene_id: string | null }>
  sceneDurations: Record<string, number>
}): StoryboardProductionJudgment {
  initialize()
  // Baseline behavior: every actual shot returned for the selected scenes must
  // have complete text, including manual additions outside the old acceptance.
  const incomplete = input.shots.find(shot => input.sceneIds.includes(shot.source_scene_id || '')
    && (!shot.prompt.trim() || !shot.image_prompt.trim() || !shot.video_prompt.trim()))
  if (incomplete) problem('已有分镜内容不完整，请重新规划后使用', 'storyboard_production_incomplete', 422)

  const byScene = findStoryboardPlanAcceptancesByScene({ projectId: input.projectId, sceneIds: input.sceneIds, designId: input.designId })
  const legacyScenes: string[] = []
  const groups = new Map<string, { acceptance: StoryboardPlanAcceptance; scenes: string[] }>()

  // Latest saved generation per scene: every saved credential/acceptance is a
  // generation tied to a shot_plan_request. A newer generation without its
  // acceptance cannot be masked by an older accepted generation.
  const selectedPlaceholders = [...input.sceneIds].sort().map(() => '?').join(',')
  const credentials = all<{ id: string; target: string; saved_request_id: string }>(
    `SELECT DISTINCT c.id,c.target,c.saved_request_id FROM storyboard_plan_credentials c
      JOIN storyboard_plan_credential_scenes s ON s.credential_id=c.id AND s.project_id=c.project_id
      WHERE c.project_id=? AND c.saved_request_id != '' AND s.scene_id IN (${selectedPlaceholders})`,
    input.projectId, ...[...input.sceneIds].sort())
  const credentialRequest = new Map(credentials.map(credential => [credential.id, credential.saved_request_id]))
  const wantedDesign = input.designId ?? null
  const acceptanceRows = acceptanceRowsForScenes(input.projectId, input.sceneIds)
  const parsedAcceptances: StoryboardPlanAcceptance[] = []
  for (const row of acceptanceRows) {
    let parsed: unknown
    try { parsed = JSON.parse(row.payload) } catch { continue }
    const acceptance = parseAcceptance(parsed)
    if (acceptance) parsedAcceptances.push(acceptance)
  }
  const acceptanceByRequest = new Map<string, StoryboardPlanAcceptance>()
  for (const acceptance of parsedAcceptances) {
    const requestId = acceptance.saved_request_id || (acceptance.credential_id ? credentialRequest.get(acceptance.credential_id) : '') || ''
    if (requestId && !acceptanceByRequest.has(requestId)) acceptanceByRequest.set(requestId, acceptance)
  }
  const requestIds = sorted([...credentials.map(credential => credential.saved_request_id), ...acceptanceByRequest.keys()])
  const requestRows: Array<{ request_id: string; created_at: string; sequence: number; shot_ids: string }> = []
  for (let index = 0; index < requestIds.length; index += 400) {
    const chunk = requestIds.slice(index, index + 400)
    requestRows.push(...all<{ request_id: string; created_at: string; sequence: number; shot_ids: string }>(
      `SELECT request_id,created_at,rowid AS sequence,shot_ids FROM shot_plan_requests
        WHERE project_id=? AND request_id IN (${chunk.map(() => '?').join(',')})`, input.projectId, ...chunk))
  }
  const requests = new Map(requestRows.map(row => [row.request_id, row]))
  const requestShots = new Map(requestRows.map(row => [row.request_id, row.shot_ids]))
  type Generation = { requestId: string; createdAt: string; sequence: number; sceneIds: Set<string>; acceptance?: StoryboardPlanAcceptance }
  const generations = new Map<string, Generation>()
  const generation = (requestId: string): Generation | undefined => {
    const request = requests.get(requestId)
    if (!request) return undefined
    const existing = generations.get(requestId)
    if (existing) return existing
    const created: Generation = { requestId, createdAt: request.created_at, sequence: request.sequence, sceneIds: new Set<string>() }
    generations.set(requestId, created)
    return created
  }
  const selected = new Set(input.sceneIds)
  for (const credential of credentials) {
    let shotIds: string[] = []
    try { shotIds = JSON.parse(requestShots.get(credential.saved_request_id) || '[]') as string[] } catch { shotIds = [] }
    let target: { scene_ids?: unknown }
    try { target = JSON.parse(credential.target) as { scene_ids?: unknown } } catch { continue }
    if (!Array.isArray(target.scene_ids)) continue
    const evidence = savedShotEvidence(input.projectId, shotIds)
    const acceptance = acceptanceByRequest.get(credential.saved_request_id)
    const item = generation(credential.saved_request_id)
    for (const sceneId of target.scene_ids as string[]) {
      const attribution = acceptance
        ? acceptanceSceneDesign(input.projectId, acceptance, sceneId)
        : requestSceneDesign(input.projectId, credential.saved_request_id, sceneId, shotIds, evidence)
      if (!attribution || attribution.ambiguous) {
        if (selected.has(sceneId)) designAttributionProblem(sceneId)
        continue
      }
      if (attribution.design !== wantedDesign) continue
      if (item) item.sceneIds.add(sceneId)
    }
  }
  for (const acceptance of parsedAcceptances) {
    const requestId = acceptance.saved_request_id || (acceptance.credential_id ? credentialRequest.get(acceptance.credential_id) : '') || ''
    if (!requestId) continue
    const item = generation(requestId)
    if (!item) continue
    for (const sceneId of acceptance.scene_ids) {
      const attribution = acceptanceSceneDesign(input.projectId, acceptance, sceneId)
      if (!attribution || attribution.ambiguous) {
        if (selected.has(sceneId)) designAttributionProblem(sceneId)
        continue
      }
      if (attribution.design === wantedDesign) item.sceneIds.add(sceneId)
    }
    item.acceptance = acceptance
  }
  const activeScenes = new Map<string, Set<string>>()
  const activeSavedScenes = (requestId: string) => {
    const cached = activeScenes.get(requestId)
    if (cached) return cached
    const shotIds = requestShots.get(requestId)
    let ids: string[] = []
    try { ids = shotIds ? JSON.parse(shotIds) as string[] : [] } catch { ids = [] }
    const result = new Set<string>()
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',')
      const designFilter = input.designId ? '' : ' AND superseded_by IS NULL'
      const rows = all<{ source_scene_id: string | null }>(`SELECT source_scene_id FROM shots
        WHERE project_id=? AND deleted_at IS NULL${designFilter} AND id IN (${placeholders})`, input.projectId, ...ids)
      for (const shot of rows) if (shot.source_scene_id) result.add(shot.source_scene_id)
    }
    activeScenes.set(requestId, result)
    return result
  }
  const latestSavedGeneration = (sceneId: string): Generation | undefined => {
    const candidates = [...generations.values()]
      .filter(item => item.sceneIds.has(sceneId) && activeSavedScenes(item.requestId).has(sceneId))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || right.sequence - left.sequence)
    if (!candidates.length) return undefined
    const latestTime = candidates[0]!.createdAt
    const tied = candidates.filter(item => item.createdAt === latestTime)
    if (tied.length > 1) {
      const identities = new Set(tied.map(item => item.acceptance ? `acceptance:${item.acceptance.acceptance_id}` : `missing:${item.requestId}`))
      if (identities.size > 1) {
        throw Object.assign(new Error('同一场次存在多个同一时刻的已保存版本，无法唯一确定最新验收；请重新保存该场次后再加入画布。'),
          { statusCode: 409, code: 'storyboard_production_acceptance_ambiguous' })
      }
    }
    return candidates[0]
  }

  for (const sceneId of input.sceneIds) {
    const latest = latestSavedGeneration(sceneId)
    let acceptance: StoryboardPlanAcceptance | undefined
    if (latest) {
      if (!latest.acceptance || !latest.acceptance.scene_ids.includes(sceneId)) {
        throw Object.assign(new Error('已保存分镜的最新版本缺少原始目标验收记录，不能按旧验收或历史数据绕过；请重新保存分镜后再加入画布。'),
          { statusCode: 409, code: 'storyboard_production_acceptance_missing' })
      }
      acceptance = latest.acceptance
    } else acceptance = byScene.get(sceneId)
    if (!acceptance) {
      legacyScenes.push(sceneId)
      continue
    }
    const group = groups.get(acceptance.acceptance_id) || { acceptance, scenes: [] }
    group.scenes.push(sceneId)
    groups.set(acceptance.acceptance_id, group)
  }

  const chosen = [...groups.values()]
  const sceneJudgments: NonNullable<StoryboardProductionJudgment['scene_judgments']> = []
  for (const { acceptance, scenes } of chosen) {
    const placeholders = acceptance.shot_ids.map(() => '?').join(',')
    const designFilter = input.designId ? '' : ' AND superseded_by IS NULL'
    const acceptanceShots = acceptance.shot_ids.length ? all<StoryboardShotContent & { id: string; source_scene_id: string | null }>(`SELECT id,source_scene_id,title,prompt,image_prompt,video_prompt,duration,start_state,end_state,cut_note,audio_plan,continuity_plan
        FROM shots WHERE project_id=? AND deleted_at IS NULL${designFilter} AND id IN (${placeholders})`, input.projectId, ...acceptance.shot_ids) : []
    const judgment = assertStoryboardPlanAcceptance({ acceptance, sceneIds: scenes, shots: acceptanceShots,
      sceneDurations: input.sceneDurations, sourceDurations: acceptance.original_target.scene_durations })
    const mapped = Object.keys(acceptance.shot_scenes || {}).length > 0
    const currentById = new Map(acceptanceShots.map(shot => [shot.id, shot]))
    for (const sceneId of scenes) {
      const extraShotIds = input.shots.filter(shot => shot.source_scene_id === sceneId && !acceptance.shot_ids.includes(shot.id)).map(shot => shot.id)
      const changedShotIds = acceptance.shot_ids.filter(id => {
        const saved = acceptance.shot_content_signatures[id]
        const current = currentById.get(id)
        if (!saved || !current) return false
        const belongs = mapped ? acceptance.shot_scenes[id] === sceneId : current.source_scene_id === sceneId
        return belongs && storyboardShotContentSignature(current) !== saved
      })
      const unreviewedShotIds = [...new Set([...extraShotIds, ...changedShotIds])]
      sceneJudgments.push({ scene_id: sceneId, status: 'verified', acceptance_id: acceptance.acceptance_id,
        credential_id: judgment.credential_id, review_status: unreviewedShotIds.length ? null : judgment.review_status,
        mode: judgment.mode, duration_mode: judgment.duration_mode, target_duration: judgment.target_duration,
        shot_ids: acceptance.shot_ids.filter(id => !mapped || acceptance.shot_scenes[id] === sceneId),
        ...(unreviewedShotIds.length ? { unreviewed_shot_ids: unreviewedShotIds } : {}) })
    }
  }
  for (const sceneId of legacyScenes) {
    sceneJudgments.push({ scene_id: sceneId, status: 'legacy_unverified', credential_id: null, review_status: null,
      mode: null, duration_mode: null, target_duration: null,
      shot_ids: input.shots.filter(shot => shot.source_scene_id === sceneId).map(shot => shot.id) })
  }
  // Selected scenes are a set. Keep the response stable when a client sends
  // [A,B] for preflight and [B,A] for confirmation; actual shot order remains
  // in shot_ids and is never reordered.
  sceneJudgments.sort((left, right) => left.scene_id.localeCompare(right.scene_id) || left.status.localeCompare(right.status))
  const verifiedSceneIds = [...new Set(sceneJudgments.filter(judgment => judgment.status === 'verified').map(judgment => judgment.scene_id))].sort()
  const legacySceneIds = [...new Set(legacyScenes)].sort()
  const common = <T>(values: T[]): T | null => {
    const unique = [...new Set(values)]
    return unique.length === 1 ? unique[0]! : null
  }
  const verified = verifiedSceneIds.length
  const allVerified = legacySceneIds.length === 0
  const groupJudgments = sceneJudgments.filter(judgment => judgment.status === 'verified')
  // scene_ids/shot_ids keep the complete original target; verified_scene_ids,
  // legacy_scene_ids and scene_judgments describe only this handoff.
  const sceneIds = [...new Set([...chosen.flatMap(({ acceptance }) => acceptance.scene_ids), ...legacySceneIds])].sort()
  const shotIds = [...new Set([
    ...chosen.flatMap(({ acceptance }) => acceptance.shot_ids),
    ...input.shots.filter(shot => shot.source_scene_id && legacySceneIds.includes(shot.source_scene_id)).map(shot => shot.id),
  ])].sort()
  return {
    status: allVerified ? 'verified' : 'legacy_unverified',
    reason: allVerified
      ? (chosen.length > 1 ? '按各场保存时的原始目标逐场复验通过' : (chosen[0]?.acceptance.save_only ? '按保存时的原始目标复验通过' : '按提交时的原始目标复验通过'))
      : verified ? `部分场次已按原目标复验（${verified} 场），部分场次为历史未核验（${legacySceneIds.length} 场）；不能视为全体已复验。`
        : '历史分镜没有原始目标凭据，按当前已保存镜头继续制作。',
    mode: common(groupJudgments.map(judgment => judgment.mode)),
    duration_mode: common(groupJudgments.map(judgment => judgment.duration_mode)),
    target_duration: common(groupJudgments.map(judgment => judgment.target_duration)),
    scene_ids: sceneIds,
    shot_ids: shotIds,
    credential_id: common(groupJudgments.map(judgment => judgment.credential_id)),
    review_status: allVerified ? common(groupJudgments.map(judgment => judgment.review_status)) : null,
    verified_scene_ids: verifiedSceneIds,
    legacy_scene_ids: legacySceneIds,
    scene_judgments: sceneJudgments,
  }
}

export function saveStoryboardPlanAcceptance(input: {
  projectId: string; sceneIds: string[]; shotIds: string[]; shotScenes: Record<string, string>; designId: string | null
  mode: 'update' | 'redesign'; durationMode: 'preserve' | 'reestimate'; targetDuration: number | null
  sourceSignature: string; sourceFingerprints: Record<string, string>; sceneDurations: Record<string, number>
  shotDurations: Record<string, number>
  shotDesigns: Record<string, string | null>; shotContentSignatures: Record<string, string>
  originalTarget: StoryboardPlanTarget; credentialId: string | null; credentialStatus: StoryboardCredentialStatus | null
  requestId: string
  saveOnly: boolean
}): StoryboardPlanAcceptance {
  initialize()
  const sceneIds = sorted(input.sceneIds), shotIds = sorted(input.shotIds)
  const acceptanceKey = storyboardValueSignature({ scene_ids: sceneIds, shot_ids: shotIds, design_id: input.designId })
  const previous = one<{ acceptance_id: string }>('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=? AND acceptance_key=?', input.projectId, acceptanceKey)
  if (previous) run('DELETE FROM storyboard_plan_acceptance_scenes WHERE acceptance_id=?', previous.acceptance_id)
  const createdAt = now(), value: StoryboardPlanAcceptance = { acceptance_id: randomUUID(), project_id: input.projectId,
    scene_ids: sceneIds, shot_ids: shotIds, shot_scenes: input.shotScenes, design_id: input.designId, mode: input.mode, duration_mode: input.durationMode,
    target_duration: input.targetDuration, source_signature: input.sourceSignature, source_fingerprints: input.sourceFingerprints,
    scene_durations: input.sceneDurations, shot_durations: input.shotDurations, shot_designs: input.shotDesigns,
    shot_content_signatures: input.shotContentSignatures, original_target: input.originalTarget, credential_id: input.credentialId,
    credential_status: input.credentialStatus, saved_request_id: input.requestId, save_only: input.saveOnly, created_at: createdAt }
  run(`INSERT INTO storyboard_plan_acceptances (acceptance_id, project_id, acceptance_key, design_id, payload, created_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(project_id, acceptance_key) DO UPDATE SET
    acceptance_id=excluded.acceptance_id, design_id=excluded.design_id, payload=excluded.payload, created_at=excluded.created_at`,
  value.acceptance_id, input.projectId, acceptanceKey, input.designId, JSON.stringify(value), createdAt)
  for (const sceneId of sceneIds) run('INSERT OR IGNORE INTO storyboard_plan_acceptance_scenes (acceptance_id, project_id, scene_id) VALUES (?,?,?)',
    value.acceptance_id, input.projectId, sceneId)
  return value
}

function parseAcceptance(value: unknown): StoryboardPlanAcceptance | undefined {
  const item = value as Partial<StoryboardPlanAcceptance> | null
  if (!item || typeof item !== 'object' || typeof item.acceptance_id !== 'string' || !Array.isArray(item.scene_ids)
    || !Array.isArray(item.shot_ids) || !item.original_target) return undefined
  return { ...item, shot_scenes: item.shot_scenes && typeof item.shot_scenes === 'object' ? item.shot_scenes : {},
    shot_durations: item.shot_durations && typeof item.shot_durations === 'object' ? item.shot_durations : {},
    shot_designs: item.shot_designs && typeof item.shot_designs === 'object' ? item.shot_designs : {},
    shot_content_signatures: item.shot_content_signatures && typeof item.shot_content_signatures === 'object' ? item.shot_content_signatures : {},
    saved_request_id: typeof item.saved_request_id === 'string' ? item.saved_request_id : '' } as StoryboardPlanAcceptance
}

/** Revalidate a saved plan against its original target before production. The
 * requested shots must still exist, scene durations must be the accepted ones,
 * and an explicit total-duration target must still add up. */
export function assertStoryboardPlanAcceptance(input: {
  acceptance: StoryboardPlanAcceptance; sceneIds: string[]
  shots: Array<StoryboardShotContent & { id: string; source_scene_id: string | null }>
  sceneDurations: Record<string, number>; sourceDurations: Record<string, number>
}): StoryboardProductionJudgment {
  const { acceptance } = input
  const missingScene = input.sceneIds.find(id => !acceptance.scene_ids.includes(id))
  if (missingScene) problem('所选场次不属于已保存的分镜目标，请返回分镜管理重新选择。', 'storyboard_production_scope_changed')
  // Current shots may include legitimate manual additions. The accepted old
  // shots must still exist, but an extra new shot is not a scope violation.
  const currentShots = new Map(input.shots.map(shot => [shot.id, shot]))
  const presentShots = new Set(currentShots.keys())
  // Every accepted shot in the checked scenes must still exist. Independent
  // per-scene targets check only the selected scenes, so redesigning scene A
  // does not make an untouched B look lost. A shared total target still checks
  // the whole group, so a partial transfer cannot skip a damaged sibling.
  const lostScenes = acceptance.target_duration !== null ? acceptance.scene_ids : input.sceneIds
  for (const sceneId of lostScenes) {
    const expected = acceptance.shot_ids.filter(id => acceptance.shot_scenes?.[id] === sceneId)
    if (expected.some(id => !presentShots.has(id))) problem('已保存分镜的原有镜头已丢失，请从回收站恢复或重新保存分镜后再加入画布。', 'storyboard_production_shots_lost')
  }
  const durationProblem = (message: string): never => problem(message, 'storyboard_production_shot_duration_changed', 422)
  const mapped = Object.keys(acceptance.shot_scenes || {}).length > 0
  const shotDurationScenes = acceptance.target_duration !== null ? acceptance.scene_ids : input.sceneIds
  if (mapped) {
    for (const sceneId of shotDurationScenes) {
      const accepted = acceptance.shot_ids.filter(id => acceptance.shot_scenes[id] === sceneId)
      let missingDurationEvidence = false
      for (const id of accepted) {
        const saved = acceptance.shot_durations[id]
        const current = currentShots.get(id)
        if (!current) continue
        if (saved === undefined) missingDurationEvidence = true
        else if (current.duration !== saved) {
          durationProblem(`镜头时长为 ${current.duration} 秒，与已保存目标的 ${saved} 秒不一致。请恢复原时长，或按明确的新目标重新规划并保存后再加入画布。`)
        }
      }
      if (missingDurationEvidence) {
        const sum = accepted.reduce((total, id) => total + (currentShots.get(id)?.duration || 0), 0)
        const target = acceptance.scene_durations[sceneId]
        if (target !== undefined && sum !== target) {
          durationProblem(`旧验收只保存了镜头集合和场次时长；当前镜头合计 ${sum} 秒，与目标 ${target} 秒不一致。请重新保存分镜后再加入画布。`)
        }
      }
    }
  } else if (input.sceneIds.length === acceptance.scene_ids.length) {
    // Old acceptance without shot-to-scene mapping: only the whole-plan total
    // can be checked safely. Partial old transfers keep the existing boundary.
    const sum = acceptance.shot_ids.reduce((total, id) => total + (currentShots.get(id)?.duration || 0), 0)
    const target = acceptance.scene_ids.reduce((total, id) => total + (acceptance.scene_durations[id] || 0), 0)
    if (sum !== target) durationProblem(`旧验收缺少镜头分场信息；当前已验收镜头合计 ${sum} 秒，与目标 ${target} 秒不一致。请重新保存分镜后再加入画布。`)
  }
  // A shared total target spans every scene in the acceptance, so partial
  // selection cannot bypass a changed sibling. Independent per-scene targets
  // only check the scenes actually being produced.
  const durationScenes = acceptance.target_duration !== null ? acceptance.scene_ids : input.sceneIds
  for (const sceneId of durationScenes) {
    const expected = acceptance.scene_durations[sceneId]
    const actual = input.sceneDurations[sceneId]
    if (expected === undefined || actual === undefined) continue
    if (expected !== actual) problem('已保存分镜的场次时长与原目标不一致，请重新保存分镜后再加入画布。', 'storyboard_production_target_changed')
    const source = input.sourceDurations[sceneId]
    // Only a target-bound credential can prove the original source duration.
    // Explicit legacy acceptance keeps its existing behavior.
    if (acceptance.credential_id && acceptance.duration_mode === 'preserve' && acceptance.target_duration === null
      && source !== undefined && expected !== source) {
      problem('已保存分镜不再保留源场次时长，请重新保存分镜后再加入画布。', 'storyboard_production_target_changed')
    }
  }
  if (acceptance.target_duration !== null) {
    const total = acceptance.scene_ids.reduce((sum, id) => sum + (acceptance.scene_durations[id] || 0), 0)
    if (total !== acceptance.target_duration) {
      problem(`已保存分镜的总时长为 ${total} 秒，与原目标 ${acceptance.target_duration} 秒不一致，请重新规划并保存。`, 'storyboard_production_target_changed')
    }
  }
  return { status: 'verified', reason: acceptance.save_only ? '按保存时的原始目标复验通过' : '按提交时的原始目标复验通过',
    mode: acceptance.mode, duration_mode: acceptance.duration_mode, target_duration: acceptance.target_duration,
    scene_ids: acceptance.scene_ids, shot_ids: acceptance.shot_ids, credential_id: acceptance.credential_id,
    review_status: acceptance.credential_status ?? 'not_reviewed' }
}
