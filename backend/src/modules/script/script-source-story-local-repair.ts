import type { ScriptSourceCharacterEvidenceIssue } from '@video-studio/shared/script/script-source-document'
import { z } from 'zod'
import { fixedLocalRepair, type StructuredOutputLocalPlanner } from '../generation/model-output-local-repair.js'
/** Only schema-addressed fields and explicitly invalid reference entries are
 * eligible. Coverage omissions/identity ambiguity cannot authorize wholesale
 * replacement of a valid array, silent deletion or a new semantic review. */
export function storyPartLocalRepair(schema: z.ZodType, sectionCount: number, evidence: unknown, options?: {
  legacyRoleRepair?: boolean; rejectLegacyRoleRepair?: boolean; characterField?: 'items'; retainedCharacterNames?: ReadonlySet<string>
}): StructuredOutputLocalPlanner {
  return (candidate, failure) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate) || !(schema instanceof z.ZodObject)) return
    const input = candidate as Record<string, unknown>, targets = new Map<string, { key: string; path: Array<string | number>; schema: z.ZodType }>()
    for (const issue of failure.issues) {
      if (issue.path.length > 2) {
        let current: unknown = input, currentSchema: z.ZodType = schema; const path: Array<string | number> = []
        for (const key of issue.path) {
          if (typeof key !== 'string' && typeof key !== 'number' || !current || typeof current !== 'object' || !Object.hasOwn(current, key)) return
          if (currentSchema instanceof z.ZodObject && typeof key === 'string') currentSchema = currentSchema.shape[key]
          else if (currentSchema instanceof z.ZodArray && typeof key === 'number') currentSchema = currentSchema.element as z.ZodType
          else return
          path.push(key); current = (current as any)[key]
          if (typeof key === 'number' || path.length === issue.path.length) break
        }
        if (!currentSchema || Array.isArray(current) || currentSchema instanceof z.ZodObject && !path.some(key => typeof key === 'number')) return
        const key = path.join('_'); targets.set(key, { key, path, schema: currentSchema }); continue
      }
      const [field, index] = issue.path
      if (typeof field !== 'string' || !Object.hasOwn(input, field)) return
      const fieldSchema = schema.shape[field] as z.ZodType | undefined
      if (!fieldSchema) return
      if (typeof index === 'number' && fieldSchema instanceof z.ZodArray && Array.isArray(input[field]))
        targets.set(`${field}_${index}`, { key: `${field}_${index}`, path: [field, index], schema: fieldSchema.element as z.ZodType })
      else if (!Array.isArray(input[field])) targets.set(field, { key: field, path: [field], schema: fieldSchema })
      else return // no whole-list regeneration for a length/coverage error
    }
    for (const [field, items] of Object.entries(input)) {
      const fieldSchema = schema.shape[field]
      if (!(fieldSchema instanceof z.ZodArray) || !Array.isArray(items)) continue
      items.forEach((item, index) => {
        if (!item || typeof item !== 'object' || !Array.isArray(item.section_ids)) return
        if (item.section_ids.some((id: unknown) => !Number.isSafeInteger(id) || Number(id) < 0 || Number(id) >= sectionCount) || new Set(item.section_ids).size !== item.section_ids.length)
          targets.set(`${field}_${index}`, { key: `${field}_${index}`, path: [field, index], schema: fieldSchema.element as z.ZodType })
      })
    }
    const evidenceFailure = failure.error as { sourceEvidenceIssue?: ScriptSourceCharacterEvidenceIssue; sourceRoleEvidenceIssues?: ScriptSourceCharacterEvidenceIssue[] } | undefined
    const evidenceIssue = evidenceFailure?.sourceEvidenceIssue
    const roleIssues = evidenceFailure?.sourceRoleEvidenceIssues || []
    const repairingRoles = roleIssues.length > 0 && !options?.legacyRoleRepair
    if (roleIssues.length && options?.rejectLegacyRoleRepair) throw Object.assign(
      new Error('旧纠正请求只允许修改别名，实际未通过的是身份描述的原文引用。继续可重新生成人物未完成项，并复用已完成的整合结果。'),
      { code: 'source_story_role_repair_plan_invalid', statusCode: 422, structuredOutputContract: 'script_source_story_characters' })
    const characterIssues = repairingRoles ? roleIssues : evidenceIssue ? [evidenceIssue] : []
    const characterField = options?.characterField ?? 'characters'
    const characters = input[characterField], characterList = schema.shape[characterField]
    if (Array.isArray(characters) && characterList instanceof z.ZodArray) {
      const characterSchema = characterList.element as z.ZodObject<any>
      const field = repairingRoles ? 'roles' : 'aliases'
      for (const issue of characterIssues) {
        if (options?.retainedCharacterNames?.has(issue.character_name.normalize('NFKC').trim())) return
        const at = characters.findIndex(item => item?.name === issue.character_name)
        if (at < 0 || options?.characterField && characters.some((item, index) => index > at && item?.name === issue.character_name)) return
        const key = `characters_${at}_${field}`
        targets.set(key, { key, path: [characterField, at, field], schema: characterSchema.shape[field] as z.ZodType })
      }
    }
    const rangeIssue = (failure.error as { sourceEvidenceRangeIssue?: { field: string; indices: number[] } } | undefined)?.sourceEvidenceRangeIssue
    if (rangeIssue && Array.isArray(input[rangeIssue.field]) && schema.shape[rangeIssue.field] instanceof z.ZodArray) {
      rangeIssue.indices.forEach(at => {
        if (at >= 0 && at < (input[rangeIssue.field] as unknown[]).length) {
          targets.set(`${rangeIssue.field}_${at}`, { key: `${rangeIssue.field}_${at}`, path: [rangeIssue.field, at], schema: schema.shape[rangeIssue.field].element as z.ZodType })
        }
      })
    }
    const scopeIssue = (failure.error as { sourceScopeIssue?: { field: string; indices: number[] } } | undefined)?.sourceScopeIssue
    if (scopeIssue && Array.isArray(input[scopeIssue.field]) && schema.shape[scopeIssue.field] instanceof z.ZodArray) {
      scopeIssue.indices.forEach(at => {
        if (at >= 0 && at < (input[scopeIssue.field] as unknown[]).length) {
          targets.set(`${scopeIssue.field}_${at}`, { key: `${scopeIssue.field}_${at}`, path: [scopeIssue.field, at], schema: schema.shape[scopeIssue.field].element as z.ZodType })
        }
      })
    }
    if (!targets.size || targets.size > 200) return
    const promptData: { targets: unknown[]; evidence: unknown; constraints: string; validation_errors?: unknown[] } = {
      targets: [...targets.values()].map(t => ({ key: t.key, value: t.path.reduce<any>((v, key) => v[key], input) })),
      evidence,
      constraints: '只纠正固定字段/引用，保留原事实、否定和前提，不删除事实或补写剧情。资料不足则停止。'
    }
    const errors: unknown[] = []
    for (const issue of characterIssues) errors.push({ type: 'character_evidence', ...issue, action: repairingRoles
      ? '只核对该人物的roles。保留有原文依据的其他身份；为有依据的身份引用真实章节并使用可核验的原文表述，删除无法从原稿核实的身份。'
      : 'aliases只能保留原文真实称呼；职业、部门、职位和身份描述应从aliases移除并由roles或description承载' })
    if (rangeIssue) errors.push({ type: 'evidence_out_of_range', ...rangeIssue })
    if (scopeIssue) errors.push({ type: 'scope_ambiguous', ...scopeIssue })
    if (errors.length) promptData.validation_errors = errors
    return fixedLocalRepair({ candidate, targets: [...targets.values()], prompt: JSON.stringify(promptData) })
  }
}
