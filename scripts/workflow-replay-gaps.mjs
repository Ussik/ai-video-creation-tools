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
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const strict = process.argv.includes('--strict')
const dataDir = await mkdtemp(join(tmpdir(), 'workflow-replay-contract-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { buildApp } = await import('../backend/src/app.js')
const { all, db, one, run } = await import('../backend/src/infrastructure/database/db.js')
const { retainCandidateReview } = await import('../backend/src/modules/generation/candidate-review-evidence.js')
const { workflowReplayCoverage, workflowReplayStoryboardCandidate } = await import('../backend/test/fixtures/workflow-replay.js')

const app = buildApp()
const calls = []
const response = value => Response.json({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: 'stop' }] })
globalThis.fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body))
  const name = body.response_format?.json_schema?.name
  calls.push(name || 'unknown')
  if (name === 'storyboard_directing_review') return response({ issues: [] })
  throw new Error(`unexpected provider request: ${name || 'unknown'}`)
}
const inject = (method, url, payload) => app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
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
const receiptCount = projectId => {
  if (!one("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='model_unit_checkpoints'")) return 0
  return one('SELECT COUNT(*) AS total FROM model_unit_checkpoints WHERE project_id=? AND namespace=?', projectId, 'canvas-reference-commits').total
}
const records = []

async function project(name) {
  return ok('POST', '/api/projects', { name })
}
async function scene(projectId, heading, duration = 8) {
  return ok('POST', `/api/projects/${projectId}/script/scenes`, { heading, episode_number: 1, action: `${heading}的动作`, duration })
}
async function context(projectId, sceneIds) {
  return ok('POST', `/api/projects/${projectId}/script/storyboard/context`, { scene_ids: sceneIds })
}
function seedReview(projectId, candidate, signature) {
  return retainCandidateReview({ projectId, family: 'storyboard', candidate, source: signature, modelId: model.id, status: 'passed',
    report: { report: { issues: [] }, repair_history: { attempted: [] } } })
}
async function commit(projectId, contextValue, candidate, extra = {}) {
  return inject('POST', `/api/projects/${projectId}/script/storyboard/commit`, { signature: contextValue.signature, request_id: randomUUID(),
    mode: 'update', instructions: '', duration_mode: 'preserve', scenes: candidate, ...extra })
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
function record(id, title, expected, actual, pass, details = {}) {
  records.push({ id, title, expected, actual, verdict: pass ? 'pass' : 'fail', details })
}
async function scenario(id, title, runScenario) {
  try {
    const observation = await runScenario()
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
    const result = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/review`, { signature: contextValue.signature,
      model_id: model.id, mode: 'update', instructions: '', duration_mode: 'preserve', document_ids: [], scenes: candidate })
    const body = bodyOf(result), shots = (one('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', projectValue.id)).total
    const reason = JSON.stringify(summarizeBody(result))
    return { expected: '422 with a fixed-duration business reason and no shot write', actual: { status: result.statusCode, reason },
      pass: result.statusCode === 422 && /保留原时长|固定时长|时长/.test(reason) && shots === 0,
      details: { sceneId: sceneValue.id, candidateTotal: 9, originalTotal: 8, shots } }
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
      const review = seedReview(projectValue.id, candidate, contextValue.signature)
      const result = await commit(projectValue.id, contextValue, candidate, { save_only: saveOnly, review_id: review.review_id })
      const shots = (one('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', projectValue.id)).total
      const requests = (one('SELECT COUNT(*) AS total FROM shot_plan_requests WHERE project_id=?', projectValue.id)).total
      let handoff = null
      if (result.statusCode === 200 && saveOnly) {
        const handoffResult = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id], mode: 'existing' })
        handoff = { status: handoffResult.statusCode, body: summarizeBody(handoffResult) }
      }
      const reason = JSON.stringify(summarizeBody(result))
      return { expected: '422 with a fixed-duration business reason, zero shots and zero handoff', actual: { status: result.statusCode, reason, shots, requests, handoff },
        pass: result.statusCode === 422 && /保留原时长|固定时长|时长/.test(reason) && shots === 0 && requests === 0 && !handoff,
        details: { sceneId: sceneValue.id, originalTotal: 8, candidateTotal: 9 } }
    })
  }

  await scenario('two-scenes-subset-old-signature', '两场原请求的子集不能借旧签名写入', async () => {
    const projectValue = await project('两场子集旧签名')
    const first = await scene(projectValue.id, '第一场', 8)
    const second = await scene(projectValue.id, '第二场', 8)
    const fullContext = await context(projectValue.id, [first.id, second.id])
    const fullCandidate = workflowReplayStoryboardCandidate(fullContext.scenes)
    const subset = fullCandidate.slice(0, 1)
    const result = await commit(projectValue.id, fullContext, subset)
    const shots = (one('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', projectValue.id)).total
    const reason = JSON.stringify(bodyOf(result))
    return { expected: '409/422 with a stale-scope or missing-scene reason, no writes; original two-scene request retained in this report',
      actual: { status: result.statusCode, reason, shots }, pass: [409, 422].includes(result.statusCode) && /已更新|重新规划|缺少场次|范围/.test(reason) && shots === 0,
      details: { originalSceneIds: fullContext.scenes.map(sceneValue => sceneValue.id), originalCandidateScenes: fullCandidate.length,
        originalSignature: fullContext.signature, subsetSceneIds: subset.map(sceneValue => sceneValue.scene_id) } }
  })

  await scenario('two-scenes-subset-new-single-request', '用户真正发起单场新请求时，单场仍须可用', async () => {
    const projectValue = await project('单场新请求')
    const first = await scene(projectValue.id, '第一场', 8)
    const second = await scene(projectValue.id, '第二场', 8)
    const fullContext = await context(projectValue.id, [first.id, second.id])
    const subsetContext = await context(projectValue.id, [first.id])
    const candidate = workflowReplayStoryboardCandidate(subsetContext.scenes)
    const review = seedReview(projectValue.id, candidate, subsetContext.signature)
    const result = await commit(projectValue.id, subsetContext, candidate, { review_id: review.review_id })
    const rows = all('SELECT source_scene_id FROM shots WHERE project_id=? ORDER BY position', projectValue.id)
    const shots = rows.length, secondShots = rows.filter(row => row.source_scene_id === second.id).length
    return { expected: '200, only the explicitly selected single scene gets shots', actual: { status: result.statusCode, shots, secondShots },
      pass: result.statusCode === 200 && shots === 2 && secondShots === 0,
      details: { originalSceneIds: fullContext.scenes.map(sceneValue => sceneValue.id), selectedSceneId: first.id, originalSignature: fullContext.signature } }
  })

  await scenario('reversed-scene-id-alignment', '候选逆序时仍按 scene_id 对齐镜头', async () => {
    const projectValue = await project('逆序对齐')
    const first = await scene(projectValue.id, '第一场', 8)
    const second = await scene(projectValue.id, '第二场', 8)
    const contextValue = await context(projectValue.id, [second.id, first.id])
    const candidate = workflowReplayStoryboardCandidate(contextValue.scenes).reverse()
    const review = seedReview(projectValue.id, candidate, contextValue.signature)
    const result = await commit(projectValue.id, contextValue, candidate, { review_id: review.review_id })
    const rows = all('SELECT source_scene_id, title FROM shots WHERE project_id=? ORDER BY position', projectValue.id)
    const ordered = contextValue.scenes.map(sceneValue => sceneValue.id)
    const expected = ordered.flatMap(id => [id, id])
    return { expected: '200 and every shot follows scene_id, not candidate array order', actual: { status: result.statusCode, sourceSceneIds: rows.map(row => row.source_scene_id) },
      pass: result.statusCode === 200 && JSON.stringify(rows.map(row => row.source_scene_id)) === JSON.stringify(expected),
      details: { selectionOrder: [second.id, first.id], contextOrder: ordered } }
  })

  await scenario('duplicate-submit-barrier', '相同 request_id 并发重复提交只写一次', async () => {
    const projectValue = await project('重复提交')
    const sceneValue = await scene(projectValue.id, '重复提交场次', 8)
    const contextValue = await context(projectValue.id, [sceneValue.id])
    const candidate = workflowReplayStoryboardCandidate(contextValue.scenes)
    const review = seedReview(projectValue.id, candidate, contextValue.signature)
    const requestId = randomUUID()
    const payload = { signature: contextValue.signature, request_id: requestId, mode: 'update', instructions: '', duration_mode: 'preserve',
      scenes: candidate, review_id: review.review_id }
    let release
    const barrier = new Promise(resolve => { release = resolve })
    const start = () => barrier.then(() => inject('POST', `/api/projects/${projectValue.id}/script/storyboard/commit`, payload))
    const pair = Promise.all([start(), start()])
    release()
    const [left, right] = await pair
    const bodies = [left.json(), right.json()]
    const shots = (one('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', projectValue.id)).total
    return { expected: 'both calls return 200, exactly one is a receipt replay, two shots total', actual: { statuses: [left.statusCode, right.statusCode], replayed: bodies.map(body => body.replayed), shots },
      pass: left.statusCode === 200 && right.statusCode === 200 && bodies.filter(body => body.replayed === true).length === 1 && shots === 2,
      details: { requestId } }
  })

  await scenario('stale-page-confirmation', '旧页面签名在并发编辑后不得写入', async () => {
    const projectValue = await project('旧页面确认')
    const first = await scene(projectValue.id, '第一场', 8)
    const second = await scene(projectValue.id, '第二场', 8)
    const contextValue = await context(projectValue.id, [first.id, second.id])
    const candidate = workflowReplayStoryboardCandidate(contextValue.scenes)
    const review = seedReview(projectValue.id, candidate, contextValue.signature)
    await ok('PATCH', `/api/script-scenes/${first.id}`, { action: '旧页面确认期间的并发编辑' })
    const result = await commit(projectValue.id, contextValue, candidate, { review_id: review.review_id })
    const shots = (one('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', projectValue.id)).total
    return { expected: '409/422 with a stale-page reason and zero writes', actual: { status: result.statusCode, reason: JSON.stringify(bodyOf(result)), shots },
      pass: [409, 422].includes(result.statusCode) && /更新|重新规划/.test(JSON.stringify(bodyOf(result))) && shots === 0,
      details: { editedSceneId: first.id } }
  })

  await scenario('explicit-delete-confirmation', '明确删除场次后旧确认不得复活或写入画布', async () => {
    const projectValue = await project('明确删除')
    const sceneValue = await scene(projectValue.id, '会删除的场次', 8)
    const shot = await ok('POST', `/api/projects/${projectValue.id}/shots`, { title: '删除前镜头', prompt: '人物进入画面', duration: 8, source_scene_id: sceneValue.id })
    const check = await canvasCheck(projectValue.id, [sceneValue.id])
    const payload = canvasPayload(check, [shot])
    await ok('DELETE', `/api/script-scenes/${sceneValue.id}`)
    const result = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    const preparations = (one('SELECT COUNT(*) AS total FROM script_canvas_preparations WHERE scene_id=?', sceneValue.id)).total
    const orphan = one('SELECT source_scene_id FROM shots WHERE project_id=? AND id=?', projectValue.id, shot.id)
    return { expected: '404/409/422, no preparation or visual write, deleted scene does not reattach the shot', actual: { status: result.statusCode, reason: JSON.stringify(bodyOf(result)), preparations, orphan },
      pass: [404, 409, 422].includes(result.statusCode) && preparations === 0 && (!orphan || orphan.source_scene_id === null),
      details: { sceneId: sceneValue.id, shotId: shot.id } }
  })

  await scenario('canvas-transaction-failure', '真实事务失败必须整体回滚且不留下成功回执', async () => {
    const projectValue = await project('事务失败')
    const sceneValue = await scene(projectValue.id, '事务场次', 8)
    const shot = await ok('POST', `/api/projects/${projectValue.id}/shots`, { title: '事务镜头', prompt: '人物进入画面', duration: 8, source_scene_id: sceneValue.id })
    const check = await canvasCheck(projectValue.id, [sceneValue.id])
    const payload = canvasPayload(check, [shot])
    const trigger = 'offline_fail_' + randomUUID().replaceAll('-', '')
    run(`CREATE TRIGGER ${trigger} BEFORE INSERT ON script_canvas_preparations BEGIN SELECT RAISE(ABORT, 'offline replay forced canvas write failure'); END`)
    let result
    try {
      result = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    } finally {
      run(`DROP TRIGGER ${trigger}`)
    }
    const preparations = (one('SELECT COUNT(*) AS total FROM script_canvas_preparations WHERE scene_id=?', sceneValue.id)).total
    const profiles = (one('SELECT COUNT(*) AS total FROM visual_profiles WHERE project_id=?', projectValue.id)).total
    const shots = (one('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', projectValue.id)).total
    const receipts = receiptCount(projectValue.id)
    return { expected: 'HTTP >=500, all profile/preparation writes rolled back, no receipt', actual: { status: result.statusCode, preparations, profiles, shots, receipts },
      pass: result.statusCode >= 500 && preparations === 0 && profiles === 0 && shots === 1 && receipts === 0,
      details: { trigger, originalShotId: shot.id } }
  })

  await scenario('canvas-receipt-loss-replay', '成功后回执丢失的重试必须返回原结果且不重复写', async () => {
    const projectValue = await project('回执丢失')
    const sceneValue = await scene(projectValue.id, '回执场次', 8)
    const shot = await ok('POST', `/api/projects/${projectValue.id}/shots`, { title: '回执镜头', prompt: '人物进入画面', duration: 8, source_scene_id: sceneValue.id })
    const check = await canvasCheck(projectValue.id, [sceneValue.id])
    const payload = canvasPayload(check, [shot])
    const first = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    if (first.statusCode !== 200) return { expected: '200 then replay', actual: { status: first.statusCode, body: bodyOf(first) }, pass: false, details: {} }
    const firstBody = first.json()
    const second = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    const secondBody = second.statusCode === 200 ? second.json() : null
    const shots = (one('SELECT COUNT(*) AS total FROM shots WHERE project_id=?', projectValue.id)).total
    const preparations = (one('SELECT COUNT(*) AS total FROM script_canvas_preparations WHERE scene_id=?', sceneValue.id)).total
    const receipts = receiptCount(projectValue.id)
    return { expected: 'both calls 200, same shot IDs, one preparation and one receipt', actual: { statuses: [first.statusCode, second.statusCode], secondShotIds: secondBody?.shots?.map(item => item.id), shots, preparations, receipts },
      pass: second.statusCode === 200 && JSON.stringify(secondBody.shots.map(item => item.id)) === JSON.stringify(firstBody.shots.map(item => item.id))
        && shots === 1 && preparations === 1 && receipts === 1,
      details: { originalShotId: shot.id } }
  })

  await scenario('references-ready-zero-dispatch', '参考已齐后的复查和交接不新增文本、图像或视频派发', async () => {
    const projectValue = await project('参考已齐')
    const sceneValue = await scene(projectValue.id, '参考已齐场次', 8)
    const contextValue = await context(projectValue.id, [sceneValue.id])
    const candidate = workflowReplayStoryboardCandidate(contextValue.scenes)
    const review = seedReview(projectValue.id, candidate, contextValue.signature)
    const storyboard = await commit(projectValue.id, contextValue, candidate, { review_id: review.review_id })
    if (storyboard.statusCode !== 200) return { expected: 'planned storyboard', actual: { status: storyboard.statusCode, body: summarizeBody(storyboard) }, pass: false, details: {} }
    const check = await canvasCheck(projectValue.id, [sceneValue.id])
    const payload = canvasPayload(check, storyboard.json().shots)
    const committed = await canvasCommit(projectValue.id, [sceneValue.id], payload)
    if (committed.statusCode !== 200) return { expected: 'cached references', actual: { status: committed.statusCode, body: summarizeBody(committed) }, pass: false, details: {} }
    const before = dispatches(), jobsBefore = (one('SELECT COUNT(*) AS total FROM jobs WHERE project_id=?', projectValue.id)).total
    const ready = await canvasCheck(projectValue.id, [sceneValue.id])
    const handoff = await inject('POST', `/api/projects/${projectValue.id}/script/storyboard/canvas`, { scene_ids: [sceneValue.id], mode: 'existing' })
    const after = dispatches(), jobsAfter = (one('SELECT COUNT(*) AS total FROM jobs WHERE project_id=?', projectValue.id)).total
    return { expected: 'needs_analysis empty and text/image/video counts unchanged', actual: { needsAnalysis: ready.needs_analysis, before, after, jobsBefore, jobsAfter, handoffStatus: handoff.statusCode },
      pass: ready.needs_analysis.length === 0 && JSON.stringify(before) === JSON.stringify(after) && jobsBefore === jobsAfter && handoff.statusCode === 200,
      details: { sceneId: sceneValue.id } }
  })
} finally {
  await app.close()
  db.close()
  await rm(dataDir, { recursive: true, force: true })
}

console.log(JSON.stringify({ mode: strict ? 'strict' : 'report', total: records.length,
  passed: records.filter(record => record.verdict === 'pass').length,
  failed: records.filter(record => record.verdict === 'fail').map(record => record.id), records }, null, 2))
if (strict && records.some(record => record.verdict === 'fail')) process.exitCode = 1
else process.exitCode = 0
