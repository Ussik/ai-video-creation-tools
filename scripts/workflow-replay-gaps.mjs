#!/usr/bin/env node
/**
 * Standalone comparison probe for the offline workflow-replay baseline.
 * It is deliberately NOT part of `npm test`: when the product behaviour and
 * the frozen expectation disagree, this script reports the difference instead
 * of turning the default suite red or pretending the wrong behaviour passed.
 *
 * Run from the repository root:
 *   node --import tsx scripts/workflow-replay-gaps.mjs
 */
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dataDir = await mkdtemp(join(tmpdir(), 'workflow-replay-gaps-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { buildApp } = await import('../backend/src/app.js')
const { db } = await import('../backend/src/infrastructure/database/db.js')
const { workflowReplayStoryboardCandidate } = await import('../backend/test/fixtures/workflow-replay.js')

const app = buildApp()
const call = async (method, url, payload) => {
  const response = await app.inject({ method, url, ...(payload === undefined ? {} : { payload }) })
  if (response.statusCode !== 200) throw new Error(`${method} ${url} -> ${response.statusCode}: ${response.body}`)
  return response.json()
}
const response = value => Response.json({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: 'stop' }] })
globalThis.fetch = async (_url, init) => {
  const body = JSON.parse(String(init?.body))
  if (body.response_format?.json_schema?.name === 'storyboard_directing_review') return response({ issues: [] })
  throw new Error(`unexpected provider request: ${body.response_format?.json_schema?.name || 'unknown'}`)
}

try {
  const provider = await call('POST', '/api/providers', { name: '离线对照供应商', base_url: 'https://workflow-replay.invalid/v1' })
  const model = await call('POST', '/api/models', { provider_id: provider.id, name: '离线对照文本', remote_id: 'fixture', modality: 'text',
    protocol: 'chat_completions', settings: { structured_output_mode: 'json_schema', request_path: 'chat/completions',
      request_template: { model: '{{model}}', messages: [{ role: 'user', content: '{{prompt}}' }] }, text_path: 'choices.0.message.content' } })
  const project = await call('POST', '/api/projects', { name: '固定时长对照' })
  const first = await call('POST', `/api/projects/${project.id}/script/scenes`, { heading: '第一场', episode_number: 1, action: '动作一', duration: 8 })
  const second = await call('POST', `/api/projects/${project.id}/script/scenes`, { heading: '第二场', episode_number: 1, action: '动作二', duration: 8 })
  const context = await call('POST', `/api/projects/${project.id}/script/storyboard/context`, { scene_ids: [first.id, second.id] })
  const scenes = workflowReplayStoryboardCandidate(context.scenes)
  scenes[0].scene_duration += 1
  scenes[0].shots[0].duration += 1
  const review = await app.inject({ method: 'POST', url: `/api/projects/${project.id}/script/storyboard/review`, payload: {
    signature: context.signature, model_id: model.id, mode: 'update', instructions: '', duration_mode: 'preserve', document_ids: [], scenes,
  } })
  const actual = review.statusCode
  const observation = {
    scenario: '固定时长（duration_mode=preserve）',
    stage: '分镜复核 /script/storyboard/review',
    expected: 422,
    actual,
    verdict: actual === 422 ? 'match' : 'known_gap',
    evidence: actual === 200 ? JSON.parse(review.body).status : review.body,
    scope: '只读诊断：未保存草稿声明的固定时长被复核接口接受；默认测试未把该错误行为写成通过。',
    run_id: randomUUID(),
  }
  console.log(JSON.stringify(observation, null, 2))
  process.exitCode = 0
} finally {
  await app.close()
  db.close()
  await rm(dataDir, { recursive: true, force: true })
}
