import type { VideoAudioPlan } from '../media/video-prompt-audio.js'
import type { StoryboardContinuityPlan } from './storyboard-continuity.js'

export interface StoryboardReferenceBudget {
  max_images: number
  storyboard_images: number
  max_setting_images: number
}
export interface StoryboardShotDraft {
  shot_id?: string | null
  title: string
  prompt: string
  image_prompt: string
  video_prompt: string
  /** Missing only for saved legacy plans that have not been analyzed yet. */
  audio_plan?: VideoAudioPlan | null
  continuity_plan?: StoryboardContinuityPlan | null
  duration: number
  start_state: string
  end_state: string
  cut_note: string
}
export interface StoryboardSceneDraft {
  scene_id: string
  scene_heading: string
  scene_duration: number
  shots: StoryboardShotDraft[]
}
export interface StoryboardPlanningContext {
  /** Durable task endpoints are available when this capability is present. */
  planning_task_version?: 1
  signature: string
  reference_budget?: StoryboardReferenceBudget
  scenes: Array<{ id: string; heading: string; duration: number; episode_number: number; planned: boolean; needs_replan?: boolean; replan_reason?: string;
    shot_count: number; canvas_shot_count?: number; material_count: number; has_previous_plan?: boolean; requires_redesign?: boolean }>
  existing_shots: Array<StoryboardShotDraft & { shot_id: string; scene_id: string }>
  documents: Array<{ id: string; title: string; artifact_type: string; episode_number: number; characters: number }>
  default_document_ids?: string[]
  skills: Array<{ id: string; name: string; description: string; revision: string }>
  default_skill_ids?: string[]
  skill_policy?: { stage: 'script' | 'visual_assets' | 'image_prompt' | 'storyboard' | 'video_prompt'; label: string; primary_id: string | null;
    auxiliary_ids: string[]; source: 'builtin' | 'global' | 'project'; warning: string; skills: Array<{ id: string; name: string; description: string; revision: string }> }
  reference_preparation?: {
    signature: string
    scene_ids: string[]
    needs_analysis: string[]
    default_skill_ids: string[]
    skill_policy?: StoryboardPlanningContext['skill_policy']
  }
  project: { name: string; brief: string; ratio: string; style: string }
}
export interface StoryboardPlanningResult {
  signature: string
  text_generation_options?: import('../models/task-reasoning.js').TextGenerationOptions
  mode?: 'redesign' | 'update'
  /** Omitted for legacy previews and plans preserving the source estimate. */
  duration_mode?: 'preserve' | 'reestimate'
  instructions?: string
  target_video_model_id?: string
  /** Server-issued credential for the current draft. Manual edits keep it so a
   * later independent review can reuse the original planning target; it never
   * authorizes a changed candidate by itself. */
  plan_credential_id?: string
  scenes: StoryboardSceneDraft[]
  used_skills: Array<{ id: string; name: string; revision: string; files: string[] }>
  motion_skills?: StoryboardPlanningResult['used_skills']
  skill_assignment?: unknown
  motion_skill_assignment?: unknown
  /** Text design review only; manual preview edits invalidate this snapshot.
   * `not_reviewed` means the draft passed deterministic rules and the outline
   * received an independent model review, but the finished draft did not. */
  directing_review?: {
    status: 'not_reviewed' | 'passed' | 'warnings' | 'edited' | 'needs_work' | 'pending_review' | 'inconclusive' | 'review_inconclusive_no_action' | 'review_inconclusive_needs_user'
    review_id?: string
    source_signature?: string
    reviewed_at?: string
    error?: { code: string; message: string; retryable?: boolean }
    repaired: boolean
    content_signature?: string
    /** Distinguishes outline review, deterministic draft rules and the
     * independent finished-draft review without implying extra model work. */
    outline_reviewed?: boolean
    outline_issues?: number
    rules_passed?: boolean
    independent_review?: 'not_performed' | 'passed' | 'warnings' | 'needs_work' | 'inconclusive' | 'invalidated'
    issues: Array<{ code: string; scene_id: string; shot_index: number; related_scene_id: string | null;
      related_shot_index: number | null; timing_change?: boolean; severity: 'error' | 'warning'; message: string; evidence: string; repair: string }>
  }
  source_documents: Array<{ id: string; title: string }>
}

/** Result of revalidating a saved storyboard plan against its original
 * server-owned target before production. Canvas development can switch on
 * `status` instead of trusting a client-supplied pass flag. */
export interface StoryboardProductionJudgment {
  status: 'verified' | 'legacy_unverified'
  reason: string
  mode: 'update' | 'redesign' | null
  duration_mode: 'preserve' | 'reestimate' | null
  target_duration: number | null
  scene_ids: string[]
  shot_ids: string[]
  credential_id: string | null
  /** Server-recorded review status of the accepted draft, if any. */
  review_status: 'not_reviewed' | 'passed' | 'warnings' | 'needs_work' | 'review_inconclusive_no_action'
    | 'review_inconclusive_needs_user' | 'inconclusive' | null
  /** Per-scene composition when a transfer spans multiple saved plans. */
  verified_scene_ids?: string[]
  legacy_scene_ids?: string[]
  scene_judgments?: Array<{
    scene_id: string
    status: 'verified' | 'legacy_unverified'
    acceptance_id?: string
    credential_id: string | null
    review_status: 'not_reviewed' | 'passed' | 'warnings' | 'needs_work' | 'review_inconclusive_no_action'
      | 'review_inconclusive_needs_user' | 'inconclusive' | null
    mode: 'update' | 'redesign' | null
    duration_mode: 'preserve' | 'reestimate' | null
    target_duration: number | null
    shot_ids: string[]
    /** Manually added shots or shots edited after review, neither covered by
     * the saved independent review. */
    unreviewed_shot_ids?: string[]
  }>
}

export type StoryboardPlanningStage = 'preparing' | 'generating' | 'reviewing' | 'repairing' | 'rechecking' | 'completed'
export interface StoryboardPlanningProgress {
  phase: 'outline' | 'shots'
  completed_shots: number
  total_shots: number
  current_scene_id?: string
  current_shot_index?: number
  recovery?: 'none' | 'automatic' | 'manual_review'
}
export type StoryboardFailureType = 'invalid_json' | 'invalid_schema' | 'invalid_business' | 'invalid_citation' |
  'dialogue_source_mismatch' | 'dialogue_ref_wrong_scene' | 'dialogue_ref_ambiguous' | 'dialogue_source_correction_contract' |
  'timing_mismatch' | 'timing_repair_contract' |
  'transport' | 'budget_exhausted' | 'identity_conflict' | 'delivery_pending' | 'unknown'
export interface StoryboardPlanningTask {
  id: string
  project_id: string
  input_key: string
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
  stage: StoryboardPlanningStage
  started_at: number
  updated_at: number
  active_duration_ms: number
  stage_duration_ms: number
  timings: Partial<Record<StoryboardPlanningStage, number>>
  can_resume: boolean
  attempt?: number
  recovery_budget?: number
  checkpoint_version?: number
  /** Complete validated generation batches; not a saveable candidate. */
  progress?: StoryboardPlanningProgress
  /** Read-only outline checkpoint; these shots are not a complete saveable preview. */
  outline_checkpoint?: { validated: boolean; stage?: 'reviewing' | 'repairing' | 'rechecking'; delivery_pending?: boolean; scenes: Array<{ scene_id: string; shot_count: number; scene_duration: number; shot_duration_sum: number }> }
  /** Complete retained text awaiting review; editable after execution stops, but not ready to save. */
  candidate?: StoryboardPlanningResult
  result?: StoryboardPlanningResult
  error?: { message: string; stage: StoryboardPlanningStage; failure_type?: StoryboardFailureType; attempt?: number; recovery_budget?: number; code?: string; correction_error_code?: string; retryable?: boolean;
    diagnostics?: string; raw_output?: string; status_code?: number; scene_id?: string; shot_id?: string; field_path?: string; ref_id?: string;
    scene_duration?: number; shot_duration_sum?: number; delta?: number; related_scene_id?: string | null; related_shot_index?: number | null }
}
