import { AsyncLocalStorage } from 'node:async_hooks'
import { modelContractStage, type ModelOperationStage, type ModelResultEvent } from '../../infrastructure/observability/model-results.js'
import type { ModelRequestContent } from '../../infrastructure/providers/model-request-content.js'

export type ModelRecovery = 'atomic' | 'units' | 'tool' | 'paid'
export type ModelTaskPolicy = Readonly<{
  purpose: string; outputTokens?: number; minimumOutputTokens?: number
  readOnly: boolean; recovery: ModelRecovery
}>
export type ModelUnitProgress = Readonly<{ phase_id: string; label: string; completed_units: number; total_units: number | null }>
export type ModelOperationUnit = Readonly<{ unit_index?: number; unit_count?: number; scene_id?: string; shot_id?: string; field_path?: string; checkpoint_reused?: boolean }>
export type ModelRequestContext = Readonly<{
  policy: ModelTaskPolicy; taskId?: string; stepId?: string; attemptId?: string
  traceStage?: 'generation' | 'review' | 'repair' | 'classification' | 'prompt' | 'tool' | 'text' | 'media_generation'
  operationStage?: ModelOperationStage; operationStartedAt?: number; operationUnit?: ModelOperationUnit
  correctionKind?: 'format' | 'business'
  resultDetails?: Pick<ModelResultEvent, 'task_key' | 'section_ids' | 'correction_items' | 'reused_items' | 'request_category' | 'gap_round' | 'input_source_chars' | 'input_index_chars' | 'evidence_expanded' | 'repair_type' | 'attempt' | 'recovery_type'>
  onResult?: (result: ModelResultEvent) => void
  signal?: AbortSignal; onProgress?: (progress: ModelUnitProgress) => void; onDispatch?: (metrics: unknown) => void; onMetrics?: (metrics: unknown) => void
  /** Metadata from an in-flight transport; never settles request use or quality. */
  onActivity?: (activity: unknown) => void
  onContent?: (content: ModelRequestContent) => void
}>
const context = new AsyncLocalStorage<ModelRequestContext>()
export const currentModelRequestContext = () => context.getStore()
export function reportModelUnitProgress(progress: ModelUnitProgress) {
  if (!progress.phase_id || !progress.label || !Number.isSafeInteger(progress.completed_units) || progress.completed_units < 0 ||
    progress.total_units !== null && (!Number.isSafeInteger(progress.total_units) || progress.total_units < progress.completed_units)) throw new Error('业务单元进度无效')
  currentModelRequestContext()?.onProgress?.({ ...progress, phase_id: progress.phase_id.slice(0, 100), label: progress.label.slice(0, 160) })
}
export function withModelRequestContext<T>(value: ModelRequestContext, work: () => T): T {
  return context.run(value, work)
}
export const modelTaskPolicies = {
  generation: { purpose: 'generation', outputTokens: 65536, minimumOutputTokens: 8192, readOnly: true, recovery: 'units' },
  review: { purpose: 'review', outputTokens: 32768, minimumOutputTokens: 4096, readOnly: true, recovery: 'units' },
  decision: { purpose: 'classification', outputTokens: 4096, minimumOutputTokens: 1024, readOnly: true, recovery: 'atomic' },
  prompt: { purpose: 'prompt', outputTokens: 16384, minimumOutputTokens: 2048, readOnly: true, recovery: 'atomic' },
  tool: { purpose: 'tool_decision', outputTokens: 16384, minimumOutputTokens: 2048, readOnly: true, recovery: 'tool' },
  text: { purpose: 'text', outputTokens: 8192, minimumOutputTokens: 1024, readOnly: true, recovery: 'atomic' },
  paid: { purpose: 'media_generation', readOnly: false, recovery: 'paid' },
} as const satisfies Record<string, ModelTaskPolicy>

/** An explicit compatibility map for existing callers. New operations pass a
 * policy directly; renaming a contract cannot change an explicit policy. */
const contracts = new Map<string, ModelTaskPolicy>()
const annotationProjectionContracts = new Set<string>()
function registerData(policy: ModelTaskPolicy, names: readonly string[]) {
  register(policy, names)
  for (const name of names) {
    annotationProjectionContracts.add(name)
    annotationProjectionContracts.add(`${name}_page`)
  }
}
/** Acceptance is owned by the contract, independent of inherited request budgets. */
export const allowsModelAnnotations = (name: string) => annotationProjectionContracts.has(name)
const authorityContracts = new Set(['resource_authorization', 'generation_authorization', 'draft_approval',
  'script_intent', 'script_chat_source_scope', 'script_draft_repair_decisions', 'script_draft_repair_edits', 'script_draft_workset_decisions'])
export const requiresCompleteModelResult = (name: string) => authorityContracts.has(name)

function register(policy: ModelTaskPolicy, names: readonly string[]) {
  for (const name of names) { contracts.set(name, policy); contracts.set(`${name}_page`, policy) }
}
registerData(modelTaskPolicies.generation, [
  'workflow_draft', 'script_draft', 'script_stage_draft', 'script_stage_blocks', 'complete_script',
  'controlled_storyboard', 'storyboard_scene_plan', 'storyboard_shot_batch', 'shot_plan', 'clip_storyboard', 'visual_profiles', 'visual_profile_content', 'visual_profile_usage',
  'visual_profile_catalog', 'visual_reference_coverage', 'source_episode_draft', 'script_source_normalize',
  'script_source_story', 'script_source_map', 'script_source_story_overview', 'script_source_story_characters',
  'script_source_story_characters_merge', 'script_source_story_timeline', 'script_source_story_threads',
  'script_source_story_uncertainties', 'video_prompt_analysis', 'video_prompt_analysis_map',
])
register(modelTaskPolicies.generation, [
  'script_stage_scene_repair', 'script_stage_context_exchange', 'script_draft_repair', 'script_draft_repair_decisions',
  'script_draft_repair_edits', 'script_source_map_boundary_repair', 'script_source_evidence_repair',
  'script_source_quality_repair', 'script_source_quality_repair_batch', 'script_source_story_character_repair',
])
register({ ...modelTaskPolicies.generation, outputTokens: 12_288, minimumOutputTokens: 2_048 },
  ['script_location_extract', 'script_location_identity', 'script_location_design_unit',
    'script_prop_extract', 'script_prop_identity', 'script_prop_design_unit'])
registerData(modelTaskPolicies.review, [
  'script_draft_completeness', 'script_draft_completeness_coordinates', 'script_draft_review_grouping', 'script_review', 'script_source_quality',
  'script_finding_groups', 'script_document_review', 'video_review', 'video_continuity_review',
  'continuity_report', 'storyboard_directing_review', 'prompt_refinement_semantic_review', 'video_prompt_content_review',
  'script_dialogue_boundary', 'storyboard_outline_review',
])
register(modelTaskPolicies.review, ['script_draft_evidence_repair', 'storyboard_repair_scope_review', 'script_episode_scene_identity_review'])
register(modelTaskPolicies.decision, [
  'resource_authorization', 'generation_authorization', 'draft_approval', 'script_intent', 'theme_visuals',
  'reply_classification', 'creation_skill_selection', 'creation_skill_reference_selection',
  'script_chat_source_scope', 'script_repair_selection', 'tool_context_checkpoint',
])
registerData(modelTaskPolicies.prompt, ['refined_prompt', 'image_prompt_optimization', 'asset_prompt', 'canvas_node_proposal', 'video_handoff_plan'])
export function resolveModelTaskPolicy(contractName?: string): ModelTaskPolicy {
  return currentModelRequestContext()?.policy ?? (contractName ? contracts.get(contractName) : undefined) ?? modelTaskPolicies.text
}
/** A fixed stage label derived from code-owned contract names only. It never
 * changes execution policy or exports the contract name/source text. */
function traceStageFor(name: string | undefined, policy: ModelTaskPolicy): ModelRequestContext['traceStage'] {
  if (name && /^[a-z][a-z0-9_]{0,119}$/.test(name) && /(?:^|_)repair(?:_|$)/.test(name)) return 'repair'
  const stages: Record<string, NonNullable<ModelRequestContext['traceStage']>> = { generation: 'generation', review: 'review',
    classification: 'classification', prompt: 'prompt', tool_decision: 'tool', text: 'text', media_generation: 'media_generation' }
  return stages[policy.purpose] || 'text'
}
export function modelContextFor(contractName?: string, explicit?: ModelRequestContext): ModelRequestContext {
  const inherited = currentModelRequestContext()
  if (explicit) return { ...inherited, ...explicit, operationStage: explicit.operationStage || (inherited?.operationStage === 'recheck' ? 'recheck' : modelContractStage(contractName) || inherited?.operationStage), operationStartedAt: explicit.operationStartedAt ?? inherited?.operationStartedAt, traceStage: explicit.traceStage || traceStageFor(contractName, explicit.policy) }
  // Keep task identity, but a nested classification/review has its own purpose.
  const policy = contractName && contracts.has(contractName) ? contracts.get(contractName)! : inherited?.policy ?? modelTaskPolicies.text
  return { ...inherited, policy, operationStage: inherited?.operationStage === 'recheck' ? 'recheck' : modelContractStage(contractName) || inherited?.operationStage, operationStartedAt: inherited?.operationStartedAt, traceStage: traceStageFor(contractName, policy) }
}
