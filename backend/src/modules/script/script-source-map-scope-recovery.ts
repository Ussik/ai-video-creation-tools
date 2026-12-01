import { createHash } from 'node:crypto'
import type { ScriptSourceAnalysis, ScriptSourceSection } from '@video-studio/shared/script/script-source-document'
import { resolveSourceSections, sourceMapSchema, sourceSectionRanges, validateSourceCoverage, workPassages, type SourcePassage } from './script-source-map.js'

const scopeFailure = '目录输出范围恢复未完成：'
const evidenceFailure = '目录页证据修复未完成：'
export const sourceMapScopeFailureCode = 'source_map_scope_recovery_unsupported'

export function sourceMapEvidenceFailure(message: string) {
  return Object.assign(new Error(evidenceFailure + message), { statusCode: 422, code: 'source_map_page_evidence_invalid' })
}

export function sourceMapEvidenceRetry(state: ScriptSourceAnalysis, content: string) {
  const message = state.failure?.message
  if (state.status !== 'failed' || state.phase !== 'reading' || !message || !state.work || state.story_work || state.story) return
  if (message.startsWith(evidenceFailure) && state.work[state.completed_chunks]?.result) {
    return { index: state.completed_chunks, message }
  }
  // Legacy runs could save the entire map before its evidence passed validation.
  if (!message.endsWith('原文证据校验失败，不能发布') || state.completed_chunks !== state.work.length) return
  for (const [index, page] of state.work.entries()) {
    const end = page.offset + page.length
    try {
      validateSourceCoverage(content.slice(0, end), state.sections.filter(section => section.offset < end), content)
    } catch (issue) {
      if (issue instanceof Error && issue.message === message) return { index, message }
      return
    }
  }
}

function unsupported(detail: string): never {
  throw Object.assign(new Error(scopeFailure + detail + '；完整原候选已保留，未改写、删除或强行移动事实坐标。'), {
    statusCode: 422, code: sourceMapScopeFailureCode,
  })
}

export function sourceMapScopeRetry(state: ScriptSourceAnalysis, passages: SourcePassage[]) {
  const page = state.work?.[state.completed_chunks]
  if (state.status !== 'failed' || state.phase !== 'reading' || !page?.result ||
    !state.failure?.message.startsWith(scopeFailure) && page.boundary_repair?.status !== 'failed') return
  const candidate = sourceMapSchema.safeParse(page.result)
  if (!candidate.success) return
  const selected = workPassages(passages, page)
  const first = selected[0]?.units[0]?.id, last = selected.at(-1)?.units.at(-1)?.id
  if (first === undefined || last === undefined) return
  const outside = candidate.data.sections.map(section => section.start_unit).filter(id => id < first || id > last)
  if (!outside.length && page.boundary_repair?.status !== 'failed') return
  const diagnosis = outside.length ? `上次越界起点为 ${outside.slice(0, 12).join('、')}。` : ''
  return { page, message: `本页目录首项必须从编号 ${first} 开始，后续起点必须严格递增且不超过 ${last}。${diagnosis}请重新生成本页完整目录。` }
}

/** A model can return a valid prefix of the next output window while reading
 * the full source. Move only proven whole sections to that adjacent window's
 * private continuation seed. A seed is never a completed page or coverage. */
export function recoverAdjacentSourceMapScope(state: ScriptSourceAnalysis, passages: SourcePassage[],
  nextPrompt: (currentSections: ScriptSourceSection[]) => string, persist: () => void): boolean {
  const index = state.completed_chunks, work = state.work?.[index]
  if (!work?.result) return false
  const original = sourceMapSchema.parse(work.result)
  const currentPassages = workPassages(passages, work)
  const currentUnits = currentPassages.flatMap(passage => passage.units)
  const currentIds = new Set(currentUnits.map(unit => unit.id))
  const globalUnits = passages.flatMap(passage => passage.units), globalIds = new Set(globalUnits.map(unit => unit.id))
  // Unknown or prior-page IDs can be coordinate typos handled by the original
  // boundary repair. Only genuine future coordinates establish scope overflow.
  const firstFutureUnit = globalUnits.find(unit => unit.offset >= work.offset + work.length)?.id ?? Infinity
  if (!original.sections.some(section => section.start_unit >= firstFutureUnit && globalIds.has(section.start_unit))) return false
  const next = state.work?.[index + 1]
  if (!next || work.offset + work.length !== next.offset) unsupported('没有连续的紧邻下一输出页，不能自动归位')
  if (state.revision_reuse?.status === 'pending' && state.revision_reuse.planned_pages.includes(index + 1)) {
    unsupported('下一页已有修订沿用候选，不能覆盖其来源')
  }
  if (next.result !== undefined || next.scope_recovery || next.boundary_repair || next.output_checkpoint &&
    (next.output_checkpoint.raw !== undefined || next.output_checkpoint.correction || next.output_checkpoint.pages || next.output_checkpoint.seed)) {
    unsupported('下一页已有待处理候选或续传断点，不能覆盖')
  }
  if (original.sections.some((section, sectionIndex) => !globalIds.has(section.start_unit) ||
    sectionIndex > 0 && section.start_unit <= original.sections[sectionIndex - 1]!.start_unit)) {
    unsupported('原候选起点并非全文真实且严格递增的坐标')
  }
  const split = original.sections.findIndex(section => !currentIds.has(section.start_unit))
  if (split < 1 || original.sections.slice(split).some(section => currentIds.has(section.start_unit))) unsupported('候选不是当前页加下一页的连续前缀')
  const nextPassages = workPassages(passages, next), nextUnits = nextPassages.flatMap(passage => passage.units)
  const nextIds = new Set(nextUnits.map(unit => unit.id))
  const currentResult = sourceMapSchema.parse({ sections: original.sections.slice(0, split) })
  const nextResult = sourceMapSchema.parse({ sections: original.sections.slice(split) })
  if (nextResult.sections[0]!.start_unit !== nextUnits[0]!.id || nextResult.sections.some(section => !nextIds.has(section.start_unit))) {
    unsupported('越窗章节未从紧邻下一页首句段开始，或跨入更远页')
  }
  // Exact section evidence must remain inside its assigned semantic section,
  // not merely somewhere on the same output page. No text is synthesized here.
  let resolvedCurrent: ReturnType<typeof resolveSourceSections>, resolvedNext: ReturnType<typeof resolveSourceSections>
  try {
    resolvedCurrent = resolveSourceSections(currentResult, currentPassages, passages)
    sourceSectionRanges(nextResult, nextPassages)
    resolvedNext = resolveSourceSections(nextResult, nextPassages, passages)
  } catch { unsupported('归位后的章节起点未通过完整连续边界校验') }
  // The page split itself is still safe when section starts are valid. A
  // cross-section evidence reference belongs to the later evidence-repair
  // stage, which can repair that individual item or leave it pending. Do not
  // turn one bad reference into a page-wide scope failure.
  const inputHash = createHash('sha256').update(nextPrompt(structuredClone(resolvedCurrent.sections))).digest('hex')
  const beforeWork = structuredClone(work), beforeNext = structuredClone(next)
  work.scope_recovery = { candidate: structuredClone(original), next_page: index + 1, next_input_hash: inputHash }
  work.result = currentResult
  delete work.output_checkpoint
  delete work.boundary_repair
  next.output_checkpoint = { ...(next.output_checkpoint || {}), seed: { input_hash: inputHash, sections: structuredClone(nextResult.sections) } }
  // Both halves enter one synchronous durable snapshot. A persistence failure
  // cannot leave only one half adopted by the current in-memory execution.
  try { persist() }
  catch (issue) { state.work![index] = beforeWork; state.work![index + 1] = beforeNext; throw issue }
  return true
}
