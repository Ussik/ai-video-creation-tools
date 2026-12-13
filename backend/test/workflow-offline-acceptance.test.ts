import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { scriptStageArtifacts } from '@video-studio/shared/script/script-stage-content'

const dataDir = await mkdtemp(join(tmpdir(), 'workflow-replay-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { buildApp } = await import('../src/app.js')
const { all, db, one } = await import('../src/infrastructure/database/db.js')
const { effectiveScriptSource, scriptDocumentVersion } = await import('../src/modules/script/script-source-versions.js')
const { workflowGenerationDraftSchema } = await import('../src/modules/script/script-workflow.js')
const { draftCompletenessFixtureResponse } = await import('./fixtures/script-draft-completeness.js')
const { workflowReplayArtifactTypes, workflowReplayBaseline, workflowReplayCoverage, workflowReplaySource, workflowReplaySourceAnalysis,
  workflowReplayStageDraft, workflowReplayStoryboardCandidate, workflowReplayStageTypes } = await import('./fixtures/workflow-replay.js')

const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(dataDir, { recursive: true, force: true }) })

function response(value: unknown) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: 'stop' }] })
}
async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) {
  const result = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
  assert.equal(result.statusCode, 200, result.body)
  return result.json() as any
}
async function raw(method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) {
  return app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
}
const provider = await call('POST', '/api/providers', { name: '离线验收供应商', base_url: 'https://workflow-replay.example.invalid/v1' })
const model = await call('POST', '/api/models', { provider_id: provider.id, name: '离线验收文本', remote_id: 'fixture', modality: 'text', protocol: 'chat_completions',
  settings: { structured_output_mode: 'json_schema', request_path: 'chat/completions',
    request_template: { model: '{{model}}', messages: [{ role: 'user', content: '{{prompt}}' }] }, text_path: 'choices.0.message.content' } })
async function newProject(name: string) {
  return call('POST', '/api/projects', { name })
}
async function newScene(projectId: string, heading: string, extra: Record<string, unknown> = {}) {
  return call('POST', `/api/projects/${projectId}/script/scenes`, { heading, episode_number: 1, action: `${heading}的动作`, duration: 8, ...extra })
}
async function upload(projectId: string, content: string, modelId?: string) {
  const boundary = `workflow-replay-${randomUUID()}`
  const result = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/script/source${modelId ? `?model_id=${modelId}` : ''}`,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="replay.txt"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--${boundary}--\r\n`) })
  assert.equal(result.statusCode, 200, result.body)
  return result.json() as any
}
async function analysisReady(projectId: string) {
  let document = await call('GET', `/api/projects/${projectId}/script/source`)
  for (let attempt = 0; attempt < 300 && document.analysis && !['ready', 'failed', 'paused'].includes(document.analysis.status); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10))
    document = await call('GET', `/api/projects/${projectId}/script/source`)
  }
  return document
}
async function storyboardContext(projectId: string, sceneIds: string[]) {
  return call('POST', `/api/projects/${projectId}/script/storyboard/context`, { scene_ids: sceneIds })
}
async function reviewCandidate(projectId: string, context: any, scenes: unknown[]) {
  return call('POST', `/api/projects/${projectId}/script/storyboard/review`, { signature: context.signature, model_id: model.id,
    mode: 'update', instructions: '', duration_mode: 'preserve', document_ids: [], scenes })
}
async function commitCandidate(projectId: string, context: any, scenes: unknown[], reviewId?: string) {
  return call('POST', `/api/projects/${projectId}/script/storyboard/commit`, { signature: context.signature, request_id: randomUUID(),
    mode: 'update', instructions: '', duration_mode: 'preserve', scenes, ...(reviewId ? { review_id: reviewId } : {}) })
}
async function canvasCheck(projectId: string, sceneIds: string[]) {
  return call('POST', `/api/projects/${projectId}/script/canvas/check`, { scene_ids: sceneIds })
}
async function canvasCommit(projectId: string, sceneIds: string[], payload: Record<string, unknown>) {
  return call('POST', `/api/projects/${projectId}/script/canvas/commit`, { scene_ids: sceneIds, ...payload })
}

test('frozen script reaches confirmed stages, imported scenes, reviewed shots and canvas handoff without media dispatch', async t => {
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)), contract = body.response_format?.json_schema
    const prompt = body.messages[0].content as string
    const name = contract?.name as string | undefined
    calls.push(name || '')
    if (name === 'workflow_draft') {
      const fallback = name.includes('outline') ? workflowReplayStageTypes.outline : workflowReplayStageTypes.characters
      return response(workflowReplayStageDraft(prompt, workflowReplayArtifactTypes(prompt, fallback)))
    }
    if (name === 'storyboard_directing_review') return response({ issues: [] })
    if (name?.startsWith('script_draft_completeness')) return draftCompletenessFixtureResponse(init)!
    return response(JSON.parse(workflowReplaySourceAnalysis(prompt)))
  })

  const project = await newProject('冻结剧本到画布离线验收')
  const uploaded = await upload(project.id, workflowReplaySource, model.id)
  assert.equal(uploaded.filename, 'replay.txt')
  const source = await analysisReady(project.id)
  assert.equal(source.analysis?.status, 'ready', source.analysis?.error || '')
  assert.equal(source.analysis.effective_manuscript_ready, true)
  assert.deepEqual(calls, workflowReplayBaseline.analysisCalls)
  assert.equal((await call('GET', `/api/projects/${project.id}`)).script.scenes.length, 0)
  assert.equal((await call('GET', `/api/projects/${project.id}`)).script.artifacts?.length || 0, 0)
  assert.equal(source.content, workflowReplaySource, 'analysis preserves the exact uploaded manuscript')

  const production = await call('GET', `/api/projects/${project.id}/script/source/production`)
  assert.deepEqual(production.episodes.map((episode: any) => [episode.episode_number, episode.scenes.length]), workflowReplayBaseline.productionEpisodes)
  assert.deepEqual(production.episodes.flatMap((episode: any) => episode.scenes.map((scene: any) => scene.heading)), workflowReplayBaseline.sceneHeadings)

  for (const stage of ['outline', 'characters'] as const) {
    const before = calls.length
    const draft = await call('POST', `/api/projects/${project.id}/script/director/chat`, { model_id: model.id, mode: 'script', use_tools: false,
      workflow: { stage, artifact_types: workflowReplayStageTypes[stage] }, messages: [{ role: 'user', text: `生成${stage}阶段完整文档。` }] })
    assert.deepEqual(calls.slice(before), ['workflow_draft'], 'one contract-bound stage call; no silent second writer')
    assert.equal(draft.draft.artifacts.length, workflowReplayStageTypes[stage].length)
    await call('PUT', `/api/projects/${project.id}/script/director/draft`, draft.draft)
  }
  const version = scriptDocumentVersion(effectiveScriptSource(project.id)!)
  for (const stage of ['locations', 'props'] as const) {
    await call('PUT', `/api/projects/${project.id}/script/director/draft`, { stage, source_version: version,
      artifacts: workflowReplayStageTypes[stage].map(type => ({ artifact_type: type, title: type, content: `${type}离线确认正文。` })), scenes: [] })
  }
  let detail = await call('GET', `/api/projects/${project.id}`)
  assert.equal(detail.script.artifacts.length, workflowReplayBaseline.confirmedArtifactsBeforeEpisode)
  assert.deepEqual([...new Set(detail.script.artifacts.map((artifact: any) => artifact.artifact_type))].sort(),
    [...scriptStageArtifacts.outline, ...scriptStageArtifacts.characters, ...scriptStageArtifacts.locations, ...scriptStageArtifacts.props].sort())

  const imported = await call('POST', `/api/projects/${project.id}/script/source/production/prepare`, {
    source_version: production.source_version, episode_number: 1, episode_offset: production.episodes[0].offset,
    scene_offsets: production.episodes[0].scenes.map((scene: any) => scene.offset), duration: 8,
  })
  assert.equal(imported.imported_scene_ids.length, workflowReplayBaseline.importedEpisodeOneScenes)
  assert.equal(imported.production.episodes.find((episode: any) => episode.episode_number === 2).scenes.length, 1)
  detail = await call('GET', `/api/projects/${project.id}`)
  assert.equal(detail.script.scenes.length, workflowReplayBaseline.importedEpisodeOneScenes, 'only the selected episode is imported')
  assert.deepEqual(detail.script.scenes.map((scene: any) => scene.episode_number), [1, 1])

  await call('PUT', `/api/projects/${project.id}/script/artifacts`, { artifacts: [
    { artifact_type: 'episode_script', episode_number: 1, title: '第1集 归站', content: '第1集离线确认正文。', status: 'ready' },
  ] })
  const selected = detail.script.scenes
  const context = await storyboardContext(project.id, selected.map((scene: any) => scene.id))
  assert.deepEqual(context.reference_preparation.needs_analysis, selected.map((scene: any) => scene.id))
  const candidate = workflowReplayStoryboardCandidate(context.scenes)
  const review = await reviewCandidate(project.id, context, candidate)
  assert.equal(review.status, 'passed')
  assert.equal(review.issues.length, 0)
  const committed = await commitCandidate(project.id, context, candidate, review.review_id)
  assert.equal(committed.created_shots, workflowReplayBaseline.storyboardShotCount)
  assert.equal(committed.shots.length, workflowReplayBaseline.storyboardShotCount)
  assert.deepEqual(committed.shots.map((shot: any) => shot.duration), workflowReplayBaseline.storyboardShotDurations)
  assert.deepEqual(committed.shots.map((shot: any) => shot.source_scene_id), selected.flatMap((scene: any) => [scene.id, scene.id]))

  const check = await canvasCheck(project.id, selected.map((scene: any) => scene.id))
  assert.deepEqual(check.needs_analysis, selected.map((scene: any) => scene.id))
  const coverage = workflowReplayCoverage(committed.shots)
  const canvasPayload = { signature: check.signature, profiles: [], coverage_version: 1, visual_coverage: coverage, reference_usage_version: 1 }
  const canvas = await canvasCommit(project.id, selected.map((scene: any) => scene.id), canvasPayload)
  assert.equal(canvas.shots.length, workflowReplayBaseline.storyboardShotCount)
  assert.equal(canvas.created_shots, 0, 'reviewed storyboard shots are reused; no template duplicates')
  assert.equal(canvas.visual_profiles.length, workflowReplayBaseline.canvasProfileCount)
  const complete = await canvasCheck(project.id, selected.map((scene: any) => scene.id))
  assert.deepEqual(complete.needs_analysis, [], 'all required references are explicit and cached')

  const replay = await canvasCommit(project.id, selected.map((scene: any) => scene.id), canvasPayload)
  assert.deepEqual(replay.shots.map((shot: any) => shot.id), canvas.shots.map((shot: any) => shot.id))
  assert.equal(replay.created_shots, 0)
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', project.id)!).total, 4)
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM script_canvas_preparations WHERE scene_id IN (?,?)',
    selected[0].id, selected[1].id)!).total, workflowReplayBaseline.canvasPreparationCount)

  const handoff = await call('POST', `/api/projects/${project.id}/script/storyboard/canvas`, { scene_ids: selected.map((scene: any) => scene.id), mode: 'existing' })
  assert.equal(handoff.shots.length, workflowReplayBaseline.storyboardShotCount)
  assert.deepEqual(handoff.scene_ids, selected.map((scene: any) => scene.id))
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM canvas_nodes WHERE project_id=?', project.id)!).total, 0,
    'backend handoff is complete; node materialization is the web import boundary')
  assert.equal((await call('GET', `/api/projects/${project.id}/asset-tasks`)).tasks.length, workflowReplayBaseline.mediaAssetTasks)
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM jobs WHERE project_id=?', project.id)!).total, workflowReplayBaseline.mediaJobs)
  assert.equal(calls.filter(name => /^(image|video)_|_image$|_video$/.test(name)).length, 0, 'no image or video request is dispatched by this path')
})

test('a new scene with an empty id is created, while a bad middle scene rolls the whole commit back', async () => {
  const project = await newProject('空ID与中间坏场')
  const first = await newScene(project.id, '第一场')
  const second = await newScene(project.id, '第二场')
  const saved = await call('PUT', `/api/projects/${project.id}/script/commit`, { outline: '', characters: '', scenes: [
    { id: first.id, heading: first.heading, episode_number: 1, action: first.action, duration: 8 },
    { heading: '新增场', episode_number: 1, action: '新场动作', duration: 8 },
    { id: second.id, heading: second.heading, episode_number: 1, action: second.action, duration: 8 },
  ] })
  const scenes = saved.scenes.filter((scene: any) => scene.episode_number === 1)
  assert.equal(scenes.length, 3)
  assert.equal(scenes[0].id, first.id)
  assert.ok(scenes[1].id && scenes[1].id !== first.id && scenes[1].id !== second.id)
  assert.equal(scenes[2].id, second.id)

  const before = all<{ id: string; heading: string; action: string }>('SELECT id, heading, action FROM script_scenes WHERE project_id=? ORDER BY position', project.id)
  const rejected = await raw('PUT', `/api/projects/${project.id}/script/commit`, { outline: '', characters: '', scenes: [
    { id: first.id, heading: '被改标题', episode_number: 1, action: '不应写入', duration: 8 },
    { id: 'scene-from-another-project', heading: '外部场', episode_number: 1, duration: 8 },
    { id: second.id, heading: '也不应写入', episode_number: 1, duration: 8 },
  ] })
  assert.notEqual(rejected.statusCode, 200)
  assert.deepEqual(all('SELECT id, heading, action FROM script_scenes WHERE project_id=? ORDER BY position', project.id), before,
    'transaction rollback preserves every existing scene')
})

test('an expired canvas confirmation is rejected before any profile, shot or preparation write', async () => {
  const project = await newProject('过期确认')
  const scene = await newScene(project.id, '会变化的场次')
  const checked = await canvasCheck(project.id, [scene.id])
  await call('PATCH', `/api/script-scenes/${scene.id}`, { action: '场次在确认期间被修改' })
  const stale = await raw('POST', `/api/projects/${project.id}/script/canvas/commit`, { scene_ids: [scene.id], signature: checked.signature,
    profiles: [], coverage_version: 1, visual_coverage: [], reference_usage_version: 1 })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.equal(all('SELECT * FROM script_canvas_preparations WHERE scene_id=?', scene.id).length, 0)
  assert.equal(all('SELECT * FROM shots WHERE project_id=?', project.id).length, 0)
  assert.equal(all('SELECT * FROM visual_profiles WHERE project_id=?', project.id).length, 0)
})

test('two selected scenes returning one are rejected without dropping the other scene', async () => {
  const project = await newProject('选两场回一场')
  const first = await newScene(project.id, '第一场', { duration: 8 })
  const second = await newScene(project.id, '第二场', { duration: 8 })
  const context = await storyboardContext(project.id, [first.id, second.id])
  const contextAgain = await storyboardContext(project.id, [first.id, second.id])
  assert.equal(contextAgain.signature, context.signature)
  const allScenes = workflowReplayStoryboardCandidate(context.scenes)
  const missing = await raw('POST', `/api/projects/${project.id}/script/storyboard/commit`, { signature: context.signature, request_id: randomUUID(),
    mode: 'update', instructions: '', duration_mode: 'preserve', scenes: allScenes.slice(0, 1) })
  assert.equal(missing.statusCode, 409, missing.body)
  assert.match(missing.body, /已更新|重新规划/)
  assert.equal(all('SELECT * FROM shots WHERE project_id=?', project.id).length, 0,
    'a returned subset never silently drops the other selected scene')
  assert.deepEqual(all<{ duration: number }>('SELECT duration FROM script_scenes WHERE project_id=? ORDER BY position', project.id).map(row => row.duration), [8, 8])
})

test('a failed canvas write leaves no cache, while a repeated successful commit returns the original receipt', async () => {
  const project = await newProject('画布写入失败与回执丢失')
  const scene = await newScene(project.id, '画布写入场次')
  const shot = await call('POST', `/api/projects/${project.id}/shots`, { title: '已提交镜头', prompt: '人物进入画面', image_prompt: '开镜构图',
    video_prompt: '人物走入画面', duration: 8, source_scene_id: scene.id })
  const checked = await canvasCheck(project.id, [scene.id])
  const bad = await raw('POST', `/api/projects/${project.id}/script/canvas/commit`, { scene_ids: [scene.id], signature: checked.signature,
    profiles: [], coverage_version: 1, visual_coverage: [], reference_usage_version: 1 })
  assert.equal(bad.statusCode, 422, bad.body)
  assert.equal(all('SELECT * FROM script_canvas_preparations WHERE scene_id=?', scene.id).length, 0)
  assert.equal(all('SELECT * FROM visual_profiles WHERE project_id=?', project.id).length, 0)

  const payload = { signature: checked.signature, profiles: [], coverage_version: 1,
    visual_coverage: workflowReplayCoverage([shot]), reference_usage_version: 1 }
  const committed = await canvasCommit(project.id, [scene.id], payload)
  assert.equal(committed.shots[0].id, shot.id)
  assert.equal(all('SELECT * FROM script_canvas_preparations WHERE scene_id=?', scene.id).length, 1)
  const repeated = await canvasCommit(project.id, [scene.id], payload)
  assert.deepEqual(repeated.shots.map((item: any) => item.id), [shot.id])
  assert.equal(repeated.created_profiles, 0)
  assert.equal(repeated.created_shots, 0)
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', project.id)!).total, 1)
  assert.equal(all('SELECT * FROM script_canvas_preparations WHERE scene_id=?', scene.id).length, 1)
})

test('an unknown upload-analysis dispatch is retained and cannot be repeated by a fresh request', async t => {
  const project = await newProject('真实未知派发')
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new TypeError('connection closed after dispatch') })
  const uploaded = await upload(project.id, workflowReplaySource, model.id)
  assert.equal(uploaded.content, workflowReplaySource)
  const source = await analysisReady(project.id)
  assert.equal(source.analysis.status, 'failed')
  assert.match(source.analysis.error, /connection closed after dispatch/)
  assert.equal(calls, 1)
  const retried = await raw('POST', `/api/projects/${project.id}/script/source/analysis`, { model_id: model.id,
    source_updated_at: source.updated_at, text_generation_options: undefined })
  assert.equal(retried.statusCode, 409, retried.body)
  assert.match(retried.body, /source_request_unknown|核对/)
  assert.equal(calls, 1, 'the unknown paid result is never sent again automatically')
  assert.equal((await call('GET', `/api/projects/${project.id}/script/source`)).content, workflowReplaySource)
})

test('missing relationships or one of the nine outline columns are rejected by the declared stage contract', () => {
  const characters = { stage: 'characters', artifacts: [{ artifact_type: 'characters', title: '人物小传', content: '完整人物。' }], scenes: [] }
  assert.throws(() => workflowGenerationDraftSchema.parse(characters), /人物关系/)
  const outline = { stage: 'outline', artifacts: workflowReplayStageTypes.outline.filter(type => type !== 'episode_outline')
    .map(type => ({ artifact_type: type, title: type, content: `${type}正文。` })), scenes: [] }
  assert.throws(() => workflowGenerationDraftSchema.parse(outline), /分集大纲/)
})
