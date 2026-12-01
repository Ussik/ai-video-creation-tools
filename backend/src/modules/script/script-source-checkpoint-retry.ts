import type { ScriptSourceAnalysis } from '@video-studio/shared/script/script-source-document'
import { sourceCheckpointResponseFact } from '@video-studio/shared/script/script-source-request-recovery'
import { sourceAnalysisRecoveryCheckpoints } from './script-source-checkpoints.js'
import { sourceMapEvidenceRetry, sourceMapScopeRetry } from './script-source-map-scope-recovery.js'
import { scriptSourcePassages } from './script-source-map.js'
import { retryableSourceStoryKeys } from './script-source-story-progress.js'
import { hasSavedSourceAnnotations } from './script-source-normalization.js'

type RetryPlan =
  | { action: 'blocked' }
  | { action: 'resume'; automatic: boolean }
  | { action: 'story_batches'; keys: string[] }
  | { action: 'directory'; index: number; message: string }
  | { action: 'replace_answer'; target: string; checkpoint: NonNullable<ScriptSourceAnalysis['checkpoint_retry_history']>[number] }

export function planSourceCheckpointRetry(state: ScriptSourceAnalysis, content: string): RetryPlan {
  if (state.controlled_recovery || sourceAnalysisRecoveryCheckpoints(state)
    .some(({ checkpoint }) => sourceCheckpointResponseFact(checkpoint).response === 'unknown_response')) {
    return { action: 'blocked' }
  }
  const keys = retryableSourceStoryKeys(state)
  if (keys.length) return { action: 'story_batches', keys }
  const normalizationIndex = state.normalized_source?.findIndex(chunk => !chunk.spans) ?? -1
  const chunk = state.normalized_source?.[normalizationIndex]
  const normalization = chunk?.checkpoint
  if (state.status === 'failed' && normalization &&
    sourceCheckpointResponseFact(normalization).response === 'saved_response') {
    if (!chunk?.annotation_progress && hasSavedSourceAnnotations(normalization)) return { action: 'resume', automatic: true }
    return { action: 'replace_answer', target: `normalize:${normalizationIndex}`, checkpoint: normalization }
  }
  if (chunk?.annotation_progress && state.failure?.recovery === 'retry_pending') return { action: 'resume', automatic: true }
  if (state.phase === 'reading') {
    const evidence = sourceMapEvidenceRetry(state, content)
    if (evidence) return { action: 'directory', index: evidence.index,
      message: '上次目录的证据未通过校验。请按本页实际章节重新生成，事件主证据与人物出场证据必须在各自章节内。详情：' + evidence.message.slice(0, 400) }
    const scope = sourceMapScopeRetry(state, scriptSourcePassages(content))
    if (scope) return { action: 'directory', index: state.completed_chunks, message: scope.message }
  }
  const rejectedResponse = state.status === 'failed' && !state.story_work && !state.story &&
    (state.failure?.recovery === 'replace_response' || ['invalid_json', 'invalid_schema'].includes(state.failure?.kind || ''))
  if (rejectedResponse) {
    const page = state.phase === 'reading' ? state.work?.[state.completed_chunks] : undefined
    const checkpoint = page ? page.output_checkpoint : state.story_candidate?.output_checkpoint
    if (checkpoint && sourceCheckpointResponseFact(checkpoint).response === 'saved_response' &&
      !page?.result && !page?.output_checkpoint?.pages && !page?.output_checkpoint?.seed && !state.story_candidate?.result) {
      return { action: 'replace_answer', target: page ? `directory:${state.completed_chunks}` : 'whole-story', checkpoint }
    }
  }
  return { action: 'resume', automatic: state.failure?.recovery === 'retry_request' || state.failure?.recovery === 'retry_pending' }
}

export function canAutomaticallyRetrySource(plan: RetryPlan, attempts: number): boolean {
  if (attempts >= 5 || plan.action === 'blocked') return false
  return plan.action !== 'resume' || plan.automatic
}
