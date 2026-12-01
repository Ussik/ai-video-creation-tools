import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TextOutputLimitError, TextProviderError } from '../src/infrastructure/providers/text-errors.js'
import { createGenerationSteps, type GenerationCheckpoint } from '../src/modules/script/script-generation-steps.js'
import { generateStageDraftWithContinuation, stageContinuationStateSchema } from '../src/modules/script/script-stage-continuation.js'
import { workflowRequest } from '../src/modules/script/script-workflow.js'

const request = workflowRequest.parse({ stage: 'locations', intent: 'stage_design', artifact_types: ['location_layouts'] })
const prompt = '全部创作原稿及要求。'.repeat(1000)
const block = (id: string, content = `${id}的完整空间关系及行动路线。`) => ({ id, title: '空间与动线', content, scenes: [] })
const originals = Array.from({ length: 7 }, (_, index) => block(`accepted:${index}`))
const page = (blocks: unknown[], complete: unknown = true, extras = {}) => JSON.stringify({ blocks, complete, ...extras })
function store(initialBlocks = originals) {
  let saved: GenerationCheckpoint = { steps: {} }
  const steps = () => createGenerationSteps({ checkpoint: saved, save: checkpoint => { saved = structuredClone(checkpoint) } })
  steps().retain('draft:stream:state', '已保留的空间设计', { strategy: 'stage-semantic-stream-v1', request, prompt },
    { version: 1, round: 10, initialEnded: true, artifacts: [], scenes: [], target: 'location_layouts', mode: 'document',
      blocks: initialBlocks, noProgress: 0 }, value => stageContinuationStateSchema.parse(value))
  return { steps, state: () => stageContinuationStateSchema.parse(saved.steps['draft:stream:state']!.value),
    saved: () => structuredClone(saved) }
}

test('locally normalized pages preserve prior units and the complete page in order', async t => {
  for (const fields of [{ scenes: undefined }, { scenes: null }, { artifact_type: 'location_layouts', kind: 'document', modelComment: '附注' }]) await t.test(JSON.stringify(fields), async () => {
    const f = store(), first = block('prefix'), saved = block('pending'), last = block('suffix')
    let calls = 0
    const draft = await generateStageDraftWithContinuation(request, prompt, async (_text, contract) => {
      assert.equal(++calls, 1)
      assert.equal(contract?.name, 'script_stage_blocks')
      return page([first, { ...saved, ...fields }, last])
    }, { steps: f.steps() })
    assert.equal(calls, 1)
    assert.equal(draft.artifacts[0]!.content, [...originals, first, saved, last].map(item => item.content).join('\n\n'))
    assert.equal(f.saved().steps['draft:stream:state'], undefined)
  })
})

test('unrepairable units preserve a nonstreamed valid prefix and all raw suffixes without a request loop', async t => {
  for (const invalid of [
    { ...block('bad'), content: '' },
    { ...block('bad'), artifact_type: 'location_atmosphere' },
    { ...block('bad'), source_scene_id: 'other-scene' },
    { ...block('bad'), scenes: [{ heading: '南门', action: '进入。', duration: 8 }] },
  ]) await t.test(JSON.stringify(Object.keys(invalid)), async () => {
    const f = store(), first = block('prefix'), last = block('suffix')
    let calls = 0
    const run = () => generateStageDraftWithContinuation(request, prompt, async () => {
      calls++; return page([first, invalid, last])
    }, { steps: f.steps() })
    await assert.rejects(run(), { code: 'stage_continuation_invalid_unit' })
    assert.equal(calls, 1); assert.deepEqual(f.state().blocks, [...originals, first])
    assert.deepEqual(f.state().pendingBlockResponse!.value.blocks, [first, invalid, last])
    await assert.rejects(run(), { code: 'stage_continuation_invalid_unit' })
    assert.equal(calls, 1, 'resume never skips an unrepairable quarantined page')
  })
})

test('repair completion still requires a valid complete envelope; malformed or truncated outer fields need another round', async t => {
  for (const kind of ['missing-complete', 'invalid-complete', 'outer-field', 'truncated']) await t.test(kind, async () => {
    const f = store(), bad = block('pending'), malformed = { ...bad, scenes: null }
    let calls = 0
    const draft = await generateStageDraftWithContinuation(request, prompt, async (_text, contract) => {
      calls++
      if (calls === 1) {
        if (kind === 'missing-complete') return JSON.stringify({ blocks: [malformed] })
        if (kind === 'invalid-complete') return page([malformed], 'true')
        if (kind === 'outer-field') return page([malformed], true, { source_version: 'other-version' })
        throw new TextOutputLimitError('{"blocks":[' + JSON.stringify(malformed) + '],"unfinished":"', 'length')
      }
      assert.equal(calls, 2); assert.equal(contract?.name, 'script_stage_blocks')
      assert.deepEqual(f.state().blocks, [...originals, bad]); assert.equal(f.state().pendingBlockResponse, null)
      return page([])
    }, { steps: f.steps() })
    assert.equal(calls, 2); assert.equal(draft.artifacts[0]!.content, [...originals, bad].map(item => item.content).join('\n\n'))
  })
})

test('filtering the creative response rolls back its prefix before a pending repair can be adopted', async () => {
  const f = store(), first = block('prefix'), bad = { ...block('pending'), scenes: null }
  await assert.rejects(generateStageDraftWithContinuation(request, prompt, async (_text, _contract, onPartial) => {
    onPartial?.(page([first, bad])); throw new TextProviderError('filtered body', false, 'content_filter')
  }, { steps: f.steps() }), { upstreamCode: 'content_filter' })
  assert.deepEqual(f.state().blocks, originals); assert.equal(f.state().pendingBlockResponse, null)
})

test('locally assigned identities do not displace a later unit', async () => {
  const f = store(), last = block('suffix'), unnamed = { title: last.title, content: '不同的完整正文。', scenes: [] }
  const draft = await generateStageDraftWithContinuation(request, prompt, async () => page([unnamed, last]), { steps: f.steps() })
  assert.ok(draft.artifacts[0]!.content.endsWith(unnamed.content + '\n\n' + last.content))
})

test('metadata repair cannot bypass existing conflict acknowledgements or count the same prose response twice', async () => {
  const f = store(), changed = { ...originals[0]!, content: '冲突改写，南门搬到了北侧。' }, bad = block('pending')
  let calls = 0
  const draft = await generateStageDraftWithContinuation(request, prompt, async (_text, contract) => {
    calls++
    if (calls === 1) return page([changed, { ...bad, scenes: null }])
    assert.equal(calls, 2); assert.equal(contract?.name, 'script_stage_blocks')
    assert.equal(f.state().blockConflicts[0]!.occurrences, 1)
    assert.ok(!f.state().blockConflicts[0]!.resolved)
    return page([], true, { resolved_conflicts: f.state().blockConflicts.map(({ id, rejected_hash }) => ({ id, rejected_hash })) })
  }, { steps: f.steps() })
  assert.equal(calls, 2); assert.equal(draft.artifacts[0]!.content, [...originals, bad].map(item => item.content).join('\n\n'))
  assert.ok(!draft.artifacts[0]!.content.includes(changed.content))
})

test('repeated normalized pages stop without duplicating the saved unit', async () => {
  const f = store(), saved = block('pending')
  let calls = 0
  await assert.rejects(generateStageDraftWithContinuation(request, prompt, async (_text, contract) => {
    calls++
    assert.equal(contract?.name, 'script_stage_blocks')
    return page([{ ...saved, scenes: null }], false)
  }, { steps: f.steps() }), { code: 'stage_continuation_stalled' })
  assert.ok(calls <= 4)
  assert.deepEqual(f.state().blocks, [...originals, saved])
})

test('legacy pending matching document metadata resumes from retained prose without a formatting request', async () => {
  const f = store([])
  const first = { ...block('retained'), artifact_type: 'location_layouts', type: 'document' }
  f.steps().retain('draft:stream:state', 'legacy', { strategy: 'stage-semantic-stream-v1', request, prompt },
    { ...f.state(), pendingBlockResponse: { value: { blocks: [first], complete: false }, diagnostics: ['blocks[0].artifact_type: 多余字段'] } },
    value => stageContinuationStateSchema.parse(value))
  let calls = 0
  const next = block('remaining')
  const draft = await generateStageDraftWithContinuation(request, prompt, async (text, contract) => {
    calls++
    assert.equal(contract?.name, 'script_stage_blocks')
    assert.ok(text.includes(first.content))
    return page([next])
  }, { steps: f.steps() })
  assert.equal(calls, 1)
  assert.equal(draft.artifacts[0]!.content, first.content + '\n\n' + next.content)
})

test('a saved fourth foreshadowing block with an unknown label resumes under the original task', async () => {
  const outline = workflowRequest.parse({ stage: 'outline', intent: 'stage_design', artifact_types: ['foreshadowing'] })
  const messages = ['铜锣首次沉默。', '主角查到铜锣的来历。', '守夜人认出铜锣的印记。', '调查揭开铜锣为何会沉默。']
  const accepted = messages.map((content, i) => ({ id: `foreshadowing_0${i + 2}`, title: '伏笔与回收', content, scenes: [] }))
  const pending = accepted.map((item, i) => ({ ...item, artifact_type: i === 3 ? 'foreshadoring' : 'foreshadowing' }))
  let saved: GenerationCheckpoint = { steps: {} }
  const steps = () => createGenerationSteps({ checkpoint: saved, save: checkpoint => { saved = structuredClone(checkpoint) } })
  steps().retain('draft:stream:state', '旧接续断点', { strategy: 'stage-semantic-stream-v1', request: outline, prompt },
    { version: 1, round: 2, initialEnded: true, artifacts: [], scenes: [], target: 'foreshadowing', mode: 'document',
      blocks: accepted.slice(0, 3), noProgress: 0,
      pendingBlockResponse: { value: { blocks: pending, complete: false }, diagnostics: ['blocks[3].artifact_type: 多余字段'] } },
    value => stageContinuationStateSchema.parse(value))
  const last = '守夜人归还铜锣，回收故事开头的承诺。'
  let calls = 0
  const draft = await generateStageDraftWithContinuation(outline, prompt, async (text, contract) => {
    assert.equal(++calls, 1)
    assert.equal(contract?.name, 'script_stage_blocks')
    assert.ok(text.includes(messages[3]!))
    const schema = contract?.schema as { properties?: { blocks?: { items?: { properties?: object } } } }
    assert.ok(schema.properties?.blocks?.items?.properties)
    assert.ok(!Object.hasOwn(schema.properties.blocks.items.properties, 'artifact_type'))
    return page([{ id: 'remaining', title: '伏笔与回收', content: last, scenes: [] }])
  }, { steps: steps() })
  assert.equal(calls, 1)
  assert.deepEqual(draft.artifacts, [{ artifact_type: 'foreshadowing', title: '伏笔与回收', content: [...messages, last].join('\n\n') }])
})
