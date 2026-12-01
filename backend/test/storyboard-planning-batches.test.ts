import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { TextProviderError } from '../src/infrastructure/providers/text-errors.js'
import { generateStoryboardPlanningBatches } from '../src/modules/storyboard/storyboard-planning-batches.js'
import type { StructuredGenerator } from '../src/modules/generation/model-output.js'
import { repairStoryboardTiming, throwTimingMismatch } from '../src/modules/storyboard/storyboard-timing-repair.js'

const compactShot = z.object({ shot_id: z.string().nullable(), title: z.string(), prompt: z.string(),
  duration: z.number().int().min(1).max(30), start_state: z.string(), end_state: z.string(), cut_note: z.string(),
  audio_plan: z.object({ speech: z.array(z.string()) }).strict(),
}).strict()
const outlineSchema = z.object({ scenes: z.array(z.object({ scene_id: z.string(), scene_duration: z.number(),
  scene_direction: z.object({ axis: z.string() }).strict(), shots: z.array(compactShot).min(1),
}).strict()).min(1) }).strict()
const expansionSchema = z.object({ image_prompt: z.string(), video_prompt: z.string(),
  directing: z.object({ purpose: z.string() }).strict(),
}).strict()
const fullSchema = z.object({ scenes: z.array(outlineSchema.shape.scenes.element.extend({
  shots: z.array(compactShot.extend(expansionSchema.shape)).min(1),
})) })
const makeShot = (index: number) => ({ shot_id: index === 0 ? 'existing-shot' : null, title: `镜头${index}`,
  prompt: `动作节拍${index}`, duration: 5, start_state: `状态${index}`, end_state: `状态${index + 1}`, cut_note: `交接${index}`,
  audio_plan: { speech: [`台词${index}`] },
})
const sourceOutline = () => ({ scenes: [
  { scene_id: 'scene-a', scene_duration: 15, scene_direction: { axis: '北侧' }, shots: [makeShot(0), makeShot(1), makeShot(2)] },
  { scene_id: 'scene-b', scene_duration: 5, scene_direction: { axis: '南侧' }, shots: [makeShot(3)] },
] })

test('dialogue recovery chains into local timing repair for an 18-shot 122-second checkpoint', async () => {
  const f = fixture(), recoveries: string[] = []
  const outline = { scenes: [{ scene_id: 'scene-a', scene_duration: 120, scene_direction: { axis: '北侧' },
    shots: Array.from({ length: 18 }, (_, index) => ({ ...makeShot(index), duration: index < 14 ? 7 : 6 })) }] }
  outline.scenes[0]!.shots[0]!.audio_plan.speech = ['wrong source']
  const options = { ...f.options, validateBatch: undefined,
    generate: async (prompt: string, contract?: { name: string }) => contract?.name === 'storyboard_scene_plan'
      ? (f.calls.push('outline'), JSON.stringify(outline)) : JSON.stringify(f.reply(prompt, contract)),
    validateOutline(value: z.infer<typeof outlineSchema>) {
      if (value.scenes[0]!.shots[0]!.audio_plan.speech[0] !== '台词0')
        throw Object.assign(new Error('台词来源不符'), { code: 'dialogue_source_mismatch', statusCode: 422 })
      const scene = value.scenes[0]!
      if (scene.shots.reduce((sum, shot) => sum + shot.duration, 0) !== scene.scene_duration) throwTimingMismatch(scene, 0)
    },
    async recoverOutline(value: z.infer<typeof outlineSchema>, issue: unknown, key: string) {
      const code = (issue as { code: string }).code; recoveries.push(code)
      const next = structuredClone(value)
      if (code === 'dialogue_source_mismatch') next.scenes[0]!.shots[0]!.audio_plan.speech = ['台词0']
      else next.scenes[0] = await repairStoryboardTiming(next.scenes[0]!, 0, { key, control: f.options.control,
        generate: async () => { throw new Error('local timing repair must not call a model') } })
      return next
    },
  }
  const result = await generateStoryboardPlanningBatches(options)
  assert.deepEqual(recoveries, ['dialogue_source_mismatch', 'timing_mismatch'])
  assert.equal(result.scenes[0]!.shots.length, 18)
  assert.equal(result.scenes[0]!.shots.reduce((sum, shot) => sum + shot.duration, 0), 120)
  assert.deepEqual(result.scenes[0]!.shots.map(shot => shot.shot_id), outline.scenes[0]!.shots.map(shot => shot.shot_id))
  const calls = [...f.calls]
  await generateStoryboardPlanningBatches(options)
  assert.deepEqual(f.calls, calls, 'resume must reuse the outline and every completed expansion')
})
function fixture(steps: Record<string, unknown> = {}) {
  const controller = new AbortController(), calls: string[] = [], progress: unknown[] = []
  const control = { signal: controller.signal, steps,
    retain: (key: string, value: unknown) => { steps[key] = structuredClone(value) },
    progress: (value: unknown) => { progress.push(value) },
  }
  const reply = (prompt: string, contract?: { name: string }) => {
    if (contract?.name === 'storyboard_scene_plan') { calls.push('outline'); return sourceOutline() }
    assert.equal(contract?.name, 'storyboard_shot_batch')
    const properties = (contract as any)?.schema?.properties
    const batch = prompt.includes('本批：') ? JSON.parse(prompt.split('本批：')[1]!) as { scene_id: string; shot_indexes: number[] }
      : { scene_id: properties.scene_id.const, shot_indexes: Array.from({ length: properties.shots.minItems }, (_, index) => properties.shots.items.properties.shot_index.minimum + index) }
    calls.push(`${batch.scene_id}:${batch.shot_indexes.join(',')}`)
    return { scene_id: batch.scene_id, shots: batch.shot_indexes.map(shot_index => ({ shot_index,
      expansion: { image_prompt: `首帧${shot_index}`, video_prompt: `连续动作${shot_index}`, directing: { purpose: `职责${shot_index}` } },
    })) }
  }
  const generate: StructuredGenerator = async (prompt, contract) => JSON.stringify(reply(prompt, contract))
  let finalized = 0
  const options = { namespace: 'initial' as const, prompt: '完整剧情与分镜/运动规则', outlinePrompt: '完整剧情与分镜规则',
    outlineSchema, expansionSchema, generate, control,
    validateOutline(value: z.infer<typeof outlineSchema>) {
      assert.deepEqual(value.scenes.map(scene => scene.scene_id), ['scene-a', 'scene-b'])
      for (const scene of value.scenes) assert.equal(scene.shots.reduce((sum, shot) => sum + shot.duration, 0), scene.scene_duration)
      assert.equal(value.scenes[0]!.shots[0]!.shot_id, 'existing-shot')
    },
    validateBatch(shots: Array<z.infer<typeof compactShot> & z.infer<typeof expansionSchema>>) {
      for (const shot of shots) assert.deepEqual(shot.audio_plan.speech, [`台词${shot.title.slice(2)}`])
    },
    finalize(value: unknown) { finalized++; return fullSchema.parse(value) },
  }
  return { options, calls, progress, reply, controller, steps, finalized: () => finalized }
}
function savedBatchKey(steps: Record<string, unknown>, sceneId: string, offset: number) {
  const entry = Object.entries(steps).find(([key, value]) => key.endsWith(`:${offset}`)
    && (value as { scene_id?: string })?.scene_id === sceneId)
  assert.ok(entry, `missing saved ${sceneId}:${offset} batch`)
  return entry[0]
}

test('unchanged failed recovery is bounded across resumes and never regenerates the outline', async () => {
  const f = fixture(); let recoveries = 0
  const options = { ...f.options,
    validateOutline() { throw Object.assign(new Error('unresolved source'), { code: 'dialogue_source_mismatch' }) },
    async recoverOutline(value: z.infer<typeof outlineSchema>) { recoveries++; return value },
  }
  await assert.rejects(generateStoryboardPlanningBatches(options), /unresolved source/)
  await assert.rejects(generateStoryboardPlanningBatches(options), /unresolved source/)
  assert.equal(recoveries, 1)
  assert.deepEqual(f.calls, ['outline'])
  assert.equal(f.finalized(), 0)
})

test('changing recovery candidates still share a durable finite recovery budget', async () => {
  const f = fixture(); let recoveries = 0
  const options = { ...f.options,
    validateOutline() { throw Object.assign(new Error('still invalid'), { code: 'timing_mismatch' }) },
    async recoverOutline(value: z.infer<typeof outlineSchema>) {
      const next = structuredClone(value); next.scenes[0]!.shots[0]!.prompt = `attempt ${++recoveries}`; return next
    },
  }
  await assert.rejects(generateStoryboardPlanningBatches(options), /still invalid/)
  assert.equal(recoveries, 6)
  const saved = Object.entries(f.steps).find(([key]) => key.endsWith(':outline:unvalidated'))![1] as z.infer<typeof outlineSchema>
  assert.equal(saved.scenes[0]!.shots[0]!.prompt, 'attempt 6')
  await assert.rejects(generateStoryboardPlanningBatches(options), /still invalid/)
  assert.equal(recoveries, 6, 'explicit resume must not reset the recovery ledger')
  assert.deepEqual(f.calls, ['outline'])
})

test('a complete outline locks timing and dialogue while each expansion contains at most two shots', async () => {
  const f = fixture(), result = await generateStoryboardPlanningBatches(f.options)
  assert.deepEqual(f.calls, ['outline', 'scene-a:0,1', 'scene-a:2', 'scene-b:0'])
  assert.equal(f.finalized(), 1)
  assert.equal(Object.keys(f.steps).length, 4)
  assert.equal(result.scenes[0]!.shots[0]!.duration, 5)
  assert.equal(result.scenes[0]!.shots[0]!.shot_id, 'existing-shot')
  assert.deepEqual(result.scenes[0]!.shots[0]!.audio_plan, { speech: ['台词0'] })
  assert.equal(result.scenes[0]!.shots[0]!.image_prompt, '首帧0')
  assert.deepEqual(f.progress, [
    { phase: 'outline', completed_shots: 0, total_shots: 0, recovery: 'none' },
    { phase: 'shots', completed_shots: 0, total_shots: 4, recovery: 'none' },
    { phase: 'shots', completed_shots: 0, total_shots: 4, current_scene_id: 'scene-a', current_shot_index: 0, recovery: 'none' },
    { phase: 'shots', completed_shots: 2, total_shots: 4, current_scene_id: 'scene-a', current_shot_index: 0, recovery: 'none' },
    { phase: 'shots', completed_shots: 2, total_shots: 4, current_scene_id: 'scene-a', current_shot_index: 2, recovery: 'none' },
    { phase: 'shots', completed_shots: 3, total_shots: 4, current_scene_id: 'scene-a', current_shot_index: 2, recovery: 'none' },
    { phase: 'shots', completed_shots: 3, total_shots: 4, current_scene_id: 'scene-b', current_shot_index: 0, recovery: 'none' },
    { phase: 'shots', completed_shots: 4, total_shots: 4, current_scene_id: 'scene-b', current_shot_index: 0, recovery: 'none' },
  ])
})

test('a terminal stream error preserves the validated outline and earlier shots for explicit recovery', async () => {
  const f = fixture()
  f.options.generate = async (prompt, contract) => {
    const value = f.reply(prompt, contract)
    if (f.calls.at(-1) === 'scene-a:2') {
      const error = Object.assign(new TextProviderError('upstream stream disconnected', true, 'stream_read_error', 200), { responseTerminated: true })
      error.raw_output = '{"scene_id":"scene-a","shots":['
      throw error
    }
    return JSON.stringify(value)
  }
  await assert.rejects(generateStoryboardPlanningBatches(f.options), /upstream stream disconnected/)
  assert.deepEqual(f.calls, ['outline', 'scene-a:0,1', 'scene-a:2'])
  assert.equal(Object.keys(f.steps).length, 2, 'incomplete transport text is never checkpointed')
  assert.equal(f.finalized(), 0)
  const resumed = fixture(structuredClone(f.steps))
  const result = await generateStoryboardPlanningBatches(resumed.options)
  assert.deepEqual(resumed.calls, ['scene-a:2', 'scene-b:0'])
  assert.equal(result.scenes.flatMap(scene => scene.shots).length, 4)
  assert.equal(resumed.finalized(), 1)
})

test('invalid duplicate and foreign-scene batches never become checkpoints', async t => {
  for (const mode of ['duplicate', 'foreign'] as const) await t.test(mode, async () => {
    const f = fixture()
    f.options.generate = async (prompt, contract) => {
      const value = f.reply(prompt, contract)
      if ('shots' in value) {
        if (mode === 'foreign') value.scene_id = 'unselected-scene'
        else value.shots[1]!.shot_index = value.shots[0]!.shot_index
      }
      return JSON.stringify(value)
    }
    await assert.rejects(generateStoryboardPlanningBatches(f.options), /不符合 storyboard_shot_batch 契约|必须按本批指定的镜头序号/)
    assert.equal(Object.keys(f.steps).length, 1)
    assert.equal(f.finalized(), 0)
    assert.equal(f.calls.length, mode === 'foreign' ? 3 : 2,
      mode === 'foreign' ? 'schema rejection may use the single bounded format correction' : 'business validation stops the rejected batch without a format correction')
  })
})

test('fresh batches with the correct shot identities are saved in outline order', async () => {
  const f = fixture()
  const expected = await generateStoryboardPlanningBatches(f.options)
  const reversed = fixture()
  reversed.options.generate = async (prompt, contract) => {
    const value = reversed.reply(prompt, contract)
    if ('shots' in value) value.shots.reverse()
    return JSON.stringify(value)
  }
  assert.deepEqual(await generateStoryboardPlanningBatches(reversed.options), expected)
  const retained = reversed.steps[savedBatchKey(reversed.steps, 'scene-a', 0)] as { shots: Array<{ shot_index: number }> }
  assert.deepEqual(retained.shots.map(shot => shot.shot_index), [0, 1])
})

test('even a relaxed expansion schema cannot overwrite locked outline fields', async () => {
  const f = fixture()
  await assert.rejects(generateStoryboardPlanningBatches({ ...f.options, expansionSchema: expansionSchema.passthrough(),
    generate: async (prompt, contract) => {
      const value = f.reply(prompt, contract)
      if ('shots' in value) Object.assign(value.shots[0]!.expansion, { duration: 30, audio_plan: { speech: ['新增台词'] } })
      return JSON.stringify(value)
    },
  }), /扩写不能覆盖大纲/)
  assert.equal(Object.keys(f.steps).length, 1)
})

test('semantic source validation rejects the outline before expansion and revalidates saved outlines', async () => {
  const f = fixture()
  await assert.rejects(generateStoryboardPlanningBatches({ ...f.options,
    validateOutline: () => { throw new Error('台词没有原文来源') },
  }), /台词没有原文来源/)
  assert.deepEqual(f.calls, ['outline'])
  assert.equal(Object.keys(f.steps).length, 0)
  const accepted = fixture()
  await generateStoryboardPlanningBatches(accepted.options)
  const restored = fixture(accepted.steps)
  await assert.rejects(generateStoryboardPlanningBatches({ ...restored.options,
    validateOutline: () => { throw new Error('恢复时来源校验失败') },
  }), /恢复时来源校验失败/)
  assert.deepEqual(restored.calls, [], 'saved source failures cannot dispatch more model requests')
})

test('saved batches receive semantic validation again before later batches can run', async () => {
  const f = fixture()
  f.options.generate = async (prompt, contract) => {
    const value = f.reply(prompt, contract)
    if (f.calls.at(-1) === 'scene-a:2') throw new Error('interrupted')
    return JSON.stringify(value)
  }
  await assert.rejects(generateStoryboardPlanningBatches(f.options), /interrupted/)
  const resumed = fixture(f.steps)
  await assert.rejects(generateStoryboardPlanningBatches({ ...resumed.options,
    validateBatch: () => { throw new Error('已保存镜头不满足来源契约') },
  }), /已保存镜头不满足来源契约/)
  assert.deepEqual(resumed.calls, [])
})

test('cancellation retains only complete batches and recovery does not repeat them', async () => {
  const f = fixture()
  const retain = f.options.control.retain
  f.options.control.retain = (key, value) => {
    retain(key, value)
    if (Object.keys(f.steps).length === 2) f.controller.abort(new Error('creator cancelled'))
  }
  await assert.rejects(generateStoryboardPlanningBatches(f.options), /creator cancelled/)
  assert.deepEqual(f.calls, ['outline', 'scene-a:0,1'])
  const resumed = fixture(f.steps)
  await generateStoryboardPlanningBatches(resumed.options)
  assert.deepEqual(resumed.calls, ['scene-a:2', 'scene-b:0'])
})

test('repair, task prompt, outline prompt and schema changes never borrow initial batch checkpoints', async () => {
  const f = fixture()
  await generateStoryboardPlanningBatches(f.options)
  for (const changed of [
    { namespace: 'repair' as const }, { prompt: '已修订运动规则' }, { outlinePrompt: '已修订分镜规则' },
    { expansionSchema: expansionSchema.describe('new contract revision') },
  ]) for (const batchSize of [2, 1] as const) {
    const resumed = fixture(structuredClone(f.steps))
    await generateStoryboardPlanningBatches({ ...resumed.options, ...changed, batchSize })
    assert.deepEqual(resumed.calls, batchSize === 1
      ? ['outline', 'scene-a:0', 'scene-a:1', 'scene-a:2', 'scene-b:0']
      : ['outline', 'scene-a:0,1', 'scene-a:2', 'scene-b:0'])
  }
})

test('full-plan validation remains mandatory after all batches complete', async () => {
  const f = fixture()
  await assert.rejects(generateStoryboardPlanningBatches({ ...f.options,
    finalize: () => { throw new Error('最终完整方案未通过连续性约束') },
  }), /最终完整方案未通过连续性约束/)
  assert.equal(Object.keys(f.steps).length, 4, 'complete batches survive a final validation failure for diagnosis')
  assert.equal(f.calls.length, 4)
})


test('single-shot expansion reuses a validated outline and never replays a completed shot after failure', async () => {
  const f = fixture()
  const calls: string[] = []
  const options = { ...f.options, batchSize: 1 as const, structuralRepair: true, generate: async (prompt: string, contract?: any) => {
    const result = f.reply(prompt, contract)
    calls.push(f.calls.at(-1)!)
    if (calls.at(-1) === 'scene-a:1') {
      throw Object.assign(new TextProviderError('Upstream request failed', true, 'api_error', 200), {
        delivery: 'accepted', responseTerminated: true,
      })
    }
    if (contract?.name === 'storyboard_scene_plan') assert.match(prompt, /anchors、blocking、axis、dramatic_progression、sound/)
    else assert.equal((result as any).shots.length, 1)
    return JSON.stringify(result)
  } }
  await assert.rejects(generateStoryboardPlanningBatches(options), /Upstream request failed/)
  assert.deepEqual(calls, ['outline', 'scene-a:0', 'scene-a:1'])
  const resumed = fixture(structuredClone(f.steps))
  const result = await generateStoryboardPlanningBatches({ ...resumed.options, batchSize: 1, structuralRepair: true })
  assert.deepEqual(resumed.calls, ['scene-a:1', 'scene-a:2', 'scene-b:0'])
  assert.equal(result.scenes.flatMap(scene => scene.shots).length, 4)
})

test('single-shot expansion with an unterminated response preserves dispatch intent across resumes', async () => {
  const f = fixture()
  const options = { ...f.options, batchSize: 1 as const, structuralRepair: true,
    async generate(prompt: string, contract?: Parameters<StructuredGenerator>[1]) {
      const value = f.reply(prompt, contract)
      if (f.calls.at(-1) === 'scene-a:1') {
        throw Object.assign(new TextProviderError('stream disconnected', true, 'stream_read_error', 200), {
          delivery: 'output_started', raw_output: '{"scene_id":"scene-a","shots":[',
        })
      }
      return JSON.stringify(value)
    },
  }
  await assert.rejects(generateStoryboardPlanningBatches(options), { code: 'structured_initial_delivery_pending' })
  const resumed = fixture(structuredClone(f.steps))
  await assert.rejects(generateStoryboardPlanningBatches({ ...resumed.options, batchSize: 1, structuralRepair: true }),
    { code: 'structured_initial_delivery_pending' })
  assert.deepEqual(f.calls, ['outline', 'scene-a:0', 'scene-a:1'])
  assert.deepEqual(resumed.calls, [])
})

test('single-shot recovery validates legacy pairs and retains every paid shot without a model request', async () => {
  const legacy = fixture(), expected = await generateStoryboardPlanningBatches(legacy.options)
  const original = structuredClone(legacy.steps), resumed = fixture(structuredClone(legacy.steps))
  const checks: Array<[string, number, number]> = []
  const result = await generateStoryboardPlanningBatches({ ...resumed.options, batchSize: 1,
    validateBatch(shots, scene, offset) {
      resumed.options.validateBatch(shots)
      checks.push([scene.scene_id, offset, shots.length])
    },
  })
  assert.deepEqual(resumed.calls, [])
  assert.deepEqual(result, expected)
  assert.deepEqual(checks.slice(0, 3), [['scene-a', 0, 2], ['scene-a', 2, 1], ['scene-b', 0, 1]])
  const singles = Object.entries(resumed.steps).filter(([key]) => key.endsWith(':single'))
  assert.equal(singles.length, 4, 'legacy pairs and odd scene tails become durable single-shot checkpoints')
  assert.ok(singles.every(([, value]) => (value as { shots: unknown[] }).shots.length === 1))
  for (const [key, value] of Object.entries(original)) assert.deepEqual(resumed.steps[key], value)
  const again = fixture(structuredClone(resumed.steps))
  assert.deepEqual(await generateStoryboardPlanningBatches({ ...again.options, batchSize: 1 }), expected)
  assert.deepEqual(again.calls, [])
})

test('partly completed legacy runs reuse the paid pair and request only the missing single shots', async () => {
  const legacy = fixture()
  legacy.options.generate = async (prompt, contract) => {
    const value = legacy.reply(prompt, contract)
    if (legacy.calls.at(-1) === 'scene-a:2') throw new Error('legacy run stopped')
    return JSON.stringify(value)
  }
  await assert.rejects(generateStoryboardPlanningBatches(legacy.options), /legacy run stopped/)
  const resumed = fixture(structuredClone(legacy.steps))
  await generateStoryboardPlanningBatches({ ...resumed.options, batchSize: 1 })
  assert.deepEqual(resumed.calls, ['scene-a:2', 'scene-b:0'])
  assert.equal(Object.keys(resumed.steps).filter(key => key.endsWith(':single')).length, 4)
})

test('a newer single-shot checkpoint wins while its missing sibling is restored from the legacy pair', async () => {
  const legacy = fixture()
  await generateStoryboardPlanningBatches(legacy.options)
  const modern = fixture()
  modern.options.generate = async (prompt, contract) => {
    const value = modern.reply(prompt, contract)
    if (modern.calls.at(-1) === 'scene-a:1') throw new Error('single-shot run stopped')
    if ('shots' in value) value.shots[0]!.expansion.image_prompt = '更新并已验收的单镜首帧'
    return JSON.stringify(value)
  }
  await assert.rejects(generateStoryboardPlanningBatches({ ...modern.options, batchSize: 1 }), /single-shot run stopped/)
  const resumed = fixture({ ...structuredClone(legacy.steps), ...structuredClone(modern.steps) })
  const result = await generateStoryboardPlanningBatches({ ...resumed.options, batchSize: 1 })
  assert.deepEqual(resumed.calls, [])
  assert.equal(result.scenes[0]!.shots[0]!.image_prompt, '更新并已验收的单镜首帧')
  assert.equal(result.scenes[0]!.shots[1]!.image_prompt, '首帧1')
})

test('cancelling legacy migration retains only complete single shots and recovery still makes no paid request', async () => {
  const legacy = fixture()
  const expected = await generateStoryboardPlanningBatches(legacy.options)
  const interrupted = fixture(structuredClone(legacy.steps)), retain = interrupted.options.control.retain
  interrupted.options.control.retain = (key, value) => {
    retain(key, value)
    if (key.endsWith(':single')) interrupted.controller.abort(new Error('migration cancelled'))
  }
  await assert.rejects(generateStoryboardPlanningBatches({ ...interrupted.options, batchSize: 1 }), /migration cancelled/)
  assert.deepEqual(interrupted.calls, [])
  assert.equal(Object.keys(interrupted.steps).filter(key => key.endsWith(':single')).length, 1)
  const resumed = fixture(structuredClone(interrupted.steps))
  assert.deepEqual(await generateStoryboardPlanningBatches({ ...resumed.options, batchSize: 1 }), expected)
  assert.deepEqual(resumed.calls, [])
})

test('corrupt legacy pairs fail strict shape, order and semantic checks before any new expansion request', async t => {
  const legacy = fixture()
  await generateStoryboardPlanningBatches(legacy.options)
  for (const mode of ['type', 'extra', 'missing', 'duplicate', 'reordered', 'foreign', 'locked', 'semantic', 'later'] as const) {
    await t.test(mode, async () => {
      const resumed = fixture(structuredClone(legacy.steps))
      const key = savedBatchKey(resumed.steps, 'scene-a', mode === 'later' ? 2 : 0)
      const value = resumed.steps[key] as { scene_id: string; shots: Array<{ shot_index: number; expansion: z.infer<typeof expansionSchema> }> }
      if (mode === 'type' || mode === 'later') Object.assign(value.shots[0]!.expansion, { video_prompt: 42 })
      if (mode === 'extra') Object.assign(value, { extra: 'unexpected' })
      if (mode === 'missing') value.shots.pop()
      if (mode === 'duplicate') value.shots[1]!.shot_index = 0
      if (mode === 'reordered') value.shots.reverse()
      if (mode === 'foreign') value.scene_id = 'another-scene'
      if (mode === 'locked') Object.assign(value.shots[0]!.expansion, { duration: 30 })
      if (mode === 'semantic') value.shots[1]!.expansion.video_prompt = '违反来源约束'
      if (mode === 'later') delete resumed.steps[savedBatchKey(resumed.steps, 'scene-a', 0)]
      await assert.rejects(generateStoryboardPlanningBatches({ ...resumed.options, batchSize: 1,
        validateBatch(shots) {
          resumed.options.validateBatch(shots)
          if (shots.some(shot => shot.video_prompt === '违反来源约束')) throw new Error('旧镜头来源校验失败')
        },
      }))
      assert.deepEqual(resumed.calls, [], 'damaged saved work is never silently replaced by paid generation')
      assert.equal(Object.keys(resumed.steps).filter(key => key.endsWith(':single')).length, 0)
      assert.equal(resumed.finalized(), 0)
    })
  }
})

test('legacy pairs from another outline cannot supply expansions even when the prompt prefix matches', async () => {
  const legacy = fixture()
  await generateStoryboardPlanningBatches(legacy.options)
  const resumed = fixture(structuredClone(legacy.steps))
  const outlineKey = Object.keys(resumed.steps).find(key => key.endsWith(':outline'))!
  const outline = resumed.steps[outlineKey] as z.infer<typeof outlineSchema>
  outline.scenes[0]!.scene_direction.axis = '已重新确认的东侧轴线'
  await generateStoryboardPlanningBatches({ ...resumed.options, batchSize: 1 })
  assert.deepEqual(resumed.calls, ['scene-a:0', 'scene-a:1', 'scene-a:2', 'scene-b:0'])
})

test('a repaired scene boundary invalidates the next scene first shot and keeps only matching paid contexts', async () => {
  const f = fixture()
  const expansionPrompt = (scene: z.infer<typeof outlineSchema>['scenes'][number], offset: number, count: number, outline: z.infer<typeof outlineSchema>) => {
    const sequence = outline.scenes.flatMap(item => item.shots.map((shot, shot_index) => ({ scene_id: item.scene_id, shot_index, shot })))
    const start = sequence.findIndex(item => item.scene_id === scene.scene_id && item.shot_index === offset)
    return JSON.stringify({ scene_direction: scene.scene_direction, shot_window: sequence.slice(Math.max(0, start - 1), start + count + 1) })
  }
  const options = { ...f.options, batchSize: 1 as const, expansionPrompt }
  await generateStoryboardPlanningBatches(options)
  f.calls.length = 0
  const revised = await generateStoryboardPlanningBatches({ ...options, resolveOutline: async outline => {
    const result = structuredClone(outline); result.scenes[0]!.shots[2]!.prompt = '已修正跨场交接动作'; return result
  } })
  assert.deepEqual(f.calls, ['scene-a:1', 'scene-a:2', 'scene-b:0'])
  assert.equal(revised.scenes[0]!.shots[0]!.image_prompt, '首帧0')
})

test('default expansion includes the full outline so any repaired outline change invalidates its old paid contexts', async () => {
  const f = fixture(), options = { ...f.options, batchSize: 1 as const }
  await generateStoryboardPlanningBatches(options); f.calls.length = 0
  await generateStoryboardPlanningBatches({ ...options, resolveOutline: async outline => {
    const result = structuredClone(outline); result.scenes[0]!.shots[2]!.prompt = '新的交接动作'; return result
  } })
  assert.deepEqual(f.calls, ['scene-a:0', 'scene-a:1', 'scene-a:2', 'scene-b:0'])
})

test('a dialogue-only recovery never regenerates the complete outline and keeps expanded units on resume', async () => {
  const f = fixture(); let recovered = false, recoveries = 0, failExpansion = true
  const options = { ...f.options,
    validateOutline(value: z.infer<typeof outlineSchema>) {
      f.options.validateOutline(value)
      if (!recovered) throw Object.assign(new Error('台词来源不符'), { code: 'dialogue_source_mismatch', statusCode: 422 })
    },
    async recoverOutline(value: z.infer<typeof outlineSchema>) { recoveries++; recovered = true; return value },
    generate: async (prompt: string, contract?: import('../src/modules/generation/model-output.js').OutputContract) => {
      const value = f.reply(prompt, contract)
      if (f.calls.at(-1) === 'scene-a:2' && failExpansion) throw Object.assign(new Error('test stopped expansion'), { statusCode: 409 })
      return JSON.stringify(value)
    },
  }
  await assert.rejects(generateStoryboardPlanningBatches(options), /test stopped expansion/)
  assert.equal(recoveries, 1); assert.equal(f.calls.filter(call => call === 'outline').length, 1)
  failExpansion = false
  const result = await generateStoryboardPlanningBatches(options)
  assert.equal(result.scenes.length, 2)
  assert.equal(f.calls.filter(call => call === 'outline').length, 1)
  assert.equal(f.calls.filter(call => call === 'scene-a:0,1').length, 1)
  assert.equal(recoveries, 1)
})


test('native batch prompt explicitly names the complete root envelope and locked identities', async () => {
  const f = fixture()
  await generateStoryboardPlanningBatches({ ...f.options, batchSize: 1, generate: async (prompt, contract) => {
    if (contract?.name === 'storyboard_shot_batch') {
      assert.match(prompt, /scene_id.*shots.*shot_index.*expansion/s)
      assert.match(prompt, /JSON根对象/)
    }
    return JSON.stringify(f.reply(prompt, contract))
  } })
})


test('one duration-type repair retains original and patch, trims legally, and omits unrelated source context', async () => {
  const f = fixture(), initial: any = sourceOutline(), source = 'UNRELATED_GLOBAL_SOURCE'.repeat(1000)
  initial.scenes[0].scene_duration = '15'; initial.scenes[0].shots[0].title = ' 镜头0 '
  const normalized = outlineSchema.extend({ scenes: z.array(outlineSchema.shape.scenes.element.extend({
    shots: z.array(compactShot.extend({ title: z.string().trim() })) })) })
  let initialCalls = 0, patchCalls = 0
  const options = { ...f.options, outlineSchema: normalized, structuralRepair: true, outlinePrompt: source,
    generate: async (prompt: string, contract?: { name: string }) => {
      if (contract?.name === 'storyboard_scene_plan') { initialCalls++; return JSON.stringify(initial) }
      if (contract?.name === 'storyboard_scene_plan_structure_repair') {
        patchCalls++
        assert.ok(!prompt.includes(source)); assert.ok(!prompt.includes('原候选仅供修复上下文'))
        assert.ok(prompt.includes('shot_durations')); assert.ok(prompt.length < source.length / 2)
        return JSON.stringify({ repairs: { repair_0: 15 } })
      }
      return JSON.stringify(f.reply(prompt, contract))
    } }
  const result = await generateStoryboardPlanningBatches(options)
  assert.equal(result.scenes[0]!.scene_duration, 15); assert.equal(result.scenes[0]!.shots[0]!.title, '镜头0')
  assert.equal(initialCalls, 1); assert.equal(patchCalls, 1)
  const saved: any = Object.entries(f.steps).find(([key]) => key.endsWith(':structured_output:v1'))![1]
  assert.deepEqual(JSON.parse(saved.original_raw), initial)
  assert.deepEqual(JSON.parse(saved.correction.raw), { repairs: { repair_0: 15 } })
  assert.ok(saved.structural_repair.changes.some((change: any) => change.source === 'schema_normalization'))
  const resumed = fixture(structuredClone(f.steps))
  await generateStoryboardPlanningBatches({ ...options, control: resumed.options.control, generate: async () => assert.fail('all paid work is retained') })
})

test('failed duration patch retains full private outputs and repeat entry makes no new requests', async () => {
  const f = fixture(), initial: any = sourceOutline(); initial.scenes[0].scene_duration = '15'
  let calls = 0
  const options = { ...f.options, structuralRepair: true, generate: async () => JSON.stringify(++calls === 1 ? initial : { repairs: { repair_0: 'not numeric' } }) }
  await assert.rejects(generateStoryboardPlanningBatches(options), { code: 'structural_patch_contract' })
  const saved: any = Object.entries(f.steps).find(([key]) => key.endsWith(':structured_output:v1'))![1]
  assert.deepEqual(JSON.parse(saved.original_raw), initial)
  assert.deepEqual(JSON.parse(saved.correction.raw), { repairs: { repair_0: 'not numeric' } })
  assert.equal(saved.structural_repair.failure_code, 'structural_patch_contract')
  const resumed = fixture(structuredClone(f.steps))
  await assert.rejects(generateStoryboardPlanningBatches({ ...options, control: resumed.options.control,
    generate: async () => assert.fail('failed patch must replay locally') }), { code: 'structural_patch_contract' })
  assert.equal(calls, 2)
  assert.ok(!Object.keys(f.steps).some(key => key.endsWith(':outline')), 'invalid private candidate is never promoted to a validated outline')
})

test('missing duration value retains necessary business context instead of assuming a numeric conversion', async () => {
  const f = fixture(), initial: any = sourceOutline(); delete initial.scenes[0].scene_duration
  const source = 'NECESSARY_TIMING_POLICY_AND_SOURCE', prompts: string[] = []
  await generateStoryboardPlanningBatches({ ...f.options, structuralRepair: true, outlinePrompt: source,
    generate: async (prompt, contract) => {
      prompts.push(prompt)
      if (contract?.name === 'storyboard_scene_plan') return JSON.stringify(initial)
      if (contract?.name === 'storyboard_scene_plan_structure_repair') { assert.ok(prompt.includes(source)); return JSON.stringify({ repairs: { repair_0: 15 } }) }
      return JSON.stringify(f.reply(prompt, contract))
    } })
  assert.ok(prompts.length > 2)
})


test('short numeric-type correction cannot change the numeric value while business context is omitted', async () => {
  const f = fixture(), initial: any = sourceOutline(); initial.scenes[0].scene_duration = '15'
  let calls = 0
  await assert.rejects(generateStoryboardPlanningBatches({ ...f.options, structuralRepair: true,
    generate: async (_prompt, contract) => {
      if (++calls === 1) return JSON.stringify(initial)
      assert.equal(contract!.name, 'storyboard_scene_plan_structure_repair')
      assert.equal((contract!.schema.properties as any).repairs.properties.repair_0.const, 15)
      return JSON.stringify({ repairs: { repair_0: 16 } })
    } }), { code: 'structural_patch_contract' })
  assert.equal(calls, 2)
})
