export type RecoveryStrategy = 'auto_retry' | 'manual' | 'skip'

export interface RecoveryDecision {
  strategy: RecoveryStrategy
  reason: string
  safeToRetry: boolean
}

export interface RecoveryRequest {
  dispatched_at?: number | null
  expected_completion_ms?: number | null
  state: string
}

/** Decide whether an unknown source request is still plausibly active. */
export function decideRecoveryStrategy(request: RecoveryRequest): RecoveryDecision {
  const dispatchedAt = request.dispatched_at
  if (!Number.isFinite(dispatchedAt) || !dispatchedAt) {
    return { strategy: 'manual', reason: '请求缺少时间信息，建议人工确认', safeToRetry: false }
  }

  const ageMs = Date.now() - dispatchedAt
  const expectedMs = request.expected_completion_ms
  // The persisted estimate is the active window. A request past that estimate
  // has already exceeded the provider-specific completion expectation.
  const maxActiveMs = Number.isFinite(expectedMs) && expectedMs && expectedMs > 0 ? expectedMs : 20 * 60_000
  if (ageMs > maxActiveMs) {
    return { strategy: 'auto_retry', reason: `请求已超时 ${Math.floor(ageMs / 60_000)} 分钟（预期 ${Math.floor(maxActiveMs / 60_000)} 分钟）`, safeToRetry: true }
  }
  if (ageMs < 60_000) {
    return { strategy: 'skip', reason: `请求刚发出 ${Math.max(0, Math.floor(ageMs / 1000))} 秒，等待完成`, safeToRetry: false }
  }
  return { strategy: 'manual', reason: `请求已运行 ${Math.floor(ageMs / 60_000)} 分钟，建议人工确认`, safeToRetry: false }
}

/** Keep estimates in one place so each persisted dispatch uses the same policy. */
export function estimateCompletionTime(taskType: string): number {
  if (taskType === 'directory_page' || taskType === 'script_source_map' || taskType === 'script_source_map_page') return 60_000
  if (taskType === 'story_synthesis' || taskType === 'script_source_story' || taskType.startsWith('script_source_story_')) return 90_000
  if (taskType === 'quality_repair' || taskType === 'script_source_quality_repair' || taskType === 'script_source_quality_repair_batch') return 120_000
  return 60_000
}

export function smartRecoveryEnabled(): boolean {
  return process.env.FEATURE_SMART_RECOVERY !== 'false'
}
