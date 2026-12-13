import { z } from 'zod'
import type { ScriptSourceAnalysis, ScriptSourcePartOutputCheckpoint } from '@video-studio/shared/script/script-source-document'
import { generateStructuredOutput, type StructuredGenerator } from '../generation/model-output.js'
import { currentModelRequestContext, modelTaskPolicies } from '../generation/model-task-policy.js'
import { recoverClosedSourceFields } from './script-streamed-units.js'
import { sourceStoryRetainedBody, usableSourceStoryBody } from '@video-studio/shared/script/script-source-request-recovery'

type Task = NonNullable<ScriptSourceAnalysis['story_work']>['tasks'][number]
type Progress = NonNullable<Task['overview_progress']>
type Field = keyof Progress['retained']
const labels = { summary: '全剧摘要', ending: '结局', covered_section_ids: '覆盖章节', settings: '背景规则设定' }
const keys = Object.keys(labels) as Field[]

export async function continueSourceOverview(options: {
  task: Task; checkpoint: ScriptSourcePartOutputCheckpoint; sectionCount: number
  schema: z.ZodObject<Record<Field, z.ZodType>>; prompt: string; signal: AbortSignal
  generate: StructuredGenerator; persist: () => void; blockDispatch: () => Error | undefined
  authorizedRound?: number
}) {
  const { task, checkpoint: cp, sectionCount, schema, prompt, signal, generate, persist } = options
  const stop = () => Object.assign(new Error('概览补缺未通过校验，已保留原回答与已核实内容。'), {
    code: 'source_story_output_limit', retryable: false,
  })
  const noBodyStop = () => {
    if (task.overview_progress) {
      if (!task.overview_progress.stopped) { task.overview_progress.stopped = true; persist() }
    } else {
      task.overview_progress = { input_hash: cp.input_hash!, retained: {}, windows: {},
        gaps: keys.map(field => labels[field]), stopped: true }
      persist()
    }
    const missing = sourceStoryRetainedBody(cp) === 'missing'
    throw Object.assign(new Error(missing
      ? '概览补缺没有保存可校验正文；原单、交付结论与用量已保留，不能自动补发。'
      : '概览输出上限只消耗在推理上，没有返回可校验正文；原单、交付结论与用量已保留，不能自动补发。'),
    { code: 'source_story_output_limit', retryable: false })
  }
  if (!cp.input_hash || !cp.output_limit || cp.initial_started || cp.correction_started ||
    cp.truncation && cp.truncation.input_hash !== cp.input_hash) throw stop()
  // The attempt is already consumed and retained. A follow-up is only
  // justified by text that can identify the actual gap; empty or missing
  // bodies stay blocked instead of buying a speculative paid request. An
  // explicit, confirmed recovery round may start a new gap-bound attempt.
  const authorized = options.authorizedRound !== undefined &&
    task.overview_progress?.new_attempt?.round !== options.authorizedRound
  const explicitGapAttempt = !!task.overview_progress?.new_attempt
  if (!usableSourceStoryBody(cp) && !explicitGapAttempt && !authorized) throw noBodyStop()
  const validIds = (ids: number[]) => new Set(ids).size === ids.length && ids.every(id => id < sectionCount)
  const validField = (field: Field, value: unknown) => {
    const parsed = schema.shape[field].safeParse(value)
    if (!parsed.success || parsed.data === undefined) return
    if (field === 'covered_section_ids' && (!validIds(parsed.data as number[]) || (parsed.data as number[]).length !== sectionCount)) return
    if (field === 'ending' && !validIds((parsed.data as { section_ids: number[] }).section_ids)) return
    if (field === 'settings') {
      const items = parsed.data as { section_ids: number[]; description: string }[]
      if (!items.every(item => item.description.trim() && validIds(item.section_ids)) ||
        new Set(items.map(item => item.description.trim())).size !== items.length) return
    }
    return parsed.data
  }
  if (!task.overview_progress) {
    const { fields, settings } = usableSourceStoryBody(cp) ? recoverClosedSourceFields(cp.raw ?? '') : { fields: new Map(), settings: [] }
    const retained: Progress['retained'] = {}
    for (const field of keys) {
      const value = validField(field, fields.get(field))
      if (value !== undefined) Object.assign(retained, { [field]: value })
    }
    const prefix: NonNullable<Progress['settings_prefix']> = []
    if (!retained.settings) for (const item of settings) {
      const [valid] = (validField('settings', [item]) as typeof prefix | undefined) ?? []
      if (valid && !prefix.some(other => other.description.trim() === valid.description.trim())) prefix.push(valid)
      if (prefix.length === 200) break
    }
    task.overview_progress = { input_hash: cp.input_hash, retained, windows: {},
      ...(prefix.length ? { settings_prefix: prefix } : {}),
      gaps: keys.filter(field => retained[field] === undefined).map(field => labels[field]) }
    persist()
  }
  const progress = task.overview_progress
  let firstFailure: unknown
  if (authorized) {
    progress.new_attempt = { round: options.authorizedRound! }
    delete progress.stopped
    for (const field of keys) {
      if (progress.retained[field] !== undefined) continue
      const window = progress.windows[field]
      if (!window) continue
      // A partial or schema-invalid field fragment is evidence, not reusable
      // bytes. Preserve it, then give the confirmed retry a fresh identity.
      task.retry_history = [...(task.retry_history || []), {
        candidate: structuredClone(window), message: '明确授权按缺口新开请求', code: 'source_story_output_limit',
      }].slice(-8)
      delete progress.windows[field]
    }
    persist()
  }
  if (progress.input_hash !== cp.input_hash || progress.stopped) throw stop()
  for (const field of keys) {
    signal.throwIfAborted()
    if (progress.retained[field] !== undefined) continue
    const window = progress.windows[field] ??= {}
    if (window.output_limit && !usableSourceStoryBody(window)) {
      progress.stopped = true
      persist()
      throw Object.assign(new Error('概览补缺请求只消耗在推理上，没有返回可校验正文；原单与用量已保留，不能自动补发。'), {
        code: 'source_story_output_limit', retryable: false,
      })
    }
    if (window.raw === undefined && !window.initial_started) {
      const blocked = options.blockDispatch()
      if (blocked) throw blocked
    }
    const prefix = field === 'settings' ? progress.settings_prefix || [] : []
    const instruction = '【概览补缺】本次仅返回 ' + field + '（' + labels[field] + '），无需其他字段或扩读申请。' +
      (field === 'settings' ? '只补充以下已保存条目以外的设定，无新增时返回空数组。' + JSON.stringify(prefix) : '') +
      '\n原请求标识 ' + cp.input_hash + '。'
    const marker = '【全剧整合资料】\n'
    const at = prompt.lastIndexOf(marker)
    const targeted = at < 0 ? prompt + '\n' + instruction : prompt.slice(0, at) + instruction + '\n' + prompt.slice(at)
    const context = currentModelRequestContext()
    try {
      const answer = await generateStructuredOutput('script_source_story_overview',
        z.object({ [field]: field === 'settings' ? schema.shape.settings.nonoptional() : schema.shape[field] }).strict(),
        generate, targeted, {
          signal, checkpoint: window, persistCheckpoint: persist, guardInitialDispatch: true, preserveInputIdentity: true,
          maxAttempts: 1, stopOnBusinessError: true,
          context: { ...context, policy: context?.policy || modelTaskPolicies.generation,
            resultDetails: { task_key: task.key, request_category: 'targeted', ...(progress.new_attempt ? { gap_round: progress.new_attempt.round } : {}) } },
        })
      signal.throwIfAborted()
      const value = validField(field, field === 'settings' ? [...prefix, ...(answer[field] as unknown[])] : answer[field])
      if (value === undefined) throw stop()
      Object.assign(progress.retained, { [field]: value })
      progress.gaps = keys.filter(key => progress.retained[key] === undefined).map(key => labels[key])
      persist()
    } catch (error) {
      if (signal.aborted || error && typeof error === 'object' && 'code' in error && error.code === 'source_request_unknown') {
        if (!signal.aborted && window.raw !== undefined && !window.initial_started) {
          progress.stopped = true
          persist()
        }
        throw error
      }
      // One failed column must not starve the other independent gaps in this
      // authorized round. Preserve the failure and finish the rest; the round
      // still ends with the first failure so no success is misreported.
      if (!signal.aborted && window.raw !== undefined && !window.initial_started) {
        progress.stopped = true
        firstFailure ??= error
        persist()
      }
    }
  }
  if (firstFailure) throw firstFailure
  return progress.retained
}
