import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScriptSourceAnalysis, ScriptSourceSection } from '@video-studio/shared/script/script-source-document'
import { sourceCheckpointResponseFact } from '@video-studio/shared/script/script-source-request-recovery'
import { TextOutputLimitError, TextProviderError } from '../src/infrastructure/providers/text-errors.js'
import { sourceStoryProgress, sourceStoryResume } from '../src/modules/script/script-source-story-progress.js'
import { readClosedStoryItems } from '../src/modules/script/script-source-story-list-cursor.js'
import { synthesizeSourceStory } from '../src/modules/script/script-source-story.js'

const signal = () => new AbortController().signal
type Kind = 'timeline' | 'threads' | 'uncertainties'
type Part = { key: string; kind: string; section_ids?: number[]; target_names?: string[]; scope_version?: 2 }
function inputFrom(prompt: string): { source: { content: string }; part: Part } {
  const marker = '【全剧整合资料】\n'
  return JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length))
}
function manuscript() {
  const sections: ScriptSourceSection[] = []
  let content = ''
  for (let id = 0; id < 4; id++) {
    const opening = `第${id + 1}集：角色${id}听见钟声。${id === 0 ? '林舟埋下信物。' : id === 3 ? '资料未交代钟楼由谁修复。众人回家。' : '调查继续。'}`
    const text = `${opening}\n`
    const evidence = { offset: content.length, quote: opening }
    sections.push({ offset: content.length, length: text.length, title: `第${id + 1}集`, episode_number: id + 1, summary: opening,
      characters: [{ name: `角色${id}`, description: `第${id + 1}集出现的人物`, evidence }],
      events: [{ summary: `角色${id}听见钟声`, evidence }],
      open_threads: id === 0 ? ['信物为何遗失'] : [] })
    content += text
  }
  const state: ScriptSourceAnalysis = {
    story_work: { policy: 'source-story-v6', input_hash: 'pending', tasks: [] },
    id: 'short-story-list', source_version: 'source-1', model_id: 'model', status: 'running', phase: 'synthesis',
    completed_chunks: 1, total_chunks: 1, sections, error: null, updated_at: 'now',
  }
  return { state, source: { filename: '四集.txt', content } }
}
function reply(part: Part) {
  const ids = part.section_ids || []
  const last = ids.at(-1)!
  if (part.kind === 'overview') return { covered_section_ids: [0, 1, 2, 3], summary: '角色们听见钟声，最终众人回家。', ending: { summary: '众人回家。', section_ids: [3] } }
  if (part.kind === 'characters') return { characters: part.target_names!.map(name => ({ name, aliases: [], description: `原稿人物${name}`, section_ids: [Number(name.replace('角色', ''))] })) }
  if (part.kind === 'timeline') return { covered_section_ids: ids, timeline: ids.map(id => ({ summary: `角色${id}听见钟声`, section_ids: [id], primary_section_id: id })) }
  if (part.kind === 'threads') return { threads: [{ setup: ids.includes(0) ? '开篇遗失信物' : '后续仍未回收', payoff: null, section_ids: [ids.includes(0) ? 0 : last], primary_section_id: ids.includes(0) ? 0 : last }] }
  return { uncertainties: ids.includes(3) ? [{ description: '原稿未说明钟楼修复者。', section_ids: [3] }] : [] }
}
function truncated(kind: Kind) {
  if (kind === 'timeline') return '{"timeline":[' + JSON.stringify({ summary: '角色0听见钟声', section_ids: [0], primary_section_id: 0 }) + ',' + JSON.stringify({ summary: '角色1听见钟声', section_ids: [1], primary_section_id: 1 }) + ',{"summary":"cut'
  if (kind === 'threads') return '{"threads":[' + JSON.stringify({ setup: '开篇遗失信物', payoff: null, section_ids: [0], primary_section_id: 0 }) + ',{"setup":"cut'
  return '{"uncertainties":[' + JSON.stringify({ description: '原稿未说明钟楼修复者。', section_ids: [0] }) + ',{"description":"cut'
}

test('completed output-limit text is saved and a missing body stays unknown', () => {
  const saved = sourceCheckpointResponseFact({ output_limit: true, raw: '{"timeline":[{"summary":"钟声","section_ids":[0]}]}' })
  assert.equal(saved.response, 'saved_response')
  assert.equal(saved.initial_unknown, false)
  assert.equal(saved.truncated, true)
  const missing = sourceCheckpointResponseFact({ initial_started: { input_hash: 'request' } })
  assert.equal(missing.response, 'unknown_response')
  assert.equal('truncated' in missing, false)
  const kept = readClosedStoryItems(truncated('timeline'), 'timeline', 4, [0, 1, 2, 3], new Set([0]))
  assert.equal(kept.halt, 'end')
  assert.equal(kept.items.length, 2)
  const illegal = readClosedStoryItems('{"timeline":[' + JSON.stringify({ summary: '角色0听见钟声', section_ids: [0], primary_section_id: 0, unit_id: 999999 }) + ']}', 'timeline', 4, [0, 1, 2, 3], new Set([0]))
  assert.equal(illegal.halt, 'identity')
  assert.equal(illegal.items.length, 0)
})

test('output limit with closed items is purchased once and the same integration continues', async () => {
  for (const kind of ['timeline', 'threads', 'uncertainties'] as const) {
    const { state, source } = manuscript()
    const windows: number[][] = []
    const story = await synthesizeSourceStory(state, async (prompt, contract) => {
      const input = inputFrom(prompt)
      assert.equal(input.source.content, source.content)
      if (input.part.kind !== kind) return JSON.stringify(reply(input.part))
      assert.equal(contract?.name, `script_source_story_${kind}`)
      windows.push([...(input.part.section_ids || [])])
      if (windows.length === 1) throw new TextOutputLimitError(truncated(kind), 'length')
      const task = state.story_work!.tasks.find(item => item.key === `${kind}:0`)!
      assert.equal(task.output_candidate?.checkpoint.initial_started, undefined)
      assert.notEqual(sourceCheckpointResponseFact(task.output_candidate?.checkpoint).response, 'unknown_response')
      return JSON.stringify(reply(input.part))
    }, () => {}, signal(), undefined, 1000, source)
    assert.equal(windows.filter(ids => ids.length === 4).length, 1)
    assert.ok(windows.some(ids => ids.length > 0 && ids.length < 4))
    if (kind === 'timeline') {
      assert.equal(story.timeline.length, 4)
      assert.ok(story.timeline.some(item => item.summary.includes('角色0')))
      assert.ok(story.timeline.some(item => item.summary.includes('角色1')))
    }
    if (kind === 'threads') assert.ok(story.threads.some(item => item.setup.includes('信物')))
    if (kind === 'uncertainties') assert.ok(story.uncertainties.some(item => item.description.includes('钟楼')))
    assert.equal(sourceStoryResume(state), undefined)
  }
})

test('saved truncated text is submitted on re-entry without buying it again', async () => {
  const { state, source } = manuscript()
  let arm = true
  const persist = () => {
    const task = state.story_work?.tasks.find(item => item.key === 'timeline:0')
    const checkpoint = task?.output_candidate?.checkpoint
    if (arm && checkpoint?.output_limit && typeof checkpoint.raw === 'string') {
      arm = false
      throw new Error('crash after truncated body saved')
    }
  }
  const windows: number[][] = []
  const generate = async (prompt: string, contract?: { name: string }) => {
    const input = inputFrom(prompt)
    if (input.part.kind !== 'timeline') return JSON.stringify(reply(input.part))
    assert.equal(contract?.name, 'script_source_story_timeline')
    windows.push([...(input.part.section_ids || [])])
    if (windows.length === 1) throw new TextOutputLimitError(truncated('timeline'), 'length')
    return JSON.stringify(reply(input.part))
  }
  await assert.rejects(synthesizeSourceStory(state, generate, persist, signal(), undefined, 1000, source), /检查点保存失败/)
  const task = state.story_work!.tasks.find(item => item.key === 'timeline:0')!
  assert.equal(task.output_candidate?.checkpoint.output_limit, true)
  assert.equal(task.output_candidate?.checkpoint.initial_started, undefined)
  assert.match(String(task.output_candidate?.checkpoint.raw), /角色0听见钟声/)
  assert.equal(sourceStoryTaskStatus(state), 'pending')
  assert.notEqual(sourceStoryResume(state)?.action, 'reconcile_request')
  const before = windows.length
  const story = await synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source)
  assert.equal(windows.filter(ids => ids.length === 4).length, 1)
  assert.equal(windows.length > before, true)
  assert.ok(story.timeline.some(item => item.summary.includes('角色0')))
  assert.ok(story.timeline.some(item => item.summary.includes('角色1')))
  assert.equal(story.timeline.length, 4)
})

test('a request whose body never came back still requires reconciliation', async () => {
  const { state, source } = manuscript()
  let timelineCalls = 0
  const generate = async (prompt: string) => {
    const input = inputFrom(prompt)
    if (input.part.kind !== 'timeline') return JSON.stringify(reply(input.part))
    timelineCalls++
    const error = new TextProviderError('连接在出字后断开', false, 'stream_disconnected')
    error.delivery = 'output_started'
    error.outputStarted = true
    error.responseTerminated = false
    throw error
  }
  await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source), /出字后断开/)
  assert.equal(timelineCalls, 1)
  const task = state.story_work!.tasks.find(item => item.key === 'timeline:0')!
  assert.ok(task.output_candidate?.checkpoint.initial_started)
  assert.equal(sourceStoryResume(state)?.action, 'reconcile_request')
  assert.equal(sourceStoryTaskStatus(state), 'unknown_response')
  const overview = structuredClone(state.story_work!.tasks.find(item => item.key === 'overview')!.result)
  await assert.rejects(synthesizeSourceStory(state, async () => { timelineCalls++; throw new Error('must not repurchase') }, () => {}, signal(), undefined, 1000, source),
    (error: unknown) => (error as { code?: string }).code === 'structured_initial_delivery_pending')
  assert.equal(timelineCalls, 1)
  assert.deepEqual(state.story_work!.tasks.find(item => item.key === 'overview')!.result, overview)
})

test('an illegal unit stops the batch and does not shrink or reconcile saved siblings', async () => {
  const { state, source } = manuscript()
  let timelineCalls = 0
  const generate = async (prompt: string) => {
    const input = inputFrom(prompt)
    if (input.part.kind === 'timeline') {
      timelineCalls++
      throw new TextOutputLimitError('{"timeline":[' + JSON.stringify({ summary: '角色0听见钟声', section_ids: [0], primary_section_id: 0, unit_id: 999999 }) + ']}', 'length')
    }
    return JSON.stringify(reply(input.part))
  }
  await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source), /章节或单元号对不上/)
  assert.equal(timelineCalls, 1)
  const task = state.story_work!.tasks.find(item => item.key === 'timeline:0')!
  assert.equal(task.failure?.code, 'source_story_scope_invalid')
  assert.equal(task.list_progress?.stopped, 'identity')
  const overview = structuredClone(state.story_work!.tasks.find(item => item.key === 'overview')!.result)
  assert.ok(overview)
  assert.notEqual(sourceStoryResume(state)?.action, 'reconcile_request')
  await assert.rejects(synthesizeSourceStory(state, async (prompt) => {
    const input = inputFrom(prompt)
    if (input.part.kind === 'timeline') timelineCalls++
    return JSON.stringify(reply(input.part))
  }, () => {}, signal(), undefined, 1000, source), /章节或单元号对不上/)
  assert.equal(timelineCalls, 1)
  assert.deepEqual(state.story_work!.tasks.find(item => item.key === 'overview')!.result, overview)
})

test('shrinking once and still finding no closed item stops the batch', async () => {
  const { state, source } = manuscript()
  let timelineCalls = 0
  const generate = async (prompt: string) => {
    const input = inputFrom(prompt)
    if (input.part.kind === 'timeline') {
      timelineCalls++
      throw new TextOutputLimitError('{"timeline":[', 'length')
    }
    return JSON.stringify(reply(input.part))
  }
  await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source), /缩小这一批后仍没有闭合条目/)
  assert.equal(timelineCalls, 2)
  const task = state.story_work!.tasks.find(item => item.key === 'timeline:0')!
  assert.equal(task.failure?.code, 'source_story_output_limit')
  assert.equal(task.list_progress?.stopped, 'empty')
  const overview = structuredClone(state.story_work!.tasks.find(item => item.key === 'overview')!.result)
  assert.ok(overview)
  assert.notEqual(sourceStoryResume(state)?.action, 'reconcile_request')
  await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source), /缩小这一批后仍没有闭合条目/)
  assert.equal(timelineCalls, 2)
  assert.deepEqual(state.story_work!.tasks.find(item => item.key === 'overview')!.result, overview)
})

function sourceStoryTaskStatus(state: ScriptSourceAnalysis) {
  return sourceStoryProgress(state)?.pending.find(item => item.key === 'timeline:0')?.status
}
