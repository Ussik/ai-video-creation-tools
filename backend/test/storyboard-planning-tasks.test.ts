import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { after, test } from 'node:test'
import type { StoryboardPlanningResult, StoryboardPlanningTask } from '@video-studio/shared/storyboard/storyboard-planning-types'

const directory = await mkdtemp(join(tmpdir(), 'storyboard-planning-tasks-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
const { db, run, one } = await import('../src/infrastructure/database/db.js')
const { buildApp } = await import('../src/app.js')
const { createStoryboardPlanningTasks } = await import('../src/modules/storyboard/storyboard-planning-tasks.js')
const { runStoryboardPlanningWorkflow } = await import('../src/modules/storyboard/storyboard-planning-workflow.js')
const { clearGenerationCheckpoint } = await import('../src/modules/script/script-generation-checkpoints.js')
const { currentModelRequestContext, modelTaskPolicies, withModelRequestContext } = await import('../src/modules/generation/model-task-policy.js')
const { beginTextRequest } = await import('../src/infrastructure/providers/text-request-usage.js')
const { registerModelRequestObservation } = await import('../src/modules/generation/model-request-observation.js')
const { default: Fastify } = await import('fastify')
const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const projection = { signature: 'a'.repeat(64), scenes: [], used_skills: [], source_documents: [],
  directing_review: { status: 'not_reviewed', rules_passed: true, outline_reviewed: true,
    independent_review: 'not_performed', repaired: false, issues: [] } } as StoryboardPlanningResult
async function project() {
  const response = await app.inject({ method: 'POST', url: '/api/projects', payload: { name: '隔离任务断点测试' } })
  assert.equal(response.statusCode, 200); return response.json().id as string
}
async function until(check: () => boolean) {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise<void>(resolve => setImmediate(resolve)) }
  throw new Error('test phase not reached')
}

test('server shutdown and restart retain candidate and timings without replay until explicit resume', async () => {
  const projectId = await project(), calls: string[] = []
  let interrupted = true
  const options = { identity: (_projectId: string, input: unknown) => hash(input),
    execute: (_projectId: string, _input: unknown, control: import('../src/modules/storyboard/storyboard-planning-tasks.js').StoryboardPlanningControl) => runStoryboardPlanningWorkflow(control, {
      prepare: async () => { calls.push('prepare'); return 'rules' }, restorePreparation: String,
      generate: async () => { calls.push('generate'); return 'candidate' }, restoreCandidate: String,
      review: async () => { calls.push('review'); if (interrupted) await new Promise((_, reject) => control.signal.addEventListener('abort', () => reject(control.signal.reason), { once: true })); return 'passed' },
      restoreReport: String, hasErrors: () => false, repair: async () => 'repaired', projection: () => projection,
      finish: () => ({ ...projection, directing_review: { status: 'passed' as const, rules_passed: true, outline_reviewed: true,
        independent_review: 'passed' as const, repaired: false, issues: [] } }),
    }) }
  const first = createStoryboardPlanningTasks(options), task = first.start(projectId, { source: 'same' }, randomUUID())
  await until(() => first.read(projectId, task.id).stage === 'reviewing')
  await first.close()
  const second = createStoryboardPlanningTasks(options)
  try {
    const stored = second.read(projectId, task.id)
    assert.equal(stored.status, 'interrupted'); assert.ok(stored.candidate)
    assert.equal(stored.can_resume, true); assert.deepEqual(calls, ['prepare', 'generate', 'review'])
    assert.ok(stored.timings.generating! >= 0)
    const alias = randomUUID()
    assert.equal(second.start(projectId, { source: 'same' }, alias).id, task.id)
    assert.equal(second.read(projectId, alias).id, task.id, 'a lost response can be observed by its accepted request identity')
    assert.deepEqual(calls, ['prepare', 'generate', 'review'])
    interrupted = false
    second.resume(projectId, task.id)
    const completed = await second.wait(projectId, task.id)
    assert.equal(completed.directing_review!.status, 'passed')
    assert.equal(second.read(projectId, task.id).stage_duration_ms, 0, 'completed is a state, not another running phase')
    assert.deepEqual(calls, ['prepare', 'generate', 'review', 'review'])
  } finally { await second.close() }
})

test('pending upstream delivery retains the candidate and recovery budget under the original task', async () => {
  const projectId = await project(), requestId = randomUUID()
  const input = { source: 'pending delivery' }
  let dispatches = 0
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, value) => hash(value),
    execute: async (_projectId, _input, control) => {
      dispatches++
      control.retain('candidate', 'saved', projection)
      throw Object.assign(new Error('请核对上次模型请求'), { code: 'structured_initial_delivery_pending',
        statusCode: 409, delivery: 'unknown', retryable: false })
    } })
  try {
    const task = tasks.start(projectId, input, requestId)
    await until(() => tasks.read(projectId, task.id).status === 'failed')
    const failed = tasks.read(projectId, task.id)
    assert.equal(failed.error?.failure_type, 'delivery_pending')
    assert.equal(failed.recovery_budget, 3)
    assert.equal(failed.can_resume, false)
    assert.deepEqual(failed.candidate, projection)
    assert.throws(() => tasks.resume(projectId, task.id))
    assert.equal(tasks.start(projectId, input, requestId).id, task.id)
    assert.equal(dispatches, 1)
  } finally { await tasks.close() }
})

test('legacy failed outline exposes actual retained counts without rewriting its checkpoint', async () => {
  const projectId = await project(), id = randomUUID(), input = { source: 'outline' }
  const outline = { scenes: [{ scene_id: 'scene-a', scene_duration: 120,
    shots: Array.from({ length: 18 }, (_, index) => ({ duration: index < 14 ? 7 : 6 })) }] }
  const state = { version: 1, input, request_ids: [id], steps: { 'storyboard_batches:v1:initial:hash:outline:unvalidated': outline }, snapshot: {
    id, project_id: projectId, input_key: hash(input), status: 'failed', stage: 'generating', started_at: Date.now(), updated_at: Date.now(),
    active_duration_ms: 1200, stage_duration_ms: 200, timings: {}, can_resume: true,
    progress: { phase: 'outline', completed_shots: 0, total_shots: 0 },
  } }
  const payload = JSON.stringify(state), namespace = `storyboard-planning-task:${id}`
  run('INSERT INTO script_step_checkpoints VALUES (?,?,?,?,?)', projectId, namespace, hash(input), payload, new Date().toISOString())
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, value) => hash(value), execute: async () => { throw new Error('must not dispatch') } })
  try {
    const task = tasks.read(projectId, id)
    assert.deepEqual(task.outline_checkpoint, { validated: false, scenes: [{ scene_id: 'scene-a', scene_duration: 120, shot_count: 18, shot_duration_sum: 122 }] })
    assert.equal(task.candidate, undefined)
    assert.equal(task.can_resume, true)
    assert.equal(one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?', projectId, namespace)!.payload, payload)
  } finally { await tasks.close() }
})

test('orphan running records become interrupted on read and foreign project tasks stay private', async () => {
  const projectId = await project(), foreignId = await project(), id = randomUUID(), input = { source: 'old' }
  const state = { version: 1, input, request_ids: [id], steps: { candidate: 'saved' }, snapshot: {
    id, project_id: projectId, input_key: hash(input), status: 'running', stage: 'reviewing', started_at: Date.now(), updated_at: Date.now(),
    active_duration_ms: 1200, stage_duration_ms: 200, timings: { generating: 1000, reviewing: 200 }, can_resume: false, candidate: projection,
  } }
  run('INSERT INTO script_step_checkpoints VALUES (?,?,?,?,?)', projectId, `storyboard-planning-task:${id}`, hash(input), JSON.stringify(state), new Date().toISOString())
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, value) => hash(value), execute: async () => { throw new Error('must not dispatch') } })
  try {
    assert.equal(tasks.read(projectId, id).status, 'interrupted')
    assert.equal(tasks.read(projectId, id).active_duration_ms, 1200, 'time spent offline is not generation time')
    assert.throws(() => tasks.read(foreignId, id), /不存在/)
  } finally { await tasks.close() }
})

test('model/provider identity changes reject resume and exact request replay before dispatch', async () => {
  const projectId = await project(), input = { source: 'unchanged' }, requestId = randomUUID()
  let settings = 'model-settings-v1', calls = 0
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, value) => hash({ settings, value }),
    execute: async (_projectId, _input, control) => { calls++; control.retain('candidate', 'saved', projection); throw new Error('connection failed') } })
  try {
    const task = tasks.start(projectId, input, requestId)
    await until(() => tasks.read(projectId, task.id).status === 'failed')
    settings = 'model-settings-v2'
    assert.throws(() => tasks.read(projectId, task.id), /配置已更新/)
    assert.throws(() => tasks.resume(projectId, task.id), /配置已更新/)
    assert.throws(() => tasks.start(projectId, input, requestId), /请求 ID/)
    assert.equal(calls, 1)
    assert.equal(tasks.lookup(projectId, input), null)
  } finally { await tasks.close() }
})

test('saving or discarding script work does not erase storyboard candidates or completed previews', async () => {
  const projectId = await project(), id = randomUUID()
  for (const namespace of [`storyboard-planning-task:${id}`, 'storyboard-planning-preview', 'unrelated-script-step']) {
    run('INSERT INTO script_step_checkpoints VALUES (?,?,?,?,?)', projectId, namespace, hash(namespace), '{}', new Date().toISOString())
  }
  clearGenerationCheckpoint(projectId)
  assert.ok(one('SELECT 1 FROM script_step_checkpoints WHERE project_id=? AND namespace=?', projectId, `storyboard-planning-task:${id}`))
  assert.ok(one('SELECT 1 FROM script_step_checkpoints WHERE project_id=? AND namespace=?', projectId, 'storyboard-planning-preview'))
  assert.equal(one('SELECT 1 FROM script_step_checkpoints WHERE project_id=? AND namespace=?', projectId, 'unrelated-script-step'), undefined)
})

test('cancelling a request before acceptance durably blocks later dispatch, including after restart', async () => {
  const projectId = await project(), requestId = randomUUID()
  let calls = 0
  const options = { identity: (_projectId: string, input: unknown) => hash(input), execute: async () => { calls++; return projection } }
  const first = createStoryboardPlanningTasks(options)
  assert.deepEqual(await first.cancelRequest(projectId, requestId), { cancelled: true, task: null })
  await first.close()
  clearGenerationCheckpoint(projectId)
  const second = createStoryboardPlanningTasks(options)
  try {
    assert.throws(() => second.start(projectId, { source: 'same' }, requestId), /已取消/)
    assert.equal(calls, 0)
  } finally { await second.close() }
})

test('a lost acceptance response is cancelled by request identity without another generation dispatch', async () => {
  const projectId = await project(), requestId = randomUUID()
  let calls = 0
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, input) => hash(input), execute: async (_projectId, _input, control) => {
    calls++; control.stage('reviewing'); control.retain('candidate', 'saved', projection)
    await new Promise((_, reject) => control.signal.addEventListener('abort', () => reject(control.signal.reason), { once: true }))
    return projection
  } })
  try {
    tasks.start(projectId, { source: 'same' }, requestId)
    const cancelled = await tasks.cancelRequest(projectId, requestId)
    assert.equal(cancelled.cancelled, true); assert.equal(cancelled.task!.status, 'cancelled')
    assert.ok(cancelled.task!.candidate)
    assert.throws(() => tasks.start(projectId, { source: 'same' }, requestId), /已取消/)
    assert.equal(calls, 1)
  } finally { await tasks.close() }
})

test('validated batch progress survives failure and restart without becoming a saveable candidate', async () => {
  const projectId = await project(), requestId = randomUUID()
  let resume = false
  const options = { identity: (_projectId: string, input: unknown) => hash(input),
    execute: async (_projectId: string, _input: unknown, control: import('../src/modules/storyboard/storyboard-planning-tasks.js').StoryboardPlanningControl) => {
      if (resume) {
        control.stage('repairing')
        assert.equal(second.read(projectId, requestId).progress, undefined, 'repair must not inherit initial generation counts')
        control.progress!({ phase: 'outline', completed_shots: 0, total_shots: 0 })
        control.progress!({ phase: 'shots', completed_shots: 6, total_shots: 6 })
        control.stage('rechecking')
        assert.equal(second.read(projectId, requestId).progress, undefined, 'review no longer reports generation progress')
        return projection
      }
      control.stage('generating')
      control.progress!({ phase: 'outline', completed_shots: 0, total_shots: 0 })
      control.retain('first_batch', { shots: [0, 1] })
      control.progress!({ phase: 'shots', completed_shots: 2, total_shots: 6 })
      throw Object.assign(new Error('upstream disconnected'), { statusCode: 502 })
    } }
  const first = createStoryboardPlanningTasks(options)
  first.start(projectId, { source: 'same' }, requestId)
  await until(() => first.read(projectId, requestId).status === 'failed')
  assert.equal(first.read(projectId, requestId).candidate, undefined)
  await first.close()
  const second = createStoryboardPlanningTasks(options)
  try {
    const saved = second.read(projectId, requestId)
    assert.deepEqual(saved.progress, { phase: 'shots', completed_shots: 2, total_shots: 6, recovery: 'none' })
    assert.equal(saved.can_resume, true)
    assert.equal(saved.candidate, undefined)
    resume = true
    second.resume(projectId, requestId)
    await second.wait(projectId, requestId)
    assert.equal(second.read(projectId, requestId).progress, undefined)
    assert.equal(second.read(projectId, requestId).status, 'succeeded')
  } finally { await second.close() }
})


test('background planning keeps its own observation after the HTTP subscriber ends', async () => {
  const projectId = await project(), subscriber = new AbortController(), requestId = randomUUID()
  let release!: () => void, workerSignal: AbortSignal | undefined, workerTaskId: string | undefined
  let inheritedPolicy: unknown, parentEvents = 0
  const waiting = new Promise<void>(resolve => { release = resolve })
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, input) => hash(input), execute: async (_projectId, _input, control) => {
    const context = currentModelRequestContext()!
    workerTaskId = context.taskId; workerSignal = context.signal; inheritedPolicy = context.policy
    context.onDispatch?.({ request_id: 'background-planning', request_bytes: 10, model_id: 'background-model', request_purpose: 'generation' })
    control.stage('reviewing')
    await waiting
    context.signal?.throwIfAborted()
    context.onMetrics?.({ request_id: 'background-planning', input_tokens: 3, delivery: 'completed' })
    return projection
  } })
  try {
    const task = withModelRequestContext({ policy: modelTaskPolicies.review, taskId: 'finished-http-subscriber', signal: subscriber.signal,
      onDispatch: () => { parentEvents++ }, onMetrics: () => { parentEvents++ } }, () =>
      tasks.start(projectId, { source: 'same' }, requestId))
    await until(() => tasks.read(projectId, task.id).stage === 'reviewing')
    assert.equal(workerTaskId, `storyboard:${task.id}`)
    assert.equal(inheritedPolicy, modelTaskPolicies.review, 'adding observation preserves the existing policy')
    subscriber.abort(new Error('HTTP connection closed'))
    assert.equal(workerSignal!.aborted, false, 'a subscriber cannot cancel a server-owned planning run')
    assert.equal(tasks.read(projectId, task.id).status, 'running')
    assert.equal(one<{ state: string }>('SELECT state FROM model_request_tasks WHERE id=?', workerTaskId)!.state, 'running')
    release(); await tasks.wait(projectId, task.id)
    assert.equal(one<{ state: string }>('SELECT state FROM model_request_tasks WHERE id=?', workerTaskId)!.state, 'succeeded')
    assert.equal(parentEvents, 0, 'model events belong to the durable worker rather than its ended HTTP subscriber')
    const attempt = one<{ task_id: string; state: string }>('SELECT task_id,state FROM model_request_attempts WHERE task_id=? AND id=?', workerTaskId, 'background-planning')
    assert.deepEqual(attempt, { task_id: workerTaskId, state: 'settled' })
  } finally { release(); await tasks.close() }
})

test('explicit planning cancellation settles its independent observation as cancelled', async () => {
  const projectId = await project(), requestId = randomUUID()
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, input) => hash(input), execute: async (_projectId, _input, control) => {
    currentModelRequestContext()!.onDispatch?.({ request_id: 'cancel-background-planning', request_bytes: 10 })
    control.stage('reviewing')
    await new Promise<void>((_resolve, reject) => control.signal.addEventListener('abort', () => reject(control.signal.reason), { once: true }))
    return projection
  } })
  try {
    const task = tasks.start(projectId, { source: 'cancel' }, requestId)
    await until(() => tasks.read(projectId, task.id).stage === 'reviewing')
    await tasks.cancelRequest(projectId, requestId)
    assert.equal(tasks.read(projectId, task.id).status, 'cancelled')
    assert.equal(one<{ state: string }>('SELECT state FROM model_request_tasks WHERE id=?', `storyboard:${task.id}`)!.state, 'cancelled')
  } finally { await tasks.close() }
})


test('HTTP acceptance and resume never inherit durable planning usage while its ledger accumulates each real request', async () => {
  const projectId = await project(), requestId = randomUUID()
  let first!: () => void, second!: () => void, executions = 0
  const gates = [new Promise<void>(resolve => { first = resolve }), new Promise<void>(resolve => { second = resolve })]
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, input) => hash(input), execute: async () => {
    const round = ++executions
    await gates[round - 1]
    const context = currentModelRequestContext()!, requestId = `isolated-round-${round}`
    const reservation = beginTextRequest({ request_bytes: 12, estimated_input_tokens: 5, reserved_output_tokens: 10 })
    reservation.identify(requestId)
    context.onDispatch?.({ request_id: requestId, request_bytes: 12 })
    reservation.complete({ input_tokens: 4, output_tokens: 3 })
    context.onMetrics?.({ request_id: requestId, input_tokens: 4, output_tokens: 3, delivery: 'completed' })
    if (round === 1) throw new Error('offline review connection failure')
    return projection
  } })
  const http = Fastify()
  registerModelRequestObservation(http)
  http.post('/api/projects/:id/accept-test', () => tasks.start(projectId, { source: 'same' }, requestId))
  http.post('/api/projects/:id/resume-test', () => tasks.resume(projectId, requestId))
  try {
    const accepted = await http.inject({ method: 'POST', url: `/api/projects/${projectId}/accept-test`, payload: {} })
    assert.equal(accepted.statusCode, 200, accepted.body)
    const acceptanceId = String(accepted.headers['x-model-task-id'])
    assert.notEqual(acceptanceId, `storyboard:${requestId}`)
    first()
    await until(() => tasks.read(projectId, requestId).status === 'failed')
    const resumed = await http.inject({ method: 'POST', url: `/api/projects/${projectId}/resume-test`, payload: {} })
    assert.equal(resumed.statusCode, 200, resumed.body)
    const resumeId = String(resumed.headers['x-model-task-id'])
    assert.notEqual(resumeId, acceptanceId)
    second()
    await tasks.wait(projectId, requestId)
    const rows = (await http.inject(`/api/projects/${projectId}/model-requests`)).json() as Array<{ id: string; state: string;
      usage: { requests: number; input_tokens: number; output_tokens: number }; attempts: unknown[] }>
    assert.equal(rows.some(row => row.id === acceptanceId || row.id === resumeId), false,
      'HTTP admission and resume only observe the task; neither dispatches or pays for its requests')
    assert.equal(rows.length, 1)
    const durable = rows[0]!
    assert.equal(durable.id, `storyboard:${requestId}`); assert.equal(durable.state, 'succeeded')
    assert.equal(durable.usage.requests, 2); assert.equal(durable.attempts.length, 2)
    assert.equal(durable.usage.input_tokens, 8); assert.equal(durable.usage.output_tokens, 6)
    assert.equal(executions, 2)
  } finally { first(); second(); await tasks.close(); await http.close() }
})

test('task budget persists cumulative real dispatches, buys at most two explicit continuations, and never clears the candidate', async () => {
  const { storyboardPlanningBudgetKey } = await import('../src/modules/storyboard/storyboard-planning-budget.js')
  const projectId = await project(), input = { scene_ids: ['fixture-scene'], shots_per_scene: 2 }
  let dispatches = 0, executions = 0
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, value) => hash(value), execute: async (_projectId, _input, control) => {
    executions++
    control.stage('reviewing'); control.retain('candidate', 'validated candidate', projection)
    for (;;) {
      const request = beginTextRequest({ request_bytes: 12, estimated_input_tokens: 5, reserved_output_tokens: 10 })
      dispatches++
      request.complete({ input_tokens: 4, output_tokens: 3 })
    }
  } })
  try {
    const id = randomUUID(), task = tasks.start(projectId, input, id)
    for (let round = 1; round <= 3; round++) {
      await until(() => tasks.read(projectId, task.id).status === 'failed')
      const snapshot = tasks.read(projectId, task.id)
      assert.equal(snapshot.error?.code, 'storyboard_planning_budget_exceeded')
      assert.equal(snapshot.can_resume, round < 3); assert.ok(snapshot.candidate)
      assert.equal(dispatches, 27 * round)
      const record = JSON.parse(one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?',
        projectId, `storyboard-planning-task:${id}`)!.payload)
      assert.equal(record.steps[storyboardPlanningBudgetKey].usage.requests, 27 * round)
      assert.equal(record.steps[storyboardPlanningBudgetKey].grants, round)
      assert.equal(tasks.start(projectId, input, randomUUID()).id, id)
      assert.equal(executions, round, 'idempotent start cannot buy another run')
      if (round < 3) tasks.resume(projectId, id)
    }
    assert.throws(() => tasks.resume(projectId, id), /自动恢复预算已耗尽|不能继续/)
    assert.equal(executions, 3)
    const observation = JSON.parse(one<{ usage: string }>('SELECT usage FROM model_request_tasks WHERE id=?', `storyboard:${id}`)!.usage)
    assert.equal(observation.requests, 81, 'the independent durable display ledger records each real dispatch once')
  } finally { await tasks.close() }
})

test('an exhausted accumulated duration fails before work and explicit resume continues with the saved budget', async () => {
  const { storyboardPlanningBudgetKey } = await import('../src/modules/storyboard/storyboard-planning-budget.js')
  const projectId = await project(), input = { scene_ids: ['fixture-scene'], shots_per_scene: 2 }
  let executions = 0
  const options = { identity: (_projectId: string, value: unknown) => hash(value), execute: async (_projectId: string, _input: unknown,
    control: import('../src/modules/storyboard/storyboard-planning-tasks.js').StoryboardPlanningControl) => {
    executions++
    if (executions === 1) { control.retain('candidate', 'saved', projection); throw new Error('network failure') }
    return { ...projection, directing_review: { status: 'passed' as const, repaired: false, issues: [] } }
  } }
  const first = createStoryboardPlanningTasks(options)
  const id = randomUUID()
  first.start(projectId, input, id)
  await until(() => first.read(projectId, id).status === 'failed')
  await first.close()
  const row = one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?', projectId, `storyboard-planning-task:${id}`)!
  const record = JSON.parse(row.payload)
  record.steps[storyboardPlanningBudgetKey].allowance.max_active_ms = 60_000
  record.snapshot.active_duration_ms = 60_000
  run('UPDATE script_step_checkpoints SET payload=? WHERE project_id=? AND namespace=?', JSON.stringify(record), projectId, `storyboard-planning-task:${id}`)
  const second = createStoryboardPlanningTasks(options)
  try {
    second.resume(projectId, id)
    await until(() => second.read(projectId, id).status === 'failed')
    const stopped = second.read(projectId, id)
    assert.equal(executions, 1, 'no work may start after the accumulated allowance expires')
    assert.equal(stopped.error?.code, 'storyboard_planning_budget_exceeded')
    assert.equal(stopped.can_resume, true); assert.ok(stopped.candidate)
    second.resume(projectId, id)
    await second.wait(projectId, id)
    assert.equal(executions, 2)
    const finished = JSON.parse(one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?',
      projectId, `storyboard-planning-task:${id}`)!.payload)
    assert.equal(finished.steps[storyboardPlanningBudgetKey].grants, 2, 'success retains the cumulative budget metadata')
    assert.equal(finished.steps.candidate, undefined)
  } finally { await second.close() }
})

test('pre-budget durable tasks recover their existing observation usage instead of restarting the cumulative counters', async () => {
  const { storyboardPlanningBudgetKey } = await import('../src/modules/storyboard/storyboard-planning-budget.js')
  const projectId = await project(), id = randomUUID(), input = { scene_ids: ['fixture-scene'], shots_per_scene: 2 }
  let executions = 0
  const options = { identity: (_projectId: string, value: unknown) => hash(value), execute: async () => {
    executions++
    beginTextRequest({ request_bytes: 10, estimated_input_tokens: 4, reserved_output_tokens: 5 }).complete({ input_tokens: 3, output_tokens: 2 })
    if (executions === 1) throw new Error('connection failed')
    return projection
  } }
  const first = createStoryboardPlanningTasks(options)
  first.start(projectId, input, id)
  await until(() => first.read(projectId, id).status === 'failed')
  await first.close()
  const record = JSON.parse(one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?',
    projectId, `storyboard-planning-task:${id}`)!.payload)
  delete record.steps[storyboardPlanningBudgetKey]
  run('UPDATE script_step_checkpoints SET payload=? WHERE project_id=? AND namespace=?', JSON.stringify(record), projectId, `storyboard-planning-task:${id}`)
  const second = createStoryboardPlanningTasks(options)
  try {
    second.resume(projectId, id)
    await second.wait(projectId, id)
    const restored = JSON.parse(one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?',
      projectId, `storyboard-planning-task:${id}`)!.payload)
    assert.equal(restored.steps[storyboardPlanningBudgetKey].usage.requests, 2)
    assert.equal(restored.steps[storyboardPlanningBudgetKey].usage.input_tokens, 6)
    assert.equal(restored.steps[storyboardPlanningBudgetKey].grants, 1, 'legacy network resume cannot buy a fresh allowance')
  } finally { await second.close() }
})

test('a cancelled launch cannot overwrite a resumed successful task when its old request settles late', async () => {
  const { storyboardPlanningBudgetKey } = await import('../src/modules/storyboard/storyboard-planning-budget.js')
  const projectId = await project(), id = randomUUID(), input = { scene_ids: ['fixture-scene'], shots_per_scene: 2 }
  let executions = 0, release!: () => void, settled!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const lateSettlement = new Promise<void>(resolve => { settled = resolve })
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, value) => hash(value), execute: async () => {
    const round = ++executions, context = currentModelRequestContext()!
    const request = beginTextRequest({ request_bytes: 12, estimated_input_tokens: 5, reserved_output_tokens: 10 })
    context.onDispatch?.({ request_id: `late-round-${round}`, request_bytes: 12 })
    if (round === 1) await gate // Reproduce a provider that ignores cancellation.
    request.complete({ input_tokens: 4, output_tokens: 3 })
    context.onMetrics?.({ request_id: `late-round-${round}`, input_tokens: 4, output_tokens: 3, delivery: 'completed' })
    if (round === 1) settled()
    return { ...projection, directing_review: { status: 'passed' as const, repaired: false, issues: [] } }
  } })
  const stored = () => JSON.parse(one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?',
    projectId, `storyboard-planning-task:${id}`)!.payload)
  try {
    tasks.start(projectId, input, id)
    await tasks.cancel(projectId, id)
    assert.equal(tasks.read(projectId, id).status, 'cancelled')
    tasks.resume(projectId, id)
    await tasks.wait(projectId, id)
    const successful = stored()
    assert.equal(successful.snapshot.status, 'succeeded')
    assert.equal(successful.steps[storyboardPlanningBudgetKey].usage.requests, 2)
    release(); await lateSettlement; await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual(stored(), successful, 'the old scope must not replace the newly parsed durable task record')
    assert.equal(tasks.read(projectId, id).status, 'succeeded')
    const observed = one<{ state: string; usage: string }>('SELECT state,usage FROM model_request_tasks WHERE id=?', `storyboard:${id}`)!
    assert.equal(observed.state, 'succeeded')
    const usage = JSON.parse(observed.usage)
    assert.equal(usage.requests, 2); assert.equal(usage.input_tokens, 4); assert.equal(usage.output_tokens, 3)
    assert.equal(usage.uncertain_requests, 1, 'the abandoned reservation stays conservative until explicitly recoverable')
    const lateAttempt = one<{ state: string; metrics: string }>('SELECT state,metrics FROM model_request_attempts WHERE task_id=? AND id=?',
      `storyboard:${id}`, 'late-round-1')!
    assert.equal(lateAttempt.state, 'settled', 'late exact usage can settle its own attempt without replacing the resumed task')
    assert.equal(JSON.parse(lateAttempt.metrics).input_tokens, 4)
  } finally { release(); await tasks.close() }
})

test('dialogue source errors persist typed scene, shot, field and reference coordinates', async () => {
  const projectId = await project(), requestId = randomUUID()
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, input) => hash(input), execute: async () => {
    throw Object.assign(new Error('台词引用属于其他场次'), { code: 'dialogue_ref_wrong_scene', statusCode: 422, retryable: false,
      scene_id: 'scene-a', shot_id: 'shot-b', field_path: 'scenes.0.shots.1.audio_plan.speech.0.source_ref', ref_id: 'ds_ab12', correction_error_code: 'model_field_contract' })
  } })
  try {
    const task = tasks.start(projectId, { source: 'dialogue' }, requestId)
    await until(() => tasks.read(projectId, task.id).status === 'failed')
    const error = tasks.read(projectId, task.id).error!
    assert.equal(error.failure_type, 'dialogue_ref_wrong_scene')
    assert.equal(error.code, 'dialogue_ref_wrong_scene')
    assert.equal(error.correction_error_code, 'model_field_contract')
    assert.equal(error.scene_id, 'scene-a'); assert.equal(error.shot_id, 'shot-b')
    assert.equal(error.field_path, 'scenes.0.shots.1.audio_plan.speech.0.source_ref'); assert.equal(error.ref_id, 'ds_ab12')
    await assert.rejects(tasks.wait(projectId, task.id), (issue: any) => issue.code === 'dialogue_ref_wrong_scene' && issue.field_path === error.field_path)
  } finally { await tasks.close() }
})


test('failed outline relation correction persists five-shot checkpoint and refuses task resume after restart', async () => {
  const { z } = await import('zod')
  const { ensureStoryboardOutlineQuality } = await import('../src/modules/storyboard/storyboard-outline-quality.js')
  const outline = { scenes: [{ scene_id: 'fixture-scene', scene_duration: 30, scene_direction: {},
    shots: Array.from({ length: 5 }, (_, index) => ({ shot_id: `shot-${index}`, title: `镜头${index + 1}`, duration: 6,
      prompt: '动作', start_state: '起点', end_state: '终点', cut_note: '接镜' })) }] }
  const schema = z.object({ scenes: z.array(z.object({ scene_id: z.string(), scene_duration: z.number(), scene_direction: z.object({}),
    shots: z.array(z.object({ shot_id: z.string(), title: z.string(), duration: z.number(), prompt: z.string(), start_state: z.string(), end_state: z.string(), cut_note: z.string() })) })) })
  const calls: string[] = [], projectId = await project(), id = randomUUID()
  const options = { identity: (_projectId: string, input: unknown) => hash(input),
    execute: async (_projectId: string, _input: unknown, control: import('../src/modules/storyboard/storyboard-planning-tasks.js').StoryboardPlanningControl) => {
      control.stage('generating')
      control.retain('storyboard_batches:v1:initial:isolated:outline', outline)
      await ensureStoryboardOutlineQuality({ outline, outlineKey: 'storyboard_batches:v1:initial:isolated:outline', schema, validate() {}, control, context: {},
        generate: async (_prompt, contract) => {
          calls.push(contract!.name)
          if (contract!.name === 'storyboard_outline_relation_correction') return JSON.stringify({ repairs: { issue_0: { relation_id: 'unresolved' } } })
          return JSON.stringify({ issues: [{ code: 'action_mismatch', severity: 'warning', scene_id: 'fixture-scene', shot_index: 0,
            related_scene_id: 'fixture-scene', related_shot_index: 3, message: '交接不明', evidence: '终点', repair: '确认关联' }] })
        } })
      return projection
    } }
  const first = createStoryboardPlanningTasks(options)
  first.start(projectId, { source: 'five-shot-local-fixture' }, id)
  await until(() => first.read(projectId, id).status === 'failed')
  const failed = first.read(projectId, id)
  assert.equal(failed.can_resume, false)
  assert.equal(failed.error?.code, 'storyboard_outline_relation_correction_failed')
  assert.equal(failed.error?.field_path, 'issues[0].related_shot_index')
  assert.deepEqual(failed.outline_checkpoint?.scenes, [{ scene_id: 'fixture-scene', shot_count: 5, scene_duration: 30, shot_duration_sum: 30 }])
  await first.close()
  const second = createStoryboardPlanningTasks(options)
  try {
    assert.equal(second.read(projectId, id).can_resume, false)
    assert.throws(() => second.resume(projectId, id))
    assert.deepEqual(calls, ['storyboard_outline_review', 'storyboard_outline_relation_correction'])
    const stored = JSON.parse(one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?',
      projectId, `storyboard-planning-task:${id}`)!.payload)
    assert.deepEqual(stored.steps['storyboard_batches:v1:initial:isolated:outline'], outline)
    assert.ok(Object.keys(stored.steps).some(key => key.endsWith(':relation_rejected')))
  } finally { await second.close() }
})


test('structural validator failure has a typed location and retains both private responses without permitting repeat resume', async () => {
  const { z } = await import('zod')
  const { generateStructuredOutput } = await import('../src/modules/generation/model-output.js')
  const schema = z.object({ scene_duration: z.number(), title: z.string().trim() }).strict()
  const original = { scene_duration: '30', title: ' 原标题 ' }, patch = { repairs: { repair_0: 30 } }
  const projectId = await project(), id = randomUUID(), key = 'storyboard_batches:v1:initial:typed:structured_output:v1'
  let calls = 0
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, input) => hash(input), execute: async (_projectId, _input, control) => {
    control.stage('generating')
    const checkpoint: import('../src/modules/generation/model-output.js').StructuredOutputCheckpoint = {}
    await generateStructuredOutput('structural_task_fixture', schema, async () => JSON.stringify(++calls === 1 ? original : patch), 'fixture', {
      structuralRepair: true, checkpoint, freezeCorrection: true, persistCheckpoint: () => control.retain(key, structuredClone(checkpoint)),
      stopOnBusinessError: true, validate(value) { value.title = 'unauthorized business rewrite' },
    })
    return projection
  } })
  try {
    tasks.start(projectId, { fixture: 'structural-mutation' }, id)
    await until(() => tasks.read(projectId, id).status === 'failed')
    const failed = tasks.read(projectId, id)
    assert.equal(failed.error?.code, 'structural_validator_outside_targets')
    assert.equal(failed.error?.failure_type, 'invalid_business')
    assert.equal(failed.error?.field_path, '$.title')
    assert.equal(failed.can_resume, false)
    assert.throws(() => tasks.resume(projectId, id)); assert.equal(calls, 2)
    const stored = JSON.parse(one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?',
      projectId, `storyboard-planning-task:${id}`)!.payload)
    assert.deepEqual(JSON.parse(stored.steps[key].original_raw), original)
    assert.deepEqual(JSON.parse(stored.steps[key].correction.raw), patch)
    assert.equal(stored.steps[key].structural_repair.changes.at(-1).source, 'business_validation')
  } finally { await tasks.close() }
})


test('legacy untyped boundary failures are read as unattributed and cannot launch another outline', async () => {
  const projectId = await project(), id = randomUUID()
  let executions = 0
  const tasks = createStoryboardPlanningTasks({ identity: (_projectId, input) => hash(input), execute: async () => {
    executions++; throw new Error('定向修复改变了授权目标之外的字段，结果未采用')
  } })
  try {
    tasks.start(projectId, { fixture: 'legacy-structural-failure' }, id)
    await until(() => tasks.read(projectId, id).status === 'failed')
    const row = one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?',
      projectId, `storyboard-planning-task:${id}`)!
    const stored = JSON.parse(row.payload)
    stored.snapshot.can_resume = true; stored.snapshot.error.failure_type = 'unknown'; delete stored.snapshot.error.code
    run('UPDATE script_step_checkpoints SET payload=? WHERE project_id=? AND namespace=?', JSON.stringify(stored), projectId, `storyboard-planning-task:${id}`)
    const before = one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?', projectId, `storyboard-planning-task:${id}`)!.payload
    const view = tasks.read(projectId, id)
    assert.equal(view.error?.failure_type, 'invalid_business')
    assert.equal(view.error?.code, 'structural_boundary_unattributed')
    assert.equal(view.can_resume, false)
    assert.throws(() => tasks.resume(projectId, id), /结构纠正已停止/)
    assert.equal(executions, 1)
    assert.equal(one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?', projectId, `storyboard-planning-task:${id}`)!.payload, before,
      'legacy compatibility reads never rewrite the original persisted task')
  } finally { await tasks.close() }
})


test('outline evidence correction retains private audit on success and refuses failed correction resume after restart', async t => {
  const { z } = await import('zod')
  const { ensureStoryboardOutlineQuality } = await import('../src/modules/storyboard/storyboard-outline-quality.js')
  for (const success of [true, false]) await t.test(success ? 'success audit' : 'failed no replay', async () => {
    const outline = { scenes: [{ scene_id: 'scope-fixture', scene_duration: 35, scene_direction: {},
      shots: Array.from({ length: 6 }, (_, index) => ({ shot_id: `scope-${index}`, title: `镜头${index + 1}`, duration: index === 5 ? 5 : 6,
        prompt: '动作' + index, start_state: '起点' + index, end_state: index === 2 || index === 5 ? '交接完成' : '终点' + index, cut_note: '接镜' + index })) }] }
    const schema = z.object({ scenes: z.array(z.object({ scene_id: z.string(), scene_duration: z.number(), scene_direction: z.object({}),
      shots: z.array(z.object({ shot_id: z.string(), title: z.string(), duration: z.number(), prompt: z.string(), start_state: z.string(), end_state: z.string(), cut_note: z.string() })) })) })
    const report = { issues: [{ code: 'action_mismatch', severity: 'warning', scene_id: 'scope-fixture', shot_index: 2,
      related_scene_id: 'scope-fixture', related_shot_index: 1, message: '确认状态', evidence: '交接完成', repair: '确认终点',
      evidence_refs: [{ scene_id: 'scope-fixture', shot_index: 5, field: 'end_state', quote: '交接完成' }] }] }
    const calls: string[] = [], projectId = await project(), id = randomUUID(), outlineKey = 'storyboard_batches:v1:initial:evidence:outline'
    const options = { identity: (_projectId: string, input: unknown) => hash(input),
      execute: async (_projectId: string, _input: unknown, control: import('../src/modules/storyboard/storyboard-planning-tasks.js').StoryboardPlanningControl) => {
        control.stage('generating'); control.retain(outlineKey, outline)
        await ensureStoryboardOutlineQuality({ outline, outlineKey, schema, validate() {}, control, context: {},
          generate: async (_prompt, contract) => {
            calls.push(contract!.name)
            return contract!.name === 'storyboard_outline_evidence_correction'
              ? JSON.stringify({ repairs: { issue_0: { choice_id: success ? 'choice_0' : 'unresolved' } } }) : JSON.stringify(report)
          } })
        return { ...projection, directing_review: { status: 'passed' as const, repaired: false, issues: [] } }
      } }
    const first = createStoryboardPlanningTasks(options)
    try {
      first.start(projectId, { source: 'six-shot-scope-fixture' }, id)
      await until(() => ['succeeded', 'failed'].includes(first.read(projectId, id).status))
      const snapshot = first.read(projectId, id)
      assert.equal(snapshot.status, success ? 'succeeded' : 'failed')
      assert.equal(snapshot.can_resume, false)
      if (!success) {
        assert.equal(snapshot.error?.code, 'storyboard_outline_evidence_correction_failed')
        assert.equal(snapshot.error?.field_path, 'issues[0].evidence_refs[0]')
        assert.deepEqual(snapshot.outline_checkpoint?.scenes, [{ scene_id: 'scope-fixture', scene_duration: 35, shot_count: 6, shot_duration_sum: 35 }])
      }
      const saved = JSON.parse(one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?',
        projectId, `storyboard-planning-task:${id}`)!.payload)
      const rejectedKey = Object.keys(saved.steps).find(key => key.endsWith(':relation_rejected'))!
      assert.deepEqual(saved.steps[rejectedKey].report, report)
      const rawKey = Object.keys(saved.steps).find(key => key.includes(':quality:v1:') && key.endsWith(':structured_output:v1'))!
      assert.equal(saved.steps[rawKey].original_raw || saved.steps[rawKey].raw, JSON.stringify(report))
      assert.equal(saved.steps[rejectedKey.replace(':relation_rejected', ':relation_correction')].status, success ? 'completed' : 'failed')
      assert.ok(saved.steps['storyboard_task_budget:v1'])
      if (!success) assert.deepEqual(saved.steps[outlineKey], outline)
    } finally { await first.close() }
    const second = createStoryboardPlanningTasks(options)
    try {
      assert.equal(second.read(projectId, id).can_resume, false)
      if (success) assert.equal(second.resume(projectId, id).status, 'succeeded', 'completed task returns its existing result')
      else assert.throws(() => second.resume(projectId, id))
      assert.deepEqual(calls, ['storyboard_outline_review', 'storyboard_outline_evidence_correction'])
    } finally { await second.close() }
  })
})

test('outline recheck unknown outcome projects precise stages from legacy and current durable checkpoints without replay', async t => {
  const { readFile } = await import('node:fs/promises')
  const { storyboardValueSignature } = await import('../src/modules/storyboard/storyboard-review-scope.js')
  const syntheticOutline = { scenes: [{ scene_id: 'legacy-recheck', scene_duration: 35,
    shots: Array.from({ length: 4 }, (_, i) => ({ duration: i === 3 ? 8 : 9 })) }] }
  const outlineKey = 'storyboard_batches:v1:initial:recheck:outline', quality = `${outlineKey}:quality:v1:${storyboardValueSignature(syntheticOutline)}`
  const cases: Array<{ name: string; input?: unknown; steps: Record<string, unknown>; snapshot?: Partial<StoryboardPlanningTask> }> = [{
    name: 'synthetic legacy shape', steps: { [outlineKey]: syntheticOutline, [quality + ':report']: { issues: [] },
      [quality + ':repair']: syntheticOutline, [quality + ':recheck:structured_output:v1']: { input_hash: 'a'.repeat(64), initial_started: { input_hash: 'a'.repeat(64) } } },
  }]
  if (process.env.STORYBOARD_RECHECK_FIXTURE) {
    const real = JSON.parse(await readFile(process.env.STORYBOARD_RECHECK_FIXTURE, 'utf8'))
    cases.push({ name: 'private real checkpoint copy', input: real.input, steps: real.steps, snapshot: real.snapshot })
  }
  for (const fixture of cases) await t.test(fixture.name, async () => {
    const projectId = await project(), id = randomUUID(), input = fixture.input || { source: 'legacy-recheck' }, inputKey = hash(input)
    const state = { version: 1, input, request_ids: [id], steps: fixture.steps, snapshot: {
      ...fixture.snapshot, id, project_id: projectId, input_key: inputKey, status: 'failed', stage: 'generating',
      started_at: Date.now(), updated_at: Date.now(), active_duration_ms: 1000, stage_duration_ms: 1000,
      timings: { generating: 1000 }, can_resume: true, recovery_budget: 2,
      progress: { phase: 'outline', completed_shots: 0, total_shots: 0 },
      error: { stage: 'generating', message: '模型接口连接中断，未获得完整响应。', failure_type: 'transport', code: 'connection_error' },
    } }
    const payload = JSON.stringify(state), namespace = `storyboard-planning-task:${id}`
    run('INSERT INTO script_step_checkpoints VALUES (?,?,?,?,?)', projectId, namespace, inputKey, payload, new Date().toISOString())
    let calls = 0
    const options = { identity: (_projectId: string, value: unknown) => hash(value), execute: async () => { calls++; return projection } }
    const first = createStoryboardPlanningTasks(options)
    try {
      const view = first.read(projectId, id)
      assert.equal(view.stage, 'rechecking'); assert.equal(view.error!.stage, 'rechecking')
      assert.equal(view.stage_duration_ms, 0, 'do not invent a historical split of generation timings')
      assert.equal(view.can_resume, false)
      assert.equal(view.outline_checkpoint!.stage, 'rechecking'); assert.equal(view.outline_checkpoint!.delivery_pending, true)
      assert.equal(view.outline_checkpoint!.scenes.reduce((sum, scene) => sum + scene.shot_count, 0), 4)
      assert.equal(view.outline_checkpoint!.scenes.reduce((sum, scene) => sum + scene.shot_duration_sum, 0), 35)
      assert.throws(() => first.resume(projectId, id), /交付状态尚未确认/)
      assert.equal(calls, 0)
      assert.equal(one<{ payload: string }>('SELECT payload FROM script_step_checkpoints WHERE project_id=? AND namespace=?', projectId, namespace)!.payload, payload,
        'legacy stage correction is read-only; original paid outputs and diagnosis remain intact')
    } finally { await first.close() }
    const second = createStoryboardPlanningTasks(options)
    try { assert.equal(second.read(projectId, id).stage, 'rechecking'); assert.throws(() => second.resume(projectId, id)); assert.equal(calls, 0) }
    finally { await second.close() }
  })
})
