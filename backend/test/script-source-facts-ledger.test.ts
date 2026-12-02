import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

const dataDir = await mkdtemp(join(tmpdir(), 'studio-source-facts-ledger-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { db, initDb, newId, now, run } = await import('../src/infrastructure/database/db.js')
const ledger = await import('../src/modules/script/source-analysis-task-ledger.js')
const { initSourceModelRecovery, sourceModelRecovery } = await import('../src/modules/script/source-model-recovery.js')
const { notifyTextRequest } = await import('../src/infrastructure/providers/text-request-plan.js')
const { createScriptSourceFactWorkflow } = await import('../src/modules/script/script-source-facts.js')
initDb()
ledger.initSourceAnalysisTaskLedger()
initSourceModelRecovery()
after(async () => { db.close(); await rm(dataDir, { recursive: true, force: true }) })

function project() {
  const id = newId(), stamp = now()
  run('INSERT INTO projects (id,name,created_at,updated_at) VALUES (?,?,?,?)', id, 'source facts ledger', stamp, stamp)
  return id
}

function state(projectId: string, runId: string, sourceVersion: string) {
  return { id: runId, project_id: projectId, source_version: sourceVersion, model_id: 'synthetic', configuration_hash: 'config-v1',
    story_work: { input_hash: 'story-input-v1', tasks: [] }, sections: [{ offset: 0, length: 7, events: [], characters: [] }],
    story_fact_policy: 'evidence-first' } as any
}

test('fact verification closes through the ledger and an exact response replays across runs', async () => {
  const projectId = project(), sourceVersion = 'facts-source-v1'
  const sourceRevisionId = ledger.createSourceRevision({ projectId, sourceRef: { source_version: sourceVersion },
    extractedText: '林舟是顾问。', parserVersion: 'extract-v1' })
  const firstRun = ledger.createAnalysisRun({ projectId, sourceRevisionId, config: { model: 'synthetic' }, parserVersion: 'extract-v1',
    promptVersion: 'prompt-v1', schemaVersion: 'schema-v1', validatorVersion: 'validator-v1' })
  const firstState = state(projectId, firstRun, sourceVersion)
  let posts = 0
  const makeGenerate = (runId: string) => {
    const recovered = sourceModelRecovery(projectId, runId, { source: 'facts-ledger-test', model: 'synthetic' },
    async (_project, _model, _prompt, contract) => {
      posts++
      notifyTextRequest('dispatch', { request_id: `facts-provider-${posts}`, delivery: 'unknown' })
      notifyTextRequest('metrics', { request_id: `facts-provider-${posts}`, delivery: 'completed' })
      assert.equal(contract?.name, 'script_source_story_fact_verify')
      const factId = firstState.story_facts[0].id
      return JSON.stringify({ verdicts: [{ id: factId, verdict: 'supported', units: [0], reason: '原文直接说明身份' }] })
    }, { ordinaryStoryDispatch: () => true })
    return Object.assign((prompt: string, contract: any, context: any) =>
      recovered(projectId, 'synthetic', prompt, contract, context?.signal || new AbortController().signal), {
        readCompleted: (prompt: string, contract: any) => recovered.readCompleted?.(projectId, 'synthetic', prompt, contract, new AbortController().signal),
      })
  }
  const evidence = { roleReferences: () => [], locateRole: () => undefined, supports: () => false,
    issue: () => ({ details: {} }), explicitAliasSection: () => undefined, coversDirectoryName: () => false } as any
  const firstWorkflow = createScriptSourceFactWorkflow(firstState, '林舟是顾问。', makeGenerate(firstRun), () => {}, new AbortController().signal,
    () => false, evidence)
  const character = { name: '林舟', aliases: [], roles: [{ text: '顾问', section_ids: [0] }], section_ids: [0], description: '' }
  const projected = await firstWorkflow.roles([character], 'characters:0', new Map())
  assert.equal(projected[0]!.roles?.[0]?.text, '顾问')
  const firstTasks = db.prepare("SELECT id,status,task_key FROM analysis_tasks WHERE run_id=? AND kind='fact_verify'").all(firstRun) as Array<{ id: string; status: string; task_key: string }>
  assert.equal(firstTasks.length, 1)
  assert.equal(firstTasks[0]!.status, 'ready')
  assert.equal(ledger.committedAnalysisArtifact(firstTasks[0]!.id)?.artifact_type, 'fact_verify')
  assert.equal(posts, 1)

  const nextRun = ledger.createAnalysisRun({ projectId, sourceRevisionId, config: { model: 'synthetic', continuation: true }, parserVersion: 'extract-v1',
    promptVersion: 'prompt-v1', schemaVersion: 'schema-v1', validatorVersion: 'validator-v2' })
  const nextState = state(projectId, nextRun, sourceVersion)
  const nextWorkflow = createScriptSourceFactWorkflow(nextState, '林舟是顾问。', makeGenerate(nextRun), () => {}, new AbortController().signal,
    () => false, evidence)
  await nextWorkflow.roles([character], 'characters:0', new Map())
  const nextTasks = db.prepare("SELECT id,status FROM analysis_tasks WHERE run_id=? AND kind='fact_verify'").all(nextRun) as Array<{ id: string; status: string }>
  assert.equal(nextTasks[0]!.status, 'ready')
  assert.equal(posts, 1)
})

test('fact supplement commits only after its source gap is verified', async () => {
  const projectId = project(), sourceVersion = 'supplement-source-v1'
  const sourceRevisionId = ledger.createSourceRevision({ projectId, sourceRef: { source_version: sourceVersion },
    extractedText: '林舟回家。', parserVersion: 'extract-v1' })
  const runId = ledger.createAnalysisRun({ projectId, sourceRevisionId, config: { model: 'synthetic' }, parserVersion: 'extract-v1',
    promptVersion: 'prompt-v1', schemaVersion: 'schema-v1', validatorVersion: 'validator-v1' })
  const analysis = state(projectId, runId, sourceVersion)
  analysis.sections[0].events = [{ summary: '林舟回家。', evidence: { offset: 0, quote: '林舟回家。' } }]
  const generate = sourceModelRecovery(projectId, runId, { source: 'facts-supplement-test', model: 'synthetic' },
    async (_project, _model, prompt, contract) => {
      const factId = analysis.story_facts[0].id
      notifyTextRequest('dispatch', { request_id: `supplement-provider-${contract?.name}`, delivery: 'unknown' })
      notifyTextRequest('metrics', { request_id: `supplement-provider-${contract?.name}`, delivery: 'completed' })
      if (contract?.name === 'script_source_story_fact_supplement') {
        return JSON.stringify({ events: [{ id: factId, summary: '林舟回家。', units: [0] }] })
      }
      assert.match(prompt, /covered_by/)
      return JSON.stringify({ verdicts: [{ id: factId, verdict: 'supported', units: [0], covered_by: 0, reason: '原文支持补充事件' }] })
    }, { ordinaryStoryDispatch: () => true })
  const structured = Object.assign((prompt: string, contract: any, context: any) =>
    generate(projectId, 'synthetic', prompt, contract, context?.signal || new AbortController().signal), {
      readCompleted: (prompt: string, contract: any) => generate.readCompleted?.(projectId, 'synthetic', prompt, contract, new AbortController().signal),
    })
  const evidence = { roleReferences: () => [], locateRole: () => undefined, supports: () => false,
    issue: () => ({ details: {} }), explicitAliasSection: () => undefined, coversDirectoryName: () => false } as any
  const workflow = createScriptSourceFactWorkflow(analysis, '林舟回家。', structured, () => {}, new AbortController().signal, () => false, evidence)
  const timeline = await workflow.timeline([], 'timeline:0', [0])
  assert.equal(timeline.length, 1)
  const tasks = db.prepare("SELECT id,task_key,status FROM analysis_tasks WHERE run_id=? AND kind IN ('fact_verify','fact_supplement') ORDER BY task_key").all(runId) as Array<{ id: string; task_key: string; status: string }>
  assert.equal(tasks.length, 2)
  assert.ok(tasks.every(task => task.status === 'ready'))
  const supplement = tasks.find(task => task.task_key.startsWith('fact_supplement:'))!
  const artifact = ledger.committedAnalysisArtifact(supplement.id)
  assert.ok(artifact)
  assert.equal(JSON.parse(artifact.value).events[0].summary, '林舟回家。')
})
