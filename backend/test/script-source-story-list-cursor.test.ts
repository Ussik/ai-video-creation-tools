import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScriptSourceAnalysis, ScriptSourceSection } from '@video-studio/shared/script/script-source-document'
import { sourceCheckpointResponseFact } from '@video-studio/shared/script/script-source-request-recovery'
import { TextOutputLimitError, TextProviderError } from '../src/infrastructure/providers/text-errors.js'
import { claimModelAttempt } from '../src/modules/generation/model-execution.js'
import { currentStructuredDispatchIntent } from '../src/modules/generation/model-request-admission.js'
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
  assert.equal(sourceStoryTaskStatus(state), 'truncated')
  assert.notEqual(sourceStoryResume(state)?.action, 'reconcile_request')
  const before = windows.length
  const story = await synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source)
  assert.equal(windows.filter(ids => ids.length === 4).length, 1)
  assert.equal(windows.length > before, true)
  assert.ok(story.timeline.some(item => item.summary.includes('角色0')))
  assert.ok(story.timeline.some(item => item.summary.includes('角色1')))
  assert.equal(story.timeline.length, 4)
})

const heldOverview = '{"summary":"钟声引发调查。","covered_section_ids":[0,1,2,3],"settings":[{"description":"钟声","section_ids":[0]}],"ending":{"summary":"残句'
const finalEnding = { summary: '众人回家。', section_ids: [3] }

test('overview gap resumes a saved child response after restart without buying either request again', async () => {
  const { state, source } = manuscript()
  const calls: string[] = []
  let snapshot: ScriptSourceAnalysis | undefined
  const generate = async (prompt: string, contract?: { schema: unknown }) => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    calls.push(prompt)
    if (calls.length === 1) throw new TextOutputLimitError(heldOverview, 'max_output_tokens', { output_tokens: 8192 }, 8192)
    assert.match(prompt, /仅返回 ending/)
    assert.deepEqual(Object.keys((contract!.schema as { properties: object }).properties), ['ending'])
    return JSON.stringify({ ending: finalEnding })
  }
  const persist = () => {
    const progress = state.story_work?.tasks[0]?.overview_progress
    if (!snapshot && progress?.windows.ending?.raw) {
      snapshot = structuredClone(state)
      throw new Error('simulated restart')
    }
  }
  await assert.rejects(synthesizeSourceStory(state, generate, persist, signal(), undefined, 1000, source), /检查点保存失败/)
  assert.ok(snapshot)
  const task = snapshot.story_work!.tasks[0]!
  assert.equal(task.output_candidate?.checkpoint.truncation?.output_limit, 8192)
  assert.equal(task.output_candidate?.checkpoint.truncation?.usage?.output_tokens, 8192)
  assert.deepEqual(task.overview_progress?.gaps, ['结局'])
  assert.equal(sourceStoryProgress(snapshot)?.pending[0]?.status, 'truncated')
  assert.equal(sourceStoryResume(snapshot)?.action, 'continue')
  for (let i = 0; i < 2; i++) {
    const story = await synthesizeSourceStory(snapshot, generate, () => {}, signal(), undefined, 1000, source)
    assert.equal(story.summary, '钟声引发调查。')
    assert.deepEqual(story.ending, finalEnding)
    assert.equal(story.settings?.[0]?.description, '钟声')
    assert.equal(task.retry_history?.at(-1)?.candidate?.raw, heldOverview)
    assert.equal(calls.length, 2)
  }
})

test('overview gap reads an interrupted child by its saved intent and never resends on a miss', async () => {
  const { state, source } = manuscript()
  let calls = 0, reads = 0, child = ''
  const generate = async (prompt: string) => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    if (++calls === 1) throw new TextOutputLimitError(heldOverview, 'length')
    child = prompt
    throw new Error('simulated crash after child dispatch')
  }
  await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source))
  const snapshot = structuredClone(state)
  const window = snapshot.story_work!.tasks[0]!.overview_progress!.windows.ending!
  const intent = structuredClone(window.initial_started!)
  const replay = Object.assign(generate, { readCompleted: async (prompt: string) => {
    if (prompt !== child) return
    assert.equal(currentStructuredDispatchIntent()?.intent_id, intent.intent_id)
    if (++reads === 2) return JSON.stringify({ ending: finalEnding })
  } })
  const resume = () => synthesizeSourceStory(snapshot, replay, () => {}, signal(), undefined, 1000, source)
  delete window.input_hash
  await assert.rejects(resume())
  assert.equal(reads, 0)
  assert.deepEqual(window.initial_started, intent)
  window.input_hash = intent.input_hash
  await assert.rejects(resume())
  assert.deepEqual(window.initial_started, intent)
  assert.deepEqual((await resume()).ending, finalEnding)
  assert.equal(reads, 2)
  assert.equal(calls, 2)
})

test('overview gap leaves no dispatch marker for an unaffordable child', async () => {
  const { state, source } = manuscript()
  let calls = 0
  await assert.rejects(synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    calls++
    for (let i = 0; i < 2; i++) claimModelAttempt()
    throw new TextOutputLimitError(heldOverview, 'length')
  }, () => {}, signal(), undefined, 1000, source), { code: 'model_attempts_exhausted' })
  assert.equal(calls, 1)
  const progress = state.story_work!.tasks[0]!.overview_progress!
  assert.deepEqual(progress.gaps, ['结局'])
  assert.equal(progress.windows.ending?.initial_started, undefined)
})

test('overview gap keeps closed settings and excludes invalid or unfinished items', async () => {
  const { state, source } = manuscript()
  const fields: string[] = []
  const story = await synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    const field = /仅返回 (\w+)/.exec(prompt)?.[1]
    if (!field) throw new TextOutputLimitError('{"result":{"summary":"调查钟声。","covered_section_ids":[0,1,2,3],"ending":{"summary":"无效","section_ids":[9]},"settings":[{"description":"已存","section_ids":[0]},{"description":"错误","section_ids":[8]},{"description":"残句', 'length')
    fields.push(field)
    if (field === 'ending') return JSON.stringify({ ending: finalEnding })
    assert.match(prompt, /已存/)
    assert.doesNotMatch(prompt, /残句/)
    return JSON.stringify({ settings: [{ description: '补缺', section_ids: [2] }] })
  }, () => {}, signal(), undefined, 1000, source)
  assert.deepEqual(fields, ['ending', 'settings'])
  assert.deepEqual(story.settings?.map(item => item.description), ['已存', '补缺'])
})

test('overview gap blocks a disconnected child and stops after a repeated output limit', async () => {
  for (const disconnected of [true, false]) {
    const { state, source } = manuscript()
    let calls = 0
    const run = () => synthesizeSourceStory(state, async prompt => {
      const { part } = inputFrom(prompt)
      if (part.kind !== 'overview') return JSON.stringify(reply(part))
      if (++calls === 1) throw new TextOutputLimitError(heldOverview, 'length')
      if (!disconnected) throw new TextOutputLimitError('{"ending":', 'length')
      throw Object.assign(new TextProviderError('中断', false, 'stream_disconnected'), {
        delivery: 'output_started', outputStarted: true, responseTerminated: false,
      })
    }, () => {}, signal(), undefined, 1000, source)
    await assert.rejects(run())
    if (disconnected) assert.equal(sourceStoryResume(state)?.action, 'reconcile_request')
    else {
      assert.equal(sourceStoryProgress(state)?.pending.find(item => item.key === 'overview')?.truncation?.recovery, 'blocked')
      assert.equal(sourceStoryResume(state)?.action, 'continue', 'independent list lanes remain reachable')
    }
    assert.equal(!!state.story_work!.tasks[0]!.overview_progress?.windows.ending?.initial_started, disconnected)
    await assert.rejects(run())
    assert.equal(calls, 2)
  }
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
