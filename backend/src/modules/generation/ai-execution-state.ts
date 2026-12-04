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
  outputStarted?: boolean
  partialText?: string
}

/** Visible model text, including a delivery state that already means output began. */
export function modelCallProducedText(issue: { delivery?: string; outputStarted?: boolean; partialText?: string }): boolean {
  return issue.outputStarted === true || !!issue.partialText || issue.delivery === 'output_started'
}

export function classifyAiFailure(issue: unknown): AiFailureClassification {
  const value = (issue && typeof issue === 'object' ? issue : {}) as AiFailureInput
  const code = String(value.code || value.upstreamCode || '')
  const delivery = value.delivery || 'rejected'
  const producedText = modelCallProducedText(value)
  // A provider fact that the attempt ended before any text is not an unknown purchase.
  const preTextTerminal = value.responseTerminated === true && !producedText && value.delivery !== 'completed'
  const withheld = (kind: AiFailureClassification['kind'], state: AiFailureClassification['state']): AiFailureClassification =>
    ({ kind, state, delivery, retryable: false, ...(code ? { code } : {}) })
  if (code === 'structured_initial_delivery_pending' || !preTextTerminal && (value.delivery === 'unknown' || delivery === 'accepted' || delivery === 'output_started')) {
    return withheld('unknown_result', 'unknown')
  }
  if (value.statusCode === 409 && /version|identity|stale|source/i.test(code)) return withheld('version_conflict', 'terminated')
  if (/cancel/i.test(code) || value.failureReason === 'cancelled') return withheld('cancelled', 'terminated')
  if (/output_limit|length|max_tokens/i.test(code)) return withheld('output_limit', 'structural_failed')
  if (/json|syntax/i.test(code)) return withheld('invalid_json', 'structural_failed')
  if (/schema|contract|field/i.test(code)) return withheld('invalid_schema', 'structural_failed')
  if (/business|continuity|source|scene|shot|citation|evidence/i.test(code) || value.statusCode === 422 && value.retryable === false) return withheld('business', 'business_failed')
  if (value.retryable === true || /transport|network|stream|upstream|disconnect|timeout/i.test(code)) return { kind: 'transport', state: 'receiving', delivery, retryable: true, ...(code ? { code } : {}) }
  if (/auth|configuration|model/i.test(code) || value.statusCode === 401 || value.statusCode === 403) return withheld('configuration', 'terminated')
  // A provider that never produced text can be bought again. Unknown delivery and structural failures cannot.
  if (value.delivery === 'not_sent' || value.delivery === 'rejected' || preTextTerminal) {
    return { kind: 'transport', state: 'receiving', delivery: value.delivery || delivery, retryable: true, ...(code ? { code } : {}) }
  }
  return withheld('unknown', 'terminated')
}
