import { pendingOutlineDelivery, storyboardOutlineExecutionKey } from './storyboard-outline-execution.js'
import { createHash } from 'node:crypto'
import { storyboardOutlineContractGuide, storyboardOutlineStructuralContext } from './storyboard-outline-contract.js'
import { z } from 'zod'
import { generateStructuredOutput, outputShapeExample, type StructuredOutputCheckpoint, type StructuredGenerator } from '../generation/model-output.js'
import type { StoryboardPlanningControl } from './storyboard-planning-tasks.js'
import type { StoryboardPlanningProgress } from '@video-studio/shared/storyboard/storyboard-planning-types'
import { withModelOperationStage } from '../generation/model-result-observation.js'
import { modelTaskPolicies } from '../generation/model-task-policy.js'
import { StreamWaitTimeoutError } from '@video-studio/shared/script/script-stream-policy'

export type StoryboardOutlineShot = {
  shot_id?: string | null; title: string; prompt: string; duration: number
  start_state: string; end_state: string; cut_note: string
}
export type StoryboardPlanningOutline<Shot extends StoryboardOutlineShot, Direction> = {
  scenes: Array<{ scene_id: string; scene_duration: number; scene_direction: Direction; shots: Shot[] }>
}
type BatchControl = Pick<StoryboardPlanningControl, 'signal' | 'steps' | 'retain'> & Partial<Pick<StoryboardPlanningControl, 'stage'>> & {
  progress?(value: StoryboardPlanningProgress): void
}
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const invalid = (message: string): never => { throw Object.assign(new Error(message), { statusCode: 422 }) }
const recoverableOutlineIssue = (issue: unknown) => {
  const code = String((issue as { code?: string }).code || '')
  return code.startsWith('dialogue_') || code === 'timing_mismatch'
}

/** A full, validated outline locks the timing, dialogue and cut boundaries.
 * Expansion adds image/video/camera detail once per scene. A failed scene keeps
 * every other scene whose expansion was already retained. */
export async function generateStoryboardPlanningBatches<Shot extends StoryboardOutlineShot, Direction, Expansion extends object, Result>(options: {
  namespace: 'initial' | 'repair'
  prompt: string; outlinePrompt?: string
  correctionInstructions?: string
  /** Ignored. Expansion is one request for every shot in the scene. */
  batchSize?: 1 | 2
  structuralRepair?: boolean
  resolveOutline?(outline: StoryboardPlanningOutline<Shot, Direction>, outlineKey: string): Promise<StoryboardPlanningOutline<Shot, Direction>>
  expansionPrompt?(scene: StoryboardPlanningOutline<Shot, Direction>['scenes'][number], offset: number, count: number, outline: StoryboardPlanningOutline<Shot, Direction>): string
  outlineSchema: z.ZodType<StoryboardPlanningOutline<Shot, Direction>>
  expansionSchema: z.ZodType<Expansion>
  generate: StructuredGenerator; control: BatchControl
  generateExpansion?(scene: StoryboardPlanningOutline<Shot, Direction>['scenes'][number], prompt: string, contract?: import('../generation/model-output.js').OutputContract): Promise<string>
  validateOutline(value: StoryboardPlanningOutline<Shot, Direction>): void
  recoverOutline?(value: StoryboardPlanningOutline<Shot, Direction>, issue: unknown, key: string): Promise<StoryboardPlanningOutline<Shot, Direction>>
  validateBatch?(shots: Array<Shot & Expansion>, scene: StoryboardPlanningOutline<Shot, Direction>['scenes'][number], offset: number): void
  finalize(value: StoryboardPlanningOutline<Shot & Expansion, Direction>): Result
}): Promise<Result> {
  const { control } = options
  const assertActive = () => control.signal.throwIfAborted()
  const prefix = `storyboard_batches:v1:${options.namespace}:` + hash({
    prompt: options.prompt, outlinePrompt: options.outlinePrompt ?? options.prompt, correctionInstructions: options.correctionInstructions,
    outline: z.toJSONSchema(options.outlineSchema, { io: 'input', unrepresentable: 'any' }),
    expansion: z.toJSONSchema(options.expansionSchema, { io: 'input', unrepresentable: 'any' }),
  })
  const outlineKey = `${prefix}:outline`
  const validateOutline = (value: StoryboardPlanningOutline<Shot, Direction>) => {
    // Scope validation belongs to the caller; uniqueness is also required here
    // because scene identity forms the durable batch namespace.
    if (new Set(value.scenes.map(scene => scene.scene_id)).size !== value.scenes.length) invalid('场面大纲包含重复场次，不能开始镜头扩写')
    for (const scene of value.scenes) if (!scene.shots.length) invalid('场面大纲缺少镜头，不能开始镜头扩写')
    try { options.validateOutline(value) }
    catch (issue) {
      if (options.recoverOutline && recoverableOutlineIssue(issue)) control.retain(outlineKey + ':unvalidated', value)
      throw issue
    }
  }
  const validateWithRecovery = async (value: StoryboardPlanningOutline<Shot, Direction>, initialIssue?: unknown) => {
    const recoveryKey = outlineKey + ':recoveries'
    const attempts = z.array(z.string()).parse(control.steps[recoveryKey] ?? [])
    let issue = initialIssue
    for (;;) {
      assertActive()
      if (!issue) {
        try { validateOutline(value); return value } catch (error) { issue = error }
      }
      if (!options.recoverOutline || !recoverableOutlineIssue(issue)) throw issue
      const failure = issue as { code?: string; scene_id?: string; field_path?: string }
      const fingerprint = hash({ value, code: failure.code, scene: failure.scene_id, field: failure.field_path })
      // All recovery kinds share this durable bound. Model-backed recoveries
      // also remain inside the task's existing request/token/time budget.
      if (attempts.includes(fingerprint) || attempts.length >= 2 * value.scenes.length + 2) throw issue
      attempts.push(fingerprint); control.retain(recoveryKey, attempts)
      value = options.outlineSchema.parse(await options.recoverOutline(value, issue, outlineKey))
      assertActive(); control.retain(outlineKey + ':unvalidated', value)
      issue = undefined
    }
  }
  assertActive()
  control.progress?.({ phase: 'outline', completed_shots: 0, total_shots: 0, recovery: 'none' })
  let outline: StoryboardPlanningOutline<Shot, Direction>
  if (Object.hasOwn(control.steps, outlineKey)) {
    outline = await validateWithRecovery(options.outlineSchema.parse(control.steps[outlineKey]))
    assertActive(); control.retain(outlineKey, outline)
  } else {
    try {
    if (options.recoverOutline && Object.hasOwn(control.steps, outlineKey + ':unvalidated')) {
      outline = options.outlineSchema.parse(control.steps[outlineKey + ':unvalidated']); validateOutline(outline)
    } else {
    const outputKey = outlineKey + ':structured_output:v1'
    const outputCheckpoint = options.structuralRepair ? structuredClone((control.steps[outputKey] || {}) as StructuredOutputCheckpoint) : undefined
    outline = await withModelOperationStage('outline_generation', () => generateStructuredOutput('storyboard_scene_plan', options.outlineSchema, options.generate,
      (options.outlinePrompt ?? options.prompt) + '\n【本次仅生成完整场面与镜头大纲】\n' +
      '这是分批分镜的第一阶段。先完整设计全部所选场次的调度、镜头顺序、叙事职责、起止状态、接镜和时长。' +
      '每镜prompt写完整动作与对白节拍，audio_plan把所有有来源的台词、旁白逐字分配到对应镜头，并明确共同声场和必要声音；不能把同一句台词重复分配到相邻镜头。' +
      'scene_direction仅包含anchors、blocking、axis、dramatic_progression、sound这五个精确字段；不使用staging、emotional_arc或其他同义键。' +
      '所有JSON字符串内的英文双引号必须转义，或在正文表达中使用中文引号；不要输出Markdown代码围栏。' +
      '本次不扩写image_prompt、video_prompt或逐镜directing；后续只会在此大纲上补充画面与摄影，不会重新分配台词或调整镜头边界。只按本次Schema返回完整大纲。' + storyboardOutlineContractGuide(options.outlineSchema),
    { signal: control.signal, validate: validateOutline, correctionInstructions: options.correctionInstructions, structuralRepair: options.structuralRepair, stopOnBusinessError: true,
      structuralRepairContext: storyboardOutlineStructuralContext,
      ...(outputCheckpoint ? { checkpoint: outputCheckpoint, guardInitialDispatch: true, freezeCorrection: true, preserveInputIdentity: true,
        persistCheckpoint: () => control.retain(outputKey, structuredClone(outputCheckpoint)) } : {}) }),
    { field_path: 'scenes', checkpoint_reused: false })
    }
    } catch (issue) {
      const candidate = control.steps[outlineKey + ':unvalidated'] ?? control.steps[outlineKey + ':candidate']
      if (!options.recoverOutline || !candidate || !recoverableOutlineIssue(issue)) throw issue
      outline = await validateWithRecovery(options.outlineSchema.parse(candidate), issue)
    }
    assertActive(); control.retain(outlineKey, outline)
  }
  assertActive()
  const originalOutline = outline
  if (options.resolveOutline) { outline = await options.resolveOutline(outline, outlineKey); assertActive(); validateOutline(outline) }
  // Outline checks may set reviewing/repairing/rechecking; expansion returns to its owning phase.
  if (options.resolveOutline) control.retain(storyboardOutlineExecutionKey, { outline_key: outlineKey, stage: 'expanding' })
  control.stage?.(options.namespace === 'repair' ? 'repairing' : 'generating')
  const outlineHash = hash(outline)
  const originalHash = hash(originalOutline)
  const totalShots = outline.scenes.reduce((sum, scene) => sum + scene.shots.length, 0)
  const sceneKey = (sceneId: string, sourceHash = outlineHash) => `${prefix}:${sourceHash}:${hash(sceneId)}:scene`
  const sameScenePrompt = (scene: typeof outline.scenes[number]) => {
    const previous = originalOutline.scenes.find(item => item.scene_id === scene.scene_id)
    if (!previous || previous.shots.length !== scene.shots.length) return false
    return options.expansionPrompt
      ? options.expansionPrompt(scene, 0, scene.shots.length, outline) === options.expansionPrompt(previous, 0, previous.shots.length, originalOutline)
      : originalHash === outlineHash
  }
  const batchSchemaFor = (sceneId: string, count: number) => z.object({
    scene_id: z.literal(sceneId), shots: z.array(z.object({
      shot_index: z.number().int().min(0).max(count - 1), expansion: options.expansionSchema,
    }).strict()).length(count),
  }).strict()
  type Batch = z.infer<ReturnType<typeof batchSchemaFor>>
  const orderedBatch = (value: Batch): Batch => ({ ...value,
    shots: [...value.shots].sort((first, second) => first.shot_index - second.shot_index),
  })
  const merge = (value: Batch, scene: typeof outline.scenes[number]) => {
    if (value.shots.some((item, index) => item.shot_index !== index)) {
      invalid('镜头扩写必须按本场指定的镜头序号各返回一次，不得重复、遗漏或调换顺序')
    }
    const expanded = value.shots.map(({ shot_index, expansion }) => {
      const original = scene.shots[shot_index]!
      if (Object.keys(expansion).some(key => Object.hasOwn(original, key))) invalid('镜头扩写不能覆盖大纲中的镜头身份、叙事、台词、时长或接镜字段')
      return { ...expansion, ...original } as Shot & Expansion
    })
    options.validateBatch?.(expanded, scene, 0)
    return expanded
  }
  let completedShots = 0
  control.progress?.({ phase: 'shots', completed_shots: 0, total_shots: totalShots, recovery: 'none' })
  const scenes: StoryboardPlanningOutline<Shot & Expansion, Direction>['scenes'] = []
  for (const scene of outline.scenes) {
    assertActive()
    const count = scene.shots.length
    const indexes = Array.from({ length: count }, (_, index) => index)
    const batchSchema = batchSchemaFor(scene.scene_id, count)
    const key = sceneKey(scene.scene_id)
    const previousKey = sceneKey(scene.scene_id, originalHash)
    let batch: Batch
    if (Object.hasOwn(control.steps, key)) {
      batch = batchSchema.parse(control.steps[key]); merge(batch, scene)
    } else if (previousKey !== key && sameScenePrompt(scene) && Object.hasOwn(control.steps, previousKey)) {
      batch = batchSchema.parse(control.steps[previousKey]); merge(batch, scene)
      assertActive(); control.retain(key, batch)
    } else {
      const outputKey = key + ':structured_output:v1'
      const checkpoint = structuredClone((control.steps[outputKey] || {}) as StructuredOutputCheckpoint)
      control.progress?.({ phase: 'shots', completed_shots: completedShots, total_shots: totalShots,
        current_scene_id: scene.scene_id, current_shot_index: 0, recovery: 'none' })
      try {
        batch = await withModelOperationStage('shot_expansion', () => generateStructuredOutput('storyboard_shot_batch', batchSchema,
          options.generateExpansion ? (text, contract) => options.generateExpansion!(scene, text, contract) : options.generate,
          (options.expansionPrompt?.(scene, 0, count, outline) ?? options.prompt) + '\n【仅扩写本场全部镜头的画面与摄影】\n' +
          '整场大纲已通过校验，是本次镜头身份、时长、台词分配、动作起止与接镜的唯一边界。' +
          '一次返回本场每一个镜头。JSON根对象必须包含scene_id和shots数组；每个shots元素只能包含shot_index和expansion。只扩写指定镜头序号的expansion字段；不能重新规划镜头、重分配台词或修改大纲。' +
          '参考本场前后镜头，首帧、连续动作、摄影终点与接镜须相容，不重复相邻镜已经完成的动作。' +
          'audio_plan已锁定，video_prompt不重复下达台词、旁白、声场或音乐指令。' +
          'directing仅含purpose、camera、cut；cut.carry_over即使末镜ending也必须说明具体收束状态，不能留空。' +
          'JSON字符串内英文双引号必须转义，或使用中文引号；不输出Markdown代码围栏。\n' +
          `结构示例（只示意字段层级，文本须据本镜填写）：${JSON.stringify({ scene_id: scene.scene_id, shots: indexes.map(shot_index => ({ shot_index, expansion: outputShapeExample(options.expansionSchema) })) })}\n` +
          (options.expansionPrompt ? '' : `完整大纲：${JSON.stringify(outline)}\n`) + `本批：${JSON.stringify({ scene_id: scene.scene_id, shot_indexes: indexes })}`,
          { context: { policy: { ...modelTaskPolicies.generation, outputTokens: 8192 * count, minimumOutputTokens: 2048 * count } },
            signal: control.signal, budgetMs: 120_000, retryTransport: false,
            ...(options.structuralRepair ? { checkpoint, guardInitialDispatch: true, freezeCorrection: true, preserveInputIdentity: true,
              persistCheckpoint: () => control.retain(outputKey, structuredClone(checkpoint)) } : {}),
            correctionContext: 'response_only', validate: value => { merge(orderedBatch(value), scene) }, structuralRepair: options.structuralRepair, stopOnBusinessError: true }),
          { unit_index: completedShots, unit_count: totalShots, scene_id: scene.scene_id, shot_id: scene.shots[0]?.shot_id || undefined,
            field_path: `scenes.${scene.scene_id}.shots`, checkpoint_reused: false })
      } catch (error) {
        assertActive()
        if (pendingOutlineDelivery(checkpoint)) {
          throw Object.assign(new Error(`场次 ${scene.scene_id} 的扩写结果尚未确认，已保存大纲和其他场已提交的扩写。`, { cause: error }),
            { statusCode: 409, code: 'structured_initial_delivery_pending', retryable: false, scene_id: scene.scene_id })
        }
        if (error instanceof StreamWaitTimeoutError && error.kind === 'total') {
          throw Object.assign(new Error(`场次 ${scene.scene_id} 扩写超过 120 秒，已保存大纲和其他场已提交的扩写。`, { cause: error }),
            { statusCode: 504, code: 'storyboard_expansion_timeout', retryable: true, scene_id: scene.scene_id })
        }
        throw error
      }
      batch = orderedBatch(batch)
      assertActive(); control.retain(key, batch)
    }
    const shots = merge(batch, scene)
    assertActive(); completedShots += count
    control.progress?.({ phase: 'shots', completed_shots: completedShots, total_shots: totalShots, current_scene_id: scene.scene_id,
      current_shot_index: 0, recovery: 'none' })
    scenes.push({ ...scene, shots })
  }
  assertActive()
  return options.finalize({ scenes })
}
