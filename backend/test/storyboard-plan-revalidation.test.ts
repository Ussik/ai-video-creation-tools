import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import Fastify from 'fastify'
import type { ScriptArtifact, ScriptScene } from '../src/infrastructure/database/db.js'
import { withStoryboardDirecting, storyboardOutlineFixture, storyboardBatchFixture, storyboardScopeReviewFixture } from './helpers/storyboard-directing.js'
import { withFixtureVisualCoverage } from './helpers/visual-coverage.js'

const directory = await mkdtemp(join(tmpdir(), 'storyboard-plan-revalidation-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
const { buildApp } = await import('../src/app.js')
const { all, db, one, run } = await import('../src/infrastructure/database/db.js')
const { registerStoryboardPlanningRoutes } = await import('../src/modules/storyboard/storyboard-planning.js')
const { registerScriptCanvasRoutes } = await import('../src/modules/canvas/script-canvas-preparation.js')
const { composeStoryboardProduction, findStoryboardCredential, retainStoryboardCredential } = await import('../src/modules/storyboard/storyboard-plan-credential.js')
const { retainCandidateReview } = await import('../src/modules/generation/candidate-review-evidence.js')
const { installSkillBundle, configureSkill, removeInstalledSkill, setSkillDefault } = await import('../src/modules/skills/skills.js')
const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })

async function call(method: 'GET' | 'POST', url: string, payload?: object, status = 200) {
  const response = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
  assert.equal(response.statusCode, status, response.body)
  return response.json()
}
const shot = (duration: number, title = '推近镜头') => ({ shot_id: null, title, duration, prompt: '人物沿通道移动',
  image_prompt: '日漫，人物站在通道左侧，近景', video_prompt: '人物向前移动，镜头跟随',
  audio_plan: { version: 1 as const, speech: [], sound_effects: [], music: '', silent: true },
  start_state: '在通道左侧', end_state: '走到门口', cut_note: '接前一镜' })

type PlanValue = { scenes: Array<{ scene_id: string; scene_duration: number; shots: Array<ReturnType<typeof shot>> }> }
async function setup() {
  const project = await call('POST', '/api/projects', { name: '分镜复验', brief: '沿海车站救援' })
  const scene = await call('POST', `/api/projects/${project.id}/script/scenes`, { heading: '车站场次', duration: 30, action: '人物走向出口', dialogue: '快走', episode_number: 1 }) as ScriptScene
  const other = await call('POST', `/api/projects/${project.id}/script/scenes`, { heading: '码头场次', duration: 20, action: '人物回头', episode_number: 2 }) as ScriptScene
  run('INSERT INTO scripts (project_id, outline, characters, updated_at) VALUES (?, ?, ?, ?)', project.id, '大纲', '人物', new Date().toISOString())
  const routes = Fastify(); let planValue: PlanValue = { scenes: [] }, lastPlan: PlanValue | undefined
  let reviewResult: { issues: unknown[] } = { issues: [] }, reviewThrows = false
  const calls: string[] = []
  const context = {
    selectSkills: async () => { throw new Error('fixed bindings') },
    script: (id: string) => ({ ...one<{ outline: string; characters: string }>('SELECT * FROM scripts WHERE project_id=?', id)!, generation_options: {},
      scenes: all<ScriptScene>('SELECT * FROM script_scenes WHERE project_id=? ORDER BY position', id),
      artifacts: all<ScriptArtifact>('SELECT * FROM script_artifacts WHERE project_id=? ORDER BY position', id) }),
    scenePrompt: (value: ScriptScene) => `${value.heading}\n${value.action}\n${value.dialogue}`,
    generateText: async (_id: string, modelId: string, prompt: string, contract?: import('../src/modules/generation/model-output.js').OutputContract) => {
      assert.equal(modelId, 'mock-text')
      const name = contract?.name || ''; calls.push(name)
      if (name === 'storyboard_outline_review') return JSON.stringify({ issues: [] })
      if (name === 'storyboard_repair_scope_review') return storyboardScopeReviewFixture(prompt)
      if (name === 'visual_profiles') return withFixtureVisualCoverage(JSON.stringify({ profiles: [] }), prompt)
      if (name === 'storyboard_directing_review') {
        if (reviewThrows) throw Object.assign(new Error('复查连接中断'), { code: 'stream_read_error' })
        return JSON.stringify(reviewResult)
      }
      if (name === 'storyboard_scene_plan' || name.endsWith('_structure_repair')) {
        lastPlan = withStoryboardDirecting(structuredClone(planValue)) as unknown as PlanValue
        const outline = storyboardOutlineFixture(lastPlan)
        return JSON.stringify(name.endsWith('_structure_repair') ? structuralReply(outline, prompt) : outline)
      }
      if (name === 'storyboard_shot_batch') return JSON.stringify(storyboardBatchFixture(lastPlan, contract!))
      throw new Error(`unexpected ${name}`)
    },
  }
  registerStoryboardPlanningRoutes(routes, context)
  registerScriptCanvasRoutes(routes, context)
  const invoke = async (action: string, payload: object, status = 200) => {
    const response = await routes.inject({ method: 'POST', url: `/api/projects/${project.id}/script/storyboard/${action}`, payload })
    assert.equal(response.statusCode, status, response.body); return response.json()
  }
  const canvasInvoke = async (action: string, payload: object, status = 200) => {
    const response = await routes.inject({ method: 'POST', url: `/api/projects/${project.id}/script/canvas/${action}`, payload })
    assert.equal(response.statusCode, status, response.body); return response.json()
  }
  const planningContext = (sceneIds = [scene.id]) => invoke('context', { scene_ids: sceneIds })
  return { project, scene, other, routes, calls, context,
    setPlan: (value: PlanValue) => { planValue = value },
    setReview: (value: { issues: unknown[] }, throws = false) => { reviewResult = value; reviewThrows = throws },
    plan: async (extra: object = {}, status = 200) => {
      const ctx = await planningContext((extra as { scene_ids?: string[] }).scene_ids || [scene.id])
      return invoke('plan', { signature: ctx.signature, scene_ids: [scene.id], model_id: 'mock-text', skill_ids: [], ...extra }, status)
    },
    invoke, canvasInvoke,
    async prepareReferences(sceneIds = [scene.id]) {
      const checked = await canvasInvoke('check', { scene_ids: sceneIds })
      const prepared = await canvasInvoke('prepare', { signature: checked.signature, scene_ids: sceneIds, model_id: 'mock-text' })
      return canvasInvoke('commit', { signature: prepared.signature, scene_ids: sceneIds, profiles: prepared.profiles,
        coverage_version: prepared.coverage_version, visual_coverage: prepared.visual_coverage })
    },
    close: () => routes.close(),
  }
}
function structuralReply(value: unknown, prompt: string) {
  const targets = JSON.parse(prompt.split('目标由程序指定：')[1]!.split('\n')[0]!) as Array<{ key: string; path: Array<string | number> }>
  return { repairs: Object.fromEntries(targets.map(({ key, path }) => {
    let selected: any = value
    for (const item of path) selected = selected?.[item]
    return [key, selected]
  })) }
}
function seedTextModel() {
  const timestamp = new Date().toISOString()
  run("INSERT INTO providers (id,name,adapter,base_url,created_at) VALUES (?,?,?,?,?)",
    'provider-model', '模型供应商', 'http', 'https://model.invalid/v1', timestamp)
  run("INSERT INTO models (id,provider_id,name,remote_id,modality,protocol,settings,enabled) VALUES (?,?,?,?,?,?,?,?)",
    'mock-text', 'provider-model', '文本模型', 'mock-remote', 'text', 'chat_completions', '{}', 1)
}
function seedVideoModel() {
  run("INSERT INTO models (id,provider_id,name,remote_id,modality,protocol,settings,enabled) VALUES (?,?,?,?,?,?,?,?)",
    'video-model', 'provider-model', '视频模型', 'video-remote', 'video', 'responses',
    JSON.stringify({ supported_modes: ['text'], duration_options: [5, 10] }), 1)
}
function draftScenes(result: { scenes: Array<Record<string, unknown>> }) {
  return result.scenes.map(({ scene_heading: _heading, ...scene }) => scene)
}
function storyboardSkill(name: string) {
  const installed = installSkillBundle({ repo: 'qa/storyboard', path: name, name, description: name, license: 'MIT', revision: 'a'.repeat(40),
    tool_requirements: [], suggested_stages: ['storyboard'], url: '',
    files: [{ path: `${name}/SKILL.md`, content: `---\nname: ${name}\ndescription: 分镜规则\n---\n${name.toUpperCase()}_RULE` }] })
  configureSkill(installed.id, true, ['storyboard'])
  return installed.id
}

test('a first draft reports rules and outline review only, saves without a paid finished-draft review, and creates no pass evidence', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] }] })
  const planned = await f.plan()
  assert.deepEqual(f.calls, ['storyboard_scene_plan', 'storyboard_outline_review', 'storyboard_shot_batch'])
  assert.equal(f.calls.filter(name => name === 'storyboard_directing_review').length, 0)
  assert.equal(planned.directing_review.status, 'not_reviewed')
  assert.equal(planned.directing_review.rules_passed, true)
  assert.equal(planned.directing_review.outline_reviewed, true)
  assert.equal(planned.directing_review.independent_review, 'not_performed')
  assert.ok(planned.plan_credential_id)
  assert.equal(planned.plan_credential_id, planned.directing_review.review_id)
  assert.equal(one("SELECT 1 FROM sqlite_master WHERE type='table' AND name='candidate_review_evidence'"), undefined,
    'a deterministic rule pass is not retained as an independent review')
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.directing_review.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  assert.equal(all('SELECT id FROM shots WHERE project_id=?', f.project.id).length, 2)
  assert.ok(saved.created_shots >= 0)
  assert.equal(f.calls.filter(name => name === 'storyboard_directing_review').length, 0, 'saving adds no model call')
  const acceptance = one<{ payload: string }>('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)
  assert.ok(acceptance)
  assert.equal(JSON.parse(acceptance.payload).credential_id, planned.plan_credential_id)
})

test('a fixed total duration is server-owned: a changed sum and a reset mode cannot reuse the draft credential', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] }] })
  const planned = await f.plan({ target_duration: 30 })
  assert.equal(planned.directing_review.status, 'not_reviewed')
  // Simulate a candidate whose own sum disagrees with the server target. The
  // credential still carries 30 seconds, so commit must use that, not 40.
  const changed = structuredClone(draftScenes(planned))
  changed[0]!.scene_duration = 40
  changed[0]!.shots[0]!.duration = 20
  changed[0]!.shots[1]!.duration = 20
  const draftCredential = findStoryboardCredential(f.project.id, planned.plan_credential_id)!
  const mismatched = retainStoryboardCredential({ projectId: f.project.id, candidate: changed, target: draftCredential.target,
    kind: 'draft', status: 'not_reviewed', report: { issues: [] }, modelId: 'mock-text' })
  const rejected = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: mismatched.credential_id, mode: planned.mode, instructions: planned.instructions, scenes: changed }, 422)
  assert.match(rejected.message, /总时长必须为 30 秒/)
  assert.equal(all('SELECT id FROM shots WHERE project_id=?', f.project.id).length, 0)
  const reset = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.directing_review.review_id, mode: planned.mode, instructions: planned.instructions, duration_mode: 'reestimate', scenes: draftScenes(planned) }, 409)
  assert.match(reset.message, /时长方式|目标/)
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.directing_review.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  assert.equal(saved.created_shots, 2)
})

test('a stale candidate cannot be saved after its source scene changes', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] }] })
  const planned = await f.plan()
  run('UPDATE script_scenes SET action=? WHERE id=?', '人物改从另一侧出口离开', f.scene.id)
  const stale = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.directing_review.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) }, 409)
  assert.match(stale.message, /已更新|过期/)
  assert.equal(all('SELECT id FROM shots WHERE project_id=?', f.project.id).length, 0)
})

test('planning rejects a candidate that omits one of two selected scenes without writing shots', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] }] })
  const ctx = await f.invoke('context', { scene_ids: [f.scene.id, f.other.id] })
  const failed = await f.invoke('plan', { signature: ctx.signature, scene_ids: [f.scene.id, f.other.id], model_id: 'mock-text', skill_ids: [] }, 422)
  assert.match(failed.message, /本次选择 2 场，返回 1 场|缺少场次|恰好返回 2 个所选场次|Too small/)
  assert.equal(all('SELECT id FROM shots WHERE project_id=?', f.project.id).length, 0)
})

test('save-only then existing production is revalidated against the original target, including lost shots', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] }] })
  const planned = await f.plan({ mode: 'redesign' })
  await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.directing_review.review_id, mode: 'redesign', instructions: planned.instructions, scenes: draftScenes(planned) })
  const acceptedRows = all<{ payload: string }>('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)
  assert.equal(acceptedRows.length, 1)
  await f.prepareReferences()
  const imported = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(imported.plan_acceptance.status, 'verified')
  assert.equal(imported.plan_acceptance.target_duration, null)
  const shots = all<{ id: string }>('SELECT id FROM shots WHERE project_id=? AND deleted_at IS NULL ORDER BY position', f.project.id)
  assert.equal(shots.length, 2)
  run('UPDATE shots SET deleted_at=? WHERE id=?', new Date().toISOString(), shots[1]!.id)
  const blocked = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' }, 409)
  assert.match(blocked.message, /镜头|已保存|目标/)
  run('UPDATE shots SET deleted_at=NULL WHERE id=?', shots[1]!.id)
  const repeated = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(repeated.plan_acceptance.status, 'verified')
  // A new plan with a saved credential but no acceptance is not old history.
  const marked = one<{ id: string }>("SELECT id FROM storyboard_plan_credentials WHERE project_id=? AND saved_request_id != ''", f.project.id)!
  assert.ok(marked.id)
  run('DELETE FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)
  // An unrelated unsaved same-scene redesign preview must not mask the lost
  // acceptance of the saved plan.
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(10), shot(10), shot(10, '收束')] }] })
  const preview = await f.plan({ mode: 'redesign' })
  assert.notEqual(preview.plan_credential_id, marked.id)
  const missing = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' }, 409)
  assert.match(missing.message, /缺少原始目标验收记录/)
  // Deleting only the saved credential leaves an unmarked preview. The old
  // saved plan then follows the explicit historical path, not a fresh block.
  run('DELETE FROM storyboard_plan_credentials WHERE id=?', marked.id)
  const legacy = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(legacy.plan_acceptance.status, 'legacy_unverified')
  assert.match(legacy.plan_acceptance.reason, /历史分镜/)
})

test('a needs-work review cannot be bypassed and manual edits invalidate its credential', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] }] })
  const planned = await f.plan()
  f.setReview({ issues: [{ code: 'action_mismatch', scene_id: f.scene.id, shot_index: 1, related_scene_id: f.scene.id, related_shot_index: 0,
    severity: 'error', message: '后一镜不能再次走到门口', evidence: '走到门口', repair: '后一镜从已经停住的状态开始',
    evidence_refs: [{ scene_id: f.scene.id, shot_index: 0, field: 'end_state', quote: '走到门口' },
      { scene_id: f.scene.id, shot_index: 1, field: 'start_state', quote: '在通道左侧' }],
    repair_scope: [{ scene_id: f.scene.id, shot_index: 0, operation: 'replace', fields: ['end_state'] },
      { scene_id: f.scene.id, shot_index: 1, operation: 'replace', fields: ['start_state'] }] }] })
  const reviewed = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, plan_credential_id: planned.plan_credential_id, scenes: draftScenes(planned) })
  assert.equal(reviewed.status, 'needs_work')
  const blocked = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: reviewed.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) }, 409)
  assert.match(blocked.message, /待修复|复查/)
  assert.equal(all('SELECT id FROM shots WHERE project_id=?', f.project.id).length, 0)
  const edited = structuredClone(draftScenes(planned)); edited[0]!.shots[0]!.prompt = '人物先停顿再移动'
  const changed = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: reviewed.review_id, mode: planned.mode, instructions: planned.instructions, scenes: edited }, 409)
  assert.match(changed.message, /已修改|不再适用/)
  f.setReview({ issues: [] })
  const reReviewed = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, plan_credential_id: planned.plan_credential_id, scenes: edited })
  assert.equal(reReviewed.status, 'passed')
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: reReviewed.review_id, mode: planned.mode, instructions: planned.instructions, scenes: edited })
  assert.equal(saved.created_shots, 2)
})

test('an unreviewed draft is not reported as an inconclusive review', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] }] })
  f.setReview({ issues: [] }, true)
  const planned = await f.plan()
  assert.equal(planned.directing_review.status, 'not_reviewed')
  const failed = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, plan_credential_id: planned.plan_credential_id, scenes: draftScenes(planned) })
  assert.equal(failed.status, 'review_inconclusive_no_action')
  assert.notEqual(failed.status, planned.directing_review.status)
  assert.equal(failed.independent_review, 'inconclusive')
  const normal = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: false,
    review_id: failed.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) }, 409)
  assert.match(normal.message, /尚未获得|复查/)
  const draftSave = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.directing_review.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  assert.equal(draftSave.created_shots, 2)
})

test('a legacy preview is shown as unreviewed and still saves through explicit legacy evidence', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] }] })
  const planned = await f.plan()
  const scenes = draftScenes(planned)
  const legacy = retainCandidateReview({ projectId: f.project.id, family: 'storyboard', candidate: scenes,
    source: planned.signature, modelId: 'mock-text', status: 'passed', report: { issues: [] } })
  const rows = all<{ payload: string }>("SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace='storyboard-planning-preview'", f.project.id)
  assert.equal(rows.length, 1)
  const stored = JSON.parse(rows[0]!.payload)
  stored.directing_review = { status: 'passed', review_id: legacy.review_id, repaired: false, issues: [], content_signature: planned.directing_review.content_signature }
  run("UPDATE script_step_checkpoints SET payload=? WHERE project_id=? AND namespace='storyboard-planning-preview'", JSON.stringify(stored), f.project.id)
  const ctx = await f.invoke('context', { scene_ids: [f.scene.id] })
  const preview = (await f.invoke('preview', { signature: ctx.signature, scene_ids: [f.scene.id], document_ids: [], model_id: 'mock-text', skill_ids: [],
    mode: 'update', duration_mode: 'preserve', instructions: '' })).preview
  assert.ok(preview)
  assert.equal(preview.directing_review.status, 'not_reviewed')
  assert.equal(preview.directing_review.rules_passed, true)
  assert.equal(preview.directing_review.independent_review, 'not_performed')
  assert.doesNotMatch(JSON.stringify(preview.directing_review), /"status":"passed"/)
  const saved = await f.invoke('commit', { signature: preview.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: preview.directing_review.review_id, mode: preview.mode, instructions: preview.instructions, scenes: draftScenes(preview) })
  assert.equal(saved.created_shots, 2)
})

test('a two-scene plan cannot be shrunk to one scene by recomputing the subset signature', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] },
    { scene_id: f.other.id, scene_duration: 20, shots: [shot(10), shot(10, '回头反应')] },
  ] })
  const full = await f.plan({ scene_ids: [f.scene.id, f.other.id] })
  const fullScenes = draftScenes(full), subset = [structuredClone(fullScenes[0]!)]
  const subsetContext = await f.invoke('context', { scene_ids: [f.scene.id] })
  const review = await f.invoke('review', { signature: subsetContext.signature, model_id: 'mock-text', mode: 'update',
    instructions: '', duration_mode: 'preserve', scenes: subset }, 409)
  assert.match(review.message, /更大的规划范围|缩成部分场次/)
  const seeded = retainCandidateReview({ projectId: f.project.id, family: 'storyboard', candidate: subset,
    source: subsetContext.signature, modelId: 'mock-text', status: 'passed', report: { issues: [] } })
  const commit = await f.invoke('commit', { signature: subsetContext.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: seeded.review_id, mode: 'update', instructions: '', duration_mode: 'preserve', scenes: subset }, 409)
  assert.match(commit.message, /更大的规划范围|缩成部分场次/)
  const directCommit = await f.invoke('commit', { signature: subsetContext.signature, request_id: crypto.randomUUID(),
    review_id: seeded.review_id, mode: 'update', instructions: '', duration_mode: 'preserve', scenes: subset }, 409)
  assert.match(directCommit.message, /更大的规划范围|缩成部分场次/)
  const withDraftCredential = await f.invoke('review', { signature: subsetContext.signature, model_id: 'mock-text', mode: 'update',
    instructions: '', duration_mode: 'preserve', plan_credential_id: full.plan_credential_id, scenes: subset }, 409)
  assert.match(withDraftCredential.message, /选场与本次候选不一致|缩成部分场次/)
  const withCommitCredential = await f.invoke('commit', { signature: subsetContext.signature, request_id: crypto.randomUUID(),
    save_only: true, review_id: full.directing_review.review_id, mode: 'update', instructions: '', duration_mode: 'preserve', scenes: subset }, 409)
  assert.match(withCommitCredential.message, /选场与本次候选不一致|缩成部分场次/)
  assert.equal(all('SELECT id FROM shots WHERE project_id=?', f.project.id).length, 0)
  assert.equal(all('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id).length, 0)
})

test('an independently selected single scene still plans and commits with its own exact scope', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] }] })
  const planned = await f.plan()
  const scenes = draftScenes(planned)
  const review = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, duration_mode: 'preserve', scenes })
  assert.equal(review.status, 'passed')
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: review.review_id, mode: planned.mode, instructions: planned.instructions, duration_mode: 'preserve', scenes })
  assert.equal(saved.created_shots, 2)
  assert.deepEqual(all<{ source_scene_id: string }>('SELECT source_scene_id FROM shots WHERE project_id=? ORDER BY position', f.project.id)
    .map(row => row.source_scene_id), [f.scene.id, f.scene.id])
})

test('partial save-only production keeps the full original target instead of claiming a one-scene plan', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] },
    { scene_id: f.other.id, scene_duration: 20, shots: [shot(10), shot(10, '回头反应')] },
  ] })
  const planned = await f.plan({ scene_ids: [f.scene.id, f.other.id] })
  await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.directing_review.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  assert.equal(all('SELECT id FROM shots WHERE project_id=?', f.project.id).length, 4)
  await f.prepareReferences([f.scene.id])
  const partial = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(partial.plan_acceptance.status, 'verified')
  assert.deepEqual(partial.plan_acceptance.scene_ids, [f.scene.id, f.other.id].sort())
  assert.equal(partial.plan_acceptance.shot_ids.length, 4)
  assert.equal(partial.shots.length, 2, 'the request returns only the explicitly produced scene')
  assert.deepEqual(all<{ source_scene_id: string }>('SELECT source_scene_id FROM shots WHERE project_id=? ORDER BY position', f.project.id)
    .map(row => row.source_scene_id), [f.scene.id, f.scene.id, f.other.id, f.other.id])
})

test('a legal exact allocation persists 8 seconds while a manual 5+4 shift cannot become 9', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '收束')] }] })
  const planned = await f.plan()
  const exact = draftScenes(planned)

  // A manual 5+4 cannot persist 9 seconds under preserve. Keeping scene_duration
  // at 8 fails the shot-sum rule; raising it to 9 fails the original target.
  const shifted = structuredClone(exact)
  shifted[0]!.scene_duration = 9
  shifted[0]!.shots[0]!.duration = 5
  shifted[0]!.shots[1]!.duration = 4
  const shiftedReview = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, duration_mode: 'preserve', plan_credential_id: planned.plan_credential_id, scenes: shifted }, 422)
  assert.match(shiftedReview.message, /保留原时长|目标|时长/)
  const seeded = retainCandidateReview({ projectId: f.project.id, family: 'storyboard', candidate: shifted,
    source: planned.signature, modelId: 'mock-text', status: 'passed', report: { issues: [] } })
  const shiftedCommit = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: seeded.review_id, mode: planned.mode, instructions: planned.instructions, duration_mode: 'preserve', scenes: shifted }, 422)
  assert.match(shiftedCommit.message, /保留原时长|目标|时长/)
  assert.equal(all('SELECT id FROM shots WHERE project_id=?', f.project.id).length, 0)
  assert.equal(all('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id).length, 0)

  const legalReview = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, duration_mode: 'preserve', plan_credential_id: planned.plan_credential_id, scenes: exact })
  assert.equal(legalReview.status, 'passed')
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: legalReview.review_id, mode: planned.mode, instructions: planned.instructions, duration_mode: 'preserve', scenes: exact })
  assert.equal(saved.created_shots, 2)
  assert.deepEqual(all<{ duration: number; source_scene_id: string }>('SELECT duration, source_scene_id FROM shots WHERE project_id=? ORDER BY position', f.project.id),
    [{ duration: 4, source_scene_id: f.scene.id }, { duration: 4, source_scene_id: f.scene.id }])
  assert.equal(one<{ duration: number }>('SELECT duration FROM script_scenes WHERE id=?', f.scene.id)!.duration, 8)
  assert.deepEqual(JSON.parse(one<{ payload: string }>('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)!.payload).scene_durations,
    { [f.scene.id]: 8 })

  await f.prepareReferences()
  const handoff = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(handoff.plan_acceptance.status, 'verified')
  assert.deepEqual(handoff.plan_acceptance.scene_ids, [f.scene.id])
  assert.equal(handoff.plan_acceptance.shot_ids.length, 2)
  assert.deepEqual(handoff.shots.map((item: { duration: number }) => item.duration), [4, 4])
  assert.deepEqual(handoff.shots.map((item: { source_scene_id: string }) => item.source_scene_id), [f.scene.id, f.scene.id])
})

test('changing the text model or provider invalidates credentials without losing the editable draft', async t => {
  seedTextModel()
  t.after(() => {
    run("DELETE FROM models WHERE id='mock-text'")
    run("DELETE FROM providers WHERE id='provider-model'")
  })
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '收束')] }] })
  const planned = await f.plan(), scenes = draftScenes(planned)
  const legacy = retainCandidateReview({ projectId: f.project.id, family: 'storyboard', candidate: scenes,
    source: planned.signature, modelId: 'mock-text', status: 'passed', report: { issues: [] } })
  const independent = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, plan_credential_id: planned.plan_credential_id, scenes })
  assert.equal(independent.status, 'passed')
  const callsBefore = f.calls.length
  run("UPDATE models SET settings=? WHERE id='mock-text'", JSON.stringify({ temperature: 0.7 }))
  const draftBlocked = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions, scenes }, 409)
  assert.match(draftBlocked.message, /文本模型|供应商配置/)
  const reviewBlocked = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: independent.review_id, mode: planned.mode, instructions: planned.instructions, scenes }, 409)
  assert.match(reviewBlocked.message, /文本模型|供应商配置/)
  const legacyBlocked = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: legacy.review_id, mode: planned.mode, instructions: planned.instructions, scenes }, 409)
  assert.match(legacyBlocked.message, /模型配置一致|复查/)
  const missing = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    mode: planned.mode, instructions: planned.instructions, scenes }, 409)
  assert.match(missing.message, /复核记录|复查/)
  assert.equal(all('SELECT id FROM shots WHERE project_id=?', f.project.id).length, 0)
  assert.equal(all('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id).length, 0)
  assert.equal(f.calls.length, callsBefore, 'stale credentials do not dispatch another model request')

  // Restoring the original configuration makes the editable draft reviewable
  // and saveable again; the saved plan remains usable after later config edits.
  run("UPDATE models SET settings='{}' WHERE id='mock-text'")
  const reviewedAgain = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, plan_credential_id: planned.plan_credential_id, scenes })
  assert.equal(reviewedAgain.status, 'passed')
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: reviewedAgain.review_id, mode: planned.mode, instructions: planned.instructions, scenes })
  assert.equal(saved.created_shots, 2)
  await f.prepareReferences()
  run("UPDATE providers SET base_url=? WHERE id='provider-model'", 'https://changed.invalid/v1')
  const handoff = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(handoff.plan_acceptance.status, 'verified', 'saved historical work keeps its recorded target')
  assert.equal(handoff.plan_acceptance.review_status, 'passed')
  assert.equal(handoff.shots.length, 2)
})

test('changing the target video model constraint invalidates the original planning target', async t => {
  seedTextModel(); seedVideoModel()
  t.after(() => {
    run("DELETE FROM models WHERE id IN ('mock-text','video-model')")
    run("DELETE FROM providers WHERE id='provider-model'")
  })
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '收束')] }] })
  const planned = await f.plan({ target_video_model_id: 'video-model' })
  assert.equal(planned.target_video_model_id, 'video-model')
  run('UPDATE models SET settings=? WHERE id=?', JSON.stringify({ supported_modes: ['reference'], duration_options: [5, 10] }), 'video-model')
  const blocked = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions,
    target_video_model_id: 'video-model', scenes: draftScenes(planned) }, 409)
  assert.match(blocked.message, /目标视频模型|已更新/)
  assert.equal(all('SELECT id FROM shots WHERE project_id=?', f.project.id).length, 0)
})

test('a specified total duration survives direct commit and save-only existing production', async t => {
  const direct = await setup(); t.after(() => direct.close())
  run('UPDATE script_scenes SET duration=30 WHERE id=?', direct.scene.id)
  direct.setPlan({ scenes: [{ scene_id: direct.scene.id, scene_duration: 40, shots: [shot(20), shot(20, '收束')] }] })
  const directPlan = await direct.plan({ target_duration: 40 })
  const directCommit = await direct.invoke('commit', { signature: directPlan.signature, request_id: crypto.randomUUID(), save_only: false,
    review_id: directPlan.plan_credential_id, mode: directPlan.mode, instructions: directPlan.instructions, scenes: draftScenes(directPlan) })
  assert.equal(directCommit.created_shots, 2)
  assert.equal(one<{ duration: number }>('SELECT duration FROM script_scenes WHERE id=?', direct.scene.id)!.duration, 40)
  await direct.prepareReferences()
  const directCanvas = await direct.invoke('canvas', { scene_ids: [direct.scene.id], mode: 'existing' })
  assert.equal(directCanvas.plan_acceptance.status, 'verified')
  assert.equal(directCanvas.plan_acceptance.target_duration, 40)
  assert.equal(directCanvas.shots.length, 2)

  const saveOnly = await setup(); t.after(() => saveOnly.close())
  run('UPDATE script_scenes SET duration=30 WHERE id=?', saveOnly.scene.id)
  saveOnly.setPlan({ scenes: [
    { scene_id: saveOnly.scene.id, scene_duration: 25, shots: [shot(12), shot(13, '收束')] },
    { scene_id: saveOnly.other.id, scene_duration: 15, shots: [shot(8), shot(7, '回头')] },
  ] })
  const savePlan = await saveOnly.plan({ scene_ids: [saveOnly.scene.id, saveOnly.other.id], target_duration: 40 })
  // A candidate whose sum differs from the specified total must be rejected
  // before anything is written, even when its own candidate signature is valid.
  const wrong = structuredClone(draftScenes(savePlan))
  wrong[0]!.scene_duration = 30
  wrong[0]!.shots[0]!.duration = 15
  wrong[0]!.shots[1]!.duration = 15
  const credential = findStoryboardCredential(saveOnly.project.id, savePlan.plan_credential_id)!
  const mismatched = retainStoryboardCredential({ projectId: saveOnly.project.id, candidate: wrong, target: credential.target,
    kind: 'draft', status: 'not_reviewed', report: { issues: [] }, modelId: 'mock-text' })
  const rejected = await saveOnly.invoke('commit', { signature: savePlan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: mismatched.credential_id, mode: savePlan.mode, instructions: savePlan.instructions, scenes: wrong }, 422)
  assert.match(rejected.message, /总时长必须为 40 秒/)
  assert.equal(all('SELECT id FROM shots WHERE project_id=?', saveOnly.project.id).length, 0)
  await saveOnly.invoke('commit', { signature: savePlan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: savePlan.plan_credential_id, mode: savePlan.mode, instructions: savePlan.instructions, scenes: draftScenes(savePlan) })
  await saveOnly.prepareReferences([saveOnly.scene.id, saveOnly.other.id])
  const saveCanvas = await saveOnly.invoke('canvas', { scene_ids: [saveOnly.scene.id, saveOnly.other.id], mode: 'existing' })
  assert.equal(saveCanvas.plan_acceptance.status, 'verified')
  assert.equal(saveCanvas.plan_acceptance.target_duration, 40)
  assert.equal(saveCanvas.plan_acceptance.scene_ids.length, 2)
  assert.equal(saveCanvas.shots.length, 4)
  assert.deepEqual(all<{ duration: number }>('SELECT duration FROM script_scenes WHERE project_id=? ORDER BY position', saveOnly.project.id)
    .map(row => row.duration), [25, 15])
})

test('a manual shot added after save keeps the original target and is not treated as history', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '收束')] }] })
  const planned = await f.plan()
  await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  const original = all<{ id: string }>('SELECT id FROM shots WHERE project_id=? ORDER BY position', f.project.id)
  assert.equal(original.length, 2)
  const added = await call('POST', `/api/projects/${f.project.id}/shots`, { title: '后加补镜', prompt: '人物回头', duration: 2,
    source_scene_id: f.scene.id })
  assert.ok(added.id)
  // Baseline completeness still applies to every actual shot, including a
  // manual addition outside the original acceptance.
  const incomplete = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' }, 422)
  assert.equal(incomplete.code, 'storyboard_production_incomplete')
  assert.equal(one<{ total: number }>('SELECT COUNT(*) AS total FROM canvas_nodes WHERE project_id=?', f.project.id)!.total, 0)
  const completed = await app.inject({ method: 'PATCH', url: `/api/shots/${added.id}`, payload: {
    image_prompt: '日漫，人物回头，近景', video_prompt: '人物回头，镜头保持' } })
  assert.equal(completed.statusCode, 200, completed.body)
  await f.prepareReferences()
  const handoff = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(handoff.plan_acceptance.status, 'verified')
  assert.deepEqual([...handoff.plan_acceptance.shot_ids].sort(), original.map(row => row.id).sort())
  assert.equal(handoff.plan_acceptance.review_status, null, 'a manual addition is not covered by the old review')
  assert.ok(handoff.plan_acceptance.scene_judgments?.[0].unreviewed_shot_ids?.includes(added.id))
  assert.equal(handoff.shots.length, 3)
  assert.ok(handoff.shots.some((shot: { id: string }) => shot.id === added.id), 'the new shot is kept as a legitimate manual addition')
  run('UPDATE shots SET deleted_at=? WHERE id=?', new Date().toISOString(), original[0]!.id)
  const blocked = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' }, 409)
  assert.match(blocked.message, /原有镜头已丢失|回收站/)
  run('UPDATE shots SET deleted_at=NULL WHERE id=?', original[0]!.id)
  const restored = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(restored.plan_acceptance.status, 'verified')
})

test('review without a draft credential recovers the original total instead of using the candidate sum', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=30 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 40, shots: [shot(20), shot(20, '收束')] }] })
  const planned = await f.plan({ target_duration: 40 })
  const preserveReview = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, duration_mode: 'preserve', scenes: draftScenes(planned) })
  assert.equal(preserveReview.status, 'passed')
  const issued = findStoryboardCredential(f.project.id, preserveReview.review_id)!
  assert.equal(issued.target.target_duration, 40, 'the recovered original total is bound to the new review credential')
  const preserveSaved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: preserveReview.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  assert.equal(preserveSaved.created_shots, 2)
  assert.equal(one<{ duration: number }>('SELECT duration FROM script_scenes WHERE id=?', f.scene.id)!.duration, 40)

  const reestimated = await setup(); t.after(() => reestimated.close())
  run('UPDATE script_scenes SET duration=30 WHERE id=?', reestimated.scene.id)
  reestimated.setPlan({ scenes: [{ scene_id: reestimated.scene.id, scene_duration: 40, shots: [shot(20), shot(20, '收束')] }] })
  const reestimatePlan = await reestimated.plan({ duration_mode: 'reestimate' })
  const review = await reestimated.invoke('review', { signature: reestimatePlan.signature, model_id: 'mock-text',
    mode: reestimatePlan.mode, instructions: reestimatePlan.instructions, duration_mode: 'reestimate', scenes: draftScenes(reestimatePlan) })
  assert.equal(review.status, 'passed')
  const saved = await reestimated.invoke('commit', { signature: reestimatePlan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: review.review_id, mode: reestimatePlan.mode, instructions: reestimatePlan.instructions, duration_mode: 'reestimate',
    scenes: draftScenes(reestimatePlan) })
  assert.equal(saved.created_shots, 2)
  assert.equal(one<{ duration: number }>('SELECT duration FROM script_scenes WHERE id=?', reestimated.scene.id)!.duration, 40,
    'the explicit re-estimate remains the only path that changes source duration without a credential')
})

test('review without plan_credential_id recovers the original 40-second intent instead of accepting a 30-second re-sign', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=30 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 40, shots: [shot(20), shot(20, '收束')] }] })
  const planned = await f.plan({ target_duration: 40 })
  const changed = structuredClone(draftScenes(planned))
  changed[0]!.scene_duration = 30
  changed[0]!.shots[0]!.duration = 15
  changed[0]!.shots[1]!.duration = 15
  const rejected = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, duration_mode: 'preserve', scenes: changed }, 422)
  assert.match(rejected.message, /总时长必须为 40 秒/)
  assert.equal(all('SELECT id FROM storyboard_plan_credentials WHERE project_id=? AND kind=?', f.project.id, 'independent').length, 0,
    'a rejected review issues no evidence')
  const seeded = retainCandidateReview({ projectId: f.project.id, family: 'storyboard', candidate: changed,
    source: planned.signature, modelId: 'mock-text', status: 'passed', report: { issues: [] } })
  const commitRejected = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: seeded.review_id, mode: planned.mode, instructions: planned.instructions, scenes: changed }, 422)
  assert.match(commitRejected.message, /总时长必须为 40 秒/)
  assert.equal(all('SELECT id FROM shots WHERE project_id=?', f.project.id).length, 0)
  const legal = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, duration_mode: 'preserve', scenes: draftScenes(planned) })
  assert.equal(legal.status, 'passed')
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: legal.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  assert.equal(saved.created_shots, 2)
  assert.equal(one<{ duration: number }>('SELECT duration FROM script_scenes WHERE id=?', f.scene.id)!.duration, 40)
})

test('multiple distinct target intents for the same scene are rejected instead of guessed', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=30 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 40, shots: [shot(20), shot(20, '收束')] }] })
  const forty = await f.plan({ target_duration: 40 })
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 50, shots: [shot(25), shot(25, '收束')] }] })
  const fifty = await f.plan({ target_duration: 50 })
  assert.notEqual(forty.plan_credential_id, fifty.plan_credential_id)
  const candidate = draftScenes(forty)
  const ambiguous = await f.invoke('review', { signature: forty.signature, model_id: 'mock-text', mode: forty.mode,
    instructions: forty.instructions, duration_mode: 'preserve', scenes: candidate }, 409)
  assert.match(ambiguous.message, /多个不同的规划目标|指定总时长/)
  assert.equal(all<{ id: string }>('SELECT id FROM storyboard_plan_credentials WHERE project_id=? AND kind=?', f.project.id, 'independent').length, 0,
    'ambiguous resolution does not issue a review credential')
  const explicit = await f.invoke('review', { signature: forty.signature, model_id: 'mock-text', mode: forty.mode,
    instructions: forty.instructions, duration_mode: 'preserve', plan_credential_id: forty.plan_credential_id, scenes: candidate })
  assert.equal(explicit.status, 'passed')
  const issued = findStoryboardCredential(f.project.id, explicit.review_id)!
  assert.equal(issued.target.target_duration, 40)
})

test('legacy rule evidence transfers as not_reviewed while a stale source has a recognizable 422 code', async t => {
  const legacy = await setup(); t.after(() => legacy.close())
  legacy.setPlan({ scenes: [{ scene_id: legacy.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '收束')] }] })
  const planned = await legacy.plan()
  const evidence = retainCandidateReview({ projectId: legacy.project.id, family: 'storyboard', candidate: draftScenes(planned),
    source: planned.signature, modelId: 'mock-text', status: 'passed', report: { issues: [] } })
  await legacy.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: evidence.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  const acceptance = JSON.parse(one<{ payload: string }>('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=?', legacy.project.id)!.payload)
  assert.equal(acceptance.credential_id, null, 'legacy evidence has no target-bound credential')
  await legacy.prepareReferences()
  const transferred = await legacy.invoke('canvas', { scene_ids: [legacy.scene.id], mode: 'existing' })
  assert.equal(transferred.plan_acceptance.status, 'verified')
  assert.equal(transferred.plan_acceptance.review_status, 'not_reviewed',
    'rule evidence direct transfer must say independent review was not performed')

  const stale = await setup(); t.after(() => stale.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', stale.scene.id)
  stale.setPlan({ scenes: [{ scene_id: stale.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '收束')] }] })
  const fresh = await stale.plan()
  await stale.invoke('commit', { signature: fresh.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: fresh.plan_credential_id, mode: fresh.mode, instructions: fresh.instructions, scenes: draftScenes(fresh) })
  await stale.prepareReferences()
  run('UPDATE script_scenes SET action=? WHERE id=?', '来源在保存后发生变化', stale.scene.id)
  const rejected = await stale.invoke('canvas', { scene_ids: [stale.scene.id], mode: 'existing' }, 422)
  assert.equal(rejected.code, 'storyboard_production_source_changed')
})

test('editing one shot keeps the other shot media and timeline while the whole-group review expires', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '收束')] }] })
  const planned = await f.plan()
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  assert.equal(saved.shots.length, 2)
  const ids = saved.shots.map((item: { id: string }) => item.id)
  for (const [index, id] of ids.entries()) {
    const assetId = `asset-${id}`
    run(`INSERT INTO assets (id,project_id,shot_id,kind,filename,path,source,created_at) VALUES (?,?,?,'video',?,?,'import',?)`,
      assetId, f.project.id, id, `${id}.mp4`, 'mock.mp4', new Date().toISOString())
    run('UPDATE shots SET selected_asset_id=? WHERE id=?', assetId, id)
    run('INSERT INTO timeline_clips (id,project_id,shot_id,asset_id,in_ms,out_ms) VALUES (?,?,?,?,0,4000)', `clip-${index}`, f.project.id, id, assetId)
  }
  const current = await f.invoke('context', { scene_ids: [f.scene.id] })
  const edited = draftScenes(planned)
  edited[0]!.shots.forEach((shot, index) => { shot.shot_id = ids[index] })
  edited[0]!.shots[0]!.prompt = '只修改第一镜的叙事描述'
  const evidence = retainCandidateReview({ projectId: f.project.id, family: 'storyboard', candidate: edited,
    source: current.signature, modelId: 'mock-text', status: 'passed', report: { issues: [] } })
  const committed = await f.invoke('commit', { signature: current.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: evidence.review_id, mode: 'update', instructions: '', scenes: edited })
  assert.equal(committed.shots.length, 2)
  const first = one<{ selected_asset_id: string | null }>('SELECT selected_asset_id FROM shots WHERE id=?', ids[0])
  const second = one<{ selected_asset_id: string | null }>('SELECT selected_asset_id FROM shots WHERE id=?', ids[1])
  assert.equal(first!.selected_asset_id, null, 'the edited shot loses its prior result')
  assert.ok(second!.selected_asset_id, 'the untouched shot keeps its prior result')
  assert.equal(all('SELECT id FROM timeline_clips WHERE shot_id=?', ids[0]).length, 0)
  assert.equal(all('SELECT id FROM timeline_clips WHERE shot_id=?', ids[1]).length, 1)
})

test('a new service instance resolves the persisted original target after a restart', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=30 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 40, shots: [shot(20), shot(20, '收束')] }] })
  const planned = await f.plan({ target_duration: 40 })
  const restarted = Fastify(); t.after(() => restarted.close())
  registerStoryboardPlanningRoutes(restarted, f.context)
  const review = await restarted.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/storyboard/review`, payload: {
    signature: planned.signature, model_id: 'mock-text', mode: planned.mode, instructions: planned.instructions,
    duration_mode: 'preserve', scenes: draftScenes(planned) } })
  assert.equal(review.statusCode, 200, review.body)
  const issued = findStoryboardCredential(f.project.id, review.json().review_id)!
  assert.equal(issued.target.target_duration, 40)
  const commit = await restarted.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/storyboard/commit`, payload: {
    signature: planned.signature, request_id: crypto.randomUUID(), save_only: true, review_id: review.json().review_id,
    mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) } })
  assert.equal(commit.statusCode, 200, commit.body)
  assert.equal(one<{ duration: number }>('SELECT duration FROM script_scenes WHERE id=?', f.scene.id)!.duration, 40)
})

test('saved shot durations are part of the original target and a manual 5+4 edit is rejected', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '收束')] }] })
  const planned = await f.plan()
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  await f.prepareReferences()
  const ids = saved.shots.map((item: { id: string }) => item.id)
  const patched = await app.inject({ method: 'PATCH', url: `/api/shots/${ids[0]}`, payload: { duration: 5 } })
  assert.equal(patched.statusCode, 200, patched.body)
  const callsBefore = f.calls.length
  const rejected = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' }, 422)
  assert.equal(rejected.code, 'storyboard_production_shot_duration_changed')
  assert.match(rejected.message, /镜头时长.*5 秒.*4 秒|恢复原时长|明确的新目标/)
  assert.equal(f.calls.length, callsBefore, 'stale shot duration does not dispatch a model request')
  assert.equal(one<{ total: number }>('SELECT COUNT(*) AS total FROM canvas_nodes WHERE project_id=?', f.project.id)!.total, 0)
  // Restoring the agreed duration makes the same saved plan transferable.
  const restored = await app.inject({ method: 'PATCH', url: `/api/shots/${ids[0]}`, payload: { duration: 4 } })
  assert.equal(restored.statusCode, 200, restored.body)
  const handoff = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(handoff.plan_acceptance.status, 'verified')
  assert.deepEqual(handoff.shots.map((item: { duration: number }) => item.duration), [4, 4])
})

test('a shared total target validates all saved shot durations even on partial selection', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=30 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=20 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 25, shots: [shot(12), shot(13, '收束')] },
    { scene_id: f.other.id, scene_duration: 15, shots: [shot(8), shot(7, '回头')] },
  ] })
  const planned = await f.plan({ scene_ids: [f.scene.id, f.other.id], target_duration: 40 })
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  assert.equal(saved.created_shots, 4)
  await f.prepareReferences([f.scene.id, f.other.id])
  const firstShot = all<{ id: string }>('SELECT id FROM shots WHERE project_id=? AND source_scene_id=? ORDER BY position', f.project.id, f.scene.id)[0]!
  const patched = await app.inject({ method: 'PATCH', url: `/api/shots/${firstShot.id}`, payload: { duration: 15 } })
  assert.equal(patched.statusCode, 200, patched.body)
  const editedScene = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' }, 422)
  assert.equal(editedScene.code, 'storyboard_production_shot_duration_changed')
  // Shared 40 seconds: even selecting only B checks A's saved shot duration.
  const otherScene = await f.invoke('canvas', { scene_ids: [f.other.id], mode: 'existing' }, 422)
  assert.equal(otherScene.code, 'storyboard_production_shot_duration_changed')
  run('UPDATE shots SET duration=12 WHERE id=?', firstShot.id)
  // The mirror case: change unselected B's 10+10 to 15+5 and select only A.
  const bShots = all<{ id: string }>('SELECT id FROM shots WHERE project_id=? AND source_scene_id=? ORDER BY position', f.project.id, f.other.id)
  run('UPDATE shots SET duration=15 WHERE id=?', bShots[0]!.id)
  run('UPDATE shots SET duration=5 WHERE id=?', bShots[1]!.id)
  const selectedA = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' }, 422)
  assert.equal(selectedA.code, 'storyboard_production_shot_duration_changed')
  run('UPDATE shots SET duration=8 WHERE id=?', bShots[0]!.id)
  run('UPDATE shots SET duration=7 WHERE id=?', bShots[1]!.id)
  const restored = await f.invoke('canvas', { scene_ids: [f.other.id], mode: 'existing' })
  assert.equal(restored.plan_acceptance.status, 'verified')
  assert.equal(restored.shots.length, 2)
})

test('an explicit reestimate with 5+4 becomes a new valid target after saving', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 9, shots: [shot(5), shot(4, '收束')] }] })
  const planned = await f.plan({ duration_mode: 'reestimate' })
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions,
    duration_mode: 'reestimate', scenes: draftScenes(planned) })
  assert.equal(saved.created_shots, 2)
  assert.equal(one<{ duration: number }>('SELECT duration FROM script_scenes WHERE id=?', f.scene.id)!.duration, 9)
  await f.prepareReferences()
  const handoff = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(handoff.plan_acceptance.status, 'verified')
  assert.deepEqual(handoff.shots.map((item: { duration: number }) => item.duration), [5, 4])
})

test('a new two-scene plan with lost acceptance rejects partial selection without blocking unrelated history', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '收束')] },
    { scene_id: f.other.id, scene_duration: 8, shots: [shot(4), shot(4, '回头')] },
  ] })
  const planned = await f.plan({ scene_ids: [f.scene.id, f.other.id] })
  await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  await f.prepareReferences([f.scene.id, f.other.id])
  const complete = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' })
  assert.equal(complete.plan_acceptance.status, 'verified')

  // A separate, genuinely historical one-scene plan in the same project.
  const third = await call('POST', `/api/projects/${f.project.id}/script/scenes`, { heading: '历史场次', duration: 8, action: '旧方案动作', episode_number: 3 })
  f.setPlan({ scenes: [{ scene_id: third.id, scene_duration: 8, shots: [shot(4), shot(4, '旧收束')] }] })
  const historicalPlan = await f.plan({ scene_ids: [third.id] })
  await f.invoke('commit', { signature: historicalPlan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: historicalPlan.plan_credential_id, mode: historicalPlan.mode, instructions: historicalPlan.instructions,
    scenes: draftScenes(historicalPlan) })
  await f.prepareReferences([third.id])
  for (const row of all<{ acceptance_id: string; payload: string }>('SELECT acceptance_id,payload FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)) {
    const payload = JSON.parse(row.payload) as { scene_ids: string[] }
    if (payload.scene_ids.includes(third.id)) run('DELETE FROM storyboard_plan_acceptances WHERE acceptance_id=?', row.acceptance_id)
  }
  run('DELETE FROM storyboard_plan_credentials WHERE id=?', historicalPlan.plan_credential_id)

  // The new two-scene saved plan loses its acceptance.
  run('DELETE FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)
  const beforeShots = all<{ id: string }>('SELECT id FROM shots WHERE project_id=?', f.project.id).length
  const partial = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' }, 409)
  assert.equal(partial.code, 'storyboard_production_acceptance_missing')
  const full = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' }, 409)
  assert.equal(full.code, 'storyboard_production_acceptance_missing')
  const historical = await f.invoke('canvas', { scene_ids: [third.id], mode: 'existing' })
  assert.equal(historical.plan_acceptance.status, 'legacy_unverified')
  assert.equal(all<{ id: string }>('SELECT id FROM shots WHERE project_id=?', f.project.id).length, beforeShots,
    'rejected transfers do not write shots')
})

test('separately saved scenes compose their own acceptances in one transfer', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'A收束')] }] })
  const aPlan = await f.plan({ scene_ids: [f.scene.id] })
  const aSaved = await f.invoke('commit', { signature: aPlan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: aPlan.plan_credential_id, mode: aPlan.mode, instructions: aPlan.instructions, scenes: draftScenes(aPlan) })
  f.setPlan({ scenes: [{ scene_id: f.other.id, scene_duration: 8, shots: [shot(4), shot(4, 'B收束')] }] })
  const bPlan = await f.plan({ scene_ids: [f.other.id] })
  await f.invoke('commit', { signature: bPlan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: bPlan.plan_credential_id, mode: bPlan.mode, instructions: bPlan.instructions, scenes: draftScenes(bPlan) })
  await f.prepareReferences([f.scene.id, f.other.id])
  const both = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' })
  assert.equal(both.plan_acceptance.status, 'verified')
  assert.deepEqual([...both.plan_acceptance.scene_ids].sort(), [f.scene.id, f.other.id].sort())
  assert.equal(both.plan_acceptance.shot_ids.length, 4)
  assert.equal(both.plan_acceptance.credential_id, null, 'two saved plans are not presented as one credential')
  assert.equal(both.plan_acceptance.review_status, 'not_reviewed')
  assert.equal(both.plan_acceptance.scene_judgments?.length, 2)

  const aShots = aSaved.shots.map((item: { id: string }) => item.id)
  run('UPDATE shots SET deleted_at=? WHERE id=?', new Date().toISOString(), aShots[1]!)
  const lost = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' }, 409)
  assert.equal(lost.code, 'storyboard_production_shots_lost')
  run('UPDATE shots SET deleted_at=NULL WHERE id=?', aShots[1]!)

  for (const [first, second] of [[5, 4], [3, 5]] as const) {
    run('UPDATE shots SET duration=? WHERE id=?', first, aShots[0]!)
    run('UPDATE shots SET duration=? WHERE id=?', second, aShots[1]!)
    const changed = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' }, 422)
    assert.equal(changed.code, 'storyboard_production_shot_duration_changed')
    run('UPDATE shots SET duration=4 WHERE id IN (?,?)', aShots[0], aShots[1])
  }

  // Re-saving only A creates a new acceptance; the composed transfer still works.
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8,
    shots: [{ ...shot(4), shot_id: aShots[0] }, { ...shot(4, 'A收束'), shot_id: aShots[1] }] }] })
  const aAgain = await f.plan({ scene_ids: [f.scene.id] })
  await f.invoke('commit', { signature: aAgain.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: aAgain.plan_credential_id, mode: aAgain.mode, instructions: aAgain.instructions, scenes: draftScenes(aAgain) })
  const recomposed = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' })
  assert.equal(recomposed.plan_acceptance.status, 'verified')

  // Losing B's acceptance rejects the combined transfer, but A alone still works.
  for (const row of all<{ acceptance_id: string; payload: string }>('SELECT acceptance_id,payload FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)) {
    const payload = JSON.parse(row.payload) as { scene_ids: string[] }
    if (payload.scene_ids.includes(f.other.id)) run('DELETE FROM storyboard_plan_acceptances WHERE acceptance_id=?', row.acceptance_id)
  }
  const missing = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' }, 409)
  assert.equal(missing.code, 'storyboard_production_acceptance_missing')
  const onlyA = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(onlyA.plan_acceptance.status, 'verified')
  const onlyB = await f.invoke('canvas', { scene_ids: [f.other.id], mode: 'existing' }, 409)
  assert.equal(onlyB.code, 'storyboard_production_acceptance_missing')
})

test('a new saved scene and a historical scene are reported as mixed, not fully verified', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'A收束')] }] })
  const aPlan = await f.plan({ scene_ids: [f.scene.id] })
  await f.invoke('commit', { signature: aPlan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: aPlan.plan_credential_id, mode: aPlan.mode, instructions: aPlan.instructions, scenes: draftScenes(aPlan) })
  f.setPlan({ scenes: [{ scene_id: f.other.id, scene_duration: 8, shots: [shot(4), shot(4, 'B收束')] }] })
  const bPlan = await f.plan({ scene_ids: [f.other.id] })
  await f.invoke('commit', { signature: bPlan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: bPlan.plan_credential_id, mode: bPlan.mode, instructions: bPlan.instructions, scenes: draftScenes(bPlan) })
  await f.prepareReferences([f.scene.id, f.other.id])
  for (const row of all<{ acceptance_id: string; payload: string }>('SELECT acceptance_id,payload FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)) {
    const payload = JSON.parse(row.payload) as { scene_ids: string[] }
    if (payload.scene_ids.includes(f.other.id)) run('DELETE FROM storyboard_plan_acceptances WHERE acceptance_id=?', row.acceptance_id)
  }
  run('DELETE FROM storyboard_plan_credentials WHERE id=?', bPlan.plan_credential_id)
  const mixed = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' })
  assert.equal(mixed.plan_acceptance.status, 'legacy_unverified')
  assert.deepEqual(mixed.plan_acceptance.verified_scene_ids, [f.scene.id])
  assert.deepEqual(mixed.plan_acceptance.legacy_scene_ids, [f.other.id])
  assert.match(mixed.plan_acceptance.reason, /部分场次已按原目标复验/)
  assert.equal(mixed.plan_acceptance.review_status, null, 'mixed state is not a single review status')
  assert.equal((await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })).plan_acceptance.status, 'verified')
  assert.equal((await f.invoke('canvas', { scene_ids: [f.other.id], mode: 'existing' })).plan_acceptance.status, 'legacy_unverified')
})

test('an unselected independent scene duration change does not block the selected scene', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=20 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=20 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 20, shots: [shot(10), shot(10, 'A收束')] },
    { scene_id: f.other.id, scene_duration: 20, shots: [shot(10), shot(10, 'B收束')] },
  ] })
  const planned = await f.plan({ scene_ids: [f.scene.id, f.other.id] })
  await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  await f.prepareReferences([f.scene.id, f.other.id])
  const changed = await app.inject({ method: 'PATCH', url: `/api/script-scenes/${f.other.id}`, payload: { duration: 21 } })
  assert.equal(changed.statusCode, 200, changed.body)
  const onlyA = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(onlyA.plan_acceptance.status, 'verified')
  const onlyB = await f.invoke('canvas', { scene_ids: [f.other.id], mode: 'existing' }, 409)
  assert.equal(onlyB.code, 'storyboard_production_target_changed')
  const both = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' }, 409)
  assert.equal(both.code, 'storyboard_production_target_changed')
})

test('a shared total target still validates unselected scenes on partial transfer', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=30 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=20 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 25, shots: [shot(12), shot(13, 'A收束')] },
    { scene_id: f.other.id, scene_duration: 15, shots: [shot(8), shot(7, 'B收束')] },
  ] })
  const planned = await f.plan({ scene_ids: [f.scene.id, f.other.id], target_duration: 40 })
  await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  await f.prepareReferences([f.scene.id, f.other.id])
  const changed = await app.inject({ method: 'PATCH', url: `/api/script-scenes/${f.other.id}`, payload: { duration: 16 } })
  assert.equal(changed.statusCode, 200, changed.body)
  const onlyA = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' }, 409)
  assert.equal(onlyA.code, 'storyboard_production_target_changed')
  const both = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' }, 409)
  assert.equal(both.code, 'storyboard_production_target_changed')
})

test('overlapping saved acceptances use the latest generation for each scene', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'A收束')] },
    { scene_id: f.other.id, scene_duration: 8, shots: [shot(4), shot(4, 'B收束')] },
  ] })
  const shared = await f.plan({ scene_ids: [f.scene.id, f.other.id] })
  const sharedSaved = await f.invoke('commit', { signature: shared.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: shared.plan_credential_id, mode: shared.mode, instructions: shared.instructions, scenes: draftScenes(shared) })
  const bShots = all<{ id: string }>('SELECT id FROM shots WHERE project_id=? AND source_scene_id=? ORDER BY position', f.project.id, f.other.id)
  f.setPlan({ scenes: [{ scene_id: f.other.id, scene_duration: 8,
    shots: [{ ...shot(4), shot_id: bShots[0]!.id }, { ...shot(4, 'B收束'), shot_id: bShots[1]!.id }] }] })
  const bOnly = await f.plan({ scene_ids: [f.other.id] })
  const bRequest = crypto.randomUUID()
  await f.invoke('commit', { signature: bOnly.signature, request_id: bRequest, save_only: true,
    review_id: bOnly.plan_credential_id, mode: bOnly.mode, instructions: bOnly.instructions, scenes: draftScenes(bOnly) })
  await f.prepareReferences([f.scene.id, f.other.id])
  const composed = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' })
  assert.equal(composed.plan_acceptance.status, 'verified')
  assert.equal(composed.plan_acceptance.review_status, 'not_reviewed')
  assert.equal(composed.plan_acceptance.scene_judgments.length, 2)
  const bAcceptance = all<{ acceptance_id: string }>('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=? AND payload LIKE ?',
    f.project.id, `%${bRequest}%`)
  assert.ok(bAcceptance.length)
  assert.equal(composed.plan_acceptance.scene_judgments.find((item: { scene_id: string }) => item.scene_id === f.other.id)?.acceptance_id, bAcceptance[0]!.acceptance_id)
  assert.equal(sharedSaved.created_shots, 4)
})

test('a new service instance composes separately saved scenes after restart', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'A收束')] }] })
  const aPlan = await f.plan({ scene_ids: [f.scene.id] })
  await f.invoke('commit', { signature: aPlan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: aPlan.plan_credential_id, mode: aPlan.mode, instructions: aPlan.instructions, scenes: draftScenes(aPlan) })
  f.setPlan({ scenes: [{ scene_id: f.other.id, scene_duration: 8, shots: [shot(4), shot(4, 'B收束')] }] })
  const bPlan = await f.plan({ scene_ids: [f.other.id] })
  await f.invoke('commit', { signature: bPlan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: bPlan.plan_credential_id, mode: bPlan.mode, instructions: bPlan.instructions, scenes: draftScenes(bPlan) })
  await f.prepareReferences([f.scene.id, f.other.id])
  const restarted = Fastify(); t.after(() => restarted.close())
  registerStoryboardPlanningRoutes(restarted, f.context)
  const handoff = await restarted.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/storyboard/canvas`,
    payload: { scene_ids: [f.scene.id, f.other.id], mode: 'existing' } })
  assert.equal(handoff.statusCode, 200, handoff.body)
  assert.equal(handoff.json().plan_acceptance.status, 'verified')
  assert.equal(handoff.json().plan_acceptance.scene_judgments.length, 2)
})

test('update and redesign schemes in one selection are rejected as different designs', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'A收束')] }] })
  const aPlan = await f.plan({ scene_ids: [f.scene.id] })
  await f.invoke('commit', { signature: aPlan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: aPlan.plan_credential_id, mode: aPlan.mode, instructions: aPlan.instructions, scenes: draftScenes(aPlan) })
  f.setPlan({ scenes: [{ scene_id: f.other.id, scene_duration: 8, shots: [shot(4), shot(4, 'B收束')] }] })
  const bPlan = await f.plan({ scene_ids: [f.other.id], mode: 'redesign' })
  const bRequest = crypto.randomUUID()
  await f.invoke('commit', { signature: bPlan.signature, request_id: bRequest, save_only: true,
    review_id: bPlan.plan_credential_id, mode: 'redesign', instructions: bPlan.instructions, scenes: draftScenes(bPlan) })
  await f.prepareReferences([f.scene.id])
  const mixed = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' }, 422)
  assert.match(mixed.message, /属于不同方案|分批/)
  assert.ok(bRequest)
})

test('reopening a needs_work draft restores the reviewed candidate and issues, and only expires on model change', async t => {
  seedTextModel()
  t.after(() => {
    run("DELETE FROM models WHERE id='mock-text'")
    run("DELETE FROM providers WHERE id='provider-model'")
  })
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '收束')] }] })
  const planned = await f.plan()
  const issue = { code: 'action_mismatch', scene_id: f.scene.id, shot_index: 1, related_scene_id: f.scene.id, related_shot_index: 0,
    severity: 'error', message: '后一镜不能再次走到门口', evidence: '走到门口', repair: '后一镜从已经停住的状态开始',
    evidence_refs: [{ scene_id: f.scene.id, shot_index: 0, field: 'end_state', quote: '走到门口' },
      { scene_id: f.scene.id, shot_index: 1, field: 'start_state', quote: '在通道左侧' }],
    repair_scope: [{ scene_id: f.scene.id, shot_index: 0, operation: 'replace', fields: ['end_state'] },
      { scene_id: f.scene.id, shot_index: 1, operation: 'replace', fields: ['start_state'] }] }
  f.setReview({ issues: [issue] })
  const reviewed = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, plan_credential_id: planned.plan_credential_id, scenes: draftScenes(planned) })
  assert.equal(reviewed.status, 'needs_work')
  const ctx = await f.invoke('context', { scene_ids: [f.scene.id] })
  const input = { signature: ctx.signature, scene_ids: [f.scene.id], document_ids: [], model_id: 'mock-text', skill_ids: [],
    mode: 'update', duration_mode: 'preserve', instructions: '' }
  const callsBefore = f.calls.length
  const reopened = await f.invoke('preview', input)
  assert.ok(reopened.preview, 'a reviewed draft must remain recoverable')
  assert.equal(reopened.preview.directing_review.status, 'needs_work')
  assert.equal(reopened.preview.directing_review.issues.length, 1)
  assert.equal(reopened.preview.directing_review.review_id, reviewed.review_id)
  assert.equal(f.calls.length, callsBefore, 'reopening does not dispatch a model request')

  run("UPDATE models SET settings=? WHERE id='mock-text'", JSON.stringify({ temperature: 0.8 }))
  const expired = await f.invoke('preview', input)
  assert.ok(expired.preview, 'an expired credential still restores the editable draft')
  assert.equal(expired.preview.directing_review.status, 'edited')
  assert.equal(expired.preview.directing_review.review_id, undefined)
  assert.equal(expired.preview.directing_review.independent_review, 'invalidated')
  assert.equal(expired.preview.directing_review.error.code, 'storyboard_credential_expired')
  assert.equal(expired.preview.directing_review.issues.length, 1, 'old review issues remain visible as reference')
  assert.ok(expired.preview.plan_credential_id)
  assert.equal(f.calls.length, callsBefore, 'expired preview recovery does not auto-replan')
})

test('an unreviewed draft whose model configuration changed still reopens for editing and explicit review', async t => {
  seedTextModel()
  t.after(() => {
    run("DELETE FROM models WHERE id='mock-text'")
    run("DELETE FROM providers WHERE id='provider-model'")
  })
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '收束')] }] })
  await f.plan()
  const ctx = await f.invoke('context', { scene_ids: [f.scene.id] })
  const input = { signature: ctx.signature, scene_ids: [f.scene.id], document_ids: [], model_id: 'mock-text', skill_ids: [],
    mode: 'update', duration_mode: 'preserve', instructions: '' }
  const callsBefore = f.calls.length
  run("UPDATE models SET settings=? WHERE id='mock-text'", JSON.stringify({ temperature: 0.6 }))
  const preview = await f.invoke('preview', input)
  assert.ok(preview.preview)
  assert.equal(preview.preview.directing_review.status, 'edited')
  assert.equal(preview.preview.directing_review.review_id, undefined)
  assert.equal(preview.preview.directing_review.error.code, 'storyboard_credential_expired')
  assert.ok(preview.preview.plan_credential_id)
  assert.equal(f.calls.length, callsBefore)
})

test('a newer un-reviewed scene save cannot inherit an older passed acceptance', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'A收束')] },
    { scene_id: f.other.id, scene_duration: 8, shots: [shot(4), shot(4, 'B收束')] },
  ] })
  const shared = await f.plan({ scene_ids: [f.scene.id, f.other.id] })
  f.setReview({ issues: [] })
  const sharedReview = await f.invoke('review', { signature: shared.signature, model_id: 'mock-text', mode: shared.mode,
    instructions: shared.instructions, duration_mode: 'preserve', plan_credential_id: shared.plan_credential_id, scenes: draftScenes(shared) })
  assert.equal(sharedReview.status, 'passed')
  await f.invoke('commit', { signature: shared.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: sharedReview.review_id, mode: shared.mode, instructions: shared.instructions, scenes: draftScenes(shared) })
  const aShots = all<{ id: string }>('SELECT id FROM shots WHERE project_id=? AND source_scene_id=? ORDER BY position', f.project.id, f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8,
    shots: [{ ...shot(4), shot_id: aShots[0]!.id, prompt: 'A2 未评审手改内容' }, { ...shot(4, 'A收束'), shot_id: aShots[1]!.id }] }] })
  const a2 = await f.plan({ scene_ids: [f.scene.id] })
  const a2Request = crypto.randomUUID()
  await f.invoke('commit', { signature: a2.signature, request_id: a2Request, save_only: true,
    review_id: a2.plan_credential_id, mode: a2.mode, instructions: a2.instructions, scenes: draftScenes(a2) })
  const a2Acceptance = all<{ acceptance_id: string; payload: string }>('SELECT acceptance_id,payload FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)
    .find(row => JSON.parse(row.payload).saved_request_id === a2Request)
  assert.ok(a2Acceptance)
  run('DELETE FROM storyboard_plan_acceptances WHERE acceptance_id=?', a2Acceptance.acceptance_id)
  for (const sceneIds of [[f.scene.id], [f.scene.id, f.other.id]]) {
    const missing = await f.invoke('canvas', { scene_ids: sceneIds, mode: 'existing' }, 409)
    assert.equal(missing.code, 'storyboard_production_acceptance_missing')
  }

  // Re-saving A2 creates a new generation and unblocks; A must show its own
  // un-reviewed status rather than inheriting the older passed review.
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8,
    shots: [{ ...shot(4), shot_id: aShots[0]!.id, prompt: 'A2 重新保存内容' }, { ...shot(4, 'A收束'), shot_id: aShots[1]!.id }] }] })
  const a2Again = await f.plan({ scene_ids: [f.scene.id] })
  await f.invoke('commit', { signature: a2Again.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: a2Again.plan_credential_id, mode: a2Again.mode, instructions: a2Again.instructions, scenes: draftScenes(a2Again) })
  await f.prepareReferences([f.scene.id, f.other.id])
  const onlyA = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(onlyA.plan_acceptance.status, 'verified')
  assert.equal(onlyA.plan_acceptance.review_status, 'not_reviewed')
  assert.equal(onlyA.plan_acceptance.scene_judgments.length, 1)
  const onlyB = await f.invoke('canvas', { scene_ids: [f.other.id], mode: 'existing' })
  assert.equal(onlyB.plan_acceptance.status, 'verified')
  assert.equal(onlyB.plan_acceptance.review_status, 'passed')
  assert.equal(onlyB.plan_acceptance.scene_judgments.length, 1, 'only B is part of this handoff')
  assert.deepEqual(onlyB.plan_acceptance.verified_scene_ids, [f.other.id])
  assert.equal(onlyB.shots.length, 2)
  assert.deepEqual([...onlyB.plan_acceptance.scene_ids].sort(), [f.scene.id, f.other.id].sort(),
    'the full target still covers A even though only B is handed off')
  const both = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' })
  assert.equal(both.plan_acceptance.status, 'verified')
  assert.equal(both.plan_acceptance.review_status, null, 'mixed passed/not_reviewed is not a single pass')
  assert.equal(both.plan_acceptance.scene_judgments.find((item: { scene_id: string }) => item.scene_id === f.scene.id)?.review_status, 'not_reviewed')
  assert.equal(both.plan_acceptance.scene_judgments.find((item: { scene_id: string }) => item.scene_id === f.other.id)?.review_status, 'passed')
})

test('a legacy evidence preview survives model changes with its old issues marked expired', async t => {
  seedTextModel()
  t.after(() => {
    run("DELETE FROM models WHERE id='mock-text'")
    run("DELETE FROM providers WHERE id='provider-model'")
  })
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '收束')] }] })
  const planned = await f.plan()
  const issue = { code: 'action_mismatch', scene_id: f.scene.id, shot_index: 0, related_scene_id: null, related_shot_index: null,
    severity: 'error', message: '旧复核问题', evidence: '走到门口', repair: '调整动作' }
  const evidence = retainCandidateReview({ projectId: f.project.id, family: 'storyboard', candidate: draftScenes(planned),
    source: planned.signature, modelId: 'mock-text', status: 'passed',
    report: { report: { issues: [issue] }, repair_history: { attempted: [] } } })
  const rows = all<{ payload: string }>("SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace='storyboard-planning-preview'", f.project.id)
  assert.equal(rows.length, 1)
  const stored = JSON.parse(rows[0]!.payload)
  stored.directing_review = { status: 'passed', review_id: evidence.review_id, repaired: false, issues: [],
    content_signature: planned.directing_review.content_signature }
  run("UPDATE script_step_checkpoints SET payload=? WHERE project_id=? AND namespace='storyboard-planning-preview'", JSON.stringify(stored), f.project.id)
  const ctx = await f.invoke('context', { scene_ids: [f.scene.id] })
  const input = { signature: ctx.signature, scene_ids: [f.scene.id], document_ids: [], model_id: 'mock-text', skill_ids: [],
    mode: 'update', duration_mode: 'preserve', instructions: '' }
  const callsBefore = f.calls.length
  run("UPDATE models SET settings=? WHERE id='mock-text'", JSON.stringify({ temperature: 0.5 }))
  const preview = await f.invoke('preview', input)
  assert.ok(preview.preview)
  assert.equal(preview.preview.directing_review.status, 'edited')
  assert.equal(preview.preview.directing_review.review_id, undefined)
  assert.equal(preview.preview.directing_review.error.code, 'storyboard_credential_expired')
  assert.equal(preview.preview.directing_review.issues.length, 1)
  assert.equal(preview.preview.directing_review.issues[0].message, '旧复核问题')
  assert.equal(f.calls.length, callsBefore, 'legacy preview recovery dispatches no model request')
})

test('a null-design update save remains attributable to the redesign design and is the latest version', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'A收束')] }] })
  const redesignPlan = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  f.setReview({ issues: [] })
  const review = await f.invoke('review', { signature: redesignPlan.signature, model_id: 'mock-text', mode: 'redesign',
    instructions: redesignPlan.instructions, duration_mode: 'preserve', plan_credential_id: redesignPlan.plan_credential_id, scenes: draftScenes(redesignPlan) })
  assert.equal(review.status, 'passed')
  const redesignRequest = crypto.randomUUID()
  const redesignSaved = await f.invoke('commit', { signature: redesignPlan.signature, request_id: redesignRequest, save_only: true,
    review_id: review.review_id, mode: 'redesign', instructions: redesignPlan.instructions, scenes: draftScenes(redesignPlan) })
  const designId = redesignSaved.design_id
  assert.ok(designId)
  const redesignAcceptance = all<{ acceptance_id: string; payload: string }>('SELECT acceptance_id,payload FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)
    .find(row => JSON.parse(row.payload).saved_request_id === redesignRequest)!
  assert.equal(JSON.parse(redesignAcceptance.payload).design_id, designId)
  assert.equal(JSON.parse(redesignAcceptance.payload).credential_status, 'passed')

  const shots = all<{ id: string }>('SELECT id FROM shots WHERE project_id=? AND design_id=? ORDER BY position', f.project.id, designId)
  assert.equal(shots.length, 2)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [
    { ...shot(4), shot_id: shots[0]!.id, prompt: 'update 后的第一镜' }, { ...shot(4, 'A收束'), shot_id: shots[1]!.id },
  ] }] })
  const updatePlan = await f.plan({ scene_ids: [f.scene.id] })
  const updateRequest = crypto.randomUUID()
  await f.invoke('commit', { signature: updatePlan.signature, request_id: updateRequest, save_only: true,
    review_id: updatePlan.plan_credential_id, mode: 'update', instructions: updatePlan.instructions, scenes: draftScenes(updatePlan) })
  const updateAcceptance = all<{ acceptance_id: string; payload: string }>('SELECT acceptance_id,payload FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)
    .find(row => JSON.parse(row.payload).saved_request_id === updateRequest)!
  assert.equal(JSON.parse(updateAcceptance.payload).design_id, null)
  assert.equal(JSON.parse(updateAcceptance.payload).credential_status, 'not_reviewed')
  assert.deepEqual([...JSON.parse(updateAcceptance.payload).shot_ids].sort(), shots.map(row => row.id).sort())
  await f.prepareReferences([f.scene.id])

  for (const payload of [{ scene_ids: [f.scene.id], mode: 'existing' },
    { scene_ids: [f.scene.id], design_id: designId, mode: 'existing' }]) {
    const handoff = await f.invoke('canvas', payload)
    assert.equal(handoff.plan_acceptance.status, 'verified')
    assert.equal(handoff.plan_acceptance.review_status, 'not_reviewed')
    assert.equal(handoff.plan_acceptance.scene_judgments[0].acceptance_id, updateAcceptance.acceptance_id,
      'the newest null-design update remains attributable to the redesign design')
    assert.equal(handoff.plan_acceptance.scene_judgments[0].review_status, 'not_reviewed')
  }

  // Losing the newest acceptance must not fall back to the older passed one.
  run('DELETE FROM storyboard_plan_acceptances WHERE acceptance_id=?', updateAcceptance.acceptance_id)
  const missing = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' }, 409)
  assert.equal(missing.code, 'storyboard_production_acceptance_missing')
  const missingWithDesign = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing' }, 409)
  assert.equal(missingWithDesign.code, 'storyboard_production_acceptance_missing')
})

test('a redesign design can be updated to 3+5 and the new split blocks an unsaved 4+4 edit', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'A收束')] }] })
  const redesignPlan = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  f.setReview({ issues: [] })
  const review = await f.invoke('review', { signature: redesignPlan.signature, model_id: 'mock-text', mode: 'redesign',
    instructions: redesignPlan.instructions, duration_mode: 'preserve', plan_credential_id: redesignPlan.plan_credential_id, scenes: draftScenes(redesignPlan) })
  const redesignSaved = await f.invoke('commit', { signature: redesignPlan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: review.review_id, mode: 'redesign', instructions: redesignPlan.instructions, scenes: draftScenes(redesignPlan) })
  const designId = redesignSaved.design_id
  const shots = all<{ id: string }>('SELECT id FROM shots WHERE project_id=? AND design_id=? ORDER BY position', f.project.id, designId)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [
    { ...shot(3), shot_id: shots[0]!.id }, { ...shot(5, 'A收束'), shot_id: shots[1]!.id },
  ] }] })
  const updatePlan = await f.plan({ scene_ids: [f.scene.id] })
  const updateRequest = crypto.randomUUID()
  await f.invoke('commit', { signature: updatePlan.signature, request_id: updateRequest, save_only: true,
    review_id: updatePlan.plan_credential_id, mode: 'update', instructions: updatePlan.instructions, scenes: draftScenes(updatePlan) })
  assert.deepEqual(all<{ duration: number }>('SELECT duration FROM shots WHERE project_id=? AND design_id=? ORDER BY position', f.project.id, designId)
    .map(row => row.duration), [3, 5])
  await f.prepareReferences([f.scene.id])
  const handoff = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' })
  assert.equal(handoff.plan_acceptance.status, 'verified')
  assert.deepEqual(handoff.shots.map((item: { duration: number }) => item.duration), [3, 5])
  run('UPDATE shots SET duration=4 WHERE id IN (?,?)', shots[0]!.id, shots[1]!.id)
  const blocked = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing' }, 422)
  assert.equal(blocked.code, 'storyboard_production_shot_duration_changed')
  run('UPDATE shots SET duration=? WHERE id=?', 3, shots[0]!.id)
  run('UPDATE shots SET duration=? WHERE id=?', 5, shots[1]!.id)
  const restored = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing' })
  assert.equal(restored.plan_acceptance.status, 'verified')
  assert.deepEqual(restored.shots.map((item: { duration: number }) => item.duration), [3, 5])
})

test('multiple designs on one scene stay isolated and conflicting evidence is explicit', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'D收束')] }] })
  const dPlan = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  f.setReview({ issues: [] })
  const dReview = await f.invoke('review', { signature: dPlan.signature, model_id: 'mock-text', mode: 'redesign',
    instructions: dPlan.instructions, duration_mode: 'preserve', plan_credential_id: dPlan.plan_credential_id, scenes: draftScenes(dPlan) })
  const dRequest = crypto.randomUUID()
  const dSaved = await f.invoke('commit', { signature: dPlan.signature, request_id: dRequest, save_only: true,
    review_id: dReview.review_id, mode: 'redesign', instructions: dPlan.instructions, scenes: draftScenes(dPlan) })
  const designD = dSaved.design_id
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'E收束')] }] })
  const ePlan = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  const eRequest = crypto.randomUUID()
  const eSaved = await f.invoke('commit', { signature: ePlan.signature, request_id: eRequest, save_only: true,
    review_id: ePlan.plan_credential_id, mode: 'redesign', instructions: ePlan.instructions, scenes: draftScenes(ePlan) })
  const designE = eSaved.design_id
  const eShots = all<{ id: string }>('SELECT id FROM shots WHERE project_id=? AND design_id=? ORDER BY position', f.project.id, designE)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [
    { ...shot(3), shot_id: eShots[0]!.id }, { ...shot(5, 'E收束'), shot_id: eShots[1]!.id },
  ] }] })
  const eUpdate = await f.plan({ scene_ids: [f.scene.id] })
  await f.invoke('commit', { signature: eUpdate.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: eUpdate.plan_credential_id, mode: 'update', instructions: eUpdate.instructions, scenes: draftScenes(eUpdate) })

  const sceneDurations = Object.fromEntries(all<{ id: string; duration: number }>('SELECT id,duration FROM script_scenes WHERE project_id=?', f.project.id).map(scene => [scene.id, scene.duration]))
  const shotsFor = (designId: string) => all<{ id: string; source_scene_id: string; duration: number; prompt: string; image_prompt: string; video_prompt: string }>(
    'SELECT id,source_scene_id,duration,prompt,image_prompt,video_prompt FROM shots WHERE project_id=? AND design_id=? ORDER BY position', f.project.id, designId)
  const dJudgment = composeStoryboardProduction({ projectId: f.project.id, sceneIds: [f.scene.id], designId: designD,
    shots: shotsFor(designD), sceneDurations })
  assert.equal(dJudgment.status, 'verified')
  assert.equal(dJudgment.scene_judgments[0].review_status, 'passed')
  assert.equal(dJudgment.scene_judgments[0].acceptance_id, all<{ acceptance_id: string }>('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=? AND payload LIKE ?', f.project.id, `%${dRequest}%`)[0]!.acceptance_id)
  const eJudgment = composeStoryboardProduction({ projectId: f.project.id, sceneIds: [f.scene.id], designId: designE,
    shots: shotsFor(designE), sceneDurations })
  assert.equal(eJudgment.status, 'verified')
  assert.equal(eJudgment.scene_judgments[0].review_status, 'not_reviewed')
  assert.notEqual(eJudgment.scene_judgments[0].acceptance_id, dJudgment.scene_judgments[0].acceptance_id)

  const dAcceptance = all<{ payload: string }>('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=? AND payload LIKE ?', f.project.id, `%${dRequest}%`)[0]!
  const corrupt = JSON.parse(dAcceptance.payload)
  corrupt.acceptance_id = 'corrupt-acceptance'
  corrupt.shot_ids = eShots.map(shot => shot.id)
  corrupt.shot_scenes = Object.fromEntries(eShots.map(shot => [shot.id, f.scene.id]))
  corrupt.shot_durations = Object.fromEntries(eShots.map((shot, index) => [shot.id, index === 0 ? 3 : 5]))
  run('INSERT INTO storyboard_plan_acceptances (acceptance_id, project_id, acceptance_key, design_id, payload, created_at) VALUES (?,?,?,?,?,?)',
    'corrupt-acceptance', f.project.id, 'corrupt-key', designD, JSON.stringify(corrupt), new Date().toISOString())
  run('INSERT INTO storyboard_plan_acceptance_scenes (acceptance_id, project_id, scene_id) VALUES (?,?,?)', 'corrupt-acceptance', f.project.id, f.scene.id)
  assert.throws(() => composeStoryboardProduction({ projectId: f.project.id, sceneIds: [f.scene.id], designId: designD,
    shots: shotsFor(designD), sceneDurations }), (error: unknown) => (error as { code?: string }).code === 'storyboard_production_acceptance_ambiguous')
})

test('a cross-design update binds acceptance per scene and survives restart without blocking other scenes', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.other.id)
  const saveRedesign = async (sceneId: string, suffix: string) => {
    f.setPlan({ scenes: [{ scene_id: sceneId, scene_duration: 8, shots: [shot(4), shot(4, suffix)] }] })
    const plan = await f.plan({ scene_ids: [sceneId], mode: 'redesign' })
    const saved = await f.invoke('commit', { signature: plan.signature, request_id: crypto.randomUUID(), save_only: true,
      review_id: plan.plan_credential_id, mode: 'redesign', instructions: plan.instructions, scenes: draftScenes(plan) })
    return saved.design_id as string
  }
  const designA = await saveRedesign(f.scene.id, 'A收束')
  const designB = await saveRedesign(f.other.id, 'B收束')
  const aShots = all<{ id: string }>('SELECT id FROM shots WHERE project_id=? AND design_id=? ORDER BY position', f.project.id, designA)
  const bShots = all<{ id: string }>('SELECT id FROM shots WHERE project_id=? AND design_id=? ORDER BY position', f.project.id, designB)

  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 8, shots: [{ ...shot(4), shot_id: aShots[0]!.id, prompt: '甲更新' }, { ...shot(4, 'A收束'), shot_id: aShots[1]!.id }] },
    { scene_id: f.other.id, scene_duration: 8, shots: [{ ...shot(4), shot_id: bShots[0]!.id, prompt: '乙更新' }, { ...shot(4, 'B收束'), shot_id: bShots[1]!.id }] },
  ] })
  const updatePlan = await f.plan({ scene_ids: [f.scene.id, f.other.id] })
  const updateRequest = crypto.randomUUID()
  await f.invoke('commit', { signature: updatePlan.signature, request_id: updateRequest, save_only: true,
    review_id: updatePlan.plan_credential_id, mode: updatePlan.mode, instructions: updatePlan.instructions, scenes: draftScenes(updatePlan) })
  const acceptance = all<{ payload: string }>('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=? AND payload LIKE ?', f.project.id, `%${updateRequest}%`)[0]!
  const payload = JSON.parse(acceptance.payload) as { design_id: string | null; shot_designs: Record<string, string>; acceptance_id: string }
  assert.equal(payload.design_id, null)
  assert.equal(payload.shot_designs[aShots[0]!.id], designA)
  assert.equal(payload.shot_designs[bShots[0]!.id], designB)

  await f.prepareReferences([f.scene.id]); await f.prepareReferences([f.other.id])
  for (const request of [
    { scene_ids: [f.scene.id], design_id: designA, mode: 'existing' },
    { scene_ids: [f.scene.id], mode: 'existing' },
    { scene_ids: [f.other.id], design_id: designB, mode: 'existing' },
    { scene_ids: [f.other.id], mode: 'existing' },
  ]) {
    const handoff = await f.invoke('canvas', request)
    assert.equal(handoff.plan_acceptance.status, 'verified', JSON.stringify(request))
    assert.equal(handoff.plan_acceptance.scene_judgments[0].acceptance_id, payload.acceptance_id)
    assert.equal(handoff.plan_acceptance.scene_judgments[0].review_status, 'not_reviewed')
  }

  const restarted = Fastify(); t.after(() => restarted.close())
  registerStoryboardPlanningRoutes(restarted, f.context)
  registerScriptCanvasRoutes(restarted, f.context)
  for (const [sceneId, designId] of [[f.scene.id, designA], [f.other.id, designB]]) {
    const response = await restarted.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/storyboard/canvas`,
      payload: { scene_ids: [sceneId], design_id: designId, mode: 'existing' } })
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(response.json().plan_acceptance.status, 'verified')
  }

  // Old rows written before per-shot design evidence are still attributed to
  // the scene's current design, instead of becoming a project-wide conflict.
  const legacyPayload = { ...payload, shot_designs: {}, shot_content_signatures: {} }
  run('UPDATE storyboard_plan_acceptances SET payload=? WHERE acceptance_id=?', JSON.stringify(legacyPayload), payload.acceptance_id)
  const legacyA = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designA, mode: 'existing' })
  const legacyB = await f.invoke('canvas', { scene_ids: [f.other.id], design_id: designB, mode: 'existing' })
  assert.equal(legacyA.plan_acceptance.status, 'verified')
  assert.equal(legacyB.plan_acceptance.status, 'verified')
})

test('a PATCH to review-relevant shot text marks only the changed scene unreviewed', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'A收束')] },
    { scene_id: f.other.id, scene_duration: 8, shots: [shot(4), shot(4, 'B收束')] },
  ] })
  const planned = await f.plan({ scene_ids: [f.scene.id, f.other.id] })
  f.setReview({ issues: [] })
  const review = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, duration_mode: 'preserve', plan_credential_id: planned.plan_credential_id, scenes: draftScenes(planned) })
  assert.equal(review.status, 'passed')
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: review.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  const aShotIds = saved.shots.filter((item: { source_scene_id: string }) => item.source_scene_id === f.scene.id).map((item: { id: string }) => item.id)
  const edited = await app.inject({ method: 'PATCH', url: `/api/shots/${aShotIds[0]}`, payload: {
    prompt: '手改后的描述', image_prompt: '手改后的图片提示词', video_prompt: '手改后的视频提示词' } })
  assert.equal(edited.statusCode, 200, edited.body)
  await f.prepareReferences([f.scene.id, f.other.id])
  const handoff = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing' })
  assert.equal(handoff.plan_acceptance.status, 'verified')
  assert.equal(handoff.plan_acceptance.review_status, null, 'mixed review state is not a blanket pass')
  const byScene = new Map(handoff.plan_acceptance.scene_judgments.map((judgment: { scene_id: string }) => [judgment.scene_id, judgment]))
  assert.equal((byScene.get(f.scene.id) as { review_status: string | null }).review_status, null)
  assert.deepEqual((byScene.get(f.scene.id) as { unreviewed_shot_ids: string[] }).unreviewed_shot_ids, [aShotIds[0]])
  assert.equal((byScene.get(f.other.id) as { review_status: string | null }).review_status, 'passed')
  assert.equal((byScene.get(f.other.id) as { unreviewed_shot_ids?: string[] }).unreviewed_shot_ids, undefined)
  const untouched = await f.invoke('canvas', { scene_ids: [f.other.id], mode: 'existing' })
  assert.equal(untouched.plan_acceptance.scene_judgments[0].review_status, 'passed')
})

test('redesigning only A leaves the independent B target transferable', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.other.id)
  const saveIndependent = async (sceneId: string, suffix: string) => {
    f.setPlan({ scenes: [{ scene_id: sceneId, scene_duration: 8, shots: [shot(4), shot(4, suffix)] }] })
    const plan = await f.plan({ scene_ids: [sceneId], mode: 'redesign' })
    const saved = await f.invoke('commit', { signature: plan.signature, request_id: crypto.randomUUID(), save_only: true,
      review_id: plan.plan_credential_id, mode: 'redesign', instructions: plan.instructions, scenes: draftScenes(plan) })
    return { designId: saved.design_id as string, shotIds: saved.shots.map((item: { id: string }) => item.id) }
  }
  const a = await saveIndependent(f.scene.id, 'A收束')
  const b = await saveIndependent(f.other.id, 'B收束')
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '甲重设')] }] })
  const redesignA = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  await f.invoke('commit', { signature: redesignA.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: redesignA.plan_credential_id, mode: 'redesign', instructions: redesignA.instructions, scenes: draftScenes(redesignA) })
  await f.prepareReferences([f.other.id])
  const handoff = await f.invoke('canvas', { scene_ids: [f.other.id], design_id: b.designId, mode: 'existing' })
  assert.equal(handoff.plan_acceptance.status, 'verified')
  assert.equal(handoff.plan_acceptance.scene_judgments[0].review_status, 'not_reviewed')
  assert.deepEqual(handoff.shots.map((item: { id: string }) => item.id).sort(), b.shotIds.sort())
  assert.equal(a.designId === b.designId, false)
})

test('an ambiguous old acceptance blocks only its own scene and a fresh save recovers it', async t => {
  const f = await setup(); t.after(() => f.close())
  const third = await call('POST', `/api/projects/${f.project.id}/script/scenes`, { heading: '第三场次', duration: 8, action: '第三场动作', episode_number: 3 })
  for (const scene of [f.scene, f.other, third]) run('UPDATE script_scenes SET duration=8 WHERE id=?', scene.id)
  const save = async (sceneId: string, suffix: string) => {
    f.setPlan({ scenes: [{ scene_id: sceneId, scene_duration: 8, shots: [shot(4), shot(4, suffix)] }] })
    const plan = await f.plan({ scene_ids: [sceneId], mode: 'redesign' })
    const saved = await f.invoke('commit', { signature: plan.signature, request_id: crypto.randomUUID(), save_only: true,
      review_id: plan.plan_credential_id, mode: 'redesign', instructions: plan.instructions, scenes: draftScenes(plan) })
    return { designId: saved.design_id as string, shotIds: saved.shots.map((item: { id: string }) => item.id) }
  }
  const a = await save(f.scene.id, 'A收束')
  await save(f.other.id, 'B收束')
  const c = await save(third.id, 'C收束')
  const corrupt = {
    acceptance_id: 'ambiguous-a', project_id: f.project.id, scene_ids: [f.scene.id, f.other.id],
    shot_ids: [a.shotIds[0], a.shotIds[1]], shot_scenes: Object.fromEntries(a.shotIds.map(id => [id, f.scene.id])),
    shot_designs: { [a.shotIds[0]]: a.designId, [a.shotIds[1]]: c.designId }, design_id: null,
    mode: 'update', duration_mode: 'preserve', target_duration: null, source_signature: '', source_fingerprints: {},
    scene_durations: { [f.scene.id]: 8, [f.other.id]: 8 }, shot_durations: Object.fromEntries(a.shotIds.map(id => [id, 4])),
    credential_id: null, credential_status: 'not_reviewed', saved_request_id: '', save_only: true, created_at: new Date().toISOString(),
    original_target: { version: 1, scene_ids: [f.scene.id, f.other.id], scene_durations: { [f.scene.id]: 8, [f.other.id]: 8 },
      source_fingerprints: {}, old_shots: [], mode: 'update', duration_mode: 'preserve', target_duration: null, source_signature: '' },
  }
  run('INSERT INTO storyboard_plan_acceptances (acceptance_id, project_id, acceptance_key, design_id, payload, created_at) VALUES (?,?,?,?,?,?)',
    'ambiguous-a', f.project.id, 'ambiguous-a', null, JSON.stringify(corrupt), new Date(Date.now() + 60_000).toISOString())
  for (const sceneId of [f.scene.id, f.other.id]) run('INSERT INTO storyboard_plan_acceptance_scenes (acceptance_id, project_id, scene_id) VALUES (?,?,?)', 'ambiguous-a', f.project.id, sceneId)
  await f.prepareReferences([f.scene.id, third.id])
  const blocked = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: a.designId, mode: 'existing' }, 409)
  assert.equal(blocked.code, 'storyboard_production_acceptance_ambiguous')
  assert.match(blocked.message, new RegExp(f.scene.id))
  const unaffected = await f.invoke('canvas', { scene_ids: [third.id], design_id: c.designId, mode: 'existing' })
  assert.equal(unaffected.plan_acceptance.status, 'verified')
  assert.deepEqual(unaffected.shots.map((item: { id: string }) => item.id).sort(), c.shotIds.sort())

  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [
    { ...shot(4), shot_id: a.shotIds[0] }, { ...shot(4, 'A收束修复'), shot_id: a.shotIds[1] },
  ] }] })
  const repair = await f.plan({ scene_ids: [f.scene.id] })
  await f.invoke('commit', { signature: repair.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: repair.plan_credential_id, mode: 'update', instructions: repair.instructions, scenes: draftScenes(repair) })
  run('UPDATE storyboard_plan_acceptances SET created_at=? WHERE acceptance_id=?', '2000-01-01T00:00:00.000Z', 'ambiguous-a')
  await f.prepareReferences([f.scene.id])
  const recovered = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: a.designId, mode: 'existing' })
  assert.equal(recovered.plan_acceptance.status, 'verified')
  assert.notEqual(recovered.plan_acceptance.scene_judgments[0].acceptance_id, 'ambiguous-a')
})

test('canvas preflight leaves a pending design untouched until an idempotent confirmation', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '预检收束')] }] })
  const plan = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  const saved = await f.invoke('commit', { signature: plan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: plan.plan_credential_id, mode: 'redesign', instructions: plan.instructions, scenes: draftScenes(plan) })
  const designId = saved.design_id as string
  await f.prepareReferences([f.scene.id])
  const before = {
    canvases: all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length,
    nodes: all<{ id: string }>('SELECT id FROM canvas_nodes WHERE project_id=?', f.project.id).length,
    pending: one<{ canvas_pending: number }>('SELECT canvas_pending FROM storyboard_designs WHERE id=?', designId)!.canvas_pending,
  }
  assert.equal(before.pending, 1)
  const originalAudio = JSON.stringify({ version: 1, speech: [], sound_effects: [], music: '', silent: true })
  run('UPDATE shots SET audio_plan=? WHERE id=?', originalAudio, saved.shots[0].id)
  const preflight = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing', preflight: true })
  assert.equal(preflight.plan_acceptance.status, 'verified')
  assert.deepEqual({
    canvases: all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length,
    nodes: all<{ id: string }>('SELECT id FROM canvas_nodes WHERE project_id=?', f.project.id).length,
    pending: one<{ canvas_pending: number }>('SELECT canvas_pending FROM storyboard_designs WHERE id=?', designId)!.canvas_pending,
  }, before, 'preflight and cancellation create no canvas, node or pending change')

  const signature = preflight.handoff_signature as string
  assert.match(signature, /^[a-f0-9]{64}$/)
  const missingSignature = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing', preflight: false }, 409)
  assert.equal(missingSignature.code, 'storyboard_production_confirmation_required')
  run('UPDATE shots SET audio_plan=? WHERE id=?', JSON.stringify({ version: 1, speech: [], sound_effects: [], music: '', silent: false }), saved.shots[0].id)
  const changedVersion = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing', preflight: false, handoff_signature: signature }, 409)
  assert.equal(changedVersion.code, 'storyboard_production_handoff_changed')
  assert.deepEqual({
    canvases: all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length,
    pending: one<{ canvas_pending: number }>('SELECT canvas_pending FROM storyboard_designs WHERE id=?', designId)!.canvas_pending,
  }, { canvases: before.canvases, pending: 1 }, 'a changed version creates nothing')
  run('UPDATE shots SET audio_plan=? WHERE id=?', originalAudio, saved.shots[0].id)

  run('UPDATE shots SET deleted_at=? WHERE id=?', new Date().toISOString(), saved.shots[0].id)
  const stale = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing', preflight: false, handoff_signature: signature }, 409)
  assert.equal(stale.code, 'storyboard_production_shots_lost')
  run('UPDATE shots SET deleted_at=NULL WHERE id=?', saved.shots[0].id)

  const confirmed = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing', preflight: false, handoff_signature: signature })
  assert.equal(confirmed.plan_acceptance.status, 'verified')
  assert.ok(confirmed.target_canvas_id)
  assert.equal(one<{ canvas_pending: number }>('SELECT canvas_pending FROM storyboard_designs WHERE id=?', designId)!.canvas_pending, 0)
  assert.equal(all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length, before.canvases + 1)
  assert.equal(all<{ id: string }>('SELECT id FROM canvas_nodes WHERE project_id=?', f.project.id).length, before.nodes,
    'confirmation creates the empty canvas only; node writes remain a canvas concern')
  const again = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing', preflight: false, handoff_signature: signature })
  assert.equal(again.target_canvas_id, confirmed.target_canvas_id)
  assert.equal(all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length, before.canvases + 1,
    'a double confirmation or retry does not create a second canvas')
})

test('a shared total target still blocks a partial selection when a sibling shot is lost', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=20 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=20 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 20, shots: [shot(10), shot(10, 'A收束')] },
    { scene_id: f.other.id, scene_duration: 20, shots: [shot(10), shot(10, 'B收束')] },
  ] })
  const planned = await f.plan({ scene_ids: [f.scene.id, f.other.id], target_duration: 40 })
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  await f.prepareReferences([f.scene.id, f.other.id])
  const aShot = saved.shots.find((item: { source_scene_id: string }) => item.source_scene_id === f.scene.id)
  run('UPDATE shots SET deleted_at=? WHERE id=?', new Date().toISOString(), aShot.id)
  const partial = await f.invoke('canvas', { scene_ids: [f.other.id], mode: 'existing' }, 409)
  assert.equal(partial.code, 'storyboard_production_shots_lost')
  run('UPDATE shots SET deleted_at=NULL WHERE id=?', aShot.id)
  const restored = await f.invoke('canvas', { scene_ids: [f.other.id], mode: 'existing' })
  assert.equal(restored.plan_acceptance.status, 'verified')
})

test('a same-content resave after preflight changes the review version and requires a fresh confirmation', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'A收束')] }] })
  const redesign = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  f.setReview({ issues: [] })
  const review = await f.invoke('review', { signature: redesign.signature, model_id: 'mock-text', mode: 'redesign',
    instructions: redesign.instructions, duration_mode: 'preserve', plan_credential_id: redesign.plan_credential_id, scenes: draftScenes(redesign) })
  assert.equal(review.status, 'passed')
  const saved = await f.invoke('commit', { signature: redesign.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: review.review_id, mode: 'redesign', instructions: redesign.instructions, scenes: draftScenes(redesign) })
  const designId = saved.design_id as string
  const shotIds = saved.shots.map((item: { id: string }) => item.id)
  await f.prepareReferences([f.scene.id])
  const preflight = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing', preflight: true })
  assert.equal(preflight.plan_acceptance.review_status, 'passed')
  assert.match(preflight.handoff_signature, /^[a-f0-9]{64}$/)
  const before = {
    canvases: all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length,
    nodes: all<{ id: string }>('SELECT id FROM canvas_nodes WHERE project_id=?', f.project.id).length,
    pending: one<{ canvas_pending: number }>('SELECT canvas_pending FROM storyboard_designs WHERE id=?', designId)!.canvas_pending,
  }

  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [
    { ...shot(4), shot_id: shotIds[0] }, { ...shot(4, 'A收束'), shot_id: shotIds[1] },
  ] }] })
  const update = await f.plan({ scene_ids: [f.scene.id] })
  await f.invoke('commit', { signature: update.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: update.plan_credential_id, mode: 'update', instructions: update.instructions, scenes: draftScenes(update) })

  const stale = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing',
    preflight: false, handoff_signature: preflight.handoff_signature }, 409)
  assert.equal(stale.code, 'storyboard_production_handoff_changed')
  assert.deepEqual({
    canvases: all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length,
    nodes: all<{ id: string }>('SELECT id FROM canvas_nodes WHERE project_id=?', f.project.id).length,
    pending: one<{ canvas_pending: number }>('SELECT canvas_pending FROM storyboard_designs WHERE id=?', designId)!.canvas_pending,
  }, before, 'the stale confirmation creates no canvas, node or pending change')

  const fresh = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing', preflight: true })
  assert.equal(fresh.plan_acceptance.status, 'verified')
  assert.equal(fresh.plan_acceptance.scene_judgments[0].review_status, 'not_reviewed')
  assert.notEqual(fresh.plan_acceptance.scene_judgments[0].acceptance_id, preflight.plan_acceptance.scene_judgments[0].acceptance_id)
  const confirmed = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing',
    preflight: false, handoff_signature: fresh.handoff_signature })
  assert.equal(confirmed.plan_acceptance.scene_judgments[0].review_status, 'not_reviewed')
  assert.ok(confirmed.target_canvas_id)
})

test('a source change after preflight rejects confirmation before any canvas write', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '来源收束')] }] })
  const plan = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  const saved = await f.invoke('commit', { signature: plan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: plan.plan_credential_id, mode: 'redesign', instructions: plan.instructions, scenes: draftScenes(plan) })
  const designId = saved.design_id as string
  await f.prepareReferences([f.scene.id])
  const preflight = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing', preflight: true })
  const before = {
    canvases: all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length,
    nodes: all<{ id: string }>('SELECT id FROM canvas_nodes WHERE project_id=?', f.project.id).length,
    pending: one<{ canvas_pending: number }>('SELECT canvas_pending FROM storyboard_designs WHERE id=?', designId)!.canvas_pending,
  }
  const changed = await app.inject({ method: 'PATCH', url: `/api/script-scenes/${f.scene.id}`, payload: { action: '预检后改写来源动作' } })
  assert.equal(changed.statusCode, 200, changed.body)
  const rejected = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing',
    preflight: false, handoff_signature: preflight.handoff_signature }, 422)
  assert.equal(rejected.code, 'storyboard_production_source_changed')
  assert.deepEqual({
    canvases: all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length,
    nodes: all<{ id: string }>('SELECT id FROM canvas_nodes WHERE project_id=?', f.project.id).length,
    pending: one<{ canvas_pending: number }>('SELECT canvas_pending FROM storyboard_designs WHERE id=?', designId)!.canvas_pending,
  }, before)
})

test('a preflight signature still works after a service restart and remains idempotent', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '重启收束')] }] })
  const plan = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  const saved = await f.invoke('commit', { signature: plan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: plan.plan_credential_id, mode: 'redesign', instructions: plan.instructions, scenes: draftScenes(plan) })
  const designId = saved.design_id as string
  await f.prepareReferences([f.scene.id])
  const preflight = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing', preflight: true })
  const restarted = Fastify(); t.after(() => restarted.close())
  registerStoryboardPlanningRoutes(restarted, f.context)
  registerScriptCanvasRoutes(restarted, f.context)
  const confirm = async () => restarted.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/storyboard/canvas`,
    payload: { scene_ids: [f.scene.id], design_id: designId, mode: 'existing', preflight: false, handoff_signature: preflight.handoff_signature } })
  const first = await confirm()
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.json().plan_acceptance.status, 'verified')
  const before = all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length
  const retry = await confirm()
  assert.equal(retry.statusCode, 200, retry.body)
  assert.equal(retry.json().target_canvas_id, first.json().target_canvas_id)
  assert.equal(all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length, before)
})

test('a saved plan rejects an upstream manuscript version change that leaves the scene text unchanged', async t => {
  const f = await setup(); t.after(() => f.close())
  const { saveEffectiveManuscript } = await import('../src/modules/script/script-effective-manuscript.js')
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  const timestamp = new Date().toISOString(), filename = 'manuscript.txt'
  const first = '第一版完整有效稿：人物走向出口。'
  run('INSERT INTO script_source_documents (project_id,filename,content,updated_at,requires_normalization) VALUES (?,?,?,?,1)', f.project.id, filename, first, timestamp)
  saveEffectiveManuscript({ project_id: f.project.id, filename, content: first, updated_at: timestamp, requires_normalization: 1 } as any,
    { content: first, blocks: [] })
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '来源收束')] }] })
  const plan = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  const saved = await f.invoke('commit', { signature: plan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: plan.plan_credential_id, mode: 'redesign', instructions: plan.instructions, scenes: draftScenes(plan) })
  const designId = saved.design_id as string
  await f.prepareReferences([f.scene.id])

  const second = '第二版完整有效稿：人物仍在出口，但上游已经改写。', secondTime = new Date().toISOString()
  run('UPDATE script_source_documents SET content=?, updated_at=? WHERE project_id=?', second, secondTime, f.project.id)
  saveEffectiveManuscript({ project_id: f.project.id, filename, content: second, updated_at: secondTime, requires_normalization: 1 } as any,
    { content: second, blocks: [] })
  const before = {
    canvases: all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length,
    nodes: all<{ id: string }>('SELECT id FROM canvas_nodes WHERE project_id=?', f.project.id).length,
  }
  const handoff = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing' }, 422)
  assert.match(handoff.message, /参考设定|来源/)
  assert.deepEqual({
    canvases: all<{ id: string }>('SELECT id FROM project_canvases WHERE project_id=?', f.project.id).length,
    nodes: all<{ id: string }>('SELECT id FROM canvas_nodes WHERE project_id=?', f.project.id).length,
  }, before)
  assert.equal(one<{ canvas_pending: number }>('SELECT canvas_pending FROM storyboard_designs WHERE id=?', designId)!.canvas_pending, 1)
})

test('preflight and confirmation accept the same selected scene set in a different order', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'A收束')] },
    { scene_id: f.other.id, scene_duration: 8, shots: [shot(4), shot(4, 'B收束')] },
  ] })
  const plan = await f.plan({ scene_ids: [f.scene.id, f.other.id] })
  const saved = await f.invoke('commit', { signature: plan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: plan.plan_credential_id, mode: plan.mode, instructions: plan.instructions, scenes: draftScenes(plan) })
  const designId = saved.design_id as string
  await f.prepareReferences([f.scene.id, f.other.id])
  const preflight = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], design_id: designId, mode: 'existing', preflight: true })
  assert.deepEqual(preflight.plan_acceptance.scene_judgments.map((item: { scene_id: string }) => item.scene_id),
    [f.scene.id, f.other.id].sort())
  const confirmed = await f.invoke('canvas', { scene_ids: [f.other.id, f.scene.id], design_id: designId, mode: 'existing',
    preflight: false, handoff_signature: preflight.handoff_signature })
  assert.equal(confirmed.plan_acceptance.status, 'verified')
  assert.deepEqual(confirmed.plan_acceptance.scene_judgments.map((item: { scene_id: string }) => item.scene_id),
    [f.scene.id, f.other.id].sort())
  assert.deepEqual([...confirmed.plan_acceptance.shot_ids].sort(), [...preflight.plan_acceptance.shot_ids].sort())
})

test('selected-scene acceptance lookup ignores 199/200/201 newer unrelated saved histories', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.other.id)
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, 'A收束')] },
    { scene_id: f.other.id, scene_duration: 8, shots: [shot(4), shot(4, 'B收束')] },
  ] })
  const plan = await f.plan({ scene_ids: [f.scene.id, f.other.id] })
  await f.invoke('commit', { signature: plan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: plan.plan_credential_id, mode: plan.mode, instructions: plan.instructions, scenes: draftScenes(plan) })
  await f.prepareReferences([f.scene.id, f.other.id])
  let preflight: any
  for (let index = 0; index < 201; index++) {
    const createdAt = new Date(Date.now() + 60_000 + index).toISOString(), id = `noise-${index}`, scene = `unrelated-${index}`
    const noise = { acceptance_id: id, project_id: f.project.id, scene_ids: [scene], shot_ids: [], shot_scenes: {},
      design_id: null, mode: 'update', duration_mode: 'preserve', target_duration: null, source_signature: 'a'.repeat(64),
      source_fingerprints: {}, scene_durations: {}, shot_durations: {}, shot_designs: {}, shot_content_signatures: {},
      original_target: { version: 1, scene_ids: [scene], scene_durations: {}, source_fingerprints: {}, old_shots: [], mode: 'update',
        duration_mode: 'preserve', target_duration: null, source_signature: 'a'.repeat(64) },
      credential_id: null, credential_status: 'not_reviewed', saved_request_id: '', save_only: true, created_at: createdAt }
    run('INSERT INTO storyboard_plan_acceptances (acceptance_id, project_id, acceptance_key, design_id, payload, created_at) VALUES (?,?,?,?,?,?)',
      id, f.project.id, id, null, JSON.stringify(noise), createdAt)
    run('INSERT INTO storyboard_plan_acceptance_scenes (acceptance_id, project_id, scene_id) VALUES (?,?,?)', id, f.project.id, scene)
    if ([199, 200, 201].includes(index + 1)) {
      preflight = await f.invoke('canvas', { scene_ids: [f.scene.id, f.other.id], mode: 'existing', preflight: true })
      assert.equal(preflight.plan_acceptance.status, 'verified', `unrelated acceptance count ${index + 1}`)
      assert.deepEqual(preflight.plan_acceptance.scene_judgments.map((item: { scene_id: string }) => item.scene_id),
        [f.scene.id, f.other.id].sort())
    }
  }
  const confirmed = await f.invoke('canvas', { scene_ids: [f.other.id, f.scene.id], mode: 'existing',
    preflight: false, handoff_signature: preflight.handoff_signature })
  assert.equal(confirmed.plan_acceptance.status, 'verified')
  assert.equal(confirmed.plan_acceptance.scene_judgments.length, 2)
})

test('an old acceptance without normalized scene rows is backfilled for selected-scene lookup', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '旧库收束')] }] })
  const plan = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  const saved = await f.invoke('commit', { signature: plan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: plan.plan_credential_id, mode: 'redesign', instructions: plan.instructions, scenes: draftScenes(plan) })
  const designId = saved.design_id as string
  await f.prepareReferences([f.scene.id])
  run('DELETE FROM storyboard_plan_acceptance_scenes')
  run('DELETE FROM storyboard_plan_acceptance_scene_backfill')
  const handoff = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing' })
  assert.equal(handoff.plan_acceptance.status, 'verified')
  assert.equal(all('SELECT 1 FROM storyboard_plan_acceptance_scenes WHERE project_id=? AND scene_id=?', f.project.id, f.scene.id).length, 1)
})

test('a real shot reorder after preflight is rejected even when scene set and content are unchanged', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '顺序收束')] }] })
  const plan = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  const saved = await f.invoke('commit', { signature: plan.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: plan.plan_credential_id, mode: 'redesign', instructions: plan.instructions, scenes: draftScenes(plan) })
  const designId = saved.design_id as string, shotIds = saved.shots.map((item: { id: string }) => item.id)
  await f.prepareReferences([f.scene.id])
  const preflight = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing', preflight: true })
  run('UPDATE shots SET position=1 WHERE id=?', shotIds[0])
  run('UPDATE shots SET position=0 WHERE id=?', shotIds[1])
  const rejected = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing',
    preflight: false, handoff_signature: preflight.handoff_signature }, 422)
  assert.match(rejected.message, /参考设定|来源/)
  run('UPDATE shots SET position=0 WHERE id=?', shotIds[0])
  run('UPDATE shots SET position=1 WHERE id=?', shotIds[1])
  const confirmed = await f.invoke('canvas', { scene_ids: [f.scene.id], design_id: designId, mode: 'existing',
    preflight: false, handoff_signature: preflight.handoff_signature })
  assert.deepEqual(confirmed.shots.map((item: { id: string }) => item.id), shotIds)
})

test('a save-only inconclusive review persists and reaches handoff without becoming a pass', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '无结论收束')] }] })
  f.setReview({ issues: [] }, true)
  const planned = await f.plan()
  const inconclusive = await f.invoke('review', { signature: planned.signature, model_id: 'mock-text', mode: planned.mode,
    instructions: planned.instructions, plan_credential_id: planned.plan_credential_id, scenes: draftScenes(planned) })
  assert.equal(inconclusive.status, 'review_inconclusive_no_action')
  const saved = await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: inconclusive.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  assert.equal(saved.created_shots, 2)
  await f.prepareReferences([f.scene.id])
  const preflight = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing', preflight: true })
  assert.equal(preflight.plan_acceptance.status, 'verified')
  assert.equal(preflight.plan_acceptance.review_status, 'review_inconclusive_no_action')
  assert.equal(preflight.plan_acceptance.scene_judgments[0].review_status, 'review_inconclusive_no_action')
  const confirmed = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing',
    preflight: false, handoff_signature: preflight.handoff_signature })
  assert.equal(confirmed.plan_acceptance.review_status, 'review_inconclusive_no_action')
  assert.notEqual(confirmed.plan_acceptance.review_status, 'passed')
})

test('commit rejects an old credential after the effective source version changes', async t => {
  const f = await setup(); t.after(() => f.close())
  const { saveEffectiveManuscript } = await import('../src/modules/script/script-effective-manuscript.js')
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  const first = '第一版有效稿：人物走向出口。', timestamp = new Date().toISOString(), filename = 'source.txt'
  run('INSERT INTO script_source_documents (project_id,filename,content,updated_at,requires_normalization) VALUES (?,?,?,?,1)', f.project.id, filename, first, timestamp)
  saveEffectiveManuscript({ project_id: f.project.id, filename, content: first, updated_at: timestamp, requires_normalization: 1 } as any, { content: first, blocks: [] })
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '来源提交')] }] })
  const planned = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign' })
  const second = '第二版有效稿：同一场次的上游已经改写。', secondTime = new Date().toISOString()
  run('UPDATE script_source_documents SET content=?, updated_at=? WHERE project_id=?', second, secondTime, f.project.id)
  saveEffectiveManuscript({ project_id: f.project.id, filename, content: second, updated_at: secondTime, requires_normalization: 1 } as any, { content: second, blocks: [] })
  const replanned = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign', instructions: planned.instructions })
  const before = { shots: all<{ id: string }>('SELECT id FROM shots WHERE project_id=?', f.project.id).length,
    acceptances: all<{ acceptance_id: string }>('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id).length,
    calls: f.calls.length }
  for (const saveOnly of [true, false]) {
    const rejected = await f.invoke('commit', { signature: replanned.signature, request_id: crypto.randomUUID(), save_only: saveOnly,
      review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(replanned) }, 409)
    assert.equal(rejected.code, 'storyboard_target_source_changed')
  }
  assert.deepEqual({ shots: all<{ id: string }>('SELECT id FROM shots WHERE project_id=?', f.project.id).length,
    acceptances: all<{ acceptance_id: string }>('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id).length,
    calls: f.calls.length }, before)
})

test('commit rejects an old credential after only the planning instructions change', async t => {
  const f = await setup(); t.after(() => f.close())
  run('UPDATE script_scenes SET duration=8 WHERE id=?', f.scene.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 8, shots: [shot(4), shot(4, '要求提交')] }] })
  const planned = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign', instructions: '原规划要求' })
  const replanned = await f.plan({ scene_ids: [f.scene.id], mode: 'redesign', instructions: '新的规划要求' })
  const before = { shots: all<{ id: string }>('SELECT id FROM shots WHERE project_id=?', f.project.id).length,
    acceptances: all<{ acceptance_id: string }>('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id).length,
    calls: f.calls.length }
  for (const saveOnly of [true, false]) {
    const rejected = await f.invoke('commit', { signature: replanned.signature, request_id: crypto.randomUUID(), save_only: saveOnly,
      review_id: planned.plan_credential_id, mode: planned.mode, instructions: '新的规划要求', scenes: draftScenes(replanned) }, 409)
    assert.equal(rejected.code, 'storyboard_target_source_changed')
  }
  assert.deepEqual({ shots: all<{ id: string }>('SELECT id FROM shots WHERE project_id=?', f.project.id).length,
    acceptances: all<{ acceptance_id: string }>('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id).length,
    calls: f.calls.length }, before)
})

test('legacy inconclusive evidence survives save, restart and handoff without becoming not_reviewed', async t => {
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '历史无结论')] }] })
  const planned = await f.plan()
  const evidence = retainCandidateReview({ projectId: f.project.id, family: 'storyboard', candidate: draftScenes(planned),
    source: planned.signature, modelId: 'mock-text', status: 'inconclusive', report: { issues: [] } })
  await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: evidence.review_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  const acceptance = JSON.parse(one<{ payload: string }>('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)!.payload)
  assert.equal(acceptance.credential_id, null, 'legacy evidence has no target-bound credential')
  assert.equal(acceptance.credential_status, 'inconclusive')
  await f.prepareReferences([f.scene.id])
  const preflight = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing', preflight: true })
  assert.equal(preflight.plan_acceptance.status, 'verified')
  assert.equal(preflight.plan_acceptance.review_status, 'inconclusive')
  assert.equal(preflight.plan_acceptance.scene_judgments[0].review_status, 'inconclusive')
  const confirmed = await f.invoke('canvas', { scene_ids: [f.scene.id], mode: 'existing',
    preflight: false, handoff_signature: preflight.handoff_signature })
  assert.equal(confirmed.plan_acceptance.review_status, 'inconclusive')

  const restarted = Fastify(); t.after(() => restarted.close())
  registerStoryboardPlanningRoutes(restarted, f.context)
  registerScriptCanvasRoutes(restarted, f.context)
  const afterRestart = await restarted.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/storyboard/canvas`,
    payload: { scene_ids: [f.scene.id], mode: 'existing', preflight: true } })
  assert.equal(afterRestart.statusCode, 200, afterRestart.body)
  assert.equal(afterRestart.json().plan_acceptance.review_status, 'inconclusive')
  assert.notEqual(afterRestart.json().plan_acceptance.review_status, 'not_reviewed')
  assert.notEqual(afterRestart.json().plan_acceptance.review_status, 'passed')
})

test('a provider-only change recovers an editable preview only for the recorded shot-count intent', async t => {
  seedTextModel()
  t.after(() => {
    run("DELETE FROM models WHERE id='mock-text'")
    run("DELETE FROM providers WHERE id='provider-model'")
  })
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] }] })
  const ctx = await f.invoke('context', { scene_ids: [f.scene.id] })
  const input = { signature: ctx.signature, scene_ids: [f.scene.id], document_ids: [], model_id: 'mock-text', skill_ids: [],
    mode: 'update', duration_mode: 'preserve', instructions: '' }
  const planned = await f.invoke('plan', { ...input, shots_per_scene: 2 })
  assert.equal(planned.scenes[0].shots.length, 2)
  await f.invoke('commit', { signature: planned.signature, request_id: crypto.randomUUID(), save_only: true,
    review_id: planned.plan_credential_id, mode: planned.mode, instructions: planned.instructions, scenes: draftScenes(planned) })
  const savedShots = all<{ id: string; duration: number }>('SELECT id,duration FROM shots WHERE project_id=? ORDER BY position', f.project.id)
  const savedAcceptances = all<{ payload: string }>('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id)
  assert.equal(savedShots.length, 2); assert.equal(savedAcceptances.length, 1)

  // A new unsaved draft after the save, so the preview is bound to the current state.
  const savedCtx = await f.invoke('context', { scene_ids: [f.scene.id] })
  const redesign = await f.invoke('plan', { ...input, signature: savedCtx.signature, mode: 'redesign', shots_per_scene: 2 })
  const redesignInput = { ...input, signature: savedCtx.signature, mode: 'redesign' }
  const callsBefore = f.calls.length
  run('UPDATE providers SET base_url=? WHERE id=?', 'https://changed.invalid/v1', 'provider-model')
  const changedCount = await f.invoke('preview', { ...redesignInput, shots_per_scene: 8 })
  assert.equal(changedCount.preview, null, 'a changed shot count is a different planning intent, even after only a provider change')
  const changedTarget = await f.invoke('preview', { ...redesignInput, shots_per_scene: 2, target_duration: 31 })
  assert.equal(changedTarget.preview, null, 'a changed explicit total duration is a different planning intent')
  const restored = await f.invoke('preview', { ...redesignInput, shots_per_scene: 2, target_duration: 30 })
  assert.ok(restored.preview, 'the same intent recovers after a provider-only change')
  assert.equal(restored.preview.scenes[0].shots.length, 2)
  assert.equal(restored.preview.directing_review.status, 'edited')
  assert.equal(restored.preview.directing_review.independent_review, 'invalidated')
  assert.equal(restored.preview.directing_review.error.code, 'storyboard_credential_expired')
  assert.ok(restored.preview.plan_credential_id)
  assert.equal(f.calls.length, callsBefore, 'recovery and rejection dispatch no extra model request')
  assert.deepEqual(all<{ id: string; duration: number }>('SELECT id,duration FROM shots WHERE project_id=? ORDER BY position', f.project.id), savedShots)
  assert.deepEqual(all<{ payload: string }>('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=?', f.project.id), savedAcceptances)
  assert.equal(redesign.scenes.length, 1)
})

test('preview recovery distinguishes omitted skills from an explicit empty list', async t => {
  seedTextModel()
  const skillId = storyboardSkill('identity-skill')
  t.after(() => {
    removeInstalledSkill(skillId)
    run("DELETE FROM models WHERE id='mock-text'")
    run("DELETE FROM providers WHERE id='provider-model'")
  })
  const f = await setup(); t.after(() => f.close())
  setSkillDefault('storyboard', { primary_id: skillId, auxiliary_ids: [] }, f.project.id)
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] }] })
  const ctx = await f.invoke('context', { scene_ids: [f.scene.id] })
  assert.deepEqual(ctx.default_skill_ids, [skillId])
  const base = { signature: ctx.signature, scene_ids: [f.scene.id], document_ids: [], model_id: 'mock-text',
    mode: 'update', duration_mode: 'preserve', instructions: '' }

  const explicitEmpty = await f.invoke('plan', { ...base, skill_ids: [] })
  assert.deepEqual(explicitEmpty.used_skills, [])
  const callsBefore = f.calls.length
  run('UPDATE providers SET base_url=? WHERE id=?', 'https://changed.invalid/v1', 'provider-model')
  const emptyRecovered = await f.invoke('preview', { ...base, skill_ids: [] })
  assert.ok(emptyRecovered.preview, 'the recorded explicit empty list matches itself')
  assert.equal(emptyRecovered.preview.directing_review.error.code, 'storyboard_credential_expired')
  assert.equal((await f.invoke('preview', base)).preview, null, 'omitting skills now means the project defaults, not the empty list')

  const defaulted = await f.invoke('plan', base)
  assert.deepEqual(defaulted.used_skills.map((item: { id: string }) => item.id), [skillId])
  run('UPDATE providers SET base_url=? WHERE id=?', 'https://changed-again.invalid/v1', 'provider-model')
  const defaultRecovered = await f.invoke('preview', base)
  assert.ok(defaultRecovered.preview, 'the recorded omitted list matches the defaults after a provider-only change')
  assert.equal(defaultRecovered.preview.directing_review.error.code, 'storyboard_credential_expired')
  assert.equal((await f.invoke('preview', { ...base, skill_ids: [] })).preview, null, 'an explicit empty list is not the omitted default intent')
  assert.equal(f.calls.length, callsBefore + 3, 'only the second plan dispatched; preview lookups add nothing')
})

test('an old preview payload without request identity recovers only the default intent and survives restart', async t => {
  seedTextModel()
  t.after(() => {
    run("DELETE FROM models WHERE id='mock-text'")
    run("DELETE FROM providers WHERE id='provider-model'")
  })
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [{ scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] }] })
  const ctx = await f.invoke('context', { scene_ids: [f.scene.id] })
  const input = { signature: ctx.signature, scene_ids: [f.scene.id], document_ids: [], model_id: 'mock-text', skill_ids: [],
    mode: 'update', duration_mode: 'preserve', instructions: '' }
  await f.invoke('plan', input)
  const row = one<{ payload: string }>("SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace='storyboard-planning-preview'", f.project.id)!
  const stored = JSON.parse(row.payload)
  delete stored.shots_per_scene
  delete stored.requested_skill_ids
  run("UPDATE script_step_checkpoints SET payload=? WHERE project_id=? AND namespace='storyboard-planning-preview'", JSON.stringify(stored), f.project.id)
  const callsBefore = f.calls.length
  run('UPDATE providers SET base_url=? WHERE id=?', 'https://changed.invalid/v1', 'provider-model')
  assert.equal((await f.invoke('preview', { ...input, shots_per_scene: 8 })).preview, null,
    'an old payload cannot prove the requested shot count')
  const restarted = Fastify(); t.after(() => restarted.close())
  registerStoryboardPlanningRoutes(restarted, f.context)
  const afterRestart = await restarted.inject({ method: 'POST', url: `/api/projects/${f.project.id}/script/storyboard/preview`, payload: input })
  assert.equal(afterRestart.statusCode, 200, afterRestart.body)
  assert.ok(afterRestart.json().preview, 'the default intent stays recoverable after restart')
  assert.equal(afterRestart.json().preview.directing_review.error.code, 'storyboard_credential_expired')
  assert.equal(f.calls.length, callsBefore)
})

test('preview recovery is independent of scene order and keeps two-scene drafts intact', async t => {
  seedTextModel()
  t.after(() => {
    run("DELETE FROM models WHERE id='mock-text'")
    run("DELETE FROM providers WHERE id='provider-model'")
  })
  const f = await setup(); t.after(() => f.close())
  f.setPlan({ scenes: [
    { scene_id: f.scene.id, scene_duration: 30, shots: [shot(15), shot(15, '出口反应')] },
    { scene_id: f.other.id, scene_duration: 20, shots: [shot(10), shot(10, '回头反应')] },
  ] })
  const ctx = await f.invoke('context', { scene_ids: [f.scene.id, f.other.id] })
  const input = { signature: ctx.signature, scene_ids: [f.scene.id, f.other.id], document_ids: [], model_id: 'mock-text', skill_ids: [],
    mode: 'update', duration_mode: 'preserve', instructions: '', shots_per_scene: 2 }
  const planned = await f.invoke('plan', input)
  assert.deepEqual(planned.scenes.map((scene: { shots: unknown[] }) => scene.shots.length), [2, 2])
  const callsBefore = f.calls.length
  run('UPDATE providers SET base_url=? WHERE id=?', 'https://changed.invalid/v1', 'provider-model')
  const reversed = await f.invoke('preview', { ...input, scene_ids: [...input.scene_ids].reverse() })
  assert.ok(reversed.preview)
  assert.deepEqual(reversed.preview.scenes.map((scene: { scene_id: string; shots: unknown[] }) => [scene.scene_id, scene.shots.length]),
    [[f.scene.id, 2], [f.other.id, 2]])
  assert.equal(reversed.preview.directing_review.error.code, 'storyboard_credential_expired')
  assert.equal(f.calls.length, callsBefore)
})
