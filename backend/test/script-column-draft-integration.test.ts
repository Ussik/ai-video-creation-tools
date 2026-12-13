import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { scriptStageArtifacts, type StageArtifactType } from '@video-studio/shared/script/script-stage-content'
import type { Project, ScriptArtifact, ScriptScene } from '../src/infrastructure/database/db.js'
import type { ScriptSnapshot } from '../src/modules/script/script-document-tools.js'

const directory = await mkdtemp(join(tmpdir(), 'script-column-draft-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
const { buildApp } = await import('../src/app.js')
const { db, all, one, run } = await import('../src/infrastructure/database/db.js')
assert.equal(db.name, join(directory, 'studio.db'), 'column drafts must use their own temporary database')
const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })

async function api(method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
  assert.equal(response.statusCode, 200, response.body)
  return response.json()
}
function artifact(type: StageArtifactType, content?: string) {
  return { artifact_type: type, title: `${type}候选`, content: content || `${type}：林舟查清钥匙来历并归还旧约。` }
}
function wireTypes(body: any): StageArtifactType[] {
  const contract = body.response_format?.json_schema
  assert.equal(contract?.name, 'workflow_draft')
  const type = contract.schema.properties.artifacts.items.properties.artifact_type
  return type.enum || [type.const]
}
function response(types: StageArtifactType[], artifacts = types.map(type => artifact(type))) {
  return Response.json({ choices: [{ message: { content: JSON.stringify({ artifacts, scenes: [] }) }, finish_reason: 'stop' }] })
}
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}
const stageDocuments = (f: { script: () => ScriptSnapshot }, types: readonly StageArtifactType[]) =>
  (f.script().artifacts || []).filter(doc => (types as readonly string[]).includes(doc.artifact_type))

async function fixture() {
  const project: Project = await api('POST', '/api/projects', { name: '逐栏候选集成验证' })
  const provider = await api('POST', '/api/providers', { name: '离线逐栏模型', base_url: 'https://column-draft-fixture.invalid/v1' })
  const model = await api('POST', '/api/models', { provider_id: provider.id, name: '逐栏模型', remote_id: 'fixture', modality: 'text', protocol: 'chat_completions',
    settings: { stream: false, request_path: 'chat/completions', request_template: { messages: [{ role: 'user', content: '{{prompt}}' }] }, text_path: 'choices.0.message.content' } })
  const script = (): ScriptSnapshot => {
    const row = one<{ outline: string; characters: string; generation_options: string }>('SELECT * FROM scripts WHERE project_id=?', project.id)
    return { outline: row?.outline || '', characters: row?.characters || '', generation_options: JSON.parse(row?.generation_options || '{}'),
      artifacts: all<ScriptArtifact>('SELECT * FROM script_artifacts WHERE project_id=? ORDER BY position', project.id),
      scenes: all<ScriptScene>('SELECT * FROM script_scenes WHERE project_id=? ORDER BY position', project.id) }
  }
  const chat = (workflow: unknown, useTools = true,
    messages: Array<{ role: 'user' | 'assistant'; text: string }> = [{ role: 'user', text: '生成当前阶段草稿，先提供逐栏预览。' }]) =>
    app.inject({ method: 'POST', url: `/api/projects/${project.id}/script/director/chat`, payload: {
      model_id: model.id, mode: 'script', use_tools: useTools, workflow, messages } })
  const supplement = (draft: { id: string; version: string },
    messages: Array<{ role: 'user' | 'assistant'; text: string }> = [{ role: 'user', text: '只补齐当前候选缺少或依赖过期的栏目。' }]) =>
    app.inject({ method: 'POST', url: `/api/projects/${project.id}/script/director/chat`, payload: {
      model_id: model.id, mode: 'script', use_tools: false, generation_options: {},
      supplement_draft: { draft_id: draft.id, version: draft.version }, messages } })
  const seedCharactersPrerequisite = () => api('PUT', `/api/projects/${project.id}/script/artifacts`, { artifacts: [
    { artifact_type: 'outline', title: '已确认主线', content: '林舟返乡，调查旧约，归还钥匙。', episode_number: 0, status: 'ready' },
  ] })
  const streamChat = async (body: Record<string, unknown>, taskId: string, conversationId: string, text: string) => {
    const message = { id: crypto.randomUUID(), role: 'user', text }
    const result = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/script/director/chat/stream`, payload: {
      ...body, task: { id: taskId, conversation: { id: conversationId, messages: [message] }, execution: { title: '逐栏创作', request: text, started_at: Date.now() } },
      messages: [message] } })
    assert.equal(result.statusCode, 200, result.body)
    const events = [...result.body.matchAll(/^data: ?(.+)$/gm)].map(match => JSON.parse(match[1]!))
    const failure = events.find(event => event.type === 'error')
    const done = events.find(event => event.type === 'done')
    assert.ok(done, failure?.message || result.body.slice(-2000))
    return done
  }
  return { project, model, script, chat, supplement, streamChat, seedCharactersPrerequisite }
}

test('a biography-only response is persisted as an editable candidate and only relationships are requested after the biography edit', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = [], prompts: string[] = []
  await f.seedCharactersPrerequisite()
  const original = artifact('characters', 'BIO_ORIGINAL：林舟是返乡记者，与许宁互相信任。')
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init?.body)), types = wireTypes(body)
    calls.push(types); prompts.push(String(body.prompt || JSON.stringify(body)))
    if (types.length === 2) return response(types, [original]) // biography only, relationships omitted
    assert.deepEqual(types, ['relationships'], 'only the missing relationship column may be re-requested')
    return response(types, [artifact('relationships', 'RELATIONSHIP_FROM_EDITED_BIO：两人因旧约产生信任与冲突。')])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const value = generated.json()
  assert.equal(value.tool_draft.status, 'pending')
  assert.deepEqual(value.tool_draft.documents.map((doc: any) => doc.artifact_type), ['characters'])
  assert.deepEqual(value.tool_draft.column_draft.missing, ['relationships'])
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 0, 'a partial response cannot write formal documents')

  const progress = (await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress
  assert.deepEqual(progress.missing_artifacts, ['relationships'], 'the gap is explicit after refresh')
  assert.equal(progress.draft_id, value.tool_draft.id)
  assert.equal(progress.documents[0].content, original.content, 'the validated biography is recoverable without process memory')

  const editedBio = 'BIO_EDITED：林舟是调查记者，许宁救过他的妹妹；旧约因此产生新的利益冲突。'
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${value.tool_draft.id}`,
    { version: value.tool_draft.version, documents: [{ id: 'characters:0', content: editedBio }] })
  assert.notEqual(edited.version, value.tool_draft.version)
  assert.equal(edited.documents[0].content, editedBio, 'the manual biography revision is retained')

  const supplemented = await f.supplement(edited)
  assert.equal(supplemented.statusCode, 200, supplemented.body)
  const done = supplemented.json()
  assert.deepEqual(done.tool_draft.column_draft.missing, [])
  assert.ok(prompts.at(-1)!.includes('BIO_EDITED'), 'the relationship request binds the edited biography')
  assert.ok(!prompts.at(-1)!.includes('BIO_ORIGINAL'), 'the stale biography text is not sent as the current basis')
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 0, 'generation and supplement still need one author confirmation')
  assert.equal(calls.length, 2, 'the stage is one call and the gap one targeted call')

  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${done.tool_draft.id}/commit`, { version: done.tool_draft.version, approved: true })
  const accepted = f.script().artifacts!
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 2, 'one confirmation writes both columns together')
  assert.equal(accepted.find(doc => doc.artifact_type === 'characters')!.content, editedBio)
  assert.match(accepted.find(doc => doc.artifact_type === 'relationships')!.content, /RELATIONSHIP_FROM_EDITED_BIO/)
  const repeated = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${done.tool_draft.id}/commit`, payload: { version: done.tool_draft.version, approved: true } })
  assert.equal(repeated.statusCode, 409, 'double confirmation cannot write twice')
  const noGap = await f.supplement(done.tool_draft)
  assert.ok(noGap.statusCode >= 400, 'a complete draft cannot dispatch another supplement')
})

test('a relationships-only response is retained, names the missing biography, and the unresolved endpoint keeps its edge stale', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = []
  await f.seedCharactersPrerequisite()
  const relationship = artifact('relationships', 'EDGE_WITHOUT_BIO：林舟与许宁因旧约对立，但小传尚未返回。')
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    calls.push(types)
    if (calls.length === 1) return response(types, [relationship])
    return response(types, [artifact('characters', 'LATE_BIO：林舟是继承人。'), artifact('relationships', 'EDGE_WITH_BIO：关系已按小传补齐。')])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  assert.deepEqual(draft.documents.map((doc: any) => doc.artifact_type), ['relationships'])
  assert.deepEqual(draft.column_draft.missing, ['characters'])
  assert.deepEqual(draft.column_draft.stale, ['relationships'], 'a relationship generated without its endpoint is not silently trusted')
  const progress = (await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress
  assert.equal(progress.documents[0].content, relationship.content, 'either returned column is recoverable after refresh')
  const supplemented = await f.supplement(draft)
  assert.equal(supplemented.statusCode, 200, supplemented.body)
  assert.deepEqual([...calls.at(-1)!].sort(), ['characters', 'relationships'], 'the missing biography and its unresolved edge are requested together')
  const done = supplemented.json().tool_draft
  assert.deepEqual(done.column_draft.missing, [])
  assert.deepEqual(done.column_draft.stale, [])
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${done.id}/commit`, { version: done.version, approved: true })
  const accepted = stageDocuments(f, ['characters', 'relationships'])
  assert.equal(accepted.find(doc => doc.artifact_type === 'relationships')!.content, 'EDGE_WITH_BIO：关系已按小传补齐。')
})

test('eight of nine outline columns are retained and a supplement requests only the ninth before one confirmation', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = []
  const missing: StageArtifactType = 'world'
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init?.body)), types = wireTypes(body)
    calls.push(types)
    const generated = calls.length === 1 ? types.filter(type => type !== missing) : types
    return response(types, generated.map(type => artifact(type)))
  })
  const generated = await f.chat({ stage: 'outline', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const value = generated.json()
  assert.equal(value.tool_draft.documents.length, 8)
  assert.deepEqual(value.tool_draft.column_draft.missing, [missing])
  assert.equal(value.tool_draft.column_draft.stale.length, 0, 'a missing initial sibling does not invalidate the authored batch')
  const progress = (await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress
  assert.equal(progress.documents.length, 8)
  assert.deepEqual(progress.missing_artifacts, [missing])

  // The stored stage checkpoint keeps all eight columns and the missing marker.
  const checkpoint = one<{ payload: string }>('SELECT payload FROM script_generation_checkpoints WHERE project_id=?', f.project.id)!
  const steps = JSON.parse(checkpoint.payload).steps
  assert.ok(steps['work:document:outline:outline/draft'])
  assert.deepEqual(steps['work:columns:outline'].value.missing, [missing])

  const supplemented = await f.supplement(value.tool_draft)
  assert.equal(supplemented.statusCode, 200, supplemented.body)
  assert.deepEqual(calls.at(-1), [missing], 'the second request narrows to the absent column')
  const done = supplemented.json()
  assert.deepEqual(done.tool_draft.column_draft.missing, [])
  assert.equal(stageDocuments(f, [...scriptStageArtifacts.outline]).length, 0)
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${done.tool_draft.id}/commit`, { version: done.tool_draft.version, approved: true })
  assert.deepEqual(f.script().artifacts!.map(doc => doc.artifact_type).sort(), [...scriptStageArtifacts.outline].sort())
  assert.equal(calls.length, 2, 'nine columns cost one stage call plus one targeted gap call')
  const noGap = await f.supplement(done.tool_draft)
  assert.ok(noGap.statusCode >= 400, 'a complete outline cannot dispatch another supplement')
})

test('duplicate and out-of-scope columns are recorded instead of silently swallowed, and an incomplete candidate cannot be confirmed', async t => {
  const f = await fixture()
  await f.seedCharactersPrerequisite()
  const bio = artifact('characters', 'BIO_DUPLICATE：林舟是返乡记者。')
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls++
    if (calls === 1) return response(['characters'], [bio, bio, artifact('outline')])
    return response(wireTypes(JSON.parse(String(init?.body))), [artifact('relationships')])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  const categories = draft.column_draft.issues.map((issue: any) => issue.category).sort()
  assert.deepEqual(categories, ['duplicate', 'out_of_scope'])
  assert.deepEqual(draft.documents.map((doc: any) => doc.artifact_type), ['characters'], 'only the first valid column is usable')
  const progress = (await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress
  assert.deepEqual(progress.column_issues.map((issue: any) => issue.category).sort(), ['duplicate', 'out_of_scope'])
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: draft.version, approved: true } })
  assert.equal(blocked.statusCode, 422, blocked.body)
  assert.match(blocked.body, /未解决的越界\/重复\/非法项/)
  assert.deepEqual(draft.column_draft.missing, ['relationships'])
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 0)

  const supplemented = await f.supplement(draft)
  assert.equal(supplemented.statusCode, 200, supplemented.body)
  const completed = supplemented.json().tool_draft
  assert.deepEqual(completed.column_draft.missing, [])
  assert.deepEqual(completed.column_draft.issues.map((issue: any) => issue.category).sort(), ['duplicate', 'out_of_scope'],
    'a supplement for an unrelated missing column does not silently erase response-shape issues')
  const stillBlocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${completed.id}/commit`, payload: { version: completed.version, approved: true } })
  assert.equal(stillBlocked.statusCode, 422, stillBlocked.body)
  assert.equal(JSON.parse(stillBlocked.body).code, 'column_issues_unresolved')
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 0)
  const resolved = await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${completed.id}/issues/resolve`,
    { version: completed.version, indexes: [0, 1] })
  assert.deepEqual(resolved.column_draft.issues, [], 'the explicit exclusion resolves the selected issues')
  assert.deepEqual(resolved.column_draft.issue_history.map((issue: any) => issue.category).sort(), ['duplicate', 'out_of_scope'],
    'resolved issues remain available as history evidence')
  const after = (await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress
  assert.equal(after.column_issues, undefined)
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${resolved.id}/commit`, { version: resolved.version, approved: true })
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 2)
  assert.equal(stageDocuments(f, [...scriptStageArtifacts.outline]).length, 1, 'the out-of-scope outline in the response is never written')
})

test('a late supplement cannot overwrite a biography edited after dispatch, and the next request re-binds the new text', async t => {
  const f = await fixture(), started = deferred(), release = deferred(), calls: StageArtifactType[][] = []
  await f.seedCharactersPrerequisite()
  const bio = artifact('characters', 'BIO_BEFORE：林舟是返乡记者。')
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init?.body)), types = wireTypes(body)
    calls.push(types)
    if (types.length === 2) return response(types, [bio])
    started.resolve()
    await release.promise
    return response(types, [artifact('relationships', 'OLD_RELATIONSHIP_FROM_BEFORE_EDIT')])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  const draft = generated.json().tool_draft
  const pending = f.supplement(draft)
  await started.promise
  const editedBio = 'BIO_LATE_EDIT：林舟其实不是记者，而是旧宅的继承人。'
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [{ id: 'characters:0', content: editedBio }] })
  release.resolve()
  const late = await pending
  assert.equal(late.statusCode, 409, late.body)
  assert.equal(JSON.parse(late.body).code, 'column_draft_changed')
  assert.equal(JSON.parse(late.body).current_version, edited.version, 'the conflict identifies the newer hand-edited version')
  const reopened = await api('GET', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`)
  assert.equal(reopened.documents.find((doc: any) => doc.artifact_type === 'characters').content, editedBio, 'manual edit survives the late result')
  assert.ok(!reopened.documents.some((doc: any) => doc.artifact_type === 'relationships'), 'the late relationship is not merged')
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 0, 'the rejected late result writes nothing')

  const supplemented = await f.supplement({ id: reopened.id, version: reopened.version })
  assert.equal(supplemented.statusCode, 200, supplemented.body)
  assert.deepEqual(calls.at(-1), ['relationships'])
  const done = supplemented.json()
  assert.deepEqual(done.tool_draft.column_draft.missing, [])
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${done.tool_draft.id}/commit`, { version: done.tool_draft.version, approved: true })
  assert.equal(f.script().artifacts!.find(doc => doc.artifact_type === 'characters')!.content, editedBio)
  assert.match(f.script().artifacts!.find(doc => doc.artifact_type === 'relationships')!.content, /OLD_RELATIONSHIP/)
})

test('a dependency edit marks only its dependents stale, blocks the old relationship, and a targeted re-supplement recovers', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = []
  await f.seedCharactersPrerequisite()
  const bio = artifact('characters', 'BIO_V1：林舟是返乡记者，许宁是修复师。')
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    calls.push(types)
    if (types.length === 2) return response(types, [bio])
    return response(types, [artifact('relationships', `REL_${calls.length}：基于当前小传。`)])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  const draft = generated.json().tool_draft
  const supplemented = await f.supplement(draft)
  const done = supplemented.json().tool_draft
  const editedBio = 'BIO_V2：林舟是旧宅继承人，许宁曾隐瞒钥匙来历。'
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${done.id}`,
    { version: done.version, documents: [{ id: 'characters:0', content: editedBio }] })
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${done.id}/commit`, payload: { version: edited.version, approved: true } })
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.match(blocked.body, /人物关系/)
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 0)
  const progress = (await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress
  assert.deepEqual(progress.stale_artifacts, ['relationships'], 'only the dependent column is stale')
  const recovered = await f.supplement(edited)
  assert.equal(recovered.statusCode, 200, recovered.body)
  assert.deepEqual(calls.at(-1), ['relationships'], 'only the stale dependent is regenerated')
  const final = recovered.json().tool_draft
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${final.id}/commit`, { version: final.version, approved: true })
  assert.equal(f.script().artifacts!.find(doc => doc.artifact_type === 'characters')!.content, editedBio)
  assert.match(f.script().artifacts!.find(doc => doc.artifact_type === 'relationships')!.content, /^REL_3/)
})

test('a durable task keeps a partial column candidate and its targeted supplement available after a stream run', async t => {
  const f = await fixture(), conversationId = crypto.randomUUID(), calls: StageArtifactType[][] = []
  await f.seedCharactersPrerequisite()
  const bio = artifact('characters', 'DURABLE_BIO：林舟是返乡记者。')
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    calls.push(types)
    if (types.length === 2) return response(types, [bio])
    return response(types, [artifact('relationships', 'DURABLE_REL：关系已补齐。')])
  })
  const first = await f.streamChat({ model_id: f.model.id, mode: 'script', use_tools: false,
    workflow: { stage: 'characters', intent: 'stage_design' } }, crypto.randomUUID(), conversationId, '生成人物设定逐栏预览。')
  assert.equal(first.tool_draft.column_draft.missing[0], 'relationships')
  const taskRow = one<{ request_payload: string }>('SELECT request_payload FROM script_director_tasks WHERE project_id=? ORDER BY created_at DESC', f.project.id)!
  assert.match(taskRow.request_payload, /characters/)
  const second = await f.streamChat({ model_id: f.model.id, mode: 'script', use_tools: false,
    supplement_draft: { draft_id: first.tool_draft.id, version: first.tool_draft.version } }, crypto.randomUUID(), conversationId, '只补齐人物关系。')
  assert.deepEqual(calls.at(-1), ['relationships'])
  assert.deepEqual(second.tool_draft.column_draft.missing, [])
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 0)
})

test('a repeated supplement click is rejected before a second dispatch while the first request is still running', async t => {
  const f = await fixture(), started = deferred(), release = deferred(), calls: StageArtifactType[][] = []
  await f.seedCharactersPrerequisite()
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    calls.push(types)
    if (types.length === 2) return response(types, [artifact('characters', 'BIO_DOUBLE：林舟是返乡记者。')])
    started.resolve()
    await release.promise
    return response(types, [artifact('relationships', 'REL_DOUBLE：关系只写一次。')])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  const draft = generated.json().tool_draft
  const first = f.supplement(draft)
  await started.promise
  const secondPromise = f.supplement(draft)
  release.resolve()
  const completed = await first
  const second = await secondPromise
  assert.equal(second.statusCode, 409, second.body)
  assert.equal(completed.statusCode, 200, completed.body)
  assert.equal(calls.filter(types => types.length === 1 && types[0] === 'relationships').length, 1, 'only one targeted request was dispatched')
  assert.deepEqual(completed.json().tool_draft.column_draft.missing, [])
})

test('replacing the manuscript after a partial response blocks its old confirmation and keeps the candidate record', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = [], missing: StageArtifactType = 'episode_outline'
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    calls.push(types)
    const generated = calls.length === 1 ? types.filter(type => type !== missing) : types
    return response(types, generated.map(type => artifact(type)))
  })
  const generated = await f.chat({ stage: 'outline', intent: 'stage_design' })
  const draft = generated.json().tool_draft
  const supplemented = await f.supplement(draft)
  const done = supplemented.json().tool_draft
  assert.deepEqual(done.column_draft.missing, [])
  run("INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)", f.project.id, '原稿.txt', '全新的原稿正文。', new Date().toISOString())
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${done.id}/commit`, payload: { version: done.version, approved: true } })
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.equal(stageDocuments(f, [...scriptStageArtifacts.outline]).length, 0)
  assert.ok(one('SELECT payload FROM script_tool_drafts WHERE id=?', done.id), 'the candidate is retained for inspection')
})

test('an unknown relationship endpoint blocks adoption until the user supplies the missing biography, without discarding valid edges', async t => {
  const f = await fixture()
  await f.seedCharactersPrerequisite()
  const bio = artifact('characters', '## 林舟\n返乡记者，承诺归还钥匙。\n\n## 阿禾\n修复师，保管钥匙。')
  const relationship = artifact('relationships', '## 林舟与阿禾\n第1集由钥匙建立信任。\n\n## 林舟与王五\n第2集王五强行加入。')
  t.mock.method(globalThis, 'fetch', async () => response(['characters', 'relationships'], [bio, relationship]))
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: draft.version, approved: true } })
  assert.equal(blocked.statusCode, 422, blocked.body)
  assert.equal(JSON.parse(blocked.body).code, 'relationship_endpoint_conflict')
  assert.match(blocked.body, /王五/)
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 0, 'invalid edge cannot be partially adopted')

  const revisedBio = `${bio.content}\n\n## 王五\n第2集出现的旧宅看守。`
  const bioOnly = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [{ id: 'characters:0', content: revisedBio }] })
  const stale = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: bioOnly.version, approved: true } })
  assert.equal(stale.statusCode, 409, 'adding a biography does not retroactively validate the old relationship')
  assert.equal(JSON.parse(stale.body).code, 'column_dependency_changed')
  const revisedRelationship = '## 林舟与阿禾\n第1集由钥匙建立信任。\n\n## 林舟与王五\n第2集王五作为旧宅看守加入，关系已按小传核对。'
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: bioOnly.version, documents: [{ id: 'relationships:0', content: revisedRelationship }] })
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, { version: edited.version, approved: true })
  const accepted = stageDocuments(f, ['characters', 'relationships'])
  assert.equal(accepted.find(doc => doc.artifact_type === 'characters')!.content, revisedBio)
  assert.match(accepted.find(doc => doc.artifact_type === 'relationships')!.content, /林舟与王五/)
  assert.match(accepted.find(doc => doc.artifact_type === 'relationships')!.content, /林舟与阿禾/, 'valid edges remain unchanged')
})

test('a declared alias is accepted as a relationship endpoint and a same-name pair remains ambiguous', async t => {
  const f = await fixture()
  await f.seedCharactersPrerequisite()
  const bio = artifact('characters', '## 林舟\n别名：阿舟、林哥\n返乡记者。\n\n## 阿禾\n修复师。')
  t.mock.method(globalThis, 'fetch', async () => response(['characters', 'relationships'], [bio,
    artifact('relationships', '## 阿舟与阿禾\n第1集建立有限信任。')]))
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  const draft = generated.json().tool_draft
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, { version: draft.version, approved: true })
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 2)

  const g = await fixture()
  await g.seedCharactersPrerequisite()
  const ambiguous = artifact('characters', '## 林舟\n旧宅继承人。\n\n## 林舟\n返乡记者，另一个身份。\n\n## 阿禾\n修复师。')
  t.mock.method(globalThis, 'fetch', async () => response(['characters', 'relationships'], [ambiguous,
    artifact('relationships', '## 林舟与阿禾\n两人互相试探。')]))
  const second = await g.chat({ stage: 'characters', intent: 'stage_design' })
  const ambiguousDraft = second.json().tool_draft
  const denied = await app.inject({ method: 'POST', url: `/api/projects/${g.project.id}/script/director/tool-drafts/${ambiguousDraft.id}/commit`, payload: { version: ambiguousDraft.version, approved: true } })
  assert.equal(denied.statusCode, 422, denied.body)
  assert.match(denied.body, /多个同名人物/)
  assert.equal(stageDocuments(g, ['characters', 'relationships']).length, 0)
})

test('a supplement replays the author requirement bound to the candidate, not a later unrelated message, across a restart', async t => {
  const f = await fixture(), prompts: string[] = []
  await f.seedCharactersPrerequisite()
  const requirement = 'AUTHOR_REQ_9C1：只写人物小传，必须保留旧宅继承线索和林舟的记者身份；不要新增恋爱线。'
  const bio = artifact('characters', 'BIO_REQ：林舟是返乡记者，也是旧宅继承人。')
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init?.body)), types = wireTypes(body)
    prompts.push(JSON.stringify(body))
    if (types.length === 2) return response(types, [bio])
    return response(types, [artifact('relationships', 'REL_REQ：林舟与阿禾因旧宅继承产生冲突，后达成合作。')])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' }, true, [{ role: 'user', text: requirement }])
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  assert.ok(prompts[0]!.includes('AUTHOR_REQ_9C1'))
  const editedBio = 'BIO_EDITED_REQ：林舟是调查记者，旧宅继承人；与阿禾共同守护钥匙。'
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [{ id: 'characters:0', content: editedBio }] })

  // A fresh Fastify instance over the same isolated database proves the binding
  // is durable, not process memory.
  const restarted = buildApp()
  try {
    const result = await restarted.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/chat`, payload: {
      model_id: f.model.id, mode: 'script', use_tools: false, generation_options: {},
      supplement_draft: { draft_id: edited.id, version: edited.version },
      messages: [{ role: 'user', text: 'UNRELATED_EARLIER_SESSION：另一段无关闲聊。' }, { role: 'user', text: '只补关系。' }],
    } })
    assert.equal(result.statusCode, 200, result.body)
  } finally { await restarted.close() }
  const supplementPrompt = prompts.at(-1)!
  assert.ok(supplementPrompt.includes('AUTHOR_REQ_9C1'), 'the original author requirement survives the restart and supplement')
  assert.ok(supplementPrompt.includes('BIO_EDITED_REQ'), 'the edited biography is the current relationship basis')
  assert.ok(!supplementPrompt.includes('UNRELATED_EARLIER_SESSION'), 'a later unrelated message is not borrowed as context')
  assert.deepEqual(wireTypes(JSON.parse(supplementPrompt)), ['relationships'])
})

test('adding or replacing the manuscript rejects a supplement before dispatch and keeps the old candidate and edits', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = []
  await f.seedCharactersPrerequisite()
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    calls.push(types)
    return response(types, [artifact('characters', 'BIO_BEFORE_SOURCE：林舟是返乡记者。')])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  const draft = generated.json().tool_draft
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [{ id: 'characters:0', content: 'BIO_KEPT_AFTER_SOURCE：林舟仍是记者。' }] })
  run("INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)", f.project.id, '新原稿.txt', '后来上传的原稿。', new Date().toISOString())
  const beforeCalls = calls.length
  const refused = await f.supplement(edited)
  assert.equal(refused.statusCode, 409, refused.body)
  const conflict = JSON.parse(refused.body)
  assert.equal(conflict.code, 'column_source_changed')
  assert.equal(typeof conflict.current_source_version, 'string')
  assert.equal(calls.length, beforeCalls, 'no model request may be dispatched after the source changed')
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 0)
  const reopened = await api('GET', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`)
  assert.equal(reopened.documents.find((doc: any) => doc.artifact_type === 'characters').content, 'BIO_KEPT_AFTER_SOURCE：林舟仍是记者。')
  const visible = (await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress
  assert.equal(visible.source_conflict, true, 'the old candidate remains visible with an explicit source conflict')
  assert.equal(visible.documents[0].content, 'BIO_KEPT_AFTER_SOURCE：林舟仍是记者。')
})

test('a changed saved dependency or draft version is re-verified before a supplement request', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = []
  await api('PUT', `/api/projects/${f.project.id}/script/artifacts`, { artifacts: [
    { artifact_type: 'outline', title: '作者大纲', content: '林舟返乡，调查旧约。', episode_number: 0, status: 'ready' },
  ] })
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    calls.push(types)
    return response(types, [artifact('synopsis'), artifact('world')])
  })
  const generated = await f.chat({ stage: 'outline', operation: 'supplement', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  assert.ok(draft.documents.some((doc: any) => doc.artifact_type === 'outline' && doc.version), 'the accepted outline is preserved with its version')
  // Change the accepted outline after the candidate was retained.
  const current = await api('GET', `/api/projects/${f.project.id}`)
  const outline = current.script.artifacts.find((doc: any) => doc.artifact_type === 'outline')
  await api('PUT', `/api/projects/${f.project.id}/script/artifacts`, { artifacts: [
    { ...outline, content: '作者刚刚改写了大纲：林舟先查旧约，再归还钥匙。', status: 'ready', episode_number: 0 },
  ] })
  const beforeCalls = calls.length
  const refused = await f.supplement(draft)
  assert.equal(refused.statusCode, 409, refused.body)
  assert.equal(JSON.parse(refused.body).code, 'column_document_changed')
  assert.equal(calls.length, beforeCalls, 'a changed saved column prevents the next paid request')
  const reopened = await api('GET', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`)
  assert.ok(reopened.documents.some((doc: any) => doc.artifact_type === 'synopsis'))
})

test('a relationship generated before its biography stays stale when the supplement returns only the biography', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = []
  await f.seedCharactersPrerequisite()
  const oldRelationship = artifact('relationships', '## 林舟与许宁\n旧关系：在还没有小传时生成。')
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    calls.push(types)
    if (calls.length === 1) return response(types, [oldRelationship])
    if (calls.length === 2) return response(types, [artifact('characters', '## 林舟\n调查记者。\n\n## 许宁\n修复师。')])
    return response(types, [artifact('relationships', '## 林舟与许宁\n新关系：基于当前小传重新生成。')])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  const draft = generated.json().tool_draft
  assert.deepEqual(draft.column_draft.missing, ['characters'])
  assert.deepEqual(draft.column_draft.stale, ['relationships'])

  const partial = await f.supplement(draft)
  assert.equal(partial.statusCode, 200, partial.body)
  const afterBio = partial.json().tool_draft
  assert.deepEqual(calls.at(-1)!.sort(), ['characters', 'relationships'])
  assert.deepEqual(afterBio.column_draft.missing, [])
  assert.deepEqual(afterBio.column_draft.stale, ['relationships'], 'the unreturned old relationship must stay stale')
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${afterBio.id}/commit`, payload: { version: afterBio.version, approved: true } })
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.equal(JSON.parse(blocked.body).code, 'column_dependency_changed')
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 0)

  const repaired = await f.supplement(afterBio)
  assert.equal(repaired.statusCode, 200, repaired.body)
  assert.deepEqual(calls.at(-1), ['relationships'], 'the next step requests only the stale relationship')
  const done = repaired.json().tool_draft
  assert.deepEqual(done.column_draft.stale, [])
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${done.id}/commit`, { version: done.version, approved: true })
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 2)
  assert.match(stageDocuments(f, ['characters', 'relationships']).find(doc => doc.artifact_type === 'relationships')!.content, /新关系/)
})

test('editing a relationship before its biography arrives keeps the missing-dependency sentinel', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = []
  await f.seedCharactersPrerequisite()
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    calls.push(types)
    if (calls.length === 1) return response(types, [artifact('relationships', '## 林舟与许宁\n旧关系：小传尚未返回。')])
    return response(types, [artifact('characters', '## 林舟\n调查记者。\n\n## 许宁\n修复师。')])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  const draft = generated.json().tool_draft
  assert.deepEqual(draft.column_draft.stale, ['relationships'], 'a relationship without its biography starts stale')
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [{ id: 'relationships:0', content: '关系修订，暂不写端点。' }] })
  const partial = await f.supplement(edited)
  assert.equal(partial.statusCode, 200, partial.body)
  const afterBio = partial.json().tool_draft
  assert.deepEqual(afterBio.column_draft.stale, ['relationships'],
    'editing the relationship text must not clear the evidence that it predates the biography')
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${afterBio.id}/commit`, payload: { version: afterBio.version, approved: true } })
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.equal(JSON.parse(blocked.body).code, 'column_dependency_changed')
})

test('a complete character draft becomes column-aware so editing the biography only supplements the relationship', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = [], prompts: string[] = []
  await f.seedCharactersPrerequisite()
  const bio = artifact('characters', '## 林舟\n返乡记者。\n\n## 阿禾\n修复师。')
  const relationship = artifact('relationships', '## 林舟与阿禾\n第1集由钥匙建立信任。')
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init?.body)), types = wireTypes(body)
    calls.push(types); prompts.push(JSON.stringify(body))
    if (calls.length === 1) return response(types, [bio, relationship])
    return response(types, [artifact('relationships', '## 林舟与阿禾\n新关系：基于改后小传。')])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  assert.ok(draft.column_draft, 'a complete first draft still tracks per-column evidence')
  const editedBio = '## 林舟\n调查记者，旧宅继承人。\n\n## 阿禾\n修复师，共同守护钥匙。'
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [{ id: 'characters:0', content: editedBio }] })
  assert.deepEqual(edited.column_draft.stale, ['relationships'], 'editing the biography expires its old relationship')
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: edited.version, approved: true } })
  assert.equal(blocked.statusCode, 409, blocked.body)
  const supplemented = await f.supplement(edited)
  assert.equal(supplemented.statusCode, 200, supplemented.body)
  assert.deepEqual(calls.at(-1), ['relationships'], 'only the relationship is re-requested')
  assert.ok(prompts.at(-1)!.includes('调查记者'), 'the supplement is bound to the edited biography')
  const done = supplemented.json().tool_draft
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${done.id}/commit`, { version: done.version, approved: true })
  assert.match(stageDocuments(f, ['characters', 'relationships']).find(doc => doc.artifact_type === 'relationships')!.content, /新关系/)
})

test('an unrelated outline draft is not locked by pre-existing invalid relationship prose', async t => {
  const f = await fixture()
  await api('PUT', `/api/projects/${f.project.id}/script/artifacts`, { artifacts: [
    { artifact_type: 'characters', title: '旧人物', content: '## 林舟\n返乡记者。', episode_number: 0, status: 'ready' },
    { artifact_type: 'relationships', title: '旧关系', content: '## 林舟与王五\n没有小传的旧关系。', episode_number: 0, status: 'ready' },
  ] })
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    return response(types, types.map(type => artifact(type)))
  })
  const generated = await f.chat({ stage: 'outline', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  assert.deepEqual(draft.column_draft.relationship_issues ?? [], [], 'the outline draft has no relationship intent')
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, { version: draft.version, approved: true })
  assert.equal(stageDocuments(f, [...scriptStageArtifacts.outline]).length, 9)
  assert.match(stageDocuments(f, ['relationships'])[0]!.content, /没有小传的旧关系/, 'the unrelated saved relationship is untouched')
})

test('all author messages and a long first requirement survive the supplement replay instead of a last-N truncation', async t => {
  const f = await fixture(), prompts: string[] = []
  await f.seedCharactersPrerequisite()
  const longRequirement = `AUTHOR_REQ_LONG_11：只写人物小传，保留旧宅线索。${'甲'.repeat(22_000)}END_OF_LONG_REQUIREMENT`
  const messages = [
    { role: 'user' as const, text: longRequirement },
    ...Array.from({ length: 8 }, (_, index) => ({ role: index % 2 ? 'assistant' as const : 'user' as const, text: `无关讨论 ${index + 1}` })),
    { role: 'user' as const, text: '现在按上面的唯一要求生成人物小传，先预览。' },
  ]
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init?.body)), types = wireTypes(body)
    prompts.push(JSON.stringify(body))
    if (types.length === 2) return response(types, [artifact('characters', 'LONG_BIO：林舟是旧宅继承人。')])
    return response(types, [artifact('relationships', 'LONG_REL：林舟与阿禾共同守护旧宅。')])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' }, true, messages)
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  assert.equal(draft.bound_context.messages.length, 10, 'the full visible author context is retained')
  const supplemented = await f.supplement(draft)
  assert.equal(supplemented.statusCode, 200, supplemented.body)
  const prompt = prompts.at(-1)!
  assert.ok(prompt.includes('AUTHOR_REQ_LONG_11'))
  assert.ok(prompt.includes('END_OF_LONG_REQUIREMENT'), 'the complete long requirement is replayed, not truncated at 20k')
  assert.deepEqual(wireTypes(JSON.parse(prompt)), ['relationships'])
})

test('a supplement whose bound author context exceeds the usable budget is refused before dispatch', async t => {
  const f = await fixture(), calls: string[] = []
  await f.seedCharactersPrerequisite()
  const big = 'b'.repeat(10_100)
  const messages = Array.from({ length: 25 }, (_, index) => ({ role: index % 2 ? 'assistant' as const : 'user' as const, text: `${index}:` + big }))
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    calls.push(JSON.stringify(body))
    return response(wireTypes(body), [artifact('characters', 'BUDGET_BIO：林舟。')])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' }, true, messages)
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  const before = calls.length
  const refused = await f.supplement(draft)
  assert.equal(refused.statusCode, 422, refused.body)
  assert.equal(JSON.parse(refused.body).code, 'column_context_budget_exceeded')
  assert.equal(calls.length, before, 'an over-budget context never dispatches')
  assert.ok(one('SELECT payload FROM script_tool_drafts WHERE id=?', draft.id), 'the candidate and its hand edits are retained')
})

test('every outline column position can be the single missing column while the other eight remain valid', async t => {
  let activeMissing: StageArtifactType = 'outline', lastTypes: StageArtifactType[] = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(String(init?.body)), types = wireTypes(body)
    lastTypes = types
    const generated = types.length === 1 ? types : types.filter(type => type !== activeMissing)
    return response(types, generated.map(type => artifact(type)))
  })
  for (const missing of scriptStageArtifacts.outline) {
    const f = await fixture()
    activeMissing = missing
    const generated = await f.chat({ stage: 'outline', intent: 'stage_design' })
    assert.equal(generated.statusCode, 200, generated.body)
    const draft = generated.json().tool_draft
    assert.equal(draft.documents.length, 8, `missing ${missing} keeps the other eight`)
    assert.deepEqual(draft.column_draft.missing, [missing])
    assert.deepEqual(draft.column_draft.stale, [], `missing ${missing} is an absent initial value, not a changed upstream version`)
    const supplemented = await f.supplement(draft)
    assert.equal(supplemented.statusCode, 200, supplemented.body)
    assert.deepEqual(lastTypes, [missing], `only ${missing} is requested`)
    const done = supplemented.json().tool_draft
    assert.deepEqual(done.column_draft.missing, [])
    await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${done.id}/commit`, { version: done.version, approved: true })
    assert.equal(stageDocuments(f, [...scriptStageArtifacts.outline]).length, 9)
  }
})

test('a complete target with extra or duplicate artifacts stays blocked until the user explicitly excludes them', async t => {
  const f = await fixture()
  await f.seedCharactersPrerequisite()
  const bio = artifact('characters', '## 林舟\n返乡记者。\n\n## 阿禾\n修复师。')
  const relationship = artifact('relationships', '## 林舟与阿禾\n第1集建立信任。')
  t.mock.method(globalThis, 'fetch', async (_url, init) => response(wireTypes(JSON.parse(String(init?.body))),
    [bio, relationship, bio, artifact('outline', 'EXTRA_OUTLINE：不应写入。')]))
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  assert.deepEqual(draft.column_draft.missing, [])
  assert.deepEqual(draft.column_draft.issues.map((issue: any) => issue.category).sort(), ['duplicate', 'out_of_scope'])
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: draft.version, approved: true } })
  assert.equal(blocked.statusCode, 422, blocked.body)
  assert.equal(JSON.parse(blocked.body).code, 'column_issues_unresolved')
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 0)
  assert.equal(stageDocuments(f, [...scriptStageArtifacts.outline]).length, 1, 'the extra outline is only in the prerequisite, not this response')
  const resolved = await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/issues/resolve`,
    { version: draft.version, indexes: [0, 1] })
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${resolved.id}/commit`, { version: resolved.version, approved: true })
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 2)
  assert.equal(stageDocuments(f, [...scriptStageArtifacts.outline]).length, 1, 'the extra outline is never adopted')
})

test('editing only the outline marks exactly its dependents stale, and unchanged reserialization does not reset them', async t => {
  const f = await fixture()
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    return response(types, types.map(type => artifact(type)))
  })
  const generated = await f.chat({ stage: 'outline', intent: 'stage_design' })
  const draft = generated.json().tool_draft
  const outline = draft.documents.find((doc: any) => doc.artifact_type === 'outline')
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [{ id: outline.id, content: '作者只改了概要设计。' }] })
  const stale = [...edited.column_draft.stale].sort()
  assert.deepEqual(stale, scriptStageArtifacts.outline.filter(type => type !== 'outline').sort(), 'only columns depending on outline are stale')
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: edited.version, approved: true } })
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.equal(stageDocuments(f, [...scriptStageArtifacts.outline]).length, 0)
  const unchanged = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: edited.version, documents: edited.documents.map((doc: any) => ({ id: doc.id, content: doc.content })) })
  assert.deepEqual([...unchanged.column_draft.stale].sort(), stale, 'resending the unchanged body cannot certify old dependents')
  const stillBlocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: unchanged.version, approved: true } })
  assert.equal(stillBlocked.statusCode, 409, stillBlocked.body)
})

test('editing only locations expires the three downstream location columns', async t => {
  const f = await fixture()
  await api('PUT', `/api/projects/${f.project.id}/script/artifacts`, { artifacts: [
    { artifact_type: 'outline', title: '主线', content: '林舟返乡。', episode_number: 0, status: 'ready' },
    { artifact_type: 'characters', title: '人物', content: '## 林舟\n记者。', episode_number: 0, status: 'ready' },
  ] })
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    return response(types, types.map(type => artifact(type)))
  })
  const generated = await f.chat({ stage: 'locations', intent: 'stage_design' })
  const draft = generated.json().tool_draft
  const locations = draft.documents.find((doc: any) => doc.artifact_type === 'locations')
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [{ id: locations.id, content: '只改场景清单。' }] })
  assert.deepEqual([...edited.column_draft.stale].sort(), ['location_atmosphere', 'location_continuity', 'location_layouts'])
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: edited.version, approved: true } })
  assert.equal(blocked.statusCode, 409, blocked.body)
})

test('regenerate does not bypass the biography-to-relationship expiry', async t => {
  const f = await fixture()
  await api('PUT', `/api/projects/${f.project.id}/script/artifacts`, { artifacts: [
    { artifact_type: 'outline', title: '主线', content: '林舟返乡。', episode_number: 0, status: 'ready' },
    { artifact_type: 'characters', title: '人物', content: '## 林舟\n记者。', episode_number: 0, status: 'ready' },
    { artifact_type: 'relationships', title: '关系', content: '## 林舟与阿禾\n旧关系。', episode_number: 0, status: 'ready' },
  ] })
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    return response(types, [artifact('characters', '## 林舟\n新记者。\n\n## 阿禾\n修复师。'), artifact('relationships', '## 林舟与阿禾\n新关系。')])
  })
  const generated = await f.chat({ stage: 'characters', operation: 'regenerate', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  const characters = draft.documents.find((doc: any) => doc.artifact_type === 'characters')
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [{ id: characters.id, content: '## 林舟\n只改小传。\n\n## 阿禾\n修复师。' }] })
  assert.deepEqual(edited.column_draft.stale, ['relationships'])
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: edited.version, approved: true } })
  assert.equal(blocked.statusCode, 409, blocked.body)
})

test('a targeted supplement replaces one saved dependent, keeps the old candidate, and writes the formal column only once on confirmation', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = []
  const savedBio = '## 林舟\n旧记者。\n\n## 阿禾\n修复师。'
  const savedRelationship = '## 林舟与阿禾\n旧关系：基于旧小传。'
  await api('PUT', `/api/projects/${f.project.id}/script/artifacts`, { artifacts: [
    { artifact_type: 'characters', title: '人物设定', content: savedBio, episode_number: 0, status: 'ready' },
    { artifact_type: 'relationships', title: '人物关系', content: savedRelationship, episode_number: 0, status: 'ready' },
  ] })
  const regeneratedBio = '## 林舟\n新记者。\n\n## 阿禾\n修复师。'
  const regeneratedRelationship = '## 林舟与阿禾\n再生成：基于旧小传。'
  const newRelationship = '## 林舟与阿禾\n新关系：基于改后小传。'
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    calls.push(types)
    if (calls.length === 1) return response(types, [
      { artifact_type: 'characters', title: '人物设定', content: regeneratedBio },
      { artifact_type: 'relationships', title: '人物关系', content: regeneratedRelationship },
    ])
    assert.deepEqual(types, ['relationships'], 'the edited biography only re-requests its stale dependent')
    return response(types, [{ artifact_type: 'relationships', title: '人物关系', content: newRelationship }])
  })
  const generated = await f.chat({ stage: 'characters', operation: 'regenerate', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  const bio = draft.documents.find((doc: any) => doc.artifact_type === 'characters')
  const editedBio = '## 林舟\n调查记者。\n\n## 阿禾\n修复师。'
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [{ id: bio.id, content: editedBio }] })
  assert.deepEqual(edited.column_draft.stale, ['relationships'])
  const supplemented = await f.supplement(edited)
  assert.equal(supplemented.statusCode, 200, supplemented.body)
  const done = supplemented.json().tool_draft
  assert.equal(calls.length, 2, 'the authorized replacement costs exactly one request')
  assert.equal(done.column_draft.replaced_candidates.relationships.content, regeneratedRelationship,
    'the earlier candidate remains recoverable')
  assert.deepEqual(done.column_draft.stale, [])
  assert.equal(stageDocuments(f, ['characters'])[0]!.content, savedBio, 'the formal biography is unchanged before confirmation')
  assert.equal(stageDocuments(f, ['relationships'])[0]!.content, savedRelationship, 'the formal relationship is unchanged before confirmation')
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${done.id}/commit`, { version: done.version, approved: true })
  assert.equal(stageDocuments(f, ['characters'])[0]!.content, editedBio)
  assert.equal(stageDocuments(f, ['relationships'])[0]!.content, newRelationship)
  const repeated = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${done.id}/commit`, payload: { version: done.version, approved: true } })
  assert.equal(repeated.statusCode, 409, 'one confirmation writes the authorized target once')
})

test('a supplement cannot smuggle a rewrite of a saved column it did not target', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = []
  const savedBio = '## 林舟\n已保存小传。'
  await api('PUT', `/api/projects/${f.project.id}/script/artifacts`, { artifacts: [
    { artifact_type: 'characters', title: '人物设定', content: savedBio, episode_number: 0, status: 'ready' },
  ] })
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    calls.push(types)
    if (calls.length === 1) return response(types, [
      { artifact_type: 'characters', title: '人物设定', content: '## 林舟\n再生成小传。' },
      { artifact_type: 'relationships', title: '人物关系', content: '## 林舟与阿禾\n初始关系。' },
    ])
    assert.deepEqual(types, ['relationships'])
    return response(types, [
      { artifact_type: 'characters', title: '人物设定', content: '## 林舟\n模型试图越权重写。' },
      { artifact_type: 'relationships', title: '人物关系', content: '## 林舟与阿禾\n按当前小传补齐。' },
    ])
  })
  const generated = await f.chat({ stage: 'characters', operation: 'regenerate', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  assert.deepEqual(draft.column_draft.missing, [])
  // Editing the accepted biography expires the relationship, so only that
  // dependent is an authorized target of the next supplement.
  const editedBio = '## 林舟\n调查记者。'
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [{ id: draft.documents.find((doc: any) => doc.artifact_type === 'characters').id, content: editedBio }] })
  assert.deepEqual(edited.column_draft.stale, ['relationships'])
  const supplemented = await f.supplement(edited)
  assert.equal(supplemented.statusCode, 200, supplemented.body)
  const done = supplemented.json().tool_draft
  const bio = done.documents.find((doc: any) => doc.artifact_type === 'characters')
  assert.equal(bio.content, editedBio, 'the unrequested saved biography was not rewritten')
  assert.equal(done.column_draft.replaced_candidates, undefined)
  assert.deepEqual(done.column_draft.issues.map((issue: any) => issue.category), ['out_of_scope'])
  assert.equal(done.column_draft.issues[0].artifact_type, 'characters')
  assert.equal(stageDocuments(f, ['characters'])[0]!.content, savedBio)
})

test('an unchanged supplement echo keeps the old dependency evidence instead of clearing stale', async t => {
  const f = await fixture(), calls: StageArtifactType[][] = []
  await f.seedCharactersPrerequisite()
  const bio = { artifact_type: 'characters' as const, title: '人物设定', content: '## 林舟\n返乡记者。\n\n## 阿禾\n修复师。' }
  const relationship = { artifact_type: 'relationships' as const, title: '人物关系', content: '## 林舟与阿禾\n初始关系。' }
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    calls.push(types)
    if (calls.length === 1) return response(types, [bio, relationship])
    // The provider echoes the complete, unchanged relationship candidate.
    return response(types, [relationship])
  })
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  const draft = generated.json().tool_draft
  const editedBio = '## 林舟\n调查记者，旧宅继承人。\n\n## 阿禾\n修复师。'
  const edited = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [{ id: 'characters:0', content: editedBio }] })
  assert.deepEqual(edited.column_draft.stale, ['relationships'])
  const supplemented = await f.supplement(edited)
  assert.equal(supplemented.statusCode, 200, supplemented.body)
  const done = supplemented.json().tool_draft
  assert.deepEqual(calls.at(-1), ['relationships'])
  assert.deepEqual(done.column_draft.stale, ['relationships'], 'an unchanged echo cannot certify a dependent built from the old biography')
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${done.id}/commit`, payload: { version: done.version, approved: true } })
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.equal(JSON.parse(blocked.body).code, 'column_dependency_changed')
})

test('requesting only world while the response also returns hooks records the same-stage out-of-scope issue and never writes hooks', async t => {
  const f = await fixture()
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const types = wireTypes(JSON.parse(String(init?.body)))
    assert.deepEqual(types, ['world'])
    return response(types, [{ artifact_type: 'world', title: '背景设定', content: 'WORLD_ONLY：旧宅规则。' }, { artifact_type: 'hooks', title: '钩子预设', content: 'HOOKS_EXTRA：不应写入。' }])
  })
  const generated = await f.chat({ stage: 'outline', intent: 'stage_design', artifact_types: ['world'] })
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  assert.deepEqual(draft.documents.map((doc: any) => doc.artifact_type), ['world'])
  const issue = draft.column_draft.issues.find((item: any) => item.category === 'out_of_scope')
  assert.equal(issue.artifact_type, 'hooks', 'the same-stage extra is named like a cross-stage one')
  const progress = (await api('GET', `/api/projects/${f.project.id}`)).script_generation_progress
  assert.equal(progress.column_issues.find((item: any) => item.category === 'out_of_scope').artifact_type, 'hooks', 'the issue survives a reopen')
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: draft.version, approved: true } })
  assert.equal(blocked.statusCode, 422, blocked.body)
  assert.equal(JSON.parse(blocked.body).code, 'column_issues_unresolved')
  const resolved = await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/issues/resolve`, { version: draft.version, indexes: [0] })
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${resolved.id}/commit`, { version: resolved.version, approved: true })
  const saved = f.script().artifacts!
  assert.deepEqual(saved.map(doc => doc.artifact_type), ['world'], 'only the requested target is confirmed; the extra hooks is never written')
  assert.equal(saved[0]!.content, 'WORLD_ONLY：旧宅规则。')
})

test('a relationship heading naming two unknown endpoints is checked like a bullet and blocks adoption until corrected', async t => {
  const f = await fixture()
  await f.seedCharactersPrerequisite()
  t.mock.method(globalThis, 'fetch', async () => response(['characters', 'relationships'], [
    artifact('characters', '## 林舟\n返乡记者。'),
    artifact('relationships', '## 许宁与阿禾\n第1集结盟。'),
  ]))
  const generated = await f.chat({ stage: 'characters', intent: 'stage_design' })
  assert.equal(generated.statusCode, 200, generated.body)
  const draft = generated.json().tool_draft
  const issues = draft.column_draft.relationship_issues
  assert.equal(issues.length, 2, 'both unknown heading endpoints are reported')
  assert.deepEqual(issues.map((issue: any) => issue.category), ['relationship_endpoint_unverified', 'relationship_endpoint_unverified'])
  const blocked = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}/commit`, payload: { version: draft.version, approved: true } })
  assert.equal(blocked.statusCode, 422, blocked.body)
  assert.equal(JSON.parse(blocked.body).code, 'relationship_endpoint_conflict')
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 0)
  const corrected = await api('PUT', `/api/projects/${f.project.id}/script/director/tool-drafts/${draft.id}`,
    { version: draft.version, documents: [
      { id: 'characters:0', content: '## 林舟\n返乡记者。\n\n## 阿禾\n修复师。' },
      { id: 'relationships:0', content: '## 林舟与阿禾\n第1集由旧约结盟。' },
    ] })
  assert.deepEqual(corrected.column_draft.relationship_issues, [])
  assert.deepEqual(corrected.column_draft.stale, [])
  await api('POST', `/api/projects/${f.project.id}/script/director/tool-drafts/${corrected.id}/commit`, { version: corrected.version, approved: true })
  assert.equal(stageDocuments(f, ['characters', 'relationships']).length, 2, 'the corrected pair is adopted once')
})
