import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import type { LangfuseTracer, LangfuseBatch } from '../src/infrastructure/observability/langfuse-tracing.js'
const dataDir = await mkdtemp(join(tmpdir(),'model-observation-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { initDb, db } = await import('../src/infrastructure/database/db.js')
const { registerModelRequestObservation, createModelRequestObservation, observeModelTask, safeModelMetrics, activeModelRequestUsesModel, stopObservedModelTask } = await import('../src/modules/generation/model-request-observation.js')
const { currentModelRequestContext, reportModelUnitProgress } = await import('../src/modules/generation/model-task-policy.js')
const { beginTextRequest } = await import('../src/infrastructure/providers/text-request-usage.js')
const { observeProviderFetch } = await import('../src/infrastructure/providers/text-request-plan.js')
initDb()
db.prepare('INSERT INTO projects(id,name,brief,ratio,created_at,updated_at) VALUES(?,?,?,?,?,?)').run('p','test','','16:9','now','now')
const app=Fastify()
registerModelRequestObservation(app)
app.post('/api/projects/:id/read',async()=>{
 const context=currentModelRequestContext()!
 const reservation=beginTextRequest({request_bytes:100,estimated_input_tokens:50,reserved_output_tokens:1000})
 reportModelUnitProgress({ phase_id: 'shots', label: '逐场分镜', completed_units: 2, total_units: 5 })
 reportModelUnitProgress({ phase_id: 'review', label: '审读分页', completed_units: 3, total_units: null })
 context.onDispatch?.({request_id:'r1',request_bytes:100,endpoint:'https://example.com/api?key=secret',prompt:'secret'})
 reservation.complete({input_tokens:40})
 context.onMetrics?.({request_id:'r1',request_bytes:100,input_tokens:40,delivery:'unknown'})
 return {id:context.taskId}
})
let runningId='', started!:()=>void
app.post('/api/projects/:id/script/canvas/prepare', async () => {
 const context = currentModelRequestContext()!
 context.onDispatch?.({ request_id: 'first-reference-attempt' })
 context.onMetrics?.({ request_id: 'first-reference-attempt', http_status: 200, delivery: 'completed' })
 return { status: 'partial', failed_units: [{ unit_key: 'shot-2' }] }
})
const dispatched=new Promise<void>(resolve=>{started=resolve})
app.post('/api/projects/:id/slow',async()=>{
 const context=currentModelRequestContext()!; runningId=context.taskId!
 beginTextRequest({request_bytes:10,estimated_input_tokens:2,reserved_output_tokens:100})
 context.onDispatch?.({request_id:'slow1',model_id:'aux-model',request_bytes:10}); started()
 await new Promise<void>((_resolve,reject)=>context.signal!.addEventListener('abort',()=>reject(context.signal!.reason),{once:true}))
 throw new Error('unreachable')
})
test('request hooks keep one scope across handler and persist unknown usage, excluding secrets',async()=>{
 const response=await app.inject({method:'POST',url:'/api/projects/p/read',payload:{}})
 assert.equal(response.statusCode,200)
 const rows=(await app.inject('/api/projects/p/model-requests')).json()
 const row=rows.find((item:{id:string})=>item.id===response.json().id)
 assert.equal(row.state,'succeeded'); assert.equal(row.usage.requests,1); assert.equal(row.usage.input_tokens,40)
 assert.equal(row.route,'/api/projects/:id/read'); assert.equal(row.operation_stage,null)
 assert.equal(row.usage.uncertain_requests,1); assert.equal(row.usage.estimated_output_tokens,1000)
 assert.deepEqual(row.progress, [{ phase_id: 'shots', label: '逐场分镜', completed_units: 2, total_units: 5 }, { phase_id: 'review', label: '审读分页', completed_units: 3, total_units: null }])
 assert.equal(row.attempts.length,1); assert.ok(!JSON.stringify(row).includes('secret'))
 assert.deepEqual(safeModelMetrics({endpoint:'https://host/path?api_key=secret',prompt:'secret',input_tokens:3}),{endpoint:'https://host/path',input_tokens:3})
})
test('stopping a request reaches its backend signal and does not report provider cancellation',async()=>{
 const pending=app.inject({method:'POST',url:'/api/projects/p/slow',payload:{}})
 await dispatched
 assert.equal(activeModelRequestUsesModel('aux-model'),true)
 const result=await app.inject({method:'POST',url:`/api/projects/p/model-requests/${runningId}/stop`,payload:{}})
 assert.deepEqual(result.json(),{stopped:true,remote_cancelled:false})
 await pending
 assert.equal(activeModelRequestUsesModel('aux-model'),false)
 const rows=(await app.inject('/api/projects/p/model-requests')).json()
 assert.equal(rows.find((row:{id:string})=>row.id===runningId).state,'cancelled')
})
test('task selection is project scoped and settlement retains dispatch metadata', async () => {
 const taskId = 'job:scoped-detail'
 await observeModelTask({ taskId, projectId: 'p', owner: 'job', label: 'test', operationStage: 'visual_organization' }, async () => {
  const context = currentModelRequestContext()!
  context.onDispatch?.({ request_id: 'first-shot', scene_id: 'scene-1', shot_id: 'shot-1' })
  context.onMetrics?.({ request_id: 'first-shot', http_status: 200, delivery: 'completed' })
 })
 const query = new URLSearchParams({ task_id: taskId })
 const rows = (await app.inject(`/api/projects/p/model-requests?${query}`)).json()
 assert.deepEqual(rows.map((row: { id: string }) => row.id), [taskId])
 const metrics = rows[0].attempts[0].metrics
 assert.equal(metrics.operation_stage, 'visual_organization')
 assert.equal(metrics.scene_id, 'scene-1')
 assert.equal(metrics.shot_id, 'shot-1')
 assert.equal(metrics.delivery, 'completed')
 assert.deepEqual((await app.inject(`/api/model-requests?${query}`)).json(), [])
})
test('local request contents are redacted, scoped to their task and omitted from telemetry', async () => {
 const telemetry: unknown[] = []
 const observation = createModelRequestObservation({ taskId: 'job:local-content', projectId: 'p', owner: 'job', label: 'media' }, {
  observation: () => ({ dispatch: value => telemetry.push(value), metrics: value => telemetry.push(value), finish() {} }),
 })
 await observation.run(async () => {
  const response = await observeProviderFetch('https://offline.invalid/create', {
   method: 'POST', headers: { Authorization: 'Bearer fixture-key-private' },
   body: JSON.stringify({ prompt: 'visible request text', custom: 'fixture-key-private', api_key: 'other-secret',
    image_url: 'https://offline.invalid/private?token=signed-secret', inlineData: { data: 'encoded-image' } }),
  }, 'media_create', async () => Response.json({
   content: 'visible response text', reasoning_content: 'hidden reasoning',
   calls: [{ arguments: JSON.stringify({ label: 'visible tool argument', api_key: 'nested-secret', encrypted_content: 'encrypted-thought' }) }],
   data: [{ b64_json: 'short-base64', data: 'short-media-data' }],
  }))
  await response.json()
 })
 observation.finish('succeeded')
 const list = (await app.inject('/api/projects/p/model-requests?task_id=job%3Alocal-content')).json()
 const attempt = list[0].attempts[0].id
 const suffix = '/model-requests/job%3Alocal-content/attempts/' + attempt + '/content'
 const result = await app.inject('/api/projects/p' + suffix)
 assert.equal(result.headers['cache-control'], 'no-store')
 assert.deepEqual(result.json().parts.map((part: { part: string }) => part.part), ['request', 'response'])
 assert.match(result.body, /visible request text/)
 assert.match(result.body, /visible response text/)
 assert.match(result.body, /visible tool argument/)
 for (const secret of ['fixture-key-private', 'other-secret', 'signed-secret', 'encoded-image', 'hidden reasoning', 'nested-secret', 'encrypted-thought', 'short-base64', 'short-media-data']) assert.ok(!result.body.includes(secret))
 assert.deepEqual((await app.inject('/api' + suffix)).json(), { parts: [] })
 assert.ok(!JSON.stringify(telemetry).includes('visible request text'))
 assert.ok(!JSON.stringify(telemetry).includes('visible response text'))
 assert.ok(!JSON.stringify(list).includes('visible request text'))
})
test('partial canvas preparation keeps successful provider delivery but marks the task incomplete', async () => {
 const response = await app.inject({ method: 'POST', url: '/api/projects/p/script/canvas/prepare', payload: {} })
 assert.equal(response.statusCode, 200)
 const id = response.headers['x-model-task-id']
 const rows = (await app.inject('/api/projects/p/model-requests?task_id=' + id)).json()
 assert.equal(rows[0].state, 'failed')
 assert.equal(rows[0].attempts[0].metrics.delivery, 'completed')
})
test('background retries retain cumulative usage; independent tasks do not mix ledgers',async()=>{
 for(let index=0;index<2;index++) await observeModelTask({taskId:'job:test',projectId:'p',owner:'job',label:'text'},async()=>{
 const reservation=beginTextRequest({request_bytes:10,estimated_input_tokens:2,reserved_output_tokens:100})
 reservation.complete({input_tokens:2,output_tokens:3})
 })
 const rows=(await app.inject('/api/projects/p/model-requests')).json()
 const row=rows.find((row:{id:string})=>row.id==='job:test')
 assert.equal(row.usage.requests,2);assert.equal(row.usage.output_tokens,6);assert.equal(row.usage.uncertain_requests,0)
})
test.after(async()=>{await app.close();db.close();await rm(dataDir,{recursive:true,force:true})})


test('injected tracing follows the request observation without receiving creative content', async () => {
 const traces: Array<{ options: Parameters<LangfuseTracer['observation']>[0]; events: Array<{ phase: string; value: unknown }> }> = []
 const tracer: LangfuseTracer = { observation(options) {
  const trace = { options, events: [] as Array<{ phase: string; value: unknown }> }; traces.push(trace)
  return { dispatch: value => trace.events.push({ phase: 'dispatch', value }), metrics: value => trace.events.push({ phase: 'metrics', value }),
   finish: value => trace.events.push({ phase: 'finish', value }) }
 } }
 const server = Fastify(); registerModelRequestObservation(server, tracer)
 server.post('/api/projects/:id/traced', async () => {
  const context = currentModelRequestContext()!
  context.onDispatch?.({ request_id: 'trace-request', request_bytes: 25, request_purpose: 'review', prompt: 'private manuscript', headers: { Authorization: 'private key' } })
  context.onMetrics?.({ request_id: 'trace-request', input_tokens: 3, output_tokens: 2, delivery: 'completed', raw_output: 'private candidate', reasoning: 'private reasoning' })
  return { candidate: 'private completed result' }
 })
 try {
  const response = await server.inject({ method: 'POST', url: '/api/projects/p/traced', payload: { instructions: 'private instructions' } })
  assert.equal(response.statusCode, 200); assert.equal(response.json().candidate, 'private completed result')
  assert.equal(traces.length, 1); assert.equal(traces[0]!.options.taskId, response.headers['x-model-task-id'])
  assert.equal(traces[0]!.options.projectId, 'p'); assert.equal(traces[0]!.options.owner, 'request')
  assert.deepEqual(traces[0]!.events, [
   { phase: 'dispatch', value: { request_bytes: 25, request_id: 'trace-request', request_purpose: 'review' } },
   { phase: 'metrics', value: { input_tokens: 3, output_tokens: 2, request_id: 'trace-request', delivery: 'completed' } },
   { phase: 'finish', value: 'succeeded' },
  ])
  assert.ok(!JSON.stringify(traces).includes('private'))
 } finally { await server.close() }
})

test('tracing still receives dispatch and settlement when local diagnostic writes fail', () => {
 const events: Array<{ phase: string; value: unknown }> = []
 const tracer: LangfuseTracer = { observation: () => ({ dispatch: value => events.push({ phase: 'dispatch', value }),
  metrics: value => events.push({ phase: 'metrics', value }), finish: value => events.push({ phase: 'finish', value }) }) }
 const observation = createModelRequestObservation({ taskId: 'trace-local-write-failure', projectId: 'p', owner: 'request', label: 'test' }, tracer)
 db.exec("CREATE TEMP TRIGGER fail_trace_local_attempt BEFORE INSERT ON model_request_attempts WHEN NEW.task_id='trace-local-write-failure' BEGIN SELECT RAISE(FAIL,'local attempt storage unavailable'); END")
 const original = console.error; console.error = () => {}
 try {
  const result = observation.run(() => {
   const context = currentModelRequestContext()!
   context.onDispatch?.({ request_id: 'local-failed', request_bytes: 20 })
   context.onMetrics?.({ request_id: 'local-failed', input_tokens: 2, delivery: 'completed' })
   return 'original result'
  })
  observation.finish('succeeded')
  assert.equal(result, 'original result')
  assert.deepEqual(events.map(event => event.phase), ['dispatch', 'metrics', 'finish'])
 } finally { console.error = original; db.exec('DROP TRIGGER fail_trace_local_attempt') }
})

test('tracing creation and event failures never change the domain result or dispatch count', () => {
 let dispatches = 0
 const fail = () => { throw new Error('tracing unavailable') }
 for (const tracer of [{ observation: fail }, { observation: () => ({ dispatch: fail, metrics: fail, finish: fail }) }] satisfies LangfuseTracer[]) {
  const observation = createModelRequestObservation({ projectId: 'p', owner: 'request', label: 'test' }, tracer)
  const result = observation.run(() => {
   const context = currentModelRequestContext()!
   dispatches++
   context.onDispatch?.({ request_id: `trace-failure-${dispatches}`, request_bytes: 3 })
   context.onMetrics?.({ request_id: `trace-failure-${dispatches}`, delivery: 'completed' })
   return 'one result'
  })
  observation.finish('succeeded'); assert.equal(result, 'one result')
 }
 assert.equal(dispatches, 2, 'each domain execution is called once with no observability retry')
})


test('trace-only stage reaches the external observer without extending strict local/public metrics', async () => {
  const { createModelRequestObservation } = await import('../src/modules/generation/model-request-observation.js')
  const { modelContextFor, withModelRequestContext } = await import('../src/modules/generation/model-task-policy.js')
  const events: Record<string, unknown>[] = []
  const observed = createModelRequestObservation({ taskId: 'trace-stage-isolation', projectId: 'p', owner: 'request', label: 'local label' }, {
    observation() { return { dispatch(value) { events.push(value as Record<string, unknown>) }, metrics() {}, finish() {} } },
  })
  observed.run(() => {
    const context = modelContextFor('storyboard_targeted_repair')
    withModelRequestContext(context, () => currentModelRequestContext()?.onDispatch?.({ request_id: 'stage-only' }))
  })
  observed.finish('succeeded')
  assert.equal(events[0]?.trace_stage, 'repair')
  const row = db.prepare('SELECT metrics FROM model_request_attempts WHERE task_id=?').get(observed.id) as { metrics: string }
  assert.ok(!('trace_stage' in JSON.parse(row.metrics)))
})


test('media creation, speech and result transports count actual dispatches without reserving text tokens', async () => {
  const taskId = 'job:media-counts', bodies = ['{"prompt":"image"}', '{"text":"speech"}']
  await observeModelTask({ taskId, projectId: 'p', owner: 'job', label: 'media' }, async () => {
    for (const [transport, body] of [['media_create', bodies[0]], ['speech_create', bodies[1]],
      ['media_poll', undefined], ['media_download', undefined]] as const) {
      const response = await observeProviderFetch('https://offline.invalid/request', { method: body ? 'POST' : 'GET', body }, transport,
        async () => new Response(transport === 'media_download' ? 'media bytes' : '{}'))
      await response.text()
    }
  })
  const row = db.prepare('SELECT usage FROM model_request_tasks WHERE id=?').get(taskId) as { usage: string }
  const usage = JSON.parse(row.usage)
  assert.equal(usage.requests, 2)
  assert.equal(usage.request_bytes, bodies.reduce((sum, body) => sum + Buffer.byteLength(body), 0))
  assert.equal(usage.transport_requests, 2); assert.equal(usage.transport_request_bytes, 0)
  assert.equal(usage.uncertain_requests, 0); assert.deepEqual(usage.pending_requests, [])
  assert.equal(usage.estimated_input_tokens, 0); assert.equal(usage.estimated_output_tokens, 0)
  const attempts = db.prepare('SELECT state FROM model_request_attempts WHERE task_id=?').all(taskId) as Array<{ state: string }>
  assert.equal(attempts.length, 4); assert.ok(attempts.every(attempt => attempt.state === 'settled'))
})

test('resuming a mixed task counts new media dispatches once and preserves pending text usage', async () => {
  const taskId = 'job:mixed-counts', request = { request_id: 'media-once', kind: 'generation', transport_kind: 'media_create', request_bytes: 21 }
  await observeModelTask({ taskId, projectId: 'p', owner: 'job', label: 'mixed' }, async () => {
    const context = currentModelRequestContext()!
    const text = beginTextRequest({ request_bytes: 12, estimated_input_tokens: 10, reserved_output_tokens: 30 })
    text.identify('text-once')
    context.onDispatch?.({ request_id: 'text-once', request_bytes: 12, kind: 'generation', transport_kind: 'text' })
    text.complete({ input_tokens: 8 })
    context.onMetrics?.({ request_id: 'text-once', input_tokens: 8, delivery: 'unknown' })
    context.onDispatch?.(request)
    context.onDispatch?.(request)
    context.onMetrics?.({ ...request, delivery: 'completed' })
    context.onMetrics?.({ ...request, delivery: 'completed' })
  })
  await observeModelTask({ taskId, projectId: 'p', owner: 'job', label: 'mixed' }, async () => {
    const context = currentModelRequestContext()!
    context.onDispatch?.(request)
    context.onMetrics?.({ ...request, delivery: 'completed' })
    const poll = { request_id: 'new-poll', kind: 'transport', transport_kind: 'media_poll', request_bytes: 7 }
    context.onDispatch?.(poll); context.onMetrics?.({ ...poll, delivery: 'completed' })
  })
  const row = db.prepare('SELECT usage FROM model_request_tasks WHERE id=?').get(taskId) as { usage: string }
  const usage = JSON.parse(row.usage)
  assert.equal(usage.requests, 2); assert.equal(usage.request_bytes, 33)
  assert.equal(usage.transport_requests, 1); assert.equal(usage.transport_request_bytes, 7)
  assert.equal(usage.input_tokens, 8); assert.equal(usage.output_tokens, 0)
  assert.equal(usage.uncertain_requests, 1); assert.equal(usage.pending_requests.length, 1)
  assert.equal(usage.pending_requests[0].id, 'text-once')
  assert.equal(usage.pending_requests[0].input_settled, true); assert.equal(usage.pending_requests[0].output_settled, false)
  assert.equal(usage.estimated_input_tokens, 0); assert.equal(usage.estimated_output_tokens, 30)
})


test('a media request whose connection fails is still counted once without inventing text usage', async () => {
  const taskId = 'job:media-unknown'
  await assert.rejects(observeModelTask({ taskId, projectId: 'p', owner: 'job', label: 'media' }, async () => {
    await observeProviderFetch('https://offline.invalid/create', { method: 'POST', body: '{}' }, 'media_create',
      async () => { throw new TypeError('offline connection reset') })
  }), /offline connection reset/)
  const row = db.prepare('SELECT state,usage FROM model_request_tasks WHERE id=?').get(taskId) as { state: string; usage: string }
  const usage = JSON.parse(row.usage)
  assert.equal(row.state, 'failed'); assert.equal(usage.requests, 1); assert.equal(usage.request_bytes, 2)
  assert.equal(usage.transport_requests, 0)
  assert.equal(usage.uncertain_requests, 0); assert.deepEqual(usage.pending_requests, [])
  assert.equal(usage.estimated_input_tokens, 0); assert.equal(usage.estimated_output_tokens, 0)
  const attempt = db.prepare('SELECT state,metrics FROM model_request_attempts WHERE task_id=?').get(taskId) as { state: string; metrics: string }
  assert.equal(attempt.state, 'settled'); assert.equal(JSON.parse(attempt.metrics).delivery, 'unknown')
  assert.equal(JSON.parse(attempt.metrics).failure_reason, 'disconnected')
})

test('budget scope abort is a failed observation while preserving the original reason and cumulative ledger', async () => {
  for (const code of ['storyboard_planning_budget_exceeded', 'text_request_budget_exceeded']) {
    const controller = new AbortController(), reason = Object.assign(new Error('operational budget reached'), { code })
    const taskId = `job:budget-stop:${code}`
    const pending = observeModelTask({ taskId, projectId: 'p', owner: 'job', label: 'budget', signal: controller.signal }, async () => {
      beginTextRequest({ request_bytes: 10, estimated_input_tokens: 2, reserved_output_tokens: 5 }).complete({ input_tokens: 2, output_tokens: 1 })
      await new Promise<void>((_resolve, reject) => currentModelRequestContext()!.signal!.addEventListener('abort', () => reject(reason), { once: true }))
    })
    controller.abort(reason)
    await assert.rejects(pending, issue => issue === reason)
    const row = db.prepare('SELECT state,usage FROM model_request_tasks WHERE id=?').get(taskId) as { state: string; usage: string }
    assert.equal(row.state, 'failed'); assert.equal(JSON.parse(row.usage).requests, 1)
    assert.equal(JSON.parse(row.usage).input_tokens, 2)
  }
})

test('an old observation finishing late cannot remove the resumed task cancellation owner', async () => {
  const taskId = 'job:late-observation-owner', firstController = new AbortController()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const first = observeModelTask({ taskId, projectId: 'p', owner: 'job', label: 'old', signal: firstController.signal }, async () => {
    const request = beginTextRequest({ request_bytes: 10, estimated_input_tokens: 2, reserved_output_tokens: 5 })
    await gate
    request.complete({ input_tokens: 2, output_tokens: 1 })
    return 'late old result'
  })
  firstController.abort(new DOMException('first launch stopped', 'AbortError'))
  assert.equal(stopObservedModelTask(taskId), false, 'aborted work releases its active entry even if the provider never returns')
  const second = observeModelTask({ taskId, projectId: 'p', owner: 'job', label: 'resumed' }, async () => {
    beginTextRequest({ request_bytes: 10, estimated_input_tokens: 2, reserved_output_tokens: 5 })
    const signal = currentModelRequestContext()!.signal!
    await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  })
  try {
    release(); await first
    assert.equal(stopObservedModelTask(taskId), true, 'the older finally must not delete the newer active controller')
    await assert.rejects(second, (issue: unknown) => (issue as Error).name === 'AbortError')
    const row = db.prepare('SELECT state,usage FROM model_request_tasks WHERE id=?').get(taskId) as { state: string; usage: string }
    assert.equal(row.state, 'cancelled'); assert.equal(JSON.parse(row.usage).requests, 2)
    assert.equal(JSON.parse(row.usage).uncertain_requests, 2, 'a closed observation cannot silently settle its stale ledger')
    assert.equal(stopObservedModelTask(taskId), false)
  } finally { release(); stopObservedModelTask(taskId); await Promise.allSettled([first, second]) }
})

test('reservation writes block dispatch while a settlement write failure preserves the completed result', () => {
  const original = console.error; console.error = () => {}
  const failed = createModelRequestObservation({ taskId: 'job:reservation-write-failure', projectId: 'p', owner: 'job', label: 'reservation' })
  const completed = createModelRequestObservation({ taskId: 'job:settlement-write-failure', projectId: 'p', owner: 'job', label: 'settlement' })
  db.exec("CREATE TEMP TRIGGER fail_observation_reservation BEFORE INSERT ON model_request_tasks WHEN NEW.id='job:reservation-write-failure' BEGIN SELECT RAISE(FAIL,'reservation storage unavailable'); END")
  db.exec("CREATE TEMP TRIGGER fail_observation_settlement BEFORE INSERT ON model_request_tasks WHEN NEW.id='job:settlement-write-failure' AND json_extract(NEW.usage,'$.input_tokens')>0 BEGIN SELECT RAISE(FAIL,'settlement storage unavailable'); END")
  let dispatches = 0
  try {
    assert.throws(() => failed.run(() => {
      beginTextRequest({ request_bytes: 10, estimated_input_tokens: 2, reserved_output_tokens: 5 }); dispatches++
    }), /reservation storage unavailable/)
    const result = completed.run(() => {
      const request = beginTextRequest({ request_bytes: 10, estimated_input_tokens: 2, reserved_output_tokens: 5 }); dispatches++
      request.complete({ input_tokens: 2, output_tokens: 1 })
      return 'completed without retry'
    })
    completed.finish('succeeded')
    assert.equal(result, 'completed without retry'); assert.equal(dispatches, 1)
    const row = db.prepare('SELECT usage FROM model_request_tasks WHERE id=?').get(completed.id) as { usage: string }
    assert.equal(JSON.parse(row.usage).uncertain_requests, 1, 'the persisted reservation remains conservative when settlement cannot be saved')
  } finally {
    failed.finish('failed'); completed.finish('succeeded')
    console.error = original; db.exec('DROP TRIGGER fail_observation_reservation'); db.exec('DROP TRIGGER fail_observation_settlement')
  }
})

test('late metrics settle their dispatched attempt and original trace without replacing a resumed task aggregate', async () => {
  const { createLangfuseTracer, readLangfuseConfig } = await import('../src/infrastructure/observability/langfuse-tracing.js')
  const batches: LangfuseBatch[] = []
  const tracer = createLangfuseTracer(readLangfuseConfig({ LANGFUSE_TRACING: 'true', LANGFUSE_PUBLIC_KEY: 'pk-test',
    LANGFUSE_SECRET_KEY: 'sk-test', LANGFUSE_BASE_URL: 'http://localhost:3035' }), {
    salt: 'late-integration-test', random: () => 0,
    clientFactory: () => ({ async send(batch) { batches.push(structuredClone(batch)) } }),
  })
  const taskId = 'job:late-trace-integration', controller = new AbortController()
  let oldContext!: NonNullable<ReturnType<typeof currentModelRequestContext>>
  const old = createModelRequestObservation({ taskId, projectId: 'p', owner: 'job', label: 'old', signal: controller.signal }, tracer)
  old.run(() => {
    oldContext = currentModelRequestContext()!
    beginTextRequest({ request_bytes: 10, estimated_input_tokens: 2, reserved_output_tokens: 5 })
    oldContext.onDispatch?.({ request_id: 'known-old-request', request_purpose: 'generation' })
  })
  controller.abort(new DOMException('creator stopped old launch', 'AbortError'))
  await tracer.flush()
  const resumed = createModelRequestObservation({ taskId, projectId: 'p', owner: 'job', label: 'resumed' }, tracer)
  resumed.run(() => {
    const context = currentModelRequestContext()!, request = beginTextRequest({ request_bytes: 10, estimated_input_tokens: 2, reserved_output_tokens: 5 })
    context.onDispatch?.({ request_id: 'resumed-request', request_purpose: 'review' })
    request.complete({ input_tokens: 2, output_tokens: 1 })
    context.onMetrics?.({ request_id: 'resumed-request', input_tokens: 2, output_tokens: 1, delivery: 'completed' })
  })
  resumed.finish('succeeded'); await tracer.flush()
  const before = db.prepare('SELECT state,usage,progress FROM model_request_tasks WHERE id=?').get(taskId)
  oldContext.onProgress?.({ phase_id: 'old', label: 'stale', completed_units: 1, total_units: 1 })
  oldContext.onDispatch?.({ request_id: 'rejected-late-request' })
  oldContext.onMetrics?.({ request_id: 'rejected-late-request', input_tokens: 99, delivery: 'completed' })
  oldContext.onMetrics?.({ request_id: 'known-old-request', input_tokens: 8, output_tokens: 3, delivery: 'completed' })
  oldContext.onMetrics?.({ request_id: 'known-old-request', delivery: 'unknown' })
  old.finish('failed'); await tracer.flush()
  assert.deepEqual(db.prepare('SELECT state,usage,progress FROM model_request_tasks WHERE id=?').get(taskId), before)
  const lateAttempt = db.prepare('SELECT state,metrics FROM model_request_attempts WHERE task_id=? AND id=?').get(taskId, 'known-old-request') as { state: string; metrics: string }
  assert.equal(lateAttempt.state, 'settled'); assert.equal(JSON.parse(lateAttempt.metrics).input_tokens, 8)
  assert.equal(db.prepare('SELECT 1 FROM model_request_attempts WHERE task_id=? AND id=?').get(taskId, 'rejected-late-request'), undefined)
  const spans = batches.flatMap(batch => batch.resourceSpans.flatMap(resource => resource.scopeSpans.flatMap(scope => scope.spans)))
  const value = (span: typeof spans[number], key: string) => span.attributes.find(attribute => attribute.key === key)?.value.stringValue
  const roots = spans.filter(span => !span.parentSpanId), children = spans.filter(span => span.parentSpanId)
  assert.equal(roots.length, 2); assert.equal(children.length, 2)
  const originalRoot = roots.find(span => value(span, 'langfuse.observation.metadata.state') === '"cancelled"')!
  const lateChild = children.find(span => span.name === 'generation:text')!
  assert.ok(originalRoot); assert.ok(lateChild)
  assert.equal(lateChild.traceId, originalRoot.traceId); assert.equal(lateChild.parentSpanId, originalRoot.spanId)
  assert.deepEqual(JSON.parse(value(lateChild, 'langfuse.observation.usage_details')!), { input: 8, output: 3, total: 11 })
  assert.equal(value(originalRoot, 'langfuse.observation.metadata.incomplete_children'), '1')
  assert.equal(tracer.status().incomplete, 0)
})
