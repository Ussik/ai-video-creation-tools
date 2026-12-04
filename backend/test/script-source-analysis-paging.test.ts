import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { ScriptSourceAnalysis, ScriptSourceStory } from '@video-studio/shared/script/script-source-document'
import { resolveSourceSections, scriptSourcePassages, sourceAnalysisPipelineVersion, sourceMapSchema, sourceWorkPlan,
  validateSourceCoverage, workPassages, type SourceMapResult } from '../src/modules/script/script-source-map.js'
import { sourceAnalysisFixture } from './fixtures/script-source-analysis.js'

const testData = await mkdtemp(join(tmpdir(), 'studio-source-analysis-paging-'))
process.env.VIDEO_STUDIO_DATA_DIR = testData
const { db, initDb, newId, now, run } = await import('../src/infrastructure/database/db.js')
const { createScriptSourceAnalyzer, scriptSourceAnalysis, scriptSourceVersion } = await import('../src/modules/script/script-source-analysis.js')
const { scriptSourceIndex } = await import('../src/modules/script/script-source-documents.js')
initDb()
after(async () => { db.close(); await rm(testData, { recursive: true, force: true }) })

const mapMarker = '【原文片段】\n', storyMarker = '【全剧整合资料】\n', reviewMarker = '【原稿分析核对资料】\n'
type Unit = { id: number; text: string }
type MapInput = { complete_source: boolean; passages: Array<{ units: Unit[] }>; output_window: {
  page: number; total: number; first_unit: number; last_unit: number; offset: number; length: number
} }
const inputFor = <T>(prompt: string, marker: string): T => JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length))
function normalizationReply(prompt: string, contract?: { name?: string }) {
  if (contract?.name !== 'script_source_normalize') return
  const marker = '【统一剧本资料】\n'
  const input = inputFor<{ first_unit: number; last_unit: number }>(prompt, marker)
  return JSON.stringify({ spans: [{ first_unit: input.first_unit, last_unit: input.last_unit,
    kind: 'other', speaker: null, scene_start: input.first_unit === 0, episode_number: null }] })
}

const limits = { reading: 300, repairing: 300, synthesis: 3000 }
const finalFact = '终场，沈月归还信物，城市恢复流动。'

function screenplay() {
  const headings = Array.from({ length: 59 }, (_, id) => `第${id + 1}集\n`)
  const remaining = 65594 - headings.join('').length
  return headings.map((heading, id) => {
    const length = Math.floor(remaining / headings.length) + (id < remaining % headings.length ? 1 : 0)
    return heading + ['一', '二', '三'].map((scene, sceneId) => {
      const sceneLength = Math.floor(length / 3) + (sceneId < length % 3 ? 1 : 0)
      const prefix = `场次${scene}\n林舟与沈月在第${id + 1}集第${scene}场寻找信物。`
      const suffix = id === 58 && sceneId === 2 ? `${finalFact}\n` : '城门的旧约仍被保留。😀\n \t\n'
      return prefix + '旧城里的人继续寻找原来的时间。'.repeat(50).slice(0, sceneLength - prefix.length - suffix.length) + suffix
    }).join('')
  }).join('')
}
const content = screenplay()
assert.equal(content.length, 65594)
const plan = sourceWorkPlan(scriptSourcePassages(content))
const densePlan = sourceWorkPlan(scriptSourcePassages(content), true)

function project(label: string) {
  const id = newId(), stamp = now()
  run('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)', id, label, stamp, stamp)
  run('INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)', id, '59集完整剧本.txt', content, stamp)
  return id
}
async function terminal(id: string) {
  for (let attempt = 0; attempt < 1000; attempt++) {
    const state = scriptSourceAnalysis(id)
    if (state?.status === 'ready' || state?.status === 'failed') return state
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('analysis did not finish')
}

function assertSourceContext(prompt: string) {
  if (prompt.includes(mapMarker)) {
    const input = inputFor<MapInput>(prompt, mapMarker)
    const units = input.passages.flatMap(passage => passage.units)
    if (input.complete_source) assert.equal(units.map(unit => unit.text).join(''), content)
    else {
      const { first_unit, last_unit, offset, length } = input.output_window
      assert.equal(units.filter(unit => unit.id >= first_unit && unit.id <= last_unit).map(unit => unit.text).join(''), content.slice(offset, offset + length))
      assert.ok(units.map(unit => unit.text).join('').length < content.length)
    }
  } else if (prompt.includes(storyMarker)) {
    const input = inputFor<{ source: { content?: string }; materials: unknown[];
      evidence_input?: { source_ranges: Array<{ content: string; offset: number; length: number }> } }>(prompt, storyMarker)
    if (input.evidence_input) {
      assert.equal(input.source.content, undefined)
      for (const range of input.evidence_input.source_ranges) assert.equal(range.content, content.slice(range.offset, range.offset + range.length))
    } else {
      assert.equal(input.source.content, content)
      assert.equal(input.materials.length, 177)
    }
  } else if (prompt.includes(reviewMarker)) {
    const input = inputFor<{ units: Unit[]; sections: unknown[] }>(prompt, reviewMarker)
    assert.equal(input.units.map(unit => unit.text).join(''), content)
    assert.equal(input.sections.length, 177)
  }
}

function denseMap(input: MapInput) {
  const allUnits = input.passages.flatMap(passage => passage.units)
  const selected = allUnits.filter(unit => unit.id >= input.output_window.first_unit && unit.id <= input.output_window.last_unit)
  const starts = selected.flatMap((unit, index) => index === 0 || /^第\d+集\n/.test(unit.text) || /^场次[二三]\n/.test(unit.text) ? [index] : [])
  return { sections: starts.map((start, index) => {
    const local = selected.slice(start, starts[index + 1] ?? selected.length)
    const fact = local.find(unit => unit.text.includes('林舟与沈月'))!
    const ending = local.filter(unit => unit.text.trim()).at(-1)!
    assert.ok(fact)
    const episode = allUnits.slice(0, allUnits.findIndex(unit => unit.id === local[0]!.id) + 1)
      .filter(unit => /^第\d+集\n/.test(unit.text)).at(-1)!.text.match(/^第(\d+)集/)![1]!
    return { start_unit: local[0]!.id, title: `第${episode}集·${index}场`, episode_number: Number(episode), summary: fact.text.trim(),
      characters: [
        { name: '林舟', description: '寻找信物的主角', evidence: { unit_id: fact.id } },
        { name: '沈月', description: '共同寻找信物的人物', evidence: { unit_id: fact.id } },
      ], events: [{ summary: fact.text.trim(), evidence: { unit_id: fact.id } },
        { summary: ending.text.trim().slice(0, 160), evidence: { unit_id: ending.id } }], open_threads: [], continues_previous: false }
  }) }
}
function reply(prompt: string) {
  assertSourceContext(prompt)
  return prompt.includes(mapMarker) ? JSON.stringify(denseMap(inputFor<MapInput>(prompt, mapMarker))) : sourceAnalysisFixture(prompt)!
}
function assertReady(id: string, state: ScriptSourceAnalysis) {
  assert.equal(state.status, 'ready', state.error || '')
  assert.ok([5, sourceAnalysisPipelineVersion].includes(state.pipeline_version!))
  const expectedPlan = state.map_output_policy === 'dense-v1' ? densePlan : plan
  assert.equal(state.completed_chunks, state.pipeline_version === 5 ? 1 : expectedPlan.length)
  assert.equal(state.total_chunks, state.pipeline_version === 5 ? 1 : expectedPlan.length)
  assert.equal(state.completed_characters, content.length)
  assert.equal(state.sections.length, 177)
  validateSourceCoverage(content, state.sections)
  assert.match(state.sections.at(-1)!.events.at(-1)!.evidence.quote, /沈月归还信物，城市恢复流动/)
  assert.ok(state.story!.timeline.some(event => event.summary.includes(finalFact)))
  assert.notEqual(state.quality?.status, 'passed', 'analysis does not fabricate a quality approval')
  assert.equal(scriptSourceIndex(id)!.story_map!.length, 177)
  assert.equal(db.prepare('SELECT content FROM script_source_documents WHERE project_id=?').get(id)!.content, content)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM script_artifacts WHERE project_id=?').get(id)!.count, 0)
}

test('65k/59-episode dense analysis resumes at the second page after an upstream failure', async () => {
  const id = project('第二页超时续跑'), pages: number[] = []
  let unavailable = true
  const analyzer = createScriptSourceAnalyzer(async (_id, _model, prompt) => {
    assertSourceContext(prompt)
    if (prompt.includes(mapMarker)) {
      const input = inputFor<MapInput>(prompt, mapMarker)
      pages.push(input.output_window.page)
      if (input.output_window.page === 2 && unavailable) throw new Error('上游第二页请求超时')
    }
    return reply(prompt)
  }, limits)
  try {
    analyzer.start(id, 'model')
    const failed = await terminal(id)
    assert.equal(failed.status, 'failed'); assert.equal(failed.completed_chunks, 1)
    assert.equal(failed.sections.length, directorySections(densePlan[0]!))
    assert.equal(failed.completed_characters, densePlan[0]!.length)
    assert.equal(failed.story, undefined); assert.equal(failed.quality, undefined)
    assert.equal(scriptSourceIndex(id)!.story_map, undefined, 'partial pages cannot unlock a published source index')
    assert.match(failed.error!, /目录第 2\/.*上游第二页请求超时/)
    assert.ok(pages.includes(1) && pages.includes(2))
    assert.ok(pages.every(page => page <= 5), 'only the first page and the concurrency window may start')
    await assert.rejects(analyzer.ensure(id, 'model'), /请先重试/)
    const savedFirstPage = structuredClone(failed.sections)
    unavailable = false; analyzer.start(id, 'model')
    const ready = await terminal(id)
    assertReady(id, ready)
    assert.deepEqual(ready.sections.slice(0, savedFirstPage.length), savedFirstPage)
    assert.equal(pages.filter(page => page === 1).length, 1)
    assert.ok(pages.filter(page => page === 2).length >= 2, 'the failed page is requested again and earlier pages stay committed')
  } finally { await analyzer.close() }
})

test('service shutdown and recovery of a persisted running task both resume after saved directory pages', async () => {
  for (const interruptedStatus of ['queued', 'running'] as const) {
    const id = project(`重启续跑-${interruptedStatus}`), firstPages: number[] = [], resumedPages: number[] = []
    let began!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { began = resolve })
    const first = createScriptSourceAnalyzer(async (_id, _model, prompt) => {
      assertSourceContext(prompt)
      if (prompt.includes(mapMarker)) {
        const page = inputFor<MapInput>(prompt, mapMarker).output_window.page
        firstPages.push(page)
        if (page === 3) return new Promise<string>(resolve => { release = () => resolve(reply(prompt)); began() })
      }
      return reply(prompt)
    }, limits)
    first.start(id, 'model'); await started
    for (let attempt = 0; attempt < 50 && (scriptSourceAnalysis(id)?.completed_chunks || 0) < 2; attempt++) {
      await new Promise(resolve => setImmediate(resolve))
    }
    await first.close()
    const interrupted = scriptSourceAnalysis(id)!
    assert.equal(interrupted.status, 'queued'); assert.equal(interrupted.completed_chunks, 2)
    assert.equal(interrupted.started_at, undefined)
    if (interruptedStatus === 'running') {
      interrupted.status = 'running'; interrupted.started_at = '2000-01-01T00:00:00.000Z'
      run('UPDATE script_source_analyses SET status=?,snapshot=? WHERE project_id=?', 'running', JSON.stringify(interrupted), id)
    }
    release()
    await new Promise<void>(resolve => setImmediate(resolve))
    const completedRequests = (db.prepare("SELECT COUNT(*) AS count FROM source_model_requests WHERE project_id=? AND state='completed'").get(id) as { count: number }).count
    assert.ok(completedRequests >= 3, 'finished pages and the late third-page response stay recorded')
    const second = createScriptSourceAnalyzer(async (_id, _model, prompt) => {
      if (prompt.includes(mapMarker)) resumedPages.push(inputFor<MapInput>(prompt, mapMarker).output_window.page)
      return reply(prompt)
    }, limits)
    try {
      second.recover()
      assert.equal(scriptSourceAnalysis(id)!.status, 'paused')
      assert.deepEqual(resumedPages, [], 'restart does not authorize another request')
      second.start(id, 'model')
      const ready = await terminal(id)
      assertReady(id, ready)
      assert.deepEqual(firstPages.slice(0, 3), [1, 2, 3])
      assert.ok(firstPages.every(page => page <= interrupted.completed_chunks + 4), 'directory generation stays inside the four-page window after committed pages')
      assert.equal(resumedPages.includes(3), false, 'the known complete third page is recovered instead of dispatched again')
      assert.deepEqual(ready.sections.slice(0, interrupted.sections.length), interrupted.sections)
      assert.ok(Date.parse(ready.started_at!) > Date.parse('2000-01-01T00:00:00.000Z'))
    } finally { await second.close() }
  }
})

function saveLegacy(id: string, state: ScriptSourceAnalysis) {
  run('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)',
    id, state.id, state.source_version, state.status, JSON.stringify(state), state.updated_at)
}
function legacyState(id: string): ScriptSourceAnalysis {
  return { id: newId(), source_version: scriptSourceVersion({ project_id: id, filename: '59集完整剧本.txt', content, updated_at: '' }), model_id: 'model',
    pipeline_version: 5, status: 'failed', phase: 'reading', completed_chunks: 0, total_chunks: 1, sections: [], error: '旧全文步骤超时', updated_at: now(),
    work: [{ offset: 0, length: content.length, depth: 0 }] }
}
function completeLegacyMap(state: ScriptSourceAnalysis) {
  const passages = scriptSourcePassages(content), units = passages.flatMap(passage => passage.units)
  const value = denseMap({ complete_source: true, passages, output_window: { page: 1, total: 1, first_unit: 0,
    last_unit: units.at(-1)!.id, offset: 0, length: content.length } })
  state.sections = resolveSourceSections(sourceMapSchema.parse(value), passages).sections
  state.completed_chunks = 1; state.completed_characters = content.length; state.phase = 'synthesis'
}
function legacyStory(state: ScriptSourceAnalysis): ScriptSourceStory {
  return { summary: '已保存的整剧理解，继续复核时不能重写。', characters: ['林舟', '沈月'].map(name => ({ name, aliases: [], description: '原文明示人物', section_ids: [0] })),
    timeline: state.sections.map((section, id) => ({ summary: section.events.map(event => event.summary).join('；').slice(0, 600), section_ids: [id] })),
    threads: [{ setup: '寻找信物', payoff: finalFact, section_ids: [0, state.sections.length - 1] }],
    ending: { summary: finalFact, section_ids: [state.sections.length - 1] }, uncertainties: [] }
}

test('v5 failed analysis without a completed map adopts the new output plan instead of repeating the old whole-map work', async () => {
  const id = project('旧版零进度迁移'), pages: number[] = []
  saveLegacy(id, legacyState(id))
  const analyzer = createScriptSourceAnalyzer(async (_id, _model, prompt) => {
    if (prompt.includes(mapMarker)) pages.push(inputFor<MapInput>(prompt, mapMarker).output_window.page)
    return reply(prompt)
  }, limits)
  try {
    const queued = analyzer.start(id, 'model')
    assert.equal(queued.pipeline_version, sourceAnalysisPipelineVersion)
    assert.equal(queued.total_chunks, plan.length); assert.ok(plan.length > 1)
    assert.equal(queued.completed_chunks, 0)
    assertReady(id, await terminal(id))
    assert.deepEqual(pages, plan.map((_, index) => index + 1))
  } finally { await analyzer.close() }
})

test('v5 completed maps and stories retain validated progress while only unfinished synthesis runs', async () => {
  for (const withStory of [false, true]) {
    const id = project(`旧版完整目录-${withStory}`), state = legacyState(id), calls: string[] = []
    completeLegacyMap(state)
    if (withStory) state.story = legacyStory(state)
    saveLegacy(id, state)
    const analyzer = createScriptSourceAnalyzer(async (_id, _model, prompt) => {
      calls.push(prompt.includes(mapMarker) ? 'map' : prompt.includes(storyMarker) ? 'story' : 'quality')
      return reply(prompt)
    }, limits)
    try {
      analyzer.start(id, 'model'); const ready = await terminal(id)
      assertReady(id, ready)
      assert.deepEqual(ready.sections, state.sections)
      assert.equal(calls.includes('map'), false)
      if (withStory) {
        assert.deepEqual(ready.story, state.story)
        assert.deepEqual(calls, [])
      } else assert.ok(calls.includes('story'))
    } finally { await analyzer.close() }
  }
})

test('a page with a rejected boundary repair is replaced from the last saved page', async () => {
  const id = project('坏页范围隔离'), pages: number[] = [], corrections: string[] = []
  const boundaryMarker = '【目录边界定点修复】\n'
  let invalid = true
  const analyzer = createScriptSourceAnalyzer(async (_id, _model, prompt) => {
    if (prompt.includes(boundaryMarker)) {
      corrections.push(prompt)
      const input = inputFor<{ first_unit: number; issues: Array<{ kind: string; actual: number }> }>(prompt, boundaryMarker)
      assert.ok(input.issues.some(issue => issue.kind === 'out_of_window' && issue.actual === 0))
      return JSON.stringify({ prefix_sections: [], starts: [{ section_index: 0, start_unit: invalid ? 0 : input.first_unit }] })
    }
    if (prompt.includes(mapMarker)) {
      const input = inputFor<MapInput>(prompt, mapMarker)
      pages.push(input.output_window.page)
      if (input.output_window.page === 2 && invalid) {
        const value = denseMap(input)
        value.sections[0]!.start_unit = 0
        return JSON.stringify(value)
      }
    }
    return reply(prompt)
  }, limits)
  try {
    analyzer.start(id, 'model'); const failed = await terminal(id)
    assert.equal(failed.status, 'failed'); assert.equal(failed.completed_chunks, 1)
    assert.match(failed.error!, /目录输出范围恢复未完成/)
    assert.equal(corrections.length, 0, 'the default path does not call boundary repair')
    assert.ok(pages.includes(1) && pages.includes(2))
    assert.equal(scriptSourceIndex(id)!.story_map, undefined)
    const saved = structuredClone(failed.sections)
    assert.ok(failed.work![1]!.result, 'unvalidated candidates remain private checkpoints')
    assert.equal(failed.work![1]!.boundary_repair, undefined)
    const source = db.prepare('SELECT updated_at FROM script_source_documents WHERE project_id=?').get(id) as { updated_at: string }
    invalid = false
    analyzer.start(id, 'model', { explicitDispatch: true, sourceUpdatedAt: source.updated_at, checkpointRetryId: failed.id })
    const ready = await terminal(id)
    assertReady(id, ready)
    assert.deepEqual(ready.sections.slice(0, saved.length), saved)
    assert.equal(pages.filter(page => page === 1).length, 1)
    assert.equal(pages.filter(page => page === 2).length, 2, 'resume replaces only the rejected second page')
    assert.equal(corrections.length, 0)
  } finally { await analyzer.close() }
})

test('a legacy full-rebuild correction resumes saved pages after an actual upstream interruption', async () => {
  const id = project('旧质量全重建检查点续跑'), pages: number[] = []
  const saved = legacyState(id), firstWork = plan[0]!, passages = scriptSourcePassages(content)
  const selected = workPassages(passages, firstWork), units = selected.flatMap(passage => passage.units)
  const fullInput: MapInput = { complete_source: true, passages, output_window: { page: 1, total: plan.length,
    first_unit: units[0]!.id, last_unit: units.at(-1)!.id, offset: firstWork.offset, length: firstWork.length } }
  const firstResult = denseMap(fullInput)
  saved.pipeline_version = sourceAnalysisPipelineVersion
  saved.work = structuredClone(plan); saved.total_chunks = plan.length; saved.completed_chunks = 1
  saved.sections = resolveSourceSections(sourceMapSchema.parse(firstResult), selected).sections
  saved.completed_characters = firstWork.length
  saved.quality = { input_hash: 'legacy-reviewed-analysis', status: 'issues', findings: [
    { kind: 'causality', explanation: '核对要求保留结局中信物归还的因果',
      unit_ids: [passages.flatMap(passage => passage.units).find(unit => unit.text.includes(finalFact))!.id] },
  ] }
  saved.quality_rebuild_for = saved.quality.input_hash
  saveLegacy(id, saved)
  const before = structuredClone(saved.sections)
  let unavailable = true
  const analyzer = createScriptSourceAnalyzer(async (_id, _model, prompt) => {
    assertSourceContext(prompt)
    if (prompt.includes(mapMarker)) {
      const page = inputFor<MapInput>(prompt, mapMarker).output_window.page
      pages.push(page)
      assert.doesNotMatch(prompt, /【原稿分析核对资料】|【原稿分析定点修补资料】/)
      if (page === 2 && unavailable) throw new Error('上游重建第二页连接中断')
    }
    return reply(prompt)
  }, limits)
  try {
    const queued = analyzer.start(id, 'model')
    assert.equal(queued.completed_chunks, 1); assert.deepEqual(queued.sections, before)
    const interrupted = await terminal(id)
    assert.equal(interrupted.status, 'failed'); assert.equal(interrupted.completed_chunks, 1)
    assert.equal(interrupted.quality_rebuild_for, saved.quality.input_hash)
    assert.deepEqual(interrupted.sections, before)
    unavailable = false
    const continuing = analyzer.start(id, 'model')
    assert.deepEqual(continuing.sections, before)
    const ready = await terminal(id)
    assertReady(id, ready)
    assert.deepEqual(ready.sections.slice(0, before.length), before)
    assert.equal(pages.filter(page => page === 2).length, 2, 'the interrupted page is sent again after the saved prefix')
    assert.equal(ready.quality_rebuild_for, saved.quality_rebuild_for, 'historical diagnostics are retained without executing the old rebuild loop')
  } finally { await analyzer.close() }
})

import { TextOutputLimitError, TextProviderError } from '../src/infrastructure/providers/text-errors.js'
function directorySections(work: { offset: number; length: number }) {
  const units = workPassages(scriptSourcePassages(content), work).flatMap(passage => passage.units)
  return units.filter((unit, index) => index === 0 || /^第\d+集\n/.test(unit.text) || /^场次[二三]\n/.test(unit.text)).length
}
function directoryFloor(sections: SourceMapResult['sections']): number {
  return sections.reduce((floor, section) => {
    const ids = [
      section.start_unit,
      ...section.events.flatMap(item => [item.evidence.unit_id, ...(item.evidence.supporting_unit_ids || [])]),
      ...section.characters.flatMap(item => [item.evidence.unit_id, item.evidence.occurrence_unit_id, ...(item.evidence.supporting_unit_ids || [])].filter((id): id is number => id !== undefined)),
    ]
    return ids.reduce((maximum, id) => Math.max(maximum, id), floor)
  }, -1)
}
function directoryRemainder(prompt: string, source: MapInput, retained: SourceMapResult['sections']) {
  assert.equal(prompt.includes('已保留完整结果'), false, 'retained directory entries are not stacked into the next prompt')
  assert.equal(prompt.includes('【目录条目续传】'), false)
  assert.equal(prompt.includes(JSON.stringify(retained)), false, 'committed directory JSON is not repeated')
  const input = inputFor<MapInput>(prompt, mapMarker)
  assert.equal(input.complete_source, false)
  assert.equal(input.output_window.page, source.output_window.page)
  const units = scriptSourcePassages(content).flatMap(passage => passage.units)
  const floor = directoryFloor(retained)
  const floorUnit = units.find(unit => unit.id === floor)
  const last = units.find(unit => unit.id === source.output_window.last_unit)
  assert.ok(floorUnit && last)
  const suffix = content.slice(floorUnit.offset + floorUnit.text.length, source.output_window.offset + source.output_window.length)
  const actual = input.passages.flatMap(passage => passage.units)
  assert.deepEqual(actual.map(unit => unit.text).join(''), suffix, 'continuation carries only the page text after the last committed unit')
  assert.ok(actual.every(unit => unit.id > floor && unit.id <= last.id))
  assert.equal(prompt.includes(content.slice(0, floorUnit.offset + floorUnit.text.length)), false, 'committed source text is absent')
  const expected = sourceMapSchema.parse(denseMap(source)).sections
  assert.deepEqual(retained, expected.slice(0, retained.length))
  assert.ok(!prompt.includes('未闭合目录条目'), 'the incomplete item is never retained or sent back')
  const items = expected.slice(retained.length)
  return { input, retained, result: JSON.stringify({ items, complete: true }) }
}
function truncatedDirectory(input: MapInput) {
  const sections = denseMap(input).sections
  assert.ok(sections.length > 2)
  return '{"sections":[' + sections.slice(0, 2).map(section => JSON.stringify(section)).join(',') +
    ',{"start_unit":' + sections[2]!.start_unit + ',"title":"未闭合目录条目'
}
function checkpointDirectoryItems(state: ScriptSourceAnalysis) {
  return Object.values(state.work![state.completed_chunks]!.output_checkpoint!.pages!.steps).flatMap(step => {
    const value = step.value as { items: unknown[]; complete: boolean }
    assert.equal(value.complete, false, 'partial directory items do not complete the output window')
    return value.items
  })
}

test('dense first-page output truncation continues once from the remaining source and finishes all 177 sections', async () => {
  const id = project('首目录页截断自动续传'), fullPages: number[] = [], continuationPrefixes: number[] = []
  let firstInput: MapInput | undefined
  const analyzer = createScriptSourceAnalyzer(async (_id, _model, prompt, contract) => {
    const normalized = normalizationReply(prompt, contract)
    if (normalized) return normalized
    if (contract?.name === 'script_source_map_page') {
      const partial = scriptSourceAnalysis(id)!
      const continuation = directoryRemainder(prompt, firstInput!, checkpointDirectoryItems(partial))
      assert.equal(partial.status, 'running')
      assert.equal(partial.failure, undefined)
      assert.equal(partial.completed_chunks, 0)
      assert.deepEqual(partial.sections, [])
      assert.deepEqual(partial.work!.map(({ offset, length, depth }) => ({ offset, length, depth })), densePlan)
      assert.equal(scriptSourceIndex(id)!.story_map, undefined)
      assert.deepEqual(checkpointDirectoryItems(partial), continuation.retained, 'every complete prefix is durable before dispatch')
      continuationPrefixes.push(continuation.retained.length)
      return continuation.result
    }
    if (contract?.name === 'script_source_map') {
      assertSourceContext(prompt)
      const input = inputFor<MapInput>(prompt, mapMarker)
      fullPages.push(input.output_window.page)
      if (input.output_window.page === 1) {
        assert.equal(firstInput, undefined, 'the truncated full-page request must never repeat')
        firstInput = input
        throw new TextOutputLimitError(truncatedDirectory(input), 'max_output_tokens', { output_tokens: 8188 })
      }
    }
    return reply(prompt)
  }, limits)
  try {
    analyzer.start(id, 'model')
    const ready = await terminal(id)
    assertReady(id, ready)
    assert.deepEqual(fullPages, densePlan.map((_, index) => index + 1), 'normal later pages still take one full-page call each')
    assert.deepEqual(continuationPrefixes, [2])
    const expectedFirst = resolveSourceSections(sourceMapSchema.parse(denseMap(firstInput!)),
      workPassages(scriptSourcePassages(content), densePlan[0]!)).sections.map((section, unit_id) => ({ ...section, unit_id }))
    assert.deepEqual(ready.sections.slice(0, expectedFirst.length), expectedFirst, 'continued items retain exact boundaries and evidence')
  } finally { await analyzer.close() }
})

test('dense directory continuation disconnect persists two private items and a fresh analyzer resumes only map pages', async () => {
  const id = project('目录条目续传重启恢复'), fullPages: number[] = [], resumedPrefixes: number[] = []
  let firstInput: MapInput | undefined, interrupted = false
  const first = createScriptSourceAnalyzer(async (_id, _model, prompt, contract) => {
    const normalized = normalizationReply(prompt, contract)
    if (normalized) return normalized
    if (contract?.name === 'script_source_map') {
      assertSourceContext(prompt)
      const input = inputFor<MapInput>(prompt, mapMarker)
      assert.equal(input.output_window.page, 1)
      fullPages.push(input.output_window.page)
      firstInput = input
      throw new TextOutputLimitError(truncatedDirectory(input), 'max_output_tokens', { output_tokens: 8188 })
    }
    assert.equal(contract?.name, 'script_source_map_page')
    const continuation = directoryRemainder(prompt, firstInput!, checkpointDirectoryItems(scriptSourceAnalysis(id)!))
    assert.equal(continuation.retained.length, 2)
    assert.equal(interrupted, false, 'a nonretryable transport failure stops the current run')
    interrupted = true
    throw new TextProviderError('目录续页传输断开', false, 'stream_read_error')
  }, limits)
  let failed: ScriptSourceAnalysis
  try {
    first.start(id, 'model')
    failed = await terminal(id)
    assert.equal(failed.status, 'failed')
    assert.equal(failed.completed_chunks, 0)
    assert.equal(failed.completed_characters, 0)
    assert.deepEqual(failed.sections, [])
    assert.equal(scriptSourceIndex(id)!.story_map, undefined, 'private item prefixes cannot publish a source index')
    assert.match(failed.error!, /目录续页传输断开/)
    assert.deepEqual(checkpointDirectoryItems(failed), sourceMapSchema.parse(denseMap(firstInput!)).sections.slice(0, 2))
    assert.equal(failed.work![0]!.result, undefined)
    assert.equal(failed.work![0]!.output_checkpoint!.raw, undefined)
    assert.ok(!JSON.stringify(failed.work![0]!.output_checkpoint).includes('未闭合目录条目'))
    assert.deepEqual(failed.work!.map(({ offset, length, depth }) => ({ offset, length, depth })), densePlan)
    const { scriptSourceDocument } = await import('../src/modules/script/script-source-documents.js')
    const exposed = scriptSourceDocument(id)!.analysis!
    assert.equal(Object.hasOwn(exposed, 'work'), false)
    assert.equal(exposed.resume?.available, true)
    assert.match(exposed.resume!.message, /当前页 2 个完整条目/)
    assert.deepEqual(fullPages, [1])
  } finally { await first.close() }
  const savedCheckpoint = structuredClone(failed!.work![0]!.output_checkpoint)
  const resumed = createScriptSourceAnalyzer(async (_id, _model, prompt, contract) => {
    const normalized = normalizationReply(prompt, contract)
    if (normalized) return normalized
    if (contract?.name === 'script_source_map_page') {
      const continuation = directoryRemainder(prompt, firstInput!, checkpointDirectoryItems(scriptSourceAnalysis(id)!))
      resumedPrefixes.push(continuation.retained.length)
      if (resumedPrefixes.length === 1) assert.deepEqual(scriptSourceAnalysis(id)!.work![0]!.output_checkpoint, savedCheckpoint)
      return continuation.result
    }
    if (contract?.name === 'script_source_map') {
      const input = inputFor<MapInput>(prompt, mapMarker)
      assert.ok(input.output_window.page > 1, 'restart must never regenerate the truncated first full page')
      fullPages.push(input.output_window.page)
    }
    return reply(prompt)
  }, limits)
  try {
    const queued = resumed.start(id, 'model')
    assert.deepEqual(queued.work![0]!.output_checkpoint, savedCheckpoint)
    assert.deepEqual(queued.work!.map(({ offset, length, depth }) => ({ offset, length, depth })), densePlan)
    const ready = await terminal(id)
    assertReady(id, ready)
    assert.deepEqual(resumedPrefixes, [2])
    assert.deepEqual(fullPages, densePlan.map((_, index) => index + 1))
    const expectedFirst = resolveSourceSections(sourceMapSchema.parse(denseMap(firstInput!)),
      workPassages(scriptSourcePassages(content), densePlan[0]!)).sections.map((section, unit_id) => ({ ...section, unit_id }))
    assert.deepEqual(ready.sections.slice(0, expectedFirst.length), expectedFirst)
  } finally { await resumed.close() }
})

test('directory scope failure retries only the rejected page and stops after five automatic attempts', async () => {
  const id = project('目录越界断点重试')
  const pages: number[] = []
  let rejectPage = true
  const analyzer = createScriptSourceAnalyzer(async (_id, _model, prompt, contract) => {
    const normalized = normalizationReply(prompt, contract)
    if (normalized) return normalized
    if (contract?.name !== 'script_source_map') throw new Error('fixture synthesis stop')
    const input = inputFor<MapInput>(prompt, mapMarker)
    const { page, first_unit, last_unit } = input.output_window
    pages.push(page)
    const section = { start_unit: first_unit, title: '目录测试', episode_number: null, summary: '目录测试', characters: [], events: [] }
    if (page === 3 && rejectPage) {
      return JSON.stringify({ sections: [section, { ...section, start_unit: last_unit + 10 }] })
    }
    return JSON.stringify({ sections: [section] })
  }, limits, { automaticRetries: true })
  try {
    analyzer.start(id, 'model', { extractionOnly: true, explicitDispatch: true })
    const failed = await terminal(id)
    assert.equal(failed.completed_chunks, 2, failed.error || "")
    assert.equal(failed.automatic_retry_attempt, 5)
    assert.equal(pages.filter(page => page === 1).length, 1)
    assert.equal(pages.filter(page => page === 2).length, 1)
    assert.equal(pages.filter(page => page === 3).length, 6, 'the rejected page is tried once and then five automatic retries')
    assert.ok(pages.every(page => page <= failed.completed_chunks + 4), 'a failed page stops new work outside the four-page lookahead')
    const requestedBeforeResume = pages.length
    rejectPage = false
    const source = db.prepare('SELECT updated_at FROM script_source_documents WHERE project_id=?').get(id) as { updated_at: string }
    analyzer.start(id, 'model', { extractionOnly: true, explicitDispatch: true, sourceUpdatedAt: source.updated_at, checkpointRetryId: failed.id })
    const resumed = await terminal(id)
    assert.equal(resumed.completed_chunks, failed.total_chunks)
    assert.deepEqual(resumed.sections.slice(0, failed.sections.length), failed.sections)
    const resumedPages = pages.slice(requestedBeforeResume)
    assert.deepEqual(resumedPages.filter(page => page === 3), [3], 'resume requests the rejected page once')
    assert.ok(resumedPages.every(page => page > 2), 'resume does not regenerate committed pages')
  } finally { await analyzer.close() }
})

test('directory output limit with no closed item shrinks once, then stops and keeps earlier pages', async () => {
  const id = project('目录无闭合条目额度失败')
  let pageCalls = 0
  let fullWindow: MapInput | undefined
  let sawRunningShrink = false
  const analyzer = createScriptSourceAnalyzer(async (_id, _model, prompt, contract) => {
    const normalized = normalizationReply(prompt, contract)
    if (normalized) return normalized
    if (contract?.name === 'script_source_map_page') {
      pageCalls++
      assert.equal(pageCalls, 1, 'a slice with no closed entry is retried once, not twice')
      const shrunk = inputFor<MapInput>(prompt, mapMarker)
      const state = scriptSourceAnalysis(id)!
      assert.equal(state.status, 'running')
      assert.equal(state.failure, undefined)
      sawRunningShrink = true
      assert.equal(shrunk.output_window.page, fullWindow!.output_window.page)
      assert.equal(shrunk.output_window.first_unit, fullWindow!.output_window.first_unit)
      assert.ok(shrunk.output_window.length < fullWindow!.output_window.length)
      assert.ok(shrunk.output_window.last_unit < fullWindow!.output_window.last_unit)
      throw new TextOutputLimitError('{"items":[{"start_unit":', 'max_output_tokens', { output_tokens: 16384 })
    }
    if (contract?.name === 'script_source_map') {
      const input = inputFor<MapInput>(prompt, mapMarker)
      if (input.output_window.page === 3) {
        fullWindow = input
        throw new TextOutputLimitError('{"sections":[{"start_unit":', 'max_output_tokens', { output_tokens: 16384 })
      }
    }
    return reply(prompt)
  }, limits)
  try {
    analyzer.start(id, 'model')
    const failed = await terminal(id)
    assert.equal(sawRunningShrink, true)
    assert.equal(failed.status, 'failed', failed.error || '')
    assert.equal(failed.completed_chunks, 2)
    assert.ok(failed.sections.length > 0, 'pages saved before the exhausted page stay valid')
    assert.equal(failed.failure?.kind, 'output_limit')
    assert.match(failed.failure?.message || '', /已达到模型输出长度上限/)
    assert.equal(JSON.stringify(failed.failure).includes('source_request_unknown'), false)
    assert.equal(failed.error?.includes('source_request_unknown'), false)
    assert.equal(pageCalls, 1)
    assert.equal(failed.work?.[2]?.output_checkpoint?.pages, undefined)
    assert.equal(failed.work?.[2]?.output_checkpoint?.raw, undefined)
  } finally { await analyzer.close() }
})

test('truncated directory output with closed entries continues from the cursor in the same start', async () => {
  const id = project('目录截断按游标继续')
  let pageCalls = 0
  let firstInput: MapInput | undefined
  const statuses: string[] = []
  const analyzer = createScriptSourceAnalyzer(async (_id, _model, prompt, contract) => {
    const normalized = normalizationReply(prompt, contract)
    if (normalized) return normalized
    if (contract?.name === 'script_source_map_page') {
      pageCalls++
      const state = scriptSourceAnalysis(id)!
      statuses.push(state.status)
      assert.equal(state.failure, undefined)
      assert.equal(state.completed_chunks, 0)
      assert.deepEqual(state.sections, [])
      const retained = checkpointDirectoryItems(state)
      const continuation = directoryRemainder(prompt, firstInput!, retained)
      if (pageCalls === 1) {
        assert.equal(retained.length, 1)
        const next = sourceMapSchema.parse(denseMap(firstInput!)).sections[1]!
        throw new TextOutputLimitError('{"items":[' + JSON.stringify(next) + ',{"start_unit":1,"title":"仍未闭合', 'max_output_tokens', { output_tokens: 16384 })
      }
      assert.equal(pageCalls, 2)
      assert.equal(retained.length, 2)
      return continuation.result
    }
    if (contract?.name === 'script_source_map') {
      const input = inputFor<MapInput>(prompt, mapMarker)
      if (input.output_window.page === 1) {
        assert.equal(firstInput, undefined)
        firstInput = input
        const sections = denseMap(input).sections
        assert.ok(sections.length > 2)
        throw new TextOutputLimitError('{"sections":[' + JSON.stringify(sections[0]) +
          ',{"start_unit":' + sections[1]!.start_unit + ',"title":"未闭合目录条目', 'max_output_tokens', { output_tokens: 16384 })
      }
    }
    return reply(prompt)
  }, limits)
  try {
    analyzer.start(id, 'model')
    const ready = await terminal(id)
    assertReady(id, ready)
    assert.deepEqual(statuses, ['running', 'running'])
    assert.equal(pageCalls, 2)
    const expectedFirst = resolveSourceSections(sourceMapSchema.parse(denseMap(firstInput!)),
      workPassages(scriptSourcePassages(content), densePlan[0]!)).sections.map((section, unit_id) => ({ ...section, unit_id }))
    assert.deepEqual(ready.sections.slice(0, expectedFirst.length), expectedFirst)
  } finally { await analyzer.close() }
})
