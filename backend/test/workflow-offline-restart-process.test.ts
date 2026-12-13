import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { after, test } from 'node:test'

const execFileAsync = promisify(execFile)
const dataDir = await mkdtemp(join(tmpdir(), 'workflow-replay-restart-process-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { buildApp } = await import('../src/app.js')
const { db } = await import('../src/infrastructure/database/db.js')
const { uploadWorkflowReplaySource, waitForWorkflowReplayAnalysis } = await import('./fixtures/workflow-replay.js')
const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
const childScript = join(repoRoot, 'backend', 'test', 'fixtures', 'workflow-replay-restart-child.mjs')
const sourceText = '第1集\n1-1 夜 外 街口\n林晚走来。\n'
after(async () => { await rm(dataDir, { recursive: true, force: true }) })

async function call(instance: Awaited<ReturnType<typeof buildApp>>, method: 'GET' | 'POST', url: string, payload?: unknown) {
  const result = await instance.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
  assert.equal(result.statusCode, 200, result.body)
  return result.json() as any
}
test('a separate process reusing the same database sees zero new dispatch for an unknown analysis request', async t => {
  const app = buildApp()
  let dispatches = 0
  t.mock.method(globalThis, 'fetch', async () => { dispatches++; throw new TypeError('connection closed after dispatch') })
  try {
    const project = await call(app, 'POST', '/api/projects', { name: '独立进程未知恢复' })
    const provider = await call(app, 'POST', '/api/providers', { name: '独立进程供应商', base_url: 'https://restart.invalid/v1' })
    const model = await call(app, 'POST', '/api/models', { provider_id: provider.id, name: '独立进程文本', remote_id: 'fixture', modality: 'text', protocol: 'chat_completions',
      settings: { structured_output_mode: 'json_schema', request_path: 'chat/completions',
        request_template: { model: '{{model}}', messages: [{ role: 'user', content: '{{prompt}}' }] }, text_path: 'choices.0.message.content' } })
    await uploadWorkflowReplaySource(app, project.id, sourceText, model.id)
    const source = await waitForWorkflowReplayAnalysis(app, project.id)
    assert.equal(source.analysis.status, 'failed')
    assert.equal(dispatches, 1)
    await app.close()
    db.close()

    const { stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', childScript, project.id, model.id, source.updated_at], {
      cwd: repoRoot, env: { ...process.env, VIDEO_STUDIO_DATA_DIR: dataDir }, maxBuffer: 2 * 1024 * 1024, timeout: 30_000,
    })
    const observation = JSON.parse(stdout.trim().split('\n').at(-1)!)
    assert.equal(observation.sourceStatus, 'failed')
    assert.equal(observation.recoveryStatus, 200)
    assert.equal(observation.recoveryUnknown, true)
    assert.equal(observation.retryStatus, 409)
    assert.equal(observation.retryCode, 'source_request_unknown')
    assert.equal(observation.dispatches, 0, 'the child process must not dispatch a new model request')
    assert.equal(observation.requests, 1)
    assert.equal(observation.attempts, 1)
    assert.equal(observation.runs, 1)
    assert.equal(observation.completedTasks, 0, 'an observed failure is not a completed business task')
  } finally {
    if (app.server.listening) await app.close()
  }
})
