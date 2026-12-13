import type { ScriptCanvasResult } from '../../shared/api/api'
import type { CanvasEdge, CanvasGraph, CanvasNode } from './ProjectCanvas'

/** The canvas write is a server receipt, not a local event. The UI may only
 * say "已加入" after the receipt records the nodes and the canvas revision. */
export type CanvasHandoffSource = { scene_ids: string[]; shot_ids: string[]; design_id?: string | null; handoff_signature?: string }
export type CanvasHandoffSummary = { profile_node_ids?: string[]; shot_node_ids?: string[] }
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
  node_ids: string[]
  reused_node_ids: string[]
  profile_node_ids: string[]
  shot_node_ids: string[]
  added: { profiles: number; shots: number; references: number }
}
export type CanvasHandoffResult = { status: 'completed'; replayed: boolean; receipt: CanvasHandoffReceipt; graph: CanvasGraph }
export type CanvasHandoffChanges = { add: { nodes: CanvasNode[]; edges: CanvasEdge[] }; update: { nodes: CanvasNode[]; edges: CanvasEdge[] } }
type HandoffErrorBody = { detail?: string; message?: string; code?: string }

export class CanvasHandoffError extends Error {
  code: string
  status: number
  /** The request may have reached the server. Check the receipt before retrying. */
  unknown: boolean
  constructor(message: string, options: { code?: string; status?: number; unknown?: boolean } = {}) {
    super(message)
    this.name = 'CanvasHandoffError'
    this.code = options.code || 'canvas_handoff_failed'
    this.status = options.status || 0
    this.unknown = options.unknown === true
  }
}

/** Stable comparison: server rows keep key order, locally rebuilt nodes may not. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${canonical(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** Only additions and edits are handed off. A removal means the local graph no
 * longer matches the canvas and must be resolved by the user, not by overwrite. */
export function canvasHandoffChanges(base: CanvasGraph, next: CanvasGraph): CanvasHandoffChanges {
  const changes: CanvasHandoffChanges = { add: { nodes: [], edges: [] }, update: { nodes: [], edges: [] } }
  const baseNodes = new Map(base.nodes.map(node => [node.id, node]))
  const nextNodeIds = new Set(next.nodes.map(node => node.id))
  for (const node of base.nodes) if (!nextNodeIds.has(node.id)) throw new Error('本次导入不能删除画布节点，请先保存或撤销其他修改')
  for (const node of next.nodes) {
    const previous = baseNodes.get(node.id)
    if (!previous) changes.add.nodes.push(node)
    else if (canonical(previous) !== canonical(node)) changes.update.nodes.push(node)
  }
  const baseEdges = new Map(base.edges.map(edge => [edge.id, edge]))
  const nextEdgeIds = new Set(next.edges.map(edge => edge.id))
  for (const edge of base.edges) if (!nextEdgeIds.has(edge.id)) throw new Error('本次导入不能删除画布连接，请先保存或撤销其他修改')
  for (const edge of next.edges) {
    const previous = baseEdges.get(edge.id)
    if (!previous) changes.add.edges.push(edge)
    else if (canonical(previous) !== canonical(edge)) changes.update.edges.push(edge)
  }
  return changes
}

/** Deterministic ids keep a retried import byte-identical to its first attempt,
 * so the same intent can return the existing receipt instead of a conflict. */
export function stableCanvasId(seed: string, key: string): string {
  const value = `${seed}:${key}`
  const part = (salt: number) => {
    let hash = 2166136261 ^ salt
    for (let index = 0; index < value.length; index++) { hash ^= value.charCodeAt(index); hash = Math.imul(hash, 16777619) }
    return (hash >>> 0).toString(16).padStart(8, '0')
  }
  return `stable-${[0, 1, 2, 3].map(index => part(index * 0x9e3779b9)).join('')}`
}

export function canvasHandoffSource(result: ScriptCanvasResult): CanvasHandoffSource {
  return { scene_ids: [...result.scene_ids], shot_ids: result.shots.map(shot => shot.id),
    design_id: result.design_id || null, ...(result.handoff_signature ? { handoff_signature: result.handoff_signature } : {}) }
}

export async function writeCanvasHandoff(input: {
  projectId: string; canvasId: string; intentId: string; base: CanvasGraph; next: CanvasGraph
  source: CanvasHandoffSource; summary?: CanvasHandoffSummary; fetchImpl?: typeof fetch
}): Promise<CanvasHandoffResult> {
  const changes = canvasHandoffChanges(input.base, input.next)
  const request = input.fetchImpl || fetch
  let response: Response
  try {
    response = await request(`/api/projects/${input.projectId}/canvases/${input.canvasId}/handoff`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intent_id: input.intentId, base_revision: input.base.revision, source: input.source,
        add: changes.add, ...(changes.update.nodes.length || changes.update.edges.length ? { update: changes.update } : {}),
        ...(input.summary ? { summary: input.summary } : {}) }),
    })
  } catch {
    throw new CanvasHandoffError('画布写入请求没有返回结果。分镜已保存，画布可能已写入；请重试以核对回执。',
      { code: 'canvas_handoff_result_unknown', unknown: true })
  }
  const body = await response.json().catch(() => null) as (CanvasHandoffResult & HandoffErrorBody) | null
  if (!response.ok || !body?.receipt) {
    const message = body?.detail || body?.message || `画布写入失败 (${response.status})`
    throw new CanvasHandoffError(message, { code: body?.code, status: response.status,
      unknown: response.status >= 500 || response.status === 408 })
  }
  return body
}

/** Read-only receipt lookup. Never resubmits node changes. */
export async function readCanvasHandoff(input: {
  projectId: string; canvasId: string; intentId: string; fetchImpl?: typeof fetch
}): Promise<{ status: 'pending' } | { status: 'completed'; receipt: CanvasHandoffReceipt }> {
  const request = input.fetchImpl || fetch
  let response: Response
  try {
    response = await request(`/api/projects/${input.projectId}/canvases/${input.canvasId}/handoff/${encodeURIComponent(input.intentId)}`)
  } catch {
    throw new CanvasHandoffError('无法读取画布写入回执，请检查连接后重试。', { code: 'canvas_handoff_receipt_unavailable', unknown: true })
  }
  const body = await response.json().catch(() => null) as (HandoffErrorBody & { status?: 'pending' | 'completed'; receipt?: CanvasHandoffReceipt }) | null
  if (!response.ok || !body?.status) throw new CanvasHandoffError(body?.detail || body?.message || `读取回执失败 (${response.status})`,
    { code: body?.code, status: response.status, unknown: response.status >= 500 })
  return body.status === 'completed' && body.receipt ? { status: 'completed', receipt: body.receipt } : { status: 'pending' }
}
