import { sourceMapSectionSchema } from '../script/script-source-map.js'
import { isSourceAnalysisContract } from './source-analysis-contracts.js'
import { z } from 'zod'

type RecordValue = Record<string, unknown>
const record = (value: unknown): value is RecordValue => !!value && typeof value === 'object' && !Array.isArray(value)

const arrayFields = new Set(['items', 'sections', 'characters', 'timeline', 'threads', 'uncertainties', 'events', 'verdicts', 'roles'])
function recoverSerializedArrays(value: RecordValue): RecordValue {
  const result = { ...value }
  for (const field of arrayFields) {
    if (typeof result[field] !== 'string') continue
    try {
      const parsed = JSON.parse(result[field] as string)
      if (Array.isArray(parsed)) result[field] = parsed
    } catch { /* Keep malformed text for the strict schema to report. */ }
  }
  return result
}

/** Rename only a known scalar alias. Conflicting or unknown data remains for
 * the original contract/business validation; no fact is silently discarded. */
function alias(value: unknown, from: string, to: string): unknown {
  if (!record(value) || !Object.hasOwn(value, from) || typeof value[from] !== 'string' ||
    Object.hasOwn(value, to) && value[to] !== value[from]) return value
  const result = { ...value, [to]: value[from] }
  delete result[from]
  return result
}

/** Apply only the directory contract's existing trim semantics. Keep invalid
 * types and unknown fields intact for the strict contract and repair planner. */
function trimFields(value: unknown, fields: readonly string[]): unknown {
  if (!record(value)) return value
  const result = { ...value }
  for (const field of fields) if (typeof result[field] === 'string') result[field] = result[field].trim()
  return result
}

type JsonSchema = Record<string, unknown>
let directoryEntryWire: JsonSchema | undefined
const directoryEntryWireSchema = (): JsonSchema => directoryEntryWire ??= z.toJSONSchema(sourceMapSectionSchema, { io: 'input', unrepresentable: 'any' }) as JsonSchema

function dereferenceDirectorySchema(schema: JsonSchema, root: JsonSchema): JsonSchema {
  if (typeof schema.$ref !== 'string' || !schema.$ref.startsWith('#/')) return schema
  let value: unknown = root
  for (const key of schema.$ref.slice(2).split('/')) value = value && typeof value === 'object' ? (value as JsonSchema)[key.replace(/~1/g, '/').replace(/~0/g, '~')] : undefined
  return value && typeof value === 'object' && !Array.isArray(value) ? dereferenceDirectorySchema(value as JsonSchema, root) : schema
}

function directorySchemaBranch(branches: JsonSchema[], value: unknown, root: JsonSchema): JsonSchema | undefined {
  return branches.find(item => {
    const resolved = dereferenceDirectorySchema(item, root)
    if (Array.isArray(value)) return resolved.type === 'array'
    if (value === null) return resolved.type === 'null' || Array.isArray(resolved.type) && (resolved.type as unknown[]).includes('null')
    if (typeof value === 'number') return resolved.type === 'integer' || resolved.type === 'number' || Array.isArray(resolved.type) && (resolved.type as unknown[]).some(kind => kind === 'integer' || kind === 'number')
    if (typeof value !== 'object') return resolved.type === typeof value || Array.isArray(resolved.type) && (resolved.type as unknown[]).includes(typeof value)
    return resolved.type === 'object' || !!resolved.properties
  })
}

/** Drop keys the closed directory-entry schema does not define, including nested
 * objects. Aliases are already applied. An entry's own complete flag is removed
 * here and is never copied onto the page. */
function stripDirectoryEntry(value: unknown, schema: JsonSchema, root: JsonSchema): unknown {
  schema = dereferenceDirectorySchema(schema, root)
  const branches = (schema.anyOf || schema.oneOf) as JsonSchema[] | undefined
  if (branches?.length) {
    const branch = directorySchemaBranch(branches, value, root)
    return branch ? stripDirectoryEntry(value, branch, root) : value
  }
  if (Array.isArray(value)) {
    const items = schema.items
    return items && typeof items === 'object' && !Array.isArray(items) ? value.map(item => stripDirectoryEntry(item, items as JsonSchema, root)) : value
  }
  if (!value || typeof value !== 'object') return value
  const properties = schema.properties as Record<string, JsonSchema> | undefined
  if (!properties || schema.additionalProperties !== false) return value
  const result: RecordValue = {}
  for (const key of Object.keys(properties)) if (Object.hasOwn(value as RecordValue, key)) result[key] = stripDirectoryEntry((value as RecordValue)[key], properties[key]!, root)
  return result
}

/** A character-only occurrence alias equal to an event's primary evidence
 * carries no extra location. Remove only this exact numeric duplicate, never
 * a differing location that could hide an out-of-chapter event. Original wire
 * bytes remain in the request ledger; all support references stay intact. */
function normalizeEventEvidence(value: unknown): unknown {
  if (!record(value) || !record(value.evidence)) return value
  const evidence = value.evidence
  if (!Number.isSafeInteger(evidence.unit_id) || (evidence.unit_id as number) < 0 || evidence.occurrence_unit_id !== evidence.unit_id) return value
  const { occurrence_unit_id: _duplicate, ...retained } = evidence
  return { ...value, evidence: retained }
}

/** Normalize directory wire values before selecting repair targets, so Zod's
 * existing trim/default behavior cannot appear to change unrelated fields
 * after a valid patch. This code-owned path allowlist never relaxes schemas. */
export function normalizeSourceOutput(name: string, value: unknown): unknown {
  if (!record(value)) return value
  if (isSourceAnalysisContract(name)) value = recoverSerializedArrays(value)
  if (!record(value)) return value
  if (name === 'script_source_map_boundary_repair') {
    // A missing operation list means no operation of that kind. This is not a
    // missing source fact: preserve explicit null, conflicting actions and all
    // unknown fields for the unchanged schema and boundary checks to reject.
    if (!Object.hasOwn(value, 'prefix_sections') && Array.isArray(value.starts)) return { ...value, prefix_sections: [] }
    if (!Object.hasOwn(value, 'starts') && Array.isArray(value.prefix_sections)) return { ...value, starts: [] }
    return value
  }
  const key = name === 'script_source_map' ? 'sections' : name === 'script_source_map_page' ? 'items' : undefined
  if (!key || !Array.isArray(value[key])) return value
  return { ...value, [key]: value[key].map(section => {
    if (!record(section)) return section
    const normalized: RecordValue = { ...trimFields(section, ['title', 'summary']) as RecordValue,
      // These are the only optional defaulted directory fields. Wire null is
      // already treated as omitted by restoreOptionalNulls, then defaulted by
      // Zod; perform that same deterministic step before repair comparison.
      ...(section.continues_previous == null ? { continues_previous: false } : {}),
      ...(section.open_threads == null ? { open_threads: [] }
        : Array.isArray(section.open_threads) ? { open_threads: section.open_threads.map(thread => typeof thread === 'string' ? thread.trim() : thread) } : {}),
      ...(Array.isArray(section.characters) ? { characters: section.characters.map(character =>
        trimFields(alias(character, 'details', 'description'), ['name', 'description'])) } : {}),
      ...(Array.isArray(section.events) ? { events: section.events.map(event =>
        normalizeEventEvidence(trimFields(alias(event, 'description', 'summary'), ['summary']))) } : {}),
    }
    // The full directory keeps unknown keys for its repair planner. A page
    // entry is strict and has no local repair, so undefined keys are removed
    // before that schema runs. The page object's own complete flag stays put.
    if (name !== 'script_source_map_page') return normalized
    const wire = directoryEntryWireSchema()
    return stripDirectoryEntry(normalized, wire, wire)
  }) }
}
