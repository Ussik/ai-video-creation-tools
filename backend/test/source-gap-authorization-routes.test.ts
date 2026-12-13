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
initDb()
const configuration = { fixture: 'gap-authorization-routes' }
let calls: string[] = []
const app = Fastify()
app.setErrorHandler((issue: Error & { statusCode?: number }, _request, reply) => reply.code(issue.statusCode || 500).send({ detail: issue.message }))
registerScriptSourceRoutes(app, { analysisConfiguration: () => configuration, generateText: async (_project: string, _model: string, prompt: string) => {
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
} })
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
  const started = await app.inject({ method: 'POST', url: path, payload: {
    model_id: 'fixture', source_updated_at: stamp, reset_extraction_recovery: true } })
  assert.equal(started.statusCode, 200, started.body)
  for (let i = 0; i < 200; i++) {
    const current = JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot)
    if (current.status === 'ready' || current.status === 'failed') break
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.deepEqual(calls, ['summary', 'ending', 'covered_section_ids', 'settings'], 'the confirmed round runs the four executable gaps')
  const completed = JSON.parse((db.prepare('SELECT snapshot FROM script_source_analyses WHERE project_id=?').get(id) as { snapshot: string }).snapshot)
  assert.equal(completed.status, 'ready')
  assert.equal(completed.story?.summary, '钟声引发调查。')
  assert.deepEqual(completed.story?.ending, { summary: '众人回家。', section_ids: [3] })
})
