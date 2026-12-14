import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test, type TestContext } from 'node:test'
import { withClipDirecting } from './helpers/storyboard-directing.js'

// Real app, real SQLite and real clip routes; only the text provider is mocked.
const dataDir = await mkdtemp(join(tmpdir(), 'operation-clip-identity-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { buildApp } = await import('../src/app.js')
const { db } = await import('../src/infrastructure/database/db.js')
const { reconcileOperationCorrelation, operationCorrelationMetadataForTrace } = await import('../src/modules/observability/operation-correlation.js')
const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(dataDir, { recursive: true, force: true }) })

type Json = Record<string, any>
async function api(method: 'GET' | 'POST', url: string, payload?: unknown, headers?: Record<string, string>) {
  const response = await app.inject({ method, url, ...(payload === undefined ? {} : { payload: payload as never }), ...(headers ? { headers } : {}) })
  return { status: response.statusCode, body: response.body ? JSON.parse(response.body) as Json : undefined }
}
const shot = (title: string, duration: number) => ({ title, duration, prompt: `旅人${title}。`,
  image_prompt: `旅人站在雨巷左侧，${title}，近景。`, video_prompt: `旅人${title}，镜头缓慢推进。`,
  audio_plan: { version: 1, speech: [], sound_effects: [], music: '', silent: true },
  start_state: '低头', end_state: title, cut_note: '承接视线方向' })
const shots = (titles: string[], durations?: number[]) => {
  const each = durations || titles.map(() => 12 / titles.length)
  return titles.map((title, index) => shot(title, each[index]!))
}

let counter = 0
async function fixture(t: TestContext, plans: Array<{ titles: string[]; durations?: number[] }>, reviews: string[] = []) {
  const project = (await api('POST', '/api/projects', { name: `片段身份项目 ${++counter}` })).body!
  const provider = (await api('POST', '/api/providers', { name: `片段供应商 ${counter}`, base_url: `https://clip-identity-${counter}.invalid/v1` })).body!
  const model = (await api('POST', '/api/models', { provider_id: provider.id, name: `片段模型 ${counter}`, remote_id: `clip-${counter}`,
    modality: 'text', protocol: 'responses', settings: { request_path: 'responses',
      request_template: { model: '{{model}}', input: '{{prompt}}', stream: false }, text_path: 'output_text', structured_output_mode: 'json_schema' } })).body!
  const host = `clip-identity-${counter}.invalid`
  let planCall = 0
  const pendingReviews = [...reviews]
  t.mock.method(globalThis, 'fetch', async (input: unknown, init?: RequestInit) => {
    assert.ok(String(input).includes(host), `unexpected fetch ${String(input)}`)
    const request = JSON.parse(String(init?.body || '{}')) as Json
    const name = request?.text?.format?.name
    if (name === 'storyboard_directing_review') {
      const status = pendingReviews.shift()
      if (status === 'needs_work') return Response.json({ output_text: JSON.stringify({ issues: [{ code: 'first_frame_conflict', scene_id: 'clip-main',
        shot_index: 0, related_scene_id: null, related_shot_index: null, severity: 'error', message: '首帧冲突', evidence: '证据', repair: '修复' }] }) })
      return Response.json({ output_text: JSON.stringify({ issues: [] }) })
    }
    const next = plans[Math.min(planCall, plans.length - 1)]!
    planCall++
    return Response.json({ output_text: JSON.stringify(withClipDirecting({ shots: shots(next.titles, next.durations) })) })
  })
  const context = (await api('GET', `/api/projects/${project.id}/storyboard/clip/context`)).body!
  const source = { signature: context.signature as string, source_text: '旅人走进雨巷，停下脚步，抬头看灯。', total_duration: 12, instructions: '强调灯光变化' }
  const plan = (extra: Json, operation: string) => api('POST', `/api/projects/${project.id}/storyboard/clip/plan`,
    { ...source, model_id: model.id, skill_ids: [], ...extra }, { 'x-ai-operation-id': operation })
  const commit = (planned: Json, design: string, operation: string, extra: Json = {}) => api('POST', `/api/projects/${project.id}/storyboard/clip/commit`,
    { request_id: design, review_id: planned.directing_review?.review_id, plan_operation_id: planned.plan_operation_id, signature: planned.signature,
      source_text: planned.source_text, total_duration: planned.total_duration, instructions: planned.instructions, shots: planned.shots,
      ...(planned.target_video_model_id ? { target_video_model_id: planned.target_video_model_id } : {}), ...extra }, { 'x-ai-operation-id': operation })
  return { project, model, source, plan, commit }
}
const links = (id: string) => reconcileOperationCorrelation(id)!.links.map(link => ({ kind: link.kind, to: link.to_id }))

test('two plans with the same request but different output stay distinct through reverse-order commits', async t => {
  const f = await fixture(t, [{ titles: ['甲一', '甲二', '甲三'] }, { titles: ['乙一', '乙二', '乙三'] }])
  const a = await f.plan({}, 'identity-plan-a'), b = await f.plan({}, 'identity-plan-b')
  assert.equal(a.status, 200, JSON.stringify(a.body)); assert.equal(b.status, 200, JSON.stringify(b.body))
  assert.deepEqual(a.body!.shots.map((item: Json) => item.title), ['甲一', '甲二', '甲三'])
  assert.deepEqual(b.body!.shots.map((item: Json) => item.title), ['乙一', '乙二', '乙三'])
  assert.equal(a.body!.plan_operation_id, 'identity-plan-a'); assert.equal(b.body!.plan_operation_id, 'identity-plan-b')
  const designB = randomUUID(), designA = randomUUID()
  assert.equal((await f.commit(b.body!, designB, 'identity-commit-b')).status, 200)
  assert.equal((await f.commit(a.body!, designA, 'identity-commit-a')).status, 200)
  assert.deepEqual(links(`storyboard-clip:${designB}:commit`), [{ kind: 'storyboard_clip_adopt', to: 'identity-plan-b' }])
  assert.deepEqual(links(`storyboard-clip:${designA}:commit`), [{ kind: 'storyboard_clip_adopt', to: 'identity-plan-a' }])
  const saved = db.prepare('SELECT design_id FROM storyboard_clip_plans WHERE project_id=? ORDER BY created_at').all(f.project.id) as Array<{ design_id: string }>
  assert.deepEqual(new Set(saved.map(item => item.design_id)), new Set([designA, designB]))
})

test('same request with only a different shots_count does not cross-link', async t => {
  const f = await fixture(t, [{ titles: ['两镜一', '两镜二'], durations: [6, 6] }, { titles: ['五镜一', '五镜二', '五镜三', '五镜四', '五镜五'], durations: [3, 3, 2, 2, 2] }])
  const two = await f.plan({ shots_count: 2 }, 'count-plan-two'), five = await f.plan({ shots_count: 5 }, 'count-plan-five')
  assert.equal(two.status, 200, JSON.stringify(two.body)); assert.equal(five.status, 200, JSON.stringify(five.body))
  assert.equal(two.body!.shots.length, 2); assert.equal(five.body!.shots.length, 5)
  const design = randomUUID()
  assert.equal((await f.commit(five.body!, design, 'count-commit-five')).status, 200)
  assert.deepEqual(links(`storyboard-clip:${design}:commit`), [{ kind: 'storyboard_clip_adopt', to: 'count-plan-five' }])
})

test('a different requirement remains a separate candidate', async t => {
  const f = await fixture(t, [{ titles: ['近景甲'] }, { titles: ['远景乙'] }])
  const first = await f.plan({ instructions: '保持近景' }, 'requirement-plan-near')
  const second = await f.plan({ instructions: '改成远景' }, 'requirement-plan-far')
  assert.equal(first.status, 200); assert.equal(second.status, 200)
  const design = randomUUID()
  assert.equal((await f.commit(second.body!, design, 'requirement-commit-far')).status, 200)
  assert.deepEqual(links(`storyboard-clip:${design}:commit`), [{ kind: 'storyboard_clip_adopt', to: 'requirement-plan-far' }])
})

test('review links its candidate but never becomes an adoption source, including needs_work', async t => {
  const f = await fixture(t, [{ titles: ['评审甲'] }, { titles: ['评审乙'] }], ['passed', 'needs_work', 'passed'])
  const planned = await f.plan({}, 'review-source-plan')
  const base = { signature: planned.body!.signature, source_text: planned.body!.source_text, total_duration: planned.body!.total_duration,
    instructions: planned.body!.instructions, shots: planned.body!.shots, model_id: f.model.id, plan_operation_id: 'review-source-plan' }
  const needsWork = await api('POST', `/api/projects/${f.project.id}/storyboard/clip/review`, base, { 'x-ai-operation-id': 'review-needs-work' })
  assert.equal(needsWork.status, 200, JSON.stringify(needsWork.body)); assert.equal(needsWork.body!.status, 'needs_work')
  assert.equal(reconcileOperationCorrelation('review-needs-work')!.terminal.state, 'partial')
  assert.deepEqual(links('review-needs-work'), [{ kind: 'storyboard_clip_review', to: 'review-source-plan' }])
  const passed = await api('POST', `/api/projects/${f.project.id}/storyboard/clip/review`, base, { 'x-ai-operation-id': 'review-passed' })
  assert.equal(passed.body!.status, 'passed')
  const design = randomUUID()
  assert.equal((await f.commit({ ...planned.body!, directing_review: passed.body }, design, 'review-commit')).status, 200)
  assert.deepEqual(links(`storyboard-clip:${design}:commit`), [{ kind: 'storyboard_clip_adopt', to: 'review-source-plan' }])
  // An old page that cannot carry the candidate identity reports the gap
  // instead of linking by its request inputs.
  const oldDesign = randomUUID()
  const old = await f.commit({ ...planned.body!, plan_operation_id: undefined, directing_review: passed.body }, oldDesign, 'review-commit-old')
  assert.equal(old.status, 200, JSON.stringify(old.body))
  const oldView = reconcileOperationCorrelation(`storyboard-clip:${oldDesign}:commit`)!
  assert.equal(oldView.links.length, 0, JSON.stringify(oldView.links)); assert.ok(oldView.unknown_facts.includes('clip_plan_key_unknown'))
})

test('replays, restarts and failures keep exactly one adoption link', async t => {
  const f = await fixture(t, [{ titles: ['重放甲'] }])
  const planned = await f.plan({}, 'replay-plan')
  const design = randomUUID()
  const first = await f.commit(planned.body!, design, 'replay-commit')
  assert.equal(first.status, 200); assert.equal(first.body!.replayed, false)
  const replay = await f.commit(planned.body!, design, 'replay-commit')
  assert.equal(replay.status, 200); assert.equal(replay.body!.replayed, true)
  const view = reconcileOperationCorrelation(`storyboard-clip:${design}:commit`)!
  assert.equal(view.links.filter(link => link.kind === 'storyboard_clip_adopt').length, 1)
  const keys = db.prepare("SELECT count(*) AS n FROM operation_correlation_keys WHERE project_id=? AND kind='storyboard_clip_plan'").get(f.project.id) as { n: number }
  assert.equal(keys.n, 1)
  // A restart keeps the persisted link and terminal; only running work would
  // become an interrupted unknown.
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE project_id=?').run('previous-runtime', f.project.id)
  const restarted = reconcileOperationCorrelation(`storyboard-clip:${design}:commit`)!
  assert.equal(restarted.terminal.state, 'succeeded'); assert.equal(restarted.terminal.source, 'correlation')
  assert.deepEqual(restarted.links.map(link => ({ kind: link.kind, to: link.to_id })), [{ kind: 'storyboard_clip_adopt', to: 'replay-plan' }])
  // A rejected commit is not an adoption source for a later successful save.
  const rejectedDesign = randomUUID()
  const rejected = await f.commit(planned.body!, rejectedDesign, 'replay-commit-rejected', { review_id: 'missing-review' })
  assert.equal(rejected.status, 409)
  assert.equal(reconcileOperationCorrelation(`storyboard-clip:${rejectedDesign}:commit`)!.links.length, 0)
  assert.equal((await f.commit(planned.body!, rejectedDesign, 'replay-commit-recovered')).status, 200)
  assert.deepEqual(links(`storyboard-clip:${rejectedDesign}:commit`), [{ kind: 'storyboard_clip_adopt', to: 'replay-plan' }])
})

test('an operation id that no plan registered is missing evidence, not a candidate', async t => {
  const f = await fixture(t, [{ titles: ['校验甲'] }], ['passed'])
  const planned = await f.plan({}, 'identity-verified-plan')
  const review = await api('POST', `/api/projects/${f.project.id}/storyboard/clip/review`,
    { signature: planned.body!.signature, source_text: planned.body!.source_text, total_duration: planned.body!.total_duration,
      instructions: planned.body!.instructions, shots: planned.body!.shots, model_id: f.model.id, plan_operation_id: 'identity-verified-plan' },
    { 'x-ai-operation-id': 'identity-review-only' })
  assert.equal(review.status, 200, JSON.stringify(review.body))
  assert.ok(reconcileOperationCorrelation('identity-review-only'))
  const design = randomUUID()
  const commit = await f.commit(planned.body!, design, 'identity-unverified-commit', { plan_operation_id: 'identity-review-only' })
  assert.equal(commit.status, 200, JSON.stringify(commit.body))
  const view = reconcileOperationCorrelation(`storyboard-clip:${design}:commit`)!
  assert.deepEqual(view.links, [])
  assert.ok(view.unknown_facts.includes('clip_plan_key_unknown'))
})

test('a replay of a saved design with another plan identity never adopts the second candidate', async t => {
  const f = await fixture(t, [{ titles: ['同镜甲'] }, { titles: ['同镜甲'] }])
  const first = await f.plan({}, 'replay-cross-first'), second = await f.plan({}, 'replay-cross-second')
  assert.equal(first.status, 200, JSON.stringify(first.body)); assert.equal(second.status, 200, JSON.stringify(second.body))
  assert.equal(first.body!.plan_operation_id, 'replay-cross-first'); assert.equal(second.body!.plan_operation_id, 'replay-cross-second')
  assert.deepEqual(first.body!.shots, second.body!.shots)
  const design = randomUUID()
  const saved = await f.commit(first.body!, design, 'replay-cross-commit')
  assert.equal(saved.status, 200, JSON.stringify(saved.body)); assert.equal(saved.body!.replayed, false)
  // Same design and identical content, but the page now claims the other plan.
  // A replay writes nothing, so the adopted candidate remains the first plan.
  const replay = await f.commit(second.body!, design, 'replay-cross-commit')
  assert.equal(replay.status, 200, JSON.stringify(replay.body)); assert.equal(replay.body!.replayed, true)
  assert.deepEqual(links(`storyboard-clip:${design}:commit`), [{ kind: 'storyboard_clip_adopt', to: 'replay-cross-first' }])
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE project_id=?').run('previous-runtime', f.project.id)
  assert.deepEqual(links(`storyboard-clip:${design}:commit`), [{ kind: 'storyboard_clip_adopt', to: 'replay-cross-first' }])
})

test('reverse-order reviews keep each adoption on its own candidate', async t => {
  const f = await fixture(t, [{ titles: ['逆序甲'] }, { titles: ['逆序乙'] }])
  const a = await f.plan({}, 'reverse-plan-a'), b = await f.plan({}, 'reverse-plan-b')
  assert.equal(a.status, 200, JSON.stringify(a.body)); assert.equal(b.status, 200, JSON.stringify(b.body))
  const review = (planned: Json, operation: string) => api('POST', `/api/projects/${f.project.id}/storyboard/clip/review`,
    { signature: planned.signature, source_text: planned.source_text, total_duration: planned.total_duration,
      instructions: planned.instructions, shots: planned.shots, model_id: f.model.id, plan_operation_id: planned.plan_operation_id },
    { 'x-ai-operation-id': operation })
  // 乙 is reviewed before 甲, then both are adopted in the opposite order.
  assert.equal((await review(b.body!, 'reverse-review-b')).status, 200)
  assert.equal((await review(a.body!, 'reverse-review-a')).status, 200)
  const designB = randomUUID(), designA = randomUUID()
  assert.equal((await f.commit(b.body!, designB, 'reverse-commit-b')).status, 200)
  assert.equal((await f.commit(a.body!, designA, 'reverse-commit-a')).status, 200)
  assert.deepEqual(links(`storyboard-clip:${designB}:commit`), [{ kind: 'storyboard_clip_adopt', to: 'reverse-plan-b' }])
  assert.deepEqual(links(`storyboard-clip:${designA}:commit`), [{ kind: 'storyboard_clip_adopt', to: 'reverse-plan-a' }])
})

test('canvas handoff links the saved design and the export carries the same evidence', async t => {
  const f = await fixture(t, [{ titles: ['画布甲'] }])
  const planned = await f.plan({}, 'canvas-plan')
  const design = randomUUID()
  const saved = await f.commit(planned.body!, design, 'canvas-commit')
  assert.equal(saved.status, 200)
  const shotIds = (saved.body!.shots as Json[]).map(item => item.id)
  const canvas = await api('POST', `/api/projects/${f.project.id}/storyboard/clip/canvas`, { design_id: design, shot_ids: shotIds }, { 'x-ai-operation-id': 'canvas-handoff' })
  assert.equal(canvas.status, 200, JSON.stringify(canvas.body))
  const canvasView = reconcileOperationCorrelation('canvas-handoff')!
  assert.deepEqual(canvasView.links.map(link => ({ kind: link.kind, to: link.to_id })), [{ kind: 'storyboard_clip_design', to: `storyboard-clip:${design}:commit` }])
  assert.ok(canvasView.unknown_facts.includes('canvas_nodes_not_confirmed'))
  const exported = operationCorrelationMetadataForTrace('canvas-handoff')!
  assert.equal(exported.terminal_state, 'succeeded'); assert.equal(exported.business_success, true)
  assert.equal(exported.unknown_facts?.includes('canvas_nodes_not_confirmed'), true)
  assert.equal(JSON.stringify(exported).includes('canvas-plan'), false, 'the candidate identity stays internal')
})
