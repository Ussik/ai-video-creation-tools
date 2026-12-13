import assert from 'node:assert/strict'
import { test } from 'node:test'
import { scriptArtifactLabels, scriptStageArtifacts, type StageArtifactType } from '@video-studio/shared/script/script-stage-content'
import { createGenerationSteps } from '../src/modules/script/script-generation-steps.js'
import { designInventorySliceChars } from '../src/modules/script/script-design-units.js'
import { executeScriptWorkPlan, type ScriptWorkTask } from '../src/modules/script/script-task-execution.js'
import { workflowGenerationDraftSchema, workflowRequest } from '../src/modules/script/script-workflow.js'

const artifact = (type: StageArtifactType) => ({ artifact_type: type, title: `${type}标题`, content: `${type}的完整正文。` })
const envelope = (types: readonly StageArtifactType[]) => JSON.stringify({ artifacts: types.map(artifact), scenes: [] })
const prompt = (task: ScriptWorkTask) => task.id

test('a fresh outline sends one body call and a matching checkpoint is not bought again', async () => {
  const request = workflowRequest.parse({ stage: 'outline', intent: 'stage_design' })
  const steps = createGenerationSteps()
  let calls = 0
  const run = () => executeScriptWorkPlan({ request, steps, prompt, generate: task => async () => {
    calls++
    assert.equal(task.id, 'outline:stage')
    assert.deepEqual(task.artifact_types, [...scriptStageArtifacts.outline])
    return envelope(task.artifact_types)
  } })
  const draft = await run()
  assert.equal(calls, 1)
  assert.deepEqual(draft.artifacts.map(item => item.artifact_type), [...scriptStageArtifacts.outline])
  await run()
  assert.equal(calls, 1, 'a hash-matching document checkpoint is replayed without another body call')
  assert.ok(steps.checkpoint.steps['work:document:outline:outline/draft'])
})

test('a partial stage keeps every usable column as a checkpoint and a retry only buys the gap', async () => {
  const request = workflowRequest.parse({ stage: 'characters', intent: 'stage_design' })
  const steps = createGenerationSteps(), requested: string[][] = []
  const run = () => executeScriptWorkPlan({ request, steps, prompt, generate: task => async () => {
    const first = requested.length === 0
    requested.push([...task.artifact_types])
    return envelope(first ? ['characters'] : task.artifact_types)
  } })
  await assert.rejects(run(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'stage_partial_documents')
    assert.match((error as Error).message, new RegExp(scriptArtifactLabels.relationships))
    assert.doesNotMatch((error as Error).message, new RegExp(scriptArtifactLabels.characters))
    assert.deepEqual((error as { partial_missing?: string[] }).partial_missing, ['relationships'])
    return true
  })
  assert.deepEqual(requested, [['characters', 'relationships']])
  assert.ok(steps.checkpoint.steps['work:document:characters:characters/draft'], 'a usable column is published for recovery')
  assert.deepEqual(steps.checkpoint.steps['work:columns:characters']?.value.missing, ['relationships'])
  const draft = await run()
  assert.deepEqual(requested, [['characters', 'relationships'], ['relationships']], 'the retry reuses the biography and requests only the relationship column')
  assert.deepEqual(draft.artifacts.map(item => item.artifact_type), ['characters', 'relationships'])
})

test('locations and props with a manuscript extract one inventory then write the stage once', async () => {
  const manuscript = { content: '林舟在旧宅把钥匙交给阿晚，码头只被台词提到。', blocks: [] }
  for (const stage of ['locations', 'props'] as const) {
    const request = workflowRequest.parse({ stage, intent: 'stage_design' })
    const names: string[] = []
    const draft = await executeScriptWorkPlan({
      request, steps: createGenerationSteps(), prompt,
      contextSource: { content: manuscript.content, version: 'ms-1', manuscript },
      manuscriptDesign: { instructions: '按正文设计。', documents: [], assertCurrent: () => {} },
      generate: task => async (_text, contract) => {
        names.push(contract?.name || task.id)
        if (contract?.name === 'script_location_extract') return JSON.stringify({ locations: [
          { name: '旧宅', setting: '屋内', use: '交接', quote: '旧宅' },
          { name: '码头', setting: '水边', use: '提及', quote: '码头' },
        ] })
        if (contract?.name === 'script_prop_extract') return JSON.stringify({ props: [
          { name: '钥匙', category: '信物', identifying_feature: '旧钥匙', people: ['林舟'], importance: '关键', quote: '钥匙' },
        ] })
        assert.equal(task.artifact_types.length, scriptStageArtifacts[stage].length)
        assert.match(_text, /【清单抽取结果】/)
        return envelope(task.artifact_types)
      },
    })
    assert.deepEqual(names.filter(name => name.endsWith('_extract')), [stage === 'locations' ? 'script_location_extract' : 'script_prop_extract'])
    assert.deepEqual(names.filter(name => name === 'workflow_draft'), ['workflow_draft'])
    assert.deepEqual(draft.artifacts.map(item => item.artifact_type), [...scriptStageArtifacts[stage]])
  }
})

test('a manuscript longer than one context slices the inventory and still writes the stage once', async () => {
  const request = workflowRequest.parse({ stage: 'locations', intent: 'stage_design' })
  const manuscript = { content: `甲地大厅${'。'.repeat(designInventorySliceChars)}乙地长廊`, blocks: [] }
  const names: string[] = []
  await executeScriptWorkPlan({
    request, steps: createGenerationSteps(), prompt,
    contextSource: { content: manuscript.content, version: 'ms-long', manuscript },
    manuscriptDesign: { instructions: '按正文提取。', documents: [], assertCurrent: () => {} },
    generate: task => async (text, contract) => {
      names.push(contract?.name || '')
      if (contract?.name === 'script_location_extract') {
        const quote = text.includes('甲地大厅') ? '甲地大厅' : '乙地长廊'
        return JSON.stringify({ locations: [{ name: quote, setting: '室内', use: '过场', quote }] })
      }
      assert.equal(contract?.name, 'workflow_draft')
      assert.equal(task.id, 'locations:stage')
      return envelope(scriptStageArtifacts.locations)
    },
  })
  assert.equal(names.filter(name => name === 'script_location_extract').length, 2)
  assert.deepEqual(names.filter(name => name === 'workflow_draft'), ['workflow_draft'])
})

test('an old per-document checkpoint is reused instead of being sent with the new stage call', async () => {
  const request = workflowRequest.parse({ stage: 'outline', intent: 'stage_design', artifact_types: ['outline', 'synopsis'] })
  const steps = createGenerationSteps()
  const outlineRequest = { ...request, artifact_types: ['outline' as const] }
  const outline = workflowGenerationDraftSchema.parse({ ...outlineRequest, artifacts: [artifact('outline')], scenes: [] })
  steps.retain('work:document:outline:outline/draft', '旧大纲',
    { version: 1, request: outlineRequest, prompt: 'outline:outline', dependencies: [] },
    outline, value => workflowGenerationDraftSchema.parse(value))
  const called: string[] = []
  const draft = await executeScriptWorkPlan({ request, steps, prompt: task => task.id, generate: task => async () => {
    called.push(task.artifact_types.join(','))
    return envelope(task.artifact_types)
  } })
  assert.deepEqual(called, ['synopsis'])
  assert.equal(draft.artifacts.find(item => item.artifact_type === 'outline')!.content, artifact('outline').content)
})

test('a single-column task records a valid same-stage surplus sibling as an issue instead of buying or adopting it', async () => {
  const request = workflowRequest.parse({ stage: 'characters', intent: 'stage_design', artifact_types: ['characters'] })
  const steps = createGenerationSteps(), requested: string[][] = []
  await assert.rejects(executeScriptWorkPlan({ request, steps, prompt, generate: task => async () => {
    requested.push([...task.artifact_types])
    return JSON.stringify({ artifacts: [artifact('characters'), artifact('relationships')], scenes: [] })
  } }), (error: unknown) => {
    const partial = error as { code?: string; partial_issues?: Array<{ category: string; artifact_type?: string }> }
    assert.equal(partial.code, 'stage_partial_documents')
    assert.deepEqual(partial.partial_issues?.map(issue => issue.category), ['out_of_scope'])
    assert.equal(partial.partial_issues?.[0]?.artifact_type, 'relationships')
    return true
  })
  assert.deepEqual(requested, [['characters']], 'the surplus sibling never buys a second request')
  assert.ok(JSON.stringify(steps.checkpoint.steps['work:surplus:characters']?.value).includes('relationships'),
    'the original surplus prose stays archived as evidence')
})

test('episode keeps a valid requested script and scenes when an unrelated outline rides along', async () => {
  const request = workflowRequest.parse({ stage: 'episode', episode_number: 2 })
  const steps = createGenerationSteps(), scene = { heading: '雨夜归途', location: '旧宅', time_of_day: '夜', characters: '林舟、阿禾',
    action: '林舟交出钥匙。', dialogue: '林舟：物归原主。', narration: '', duration: 8 }
  const draft = await executeScriptWorkPlan({ request, steps, prompt, generate: () => async () => JSON.stringify({
    artifacts: [artifact('episode_script'), { artifact_type: 'outline', title: '误附大纲', content: 'SURPLUS_OUTLINE：不属于本集。' }],
    scenes: [scene],
  }) })
  assert.deepEqual(draft.artifacts.map(item => item.artifact_type), ['episode_script'])
  assert.equal(draft.scenes.length, 1)
  assert.equal(draft.scenes[0]!.heading, '雨夜归途')
  const surplus = JSON.stringify(steps.checkpoint.steps['work:surplus:episode']?.value)
  assert.match(surplus, /SURPLUS_OUTLINE/, 'the extra outline is isolated with its original prose')
})
