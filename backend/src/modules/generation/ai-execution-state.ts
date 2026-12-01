import type { TextDeliveryState } from '../../infrastructure/providers/text-errors.js'

export const aiExecutionStates = ['preparing', 'queued', 'dispatched', 'receiving', 'unknown', 'structural_failed', 'business_failed', 'quality_pending', 'completed', 'terminated'] as const
export type AiExecutionState = typeof aiExecutionStates[number]

export const aiFailureKinds = ['transport', 'unknown_result', 'output_limit', 'invalid_json', 'invalid_schema', 'business', 'quality', 'version_conflict', 'cancelled', 'configuration', 'unknown'] as const
export type AiFailureKind = typeof aiFailureKinds[number]

export type AiFailureClassification = {
  kind: AiFailureKind
  state: AiExecutionState
  delivery: TextDeliveryState
  retryable: boolean
  code?: string
}

export type AiFailureInput = {
  code?: string
  upstreamCode?: string
  statusCode?: number
  retryable?: boolean
  delivery?: TextDeliveryState
  failureReason?: string
  responseTerminated?: boolean
}

export function classifyAiFailure(issue: unknown): AiFailureClassification {
  const value = (issue && typeof issue === 'object' ? issue : {}) as AiFailureInput
  const code = String(value.code || value.upstreamCode || '')
  const delivery = value.delivery || 'rejected'
  if (code === 'structured_initial_delivery_pending' || value.delivery === 'unknown' || delivery === 'accepted' || delivery === 'output_started') {
    return { kind: 'unknown_result', state: 'unknown', delivery, retryable: false, ...(code ? { code } : {}) }
  }
  if (value.statusCode === 409 && /version|identity|stale|source/i.test(code)) return { kind: 'version_conflict', state: 'terminated', delivery, retryable: false, ...(code ? { code } : {}) }
  if (/cancel/i.test(code) || value.failureReason === 'cancelled') return { kind: 'cancelled', state: 'terminated', delivery, retryable: false, ...(code ? { code } : {}) }
  if (/output_limit|length|max_tokens/i.test(code)) return { kind: 'output_limit', state: 'structural_failed', delivery, retryable: false, ...(code ? { code } : {}) }
  if (/json|syntax/i.test(code)) return { kind: 'invalid_json', state: 'structural_failed', delivery, retryable: false, ...(code ? { code } : {}) }
  if (/schema|contract|field/i.test(code)) return { kind: 'invalid_schema', state: 'structural_failed', delivery, retryable: false, ...(code ? { code } : {}) }
  if (/business|continuity|source|scene|shot|citation|evidence/i.test(code) || value.statusCode === 422 && value.retryable === false) return { kind: 'business', state: 'business_failed', delivery, retryable: false, ...(code ? { code } : {}) }
  if (value.retryable === true || /transport|network|stream|upstream|disconnect|timeout/i.test(code)) return { kind: 'transport', state: 'receiving', delivery, retryable: true, ...(code ? { code } : {}) }
  if (/auth|configuration|model/i.test(code) || value.statusCode === 401 || value.statusCode === 403) return { kind: 'configuration', state: 'terminated', delivery, retryable: false, ...(code ? { code } : {}) }
  return { kind: 'unknown', state: 'terminated', delivery, retryable: false, ...(code ? { code } : {}) }
}
