import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { ScriptGenerationProgress } from '@video-studio/shared/api/contracts'
import { scriptArtifactTypes, type StageArtifactType } from '@video-studio/shared/script/script-stage-content'
import { all, db, now, one, run } from '../../infrastructure/database/db.js'
import type { GenerationSteps } from './script-generation-steps.js'
import { effectiveScriptSource, scriptDocumentVersion } from './script-source-versions.js'
import { workflowDraftSchema } from './script-workflow.js'
import { columnDraftMissing, columnDraftTargets, relationshipColumnIssues } from './script-column-drafts.js'
import type { ColumnContractIssue } from '@video-studio/shared/script/script-column-draft'

const sourceStep = 'progress:source'
const progressSource = z.object({ source_version: z.string().min(1).nullable(), task_id: z.string().min(1).optional(), hidden: z.boolean().optional() }).strict()
const checkpointSchema = z.object({ prompt: z.string().optional(), steps: z.record(z.string(), z.object({ value: z.unknown() }).passthrough()) }).strict()
type Document = ScriptGenerationProgress['documents'][number]

/** Display metadata does not participate in generation identity or step reuse. */
export function bindScriptGenerationProgressSource(steps: GenerationSteps, sourceVersion: string | null, taskId?: string) {
  const previous = progressSource.safeParse(steps.checkpoint.steps[sourceStep]?.value)
  const value = { source_version: sourceVersion, ...(taskId ? { task_id: taskId } : {}) }
  if (previous.success && JSON.stringify(previous.data) === JSON.stringify(value)) return
  steps.retain(sourceStep, '记录已保留草稿的来源', null, value, value => progressSource.parse(value))
}

function parseJson(raw: string): unknown {
  try { return JSON.parse(raw) } catch { return undefined }
}

function completeDocuments(value: unknown): Document[] {
  // Candidate validation keeps every individually complete column readable.
  // Stage completeness is enforced by the draft/commit path, not by hiding an
  // already validated column from its author.
  const parsed = workflowDraftSchema.safeParse(value)
  if (!parsed.success) return []
  // Validation may trim strings. The displayed draft must retain the exact
  // accepted bytes, including program-injected historical documents.
  const original = (value as { artifacts: Array<{ artifact_type: string; title: string; content: string }> }).artifacts
  return parsed.data.artifacts.map(artifact => {
    const document = original.find(item => item.artifact_type === artifact.artifact_type)!
    return { artifact_type: artifact.artifact_type, title: document.title, content: document.content, episode_number: parsed.data.episode_number }
  })
}

type ColumnPlan = { stage: string; requested: string[]; missing: string[]; issues?: ColumnContractIssue[] }
const columnPlanSchema = z.object({
  stage: z.string().optional(), requested: z.array(z.string()).optional(), missing: z.array(z.string()).optional(),
  issues: z.array(z.object({ category: z.enum(['invalid', 'duplicate', 'out_of_scope', 'relationship_endpoint_missing', 'relationship_endpoint_ambiguous', 'relationship_endpoint_unverified']), index: z.number().int(),
    artifact_type: z.string().optional(), message: z.string() }).strict()).optional(),
}).passthrough()

function columnPlan(value: unknown): ColumnPlan | undefined {
  const parsed = columnPlanSchema.safeParse(value)
  return parsed.success ? parsed.data as ColumnPlan : undefined
}

/** Read-only projection: candidates never become accepted script data here. */
export function scriptGenerationProgress(projectId: string, resolutionVersion?: string): ScriptGenerationProgress | null {
  const source = effectiveScriptSource(projectId)
  const sourceVersion = source ? scriptDocumentVersion(source) : null
  const accepted = all<Document & { updated_at: string }>('SELECT artifact_type,title,content,episode_number,updated_at FROM script_artifacts WHERE project_id=?', projectId)
  type Extras = Partial<Pick<ScriptGenerationProgress, 'draft_id' | 'draft_version' | 'missing_artifacts' | 'stale_artifacts' | 'column_issues'>>
  const retained = (updated_at: string, documents: Document[], checkpoint_key?: string, extras: Extras = {}): ScriptGenerationProgress | null => {
    const pending = documents.filter(document => !accepted.some(saved => saved.artifact_type === document.artifact_type &&
      saved.episode_number === document.episode_number && (saved.title === document.title && saved.content === document.content ||
        checkpoint_key && saved.updated_at >= updated_at)))
    pending.sort((a, b) => a.episode_number - b.episode_number || scriptArtifactTypes.indexOf(a.artifact_type) - scriptArtifactTypes.indexOf(b.artifact_type))
    return pending.length ? { updated_at, ...(checkpoint_key ? { checkpoint_key } : {}), ...extras, documents: pending } : null
  }
  const resolution = one<{ payload: string; updated_at: string }>('SELECT payload,updated_at FROM script_draft_resolutions WHERE project_id=?', projectId)
  if (resolution) {
    const value = parseJson(resolution.payload) as { source_version?: unknown; draft?: unknown } | undefined
    // This version includes project settings and accepted documents as well as
    // the manuscript. The owner supplies its existing canonical identity.
    if (!value || !resolutionVersion || value.source_version !== resolutionVersion) return null
    return retained(resolution.updated_at, completeDocuments(value.draft))
  }
  const pending = one<{ id: string; version: string; payload: string; updated_at: string }>("SELECT id,version,payload,updated_at FROM script_tool_drafts WHERE project_id=? AND status='pending'", projectId)
  if (pending) {
    const value = parseJson(pending.payload)
    if (!value || typeof value !== 'object') return null
    const draft = value as { kind?: unknown; source_version?: unknown; workflow?: unknown; documents?: unknown; column_draft?: unknown }
    if (draft.kind !== 'create' || !draft.workflow || typeof draft.workflow !== 'object' || !Array.isArray(draft.documents)) return null
    const sourceConflict = draft.source_version !== sourceVersion
    const identities = new Map(draft.documents.filter((document): document is { id: string; artifact_type: StageArtifactType } =>
      !!document && typeof document === 'object' && typeof document.id === 'string' && typeof document.artifact_type === 'string'
      ).map(document => [document.artifact_type, document.id]))
    const documents = draft.documents.map(document => document && typeof document === 'object'
      ? { artifact_type: document.artifact_type, title: document.title, content: document.content } : document)
    const parsed = completeDocuments({ ...draft.workflow, artifacts: documents }).map(document => {
      const id = identities.get(document.artifact_type)
      return id ? { ...document, id } : document
    })
    if (!parsed.length) return null
    const carrier = {
      column_draft: draft.column_draft,
      documents: parsed.map(document => ({ artifact_type: document.artifact_type, title: document.title, content: document.content })),
      workflow: draft.workflow,
    } as unknown as import('./script-column-drafts.js').ColumnDraftCarrier
    const columnState = draft.column_draft as { issues?: ColumnContractIssue[] } | undefined
    const missing = columnDraftMissing(projectId, carrier)
    const stale = columnDraftTargets(projectId, carrier).stale
    const relationshipIssues = relationshipColumnIssues(projectId, carrier)
    const issues = [...(columnState?.issues || []), ...relationshipIssues]
    return retained(pending.updated_at, parsed, undefined, {
      ...(columnState ? { draft_id: pending.id, draft_version: pending.version } : {}),
      ...(sourceConflict ? { source_conflict: true } : {}),
      ...(missing.length ? { missing_artifacts: missing } : {}),
      ...(stale.length ? { stale_artifacts: stale } : {}),
      ...(issues.length ? { column_issues: issues } : {}),
    })
  }

  const row = one<{ cache_key: string; payload: string; updated_at: string }>('SELECT cache_key,payload,updated_at FROM script_generation_checkpoints WHERE project_id=?', projectId)
  if (!row) return null
  const checkpoint = checkpointSchema.safeParse(parseJson(row.payload))
  if (!checkpoint.success) return null
  const metadata = checkpoint.data.steps[sourceStep]
  if (metadata) {
    const binding = progressSource.safeParse(metadata.value)
    if (!binding.success || binding.data.hidden || binding.data.source_version !== sourceVersion) return null
    if (binding.data.task_id) {
      const task = one<{ snapshot: string }>('SELECT snapshot FROM script_director_tasks WHERE project_id=? AND id=?', projectId, binding.data.task_id)
      const snapshot = task && parseJson(task.snapshot) as { execution?: { outcome?: { kind?: string } } } | undefined
      if (snapshot?.execution?.outcome?.kind === 'saved' || snapshot?.execution?.outcome?.kind === 'discarded') return null
    }
  } else {
    // Historical checkpoints predate source metadata. Their original prompt
    // contains the complete effective manuscript and, in newer versions, its
    // precise document identity. Do not publish a different manuscript's work.
    const prompt = checkpoint.data.prompt || ''
    if (source ? !prompt.includes(sourceVersion!) && !(source.updated_at <= row.updated_at && prompt.includes(JSON.stringify(source.content)))
      : prompt.includes('"source_kind":"effective"')) return null
  }
  const documents = new Map<string, Document>()
  let plan: ColumnPlan | undefined
  const entries = Object.entries(checkpoint.data.steps).sort(([a], [b]) => Number(a.startsWith('work:document:')) - Number(b.startsWith('work:document:')))
  for (const [key, entry] of entries) {
    if (key.startsWith('work:columns:')) { plan = columnPlan(entry.value); continue }
    if (key !== 'draft' && key !== 'draft:whole' && !/^work:(?:document:)?[^/]+\/draft$/.test(key)) continue
    for (const document of completeDocuments(entry.value)) documents.set(`${document.artifact_type}:${document.episode_number}`, document)
  }
  const values = [...documents.values()]
  const missing = plan?.missing?.filter((type): type is Document['artifact_type'] => scriptArtifactTypes.includes(type as Document['artifact_type'])) || []
  const requested = plan?.requested?.filter((type): type is Document['artifact_type'] => scriptArtifactTypes.includes(type as Document['artifact_type'])) || []
  const carrier = { documents: values.map(document => ({ artifact_type: document.artifact_type, title: document.title, content: document.content })),
    workflow: { stage: plan?.stage || '', artifact_types: requested.length ? requested : undefined } } as import('./script-column-drafts.js').ColumnDraftCarrier
  const liveMissing = columnDraftMissing(projectId, carrier).filter(type => missing.length === 0 || missing.includes(type))
  return retained(row.updated_at, values, row.cache_key, {
    ...(liveMissing.length ? { missing_artifacts: liveMissing } : {}),
    ...(plan?.issues?.length ? { column_issues: plan.issues } : {}),
  })
}

/** Tokens belong to the exact persisted candidate returned by a JSON run. */
export function scriptGenerationProgressCheckpoint(projectId: string) {
  return one<{ checkpoint_key: string; updated_at: string }>('SELECT cache_key AS checkpoint_key,updated_at FROM script_generation_checkpoints WHERE project_id=?', projectId)
}

/** Discard only the reviewed display version; retain every resumable step. */
export function discardScriptGenerationProgress(projectId: string, checkpointKey: string, updatedAt: string) {
  db.transaction(() => {
    const row = one<{ cache_key: string; payload: string; updated_at: string }>('SELECT cache_key,payload,updated_at FROM script_generation_checkpoints WHERE project_id=?', projectId)
    const visible = scriptGenerationProgress(projectId)
    if (!row || row.cache_key !== checkpointKey || row.updated_at !== updatedAt || visible?.checkpoint_key !== checkpointKey || visible.updated_at !== updatedAt) {
      throw Object.assign(new Error('已保留草稿已更新，请刷新后查看当前版本'), { statusCode: 409 })
    }
    const checkpoint = checkpointSchema.parse(parseJson(row.payload))
    const previous = checkpoint.steps[sourceStep]
    const source = effectiveScriptSource(projectId)
    const binding = previous ? progressSource.parse(previous.value) : { source_version: source ? scriptDocumentVersion(source) : null }
    checkpoint.steps[sourceStep] = { ...(previous || { input_hash: createHash('sha256').update('null').digest('hex') }), value: { ...binding, hidden: true } }
    run('UPDATE script_generation_checkpoints SET payload=?,updated_at=? WHERE project_id=?', JSON.stringify(checkpoint), now(), projectId)
  })()
}
