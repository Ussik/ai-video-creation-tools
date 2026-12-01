import { z } from 'zod'
import { scriptArtifactLabels, scriptArtifactTypes, type StageArtifactType } from '@video-studio/shared/script/script-stage-content'
import { workflowEnvelope } from './script-workflow.js'
import { isModelAnnotation } from '../generation/model-output-repair.js'

const artifact = workflowEnvelope.shape.artifacts.element
export const pendingStageArtifact = z.object({
  candidate_id: z.string().min(1), artifact_type: z.enum(scriptArtifactTypes), original: z.record(z.string(), z.unknown()),
}).strict()
export type PendingStageArtifact = z.infer<typeof pendingStageArtifact>

export function stageArtifactType(value: unknown): StageArtifactType | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  const chosen = raw.artifact_type ?? raw.type
  return scriptArtifactTypes.find(type => type === chosen)
}

/** Compose a document from scoped data, including responses from older models
 * and checkpoints which repeated fields from the saved document format. */
export function normalizeStageArtifact(value: unknown, allowed: readonly StageArtifactType[], episodeNumber: number): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const consumed = new Set(['artifact_type', 'type', 'title', 'content', 'status', 'episode_number'])
  if ('scenes' in value || Object.keys(value).some(key => !consumed.has(key) && !isModelAnnotation(key))) return value
  const { artifact_type, type, title, content, status, episode_number } = value as Record<string, unknown>
  const target = stageArtifactType(value) ?? (artifact_type === undefined && type === undefined && allowed.length === 1 ? allowed[0] : undefined)
  if (!target || !allowed.includes(target) ||
    artifact_type !== undefined && artifact_type !== target ||
    type !== undefined && type !== target ||
    episode_number !== undefined && episode_number !== episodeNumber ||
    status !== undefined && (typeof status !== 'string' || status.length > 160) ||
    title != null && typeof title !== 'string') return value
  const sourceTitle = artifact.shape.title.safeParse(title)
  return { artifact_type: target, title: sourceTitle.success ? sourceTitle.data : scriptArtifactLabels[target], content }
}
