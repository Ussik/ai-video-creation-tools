import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { sourceAnalysisFixture } from './fixtures/script-source-analysis.js'

// Real app, real SQLite, real source pipeline; only the text provider is a
// synthetic fixture. Nothing leaves this process.
const directory = await mkdtemp(join(tmpdir(), 'operation-source-attempts-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
process.env.LANGFUSE_TRACING = 'false'
const { buildApp } = await import('../src/app.js')
const { db } = await import('../src/infrastructure/database/db.js')
const { operationCorrelationMetadataForTrace, reconcileOperationCorrelation } = await import('../src/modules/observability/operation-correlation.js')
const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })

async function post(url: string, payload: object) {
  const response = await app.inject({ method: 'POST', url, payload })
  assert.equal(response.statusCode, 200, response.body)
  return response.json()
}
async function read(id: string) { return (await app.inject({ method: 'GET', url: `/api/projects/${id}/script/source` })).json() }
async function ready(id: string) {
  for (let index = 0; index < 400; index++) {
    const snapshot = await read(id)
    if (snapshot.analysis?.status === 'ready') return snapshot
    if (snapshot.analysis?.status === 'failed') assert.fail(JSON.stringify(snapshot.analysis))
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  assert.fail('analysis did not finish')
}

test('a real analysis run reconciles every provider dispatch across both ledgers', async t => {
  const project = await post('/api/projects', { name: '真实逐尝试分析' })
  const provider = await post('/api/providers', { name: '合成分析供应商', base_url: 'https://attempt-merge.invalid/v1' })
  const model = await post('/api/models', { provider_id: provider.id, name: '合成分析模型', remote_id: 'fixture', modality: 'text',
    protocol: 'chat_completions', settings: { request_path: 'chat/completions',
      request_template: { model: '{{model}}', messages: [{ role: 'user', content: '{{prompt}}' }] }, text_path: 'choices.0.message.content' } })
  let providerCalls = 0
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    assert.match(String(url), /^https:\/\/attempt-merge\.invalid\//)
    providerCalls++
    const prompt = JSON.parse(String(init?.body)).messages[0].content as string
    const raw = sourceAnalysisFixture(prompt)
    assert.ok(raw, 'only source-map, normalization and story requests are allowed')
    return Response.json({ choices: [{ message: { content: raw }, finish_reason: 'stop' }] })
  })
  const content = '# 第1集 回家\n林舟回到故乡。铜钥匙只能开锁。\n主角最后回家。'
  const boundary = 'attempt-merge-source'
  const uploaded = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/script/source?model_id=${model.id}`,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="story.md"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--${boundary}--\r\n`) })
  assert.equal(uploaded.statusCode, 200, uploaded.body)
  const completed = await ready(project.id)
  const analysisId = completed.analysis.id as string
  assert.ok(providerCalls > 1)

  const correlationId = `source:${analysisId}`
  const correlated = db.prepare('SELECT count(*) AS n FROM operation_correlation_attempts WHERE correlation_id=?')
    .get(correlationId) as { n: number }
  const ledger = db.prepare(`SELECT count(*) AS n FROM model_attempts m JOIN analysis_tasks t ON t.id=m.task_id JOIN analysis_runs r ON r.id=t.run_id
    WHERE r.id=?`).get(analysisId) as { n: number }
  // Every provider dispatch is correlated; the unified-source normalization is
  // not an analysis task, so the analysis ledger is one short of the provider.
  assert.equal(correlated.n, providerCalls)
  assert.equal(ledger.n, providerCalls - 1)

  const view = reconcileOperationCorrelation(correlationId)!
  assert.equal(view.model.attempt_count, providerCalls)
  assert.equal(view.model.dispatch_count, providerCalls)
  assert.equal(view.model.settlement_count, providerCalls)
  assert.equal(view.model.model_success_count, providerCalls)
  const exported = operationCorrelationMetadataForTrace(correlationId)!
  assert.equal(exported.model_dispatch_count, providerCalls)
  assert.equal(exported.model_settlement_count, providerCalls)
  assert.equal(exported.model_success_count, providerCalls)
  // The root metadata and the per-operation view are the same reconciliation.
  assert.equal(exported.model_dispatch_count, view.model.dispatch_count)
})
