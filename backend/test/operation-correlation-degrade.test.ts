import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import Fastify from 'fastify'

const dataDir = await mkdtemp(join(tmpdir(), 'operation-correlation-degrade-'))
process.env.VIDEO_STUDIO_DATA_DIR = dataDir
const { db, initDb, now } = await import('../src/infrastructure/database/db.js')
initDb()
// A conflicting view makes the additive table creation fail before any row can
// be written. The business route must still execute and respond normally.
db.exec('CREATE VIEW operation_correlations AS SELECT 1 AS id')
const { registerOperationCorrelation, listOperationCorrelations } = await import('../src/modules/observability/operation-correlation.js')
after(async () => { db.close(); await rm(dataDir, { recursive: true, force: true }) })

test('table creation failure degrades correlation to no-op without changing the business response', async () => {
  const app = Fastify(); registerOperationCorrelation(app)
  app.post('/api/projects/:id/script/storyboard/commit', async () => ({ shots: [], replayed: false }))
  const project = `degrade-${Math.random().toString(36).slice(2)}`
  db.prepare('INSERT INTO projects (id,name,brief,ratio,created_at,updated_at) VALUES (?,?,?,?,?,?)').run(project, project, '', '16:9', now(), now())
  try {
    const response = await app.inject({ method: 'POST', url: `/api/projects/${project}/script/storyboard/commit`, headers: { 'x-ai-operation-id': 'degraded-operation' }, payload: { request_id: 'degraded-request' } })
    assert.equal(response.statusCode, 200)
    assert.deepEqual(response.json(), { shots: [], replayed: false })
    assert.deepEqual(listOperationCorrelations(project), [])
  } finally { await app.close() }
})
