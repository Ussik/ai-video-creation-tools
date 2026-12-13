import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const directory = await mkdtemp(join(tmpdir(), 'storyboard-plan-credential-migration-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
const { initDb, db, run } = await import('../src/infrastructure/database/db.js')
initDb()
run("INSERT INTO projects(id,name,created_at,updated_at) VALUES('project','凭据迁移','now','now')")
run("INSERT INTO providers(id,name,adapter,base_url,created_at) VALUES('provider','模型供应商','http','https://model.invalid/v1','now')")
run("INSERT INTO models(id,provider_id,name,remote_id,modality,protocol,settings,enabled) VALUES('reviewer','provider','文本','mock','text','chat_completions','{}',1)")
// Database created by the first credential version had no model binding.
run(`CREATE TABLE storyboard_plan_credentials (
  id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  candidate_signature TEXT NOT NULL, source_signature TEXT NOT NULL, target_signature TEXT NOT NULL,
  target TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, report TEXT NOT NULL, model_id TEXT NOT NULL,
  created_at TEXT NOT NULL)`)
const { findStoryboardCredential, readStoryboardCredential, retainStoryboardCredential, storyboardTargetDifference,
  storyboardTargetSignature } = await import('../src/modules/storyboard/storyboard-plan-credential.js')
const { storyboardValueSignature } = await import('../src/modules/storyboard/storyboard-review-scope.js')
after(async () => { db.close(); await rm(directory, { recursive: true, force: true }) })

const target = { version: 1 as const, scene_ids: ['scene'], scene_durations: { scene: 8 },
  source_fingerprints: { scene: 'source-fingerprint' }, old_shots: [{ scene_id: 'scene', shot_ids: [] }],
  mode: 'update' as const, duration_mode: 'preserve' as const, target_duration: null, source_signature: 'source-signature' }
const candidate = { scenes: [{ scene_id: 'scene', scene_duration: 8, shots: [{ title: '镜头', duration: 8 }] }] }
const legacyId = 'legacy-credential'
run(`INSERT INTO storyboard_plan_credentials
  (id, project_id, candidate_signature, source_signature, target_signature, target, kind, status, report, model_id, created_at)
  VALUES (?,?,?,?,?,?,?,?,?,?,?)`, legacyId, 'project', storyboardValueSignature(candidate), target.source_signature,
storyboardTargetSignature(target), JSON.stringify(target), 'draft', 'not_reviewed', '{}', 'reviewer', 'now')

test('an old credential table gains the hashed model signature and keeps its history readable', () => {
  // The first credential read performs the lazy schema upgrade.
  const legacy = findStoryboardCredential('project', legacyId)
  assert.ok(legacy)
  const columns = db.pragma('table_info(storyboard_plan_credentials)') as Array<{ name: string }>
  assert.ok(columns.some(column => column.name === 'model_signature'), 'migration adds the column')
  assert.equal(legacy.model_signature, '', 'old rows stay explicitly unbound')
  assert.ok(readStoryboardCredential({ projectId: 'project', credentialId: legacyId, candidate, target }),
    'old history remains usable through the legacy path')
})

test('a new credential stores only the model signature and invalidates when model settings change', () => {
  const current = retainStoryboardCredential({ projectId: 'project', candidate, target, kind: 'draft',
    status: 'not_reviewed', report: {}, modelId: 'reviewer' })
  assert.match(current.model_signature, /^[a-f0-9]{64}$/)
  assert.ok(readStoryboardCredential({ projectId: 'project', credentialId: current.credential_id, candidate, target }))
  const row = db.prepare('SELECT * FROM storyboard_plan_credentials WHERE id=?').get(current.credential_id) as Record<string, unknown>
  assert.equal(Object.hasOwn(row, 'key_ciphertext'), false, 'raw provider material is never stored')
  assert.doesNotMatch(JSON.stringify(row), /temperature/, 'raw model settings are never stored')
  run("UPDATE models SET settings=? WHERE id='reviewer'", JSON.stringify({ temperature: 0.9 }))
  assert.throws(() => readStoryboardCredential({ projectId: 'project', credentialId: current.credential_id, candidate, target }),
    (error: unknown) => (error as { code?: string }).code === 'storyboard_model_changed')
  // Old unbound history is not retroactively invalidated by the same change.
  assert.ok(readStoryboardCredential({ projectId: 'project', credentialId: legacyId, candidate, target }))
})

test('a changed target video model is reported as a target constraint change', () => {
  const difference = storyboardTargetDifference({ ...target, target_video_model: 'old-video-signature' },
    { ...target, target_video_model: 'new-video-signature' })
  assert.deepEqual(difference, { code: 'storyboard_target_model_changed',
    message: '原规划的目标视频模型已变化，请重新规划后保存。' })
})
