import { createHash } from 'node:crypto'
import { all, db, newId, now, one, run, type Shot, type StoryboardDesign } from '../../infrastructure/database/db.js'
import { storyboardShotContentSignature } from '../storyboard/storyboard-plan-credential.js'

/** One canvas import intent is bound to the project authorization, the saved
 * storyboard version, the plan, the exact target canvas and the normalized
 * scope. A completed receipt is the only evidence that the nodes reached disk. */
export type CanvasHandoffNode = { id: string; [key: string]: unknown }
export type CanvasHandoffEdge = { id: string; [key: string]: unknown }
export type CanvasHandoffChanges = { nodes: CanvasHandoffNode[]; edges: CanvasHandoffEdge[] }
export type CanvasHandoffSource = {
  scene_ids: string[]
  shot_ids: string[]
  design_id?: string | null
  handoff_signature?: string
}
export type CanvasHandoffInput = {
  projectId: string
  canvasId: string
  intentId: string
  baseRevision: string
  source: CanvasHandoffSource
  add: CanvasHandoffChanges
  update?: CanvasHandoffChanges
  summary?: { profile_node_ids?: string[]; shot_node_ids?: string[] }
}
export type CanvasHandoffReceipt = {
  version: 1
  intent_id: string
  business_id: string
  project_id: string
  canvas_id: string
  intent_hash: string
  content_hash: string
  status: 'completed'
  canvas_revision: string
  source: { scene_ids: string[]; shot_ids: string[]; design_id: string | null; handoff_signature: string | null
    shot_versions: Record<string, { revision: number; content: string }> }
  node_ids: string[]
  reused_node_ids: string[]
  profile_node_ids: string[]
  shot_node_ids: string[]
  added: { profiles: number; shots: number; references: number }
  applied: { nodes: Record<string, string>; edges: Record<string, string> }
  created_at: string
}
type GraphNode = CanvasHandoffNode & { type?: string; shot_id?: string | null; settings?: Record<string, unknown> }
type GraphEdge = CanvasHandoffEdge & { source?: string; target?: string }
export type HandoffGraph = { revision: string; nodes: GraphNode[]; edges: GraphEdge[] }
type GraphReader = (projectId: string, canvasId: string) => HandoffGraph
type GraphSaver = (projectId: string, canvasId: string, payload: unknown) => HandoffGraph

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const sorted = (values: Iterable<string>) => [...new Set(values)].sort()
function conflict(message: string, code = 'canvas_handoff_conflict'): never {
  throw Object.assign(new Error(message), { statusCode: 409, code })
}
function invalid(message: string): never { throw Object.assign(new Error(message), { statusCode: 422 }) }
const nodeHash = (node: GraphNode) => hash(node)
const edgeHash = (edge: GraphEdge) => hash(edge)

/** Sorted identity makes equal scopes hash equally regardless of selection order. */
export function canvasHandoffIntentHash(source: CanvasHandoffReceipt['source'], target: { projectId: string; canvasId: string }) {
  return hash({ version: 1, project_id: target.projectId, canvas_id: target.canvasId,
    design_id: source.design_id, scene_ids: source.scene_ids, shot_ids: source.shot_ids,
    shot_versions: source.shot_versions, handoff_signature: source.handoff_signature })
}

export function canvasHandoffContentHash(changes: { add: CanvasHandoffChanges; update?: CanvasHandoffChanges }) {
  const entries = changeEntries(changes)
  return hash(entries.map(([kind, id, value]) => [kind, id, hash(value)]).sort((left, right) =>
    String(left[0]! + left[1]!).localeCompare(String(right[0]! + right[1]!))))
}

function changeEntries(changes: { add: CanvasHandoffChanges; update?: CanvasHandoffChanges }) {
  return [
    ...changes.add.nodes.map(node => ['node', node.id, node] as const),
    ...changes.add.edges.map(edge => ['edge', edge.id, edge] as const),
    ...(changes.update?.nodes || []).map(node => ['node', node.id, node] as const),
    ...(changes.update?.edges || []).map(edge => ['edge', edge.id, edge] as const),
  ]
}

function duplicateIds(values: string[]) { return new Set(values).size !== values.length }

/** Read-only recovery: a missing row only means no receipt was written. */
export function readCanvasHandoff(projectId: string, canvasId: string, intentId: string) {
  const row = one<{ project_id: string; canvas_id: string; receipt: string }>(
    'SELECT project_id, canvas_id, receipt FROM canvas_handoff_receipts WHERE intent_id=?', intentId)
  if (!row) return { status: 'pending' as const }
  if (row.project_id !== projectId || row.canvas_id !== canvasId) {
    conflict('该导入标识属于其他项目或画布，请重新读取目标画布。')
  }
  return { status: 'completed' as const, receipt: JSON.parse(row.receipt) as CanvasHandoffReceipt }
}

function boundSource(input: CanvasHandoffInput): CanvasHandoffReceipt['source'] {
  const sceneIds = sorted(input.source.scene_ids)
  const shotIds = sorted(input.source.shot_ids)
  if (!shotIds.length) invalid('加入画布至少需要一个已保存镜头')
  const designId = input.source.design_id || null
  for (const sceneId of sceneIds) {
    if (!one('SELECT 1 FROM script_scenes WHERE id=? AND project_id=?', sceneId, input.projectId)) {
      conflict('所选场次不属于当前项目，请重新读取分镜。', 'canvas_handoff_source_changed')
    }
  }
  if (designId) {
    const design = one<StoryboardDesign>('SELECT * FROM storyboard_designs WHERE id=? AND project_id=?', designId, input.projectId)
    if (!design) conflict('分镜方案不存在或不属于当前项目，请重新读取分镜。', 'canvas_handoff_source_changed')
    if (design.canvas_id && design.canvas_id !== input.canvasId) {
      conflict('分镜方案属于其他画布，不能写入当前目标。', 'canvas_handoff_target_changed')
    }
  }
  const shotVersions: Record<string, { revision: number; content: string }> = {}
  for (const shotId of shotIds) {
    // Historical shots may be deliberately re-added; deleted ones never may.
    const shot = one<Shot>('SELECT * FROM shots WHERE id=? AND project_id=? AND deleted_at IS NULL', shotId, input.projectId)
    if (!shot) conflict('所选镜头已删除、被新方案取代或不属于当前项目，请重新读取分镜后再加入。', 'canvas_handoff_source_changed')
    if (designId && (shot.design_id || null) !== designId) {
      conflict('所选镜头不属于本次分镜方案，请重新选择。', 'canvas_handoff_source_changed')
    }
    if (sceneIds.length && !sceneIds.includes(shot.source_scene_id || '')) {
      conflict('所选镜头已不属于本次场次范围，请重新读取分镜。', 'canvas_handoff_source_changed')
    }
    shotVersions[shot.id] = { revision: shot.storyboard_revision || 0, content: storyboardShotContentSignature(shot) }
  }
  return { scene_ids: sceneIds, shot_ids: shotIds, design_id: designId,
    handoff_signature: input.source.handoff_signature || null, shot_versions: shotVersions }
}

function replayMatches(receipt: CanvasHandoffReceipt, changes: { add: CanvasHandoffChanges; update?: CanvasHandoffChanges }) {
  const submitted = changeEntries(changes)
  // An empty diff is the normal retry after a committed response was lost:
  // the import already exists on the canvas, so recomputation adds nothing.
  return submitted.every(([kind, id, value]) => receipt.applied[kind === 'node' ? 'nodes' : 'edges']?.[id] === hash(value))
}

/** Validate and merge only the submitted nodes. Unrelated user nodes are never
 * replaced, and the whole graph is written through the same route as manual saves. */
export function completeCanvasHandoff(input: CanvasHandoffInput & { graph: GraphReader; save: GraphSaver }) {
  const context = { projectId: input.projectId, canvasId: input.canvasId }
  return db.transaction(() => {
    const contentHash = canvasHandoffContentHash(input)
    // The receipt is checked before the source is re-read: a committed import
    // must remain recoverable even when the storyboard advanced afterwards.
    const saved = one<{ receipt: string }>('SELECT receipt FROM canvas_handoff_receipts WHERE intent_id=? AND project_id=?',
      input.intentId, input.projectId)
    if (saved) {
      const receipt = JSON.parse(saved.receipt) as CanvasHandoffReceipt
      if (receipt.canvas_id !== input.canvasId) conflict('该导入标识属于其他画布，请重新读取目标画布。')
      if (receipt.content_hash === contentHash || replayMatches(receipt, input)) {
        return { status: 'completed' as const, replayed: true, receipt, graph: input.graph(input.projectId, input.canvasId) }
      }
      conflict('同一导入标识已写入不同内容，不能覆盖原回执；请重新读取画布后确认差异。', 'canvas_handoff_content_conflict')
    }
    const source = boundSource(input)
    const intentHash = canvasHandoffIntentHash(source, context)
    const current = input.graph(input.projectId, input.canvasId)
    if (current.revision !== input.baseRevision) {
      conflict('目标画布已被其他编辑更新，未写入本次分镜；请刷新画布核对后重试。', 'canvas_handoff_target_changed')
    }
    const addNodes = input.add.nodes as GraphNode[], addEdges = input.add.edges as GraphEdge[]
    const updateNodes = (input.update?.nodes || []) as GraphNode[], updateEdges = (input.update?.edges || []) as GraphEdge[]
    const touchedNodeIds = [...addNodes, ...updateNodes].map(node => node.id)
    const touchedEdgeIds = [...addEdges, ...updateEdges].map(edge => edge.id)
    if (duplicateIds(touchedNodeIds) || duplicateIds(touchedEdgeIds)) invalid('本次导入包含重复的节点或连接标识')
    const currentNodeIds = new Set(current.nodes.map(node => node.id)), currentEdgeIds = new Set(current.edges.map(edge => edge.id))
    if (addNodes.some(node => currentNodeIds.has(node.id)) || updateNodes.some(node => !currentNodeIds.has(node.id))) {
      conflict('目标画布节点已变化，请刷新后重试；不会整图覆盖。', 'canvas_handoff_target_changed')
    }
    if (addEdges.some(edge => currentEdgeIds.has(edge.id)) || updateEdges.some(edge => !currentEdgeIds.has(edge.id))) {
      conflict('目标画布连接已变化，请刷新后重试。', 'canvas_handoff_target_changed')
    }
    for (const edge of updateEdges) {
      const previous = current.edges.find(item => item.id === edge.id)!
      if (previous.source !== edge.source || previous.target !== edge.target) conflict('目标画布连接已被修改，请刷新后重试。', 'canvas_handoff_target_changed')
    }
    const shotVersions = source.shot_versions
    for (const node of [...addNodes, ...updateNodes]) {
      const settings = node.settings || {}
      if (node.shot_id) {
        const version = shotVersions[node.shot_id]
        if (!version) conflict('画布节点引用了本次范围外的镜头，请重新选择后加入。', 'canvas_handoff_source_changed')
        if (node.type === 'generation' && Number(settings.storyboard_revision || 0) !== version.revision) {
          conflict('分镜已在本次加入前更新，请刷新分镜与画布后重试。', 'canvas_handoff_source_changed')
        }
      }
      const profileId = settings.visual_profile_id
      if (typeof profileId === 'string' && profileId) {
        const profile = one<{ project_id: string; design_id: string | null }>('SELECT project_id, design_id FROM visual_profiles WHERE id=?', profileId)
        if (!profile || profile.project_id !== input.projectId) invalid('画布设定不属于当前项目')
        if (source.design_id && profile.design_id && profile.design_id !== source.design_id) {
          conflict('画布设定属于其他分镜方案，请重新整理参考后加入。', 'canvas_handoff_source_changed')
        }
      }
    }
    const mergedNodes = [...current.nodes]
    for (const node of updateNodes) mergedNodes[mergedNodes.findIndex(item => item.id === node.id)] = node
    mergedNodes.push(...addNodes)
    const mergedEdges = [...current.edges]
    for (const edge of updateEdges) mergedEdges[mergedEdges.findIndex(item => item.id === edge.id)] = edge
    mergedEdges.push(...addEdges)
    const mergedNodeIds = new Set(mergedNodes.map(node => node.id))
    for (const edge of mergedEdges) {
      if (!mergedNodeIds.has(String(edge.source)) || !mergedNodeIds.has(String(edge.target))) invalid('画布连接必须指向本次写入后的节点')
    }
    const graph = input.save(input.projectId, input.canvasId, { nodes: mergedNodes, edges: mergedEdges, revision: current.revision })
    const appliedNodes = Object.fromEntries([...addNodes, ...updateNodes].map(node => [node.id, nodeHash(node)]))
    const appliedEdges = Object.fromEntries([...addEdges, ...updateEdges].map(edge => [edge.id, edgeHash(edge)]))
    const profileIds = new Set((input.summary?.profile_node_ids || []).filter(id => touchedNodeIds.includes(id)))
    const shotIds = new Set((input.summary?.shot_node_ids || []).filter(id => touchedNodeIds.includes(id)))
    const addedIds = new Set(addNodes.map(node => node.id))
    const addedProfiles = [...profileIds].filter(id => addedIds.has(id)).length
    const addedShots = [...shotIds].filter(id => addedIds.has(id)).length
    const receipt: CanvasHandoffReceipt = {
      version: 1, intent_id: input.intentId, business_id: newId(), project_id: input.projectId, canvas_id: input.canvasId,
      intent_hash: intentHash, content_hash: contentHash, status: 'completed', canvas_revision: graph.revision, source,
      node_ids: [...addedIds], reused_node_ids: touchedNodeIds.filter(id => !addedIds.has(id)),
      profile_node_ids: [...profileIds], shot_node_ids: [...shotIds],
      added: { profiles: addedProfiles, shots: addedShots, references: Math.max(0, addedIds.size - addedProfiles - addedShots) },
      applied: { nodes: appliedNodes, edges: appliedEdges }, created_at: now(),
    }
    run(`INSERT INTO canvas_handoff_receipts (intent_id, project_id, canvas_id, intent_hash, content_hash, status, canvas_revision, receipt, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'completed', ?, ?, ?, ?)`, input.intentId, input.projectId, input.canvasId, intentHash, contentHash,
      graph.revision, JSON.stringify(receipt), receipt.created_at, receipt.created_at)
    return { status: 'completed' as const, replayed: false, receipt, graph }
  }).immediate()
}

/** Pending handoffs stay readable without trusting a client-computed revision. */
export function canvasHandoffSummary(projectId: string, canvasId: string) {
  return all<{ intent_id: string; receipt: string; created_at: string }>(
    'SELECT intent_id, receipt, created_at FROM canvas_handoff_receipts WHERE project_id=? AND canvas_id=? ORDER BY created_at DESC LIMIT 20',
    projectId, canvasId).map(row => {
      const receipt = JSON.parse(row.receipt) as CanvasHandoffReceipt
      return { intent_id: row.intent_id, created_at: row.created_at, node_ids: receipt.node_ids, reused_node_ids: receipt.reused_node_ids,
        added: receipt.added, canvas_revision: receipt.canvas_revision }
    })
}
