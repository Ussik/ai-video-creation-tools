import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

// Isolated writable database only; no providers, media jobs or real project data.
const testData = await mkdtemp(join(tmpdir(), 'canvas-handoff-receipt-'))
process.env.VIDEO_STUDIO_DATA_DIR = testData
process.env.LANGFUSE_ENABLED = 'false'
process.env.LANGSMITH_TRACING = 'false'
const { buildApp } = await import('../src/app.js')
const { all, db, run } = await import('../src/infrastructure/database/db.js')
const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(testData, { recursive: true, force: true }) })

async function request(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
  return { status: response.statusCode, body: response.json() as any }
}
async function ok(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) {
  const result = await request(method, url, payload)
  assert.equal(result.status, 200, JSON.stringify(result.body))
  return result.body
}
type Fixture = Awaited<ReturnType<typeof fixture>>
async function fixture() {
  const project = await ok('POST', '/api/projects', { name: '画布写入回执隔离测试' })
  const scene = await ok('POST', `/api/projects/${project.id}/script/scenes`, { heading: '车站', episode_number: 1 })
  const shot = await ok('POST', `/api/projects/${project.id}/shots`, { title: '镜头一', prompt: '林晚等待', source_scene_id: scene.id, duration: 5 })
  const [canvasRecord] = await ok('GET', `/api/projects/${project.id}/canvases`)
  const canvas = await ok('GET', `/api/projects/${project.id}/canvas`)
  return { project, scene, shot, canvas: { ...canvas, id: canvasRecord.id } }
}
function graphNode(f: Fixture, id: string, patch: Record<string, unknown> = {}) {
  return { id, type: 'generation', x: 40, y: 60, width: 440, height: 420, title: '镜头一', text: '',
    asset_id: null, shot_id: f.shot.id, model_id: null, job_id: null, prompt: '林晚等待',
    settings: { modality: 'image', storyboard_revision: f.shot.storyboard_revision || 0 }, ...patch }
}
function handoff(f: Fixture, nodes: unknown[], overrides: Record<string, unknown> = {}) {
  return { intent_id: randomUUID(), base_revision: f.canvas.revision,
    source: { scene_ids: [f.scene.id], shot_ids: [f.shot.id] }, add: { nodes, edges: [] }, ...overrides }
}
async function currentCanvas(f: Fixture) { return ok('GET', `/api/projects/${f.project.id}/canvas`) as any }
const url = (f: Fixture) => `/api/projects/${f.project.id}/canvases/${f.canvas.id}/handoff`
const receiptCount = (f: Fixture) => (all('SELECT * FROM canvas_handoff_receipts WHERE project_id=?', f.project.id) as any[]).length

test('a completed write stores its receipt with the nodes and reports only after disk', async () => {
  const f = await fixture()
  const node = graphNode(f, 'handoff-node-1')
  const jobs = all('SELECT * FROM jobs WHERE project_id=?', f.project.id).length
  const tasks = all('SELECT * FROM asset_tasks WHERE project_id=?', f.project.id).length
  const result = await ok('POST', url(f), handoff(f, [node], { summary: { shot_node_ids: ['handoff-node-1'] } }))
  assert.equal(result.status, 'completed')
  assert.equal(result.replayed, false)
  assert.deepEqual(result.receipt.node_ids, ['handoff-node-1'])
  assert.equal(result.receipt.added.shots, 1)
  assert.notEqual(result.receipt.canvas_revision, f.canvas.revision)
  const canvas = await currentCanvas(f)
  assert.equal(canvas.nodes.filter((item: any) => item.id === 'handoff-node-1').length, 1)
  assert.equal(canvas.revision, result.receipt.canvas_revision)
  assert.equal(receiptCount(f), 1)
  // Importing a storyboard never dispatches image, video or asset work.
  assert.equal(all('SELECT * FROM jobs WHERE project_id=?', f.project.id).length, jobs)
  assert.equal(all('SELECT * FROM asset_tasks WHERE project_id=?', f.project.id).length, tasks)
})

test('the same intent and content returns the original receipt after the revision advanced', async () => {
  const f = await fixture()
  const payload = handoff(f, [graphNode(f, 'handoff-node-2')])
  const first = await ok('POST', url(f), payload)
  // A retry uses the still-old base revision: the receipt must win over the
  // revision check, or a lost response could never be recovered.
  const second = await ok('POST', url(f), payload)
  assert.equal(second.replayed, true)
  assert.equal(second.receipt.business_id, first.receipt.business_id)
  assert.equal((await currentCanvas(f)).nodes.filter((node: any) => node.id === 'handoff-node-2').length, 1)
  assert.equal(receiptCount(f), 1)
})

test('a retry that recomputes no changes still finds the completed receipt', async () => {
  const f = await fixture()
  const payload = handoff(f, [graphNode(f, 'handoff-node-3')])
  const first = await ok('POST', url(f), payload)
  // After adoption the import is already on the canvas, so the recomputed diff
  // is empty. Recovery reads the receipt instead of claiming a new write.
  const retry = await ok('POST', url(f), { ...payload, add: { nodes: [], edges: [] } })
  assert.equal(retry.replayed, true)
  assert.equal(retry.receipt.business_id, first.receipt.business_id)
})

test('the same intent with different content is a conflict, not a silent overwrite', async () => {
  const f = await fixture()
  const payload = handoff(f, [graphNode(f, 'handoff-node-4')])
  await ok('POST', url(f), payload)
  const changed = { ...payload, add: { nodes: [graphNode(f, 'handoff-node-4', { title: '被改过的标题' })], edges: [] } }
  const result = await request('POST', url(f), changed)
  assert.equal(result.status, 409)
  assert.equal(result.body.code, 'canvas_handoff_content_conflict')
  assert.equal((await currentCanvas(f)).nodes.find((node: any) => node.id === 'handoff-node-4').title, '镜头一')
})

test('an old target revision is rejected before any write', async () => {
  const f = await fixture()
  await ok('POST', url(f), handoff(f, [graphNode(f, 'handoff-node-5')]))
  const stale = handoff(f, [graphNode(f, 'handoff-node-6')])
  const result = await request('POST', url(f), stale)
  assert.equal(result.status, 409)
  assert.equal(result.body.code, 'canvas_handoff_target_changed')
  assert.equal((await currentCanvas(f)).nodes.some((node: any) => node.id === 'handoff-node-6'), false)
})

test('a changed source shot is rejected instead of importing an old storyboard', async () => {
  const f = await fixture()
  const payload = handoff(f, [graphNode(f, 'handoff-node-7')])
  run('UPDATE shots SET storyboard_revision=1 WHERE id=?', f.shot.id)
  const result = await request('POST', url(f), payload)
  assert.equal(result.status, 409)
  assert.equal(result.body.code, 'canvas_handoff_source_changed')
  assert.equal(receiptCount(f), 0)
  assert.equal((await currentCanvas(f)).nodes.some((node: any) => node.id === 'handoff-node-7'), false)
})

test('a failed graph validation rolls back the nodes and leaves no receipt', async () => {
  const f = await fixture()
  const before = await currentCanvas(f)
  const result = await request('POST', url(f), handoff(f, [graphNode(f, 'handoff-node-8', { settings: { modality: 'image', visual_profile_id: 'not-a-profile' } })]))
  assert.equal(result.status, 422)
  const after = await currentCanvas(f)
  assert.equal(after.revision, before.revision)
  assert.equal(after.nodes.some((node: any) => node.id === 'handoff-node-8'), false)
  assert.equal(receiptCount(f), 0)
})

test('concurrent identical writes create one node and one receipt', async () => {
  const f = await fixture()
  const payload = handoff(f, [graphNode(f, 'handoff-node-9')])
  const [left, right] = await Promise.all([request('POST', url(f), payload), request('POST', url(f), payload)])
  assert.equal(left.status, 200, JSON.stringify(left.body))
  assert.equal(right.status, 200, JSON.stringify(right.body))
  assert.equal(left.body.receipt.business_id, right.body.receipt.business_id)
  assert.equal((await currentCanvas(f)).nodes.filter((node: any) => node.id === 'handoff-node-9').length, 1)
  assert.equal(receiptCount(f), 1)
})

test('receipt lookup is read-only and scoped to the target canvas', async () => {
  const f = await fixture()
  const intent = randomUUID()
  const pending = await ok('GET', `${url(f)}/${intent}`)
  assert.deepEqual(pending, { status: 'pending' })
  const written = await ok('POST', url(f), handoff(f, [graphNode(f, 'handoff-node-10')], { intent_id: intent }))
  const read = await ok('GET', `${url(f)}/${intent}`)
  assert.equal(read.status, 'completed')
  assert.equal(read.receipt.business_id, written.receipt.business_id)
  const other = await request('GET', `/api/projects/${f.project.id}/canvases/other-canvas/handoff/${intent}`)
  assert.equal(other.status, 409)
})

test('an update to an existing node is receipted and reused, not duplicated', async () => {
  const f = await fixture()
  await ok('POST', url(f), handoff(f, [graphNode(f, 'handoff-node-11')]))
  const latest = await currentCanvas(f)
  const existing = latest.nodes.find((node: any) => node.id === 'handoff-node-11')
  const updated = { ...existing, settings: { ...existing.settings, visual_dependencies: true } }
  const result = await ok('POST', url(f), { intent_id: randomUUID(), base_revision: latest.revision,
    source: { scene_ids: [f.scene.id], shot_ids: [f.shot.id] }, add: { nodes: [], edges: [] }, update: { nodes: [updated], edges: [] } })
  assert.deepEqual(result.receipt.node_ids, [])
  assert.deepEqual(result.receipt.reused_node_ids, ['handoff-node-11'])
  const canvas = await currentCanvas(f)
  assert.equal(canvas.nodes.filter((node: any) => node.id === 'handoff-node-11').length, 1)
  assert.equal(canvas.nodes.find((node: any) => node.id === 'handoff-node-11').settings.visual_dependencies, true)
})
