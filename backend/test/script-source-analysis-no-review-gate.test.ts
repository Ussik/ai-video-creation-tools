import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import Fastify from 'fastify'
import multipart from '@fastify/multipart'
import { TextProviderError } from '../src/infrastructure/providers/text-errors.js'
import { sourceAnalysisFixture } from './fixtures/script-source-analysis.js'

const directory = await mkdtemp(join(tmpdir(), 'source-no-review-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
const { db, initDb, newId, now, run } = await import('../src/infrastructure/database/db.js')
const { notifyTextRequest } = await import('../src/infrastructure/providers/text-request-plan.js')
const { recordSourceModelAdmission } = await import('../src/modules/script/source-model-admission.js')
const { analyzeSourceSnapshot, createScriptSourceAnalyzer, scriptSourceAnalysis } = await import('../src/modules/script/script-source-analysis.js')
const { registerScriptSourceRoutes, scriptSourceDocument, scriptSourceIndex, readScriptSource } = await import('../src/modules/script/script-source-documents.js')
initDb()
after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })
function project() {
  const id = newId(), updated_at = now(), content = '背景设定：夜巡只能在午夜行动。\n第1集：林舟持灯返乡。\n第2集：林舟找到伙伴，归还钥匙。'
  run('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)', id, '保留原稿分析', updated_at, updated_at)
  run('INSERT INTO script_source_documents (project_id,filename,content,updated_at) VALUES (?,?,?,?)', id, '原稿.md', content, updated_at)
  return scriptSourceDocument(id, false)!
}
async function terminal(id: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const state = scriptSourceAnalysis(id)
    if (state?.status === 'ready' || state?.status === 'failed' || state?.status === 'paused') return state
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('analysis did not finish')
}
const forbidden = /【原稿分析核对资料】|【原稿分析定点修补资料】/

for (const failure of ['missing name', 'duplicate alias'] as const) test(`character retry replaces a saved answer with ${failure}`, async () => {
  const source = project(), app = Fastify()
  const requests: string[] = [], characterPrompts: string[] = []
  let omit = true
  registerScriptSourceRoutes(app, {
    analysisConfiguration: model => ({ model }),
    generateText: async (_project, _model, prompt, contract) => {
      requests.push(contract!.name)
      const reply = JSON.parse(sourceAnalysisFixture(prompt)!)
      if (contract?.name === 'script_source_map') {
        const marker = '【原文片段】\n'
        const input = JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length))
        const unit = input.passages.flatMap((p: { units: { id: number; text: string }[] }) => p.units)
          .find((u: { text: string }) => u.text.includes('林舟'))
        reply.sections[0].characters = [{ name: '林舟', description: '持灯返乡', evidence: { unit_id: unit.id } }]
      }
      if (contract?.name === 'script_source_story_characters') {
        characterPrompts.push(prompt)
        if (omit && failure === 'missing name') return JSON.stringify({ characters: [] })
        if (omit) reply.characters[0].aliases = ['林舟']
      }
      return JSON.stringify(reply)
    },
  })
  const path = `/api/projects/${source.project_id}/script/source/analysis`
  try {
    const started = await app.inject({ method: 'POST', url: path, payload: { model_id: 'model-a', source_updated_at: source.updated_at } })
    assert.equal(started.statusCode, 200, started.body)
    const failed = await terminal(source.project_id)
    assert.equal(failed.story_work?.tasks.find(t => t.key === 'characters:0')?.failure?.code,
      failure === 'missing name' ? 'source_character_coverage_missing' : 'model_business_validation', failed.error || '')
    assert.equal(failed.automatic_retry_attempt, 5)
    assert.equal(characterPrompts.length, 6)
    assert.equal(new Set(characterPrompts).size, 6)
    assert.match(characterPrompts[1]!, failure === 'missing name' ? /遗漏了目录已有证据的姓名或别名：林舟/ : /姓名和别名必须非空且不重复/)
    for (const name of ['script_source_map', 'script_source_story_overview']) {
      assert.equal(requests.filter(request => request === name).length, 1)
    }
    omit = false
    const retry = await app.inject({ method: 'POST', url: path + '/retry',
      payload: { analysis_id: failed.id, source_updated_at: source.updated_at } })
    assert.equal(retry.statusCode, 200, retry.body)
    const ready = await terminal(source.project_id)
    assert.equal(ready.status, 'ready', ready.error || '')
    assert.equal(characterPrompts.length, 7)
    assert.equal(new Set(characterPrompts).size, 7)
    assert.deepEqual(ready.sections, failed.sections)
    for (const name of ['script_source_map', 'script_source_story_overview']) {
      assert.equal(requests.filter(request => request === name).length, 1)
    }
  } finally { await app.close() }
})

test('an unknown overview dispatch pauses and is not sent again', async () => {
  const source = project(), app = Fastify()
  let overviewCalls = 0
  registerScriptSourceRoutes(app, {
    analysisConfiguration: model => ({ model }),
    generateText: async (_project, _model, prompt, contract) => {
      if (contract?.name === 'script_source_story_overview' && ++overviewCalls === 1) {
        const request_id = newId()
        notifyTextRequest('dispatch', { request_id, delivery: 'unknown' })
        const error = new TextProviderError('Upstream request failed', true, 'api_error')
        error.delivery = 'unknown'
        throw error
      }
      return sourceAnalysisFixture(prompt)!
    },
  })
  const url = `/api/projects/${source.project_id}/script/source/analysis`
  try {
    const started = await app.inject({ method: 'POST', url, payload: { model_id: 'model-a', source_updated_at: source.updated_at } })
    assert.equal(started.statusCode, 200, started.body)
    const stopped = await terminal(source.project_id)
    assert.equal(stopped.status, 'paused', stopped.error || '')
    const unknownAttempt = db.prepare(`SELECT m.status FROM model_attempts m JOIN analysis_tasks t ON t.id=m.task_id
      WHERE t.run_id=? AND t.task_key='overview' AND m.status='unknown'`).get(stopped.id) as { status: string } | undefined
    assert.equal(unknownAttempt?.status, 'unknown')
    assert.equal(overviewCalls, 1)
    const again = await app.inject({ method: 'POST', url, payload: { model_id: 'model-a', source_updated_at: source.updated_at } })
    assert.equal(again.statusCode, 409)
    assert.equal(again.json().code, 'source_request_unknown')
    assert.equal(overviewCalls, 1)
  } finally { await app.close() }
})

test('one retry clears proven unsent siblings and replaces a malformed event batch', async () => {
  const source = project(), app = Fastify()
  let fail = true, directoryCalls = 0, storyCalls = 0
  registerScriptSourceRoutes(app, {
    analysisConfiguration: model => ({ model }),
    generateText: async (_project, _model, prompt, contract) => {
      if (contract?.name === 'script_source_map') directoryCalls++
      if (contract?.name === 'script_source_story_overview') {
        storyCalls++
        if (fail) return JSON.stringify({ verdicts: 'invalid list' })
      }
      return sourceAnalysisFixture(prompt)!
    },
  })
  const path = `/api/projects/${source.project_id}/script/source/analysis`
  try {
    const initial = await app.inject({ method: 'POST', url: path, payload: { model_id: 'model-a', source_updated_at: source.updated_at } })
    assert.equal(initial.statusCode, 200, initial.body)
    const stopped = await terminal(source.project_id)
    assert.equal(stopped.status, 'failed')
    assert.equal(stopped.automatic_retry_attempt, 5)
    assert.equal(stopped.retry_series_id, initial.json().id)
    assert.equal(storyCalls, 6)
    assert.equal(directoryCalls, 1)
    for (const suffix of ['first', 'second']) {
      const intent_id = newId(), input_hash = 'a'.repeat(64)
      stopped.story_work!.tasks.unshift({ key: 'fact_verify:interrupted-' + suffix,
        output_candidate: { context_hash: 'fixture-' + suffix, checkpoint: { input_hash, initial_started: { input_hash, intent_id } } } })
      recordSourceModelAdmission(source.project_id, stopped.id, 'fixture-scope', 'fixture-' + suffix,
        { intent_id, input_hash, initial_input_hash: input_hash, phase: 'initial' }, 'denied', 'source_dispatch_journal')
    }
    run('UPDATE script_source_analyses SET snapshot=? WHERE id=?', JSON.stringify(stopped), stopped.id)
    fail = false
    const retried = await app.inject({ method: 'POST', url: path + '/retry',
      payload: { analysis_id: stopped.id, source_updated_at: source.updated_at } })
    assert.equal(retried.statusCode, 200, retried.body)
    const audit = db.prepare('SELECT facts FROM source_request_local_recoveries WHERE analysis_id=?').get(stopped.id) as { facts: string }
    assert.deepEqual(JSON.parse(audit.facts).cleared.map((evidence: { request_key: string }) => evidence.request_key),
      ['fixture-second', 'fixture-first'])
    const ready = await terminal(source.project_id)
    assert.equal(ready.status, 'ready', ready.error || '')
    assert.equal(ready.automatic_retry_attempt, 0)
    assert.equal(ready.id, retried.json().id, 'the explicit retry run must finish without an automatic continuation')
    assert.equal(directoryCalls, 1)
    assert.equal(storyCalls, 7)
    assert.deepEqual(ready.sections, stopped.sections)
  } finally { await app.close() }
})

test('an unconfirmed model response stops automatic checkpoint retries', async () => {
  const source = project(), app = Fastify()
  let calls = 0
  registerScriptSourceRoutes(app, {
    analysisConfiguration: model => ({ model }),
    generateText: async (_project, _model, _prompt) => {
      calls++
      const error = new TextProviderError('连接中断', true, 'stream_read_error')
      error.delivery = 'output_started'
      throw error
    },
  })
  try {
    const initial = await app.inject({ method: 'POST', url: `/api/projects/${source.project_id}/script/source/analysis`,
      payload: { model_id: 'model-a', source_updated_at: source.updated_at } })
    assert.equal(initial.statusCode, 200, initial.body)
    const stopped = await terminal(source.project_id)
    assert.equal(stopped.status, 'failed')
    assert.equal(stopped.id, initial.json().id)
    assert.equal(calls, 1)
  } finally { await app.close() }
})

test('an unconfirmed overview response stays paused without another dispatch', async () => {
  const source = project(), app = Fastify()
  let overviewCalls = 0
  registerScriptSourceRoutes(app, {
    analysisConfiguration: model => ({ model }),
    generateText: async (_project, _model, prompt, contract) => {
      if (contract?.name === 'script_source_story_overview') {
        overviewCalls++
        const request_id = newId()
        notifyTextRequest('dispatch', { request_id, delivery: 'unknown' })
        const error = new TextProviderError('概览响应结果未知', true, 'stream_read_error')
        error.delivery = 'unknown'
        throw error
      }
      return sourceAnalysisFixture(prompt)!
    },
  })
  const url = `/api/projects/${source.project_id}/script/source/analysis`
  try {
    const started = await app.inject({ method: 'POST', url, payload: { model_id: 'model-a', source_updated_at: source.updated_at } })
    assert.equal(started.statusCode, 200, started.body)
    const stopped = await terminal(source.project_id)
    assert.equal(stopped.status, 'paused', stopped.error || '')
    assert.equal((db.prepare(`SELECT m.status FROM model_attempts m JOIN analysis_tasks t ON t.id=m.task_id
      WHERE t.run_id=? AND t.task_key='overview' AND m.status='unknown'`).get(stopped.id) as { status: string } | undefined)?.status, 'unknown')
    assert.equal(stopped.id, started.json().id)
    assert.equal(overviewCalls, 1)
    const status = (await app.inject({ method: 'GET', url })).json()
    assert.equal(status.status, 'paused')
    assert.notEqual(status.story_progress?.can_retry, true)
    const checked = await app.inject({ method: 'POST', url, payload: { model_id: 'model-b', source_updated_at: source.updated_at } })
    assert.equal(checked.statusCode, 409)
    assert.equal(overviewCalls, 1)
  } finally { await app.close() }
})

test('retry corrects a saved invalid expansion and preserves completed batches', async () => {
  const source = project()
  const content = Array.from({ length: 50 }, (_, index) => `第${index + 1}集\n${'林舟回家。'.repeat(275)}\n`).join('')
  run('UPDATE script_source_documents SET content=? WHERE project_id=?', content, source.project_id)
  let retry = false
  let retained = -1, replacement = -1, invalid = -1
  const retryCalls: string[] = []
  const analyzer = createScriptSourceAnalyzer(async (_project, _model, prompt, contract) => {
    const marker = '【全剧整合资料】\n'
    const input = prompt.includes(marker) ? JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)) : undefined
    if (retry) retryCalls.push(input?.part.key || contract!.name)
    if (input?.part.key !== 'threads:0') return sourceAnalysisFixture(prompt)!
    if (!retry) {
      const choices = input.unread_sections.map((item: { section_id: number }) => item.section_id)
      assert.ok(choices.length >= 2)
      retained = choices[0]; replacement = choices.at(-1)
      invalid = input.evidence_input.position_index.length + 8
      return JSON.stringify({ result: { needs_section_ids: [retained, invalid], reason: '核对远处回收' } })
    }
    if (input.previous_evidence_selection) {
      assert.deepEqual(input.previous_evidence_selection.ids, [retained])
      assert.deepEqual(input.previous_evidence_selection.invalid_ids, [invalid])
      assert.match(JSON.stringify(contract!.schema), /"enum":\[/)
      assert.ok(!JSON.stringify(contract!.schema).includes(`,${invalid},`))
      return JSON.stringify({ needs_section_ids: [replacement], reason: '按真实目录补读' })
    }
    assert.ok(input.evidence_input.selected_section_ids.includes(retained))
    assert.ok(input.evidence_input.selected_section_ids.includes(replacement))
    return JSON.stringify({ threads: [{ setup: '林舟离开。', payoff: '林舟回家。', primary_section_id: 0, section_ids: [0, replacement] }] })
  }, undefined, { configuration: model => ({ model }) })
  const options = { explicitDispatch: true, sourceUpdatedAt: source.updated_at }
  try {
    analyzer.start(source.project_id, 'model-a', options)
    const failed = await terminal(source.project_id)
    assert.equal(failed.status, 'failed')
    const task = failed.story_work!.tasks.find(item => item.key === 'threads:0')!
    assert.equal(task.failure?.code, 'source_evidence_selection_invalid')
    task.failure = { code: 'model_business_validation', message: '扩读范围无效或一次扩读已用尽；保留请求，不猜测缺失事实' }
    run('UPDATE script_source_analyses SET snapshot=? WHERE project_id=?', JSON.stringify(failed), source.project_id)
    assert.deepEqual(scriptSourceDocument(source.project_id)!.analysis!.story_progress!.retryable_keys, ['threads:0'])
    retry = true
    analyzer.start(source.project_id, 'model-a', { ...options, resetExtractionRecovery: true, retryAnalysisId: failed.id })
    const ready = await terminal(source.project_id)
    assert.equal(ready.status, 'ready', ready.error || '')
    assert.deepEqual(retryCalls, ['threads:0', 'threads:0'])
    assert.deepEqual(ready.sections, failed.sections)
    assert.ok(ready.story?.threads.some(item => item.section_ids.includes(replacement)))
  } finally { await analyzer.close() }
})

test('explicit source retry resumes a settled format failure without resending saved batches', async () => {
  const source = project()
  const content = Array.from({ length: 33 }, (_, index) => `第${index + 1}集\n${'林舟回家。'.repeat(220)}\n`).join('')
  run('UPDATE script_source_documents SET content=? WHERE project_id=?', content, source.project_id)
  const requests: Array<{ name: string; taskKey?: string }> = []
  let rejectThreads = true
  const analyzer = createScriptSourceAnalyzer(async (_project, _model, prompt, contract) => {
    const marker = '【全剧整合资料】\n'
    const taskKey = prompt.includes(marker) ? JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)).part?.key : undefined
    requests.push({ name: contract!.name, taskKey })
    if (rejectThreads && contract!.name.startsWith('script_source_story_threads')) return '未按要求输出'
    return sourceAnalysisFixture(prompt)!
  }, undefined, { configuration: model => ({ model }) })
  const options = { explicitDispatch: true, sourceUpdatedAt: source.updated_at }
  try {
    analyzer.start(source.project_id, 'model-a', options)
    const failed = await terminal(source.project_id)
    assert.equal(failed.status, 'failed')
    const publicFailure = scriptSourceDocument(source.project_id)!.analysis!
    assert.equal(publicFailure.completion, 'partial')
    const progress = publicFailure.story_progress!
    assert.ok(progress.completed > 0, failed.error || '')
    assert.equal(progress.can_retry, true, failed.error || '')
    assert.ok(progress.retryable_keys?.some(key => key.startsWith('threads:')))
    assert.throws(() => analyzer.start(source.project_id, 'model-a', {
      ...options, resetExtractionRecovery: true, retryAnalysisId: 'stale-analysis',
    }), /分析状态已变化/)
    rejectThreads = false
    requests.length = 0
    analyzer.start(source.project_id, 'model-a', { ...options, resetExtractionRecovery: true, retryAnalysisId: failed.id })
    const ready = await terminal(source.project_id)
    assert.equal(ready.status, 'ready', ready.error || '')
    assert.ok(requests.some(request => request.name === 'script_source_story_threads'))
    assert.equal(requests.some(request => request.name === 'script_source_story_fact_verify'), false)
    const completed = new Set(failed.story_work!.tasks.filter(task => task.result !== undefined).map(task => task.key))
    assert.ok(requests.every(request => !request.name.startsWith('script_source_map') &&
      (request.taskKey === undefined || !completed.has(request.taskKey))), JSON.stringify(requests))
    assert.deepEqual(ready.sections, failed.sections)
  } finally { await analyzer.close() }
})

test('unchanged source reuses its complete analysis across model switches and private consumers without quality approval', async () => {
  const source = project(), prompts: string[] = []
  const analyzer = createScriptSourceAnalyzer(async (_project, _model, prompt) => {
    prompts.push(prompt); assert.doesNotMatch(prompt, forbidden)
    return sourceAnalysisFixture(prompt)!
  }, undefined, { configuration: model => ({ model }) })
  try {
    analyzer.start(source.project_id, 'model-a')
    const ready = await terminal(source.project_id)
    assert.equal(ready.status, 'ready', ready.error || '')
    assert.equal(ready.quality, undefined, 'ready never fabricates a passed review')
    assert.equal(prompts.filter(prompt => prompt.includes('【原文片段】')).length, ready.total_chunks)
    assert.equal(prompts.some(prompt => prompt.includes('逐条核对事件陈述')), false)
    assert.equal(ready.story_fact_policy, undefined)
    assert.ok(prompts.some(prompt => prompt.includes('【全剧整合资料】')))
    const calls = prompts.length
    assert.equal(analyzer.start(source.project_id, 'model-b').id, ready.id)
    const reused = await analyzeSourceSnapshot(source, 'model-b', async () => { throw new Error('must reuse the published analysis') },
      new AbortController().signal, { model: 'model-b' })
    assert.deepEqual(reused.story, ready.story); assert.deepEqual(reused.sections, ready.sections)
    assert.equal(prompts.length, calls)
    const index = scriptSourceIndex(source.project_id)!
    assert.equal(index.analysis_status, 'ready'); assert.deepEqual(index.story, ready.story)
    assert.deepEqual(index.story_map?.map(section => [section.offset, section.length]), ready.sections.map(section => [section.offset, section.length]))
    assert.equal(readScriptSource(source.project_id, 0, source.content.length, { source_version: index.source_version }).content, source.content)
  } finally { await analyzer.close() }
})

test('historical quality failure resumes locally with the exact saved story, evidence and diagnostic retained', async () => {
  const source = project()
  const state = await analyzeSourceSnapshot(source, 'model-a', async prompt => sourceAnalysisFixture(prompt)!, new AbortController().signal)
  const quality = { input_hash: 'historical', status: 'issues' as const, findings: [{ kind: 'omission' as const, explanation: '历史提示', unit_ids: [0] }] }
  run('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)', source.project_id,
    state.id, state.source_version, 'failed', JSON.stringify({ ...state, status: 'failed', phase: 'synthesis', error: '旧质量审核未通过', quality }), now())
  const analyzer = createScriptSourceAnalyzer(async () => { throw new Error('complete historical analysis must not dispatch again') })
  try {
    analyzer.start(source.project_id, 'model-b')
    const ready = await terminal(source.project_id)
    assert.equal(ready.status, 'ready', ready.error || '')
    assert.deepEqual(ready.story, state.story); assert.deepEqual(ready.sections, state.sections)
    assert.deepEqual(ready.quality, quality, 'optional historical findings remain diagnostic data')
    assert.equal(scriptSourceDocument(source.project_id)!.analysis!.status, 'ready')
  } finally { await analyzer.close() }
})

test('a changed manuscript or damaged source evidence never reuses a complete cached result', async () => {
  const source = project()
  const ready = await analyzeSourceSnapshot(source, 'model', async prompt => sourceAnalysisFixture(prompt)!, new AbortController().signal)
  const damaged = structuredClone(ready)
  damaged.sections[0]!.events[0]!.evidence.quote = '并非原文'
  run('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)', source.project_id,
    ready.id, ready.source_version, 'ready', JSON.stringify(damaged), now())
  assert.equal(scriptSourceAnalysis(source.project_id), null, 'a published result must still pass local evidence validation')
  const changed = { ...source, content: source.content + '\n结局：伙伴离开。' }
  let calls = 0
  const result = await analyzeSourceSnapshot(changed, 'model', async prompt => { calls++; return sourceAnalysisFixture(prompt)! }, new AbortController().signal)
  assert.ok(calls > 0); assert.notEqual(result.source_version, ready.source_version)
  assert.equal(result.sections.reduce((sum, section) => sum + section.length, 0), changed.content.length)
})

test('uploading the identical effective manuscript preserves the analysis, original index and generated documents', async () => {
  const source = project(), app = Fastify()
  await app.register(multipart)
  registerScriptSourceRoutes(app, { generateText: async () => { throw new Error('same upload must not invoke a model') } })
  const ready = await analyzeSourceSnapshot(source, 'model', async prompt => sourceAnalysisFixture(prompt)!, new AbortController().signal)
  run('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)', source.project_id,
    ready.id, ready.source_version, 'ready', JSON.stringify(ready), now())
  try {
    const boundary = 'identical-source'
    const result = await app.inject({ method: 'POST', url: `/api/projects/${source.project_id}/script/source?model_id=model-b`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="原稿.md"\r\nContent-Type: text/plain\r\n\r\n${source.content}\r\n--${boundary}--\r\n`) })
    assert.equal(result.statusCode, 200, result.body)
    assert.equal(result.json().updated_at, source.updated_at, 'identical content preserves the source boundary and existing drafts')
    assert.equal(result.json().analysis.id, ready.id)
    assert.equal(result.json().analysis.status, 'ready')
    assert.equal(scriptSourceDocument(source.project_id, false)!.content, source.content)
  } finally { await app.close() }
})

test('identical upload during synthesis keeps the active request and checkpoint instead of cancelling or rereading', async () => {
  const source = project(), app = Fastify()
  await app.register(multipart)
  let entered!: () => void, release!: () => void, mapCalls = 0, calls = 0, synthesisSignal: AbortSignal | undefined
  const started = new Promise<void>(resolve => { entered = resolve })
  const waiting = new Promise<void>(resolve => { release = resolve })
  const analyzer = registerScriptSourceRoutes(app, { generateText: async (_project, _model, prompt, _contract, signal) => {
    calls++
    if (prompt.includes('【原文片段】')) mapCalls++
    if (prompt.includes('【全剧整合资料】')) { synthesisSignal = signal; entered(); await waiting }
    return sourceAnalysisFixture(prompt)!
  } })
  await app.ready()
  try {
    const execution = analyzer.start(source.project_id, 'model')
    await started
    const callsBeforeUpload = calls
    const before = scriptSourceAnalysis(source.project_id)!
    const boundary = 'identical-active'
    const response = await app.inject({ method: 'POST', url: `/api/projects/${source.project_id}/script/source?model_id=model`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="原稿.md"\r\nContent-Type: text/plain\r\n\r\n${source.content}\r\n--${boundary}--\r\n`) })
    assert.equal(response.statusCode, 200, response.body)
    assert.equal(synthesisSignal!.aborted, false, 'unchanged manuscript must not abort an already accepted request')
    assert.equal(response.json().analysis.id, execution.id)
    assert.deepEqual(response.json().analysis.sections, before.sections)
    assert.equal(calls, callsBeforeUpload, 'upload itself does not dispatch requests')
    release()
    const ready = await terminal(source.project_id)
    assert.equal(ready.status, 'ready', ready.error || ''); assert.equal(ready.id, execution.id)
    assert.equal(mapCalls, 1)
  } finally { release(); await app.close() }
})

test('a rejected directory page with no body stays continuable and is not reconciled', async () => {
  const source = project(), app = Fastify()
  let calls = 0
  const analyzer = registerScriptSourceRoutes(app, { generateText: async (_project, _model, prompt, contract) => {
    if (contract?.name !== 'script_source_map' && contract?.name !== 'script_source_map_page') return sourceAnalysisFixture(prompt)!
    calls++
    notifyTextRequest('dispatch', { request_id: `reject-${calls}`, delivery: 'unknown' })
    notifyTextRequest('metrics', { request_id: `reject-${calls}`, delivery: 'rejected', http_status: 404, output_started: false, response_chars: 0, output_tokens: 0 })
    const error = new TextProviderError('模型接口返回 404', false, 'upstream_error', 404)
    error.delivery = 'rejected'
    throw error
  } })
  await app.ready()
  try {
    const execution = analyzer.start(source.project_id, 'model')
    const failed = await terminal(source.project_id)
    assert.equal(failed.status, 'failed', failed.error || '')
    assert.equal(failed.id, execution.id)
    assert.equal(calls, 1)
    const document = scriptSourceDocument(source.project_id)!
    assert.equal(document.analysis?.resume.action, 'continue')
    assert.notEqual(document.analysis?.completion, 'request_unconfirmed')
    assert.equal((db.prepare(`SELECT count(*) AS n FROM model_attempts m JOIN analysis_tasks t ON t.id=m.task_id
      JOIN analysis_runs r ON r.id=t.run_id WHERE r.project_id=? AND m.status='unknown'`).get(source.project_id) as { n: number }).n, 0)
    const retry = await app.inject({ method: 'POST', url: `/api/projects/${source.project_id}/script/source/analysis/retry`,
      payload: { analysis_id: failed.id, source_updated_at: source.updated_at } })
    assert.equal(retry.statusCode, 200, retry.body)
    const continued = await terminal(source.project_id)
    assert.notEqual(continued.status, 'paused')
    assert.equal(scriptSourceDocument(source.project_id)?.analysis?.resume.action, 'continue')
  } finally { await app.close() }
})

test('a directory page that disconnects before any text retries only that page twice', async () => {
  const source = project(), app = Fastify()
  let calls = 0
  const analyzer = registerScriptSourceRoutes(app, { generateText: async (_project, _model, prompt, contract) => {
    if (contract?.name !== 'script_source_map' && contract?.name !== 'script_source_map_page') return sourceAnalysisFixture(prompt)!
    calls++
    notifyTextRequest('dispatch', { request_id: `drop-${calls}`, delivery: 'unknown' })
    notifyTextRequest('metrics', { request_id: `drop-${calls}`, delivery: 'accepted', http_status: 200, output_started: false, response_chars: 0, output_tokens: 0 })
    const error = new TextProviderError('模型连接已断开', true, 'stream_disconnected', 200)
    error.delivery = 'accepted'
    throw error
  } })
  await app.ready()
  try {
    analyzer.start(source.project_id, 'model')
    const failed = await terminal(source.project_id)
    assert.equal(failed.status, 'failed', failed.error || '')
    assert.equal(calls, 2)
    const document = scriptSourceDocument(source.project_id)!
    assert.equal(document.analysis?.resume.action, 'continue')
    assert.notEqual(document.analysis?.completion, 'request_unconfirmed')
    const attempts = db.prepare(`SELECT m.status FROM model_attempts m JOIN analysis_tasks t ON t.id=m.task_id
      JOIN analysis_runs r ON r.id=t.run_id WHERE r.project_id=? AND t.task_key LIKE 'directory:%' AND m.status='failed'`).all(source.project_id) as Array<{ status: string }>
    assert.equal(attempts.length, 2)
    assert.equal((db.prepare(`SELECT count(*) AS n FROM model_attempts m JOIN analysis_tasks t ON t.id=m.task_id
      JOIN analysis_runs r ON r.id=t.run_id WHERE r.project_id=? AND t.task_key LIKE 'directory:%' AND m.status='unknown'`).get(source.project_id) as { n: number }).n, 0)
    const again = await app.inject({ method: 'POST', url: `/api/projects/${source.project_id}/script/source/analysis/retry`,
      payload: { analysis_id: failed.id, source_updated_at: source.updated_at } })
    assert.equal(again.statusCode, 200, again.body)
    await terminal(source.project_id)
  } finally { await app.close() }
})

test('directory output that already started still stops for reconciliation', async () => {
  const source = project(), app = Fastify()
  let calls = 0
  const analyzer = registerScriptSourceRoutes(app, { generateText: async (_project, _model, prompt, contract) => {
    if (contract?.name !== 'script_source_map' && contract?.name !== 'script_source_map_page') return sourceAnalysisFixture(prompt)!
    calls++
    notifyTextRequest('dispatch', { request_id: `started-${calls}`, delivery: 'unknown' })
    notifyTextRequest('metrics', { request_id: `started-${calls}`, delivery: 'output_started', http_status: 200, output_started: true, response_chars: 12, output_tokens: 4 })
    const error = new TextProviderError('模型连接已断开', true, 'stream_disconnected', 200)
    error.delivery = 'output_started'
    error.outputStarted = true
    error.partialText = '已写出的正文'
    throw error
  } })
  await app.ready()
  try {
    analyzer.start(source.project_id, 'model')
    const failed = await terminal(source.project_id)
    assert.equal(calls, 1)
    assert.ok(failed.status === 'paused' || failed.status === 'failed', failed.error || failed.status)
    assert.equal(scriptSourceDocument(source.project_id)?.analysis?.resume.action, 'reconcile_request')
  } finally { await app.close() }
})
