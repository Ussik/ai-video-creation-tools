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

test('a partial stage keeps validated columns and does not buy another call to fill the gap', async () => {
  const request = workflowRequest.parse({ stage: 'characters', intent: 'stage_design' })
  const steps = createGenerationSteps()
  let calls = 0
  const run = () => executeScriptWorkPlan({ request, steps, prompt, generate: () => async () => {
    calls++
    return envelope(['characters'])
  } })
  await assert.rejects(run(), (error: unknown) => {
    assert.equal((error as { code?: string }).code, 'stage_partial_documents')
    assert.match((error as Error).message, new RegExp(scriptArtifactLabels.relationships))
    assert.doesNotMatch((error as Error).message, new RegExp(scriptArtifactLabels.characters))
    return true
  })
  assert.equal(calls, 1)
  assert.equal(steps.checkpoint.steps['work:document:characters:characters/draft'], undefined, 'a partial envelope is not fanned out into per-column checkpoints')
  await assert.rejects(run(), /人物关系/)
  assert.equal(calls, 1, 'replaying the saved stage envelope does not purchase the missing column')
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
