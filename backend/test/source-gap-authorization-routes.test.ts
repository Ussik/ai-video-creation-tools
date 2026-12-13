import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import Fastify from 'fastify'
import type { ScriptSourceAnalysis, ScriptSourceSection } from '@video-studio/shared/script/script-source-document'
import { TextOutputLimitError } from '../src/infrastructure/providers/text-errors.js'

const directory = await mkdtemp(join(tmpdir(), 'source-gap-authorization-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
const { db, initDb, newId, now } = await import('../src/infrastructure/database/db.js')
const { registerScriptSourceRoutes } = await import('../src/modules/script/script-source-documents.js')
const { scriptSourceVersion } = await import('../src/modules/script/script-source-identity.js')
const { sourceAnalysisConfigurationHash } = await import('../src/modules/script/script-source-revision-reuse.js')
const { sourceAnalysisPipelineVersion } = await import('../src/modules/script/script-source-map.js')
const { synthesizeSourceStory } = await import('../src/modules/script/script-source-story.js')
const { notifyTextRequest } = await import('../src/infrastructure/providers/text-request-plan.js')
const { currentModelRequestContext } = await import('../src/modules/generation/model-task-policy.js')
const { withUnrestrictedScriptExecution } = await import('../src/modules/generation/model-execution.js')
initDb()
const configuration = { fixture: 'gap-authorization-routes' }
let calls: string[] = []
const defaultProvider = async (prompt: string) => {
  const field = /仅返回 (\w+)/.exec(prompt)?.[1]
  if (!field) {
    const { part } = inputFrom(prompt)
    calls.push(part.kind)
    return JSON.stringify(reply(part))
  }
  calls.push(field)
  const answers: Record<string, unknown> = {
    summary: { summary: '钟声引发调查。' },
    ending: { ending: { summary: '众人回家。', section_ids: [3] } },
    covered_section_ids: { covered_section_ids: [0, 1, 2, 3] },
    settings: { settings: [{ description: '钟声', section_ids: [0] }] },
  }
  return JSON.stringify(answers[field])
}
let provider = defaultProvider
const app = Fastify()
app.setErrorHandler((issue: Error & { statusCode?: number }, _request, reply) => reply.code(issue.statusCode || 500).send({ detail: issue.message }))
registerScriptSourceRoutes(app, { analysisConfiguration: () => configuration, generateText: (_project, _model, prompt) => provider(prompt) })
await app.ready()
after(async () => { await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })

function manuscript() {
  const sections: ScriptSourceSection[] = []
  let content = ''
  for (let id = 0; id < 4; id++) {
    const opening = `第${id + 1}集：角色${id}听见钟声。`
    const text = `${opening}\n`
    const evidence = { offset: content.length, quote: opening }
    sections.push({ offset: content.length, length: text.length, title: `第${id + 1}集`, episode_number: id + 1, summary: opening,
      characters: [{ name: `角色${id}`, description: opening, evidence }], events: [{ summary: opening, evidence }], open_threads: [] })
    content += text
  }
  return { sections, source: { filename: '四集.txt', content } }
}
const reply = (part: { kind: string; section_ids?: number[]; target_names?: string[] }) => {
  const ids = part.section_ids || [], last = ids.at(-1)!
  if (part.kind === 'overview') return { covered_section_ids: [0, 1, 2, 3], summary: '摘要', ending: { summary: '回家。', section_ids: [3] } }
  if (part.kind === 'characters') return { characters: part.target_names!.map(name => ({ name, aliases: [], description: name, section_ids: [Number(name.replace('角色', ''))] })) }
  if (part.kind === 'timeline') return { covered_section_ids: ids, timeline: ids.map(id => ({ summary: `角色${id}听见钟声`, section_ids: [id], primary_section_id: id })) }
  if (part.kind === 'threads') return { threads: [] }
  return { uncertainties: [] }
}
const inputFrom = (prompt: string) => JSON.parse(prompt.slice(prompt.lastIndexOf('【全剧整合资料】\n') + '【全剧整合资料】\n'.length))
const confirmationPayload = async (id: string) => {
  const response = await app.inject({ method: 'GET', url: `/api/projects/${id}/script/source/analysis` })
  assert.equal(response.statusCode, 200, response.body)
  const items = (response.json().story_progress?.pending || []) as Array<{ key: string; truncation?: { recovery?: string; confirmation?: { token: string; round: number } } }>
  return items.flatMap(item => item.truncation?.recovery === 'confirm' && item.truncation.confirmation
    ? [{ task_key: item.key, token: item.truncation.confirmation.token, round: item.truncation.confirmation.round }] : [])
}

test('retry stays zero; only POST /analysis with the confirmed reset grants one task-scoped gap round', async () => {
  const id = newId(), stamp = now(), { sections, source } = manuscript()
  db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)').run(id, 'gap authorization routes', stamp, stamp)
  db.prepare('INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)').run(id, source.filename, source.content, stamp)
  const state: ScriptSourceAnalysis = { id: newId(), source_version: scriptSourceVersion(source), model_id: 'fixture',
    configuration_hash: sourceAnalysisConfigurationHash(configuration), status: 'running', phase: 'synthesis', analysis_mode: 'extract',
    completed_chunks: 1, total_chunks: 1, pipeline_version: sourceAnalysisPipelineVersion,
    error: null, updated_at: stamp, sections, story_work: { input_hash: 'pending', tasks: [] } }
  await assert.rejects(synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    throw new TextOutputLimitError('', 'max_output_tokens', { output_tokens: 8192, reasoning_tokens: 8192 }, 8192)
  }, () => {}, new AbortController().signal, undefined, 1000, source))
  state.status = 'failed'; state.error = '概览仅推理'
  state.automatic_recovery = { version: 1, max_requests: 3, max_task_requests: 1, max_reserved_chars: 1000, requests: [] }
  db.prepare('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)')
    .run(id, state.id, state.source_version, state.status, JSON.stringify(state), stamp)
  const timeline = state.story_work!.tasks.find(task => task.key === 'timeline:0')!
  delete timeline.result
  timeline.failure = { code: 'model_json_syntax', message: 'fixture retryable timeline' }
  timeline.execution = { status: 'failed' }
  db.prepare('UPDATE script_source_analyses SET snapshot=? WHERE project_id=?').run(JSON.stringify(state), id)
  const path = `/api/projects/${id}/script/source/analysis`
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await app.inject({ method: 'POST', url: path + '/retry', payload: { analysis_id: state.id, source_updated_at: stamp } })
    assert.ok([200, 409].includes(response.statusCode), response.body)
  }
  assert.ok(!calls.some(call => ['summary', 'ending', 'covered_section_ids', 'settings'].includes(call)),
    'ordinary retry never buys a blocked gap request')
  calls = []
  const afterRetry = JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot)
  assert.equal(afterRetry.story_work.tasks.find((task: { key: string }) => task.key === 'overview').gap_authorization, undefined)
  // Historical snapshots may predate automatic_recovery. Explicit confirmation
  // still has to supply the exact token; a bare reset must not authorize.
  delete state.automatic_recovery
  db.prepare('UPDATE script_source_analyses SET snapshot=? WHERE project_id=?').run(JSON.stringify(state), id)
  const confirmations = await confirmationPayload(id)
  assert.ok(confirmations.length > 0)
  const missingConfirmation = await app.inject({ method: 'POST', url: path, payload: {
    model_id: 'fixture', source_updated_at: stamp, reset_extraction_recovery: true } })
  assert.equal(missingConfirmation.statusCode, 409)
  assert.deepEqual(calls.filter(call => ['summary', 'ending', 'covered_section_ids', 'settings'].includes(call)), [])
  const tooMany = await app.inject({ method: 'POST', url: path, payload: {
    model_id: 'fixture', source_updated_at: stamp, reset_extraction_recovery: true,
    gap_confirmations: Array.from({ length: 33 }, (_, index) => ({ task_key: `fake:${index}`, token: 'a'.repeat(64), round: 2 })) } })
  assert.equal(tooMany.statusCode, 422)
  assert.deepEqual(calls.filter(call => ['summary', 'ending', 'covered_section_ids', 'settings'].includes(call)), [])
  const started = await app.inject({ method: 'POST', url: path, payload: {
    model_id: 'fixture', source_updated_at: stamp, reset_extraction_recovery: true, gap_confirmations: confirmations } })
  assert.equal(started.statusCode, 200, started.body)
  for (let i = 0; i < 200; i++) {
    const current = JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot)
    if (current.status === 'ready' || current.status === 'failed') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.deepEqual(calls.filter(call => ['summary', 'ending', 'covered_section_ids', 'settings'].includes(call)), ['summary', 'ending', 'covered_section_ids', 'settings'], 'the confirmed round runs the four executable gaps')
  const publicRead = await app.inject({ method: 'GET', url: path })
  assert.equal(publicRead.statusCode, 200)
  assert.equal('execution_scope' in publicRead.json(), false, 'internal execution policy stays private')
  const completed = JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot)
  const completedOverview = completed.story_work?.tasks?.find((task: { key: string }) => task.key === 'overview')
  assert.equal(completedOverview?.result?.summary, '钟声引发调查。')
  assert.deepEqual(completedOverview?.result?.ending, { summary: '众人回家。', section_ids: [3] })
})

test('a second explicit confirmation after a re-truncated ending sends exactly one new ending', async () => {
  const held = '{"summary":"钟声引发调查。","covered_section_ids":[0,1,2,3],"settings":[{"description":"钟声","section_ids":[0]}],"ending":{"summary":"残句'
  const id = newId(), stamp = now(), { sections, source } = manuscript()
  db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)').run(id, 'ending retry routes', stamp, stamp)
  db.prepare('INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)').run(id, source.filename, source.content, stamp)
  const state: ScriptSourceAnalysis = { id: newId(), source_version: scriptSourceVersion(source), model_id: 'fixture',
    configuration_hash: sourceAnalysisConfigurationHash(configuration), status: 'running', phase: 'synthesis', analysis_mode: 'extract',
    completed_chunks: 1, total_chunks: 1, pipeline_version: sourceAnalysisPipelineVersion, error: null, updated_at: stamp,
    sections, story_work: { input_hash: 'pending', tasks: [] } }
  await assert.rejects(synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    const field = /仅返回 (\w+)/.exec(prompt)?.[1]
    if (!field) throw new TextOutputLimitError(held, 'max_output_tokens', { output_tokens: 8192 }, 8192)
    assert.equal(field, 'ending')
    throw new TextOutputLimitError('{"ending":', 'length')
  }, () => {}, new AbortController().signal, undefined, 1000, source))
  state.status = 'failed'; state.error = '概览 ending 再次截断'
  state.automatic_recovery = { version: 1, max_requests: 3, max_task_requests: 1, max_reserved_chars: 1000, requests: [] }
  db.prepare('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)')
    .run(id, state.id, state.source_version, state.status, JSON.stringify(state), stamp)
  const path = `/api/projects/${id}/script/source/analysis`
  const prompts: string[] = []
  const rounds: Array<number | undefined> = []
  let endingCalls = 0
  provider = async prompt => {
    const field = /仅返回 (\w+)/.exec(prompt)?.[1]
    prompts.push(prompt)
    rounds.push(currentModelRequestContext()?.resultDetails?.gap_round as number | undefined)
    assert.equal(field, 'ending')
    endingCalls++
    const requestId = `ending-route-${endingCalls}`
    notifyTextRequest('dispatch', { request_id: requestId, delivery: 'unknown' })
    notifyTextRequest('metrics', { request_id: requestId, delivery: 'completed' })
    if (endingCalls === 1) throw new TextOutputLimitError('{"ending":', 'length', { output_tokens: 100 }, 100)
    return JSON.stringify({ ending: { summary: '众人回家。', section_ids: [3] } })
  }
  const waitIdle = async () => {
    for (let i = 0; i < 200; i++) {
      const current = JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot)
      if (!['queued', 'running'].includes(current.status)) return current
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.fail('analysis did not settle')
  }
  const firstConfirmations = await confirmationPayload(id)
  const first = await app.inject({ method: 'POST', url: path, payload: {
    model_id: 'fixture', source_updated_at: stamp, reset_extraction_recovery: true, gap_confirmations: firstConfirmations } })
  assert.equal(first.statusCode, 200, first.body)
  const afterFirst = await waitIdle()
  assert.equal(endingCalls, 1)
  assert.equal(afterFirst.status, 'failed')
  assert.notEqual(afterFirst.resume?.action, 'reconcile_request')
  assert.ok(JSON.stringify(afterFirst.story_work).includes('新开请求'))
  const replay = await app.inject({ method: 'POST', url: path, payload: {
    model_id: 'fixture', source_updated_at: stamp, reset_extraction_recovery: true, gap_confirmations: firstConfirmations } })
  assert.equal(replay.statusCode, 409, replay.body)
  assert.equal(endingCalls, 1, 'the consumed confirmation A cannot add another round')
  const secondConfirmations = await confirmationPayload(id)
  assert.ok(secondConfirmations.length > 0)
  // A fresh Fastify instance over the same isolated DB simulates reopening the
  // process; only the newly seen confirmation B may add one ending.
  const restarted = Fastify()
  restarted.setErrorHandler((issue: Error & { statusCode?: number }, _request, reply) => reply.code(issue.statusCode || 500).send({ detail: issue.message }))
  registerScriptSourceRoutes(restarted, { analysisConfiguration: () => configuration, generateText: (_project, _model, prompt) => provider(prompt) })
  await restarted.ready()
  try {
    const second = await restarted.inject({ method: 'POST', url: path, payload: {
      model_id: 'fixture', source_updated_at: stamp, reset_extraction_recovery: true, gap_confirmations: secondConfirmations } })
    assert.equal(second.statusCode, 200, second.body)
  } finally { await restarted.close() }
  const afterSecond = await waitIdle()
  assert.equal(endingCalls, 2, 'the second explicit confirmation sends one new ending request')
  assert.equal(afterSecond.status, 'ready')
  assert.deepEqual(afterSecond.story?.ending, { summary: '众人回家。', section_ids: [3] })
  const audit = afterSecond.story_recovery_audit?.find((entry: { task_key: string }) => entry.task_key === 'overview')
  assert.ok(audit)
  assert.ok(audit.evidence.some((item: { raw_length?: number; code?: string }) => item.code === 'source_story_output_limit' && item.raw_length > 0))
  assert.equal(JSON.stringify(afterSecond).includes('残句'), false, 'audit never exposes raw fragments')
  assert.deepEqual(rounds, [2, 3], 'each explicit confirmation has its own internal round identity')
  assert.equal(prompts[0], prompts[1], 'the semantic prompt stays unchanged across explicit rounds')
  assert.deepEqual(afterSecond.story?.settings, [{ description: '钟声', section_ids: [0] }])
})

test('a confirmed gap round displays the real next-scope budget before execution', async () => {
  const id = newId(), stamp = now(), { sections, source } = manuscript()
  db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)').run(id, 'restricted gap routes', stamp, stamp)
  db.prepare('INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)').run(id, source.filename, source.content, stamp)
  const state: ScriptSourceAnalysis = { id: newId(), source_version: scriptSourceVersion(source), model_id: 'fixture',
    configuration_hash: sourceAnalysisConfigurationHash(configuration), status: 'running', phase: 'synthesis', analysis_mode: 'extract',
    execution_scope: 'restricted-step', completed_chunks: 1, total_chunks: 1, pipeline_version: sourceAnalysisPipelineVersion,
    error: null, updated_at: stamp, sections, story_work: { input_hash: 'pending', tasks: [] } }
  await assert.rejects(synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind !== 'overview') return JSON.stringify(reply(part))
    throw new TextOutputLimitError('', 'max_output_tokens', { output_tokens: 8192, reasoning_tokens: 8192 }, 8192)
  }, () => {}, new AbortController().signal, undefined, 1000, source))
  state.status = 'failed'; state.error = '概览仅推理'
  state.automatic_recovery = { version: 1, max_requests: 3, max_task_requests: 1, max_reserved_chars: 1000, requests: [] }
  db.prepare('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)')
    .run(id, state.id, state.source_version, state.status, JSON.stringify(state), stamp)
  const path = `/api/projects/${id}/script/source/analysis`
  const confirmations = await confirmationPayload(id)
  const preview = await app.inject({ method: 'GET', url: path })
  const previewOverview = preview.json().story_progress.pending.find((item: { key: string }) => item.key === 'overview')
  assert.deepEqual(previewOverview.truncation.expected_requests, { min: 4, max: 4 }, 'display the actual next round, not the synthetic 3-step view')
  assert.equal(previewOverview.truncation.remaining_requests, undefined, 'an unbounded confirmed round does not claim zero remaining')
  calls = []
  provider = defaultProvider
  const started = await app.inject({ method: 'POST', url: path, payload: {
    model_id: 'fixture', source_updated_at: stamp, reset_extraction_recovery: true, gap_confirmations: confirmations } })
  assert.equal(started.statusCode, 200, started.body)
  for (let i = 0; i < 200; i++) {
    const current = JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot)
    if (!['queued', 'running'].includes(current.status)) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.deepEqual(calls.filter(call => ['summary', 'ending', 'covered_section_ids', 'settings'].includes(call)).length, 4)
  const after = JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot)
  assert.equal(after.status, 'ready')
})

test('a gap-only confirmation preserves a saved sibling answer for local validation', async () => {
  const id = newId(), stamp = now(), { sections, source } = manuscript()
  db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)').run(id, 'saved sibling routes', stamp, stamp)
  db.prepare('INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)').run(id, source.filename, source.content, stamp)
  const state: ScriptSourceAnalysis = { id: newId(), source_version: scriptSourceVersion(source), model_id: 'fixture',
    configuration_hash: sourceAnalysisConfigurationHash(configuration), status: 'running', phase: 'synthesis', analysis_mode: 'extract',
    completed_chunks: 1, total_chunks: 1, pipeline_version: sourceAnalysisPipelineVersion, error: null, updated_at: stamp,
    sections, story_work: { input_hash: 'pending', tasks: [] } }
  let crashed: ScriptSourceAnalysis | undefined
  await assert.rejects(withUnrestrictedScriptExecution(() => synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind === 'overview') throw new TextOutputLimitError('', 'max_output_tokens', { output_tokens: 8192, reasoning_tokens: 8192 }, 8192)
    return JSON.stringify(reply(part))
  }, () => {
    const timeline = state.story_work?.tasks.find(task => task.key === 'timeline:0')
    if (!crashed && timeline?.output_candidate?.checkpoint.raw) {
      crashed = structuredClone(state)
      throw new Error('simulated crash after saved timeline answer')
    }
  }, new AbortController().signal, undefined, 1000, source)))
  assert.ok(crashed)
  crashed.status = 'failed'; crashed.error = 'saved timeline awaiting local validation'
  crashed.automatic_recovery_round = 2; delete crashed.story_retry_by_task
  crashed.automatic_recovery = { version: 1, max_requests: 3, max_task_requests: 1, max_reserved_chars: 1000, requests: [] }
  const timeline = crashed.story_work!.tasks.find(task => task.key === 'timeline:0')!
  assert.ok(timeline.output_candidate?.checkpoint.raw)
  assert.equal(timeline.result, undefined)
  db.prepare('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)')
    .run(id, crashed.id, crashed.source_version, crashed.status, JSON.stringify(crashed), stamp)
  const read = await app.inject({ method: 'GET', url: `/api/projects/${id}/script/source/analysis` })
  assert.equal(read.json().story_progress.pending.find((item: { key: string }) => item.key === 'timeline:0').status, 'saved_response')
  const confirmations = await confirmationPayload(id)
  let timelineCalls = 0
  calls = []
  provider = async prompt => {
    if (/仅返回 (\w+)/.test(prompt)) return defaultProvider(prompt)
    const { part } = inputFrom(prompt)
    calls.push(part.kind)
    if (part.kind === 'timeline') { timelineCalls++; return JSON.stringify(reply(part)) }
    return JSON.stringify(reply(part))
  }
  const started = await app.inject({ method: 'POST', url: `/api/projects/${id}/script/source/analysis`, payload: {
    model_id: 'fixture', source_updated_at: stamp, reset_extraction_recovery: true, gap_confirmations: confirmations } })
  assert.equal(started.statusCode, 200, started.body)
  for (let i = 0; i < 200; i++) {
    const current = JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot)
    if (!['queued', 'running'].includes(current.status)) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(timelineCalls, 0, 'the saved sibling is validated locally, never re-purchased by the gap round')
  assert.equal(calls.includes('characters_merge'), false, 'dynamic character merge is not attached to the gap round')
  const after = JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot)
  const afterTimeline = after.story_work?.tasks?.find((task: { key: string }) => task.key === 'timeline:0')
  assert.ok(afterTimeline?.result !== undefined || afterTimeline?.output_candidate?.checkpoint?.raw, 'saved bytes are preserved')
})

test('a combined retry and gap confirmation executes only the displayed keys', async () => {
  const id = newId(), stamp = now(), { sections, source } = manuscript()
  db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)').run(id, 'combined scope routes', stamp, stamp)
  db.prepare('INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)').run(id, source.filename, source.content, stamp)
  const state: ScriptSourceAnalysis = { id: newId(), source_version: scriptSourceVersion(source), model_id: 'fixture',
    configuration_hash: sourceAnalysisConfigurationHash(configuration), status: 'running', phase: 'synthesis', analysis_mode: 'extract',
    completed_chunks: 1, total_chunks: 1, pipeline_version: sourceAnalysisPipelineVersion, error: null, updated_at: stamp,
    sections, story_work: { input_hash: 'pending', tasks: [] } }
  let crashed: ScriptSourceAnalysis | undefined
  await assert.rejects(withUnrestrictedScriptExecution(() => synthesizeSourceStory(state, async prompt => {
    const { part } = inputFrom(prompt)
    if (part.kind === 'overview') throw new TextOutputLimitError('', 'max_output_tokens', { output_tokens: 8192, reasoning_tokens: 8192 }, 8192)
    return JSON.stringify(reply(part))
  }, () => {
    const timeline = state.story_work?.tasks.find(task => task.key === 'timeline:0')
    if (!crashed && timeline?.output_candidate?.checkpoint.raw) { crashed = structuredClone(state); throw new Error('simulated crash') }
  }, new AbortController().signal, undefined, 1000, source)))
  assert.ok(crashed)
  crashed.status = 'failed'; crashed.error = 'saved timeline'; crashed.automatic_recovery_round = 2
  delete crashed.story_retry_by_task
  crashed.automatic_recovery = { version: 1, max_requests: 3, max_task_requests: 1, max_reserved_chars: 1000, requests: [] }
  const characters = crashed.story_work!.tasks.find(task => task.key === 'characters:0')!
  delete characters.result; delete characters.output_candidate
  characters.execution = { status: 'failed' }
  characters.failure = { code: 'model_json_syntax', message: 'fixture retryable characters' }
  for (const key of ['threads:0', 'uncertainties:0']) {
    const task = crashed.story_work!.tasks.find(item => item.key === key)!
    delete task.output_candidate; delete task.failure; delete task.execution
  }
  const savedTimeline = crashed.story_work!.tasks.find(task => task.key === 'timeline:0')!
  assert.ok(savedTimeline.output_candidate?.checkpoint.raw)
  db.prepare('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)')
    .run(id, crashed.id, crashed.source_version, crashed.status, JSON.stringify(crashed), stamp)
  const read = await app.inject({ method: 'GET', url: `/api/projects/${id}/script/source/analysis` })
  assert.deepEqual(read.json().story_progress.retryable_keys, ['characters:0'])
  const confirmations = await confirmationPayload(id)
  calls = []
  provider = defaultProvider
  const started = await app.inject({ method: 'POST', url: `/api/projects/${id}/script/source/analysis`, payload: {
    model_id: 'fixture', source_updated_at: stamp, reset_extraction_recovery: true, retry_analysis_id: crashed.id,
    gap_confirmations: confirmations } })
  assert.equal(started.statusCode, 200, started.body)
  for (let i = 0; i < 200; i++) {
    const current = JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot)
    if (!['queued', 'running'].includes(current.status)) break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(calls.includes('characters'))
  assert.ok(calls.some(call => ['summary', 'ending', 'covered_section_ids', 'settings'].includes(call)))
  assert.equal(calls.includes('timeline'), false, 'saved timeline is not re-purchased')
  assert.equal(calls.includes('threads'), false, 'unlisted threads are not dispatched')
  assert.equal(calls.includes('uncertainties'), false, 'unlisted uncertainties are not dispatched')
  const after = JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot)
  const afterTimeline = after.story_work?.tasks?.find((task: { key: string }) => task.key === 'timeline:0')
  assert.ok(afterTimeline?.output_candidate?.checkpoint?.raw || afterTimeline?.result !== undefined)
})
