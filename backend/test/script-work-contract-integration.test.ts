import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { scriptArtifactLabels, scriptStageArtifacts, type StageArtifactType } from '@video-studio/shared/script/script-stage-content'
import type { Project, ScriptArtifact, ScriptScene } from '../src/infrastructure/database/db.js'
import type { ScriptSnapshot } from '../src/modules/script/script-document-tools.js'
import { draftCompletenessFixtureResponse } from './fixtures/script-draft-completeness.js'

const directory = await mkdtemp(join(tmpdir(), 'script-work-contract-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
const { buildApp } = await import('../src/app.js')
const { db, all, one, run } = await import('../src/infrastructure/database/db.js')
const { documentTools, getToolDraft } = await import('../src/modules/script/script-document-tools.js')
const { directorStageContext } = await import('../src/modules/script/script-workflow.js')
const { listOperationCorrelations, operationCorrelationMetadataForTrace, operationCorrelationsByKey, reconcileOperationCorrelation } = await import('../src/modules/observability/operation-correlation.js')
assert.equal(db.name, join(directory, 'studio.db'), 'work-contract integration must use its own temporary database')
const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })

async function api(method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
  assert.equal(response.statusCode, 200, response.body)
  return response.json()
}
async function fixture() {
  const project: Project = await api('POST', '/api/projects', { name: '分项创作合同集成验证' })
  const provider = await api('POST', '/api/providers', { name: '离线合同模型', base_url: 'https://work-contract-fixture.invalid/v1' })
  const model = await api('POST', '/api/models', { provider_id: provider.id, name: '分项创作', remote_id: 'fixture', modality: 'text', protocol: 'chat_completions',
    settings: { stream: false, request_path: 'chat/completions', request_template: { messages: [{ role: 'user', content: '{{prompt}}' }] }, text_path: 'choices.0.message.content' } })
  const script = (): ScriptSnapshot => {
    const row = one<{ outline: string; characters: string; generation_options: string }>('SELECT * FROM scripts WHERE project_id=?', project.id)
    return { outline: row?.outline || '', characters: row?.characters || '', generation_options: JSON.parse(row?.generation_options || '{}'),
      artifacts: all<ScriptArtifact>('SELECT * FROM script_artifacts WHERE project_id=? ORDER BY position', project.id),
      scenes: all<ScriptScene>('SELECT * FROM script_scenes WHERE project_id=? ORDER BY position', project.id) }
  }
  const formal = () => ({ script: script(),
    source: all('SELECT filename,content FROM script_source_documents WHERE project_id=?', project.id),
    revisions: all('SELECT * FROM script_source_revisions WHERE project_id=?', project.id),
  })
  const chat = (workflow = { stage: 'outline', intent: 'stage_design' }, useTools = true) => app.inject({ method: 'POST', url: `/api/projects/${project.id}/script/director/chat`,
    payload: { model_id: model.id, mode: 'script', use_tools: useTools, workflow,
      messages: [{ role: 'user', text: '按已约定范围完成完整设计资料包，保留所有已有文档；生成后先给我预览。' }] } })
  const tools = (taskContract?: Parameters<typeof documentTools>[0]['taskContract']) => documentTools({ project, script,
    stage: directorStageContext(script(), { explicit: { stage: 'outline', episode_number: 0 } }), workflow: 'outline',
    taskContract, messages: [{ role: 'user', text: '只生成这次约定的大纲草稿，先预览。' }], checkApproval: async () => false, onEvent: () => {} })
  return { project, model, script, formal, chat, tools }
}
const artifact = (type: StageArtifactType) => ({ artifact_type: type, title: `${scriptArtifactLabels[type]}草案`,
  content: `${scriptArtifactLabels[type]}：林舟拿到钥匙，调查旧约，面对失去记忆的代价，最后按约归还钥匙。` })
function wireTypes(body: any): StageArtifactType[] {
  const contract = body.response_format?.json_schema
  assert.equal(contract?.name, 'workflow_draft', 'generation must use the typed subtask envelope')
  const type = contract.schema.properties.artifacts.items.properties.artifact_type
  const types = type.enum || [type.const]
  assert.ok(types.length >= 1, 'the stage envelope must name every column this call delivers')
  return types
}
function response(types: StageArtifactType[]) {
  return Response.json({ choices: [{ message: { content: JSON.stringify({ artifacts: types.map(artifact), scenes: [] }) }, finish_reason: 'stop' }] })
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

test('the real stage-design route writes every outline column in one body call and saves only after confirmation', { timeout: 10000 }, async t => {
  const f = await fixture()
  await api('PUT', `/api/projects/${f.project.id}/script/artifacts`, { artifacts: [
    { artifact_type: 'characters', title: '已确认人物', content: '林舟是一名返乡记者，人物身份保持不变。', episode_number: 0, status: 'ready' },
  ] })
  const before = f.formal(), started = deferred(), release = deferred()
  const groups: StageArtifactType[][] = []
  let reviews = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.match(String(url), /work-contract-fixture\.invalid/)
    const review = draftCompletenessFixtureResponse(init)
    if (review) { reviews++; return review }
    const body = JSON.parse(String(init?.body)), types = wireTypes(body)
    groups.push(types)
    assert.equal(body.tools, undefined, 'one stage envelope needs no extra model-led tool loop')
    started.resolve()
    await release.promise
    return response(types)
  })
  const pending = f.chat()
  try {
    await started.promise
    assert.equal(groups.length, 1, 'a fresh outline stage sends one body call')
    assert.deepEqual([...groups[0]!].sort(), [...scriptStageArtifacts.outline].sort())
    assert.deepEqual(f.formal(), before, 'the in-flight stage call cannot change accepted documents or the manuscript')
    assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress, null, 'columns appear together after the single envelope is validated')
  } finally { release.resolve() }
  const generated = await pending
  assert.equal(generated.statusCode, 200, generated.body)
  const value = generated.json()
  assert.equal(groups.length, 1)
  assert.deepEqual(groups.flat().sort(), [...scriptStageArtifacts.outline].sort())
  assert.equal(reviews, 0, 'the stage route returns the validated envelope without a separate quality-review model call')
  assert.equal(value.tool_draft.status, 'pending')
  assert.equal(value.workflow.intent, 'stage_design')
  assert.deepEqual(value.tool_draft.documents.map((doc: any) => doc.artifact_type), [...scriptStageArtifacts.outline])
  const previews = value.activity.filter((entry: any) => entry.artifact_preview).map((entry: any) => entry.artifact_preview)
  assert.equal(previews.length, 9)
  assert.equal(previews.flatMap((preview: any) => preview.artifacts).length, 9)
  const generationIds = operationCorrelationsByKey(f.project.id, 'director_tool_draft', value.tool_draft.id)
  assert.equal(generationIds.length, 1)
  assert.equal(reconcileOperationCorrelation(generationIds[0]!)!.model.result_count, 9)
  assert.deepEqual(f.formal(), before, 'a fully generated and reviewed preview still cannot write formal data')
  assert.equal(one('SELECT payload FROM script_generation_checkpoints WHERE project_id=?', f.project.id), undefined, 'the final tool draft replaces generation checkpoints')
  assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress.documents.length, 9, 'pending creation drafts keep every column readable')
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${value.tool_draft.id}/commit`, { version: value.tool_draft.version, approved: true })
  const commitView = reconcileOperationCorrelation(`director-draft:${value.tool_draft.id}:commit`)!
  assert.equal(commitView.terminal.state, 'succeeded'); assert.equal(commitView.confirmation, 'confirmed'); assert.equal(commitView.persistence, 'saved')
  assert.ok(commitView.links.some(link => link.kind === 'director_tool_draft'))
  assert.equal(commitView.unknown_facts.includes('zero_dispatch_success'), false)
  assert.equal(commitView.unknown_facts.includes('director_task_not_persisted'), false)
  const accepted = f.script().artifacts!
  assert.equal(accepted.filter(doc => scriptStageArtifacts.outline.includes(doc.artifact_type as any)).length, 9)
  assert.deepEqual(accepted.find(doc => doc.artifact_type === 'characters'), before.script.artifacts!.find(doc => doc.artifact_type === 'characters'))
  assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress, null)
})

test('a stage envelope that omits a column keeps the validated columns and names the gap', { timeout: 10000 }, async t => {
  const f = await fixture(), before = f.formal()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    const types = wireTypes(body)
    calls++
    return response(types.filter(type => type !== 'world'))
  })
  const failed = await f.chat()
  assert.ok(failed.statusCode >= 400, failed.body)
  assert.match(failed.body, /背景设定/)
  assert.equal(calls, 1, 'a missing column does not start another pass over the stage')
  assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress, null, 'an incomplete envelope is not published as separate column checkpoints')
  assert.deepEqual(f.formal(), before, 'a partial stage cannot change accepted data')
})

test('discarding a pending creation draft removes the completed-column display', async t => {
  const f = await fixture()
  t.mock.method(globalThis, 'fetch', async (_url, init) => draftCompletenessFixtureResponse(init) || response(wireTypes(JSON.parse(String(init?.body)))))
  const generated = await f.chat()
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress.documents.length, 9)
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/discard`, { version: draft.version })
  const discardView = reconcileOperationCorrelation(`director-draft:${draft.id}:discard`)!
  assert.equal(discardView.terminal.state, 'cancelled'); assert.equal(discardView.terminal.business_success, false)
  assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress, null)
  assert.equal(f.script().artifacts?.length, 0)
})

test('editing a non-durable JSON preview before confirmation does not leave its original checkpoint displayed', async t => {
  const f = await fixture()
  t.mock.method(globalThis, 'fetch', async (_url, init) => draftCompletenessFixtureResponse(init) || response(wireTypes(JSON.parse(String(init?.body)))))
  const generated = await f.chat({ stage: 'outline', intent: 'stage_design' }, false)
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().draft
  assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress.documents.length, 9)
  draft.artifacts[0].content += '作者在确认前补充：林舟认清旧约的真正含义。'
  await api('PUT', `/api/projects/${f.project.id}/script/director/draft`, draft)
  assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress, null)
  assert.equal(f.script().artifacts?.find(item => item.artifact_type === 'outline')?.content, draft.artifacts[0].content)
})

test('non-durable JSON discard uses the original candidate token and keeps completed work resumable', async t => {
  const f = await fixture()
  t.mock.method(globalThis, 'fetch', async (_url, init) => draftCompletenessFixtureResponse(init) || response(wireTypes(JSON.parse(String(init?.body)))))
  const generated = await f.chat({ stage: 'outline', intent: 'stage_design' }, false)
  assert.equal(generated.statusCode, 200, generated.body)
  const token = generated.json().generation_checkpoint
  const progress = (await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress
  assert.deepEqual(token, { checkpoint_key: progress.checkpoint_key, updated_at: progress.updated_at })
  assert.equal(typeof token.checkpoint_key, 'string')
  const stale = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/generation-progress/discard`, payload: { ...token, updated_at: '2000-01-01T00:00:00.000Z' } })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress.documents.length, 9)
  const replacement = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/chat`, payload: {
    model_id: f.model.id, mode: 'script', use_tools: false, workflow: { stage: 'outline', intent: 'stage_design' },
    messages: [{ role: 'user', text: '按新的整体创作方向重新生成完整故事设计资料，先给我预览。' }],
  } })
  assert.equal(replacement.statusCode, 200, replacement.body)
  const current = replacement.json().generation_checkpoint
  assert.notDeepEqual(current, token)
  const oldDiscard = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/generation-progress/discard`, payload: token })
  assert.equal(oldDiscard.statusCode, 409, oldDiscard.body)
  const currentProgress = (await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress
  assert.equal(currentProgress.checkpoint_key, current.checkpoint_key)
  assert.equal(currentProgress.updated_at, current.updated_at)
  await api('POST', `/api/projects/${f.project.id}/script/director/generation-progress/discard`, current)
  assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress, null)
  assert.ok(one('SELECT payload FROM script_generation_checkpoints WHERE project_id=?', f.project.id), 'discard display keeps reusable work')
  assert.equal(f.script().artifacts?.length, 0)
})

test('a complete stage envelope stays a pending preview until the creator confirms it', async t => {
  const f = await fixture(), before = f.formal()
  const contracts: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    contracts.push(body.response_format?.json_schema?.name)
    return response(wireTypes(body))
  })
  const generated = await f.chat()
  assert.equal(generated.statusCode, 200, generated.body)
  const value = generated.json()
  assert.deepEqual(contracts, ['workflow_draft'])
  assert.equal(value.draft_resolution, undefined)
  assert.equal(value.tool_draft.documents.length, 9)
  assert.equal(one('SELECT payload FROM script_generation_checkpoints WHERE project_id=?', f.project.id), undefined)
  const progress = (await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress
  assert.equal(progress.documents.length, 9, 'the pending preview keeps every column readable')
  assert.equal(progress.checkpoint_key, undefined)
  assert.deepEqual(f.formal(), before)
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${value.tool_draft.id}/discard`, { version: value.tool_draft.version })
  assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress, null)
  assert.deepEqual(f.formal(), before)
})

test('durable JSON generation binds progress to the current task and an old discard cannot hide a newer run', { timeout: 10000 }, async t => {
  const f = await fixture(), conversationId = crypto.randomUUID(), userId = crypto.randomUUID()
  t.mock.method(globalThis, 'fetch', async (_url, init) => draftCompletenessFixtureResponse(init) || response(wireTypes(JSON.parse(String(init?.body)))))
  const generate = async (taskId: string) => {
    const message = { id: userId, role: 'user', text: '完成全剧故事设计，先提供草稿预览。' }
    const result = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/chat/stream`, payload: {
      model_id: f.model.id, mode: 'script', workflow: { stage: 'outline', intent: 'stage_design' }, use_tools: false, messages: [message],
      task: { id: taskId, conversation: { id: conversationId, messages: [message] }, execution: { title: '生成故事资料', request: message.text, started_at: Date.now() } },
    } })
    assert.equal(result.statusCode, 200, result.body)
    assert.match(result.body, /"type":"done"/)
    const checkpoint = one<{ payload: string; cache_key: string; updated_at: string }>('SELECT payload,cache_key,updated_at FROM script_generation_checkpoints WHERE project_id=?', f.project.id)!
    assert.equal(JSON.parse(checkpoint.payload).steps['progress:source'].value.task_id, taskId)
    const done = [...result.body.matchAll(/^data: ?(.+)$/gm)].map(match => JSON.parse(match[1]!)).find(event => event.type === 'done')
    assert.deepEqual(done.generation_checkpoint, { checkpoint_key: checkpoint.cache_key, updated_at: checkpoint.updated_at })
  }
  const previous = crypto.randomUUID(), current = crypto.randomUUID()
  await generate(previous)
  await generate(current)
  await api('POST', `/api/projects/${f.project.id}/script/director/tasks/${previous}/discard-draft`, {})
  assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress.documents.length, 9)
  await api('POST', `/api/projects/${f.project.id}/script/director/tasks/${current}/discard-draft`, {})
  assert.equal((await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress, null)
  assert.ok(one('SELECT payload FROM script_generation_checkpoints WHERE project_id=?', f.project.id), 'discard display does not clear recovery data')
})

test('one character-stage request writes biographies and relationships in a single body call', async t => {
  const f = await fixture()
  await api('PUT', `/api/projects/${f.project.id}/script/artifacts`, { artifacts: [
    { artifact_type: 'outline', title: '已确认主线', content: '林舟返乡，调查旧约，归还钥匙。', episode_number: 0, status: 'ready' },
  ] })
  const before = f.formal(), calls: StageArtifactType[][] = []
  const biography = { ...artifact('characters'), content: 'BIOGRAPHY_DEPENDENCY：林舟是返乡记者，许宁是与他互相信任的修复师。' }
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const review = draftCompletenessFixtureResponse(init)
    if (review) return review
    const body = JSON.parse(String(init?.body)), types = wireTypes(body)
    calls.push(types)
    assert.deepEqual([...types].sort(), ['characters', 'relationships'])
    return Response.json({ choices: [{ message: { content: JSON.stringify({ artifacts: [biography, artifact('relationships')], scenes: [] }) }, finish_reason: 'stop' }] })
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const value = generated.json()
  assert.deepEqual(calls, [['characters', 'relationships']])
  assert.deepEqual(value.tool_draft.documents.map((document: any) => document.artifact_type), ['characters', 'relationships'])
  assert.equal(value.activity.filter((entry: any) => entry.artifact_preview).length, 2)
  assert.deepEqual(f.formal(), before, 'completed child tasks remain drafts until confirmed together')
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${value.tool_draft.id}/commit`, { version: value.tool_draft.version, approved: true })
  assert.deepEqual(f.script().artifacts!.filter(document => ['characters', 'relationships'].includes(document.artifact_type)).map(document => document.artifact_type), ['characters', 'relationships'])
})

test('the real supplement route generates seven missing documents and preserves every saved title and prose byte through preview and save', async t => {
  const f = await fixture()
  await api('PUT', `/api/projects/${f.project.id}/script/artifacts`, { artifacts: [
    { artifact_type: 'outline', title: '作者已确认的大纲', content: '林舟返乡，调查旧约，结局归还钥匙。', episode_number: 0, status: 'ready' },
    { artifact_type: 'synopsis', title: '原有故事简述', content: '钥匙原属故友；林舟查清来历后主动归还。', episode_number: 0, status: 'ready' },
  ] })
  // Historical documents may contain whitespace from earlier editors. It is
  // part of the accepted manuscript, not permission to normalize saved prose.
  run("UPDATE script_artifacts SET title=?,content=? WHERE project_id=? AND artifact_type='outline'", '作者已确认的大纲  ', '林舟返乡。\n\n调查旧约，结局归还钥匙。\n  ', f.project.id)
  const before = f.formal(), generatedTypes: StageArtifactType[] = [], groups: StageArtifactType[][] = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.match(String(url), /work-contract-fixture\.invalid/)
    const review = draftCompletenessFixtureResponse(init)
    if (review) return review
    const body = JSON.parse(String(init?.body)), types = wireTypes(body)
    assert.ok(!types.includes('outline'))
    assert.ok(!types.includes('synopsis'))
    groups.push(types); generatedTypes.push(...types)
    return response(types)
  })
  const generated = await f.chat({ stage: 'outline', intent: 'stage_design', operation: 'supplement' } as any)
  assert.equal(generated.statusCode, 200, generated.body)
  const value = generated.json()
  assert.equal(groups.length, 1, 'missing outline columns share one body call')
  assert.equal(generatedTypes.length, 7)
  for (const original of before.script.artifacts!) {
    const preview = value.tool_draft.documents.find((doc: any) => doc.artifact_type === original.artifact_type)
    assert.equal(preview.title, original.title)
    assert.equal(preview.content, original.content)
  }
  assert.deepEqual(f.formal(), before)
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${value.tool_draft.id}/commit`, { version: value.tool_draft.version, approved: true })
  for (const original of before.script.artifacts!) assert.deepEqual(f.script().artifacts!.find(doc => doc.id === original.id), original)
  assert.equal(f.script().artifacts!.length, 9)
})

test('JSON supplement preserves historical bytes in its preview and formal save, and refuses changes to accepted prose', async t => {
  const f = await fixture()
  await api('PUT', `/api/projects/${f.project.id}/script/artifacts`, { artifacts: [
    { artifact_type: 'outline', title: '已确认主线', content: '林舟返乡，调查旧约，归还钥匙。', episode_number: 0, status: 'ready' },
    { artifact_type: 'synopsis', title: '已确认故事简述', content: '钥匙来自故友；林舟查明来历后归还。', episode_number: 0, status: 'ready' },
  ] })
  run("UPDATE script_artifacts SET title=?,content=? WHERE project_id=? AND artifact_type='outline'", '已确认主线  ', '\n林舟返乡。\n\n调查旧约，归还钥匙。\n  ', f.project.id)
  run("UPDATE script_artifacts SET title=?,content=? WHERE project_id=? AND artifact_type='synopsis'", '已确认故事简述\t', '  钥匙来自故友；林舟查明来历后归还。\n', f.project.id)
  const before = f.formal(), generatedTypes: StageArtifactType[] = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const review = draftCompletenessFixtureResponse(init)
    if (review) return review
    const types = wireTypes(JSON.parse(String(init?.body)))
    generatedTypes.push(...types)
    assert.ok(!types.includes('outline') && !types.includes('synopsis'))
    return response(types)
  })
  const generated = await f.chat({ stage: 'outline', intent: 'stage_design', operation: 'supplement' } as any, false)
  assert.equal(generated.statusCode, 200, generated.body)
  const value = generated.json()
  assert.equal(generatedTypes.length, 7)
  assert.equal(new Set(generatedTypes).size, 7, 'the supplement envelope names each missing column once')
  for (const original of before.script.artifacts!) {
    const preview = value.draft.artifacts.find((doc: any) => doc.artifact_type === original.artifact_type)
    assert.equal(preview.title, original.title)
    assert.equal(preview.content, original.content)
  }
  assert.deepEqual(f.formal(), before, 'generation does not save formal documents')
  const tampered = structuredClone(value.draft)
  tampered.artifacts.find((doc: any) => doc.artifact_type === 'outline').content = '新写主线，覆盖既有剧情。'
  const refused = await app.inject({ method: 'PUT', url: `/api/projects/${f.project.id}/script/director/draft`, payload: tampered })
  assert.equal(refused.statusCode, 422, refused.body)
  assert.match(refused.body, /补齐.*不能改写/)
  assert.deepEqual(f.formal(), before, 'a rejected supplement cannot partially save its new documents')
  await api('PUT', `/api/projects/${f.project.id}/script/director/draft`, value.draft)
  for (const original of before.script.artifacts!) assert.deepEqual(f.script().artifacts!.find(doc => doc.id === original.id), original)
  assert.equal(f.script().artifacts!.length, 9)
})

for (const useTools of [true, false]) {
  test(`${useTools ? 'tool' : 'JSON'} supplement accepts the exact eight missing outline sections without touching the saved outline record`, async t => {
    const f = await fixture()
    await api('PUT', `/api/projects/${f.project.id}/script/artifacts`, { artifacts: [
      { artifact_type: 'outline', title: '作者已确认的故事大纲', content: '林舟返乡，调查旧约，归还钥匙。', episode_number: 0, status: 'ready' },
    ] })
    run("UPDATE script_artifacts SET title=?,content=?,created_at=?,updated_at=? WHERE project_id=? AND artifact_type='outline'",
      '作者已确认的故事大纲  ', '\n林舟返乡。\n\n调查旧约，归还钥匙。\n  ', '2026-01-01T01:02:03.000Z', '2026-02-02T04:05:06.000Z', f.project.id)
    const before = f.formal(), original = before.script.artifacts![0]!
    const missing = scriptStageArtifacts.outline.filter(type => type !== 'outline')
    const generatedTypes: StageArtifactType[] = [], groups: StageArtifactType[][] = []
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.match(String(url), /work-contract-fixture\.invalid/)
      const review = draftCompletenessFixtureResponse(init)
      if (review) return review
      const types = wireTypes(JSON.parse(String(init?.body)))
      assert.ok(types.every(type => missing.includes(type as typeof missing[number])), 'only explicitly requested missing sections may be generated')
      groups.push(types); generatedTypes.push(...types)
      return response(types)
    })
    const generated = await f.chat({ stage: 'outline', episode_number: 0, operation: 'supplement', intent: 'stage_design', artifact_types: missing } as any, useTools)
    assert.equal(generated.statusCode, 200, generated.body)
    const value = generated.json()
    assert.equal(groups.length, 1, 'an explicit supplement of the missing columns is one body call')
    assert.equal(generatedTypes.length, 8)
    assert.deepEqual([...generatedTypes].sort(), [...missing].sort(), 'every missing section is generated exactly once')
    const preview = useTools ? value.tool_draft.documents : value.draft.artifacts
    assert.deepEqual(preview.map((doc: any) => doc.artifact_type), missing, 'the preview retains the exact selected supplement scope')
    assert.deepEqual(f.formal(), before, 'generating and reviewing all eight sections cannot save formal data')
    if (useTools) {
      await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${value.tool_draft.id}/commit`, { version: value.tool_draft.version, approved: true })
    } else {
      await api('PUT', `/api/projects/${f.project.id}/script/director/draft`, value.draft)
    }
    const accepted = f.script()
    assert.equal(accepted.artifacts!.length, 9)
    assert.deepEqual(accepted.artifacts!.map(doc => doc.artifact_type).sort(), [...scriptStageArtifacts.outline].sort())
    assert.deepEqual(accepted.artifacts!.find(doc => doc.id === original.id), original, 'saving the supplement preserves the accepted outline ID, title, prose and timestamps byte for byte')
    assert.equal(accepted.outline, before.script.outline, 'the legacy outline field also retains the accepted text')
  })
}

test('a model cannot invent a narrower task contract when only whole-stage generation was authorized', async () => {
  const f = await fixture(), before = f.formal()
  await assert.rejects(f.tools().execute('create_document_draft', { stage: 'outline', intent: 'source_outline', artifact_types: ['outline'],
    artifacts: [artifact('outline')], scenes: [] }), /尚未明确分项成果范围/)
  assert.equal(getToolDraft(f.project.id), null)
  assert.deepEqual(f.formal(), before)
})

test('a server-selected single-outline contract rejects model changes to intent, deliverables and extra artifact bodies', async () => {
  const f = await fixture(), before = f.formal()
  const tools = f.tools({ intent: 'source_outline', artifact_types: ['outline'] })
  const candidate = { stage: 'outline', artifacts: [artifact('outline')], scenes: [] }
  await assert.rejects(tools.execute('create_document_draft', { ...candidate, intent: 'stage_design' }), /不能改变.*任务类型/)
  await assert.rejects(tools.execute('create_document_draft', { ...candidate, artifact_types: ['outline', 'world'] }), /不能改变.*成果范围/)
  await assert.rejects(tools.execute('create_document_draft', { ...candidate, artifact_types: ['world'] }), /不能改变.*成果范围/)
  await assert.rejects(tools.execute('create_document_draft', { ...candidate, artifacts: [...candidate.artifacts, artifact('world')] }), /超出本次约定/)
  assert.equal(getToolDraft(f.project.id), null)
  assert.deepEqual(f.formal(), before)
  const accepted = await tools.execute('create_document_draft', candidate) as { saved: boolean }
  assert.equal(accepted.saved, false)
  assert.deepEqual(getToolDraft(f.project.id)!.documents.map(doc => doc.artifact_type), ['outline'])
  assert.deepEqual(f.formal(), before)
})

test('a server-selected full-design contract cannot be narrowed to only its first document', async () => {
  const f = await fixture(), before = f.formal()
  const tools = f.tools({ intent: 'stage_design', artifact_types: [...scriptStageArtifacts.outline] })
  await assert.rejects(tools.execute('create_document_draft', { stage: 'outline', artifact_types: ['outline'], artifacts: [artifact('outline')], scenes: [] }), /不能改变.*成果范围/)
  await assert.rejects(tools.execute('create_document_draft', { stage: 'outline', artifacts: [artifact('outline')], scenes: [] }), /缺少完整文档/)
  assert.equal(getToolDraft(f.project.id), null)
  assert.deepEqual(f.formal(), before)
})

test('same operation id in two projects keeps independent generation facts and isolates the conflict', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, init) => draftCompletenessFixtureResponse(init) || response(wireTypes(JSON.parse(String(init?.body)))))
  const a = await fixture(), b = await fixture(), shared = 'shared-real-operation'
  const request = (f: Awaited<ReturnType<typeof fixture>>) => ({ method: 'POST' as const, url: `/api/projects/${f.project.id}/script/director/chat`,
    headers: { 'x-ai-operation-id': shared }, payload: { model_id: f.model.id, mode: 'script', use_tools: true,
      workflow: { stage: 'outline', intent: 'stage_design' }, messages: [{ role: 'user', text: '按已约定范围完成完整设计资料包，保留所有已有文档；生成后先给我预览。' }] } })
  const first = await app.inject(request(a))
  assert.equal(first.statusCode, 200, first.body)
  const beforeA = db.prepare('SELECT terminal_state,unknown_facts,historical_facts,result_count FROM operation_correlations WHERE project_id=?').all(a.project.id)
  const beforeExport = JSON.stringify(listOperationCorrelations(a.project.id))
  const second = await app.inject(request(b))
  assert.equal(second.statusCode, 409)
  assert.equal(second.json().code, 'ai_operation_conflict')
  assert.deepEqual(db.prepare('SELECT terminal_state,unknown_facts,historical_facts,result_count FROM operation_correlations WHERE project_id=?').all(a.project.id), beforeA)
  assert.equal(JSON.stringify(listOperationCorrelations(a.project.id)), beforeExport)
  assert.equal(listOperationCorrelations(b.project.id).length, 1)
  const rejected = listOperationCorrelations(b.project.id)[0]!
  assert.ok(rejected.history_facts.includes('request_rejected'))
  assert.ok(rejected.history_facts.includes('ai_operation_conflict'))
  assert.equal(rejected.model.dispatch_count, 0)
})


test('real SSE director stream links the done tool draft and does not turn a clean close into unknown', { timeout: 10000 }, async t => {
  const f = await fixture()
  t.mock.method(globalThis, 'fetch', async (_url, init) => draftCompletenessFixtureResponse(init) || response(wireTypes(JSON.parse(String(init?.body)))))
  const streamed = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/chat/stream`, payload: {
    model_id: f.model.id, mode: 'script', use_tools: true, workflow: { stage: 'outline', intent: 'stage_design' },
    messages: [{ role: 'user', text: '按已约定范围完成完整设计资料包，保留所有已有文档；生成后先给我预览。' }] } })
  assert.equal(streamed.statusCode, 200, streamed.body)
  assert.match(streamed.body, /"type":"done"/)
  const draft = one<{ id: string }>('SELECT id FROM script_tool_drafts WHERE project_id=? ORDER BY created_at DESC LIMIT 1', f.project.id)!
  const generationIds = operationCorrelationsByKey(f.project.id, 'director_tool_draft', draft.id)
  assert.equal(generationIds.length, 1)
  const generation = reconcileOperationCorrelation(generationIds[0]!)!
  assert.equal(generation.terminal.state, 'succeeded')
  assert.equal(generation.unknown_facts.includes('stream_terminal_unobserved'), false)
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, { version: getToolDraft(f.project.id, draft.id)!.version, approved: true })
  const commit = reconcileOperationCorrelation(`director-draft:${draft.id}:commit`)!
  assert.ok(commit.links.some(link => link.kind === 'director_tool_draft' && link.to_id === generationIds[0]))
})

test('durable director stream viewer disconnect reconciles from the task instead of exporting unknown', { timeout: 15000 }, async t => {
  const f = await fixture(), taskId = crypto.randomUUID(), conversationId = crypto.randomUUID()
  const originalFetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (!String(url).startsWith('https://work-contract-fixture.invalid')) return originalFetch(url as string, init)
    await new Promise(resolve => setTimeout(resolve, 1500))
    return draftCompletenessFixtureResponse(init) || response(wireTypes(JSON.parse(String(init?.body))))
  })
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  const controller = new AbortController()
  const streamResponse = await fetch(address + `/api/projects/${f.project.id}/script/director/chat/stream`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: controller.signal,
    body: JSON.stringify({ model_id: f.model.id, mode: 'script', workflow: { stage: 'outline', intent: 'stage_design' }, use_tools: false,
      messages: [{ role: 'user', text: '完成全剧故事设计，先提供草稿预览。' }],
      task: { id: taskId, conversation: { id: conversationId, messages: [{ id: 'question', role: 'user', text: '完成全剧故事设计，先提供草稿预览。' }] },
        execution: { title: '生成故事资料', request: '完成全剧故事设计，先提供草稿预览。', started_at: Date.now() } } }),
  })
  assert.equal(streamResponse.status, 200)
  const pending = streamResponse.body?.getReader().read().catch(() => undefined)
  await new Promise(resolve => setTimeout(resolve, 400)); controller.abort(); await pending
  let status = ''
  for (let index = 0; index < 200; index++) {
    status = one<{ status: string }>('SELECT status FROM script_director_tasks WHERE id=?', taskId)?.status || ''
    if (status === 'succeeded' || status === 'failed') break
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  assert.equal(status, 'succeeded', 'the server-owned task finishes after the viewer disconnects')
  const view = reconcileOperationCorrelation(`director:${taskId}`)!
  assert.equal(view.terminal.state, 'succeeded'); assert.equal(view.terminal.business_success, true)
  assert.equal(view.model.result_count, 9)
  assert.match(view.input_fingerprint || '', /^[a-f0-9]{64}$/)
  assert.equal(view.unknown_facts.includes('input_fingerprint_unknown'), false)
  assert.equal(operationCorrelationMetadataForTrace(`director:${taskId}`)!.result_count, 9)
  assert.equal(view.unknown_facts.includes('stream_terminal_unobserved'), false)
  assert.ok(view.history_facts.includes('stream_view_disconnected'))
  const resubscribed = await fetch(address + `/api/projects/${f.project.id}/script/director/tasks/${taskId}/stream`, { method: 'GET' })
  assert.equal(resubscribed.status, 200)
  await resubscribed.text()
  const afterResubscribe = reconcileOperationCorrelation(`director:${taskId}`)!
  assert.equal(afterResubscribe.terminal.state, 'succeeded')
  assert.equal(afterResubscribe.unknown_facts.includes('stream_terminal_unobserved'), false)
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', `director:${taskId}`)
  const restarted = reconcileOperationCorrelation(`director:${taskId}`)!
  assert.equal(restarted.terminal.state, 'succeeded')
  assert.equal(restarted.unknown_facts.includes('restart_unknown_outcome'), false)
})

test('a commit storage failure followed by a successful retry reports the written result, never the old failure', { timeout: 10000 }, async t => {
  const f = await fixture()
  t.mock.method(globalThis, 'fetch', async (_url, init) => draftCompletenessFixtureResponse(init) || response(wireTypes(JSON.parse(String(init?.body)))))
  const generated = await f.chat()
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft, project = f.project.id.replace(/'/g, "''")
  db.exec(`CREATE TEMP TRIGGER fail_artifact_insert BEFORE INSERT ON script_artifacts WHEN NEW.project_id='${project}' BEGIN SELECT RAISE(FAIL,'storage unavailable'); END`)
  const failure = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: draft.version, approved: true } })
  db.exec('DROP TRIGGER fail_artifact_insert')
  assert.equal(failure.statusCode, 500)
  const failedView = reconcileOperationCorrelation(`director-draft:${draft.id}:commit`)!
  assert.equal(failedView.terminal.state, 'failed'); assert.equal(failedView.persistence, 'failed')
  assert.equal(failedView.unknown_facts.includes('write_not_committed'), false)
  assert.ok(failedView.history_facts.includes('write_failed'))
  const retried = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: draft.version, approved: true } })
  assert.equal(retried.statusCode, 200, retried.body)
  assert.equal(f.script().artifacts!.filter(doc => scriptStageArtifacts.outline.includes(doc.artifact_type as any)).length, 9)
  const saved = reconcileOperationCorrelation(`director-draft:${draft.id}:commit`)!
  assert.equal(saved.terminal.state, 'succeeded'); assert.equal(saved.confirmation, 'confirmed'); assert.equal(saved.persistence, 'saved')
  assert.equal(saved.model.result_count, 9)
  assert.equal(saved.unknown_facts.includes('write_not_committed'), false)
  assert.ok(saved.history_facts.includes('write_failed'))
  const late = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: draft.version, approved: true } })
  assert.equal(late.statusCode, 409)
  const afterLate = reconcileOperationCorrelation(`director-draft:${draft.id}:commit`)!
  assert.equal(afterLate.terminal.state, 'succeeded'); assert.equal(afterLate.persistence, 'saved')
  assert.equal(afterLate.unknown_facts.includes('write_not_committed'), false)
  assert.ok(afterLate.history_facts.includes('request_rejected'))
})

test('a durable director success whose task status cannot persist is failed in the view and export, not the streamed done', { timeout: 15000 }, async t => {
  const f = await fixture(), taskId = crypto.randomUUID(), conversationId = crypto.randomUUID()
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    await new Promise(resolve => setTimeout(resolve, 20))
    return draftCompletenessFixtureResponse(init) || response(wireTypes(JSON.parse(String(init?.body))))
  })
  db.exec(`CREATE TEMP TRIGGER fail_director_success BEFORE UPDATE ON script_director_tasks WHEN NEW.status='succeeded'
    BEGIN SELECT RAISE(FAIL,'director task persist unavailable'); END`)
  try {
    const streamed = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/chat/stream`,
      payload: { model_id: f.model.id, mode: 'script', workflow: { stage: 'outline', intent: 'stage_design' }, use_tools: false,
        messages: [{ role: 'user', text: '完成全剧故事设计，先提供草稿预览。' }],
        task: { id: taskId, conversation: { id: conversationId, messages: [{ id: 'question', role: 'user', text: '完成全剧故事设计，先提供草稿预览。' }] },
          execution: { title: '生成故事资料', request: '完成全剧故事设计，先提供草稿预览。', started_at: Date.now() } } } })
    assert.equal(streamed.statusCode, 200)
    assert.match(streamed.body, /"type":"done"/)
    assert.match(streamed.body, /"type":"error"/)
  } finally { db.exec('DROP TRIGGER fail_director_success') }
  assert.equal(one<{ status: string }>('SELECT status FROM script_director_tasks WHERE id=?', taskId)?.status, 'failed')
  const view = reconcileOperationCorrelation(`director:${taskId}`)!
  assert.equal(view.terminal.state, 'failed'); assert.equal(view.terminal.business_success, false)
  assert.ok(view.unknown_facts.includes('stream_error'))
  assert.equal(view.history_facts.includes('late_terminal_ignored'), false)
  assert.equal(operationCorrelationMetadataForTrace(`director:${taskId}`)!.terminal_state, 'failed')
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', `director:${taskId}`)
  assert.equal(reconcileOperationCorrelation(`director:${taskId}`)!.terminal.state, 'failed')
})
