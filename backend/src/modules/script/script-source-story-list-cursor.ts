import { z } from 'zod'
import { recoverArrayStream } from './script-streamed-units.js'
import { sourceTimelineItemSchema } from './script-source-timeline-scope.js'

export type StoryListKind = 'timeline' | 'threads' | 'uncertainties'
const sectionIds = z.array(z.number().int().min(0)).min(1).max(1000)
const threadItemSchema = z.object({ setup: z.string().min(1).max(600), payoff: z.string().max(600).nullable(), section_ids: sectionIds, primary_section_id: z.number().int().min(0).optional() }).strict()
const uncertaintyItemSchema = z.object({ description: z.string().min(1).max(600), section_ids: sectionIds }).strict()
const itemSchema = { timeline: sourceTimelineItemSchema, threads: threadItemSchema, uncertainties: uncertaintyItemSchema }

export function isStoryListKind(kind: string): kind is StoryListKind {
  return kind === 'timeline' || kind === 'threads' || kind === 'uncertainties'
}

/** Half the current window, strictly shorter. One section cannot be shrunk. */
export function shrinkStoryWindow(sectionIds: readonly number[]): number[] | undefined {
  if (sectionIds.length < 2) return
  const size = Math.max(1, Math.floor(sectionIds.length / 2))
  return size < sectionIds.length ? sectionIds.slice(0, size) : undefined
}

type ClosedItem = { section_ids: number[]; primary_section_id?: number }

/** Move to the last committed item's owner inside this batch. */
export function storyListCursor(batch: readonly number[], items: readonly ClosedItem[], from: number, kind: StoryListKind, scopeVersion?: 2): number {
  const index = new Map(batch.map((id, position) => [id, position]))
  let cursor = from
  for (const item of items) {
    const owned = kind === 'timeline' && scopeVersion === 2 && item.primary_section_id !== undefined ? [item.primary_section_id]
      : kind === 'threads' && item.primary_section_id !== undefined ? [item.primary_section_id]
        : item.section_ids
    for (const id of owned) {
      const at = index.get(id)
      if (at !== undefined && at > cursor) cursor = at
    }
  }
  return cursor
}

function illegalUnit(record: Record<string, unknown>, unitIds: ReadonlySet<number>): boolean {
  if (!('unit_id' in record) && !('unit_ids' in record)) return false
  const listed = 'unit_ids' in record ? record.unit_ids : [record.unit_id]
  const ids = Array.isArray(listed) ? listed : [listed]
  return ids.some(id => typeof id !== 'number' || !unitIds.has(id))
}

/** Closed objects only. An illegal chapter or unit stops the walk; a broken
 * object keeps the prefix and does not become an identity failure. */
export function readClosedStoryItems(raw: string, kind: StoryListKind, sectionCount: number, window: readonly number[], unitIds: ReadonlySet<number>): { items: ClosedItem[]; halt: 'schema' | 'identity' | 'end' } {
  const schema = itemSchema[kind]
  const allowed = new Set(window)
  const items: ClosedItem[] = []
  for (const candidate of recoverArrayStream(raw, kind)) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return { items, halt: 'schema' }
    const record = candidate as Record<string, unknown>
    if (illegalUnit(record, unitIds)) return { items, halt: 'identity' }
    const parsed = schema.safeParse(candidate)
    if (!parsed.success) return { items, halt: 'schema' }
    const item = parsed.data
    const primary = 'primary_section_id' in item ? item.primary_section_id : undefined
    if (new Set(item.section_ids).size !== item.section_ids.length || item.section_ids.some(id => id >= sectionCount)) return { items, halt: 'identity' }
    if (!item.section_ids.some(id => allowed.has(id))) return { items, halt: 'identity' }
    if (primary !== undefined && (!item.section_ids.includes(primary) || !allowed.has(primary))) return { items, halt: 'identity' }
    items.push(item)
  }
  return { items, halt: 'end' }
}
