import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { CanvasGraph } from '../src/features/canvas/ProjectCanvas'
import { CanvasHandoffError, canvasHandoffChanges, stableCanvasId, writeCanvasHandoff } from '../src/features/canvas/canvas-handoff-write'

// The route, SQLite transaction and receipt are real; only the browser fetch
// transport is adapted to Fastify injection.
const directory = await mkdtemp(join(tmpdir(), 'canvas-handoff-web-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
process.env.LANGFUSE_ENABLED = 'false'
process.env.LANGSMITH_TRACING = 'false'
const { buildApp } = await import('../../backend/src/app')
const { all, db } = await import('../../backend/src/infrastructure/database/db')
const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })

const transport: typeof fetch = (async (url, init) => {
  const response = await app.inject({ method: (init?.method || 'GET') as 'GET', url: String(url),
    headers: init?.headers as Record<string, string> | undefined, ...(init?.body ? { payload: String(init.body) } : {}) })
  return new Response(response.body, { status: response.statusCode, headers: { 'content-type': 'application/json' } })
}) as typeof fetch
async function call(method: 'GET' | 'POST', url: string, payload?: unknown) {
  const response = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
  assert.equal(response.statusCode, 200, response.body)
  return response.json() as any
}
async function fixture() {
  const project = await call('POST', '/api/projects', { name: '前端交接回执测试' })
  const scene = await call('POST', `/api/projects/${project.id}/script/scenes`, { heading: '车站', episode_number: 1 })
  const shot = await call('POST', `/api/projects/${project.id}/shots`, { title: '镜头一', prompt: '等待', source_scene_id: scene.id, duration: 5 })
  const [canvas] = await call('GET', `/api/projects/${project.id}/canvases`)
  const graph = await call('GET', `/api/projects/${project.id}/canvas`) as CanvasGraph
  return { project, scene, shot, canvas, graph }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
function nextGraph(f: Fixture, base: CanvasGraph, id = 'front-node', patch: Record<string, unknown> = {}): CanvasGraph {
  return { ...base, nodes: [...base.nodes, { id, type: 'generation', x: 30, y: 40, width: 440, height: 420,
    title: '镜头一', text: '', asset_id: null, shot_id: f.shot.id, model_id: null, job_id: null, prompt: '等待',
    settings: { modality: 'image', storyboard_revision: f.shot.storyboard_revision || 0 }, ...patch } as any] }
}
const source = (f: Fixture) => ({ scene_ids: [f.scene.id], shot_ids: [f.shot.id] })

test('a retried frontend handoff returns the receipt without a second node', async () => {
  const f = await fixture()
  const intentId = randomUUID(), next = nextGraph(f, f.graph)
  const first = await writeCanvasHandoff({ projectId: f.project.id, canvasId: f.canvas.id, intentId, base: f.graph, next, source: source(f), fetchImpl: transport })
  assert.equal(first.replayed, false)
  assert.deepEqual(first.receipt.node_ids, ['front-node'])
  const second = await writeCanvasHandoff({ projectId: f.project.id, canvasId: f.canvas.id, intentId, base: f.graph, next, source: source(f), fetchImpl: transport })
  assert.equal(second.replayed, true)
  assert.equal(second.receipt.business_id, first.receipt.business_id)
  const graph = await call('GET', `/api/projects/${f.project.id}/canvas`) as CanvasGraph
  assert.equal(graph.nodes.filter(node => node.id === 'front-node').length, 1)
})

test('a lost write response is recovered from the receipt, not by importing again', async () => {
  const f = await fixture()
  const intentId = randomUUID(), next = nextGraph(f, f.graph)
  const lost: typeof fetch = (async (url, init) => {
    await transport(url, init)
    throw new Error('connection closed after the server wrote the graph')
  }) as typeof fetch
  await assert.rejects(writeCanvasHandoff({ projectId: f.project.id, canvasId: f.canvas.id, intentId, base: f.graph, next, source: source(f), fetchImpl: lost }),
    (issue: unknown) => issue instanceof CanvasHandoffError && issue.unknown)
  // The retry recomputes against the old local graph but the receipt wins.
  const recovered = await writeCanvasHandoff({ projectId: f.project.id, canvasId: f.canvas.id, intentId, base: f.graph, next, source: source(f), fetchImpl: transport })
  assert.equal(recovered.replayed, true)
  const graph = await call('GET', `/api/projects/${f.project.id}/canvas`) as CanvasGraph
  assert.equal(graph.nodes.filter(node => node.id === 'front-node').length, 1)
  assert.equal(all('SELECT * FROM jobs WHERE project_id=?', f.project.id).length, 0)
  assert.equal(all('SELECT * FROM asset_tasks WHERE project_id=?', f.project.id).length, 0)
})

test('the same intent with other node content is surfaced as a conflict', async () => {
  const f = await fixture()
  const intentId = randomUUID(), next = nextGraph(f, f.graph)
  await writeCanvasHandoff({ projectId: f.project.id, canvasId: f.canvas.id, intentId, base: f.graph, next, source: source(f), fetchImpl: transport })
  await assert.rejects(writeCanvasHandoff({ projectId: f.project.id, canvasId: f.canvas.id, intentId, base: f.graph,
    next: nextGraph(f, f.graph, 'front-node', { title: '其他标题' }), source: source(f), fetchImpl: transport }),
  (issue: unknown) => issue instanceof CanvasHandoffError && issue.code === 'canvas_handoff_content_conflict')
})

test('a stale base graph cannot overwrite a newer canvas', async () => {
  const f = await fixture()
  await writeCanvasHandoff({ projectId: f.project.id, canvasId: f.canvas.id, intentId: randomUUID(), base: f.graph,
    next: nextGraph(f, f.graph), source: source(f), fetchImpl: transport })
  await assert.rejects(writeCanvasHandoff({ projectId: f.project.id, canvasId: f.canvas.id, intentId: randomUUID(), base: f.graph,
    next: nextGraph(f, f.graph, 'second-node'), source: source(f), fetchImpl: transport }),
  (issue: unknown) => issue instanceof CanvasHandoffError && issue.code === 'canvas_handoff_target_changed')
  const graph = await call('GET', `/api/projects/${f.project.id}/canvas`) as CanvasGraph
  assert.equal(graph.nodes.some(node => node.id === 'second-node'), false)
})

test('changes separate additions from edits and refuse removals', () => {
  const base = { revision: 'a', nodes: [{ id: 'one', type: 'text' as const, x: 0, y: 0, width: 10, height: 10, title: '', text: '', asset_id: null, shot_id: null, model_id: null, job_id: null, prompt: '', settings: {} }], edges: [] }
  const edited = { ...base.nodes[0], title: 'edited' }
  const added = { ...edited, id: 'two' }
  const changes = canvasHandoffChanges(base, { ...base, nodes: [edited, added] })
  assert.deepEqual(changes.add.nodes.map(node => node.id), ['two'])
  assert.deepEqual(changes.update.nodes.map(node => node.id), ['one'])
  assert.throws(() => canvasHandoffChanges(base, { ...base, nodes: [] }), /不能删除/)
})

test('stable ids are deterministic per intent and differ across intents', () => {
  assert.equal(stableCanvasId('intent-a', 'shot:1'), stableCanvasId('intent-a', 'shot:1'))
  assert.notEqual(stableCanvasId('intent-a', 'shot:1'), stableCanvasId('intent-b', 'shot:1'))
  assert.match(stableCanvasId('intent-a', 'shot:1'), /^stable-[0-9a-f]{32}$/)
})
