import { structuredStrategySources, type TextStructuredObservation } from '@video-studio/shared/models/text-observation'
import { taskReasoningChoices } from '@video-studio/shared/models/task-reasoning'
import { z } from 'zod'
import { stageOperations } from '@video-studio/shared/script/script-stage-access'
import { newId } from '../../infrastructure/database/db.js'
import { skillStageLabels, type SkillStage, type skillContext } from '../skills/skills.js'
import type { ScriptActivity } from '@video-studio/shared/script/script-activity-types'
import { workflowEnvelope, workflowRequest } from './script-workflow.js'
import { episodeSceneIssuesSchema } from './script-scene-issues.js'
import { normalizeScriptActivityAttempt } from './script-activity-attempt.js'
import { aiFailureKinds } from '../generation/ai-execution-state.js'
export type { ScriptActivity } from '@video-studio/shared/script/script-activity-types'

// These records contain application operations and public model text only.
// Provider protocol history, credentials and private reasoning never enter them.
const usageCounter = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
const requestUsageSchema = z.object({
  requests: usageCounter, request_bytes: usageCounter,
  transport_requests: usageCounter, transport_request_bytes: usageCounter,
  input_tokens: usageCounter, output_tokens: usageCounter, reasoning_tokens: usageCounter,
  estimated_input_tokens: usageCounter, estimated_output_tokens: usageCounter, uncertain_requests: usageCounter,
  cache_read_tokens: usageCounter.optional(), cache_read_reported_requests: usageCounter.optional(),
  cache_write_tokens: usageCounter.optional(), cache_write_reported_requests: usageCounter.optional(),
  pending_requests: z.array(z.object({
    id: z.string().min(1).max(160), request_bytes: usageCounter,
    estimated_input_tokens: usageCounter, estimated_output_tokens: usageCounter,
    input_settled: z.boolean(), output_settled: z.boolean(), reasoning_tokens: usageCounter,
  }).strict()),
}).strict()
const observationHash = z.string().regex(/^[a-f0-9]{64}$/).optional()
// Adding a public transport-evidence field requires its HTTP validator too.
const structuredObservationShape = {
  structured_strategy_source: z.enum(structuredStrategySources).optional(),
  structured_enforcement: z.enum(['unverified', 'none', 'prompt', 'json_schema', 'json_object', 'tool_call']).optional(),
  request_prompt_hash: observationHash, request_body_hash: observationHash,
  response_body_hash: observationHash, response_text_hash: observationHash,
  response_json_valid: z.boolean().optional(),
} satisfies Record<keyof TextStructuredObservation, z.ZodType>
export const scriptActivitySchema = z.object({
  ...structuredObservationShape,
  id: z.string().min(1).max(160),
  task_id: z.string().max(160).optional(), step_id: z.string().max(160).optional(),
  attempt: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(), sequence: z.number().int().min(0).optional(),
  kind: z.enum(['skill', 'tool', 'model', 'context']),
  status: z.enum(['running', 'succeeded', 'failed', 'cancelled']),
  label: z.string().min(1).max(200), summary: z.string().max(3000),
  started_at: z.number().int().min(0), ended_at: z.number().int().min(0).optional(),
  duration_ms: z.number().int().min(0).optional(), round: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
  scope: z.enum(['task', 'step', 'notice']).optional(), parent_id: z.string().max(160).optional(), reused: z.boolean().optional(),
  name: z.string().max(200).optional(), skill_id: z.string().max(160).optional(), revision: z.string().max(160).optional(),
  files: z.array(z.string().max(500)).max(100).optional(),
  input: z.string().max(4000).optional(), output: z.string().max(4000).optional(),
  input_truncated: z.boolean().optional(), output_truncated: z.boolean().optional(),
  attempt_id: z.string().max(160).optional(), request_id: z.string().max(160).optional(),
  model_id: z.string().max(160).optional(), remote_id: z.string().max(300).optional(), endpoint: z.string().max(2048).optional(),
  failure_reason: z.enum(['output_limit','context_overflow','disconnected','refusal','invalid_tool','invalid_response','upstream_error','cancelled']).optional(),
  failure_kind: z.enum(aiFailureKinds).optional(),
  raw_reason: z.string().max(300).optional(), delivery: z.enum(['not_sent','rejected','accepted','output_started','completed','unknown']).optional(),
  output_started: z.boolean().optional(), response_terminated: z.boolean().optional(),
  request_has_tools: z.boolean().optional(), request_tool_count: usageCounter.optional(),
  request_structured_mode: z.enum(['none', 'prompt', 'json_schema', 'json_object', 'tool_call']).optional(),
  response_text_blocks: usageCounter.optional(), response_thinking_blocks: usageCounter.optional(),
  response_tool_use_blocks: usageCounter.optional(), response_other_blocks: usageCounter.optional(),
  response_complete: z.boolean().optional(), response_blocks_closed: z.boolean().optional(), response_protocol_terminal: z.boolean().optional(),
  output_parameter: z.enum(['max_output_tokens','max_completion_tokens','max_tokens']).optional(), framing_reserve_tokens: z.number().int().min(0).optional(),
  request_tool_names: z.array(z.string().min(1).max(120)).max(100).optional(), request_tool_choice: z.string().max(200).optional(),
  response_block_types: z.array(z.string().max(200)).max(100).optional(), finish_reason: z.string().max(300).optional(),
  request_bytes: z.number().int().min(0).optional(), response_chars: z.number().int().min(0).optional(),
  request_elapsed_ms: usageCounter.optional(), received_events: usageCounter.optional(),
  last_event_ms: usageCounter.optional(), event_silence_ms: usageCounter.optional(),
  request_category: z.enum(['full_source', 'targeted', 'local_patch', 'local_reuse']).optional(),
  input_source_chars: usageCounter.optional(), input_index_chars: usageCounter.optional(),
  first_event_ms: z.number().int().min(0).optional(), first_text_ms: z.number().int().min(0).optional(), input_tokens: z.number().int().min(0).optional(),
  output_tokens: z.number().int().min(0).optional(), reasoning_tokens: z.number().int().min(0).optional(),
  output_limit: z.number().int().min(1).optional(), upstream_request_id: z.string().max(160).optional(),
  output_limit_reason: z.enum(['max_output_tokens', 'length']).optional(),
  output_limit_kind: z.enum(['text', 'reasoning', 'tool_arguments']).optional(),
  estimated_input_tokens: z.number().int().min(0).optional(), context_window_tokens: z.number().int().min(1).optional(),
  reserved_output_tokens: z.number().int().min(1).optional(),
  input_limit_tokens: z.number().int().min(1).optional(), output_limit_tokens: z.number().int().min(1).optional(),
  budget_mode: z.enum(['shared', 'separate', 'unknown']).optional(),
  input_count_method: z.enum(['estimate', 'provider', 'estimated_fallback']).optional(),
  capacity_status: z.enum(['validated', 'estimated', 'partial', 'unknown']).optional(),
  reasoning_requested: z.enum(taskReasoningChoices).optional(),
  reasoning_effective: z.enum([...taskReasoningChoices, 'configured', 'upstream']).optional(),
  reasoning_source: z.enum(['task', 'model_default', 'upstream', 'policy']).optional(),
  output_source: z.enum(['auto', 'fixed', 'upstream', 'template', 'reserve']).optional(),
  capability_source: z.enum(['override', 'provider', 'legacy', 'unknown']).optional(),
  cache_read_tokens: z.number().int().min(0).optional(), cache_write_tokens: z.number().int().min(0).optional(),
  cache_miss_tokens: z.number().int().min(0).optional(), request_purpose: z.string().max(60).optional(),
  http_status: z.number().int().min(100).max(599).optional(),
  usage: z.object({
    current: requestUsageSchema, cumulative: requestUsageSchema.optional(),
    limits: z.object({ max_requests: usageCounter.min(1).optional(), max_tokens: usageCounter.min(1).optional(),
      unknown_output_tokens: usageCounter.min(1).optional() }).strict().optional(),
  }).strict().optional(),
  targets: z.array(z.object({ kind: z.enum(['document', 'scene', 'shot', 'visual_profile']), id: z.string().min(1).max(160), title: z.string().max(200) }).strict()).max(100).optional(),
  artifact_preview: workflowEnvelope.extend({ stage: z.enum(['outline', 'characters', 'locations', 'props', 'episode']),
    scope: z.enum(['project', 'episode']).optional(), episode_number: z.number().int().min(0).max(200),
    scene_issues: episodeSceneIssuesSchema }).strict().optional(),
}).strict()
export const scriptExecutionSchema = z.object({
  title: z.string().min(1).max(200), request: z.string().max(8000), started_at: z.number().int().min(0), targets: z.array(z.string().max(200)).max(50).optional(),
  focus_artifact: z.enum(['all', 'character', 'location', 'prop']).optional(), mode: z.enum(['all', 'script', 'director']).optional(),
  document_action: z.object({ operation: z.enum(['review', 'revise']), document_ids: z.array(z.string().min(1).max(160)).min(1).max(8), revision_kind: z.literal('dialogue').optional() }).strict()
    .refine(value => !value.revision_kind || value.operation === 'revise', '对白专项只能用于文档修订').optional(),
  workflow: workflowRequest.optional(),
  outcome: z.object({ kind: z.enum(['reply', 'question', 'draft', 'partial', 'saved', 'discarded', 'review', 'next_step', 'failed', 'cancelled']), summary: z.string().max(3000), draft_id: z.string().max(160).optional(), draft_version: z.string().max(160).optional() }).strict().optional(),
}).strict()
export const scriptActivitiesSchema = z.preprocess(value => Array.isArray(value) ? value.map(normalizeScriptActivityAttempt) : value,
  z.array(scriptActivitySchema).refine(value => new Set(value.map(event => event.id)).size === value.length, '执行记录 ID 不能重复'))

const activityFields = new Set(Object.keys(scriptActivitySchema.shape))

export function activityPreview(value: unknown, field: 'input' | 'output') {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) || ''
  return { [field]: text.slice(0, 4000), [`${field}_truncated`]: text.length > 4000 }
}

export function activityRecorder(onEvent: (event: Record<string, unknown>) => void) {
  const entries: ScriptActivity[] = []
  const revisions = new Map<string, number>()
  const entryRevisions = new WeakMap<ScriptActivity, number>()
  function emit(entry: ScriptActivity) {
    // Provider metrics may grow independently of the persistable activity
    // contract. Only fields accepted on the next request belong in history.
    entry = normalizeScriptActivityAttempt(Object.fromEntries(Object.entries(entry)
      .filter(([key]) => activityFields.has(key))) as ScriptActivity)
    entryRevisions.set(entry, revisions.get(entry.id) || 0)
    const index = entries.findIndex(item => item.id === entry.id)
    if (index < 0) entries.push(entry)
    else entries[index] = entry
    onEvent({ type: 'activity', activity: entry })
    return entry
  }
  return {
    entries,
    start(entry: Omit<ScriptActivity, 'id' | 'status' | 'started_at'>) {
      return emit({ ...entry, id: newId(), status: 'running', started_at: Date.now() })
    },
    /** An automatic strategy change can continue one failed logical step.
     * Actual provider requests retain their independent failure histories. */
    reopen(entry: ScriptActivity, changes: Partial<Pick<ScriptActivity, 'label' | 'summary' | 'parent_id'>> = {}) {
      const current = entries.find(item => item.id === entry.id)
      if (!current || current.kind !== 'context' || current.scope !== 'step' ||
        !['failed', 'cancelled'].includes(current.status) || entryRevisions.get(entry) !== entryRevisions.get(current)) return current || entry
      const { ended_at: _endedAt, duration_ms: _duration, reused: _reused, ...running } = current
      revisions.set(current.id, (revisions.get(current.id) || 0) + 1)
      return emit({ ...running, ...changes, status: 'running' })
    },
    finish(entry: ScriptActivity, status: Exclude<ScriptActivity['status'], 'running'>, changes: Partial<ScriptActivity> = {}) {
      // A request deadline may settle a step before its nested promise rejects.
      const current = entries.find(item => item.id === entry.id)
      if (current && (current.status !== 'running' || entryRevisions.get(entry) !== entryRevisions.get(current))) return current
      const ended_at = Date.now()
      // A recovered logical step retains its original start. Its final
      // aggregation can take 0ms while decisions and edits took much longer.
      const resumedLogicalStep = (revisions.get(entry.id) || 0) > 0 && !changes.reused
      // Replayed checkpoints keep their original measured duration. Imported
      // work has no authoring clock; its replay time must not become one.
      const duration_ms = resumedLogicalStep ? Math.max(0, ended_at - entry.started_at)
        : changes.duration_ms ?? (changes.reused ? undefined : Math.max(0, ended_at - entry.started_at))
      return emit({ ...(current || entry), ...changes, status, ended_at, duration_ms })
    },
    update(entry: ScriptActivity, changes: Partial<ScriptActivity>) {
      const current = entries.find(item => item.id === entry.id)
      if (!current || current.status !== 'running' || entryRevisions.get(entry) !== entryRevisions.get(current)) return current
      return emit({ ...current, ...changes })
    },
    skills(stage: SkillStage, context: ReturnType<typeof skillContext>) {
      if (!context.skills.length) {
        const entry = this.start({ kind: 'context', label: 'Skill 配置', summary: '本轮使用基础创作规则，未加载外部 Skill' })
        this.finish(entry, 'succeeded'); return
      }
      for (const skill of context.skills) {
        const entry = this.start({ kind: 'skill', label: skill.name, name: skill.name, skill_id: skill.id,
          revision: skill.revision, files: skill.files,
          summary: `已加载${skillStageLabels[stage]}${skill.role === 'auxiliary' ? '辅助技能' : '主技能'}规则与参考资料，随本轮请求提供给模型` })
        this.finish(entry, 'succeeded')
      }
    },
  }
}
