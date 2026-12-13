/** Stable business-operation correlation vocabulary.
 *
 * These values are deliberately code-owned so neither a request body nor an
 * upstream error can turn arbitrary text into exported metadata. The store and
 * the trace exporter share this module; it never imports SQLite or providers.
 */
export const operationDomains = ['source', 'director', 'storyboard', 'canvas', 'other'] as const
export type OperationDomain = typeof operationDomains[number]

export const operationRoundKinds = ['business', 'subtask', 'recovery'] as const
export type OperationRoundKind = typeof operationRoundKinds[number]

export const operationTraceStates = ['present', 'absent', 'unsampled', 'disabled', 'unknown'] as const
export const operationTraceReasons = ['disabled', 'missing_credentials', 'invalid_endpoint', 'invalid_configuration', 'not_sampled', 'queue_saturated', 'unknown'] as const
export type OperationTraceState = typeof operationTraceStates[number]

export const operationTerminalStates = ['running', 'succeeded', 'failed', 'cancelled', 'interrupted', 'partial', 'unknown'] as const
export type OperationTerminalState = typeof operationTerminalStates[number]

export const operationTerminations = ['completed', 'cancelled', 'failed', 'partial', 'unknown'] as const
export type OperationTermination = typeof operationTerminations[number]

export const operationConfirmationStates = ['confirmed', 'not_requested', 'failed', 'unknown'] as const
export type OperationConfirmationState = typeof operationConfirmationStates[number]

export const operationPersistenceStates = ['saved', 'failed', 'not_requested', 'unknown'] as const
export type OperationPersistenceState = typeof operationPersistenceStates[number]

export const operationQuotaSources = ['model', 'project', 'task', 'workflow', 'ledger', 'none', 'unknown'] as const
export type OperationQuotaSource = typeof operationQuotaSources[number]

export const operationEnvironments = ['development', 'test', 'production', 'staging', 'unknown'] as const
export type OperationEnvironment = typeof operationEnvironments[number]

/** Only fixed, non-content diagnostics may be attached to a correlation. */
export type OperationCorrelationMetadata = Readonly<{
  operation_id?: string
  parent_operation_id?: string
  business_task_id?: string
  model_task_id?: string
  domain?: OperationDomain
  round_kind?: OperationRoundKind
  round_index?: number
  environment?: OperationEnvironment
  build_version?: string
  package_version?: string
  contract_version?: string
  validation_version?: string
  source_fingerprint?: string
  input_fingerprint?: string
  stage?: string
  quota_source?: OperationQuotaSource
  trace_name?: string
  trace_state?: OperationTraceState
  trace_reason?: string
  trace_id?: string
  root_span_id?: string
  terminal_state?: OperationTerminalState
  termination?: OperationTermination
  confirmation_state?: OperationConfirmationState
  persistence_state?: OperationPersistenceState
  business_success?: boolean
  result_count?: number
  reuse_count?: number
  model_dispatch_count?: number
  model_settlement_count?: number
  model_success_count?: number
  metrics_only_count?: number
  unknown_facts?: readonly string[]
}>

const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/
const version = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/
const code = /^[a-z0-9][a-z0-9_]{0,79}$/
const stageName = /^[a-z0-9][a-z0-9_.:-]{0,79}$/

export const safeOperationId = (value: unknown): string | undefined =>
  typeof value === 'string' && identifier.test(value) ? value : undefined

export const safeOperationVersion = (value: unknown): string | undefined =>
  typeof value === 'string' && version.test(value) ? value : undefined

export const safeFingerprint = (value: unknown): string | undefined =>
  typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : undefined

export const safeOperationStage = (value: unknown): string | undefined =>
  typeof value === 'string' && stageName.test(value) ? value : undefined

export const safeOperationCode = (value: unknown): string | undefined =>
  typeof value === 'string' && code.test(value) ? value : undefined

export const safeOperationCount = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : undefined

export function safeOperationFacts(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.map(safeOperationCode).filter((item): item is string => !!item))].slice(0, 32)
}

export function operationEnvironment(value: string | undefined = process.env.VIDEO_STUDIO_ENVIRONMENT || process.env.NODE_ENV): OperationEnvironment {
  return operationEnvironments.includes(value as OperationEnvironment) ? value as OperationEnvironment : 'unknown'
}

/** Build only the fixed correlation projection that may cross the trace
 * boundary. Raw ids are replaced by the exporter with salted references. */
export function correlationMetadata(value: Partial<OperationCorrelationMetadata> | undefined): OperationCorrelationMetadata {
  if (!value) return {}
  const result: Record<string, unknown> = {}
  const operationId = safeOperationId(value.operation_id)
  const parentId = safeOperationId(value.parent_operation_id)
  const businessTaskId = safeOperationId(value.business_task_id)
  const modelTaskId = safeOperationId(value.model_task_id)
  if (operationId) result.operation_id = operationId
  if (parentId) result.parent_operation_id = parentId
  if (businessTaskId) result.business_task_id = businessTaskId
  if (modelTaskId) result.model_task_id = modelTaskId
  if (operationDomains.includes(value.domain as OperationDomain)) result.domain = value.domain
  if (operationRoundKinds.includes(value.round_kind as OperationRoundKind)) result.round_kind = value.round_kind
  const roundIndex = safeOperationCount(value.round_index)
  if (roundIndex !== undefined) result.round_index = roundIndex
  if (operationEnvironments.includes(value.environment as OperationEnvironment)) result.environment = value.environment
  const buildVersion = safeOperationVersion(value.build_version)
  const packageVersion = safeOperationVersion(value.package_version)
  const contractVersion = safeOperationVersion(value.contract_version)
  const validationVersion = safeOperationVersion(value.validation_version)
  const sourceFingerprint = safeFingerprint(value.source_fingerprint)
  const inputFingerprint = safeFingerprint(value.input_fingerprint)
  if (buildVersion) result.build_version = buildVersion
  if (packageVersion) result.package_version = packageVersion
  if (contractVersion) result.contract_version = contractVersion
  if (validationVersion) result.validation_version = validationVersion
  if (sourceFingerprint) result.source_fingerprint = sourceFingerprint
  if (inputFingerprint) result.input_fingerprint = inputFingerprint
  const stage = safeOperationStage(value.stage)
  if (stage) result.stage = stage
  if (operationQuotaSources.includes(value.quota_source as OperationQuotaSource)) result.quota_source = value.quota_source
  if (value.trace_name === 'ai_operation') result.trace_name = value.trace_name
  if (operationTraceStates.includes(value.trace_state as OperationTraceState)) result.trace_state = value.trace_state
  if (operationTraceReasons.includes(value.trace_reason as typeof operationTraceReasons[number])) result.trace_reason = value.trace_reason
  const traceId = safeOperationId(value.trace_id), rootSpanId = safeOperationId(value.root_span_id)
  if (traceId) result.trace_id = traceId
  if (rootSpanId) result.root_span_id = rootSpanId
  if (operationTerminalStates.includes(value.terminal_state as OperationTerminalState)) result.terminal_state = value.terminal_state
  if (operationTerminations.includes(value.termination as OperationTermination)) result.termination = value.termination
  if (operationConfirmationStates.includes(value.confirmation_state as OperationConfirmationState)) result.confirmation_state = value.confirmation_state
  if (operationPersistenceStates.includes(value.persistence_state as OperationPersistenceState)) result.persistence_state = value.persistence_state
  if (typeof value.business_success === 'boolean') result.business_success = value.business_success
  for (const key of ['result_count', 'reuse_count', 'model_dispatch_count', 'model_settlement_count', 'model_success_count', 'metrics_only_count'] as const) {
    const count = safeOperationCount(value[key])
    if (count !== undefined) result[key] = count
  }
  const facts = safeOperationFacts(value.unknown_facts)
  if (facts.length) result.unknown_facts = facts
  return result as OperationCorrelationMetadata
}

/** One code-owned mapping is shared by the store and the reconciliation view;
 * stages may still project different business meanings from these facts. */
export const operationDeliveries = new Set(['not_sent', 'rejected', 'accepted', 'output_started', 'completed', 'unknown'])
export const operationFailureCodes = new Set(['output_limit', 'context_overflow', 'disconnected', 'refusal', 'invalid_tool',
  'invalid_response', 'upstream_error', 'cancelled', 'network', 'rate_limit', 'timeout', 'http_error', 'unknown'])
export const operationTerminalMap: Record<Exclude<OperationTerminalState, 'running'>, OperationTermination> = {
  succeeded: 'completed', failed: 'failed', cancelled: 'cancelled', interrupted: 'unknown', partial: 'partial', unknown: 'unknown',
}
export function mergeOperationFacts(...values: Array<readonly string[] | string | undefined>): string[] {
  return safeOperationFacts(values.flatMap(value => typeof value === 'string' ? (() => {
    try { return JSON.parse(value) as unknown } catch { return [] }
  })() : value))
}
