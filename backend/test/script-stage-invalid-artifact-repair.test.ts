import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TextOutputLimitError, TextProviderError } from '../src/infrastructure/providers/text-errors.js'
import { createGenerationSteps, type GenerationCheckpoint } from '../src/modules/script/script-generation-steps.js'
import { generateStageDraftWithContinuation, stageContinuationStateSchema } from '../src/modules/script/script-stage-continuation.js'
import { hasRetainedGenerationWork } from '../src/modules/script/script-workflow-context.js'
import { workflowRequest } from '../src/modules/script/script-workflow.js'

const request = workflowRequest.parse({ stage: 'props', artifact_types: ['props', 'prop_functions', 'prop_visuals', 'prop_continuity'] })
const prompt = '完整原任务：全剧道具设计，沿用已确认总纲，真官印缺角与代神册的姓名规则不得改变；仅修字段，不重新创作正文。'
const retained = [
  { artifact_type: 'props', title: '全剧道具清单', content: '真官印、代神册均来自已确认原文，清单正文不得重写。' },
  { artifact_type: 'prop_functions', title: '道具功能与规则', content: '真官印缺角可辨真伪；代神册翻页时显出姓名。' },
  { artifact_type: 'prop_continuity', title: '归属与状态流转', content: '真官印由陆照保管，验明后归还；姓名仍留在册中。' },
]
const invalid = {
  artifact_type: 'prop_visuals', type: 'prop_visuals', status: 'RAW_STATUS_MUST_SURVIVE',
  content: '\n## 真官印\nUNREPAIRED_PROP_TEXT：方形铜印缺一角，铜绿发亮。\n',
}
const repaired = { artifact_type: 'prop_visuals', title: '外观与辨识', content: invalid.content.trim() }
const mixed = (item: unknown = invalid) => JSON.stringify({ artifacts: [retained[0], item, ...retained.slice(1)], scenes: [] })
const is422 = (error: unknown) => {
  assert.ok(error instanceof Error)
  assert.equal((error as Error & { statusCode?: number }).statusCode, 422)
  return true
}

function workspace() {
  let checkpoint: GenerationCheckpoint = { steps: {} }
  return {
    runner: () => createGenerationSteps({ checkpoint, save: value => { checkpoint = structuredClone(value) } }),
    get: () => checkpoint,
  }
}
for (const wire of ['plain', 'streamed', 'fenced']) test(`${wire} artifacts accept redundant save fields locally`, async () => {
  const store = workspace()
  let calls = 0
  const draft = await generateStageDraftWithContinuation(request, prompt, async (_text, contract, onPartial) => {
    calls++
    assert.equal(contract?.name, 'workflow_draft')
    const raw = wire === 'fenced' ? '```json\n' + mixed() + '\n```' : mixed()
    if (wire === 'streamed') onPartial?.(raw)
    return raw
  }, { steps: store.runner() })
  assert.equal(calls, 1)
  assert.deepEqual(draft.artifacts.filter(item => item.artifact_type !== 'prop_visuals'), retained)
  assert.deepEqual(draft.artifacts.find(item => item.artifact_type === 'prop_visuals'), repaired)
  assert.deepEqual(store.get().steps, {})
})

test('old pending full documents are restored without calling the generator', async () => {
  const store = workspace()
  store.runner().retain('draft:stream:state', '旧版待修文档', { strategy: 'stage-semantic-stream-v1', request, prompt },
    { version: 1, round: 1, initialEnded: true, artifacts: retained, scenes: [], blocks: [], target: null, mode: 'document',
      noProgress: 0, initialComplete: true, pendingArtifacts: [{ candidate_id: 'artifact:1', artifact_type: 'prop_visuals', original: invalid }] },
    value => stageContinuationStateSchema.parse(value))
  const draft = await generateStageDraftWithContinuation(request, prompt, async () => assert.fail('the document is already complete'),
    { steps: store.runner() })
  assert.deepEqual(draft.artifacts.find(item => item.artifact_type === 'prop_visuals'), repaired)
  assert.deepEqual(draft.artifacts.filter(item => item.artifact_type !== 'prop_visuals'), retained)
})

for (const [reason, item] of [
  ['out-of-stage document', { ...invalid, artifact_type: 'characters', type: 'characters' }],
  ['duplicate known document type', { ...invalid, artifact_type: 'props', type: 'props' }],
  ['conflicting document type aliases', { ...invalid, type: 'prop_functions' }],
  ['foreign source version', { ...invalid, source_version: 'old-version' }],
  ['non-string document content', { ...invalid, content: null }],
] as const) test(`a malformed ${reason} is rejected before targeted repair`, async () => {
  const store = workspace()
  let calls = 0
  await assert.rejects(generateStageDraftWithContinuation(request, prompt, async (_text, _contract, onPartial) => {
    calls++
    onPartial?.('{"artifacts":[' + retained.map(value => JSON.stringify(value)).join(',') + ',')
    return JSON.stringify({ artifacts: [...retained, item], scenes: [] })
  }, { steps: store.runner() }), is422)
  assert.equal(calls, 1, 'known identity conflicts cannot be offered to a repair model')
  const state = store.get().steps['draft:stream:state']!.value as { artifacts: unknown[] }
  assert.deepEqual(state.artifacts, retained)
})

test('a disconnect after receipt keeps normalized documents in the streaming checkpoint', async () => {
  const store = workspace()
  await assert.rejects(generateStageDraftWithContinuation(request, prompt, async (_text, _contract, onPartial) => {
    const partial = '{"artifacts":[' + JSON.stringify(invalid) + ','
    onPartial?.(partial)
    throw new TextProviderError('disconnect after complete document', true, 'ECONNRESET')
  }, { steps: store.runner() }), { code: 'stage_stream_interrupted' })
  const state = stageContinuationStateSchema.parse(store.get().steps['draft:stream:state']!.value)
  assert.deepEqual(state.artifacts, [repaired])
  assert.deepEqual(state.pendingArtifacts, [])
})

for (const [reason, item] of [
  ['foreign scene scope', { ...invalid, source_scene_id: 'other-scene' }],
  ['conflicting type alias', { ...invalid, type: 'prop_functions' }],
] as const) test(`a sole complete artifact with ${reason} is blocked in one call and counts as retained work`, async () => {
  const store = workspace()
  let calls = 0
  await assert.rejects(generateStageDraftWithContinuation(request, prompt, async () => {
    calls++
    return JSON.stringify({ artifacts: [item], scenes: [] })
  }, { steps: store.runner() }), is422)
  assert.equal(calls, 1, 'a blocked first artifact must not trigger generic format correction or semantic generation')
  const state = store.get().steps['draft:stream:state']!.value as { artifacts: unknown[]; scenes: unknown[]; blocks: unknown[]; pendingArtifacts: unknown[] }
  assert.deepEqual(state.artifacts, [])
  assert.deepEqual(state.scenes, [])
  assert.deepEqual(state.blocks, [])
  assert.deepEqual(state.pendingArtifacts, [])
  assert.match(JSON.stringify(state), /UNREPAIRED_PROP_TEXT/)
  assert.equal(hasRetainedGenerationWork(store.get()), true, 'blocked-only prose keeps its original prompt and checkpoint identity')
})

test('a mixed blocked artifact remains in the checkpoint and same-prompt resume cannot skip it as a missing document', async () => {
  const store = workspace()
  const blocked = { ...invalid, source_version: 'BLOCKED_CREATIVE_DATA' }
  let calls = 0
  await assert.rejects(generateStageDraftWithContinuation(request, prompt, async (_text, _contract, onPartial) => {
    calls++
    onPartial?.(mixed(blocked))
    return mixed(blocked)
  }, { steps: store.runner() }), is422)
  assert.equal(calls, 1)
  const checkpoint = store.get()
  const state = checkpoint.steps['draft:stream:state']!.value as { artifacts: unknown[] }
  assert.deepEqual(state.artifacts, retained)
  assert.match(JSON.stringify(checkpoint), /BLOCKED_CREATIVE_DATA/)
  assert.equal(hasRetainedGenerationWork(checkpoint), true)

  let resumedCalls = 0
  await assert.rejects(generateStageDraftWithContinuation(request, prompt, async () => {
    resumedCalls++
    return '{}'
  }, { steps: store.runner() }), is422)
  assert.equal(resumedCalls, 0, 'unrepairable creative data cannot become an invitation to regenerate its missing column')
  assert.match(JSON.stringify(store.get()), /BLOCKED_CREATIVE_DATA/)
})

const episodeRequest = workflowRequest.parse({ stage: 'episode', episode_number: 3 })
const episodeContent = '## 场一：验印\n陆照发现铜印缺角，印纹与原册一致。\n\n## 场二：归还\n陆照验明真伪后将铜印交还。'
const invalidEpisodeArtifact = { artifact_type: 'episode_script', type: 'episode_script', content: episodeContent, status: 'EPISODE_RAW_TO_REPAIR' }
const repairedEpisodeArtifact = { artifact_type: 'episode_script', title: '第3集：验印归还', content: episodeContent }
const episodeScenes = [
  { heading: '场一：验印', location: '院门', time_of_day: '日', characters: '陆照', action: '对照原册，发现铜印缺角。', dialogue: '印纹与原册一致。', narration: '', duration: 10 },
  { heading: '场二：归还', location: '院门', time_of_day: '日', characters: '陆照', action: '验明真伪后将铜印交还。', dialogue: '铜印应归还。', narration: '', duration: 10 },
]

test('a complete episode envelope with a repairable artifact and valid scenes is accepted locally', async () => {
  const store = workspace()
  let calls = 0
  const draft = await generateStageDraftWithContinuation(episodeRequest, prompt, async (_text, contract, onPartial) => {
    calls++
    if (calls === 1) {
      const raw = JSON.stringify({ artifacts: [invalidEpisodeArtifact], scenes: episodeScenes })
      onPartial?.(raw)
      return raw
    }
    assert.fail('field normalization must not call the provider')
  }, { steps: store.runner() })
  assert.equal(calls, 1)
  assert.deepEqual(draft.artifacts, [{ ...repairedEpisodeArtifact, title: '分集正文' }])
  assert.deepEqual(draft.scenes, episodeScenes)
  assert.deepEqual(store.get().steps, {})
})

test('a truncated episode still continues its missing scenes after accepting the retained complete artifact', async () => {
  const store = workspace()
  let calls = 0
  const draft = await generateStageDraftWithContinuation(episodeRequest, prompt, async (text, contract, onPartial) => {
    calls++
    if (calls === 1) {
      const raw = '{"artifacts":[' + JSON.stringify(invalidEpisodeArtifact) + '],"scenes":[' + JSON.stringify(episodeScenes[0]) + ',{"heading":"场二：未闭合'
      onPartial?.(raw)
      throw new TextOutputLimitError(raw, 'length')
    }
    assert.equal(calls, 2)
    assert.equal(contract?.name, 'script_stage_blocks')
    assert.match(text, /模式：scenes/)
    assert.ok(text.includes(JSON.stringify(episodeScenes[0])))
    return JSON.stringify({ blocks: [{ id: 'scene:2', title: repairedEpisodeArtifact.title, content: '', scenes: [episodeScenes[1]] }], complete: true })
  }, { steps: store.runner() })
  assert.equal(calls, 2)
  assert.deepEqual(draft.artifacts, [{ ...repairedEpisodeArtifact, title: '分集正文' }])
  assert.deepEqual(draft.scenes, episodeScenes)
  assert.deepEqual(store.get().steps, {})
})

test('an illegal second source scene survives failure and cannot disappear after pending artifact repair on resume', async () => {
  const store = workspace()
  const illegalScene = { ...episodeScenes[1], source_scene_id: 'BLOCKED_SECOND_SCENE_MUST_NOT_DISAPPEAR' }
  let calls = 0
  await assert.rejects(generateStageDraftWithContinuation(episodeRequest, prompt, async (_text, _contract, onPartial) => {
    calls++
    const raw = JSON.stringify({ artifacts: [invalidEpisodeArtifact], scenes: [episodeScenes[0], illegalScene] })
    onPartial?.(raw)
    return raw
  }, { steps: store.runner() }), is422)
  assert.equal(calls, 1)
  const checkpoint = store.get()
  const state = checkpoint.steps['draft:stream:state']!.value as { scenes: unknown[] }
  assert.deepEqual(state.scenes, [episodeScenes[0]])
  assert.match(JSON.stringify(checkpoint), /BLOCKED_SECOND_SCENE_MUST_NOT_DISAPPEAR/)
  assert.equal(hasRetainedGenerationWork(checkpoint), true)

  let resumedCalls = 0
  await assert.rejects(generateStageDraftWithContinuation(episodeRequest, prompt, async () => {
    resumedCalls++
    return '{}'
  }, { steps: store.runner() }), is422)
  assert.equal(resumedCalls, 0, 'a blocked scene prevents repairing the artifact and accepting only the earlier scene prefix')
  assert.match(JSON.stringify(store.get()), /BLOCKED_SECOND_SCENE_MUST_NOT_DISAPPEAR/)
})

for (const [reason, item] of [
  ['out-of-stage document', { artifact_type: 'characters', title: '越阶段人物档案', content: 'BLOCKED_TERMINAL_ARTIFACT：人物档案不属于道具阶段。' }],
  ['duplicate document type', { ...retained[0], content: 'BLOCKED_TERMINAL_ARTIFACT：重复清单还改写了真官印归属。' }],
] as const) test(`a terminal ${reason} rejection stays blocked instead of resuming missing columns`, async () => {
  const store = workspace()
  let calls = 0
  await assert.rejects(generateStageDraftWithContinuation(request, prompt, async (_text, _contract, onPartial) => {
    calls++
    onPartial?.('{"artifacts":[' + retained.map(value => JSON.stringify(value)).join(',') + ',')
    return JSON.stringify({ artifacts: [...retained, item], scenes: [] })
  }, { steps: store.runner() }), is422)
  assert.equal(calls, 1)
  const state = store.get().steps['draft:stream:state']!.value as { artifacts: unknown[] }
  assert.deepEqual(state.artifacts, retained)
  assert.match(JSON.stringify(store.get()), /BLOCKED_TERMINAL_ARTIFACT/)

  let resumedCalls = 0
  await assert.rejects(generateStageDraftWithContinuation(request, prompt, async () => {
    resumedCalls++
    return JSON.stringify({ blocks: [{ id: 'visual:replacement', title: repaired.title, content: repaired.content, scenes: [] }], complete: true })
  }, { steps: store.runner() }), is422)
  assert.equal(resumedCalls, 0)
  assert.match(JSON.stringify(store.get()), /BLOCKED_TERMINAL_ARTIFACT/)
})

test('a checkpoint containing only a blocked scene still counts as retained generation work', async () => {
  const store = workspace()
  const illegalScene = { ...episodeScenes[0], source_scene_id: 'BLOCKED_SCENE_ONLY_ORIGINAL' }
  let calls = 0
  await assert.rejects(generateStageDraftWithContinuation(episodeRequest, prompt, async () => {
    calls++
    return JSON.stringify({ artifacts: [], scenes: [illegalScene] })
  }, { steps: store.runner() }), is422)
  assert.equal(calls, 1)
  const state = store.get().steps['draft:stream:state']!.value as {
    artifacts: unknown[]; scenes: unknown[]; blocks: unknown[]; pendingArtifacts: unknown[]; blockedArtifacts: unknown[]
  }
  assert.deepEqual(state.artifacts, [])
  assert.deepEqual(state.scenes, [])
  assert.deepEqual(state.blocks, [])
  assert.deepEqual(state.pendingArtifacts, [])
  assert.deepEqual(state.blockedArtifacts, [])
  assert.match(JSON.stringify(state), /BLOCKED_SCENE_ONLY_ORIGINAL/)
  assert.equal(hasRetainedGenerationWork(store.get()), true, 'a blocked scene retains the original prompt even without accepted documents or scene prefixes')
})

test('a closed illegal scene in a partial episode stream blocks before a later transport disconnect and remains blocked on resume', async () => {
  const store = workspace()
  const illegalScene = { ...episodeScenes[1], source_scene_id: 'STREAMED_BLOCKED_SECOND_SCENE_ORIGINAL' }
  let calls = 0
  await assert.rejects(generateStageDraftWithContinuation(episodeRequest, prompt, async (_text, _contract, onPartial) => {
    calls++
    const partial = '{"artifacts":[' + JSON.stringify(invalidEpisodeArtifact) + '],"scenes":[' +
      JSON.stringify(episodeScenes[0]) + ',' + JSON.stringify(illegalScene) + ','
    onPartial?.(partial)
    throw new TextProviderError('disconnect after the closed illegal second scene', true, 'ECONNRESET')
  }, { steps: store.runner() }), is422)
  assert.equal(calls, 1)
  const checkpoint = store.get()
  const state = checkpoint.steps['draft:stream:state']!.value as { scenes: unknown[] }
  assert.deepEqual(state.scenes, [episodeScenes[0]])
  assert.match(JSON.stringify(checkpoint), /STREAMED_BLOCKED_SECOND_SCENE_ORIGINAL/)
  assert.equal(hasRetainedGenerationWork(checkpoint), true)

  let resumedCalls = 0
  await assert.rejects(generateStageDraftWithContinuation(episodeRequest, prompt, async () => {
    resumedCalls++
    return '{}'
  }, { steps: store.runner() }), is422)
  assert.equal(resumedCalls, 0, 'a complete rejected scene cannot be forgotten merely because its enclosing response never closed')
  assert.match(JSON.stringify(store.get()), /STREAMED_BLOCKED_SECOND_SCENE_ORIGINAL/)
})
