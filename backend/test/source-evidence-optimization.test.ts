import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import type { ScriptSourceAnalysis } from '@video-studio/shared/script/script-source-document'
import { adjacentSourcePassages, sourceStoryEvidenceInput } from '../src/modules/script/script-source-evidence-input.js'
import { scriptSourcePassages, sourceWorkPlan } from '../src/modules/script/script-source-map.js'
import { synthesizeSourceStory } from '../src/modules/script/script-source-story.js'
import { sourceAnalysisFixture } from './fixtures/script-source-analysis.js'
import { storyPartLocalRepair } from '../src/modules/script/script-source-story-local-repair.js'
import { sourceStructuredPolicy } from '../src/modules/generation/source-structured-policy.js'
import { generateStructuredOutput } from '../src/modules/generation/model-output.js'
import { streamText, type GenerationModel } from '../src/infrastructure/providers/providers.js'
import { structuredOutputStrategy } from '../src/infrastructure/providers/text-output-capability.js'
import { safeModelResult } from '../src/infrastructure/observability/model-results.js'
function fixture(repetitions = 30) {
  let content = ''
  const state: ScriptSourceAnalysis = { id: 'evidence', source_version: 'v1', model_id: 'fixture', status: 'running', phase: 'synthesis', total_chunks: 1, completed_chunks: 1, sections: [], updated_at: 'now', error: null, analysis_mode: 'extract' }
  for (let id = 0; id < 62; id++) {
    const text = `第${id + 1}集\n` + `${id}号钟只能敲一次，不得提前。`.repeat(repetitions) + '\n', evidence = { offset: content.length, quote: text }
    state.sections.push({ offset: content.length, length: text.length, title: `第${id + 1}集`, episode_number: id + 1, summary: '摘要只用于定位。', characters: [], events: Array.from({ length: 5 }, () => ({ summary: '敲钟前仍须满足限制。', evidence })), open_threads: id === 0 ? ['终章归还信物'] : [] }); content += text
  }
  return { state, source: { filename: 'offline.md', content } }
}
const packet = (prompt: string) => { const marker = '【全剧整合资料】\n'; return JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)) }
test('chapter input keeps global sentence IDs and current/adjacent text without repeating the whole manuscript', () => {
  const { source } = fixture(), passages = scriptSourcePassages(source.content), work = sourceWorkPlan(passages, true)[2]!, units = adjacentSourcePassages(passages, work).flatMap(p => p.units)
  assert.ok(units.map(u => u.text).join('').length < source.content.length / 2)
  for (const u of units) assert.equal(source.content.slice(u.offset, u.offset + u.text.length), u.text)
  assert.ok(units.some(u => u.offset <= work.offset)); assert.ok(units.some(u => u.offset + u.text.length >= work.offset + work.length))
})
test('evidence pack preserves exact conditions, remote locators and expansion without changing facts', () => {
  const { state, source } = fixture(), before = structuredClone(state), task = { key: 'threads:0', kind: 'threads' as const, section_ids: [0] }
  const initial = sourceStoryEvidenceInput(state, source, task), expanded = sourceStoryEvidenceInput(state, source, task, [61])
  assert.deepEqual(initial.selected_section_ids, [0, 1]); assert.equal(initial.position_index.length, 62); assert.ok(initial.position_index[61]!.event_locators.length)
  assert.equal(expanded.source_ranges.at(-1)!.content, source.content.slice(state.sections[61]!.offset)); assert.match(expanded.source_ranges[0]!.content, /只能敲一次，不得提前/); assert.deepEqual(state, before)
})
test('compact character merge keeps the exact evidence and all chapter locators', () => {
  const { state, source } = fixture()
  const task = { key: 'characters_merge:fixture', kind: 'characters_merge' as const, section_ids: [0] }
  const previous = sourceStoryEvidenceInput(state, source, task, [61], true)
  const compact = sourceStoryEvidenceInput(state, source, task, [61], true, true)
  assert.deepEqual(compact.source_ranges, previous.source_ranges)
  assert.deepEqual(compact.facts, previous.facts)
  assert.deepEqual(compact.unresolved, previous.unresolved)
  assert.deepEqual(compact.position_index.map(item => item.id), previous.position_index.map(item => item.id))
  assert.equal(compact.position_index[61]?.episode_number, 62)
  assert.ok(compact.position_index.every(item => !('event_locators' in item) && !('open_threads' in item)))
  assert.ok(JSON.stringify(compact.position_index).length < JSON.stringify(previous.position_index).length)
})
test('global v7 synthesis sends full source to cross-chapter tasks instead of chained evidence expansion', async () => {
  const { state, source } = fixture(), calls: string[] = []
  delete state.analysis_mode
  const generate = async (prompt: string) => {
    const input = packet(prompt), key = input.part.key; calls.push(key)
    if (['threads', 'uncertainties'].includes(input.part.kind)) {
      assert.equal(input.evidence_input, undefined)
      assert.equal(input.complete_source, true)
      assert.equal(input.source.content, source.content)
    }
    return sourceAnalysisFixture(prompt)!
  }
  await synthesizeSourceStory(state, generate, () => {}, new AbortController().signal, undefined, undefined, source)
  assert.ok(calls.some(key => key.startsWith('threads:')))
  assert.ok(calls.some(key => key.startsWith('uncertainties:')))
})
test('each list dimension uses one fixed field patch, preserves siblings, and never resends the original source', async () => {
  const item = z.object({ description: z.string(), section_ids: z.array(z.number().int().min(0)).min(1) }).strict()
  for (const field of ['characters', 'timeline', 'threads', 'uncertainties']) {
    const schema = z.object({ [field]: z.array(item) }).strict(), valid = { description: '限制和否定保持原样。', section_ids: [0] }; let calls = 0
    const value = await generateStructuredOutput(`script_source_story_${field}`, schema, async (prompt, contract) => {
      if (++calls === 1) return JSON.stringify({ [field]: [valid, { description: 7, section_ids: [0] }] })
      assert.match(contract!.name, /_local_repair$/); assert.doesNotMatch(prompt, /DO_NOT_RESEND_WHOLE_SOURCE/)
      return JSON.stringify({ repairs: { [`${field}_1`]: { description: '纠正字段类型', section_ids: [0] } } })
    }, 'DO_NOT_RESEND_WHOLE_SOURCE', { ...sourceStructuredPolicy(), localRepairOnly: true, checkpoint: {}, planLocalRepair: storyPartLocalRepair(schema, 1, { source_ranges: ['必要证据'] }) })
    assert.equal(calls, 2); assert.deepEqual(value[field]![0], valid)
  }
})

test('unsupported character aliases use an aliases-only repair target', () => {
  const schema = z.object({ characters: z.array(z.object({ name: z.string(), aliases: z.array(z.string()), description: z.string(), section_ids: z.array(z.number()) }).strict()) }).strict()
  const candidate = { characters: [{ name: '林清晏', aliases: ['第七科实习调查员'], description: '第七科实习调查员。', section_ids: [0] }] }
  const planner = storyPartLocalRepair(schema, 1, { source_ranges: ['原文'] })
  const repair = planner(candidate, { issues: [], error: Object.assign(new Error('evidence'), { sourceEvidenceIssue: {
    task_key: 'characters:0', character_name: '林清晏', name: '第七科实习调查员', section_ids: [0], evidence_section_ids: [],
  } }) })
  assert.ok(repair)
  const fixed = repair!.apply({ repairs: { characters_0_aliases: [] } }) as typeof candidate
  assert.deepEqual(fixed.characters[0]!.aliases, [])
  assert.equal(fixed.characters[0]!.description, candidate.characters[0]!.description)
})
test('unlocated business errors stop with complete answer retained and zero full corrections', async () => {
  const schema = z.object({ summary: z.string(), threads: z.array(z.string()) }).strict(), checkpoint: any = {}; let calls = 0
  await assert.rejects(generateStructuredOutput('script_source_story', schema, async () => { calls++; return '{"summary":"保存原文","threads":[]}' }, 'source', {
    ...sourceStructuredPolicy(), checkpoint, localRepairOnly: true, validate: () => { throw new Error('unlocated semantic issue') }, planLocalRepair: storyPartLocalRepair(schema, 1, {}) }), /未重发全文/)
  assert.equal(calls, 1); assert.match(checkpoint.original_raw, /保存原文/)
})
for (const protocol of ['responses', 'chat_completions', 'anthropic_messages'] as const) test(`${protocol} explicit result tool makes one request and never executes actions`, async t => {
  let calls = 0; let body: any
  const model: GenerationModel = { id: 'tool-' + protocol, remote_id: 'fixture', modality: 'text', protocol, settings: { structured_output_mode: 'tool_call', text_api: { mode: 'standard', output_mode: 'fixed', max_output_tokens: 8192 } } }
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls++; body = JSON.parse(String(init?.body)); const name = 'submit_structured_result'
    return Response.json(protocol === 'responses' ? { status: 'completed', output: [{ type: 'function_call', call_id: 'call-fixture', name, arguments: '{"ok":true}' }] }
      : protocol === 'chat_completions' ? { choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'call-fixture', type: 'function', function: { name, arguments: '{"ok":true}' } }] } }] }
      : { type: 'message', role: 'assistant', content: [{ type: 'tool_use', id: 'call-fixture', name, input: { ok: true } }], stop_reason: 'tool_use' })
  })
  const provider = { adapter: 'http' as const, base_url: 'https://offline-tool.invalid/v1' }
  assert.equal(structuredOutputStrategy(model, provider).enforcement, 'unverified')
  assert.deepEqual(await generateStructuredOutput('offline_tool_result', z.object({ ok: z.boolean() }).strict(), (prompt, structured_output) => streamText(model, provider, { prompt, structured_output }), 'task'), { ok: true })
  assert.equal(calls, 1); assert.notEqual(body.tool_choice, 'auto'); assert.equal(body.tools.length, 1)
})
test('safe diagnostics include input composition but exclude source content', () => {
  const safe = safeModelResult({ phase: 'structure', status: 'valid', task_key: 'threads:4', input_source_chars: 123, input_index_chars: 45, repair_type: 'syntax_insertions', evidence_expanded: true, source: 'PRIVATE' })!
  assert.equal(safe.input_source_chars, 123); assert.equal(safe.evidence_expanded, true); assert.doesNotMatch(JSON.stringify(safe), /PRIVATE/)
})

test('130 received characters without terminal protocol never become repaired JSON or trigger another request', async t => {
  const partial = '{"threads":[' + '原'.repeat(118)
  assert.equal(partial.length, 130)
  let calls = 0; const metrics: any[] = [], checkpoint: any = {}
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    return new Response([
      { type: 'message_start', message: { content: [] } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: partial } },
    ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const model: GenerationModel = { id: 'partial130', remote_id: 'fixture', modality: 'text', protocol: 'anthropic_messages', settings: {
    structured_output_mode: 'json_schema', text_api: { mode: 'standard', output_mode: 'fixed', max_output_tokens: 8192 } } }
  const generate = (prompt: string, structured_output: any) => streamText(model, { adapter: 'http', base_url: 'https://offline130.invalid/v1' }, { prompt, structured_output }, undefined, undefined, undefined, value => metrics.push(value))
  const schema = z.object({ threads: z.array(z.string()) }).strict()
  await assert.rejects(generateStructuredOutput('script_source_story_threads', schema, generate, 'source', { ...sourceStructuredPolicy(true), guardInitialDispatch: true, checkpoint }))
  assert.equal(calls, 1); assert.equal(checkpoint.raw, undefined); assert.ok(checkpoint.initial_started)
  assert.equal(metrics[0].response_chars, 130); assert.equal(metrics[0].response_complete, false); assert.equal(metrics[0].delivery, 'output_started')
  assert.equal(metrics[0].received_events, 3)
  assert.ok(metrics[0].last_event_ms <= metrics[0].request_elapsed_ms)
  assert.equal(metrics[0].event_silence_ms, metrics[0].request_elapsed_ms - metrics[0].last_event_ms)
  await assert.rejects(generateStructuredOutput('script_source_story_threads', schema, generate, 'source', { ...sourceStructuredPolicy(true), guardInitialDispatch: true, checkpoint }))
  assert.equal(calls, 1)
})

test('new task ambiguous syntax never purchases a model syntax approval or full rewrite', async () => {
  let calls = 0
  await assert.rejects(generateStructuredOutput('script_source_story_threads', z.object({ threads: z.array(z.object({ setup: z.string() })) }), async () => {
    calls++; return '{"threads":[{"setup":"模糊"引号"且未闭合"}'
  }, 'source', { ...sourceStructuredPolicy(true), localRepairOnly: true, checkpoint: {} }))
  assert.equal(calls, 1)
})

test('fresh extraction keeps distant sections discoverable without sending all their facts', async () => {
  const { state, source } = fixture(45), calls: string[] = []
  assert.ok(source.content.length > 32_000)
  const generate = async (prompt: string) => {
    const input = packet(prompt)
    calls.push(input.part.key)
    if (['threads', 'uncertainties'].includes(input.part.kind)) {
      assert.equal(input.complete_source, false)
      assert.equal(input.source.content, undefined)
      const evidence = input.evidence_input
      const legacy = sourceStoryEvidenceInput(state, source, input.part)
      assert.deepEqual(evidence.selected_section_ids, legacy.selected_section_ids)
      assert.deepEqual(evidence.source_ranges, legacy.source_ranges)
      assert.equal(evidence.position_index.length, state.sections.length)
      const unread = evidence.position_index.filter((section: { id: number }) => !evidence.selected_section_ids.includes(section.id))
      assert.ok(unread.length > 0)
      assert.ok(unread.every((section: { event_locators?: unknown }) => section.event_locators === undefined))
      assert.ok(JSON.stringify(evidence.position_index).length < JSON.stringify(legacy.position_index).length)
    }
    return sourceAnalysisFixture(prompt)!
  }
  await synthesizeSourceStory(state, generate, () => {}, new AbortController().signal, undefined, undefined, source)
  assert.ok(calls.some(key => key.startsWith('threads:')))
  assert.ok(calls.some(key => key.startsWith('uncertainties:')))
  assert.equal(state.story_work, undefined)
})
