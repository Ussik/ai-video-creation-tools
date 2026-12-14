import { independentOutputFailure } from '../generation/automatic-output-recovery.js'
import { isStructuredOutputError } from '../generation/model-output.js'
import type { ScriptSourceAnalysis, ScriptSourcePartOutputCheckpoint } from '@video-studio/shared/script/script-source-document'
import { sourceCheckpointLeaf, sourceCheckpointResponseFact } from '@video-studio/shared/script/script-source-request-recovery'
import { hasSourceStoryCorrectionContinuation, isUnstartedSourceStoryTask } from './script-source-ordinary-dispatch.js'
import { sourceStoryRetainedBody, usableSourceStoryBody } from '@video-studio/shared/script/script-source-request-recovery'
import { maxModelStepAttempts } from '@video-studio/shared/script/script-stream-policy'
import { createHash } from 'node:crypto'
export const sourceStoryReplayVersion = 5
const characterCoverageMissing = 'source_character_coverage_missing'
const labels: Record<string, string> = { overview: '全剧概览与结局', characters: '人物与身份', characters_merge: '人物归并',
  timeline: '事件与因果', threads: '伏笔与回收', uncertainties: '不确定事项', fact_verify: '原文核对', fact_supplement: '缺失事件补录' }

type StoryTask = NonNullable<ScriptSourceAnalysis['story_work']>['tasks'][number]
export const sourceStoryPageResponsePrefix = 'source-story-page-response:'
export function sourceStoryTaskCheckpoints(task: StoryTask) {
  const pages = Object.entries(task.output_checkpoint?.steps || {})
    .flatMap(([key, entry]) => key.startsWith(sourceStoryPageResponsePrefix)
      ? [{ checkpoint: sourceCheckpointLeaf(entry.value as ScriptSourcePartOutputCheckpoint), binding: entry.input_hash }] : [])
  const windows = [...Object.values(task.list_progress?.windows || {}), ...Object.values(task.overview_progress?.windows || {})]
    .map(checkpoint => ({ checkpoint: sourceCheckpointLeaf(checkpoint), binding: undefined }))
  return [{ checkpoint: sourceCheckpointLeaf(task.output_candidate?.checkpoint), binding: task.output_candidate?.context_hash }, ...pages, ...windows]
}

export function sourceStoryTaskResponseFact(task: StoryTask) {
  const responses = sourceStoryTaskCheckpoints(task).map(({ checkpoint }) => sourceCheckpointResponseFact(checkpoint))
  const initial_unknown = responses.some(fact => fact.initial_unknown)
  const correction_unknown = responses.some(fact => fact.correction_unknown)
  const retained = task.result === undefined && (responses.some(fact => fact.truncated) ||
    !!task.overview_progress || !!task.list_progress?.replies?.length)
  const saved = retained || responses.some(fact => fact.saved)
  // Progress alone is not proof of an output limit: a crash or a rejected
  // business response can leave the same structures behind. Only the exact
  // persisted output-limit checkpoint may become "truncated".
  const truncated = task.result === undefined && responses.some(fact => fact.truncated) &&
    !initial_unknown && !correction_unknown
  return { saved, initial_unknown, correction_unknown,
    response: initial_unknown || correction_unknown ? 'unknown_response' as const : saved ? 'saved_response' as const : 'not_started' as const,
    ...(truncated ? { truncated: true as const } : {}) }
}

export function rejectedSourceStoryResponse(task: StoryTask, issue: unknown): { rejected_response?: true } {
  const response = sourceCheckpointResponseFact(task.output_candidate?.checkpoint).response
  return response === 'saved_response' && isStructuredOutputError(issue) && independentOutputFailure(issue)
    ? { rejected_response: true } : {}
}

export function sourceEvidenceSelectionRetry(state: ScriptSourceAnalysis, task: StoryTask) {
  if (!/^(threads|uncertainties):/.test(task.key) || task.evidence_expansion || !task.failure ||
    !(task.failure.code === 'source_evidence_selection_invalid' || task.failure.code === 'model_business_validation' &&
      task.failure.message.includes('扩读范围无效或一次扩读已用尽'))) return
  const cp = sourceCheckpointLeaf(task.output_candidate?.checkpoint)
  if (!cp?.raw || cp.correction || cp.correction_started ||
    sourceCheckpointResponseFact(cp).response === 'unknown_response') return
  try {
    const parsed = JSON.parse(cp.raw)
    const value = parsed?.result ?? parsed
    if (!Array.isArray(value?.needs_section_ids) || !value.needs_section_ids.length || value.needs_section_ids.length > 1000 ||
      !value.needs_section_ids.every(Number.isSafeInteger) || typeof value.reason !== 'string' || !value.reason.trim()) return
    const ids = [...new Set<number>(value.needs_section_ids)]
    const invalid_ids = ids.filter(id => !state.sections[id])
    if (invalid_ids.length || task.failure.code === 'source_evidence_selection_invalid') {
      const retained = [...new Set([...(task.evidence_selection_retry?.ids || []), ...ids])]
      return { ids: retained.filter(id => state.sections[id]), invalid_ids, reason: value.reason.slice(0, 600) }
    }
  } catch { /* A malformed answer follows ordinary format recovery. */ }
}

/** Public metadata only: never publish complete answers, prompts or hashes. */
export function sourceStoryProgress(state: ScriptSourceAnalysis): ScriptSourceAnalysis['story_progress'] {
  if (state.story || !state.story_work?.tasks.length) return
  const tasks = state.story_work.tasks
  return { completed: tasks.filter(task => task.result !== undefined).length, total: tasks.length, protected_keys: tasks.filter(task => sourceStoryTaskResponseFact(task).correction_unknown).map(task => task.key),
    pending: tasks.filter(task => task.result === undefined).map(task => {
      const cp = sourceCheckpointLeaf(task.output_candidate?.checkpoint)
      const fact = sourceStoryTaskResponseFact(task)
      const status = fact.response === 'unknown_response' ? 'unknown_response' : fact.truncated ? 'truncated'
        : cp?.correction ? 'correction_exhausted' : fact.saved ? 'saved_response' : 'pending'
      const batch = /^\w+:(\d+)$/.exec(task.key)
      const dependencyBlocked = (state.story_work?.plan_version ?? 1) < 3 && /^characters:[1-9]\d*$/.test(task.key) && !task.failure && !task.output_candidate &&
        tasks.some(parent => ['overview', 'characters:0'].includes(parent.key) && parent.result === undefined)
      const dependencyMessage = task.execution?.status === 'blocked' ? task.execution.message : dependencyBlocked
        ? '前置人物发现尚未完成，本批尚未派发；前置结果可用后继续处理' : undefined
      const pendingConfirmation = task.result === undefined && task.key.startsWith('characters_merge:') &&
        task.execution?.status !== 'running' && !sourceGapAuthorizationActive(state, task) &&
        fact.response !== 'unknown_response' && (task.execution?.status === 'blocked' ||
          !!state.story_work?.merge_confirmation_required || !!state.story_run_scope) ? sourceGapConfirmation(state, task) : undefined
      return { key: task.key, label: labels[task.key.split(':')[0]!] || '全剧整合', status,
        ...(fact.truncated ? { truncation: truncationDetail(state, task) } : {}),
        ...(pendingConfirmation ? { confirmation: pendingConfirmation } : {}),
        ...(batch ? { scope_label: `批次 ${Number(batch[1]) + 1}` } : {}),
        ...(task.execution?.status === 'running' ? { execution: 'running' as const }
          : task.execution?.status === 'failed' || task.failure ? { execution: 'failed' as const }
            : dependencyMessage ? { execution: 'blocked' as const } : {}),
        ...(sourceEvidenceSelectionRetry(state, task) ? { failure_code: 'source_evidence_selection_invalid' }
          : task.failure?.code ? { failure_code: task.failure.code } : {}),
        ...(task.failure ? { message: task.failure.message } : dependencyMessage ? { message: dependencyMessage } : {}) }
    }) }
}

export function retryableSourceStoryKeys(state: ScriptSourceAnalysis): string[] {
  if (!state.automatic_recovery || !['failed', 'paused'].includes(state.status) || state.controlled_recovery) return []
  const pending = sourceStoryProgress(state)?.pending || []
  if (pending.some(item => item.status === 'unknown_response')) return []
  const rejected = new Set(state.story_work?.tasks.filter(task => task.failure?.rejected_response).map(task => task.key))
  // Dynamic merge is its own paid work unit: only a fresh explicit gap
  // confirmation may dispatch it, never an ordinary or automatic retry.
  return pending.filter(item => !item.key.startsWith('characters_merge:') && item.execution === 'failed' && item.status !== 'truncated' &&
    (item.status === 'correction_exhausted' || isCharacterCoverageRetry(item) ||
      item.status === 'saved_response' && rejected.has(item.key) ||
      ['source_auto_recovery_exhausted', 'structured_correction_exhausted', 'model_json_syntax',
        'model_field_contract', 'source_evidence_selection_invalid', 'source_evidence_out_of_range', 'source_story_output_limit'].includes(item.failure_code || '')))
    .map(item => item.key)
}

function isCharacterCoverageRetry(item: NonNullable<ScriptSourceAnalysis['story_progress']>['pending'][number]) {
  return item.failure_code === characterCoverageMissing && item.status === 'saved_response'
}

function retainedBodies(task: StoryTask) {
  return [task.output_candidate?.checkpoint, ...Object.values(task.list_progress?.windows || {}),
    ...Object.values(task.overview_progress?.windows || {})].flatMap(cp => cp?.truncation?.body ? [cp.truncation.body] : [])
}

/** Only closed, already validated values may leave the private checkpoint. */
function truncationRetainedItems(task: StoryTask) {
  const preview = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim().slice(0, 6000) : ''
  const items: Array<{ label: string; preview: string }> = []
  const overview = task.key === 'overview' ? task.overview_progress?.retained : undefined
  if (overview?.summary) items.push({ label: '全剧摘要', preview: preview(overview.summary) })
  if (overview?.ending) items.push({ label: '结局', preview: preview(overview.ending.summary) })
  if (overview?.covered_section_ids) items.push({ label: '覆盖章节',
    preview: `第 ${overview.covered_section_ids.map(id => id + 1).join('、')} 节` })
  for (const [index, item] of [...(overview?.settings || []), ...(task.overview_progress?.settings_prefix || [])].entries())
    if (preview(item.description)) items.push({ label: `背景设定 ${index + 1}`, preview: preview(item.description) })
  for (const [index, item] of (task.list_progress?.items || []).entries()) {
    const value = item && typeof item === 'object' ? item as Record<string, unknown> : undefined
    const text = preview(value?.summary || value?.description || value?.setup)
    if (text) items.push({ label: `已验条目 ${index + 1}`, preview: text })
  }
  const capped: Array<{ label: string; preview: string }> = []
  let chars = 0
  for (const item of items.slice(0, 12)) {
    const remaining = 8000 - chars
    if (remaining <= 0) break
    capped.push({ ...item, preview: item.preview.slice(0, remaining) })
    chars += Math.min(item.preview.length, remaining)
  }
  return capped
}

/** The exact target and input evidence a confirmation round covers. */
function gapEvidence(state: ScriptSourceAnalysis, task: StoryTask, round: number) {
  return {
    analysis_id: state.id, task_key: task.key, next_round: round,
    checkpoints: sourceStoryTaskCheckpoints(task).map(item => [item.checkpoint?.input_hash, item.checkpoint?.output_limit === true,
      item.checkpoint?.truncation?.reason, item.checkpoint?.truncation?.body, item.checkpoint?.raw?.length,
      item.checkpoint?.initial_started?.intent_id]),
    retained: task.overview_progress?.retained || null,
    settings_prefix: task.overview_progress?.settings_prefix || null,
    list_items: task.list_progress?.items || null, cursor: task.list_progress?.cursor ?? null,
    retries: (task.retry_history || []).map(item => [item.code, item.message, item.candidate?.input_hash]),
  }
}
export function sourceGapTaskBinding(state: ScriptSourceAnalysis, task: StoryTask, round: number) {
  return createHash('sha256').update(JSON.stringify(gapEvidence(state, task, round))).digest('hex')
}
/** A gap authorization is valid only for its own round, target and input,
 * and only until that work unit settles or its delivery becomes unknown. */
export function sourceGapAuthorizationActive(state: ScriptSourceAnalysis, task: StoryTask) {
  const authorization = task.gap_authorization
  if (!authorization || authorization.round !== state.automatic_recovery_round) return false
  // Legacy snapshots predate the exact binding. They keep their old
  // round-only meaning, but start() never carries them into a new run.
  if (!authorization.task_key || !authorization.input_hash) return true
  if (authorization.task_key !== task.key) return false
  if (task.key.startsWith('characters_merge:')) {
    if (task.result !== undefined || task.failure || task.execution?.status === 'failed') return false
    if (sourceStoryTaskResponseFact(task).response === 'unknown_response') return false
  }
  return authorization.input_hash === sourceGapTaskBinding(state, task, authorization.round)
}
/** A confirmation only authorizes the exact blocked state the author saw. */
export function sourceGapConfirmation(state: ScriptSourceAnalysis, task: StoryTask) {
  const nextRound = (state.automatic_recovery_round || 1) + 1
  return { token: sourceGapTaskBinding(state, task, nextRound), round: nextRound,
    attempted: !!task.overview_progress?.new_attempt || !!task.list_progress?.new_attempt,
    // One merge work unit may use the shared step cap across its allowed
    // corrections. Only a real step budget produces a remaining count; an
    // unbounded confirmed round must not claim "0 remaining".
    expected_requests: { min: 1, max: maxModelStepAttempts },
    ...(state.execution_scope === 'restricted-step' || !state.execution_scope && state.analysis_mode !== 'extract'
      ? { remaining_requests: 0 } : {}) }
}

/** Derive the public truncation summary from the checkpoint that actually
 * carries the output-limit evidence. Progress structures alone never qualify. */
function truncationDetail(state: ScriptSourceAnalysis, task: StoryTask) {
  const limit = sourceStoryTaskCheckpoints(task).map(({ checkpoint }) => checkpoint)
    .find(checkpoint => checkpoint?.output_limit === true)
  const overview = task.key === 'overview'
  const stopped = !!(overview ? task.overview_progress?.stopped : task.list_progress?.stopped)
  const sectionIds = task.list_progress?.section_ids
  const remaining = sectionIds ? sectionIds.slice((task.list_progress?.cursor ?? -1) + 1) : []
  const gaps = overview ? task.overview_progress?.gaps ?? ['未完成的概览字段']
    : sectionIds ? remaining.map(id => state.sections[id]?.title?.trim() || `第 ${id + 1} 节`) : ['剩余章节']
  const retainedItems = truncationRetainedItems(task)
  const retries = (task.retry_history || []).slice(-6).map(item => ({
    label: '按缺口重做', message: (item.message || '').replace(/\s+/gu, ' ').slice(0, 300), ...(item.code ? { code: item.code } : {}),
  }))
  const retained_count = task.list_progress?.items.length ??
    (Object.keys(task.overview_progress?.retained || {}).length +
      (task.overview_progress?.retained.settings ? 0 : task.overview_progress?.settings_prefix?.length ?? 0))
  const body = sourceStoryRetainedBody(limit)
  const gapKnown = retained_count > 0 || (gaps.length > 0 && gaps[0] !== '剩余章节')
  const automaticAvailable = !stopped && (usableSourceStoryBody(limit) || !!task.overview_progress?.new_attempt || !!task.list_progress?.new_attempt)
  const recovery = automaticAvailable ? 'available' as const : gapKnown ? 'confirm' as const : 'blocked' as const
  const planned = recovery === 'blocked' ? undefined
    : overview ? { min: task.overview_progress ? Math.max(1, gaps.length) : 1,
      max: task.overview_progress ? Math.max(1, gaps.length) : 4 }
      : sectionIds ? { min: remaining.length ? 1 : 0, max: remaining.length * 2 } : undefined
  // A confirmed gap round in real extraction becomes the full analysis flow,
  // so display that next scope now instead of the synthetic restricted view.
  const requestBudget = recovery === 'confirm' && state.analysis_mode === 'extract' ? Infinity
    : state.execution_scope === 'restricted-step' || !state.execution_scope && state.analysis_mode !== 'extract'
      ? maxModelStepAttempts : Infinity
  const expected_requests = recovery === 'blocked' ? { min: 0, max: 0 } : planned ? {
    min: Math.min(planned.min, requestBudget), max: Math.min(planned.max, requestBudget),
  } : undefined
  const remaining_requests = planned && Number.isFinite(requestBudget) ? Math.max(0, planned.max - requestBudget) : undefined
  return { reason: limit?.truncation?.reason, body, retained_count, gaps,
    recovery,
    ...(expected_requests ? { expected_requests } : {}),
    ...(remaining_requests !== undefined ? { remaining_requests } : {}),
    ...(retainedItems.length ? { retained_items: retainedItems } : {}),
    ...(retries.length ? { retries } : {}),
    ...(recovery === 'confirm' ? { confirmation: sourceGapConfirmation(state, task) } : {}) }
}

export function sourceStoryResume(state: ScriptSourceAnalysis): ScriptSourceAnalysis['resume'] {
  const progress = sourceStoryProgress(state)
  if (!progress?.pending.length) {
    const missing = state.story_facts?.filter(fact => fact.required && fact.status !== 'supported')
    if (progress && missing?.length && state.status === 'failed') return {
      available: false, action: 'blocked',
      message: `仍有 ${missing.length} 条关键事件需核实，首条为「${missing[0]!.statement}」。可展开原文核对查看原因。`,
    }
    return
  }
  const pending = state.story_work!.tasks.filter(task => task.result === undefined)
  const statusLabels = { truncated: '输出已截断', unknown_response: '请求结果未知', correction_exhausted: '完整纠正回答格式或引用未通过', saved_response: '完整回答待本地校验', pending: '尚未完成' }
  const prefix = `目录及 ${progress.completed}/${progress.total} 项全剧整合结果已保存；剩余：${progress.pending.map(item => `${item.label}（${item.key}：${statusLabels[item.status]}）`).join('、')}。`
  if (progress.pending.some(item => item.confirmation)) return { available: false, action: 'blocked',
    message: prefix + '存在需要确认的新增动态工作（如人物归并）；请核对范围后明确开始，普通继续不会自动派发。' }
  if (state.analysis_mode === 'extract' && retryableSourceStoryKeys(state).length) return {
    available: true, action: 'continue', message: '重试会重新请求失败批次，已完成结果直接复用。',
  }
  if (state.story_fact_policy === 'evidence-first' &&
    !pending.some(task => sourceStoryTaskResponseFact(task).response === 'unknown_response') &&
    pending.some(task => task.key.startsWith('timeline:') && task.event_batches !== undefined)) {
    return { available: true, action: 'continue', message: '已核对的事件有独立记录，重试会从剩余事件继续。' }
  }
  // A local pass already scanned all complete siblings. Missing, genuinely
  // unstarted tasks now need explicit normal generation, not another replay.
  if (state.analysis_mode === 'extract' && state.local_validation?.model_required && pending.every(isUnstartedSourceStoryTask)) return {
    available: true, action: 'continue', message: prefix + '本地保存回答已校验完成；继续只生成尚未派发的内容，会调用模型并产生用量，已保存结果直接复用。',
  }
  // An upgrade may revalidate old bytes or look up exact completed ledger
  // responses once. A failed replay records its version, so no-op continuation
  // is not offered indefinitely as if it could replenish a correction.
  if (pending.some(task => hasSourceStoryCorrectionContinuation(state, task)) &&
    pending.every(task => isUnstartedSourceStoryTask(task) || hasSourceStoryCorrectionContinuation(state, task))) {
    if (state.local_validation && pending.every(task => isUnstartedSourceStoryTask(task) ||
      task.output_candidate?.replay_version === sourceStoryReplayVersion)) {
      return state.local_validation.model_required
        ? { available: true, action: 'continue', message: prefix + '继续将调用模型纠正已定位的问题，并补齐尚未派发的内容，会产生用量。' }
        : { available: false, action: 'blocked', message: prefix + state.local_validation.summary }
    }
    return { available: true, action: 'revalidate', message: prefix + '当前新任务的完整回答已保存；先在本地重新校验和复用现有回答，不发送模型请求，也不消费其尚未派发的首次纠正。' }
  }
  if (pending.some(task => task.failure?.code === 'source_request_sibling_pending') && pending.every(isUnstartedSourceStoryTask)) return {
    available: true, action: 'continue', message: prefix + '可明确继续尚未派发的新任务；新任务使用独立普通授权，旧请求及其专属恢复许可保持不变。',
  }
  if (pending.some(task => task.failure?.code === 'source_request_sibling_pending' && !hasSourceStoryCorrectionContinuation(state, task))) return { available: false, blocked: true, action: 'reconcile_request',
    message: prefix + '其他子任务的请求仍待核对；已保存回答可复用，但其恢复许可不能用于当前子任务。' }
  if (pending.some(task => sourceStoryTaskResponseFact(task).response === 'unknown_response')) return { available: false, blocked: true, action: 'reconcile_request',
    message: prefix + '有请求已开始但尚无完整回答，请核对对应请求；其他子任务不能使用它的恢复许可。' }
  const truncated = progress.pending.filter(item => item.status === 'truncated')
  if (truncated.some(item => item.truncation?.recovery === 'available')) return {
    available: true, action: 'continue',
    message: prefix + '已达到输出上限。继续会复用已校验内容，只请求缺失部分，可能产生用量。',
  }
  if (truncated.length) {
    const independent = progress.pending.some(item => /^(timeline|threads|uncertainties):/.test(item.key) &&
      item.status !== 'truncated' && item.status !== 'unknown_response' && item.execution !== 'blocked')
    if (independent) return { available: true, action: 'continue',
      message: prefix + '已阻断或待确认的输出上限项保持冻结；继续只处理其他独立可补项，可能产生用量。' }
    if (truncated.some(item => item.truncation?.recovery === 'confirm')) return { available: false, action: 'blocked',
      message: prefix + '已确认截断但当前没有可直接复用的正文；需由作者明确确认后，按已核对缺口启动新的补缺尝试，普通继续不会自动派发。' }
    const noBody = truncated.some(item => item.truncation?.body !== 'partial')
    return { available: false, action: 'blocked', message: prefix + (noBody
      ? '输出上限没有留下可校验正文，原单、交付结论与用量已保留，不能自动补发；请核对原单或明确开始新的请求。'
      : '缩小请求后仍未通过校验，已停止补缺并保留现有结果。') }
  }
  if (pending.some(task => task.list_progress?.stopped || task.overview_progress?.stopped)) {
    const noBody = pending.some(task => (task.list_progress?.stopped || task.overview_progress?.stopped) &&
      retainedBodies(task).some(body => body !== 'partial'))
    return { available: false, action: 'blocked', message: prefix + (noBody
      ? '输出上限没有留下可校验正文，原单、交付结论与用量已保留，不能自动补发；请核对原单或明确开始新的请求。'
      : '缩小请求后仍未通过校验，已停止补缺并保留现有结果。') }
  }
  if (pending.some(task => task.failure && task.output_candidate?.replay_version !== sourceStoryReplayVersion)) return {
    available: true, action: 'revalidate', message: prefix + '可先重新校验已保存回答并查找精确完成记录；不会刷新纠正额度或转用其他任务的恢复许可。',
  }
  if (pending.some(task => task.failure?.code === 'source_auto_recovery_exhausted')) return { available: false, action: 'blocked',
    message: prefix + '当前纠正额度已用尽，请查看具体问题。' }
  if (pending.some(task => task.output_candidate?.checkpoint.correction)) return { available: false, action: 'blocked',
    message: prefix + '完整原回答和纠正回答均已保留，但仍未通过校验；本提案纠正额度已使用，继续不会自动重新购买整批生成。请核对具体格式或证据问题。' }
  if (pending.some(task => sourceCheckpointResponseFact(task.output_candidate?.checkpoint).saved)) return { available: true, action: 'revalidate',
    message: prefix + '完整回答已保存；先在本地重新校验，不调用模型，也不刷新已使用的纠正额度。' }
  return { available: true, action: 'continue', message: prefix + (state.analysis_mode === 'extract' ? '继续仅处理未完成的资料整合，不进行质量审核。' : '继续仅处理未完成项，再独立核对。') }
}
