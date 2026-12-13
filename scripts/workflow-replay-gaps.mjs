#!/usr/bin/env node
/**
 * Offline contract probe for the script-to-canvas acceptance baseline.
 *
 * Default (report) mode always exits 0 and prints every scenario, including
 * known product gaps. `--strict` runs the same scenarios once and exits 1 if
 * any expected status, business reason or persisted write differs. This keeps
 * the default test suite independent from behaviour that is not yet fixed.
 *
 * Run from the repository root:
 *   node --import tsx scripts/workflow-replay-gaps.mjs
 *   node --import tsx scripts/workflow-replay-gaps.mjs --strict
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readExpectedInventory, inventoryDiff, unknownPolicyOk, businessCodeMatches } from './workflow-replay-assertions.mjs'

const strict = process.argv.includes('--strict')
const dataDir = await mkdtemp(join(tmpdir(), 'workflow-replay-contract-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { buildApp } = await import('../backend/src/app.js')
const { all, db, one, run } = await import('../backend/src/infrastructure/database/db.js')
const { retainCandidateReview } = await import('../backend/src/modules/generation/candidate-review-evidence.js')
const { workflowReplayCoverage, workflowReplayStoryboardCandidate } = await import('../backend/test/fixtures/workflow-replay.js')
const { storyboardBatchFixture, storyboardOutlineFixture, storyboardScopeReviewFixture, withStoryboardDirecting } = await import('../backend/test/helpers/storyboard-directing.js')
// Capability detection: the known old baseline has no credential module. A
// module that exists but fails to load is a broken current tree, not legacy.
const credentialModulePath = fileURLToPath(new URL('../backend/src/modules/storyboard/storyboard-plan-credential.ts', import.meta.url))
const credentialModuleExists = existsSync(credentialModulePath)
let credentialApi
if (credentialModuleExists) {
  try { credentialApi = await import('../backend/src/modules/storyboard/storyboard-plan-credential.js') }
  catch (error) { throw new Error('credential module exists but failed to load; refusing to treat it as legacy', { cause: error }) }
} else credentialApi = undefined
const hasCredentialContract = !!credentialApi
const handoffPreflightCapability = (() => {
  try {
    return readFileSync(new URL('../backend/src/modules/storyboard/storyboard-planning.ts', import.meta.url), 'utf8').includes('handoff_signature')
  } catch { return false }
})()


const app = buildApp()
const calls = []
let planningFixture = null
function structuralReply(value, prompt) {
  const targets = JSON.parse(prompt.split('目标由程序指定：')[1].split('\n')[0])
  return { repairs: Object.fromEntries(targets.map(({ key, path }) => {
    let selected = value
    for (const item of path) selected = selected?.[item]
    return [key, selected]
  })) }
}
const response = value => Response.json({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: 'stop' }] })
globalThis.fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body))
  const name = body.response_format?.json_schema?.name
  calls.push(name || 'unknown')
  if (name === 'storyboard_directing_review') return response({ issues: [] })
  if (name === 'storyboard_outline_review') return response({ issues: [] })
  if (name === 'storyboard_repair_scope_review') return response(storyboardScopeReviewFixture(String(body.messages?.[0]?.content || body.input || '')))
  if (name === 'storyboard_scene_plan' || (name && name.endsWith('_structure_repair'))) {
    if (!planningFixture) throw new Error('planning fixture not set')
    const outline = withStoryboardDirecting(structuredClone(planningFixture))
    return response(name.endsWith('_structure_repair') ? structuralReply(outline, String(body.messages?.[0]?.content || body.input || '')) : outline)
  }
  if (name === 'storyboard_shot_batch') {
    if (!planningFixture) throw new Error('planning fixture not set')
    return response(storyboardBatchFixture(withStoryboardDirecting(structuredClone(planningFixture)), body.response_format?.json_schema))
  }
  throw new Error(`unexpected provider request: ${name || 'unknown'}`)
}
const inject = (method, url, payload) => app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
const raw = inject
const ok = async (method, url, payload, label) => {
  const result = await inject(method, url, payload)
  if (result.statusCode !== 200) throw new Error(`${label || method + ' ' + url} -> ${result.statusCode}: ${result.body}`)
  return result.json()
}
const dispatches = () => ({
  text: calls.filter(name => !/^(image|video)_/.test(name)).length,
  image: calls.filter(name => /^image_/.test(name)).length,
  video: calls.filter(name => /^video_/.test(name)).length,
})
const bodyOf = result => { try { return result.json() } catch { return result.body } }
const summarizeBody = result => {
  const value = bodyOf(result)
  if (!value || typeof value !== 'object') return String(value).slice(0, 500)
  return { code: value.code, category: value.category, detail: value.detail, status: value.status }
}
const tableExists = name => !!one("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?", name)
const receiptCount = projectId => tableExists('model_unit_checkpoints')
  ? one('SELECT COUNT(*) AS total FROM model_unit_checkpoints WHERE project_id=? AND namespace=?', projectId, 'canvas-reference-commits').total : 0
const json = value => { try { return JSON.parse(value) } catch { return value } }
function rows(table, sql, ...params) { return tableExists(table) ? all(sql, ...params) : [] }
const stateSnapshot = projectId => ({
  scenes: rows('script_scenes', 'SELECT id, position, heading, action, dialogue, narration, duration, episode_number, updated_at FROM script_scenes WHERE project_id=? ORDER BY id', projectId),
  shots: rows('shots', 'SELECT id, source_scene_id, title, prompt, image_prompt, video_prompt, duration, start_state, end_state, cut_note, deleted_at FROM shots WHERE project_id=? ORDER BY id', projectId),
  designs: rows('storyboard_designs', 'SELECT id, canvas_id, canvas_pending, scene_ids, instructions FROM storyboard_designs WHERE project_id=? ORDER BY id', projectId),
  preparations: rows('script_canvas_preparations', 'SELECT scene_id, signature, profile_ids FROM script_canvas_preparations WHERE scene_id IN (SELECT id FROM script_scenes WHERE project_id=?) ORDER BY scene_id', projectId),
  receipts: rows('model_unit_checkpoints', 'SELECT identity_hash, namespace, payload FROM model_unit_checkpoints WHERE project_id=? ORDER BY identity_hash, namespace', projectId)
    .map(row => ({ ...row, payload: json(row.payload) })),
  planRequests: rows('shot_plan_requests', 'SELECT request_id, payload_hash, shot_ids FROM shot_plan_requests WHERE project_id=? ORDER BY request_id', projectId),
  reviewEvidence: rows('candidate_review_evidence', 'SELECT id, family, candidate_signature, source_signature, model_id, model_signature, status, report FROM candidate_review_evidence WHERE project_id=? ORDER BY id', projectId)
    .map(row => ({ ...row, report: json(row.report) })),
  credentials: rows('storyboard_plan_credentials', 'SELECT id, candidate_signature, source_signature, target_signature, kind, status, target, model_id, model_signature FROM storyboard_plan_credentials WHERE project_id=? ORDER BY id', projectId)
    .map(row => ({ ...row, target: json(row.target) })),
  acceptances: rows('storyboard_plan_acceptances', 'SELECT acceptance_id, acceptance_key, design_id, payload FROM storyboard_plan_acceptances WHERE project_id=? ORDER BY acceptance_id', projectId)
    .map(row => ({ ...row, payload: json(row.payload) })),
  visualProfiles: rows('visual_profiles', 'SELECT id, design_id, kind, name, variant, definition, view_requirements, revision, definition_status FROM visual_profiles WHERE project_id=? ORDER BY id', projectId),
  sceneBindings: rows('scene_visual_bindings', `SELECT b.scene_id, b.profile_id, b.required FROM scene_visual_bindings b JOIN script_scenes s ON s.id=b.scene_id WHERE s.project_id=? ORDER BY b.scene_id, b.profile_id`, projectId),
  shotBindings: rows('shot_visual_bindings', `SELECT b.shot_id, b.profile_id, b.usage, b.revision FROM shot_visual_bindings b JOIN shots sh ON sh.id=b.shot_id WHERE sh.project_id=? ORDER BY b.shot_id, b.profile_id`, projectId),
  checkpoints: rows('script_step_checkpoints', 'SELECT namespace, cache_key, payload, updated_at FROM script_step_checkpoints WHERE project_id=? ORDER BY namespace', projectId),
  canvases: rows('project_canvases', 'SELECT id, name, position FROM project_canvases WHERE project_id=? ORDER BY id', projectId),
  canvasNodes: rows('canvas_nodes', 'SELECT id, canvas_id, type, shot_id, model_id, settings FROM canvas_nodes WHERE project_id=? ORDER BY id', projectId)
    .map(row => ({ ...row, settings: json(row.settings) })),
  jobs: rows('jobs', 'SELECT id, status, shot_id, result_asset_id FROM jobs WHERE project_id=? ORDER BY id', projectId),
  assetTasks: rows('asset_tasks', 'SELECT id, status, result_asset_id FROM asset_tasks WHERE project_id=? ORDER BY id', projectId),
})
const dispatchSnapshot = () => dispatches()
const fixedDurationRejection = result => {
  const body = bodyOf(result), detail = typeof body?.detail === 'string' ? body.detail : JSON.stringify(body)
  return result.statusCode === 422 && typeof body?.code === 'string' && !!body.code && body.code !== 'ai_source_conflict'
    && /保留原时长/.test(detail) && !/时长方式/.test(detail)
}
function credentialEvidence(projectValue, contextValue, candidate, targetDuration) {
  if (!hasCredentialContract) {
    return { reviewId: retainCandidateReview({ projectId: projectValue.id, family: 'storyboard', candidate,
      source: contextValue.signature, modelId: model.id, status: 'passed', report: { report: { issues: [] }, repair_history: { attempted: [] } } }).review_id,
      contract: 'legacy-review-evidence' }
  }
  const target = credentialApi.storyboardTargetFromState({ scenes: contextValue.scenes.map(sceneValue => ({ id: sceneValue.id, duration: sceneValue.duration })),
    shots: [], sourceFingerprints: new Map(), signature: contextValue.signature, mode: 'update', durationMode: 'preserve',
    ...(targetDuration === undefined ? {} : { targetDuration }) })
  const credential = credentialApi.retainStoryboardCredential({ projectId: projectValue.id, candidate, target, kind: 'draft',
    status: 'not_reviewed', report: { issues: [] }, modelId: model.id })
  return { reviewId: credential.credential_id, contract: 'credential-v1', target }
}
const records = []
// Fixed expected inventory: every scenario must either run and assert or be
// reported as an explicit missing/not-executed record. Strict mode treats any
// non-pass verdict, including missing, as failure.
const expectedScenarios = readExpectedInventory().gaps
async function project(name) {
  return ok('POST', '/api/projects', { name })
}
async function scene(projectId, heading, duration = 8) {
  return ok('POST', `/api/projects/${projectId}/script/scenes`, { heading, episode_number: 1, action: `${heading}的动作`, duration })
}
async function context(projectId, sceneIds) {
  return ok('POST', `/api/projects/${projectId}/script/storyboard/context`, { scene_ids: sceneIds })
}
function seedReview(projectValue, contextValue, candidate) {
  const evidence = credentialEvidence(projectValue, contextValue, candidate)
  return { ...evidence, reviewId: evidence.reviewId }
}
async function commit(projectId, contextValue, candidate, extra = {}) {
  return inject('POST', `/api/projects/${projectId}/script/storyboard/commit`, { signature: contextValue.signature, request_id: randomUUID(),
    mode: 'update', instructions: '', duration_mode: 'preserve', scenes: candidate, ...extra })
}
async function planAndSave(projectId, sceneValue, sceneDuration, shots) {
  planningFixture = withStoryboardDirecting({ scenes: [{ scene_id: sceneValue.id, scene_duration: sceneDuration, shots }] })
  const planningContext = await context(projectId, [sceneValue.id])
  const planned = await inject('POST', `/api/projects/${projectId}/script/storyboard/plan`, { signature: planningContext.signature,
    scene_ids: [sceneValue.id], model_id: model.id, mode: 'update', duration_mode: 'preserve', instructions: '', document_ids: [], skill_ids: [] })
  if (planned.statusCode !== 200) return { planned }
  const body = planned.json()
  const scenes = body.scenes.map(({ scene_heading, ...scene }) => scene)
  const saved = await commit(projectId, { signature: body.signature }, scenes, { review_id: body.plan_credential_id, save_only: true })
  return { planned, body, saved }
}
async function canvasCheck(projectId, sceneIds) {
  return ok('POST', `/api/projects/${projectId}/script/canvas/check`, { scene_ids: sceneIds })
}
async function canvasCommit(projectId, sceneIds, payload) {
  return inject('POST', `/api/projects/${projectId}/script/canvas/commit`, { scene_ids: sceneIds, ...payload })
}
function canvasPayload(check, shots) {
  return { signature: check.signature, profiles: [], coverage_version: 1, visual_coverage: workflowReplayCoverage(shots), reference_usage_version: 1 }
}
function replayShot(duration, title = '推近镜头') {
  return { shot_id: null, title, duration, prompt: '人物沿通道移动',
    image_prompt: '日漫，人物站在通道左侧，近景', video_prompt: '人物向前移动，镜头跟随',
    audio_plan: { version: 1, speech: [], sound_effects: [], music: '', silent: true },
    start_state: '在通道左侧', end_state: '走到门口', cut_note: '接前一镜' }
}
function visualProfilePayload(check, sceneValue, shot) {
  return { signature: check.signature, coverage_version: 1, reference_usage_version: 1,
    profiles: [{ kind: 'character', name: '林晚', variant: '默认', definition: '日漫风格，黑色短发，蓝色夹克。',
      view_requirements: '正面、侧面与背面', scene_ids: [sceneValue.id],
      shot_usage: [{ shot_id: shot.id, usage: 'both', reference_view: null }] }],
    visual_coverage: [{ scene_id: sceneValue.id, shot_id: shot.id, source_excerpt: shot.prompt,
      objects: [{ kind: 'character', name: '林晚', variant: '默认', usage: 'both', requires_profile: true, reason: '主角在本镜出镜，需要稳定外观' }],
      no_reference_reason: '' }] }
}
function record(id, title, expected, actual, pass, details = {}) {
  records.push({ id, title, expected, actual, verdict: pass ? 'pass' : 'fail', details })
}
function recordMissing(id, title, reason, details = {}) {
  records.push({ id, title, expected: 'executed and asserted', actual: { missingCapability: reason }, verdict: 'missing', details })
}
async function scenario(id, title, runScenario) {
  try {
    const observation = await runScenario()
    if (!observation) return
    record(id, title, observation.expected, observation.actual, observation.pass, observation.details)
  } catch (error) {
    record(id, title, 'scenario completes', 'threw', false, { error: error instanceof Error ? error.message : String(error) })
  }
}

let model
try {
  const provider = await ok('POST', '/api/providers', { name: '离线对照供应商', base_url: 'https://workflow-replay.invalid/v1' })
  model = await ok('POST', '/api/models', { provider_id: provider.id, name: '离线对照文本', remote_id: 'fixture', modality: 'text',
    protocol: 'chat_completions', settings: { structured_output_mode: 'json_schema', request_path: 'chat/completions',
      request_template: { model: '{{model}}', messages: [{ role: 'user', content: '{{prompt}}' }] }, text_path: 'choices.0.message.content' } })

  await scenario('fixed-duration-review', '保留原 8 秒却被候选 9 秒（5+4）替换时，显式 review 必须拒绝', async () => {
    const projectValue = await project('固定时长 review')
    const sceneValue = await scene(projectValue.id, '固定时长场次', 8)
    const contextValue = await context(projectValue.id, [sceneValue.id])
    const candidate = workflowReplayStoryboardCandidate(contextValue.scenes)
    candidate[0].scene_duration = 9
    candidate[0].shots[0].duration = 5
    candidate[0].shots[1].duration = 4
    const reviewEvidence = seedReview(projectValue, contextValue, candidate)
    const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
    const result = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/review`, { signature: contextValue.signature,
      model_id: model.id, mode: 'update', instructions: '', duration_mode: 'preserve', document_ids: [], scenes: candidate,
      ...(reviewEvidence.contract === 'credential-v1' ? { plan_credential_id: reviewEvidence.reviewId } : {}) })
    const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
    const reason = JSON.stringify(summarizeBody(result))
    return { expected: '422 whose detail explicitly says 保留原时长; no write and no extra dispatch', actual: { status: result.statusCode, reason, stateStable: JSON.stringify(before) === JSON.stringify(after), dispatchedBefore, dispatchedAfter },
      pass: fixedDurationRejection(result) && JSON.stringify(before) === JSON.stringify(after) && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter),
      details: { sceneId: sceneValue.id, candidateTotal: 9, originalTotal: 8, contract: reviewEvidence.contract } }
  })

  for (const saveOnly of [true, false]) {
    await scenario(`fixed-duration-commit-${saveOnly ? 'save-only' : 'production'}`, `固定 8 秒候选改成 5+4 后，独立 ${saveOnly ? '仅保存' : '转制作'}提交仍须按原目标拒绝`, async () => {
      const projectValue = await project(`固定时长 commit ${saveOnly}`)
      const sceneValue = await scene(projectValue.id, '固定时长场次', 8)
      const contextValue = await context(projectValue.id, [sceneValue.id])
      const candidate = workflowReplayStoryboardCandidate(contextValue.scenes)
      candidate[0].scene_duration = 9
      candidate[0].shots[0].duration = 5
      candidate[0].shots[1].duration = 4
      const review = seedReview(projectValue, contextValue, candidate)
      const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
      const result = await commit(projectValue.id, contextValue, candidate, { save_only: saveOnly, review_id: review.reviewId })
      const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
      let handoff = null
      if (result.statusCode === 200 && saveOnly) {
        const handoffResult = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id], mode: 'existing' })
        handoff = { status: handoffResult.statusCode, body: summarizeBody(handoffResult) }
      }
      const reason = JSON.stringify(summarizeBody(result))
      return { expected: '422 whose detail explicitly says 保留原时长; no shots, plan request, acceptance or handoff', actual: { status: result.statusCode, reason, stateStable: JSON.stringify(before) === JSON.stringify(after), dispatchedBefore, dispatchedAfter, handoff },
        pass: fixedDurationRejection(result) && JSON.stringify(before) === JSON.stringify(after)
          && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter) && !handoff,
        details: { sceneId: sceneValue.id, originalTotal: 8, candidateTotal: 9, contract: review.contract } }
    })
  }

  await scenario('fixed-duration-unrelated-error-control', '“时长方式”等无关 409/422 不能被固定时长判定当作通过', async () => {
    const projectValue = await project('固定时长无关错误控制')
    const sceneValue = await scene(projectValue.id, '固定时长场次', 8)
    const contextValue = await context(projectValue.id, [sceneValue.id])
    const candidate = workflowReplayStoryboardCandidate(contextValue.scenes)
    candidate[0].scene_duration = 9
    candidate[0].shots[0].duration = 5
    candidate[0].shots[1].duration = 4
    const before = stateSnapshot(projectValue.id)
    const result = await raw('POST', `/api/projects/${projectValue.id}/script/storyboard/commit`, { signature: 'f'.repeat(64), request_id: randomUUID(),
      mode: 'update', instructions: '', duration_mode: 'preserve', scenes: candidate })
    const after = stateSnapshot(projectValue.id)
    const reason = JSON.stringify(summarizeBody(result))
    return { expected: 'unrelated 409/422 is observed but the fixed-duration checker rejects it', actual: { status: result.statusCode, reason, acceptedByChecker: fixedDurationRejection(result) },
      pass: [409, 422].includes(result.statusCode) && !fixedDurationRejection(result) && JSON.stringify(before) === JSON.stringify(after),
      details: { sceneId: sceneValue.id } }
  })

  await scenario('negative-control-unrelated-422', '无关的 422 不能被固定时长判定接受', async () => {
    const projectValue = await project('无关422控制')
    const sceneValue = await scene(projectValue.id, '控制场次', 8)
    const contextValue = await context(projectValue.id, [sceneValue.id])
    const before = stateSnapshot(projectValue.id)
    const result = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/commit`, { signature: contextValue.signature, request_id: randomUUID(),
      mode: 'update', instructions: '', duration_mode: 'preserve', scenes: [] })
    const after = stateSnapshot(projectValue.id)
    return { expected: '422 is observed but the fixed-duration checker rejects it and nothing is written',
      actual: { status: result.statusCode, body: summarizeBody(result), acceptedByChecker: fixedDurationRejection(result), stateStable: JSON.stringify(before) === JSON.stringify(after) },
      pass: result.statusCode === 422 && !fixedDurationRejection(result) && JSON.stringify(before) === JSON.stringify(after),
      details: { sceneId: sceneValue.id } }
  })

  await scenario('negative-control-review-evidence-write', '仅新增评审证据也必须被判为写副作用', async () => {
    const projectValue = await project('评审证据控制')
    const sceneValue = await scene(projectValue.id, '控制场次', 8)
    const contextValue = await context(projectValue.id, [sceneValue.id])
    const candidate = workflowReplayStoryboardCandidate(contextValue.scenes)
    const before = stateSnapshot(projectValue.id)
    const result = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/review`, { signature: contextValue.signature,
      model_id: model.id, mode: 'update', instructions: '', duration_mode: 'preserve', document_ids: [], scenes: candidate })
    const after = stateSnapshot(projectValue.id)
    return { expected: 'the review write changes the snapshot, so the no-write predicate must be false',
      actual: { status: result.statusCode, stateStable: JSON.stringify(before) === JSON.stringify(after), reviewRowsBefore: before.reviewEvidence.length, reviewRowsAfter: after.reviewEvidence.length },
      pass: result.statusCode === 200 && JSON.stringify(before) !== JSON.stringify(after),
      details: { sceneId: sceneValue.id } }
  })

  await scenario('negative-control-content-overwrite', '改写内容也必须被快照识别', async () => {
    const projectValue = await project('内容改写控制')
    const sceneValue = await scene(projectValue.id, '控制场次', 8)
    const before = stateSnapshot(projectValue.id)
    await ok('PATCH', `/api/script-scenes/${sceneValue.id}`, { action: '被改写的内容' })
    const after = stateSnapshot(projectValue.id)
    return { expected: 'changing a scene changes the snapshot', actual: { stateStable: JSON.stringify(before) === JSON.stringify(after) },
      pass: JSON.stringify(before) !== JSON.stringify(after), details: { sceneId: sceneValue.id } }
  })


  if (hasCredentialContract) {
    await scenario('target-duration-credential-40', '携原 40 秒规划凭据时正常保存并保留目标', async () => {
      const projectValue = await project('目标时长凭据')
      const sceneValue = await scene(projectValue.id, '三十秒源场', 30)
      const contextValue = await context(projectValue.id, [sceneValue.id])
      // The 40-second target comes from the real /storyboard/plan entry, not a
      // hand-built credential.
      planningFixture = withStoryboardDirecting({ scenes: [{ scene_id: sceneValue.id, scene_duration: 40,
        shots: [replayShot(20), replayShot(20, '收束')] }] })
      const planned = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/plan`, { signature: contextValue.signature,
        scene_ids: [sceneValue.id], model_id: model.id, mode: 'update', duration_mode: 'preserve', target_duration: 40,
        instructions: '', document_ids: [], skill_ids: [] })
      const plannedBody = planned.statusCode === 200 ? planned.json() : null
      const candidate = plannedBody?.scenes?.map(({ scene_heading, ...scene }) => scene)
        || workflowReplayStoryboardCandidate([{ ...contextValue.scenes[0], duration: 40 }])
      const planSignatureValue = plannedBody?.signature || contextValue.signature
      const review = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/review`, { signature: planSignatureValue,
        model_id: model.id, mode: 'update', instructions: '', duration_mode: 'preserve', document_ids: [], scenes: candidate,
        plan_credential_id: plannedBody?.plan_credential_id })
      const result = await commit(projectValue.id, { signature: planSignatureValue }, candidate,
        { review_id: review.statusCode === 200 ? review.json().review_id : plannedBody?.plan_credential_id })
      const acceptance = one('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=?', projectValue.id)
      const parsed = acceptance ? JSON.parse(acceptance.payload) : undefined
      const sceneRow = one('SELECT duration FROM script_scenes WHERE id=?', sceneValue.id)
      const shots = all('SELECT duration FROM shots WHERE project_id=? ORDER BY position', projectValue.id)
      return { expected: 'review/commit 200 and accept target_duration=40', actual: { reviewStatus: review.statusCode, commitStatus: result.statusCode,
        targetDuration: parsed?.target_duration, acceptanceSceneIds: parsed?.scene_ids, sourceSceneDuration: sceneRow?.duration, shotDurations: shots.map(item => item.duration) },
        pass: review.statusCode === 200 && result.statusCode === 200 && parsed?.target_duration === 40 && sceneRow?.duration === 40
          && JSON.stringify(shots.map(item => item.duration)) === JSON.stringify([20, 20]),
        details: { sceneId: sceneValue.id, contract: 'real-plan', planStatus: planned.statusCode } }
    })

    await scenario('target-duration-credential-omitted-red', '省略 plan_credential_id 与 15+15 秒不得实写 30 秒并丢失 40 秒目标', async () => {
      const projectValue = await project('目标时长缺凭据')
      const sceneValue = await scene(projectValue.id, '三十秒源场', 30)
      const contextValue = await context(projectValue.id, [sceneValue.id])
      // Establish the 40-second target through the real /storyboard/plan entry.
      // The commit below deliberately omits its credential so server-side target
      // recovery must find it; this is not a hand-built credential.
      planningFixture = withStoryboardDirecting({ scenes: [{ scene_id: sceneValue.id, scene_duration: 40,
        shots: [replayShot(20), replayShot(20, '收束')] }] })
      const targetPlan = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/plan`, { signature: contextValue.signature,
        scene_ids: [sceneValue.id], model_id: model.id, mode: 'update', duration_mode: 'preserve', target_duration: 40,
        instructions: '', document_ids: [], skill_ids: [] })
      const targetPlanBody = targetPlan.statusCode === 200 ? targetPlan.json() : null
      const targetCredential = targetPlanBody?.plan_credential_id
      const candidate = workflowReplayStoryboardCandidate([{ ...contextValue.scenes[0], duration: 30 }])
      const evidence = retainCandidateReview({ projectId: projectValue.id, family: 'storyboard', candidate, source: contextValue.signature,
        modelId: model.id, status: 'passed', report: { report: { issues: [] }, repair_history: { attempted: [] } } })
      const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
      const result = await commit(projectValue.id, contextValue, candidate, { review_id: evidence.review_id })
      const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
      const acceptance = one('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=?', projectValue.id)
      const parsed = acceptance ? JSON.parse(acceptance.payload) : undefined
      const shots = all('SELECT duration FROM shots WHERE project_id=? ORDER BY position', projectValue.id)
      const body = summarizeBody(result), detail = body?.detail || '', code = body?.code
      const recovered = typeof credentialApi.resolveStoryboardPlanningTarget === 'function'
      const targetSpecific = recovered && result.statusCode === 422 && code === 'ai_output_contract'
        && /分镜规划总时长必须为 40 秒|原目标|target_duration/.test(detail)
      return { expected: recovered
          ? '422 with explicit 40-second target diagnostic, zero acceptance/review/evidence/shot write and zero dispatch'
          : 'known 4484 baseline may accept 30 seconds; recorded as an explicit red',
        actual: { status: result.statusCode, code, detail, recovered, targetSpecific, targetPlanStatus: targetPlan.statusCode, targetCredential,
          stateStable: JSON.stringify(before) === JSON.stringify(after), targetDuration: parsed?.target_duration,
          shotDurations: shots.map(item => item.duration), reviewEvidence: after.reviewEvidence.length,
          dispatchedBefore, dispatchedAfter },
        pass: recovered
          ? targetPlan.statusCode === 200 && !!targetCredential && targetSpecific && JSON.stringify(before) === JSON.stringify(after) && shots.length === 0
            && after.reviewEvidence.length === before.reviewEvidence.length
            && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter)
          : false,
        details: { sceneId: sceneValue.id, sourceSeconds: 30, attemptedSeconds: 30, originalTarget: 40, targetPlan: 'real /storyboard/plan' } }
    })

    await scenario('target-duration-preview-only-keeps-saved', '仅预览新稿不保存不得影响旧 40 秒已存方案', async () => {
      const projectValue = await project('目标时长预览隔离')
      const sceneValue = await scene(projectValue.id, '三十秒源场', 30)
      const contextValue = await context(projectValue.id, [sceneValue.id])
      const saved = workflowReplayStoryboardCandidate([{ ...contextValue.scenes[0], duration: 40 }])
      const savedEvidence = credentialEvidence(projectValue, contextValue, saved, 40)
      const savedResult = await commit(projectValue.id, contextValue, saved, { review_id: savedEvidence.reviewId })
      if (savedResult.statusCode !== 200) return { expected: 'saved 40s plan', actual: { status: savedResult.statusCode }, pass: false, details: {} }
      const savedBody = savedResult.json()
      const savedCheck = await canvasCheck(projectValue.id, [sceneValue.id])
      const savedPrepared = await canvasCommit(projectValue.id, [sceneValue.id], canvasPayload(savedCheck, savedBody.shots))
      const savedHandoff = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id], shot_ids: savedBody.shots.map(shot => shot.id), mode: 'existing' })
      const before = stateSnapshot(projectValue.id)
      planningFixture = withStoryboardDirecting({ scenes: [{ scene_id: sceneValue.id, scene_duration: 40,
        shots: savedBody.shots.map(shot => ({ shot_id: shot.id, title: shot.title, prompt: shot.prompt, image_prompt: shot.image_prompt,
          video_prompt: shot.video_prompt, audio_plan: shot.audio_plan, duration: shot.duration, start_state: shot.start_state,
          end_state: shot.end_state, cut_note: shot.cut_note })) }] })
      const previewContext = await context(projectValue.id, [sceneValue.id])
      const planningBody = { signature: previewContext.signature, scene_ids: [sceneValue.id], model_id: model.id, mode: 'update',
        duration_mode: 'preserve', target_duration: 40, instructions: '', document_ids: [], skill_ids: [] }
      const planned = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/plan`, planningBody)
      const preview = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/preview`, planningBody)
      const after = stateSnapshot(projectValue.id)
      const acceptance = one('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=?', projectValue.id)
      const parsed = acceptance ? JSON.parse(acceptance.payload) : undefined
      const previewBody = preview.statusCode === 200 ? preview.json() : null
      const handoffBody = savedHandoff.statusCode === 200 ? savedHandoff.json() : null
      return { expected: 'saved 40s plan is production-ready; real plan/preview creates no formal shot/acceptance change',
        actual: { savedStatus: savedResult.statusCode, preparedStatus: savedPrepared.statusCode, handoffStatus: savedHandoff.statusCode,
          handoffAcceptance: handoffBody?.plan_acceptance?.status, planStatus: planned.statusCode, planBody: summarizeBody(planned), previewStatus: preview.statusCode,
          previewBody: summarizeBody(preview), previewScenes: previewBody?.preview?.scenes?.length || 0, savedTarget: parsed?.target_duration,
          shotsStable: JSON.stringify(before.shots) === JSON.stringify(after.shots),
          acceptanceStable: JSON.stringify(before.acceptances) === JSON.stringify(after.acceptances) },
        pass: savedResult.statusCode === 200 && savedHandoff.statusCode === 200 && handoffBody?.plan_acceptance?.status === 'verified'
          && planned.statusCode === 200 && preview.statusCode === 200 && previewBody?.preview?.scenes?.length === 1 && parsed?.target_duration === 40
          && JSON.stringify(before.shots) === JSON.stringify(after.shots) && JSON.stringify(before.acceptances) === JSON.stringify(after.acceptances),
        details: { sceneId: sceneValue.id } }
    })
  }

  for (const duration of [30, 40]) {
    await scenario(`no-history-legal-${duration}`, `无任何历史目标时合法 ${duration} 秒仍可保存`, async () => {
      const projectValue = await project(`无历史合法${duration}`)
      const sceneValue = await scene(projectValue.id, '无历史场次', duration)
      const contextValue = await context(projectValue.id, [sceneValue.id])
      const candidate = workflowReplayStoryboardCandidate([{ ...contextValue.scenes[0], duration }])
      const evidence = retainCandidateReview({ projectId: projectValue.id, family: 'storyboard', candidate, source: contextValue.signature,
        modelId: model.id, status: 'passed', report: { report: { issues: [] }, repair_history: { attempted: [] } } })
      const result = await commit(projectValue.id, contextValue, candidate, { review_id: evidence.review_id,
        })
      const shots = all('SELECT duration FROM shots WHERE project_id=? ORDER BY position', projectValue.id)
      const acceptance = tableExists('storyboard_plan_acceptances')
        ? one('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=?', projectValue.id) : undefined
      const parsed = acceptance ? JSON.parse(acceptance.payload) : undefined
      return { expected: `200 and ${duration}-second shots without a historical target`, actual: { status: result.statusCode,
        shotDurations: shots.map(item => item.duration), targetDuration: parsed?.target_duration, body: summarizeBody(result) },
        pass: result.statusCode === 200 && JSON.stringify(shots.map(item => item.duration)) === JSON.stringify(duration === 30 ? [15, 15] : [20, 20])
          && (parsed?.target_duration ?? null) === null,
        details: { sceneId: sceneValue.id, duration } }
    })
    await scenario('saved-fixed-duration-shot-edit-production', '已保存固定时长镜头被 4+4 改成 5+4 后，生产入口必须拒绝，恢复原时长后合法交接', async () => {
      if (duration !== 30 || !hasCredentialContract) return
      const projectValue = await project('保存后镜头改时长')
      const sceneValue = await scene(projectValue.id, '固定八秒场', 8)
      const contextValue = await context(projectValue.id, [sceneValue.id])
      const candidate = workflowReplayStoryboardCandidate(contextValue.scenes)
      const evidence = credentialEvidence(projectValue, contextValue, candidate)
      const saved = await commit(projectValue.id, contextValue, candidate, { review_id: evidence.reviewId })
      if (saved.statusCode !== 200) return { expected: 'saved fixed 8s plan', actual: { status: saved.statusCode, body: summarizeBody(saved) }, pass: false, details: {} }
      const savedBody = saved.json(), savedShots = savedBody.shots || []
      const savedAcceptance = one('SELECT payload FROM storyboard_plan_acceptances WHERE project_id=?', projectValue.id)
      const savedParsed = savedAcceptance ? JSON.parse(savedAcceptance.payload) : undefined
      const hasShotDurations = !!savedParsed?.shot_durations && savedShots.every(shot => savedParsed.shot_durations[shot.id] === 4)
      await ok('PATCH', `/api/shots/${savedShots[0].id}`, { duration: 5 })
      const patchedShots = savedShots.map((shot, index) => index === 0 ? { ...shot, duration: 5 } : shot)
      const currentDurations = all('SELECT duration FROM shots WHERE project_id=? ORDER BY position', projectValue.id).map(item => item.duration)
      // The task's order: change 4+4 to 5+4, then prepare references against
      // the edited draft, then call the production entry.
      const check = await canvasCheck(projectValue.id, [sceneValue.id])
      const prepared = await canvasCommit(projectValue.id, [sceneValue.id], canvasPayload(check, patchedShots))
      const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
      const handoff = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id],
        shot_ids: savedShots.map(shot => shot.id), mode: 'existing' })
      const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
      const body = summarizeBody(handoff), detail = body?.detail || '', code = body?.code
      const exactNewError = handoff.statusCode === 422 && code === 'storyboard_production_shot_duration_changed'
        && /5 秒/.test(detail) && /4 秒|恢复原时长|明确的新目标/.test(detail)
      const firstBlocked = hasShotDurations && exactNewError
      const blockedWrites = JSON.stringify(before.shots) === JSON.stringify(after.shots)
        && JSON.stringify(before.acceptances) === JSON.stringify(after.acceptances)
        && JSON.stringify(before.preparations) === JSON.stringify(after.preparations)
        && JSON.stringify(before.canvasNodes) === JSON.stringify(after.canvasNodes)
        && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter)
      await ok('PATCH', `/api/shots/${savedShots[0].id}`, { duration: 4 })
      const restoreCheck = await canvasCheck(projectValue.id, [sceneValue.id])
      const restorePrepared = await canvasCommit(projectValue.id, [sceneValue.id], canvasPayload(restoreCheck, savedShots))
      const restored = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id],
        shot_ids: savedShots.map(shot => shot.id), mode: 'existing' })
      const restoredBody = restored.statusCode === 200 ? restored.json() : null
      return { expected: hasShotDurations
          ? 'first handoff 422 storyboard_production_shot_duration_changed with no acceptance/node/dispatch write; restore 4s handoff 200 verified'
          : 'old baseline may still report verified; recorded as an explicit red',
        actual: { hasShotDurations, preparedStatus: prepared.statusCode, currentDurations, firstHandoffStatus: handoff.statusCode,
          firstCode: code, firstDetail: detail, exactNewError, blockedWrites,
          restorePreparedStatus: restorePrepared.statusCode, restoreHandoffStatus: restored.statusCode, restoreAcceptance: restoredBody?.plan_acceptance,
          restoreDurations: restoredBody?.shots?.map(item => item.duration),
          savedTarget: savedParsed?.target_duration, savedSceneDurations: savedParsed?.scene_durations },
        pass: firstBlocked && blockedWrites && restored.statusCode === 200
          && restoredBody?.plan_acceptance?.status === 'verified'
          && JSON.stringify(restoredBody?.shots?.map(item => item.duration)) === JSON.stringify([4, 4]),
        details: { sceneId: sceneValue.id, shotIds: savedShots.map(shot => shot.id), originalDurations: [4, 4], currentDurations } }
    })
  }

  if (hasCredentialContract) {
    await scenario('reestimated-shot-duration-legal-handoff', '同场明确重新估时 5+4 保存后可以合法交接', async () => {
      const projectValue = await project('重新估时合法交接')
      const sceneValue = await scene(projectValue.id, '重新估时场', 8)
      const contextValue = await context(projectValue.id, [sceneValue.id])
      planningFixture = withStoryboardDirecting({ scenes: [{ scene_id: sceneValue.id, scene_duration: 9, shots: [replayShot(5), replayShot(4, '收束')] }] })
      const planningBody = { signature: contextValue.signature, scene_ids: [sceneValue.id], model_id: model.id, mode: 'update',
        duration_mode: 'reestimate', instructions: '', document_ids: [], skill_ids: [] }
      const planned = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/plan`, planningBody)
      const plannedBody = planned.statusCode === 200 ? planned.json() : null
      const commitScenes = plannedBody?.scenes?.map(({ scene_heading, ...scene }) => scene) || []
      const saved = plannedBody?.signature
        ? await commit(projectValue.id, { signature: plannedBody.signature }, commitScenes,
          { review_id: plannedBody.plan_credential_id, duration_mode: 'reestimate' })
        : { statusCode: 0 }
      const savedBody = saved.statusCode === 200 ? saved.json() : null
      let handoff = { statusCode: 0 }
      if (savedBody) {
        const check = await canvasCheck(projectValue.id, [sceneValue.id])
        await canvasCommit(projectValue.id, [sceneValue.id], canvasPayload(check, savedBody.shots))
        handoff = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id],
          shot_ids: savedBody.shots.map(shot => shot.id), mode: 'existing' })
      }
      const handoffBody = handoff.statusCode === 200 ? handoff.json() : null
      const sceneRow = one('SELECT duration FROM script_scenes WHERE id=?', sceneValue.id)
      return { expected: 'real plan/commit with duration_mode reestimate stores 9s 5+4 and handoff verified',
        actual: { planStatus: planned.statusCode, planBody: summarizeBody(planned), commitStatus: saved.statusCode,
          commitBody: summarizeBody(saved), sceneDuration: sceneRow?.duration,
          shotDurations: savedBody?.shots?.map(item => item.duration), handoffStatus: handoff.statusCode,
          handoffAcceptance: handoffBody?.plan_acceptance },
        pass: planned.statusCode === 200 && saved.statusCode === 200 && sceneRow?.duration === 9
          && JSON.stringify(savedBody?.shots?.map(item => item.duration)) === JSON.stringify([5, 4])
          && handoff.statusCode === 200 && handoffBody?.plan_acceptance?.status === 'verified'
          && handoffBody?.plan_acceptance?.duration_mode === 'reestimate',
        details: { sceneId: sceneValue.id } }
    })

    await scenario('lost-old-shot-update-and-production', '同场两枚旧镜头仅丢一枚时，更新与生产入口各自给出专用错误且不写脏数据', async () => {
      const projectValue = await project('丢失旧镜头负控')
      const sceneValue = await scene(projectValue.id, '两镜场', 8)
      const contextValue = await context(projectValue.id, [sceneValue.id])
      const candidate = workflowReplayStoryboardCandidate(contextValue.scenes)
      const evidence = credentialEvidence(projectValue, contextValue, candidate)
      const saved = await commit(projectValue.id, contextValue, candidate, { review_id: evidence.reviewId })
      if (saved.statusCode !== 200) return { expected: 'saved 8s 4+4', actual: { status: saved.statusCode, body: summarizeBody(saved) }, pass: false, details: {} }
      const savedShots = saved.json().shots || []
      // A real review issued while both old shots are present records both ids
      // in its target, so the later update can name the lost shot precisely.
      const reviewScenes = [{ scene_id: sceneValue.id, scene_duration: 8,
        shots: savedShots.map(shot => ({ shot_id: shot.id, title: shot.title, prompt: shot.prompt, image_prompt: shot.image_prompt,
          video_prompt: shot.video_prompt, audio_plan: shot.audio_plan, duration: shot.duration, start_state: shot.start_state,
          end_state: shot.end_state, cut_note: shot.cut_note })) }]
      const reviewContext = await context(projectValue.id, [sceneValue.id])
      const review = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/review`, { signature: reviewContext.signature,
        model_id: model.id, mode: 'update', instructions: '', duration_mode: 'preserve', document_ids: [], scenes: reviewScenes })
      const reviewBody = review.statusCode === 200 ? review.json() : null
      // Simulation boundary: DELETE /api/shots/:id requires a recycle preview flow
      // and cannot drop a single saved shot through the public API. Soft-delete the
      // row directly in the isolated test DB so both real endpoints observe it.
      run('UPDATE shots SET deleted_at=? WHERE id=?', new Date().toISOString(), savedShots[1].id)
      const updateContext = await context(projectValue.id, [sceneValue.id])
      const snapshotBefore = stateSnapshot(projectValue.id)
      const acceptancesBefore = all('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=?', projectValue.id).map(row => row.acceptance_id).sort()
      const dispatchedBefore = dispatchSnapshot()
      const update = await commit(projectValue.id, updateContext, reviewScenes, { review_id: reviewBody?.review_id })
      const updateBody = summarizeBody(update)
      const acceptancesMid = all('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=?', projectValue.id).map(row => row.acceptance_id).sort()
      const dispatchedMid = dispatchSnapshot()
      const snapshotMid = stateSnapshot(projectValue.id)
      const rowsAfterUpdate = all('SELECT id, deleted_at FROM shots WHERE project_id=? ORDER BY id', projectValue.id)
      const production = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id], mode: 'existing' })
      const productionBody = summarizeBody(production)
      const acceptancesAfter = all('SELECT acceptance_id FROM storyboard_plan_acceptances WHERE project_id=?', projectValue.id).map(row => row.acceptance_id).sort()
      const dispatchedAfter = dispatchSnapshot()
      const snapshotAfter = stateSnapshot(projectValue.id)
      const exactUpdate = update.statusCode === 409 && updateBody?.code === 'storyboard_target_shots_changed'
        && /已有镜头已变化|丢失/.test(updateBody?.detail || '')
      const exactProduction = production.statusCode === 409 && productionBody?.code === 'storyboard_production_shots_lost'
        && /原有镜头已丢失|回收站/.test(productionBody?.detail || '')
      const keptActive = rowsAfterUpdate.find(row => row.id === savedShots[0].id)?.deleted_at === null
      const lostRowKept = rowsAfterUpdate.find(row => row.id === savedShots[1].id)?.deleted_at != null
      return { expected: 'update 409 storyboard_target_shots_changed; production 409 storyboard_production_shots_lost; no new acceptance, no dispatch, both rows kept',
        actual: { reviewStatus: review.statusCode, reviewBody: summarizeBody(review), updateStatus: update.statusCode, updateCode: updateBody?.code, updateDetail: updateBody?.detail,
          exactUpdate, productionStatus: production.statusCode, productionCode: productionBody?.code, productionDetail: productionBody?.detail,
          exactProduction, acceptancesBefore, acceptancesMid, acceptancesAfter, dispatchedBefore, dispatchedMid, dispatchedAfter,
          updateStateStable: JSON.stringify(snapshotBefore) === JSON.stringify(snapshotMid),
          productionStateStable: JSON.stringify(snapshotMid) === JSON.stringify(snapshotAfter),
          rowsAfterUpdate, keptActive, lostRowKept },
        pass: exactUpdate && exactProduction
          && JSON.stringify(acceptancesBefore) === JSON.stringify(acceptancesMid)
          && JSON.stringify(acceptancesBefore) === JSON.stringify(acceptancesAfter)
          && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedMid)
          && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter)
          && rowsAfterUpdate.length === savedShots.length && keptActive && lostRowKept
          && JSON.stringify(snapshotBefore) === JSON.stringify(snapshotMid)
          && JSON.stringify(snapshotMid) === JSON.stringify(snapshotAfter),
        details: { sceneId: sceneValue.id, lostShotId: savedShots[1].id, keptShotId: savedShots[0].id } }
    })

    await scenario('two-scenes-missing-acceptance-409', '新式两场方案缺验收时部分选场 409，无关合法历史仍可交接', async () => {
      const projectValue = await project('缺验收两场')
      const first = await scene(projectValue.id, '第一场', 8)
      const second = await scene(projectValue.id, '第二场', 8)
      planningFixture = withStoryboardDirecting({ scenes: [
        { scene_id: first.id, scene_duration: 8, shots: [replayShot(4), replayShot(4, '收束')] },
        { scene_id: second.id, scene_duration: 8, shots: [replayShot(4), replayShot(4, '回头')] }] })
      const fullContext = await context(projectValue.id, [first.id, second.id])
      const planned = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/plan`, { signature: fullContext.signature,
        scene_ids: [first.id, second.id], model_id: model.id, mode: 'update', instructions: '', document_ids: [], skill_ids: [] })
      const plannedBody = planned.statusCode === 200 ? planned.json() : null
      const commitScenes = plannedBody?.scenes?.map(({ scene_heading, ...scene }) => scene) || []
      const saved = plannedBody?.signature
        ? await commit(projectValue.id, { signature: plannedBody.signature }, commitScenes, { review_id: plannedBody.plan_credential_id })
        : { statusCode: 0 }
      if (saved.statusCode !== 200) return { expected: 'saved two-scene plan', actual: { planStatus: planned.statusCode, savedStatus: saved.statusCode, savedBody: summarizeBody(saved) }, pass: false, details: {} }
      const savedShots = saved.json().shots || []
      const check = await canvasCheck(projectValue.id, [first.id, second.id])
      await canvasCommit(projectValue.id, [first.id, second.id], canvasPayload(check, savedShots))
      const complete = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [first.id, second.id], mode: 'existing' })
      // Unrelated legal history: a separate single-scene plan whose acceptance
      // and credential are absent is genuine legacy data, not a new-flow pass.
      const third = await scene(projectValue.id, '历史场次', 8)
      planningFixture = withStoryboardDirecting({ scenes: [{ scene_id: third.id, scene_duration: 8, shots: [replayShot(4), replayShot(4, '旧收束')] }] })
      const thirdContext = await context(projectValue.id, [third.id])
      const thirdPlan = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/plan`, { signature: thirdContext.signature,
        scene_ids: [third.id], model_id: model.id, mode: 'update', instructions: '', document_ids: [], skill_ids: [] })
      const thirdBody = thirdPlan.statusCode === 200 ? thirdPlan.json() : null
      const thirdScenes = thirdBody?.scenes?.map(({ scene_heading, ...scene }) => scene) || []
      const thirdSaved = thirdBody?.signature
        ? await commit(projectValue.id, { signature: thirdBody.signature }, thirdScenes, { review_id: thirdBody.plan_credential_id })
        : { statusCode: 0 }
      if (thirdSaved.statusCode === 200) {
        const thirdShots = thirdSaved.json().shots || []
        const thirdCheck = await canvasCheck(projectValue.id, [third.id])
        await canvasCommit(projectValue.id, [third.id], canvasPayload(thirdCheck, thirdShots))
      }
      // Simulation boundary: a saved acceptance disappears only through data
      // loss/migration, not a public API. Remove it directly in the isolated DB.
      run('DELETE FROM storyboard_plan_acceptances WHERE project_id=?', projectValue.id)
      if (thirdBody?.plan_credential_id) run('DELETE FROM storyboard_plan_credentials WHERE id=?', thirdBody.plan_credential_id)
      const before = stateSnapshot(projectValue.id)
      const partial = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [first.id], mode: 'existing' })
      const full = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [first.id, second.id], mode: 'existing' })
      const historical = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [third.id], mode: 'existing' })
      const after = stateSnapshot(projectValue.id)
      const historicalBody = historical.statusCode === 200 ? historical.json() : null
      const partialBody = summarizeBody(partial), fullBody = summarizeBody(full)
      return { expected: 'complete two-scene handoff verified before loss; after loss partial and full both 409 storyboard_production_acceptance_missing; unrelated legacy scene 200 legacy_unverified with no shot write',
        actual: { completeStatus: complete.statusCode, completeAcceptance: complete.statusCode === 200 ? complete.json().plan_acceptance : null,
          thirdPlanStatus: thirdPlan.statusCode, thirdSavedStatus: thirdSaved.statusCode,
          partialStatus: partial.statusCode, partialCode: partialBody?.code, partialDetail: partialBody?.detail,
          fullStatus: full.statusCode, fullCode: fullBody?.code,
          historicalStatus: historical.statusCode, historicalAcceptance: historicalBody?.plan_acceptance,
          shotsStable: JSON.stringify(before.shots) === JSON.stringify(after.shots) },
        pass: complete.statusCode === 200 && complete.json().plan_acceptance?.status === 'verified'
          && partial.statusCode === 409 && partialBody?.code === 'storyboard_production_acceptance_missing'
          && full.statusCode === 409 && fullBody?.code === 'storyboard_production_acceptance_missing'
          && historical.statusCode === 200 && historicalBody?.plan_acceptance?.status === 'legacy_unverified'
          && JSON.stringify(before.shots) === JSON.stringify(after.shots),
        details: { firstScene: first.id, secondScene: second.id, thirdScene: third.id } }
    })

    await scenario('two-separately-saved-plans-combined', '两场分别保存的方案可合选；丢镜与等总时长调整分别拒绝', async () => {
      const projectValue = await project('分别保存合选')
      const first = await scene(projectValue.id, 'A场', 8)
      const second = await scene(projectValue.id, 'B场', 8)
      const planA = await planAndSave(projectValue.id, first, 8, [replayShot(4), replayShot(4, 'A收束')])
      const planB = await planAndSave(projectValue.id, second, 8, [replayShot(4), replayShot(4, 'B收束')])
      if (planA.saved?.statusCode !== 200 || planB.saved?.statusCode !== 200) {
        return { expected: 'both scenes save separately', actual: { aPlan: planA.planned?.statusCode, aSaved: planA.saved?.statusCode,
          bPlan: planB.planned?.statusCode, bSaved: planB.saved?.statusCode }, pass: false, details: {} }
      }
      const aShots = planA.saved.json().shots, bShots = planB.saved.json().shots
      const check = await canvasCheck(projectValue.id, [first.id, second.id])
      await canvasCommit(projectValue.id, [first.id, second.id], canvasPayload(check, [...aShots, ...bShots]))
      const combined = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [first.id, second.id], mode: 'existing' })
      const combinedBody = combined.statusCode === 200 ? combined.json() : null
      const acceptance = combinedBody?.plan_acceptance
      // Losing one saved shot must be caught even though another saved plan also
      // covers this combined transfer.
      run('UPDATE shots SET deleted_at=? WHERE id=?', new Date().toISOString(), aShots[1].id)
      const beforeLost = stateSnapshot(projectValue.id)
      const lost = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [first.id, second.id], mode: 'existing' })
      const afterLost = stateSnapshot(projectValue.id)
      const lostBody = summarizeBody(lost)
      run('UPDATE shots SET deleted_at=NULL WHERE id=?', aShots[1].id)
      // The same total (3+5) is still a per-shot target change.
      run('UPDATE shots SET duration=3 WHERE id=?', aShots[0].id)
      run('UPDATE shots SET duration=5 WHERE id=?', aShots[1].id)
      const equalTotal = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [first.id, second.id], mode: 'existing' })
      const equalBody = summarizeBody(equalTotal)
      run('UPDATE shots SET duration=4 WHERE id=?', aShots[0].id)
      run('UPDATE shots SET duration=4 WHERE id=?', aShots[1].id)
      return { expected: 'two separately saved plans compose as verified with two scene judgments and no single credential; lost shot 409 shots_lost; equal-total 3+5 422 shot_duration_changed; rejected calls leave state stable',
        actual: { aPlan: planA.planned?.statusCode, aSaved: planA.saved?.statusCode, bPlan: planB.planned?.statusCode, bSaved: planB.saved?.statusCode,
          combinedStatus: combined.statusCode, combinedAcceptance: acceptance && { status: acceptance.status, sceneIds: acceptance.scene_ids,
            shotCount: acceptance.shot_ids?.length, credentialId: acceptance.credential_id, reviewStatus: acceptance.review_status,
            judgments: acceptance.scene_judgments?.length, verified: acceptance.verified_scene_ids },
          lostStatus: lost.statusCode, lostCode: lostBody?.code, lostStateStable: JSON.stringify(beforeLost) === JSON.stringify(afterLost),
          equalStatus: equalTotal.statusCode, equalCode: equalBody?.code, equalDetail: equalBody?.detail },
        pass: planA.saved?.statusCode === 200 && planB.saved?.statusCode === 200
          && combined.statusCode === 200 && acceptance?.status === 'verified'
          && acceptance?.scene_judgments?.length === 2 && acceptance?.credential_id === null && acceptance?.review_status === 'not_reviewed'
          && JSON.stringify([...acceptance.scene_ids].sort()) === JSON.stringify([first.id, second.id].sort())
          && acceptance?.shot_ids?.length === 4
          && lost.statusCode === 409 && lostBody?.code === 'storyboard_production_shots_lost'
          && JSON.stringify(beforeLost) === JSON.stringify(afterLost)
          && equalTotal.statusCode === 422 && equalBody?.code === 'storyboard_production_shot_duration_changed',
        details: { firstScene: first.id, secondScene: second.id, aShots: aShots.map(shot => shot.id) } }
    })

    await scenario('update-candidate-omits-existing-shot', '更新候选省略仍存在的既有镜头 ID 必须被拒绝且不写业务数据', async () => {
      const projectValue = await project('省略既有镜头')
      const sceneValue = await scene(projectValue.id, '省略场', 8)
      const seed = await planAndSave(projectValue.id, sceneValue, 8, [replayShot(4), replayShot(4, '收束')])
      if (seed.saved?.statusCode !== 200) return { expected: 'seed 4+4 save', actual: { plan: seed.planned?.statusCode, saved: seed.saved?.statusCode }, pass: false, details: {} }
      const shots = seed.saved.json().shots
      planningFixture = withStoryboardDirecting({ scenes: [{ scene_id: sceneValue.id, scene_duration: 8,
        shots: [{ ...replayShot(4), shot_id: shots[0].id }, replayShot(4, '新补镜')] }] })
      const updateContext = await context(projectValue.id, [sceneValue.id])
      const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
      const result = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/plan`, { signature: updateContext.signature,
        scene_ids: [sceneValue.id], model_id: model.id, mode: 'update', duration_mode: 'preserve', instructions: '', document_ids: [], skill_ids: [] })
      const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
      const body = summarizeBody(result), detail = body?.detail || '', code = body?.code
      return { expected: '422 with a retained-existing-shot diagnostic; shots/acceptances unchanged, no business write (model audit dispatch allowed)',
        actual: { status: result.statusCode, code, detail, shotsStable: JSON.stringify(before.shots) === JSON.stringify(after.shots),
          acceptanceStable: JSON.stringify(before.acceptances) === JSON.stringify(after.acceptances),
          preparationStable: JSON.stringify(before.preparations) === JSON.stringify(after.preparations),
          planRequestStable: JSON.stringify(before.planRequests) === JSON.stringify(after.planRequests),
          dispatchedBefore, dispatchedAfter },
        pass: result.statusCode === 422 && /不能删除|已有镜头 ID|保留本场所有已/.test(detail)
          && JSON.stringify(before.shots) === JSON.stringify(after.shots)
          && JSON.stringify(before.acceptances) === JSON.stringify(after.acceptances)
          && JSON.stringify(before.preparations) === JSON.stringify(after.preparations)
          && JSON.stringify(before.planRequests) === JSON.stringify(after.planRequests),
        details: { sceneId: sceneValue.id, existingShotIds: shots.map(shot => shot.id) } }
    })

    await scenario('physically-deleted-old-shot-production', '隔离库物理删除一枚旧镜头后生产入口必须报丢失', async () => {
      const projectValue = await project('物理删除旧镜头')
      const sceneValue = await scene(projectValue.id, '物理删除场', 8)
      const seed = await planAndSave(projectValue.id, sceneValue, 8, [replayShot(4), replayShot(4, '收束')])
      if (seed.saved?.statusCode !== 200) return { expected: 'seed 4+4 save', actual: { plan: seed.planned?.statusCode, saved: seed.saved?.statusCode }, pass: false, details: {} }
      const shots = seed.saved.json().shots
      const check = await canvasCheck(projectValue.id, [sceneValue.id])
      await canvasCommit(projectValue.id, [sceneValue.id], canvasPayload(check, shots))
      // Simulation boundary: public DELETE /api/shots/:id requires a recycle
      // preview, so remove the row physically in the isolated test DB.
      run('DELETE FROM shots WHERE id=?', shots[1].id)
      const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
      const result = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id], mode: 'existing' })
      const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
      const body = summarizeBody(result)
      return { expected: 'physical loss of one saved shot gives 409 storyboard_production_shots_lost with no new acceptance/dispatch and the remaining row kept',
        actual: { status: result.statusCode, code: body?.code, detail: body?.detail,
          acceptanceStable: JSON.stringify(before.acceptances) === JSON.stringify(after.acceptances),
          dispatchedBefore, dispatchedAfter, remaining: after.shots.length,
          rowsIncludingDeleted: all('SELECT id FROM shots WHERE project_id=?', projectValue.id).length },
        pass: result.statusCode === 409 && body?.code === 'storyboard_production_shots_lost'
          && /原有镜头已丢失|回收站/.test(body?.detail || '')
          && JSON.stringify(before.acceptances) === JSON.stringify(after.acceptances)
          && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter)
          && after.shots.length === 1,
        details: { sceneId: sceneValue.id, deletedShotId: shots[1].id } }
    })
  }

  await scenario('two-scenes-subset-old-signature', '两场原请求的子集不能借旧签名写入', async () => {
    const projectValue = await project('两场子集旧签名')
    const first = await scene(projectValue.id, '第一场', 8)
    const second = await scene(projectValue.id, '第二场', 8)
    const fullContext = await context(projectValue.id, [first.id, second.id])
    const fullCandidate = workflowReplayStoryboardCandidate(fullContext.scenes)
    const subset = fullCandidate.slice(0, 1)
    const subsetContext = await context(projectValue.id, [first.id, second.id])
    const subsetMismatch = fullCandidate.length === 2 && subset.length === 1
    const signatureUnchanged = subsetContext.signature === fullContext.signature
    const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
    const result = await commit(projectValue.id, fullContext, subset)
    const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
    const body = summarizeBody(result), detail = body?.detail || '', code = body?.code
    return { expected: '409 ai_source_conflict for a one-scene subset of a two-scene request: subsetMismatch true, signature unchanged, zero persistent writes and zero dispatch',
      actual: { status: result.statusCode, code, detail, subsetMismatch, signatureUnchanged,
        stateStable: JSON.stringify(before) === JSON.stringify(after), dispatchedBefore, dispatchedAfter },
      pass: result.statusCode === 409 && code === 'ai_source_conflict' && subsetMismatch && signatureUnchanged
        && JSON.stringify(before) === JSON.stringify(after) && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter),
      details: { originalSceneIds: fullContext.scenes.map(sceneValue => sceneValue.id), originalCandidateScenes: fullCandidate.length,
        originalSignature: fullContext.signature, subsetSceneIds: subset.map(sceneValue => sceneValue.scene_id) } }
  })

  await scenario('two-scenes-credential-resign-one', '拿两场规划凭据重签一场必须被专用目标/选场错误拒绝', async () => {
    const projectValue = await project('两场凭据重签一场')
    const first = await scene(projectValue.id, '第一场', 8)
    const second = await scene(projectValue.id, '第二场', 8)
    const fullContext = await context(projectValue.id, [first.id, second.id])
    const fullCandidate = workflowReplayStoryboardCandidate(fullContext.scenes)
    const subsetContext = await context(projectValue.id, [first.id])
    const subsetCandidate = workflowReplayStoryboardCandidate(subsetContext.scenes)
    if (!hasCredentialContract) {
      recordMissing('two-scenes-credential-resign-one', '拿两场规划凭据重签一场必须被专用目标/选场错误拒绝',
        'credential contract absent: the specific target/scene rejection cannot be observed', {
          originalSceneIds: fullContext.scenes.map(sceneValue => sceneValue.id), selectedSceneId: first.id })
      return
    }
    const full = credentialEvidence(projectValue, fullContext, fullCandidate)
    const evidence = credentialApi.retainStoryboardCredential({ projectId: projectValue.id, candidate: subsetCandidate, target: full.target,
      kind: 'draft', status: 'not_reviewed', report: { issues: [] }, modelId: model.id })
    const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
    const result = await commit(projectValue.id, subsetContext, subsetCandidate, { review_id: evidence.credential_id || evidence.review_id })
    const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
    const body = summarizeBody(result), detail = body?.detail || '', code = body?.code
    const specific = ['storyboard_target_scenes_changed', 'storyboard_candidate_scope_shrunk'].includes(code)
      || /原规划选场|部分场次|所选场次|范围/.test(detail)
    return { expected: '409/422 with storyboard_target_scenes_changed or explicit scene-scope detail; no write/dispatch',
      actual: { status: result.statusCode, code, detail, contract: 'credential-v1', specific,
        stateStable: JSON.stringify(before) === JSON.stringify(after), dispatchedBefore, dispatchedAfter },
      pass: [409, 422].includes(result.statusCode) && specific
        && JSON.stringify(before) === JSON.stringify(after) && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter),
      details: { originalSceneIds: fullContext.scenes.map(sceneValue => sceneValue.id), selectedSceneId: first.id,
        originalSignature: fullContext.signature, subsetSignature: subsetContext.signature } }
  })

  await scenario('two-scenes-subset-new-single-request', '同一两场任务改用重算子集签名后，用户真正发起的单场新请求仍可用', async () => {
    if (!hasCredentialContract) {
      recordMissing('two-scenes-subset-new-single-request', '同一两场任务改用重算子集签名后，用户真正发起的单场新请求仍可用',
        'credential contract absent: the single-scene target/acceptance assertion cannot be observed')
      return
    }
    const projectValue = await project('单场新请求')
    const first = await scene(projectValue.id, '第一场', 8)
    const second = await scene(projectValue.id, '第二场', 8)
    const fullContext = await context(projectValue.id, [first.id, second.id])
    const fullCandidate = workflowReplayStoryboardCandidate(fullContext.scenes)
    const subsetContext = await context(projectValue.id, [first.id])
    const candidate = workflowReplayStoryboardCandidate(subsetContext.scenes)
    const review = seedReview(projectValue, subsetContext, candidate)
    const dispatchedBefore = dispatchSnapshot()
    const result = await commit(projectValue.id, subsetContext, candidate, { review_id: review.reviewId })
    const dispatchedAfter = dispatchSnapshot()
    const rows = all('SELECT source_scene_id FROM shots WHERE project_id=? ORDER BY position', projectValue.id)
    const shots = rows.length, secondShots = rows.filter(row => row.source_scene_id === second.id).length
    const snapshot = stateSnapshot(projectValue.id)
    const credentialTarget = snapshot.credentials[0]?.target
    const acceptance = snapshot.acceptances[0]?.payload
    const scopedCorrectly = credentialTarget && JSON.stringify(credentialTarget.scene_ids) === JSON.stringify([first.id])
      && acceptance && JSON.stringify(acceptance.scene_ids) === JSON.stringify([first.id])
      && acceptance.original_target && JSON.stringify(acceptance.original_target.scene_ids) === JSON.stringify([first.id])
    return { expected: '200, only the explicitly selected single scene gets shots; credential/acceptance target only that scene', actual: { status: result.statusCode, shots, secondShots,
      dispatchedBefore, dispatchedAfter, contract: hasCredentialContract ? 'credential-v1' : 'legacy', credentialSceneIds: credentialTarget?.scene_ids, acceptanceSceneIds: acceptance?.scene_ids },
      pass: result.statusCode === 200 && shots === 2 && secondShots === 0 && scopedCorrectly
        && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter),
      details: { originalSceneIds: fullContext.scenes.map(sceneValue => sceneValue.id), originalCandidateScenes: fullCandidate.length,
        originalSignature: fullContext.signature, selectedSceneId: first.id, subsetSignature: subsetContext.signature } }
  })

  await scenario('reversed-scene-id-alignment', '候选逆序时仍按 scene_id 对齐镜头', async () => {
    const projectValue = await project('逆序对齐')
    const first = await scene(projectValue.id, '第一场', 8)
    const second = await scene(projectValue.id, '第二场', 8)
    const contextValue = await context(projectValue.id, [second.id, first.id])
    const candidate = workflowReplayStoryboardCandidate(contextValue.scenes).reverse()
    const review = seedReview(projectValue, contextValue, candidate)
    const dispatchedBefore = dispatchSnapshot()
    const result = await commit(projectValue.id, contextValue, candidate, { review_id: review.reviewId })
    const dispatchedAfter = dispatchSnapshot()
    const rows = all('SELECT source_scene_id, title FROM shots WHERE project_id=? ORDER BY position', projectValue.id)
    const ordered = contextValue.scenes.map(sceneValue => sceneValue.id)
    const expected = ordered.flatMap(id => [id, id])
    return { expected: '200 and every shot follows scene_id, not candidate array order', actual: { status: result.statusCode, sourceSceneIds: rows.map(row => row.source_scene_id), dispatchedBefore, dispatchedAfter },
      pass: result.statusCode === 200 && JSON.stringify(rows.map(row => row.source_scene_id)) === JSON.stringify(expected)
        && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter),
      details: { selectionOrder: [second.id, first.id], contextOrder: ordered } }
  })

  await scenario('duplicate-submit-barrier', '相同 request_id 并发重复提交只写一次', async () => {
    const projectValue = await project('重复提交')
    const sceneValue = await scene(projectValue.id, '重复提交场次', 8)
    const contextValue = await context(projectValue.id, [sceneValue.id])
    const candidate = workflowReplayStoryboardCandidate(contextValue.scenes)
    const review = seedReview(projectValue, contextValue, candidate)
    const requestId = randomUUID()
    const payload = { signature: contextValue.signature, request_id: requestId, mode: 'update', instructions: '', duration_mode: 'preserve',
      scenes: candidate, review_id: review.reviewId }
    const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
    let release
    const barrier = new Promise(resolve => { release = resolve })
    const start = () => barrier.then(() => inject('POST', `/api/projects/${projectValue.id}/script/storyboard/commit`, payload))
    const pair = Promise.all([start(), start()])
    release()
    const [left, right] = await pair
    const bodies = [left.json(), right.json()]
    const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
    const shots = after.shots.length, requests = after.planRequests.length
    return { expected: 'both calls return 200, exactly one receipt replay, two shots and one plan request; no model dispatch', actual: { statuses: [left.statusCode, right.statusCode], replayed: bodies.map(body => body.replayed), shots, requests, dispatchedBefore, dispatchedAfter },
      pass: left.statusCode === 200 && right.statusCode === 200 && bodies.filter(body => body.replayed === true).length === 1
        && shots === 2 && requests === 1 && before.shots.length === 0 && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter),
      details: { requestId, contract: review.contract } }
  })

  await scenario('stale-page-confirmation', '旧页面签名在并发编辑后不得写入', async () => {
    const projectValue = await project('旧页面确认')
    const first = await scene(projectValue.id, '第一场', 8)
    const second = await scene(projectValue.id, '第二场', 8)
    const contextValue = await context(projectValue.id, [first.id, second.id])
    const candidate = workflowReplayStoryboardCandidate(contextValue.scenes)
    const review = seedReview(projectValue, contextValue, candidate)
    await ok('PATCH', `/api/script-scenes/${first.id}`, { action: '旧页面确认期间的并发编辑' })
    const editedContext = await context(projectValue.id, [first.id, second.id])
    const signatureChanged = editedContext.signature !== contextValue.signature
    const editedSceneAction = one('SELECT action FROM script_scenes WHERE id=?', first.id)?.action === '旧页面确认期间的并发编辑'
    const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
    const result = await commit(projectValue.id, contextValue, candidate, { review_id: review.reviewId })
    const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
    const body = summarizeBody(result), detail = body?.detail || '', code = body?.code
    return { expected: '409 ai_source_conflict after a real scene edit: signature changed, edited action persisted, zero persistent writes',
      actual: { status: result.statusCode, code, detail, signatureChanged, editedSceneAction,
        stateStable: JSON.stringify(before) === JSON.stringify(after), dispatchedBefore, dispatchedAfter },
      pass: result.statusCode === 409 && code === 'ai_source_conflict' && signatureChanged && editedSceneAction
        && JSON.stringify(before) === JSON.stringify(after) && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter),
      details: { editedSceneId: first.id, contract: review.contract } }
  })

  await scenario('explicit-delete-confirmation', '明确删除场次后旧确认不得复活或写入画布', async () => {
    const projectValue = await project('明确删除')
    const sceneValue = await scene(projectValue.id, '会删除的场次', 8)
    const shot = await ok('POST', `/api/projects/${projectValue.id}/shots`, { title: '删除前镜头', prompt: '人物进入画面', duration: 8, source_scene_id: sceneValue.id })
    const check = await canvasCheck(projectValue.id, [sceneValue.id])
    const payload = canvasPayload(check, [shot])
    await ok('DELETE', `/api/script-scenes/${sceneValue.id}`)
    const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
    const result = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
    const body = summarizeBody(result), detail = body?.detail || '', code = body?.code
    const orphan = one('SELECT source_scene_id FROM shots WHERE project_id=? AND id=?', projectValue.id, shot.id)
    return { expected: '404/409/422 with a recognized missing-scene code/detail, zero persistent writes, deleted scene does not reattach the shot',
      actual: { status: result.statusCode, code, detail, stateStable: JSON.stringify(before) === JSON.stringify(after), dispatchedBefore, dispatchedAfter, orphan },
      pass: [404, 409, 422].includes(result.statusCode) && ['ai_output_contract', 'storyboard_target_scenes_changed', 'storyboard_production_scope_changed'].includes(code)
        && /不属于当前项目|重复|场次|scope/.test(detail) && JSON.stringify(before) === JSON.stringify(after)
        && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter) && (!orphan || orphan.source_scene_id === null),
      details: { sceneId: sceneValue.id, shotId: shot.id } }
  })

  await scenario('expired-canvas-confirmation', '过期画布签名必须按业务码拒绝且零持久写入', async () => {
    const projectValue = await project('过期画布确认')
    const sceneValue = await scene(projectValue.id, '会变化的场次', 8)
    const shot = await ok('POST', `/api/projects/${projectValue.id}/shots`, { title: '过期镜头', prompt: '人物进入画面', duration: 8, source_scene_id: sceneValue.id })
    const check = await canvasCheck(projectValue.id, [sceneValue.id])
    const payload = canvasPayload(check, [shot])
    await ok('PATCH', `/api/script-scenes/${sceneValue.id}`, { action: '画布确认期间被修改' })
    const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
    const result = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
    const body = summarizeBody(result), detail = body?.detail || '', code = body?.code
    return { expected: '409 with a stale-source business code and zero persistent writes', actual: { status: result.statusCode, code, detail,
      stateStable: JSON.stringify(before) === JSON.stringify(after), dispatchedBefore, dispatchedAfter },
      pass: result.statusCode === 409 && ['ai_source_conflict', 'storyboard_target_source_changed'].includes(code)
        && /更新|过期/.test(detail) && JSON.stringify(before) === JSON.stringify(after)
        && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter),
      details: { sceneId: sceneValue.id, shotId: shot.id } }
  })

  await scenario('canvas-transaction-failure', '真实事务失败必须整体回滚且不留下成功回执', async () => {
    const projectValue = await project('事务失败')
    const sceneValue = await scene(projectValue.id, '事务场次', 8)
    const shot = await ok('POST', `/api/projects/${projectValue.id}/shots`, { title: '事务镜头', prompt: '人物进入画面', duration: 8, source_scene_id: sceneValue.id })
    const check = await canvasCheck(projectValue.id, [sceneValue.id])
    const payload = canvasPayload(check, [shot])
    const before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
    const trigger = 'offline_fail_' + randomUUID().replaceAll('-', '')
    run(`CREATE TRIGGER ${trigger} BEFORE INSERT ON script_canvas_preparations BEGIN SELECT RAISE(ABORT, 'offline replay forced canvas write failure'); END`)
    let result
    try {
      result = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    } finally {
      run(`DROP TRIGGER ${trigger}`)
    }
    const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
    const profiles = (one('SELECT COUNT(*) AS total FROM visual_profiles WHERE project_id=?', projectValue.id)).total
    return { expected: 'HTTP >=500, all profile/preparation/receipt writes rolled back, no model dispatch', actual: { status: result.statusCode,
      stateStable: JSON.stringify(before) === JSON.stringify(after), profiles, dispatchedBefore, dispatchedAfter },
      pass: result.statusCode >= 500 && JSON.stringify(before) === JSON.stringify(after) && profiles === 0
        && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter),
      details: { trigger, originalShotId: shot.id } }
  })

  await scenario('visual-profile-first-write-rollback-replay', '非空视觉档案首写成功、事务失败回滚，重复重放不新增或改写', async () => {
    const projectValue = await project('视觉档案首写回滚')
    const sceneValue = await scene(projectValue.id, '视觉场次', 8)
    const shot = await ok('POST', `/api/projects/${projectValue.id}/shots`, { title: '视觉镜头', prompt: '林晚站在站台左侧',
      image_prompt: '林晚正面开镜', video_prompt: '林晚向前走', duration: 8, source_scene_id: sceneValue.id })
    const check = await canvasCheck(projectValue.id, [sceneValue.id])
    const payload = visualProfilePayload(check, sceneValue, shot)
    const trigger = 'offline_profile_fail_' + randomUUID().replaceAll('-', '')
    run(`CREATE TRIGGER ${trigger} BEFORE INSERT ON script_canvas_preparations BEGIN SELECT RAISE(ABORT, 'offline replay forced visual profile failure'); END`)
    let failed
    try { failed = await canvasCommit(projectValue.id, [sceneValue.id], payload) } finally { run(`DROP TRIGGER ${trigger}`) }
    const afterFailure = stateSnapshot(projectValue.id)
    const first = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    const firstBody = first.statusCode === 200 ? first.json() : {}
    const afterFirst = stateSnapshot(projectValue.id)
    const replay = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    const replayBody = replay.statusCode === 200 ? replay.json() : {}
    const afterReplay = stateSnapshot(projectValue.id)
    const profileRows = all('SELECT id, definition, view_requirements FROM visual_profiles WHERE project_id=?', projectValue.id)
    const sceneBindings = all('SELECT profile_id FROM scene_visual_bindings WHERE scene_id=?', sceneValue.id)
    const shotBindings = all('SELECT profile_id, usage FROM shot_visual_bindings WHERE shot_id=?', shot.id)
    const receipt = receiptCount(projectValue.id)
    // Reconcile the response counter with the actual row delta. A replay may
    // echo the original receipt count; it must never claim a new row when the
    // persisted profile count did not change.
    const actualNewProfiles = afterReplay.visualProfiles.length - afterFirst.visualProfiles.length
    const reportedNewProfiles = replayBody.created_profiles
    const counterSemantics = reportedNewProfiles === 0 ? 'zero_new_rows'
      : reportedNewProfiles === firstBody.created_profiles ? 'echoed_original_receipt_count' : 'unexpected_count'
    return { expected: 'transaction failure rolls back everything; first write creates exactly one profile/binding/receipt; replay persists zero new rows and its created_profiles is either 0 or the echoed original receipt count',
      actual: { failureStatus: failed.statusCode, failedProfiles: afterFailure.visualProfiles.length, firstStatus: first.statusCode,
        firstCreatedProfiles: firstBody.created_profiles, firstProfiles: afterFirst.visualProfiles.length, replayStatus: replay.statusCode,
        replayCreatedProfiles: reportedNewProfiles, replayProfiles: afterReplay.visualProfiles.length, actualNewProfiles,
        counterSemantics, receipt, profileRows, sceneBindings, shotBindings },
      pass: failed.statusCode >= 500 && afterFailure.visualProfiles.length === 0 && afterFailure.shotBindings.length === 0
        && first.statusCode === 200 && firstBody.created_profiles === 1 && afterFirst.visualProfiles.length === 1
        && replay.statusCode === 200 && afterReplay.visualProfiles.length === 1 && actualNewProfiles === 0
        && counterSemantics !== 'unexpected_count'
        && JSON.stringify(afterFirst.visualProfiles) === JSON.stringify(afterReplay.visualProfiles)
        && JSON.stringify(afterFirst.sceneBindings) === JSON.stringify(afterReplay.sceneBindings)
        && JSON.stringify(afterFirst.shotBindings) === JSON.stringify(afterReplay.shotBindings)
        && JSON.stringify(afterFirst.preparations) === JSON.stringify(afterReplay.preparations) && receipt === 1,
      details: { sceneId: sceneValue.id, shotId: shot.id } }
  })

  await scenario('canvas-receipt-loss-replay', '成功后回执丢失的重试必须返回原结果且不重复写', async () => {
    const projectValue = await project('回执丢失')
    const sceneValue = await scene(projectValue.id, '回执场次', 8)
    const shot = await ok('POST', `/api/projects/${projectValue.id}/shots`, { title: '回执镜头', prompt: '人物进入画面', duration: 8, source_scene_id: sceneValue.id })
    const check = await canvasCheck(projectValue.id, [sceneValue.id])
    const payload = canvasPayload(check, [shot])
    const first = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    if (first.statusCode !== 200) return { expected: '200 then replay', actual: { status: first.statusCode, body: summarizeBody(first) }, pass: false, details: {} }
    const firstBody = first.json(), before = stateSnapshot(projectValue.id), dispatchedBefore = dispatchSnapshot()
    const second = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    const secondBody = second.statusCode === 200 ? second.json() : null
    const after = stateSnapshot(projectValue.id), dispatchedAfter = dispatchSnapshot()
    return { expected: 'both calls 200, same shot IDs, identical persistent state and no new dispatch', actual: { statuses: [first.statusCode, second.statusCode],
      secondShotIds: secondBody?.shots?.map(item => item.id), stateStable: JSON.stringify(before) === JSON.stringify(after), dispatchedBefore, dispatchedAfter },
      pass: second.statusCode === 200 && JSON.stringify(secondBody.shots.map(item => item.id)) === JSON.stringify(firstBody.shots.map(item => item.id))
        && JSON.stringify(before) === JSON.stringify(after) && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter),
      details: { originalShotId: shot.id } }
  })

  await scenario('references-ready-zero-dispatch', '参考已齐后的复查和交接不新增文本、图像或视频派发', async () => {
    if (!hasCredentialContract) {
      recordMissing('references-ready-zero-dispatch', '参考已齐后的复查和交接不新增文本、图像或视频派发',
        'credential contract absent: verified plan acceptance cannot be observed')
      return
    }
    const projectValue = await project('参考已齐')
    const sceneValue = await scene(projectValue.id, '参考已齐场次', 8)
    const contextValue = await context(projectValue.id, [sceneValue.id])
    const candidate = workflowReplayStoryboardCandidate(contextValue.scenes)
    const review = seedReview(projectValue, contextValue, candidate)
    const storyboard = await commit(projectValue.id, contextValue, candidate, { review_id: review.reviewId })
    if (storyboard.statusCode !== 200) return { expected: 'planned storyboard', actual: { status: storyboard.statusCode, body: summarizeBody(storyboard) }, pass: false, details: {} }
    const check = await canvasCheck(projectValue.id, [sceneValue.id])
    const payload = canvasPayload(check, storyboard.json().shots)
    const committed = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    if (committed.statusCode !== 200) return { expected: 'cached references', actual: { status: committed.statusCode, body: summarizeBody(committed) }, pass: false, details: {} }
    const dispatchedBefore = dispatches(), jobsBefore = (one('SELECT COUNT(*) AS total FROM jobs WHERE project_id=?', projectValue.id)).total
    const stateBefore = stateSnapshot(projectValue.id)
    const ready = await canvasCheck(projectValue.id, [sceneValue.id])
    const handoff = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id], mode: 'existing' })
    const dispatchedAfter = dispatches(), jobsAfter = (one('SELECT COUNT(*) AS total FROM jobs WHERE project_id=?', projectValue.id)).total
    const stateAfter = stateSnapshot(projectValue.id)
    const handoffBody = handoff.statusCode === 200 ? handoff.json() : null
    const acceptance = handoffBody?.plan_acceptance
    const acceptanceOk = acceptance && acceptance.status === 'verified'
      && acceptance.duration_mode === 'preserve' && acceptance.credential_id
    return { expected: 'needs_analysis empty, no text/image/video/job increase, verified plan acceptance on new contract', actual: {
      needsAnalysis: ready.needs_analysis, dispatchedBefore, dispatchedAfter, jobsBefore, jobsAfter, stateStable: JSON.stringify(stateBefore) === JSON.stringify(stateAfter),
      handoffStatus: handoff.statusCode, acceptance: acceptance ? { status: acceptance.status, duration_mode: acceptance.duration_mode, credential_id: acceptance.credential_id } : null },
      pass: ready.needs_analysis.length === 0 && JSON.stringify(dispatchedBefore) === JSON.stringify(dispatchedAfter) && jobsBefore === jobsAfter
        && handoff.statusCode === 200 && JSON.stringify(stateBefore) === JSON.stringify(stateAfter) && acceptanceOk,
      details: { sceneId: sceneValue.id, contract: hasCredentialContract ? 'credential-v1' : 'legacy' } }
  })
  await scenario('handoff-preflight-signature', '新式交接先预检取 handoff_signature，缺失/旧签名被拒且零副作用', async () => {
    if (!hasCredentialContract || !handoffPreflightCapability) {
      recordMissing('handoff-preflight-signature', '新式交接先预检取 handoff_signature，缺失/旧签名被拒且零副作用',
        'handoff_signature capability absent: preflight/formal confirmation cannot be observed')
      return
    }
    const projectValue = await project('预检签名交接')
    const sceneValue = await scene(projectValue.id, '预检签名场', 8)
    planningFixture = withStoryboardDirecting({ scenes: [{ scene_id: sceneValue.id, scene_duration: 8,
      shots: [replayShot(4), replayShot(4, '收束')] }] })
    const planContext = await context(projectValue.id, [sceneValue.id])
    const planned = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/plan`, { signature: planContext.signature,
      scene_ids: [sceneValue.id], model_id: model.id, mode: 'redesign', duration_mode: 'preserve', instructions: '', document_ids: [], skill_ids: [] })
    const plannedBody = planned.statusCode === 200 ? planned.json() : null
    const planScenes = plannedBody?.scenes?.map(({ scene_heading, ...scene }) => scene) || []
    const designId = randomUUID()
    const saved = plannedBody?.signature
      ? await commit(projectValue.id, { signature: plannedBody.signature }, planScenes,
        { review_id: plannedBody.plan_credential_id, save_only: true, mode: 'redesign', request_id: designId })
      : { statusCode: 0 }
    if (saved.statusCode !== 200) return { expected: 'saved pending redesign', actual: { plan: planned.statusCode, saved: saved.statusCode, body: summarizeBody(saved) }, pass: false, details: {} }
    const savedBody = saved.json()
    const shots = savedBody.shots || []
    const check = await canvasCheck(projectValue.id, [sceneValue.id])
    await canvasCommit(projectValue.id, [sceneValue.id], canvasPayload(check, shots))
    const beforePreflight = stateSnapshot(projectValue.id)
    const preflight = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id], design_id: designId, mode: 'existing', preflight: true })
    const preflightBody = preflight.statusCode === 200 ? preflight.json() : null
    const signature = preflightBody?.handoff_signature
    const afterPreflight = stateSnapshot(projectValue.id)
    if (preflight.statusCode !== 200 || typeof signature !== 'string' || !/^[a-f0-9]{64}$/.test(signature)) {
      return { expected: 'preflight returns a 64-hex handoff_signature without creating a canvas',
        actual: { status: preflight.statusCode, signature: signature ?? null, body: summarizeBody(preflight),
          stateStable: JSON.stringify(beforePreflight) === JSON.stringify(afterPreflight) }, pass: false,
        details: { missingCapability: true, sceneId: sceneValue.id } }
    }
    const missing = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id], design_id: designId, mode: 'existing', preflight: false })
    const missingBody = summarizeBody(missing)
    const stale = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id], design_id: designId, mode: 'existing', preflight: false, handoff_signature: '0'.repeat(64) })
    const staleBody = summarizeBody(stale)
    const afterRejected = stateSnapshot(projectValue.id)
    const confirm = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id], design_id: designId, mode: 'existing', preflight: false, handoff_signature: signature })
    const confirmBody = confirm.statusCode === 200 ? confirm.json() : null
    const afterConfirm = stateSnapshot(projectValue.id)
    const missingExact = missing.statusCode === 409 && missingBody?.code === 'storyboard_production_confirmation_required'
    const staleExact = stale.statusCode === 409 && staleBody?.code === 'storyboard_production_handoff_changed'
    const preflightSideEffectFree = JSON.stringify(beforePreflight.designs) === JSON.stringify(afterPreflight.designs)
      && JSON.stringify(beforePreflight.canvases) === JSON.stringify(afterPreflight.canvases)
      && JSON.stringify(beforePreflight.canvasNodes) === JSON.stringify(afterPreflight.canvasNodes)
    const rejectionsSideEffectFree = JSON.stringify(afterPreflight.designs) === JSON.stringify(afterRejected.designs)
      && JSON.stringify(afterPreflight.canvases) === JSON.stringify(afterRejected.canvases)
      && JSON.stringify(afterPreflight.canvasNodes) === JSON.stringify(afterRejected.canvasNodes)
    const confirmWrote = afterConfirm.canvases.length === afterRejected.canvases.length + 1
    const designPending = afterConfirm.designs.find(design => design.id === designId)?.canvas_pending
    return { expected: 'preflight returns 64-hex signature without canvas side effects; missing/stale signature 409 with specific codes and no canvas/write; correct signature 200 verified and creates the pending canvas',
      actual: { preflightStatus: preflight.statusCode, signature, preflightSideEffectFree, missingStatus: missing.statusCode,
        missingCode: missingBody?.code, staleStatus: stale.statusCode, staleCode: staleBody?.code, rejectionsSideEffectFree,
        confirmStatus: confirm.statusCode, confirmAcceptance: confirmBody?.plan_acceptance?.status, confirmWrote, designPending,
        canvasCounts: [afterRejected.canvases.length, afterConfirm.canvases.length], preparedStatus: 200 },
      pass: missingExact && staleExact && preflightSideEffectFree && rejectionsSideEffectFree
        && confirm.statusCode === 200 && confirmBody?.plan_acceptance?.status === 'verified' && confirmWrote && designPending === 0,
      details: { sceneId: sceneValue.id, designId } }
  })

  const harnessPolicy = { allowed: new Set(['storyboard_snapshot_unknown']), required: ['storyboard_snapshot_unknown'] }
  const inventoryMissing = inventoryDiff(expectedScenarios, expectedScenarios.filter(id => id !== 'fixed-duration-review'))
  const inventoryDuplicate = inventoryDiff(expectedScenarios, [...expectedScenarios, 'fixed-duration-review'])
  const inventoryExtra = inventoryDiff(expectedScenarios, [...expectedScenarios, 'extra-scenario'])
  const harness = {
    missingScenarioDetected: inventoryMissing.missing.length === 1 && inventoryMissing.missing[0] === 'fixed-duration-review',
    duplicateScenarioDetected: inventoryDuplicate.duplicates.includes('fixed-duration-review'),
    extraScenarioDetected: inventoryExtra.extra.includes('extra-scenario'),
    foreignUnknownRejected: !unknownPolicyOk(['storyboard_snapshot_unknown', 'provider_rejected'], harnessPolicy)
      && unknownPolicyOk(['storyboard_snapshot_unknown'], harnessPolicy),
    wrongBusinessCodeRejected: !businessCodeMatches({ statusCode: 422, code: 'ai_source_conflict' },
      { statusCode: 422, code: 'storyboard_production_shot_duration_changed' }),
    rightBusinessCodeAccepted: businessCodeMatches({ statusCode: 422, code: 'storyboard_production_shot_duration_changed' },
      { statusCode: 422, code: 'storyboard_production_shot_duration_changed' }),
  }
  record('harness-negative-controls', '测试口径自检', 'missing/duplicate/extra/foreign unknown/wrong business code are rejected by the same predicates',
    { ...harness }, Object.values(harness).every(Boolean))
} finally {
  await app.close()
  db.close()
  await rm(dataDir, { recursive: true, force: true })
}

const initialInventory = inventoryDiff(expectedScenarios, records.map(record => record.id))
for (const id of initialInventory.missing) records.push({ id, title: 'expected scenario did not execute', expected: 'executed and asserted',
  actual: { missing: hasCredentialContract ? 'scenario skipped an assertion' : 'credential/duration capability absent in this product tree' }, verdict: 'missing', details: {} })
// Recompute from the final records so duplicates/extra and report.inventory are
// consistent with the emitted records; `missing` verdicts stay in the missing list.
const inventory = inventoryDiff(expectedScenarios, records.map(record => record.id))
console.log(JSON.stringify({ mode: strict ? 'strict' : 'report', total: records.length,
  passed: records.filter(record => record.verdict === 'pass').length,
  failed: records.filter(record => record.verdict === 'fail').map(record => record.id),
  missing: records.filter(record => record.verdict === 'missing').map(record => record.id),
  inventory, records }, null, 2))
const inventoryBad = inventory.missing.length > 0 || inventory.duplicates.length > 0 || inventory.extra.length > 0
if (strict && (inventoryBad || records.some(record => record.verdict !== 'pass'))) process.exitCode = 1
else process.exitCode = 0
