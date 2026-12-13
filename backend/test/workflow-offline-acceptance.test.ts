import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const dataDir = await mkdtemp(join(tmpdir(), 'workflow-replay-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { buildApp } = await import('../src/app.js')
const { all, db, one, run } = await import('../src/infrastructure/database/db.js')
const { effectiveScriptSource, scriptDocumentVersion } = await import('../src/modules/script/script-source-versions.js')
const { workflowGenerationDraftSchema } = await import('../src/modules/script/script-workflow.js')
const { retainCandidateReview } = await import('../src/modules/generation/candidate-review-evidence.js')
const { draftCompletenessFixtureResponse } = await import('./fixtures/script-draft-completeness.js')
const { workflowReplayArtifactTypes, workflowReplayBaseline, workflowReplayCoverage, workflowReplayLocalArtifactContent,
  workflowReplayModelArtifactContent, workflowReplaySource, workflowReplaySourceAnalysis, workflowReplayStageDraft,
  workflowReplayStoryboardCandidate, workflowReplayStageTypes, uploadWorkflowReplaySource, waitForWorkflowReplayAnalysis } = await import('./fixtures/workflow-replay.js')

const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(dataDir, { recursive: true, force: true }) })

function response(value: unknown) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: 'stop' }] })
}
async function call(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const result = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
  assert.equal(result.statusCode, 200, result.body)
  return result.json() as any
}
async function raw(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  return app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
}
function failureBody(response: Awaited<ReturnType<typeof raw>>) {
  try { return response.json() as { code?: string; detail?: string } } catch { return {} as { code?: string; detail?: string } }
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
function dispatchCounts(calls: readonly string[]) {
  return {
    text: calls.filter(name => !/^(image|video)_/.test(name)).length,
    image: calls.filter(name => /^image_/.test(name)).length,
    video: calls.filter(name => /^video_/.test(name)).length,
  }
}

test('frozen script reaches confirmed stages, imported scenes, reviewed shots and canvas handoff without media dispatch', async t => {
  const calls: string[] = []
  let activeStage: keyof typeof workflowReplayStageTypes | undefined
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)), contract = body.response_format?.json_schema
    const prompt = body.messages[0].content as string
    const name = contract?.name as string | undefined
    calls.push(name || '')
    if (name === 'workflow_draft') {
      if (!activeStage) throw new Error('workflow_draft arrived outside a declared stage request')
      return response(workflowReplayStageDraft(prompt, workflowReplayArtifactTypes(prompt, workflowReplayStageTypes[activeStage])))
    }
    if (name === 'storyboard_directing_review') return response({ issues: [] })
    if (name?.startsWith('script_draft_completeness')) return draftCompletenessFixtureResponse(init)!
    return response(JSON.parse(workflowReplaySourceAnalysis(prompt)))
  })

  const project = await newProject('冻结剧本到画布离线验收')
  const uploaded = await uploadWorkflowReplaySource(app, project.id, workflowReplaySource, model.id)
  assert.equal(uploaded.filename, 'replay.txt')
  const source = await waitForWorkflowReplayAnalysis(app, project.id)
  assert.equal(source.analysis?.status, 'ready', source.analysis?.error || '')
  assert.equal(source.analysis.effective_manuscript_ready, true)
  assert.equal(calls.length, workflowReplayBaseline.analysisCalls.length, 'each declared analysis unit is requested exactly once')
  assert.deepEqual([...new Set(calls)].sort(), [...workflowReplayBaseline.analysisCalls].sort(),
    'independent analysis tasks may complete concurrently, but no task may be missing or duplicated')
  assert.ok(calls.indexOf('script_source_normalize') < calls.indexOf('script_source_map'), 'directory depends on the normalized manuscript')
  for (const name of workflowReplayBaseline.analysisCalls.filter(name => name.startsWith('script_source_story_'))) {
    assert.ok(calls.indexOf('script_source_map') < calls.indexOf(name), `${name} depends on the directory`)
  }
  const beforeStages = await call('GET', `/api/projects/${project.id}`)
  assert.equal(beforeStages.script.scenes.length, 0)
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM script_artifacts WHERE project_id=?', project.id)!).total, 0,
    'analysis publishes no formal script artifacts')
  assert.equal(source.content, workflowReplaySource, 'analysis preserves the exact uploaded manuscript')

  const production = await call('GET', `/api/projects/${project.id}/script/source/production`)
  assert.deepEqual(production.episodes.map((episode: any) => [episode.episode_number, episode.scenes.length]), workflowReplayBaseline.productionEpisodes)
  assert.deepEqual(production.episodes.flatMap((episode: any) => episode.scenes.map((scene: any) => scene.heading)), workflowReplayBaseline.sceneHeadings)

  for (const stage of ['outline', 'characters'] as const) {
    const before = calls.length
    activeStage = stage
    const draft = await call('POST', `/api/projects/${project.id}/script/director/chat`, { model_id: model.id, mode: 'script', use_tools: false,
      workflow: { stage, artifact_types: workflowReplayStageTypes[stage] }, messages: [{ role: 'user', text: `生成${stage}阶段完整文档。` }] })
    activeStage = undefined
    assert.deepEqual(calls.slice(before), ['workflow_draft'], 'one contract-bound stage call; no silent second writer')
    assert.deepEqual(draft.draft.artifacts.map((artifact: any) => artifact.artifact_type), workflowReplayStageTypes[stage],
      'the returned artifacts match the requested stage instead of a fallback stage')
    await call('PUT', `/api/projects/${project.id}/script/director/draft`, draft.draft)
  }
  const version = scriptDocumentVersion(effectiveScriptSource(project.id)!)
  for (const stage of ['locations', 'props'] as const) {
    await call('PUT', `/api/projects/${project.id}/script/director/draft`, { stage, source_version: version,
      artifacts: workflowReplayStageTypes[stage].map(type => ({ artifact_type: type, title: type, content: workflowReplayLocalArtifactContent(type) })), scenes: [] })
  }
  let detail = await call('GET', `/api/projects/${project.id}`)
  assert.ok(Array.isArray(detail.script.artifacts), 'confirmed project must expose its actual artifact rows')
  assert.equal(detail.script.artifacts.length, workflowReplayBaseline.confirmedArtifactsBeforeEpisode)
  for (const [stage, types] of Object.entries(workflowReplayStageTypes)) {
    for (const type of types) {
      const matches = detail.script.artifacts.filter((artifact: any) => artifact.artifact_type === type)
      assert.equal(matches.length, 1, `${stage} artifact ${type} must exist exactly once`)
      assert.equal(matches[0].title, type)
      assert.equal(matches[0].content, stage === 'outline' || stage === 'characters'
        ? workflowReplayModelArtifactContent(type) : workflowReplayLocalArtifactContent(type))
      assert.equal(matches[0].status, 'ready')
    }
  }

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
  const dispatchesBeforeReady = dispatchCounts(calls)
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
  assert.deepEqual(dispatchCounts(calls), dispatchesBeforeReady,
    'a complete reference cache recheck and canvas handoff dispatch no new text, image or video request')
  assert.deepEqual(dispatchCounts(calls), { text: workflowReplayBaseline.analysisCalls.length + 3, image: 0, video: 0 },
    'only the two stage drafts and one storyboard review were added to the seven analysis calls')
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

  const foreignProject = await newProject('中间坏场外部项目')
  const foreign = await newScene(foreignProject.id, '外部项目真实场次')
  const before = all<{ id: string; heading: string; action: string }>('SELECT id, heading, action FROM script_scenes WHERE project_id=? ORDER BY position', project.id)
  const foreignBefore = all<{ id: string; heading: string; action: string }>('SELECT id, heading, action FROM script_scenes WHERE project_id=? ORDER BY position', foreignProject.id)
  const rejected = await raw('PUT', `/api/projects/${project.id}/script/commit`, { outline: '', characters: '', scenes: [
    { id: first.id, heading: '被改标题', episode_number: 1, action: '不应写入', duration: 8 },
    { id: foreign.id, heading: '外部场', episode_number: 1, duration: 8 },
    { id: second.id, heading: '也不应写入', episode_number: 1, duration: 8 },
  ] })
  assert.notEqual(rejected.statusCode, 200)
  assert.deepEqual(all('SELECT id, heading, action FROM script_scenes WHERE project_id=? ORDER BY position', project.id), before,
    'transaction rollback preserves every existing scene')
  assert.deepEqual(all('SELECT id, heading, action FROM script_scenes WHERE project_id=? ORDER BY position', foreignProject.id), foreignBefore,
    'a real scene from another project is not rewritten either')
})

test('an expired canvas confirmation is rejected before any profile, shot or preparation write', async () => {
  const project = await newProject('过期确认')
  const scene = await newScene(project.id, '会变化的场次')
  const checked = await canvasCheck(project.id, [scene.id])
  await call('PATCH', `/api/script-scenes/${scene.id}`, { action: '场次在确认期间被修改' })
  const stale = await raw('POST', `/api/projects/${project.id}/script/canvas/commit`, { scene_ids: [scene.id], signature: checked.signature,
    profiles: [], coverage_version: 1, visual_coverage: [], reference_usage_version: 1 })
  assert.equal(stale.statusCode, 409, stale.body)
  assert.ok(['ai_source_conflict', 'storyboard_target_source_changed'].includes(failureBody(stale).code || ''))
  assert.match(failureBody(stale).detail || '', /更新|过期/)
  assert.equal(all('SELECT * FROM script_canvas_preparations WHERE scene_id=?', scene.id).length, 0)
  assert.equal(all('SELECT * FROM shots WHERE project_id=?', project.id).length, 0)
  assert.equal(all('SELECT * FROM visual_profiles WHERE project_id=?', project.id).length, 0)
})

function seedStoryboardReview(projectId: string, candidate: unknown[], signature: string) {
  return retainCandidateReview({ projectId, family: 'storyboard', candidate, source: signature, modelId: model.id, status: 'passed',
    report: { report: { issues: [] }, repair_history: { attempted: [] } } })
}

test('reversed scene IDs align by identity, and duplicate submission through a barrier writes once', async () => {
  const project = await newProject('逆序ID与重复提交')
  const first = await newScene(project.id, '第一场', { duration: 8 })
  const second = await newScene(project.id, '第二场', { duration: 8 })
  const context = await storyboardContext(project.id, [second.id, first.id])
  const candidate = workflowReplayStoryboardCandidate(context.scenes).reverse()
  const review = seedStoryboardReview(project.id, candidate, context.signature)
  const requestId = randomUUID()
  const payload = { signature: context.signature, request_id: requestId, mode: 'update', instructions: '', duration_mode: 'preserve',
    scenes: candidate, review_id: review.review_id }
  const [left, right] = await Promise.all([raw('POST', `/api/projects/${project.id}/script/storyboard/commit`, payload),
    raw('POST', `/api/projects/${project.id}/script/storyboard/commit`, payload)])
  assert.equal(left.statusCode, 200, left.body)
  assert.equal(right.statusCode, 200, right.body)
  const bodies = [left.json(), right.json()]
  assert.equal(bodies.filter(body => body.replayed === true).length, 1, 'one write and one receipt replay')
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', project.id)!).total, 4)
  const rows = all<{ source_scene_id: string; title: string }>('SELECT source_scene_id, title FROM shots WHERE project_id=? ORDER BY position', project.id)
  const ordered = context.scenes.map((scene: any) => scene.id)
  assert.deepEqual(rows.map(row => row.source_scene_id), ordered.flatMap((id: string) => [id, id]),
    'candidate array order must not replace explicit scene identity')
  assert.deepEqual(rows.map(row => row.title), context.scenes.flatMap((scene: any) => [`${scene.heading} 起幅`, `${scene.heading} 收束`]))
})

test('a stale storyboard page and an explicitly deleted scene are rejected without writes', async () => {
  const project = await newProject('旧页面与明确删除')
  const first = await newScene(project.id, '第一场')
  const second = await newScene(project.id, '第二场')
  const context = await storyboardContext(project.id, [first.id, second.id])
  const candidate = workflowReplayStoryboardCandidate(context.scenes)
  const review = seedStoryboardReview(project.id, candidate, context.signature)
  await call('PATCH', `/api/script-scenes/${first.id}`, { action: '确认期间被并发编辑' })
  const stale = await raw('POST', `/api/projects/${project.id}/script/storyboard/commit`, { signature: context.signature, request_id: randomUUID(),
    mode: 'update', instructions: '', duration_mode: 'preserve', scenes: candidate, review_id: review.review_id })
  assert.ok([409, 422].includes(stale.statusCode), stale.body)
  const staleBody = failureBody(stale)
  assert.ok(['ai_source_conflict', 'storyboard_target_source_changed', 'storyboard_candidate_changed'].includes(staleBody.code || ''))
  assert.match(staleBody.detail || '', /更新|重新规划|过期|已修改/)
  assert.equal(all('SELECT * FROM shots WHERE project_id=?', project.id).length, 0)

  const scene = await newScene(project.id, '会被删除的场次')
  const shot = await call('POST', `/api/projects/${project.id}/shots`, { title: '删除前镜头', prompt: '人物进入画面', duration: 8, source_scene_id: scene.id })
  const checked = await canvasCheck(project.id, [scene.id])
  await call('DELETE', `/api/script-scenes/${scene.id}`)
  const deleted = await raw('POST', `/api/projects/${project.id}/script/canvas/commit`, { scene_ids: [scene.id], signature: checked.signature,
    profiles: [], coverage_version: 1, visual_coverage: workflowReplayCoverage([shot]), reference_usage_version: 1 })
  assert.ok(deleted.statusCode === 404 || deleted.statusCode === 409 || deleted.statusCode === 422, deleted.body)
  const deletedBody = failureBody(deleted)
  assert.ok(['ai_output_contract', 'storyboard_target_scenes_changed', 'storyboard_production_scope_changed'].includes(deletedBody.code || ''))
  assert.match(deletedBody.detail || '', /不属于当前项目|重复|场次|scope/)
  assert.equal(all('SELECT * FROM script_canvas_preparations WHERE scene_id=?', scene.id).length, 0, 'a deleted scene cannot become cached')
  assert.equal(all('SELECT * FROM visual_profiles WHERE project_id=?', project.id).length, 0)
  const orphan = one<{ source_scene_id: string | null }>('SELECT source_scene_id FROM shots WHERE project_id=? AND id=?', project.id, shot.id)
  assert.ok(!orphan || orphan.source_scene_id === null, 'deleting the scene does not attach the old shot to another scene')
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
  assert.ok([409, 422].includes(missing.statusCode), missing.body)
  const missingBody = failureBody(missing)
  assert.ok(['ai_source_conflict', 'storyboard_target_scenes_changed', 'ai_output_contract'].includes(missingBody.code || ''))
  assert.match(missingBody.detail || '', /缺少场次|已更新|重新规划|范围/)
  assert.equal(all('SELECT * FROM shots WHERE project_id=?', project.id).length, 0,
    'a returned subset never silently drops the other selected scene')
  assert.deepEqual(all<{ duration: number }>('SELECT duration FROM script_scenes WHERE project_id=? ORDER BY position', project.id).map(row => row.duration), [8, 8])
})

test('a real canvas transaction failure rolls back, and a lost success receipt replays without duplicate writes', async t => {
  const project = await newProject('画布写入失败与回执丢失')
  const scene = await newScene(project.id, '画布写入场次')
  const shot = await call('POST', `/api/projects/${project.id}/shots`, { title: '已提交镜头', prompt: '人物进入画面', image_prompt: '开镜构图',
    video_prompt: '人物走入画面', duration: 8, source_scene_id: scene.id })
  let fetches = 0
  t.mock.method(globalThis, 'fetch', async () => { fetches++; throw new Error('canvas write must not dispatch a model request') })
  const checked = await canvasCheck(project.id, [scene.id])
  const rejectPayload = { signature: checked.signature, profiles: [], coverage_version: 1, visual_coverage: [], reference_usage_version: 1 }
  const bad = await raw('POST', `/api/projects/${project.id}/script/canvas/commit`, { scene_ids: [scene.id], ...rejectPayload })
  assert.equal(bad.statusCode, 422, 'an invalid pre-write contract is a rejection, not a transaction failure')
  assert.equal(all('SELECT * FROM script_canvas_preparations WHERE scene_id=?', scene.id).length, 0)

  const payload = { signature: checked.signature, profiles: [], coverage_version: 1,
    visual_coverage: workflowReplayCoverage([shot]), reference_usage_version: 1 }
  const trigger = 'offline_fail_' + randomUUID().replaceAll('-', '')
  run(`CREATE TRIGGER ${trigger} BEFORE INSERT ON script_canvas_preparations
    BEGIN SELECT RAISE(ABORT, 'offline replay forced canvas write failure'); END`)
  let failed
  try {
    failed = await raw('POST', `/api/projects/${project.id}/script/canvas/commit`, { scene_ids: [scene.id], ...payload })
  } finally {
    run(`DROP TRIGGER ${trigger}`)
  }
  assert.ok(failed.statusCode >= 500, failed.body)
  assert.equal(all('SELECT * FROM script_canvas_preparations WHERE scene_id=?', scene.id).length, 0)
  assert.equal(all('SELECT * FROM visual_profiles WHERE project_id=?', project.id).length, 0)
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', project.id)!).total, 1)
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM model_unit_checkpoints WHERE project_id=? AND namespace=?',
    project.id, 'canvas-reference-commits')!).total, 0, 'a failed transaction stores no success receipt')

  const committed = await canvasCommit(project.id, [scene.id], payload)
  assert.equal(committed.shots[0].id, shot.id)
  assert.equal(all('SELECT * FROM script_canvas_preparations WHERE scene_id=?', scene.id).length, 1)
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM model_unit_checkpoints WHERE project_id=? AND namespace=?',
    project.id, 'canvas-reference-commits')!).total, 1)

  const responseLostRetry = await canvasCommit(project.id, [scene.id], payload)
  assert.deepEqual(responseLostRetry.shots.map((item: any) => item.id), [shot.id])
  assert.equal(responseLostRetry.created_profiles, 0)
  assert.equal(responseLostRetry.created_shots, 0)
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', project.id)!).total, 1)
  assert.equal(all('SELECT * FROM script_canvas_preparations WHERE scene_id=?', scene.id).length, 1)
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM model_unit_checkpoints WHERE project_id=? AND namespace=?',
    project.id, 'canvas-reference-commits')!).total, 1)
  assert.equal(fetches, 0)
  assert.equal((await call('GET', `/api/projects/${project.id}/asset-tasks`)).tasks.length, 0)
})

test('a non-empty visual profile first write rolls back completely on transaction failure', async () => {
  const project = await newProject('视觉档案首写与回滚')
  const scene = await newScene(project.id, '视觉场次')
  const shot = await call('POST', `/api/projects/${project.id}/shots`, { title: '视觉镜头', prompt: '林晚站在站台左侧', image_prompt: '林晚正面开镜',
    video_prompt: '林晚向前走', duration: 8, source_scene_id: scene.id })
  const checked = await canvasCheck(project.id, [scene.id])
  const profile = { kind: 'character', name: '林晚', variant: '默认', definition: '日漫风格，黑色短发，蓝色夹克。',
    view_requirements: '正面、侧面与背面', scene_ids: [scene.id],
    shot_usage: [{ shot_id: shot.id, usage: 'both', reference_view: null }] }
  const coverage = [{ scene_id: scene.id, shot_id: shot.id, source_excerpt: shot.prompt,
    objects: [{ kind: 'character', name: '林晚', variant: '默认', usage: 'both', requires_profile: true, reason: '主角在本镜出镜，需要稳定外观' }],
    no_reference_reason: '' }]
  const payload = { signature: checked.signature, profiles: [profile], coverage_version: 1, visual_coverage: coverage, reference_usage_version: 1 }
  const trigger = 'offline_profile_fail_' + randomUUID().replaceAll('-', '')
  run(`CREATE TRIGGER ${trigger} BEFORE INSERT ON script_canvas_preparations
    BEGIN SELECT RAISE(ABORT, 'offline replay forced visual profile failure'); END`)
  let failed
  try {
    failed = await raw('POST', `/api/projects/${project.id}/script/canvas/commit`, { scene_ids: [scene.id], ...payload })
  } finally {
    run(`DROP TRIGGER ${trigger}`)
  }
  assert.ok(failed.statusCode >= 500, failed.body)
  assert.equal(all('SELECT * FROM visual_profiles WHERE project_id=?', project.id).length, 0)
  assert.equal(all('SELECT * FROM scene_visual_bindings WHERE scene_id=?', scene.id).length, 0)
  assert.equal(all('SELECT * FROM shot_visual_bindings WHERE shot_id=?', shot.id).length, 0)
  assert.equal(all('SELECT * FROM script_canvas_preparations WHERE scene_id=?', scene.id).length, 0)
  assert.equal(all('SELECT * FROM shots WHERE project_id=?', project.id).length, 1)

  const committed = await canvasCommit(project.id, [scene.id], payload)
  assert.equal(committed.created_profiles, 1)
  assert.equal(committed.visual_profiles.length, 1)
  assert.equal(committed.visual_profiles[0].definition, profile.definition)
  assert.equal(committed.visual_profiles[0].view_requirements, profile.view_requirements)
  assert.equal(all('SELECT * FROM scene_visual_bindings WHERE scene_id=?', scene.id).length, 1)
  assert.equal(one<{ usage: string }>('SELECT usage FROM shot_visual_bindings WHERE shot_id=?', shot.id)!.usage, 'both')
  assert.equal(all('SELECT * FROM script_canvas_preparations WHERE scene_id=?', scene.id).length, 1)
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM model_unit_checkpoints WHERE project_id=? AND namespace=?',
    project.id, 'canvas-reference-commits')!).total, 1)

})

test('an unknown upload-analysis dispatch survives a same-process app rebuild and cannot be repeated by a fresh request', async t => {
  const project = await newProject('真实未知派发')
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new TypeError('connection closed after dispatch') })
  const uploaded = await uploadWorkflowReplaySource(app, project.id, workflowReplaySource, model.id)
  assert.equal(uploaded.content, workflowReplaySource)
  const source = await waitForWorkflowReplayAnalysis(app, project.id)
  assert.equal(source.analysis.status, 'failed')
  assert.match(source.analysis.error, /connection closed after dispatch/)
  assert.equal(calls, 1)
  const runId = source.analysis.id
  const request = one<{ state: string; delivery: string }>('SELECT state, delivery FROM source_model_requests WHERE project_id=? AND run_id=?', project.id, runId)
  assert.deepEqual(request, { state: 'dispatched', delivery: 'unknown' })
  const attempt = one<{ state: string; metrics: string }>(`SELECT a.state, a.metrics FROM model_request_attempts a
    JOIN model_request_tasks t ON t.id=a.task_id WHERE t.project_id=?`, project.id)
  assert.equal(attempt?.state, 'settled')
  assert.equal(JSON.parse(attempt!.metrics).delivery, 'unknown')
  const task = one<{ status: string }>('SELECT status FROM analysis_tasks WHERE run_id=?', runId)
  assert.ok(task && task.status !== 'completed' && task.status !== 'succeeded', 'the task stays recoverable rather than becoming a terminal success')
  assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM analysis_runs WHERE project_id=?', project.id)!).total, 1)

  const rebuilt = buildApp()
  try {
    const afterRebuild = await rebuilt.inject({ method: 'GET', url: `/api/projects/${project.id}/script/source` })
    assert.equal(afterRebuild.statusCode, 200, afterRebuild.body)
    assert.equal(afterRebuild.json().analysis.status, 'failed', 'restart preserves the observation without making it a successful terminal result')
    assert.equal(afterRebuild.json().content, workflowReplaySource)
    const recovery = await rebuilt.inject({ method: 'GET', url: `/api/projects/${project.id}/script/source/analysis/request-recovery` })
    assert.equal(recovery.statusCode, 200, recovery.body)
    assert.match(JSON.stringify(recovery.json()), /unknown|blocked|blockers/i, 'read-only recovery still exposes the uncertain delivery')
    const retried = await rebuilt.inject({ method: 'POST', url: `/api/projects/${project.id}/script/source/analysis`, payload: {
      model_id: model.id, source_updated_at: source.updated_at, text_generation_options: undefined } })
    assert.equal(retried.statusCode, 409, retried.body)
    assert.match(retried.body, /source_request_unknown|核对/)
    assert.equal(calls, 1, 'restart and a fresh request never replay the unknown paid dispatch')
    assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM source_model_requests WHERE project_id=?', project.id)!).total, 1)
    assert.equal((one<{ total: number }>('SELECT COUNT(*) AS total FROM analysis_runs WHERE project_id=?', project.id)!).total, 1)
  } finally {
    await rebuilt.close()
  }
})

test('missing relationships or one of the nine outline columns are rejected by the declared stage contract', () => {
  const characters = { stage: 'characters', artifacts: [{ artifact_type: 'characters', title: '人物小传', content: '完整人物。' }], scenes: [] }
  assert.throws(() => workflowGenerationDraftSchema.parse(characters), /人物关系/)
  const outline = { stage: 'outline', artifacts: workflowReplayStageTypes.outline.filter(type => type !== 'episode_outline')
    .map(type => ({ artifact_type: type, title: type, content: `${type}正文。` })), scenes: [] }
  assert.throws(() => workflowGenerationDraftSchema.parse(outline), /分集大纲/)
})

test('fixture guards fail closed instead of guessing a stage or inventing a scene identity', () => {
  assert.throws(() => workflowReplayArtifactTypes('没有类型的供应商提示', workflowReplayStageTypes.outline), /does not declare/)
  assert.throws(() => workflowReplayArtifactTypes('本次文档类型必须且只允许 characters、relationships', workflowReplayStageTypes.outline), /expected/)
  assert.throws(() => workflowReplayCoverage([{ id: 'shot-without-scene', source_scene_id: null, prompt: '人物进入画面' }]), /no source scene/)
})
