import { createHash } from 'node:crypto'
import { z } from 'zod'
import { scriptArtifactLabels, scriptArtifactTypes, type StageArtifactType } from '@video-studio/shared/script/script-stage-content'
import { workflowEnvelope, workflowScene, type WorkflowStage } from './script-workflow.js'
import { isModelAnnotation } from '../generation/model-output-repair.js'

const artifact = workflowEnvelope.shape.artifacts.element
export const stageSemanticBlock = z.object({
  id: z.string().trim().min(1).max(160).describe('稳定、唯一的语义单元标识，如 episode:12、character:林舟；不要复用已完成单元的标识'),
  title: artifact.shape.title.describe('当前目标整份文档的标题，所有block保持一致；人物、地点、道具或场次的小节标题写入content，不用作此字段'),
  content: z.string().max(100000).describe('一个完整章节、条目、集或场的正文；不得写半句、截断剧情或重复已完成正文'),
  scenes: z.array(workflowScene.strict()).max(100).describe('分集正文单元对应的完整场次；其他文档必须为空数组'),
}).strict()
export type StageSemanticBlock = z.infer<typeof stageSemanticBlock>
type Mode = 'document' | 'scenes'
type BlockScope = { stage: WorkflowStage; mode: Mode; target: StageArtifactType; episode_number: number; title?: string }
const artifactTypes = new Set<string>(scriptArtifactTypes)
function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Only this exact project-document shape carries no creative data. Empty
 * prose fields, identifiers and all episode data remain units. */
export function emptyStageBlockStructure(value: unknown, stage: WorkflowStage, mode: Mode): boolean {
  return stage !== 'episode' && mode === 'document' && record(value) &&
    Object.keys(value).length === 1 && Object.hasOwn(value, 'scenes') && Array.isArray(value.scenes) && value.scenes.length === 0
}

/** Project the model response onto the block owned by the current task.
 * The original response is kept by the caller. Scope conflicts fail validation. */
export function stageBlockScopeConflict(value: unknown, scope: BlockScope) {
  if (!record(value)) return
  const { artifact_type, type, stage, episode_number } = value
  // The continuation request already selects exactly one document. A stray
  // unknown label cannot route it, but a different known document is evidence
  // of a conflicting result. The stage and episode remain strict.
  if (artifact_type !== undefined && (typeof artifact_type !== 'string' ||
      artifactTypes.has(artifact_type) && artifact_type !== scope.target)) return 'artifact_type'
  if (type !== undefined && type !== scope.target && !(type === 'document' && scope.mode === 'document')) return 'type'
  if (stage !== undefined && stage !== scope.stage) return 'stage'
  if (episode_number !== undefined && episode_number !== scope.episode_number) return 'episode_number'
}

export function normalizeStageBlock(value: unknown, scope: BlockScope): unknown {
  if (!record(value)) return value
  const { id, title, content, scenes, status } = value
  if (stageBlockScopeConflict(value, scope) ||
      status !== undefined && (typeof status !== 'string' || status.length > 160)) return value
  if (id != null && typeof id !== 'string' || title != null && typeof title !== 'string') return value
  const consumed = new Set(['id', 'title', 'content', 'scenes', 'artifact_type', 'type', 'stage', 'episode_number', 'status'])
  if (Object.keys(value).some(key => !consumed.has(key) && !isModelAnnotation(key))) return value
  // A missing display identifier can be derived from this unit's data. Keep
  // usable historical IDs for conflict checks and for existing continuations.
  const sourceId = stageSemanticBlock.shape.id.safeParse(id)
  const sourceTitle = stageSemanticBlock.shape.title.safeParse(title)
  const sceneBodies = scope.stage !== 'episode' && scenes == null ? [] : scenes
  return {
    id: sourceId.success ? sourceId.data : 'local:' + createHash('sha256').update(JSON.stringify([content, sceneBodies])).digest('hex'),
    title: scope.title || (sourceTitle.success ? sourceTitle.data : scriptArtifactLabels[scope.target]),
    content,
    scenes: sceneBodies,
  }
}
