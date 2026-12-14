import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Fastify from 'fastify'
import type { ScriptSourceAnalysis, ScriptSourceSection } from '@video-studio/shared/script/script-source-document'
import { synthesizeSourceStory } from '../src/modules/script/script-source-story.js'
import { TextProviderError } from '../src/infrastructure/providers/text-errors.js'

const directory = await mkdtemp(join(tmpdir(), 'source-merge-authorization-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
const { db, initDb, newId, now } = await import('../src/infrastructure/database/db.js')
const { registerScriptSourceRoutes } = await import('../src/modules/script/script-source-documents.js')
const { scriptSourceVersion } = await import('../src/modules/script/script-source-identity.js')
const { sourceAnalysisConfigurationHash } = await import('../src/modules/script/script-source-revision-reuse.js')
const { sourceAnalysisPipelineVersion } = await import('../src/modules/script/script-source-map.js')
initDb()
const configuration = { fixture: 'merge-authorization-routes' }
let calls: string[] = []
let mergeFailures = 0, mergeRounds = 0
type Input = {
  source: { filename: string; content: string }
  materials: Array<{ covered_section_ids: number[]; section: ScriptSourceSection & { id: number } }>
  part: { key: string; kind: string; target_names?: string[]; section_ids?: number[]; merge_candidates?: Array<{ name: string; aliases: string[]; description: string; section_ids: number[] }> }
}
const inputFrom = (prompt: string): Input => JSON.parse(prompt.slice(prompt.lastIndexOf('【全剧整合资料】\n') + '【全剧整合资料】\n'.length))
function reply(input: Input): object {
  const ids = input.materials.map(item => item.section.id)
  if (input.part.kind === 'overview') return { covered_section_ids: ids, summary: '林舟调查停摆之城；后半部揭示阿舟身份，归还开篇信物后众人回家。',
    ending: { summary: '阿舟归还开篇信物，城市恢复，众人回家。', section_ids: [58] } }
  if (input.part.kind === 'characters_merge') {
    const candidates = input.part.merge_candidates!, first = candidates[0]!
    mergeRounds++
    // The first answer deliberately omits contract fields, so the shared
    // correction policy can add at most one more request for this work unit.
    if (mergeRounds <= mergeFailures) return { characters: [{ name: first.name, aliases: [], description: `第${mergeRounds}次不完整`, section_ids: first.section_ids }] }
    return { characters: [{ name: first.name,
      aliases: [...new Set(candidates.flatMap(character => [character.name, ...character.aliases]))].filter(name => name !== first.name),
      description: [...new Set(candidates.map(character => character.description))].join('；'),
      section_ids: [...new Set(candidates.flatMap(character => character.section_ids))].sort((a, b) => a - b) }],
      needs_full_source: false, reason: '' }
  }
  if (input.part.kind === 'characters') return { characters: input.part.target_names!.map(name => {
    if (name === '林舟' || name === '阿舟') return { name: '林舟', aliases: ['阿舟'], description: `原文明示为同一主角（${input.part.key}）`, section_ids: [0, 58] }
    return { name, aliases: [], description: `原稿人物${name}`, section_ids: input.materials.filter(item => item.section.characters.some(character => character.name === name)).map(item => item.section.id) }
  }) }
  if (input.part.kind === 'timeline') return { covered_section_ids: input.part.section_ids, timeline: input.part.section_ids!.map(id => ({ primary_section_id: id,
    summary: input.materials[id]!.section.events.map(event => event.summary).join('；'), section_ids: id === 58 ? [0, 58] : [id] })) }
  if (input.part.kind === 'uncertainties') return { uncertainties: [] }
  return { threads: [] }
}
let provider = async (prompt: string) => {
  const input = inputFrom(prompt)
  calls.push(input.part.key)
  return JSON.stringify(reply(input))
}
const app = Fastify()
app.setErrorHandler((issue: Error & { statusCode?: number }, _request, reply) => reply.code(issue.statusCode || 500).send({ detail: issue.message }))
registerScriptSourceRoutes(app, { analysisConfiguration: () => configuration, generateText: (_project: string, _model: string, prompt: string) => provider(prompt) })
await app.ready()
after(async () => { await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })

function manuscript() {
  const sections: ScriptSourceSection[] = []
  let content = ''
  for (let id = 0; id < 59; id++) {
    const opening = `第${id + 1}集：角色${id}听见钟声。${id === 0 ? '林舟埋下信物，决定调查停摆之城。' : id === 58 ? '林舟又名阿舟；阿舟归还开篇信物，城市恢复，最终众人回家。' : '调查继续，人物保留前集行动的后果。'}`
    const text = `${opening}\n${'城市仍在等待钟声，人物依照线索行动。'.repeat(45)}\n`
    const evidence = { offset: content.length, quote: opening }
    sections.push({ offset: content.length, length: text.length, title: `第${id + 1}集`, episode_number: id + 1, summary: opening,
      characters: [{ name: `角色${id}`, description: `第${id + 1}集出现的人物`, evidence },
        ...(id === 0 ? [{ name: '林舟', description: '主角', evidence }] : id === 58 ? [{ name: '阿舟', description: '林舟的明示别名', evidence }] : [])],
      events: [{ summary: `角色${id}听见钟声`, evidence }], open_threads: [] })
    content += text
  }
  return { sections, source: { filename: 'merge-59.txt', content } }
}

let paused: { state: ScriptSourceAnalysis; source: { filename: string; content: string } } | undefined
/** Stop after the dynamic merge checkpoint exists but before it is dispatched. */
async function pausedState() {
  if (!paused) {
    const { sections, source } = manuscript()
    const state: ScriptSourceAnalysis = { story_work: { policy: 'source-story-v6', input_hash: 'frozen', tasks: [] }, id: 'merge-story',
      source_version: scriptSourceVersion(source), model_id: 'fixture', status: 'running', phase: 'synthesis', analysis_mode: 'extract',
      completed_chunks: 1, total_chunks: 1, sections, error: null, updated_at: 'now' }
    let stopped = false
    await assert.rejects(synthesizeSourceStory(state, provider, () => {
      const merge = state.story_work?.tasks.find(task => task.key.startsWith('characters_merge:'))
      const checkpoint = merge?.output_candidate?.checkpoint
      if (!stopped && merge && checkpoint && checkpoint.input_hash === undefined && checkpoint.initial_started === undefined) {
        stopped = true
        throw new Error('pause-merge')
      }
    }, new AbortController().signal, undefined, 1000, source), /全剧整合部分完成|pause-merge/)
    assert.ok(stopped)
    paused = { state: JSON.parse(JSON.stringify(state)) as ScriptSourceAnalysis, source }
  }
  return { state: JSON.parse(JSON.stringify(paused.state)) as ScriptSourceAnalysis, source: paused.source }
}

function install(state: ScriptSourceAnalysis, source: { filename: string; content: string }) {
  const id = newId(), stamp = now()
  db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)').run(id, 'merge authorization', stamp, stamp)
  db.prepare('INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)').run(id, source.filename, source.content, stamp)
  state.id = newId(); state.source_version = scriptSourceVersion(source); state.configuration_hash = sourceAnalysisConfigurationHash(configuration)
  state.pipeline_version = sourceAnalysisPipelineVersion; state.status = 'failed'; state.phase = 'synthesis'; state.error = 'merge pending'
  state.analysis_mode = 'extract'; state.updated_at = stamp
  state.automatic_recovery = { version: 1, max_requests: 3, max_task_requests: 1, max_reserved_chars: 1000, requests: [] }
  state.automatic_recovery_round = 3
  state.story_run_scope = { keys: ['overview'], round: 3 }
  delete state.story
  const mergeTask = state.story_work!.tasks.find(task => task.key.startsWith('characters_merge:'))!
  mergeTask.execution = { status: 'blocked', message: '人物归并未包含在本次确认范围，需刷新后单独确认。' }
  delete mergeTask.failure
  delete mergeTask.output_candidate
  delete mergeTask.output_checkpoint
  db.prepare('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)')
    .run(id, state.id, state.source_version, state.status, JSON.stringify(state), stamp)
  return { id, stamp, path: `/api/projects/${id}/script/source/analysis` }
}

const readSnapshot = (id: string) => JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot) as ScriptSourceAnalysis
async function waitIdle(id: string) {
  for (let attempt = 0; attempt < 400; attempt++) {
    const current = readSnapshot(id)
    if (!['queued', 'running'].includes(current.status)) return current
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail('analysis did not settle')
}
const mergeCalls = () => calls.filter(key => key.startsWith('characters_merge:'))
const mergeKey = (state: ScriptSourceAnalysis) => state.story_work!.tasks.find(task => task.key.startsWith('characters_merge:'))!.key
async function confirmation(f: { path: string }) {
  const read = await app.inject({ method: 'GET', url: f.path })
  assert.equal(read.statusCode, 200, read.body)
  const item = (read.json().story_progress.pending as Array<{ key: string; confirmation?: { token: string; round: number; expected_requests?: { min: number; max: number }; remaining_requests?: number } }>)
    .find(entry => entry.key.startsWith('characters_merge:'))
  assert.ok(item?.confirmation, 'the deferred merge exposes an exact confirmation token')
  return { task_key: item.key, token: item.confirmation.token, round: item.confirmation.round, item }
}

test('ordinary continuation resumes pending ordinary work but never purchases a deferred merge', async () => {
  const { state, source } = await pausedState()
  const f = install(state, source)
  const changed = readSnapshot(f.id)
  for (const key of ['overview', 'characters:0', 'timeline:0']) {
    const task = changed.story_work!.tasks.find(item => item.key === key)!
    delete task.result; delete task.output_candidate; delete task.failure; delete task.execution
  }
  db.prepare('UPDATE script_source_analyses SET snapshot=? WHERE project_id=?').run(JSON.stringify(changed), f.id)
  calls = []
  const normal = await app.inject({ method: 'POST', url: f.path, payload: { model_id: 'fixture', source_updated_at: f.stamp } })
  assert.equal(normal.statusCode, 200, normal.body)
  const after = await waitIdle(f.id)
  for (const key of ['overview', 'characters:0', 'timeline:0']) assert.ok(calls.includes(key), `${key} ordinary pending work resumes`)
  assert.deepEqual(mergeCalls(), [], 'ordinary continuation never dispatches the deferred merge')
  assert.equal(after.story_work!.tasks.find(task => task.key.startsWith('characters_merge:'))?.execution?.status, 'blocked')
  assert.ok(after.story_work!.merge_confirmation_required)
  assert.ok((await confirmation(f)).token)
})

test('automatic checkpoint recovery retries ordinary work only, not a deferred merge', async () => {
  const { state, source } = await pausedState()
  const f = install(state, source)
  const changed = readSnapshot(f.id)
  const timeline = changed.story_work!.tasks.find(item => item.key === 'timeline:0')!
  const savedTimeline = JSON.stringify(timeline.result)
  delete timeline.result; delete timeline.output_candidate; delete timeline.output_checkpoint; delete timeline.execution
  timeline.failure = { code: 'model_json_syntax', message: 'fixture retryable timeline' }
  db.prepare('UPDATE script_source_analyses SET snapshot=? WHERE project_id=?').run(JSON.stringify(changed), f.id)
  let timelineAttempts = 0
  calls = []
  provider = async prompt => {
    const input = inputFrom(prompt)
    calls.push(input.part.key)
    if (input.part.key === 'timeline:0') {
      timelineAttempts++
      if (timelineAttempts === 1) return '{"timeline": invalid}'
    }
    return JSON.stringify(reply(input))
  }
  try {
    const normal = await app.inject({ method: 'POST', url: f.path, payload: { model_id: 'fixture', source_updated_at: f.stamp } })
    assert.equal(normal.statusCode, 200, normal.body)
    // The automatic continuation starts in the pump after the first run, so
    // wait for the resumed timeline request instead of the first terminal gap.
    for (let attempt = 0; attempt < 400 && timelineAttempts < 2; attempt++) await new Promise(resolve => setTimeout(resolve, 10))
    const after = await waitIdle(f.id)
    assert.ok((after.automatic_retry_attempt ?? 0) >= 1, 'the ordinary checkpoint was retried automatically')
    assert.equal(timelineAttempts, 2, 'the retry resumed the ordinary timeline task')
    assert.equal(after.story_work!.tasks.find(task => task.key === 'timeline:0')?.result !== undefined, true)
    assert.ok(savedTimeline)
    assert.deepEqual(mergeCalls(), [], 'the automatic checkpoint retry never widens into the merge')
  } finally { provider = async (prompt: string) => { const input = inputFrom(prompt); calls.push(input.part.key); return JSON.stringify(reply(input)) } }
})

test('retry, restart, empty selection and reset without confirmation keep the deferred merge at zero', async () => {
  const { state, source } = await pausedState()
  const f = install(state, source)
  calls = []
  const retry = await app.inject({ method: 'POST', url: f.path + '/retry', payload: { analysis_id: state.id, source_updated_at: f.stamp } })
  assert.ok([200, 409].includes(retry.statusCode), retry.body)
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.deepEqual(mergeCalls(), [], 'ordinary retry never dispatches the merge')
  const restarted = Fastify()
  restarted.setErrorHandler((issue: Error & { statusCode?: number }, _request, reply) => reply.code(issue.statusCode || 500).send({ detail: issue.message }))
  registerScriptSourceRoutes(restarted, { analysisConfiguration: () => configuration, generateText: (_project: string, _model: string, prompt: string) => provider(prompt) })
  await restarted.ready()
  try {
    calls = []
    const normal = await restarted.inject({ method: 'POST', url: f.path, payload: { model_id: 'fixture', source_updated_at: f.stamp } })
    assert.equal(normal.statusCode, 200, normal.body)
    await waitIdle(f.id)
    assert.deepEqual(mergeCalls(), [], 'a restarted process does not inherit merge authorization')
    const current = readSnapshot(f.id)
    const pending = (await app.inject({ method: 'GET', url: f.path })).json().story_progress.pending
      .find((item: { key: string }) => item.key.startsWith('characters_merge:'))
    assert.ok(pending?.confirmation)
    const empty = await restarted.inject({ method: 'POST', url: f.path, payload: {
      model_id: 'fixture', source_updated_at: f.stamp, reset_extraction_recovery: true, gap_confirmations: [] } })
    assert.equal(empty.statusCode, 409, empty.body)
    const bare = await restarted.inject({ method: 'POST', url: f.path, payload: {
      model_id: 'fixture', source_updated_at: f.stamp, reset_extraction_recovery: true } })
    assert.equal(bare.statusCode, 409, bare.body)
    assert.deepEqual(mergeCalls(), [], 'no confirmation, no purchase')
    assert.ok(current.story_work!.tasks.some(task => task.key.startsWith('characters_merge:')))
  } finally { await restarted.close() }
})

test('one valid merge answer is exactly one request and finishes the story', async () => {
  const { state, source } = await pausedState()
  const f = install(state, source)
  const exact = await confirmation(f)
  calls = []; mergeFailures = 0; mergeRounds = 0
  const started = await app.inject({ method: 'POST', url: f.path, payload: {
    model_id: 'fixture', source_updated_at: f.stamp, reset_extraction_recovery: true,
    gap_confirmations: [{ task_key: exact.task_key, token: exact.token, round: exact.round }] } })
  assert.equal(started.statusCode, 200, started.body)
  const after = await waitIdle(f.id)
  assert.equal(mergeCalls().length, 1, 'a valid first answer is a single request')
  assert.equal(after.status, 'ready', after.error || '')
  assert.ok(after.story?.characters.some(character => character.name === '林舟' && character.aliases.includes('阿舟')))
})

test('an exact confirmation dispatches one merge, a corrected answer at most two, and replays nothing', async () => {
  const { state, source } = await pausedState()
  const f = install(state, source)
  const exact = await confirmation(f)
  assert.deepEqual(exact.item.confirmation!.expected_requests, { min: 1, max: 3 })
  assert.equal(exact.item.confirmation!.remaining_requests, undefined, 'an unbounded round does not claim zero remaining')
  calls = []; mergeFailures = 1; mergeRounds = 0
  try {
    const started = await app.inject({ method: 'POST', url: f.path, payload: {
      model_id: 'fixture', source_updated_at: f.stamp, reset_extraction_recovery: true,
      gap_confirmations: [{ task_key: exact.task_key, token: exact.token, round: exact.round }] } })
    assert.equal(started.statusCode, 200, started.body)
    await waitIdle(f.id)
    assert.equal(mergeCalls().length, 2, 'one initial answer plus one bounded correction request')
    assert.ok(mergeCalls().length <= exact.item.confirmation!.expected_requests!.max,
      'the displayed range covers the actual corrected dispatch')
    calls = []
    const replay = await app.inject({ method: 'POST', url: f.path, payload: {
      model_id: 'fixture', source_updated_at: f.stamp, reset_extraction_recovery: true,
      gap_confirmations: [{ task_key: exact.task_key, token: exact.token, round: exact.round }] } })
    assert.equal(replay.statusCode, 409, replay.body)
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.deepEqual(mergeCalls(), [], 'the consumed confirmation cannot buy another round')
  } finally { mergeFailures = 0 }
})

test('a constrained round reports true zero remaining while an unbounded one stays silent', async () => {
  const { state, source } = await pausedState()
  const f = install(state, source)
  const changed = readSnapshot(f.id)
  changed.execution_scope = 'restricted-step'
  db.prepare('UPDATE script_source_analyses SET snapshot=? WHERE project_id=?').run(JSON.stringify(changed), f.id)
  const read = await app.inject({ method: 'GET', url: f.path })
  const item = (read.json().story_progress.pending as Array<{ key: string; confirmation?: { expected_requests?: unknown; remaining_requests?: unknown } }>)
    .find(entry => entry.key.startsWith('characters_merge:'))
  assert.deepEqual(item?.confirmation?.expected_requests, { min: 1, max: 3 })
  assert.equal(item?.confirmation?.remaining_requests, 0, 'a finite step budget keeps its true zero')
})

test('a saved valid merge is reused with zero dispatch after a restart', async () => {
  const { state, source } = await pausedState()
  const f = install(state, source)
  const changed = readSnapshot(f.id)
  const merge = changed.story_work!.tasks.find(task => task.key.startsWith('characters_merge:'))!
  merge.result = { characters: [{ name: '林舟', aliases: ['阿舟'], description: '原文明示为同一主角', section_ids: [0, 58] }] }
  delete merge.execution; delete merge.gap_authorization
  db.prepare('UPDATE script_source_analyses SET snapshot=? WHERE project_id=?').run(JSON.stringify(changed), f.id)
  calls = []
  const restarted = Fastify()
  restarted.setErrorHandler((issue: Error & { statusCode?: number }, _request, reply) => reply.code(issue.statusCode || 500).send({ detail: issue.message }))
  registerScriptSourceRoutes(restarted, { analysisConfiguration: () => configuration, generateText: (_project: string, _model: string, prompt: string) => provider(prompt) })
  await restarted.ready()
  try {
    const normal = await restarted.inject({ method: 'POST', url: f.path, payload: { model_id: 'fixture', source_updated_at: f.stamp } })
    assert.equal(normal.statusCode, 200, normal.body)
    const after = await waitIdle(f.id)
    assert.deepEqual(mergeCalls(), [], 'a saved merge is reused without another purchase')
    assert.ok(after.story?.characters.some(character => character.name === '林舟'))
  } finally { await restarted.close() }
})

test('an ordinary reset without a confirmable gap stays available and buys no merge', async () => {
  const { state, source } = await pausedState()
  const f = install(state, source)
  const changed = readSnapshot(f.id)
  const merge = changed.story_work!.tasks.find(task => task.key.startsWith('characters_merge:'))!
  merge.result = { characters: [{ name: '林舟', aliases: ['阿舟'], description: '原文明示为同一主角', section_ids: [0, 58] }] }
  delete merge.execution
  const timeline = changed.story_work!.tasks.find(task => task.key === 'timeline:0')!
  delete timeline.result; delete timeline.output_candidate
  timeline.execution = { status: 'failed' }
  timeline.failure = { code: 'model_json_syntax', message: 'fixture retryable timeline' }
  changed.status = 'failed'; changed.error = 'ordinary reset only'
  db.prepare('UPDATE script_source_analyses SET snapshot=?,status=? WHERE project_id=?').run(JSON.stringify(changed), changed.status, f.id)
  calls = []
  const reset = await app.inject({ method: 'POST', url: f.path, payload: {
    model_id: 'fixture', source_updated_at: f.stamp, reset_extraction_recovery: true } })
  assert.equal(reset.statusCode, 200, reset.body)
  await waitIdle(f.id)
  assert.ok(calls.includes('timeline:0'), 'the ordinary reset resumes its retryable task')
  assert.deepEqual(mergeCalls(), [], 'a saved merge is reused, not purchased again')
})

test('a rejected merge stays spent: ordinary continuation neither dispatches nor hides its confirmation', async () => {
  const { state, source } = await pausedState()
  const f = install(state, source)
  const exact = await confirmation(f)
  calls = []; mergeRounds = 0
  provider = async prompt => {
    const input = inputFrom(prompt)
    calls.push(input.part.key)
    if (input.part.kind === 'characters_merge') {
      mergeRounds++
      // The provider rejects the request: the merge settles without a
      // replayable answer, so only the confirmation itself could authorize
      // another purchase.
      throw Object.assign(new TextProviderError('fixture merge rejected', true, 'upstream_error', 400),
        { delivery: 'rejected' as const, responseTerminated: true })
    }
    return JSON.stringify(reply(input))
  }
  try {
    const started = await app.inject({ method: 'POST', url: f.path, payload: {
      model_id: 'fixture', source_updated_at: f.stamp, reset_extraction_recovery: true,
      gap_confirmations: [{ task_key: exact.task_key, token: exact.token, round: exact.round }] } })
    assert.equal(started.statusCode, 200, started.body)
    const afterRound = await waitIdle(f.id)
    const merge = afterRound.story_work!.tasks.find(task => task.key.startsWith('characters_merge:'))!
    assert.ok(mergeCalls().length >= 1, 'the confirmed round dispatched the merge')
    assert.equal(merge.result, undefined)
    assert.ok(merge.failure, 'the merge settled with a failure')
    calls = []
    const stale = await app.inject({ method: 'POST', url: f.path, payload: {
      model_id: 'fixture', source_updated_at: f.stamp, reset_extraction_recovery: true,
      gap_confirmations: [{ task_key: exact.task_key, token: exact.token, round: exact.round }] } })
    assert.equal(stale.statusCode, 409, stale.body)
    assert.deepEqual(mergeCalls(), [], 'the spent token cannot buy another round')
    // A fresh Fastify instance over the same isolated DB simulates a restart:
    // the spent authorization is durable state, not in-memory permission.
    const restarted = Fastify()
    restarted.setErrorHandler((issue: Error & { statusCode?: number }, _request, reply) => reply.code(issue.statusCode || 500).send({ detail: issue.message }))
    registerScriptSourceRoutes(restarted, { analysisConfiguration: () => configuration, generateText: (_project, _model, prompt: string) => provider(prompt) })
    await restarted.ready()
    let afterOrdinary: ScriptSourceAnalysis
    try {
      const ordinary = await restarted.inject({ method: 'POST', url: f.path, payload: { model_id: 'fixture', source_updated_at: f.stamp } })
      assert.ok([200, 409].includes(ordinary.statusCode), ordinary.body)
      afterOrdinary = await waitIdle(f.id)
    } finally { await restarted.close() }
    assert.deepEqual(mergeCalls(), [], 'ordinary continuation never inherits a spent merge confirmation')
    const pending = (await app.inject({ method: 'GET', url: f.path })).json().story_progress.pending
      .find((item: { key: string }) => item.key.startsWith('characters_merge:'))
    assert.ok(pending?.confirmation, 'the spent merge stays visible as a fresh confirmation')
    assert.ok(afterOrdinary.story_work!.tasks.some(task => task.key.startsWith('characters_merge:')))
  } finally {
    provider = async (prompt: string) => { const input = inputFrom(prompt); calls.push(input.part.key); return JSON.stringify(reply(input)) }
    mergeRounds = 0
  }
})

test('an unknown merge delivery is visible and never re-sent by ordinary continuation', async () => {
  const { state, source } = await pausedState()
  const f = install(state, source)
  const exact = await confirmation(f)
  calls = []
  provider = async prompt => {
    const input = inputFrom(prompt)
    calls.push(input.part.key)
    if (input.part.kind === 'characters_merge') throw new Error('fixture merge delivery unknown')
    return JSON.stringify(reply(input))
  }
  try {
    const started = await app.inject({ method: 'POST', url: f.path, payload: {
      model_id: 'fixture', source_updated_at: f.stamp, reset_extraction_recovery: true,
      gap_confirmations: [{ task_key: exact.task_key, token: exact.token, round: exact.round }] } })
    assert.equal(started.statusCode, 200, started.body)
    await waitIdle(f.id)
    const sent = mergeCalls().length
    assert.ok(sent >= 1)
    const pending = (await app.inject({ method: 'GET', url: f.path })).json().story_progress.pending
      .find((item: { key: string }) => item.key.startsWith('characters_merge:'))
    assert.equal(pending?.status, 'unknown_response', 'the unknown delivery stays visible')
    assert.equal(pending?.confirmation, undefined, 'an unknown delivery is not sold as a new confirmation')
    calls = []
    const ordinary = await app.inject({ method: 'POST', url: f.path, payload: { model_id: 'fixture', source_updated_at: f.stamp } })
    assert.ok([200, 409].includes(ordinary.statusCode), ordinary.body)
    await waitIdle(f.id)
    assert.deepEqual(mergeCalls(), [], 'ordinary continuation never re-sends an unknown merge')
    const after = readSnapshot(f.id)
    const merge = after.story_work!.tasks.find(task => task.key.startsWith('characters_merge:'))!
    assert.ok(merge.output_candidate?.checkpoint.initial_started || merge.failure, 'the unknown request evidence is retained')
  } finally {
    provider = async (prompt: string) => { const input = inputFrom(prompt); calls.push(input.part.key); return JSON.stringify(reply(input)) }
  }
})

test('two simultaneous submissions of one confirmation buy at most one merge', async () => {
  const { state, source } = await pausedState()
  const f = install(state, source)
  const exact = await confirmation(f)
  const payload = { model_id: 'fixture', source_updated_at: f.stamp, reset_extraction_recovery: true,
    gap_confirmations: [{ task_key: exact.task_key, token: exact.token, round: exact.round }] }
  calls = []
  const [first, second] = await Promise.all([app.inject({ method: 'POST', url: f.path, payload }),
    app.inject({ method: 'POST', url: f.path, payload })])
  assert.ok([first.statusCode, second.statusCode].includes(200), `${first.body} ${second.body}`)
  const after = await waitIdle(f.id)
  assert.equal(after.automatic_recovery_round, 4, 'duplicate confirmation advances only one round')
  assert.ok(mergeCalls().length <= 1, 'duplicate confirmation is not a second purchase')
})
