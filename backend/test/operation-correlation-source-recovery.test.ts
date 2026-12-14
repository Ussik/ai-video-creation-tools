import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import Fastify from 'fastify'
import { canonicalAiValue } from '@video-studio/shared/api/ai-operations'
import { sourceAnalysisFixture } from './fixtures/script-source-analysis.js'

// Real source recovery routes with a mocked provider; only the answer cache is
// pre-populated. The provider generator must never be entered for local reuse.
const directory = await mkdtemp(join(tmpdir(), 'operation-source-recovery-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
const { db, initDb, newId, now } = await import('../src/infrastructure/database/db.js')
const { registerScriptSourceRoutes } = await import('../src/modules/script/script-source-documents.js')
const { scriptSourceVersion } = await import('../src/modules/script/script-source-identity.js')
const { sourceAnalysisConfigurationHash } = await import('../src/modules/script/script-source-revision-reuse.js')
const { sourceAnalysisPipelineVersion } = await import('../src/modules/script/script-source-map.js')
const { synthesizeSourceStoryParts, sourceStorySchema } = await import('../src/modules/script/script-source-story-parts.js')
const { sourceModelAdmissionDenied } = await import('../src/modules/script/source-model-admission.js')
const { currentStructuredDispatchIntent } = await import('../src/modules/generation/model-request-admission.js')
const { registerOperationCorrelation, reconcileOperationCorrelation, operationCorrelationMetadataForTrace } = await import('../src/modules/observability/operation-correlation.js')
initDb()

const configuration = { fixture: 'operation-source-recovery' }
let providerCalls = 0
const app = Fastify()
app.setErrorHandler((issue: Error & { statusCode?: number }, _request, reply) => reply.code(issue.statusCode || 500).send({ detail: issue.message }))
registerOperationCorrelation(app)
registerScriptSourceRoutes(app, { analysisConfiguration: () => configuration, generateText: async (_project, _model, prompt) => {
  providerCalls++
  return sourceAnalysisFixture(prompt)!
} })
await app.ready()
after(async () => { await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })

const digest = (value: unknown) => createHash('sha256').update(canonicalAiValue(value)).digest('hex')
async function savedFixture() {
  const id = newId(), stamp = now(), content = '本稿只有一条记载：旧钟无人修复。'
  const source = { project_id: id, filename: 'local.txt', content, updated_at: stamp }
  db.prepare('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)').run(id, 'operation source recovery', stamp, stamp)
  db.prepare('INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)').run(id, source.filename, content, stamp)
  const state: any = { id: newId(), source_version: scriptSourceVersion(source), model_id: 'fixture',
    configuration_hash: sourceAnalysisConfigurationHash(configuration), status: 'failed', phase: 'synthesis',
    completed_chunks: 1, total_chunks: 1, pipeline_version: sourceAnalysisPipelineVersion,
    error: 'saved fixture', updated_at: stamp,
    sections: [{ offset: 0, length: content.length, title: '原稿', summary: content, characters: [], events: [], open_threads: [] }] }
  const scope = digest({ source: state.source_version, model: state.model_id, configuration: state.configuration_hash })
  const controller = new AbortController(), initialRequests: Array<{ prompt: string; contract: any; raw?: string }> = []
  await assert.rejects(() => synthesizeSourceStoryParts(state, async (prompt: string, contract: any) => {
    const input = JSON.parse(prompt.slice(prompt.lastIndexOf('【全剧整合资料】\n') + '【全剧整合资料】\n'.length))
    if (input.part.kind === 'overview' && !prompt.includes('【一次格式修正】')) {
      const raw = sourceAnalysisFixture(prompt)!
      initialRequests.push({ prompt, contract, raw })
      controller.abort(new Error('synthetic interruption after complete response')); return raw
    }
    throw sourceModelAdmissionDenied(id, state.id, scope, digest(['fixture', prompt, contract]), currentStructuredDispatchIntent(),
      'source_admission_gate', Object.assign(new Error('synthetic pre-dispatch denial'), { code: 'source_request_sibling_pending' }))
  }, () => {}, controller.signal, { filename: source.filename, content: source.content },
  [{ covered_section_ids: [0], section: { ...state.sections[0], id: 0 } }], value => sourceStorySchema.parse(value)))
  state.status = 'failed'; state.error = 'saved fixture'
  const initial = initialRequests[0]!
  db.prepare(`INSERT INTO source_model_requests (project_id,scope,request_key,run_id,state,delivery,result,response_key,updated_at)
    VALUES (?,?,?,?,'completed','completed',?,NULL,?)`).run(id, scope, digest(['fixture', initial.prompt, initial.contract]), state.id, initial.raw!, stamp)
  db.prepare(`INSERT OR REPLACE INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)`)
    .run(id, state.id, state.source_version, state.status, JSON.stringify(state), state.updated_at)
  return { id, stamp, state }
}

test('a real local recovery route counts saved-answer reuse once, never as dispatch or model success', async () => {
  const f = await savedFixture(), calls = providerCalls
  const details = await app.inject({ method: 'GET', url: `/api/projects/${f.id}/script/source/analysis/request-recovery` })
  assert.equal(details.statusCode, 200, details.body)
  const payload = { analysis_id: f.state.id, cas_token: details.json().cas_token, client_action_id: 'operation-local-once', decision: 'reconcile_local' }
  const first = await app.inject({ method: 'POST', url: `/api/projects/${f.id}/script/source/analysis/request-recovery/prepare`,
    headers: { 'x-ai-operation-id': 'operation-source-local' }, payload })
  assert.equal(first.statusCode, 200, first.body)
  const firstBody = first.json()
  const reusedTasks = firstBody.analysis?.local_validation?.reused_tasks
  assert.ok(reusedTasks >= 1, JSON.stringify(firstBody.analysis?.local_validation))
  assert.equal(firstBody.recovery?.model_requests_started, false)
  assert.equal(providerCalls, calls, 'local validation never enters the provider')
  const view = reconcileOperationCorrelation('operation-source-local')!
  assert.equal(view.model.reuse_count, reusedTasks)
  assert.equal(view.model.dispatch_count, 0); assert.equal(view.model.model_success_count, 0)
  assert.equal(view.model.settlement_count, 0)
  assert.ok(view.history_facts.includes('local_validation_reused'))
  assert.equal(view.unknown_facts.includes('zero_dispatch_success'), false)
  const exported = operationCorrelationMetadataForTrace('operation-source-local')!
  assert.equal(exported.reuse_count, reusedTasks)
  assert.equal(exported.model_dispatch_count, 0); assert.equal(exported.model_success_count, 0)
  const row = db.prepare('SELECT reuse_count,model_expected FROM operation_correlations WHERE id=?').get(view.id) as { reuse_count: number; model_expected: number }
  assert.equal(row.reuse_count, reusedTasks); assert.equal(row.model_expected, 0)
  // The same action identity is an idempotent receipt, not another unit of reuse.
  const repeated = await Promise.all([1, 2].map(() => app.inject({ method: 'POST', url: `/api/projects/${f.id}/script/source/analysis/request-recovery/prepare`,
    headers: { 'x-ai-operation-id': 'operation-source-local' }, payload })))
  for (const response of repeated) assert.equal(response.statusCode, 200, response.body)
  assert.ok(repeated.some(response => response.json().reused === true),
    repeated.map(response => String(response.json().reused)).join(','))
  const secondView = reconcileOperationCorrelation('operation-source-local')!
  assert.equal(secondView.model.reuse_count, reusedTasks)
  assert.equal(secondView.history_facts.filter(fact => fact === 'local_validation_reused').length, 1)
  const rounds = (db.prepare('SELECT id FROM operation_correlations WHERE parent_id=? ORDER BY created_at,rowid').all(view.id) as Array<{ id: string }>)
    .map(item => reconcileOperationCorrelation(item.id)!)
  assert.ok(rounds.length >= 1, 'the repeat is a recovery round, not a new paid operation')
  assert.ok(rounds.some(round => round.history_facts.includes('idempotent_receipt')), rounds.map(round => round.history_facts.join('+')).join('|'))
  for (const round of rounds) {
    assert.equal(round.model.dispatch_count, 0); assert.equal(round.model.model_success_count, 0)
  }
  // Saved-answer work belongs to the business root once. A repeated prepare is
  // an idempotent receipt, so summing root and rounds must not multiply it.
  const roundReuse = rounds.reduce((sum, round) => sum + round.model.reuse_count, 0)
  assert.equal(view.model.reuse_count + roundReuse, reusedTasks, 'root and recovery rounds count the saved work once')
  assert.equal(providerCalls, calls)
  // A restart reads the same persisted facts.
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE project_id=?').run('previous-runtime', f.id)
  const restarted = reconcileOperationCorrelation('operation-source-local')!
  assert.equal(restarted.model.reuse_count, reusedTasks)
  assert.equal(restarted.model.model_success_count, 0)
})
