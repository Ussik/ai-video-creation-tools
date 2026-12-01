import assert from 'node:assert/strict'
import { test } from 'node:test'
import { classifyAiFailure } from '../src/modules/generation/ai-execution-state.js'
import { aiRecoveryPolicy } from '../src/modules/generation/ai-recovery-policy.js'
import { modelCapabilities } from '../src/modules/generation/model-capability-registry.js'

test('unknown delivery never becomes a transport retry', () => {
  const failure = classifyAiFailure({ code: 'structured_initial_delivery_pending', statusCode: 409, delivery: 'unknown' })
  assert.equal(failure.kind, 'unknown_result')
  assert.deepEqual(aiRecoveryPolicy(failure), { action: 'query_original', max_attempts: 0, reason: '请求结果未确认，只能查询原请求' })
})

test('structure, business and version failures use separate recovery actions', () => {
  assert.equal(aiRecoveryPolicy(classifyAiFailure({ code: 'model_json_syntax' })).action, 'repair_structure')
  assert.equal(aiRecoveryPolicy(classifyAiFailure({ code: 'dialogue_source_mismatch', statusCode: 422 })).action, 'review_business')
  assert.equal(aiRecoveryPolicy(classifyAiFailure({ code: 'script_version_conflict', statusCode: 409 })).action, 'needs_user')
})

test('capabilities use explicit settings before protocol defaults', () => {
  const value = modelCapabilities({ modality: 'text', protocol: 'chat_completions', settings: { supports_json_schema: false, supports_tools: false, streaming: false } })
  assert.equal(value.native_json_schema, false)
  assert.equal(value.tool_call, false)
  assert.equal(value.streaming, false)
})
