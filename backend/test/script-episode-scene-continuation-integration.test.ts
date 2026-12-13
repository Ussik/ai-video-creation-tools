import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import { scriptArtifactLabels, scriptStageArtifacts } from '@video-studio/shared/script/script-stage-content'
import { episodeSceneInsertionIndexes } from '@video-studio/shared/script/episode-scene-coverage'
import { draftCompletenessFixtureResponse } from './fixtures/script-draft-completeness.js'

const directory = await mkdtemp(join(tmpdir(), 'studio-episode-scene-continuation-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
const { buildApp } = await import('../src/app.js')
const { db, all } = await import('../src/infrastructure/database/db.js')
const { episodeVersion, bindEpisodeSceneIdentities } = await import('../src/modules/script/script-document-tools.js')
const { stageContinuationStateSchema } = await import('../src/modules/script/script-stage-continuation.js')
assert.equal(db.name, join(directory, 'studio.db'), 'episode continuation regression uses an isolated database')
const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })

async function api(method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown): Promise<any> {
  const response = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
  assert.equal(response.statusCode, 200, response.body)
  return response.json()
}
const artifacts = [{ artifact_type: 'episode_script', title: '第1集：院中归还',
  content: '第一场 院子 日\n出场人物：林舟、故友。\n林舟走进院子，将旧钥匙放在故友掌心。\n林舟：“物归原主。”\n故友握紧钥匙，打开旧门。门后传来久违的钟声。' }]
const scene = { heading: '院中归还', location: '院子', time_of_day: '日', characters: '林舟、故友',
  action: '林舟走进院子，将旧钥匙交还故友；故友握紧钥匙，打开旧门。', dialogue: '林舟：“物归原主。”', narration: '门后传来久违的钟声。', duration: 20 }

async function fixture(auto = false) {
  const project = await api('POST', '/api/projects', { name: '完整分集正文缺场次回归' })
  await api('PUT', `/api/projects/${project.id}/script/artifacts`, { artifacts:
    (['outline', 'characters', 'locations', 'props'] as const).flatMap(stage => scriptStageArtifacts[stage].map(artifact_type => ({
      artifact_type, title: scriptArtifactLabels[artifact_type], content: '林舟依照旧约把旧钥匙交还故友，在院子打开旧门，门后钟声响起。', status: 'ready',
    }))),
  })
  const provider = await api('POST', '/api/providers', { name: '离线分场接续', base_url: 'https://episode-scenes-fixture.invalid/v1' })
  const model = await api('POST', '/api/models', { provider_id: provider.id, name: '文本', remote_id: 'fixture', modality: 'text', protocol: 'responses',
    settings: { text_api: auto ? { mode: 'standard', output_mode: 'auto' } : { mode: 'standard', max_output_tokens: 65536 },
      ...(auto ? { text_capabilities: { version: 1, override: { budget_mode: 'separate', input_tokens: 1000000, output_tokens: 40000 } } } : {}),
      structured_output_mode: 'json_schema', context_window_tokens: 1000000 } })
  const formal = () => ({
    script: all('SELECT * FROM scripts WHERE project_id=?', project.id),
    documents: all('SELECT * FROM script_artifacts WHERE project_id=? ORDER BY position', project.id),
    scenes: all<{ id: string; heading: string; dialogue: string; episode_number: number }>('SELECT * FROM script_scenes WHERE project_id=? ORDER BY position', project.id),
    source: all('SELECT * FROM script_source_documents WHERE project_id=?', project.id),
    revisions: all('SELECT * FROM script_source_revisions WHERE project_id=?', project.id),
  })
  return { project, model, formal, director: `/api/projects/${project.id}/script/director` }
}

const threeScenes = ['门口', '院子', '里屋'].map((heading, i) => ({
  ...scene, heading, action: `林舟走进${heading}。`, duration: 10, dialogue: `林舟：“第${i + 1}把钥匙。”`, narration: '',
}))
const episodeBody = threeScenes.map((s, i) => `第${i + 1}场 ${s.heading}\n${s.action}\n${s.dialogue}`).join('\n')
async function preview(f: Awaited<ReturnType<typeof fixture>>, useTools: boolean, operation = 'generate', episode = 1) {
  return api('POST', `/api/projects/${f.project.id}/script/director/chat`, {
    model_id: f.model.id, mode: 'script', use_tools: useTools,
    workflow: { stage: 'episode', operation, scope: 'episode', episode_number: episode, intent: 'stage_design', artifact_types: ['episode_script'] },
    messages: [{ role: 'user', text: `生成第${episode}集完整剧本及对应分场，先给我预览。` }],
  })
}
type Fixture = Awaited<ReturnType<typeof fixture>>
function mockScenes(t: TestContext, scenes: unknown[], content = episodeBody, title = artifacts[0]!.title) {
  t.mock.method(globalThis, 'fetch', async url => {
    assert.match(String(url), /episode-scenes-fixture\.invalid/)
    return Response.json({ output_text: JSON.stringify({ artifacts: [{ ...artifacts[0], content, title }], scenes }) })
  })
}
function legacyDraft(scenes = threeScenes, content = episodeBody) {
  return { stage: 'episode', episode_number: 1, source_version: null, artifacts: [{ ...artifacts[0], content }], scenes }
}
async function adopt(f: Fixture, result: any, status: number, confirmed = false) {
  const tool = result.tool_draft, before = f.formal()
  const payload = { ...(tool ? { version: tool.version, approved: true } : result.draft),
    ...(confirmed ? { scene_coverage_confirmed: true } : {}) }
  const response = await app.inject({ method: tool ? 'POST' : 'PUT',
    url: tool ? `${f.director}/tool-drafts/${tool.id}/commit` : `${f.director}/draft`, payload })
  assert.equal(response.statusCode, status, response.body)
  if (status !== 200) assert.deepEqual(f.formal(), before)
  return response.json()
}
for (const useTools of [false, true]) for (const bad of [null, { heading: '  ' }, { duration: 0 }]) {
  test(`episode integrity / tools=${useTools} / ${JSON.stringify(bad)}`, async t => {
    const f = await fixture(), before = f.formal()
    const scenes = threeScenes.map((s, i) => ({ ...s, ...(bad ? i === 1 ? bad : {} : { source_scene_id: null }) }))
    mockScenes(t, scenes)
    const result = await preview(f, useTools)
    const draft = useTools ? result.tool_draft.workflow : result.draft
    assert.deepEqual(draft.scenes.map((s: typeof scene) => s.heading), bad ? ['门口', '里屋'] : ['门口', '院子', '里屋'])
    assert.deepEqual(f.formal(), before)
    if (!useTools) assert.ok(draft.episode_version)
    if (bad) {
      assert.equal(draft.scene_issues.length, 1)
      assert.equal(draft.scene_issues[0].index, 1)
      assert.deepEqual(draft.scene_issues[0].raw, scenes[1])
      assert.equal(draft.scene_issues[0].problems[0].field, Object.keys(bad)[0])
      assert.match((await adopt(f, result, 422, true)).detail, /第 2 场/)
      const corrected = threeScenes.map((s, index) => index === 1 ? { ...s, dialogue: '手动修订的对白' } : s)
      if (useTools) {
        const tool = result.tool_draft
        const edited = await api('PUT', `${f.director}/tool-drafts/${tool.id}`, {
          version: tool.version, documents: tool.documents.map(({ id, content }: any) => ({ id, content })), scenes: corrected, scene_issues: [] })
        assert.equal(edited.workflow.scene_issues, undefined)
        await adopt(f, result, 409)
        result.tool_draft = edited
      } else {
        delete draft.scene_issues
        await adopt(f, result, 422, true)
        draft.scenes = corrected
      }
    }
    await adopt(f, result, 200, !!bad)
    const written = f.formal().scenes
    assert.deepEqual(written.map(s => s.heading), threeScenes.map(s => s.heading))
    assert.equal(new Set(written.map(s => s.id)).size, 3)
    if (bad) assert.equal(written[1]!.dialogue, '手动修订的对白')
    await adopt(f, result, 409)
  })
}

test('episode integrity / legacy ID omissions create once and cannot overwrite an occupied episode or delete its tail', async () => {
  const f = await fixture()
  await adopt(f, { draft: legacyDraft() }, 200)
  assert.equal(f.formal().scenes.length, 3)
  await adopt(f, { draft: legacyDraft([scene], artifacts[0]!.content) }, 409, true)
})

test('episode integrity / the ordinary draft version belongs to one new episode and leaves the previous one intact', async t => {
  const f = await fixture()
  await adopt(f, { draft: legacyDraft() }, 200)
  const before = f.formal()
  mockScenes(t, threeScenes.map(s => ({ ...s, source_scene_id: null })), episodeBody, '第2集')
  const result = await preview(f, false, 'generate', 2)
  await adopt(f, { draft: { ...result.draft, episode_number: 3 } }, 409, true)
  await adopt(f, result, 200)
  const after = f.formal()
  assert.deepEqual(after.documents.slice(0, before.documents.length), before.documents)
  assert.deepEqual(after.scenes.filter(s => s.episode_number === 1), before.scenes)
  assert.equal(after.scenes.filter(s => s.episode_number === 2).length, 3)
  assert.equal(new Set(after.scenes.map(s => s.id)).size, 6)
})

function legacySceneVersion(projectId: string, episode: number) {
  // The pre-fix formula hashed SQLite rows in global position order.
  const rows = all('SELECT * FROM script_scenes WHERE project_id=? ORDER BY position', projectId)
    .filter((scene: any) => scene.episode_number === episode)
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}
function rewriteToolSceneVersion(id: string, value: string) {
  const row = db.prepare('SELECT payload FROM script_tool_drafts WHERE id=?').get(id) as { payload: string }
  db.prepare('UPDATE script_tool_drafts SET payload=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(row.payload), scene_version: value }), id)
}
async function savedSecondEpisode(f: Fixture) {
  await adopt(f, { draft: legacyDraft() }, 200)
  await adopt(f, { draft: { ...legacyDraft(), episode_number: 2,
    artifacts: [{ ...artifacts[0]!, title: '第2集', content: episodeBody }] } }, 200)
  return f.formal().scenes.filter((scene: any) => scene.episode_number === 2)
}

test('episode integrity / a pending tool draft from the pre-fix global scene version still commits', async t => {
  const f = await fixture(), saved = await savedSecondEpisode(f)
  mockScenes(t, threeScenes.map((s, i) => ({ ...s, source_scene_id: saved[i]!.id })), episodeBody, '第2集')
  const result = await preview(f, true, 'regenerate', 2)
  assert.ok(result.tool_draft)
  rewriteToolSceneVersion(result.tool_draft.id, legacySceneVersion(f.project.id, 2))
  await adopt(f, result, 200)
  assert.equal(f.formal().scenes.filter((scene: any) => scene.episode_number === 2).length, 3)
})

test('episode integrity / the legacy scene version still rejects changed scenes', async t => {
  const f = await fixture(), saved = await savedSecondEpisode(f)
  mockScenes(t, threeScenes.map((s, i) => ({ ...s, source_scene_id: saved[i]!.id })), episodeBody, '第2集')
  const result = await preview(f, true, 'regenerate', 2)
  rewriteToolSceneVersion(result.tool_draft.id, legacySceneVersion(f.project.id, 2))
  db.prepare('UPDATE script_scenes SET action=? WHERE id=?').run('另一页面新动作', saved[1]!.id)
  await adopt(f, result, 409)
})

for (const conflict of ['none', 'document', 'scene'] as const) {
  test(`episode integrity / redesign keeps existing ID and two new null slots / conflict=${conflict}`, async t => {
    const f = await fixture()
    await adopt(f, { draft: legacyDraft([scene], artifacts[0]!.content) }, 200, true)
    const original = f.formal().scenes[0]!.id
    mockScenes(t, threeScenes.map((s, i) => ({ ...s, source_scene_id: i ? null : original })))
    const result = await preview(f, true, 'regenerate')
    const workflow = result.tool_draft.workflow
    assert.deepEqual(workflow.scenes.map((s: any) => s.source_scene_id), [original, undefined, undefined])
    if (conflict === 'document') db.prepare("UPDATE script_artifacts SET content='另一页面新正文' WHERE project_id=? AND episode_number=1").run(f.project.id)
    if (conflict === 'scene') db.prepare("UPDATE script_scenes SET action='另一页面新动作' WHERE id=?").run(original)
    if (conflict !== 'none') return void await adopt(f, result, 409)
    await adopt(f, result, 200)
    const written = f.formal().scenes
    assert.equal(written[0]!.id, original)
    assert.deepEqual(written.map(s => s.heading), threeScenes.map(s => s.heading))
    assert.equal(new Set(written.map(s => s.id)).size, 3)
    await adopt(f, result, 409)
  })
}

test('episode integrity / omitted old identity fails and explicit deletion invalidates a pending redesign', async t => {
  const f = await fixture()
  await adopt(f, { draft: legacyDraft() }, 200)
  const saved = f.formal().scenes
  const scenes = threeScenes.map((s, i) => ({ ...s, source_scene_id: saved[i]!.id }))
  mockScenes(t, scenes)
  const result = await preview(f, true, 'regenerate')
  const tool = result.tool_draft
  const { validateWorkflowScenes } = await import('../src/modules/script/script-document-tools.js')
  const missing = scenes.map((s, i) => i === 1 ? { ...s, source_scene_id: undefined } : s)
  assert.throws(() => validateWorkflowScenes({ scenes: saved as any }, { ...tool.workflow, scenes: missing }),
    { code: 'episode_scene_identity_missing' })
  for (const edited of [missing, scenes.slice(0, 2)]) {
    const rejected = await app.inject({ method: 'PUT', url: `${f.director}/tool-drafts/${tool.id}`,
      payload: { version: tool.version, documents: tool.documents.map(({ id, content }: any) => ({ id, content })), scenes: edited } })
    assert.equal(rejected.statusCode, 422, rejected.body)
  }
  const deletion = await app.inject({ method: 'DELETE', url: `/api/script-scenes/${saved[1]!.id}` })
  assert.equal(deletion.statusCode, 200, deletion.body)
  await adopt(f, result, 409, true)
  assert.deepEqual(f.formal().scenes.map(s => s.id), [saved[0]!.id, saved[2]!.id])
})

test('episode integrity / edited tool document is checked again before writing', async t => {
  const f = await fixture()
  mockScenes(t, threeScenes)
  const { tool_draft: tool } = await preview(f, true)
  const edited = await api('PUT', `${f.director}/tool-drafts/${tool.id}`, {
    version: tool.version, documents: [{ id: tool.documents[0].id, content: episodeBody.split('第3场')[0] }] })
  await adopt(f, { tool_draft: edited }, 422, true)
})

test('episode integrity / shared dialogue does not hide swapped actions, literal null and natural language are valid', async () => {
  const f = await fixture()
  const scenes = threeScenes.map(s => ({ ...s, dialogue: '林舟：“走吧。”' }))
  const content = scenes.map((s, i) => `【第${i + 1}场】${s.heading} source_scene_id:null\n第一场雨下起来了。\n${s.action}\n${s.dialogue}`).join('\n')
  const swapped = scenes.map((s, i) => ({ ...s, action: scenes[2 - i]!.action }))
  await adopt(f, { draft: legacyDraft(swapped, content) }, 422, true)
  await adopt(f, { draft: legacyDraft(scenes, content) }, 200)
})

test('episode integrity / even an explicit review cannot waive a missing or swapped scene', async () => {
  const f = await fixture()
  await adopt(f, { draft: legacyDraft(threeScenes.slice(0, 1)) }, 422, true)
  await adopt(f, { draft: legacyDraft([...threeScenes].reverse()) }, 422, true)
  await adopt(f, { draft: legacyDraft(threeScenes, episodeBody.replace('门口\n', '门口 场次ID=foreign\n')) }, 422, true)
  const draft = legacyDraft(threeScenes, '手改的连续正文，没有分场标记。')
  assert.equal((await adopt(f, { draft }, 409)).code, 'scene_coverage_confirmation_required')
  await adopt(f, { draft }, 200, true)
})

for (const conflict of ['document', 'scene']) test(`episode integrity / ordinary preview cannot overwrite concurrent ${conflict}`, async t => {
  const f = await fixture()
  mockScenes(t, threeScenes)
  const result = await preview(f, false)
  await adopt(f, { draft: legacyDraft() }, 200)
  if (conflict === 'document') db.prepare('DELETE FROM script_scenes WHERE project_id=?').run(f.project.id)
  else db.prepare('DELETE FROM script_artifacts WHERE project_id=? AND episode_number=1').run(f.project.id)
  await adopt(f, result, 409)
})

test('one episode envelope carries the script and its scenes, and a missing scene list stops', { timeout: 30000 }, async t => {
  for (const auto of [false, true]) for (const explicitContract of [false, true]) for (const useTools of [true, false]) for (const omitted of auto ? [true] : [false, true]) {
    await t.test(`${auto ? 'auto capacity' : 'legacy fixed65536'} / ${explicitContract ? 'stream, explicit' : 'JSON, legacy'} contract / ${useTools ? 'tool' : 'JSON'} draft / scenes ${omitted ? 'omitted' : 'present'}`, async t => {
      const f = await fixture(auto), before = f.formal(), generationNames: string[] = []
      let reviews = 0
      t.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.match(String(url), /episode-scenes-fixture\.invalid/)
        const review = draftCompletenessFixtureResponse(init)
        if (review) { reviews++; return review }
        const body = JSON.parse(String(init?.body)), prompt = body.input as string
        assert.equal(body.max_output_tokens, auto ? 40000 : 65536, 'generation uses the actual request budget and preserves fixed65536')
        if (prompt.includes('本次独立调用只理解创作者意图')) return Response.json({ output_text: JSON.stringify({
          action: 'draft', operation: 'create', authorization: 'explicit',
          workflow: { stage: 'episode', scope: 'episode', episode_number: 1, intent: 'stage_design', artifact_types: ['episode_script'] },
          creative_brief: '生成第1集完整剧本正文及对应分场，先提供草稿预览。',
        }) })
        const name = body.text.format.name as string
        generationNames.push(name)
        assert.equal(name, 'workflow_draft')
        assert.equal(generationNames.length, 1, 'a fresh episode does not continue into another body call')
        assert.ok(body.text.format.schema.required.includes('scenes'), 'episode wire schema requires scenes')
        assert.equal(body.text.format.schema.properties.scenes.minItems, 1)
        return Response.json({ output_text: JSON.stringify(omitted ? { artifacts } : { artifacts, scenes: [scene] }) })
      })
      const workflow = { stage: 'episode', scope: 'episode', episode_number: 1,
        ...(explicitContract ? { intent: 'stage_design', artifact_types: ['episode_script'] } : {}) }
      const response = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/chat${explicitContract ? '/stream' : ''}`,
        payload: { model_id: f.model.id, mode: 'script', use_tools: useTools, workflow,
          messages: [{ role: 'user', text: '按已确认资料生成第1集完整剧本及对应分场，先给我预览，不保存。' }] } })
      assert.deepEqual(generationNames, ['workflow_draft'])
      assert.equal(reviews, 0, 'the stage route does not add a quality-review model call')
      assert.deepEqual(f.formal(), before, 'preview cannot write accepted documents, scenes or source')
      if (omitted) {
        assert.match(explicitContract ? response.body : response.body, /分场/)
        if (!explicitContract) assert.ok(response.statusCode >= 400, response.body)
        return
      }
      assert.equal(response.statusCode, 200, response.body)
      const generated = explicitContract
        ? response.body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))).find(event => event.type === 'done')
        : response.json()
      assert.ok(generated, response.body)
      const draft = useTools ? generated.tool_draft?.workflow : generated.draft
      assert.ok(draft, response.body)
      assert.deepEqual(draft.artifacts, artifacts, 'original title and prose remain unchanged')
      assert.deepEqual(draft.scenes, [scene])
      if (useTools) assert.equal(generated.tool_draft.status, 'pending')
    })
  }
})


test('ordinary supplement and tool-draft commits refuse positional incident identity and preserve shots', async t => {
  const f = await fixture()
  const first = threeScenes[0]!, second = threeScenes[2]!
  const content = `第1场 ${first.heading}\n${first.action}\n${first.dialogue}\n第2场 ${second.heading}\n${second.action}\n${second.dialogue}`
  await adopt(f, { draft: legacyDraft([first, second], content) }, 200)
  const saved = f.formal().scenes
  const firstId = saved.find(scene => scene.heading === first.heading)!.id
  const secondId = saved.find(scene => scene.heading === second.heading)!.id
  const shots = await api('POST', `/api/projects/${f.project.id}/script/convert-to-shots`, { scene_ids: [firstId, secondId] })
  db.prepare('DELETE FROM script_artifacts WHERE project_id=? AND episode_number=1').run(f.project.id)
  const snapshot = () => { const formal = f.formal(); return { outline: formal.script[0]?.outline || '', characters: formal.script[0]?.characters || '',
    generation_options: {}, artifacts: formal.documents, scenes: formal.scenes } }
  const draft = (scenes: unknown[], extra: Record<string, unknown> = {}) => ({ stage: 'episode', operation: 'supplement', episode_number: 1,
    source_version: null, scene_coverage_confirmed: true,
    artifacts: [{ artifact_type: 'episode_script', title: '第1集', content: scenes.map((item: any, index: number) => `第${index + 1}场 ${item.heading}\n${item.action}\n${item.dialogue}`).join('\n') }],
    scenes, ...extra })
  const put = async (scenes: unknown[], extra: Record<string, unknown> = {}) => app.inject({ method: 'PUT', url: `${f.director}/draft`,
    payload: draft(scenes, { ...extra, episode_version: episodeVersion(f.project.id, snapshot() as never, draft(scenes) as never) }) })
  const reversed = await put([second, first])
  assert.equal(reversed.statusCode, 200, reversed.body)
  const updated = f.formal().scenes
  assert.equal(updated.find(scene => scene.heading === second.heading)!.id, secondId)
  assert.equal(updated.find(scene => scene.heading === first.heading)!.id, firstId)
  for (const shot of shots.shots) {
    const bound = updated.find(scene => scene.id === shot.source_scene_id)!
    assert.equal(shot.source_scene_id, bound.heading === first.heading ? firstId : secondId, 'shots stay with their scene content')
  }
  assert.equal(f.formal().documents.filter(doc => doc.episode_number === 1).length, 1, 'the missing document is created once')
  const stableScenes = JSON.stringify(f.formal().scenes), stableShots = JSON.stringify(all('SELECT * FROM shots WHERE project_id=? ORDER BY position', f.project.id))
  const ambiguous = await put([{ ...first, heading: first.heading }, { ...first, heading: first.heading }], { operation: 'generate' })
  assert.equal(ambiguous.statusCode, 409, ambiguous.body)
  assert.equal(JSON.parse(ambiguous.body).code, 'episode_scene_identity_review_required')
  assert.equal(JSON.stringify(f.formal().scenes), stableScenes, 'ambiguous identity writes no scene')
  assert.equal(JSON.stringify(all('SELECT * FROM shots WHERE project_id=? ORDER BY position', f.project.id)), stableShots, 'ambiguous identity keeps shots')
  const partial = await put([{ ...second, source_scene_id: secondId }, { ...first }], { operation: 'generate' })
  assert.equal(partial.statusCode, 422, partial.body)
  assert.equal(JSON.parse(partial.body).code, 'episode_scene_identity_missing')
  assert.equal(JSON.stringify(f.formal().scenes), stableScenes, 'a partial identity set writes nothing')
  const explicit = await put([{ ...second, source_scene_id: secondId }, { ...first, source_scene_id: firstId }], { operation: 'generate' })
  assert.equal(explicit.statusCode, 200, explicit.body)
  const appended = await put([{ ...first }, { ...second }, { ...scene, heading: '新增场', action: '新增动作。' }], { operation: 'generate' })
  assert.equal(appended.statusCode, 200, appended.body)
  const final = f.formal().scenes
  assert.equal(final.find(scene => scene.heading === first.heading)!.id, firstId)
  assert.equal(final.find(scene => scene.heading === second.heading)!.id, secondId)
  assert.ok(![firstId, secondId].includes(final.find(scene => scene.heading === '新增场')!.id))
})

test('director tool-draft supplement maps reversed scenes by content or blocks ambiguity before commit', async t => {
  const f = await fixture()
  const first = threeScenes[0]!, second = threeScenes[2]!
  const content = `第1场 ${first.heading}\n${first.action}\n${first.dialogue}\n第2场 ${second.heading}\n${second.action}\n${second.dialogue}`
  await adopt(f, { draft: legacyDraft([first, second], content) }, 200)
  const saved = f.formal().scenes
  const firstId = saved.find(scene => scene.heading === first.heading)!.id
  const secondId = saved.find(scene => scene.heading === second.heading)!.id
  db.prepare('DELETE FROM script_artifacts WHERE project_id=? AND episode_number=1').run(f.project.id)
  const before = f.formal()
  mockScenes(t, [second, first], `第1场 ${second.heading}\n${second.action}\n${second.dialogue}\n第2场 ${first.heading}\n${first.action}\n${first.dialogue}`, '第1集')
  const workflow = { stage: 'episode', operation: 'supplement', scope: 'episode', episode_number: 1, intent: 'stage_design', artifact_types: ['episode_script'] }
  const result = await api('POST', `${f.director}/chat`, { model_id: f.model.id, mode: 'script', use_tools: true, workflow, messages: [{ role: 'user', text: '补齐本集缺失正文和分场。' }] })
  assert.ok(result.tool_draft, result.reply)
  assert.equal(result.tool_draft.workflow.scenes.find((scene: any) => scene.heading === second.heading).source_scene_id, secondId)
  assert.equal(result.tool_draft.workflow.scenes.find((scene: any) => scene.heading === first.heading).source_scene_id, firstId)
  await api('POST', `${f.director}/tool-drafts/${result.tool_draft.id}/commit`, { version: result.tool_draft.version, approved: true })
  const after = f.formal().scenes
  assert.equal(after.find(scene => scene.heading === second.heading)!.id, secondId)
  assert.equal(after.find(scene => scene.heading === first.heading)!.id, firstId)

  const ambiguousFixture = await fixture()
  const sameContent = `第1场 ${first.heading}\n${first.action}\n${first.dialogue}`
  await adopt(ambiguousFixture, { draft: legacyDraft([first], sameContent) }, 200)
  const ambiguousSaved = ambiguousFixture.formal().scenes[0]!
  db.prepare('DELETE FROM script_artifacts WHERE project_id=? AND episode_number=1').run(ambiguousFixture.project.id)
  const ambiguousBefore = ambiguousFixture.formal()
  mockScenes(t, [first, first], `第1场 ${first.heading}\n${first.action}\n${first.dialogue}`, '第1集')
  const ambiguousPreview = await app.inject({ method: 'POST', url: `${ambiguousFixture.director}/chat`, payload: { model_id: ambiguousFixture.model.id, mode: 'script', use_tools: true, workflow, messages: [{ role: 'user', text: '补齐本集缺失正文和分场。' }] } })
  assert.equal(ambiguousPreview.statusCode, 200, ambiguousPreview.body)
  const ambiguousTool = JSON.parse(ambiguousPreview.body).tool_draft
  assert.ok(ambiguousTool.identity_review.length)
  const ambiguousCommit = await app.inject({ method: 'POST', url: `${ambiguousFixture.director}/tool-drafts/${ambiguousTool.id}/commit`, payload: { version: ambiguousTool.version, approved: true } })
  assert.equal(ambiguousCommit.statusCode, 409, ambiguousCommit.body)
  assert.equal(JSON.parse(ambiguousCommit.body).code, 'episode_scene_identity_review_required')
  assert.deepEqual(ambiguousFixture.formal(), ambiguousBefore)
  assert.equal(ambiguousFixture.formal().scenes[0]!.id, ambiguousSaved.id)
})

async function repairFixture() {
  const f = await fixture()
  const first = threeScenes[0]!, second = threeScenes[2]!
  const firstBody = `第1场 ${first.heading}\n${first.action}\n${first.dialogue}\n第2场 ${second.heading}\n${second.action}\n${second.dialogue}`
  await adopt(f, { draft: legacyDraft([first, second], firstBody) }, 200)
  const saved = f.formal().scenes
  const firstId = saved.find(scene => scene.heading === first.heading)!.id
  const secondId = saved.find(scene => scene.heading === second.heading)!.id
  const shots = await api<{ shots: Array<{ id: string; source_scene_id: string }> }>('POST', `/api/projects/${f.project.id}/script/convert-to-shots`, { scene_ids: [firstId, secondId] })
  const assetId = `asset-${f.project.id}`
  db.prepare('INSERT INTO assets (id, project_id, shot_id, kind, filename, path, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(assetId, f.project.id, shots.shots[0]!.id, 'image', '旧素材.png', '/fixture/image.png', 'generated', new Date().toISOString())
  db.prepare('UPDATE shots SET selected_asset_id=? WHERE id=?').run(assetId, shots.shots[0]!.id)
  db.prepare('DELETE FROM script_artifacts WHERE project_id=? AND episode_number=1').run(f.project.id)
  return { f, first, second, firstId, secondId, shots, assetId }
}

function toolSupplementMock(t: TestContext, scenes: unknown[], content: string, counter: { calls: number }) {
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    counter.calls++
    assert.match(String(url), /episode-scenes-fixture\.invalid/)
    return Response.json({ output_text: JSON.stringify({ artifacts: [{ ...artifacts[0], content, title: '第1集' }], scenes }) })
  })
}

async function supplementDraft(f: Awaited<ReturnType<typeof fixture>>, content?: string) {
  return api('POST', `${f.director}/chat`, { model_id: f.model.id, mode: 'script', use_tools: true,
    workflow: { stage: 'episode', operation: 'supplement', scope: 'episode', episode_number: 1, intent: 'stage_design', artifact_types: ['episode_script'] },
    messages: [{ role: 'user', text: '补齐本集缺失正文和分场，先给预览。' }] })
}

test('tool supplement keeps a bad new slot editable and applies the author correction without another model call', async t => {
  const { f, first, second, firstId, secondId, shots, assetId } = await repairFixture()
  const counter = { calls: 0 }
  const bad = { ...threeScenes[1], heading: '', action: '新增场动作保留。' }
  toolSupplementMock(t, [first, bad, second], `第1场 ${first.heading}\n${first.action}\n第2场 新增场\n新增场动作保留。\n第3场 ${second.heading}\n${second.action}`, counter)
  const preview = await supplementDraft(f)
  const tool = preview.tool_draft
  assert.equal(counter.calls, 1)
  assert.deepEqual(tool.workflow.scenes.map((scene: typeof first) => scene.heading), [first.heading, second.heading])
  assert.equal(tool.workflow.scenes[0].source_scene_id, firstId)
  assert.equal(tool.workflow.scenes[1].source_scene_id, secondId)
  assert.equal(tool.workflow.scene_issues[0].index, 1)
  assert.match(JSON.stringify(tool.workflow.scene_issues[0].raw), /新增场动作保留/)
  const corrected = [
    tool.workflow.scenes[0],
    { ...bad, heading: '新增场', duration: 10 },
    tool.workflow.scenes[1],
  ]
  const edited = await api('PUT', `${f.director}/tool-drafts/${tool.id}`, { version: tool.version,
    documents: tool.documents.map(({ id, content }: any) => ({ id, content })),
    scenes: corrected.map(({ episode_number: _episode, ...scene }: any) => scene), scene_issues: [] })
  assert.equal(edited.identity_review, undefined)
  const reopened = await api('GET', `${f.director}/tool-drafts/${tool.id}`)
  assert.equal(reopened.status, 'pending')
  assert.deepEqual(reopened.workflow.scenes.map((scene: typeof first) => scene.heading), [first.heading, '新增场', second.heading])
  assert.equal(counter.calls, 1, 'repair, save and reopen do not call the model')
  await api('POST', `${f.director}/tool-drafts/${tool.id}/commit`, { version: reopened.version, approved: true, scene_coverage_confirmed: true })
  assert.equal(counter.calls, 1, 'confirmation does not call the model')
  const final = f.formal().scenes.filter(scene => scene.episode_number === 1)
  assert.deepEqual(final.map(scene => scene.heading), [first.heading, '新增场', second.heading])
  assert.equal(final[0]!.id, firstId)
  assert.equal(final[2]!.id, secondId)
  assert.ok(![firstId, secondId].includes(final[1]!.id))
  assert.equal(all<{ id: string; source_scene_id: string | null; selected_asset_id: string | null }>('SELECT * FROM shots WHERE project_id=? ORDER BY position', f.project.id)
    .find(shot => shot.source_scene_id === firstId)!.selected_asset_id, assetId)
  assert.equal(shots.shots.length, 2)
  const repeated = await app.inject({ method: 'POST', url: `${f.director}/tool-drafts/${tool.id}/commit`, payload: { version: reopened.version, approved: true, scene_coverage_confirmed: true } })
  assert.equal(repeated.statusCode, 409)
  assert.deepEqual(f.formal().scenes.filter(scene => scene.episode_number === 1), final)
})

test('tool supplement keeps a bad old slot editable with its source id and applies the correction', async t => {
  const { f, first, second, firstId, secondId } = await repairFixture()
  const counter = { calls: 0 }
  const badOld = { ...second, duration: 0 }
  toolSupplementMock(t, [first, badOld], `第1场 ${first.heading}\n${first.action}\n第2场 ${second.heading}\n${second.action}`, counter)
  const preview = await supplementDraft(f)
  const tool = preview.tool_draft
  assert.deepEqual(tool.workflow.scenes.map((scene: typeof first) => scene.heading), [first.heading])
  assert.equal(tool.workflow.scenes[0].source_scene_id, firstId)
  assert.equal(tool.workflow.scene_issues[0].index, 1)
  const corrected = [tool.workflow.scenes[0], { ...badOld, duration: 10, source_scene_id: secondId }]
  const edited = await api('PUT', `${f.director}/tool-drafts/${tool.id}`, { version: tool.version,
    documents: tool.documents.map(({ id, content }: any) => ({ id, content })), scenes: corrected, scene_issues: [] })
  assert.equal(edited.identity_review, undefined)
  await api('POST', `${f.director}/tool-drafts/${tool.id}/commit`, { version: edited.version, approved: true, scene_coverage_confirmed: true })
  const final = f.formal().scenes.filter(scene => scene.episode_number === 1)
  assert.deepEqual(final.map(scene => scene.id), [firstId, secondId])
  assert.equal(counter.calls, 1)
})

test('tool supplement persists ambiguous identity for reopen and resolves only with explicit old ids', async t => {
  const f = await fixture()
  const twin = { ...threeScenes[0], heading: '同名场', action: '完全相同的动作。', dialogue: '完全相同的对白。' }
  await adopt(f, { draft: legacyDraft([twin, twin], `第1场 ${twin.heading}\n${twin.action}\n第2场 ${twin.heading}\n${twin.action}`) }, 200, true)
  const ids = f.formal().scenes.map(scene => scene.id)
  db.prepare('DELETE FROM script_artifacts WHERE project_id=? AND episode_number=1').run(f.project.id)
  const counter = { calls: 0 }
  toolSupplementMock(t, [twin, twin], `第1场 ${twin.heading}\n${twin.action}\n第2场 ${twin.heading}\n${twin.action}`, counter)
  const preview = await supplementDraft(f)
  const tool = preview.tool_draft
  assert.equal(tool.identity_review.length, 2)
  const before = f.formal()
  const blocked = await app.inject({ method: 'POST', url: `${f.director}/tool-drafts/${tool.id}/commit`, payload: { version: tool.version, approved: true, scene_coverage_confirmed: true } })
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.equal(JSON.parse(blocked.body).code, 'episode_scene_identity_review_required')
  assert.deepEqual(f.formal(), before, 'ambiguous identity writes nothing')
  const reopened = await api('GET', `${f.director}/tool-drafts/${tool.id}`)
  assert.equal(reopened.identity_review.length, 2)
  const corrected = [{ ...twin, source_scene_id: ids[1] }, { ...twin, source_scene_id: ids[0] }]
  const edited = await api('PUT', `${f.director}/tool-drafts/${tool.id}`, { version: reopened.version,
    documents: reopened.documents.map(({ id, content }: any) => ({ id, content })), scenes: corrected })
  assert.equal(edited.identity_review, undefined)
  await api('POST', `${f.director}/tool-drafts/${tool.id}/commit`, { version: edited.version, approved: true, scene_coverage_confirmed: true })
  assert.deepEqual(f.formal().scenes.map(scene => scene.id), [ids[1], ids[0]])
  assert.equal(counter.calls, 1)
})

test('ordinary and adopted drafts expose a temporary identity check without writing before explicit ids resolve', async () => {
  const f = await fixture()
  const twin = { ...threeScenes[0], heading: '同名场', action: '完全相同的动作。', dialogue: '完全相同的对白。' }
  const body = `第1场 ${twin.heading}\n${twin.action}\n第2场 ${twin.heading}\n${twin.action}`
  await adopt(f, { draft: legacyDraft([twin, twin], body) }, 200, true)
  const ids = f.formal().scenes.map(scene => scene.id)
  const shots = await api('POST', `/api/projects/${f.project.id}/script/convert-to-shots`, { scene_ids: ids })
  const snapshot = () => { const formal = f.formal(); return { outline: formal.script[0]?.outline || '', characters: formal.script[0]?.characters || '',
    generation_options: {}, artifacts: formal.documents, scenes: formal.scenes } }
  const draft = (scenes: unknown[]) => ({ stage: 'episode', operation: 'generate', episode_number: 1, source_version: null,
    artifacts: [{ artifact_type: 'episode_script', title: '第1集', content: body }], scenes })
  const version = (scenes: unknown[]) => episodeVersion(f.project.id, snapshot() as never, draft(scenes) as never)
  const before = JSON.stringify(f.formal().scenes)
  const blocked = await app.inject({ method: 'PUT', url: `${f.director}/draft`, payload: { ...draft([twin, twin]), scene_coverage_confirmed: true, episode_version: version([twin, twin]) } })
  assert.equal(blocked.statusCode, 409, blocked.body)
  assert.equal(JSON.parse(blocked.body).code, 'episode_scene_identity_review_required')
  assert.ok(JSON.parse(blocked.body).identity_review.length)
  assert.equal(JSON.stringify(f.formal().scenes), before, 'a rejected ordinary save writes no scene')
  const check = await api('POST', `${f.director}/draft/check`, { ...draft([twin, twin]), episode_version: version([twin, twin]) })
  assert.equal(check.identity_review.length, 2)
  assert.equal(JSON.stringify(f.formal().scenes), before, 'the temporary check writes no scene')
  const explicit = [{ ...twin, source_scene_id: ids[1] }, { ...twin, source_scene_id: ids[0] }]
  const checked = await api('POST', `${f.director}/draft/check`, { ...draft(explicit), episode_version: version(explicit) })
  assert.deepEqual(checked.identity_review, [])
  assert.equal(JSON.stringify(f.formal().scenes), before, 'a successful check still writes nothing')
  await api('PUT', `${f.director}/draft`, { ...draft(explicit), episode_version: version(explicit), scene_coverage_confirmed: true })
  assert.deepEqual(f.formal().scenes.map(scene => scene.id), [ids[1], ids[0]])
  const savedShots = all<{ id: string; source_scene_id: string }>('SELECT * FROM shots WHERE project_id=? ORDER BY position', f.project.id)
  for (const shot of shots.shots) assert.equal(savedShots.find(item => item.id === shot.id)?.source_scene_id, shot.source_scene_id)
})

test('the legacy app stage roundtrip carries server scene diagnostics into the checkpoint value', async () => {
  const { legacyEpisodeStageValue } = await import('../src/app.js')
  const scenario = { artifacts: [{ artifact_type: 'episode_script' as const, title: '第1集', content: '正文' }],
    scenes: [threeScenes[0]!, threeScenes[2]!],
    scene_issues: [{ index: 1, raw: { ...threeScenes[1], heading: '', duration: 0 }, problems: [{ field: 'heading', message: '标题不能为空' }] }] }
  const value = legacyEpisodeStageValue(scenario)
  assert.deepEqual(value.scene_issues, scenario.scene_issues)
  assert.deepEqual(value.scenes, scenario.scenes)
})

test('tool supplement keeps an unresolved bad slot when the author restores a missing old scene', async t => {
  const { f, first, second, firstId, secondId } = await repairFixture()
  const counter = { calls: 0 }
  const bad = { ...threeScenes[1], heading: '', action: '坏场原标题缺失。' }
  const body = `第1场 ${first.heading}\n${first.action}\n第2场 坏场\n${bad.action}\n第3场 ${second.heading}\n${second.action}`
  toolSupplementMock(t, [first, bad], body, counter)
  const preview = await supplementDraft(f)
  const tool = preview.tool_draft
  assert.deepEqual(tool.workflow.scenes.map((scene: typeof first) => scene.heading), [first.heading])
  assert.equal(tool.workflow.scene_issues[0].index, 1)
  assert.equal(tool.identity_review.length, 1)
  assert.equal(tool.identity_review[0].scene_index, null)
  const restored = [tool.workflow.scenes[0], { ...second, source_scene_id: secondId }]
  const editResponse = await app.inject({ method: 'PUT', url: `${f.director}/tool-drafts/${tool.id}`, payload: { version: tool.version,
    documents: tool.documents.map(({ id, content }: any) => ({ id, content })),
    scenes: restored.map(({ episode_number: _episode, ...scene }: any) => scene),
    scene_issues: tool.workflow.scene_issues } })
  assert.equal(editResponse.statusCode, 200, editResponse.body)
  const edited = editResponse.json()
  assert.equal(edited.identity_review, undefined)
  assert.equal(edited.workflow.scene_issues.length, 1, 'the unrelated bad slot is still unresolved')
  assert.deepEqual(edited.workflow.scenes.map((scene: typeof first) => scene.heading), [first.heading, second.heading])
  const reopened = await api('GET', `${f.director}/tool-drafts/${tool.id}`)
  assert.equal(reopened.workflow.scene_issues.length, 1)
  const before = f.formal()
  const blocked = await app.inject({ method: 'POST', url: `${f.director}/tool-drafts/${tool.id}/commit`, payload: { version: reopened.version, approved: true, scene_coverage_confirmed: true } })
  assert.ok(blocked.statusCode >= 400, blocked.body)
  assert.deepEqual(f.formal(), before, 'an unresolved bad slot cannot be committed')
  const corrected = [reopened.workflow.scenes[0], { ...bad, heading: '坏场修复', duration: 10 }, reopened.workflow.scenes[1]]
  const fixed = await api('PUT', `${f.director}/tool-drafts/${tool.id}`, { version: reopened.version,
    documents: reopened.documents.map(({ id, content }: any) => ({ id, content })),
    scenes: corrected.map(({ episode_number: _episode, ...scene }: any) => scene), scene_issues: [] })
  await api('POST', `${f.director}/tool-drafts/${tool.id}/commit`, { version: fixed.version, approved: true, scene_coverage_confirmed: true })
  assert.deepEqual(f.formal().scenes.map(scene => scene.heading), [first.heading, '坏场修复', second.heading])
  assert.equal(counter.calls, 1, 'repair, reopen and confirmation do not dispatch the model')
  assert.equal(f.formal().scenes[0]!.id, firstId)
  assert.equal(f.formal().scenes[2]!.id, secondId)
})

test('restoring a missing scene keeps the stored episode version valid for check and save', async () => {
  const f = await fixture()
  const first = threeScenes[0]!, second = threeScenes[2]!
  const body = `第1场 ${first.heading}\n${first.action}\n第2场 ${second.heading}\n${second.action}`
  await adopt(f, { draft: legacyDraft([first, second], body) }, 200, true)
  const ids = f.formal().scenes.map(scene => scene.id)
  const snapshot = () => { const formal = f.formal(); return { outline: formal.script[0]?.outline || '', characters: formal.script[0]?.characters || '',
    generation_options: {}, artifacts: formal.documents, scenes: formal.scenes } }
  const partial = [ { ...first, source_scene_id: ids[0] } ]
  const full = [ { ...first, source_scene_id: ids[0] }, { ...second, source_scene_id: ids[1] } ]
  const draft = (scenes: unknown[]) => ({ stage: 'episode', operation: 'generate', episode_number: 1, source_version: null,
    artifacts: [{ artifact_type: 'episode_script', title: '第1集', content: body }], scenes })
  const version = episodeVersion(f.project.id, snapshot() as never, draft(partial) as never)
  const missing = await app.inject({ method: 'PUT', url: `${f.director}/draft`, payload: { ...draft(partial), episode_version: version, scene_coverage_confirmed: true } })
  assert.equal(missing.statusCode, 409, missing.body)
  assert.equal(JSON.parse(missing.body).code, 'episode_scene_identity_review_required')
  const partialIds = [full[0], { ...second }]
  const partialCheck = await api('POST', `${f.director}/draft/check`, { ...draft(partialIds), episode_version: version })
  assert.equal(partialCheck.identity_review.length, 1)
  assert.match(partialCheck.identity_review[0].message, /缺少原场次ID/)
  const partialSave = await app.inject({ method: 'PUT', url: `${f.director}/draft`, payload: { ...draft(partialIds), episode_version: version, scene_coverage_confirmed: true } })
  assert.ok([409, 422].includes(partialSave.statusCode), partialSave.body)
  const check = await api('POST', `${f.director}/draft/check`, { ...draft(full), episode_version: version })
  assert.deepEqual(check.identity_review, [])
  assert.equal(check.episode_version, version, 'restoring a missing candidate scene does not change the stored version')
  await api('PUT', `${f.director}/draft`, { ...draft(full), episode_version: version, scene_coverage_confirmed: true })
  assert.deepEqual(f.formal().scenes.map(scene => scene.id), ids)
})

test('the temporary identity check exposes a first-episode foreign id instead of reporting ready', async () => {
  const f = await fixture()
  const draft = { stage: 'episode', operation: 'generate', episode_number: 1, source_version: null,
    artifacts: [{ artifact_type: 'episode_script', title: '第1集', content: '第1场 门口\n林舟进门。' }],
    scenes: [{ ...threeScenes[0], source_scene_id: 'foreign-scene' }] }
  const before = f.formal()
  const check = await api('POST', `${f.director}/draft/check`, draft)
  assert.equal(check.identity_review.length, 1)
  assert.match(check.identity_review[0].message, /原场次ID/)
  const save = await app.inject({ method: 'PUT', url: `${f.director}/draft`, payload: { ...draft, scene_coverage_confirmed: true } })
  assert.ok([409, 422].includes(save.statusCode), save.body)
  assert.deepEqual(f.formal(), before)
})

test('document-only and empty-list edits cannot clear an unresolved tool scene slot', async t => {
  const { f, first, second, secondId } = await repairFixture()
  const counter = { calls: 0 }
  const bad = { ...threeScenes[1], heading: '', action: '坏场正文。' }
  toolSupplementMock(t, [first, bad], '林舟进门。林舟收尾。', counter)
  const preview = await supplementDraft(f)
  const tool = preview.tool_draft
  assert.equal(tool.workflow.scene_issues.length, 1)
  const documents = tool.documents.map(({ id, content }: any) => ({ id, content }))
  const docEdit = await api('PUT', `${f.director}/tool-drafts/${tool.id}`, { version: tool.version, documents })
  assert.equal(docEdit.workflow.scene_issues.length, 1, 'a document-only edit preserves the bad slot')
  const deleteAttempt = await app.inject({ method: 'PUT', url: `${f.director}/tool-drafts/${tool.id}`, payload: { version: docEdit.version, documents,
    scenes: [tool.workflow.scenes[0]], scene_issues: [] } })
  assert.equal(deleteAttempt.statusCode, 422, deleteAttempt.body)
  assert.match(deleteAttempt.body, /删除场次/)
  const reopened = await api('GET', `${f.director}/tool-drafts/${tool.id}`)
  assert.equal(reopened.workflow.scene_issues.length, 1)
  const before = f.formal()
  const blocked = await app.inject({ method: 'POST', url: `${f.director}/tool-drafts/${tool.id}/commit`, payload: { version: reopened.version, approved: true, scene_coverage_confirmed: true } })
  assert.ok(blocked.statusCode >= 400, blocked.body)
  assert.deepEqual(f.formal(), before, 'an unresolved slot cannot be confirmed away')
  const corrected = [reopened.workflow.scenes[0], { ...bad, heading: '坏场修复', duration: 10, source_scene_id: secondId }]
  const fixed = await api('PUT', `${f.director}/tool-drafts/${tool.id}`, { version: reopened.version, documents,
    scenes: corrected, scene_issues: [] })
  assert.equal(fixed.workflow.scene_issues, undefined)
  await api('POST', `${f.director}/tool-drafts/${tool.id}/commit`, { version: fixed.version, approved: true, scene_coverage_confirmed: true })
  assert.deepEqual(f.formal().scenes.map(scene => scene.heading), [first.heading, '坏场修复'])
  assert.equal(counter.calls, 1)
})

test('fixing one of two bad slots keeps the other slot until its own evidence appears', async t => {
  const { f, first, second, secondId } = await repairFixture()
  const counter = { calls: 0 }
  const badOne = { ...threeScenes[1], heading: '', action: '第一个坏场。' }
  const badTwo = { ...threeScenes[2], heading: '', action: '第二个坏场。' }
  toolSupplementMock(t, [first, badOne, badTwo], '林舟进门。第一段。第二段。', counter)
  const preview = await supplementDraft(f)
  const tool = preview.tool_draft
  assert.equal(tool.workflow.scene_issues.length, 2)
  const documents = tool.documents.map(({ id, content }: any) => ({ id, content }))
  const firstFixed = [tool.workflow.scenes[0], { ...badOne, heading: '第一修复', duration: 10 }]
  const remaining = tool.workflow.scene_issues.filter((issue: any) => issue.index === 2)
  const firstEdit = await api('PUT', `${f.director}/tool-drafts/${tool.id}`, { version: tool.version, documents,
    scenes: firstFixed, scene_issues: remaining })
  assert.equal(firstEdit.workflow.scene_issues.length, 1)
  assert.deepEqual(firstEdit.workflow.scene_issues[0].raw, badTwo)
  const before = f.formal()
  const blocked = await app.inject({ method: 'POST', url: `${f.director}/tool-drafts/${tool.id}/commit`, payload: { version: firstEdit.version, approved: true, scene_coverage_confirmed: true } })
  assert.ok(blocked.statusCode >= 400)
  assert.deepEqual(f.formal(), before)
  const secondFixed = [firstFixed[0], firstFixed[1], { ...badTwo, heading: '第二修复', duration: 10, source_scene_id: secondId }]
  const final = await api('PUT', `${f.director}/tool-drafts/${tool.id}`, { version: firstEdit.version, documents,
    scenes: secondFixed, scene_issues: [] })
  await api('POST', `${f.director}/tool-drafts/${tool.id}/commit`, { version: final.version, approved: true, scene_coverage_confirmed: true })
  assert.deepEqual(f.formal().scenes.map(scene => scene.heading), [first.heading, '第一修复', '第二修复'])
  assert.equal(counter.calls, 1)
})

test('check and save agree when an occupied episode omits the version', async () => {
  const f = await fixture()
  const first = threeScenes[0]!, second = threeScenes[2]!
  const body = `第1场 ${first.heading}\n${first.action}\n第2场 ${second.heading}\n${second.action}`
  await adopt(f, { draft: legacyDraft([first, second], body) }, 200, true)
  const ids = f.formal().scenes.map(scene => scene.id)
  const draft = { stage: 'episode', operation: 'generate', episode_number: 1, source_version: null,
    artifacts: [{ artifact_type: 'episode_script', title: '第1集', content: body }],
    scenes: [{ ...first, source_scene_id: ids[0] }, { ...second, source_scene_id: ids[1] }] }
  const before = f.formal()
  const check = await app.inject({ method: 'POST', url: `${f.director}/draft/check`, payload: draft })
  assert.equal(check.statusCode, 409, check.body)
  assert.match(check.body, /已有正文或场次/)
  const save = await app.inject({ method: 'PUT', url: `${f.director}/draft`, payload: { ...draft, scene_coverage_confirmed: true } })
  assert.equal(save.statusCode, 409, save.body)
  assert.match(save.body, /已有正文或场次/)
  assert.deepEqual(f.formal(), before)
})

test('a missing old scene gets an ordered insertion suggestion from the body', async t => {
  const { f, first, second } = await repairFixture()
  const counter = { calls: 0 }
  const body = `第1场 ${first.heading}\n${first.action}\n第2场 ${second.heading}\n${second.action}`
  toolSupplementMock(t, [second], body, counter)
  const preview = await supplementDraft(f)
  const review = preview.tool_draft.identity_review[0]
  assert.equal(review.scene_index, null)
  assert.equal(review.suggested_index, 0)
  assert.deepEqual(preview.tool_draft.workflow.scenes.map((scene: typeof first) => scene.heading), [second.heading])
})

test('real binding keeps valid-scene anchors across missing subsets and every click order', async () => {
  const makeScene = (heading: string) => ({ ...scene, heading, action: `${heading}动作。`, dialogue: `${heading}对白。`, narration: '', duration: 10 })
  const permutations = (items: string[]): string[][] => items.length < 2 ? [items]
    : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]))
  for (const scenario of [
    { titles: ['甲', '乙', '丙', '丁'], cases: [
      { present: ['甲', '丙'], missing: ['乙', '丁'] },
      { present: ['乙', '丁'], missing: ['甲', '丙'] },
      { present: ['甲', '丁'], missing: ['乙', '丙'] },
    ] },
    { titles: ['甲', '乙', '丙', '丁', '戊'], cases: [
      { present: ['甲', '丙', '戊'], missing: ['乙', '丁'] },
    ] },
  ]) {
    const f = await fixture(), titles = scenario.titles
    const body = titles.map((heading, index) => `第${index + 1}场 ${heading}\n${heading}动作。\n${heading}对白。`).join('\n')
    await adopt(f, { draft: legacyDraft(titles.map(makeScene), body) }, 200)
    const saved = f.formal().scenes
    assert.deepEqual(saved.map(scene => scene.heading), titles)
    const shots = await api<{ shots: Array<{ id: string; source_scene_id: string }> }>('POST',
      `/api/projects/${f.project.id}/script/convert-to-shots`, { scene_ids: saved.map(scene => scene.id) })
    const snapshot = () => { const formal = f.formal(); return { outline: formal.script[0]?.outline || '', characters: formal.script[0]?.characters || '',
      generation_options: {}, artifacts: formal.documents, scenes: formal.scenes } }
    const draftBase = (scenes: unknown[]) => ({ stage: 'episode', operation: 'generate', episode_number: 1, source_version: null,
      artifacts: [{ ...artifacts[0]!, content: body }], scenes })
    const version = episodeVersion(f.project.id, snapshot() as never, draftBase([]) as never)
    const beforeChecks = f.formal()
    let finalScenes: any[] = []
    for (const item of scenario.cases) for (const order of permutations(item.missing)) {
      const draft = draftBase(item.present.map(makeScene))
      const reviews = bindEpisodeSceneIdentities(draft as never, snapshot() as never, { allowReview: true })
      assert.deepEqual(reviews.map(review => review.candidates[0]!.heading).sort(), [...item.missing].sort())
      let scenes = draft.scenes, pending = reviews
      for (const heading of order) {
        const review = pending.find(item => item.scene_index === null && item.candidates[0]?.heading === heading)
        assert.ok(review, `${order.join('→')} ${heading}`)
        assert.equal(typeof review.suggested_index, 'number', `${item.present.join('')} / ${heading} has a valid-scene anchor`)
        const { id, ...fields } = review.candidates[0]!
        scenes = [...scenes]
        scenes.splice(review.suggested_index!, 0, { ...fields, source_scene_id: id })
        pending = pending.filter(item => item !== review)
        const suggestions = episodeSceneInsertionIndexes(body, scenes, pending.map(item => item.candidates[0]?.heading || ''))
        pending = pending.map((item, index) => ({ ...item, suggested_index: suggestions[index] ?? null }))
      }
      assert.deepEqual(scenes.map(scene => scene.heading), titles, `${item.present.join('')} → ${order.join('→')}`)
      assert.deepEqual(scenes.map(scene => scene.source_scene_id), saved.map(scene => scene.id))
      const checked = await api('POST', `${f.director}/draft/check`, { ...draft, scenes, episode_version: version })
      assert.deepEqual(checked.identity_review || [], [])
      finalScenes = scenes
    }
    assert.deepEqual(f.formal(), beforeChecks, 'temporary checks write nothing')
    const finalDraft = { ...draftBase(finalScenes), episode_version: version }
    await adopt(f, { draft: finalDraft }, 200, true)
    const written = f.formal().scenes
    assert.deepEqual(written.map(scene => scene.heading), titles)
    assert.deepEqual(written.map(scene => scene.id), saved.map(scene => scene.id))
    const savedShots = all<{ id: string; source_scene_id: string }>('SELECT * FROM shots WHERE project_id=? ORDER BY position', f.project.id)
    assert.deepEqual(savedShots.map(shot => [shot.id, shot.source_scene_id]), shots.shots.map(shot => [shot.id, shot.source_scene_id]))
    await adopt(f, { draft: finalDraft }, 409, true)
  }
})

test('a missing old scene keeps a legal new scene and a duplicate title waits for the author', async () => {
  const f = await fixture()
  const old = ['甲', '乙', '丙'].map(heading => ({ ...scene, heading, action: `${heading}动作。`, dialogue: `${heading}对白。`, narration: '', duration: 10 }))
  const firstBody = old.map((item, index) => `第${index + 1}场 ${item.heading}\n${item.action}\n${item.dialogue}`).join('\n')
  await adopt(f, { draft: legacyDraft(old, firstBody) }, 200)
  const ids = Object.fromEntries(f.formal().scenes.map(item => [item.heading, item.id]))
  const snapshot = () => { const formal = f.formal(); return { outline: formal.script[0]?.outline || '', characters: formal.script[0]?.characters || '',
    generation_options: {}, artifacts: formal.documents, scenes: formal.scenes } }
  const body = ['甲', '乙', '新', '丙'].map((heading, index) => `第${index + 1}场 ${heading}\n${heading}动作。\n${heading}对白。`).join('\n')
  const draft = { stage: 'episode', operation: 'generate', episode_number: 1, source_version: null,
    artifacts: [{ ...artifacts[0]!, content: body }], scenes: [old[0]!, { ...scene, heading: '新', action: '新动作。', dialogue: '新对白。' }, old[2]!] }
  const reviews = bindEpisodeSceneIdentities(draft as never, snapshot() as never, { allowReview: true })
  assert.deepEqual(reviews.map(review => [review.candidates[0]!.heading, review.suggested_index]), [['乙', 1]])
  const restored = [...draft.scenes]
  restored.splice(1, 0, { heading: '乙', location: scene.location, time_of_day: scene.time_of_day, characters: scene.characters,
    action: '乙动作。', dialogue: '乙对白。', narration: '', duration: 10, source_scene_id: ids['乙']! })
  const version = episodeVersion(f.project.id, snapshot() as never, draft as never)
  const checked = await api('POST', `${f.director}/draft/check`, { ...draft, scenes: restored, episode_version: version })
  assert.deepEqual(checked.identity_review || [], [])
  await adopt(f, { draft: { ...draft, scenes: restored, episode_version: version } }, 200, true)
  const written = all<{ id: string; heading: string; source_scene_id: string | null }>('SELECT * FROM script_scenes WHERE project_id=? ORDER BY position', f.project.id)
  assert.deepEqual(written.map(item => item.heading), ['甲', '乙', '新', '丙'])
  assert.equal(written[1]!.id, ids['乙'])
  assert.ok(!written[2]!.source_scene_id, 'the new scene keeps its own identity')
  const duplicateBody = '第1场 同名\n同名动作。\n第2场 同名\n同名动作。'
  const duplicate = bindEpisodeSceneIdentities({ stage: 'episode', operation: 'generate', episode_number: 1,
    artifacts: [{ artifact_type: 'episode_script', title: '第1集', content: duplicateBody }],
    scenes: [{ ...scene, heading: '甲', action: '甲动作。' }] } as never,
  { outline: '', characters: '', generation_options: {}, artifacts: [], scenes: [{ ...old[0]!, id: 'same-id', episode_number: 1, heading: '同名', action: '旧同名动作。' }] } as never,
  { allowReview: true })
  assert.deepEqual(duplicate.map(review => review.suggested_index), [null])
})

test('a malformed old slot does not duplicate the missing scene or change restore order', async () => {
  const f = await fixture()
  const titles = ['甲', '乙', '丙', '丁']
  const makeScene = (heading: string) => ({ ...scene, heading, action: `${heading}动作。`, dialogue: `${heading}对白。`, narration: '', duration: 10 })
  const body = titles.map((heading, index) => `第${index + 1}场 ${heading}\n${heading}动作。\n${heading}对白。`).join('\n')
  await adopt(f, { draft: legacyDraft(titles.map(makeScene), body) }, 200)
  const saved = f.formal().scenes
  const shots = await api<{ shots: Array<{ id: string; source_scene_id: string }> }>('POST',
    `/api/projects/${f.project.id}/script/convert-to-shots`, { scene_ids: saved.map(scene => scene.id) })
  const snapshot = () => { const formal = f.formal(); return { outline: formal.script[0]?.outline || '', characters: formal.script[0]?.characters || '',
    generation_options: {}, artifacts: formal.documents, scenes: formal.scenes } }
  const draft = { stage: 'episode', operation: 'generate', episode_number: 1, source_version: null,
    artifacts: [{ ...artifacts[0]!, content: body }], scenes: [makeScene('甲'), makeScene('丙')],
    scene_issues: [{ index: 1, raw: { ...makeScene('乙'), location: 12 }, problems: [{ field: 'location', message: '地点须为字符串' }] }] }
  const version = episodeVersion(f.project.id, snapshot() as never, draft as never)
  const checked = await api('POST', `${f.director}/draft/check`, { ...draft, episode_version: version })
  assert.deepEqual(checked.identity_review.map((review: any) => [review.candidates[0].heading, review.suggested_index]), [['丁', 2]],
    'the malformed slot keeps the old identity instead of offering it as a second restore entry')
  const fixed = titles.map((heading, index) => ({ ...makeScene(heading), source_scene_id: saved[index]!.id }))
  const finalDraft = { ...draft, scenes: fixed, scene_issues: undefined, episode_version: version }
  await adopt(f, { draft: finalDraft }, 200, true)
  assert.deepEqual(f.formal().scenes.map(scene => [scene.heading, scene.id]), titles.map((heading, index) => [heading, saved[index]!.id]))
  const savedShots = all<{ id: string; source_scene_id: string }>('SELECT * FROM shots WHERE project_id=? ORDER BY position', f.project.id)
  assert.deepEqual(savedShots.map(shot => [shot.id, shot.source_scene_id]), shots.shots.map(shot => [shot.id, shot.source_scene_id]))
  await adopt(f, { draft: finalDraft }, 409, true)
})

test('an episode envelope without scenes names the gap and does not start a scene-repair call', async t => {
  for (const useTools of [true, false]) await t.test(useTools ? 'tool draft' : 'JSON draft', async t => {
    const f = await fixture(), before = f.formal(), contracts: string[] = []
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.match(String(url), /episode-scenes-fixture\.invalid/)
      const body = JSON.parse(String(init?.body)), name = body.text.format.name as string
      contracts.push(name)
      assert.equal(name, 'workflow_draft')
      return Response.json({ output_text: JSON.stringify({ artifacts, scenes: [] }) })
    })
    const payload = { model_id: f.model.id, mode: 'script', use_tools: useTools,
      workflow: { stage: 'episode', scope: 'episode', episode_number: 1, intent: 'stage_design', artifact_types: ['episode_script'] },
      messages: [{ role: 'user', text: '生成第1集完整正文和分场，先给我预览。' }] }
    const failed = await app.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/director/chat`, payload })
    assert.ok(failed.statusCode >= 400, failed.body)
    assert.match(failed.body, /分场/)
    assert.deepEqual(contracts, ['workflow_draft'])
    assert.equal(JSON.parse(failed.body).code, 'stage_partial_documents')
    const checkpoints = all<{ payload: string }>('SELECT payload FROM script_generation_checkpoints WHERE project_id=?', f.project.id)
    for (const row of checkpoints) assert.equal(JSON.parse(row.payload).steps['work:episode:episode/draft:stream:state'], undefined)
    assert.deepEqual(f.formal(), before)
  })
})

test('episode integrity / scene diagnostics survive conversation history and the next task request', async t => {
  const f = await fixture()
  const scenes = threeScenes.map((s, i) => ({ ...s, ...(i === 1 ? { heading: '  ' } : { source_scene_id: null }) }))
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.match(String(url), /episode-scenes-fixture\.invalid/)
    calls++
    const body = JSON.parse(String(init?.body)), prompt = String(body.input || '')
    if (prompt.includes('本次独立调用只理解创作者意图')) return Response.json({ output_text: JSON.stringify({ action: 'discuss' }) })
    return Response.json({ output_text: JSON.stringify({ artifacts, scenes }) })
  })
  const result = await preview(f, true)
  const previewEntry = result.activity.find((entry: any) => entry.artifact_preview?.scene_issues)
  assert.ok(previewEntry, 'the failed scene is kept in the public task activity')
  const issues = previewEntry.artifact_preview.scene_issues
  assert.equal(issues.length, 1)
  assert.deepEqual(issues[0].raw, scenes[1])

  const conversation = { id: `diagnostics-${f.project.id}`, label: '坏场历史', messages: [
    { id: 'user-1', role: 'user', text: '生成第1集完整正文和分场，先给我预览。' },
    { id: 'assistant-1', role: 'assistant', text: '分场有误，已保留原项，请先补全分场', activity: result.activity },
  ] }
  await api('PUT', `/api/projects/${f.project.id}/script/conversations`, conversation)
  const restored = await api('GET', `/api/projects/${f.project.id}/script/conversations`)
  const restoredActivity = restored.conversations.find((item: any) => item.id === conversation.id).messages
    .find((message: any) => message.id === 'assistant-1').activity
  assert.deepEqual(restoredActivity.find((entry: any) => entry.artifact_preview)?.artifact_preview.scene_issues, issues)

  const before = calls
  const taskResponse = await app.inject({ method: 'POST', url: `${f.director}/chat/stream`, payload: {
    model_id: f.model.id, mode: 'script', use_tools: false,
    task: { id: `task-${f.project.id}`, conversation: { id: conversation.id, label: conversation.label, messages: [
      { id: 'assistant-1', role: 'assistant', text: '分场有误，已保留原项，请先补全分场', activity: result.activity },
      { id: 'user-2', role: 'user', text: '继续，先讨论。' },
    ] }, execution: { title: '续聊', request: '继续', started_at: Date.now() } },
    messages: [{ role: 'user', text: '继续，先讨论。' }],
  } })
  assert.equal(taskResponse.statusCode, 200, taskResponse.body)
  assert.ok(calls > before, 'the stored diagnostics are accepted before the next model request')

  const invalid = [
    { name: 'extra field', make: (items: any[]) => [{ ...items[0], extra: true }] },
    { name: 'empty problems', make: (items: any[]) => [{ ...items[0], problems: [] }] },
    { name: 'oversized raw', make: (items: any[]) => [{ ...items[0], raw: 'x'.repeat(40001) }] },
    { name: 'empty list', make: () => [] },
  ]
  for (const [index, { make }] of invalid.entries()) {
    const bad = make(structuredClone(issues))
    const response = await app.inject({ method: 'PUT', url: `/api/projects/${f.project.id}/script/conversations`, payload: {
      id: `invalid-${index}-${f.project.id}`, messages: [{ id: 'assistant-1', role: 'assistant', text: '已保存', activity: [{
        ...previewEntry, artifact_preview: { ...previewEntry.artifact_preview, scene_issues: bad },
      }] }],
    } })
    assert.equal(response.statusCode, 422, response.body)
    assert.equal(JSON.parse(response.body).code, 'script_activity_history_invalid')
  }
})

test('episode integrity / tool commit waits for the author version confirmation and never writes twice', async t => {
  const f = await fixture()
  mockScenes(t, threeScenes.map(scene => ({ ...scene, source_scene_id: null })), '手写连续正文，没有分场标记。')
  const result = await preview(f, true)
  const tool = result.tool_draft
  const before = f.formal()
  const unconfirmed = await app.inject({ method: 'POST', url: `${f.director}/tool-drafts/${tool.id}/commit`, payload: { version: tool.version, approved: true } })
  assert.equal(unconfirmed.statusCode, 409, unconfirmed.body)
  assert.equal(JSON.parse(unconfirmed.body).code, 'scene_coverage_confirmation_required')
  assert.deepEqual(f.formal(), before, 'an ambiguous mapping writes nothing')
  const stillPending = await api('GET', `${f.director}/tool-drafts/${tool.id}`)
  assert.equal(stillPending.status, 'pending')
  assert.equal(stillPending.version, tool.version)

  await adopt(f, result, 200, true)
  const after = f.formal()
  assert.equal(after.scenes.length, 3)
  const repeated = await app.inject({ method: 'POST', url: `${f.director}/tool-drafts/${tool.id}/commit`, payload: { version: tool.version, approved: true, scene_coverage_confirmed: true } })
  assert.equal(repeated.statusCode, 409, repeated.body)
  assert.deepEqual(f.formal(), after, 'repeating the confirmation does not write again')
})
