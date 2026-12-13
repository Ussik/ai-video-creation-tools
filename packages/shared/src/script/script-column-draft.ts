import { scriptStageArtifacts, type ScriptStage, type StageArtifactType } from './script-stage-content.js'

/** How one column depends on earlier columns of the same stage. This graph is
 * shared by execution, candidate validation and the editor's stale marker so a
 * gap freezes exactly its dependents rather than the whole stage. */
export const scriptColumnDependencies: Record<ScriptStage, Partial<Record<StageArtifactType, readonly StageArtifactType[]>>> = {
  outline: {
    outline: [], synopsis: ['outline'], world: ['outline'],
    structure: ['outline', 'synopsis'], constraints: ['outline', 'world'],
    hooks: ['outline', 'synopsis', 'world', 'structure', 'constraints'],
    foreshadowing: ['outline', 'synopsis', 'world', 'structure', 'constraints', 'hooks'],
    reversals: ['outline', 'synopsis', 'world', 'structure', 'constraints', 'hooks', 'foreshadowing'],
    episode_outline: ['outline', 'synopsis', 'world', 'structure', 'constraints', 'hooks', 'foreshadowing', 'reversals'],
  },
  characters: { characters: [], relationships: ['characters'] },
  locations: {
    locations: [], location_layouts: ['locations'], location_atmosphere: ['locations'],
    location_continuity: ['locations', 'location_layouts', 'location_atmosphere'],
  },
  props: {
    props: [], prop_functions: ['props'], prop_visuals: ['props', 'prop_functions'],
    prop_continuity: ['props', 'prop_functions', 'prop_visuals'],
  },
  episode: { episode_script: [] },
}

export function scriptColumnDependencyTypes(stage: ScriptStage, type: StageArtifactType): readonly StageArtifactType[] {
  return scriptColumnDependencies[stage][type] || []
}

/** Explicit, auditable response problems. Missing columns are separate so the
 * caller can distinguish a gap from a malformed or duplicated column. */
export type ColumnContractIssue = {
  category: 'invalid' | 'duplicate' | 'out_of_scope'
    | 'relationship_endpoint_missing' | 'relationship_endpoint_ambiguous' | 'relationship_endpoint_unverified'
  index: number
  artifact_type?: string
  message: string
}

/** Blocks formal adoption only for deterministic relationship evidence
 * conflicts. Shape warnings stay visible without hiding otherwise usable work. */
export function blockingColumnIssues(issues: readonly ColumnContractIssue[] | undefined): ColumnContractIssue[] {
  return (issues || []).filter(issue => issue.category.startsWith('relationship_endpoint_'))
}

/** Durable per-column candidate state. `dependencies` stores only content
 * fingerprints: prose stays in the candidate documents and never duplicates
 * here. */
export type ColumnDraftState = {
  requested: StageArtifactType[]
  missing: StageArtifactType[]
  /** Dependents whose recorded upstream fingerprint no longer matches the
   * current candidate or accepted prose. */
  stale?: StageArtifactType[]
  dependencies: Partial<Record<StageArtifactType, Record<string, string>>>
  /** Response-shape issues for the latest supplement attempt. They stay
   * blocking until the author explicitly excludes them; excluded items move to
   * issue_history as evidence instead of resurfacing. */
  issues?: ColumnContractIssue[]
  issue_history?: ColumnContractIssue[]
  /** Deterministic character/relationship endpoint validation. */
  relationship_issues?: ColumnContractIssue[]
  /** Candidate prose replaced by an authorized targeted supplement. The saved
   * document is still untouched; keeping the previous candidate makes the
   * replacement recoverable instead of silently discarding an earlier result. */
  replaced_candidates?: Partial<Record<StageArtifactType, { title: string; content: string }>>
}

/** A column is usable when every dependency that is part of this explicit
 * contract or already saved is available. Dependencies outside the requested
 * scope are not invented as a prerequisite for a single-column task. */
export function stageForColumn(type: StageArtifactType): ScriptStage {
  return (Object.keys(scriptStageArtifacts) as ScriptStage[])
    .find(stage => (scriptStageArtifacts[stage] as readonly string[]).includes(type)) || 'outline'
}

export function usableColumnArtifacts(requested: readonly StageArtifactType[], parsed: readonly StageArtifactType[],
  preserved: readonly StageArtifactType[]): Set<StageArtifactType> {
  const available = new Set<StageArtifactType>(preserved)
  const required = new Set<StageArtifactType>([...requested, ...preserved])
  let changed = true
  while (changed) {
    changed = false
    for (const type of parsed) {
      if (available.has(type)) continue
      const dependencies = scriptColumnDependencyTypes(stageForColumn(type), type)
      if (dependencies.every(dependency => !required.has(dependency) || available.has(dependency))) {
        available.add(type)
        changed = true
      }
    }
  }
  return new Set(parsed.filter(type => available.has(type)))
}
