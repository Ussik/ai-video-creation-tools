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
  original_target: StoryboardPlanTarget
  credential_id: string | null
  credential_status: StoryboardCredentialStatus | null
  save_only: boolean
  created_at: string
}
const problem = (message: string, code = 'storyboard_target_changed', statusCode = 409): never => {
  throw Object.assign(new Error(message), { statusCode, code })
}
const sorted = (values: Iterable<string>) => [...new Set(values)].sort()
export const storyboardTargetSignature = (target: StoryboardPlanTarget) => storyboardValueSignature(target)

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
    ON storyboard_plan_acceptances(project_id, created_at);`)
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
  const accepted = input.accepted || ['not_reviewed', 'passed', 'warnings']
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
  const rows = db.prepare('SELECT id, target FROM storyboard_plan_credentials WHERE project_id=?').all(input.projectId) as Array<{ id: string; target: string }>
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

/** Mark the credentials that actually produced a saved plan. Unsaved previews
 * keep an empty request id so an unrelated preview never blocks real history. */
export function markStoryboardCredentialsSaved(projectId: string, credentialIds: string[], requestId: string): void {
  initialize()
  for (const id of new Set(credentialIds)) {
    run('UPDATE storyboard_plan_credentials SET saved_request_id=? WHERE id=? AND project_id=? AND saved_request_id=?',
      requestId, id, projectId, '')
  }
}

/** A credential for the same scene scope proves this project used the new
 * target-bound flow, so a missing acceptance is not historical data. */
export function hasSavedStoryboardCredentialForSceneScope(projectId: string, sceneIds: string[], activeShotIds: Set<string>): boolean {
  initialize()
  const selected = new Set(sceneIds)
  const rows = db.prepare('SELECT target, saved_request_id FROM storyboard_plan_credentials WHERE project_id=?').all(projectId) as Array<{ target: string; saved_request_id: string }>
  for (const row of rows) {
    if (!row.saved_request_id) continue
    let target: { scene_ids?: unknown }
    try { target = JSON.parse(row.target) as { scene_ids?: unknown } } catch { continue }
    // The saved plan may cover more scenes than this partial transfer, but it
    // must cover every selected scene; an unrelated scene set is not evidence.
    if (!Array.isArray(target.scene_ids) || ![...selected].every(id => (target.scene_ids as string[]).includes(id))) continue
    const request = one<{ shot_ids: string }>('SELECT shot_ids FROM shot_plan_requests WHERE request_id=? AND project_id=?', row.saved_request_id, projectId)
    if (!request) continue
    let savedShotIds: string[]
    try { savedShotIds = JSON.parse(request.shot_ids) as string[] } catch { continue }
    const relevant = savedShotIds.filter(id => activeShotIds.has(id))
    if (!relevant.length) continue
    const placeholders = relevant.map(() => '?').join(',')
    const active = all<{ source_scene_id: string | null }>(`SELECT source_scene_id FROM shots
      WHERE project_id=? AND deleted_at IS NULL AND superseded_by IS NULL AND id IN (${placeholders})`, projectId, ...relevant)
    if (active.some(shot => shot.source_scene_id && selected.has(shot.source_scene_id))) return true
  }
  return false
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

/** Newest acceptance that covers each requested scene, independent of whether
 * one acceptance covers the whole selection. */
export function findStoryboardPlanAcceptancesByScene(input: {
  projectId: string; sceneIds: string[]; designId: string | null
}): Map<string, StoryboardPlanAcceptance> {
  initialize()
  const rows = (input.designId === null
    ? db.prepare('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=? ORDER BY created_at DESC LIMIT 200').all(input.projectId)
    : db.prepare('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=? AND design_id IS ? ORDER BY created_at DESC LIMIT 200').all(input.projectId, input.designId)) as Array<{ payload: string }>
  const acceptances: StoryboardPlanAcceptance[] = []
  for (const row of rows) {
    let parsed: unknown
    try { parsed = JSON.parse(row.payload) } catch { continue }
    const acceptance = parseAcceptance(parsed)
    if (!acceptance || acceptance.project_id !== input.projectId
      || (input.designId !== null && (acceptance.design_id || null) !== input.designId)) continue
    acceptances.push(acceptance)
  }
  const byScene = new Map<string, StoryboardPlanAcceptance>()
  for (const sceneId of input.sceneIds) {
    const match = acceptances.find(acceptance => acceptance.scene_ids.includes(sceneId))
    if (match) byScene.set(sceneId, match)
  }
  return byScene
}

/** Validate each scene against its applicable saved acceptance and compose a
 * mixed historical/verified judgment instead of downgrading everything. */
export function composeStoryboardProduction(input: {
  projectId: string; sceneIds: string[]; designId: string | null
  shots: Array<{ id: string; source_scene_id: string | null; duration: number; prompt: string; image_prompt: string; video_prompt: string }>
  sceneDurations: Record<string, number>
}): StoryboardProductionJudgment {
  initialize()
  const byScene = findStoryboardPlanAcceptancesByScene({ projectId: input.projectId, sceneIds: input.sceneIds, designId: input.designId })
  const activeShotIds = new Set(input.shots.map(shot => shot.id))
  const legacyScenes: string[] = []
  const groups = new Map<string, { acceptance: StoryboardPlanAcceptance; scenes: string[] }>()
  for (const sceneId of input.sceneIds) {
    const acceptance = byScene.get(sceneId)
    if (!acceptance) {
      if (hasSavedStoryboardCredentialForSceneScope(input.projectId, [sceneId], activeShotIds)) {
        throw Object.assign(new Error('已保存分镜缺少原始目标验收记录，不能按历史数据绕过；请重新保存分镜后再加入画布。'),
          { statusCode: 409, code: 'storyboard_production_acceptance_missing' })
      }
      legacyScenes.push(sceneId)
      continue
    }
    const group = groups.get(acceptance.acceptance_id) || { acceptance, scenes: [] }
    group.scenes.push(sceneId)
    groups.set(acceptance.acceptance_id, group)
  }
  // Two different saved plans cannot both claim the same scene in one transfer.
  const chosen = [...groups.values()]
  for (let left = 0; left < chosen.length; left++) for (let right = left + 1; right < chosen.length; right++) {
    const overlap = chosen[left]!.acceptance.scene_ids.filter(id => chosen[right]!.acceptance.scene_ids.includes(id))
    if (overlap.length) {
      throw Object.assign(new Error(`所选场次可归属多个重叠的已保存验收（场次：${overlap.join('、')}），无法唯一确定原目标；请按方案分别转制作，或重新保存为同一方案。`),
        { statusCode: 409, code: 'storyboard_production_acceptance_ambiguous' })
    }
  }
  const sceneJudgments: NonNullable<StoryboardProductionJudgment['scene_judgments']> = []
  for (const { acceptance, scenes } of chosen) {
    // Presence is checked against every saved shot, including scenes outside a
    // partial selection, so a subset cannot hide a lost old shot. Design-bound
    // transfers may include that design's superseded shots, matching snapshot.
    const placeholders = acceptance.shot_ids.map(() => '?').join(',')
    const designFilter = input.designId ? '' : ' AND superseded_by IS NULL'
    const acceptanceShots = acceptance.shot_ids.length ? all<{ id: string; source_scene_id: string | null; duration: number;
      prompt: string; image_prompt: string; video_prompt: string }>(`SELECT id,source_scene_id,duration,prompt,image_prompt,video_prompt
        FROM shots WHERE project_id=? AND deleted_at IS NULL${designFilter} AND id IN (${placeholders})`, input.projectId, ...acceptance.shot_ids) : []
    const judgment = assertStoryboardPlanAcceptance({ acceptance, sceneIds: scenes, shots: acceptanceShots,
      sceneDurations: input.sceneDurations, sourceDurations: acceptance.original_target.scene_durations })
    const mapped = Object.keys(acceptance.shot_scenes || {}).length > 0
    const acceptedIds = new Set(acceptance.shot_ids.filter(id => !mapped || scenes.includes(acceptance.shot_scenes[id] || '')))
    const rows = acceptanceShots.filter(shot => acceptedIds.has(shot.id))
    if (rows.some(shot => !shot.prompt.trim() || !shot.image_prompt.trim() || !shot.video_prompt.trim())) {
      problem('原分镜内容不完整，请重新规划并保存后再加入画布', 'storyboard_production_incomplete', 422)
    }
    for (const sceneId of acceptance.scene_ids) {
      sceneJudgments.push({ scene_id: sceneId, status: 'verified', acceptance_id: acceptance.acceptance_id,
        credential_id: judgment.credential_id, review_status: judgment.review_status, mode: judgment.mode,
        duration_mode: judgment.duration_mode, target_duration: judgment.target_duration,
        shot_ids: acceptance.shot_ids.filter(id => !mapped || acceptance.shot_scenes[id] === sceneId) })
    }
  }
  for (const sceneId of legacyScenes) {
    sceneJudgments.push({ scene_id: sceneId, status: 'legacy_unverified', credential_id: null, review_status: null,
      mode: null, duration_mode: null, target_duration: null,
      shot_ids: input.shots.filter(shot => shot.source_scene_id === sceneId).map(shot => shot.id) })
  }
  const verifiedSceneIds = [...new Set(sceneJudgments.filter(judgment => judgment.status === 'verified').map(judgment => judgment.scene_id))].sort()
  const legacySceneIds = [...new Set(legacyScenes)].sort()
  const common = <T>(values: T[]): T | null => {
    const unique = [...new Set(values)]
    return unique.length === 1 ? unique[0]! : null
  }
  const verified = verifiedSceneIds.length
  const allVerified = legacySceneIds.length === 0
  const groupJudgments = sceneJudgments.filter(judgment => judgment.status === 'verified')
  const sceneIds = [...new Set([
    ...chosen.flatMap(({ acceptance }) => acceptance.scene_ids),
    ...legacySceneIds,
  ])].sort()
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
  originalTarget: StoryboardPlanTarget; credentialId: string | null; credentialStatus: StoryboardCredentialStatus | null
  saveOnly: boolean
}): StoryboardPlanAcceptance {
  initialize()
  const sceneIds = sorted(input.sceneIds), shotIds = sorted(input.shotIds)
  const acceptanceKey = storyboardValueSignature({ scene_ids: sceneIds, shot_ids: shotIds, design_id: input.designId })
  const createdAt = now(), value: StoryboardPlanAcceptance = { acceptance_id: randomUUID(), project_id: input.projectId,
    scene_ids: sceneIds, shot_ids: shotIds, shot_scenes: input.shotScenes, design_id: input.designId, mode: input.mode, duration_mode: input.durationMode,
    target_duration: input.targetDuration, source_signature: input.sourceSignature, source_fingerprints: input.sourceFingerprints,
    scene_durations: input.sceneDurations, shot_durations: input.shotDurations, original_target: input.originalTarget, credential_id: input.credentialId,
    credential_status: input.credentialStatus, save_only: input.saveOnly, created_at: createdAt }
  run(`INSERT INTO storyboard_plan_acceptances (acceptance_id, project_id, acceptance_key, design_id, payload, created_at)
    VALUES (?,?,?,?,?,?) ON CONFLICT(project_id, acceptance_key) DO UPDATE SET
    acceptance_id=excluded.acceptance_id, design_id=excluded.design_id, payload=excluded.payload, created_at=excluded.created_at`,
  value.acceptance_id, input.projectId, acceptanceKey, input.designId, JSON.stringify(value), createdAt)
  return value
}

function parseAcceptance(value: unknown): StoryboardPlanAcceptance | undefined {
  const item = value as Partial<StoryboardPlanAcceptance> | null
  if (!item || typeof item !== 'object' || typeof item.acceptance_id !== 'string' || !Array.isArray(item.scene_ids)
    || !Array.isArray(item.shot_ids) || !item.original_target) return undefined
  return { ...item, shot_scenes: item.shot_scenes && typeof item.shot_scenes === 'object' ? item.shot_scenes : {},
    shot_durations: item.shot_durations && typeof item.shot_durations === 'object' ? item.shot_durations : {} } as StoryboardPlanAcceptance
}

/** Revalidate a saved plan against its original target before production. The
 * requested shots must still exist, scene durations must be the accepted ones,
 * and an explicit total-duration target must still add up. */
export function assertStoryboardPlanAcceptance(input: {
  acceptance: StoryboardPlanAcceptance; sceneIds: string[]
  shots: Array<{ id: string; source_scene_id: string | null; duration: number }>
  sceneDurations: Record<string, number>; sourceDurations: Record<string, number>
}): StoryboardProductionJudgment {
  const { acceptance } = input
  const missingScene = input.sceneIds.find(id => !acceptance.scene_ids.includes(id))
  if (missingScene) problem('所选场次不属于已保存的分镜目标，请返回分镜管理重新选择。', 'storyboard_production_scope_changed')
  // Current shots may include legitimate manual additions. The accepted old
  // shots must still exist, but an extra new shot is not a scope violation.
  const currentShots = new Map(input.shots.map(shot => [shot.id, shot]))
  const presentShots = new Set(currentShots.keys())
  // Every accepted shot in the saved plan must still exist. Manual additions
  // are allowed; a lost old shot is not. Lost-shot protection is not scoped to
  // the selected subset, so a partial transfer cannot skip a damaged scene.
  for (const sceneId of acceptance.scene_ids) {
    const expected = acceptance.shot_ids.filter(id => acceptance.shot_scenes?.[id] === sceneId)
    if (expected.some(id => !presentShots.has(id))) problem('已保存分镜的原有镜头已丢失，请从回收站恢复或重新保存分镜后再加入画布。', 'storyboard_production_shots_lost')
  }
  const durationProblem = (message: string): never => problem(message, 'storyboard_production_shot_duration_changed', 422)
  const mapped = Object.keys(acceptance.shot_scenes || {}).length > 0
  if (mapped) {
    for (const sceneId of input.sceneIds) {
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
