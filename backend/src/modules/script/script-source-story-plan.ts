import type { ScriptSourceAnalysis, ScriptSourceStory } from '@video-studio/shared/script/script-source-document'

export type SourceStoryTask = {
  key: string; kind: 'overview' | 'characters' | 'characters_merge' | 'timeline' | 'threads' | 'uncertainties'
  target_names?: string[]; section_ids?: number[]; include_additional_characters?: boolean
  scope_version?: 2
  merge_candidates?: ScriptSourceStory['characters']; coverage_parent?: string
  /** Binds an explicitly reset pending task to a fresh model request identity. */
  recovery_round?: number
}

export function groups<T>(items: T[], size: number): T[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size))
}

/** Bound the expected response, not the source supplied for understanding.
 * Dense chapters receive smaller windows; sparse chapters need fewer full reads.
 * A single dense chapter remains intact and is never silently truncated. */
function outputGroups(state: ScriptSourceAnalysis, kind: 'timeline' | 'threads' | 'uncertainties' | 'characters', scopedThreads: boolean, taskPlanVersion = 1): number[][] {
  const result: number[][] = []
  let current: number[] = [], size = 0, sourceSize = 0, indexSize = 0
  for (const [id, section] of state.sections.entries()) {
    const events = section.events.reduce((total, event) => total + Math.max(180, event.summary.length * 2 + 80), 0)
    const threads = (section.open_threads || []).reduce((total, thread) => total + Math.max(240, thread.length * 2 + 100), 0)
    const estimate = kind === 'characters' ? 120 + section.characters.length * 260 : kind === 'timeline' ? 120 + events : kind === 'threads' ? 180 + threads + events / 2
      : 160 + section.summary.length / 2 + events / 4
    const indexEstimate = kind === 'characters' ? section.characters.length * 260 : 0
    const exceedsEvidenceWindow = (scopedThreads && kind !== 'timeline' || taskPlanVersion >= 2) && sourceSize + section.length > 24_000
    const exceedsCharacterIndexBudget = kind === 'characters' && indexSize + indexEstimate > 15_000
    if (current.length && (size + estimate > 12_000 || current.length >= 32 || exceedsEvidenceWindow || exceedsCharacterIndexBudget)) {
      result.push(current); current = []; size = 0; sourceSize = 0; indexSize = 0
    }
    current.push(id); size += estimate; sourceSize += section.length; indexSize += indexEstimate
  }
  if (current.length) result.push(current)
  return result
}

/** Estimate the response footprint from verified directory facts, not source
 * length. These are routing weights only: no output or facts are truncated. */
export function sourceStoryOutputEstimate(state: ScriptSourceAnalysis): number {
  const people = new Map<string, number>()
  let events = 0, threads = 0, summaries = 0
  for (const section of state.sections) {
    summaries += section.summary.length
    for (const character of section.characters) {
      const name = character.name.normalize('NFKC').trim()
      people.set(name, Math.max(people.get(name) || 0, 260, character.description.length * 2 + name.length + 120))
    }
    events += section.events.reduce((total, event) => total + Math.max(180, event.summary.length * 2 + 80), 0)
    threads += (section.open_threads || []).reduce((total, thread) => total + Math.max(240, thread.length * 2 + 100), 0)
  }
  return Math.ceil(1800 + [...people.values()].reduce((total, size) => total + size, 0) + events + threads + summaries / 4)
}

/** Dense short manuscripts need durable dimensions too. Sparse small sources
 * retain one request; without full source only the legacy structural limit can
 * select tasks, whose caller rejects missing original evidence explicitly. */
export function shouldPartitionSourceStory(state: ScriptSourceAnalysis, sourceLength?: number): boolean {
  return (sourceLength || 0) > 32_000 || state.sections.length > 80 ||
    sourceLength !== undefined && sourceStoryOutputEstimate(state) > 16_000
}

export function sourceStoryTasks(state: ScriptSourceAnalysis, legacy = false, enhanced = false, scopedThreads = false, taskPlanVersion = 1): SourceStoryTask[] {
  const names = [...new Map(state.sections.flatMap(section => section.characters.map(character =>
    [character.name.normalize('NFKC').trim(), character.name] as const))).values()]
  // Character batches retain the small evidence-pack scope and coverage recovery.
  const nameGroups = names.length ? groups(names, 12) : [[]]
  const characterTasks = taskPlanVersion >= 3
    ? outputGroups(state, 'characters', false, taskPlanVersion).map((section_ids, index): SourceStoryTask => ({
      key: `characters:${index}`, kind: 'characters', section_ids, include_additional_characters: true,
      target_names: [...new Map(section_ids.flatMap(id => state.sections[id]!.characters
        .map(({ name }) => [name.normalize('NFKC').trim(), name] as const))).values()],
    }))
    : nameGroups.map((target_names, index): SourceStoryTask => ({ key: `characters:${index}`, kind: 'characters', target_names, include_additional_characters: index === 0 }))
  return [
    { key: 'overview', kind: 'overview' },
    ...characterTasks,
    ...(['timeline', 'threads', 'uncertainties'] as const).flatMap(kind =>
      (legacy ? groups(state.sections.map((_, id) => id), 12) : outputGroups(state, kind, scopedThreads, taskPlanVersion))
        .map((section_ids, index): SourceStoryTask => ({ key: `${kind}:${index}`, kind, section_ids, ...(enhanced && kind === 'timeline' ? { scope_version: 2 as const } : {}) }))),
  ]
}
