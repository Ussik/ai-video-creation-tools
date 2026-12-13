import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScriptSourceAnalysis, ScriptSourceSection } from '@video-studio/shared/script/script-source-document'
import { TextOutputLimitError } from '../src/infrastructure/providers/text-errors.js'
import { currentModelRequestContext } from '../src/modules/generation/model-task-policy.js'
import { withUnrestrictedScriptExecution } from '../src/modules/generation/model-execution.js'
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
  const overviewTruncation = sourceStoryProgress(state)!.pending[0]!.truncation!
  assert.deepEqual({ ...overviewTruncation, confirmation: undefined },
    { reason: 'max_output_tokens', body: 'empty', retained_count: 0,
      gaps: ['全剧摘要', '结局', '覆盖章节', '背景规则设定'], recovery: 'confirm',
      expected_requests: { min: 3, max: 3 }, remaining_requests: 1, confirmation: undefined })
  assert.equal(overviewTruncation.confirmation?.round, 2)
  assert.match(overviewTruncation.confirmation?.token || '', /^[a-f0-9]{64}$/)
  assert.equal(sourceStoryResume(state)?.available, false)
  assert.equal(sourceStoryResume(state)?.action, 'blocked')
  assert.match(String(sourceStoryResume(state)?.message), /明确确认|可直接复用/)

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

test('progress structures alone never claim an output truncation', () => {
  const input_hash = 'a'.repeat(64)
  const state: ScriptSourceAnalysis = { id: 'statuses', source_version: 'v', model_id: 'm', status: 'failed', phase: 'synthesis',
    completed_chunks: 1, total_chunks: 1, error: null, updated_at: 'now',
    sections: [{ offset: 0, length: 1, title: '第一集', episode_number: 1, summary: '开场', characters: [], events: [] },
      { offset: 1, length: 1, title: '第二集', episode_number: 2, summary: '继续', characters: [], events: [] }],
    story_work: { input_hash: 'work', tasks: [
      { key: 'overview', output_candidate: { context_hash: 'overview', checkpoint: { input_hash,
        initial_started: { input_hash, intent_id: 'pending' } } } },
      { key: 'timeline:0', output_candidate: { context_hash: 'timeline', checkpoint: { input_hash, raw: '{"timeline":[]}' } },
        failure: { message: '条目缺少证据', code: 'model_business_validation' }, execution: { status: 'failed' } },
    ] } }
  let progress = sourceStoryProgress(state)!
  assert.equal(progress.pending.find(item => item.key === 'overview')?.status, 'unknown_response')
  assert.equal(progress.pending.find(item => item.key === 'overview')?.truncation, undefined)
  assert.equal(progress.pending.find(item => item.key === 'timeline:0')?.status, 'saved_response')
  assert.equal(progress.pending.find(item => item.key === 'timeline:0')?.truncation, undefined)

  state.story_work!.tasks.push({ key: 'threads:0', overview_progress: { input_hash, retained: { summary: '已核对摘要' },
    windows: {}, gaps: ['结局'] } })
  progress = sourceStoryProgress(state)!
  assert.equal(progress.pending.find(item => item.key === 'threads:0')?.status, 'saved_response')
  assert.equal(progress.pending.find(item => item.key === 'threads:0')?.truncation, undefined)

  state.story_work!.tasks.push({ key: 'uncertainties:0', list_progress: { items: [], cursor: -1,
    replies: [{ section_ids: [0], raw: '{"uncertainties":[]}' }] } })
  progress = sourceStoryProgress(state)!
  assert.equal(progress.pending.find(item => item.key === 'uncertainties:0')?.status, 'saved_response')
  assert.equal(progress.pending.find(item => item.key === 'uncertainties:0')?.truncation, undefined)
})

test('a mixed output-limit checkpoint with a later started marker remains unresolved', () => {
  const input_hash = 'a'.repeat(64)
  const state: ScriptSourceAnalysis = { id: 'mixed-limit', source_version: 'v', model_id: 'm', status: 'failed', phase: 'synthesis',
    completed_chunks: 1, total_chunks: 1, error: null, updated_at: 'now', sections: [{ offset: 0, length: 1, title: '第一集', episode_number: 1,
      summary: '开场', characters: [], events: [] }],
    story_work: { input_hash: 'work', tasks: [
      { key: 'overview', output_candidate: { context_hash: 'overview', checkpoint: { input_hash, output_limit: true,
        raw: '{"summary":"半句', initial_started: { input_hash, intent_id: 'later-attempt' } } } },
      { key: 'timeline:0', output_candidate: { context_hash: 'timeline', checkpoint: { input_hash, output_limit: true,
        raw: '{"timeline":[', initial_started: { input_hash, intent_id: 'later-list' } } } },
    ] } }
  const progress = sourceStoryProgress(state)!
  for (const key of ['overview', 'timeline:0']) {
    const item = progress.pending.find(pending => pending.key === key)!
    assert.equal(item.status, 'unknown_response', key)
    assert.equal(item.truncation, undefined, key)
  }
  assert.equal(sourceStoryResume(state)?.action, 'reconcile_request')
})

test('explicit partial and empty limits expose body, gaps, recovery and bounded estimates', () => {
  const input_hash = 'a'.repeat(64)
  const state: ScriptSourceAnalysis = { id: 'limits', source_version: 'v', model_id: 'm', status: 'failed', phase: 'synthesis',
    completed_chunks: 1, total_chunks: 1, error: null, updated_at: 'now',
    sections: [{ offset: 0, length: 1, title: '第一集', episode_number: 1, summary: '开场', characters: [], events: [] },
      { offset: 1, length: 1, title: '第二集', episode_number: 2, summary: '继续', characters: [], events: [] }],
    story_work: { input_hash: 'work', tasks: [
      { key: 'overview', output_candidate: { context_hash: 'overview', checkpoint: { input_hash, output_limit: true, raw: '{"summary":"保留","ending":{"summary":"半句',
        truncation: { input_hash, reason: 'max_output_tokens', body: 'partial' } } },
        overview_progress: { input_hash, retained: { summary: '保留' }, windows: {}, gaps: ['结局', '覆盖章节'] } },
      { key: 'timeline:0', output_candidate: { context_hash: 'timeline', checkpoint: { input_hash, output_limit: true, raw: '{"timeline":[',
        truncation: { input_hash, reason: 'length', body: 'partial' } } },
        list_progress: { items: [{ summary: '已闭合' }], cursor: 0, section_ids: [0, 1],
          replies: [{ section_ids: [0], raw: '{"timeline":[{"summary":"已闭合","section_ids":[0],"primary_section_id":0}]}' }] } },
      { key: 'threads:0', output_candidate: { context_hash: 'threads', checkpoint: { input_hash, output_limit: true, raw: '',
        truncation: { input_hash, reason: 'max_output_tokens', body: 'empty', usage: { output_tokens: 8192, reasoning_tokens: 8192 } } } },
        list_progress: { items: [], cursor: -1, stopped: 'empty', section_ids: [0, 1], replies: [] } },
    ] } }
  const pending = sourceStoryProgress(state)!.pending
  const overview = pending.find(item => item.key === 'overview')!
  assert.equal(overview.status, 'truncated')
  assert.deepEqual(overview.truncation, { reason: 'max_output_tokens', body: 'partial', retained_count: 1,
    gaps: ['结局', '覆盖章节'], recovery: 'available', expected_requests: { min: 2, max: 2 }, remaining_requests: 0,
    retained_items: [{ label: '全剧摘要', preview: '保留' }] })
  delete state.story_work!.tasks[0]!.overview_progress
  const recoveredOverview = sourceStoryProgress(state)!.pending.find(item => item.key === 'overview')!
  assert.deepEqual(recoveredOverview.truncation, { reason: 'max_output_tokens', body: 'partial', retained_count: 0,
    gaps: ['未完成的概览字段'], recovery: 'available', expected_requests: { min: 1, max: 3 }, remaining_requests: 1 })
  state.story_work!.tasks[0]!.overview_progress = { input_hash, retained: {}, windows: {},
    gaps: ['全剧摘要', '结局', '覆盖章节', '背景规则设定'] }
  const fourGaps = sourceStoryProgress(state)!.pending.find(item => item.key === 'overview')!
  assert.deepEqual(fourGaps.truncation?.expected_requests, { min: 3, max: 3 })
  assert.equal(fourGaps.truncation?.remaining_requests, 1)
  state.analysis_mode = 'extract'
  const productionGaps = sourceStoryProgress(state)!.pending.find(item => item.key === 'overview')!
  assert.deepEqual(productionGaps.truncation?.expected_requests, { min: 4, max: 4 })
  assert.equal(productionGaps.truncation?.remaining_requests, undefined, 'an unbounded extract round does not claim zero remaining')
  const timeline = pending.find(item => item.key === 'timeline:0')!
  assert.equal(timeline.status, 'truncated')
  assert.deepEqual(timeline.truncation, { reason: 'length', body: 'partial', retained_count: 1,
    gaps: ['第二集'], recovery: 'available', expected_requests: { min: 1, max: 2 }, remaining_requests: 0,
    retained_items: [{ label: '已验条目 1', preview: '已闭合' }] })
  const threads = pending.find(item => item.key === 'threads:0')!
  assert.equal(threads.status, 'truncated')
  assert.deepEqual({ ...threads.truncation, confirmation: undefined }, { reason: 'max_output_tokens', body: 'empty', retained_count: 0,
    gaps: ['第一集', '第二集'], recovery: 'confirm', expected_requests: { min: 1, max: 3 }, remaining_requests: 1, confirmation: undefined })
  assert.match(threads.truncation?.confirmation?.token || '', /^[a-f0-9]{64}$/)
})

test('historical missing-body and reasoning-only limits stay blocked without estimated calls', () => {
  const input_hash = 'a'.repeat(64)
  const state: ScriptSourceAnalysis = { id: 'missing-limits', source_version: 'v', model_id: 'm', status: 'failed', phase: 'synthesis',
    completed_chunks: 1, total_chunks: 1, error: null, updated_at: 'now',
    sections: [{ offset: 0, length: 1, title: '第一集', episode_number: 1, summary: '开场', characters: [], events: [] }],
    story_work: { input_hash: 'work', tasks: [
      { key: 'overview', output_candidate: { context_hash: 'overview', checkpoint: { input_hash, output_limit: true, raw: '',
        truncation: { input_hash, reason: 'max_output_tokens', body: 'missing' } } } },
      { key: 'threads:0', output_candidate: { context_hash: 'threads', checkpoint: { input_hash, output_limit: true, raw: '',
        truncation: { input_hash, reason: 'max_output_tokens', body: 'empty', usage: { output_tokens: 8192, reasoning_tokens: 8192 } } } },
        list_progress: { items: [], cursor: -1, section_ids: [0] } },
    ] } }
  const progress = sourceStoryProgress(state)!
  for (const key of ['overview', 'threads:0']) {
    const item = progress.pending.find(pending => pending.key === key)!
    assert.equal(item.status, 'truncated')
    assert.equal(item.truncation?.recovery, 'confirm')
    assert.deepEqual(item.truncation?.expected_requests, key === 'overview' ? { min: 1, max: 3 } : { min: 1, max: 2 })
    assert.equal(item.truncation?.body, key === 'overview' ? 'missing' : 'empty')
    assert.equal(item.truncation?.remaining_requests, key === 'overview' ? 1 : 0)
  }
  assert.equal(sourceStoryResume(state)?.action, 'blocked')
  assert.doesNotMatch(String(sourceStoryResume(state)?.message), /只请求缺失部分|1[–-]4 次/)

  state.story_work!.tasks[0]!.overview_progress = { input_hash, retained: { summary: '已核对摘要' }, windows: {}, gaps: ['结局'] }
  state.story_work!.tasks.push({ key: 'timeline:0', output_candidate: { context_hash: 'timeline', checkpoint: { input_hash,
    output_limit: true, raw: '{"timeline":[', truncation: { input_hash, reason: 'length', body: 'partial' } } } })
  const mixed = sourceStoryProgress(state)!
  assert.equal(mixed.pending.find(item => item.key === 'overview')?.truncation?.recovery, 'confirm')
  assert.deepEqual(mixed.pending.find(item => item.key === 'overview')?.truncation?.expected_requests, { min: 1, max: 1 })
  assert.equal(mixed.pending.find(item => item.key === 'timeline:0')?.truncation?.recovery, 'available')
  assert.equal(sourceStoryResume(state)?.action, 'continue', 'an independent partial gap remains usable')
  delete state.story_work!.tasks[2]!.output_candidate
  assert.equal(sourceStoryProgress(state)?.pending.find(item => item.key === 'timeline:0')?.status, 'pending')
  assert.equal(sourceStoryResume(state)?.action, 'continue', 'an unstarted independent lane is still reachable')
})

test('a locally reconciled missing-body limit cannot be forced to dispatch', async () => {
  const { state, source } = manuscript(4)
  let overviewCalls = 0
  const generate = async (prompt: string, contract?: { name: string }) => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    assert.equal(contract?.name, 'script_source_story_overview')
    overviewCalls++
    throw reasoningLimit()
  }
  await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source))
  assert.equal(overviewCalls, 1)
  const task = overviewTask(state), checkpoint = task.output_candidate!.checkpoint
  delete task.overview_progress
  checkpoint.truncation = { ...checkpoint.truncation!, body: 'missing' }
  checkpoint.raw = ''
  assert.equal(sourceStoryProgress(state)?.pending.find(item => item.key === 'overview')?.truncation?.recovery, 'confirm')
  assert.equal(sourceStoryResume(state)?.action, 'blocked')
  overviewCalls = 0
  await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source))
  assert.equal(overviewCalls, 0, 'forcing continuation after local verification sends nothing')
  assert.deepEqual(overviewTask(state).overview_progress?.windows, {})
})

test('an explicit round redoes a failed ending field with a new identity', async () => {
  const held = '{"summary":"钟声引发调查。","covered_section_ids":[0,1,2,3],"settings":[{"description":"钟声","section_ids":[0]}],"ending":{"summary":"残句'
  for (const kind of ['truncated', 'invalid'] as const) {
    const { state, source } = manuscript(4)
    let endingCalls = 0
    const rounds: string[][] = []
    const generate = async (prompt: string) => {
      const { part } = inputFrom(prompt)
      if (part.kind !== 'overview') return JSON.stringify(reply(part))
      const targeted = /仅返回 (\w+)/.exec(prompt)?.[1]
      if (!targeted) {
        rounds.push([])
        throw new TextOutputLimitError(held, 'max_output_tokens', { output_tokens: 8192 }, 8192)
      }
      rounds.at(-1)!.push(targeted)
      if (targeted === 'ending') {
        endingCalls++
        if (endingCalls === 1) {
          if (kind === 'truncated') throw new TextOutputLimitError('{"ending":', 'length')
          return JSON.stringify({ ending: { summary: '', section_ids: [3] } })
        }
        return JSON.stringify({ ending: { summary: '众人回家。', section_ids: [3] } })
      }
      if (targeted === 'summary') return JSON.stringify({ summary: '钟声引发调查。' })
      if (targeted === 'covered_section_ids') return JSON.stringify({ covered_section_ids: [0, 1, 2, 3] })
      return JSON.stringify({ settings: [] })
    }
    await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source))
    assert.equal(endingCalls, 1, kind)
    assert.deepEqual(rounds, [['ending']], `${kind}: only the missing column is bought`)
    const task = overviewTask(state)
    assert.deepEqual(task.overview_progress?.gaps, ['结局'], kind)
    assert.equal(task.overview_progress?.stopped, true, kind)
    const retainedBefore = structuredClone(task.overview_progress?.retained)
    state.story_retry_by_task = true
    state.automatic_recovery_round = 1
    task.gap_authorization = { round: 1 }
    rounds.push([])
    const story = await synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source)
    assert.equal(endingCalls, 2, `${kind}: a new identity actually reaches the provider`)
    assert.deepEqual(rounds, [['ending'], ['ending']], `${kind}: the retry redoes only ending`)
    assert.deepEqual(task.overview_progress?.retained, { ...retainedBefore, ending: { summary: '众人回家。', section_ids: [3] } }, kind)
    assert.deepEqual(story.ending, { summary: '众人回家。', section_ids: [3] }, kind)
    assert.equal(story.summary, '钟声引发调查。', kind)
    assert.deepEqual(story.settings?.map(item => item.description), ['钟声'], kind)
    assert.ok(task.retry_history?.some(item => item.message?.includes('新开请求')), kind)
  }
})

test('an explicit list confirmation redoes an empty pending window instead of reusing consumed replies', async () => {
  const { state, source } = manuscript(4)
  let timelineCalls = 0
  const partial = '{"timeline":[{"summary":"角色0听见钟声","section_ids":[0],"primary_section_id":0},{"summary":"cut'
  const generate = async (prompt: string) => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') {
      if (part.kind !== 'timeline') return JSON.stringify(reply(part))
      timelineCalls++
      if (timelineCalls === 1) throw new TextOutputLimitError(partial, 'length')
      if (timelineCalls === 2) throw new TextOutputLimitError('', 'length')
      return JSON.stringify(reply(part))
    }
    return JSON.stringify(reply(part))
  }
  await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source))
  const task = state.story_work!.tasks.find(item => item.key === 'timeline:0')!
  assert.equal(task.list_progress?.stopped, 'empty')
  assert.ok(task.list_progress?.replies.some(item => item.raw === ''))
  assert.equal(sourceStoryProgress(state)!.pending.find(item => item.key === 'timeline:0')?.truncation?.recovery, 'confirm')
  state.story_retry_by_task = true
  state.automatic_recovery_round = 1
  task.gap_authorization = { round: 1 }
  const story = await synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source)
  assert.equal(timelineCalls, 3, 'the explicit confirmation sends a new pending-window request')
  assert.equal(story.timeline.length, 4)
  assert.ok(story.timeline.some(item => item.summary.includes('角色0')))
  assert.equal(task.result === undefined, false)
})

test('one failed column does not stop the other independent overview gaps in the same round', async () => {
  const { state, source } = manuscript(4)
  const fields: string[] = []
  await assert.rejects(withUnrestrictedScriptExecution(() => synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    const field = /仅返回 (\w+)/.exec(prompt)?.[1]
    if (!field) throw new TextOutputLimitError('{"summary":"残', 'max_output_tokens', { output_tokens: 8192 }, 8192)
    fields.push(field)
    if (field === 'ending') throw new TextOutputLimitError('{"ending":', 'length')
    if (field === 'summary') return JSON.stringify({ summary: '钟声引发调查。' })
    if (field === 'covered_section_ids') return JSON.stringify({ covered_section_ids: [0, 1, 2, 3] })
    return JSON.stringify({ settings: [{ description: '钟声', section_ids: [0] }] })
  }, () => {}, signal(), undefined, 1000, source)))
  assert.deepEqual(fields, ['summary', 'ending', 'covered_section_ids', 'settings'])
  const task = overviewTask(state)
  assert.deepEqual(Object.keys(task.overview_progress?.retained || {}).sort(), ['covered_section_ids', 'settings', 'summary'])
  assert.deepEqual(task.overview_progress?.gaps, ['结局'])
  assert.equal(task.overview_progress?.stopped, true)
  const pending = sourceStoryProgress(state)!.pending.find(item => item.key === 'overview')!
  assert.equal(pending.truncation?.recovery, 'confirm')
  assert.deepEqual(pending.truncation?.expected_requests, { min: 1, max: 1 })
})

test('a second explicit round after repeated ending truncation uses a new round identity', async () => {
  const held = '{"summary":"钟声引发调查。","covered_section_ids":[0,1,2,3],"settings":[{"description":"钟声","section_ids":[0]}],"ending":{"summary":"残句'
  const { state, source } = manuscript(4)
  const targetedPrompts: string[] = []
  const wireRounds: Array<number | undefined> = []
  let endingCalls = 0
  const generate = async (prompt: string) => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    const targeted = /仅返回 (\w+)/.exec(prompt)?.[1]
    if (!targeted) throw new TextOutputLimitError(held, 'max_output_tokens', { output_tokens: 8192 }, 8192)
    targetedPrompts.push(prompt)
    wireRounds.push(currentModelRequestContext()?.resultDetails?.gap_round as number | undefined)
    assert.equal(targeted, 'ending')
    endingCalls++
    if (endingCalls < 3) throw new TextOutputLimitError('{"ending":', 'length')
    return JSON.stringify({ ending: { summary: '众人回家。', section_ids: [3] } })
  }
  await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source))
  const task = overviewTask(state)
  for (const round of [1, 2]) {
    state.story_retry_by_task = true
    state.automatic_recovery_round = round
    task.gap_authorization = { round }
    if (round === 1) await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source))
    else {
      const story = await synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source)
      assert.deepEqual(story.ending, { summary: '众人回家。', section_ids: [3] })
    }
  }
  assert.equal(endingCalls, 3)
  assert.equal(targetedPrompts.length, 3)
  assert.deepEqual(wireRounds, [undefined, 1, 2])
  assert.equal(targetedPrompts[1], targetedPrompts[2], 'semantic input stays unchanged across rounds')
  assert.notEqual(wireRounds[1], wireRounds[2], 'the internal wire identity changes per confirmed round')
})

test('four overview gaps stop at the existing three-attempt round budget', async () => {
  const { state, source } = manuscript(4)
  let calls = 0
  const targeted: string[] = []
  const answers: Record<string, unknown> = {
    summary: { summary: '钟声引发调查。' },
    ending: { ending: { summary: '众人回家。', section_ids: [3] } },
    covered_section_ids: { covered_section_ids: [0, 1, 2, 3] },
  }
  const generate = async (prompt: string) => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    calls++
    const field = /仅返回 (\w+)/.exec(prompt)?.[1]
    if (!field) throw new TextOutputLimitError('{"summary":"残', 'max_output_tokens', { output_tokens: 8192 }, 8192)
    targeted.push(field)
    return JSON.stringify(answers[field])
  }
  await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source),
    (error: unknown) => (error as { code?: string }).code === 'model_attempts_exhausted')
  assert.equal(calls, 3, 'the original request and two gap requests consume the three-attempt round')
  assert.deepEqual(targeted, ['summary', 'ending'])
  const pending = sourceStoryProgress(state)!.pending.find(item => item.key === 'overview')!
  assert.equal(pending.truncation?.body, 'partial')
  assert.deepEqual(pending.truncation?.gaps, ['覆盖章节', '背景规则设定'])
  assert.deepEqual(pending.truncation?.expected_requests, { min: 2, max: 2 })
  assert.equal(pending.truncation?.remaining_requests, 0)
  assert.deepEqual(pending.truncation?.retained_items?.map(item => item.label), ['全剧摘要', '结局'])
  assert.equal(sourceStoryResume(state)?.action, 'continue')
})

test('an explicit recovery round can start a blocked list lane without repeating its settled request', async () => {
  const { state, source } = manuscript(4)
  let listCalls = 0, overviewCalls = 0
  const first = async (prompt: string) => {
    const { part } = inputFrom(prompt)
    if (part.kind === 'overview') { overviewCalls++; return JSON.stringify(reply(part)) }
    if (part.kind === 'timeline') { listCalls++; throw reasoningLimit() }
    return JSON.stringify(reply(part))
  }
  await assert.rejects(synthesizeSourceStory(state, first, () => {}, signal(), undefined, 1000, source))
  assert.equal(listCalls, 1)
  state.story_retry_by_task = true
  state.automatic_recovery_round = 1
  state.story_work!.tasks.find(task => task.key === 'timeline:0')!.gap_authorization = { round: 1 }
  listCalls = overviewCalls = 0
  const story = await synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind === 'overview') { overviewCalls++; return JSON.stringify(reply(part)) }
    if (part.kind === 'timeline') listCalls++
    return JSON.stringify(reply(part))
  }, () => {}, signal(), undefined, 1000, source)
  assert.equal(overviewCalls, 0, 'an already completed overview is reused')
  assert.equal(listCalls, 1, 'the explicit round starts one bounded list request')
  assert.equal(story.timeline.length, 4)
})

test('an explicit recovery round starts bounded overview gap requests without repeating the original', async () => {
  const { state, source } = manuscript(4)
  let originalCalls = 0, targeted = 0
  await assert.rejects(synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    originalCalls++; throw reasoningLimit()
  }, () => {}, signal(), undefined, 1000, source))
  assert.equal(originalCalls, 1)
  state.story_retry_by_task = true
  state.automatic_recovery_round = 1
  let unauthorized = 0
  await assert.rejects(synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    unauthorized++
    throw reasoningLimit()
  }, () => {}, signal(), undefined, 1000, source))
  assert.equal(unauthorized, 0, 'a generic retry flag alone cannot authorize a blocked gap')
  overviewTask(state).gap_authorization = { round: 1 }
  const answers: Record<string, unknown> = {
    summary: { summary: '钟声引发调查。' },
    ending: { ending: { summary: '众人回家。', section_ids: [3] } },
    covered_section_ids: { covered_section_ids: [0, 1, 2, 3] },
  }
  await assert.rejects(synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    assert.match(prompt, /仅返回 /)
    targeted++
    const field = /仅返回 (\w+)/.exec(prompt)![1]!
    return JSON.stringify(answers[field])
  }, () => {}, signal(), undefined, 1000, source), (error: unknown) => (error as { code?: string }).code === 'model_attempts_exhausted')
  assert.equal(originalCalls, 1, 'the settled original is never repeated')
  assert.equal(targeted, 3, 'the explicit round uses the existing three-attempt budget')
  const task = overviewTask(state)
  assert.equal(task.overview_progress?.new_attempt?.round, 1)
  assert.deepEqual(task.overview_progress?.gaps, ['背景规则设定'])
  const partial = sourceStoryProgress(state)!.pending.find(item => item.key === 'overview')!
  assert.equal(partial.truncation?.body, 'empty', 'the original response is still reported as empty')
  assert.equal(partial.truncation?.retained_count, 3, 'three verified fields are reported separately')
  assert.equal(partial.truncation?.recovery, 'available')
  assert.deepEqual(partial.truncation?.expected_requests, { min: 1, max: 1 })
  assert.deepEqual(partial.truncation?.retained_items?.map(item => item.label), ['全剧摘要', '结局', '覆盖章节'])
  // The next explicit click gets a fresh round budget and only the remaining gap.
  answers.settings = { settings: [{ description: '钟声', section_ids: [0] }] }
  targeted = 0
  const story = await synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    targeted++
    const field = /仅返回 (\w+)/.exec(prompt)![1]!
    return JSON.stringify(answers[field])
  }, () => {}, signal(), undefined, 1000, source)
  assert.equal(targeted, 1)
  assert.equal(story.summary, '钟声引发调查。')
  assert.deepEqual(story.ending, { summary: '众人回家。', section_ids: [3] })
  targeted = 0
  await synthesizeSourceStory(state, async () => { targeted++; return '{}' }, () => {}, signal(), undefined, 1000, source)
  assert.equal(targeted, 0, 'a completed story makes no further request')
})

test('a blocked overview does not freeze independent list lanes', async () => {
  const { state, source } = manuscript(4)
  let overviewCalls = 0, timelineCalls = 0, threadCalls = 0, uncertaintyCalls = 0
  const partialTimeline = '{"timeline":[{"summary":"角色0听见钟声","section_ids":[0],"primary_section_id":0},{"summary":"cut'
  const generate = async (prompt: string) => {
    const { part } = inputFrom(prompt)
    if (part.kind === 'overview') { overviewCalls++; throw reasoningLimit() }
    if (part.kind === 'timeline') {
      timelineCalls++
      if (timelineCalls === 1) throw new TextOutputLimitError(partialTimeline, 'length')
      return JSON.stringify(reply(part))
    }
    if (part.kind === 'threads') { threadCalls++; return JSON.stringify(reply(part)) }
    if (part.kind === 'uncertainties') { uncertaintyCalls++; return JSON.stringify(reply(part)) }
    return JSON.stringify(reply(part))
  }
  await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source))
  assert.equal(overviewCalls, 1)
  assert.ok(timelineCalls >= 2, 'the independent timeline resumes its bounded gap')
  assert.ok(threadCalls >= 1)
  assert.ok(uncertaintyCalls >= 1)
  for (const key of ['timeline:0', 'threads:0', 'uncertainties:0'])
    assert.notEqual(state.story_work!.tasks.find(task => task.key === key)!.result, undefined, key)
  assert.equal(sourceStoryResume(state)?.action, 'blocked')
  overviewCalls = timelineCalls = threadCalls = uncertaintyCalls = 0
  await assert.rejects(synthesizeSourceStory(state, generate, () => {}, signal(), undefined, 1000, source))
  assert.equal(overviewCalls, 0, 'the blocked overview never sends again')
  assert.equal(timelineCalls + threadCalls + uncertaintyCalls, 0, 'completed independent lanes are not repurchased')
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
