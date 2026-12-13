import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { ScriptSourceAnalysis } from '@video-studio/shared/script/script-source-document'

const dataDir = await mkdtemp(join(tmpdir(), 'operation-correlation-routes-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { buildApp } = await import('../src/app.js')
const { db } = await import('../src/infrastructure/database/db.js')
const { scriptSourceVersion } = await import('../src/modules/script/script-source-identity.js')
const { sourceAnalysisPipelineVersion } = await import('../src/modules/script/script-source-map.js')
const { sourceAnalysisConfiguration } = await import('../src/modules/script/script-source-analysis.js')
const { sourceAnalysisConfigurationHash } = await import('../src/modules/script/script-source-revision-reuse.js')
const { beginBusinessOperation, beginOperationRound, linkOperationAlias, listOperationCorrelations, operationCorrelationMetadataForTrace, reconcileOperationCorrelation, recordOperationOutcome } = await import('../src/modules/observability/operation-correlation.js')
const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(dataDir, { recursive: true, force: true }) })

let counter = 0
function sourceFixture(model: { id: string }, provider: { id: string }) {
  const modelRow = db.prepare('SELECT * FROM models WHERE id=?').get(model.id) as { remote_id: string; settings: string; protocol: string }
  const providerRow = db.prepare('SELECT * FROM providers WHERE id=?').get(provider.id) as { base_url: string }
  const id = `route-project-${++counter}`, stamp = new Date().toISOString()
  db.prepare('INSERT INTO projects (id,name,brief,ratio,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(id, id, '', '16:9', stamp, stamp)
  const content = '甲辰在雨夜归还铜钥匙。钟楼为何停摆，原稿仍未说明。'
  db.prepare('INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)').run(id, 'story.txt', content, stamp)
  const state: ScriptSourceAnalysis = { id: `analysis-${id}`, source_version: scriptSourceVersion({ filename: 'story.txt', content }), model_id: model.id,
    configuration_hash: sourceAnalysisConfigurationHash(sourceAnalysisConfiguration(modelRow, providerRow)),
    status: 'failed', phase: 'synthesis', completed_chunks: 1, total_chunks: 1, pipeline_version: sourceAnalysisPipelineVersion,
    error: '原回答未通过本地校验', updated_at: stamp,
    sections: [{ offset: 0, length: content.length, title: '第一章', summary: '甲辰归还铜钥匙。', characters: [],
      events: [{ summary: '甲辰归还铜钥匙。', evidence: { offset: 0, quote: content } }] }] }
  db.prepare('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)')
    .run(id, state.id, state.source_version, state.status, JSON.stringify(state), stamp)
  db.prepare('INSERT INTO source_model_runs (id,project_id) VALUES (?,?)').run(state.id, id)
  db.prepare(`INSERT INTO source_model_requests (project_id,scope,request_key,run_id,state,delivery,result,response_key,updated_at)
    VALUES (?,?,?,?, 'dispatched','unknown',NULL,NULL,?)`).run(id, `scope-${id}`, 'request-1', state.id, stamp)
  return { id, analysisId: state.id, content }
}

test('source recovery prepare 200 with a failed analysis is a failed recovery, never a successful parent', async t => {
  t.mock.method(globalThis, 'fetch', async () => assert.fail('failed local recovery must not call a provider'))
  const provider = (await app.inject({ method: 'POST', url: '/api/providers', payload: { name: 'fixture', base_url: 'https://fixture.invalid' } })).json()
  const model = (await app.inject({ method: 'POST', url: '/api/models', payload: { provider_id: provider.id, name: 'fixture', remote_id: 'fixture', modality: 'text', protocol: 'responses', settings: { request_path: 'responses', request_template: { model: '{{model}}', input: '{{prompt}}' }, text_path: 'output_text' } } })).json()
  const f = sourceFixture(model, provider)
  const parent = beginBusinessOperation({ id: `parent-${f.id}`, projectId: f.id, domain: 'source', operationId: `parent-${f.id}`, stage: 'source_analysis' })!
  assert.equal((db.prepare('SELECT count(*) AS n FROM projects WHERE id=?').get(f.id) as { n: number }).n, 1)
  linkOperationAlias(parent.id, `source:${f.analysisId}`)
  recordOperationOutcome(parent.id, { terminalState: 'running', termination: 'unknown' })
  const details = await app.inject({ method: 'GET', url: `/api/projects/${f.id}/script/source/analysis/request-recovery` })
  assert.equal(details.statusCode, 200, details.body)
  const cas = details.json().cas_token as string
  assert.equal(typeof cas, 'string')
  const response = await app.inject({ method: 'POST', url: `/api/projects/${f.id}/script/source/analysis/request-recovery/prepare`,
    headers: { 'x-ai-operation-id': `recovery-${f.id}` },
    payload: { analysis_id: f.analysisId, cas_token: cas, client_action_id: `action-${f.id}`, decision: 'reconcile_local' } })
  assert.equal(response.statusCode, 200, response.body)
  const body = response.json() as { analysis?: { status?: string }; recovery?: { outcome?: string } }
  assert.ok(['failed', 'paused'].includes(body.analysis?.status || ''), JSON.stringify(body))
  const parentView = reconcileOperationCorrelation(parent.id)!
  assert.notEqual(parentView.terminal.state, 'succeeded')
  assert.equal(parentView.terminal.business_success, false)
  assert.equal(parentView.model.model_success_count, 0)
  const list = listOperationCorrelations(f.id)
  const child = list.find(item => item.parent_id === parent.id)
  assert.ok(child, 'the preparation request is retained as a child recovery round')
  assert.notEqual(child!.terminal.state, 'succeeded')
  assert.equal(child!.terminal.business_success, false)
  assert.ok(list.every(item => !(item.id === parent.id && item.terminal.business_success)))
  const secondDetails = await app.inject({ method: 'GET', url: `/api/projects/${f.id}/script/source/analysis/request-recovery` })
  assert.equal(secondDetails.statusCode, 200, secondDetails.body)
  const second = await app.inject({ method: 'POST', url: `/api/projects/${f.id}/script/source/analysis/request-recovery/prepare`,
    headers: { 'x-ai-operation-id': `recovery-two-${f.id}` },
    payload: { analysis_id: f.analysisId, cas_token: secondDetails.json().cas_token, client_action_id: `action-two-${f.id}`, decision: 'reconcile_local' } })
  assert.equal(second.statusCode, 200, second.body)
  const after = listOperationCorrelations(f.id)
  assert.ok(after.filter(item => item.parent_id === parent.id).length >= 2, 'both explicit recovery rounds share the same parent')
  assert.ok(after.filter(item => item.parent_id === parent.id).every(item => item.terminal.state !== 'succeeded' && !item.terminal.business_success))
  assert.equal(after.find(item => item.id === parent.id)!.terminal.business_success, false)
})

test('late and duplicate terminal receipts cannot replace a newer known result, while a new explicit recovery can', () => {
  const stamp = new Date().toISOString(), project = `terminal-project-${++counter}`
  db.prepare('INSERT INTO projects (id,name,brief,ratio,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(project, project, '', '16:9', stamp, stamp)
  const root = beginBusinessOperation({ id: `terminal-${project}`, projectId: project, domain: 'source' })!
  recordOperationOutcome(root.id, { terminalState: 'succeeded', observedAt: 200 })
  recordOperationOutcome(root.id, { terminalState: 'failed', observedAt: 100 })
  let view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.terminal.state, 'succeeded')
  assert.ok(view.history_facts.includes('late_terminal_ignored'))
  recordOperationOutcome(root.id, { terminalState: 'succeeded', observedAt: 150 })
  assert.equal(reconcileOperationCorrelation(root.id)!.terminal.state, 'succeeded')
  recordOperationOutcome(root.id, { terminalState: 'failed', observedAt: 300, allowTerminalChange: true })
  assert.equal(reconcileOperationCorrelation(root.id)!.terminal.state, 'failed')
  recordOperationOutcome(root.id, { terminalState: 'succeeded', observedAt: 400, allowTerminalChange: true })
  view = reconcileOperationCorrelation(root.id)!
  assert.equal(view.terminal.state, 'succeeded')
  assert.equal(view.terminal.business_success, true)
})

test('a recovery round can move an old failed parent to running and then success without unlocking a completed parent', () => {
  const stamp = new Date().toISOString(), project = `recovery-project-${++counter}`
  db.prepare('INSERT INTO projects (id,name,brief,ratio,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(project, project, '', '16:9', stamp, stamp)
  const parent = beginBusinessOperation({ id: `recover-parent-${project}`, projectId: project, domain: 'source' })!
  recordOperationOutcome(parent.id, { terminalState: 'failed', observedAt: 10 })
  const child = beginOperationRound(parent.id, { domain: 'source', roundKind: 'recovery', projectId: project })!
  recordOperationOutcome(child.id, { terminalState: 'running', observedAt: 20, allowTerminalChange: true, propagate: true })
  assert.equal(reconcileOperationCorrelation(parent.id)!.terminal.state, 'running')
  recordOperationOutcome(child.id, { terminalState: 'succeeded', observedAt: 30, allowTerminalChange: true, propagate: true })
  assert.equal(reconcileOperationCorrelation(parent.id)!.terminal.state, 'succeeded')
  recordOperationOutcome(child.id, { terminalState: 'failed', observedAt: 40, allowTerminalChange: true, propagate: true })
  assert.equal(reconcileOperationCorrelation(parent.id)!.terminal.state, 'failed')
  // A stale running receipt cannot replace a completed parent.
  const stale = beginOperationRound(parent.id, { domain: 'source', roundKind: 'recovery', projectId: project })!
  recordOperationOutcome(stale.id, { terminalState: 'running', observedAt: 10, allowTerminalChange: false, propagate: true })
  assert.equal(reconcileOperationCorrelation(parent.id)!.terminal.state, 'failed')
})


test('a real director SSE route that fails settles the business task instead of staying running or claiming success', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('fixture upstream failure', { status: 500 }))
  const provider = (await app.inject({ method: 'POST', url: '/api/providers', payload: { name: 'sse-fixture', base_url: 'https://sse-fixture.invalid/v1' } })).json()
  const model = (await app.inject({ method: 'POST', url: '/api/models', payload: { provider_id: provider.id, name: 'sse-text', remote_id: 'fixture', modality: 'text',
    protocol: 'chat_completions', settings: { request_path: 'chat/completions', request_template: { messages: [{ role: 'user', content: '{{prompt}}' }] }, text_path: 'choices.0.message.content' } } })).json()
  const project = (await app.inject({ method: 'POST', url: '/api/projects', payload: { name: 'SSE 关联回放' } })).json()
  const taskId = randomUUID(), conversationId = randomUUID()
  const body = { model_id: model.id, mode: 'script', focus_artifact: 'character', messages: [{ role: 'user', text: '讨论主角年龄' }],
    task: { id: taskId, conversation: { id: conversationId, messages: [{ id: 'question', role: 'user', text: '讨论主角年龄' }] },
      execution: { title: '人物讨论', request: '讨论主角年龄', started_at: Date.now(), focus_artifact: 'character', mode: 'script' } } }
  const response = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/script/director/chat/stream`, payload: body })
  assert.equal(response.statusCode, 200, response.body)
  const snapshot = db.prepare('SELECT status,snapshot FROM script_director_tasks WHERE id=?').get(taskId) as { status: string; snapshot: string } | undefined
  assert.ok(snapshot)
  assert.ok(['failed', 'cancelled', 'interrupted'].includes(snapshot!.status), snapshot!.status)
  const view = reconcileOperationCorrelation(`director:${taskId}`)!
  assert.ok(['failed', 'cancelled', 'interrupted'].includes(view.terminal.state), view.terminal.state)
  assert.equal(view.terminal.business_success, false)
})


function sourceRun(fixture: { id: string; analysisId: string }, status: string) {
  const stamp = new Date().toISOString()
  db.prepare(`INSERT OR REPLACE INTO source_revisions (id,project_id,source_ref,extracted_text,content_hash,parser_version,locator,extraction_quality,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`).run(`revision-${fixture.id}`, fixture.id, '{}', '正文', 'a'.repeat(64), 'v1', '{}', '{}', stamp)
  db.prepare(`INSERT OR REPLACE INTO analysis_runs (id,project_id,source_revision_id,config,config_hash,parser_version,prompt_version,schema_version,validator_version,status,trace_context,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,'{}',?,?)`).run(fixture.analysisId, fixture.id, `revision-${fixture.id}`, '{}', 'cfg', 'v1', 'p', 's', 'v', status, stamp, stamp)
}

test('real source recovery 422 stays with the rejected action and never rewrites the parent or borrows old success', async t => {
  t.mock.method(globalThis, 'fetch', async () => assert.fail('validation rejection must not dispatch a provider'))
  const provider = (await app.inject({ method: 'POST', url: '/api/providers', payload: { name: 'reject-fixture', base_url: 'https://reject.invalid' } })).json()
  const model = (await app.inject({ method: 'POST', url: '/api/models', payload: { provider_id: provider.id, name: 'reject-model', remote_id: 'reject', modality: 'text', protocol: 'responses', settings: { request_path: 'responses', request_template: { model: '{{model}}', input: '{{prompt}}' }, text_path: 'output_text' } } })).json()
  // Parent/run already successful: a rejected child must not inherit that success.
  const ready = sourceFixture(model, provider); sourceRun(ready, 'ready')
  const readyParent = beginBusinessOperation({ id: `parent-${ready.id}`, projectId: ready.id, domain: 'source' })!
  linkOperationAlias(readyParent.id, `source:${ready.analysisId}`)
  recordOperationOutcome(readyParent.id, { terminalState: 'succeeded', observedAt: 10 })
  const rejected = await app.inject({ method: 'POST', url: `/api/projects/${ready.id}/script/source/analysis/request-recovery/prepare`,
    headers: { 'x-ai-operation-id': 'rejected-source-child' }, payload: { analysis_id: ready.analysisId, cas_token: 'bad', client_action_id: 'rejected-action', decision: 'reconcile_local' } })
  assert.equal(rejected.statusCode, 422, rejected.body)
  const child = listOperationCorrelations(ready.id).find(item => item.parent_id === readyParent.id)!
  assert.ok(child); assert.equal(child.terminal.state, 'failed'); assert.equal(child.terminal.business_success, false)
  assert.equal(reconcileOperationCorrelation(readyParent.id)!.terminal.state, 'succeeded')
  assert.equal(operationCorrelationMetadataForTrace(readyParent.id)!.terminal_state, 'succeeded')
  db.prepare('UPDATE operation_correlations SET runtime_id=? WHERE id=?').run('previous-runtime', readyParent.id)
  assert.equal(reconcileOperationCorrelation(readyParent.id)!.terminal.state, 'succeeded')
  // Parent still running and the run later becomes ready: only the parent's own facts decide.
  const running = sourceFixture(model, provider); sourceRun(running, 'running')
  const runningParent = beginBusinessOperation({ id: `parent-${running.id}`, projectId: running.id, domain: 'source' })!
  linkOperationAlias(runningParent.id, `source:${running.analysisId}`)
  recordOperationOutcome(runningParent.id, { terminalState: 'running', termination: 'unknown' })
  const rejectedWhileRunning = await app.inject({ method: 'POST', url: `/api/projects/${running.id}/script/source/analysis/request-recovery/prepare`,
    headers: { 'x-ai-operation-id': 'rejected-running-child' }, payload: { analysis_id: running.analysisId, cas_token: 'bad', client_action_id: 'rejected-running-action', decision: 'reconcile_local' } })
  assert.equal(rejectedWhileRunning.statusCode, 422)
  assert.equal(reconcileOperationCorrelation(runningParent.id)!.terminal.state, 'running')
  db.prepare("UPDATE analysis_runs SET status='ready' WHERE id=?").run(running.analysisId)
  assert.equal(reconcileOperationCorrelation(runningParent.id)!.terminal.state, 'succeeded')
  assert.equal(reconcileOperationCorrelation(runningParent.id)!.terminal.business_success, true)
  assert.equal(operationCorrelationMetadataForTrace(runningParent.id)!.terminal_state, 'succeeded')
})
