import { createHash } from 'node:crypto'
import { all, one } from '../../infrastructure/database/db.js'
import { scriptStageArtifacts, type StageArtifactType } from '@video-studio/shared/script/script-stage-content'
import { scriptColumnDependencyTypes, stageForColumn, type ColumnContractIssue, type ColumnDraftState } from '@video-studio/shared/script/script-column-draft'
import { relationshipEndpointIssues } from './script-character-relationship-issues.js'

export type ColumnDraftDocument = { artifact_type: StageArtifactType; title: string; content: string; version?: string; original_content?: string }
export type ColumnDraftCarrier = {
  column_draft?: ColumnDraftState
  documents: ColumnDraftDocument[]
  workflow?: { stage: string; artifact_types?: readonly StageArtifactType[] }
}
export type ColumnDraftTargets = { missing: StageArtifactType[]; stale: StageArtifactType[]; issues: ColumnContractIssue[] }

const fingerprint = (content: string) => createHash('sha256').update(content).digest('hex')

/** Accepted project documents for the whole-project stages. Legacy outline and
 * character fields remain authoritative when no artifact row exists. */
function savedProjectColumns(projectId: string): Map<StageArtifactType, string> {
  const saved = new Map<StageArtifactType, string>()
  for (const artifact of all<{ artifact_type: StageArtifactType; content: string }>(
    'SELECT artifact_type,content FROM script_artifacts WHERE project_id=? AND episode_number=0', projectId)) {
    if (artifact.content.trim()) saved.set(artifact.artifact_type, artifact.content)
  }
  const legacy = one<{ outline: string; characters: string }>('SELECT outline,characters FROM scripts WHERE project_id=?', projectId)
  if (legacy?.outline.trim() && !saved.has('outline')) saved.set('outline', legacy.outline)
  if (legacy?.characters.trim() && !saved.has('characters')) saved.set('characters', legacy.characters)
  return saved
}

export function effectiveColumnContent(projectId: string, carrier: ColumnDraftCarrier): Map<StageArtifactType, string> {
  const content = savedProjectColumns(projectId)
  for (const doc of carrier.documents) if (doc.content.trim()) content.set(doc.artifact_type, doc.content)
  return content
}

export function columnDraftRequested(carrier: ColumnDraftCarrier): StageArtifactType[] {
  if (carrier.column_draft?.requested.length) return [...carrier.column_draft.requested]
  if (carrier.workflow?.artifact_types?.length) return [...carrier.workflow.artifact_types]
  const stage = carrier.workflow?.stage as keyof typeof scriptStageArtifacts | undefined
  return stage ? [...scriptStageArtifacts[stage]] : carrier.documents.map(doc => doc.artifact_type)
}

export function columnDraftMissing(projectId: string, carrier: ColumnDraftCarrier): StageArtifactType[] {
  const present = new Set(effectiveColumnContent(projectId, carrier).keys())
  return columnDraftRequested(carrier).filter(type => !present.has(type))
}

/** Record only dependency content hashes. A later manual edit changes the
 * hash, so dependents are visibly stale and cannot be silently written. */
export function columnDraftDependencies(projectId: string, carrier: ColumnDraftCarrier): Partial<Record<StageArtifactType, Record<string, string>>> {
  const content = effectiveColumnContent(projectId, carrier)
  // Only dependencies that belong to this explicit contract or are already
  // available count. A single-column task does not invent an unsaved upstream
  // prerequisite for itself.
  const required = new Set<StageArtifactType>([...(carrier.column_draft?.requested || []), ...content.keys()])
  const dependencies: Partial<Record<StageArtifactType, Record<string, string>>> = {}
  for (const doc of carrier.documents) {
    const stage = stageForColumn(doc.artifact_type)
    const recorded: Record<string, string> = {}
    for (const dependency of scriptColumnDependencyTypes(stage, doc.artifact_type)) {
      if (!required.has(dependency)) continue
      const value = content.get(dependency)
      // Missing initial values are not the same as a known upstream version
      // later changing. For relationship endpoints, however, a relation
      // generated without its biography must not silently become valid when a
      // biography later appears: keep an explicit sentinel for that edge.
      if (value !== undefined) recorded[dependency] = fingerprint(value)
      else if (doc.artifact_type === 'relationships' && dependency === 'characters') recorded[dependency] = 'missing-dependency'
    }
    dependencies[doc.artifact_type] = recorded
  }
  return dependencies
}

export function staleColumnArtifacts(projectId: string, carrier: ColumnDraftCarrier): StageArtifactType[] {
  const recorded = carrier.column_draft?.dependencies
  if (!recorded) return []
  const content = effectiveColumnContent(projectId, carrier)
  const stale: StageArtifactType[] = []
  for (const doc of carrier.documents) {
    // An accepted document carried unchanged into the draft is not a candidate;
    // its own version check protects it. Regenerating it here would overwrite
    // accepted prose instead of supplementing a gap.
    if (doc.version && doc.original_content !== undefined && doc.content === doc.original_content) continue
    const expected = recorded[doc.artifact_type]
    if (!expected) continue
    if (Object.entries(expected).some(([dependency, hash]) => {
      const value = content.get(dependency as StageArtifactType)
      return value === undefined || fingerprint(value) !== hash
    })) stale.push(doc.artifact_type)
  }
  return stale
}

export function relationshipColumnIssues(projectId: string, carrier: ColumnDraftCarrier): ColumnContractIssue[] {
  // Only a draft that actually contains relationship prose has relationship
  // intent. Saved relationships in the project must not block an unrelated
  // outline/location/prop draft.
  if (!carrier.documents.some(doc => doc.artifact_type === 'relationships')) return []
  const content = effectiveColumnContent(projectId, carrier)
  return relationshipEndpointIssues(content.get('characters'), content.get('relationships'))
}

export function columnDraftTargets(projectId: string, carrier: ColumnDraftCarrier): ColumnDraftTargets {
  const missing = columnDraftMissing(projectId, carrier)
  const stale = staleColumnArtifacts(projectId, carrier).filter(type => !missing.includes(type))
  // A relationship edge with an unsupported/ambiguous endpoint is also a
  // targeted repair unit, not a reason to discard the usable biography.
  if (relationshipColumnIssues(projectId, carrier).length && !missing.includes('relationships')) stale.push('relationships')
  return { missing, stale: [...new Set(stale)], issues: carrier.column_draft?.issues || [] }
}

export function buildColumnDraftState(projectId: string, carrier: ColumnDraftCarrier, options: {
  requested?: readonly StageArtifactType[]; issues?: ColumnContractIssue[]
} = {} ): ColumnDraftState {
  const requested = [...(options.requested || columnDraftRequested(carrier))]
  const base = { ...carrier, column_draft: { requested, missing: [], dependencies: {} } }
  const present = new Set(effectiveColumnContent(projectId, base).keys())
  const dependencies = columnDraftDependencies(projectId, base)
  const withDependencies = { ...base, column_draft: { requested, missing: [], stale: [], dependencies } }
  return {
    requested,
    missing: requested.filter(type => !present.has(type)),
    stale: staleColumnArtifacts(projectId, withDependencies),
    dependencies,
    relationship_issues: relationshipColumnIssues(projectId, withDependencies),
    ...(options.issues !== undefined ? { issues: options.issues } : carrier.column_draft?.issues?.length ? { issues: carrier.column_draft.issues } : {}),
  }
}
