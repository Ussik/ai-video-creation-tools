import type { AiFailureClassification } from './ai-execution-state.js'

export type AiRecoveryAction = 'retry_transport' | 'repair_structure' | 'review_business' | 'query_original' | 'needs_user' | 'stop'
export type AiRecoveryPolicy = { action: AiRecoveryAction; max_attempts: number; reason: string }

export function aiRecoveryPolicy(failure: AiFailureClassification): AiRecoveryPolicy {
  if (failure.kind === 'unknown_result') return { action: 'query_original', max_attempts: 0, reason: '请求结果未确认，只能查询原请求' }
  if (failure.kind === 'transport' && failure.retryable) return { action: 'retry_transport', max_attempts: 1, reason: '请求未形成可用结果，可进行一次受控传输重试' }
  if (failure.kind === 'invalid_json' || failure.kind === 'invalid_schema' || failure.kind === 'output_limit') return { action: 'repair_structure', max_attempts: 1, reason: '结果未通过结构校验，可进行一次格式或续写处理' }
  if (failure.kind === 'business') return { action: 'review_business', max_attempts: 0, reason: '业务内容错误不能用网络重试解决' }
  if (failure.kind === 'version_conflict' || failure.kind === 'cancelled' || failure.kind === 'configuration') return { action: 'needs_user', max_attempts: 0, reason: '需要更新输入、配置或由用户重新授权' }
  return { action: 'stop', max_attempts: 0, reason: '无法确认安全恢复方式' }
}
