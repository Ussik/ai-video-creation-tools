import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { TextProviderError } from '../src/infrastructure/providers/text-errors.js'
import { classifyAiFailure } from '../src/modules/generation/ai-execution-state.js'
import { generateStructuredOutput, type StructuredGenerator, type StructuredOutputCheckpoint } from '../src/modules/generation/model-output.js'

const schema = z.object({ value: z.string() }).strict()
const wait = async () => {}
const notSent = () => Object.assign(new TextProviderError('provider did not send', true, 'connection_error'), { delivery: 'not_sent' as const })
const unknown = () => Object.assign(new TextProviderError('delivery unknown', false, 'server_error'), { delivery: 'unknown' as const })

test('an unsent initial request retries the same call and stops after two attempts', async () => {
  let calls = 0
  const error = notSent()
  await assert.rejects(generateStructuredOutput('delivery_fixture', schema, async () => {
    calls++
    if (calls < 3) throw error
    return '{"value":"third must not run"}'
  }, 'same identity', { retryWait: wait, guardInitialDispatch: true, checkpoint: {}, persistCheckpoint: () => {} }), issue => issue === error)
  assert.equal(calls, 2)
})

test('unknown delivery replays a completed body before any new dispatch, and a miss stays pending', async () => {
  const checkpoint: StructuredOutputCheckpoint = {}
  let calls = 0
  const failing: StructuredGenerator = async () => { calls++; throw unknown() }
  await assert.rejects(generateStructuredOutput('delivery_fixture', schema, failing, 'same identity', {
    checkpoint, guardInitialDispatch: true, persistCheckpoint: () => {},
  }), issue => issue instanceof TextProviderError)
  assert.equal(calls, 1)
  assert.ok(checkpoint.initial_started)

  let reads = 0
  const missed: StructuredGenerator = async () => { calls++; return '{"value":"must not dispatch"}' }
  missed.readCompleted = async () => { reads++; return undefined }
  await assert.rejects(generateStructuredOutput('delivery_fixture', schema, missed, 'same identity', {
    checkpoint, guardInitialDispatch: true, persistCheckpoint: () => {},
  }), { code: 'structured_initial_delivery_pending', delivery: 'unknown', retryable: false })
  assert.equal(reads, 1)
  assert.equal(calls, 1)
  assert.ok(checkpoint.initial_started)
  assert.equal(checkpoint.raw, undefined)

  const settled: StructuredGenerator = async () => { calls++; return '{"value":"must not dispatch"}' }
  settled.readCompleted = async () => '{"value":"replayed"}'
  assert.deepEqual(await generateStructuredOutput('delivery_fixture', schema, settled, 'same identity', {
    checkpoint, guardInitialDispatch: true, persistCheckpoint: () => {},
  }), { value: 'replayed' })
  assert.equal(calls, 1)
  assert.equal(checkpoint.initial_started, undefined)
  assert.equal(checkpoint.raw, '{"value":"replayed"}')
})

test('a replay failure does not dispatch and does not become a fresh purchase', async () => {
  const checkpoint: StructuredOutputCheckpoint = {}
  let calls = 0
  await assert.rejects(generateStructuredOutput('delivery_fixture', schema, async () => { calls++; throw unknown() }, 'same identity', {
    checkpoint, guardInitialDispatch: true, persistCheckpoint: () => {},
  }))
  const blocked: StructuredGenerator = async () => { calls++; return '{"value":"no"}' }
  blocked.readCompleted = async () => { throw new Error('completed response ledger unavailable') }
  await assert.rejects(generateStructuredOutput('delivery_fixture', schema, blocked, 'same identity', {
    checkpoint, guardInitialDispatch: true, persistCheckpoint: () => {},
  }), /ledger unavailable/)
  assert.equal(calls, 1)
  assert.ok(checkpoint.initial_started)
})

test('one format correction is consumed once and a later automatic correction is not dispatched', async () => {
  const spent: StructuredOutputCheckpoint = {}
  let calls = 0
  await assert.rejects(generateStructuredOutput('delivery_fixture', schema, async () => {
    calls++
    return calls === 1 ? '{"value":1}' : '{"value":false}'
  }, 'same identity', { checkpoint: spent, guardInitialDispatch: true, persistCheckpoint: () => {} }), /已修正一次/)
  assert.equal(calls, 2)
  assert.ok(spent.correction)
  await assert.rejects(generateStructuredOutput('delivery_fixture', schema, async () => {
    calls++
    return '{"value":"must not dispatch"}'
  }, 'same identity', { checkpoint: spent, guardInitialDispatch: true, persistCheckpoint: () => {} }), /已修正一次/)
  assert.equal(calls, 2)

  const interrupted: StructuredOutputCheckpoint = {}
  let interruptedCalls = 0
  await assert.rejects(generateStructuredOutput('delivery_fixture', schema, async () => {
    interruptedCalls++
    if (interruptedCalls === 1) return '{"value":1}'
    throw new Error('correction ended before a body')
  }, 'same identity', { checkpoint: interrupted, guardInitialDispatch: true, persistCheckpoint: () => {} }), /correction ended before a body/)
  assert.equal(interruptedCalls, 2)
  assert.ok(interrupted.correction_started)
  assert.equal(interrupted.correction, undefined)
  await assert.rejects(generateStructuredOutput('delivery_fixture', schema, async () => {
    interruptedCalls++
    return '{"value":"must not dispatch"}'
  }, 'same identity', { checkpoint: interrupted, guardInitialDispatch: true, persistCheckpoint: () => {} }), { code: 'structured_correction_exhausted' })
  assert.equal(interruptedCalls, 2)
})

test('successful local repair commits the repaired result and does not call format correction', async () => {
  const raw = '```json\r\n{\r\n  "summary": "🦊实行"原创隔离"策略，保留否定：不是"替身"。",\r\n  "threads": [\r\n    "谁索要"心头血"？"\r\n  ]\r\n}\r\n```'
  const repaired = z.object({ summary: z.string(), threads: z.array(z.string()) }).strict()
  let calls = 0
  const checkpoint: StructuredOutputCheckpoint = {}
  const result = await generateStructuredOutput('delivery_fixture', repaired, async prompt => {
    calls++
    assert.equal(prompt.includes('一次格式修正'), false)
    return raw
  }, 'source', { checkpoint, recoverUniqueSyntax: true, persistCheckpoint: () => {} })
  assert.equal(calls, 1)
  assert.equal(result.summary, '🦊实行"原创隔离"策略，保留否定：不是"替身"。')
  assert.deepEqual(result.threads, ['谁索要"心头血"？'])
  assert.equal(checkpoint.original_raw, raw)
  assert.equal(checkpoint.correction, undefined)
  assert.equal(checkpoint.correction_started, undefined)
})

test('a partial response is not silently resent, while a changed input still discards the old raw', async () => {
  const checkpoint: StructuredOutputCheckpoint = {}
  let calls = 0
  const partial = Object.assign(new TextProviderError('partial text', true, 'stream_read_error'), {
    delivery: 'output_started' as const, outputStarted: true, partialText: '{', responseTerminated: true,
  })
  await assert.rejects(generateStructuredOutput('delivery_fixture', schema, async () => { calls++; throw partial }, 'same identity', {
    checkpoint, guardInitialDispatch: true, retryWait: wait, persistCheckpoint: () => {},
  }), issue => issue === partial)
  assert.equal(calls, 1)
  assert.ok(checkpoint.initial_started)
  await assert.rejects(generateStructuredOutput('delivery_fixture', schema, async () => { calls++; return '{"value":"resent"}' }, 'same identity', {
    checkpoint, guardInitialDispatch: true, persistCheckpoint: () => {},
  }), { code: 'structured_initial_delivery_pending', retryable: false })
  assert.equal(calls, 1)

  const stale: StructuredOutputCheckpoint = { input_hash: 'b'.repeat(64), raw: '{"value":"old"}', original_raw: '{"value":"old"}' }
  await assert.rejects(generateStructuredOutput('delivery_fixture', schema, async () => { calls++; return '{"value":"new"}' }, 'same identity', {
    checkpoint: stale, preserveInputIdentity: true, persistCheckpoint: () => {},
  }), { code: 'structured_checkpoint_identity_mismatch' })
  assert.equal(stale.raw, '{"value":"old"}')
  assert.equal(calls, 1)
  const replaced: StructuredOutputCheckpoint = { input_hash: 'c'.repeat(64), raw: '{"value":"old"}' }
  assert.deepEqual(await generateStructuredOutput('delivery_fixture', schema, async () => { calls++; return '{"value":"regenerated"}' }, 'same identity', {
    checkpoint: replaced, persistCheckpoint: () => {},
  }), { value: 'regenerated' })
  assert.equal(calls, 2)
  assert.equal(replaced.raw, '{"value":"regenerated"}')
})

test('classifyAiFailure matches not-sent, unknown, and structural outcomes', () => {
  const unsent = classifyAiFailure({ delivery: 'not_sent', retryable: false })
  assert.equal(unsent.kind, 'transport')
  assert.equal(unsent.retryable, true)
  const pending = classifyAiFailure({ code: 'structured_initial_delivery_pending', statusCode: 409, delivery: 'unknown' })
  assert.equal(pending.kind, 'unknown_result')
  assert.equal(pending.retryable, false)
  const open = classifyAiFailure({ delivery: 'unknown', retryable: true })
  assert.equal(open.retryable, false)
  const partial = classifyAiFailure({ delivery: 'output_started', outputStarted: true, partialText: '{', responseTerminated: true, retryable: true })
  assert.equal(partial.kind, 'unknown_result')
  assert.equal(partial.retryable, false)
  const structural = classifyAiFailure({ code: 'model_json_syntax', retryable: true, delivery: 'completed' })
  assert.equal(structural.kind, 'invalid_json')
  assert.equal(structural.retryable, false)
  assert.equal(structural.state, 'structural_failed')
})
