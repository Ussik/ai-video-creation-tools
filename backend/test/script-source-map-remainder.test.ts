import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScriptSourceAnalysis } from '@video-studio/shared/script/script-source-document'
import { TextOutputLimitError } from '../src/infrastructure/providers/text-errors.js'
import { generateSourceMapOutput } from '../src/modules/script/script-source-map-output.js'
import { scriptSourcePassages, sourceMapSchema, workPassages } from '../src/modules/script/script-source-map.js'

type Checkpoint = NonNullable<NonNullable<ScriptSourceAnalysis['work']>[number]['output_checkpoint']>
const content = '前情：钥匙属于沈月。\n第一场\n林舟找到钥匙。\n第二场\n沈月接过钥匙。\n第三场\n沈月归还钥匙，城市恢复。\n尾声：两人约定回家。\n'
const passages = scriptSourcePassages(content)
const allUnits = passages.flatMap(passage => passage.units)
const first = allUnits.find(unit => unit.text.startsWith('第一场'))!
const after = allUnits.find(unit => unit.text.startsWith('尾声：'))!
const selected = workPassages(passages, { offset: first.offset, length: after.offset - first.offset, depth: 0 })
const starts = ['第一场', '第二场', '第三场'].map(heading => allUnits.find(unit => unit.text.startsWith(heading))!)
const facts = ['林舟找到钥匙', '沈月接过钥匙', '沈月归还钥匙'].map(text => allUnits.find(unit => unit.text.startsWith(text))!)
const sections = sourceMapSchema.parse({ sections: starts.map((unit, index) => ({ start_unit: unit.id, title: unit.text.trim(), episode_number: null,
  summary: facts[index]!.text.trim(), characters: [], events: [{ summary: facts[index]!.text.trim(), evidence: { unit_id: facts[index]!.id } }],
  continues_previous: false, open_threads: [] })) }).sections
const prompt = '结合全部原文理解，只产出 output_window 范围的目录。\n' + JSON.stringify({
  filename: '钥匙.txt', complete_source: true,
  output_window: { page: 1, total: 3, first_unit: first.id, last_unit: selected.flatMap(passage => passage.units).at(-1)!.id },
  passages,
})
const signal = () => new AbortController().signal
const opened = (closed: typeof sections) => '{"sections":[' + closed.map(section => JSON.stringify(section)).join(',') +
  ',{"start_unit":' + sections.at(-1)!.start_unit + ',"title":"未闭合'
function storage() {
  const checkpoint: Checkpoint = {}
  let durable: Checkpoint = {}
  return { checkpoint, persist: () => { durable = structuredClone(checkpoint) }, saved: () => structuredClone(durable) }
}
function savedItems(checkpoint: Checkpoint): unknown[] {
  return Object.values(checkpoint.pages?.steps || {}).flatMap(step => {
    const value = step.value as { items?: unknown[] }
    return Array.isArray(value?.items) ? value.items : []
  })
}

test('an output limit with closed entries continues once and omits committed source', async () => {
  const store = storage()
  const prompts: string[] = []
  const result = await generateSourceMapOutput(prompt, selected, async (request, contract) => {
    prompts.push(request)
    if (contract!.name === 'script_source_map') throw new TextOutputLimitError(opened(sections.slice(0, 2)), 'max_output_tokens', { output_tokens: 16384 })
    assert.equal(contract!.name, 'script_source_map_page')
    assert.equal(prompts.length, 2)
    assert.ok(prompts[1]!.length < prompts[0]!.length)
    for (const text of ['前情：钥匙属于沈月', '第一场', '林舟找到钥匙', '第二场', '沈月接过钥匙', '尾声：两人约定回家']) {
      assert.equal(request.includes(text), false, text)
    }
    assert.equal(request.includes(JSON.stringify(sections.slice(0, 2))), false)
    assert.equal(request.includes('已保留完整结果'), false)
    assert.ok(request.includes('第三场'))
    assert.ok(request.includes('沈月归还钥匙'))
    const body = JSON.parse(request.slice(request.lastIndexOf('【原文片段】\n') + '【原文片段】\n'.length)) as {
      complete_source: boolean; output_window: { page: number; first_unit: number }
    }
    assert.equal(body.complete_source, false)
    assert.equal(body.output_window.page, 1)
    assert.ok(body.output_window.first_unit > facts[1]!.id)
    return JSON.stringify({ items: [sections[2]], complete: true })
  }, { signal: signal(), checkpoint: store.checkpoint, persist: store.persist })
  assert.deepEqual(result.sections, sections)
  assert.equal(prompts.filter((_request, index) => index > 0).length, 1)
})

test('an output limit with no closed entry shrinks the source once and stays an output limit', async () => {
  const store = storage()
  const limit = new TextOutputLimitError('{"sections":[{"start_unit":', 'max_output_tokens', { output_tokens: 16384 })
  const prompts: string[] = []
  await assert.rejects(generateSourceMapOutput(prompt, selected, async request => { prompts.push(request); throw limit },
    { signal: signal(), checkpoint: store.checkpoint, persist: store.persist }), issue => issue === limit)
  assert.equal(prompts.length, 2)
  const marker = '【原文片段】\n'
  const shrunk = JSON.parse(prompts[1]!.slice(prompts[1]!.lastIndexOf(marker) + marker.length)) as { output_window: { length: number; page: number; first_unit: number } }
  const windowLength = selected.at(-1)!.offset + selected.at(-1)!.content.length - selected[0]!.offset
  const firstUnit = selected.flatMap(passage => passage.units)[0]!
  assert.ok(shrunk.output_window.length > 0 && shrunk.output_window.length < windowLength)
  assert.equal(shrunk.output_window.page, 1)
  assert.equal(shrunk.output_window.first_unit, firstUnit.id)
  assert.equal(prompts[1]!.includes(JSON.stringify(sections)), false)
  assert.equal(store.saved().pages, undefined)
  assert.notEqual((limit as { code?: string }).code, 'source_request_unknown')
  assert.equal(limit.delivery, 'completed')
})

test('an output limit whose closed entries already cover the page does not call the model again', async () => {
  const store = storage(), covered = structuredClone(sections)
  const last = selected.flatMap(passage => passage.units).at(-1)!
  covered[2]!.events = [...covered[2]!.events, { summary: '页末已纳入', evidence: { unit_id: last.id } }]
  let calls = 0
  const result = await generateSourceMapOutput(prompt, selected, async () => {
    calls++
    throw new TextOutputLimitError(opened(covered), 'length')
  }, { signal: signal(), checkpoint: store.checkpoint, persist: store.persist })
  assert.equal(calls, 1)
  assert.deepEqual(result.sections, covered)
})

test('a later truncated reply with a new closed entry requests the cursor again and finishes', async () => {
  const store = storage()
  const prompts: string[] = []
  const result = await generateSourceMapOutput(prompt, selected, async (request, contract) => {
    prompts.push(request)
    if (contract!.name === 'script_source_map') throw new TextOutputLimitError(opened(sections.slice(0, 1)), 'length')
    assert.equal(contract!.name, 'script_source_map_page')
    if (prompts.length === 2) {
      assert.deepEqual(savedItems(store.saved()), sections.slice(0, 1))
      throw new TextOutputLimitError('{"items":[' + JSON.stringify(sections[1]) + ',{"start_unit":1,"title":"仍未闭合', 'max_output_tokens', { output_tokens: 16384 })
    }
    assert.equal(prompts.length, 3)
    assert.deepEqual(savedItems(store.saved()), sections.slice(0, 2))
    assert.equal(store.saved().continuation_floor, facts[1]!.id)
    assert.equal(request.includes('沈月接过钥匙'), false)
    assert.ok(request.includes('第三场'))
    return JSON.stringify({ items: [sections[2]], complete: true })
  }, { signal: signal(), checkpoint: store.checkpoint, persist: store.persist })
  assert.deepEqual(result.sections, sections)
  assert.equal(prompts.length, 3)
  assert.equal(store.checkpoint.raw, undefined)
})

test('a continuation with no new closed entry shrinks once and keeps the committed cursor', async () => {
  const store = storage()
  const lengths: number[] = []
  const limit = new TextOutputLimitError('{"items":[{"start_unit":', 'max_output_tokens', { output_tokens: 16384 })
  await assert.rejects(generateSourceMapOutput(prompt, selected, async (request, contract) => {
    if (contract!.name === 'script_source_map') throw new TextOutputLimitError(opened(sections.slice(0, 1)), 'length')
    lengths.push(request.length)
    assert.equal(request.includes('林舟找到钥匙'), false)
    throw limit
  }, { signal: signal(), checkpoint: store.checkpoint, persist: store.persist }), issue => issue === limit)
  assert.equal(lengths.length, 2)
  assert.ok(lengths[1]! < lengths[0]!)
  assert.deepEqual(savedItems(store.saved()), sections.slice(0, 1))
  assert.equal(store.saved().continuation_floor, facts[0]!.id)
  assert.equal(store.checkpoint.raw, undefined)
})
