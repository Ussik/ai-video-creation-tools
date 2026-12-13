import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScriptSourceAnalysis, ScriptSourceSection } from '@video-studio/shared/script/script-source-document'
import { TextOutputLimitError } from '../src/infrastructure/providers/text-errors.js'
import { sourceStoryProgress, sourceStoryResume } from '../src/modules/script/script-source-story-progress.js'
import { synthesizeSourceStory } from '../src/modules/script/script-source-story.js'

const signal = () => new AbortController().signal
type Part = { key: string; kind: string; section_ids?: number[]; target_names?: string[]; scope_version?: 2 }

function manuscript(count: number) {
  const sections: ScriptSourceSection[] = []
  let content = ''
  for (let id = 0; id < count; id++) {
    const opening = `第${id + 1}集：角色${id}听见钟声。${id === 0 ? '林舟埋下信物。' : id === count - 1 ? '资料未交代钟楼由谁修复。众人回家。' : '调查继续。'}`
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
    id: `story-${count}`, source_version: 'source-1', model_id: 'model', status: 'running', phase: 'synthesis',
    completed_chunks: 1, total_chunks: 1, sections, error: null, updated_at: 'now',
  }
  return { state, source: { filename: `${count}集.txt`, content } }
}

function inputFrom(prompt: string): { source: { content: string }; part: Part } {
  const marker = '【全剧整合资料】\n'
  return JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length))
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

const reasoningLimit = () => new TextOutputLimitError('', 'max_output_tokens', { output_tokens: 8192, reasoning_tokens: 8192 }, 8192)

function overviewTask(state: ScriptSourceAnalysis) {
  return state.story_work!.tasks.find(task => task.key === 'overview')!
}

test('a 24-section overview that only spends reasoning is consumed once and never auto-replenished', async () => {
  const { state, source } = manuscript(24)
  let calls = 0, writes = 0
  const generate = async (prompt: string, contract?: { name: string }) => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    assert.equal(contract?.name, 'script_source_story_overview')
    calls++
    throw reasoningLimit()
  }
  await assert.rejects(synthesizeSourceStory(state, generate, () => { writes++ }, signal(), undefined, 1000, source))
  assert.equal(calls, 1, 'the first run buys exactly one overview request')
  assert.ok(writes > 0, 'the consumed attempt is persisted')
  const task = overviewTask(state), checkpoint = task.output_candidate!.checkpoint
  assert.equal(checkpoint.output_limit, true)
  assert.equal(checkpoint.raw, '')
  assert.equal(checkpoint.initial_started, undefined)
  assert.equal(checkpoint.truncation?.reason, 'max_output_tokens')
  assert.equal(checkpoint.truncation?.body, 'empty')
  assert.deepEqual(checkpoint.truncation?.usage, { output_tokens: 8192, reasoning_tokens: 8192 })
  assert.equal(checkpoint.truncation?.output_limit, 8192)
  assert.ok(checkpoint.truncation?.dispatch === undefined || checkpoint.truncation.dispatch.local_request_id)
  assert.deepEqual(task.overview_progress?.windows, {}, 'no speculative gap request is prepared')
  assert.equal(task.overview_progress?.stopped, true)
  assert.equal(sourceStoryProgress(state)?.pending[0]?.status, 'truncated')
  assert.deepEqual(sourceStoryProgress(state)?.pending[0]?.truncation,
    { reason: 'max_output_tokens', body: 'empty', retained_count: 0, gaps: ['全剧摘要', '结局', '覆盖章节', '背景规则设定'] })
  assert.equal(sourceStoryResume(state)?.available, false)
  assert.equal(sourceStoryResume(state)?.action, 'blocked')
  assert.match(String(sourceStoryResume(state)?.message), /没有留下可校验正文/)

  const restarted = structuredClone(state), checkpointBefore = structuredClone(overviewTask(restarted).output_candidate!.checkpoint),
    progressBefore = structuredClone(overviewTask(restarted).overview_progress)
  await assert.rejects(synthesizeSourceStory(restarted, generate, () => { writes++ }, signal(), undefined, 1000, source))
  assert.equal(calls, 1, 'restart and repeated continuation buy no new overview request')
  assert.deepEqual(overviewTask(restarted).output_candidate!.checkpoint, checkpointBefore)
  assert.deepEqual(overviewTask(restarted).overview_progress, progressBefore)
  assert.equal(sourceStoryResume(restarted)?.action, 'blocked')
})

for (const kind of ['timeline', 'threads', 'uncertainties'] as const) {
  test(`a ${kind} list that only spends reasoning is consumed once and never auto-replenished`, async () => {
    const { state, source } = manuscript(4)
    let listCalls = 0
    const generate = async (prompt: string, contract?: { name: string }) => {
      const { part } = inputFrom(prompt)
      if (part.kind !== kind) return JSON.stringify(reply(part))
      assert.equal(contract?.name, `script_source_story_${kind}`)
      listCalls++
      throw reasoningLimit()
    }
    await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source))
    assert.equal(listCalls, 1)
    const task = state.story_work!.tasks.find(item => item.key === `${kind}:0`)!
    const checkpoint = task.output_candidate!.checkpoint
    assert.equal(checkpoint.output_limit, true)
    assert.equal(checkpoint.raw, '')
    assert.equal(checkpoint.truncation?.body, 'empty')
    assert.deepEqual(checkpoint.truncation?.usage, { output_tokens: 8192, reasoning_tokens: 8192 })
    assert.equal(task.list_progress?.stopped, 'empty')
    assert.deepEqual(task.list_progress?.items, [])
    assert.deepEqual(Object.keys(task.list_progress?.windows || {}), [], 'no shrunk window is dispatched after a zero-body limit')
    const pending = sourceStoryProgress(state)?.pending.find(item => item.key === `${kind}:0`)!
    assert.equal(pending.status, 'truncated')
    assert.equal(pending.truncation?.body, 'empty')
    assert.equal(pending.truncation?.retained_count, 0)
    assert.equal(sourceStoryResume(state)?.action, 'blocked')

    const restarted = structuredClone(state), checkpointBefore = structuredClone(task.output_candidate!.checkpoint),
      progressBefore = structuredClone(task.list_progress)
    await assert.rejects(synthesizeSourceStory(restarted, generate, () => {}, signal(), undefined, 1000, source))
    assert.equal(listCalls, 1, 'restart does not shrink or resend the consumed request')
    const restartedTask = restarted.story_work!.tasks.find(item => item.key === `${kind}:0`)!
    assert.deepEqual(restartedTask.output_candidate!.checkpoint, checkpointBefore)
    assert.deepEqual(restartedTask.list_progress, progressBefore)
    assert.equal(sourceStoryResume(restarted)?.action, 'blocked')
  })
}

test('a legacy retained body without truncation metadata still resumes only its missing overview gap', async () => {
  const { state, source } = manuscript(4)
  const raw = '{"summary":"钟声引发调查。","covered_section_ids":[0,1,2,3],"settings":[{"description":"钟声","section_ids":[0]}],"ending":{"summary":"残句'
  let snapshot: ScriptSourceAnalysis | undefined, armed = true
  await assert.rejects(synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    throw new TextOutputLimitError(raw, 'max_output_tokens', { output_tokens: 200 }, 200)
  }, () => {
    const checkpoint = overviewTask(state).output_candidate?.checkpoint
    if (armed && checkpoint?.truncation) { armed = false; snapshot = structuredClone(state); throw new Error('simulated crash') }
  }, signal(), undefined, 1000, source), /检查点保存失败/)
  assert.ok(snapshot)
  const legacy = snapshot
  for (const task of legacy.story_work!.tasks) if (task.key !== 'overview') {
    delete task.output_candidate; delete task.failure; delete task.execution; delete task.list_progress; delete task.overview_progress
  }
  const checkpoint = legacy.story_work!.tasks.find(task => task.key === 'overview')!.output_candidate!.checkpoint
  delete checkpoint.truncation
  assert.equal(checkpoint.output_limit, true)
  assert.ok(checkpoint.raw?.trim())
  let targeted = 0
  const story = await synthesizeSourceStory(legacy, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    assert.match(prompt, /仅返回 ending/)
    targeted++
    return JSON.stringify({ ending: { summary: '众人回家。', section_ids: [3] } })
  }, () => {}, signal(), undefined, 1000, source)
  assert.equal(targeted, 1)
  assert.equal(story.summary, '钟声引发调查。')
  assert.equal(story.settings?.[0]?.description, '钟声')
  assert.deepEqual(story.ending, { summary: '众人回家。', section_ids: [3] })
})

test('a retained body keeps verified overview fields while requesting the remaining gap', async () => {
  const { state, source } = manuscript(4)
  const raw = '{"summary":"钟声引发调查。","covered_section_ids":[0,1,2,3],"settings":[{"description":"钟声","section_ids":[0]}],"ending":{"summary":"残句'
  const fields: string[] = []
  const story = await synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    if (!/仅返回 /.test(prompt)) throw new TextOutputLimitError(raw, 'max_output_tokens', { output_tokens: 200 }, 200)
    const field = /仅返回 (\w+)/.exec(prompt)![1]!
    fields.push(field)
    return JSON.stringify({ ending: { summary: '众人回家。', section_ids: [3] } })
  }, () => {}, signal(), undefined, 1000, source)
  assert.deepEqual(fields, ['ending'])
  assert.equal(story.summary, '钟声引发调查。')
  assert.deepEqual(story.settings?.map(item => item.description), ['钟声'])
})
