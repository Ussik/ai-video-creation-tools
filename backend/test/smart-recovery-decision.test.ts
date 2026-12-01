import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decideRecoveryStrategy, estimateCompletionTime } from '../src/modules/script/smart-recovery-decision.js'

test('超时请求自动重试', () => {
  const decision = decideRecoveryStrategy({ dispatched_at: Date.now() - 25 * 60_000, expected_completion_ms: 20 * 60_000, state: 'dispatched' })
  assert.equal(decision.strategy, 'auto_retry')
  assert.equal(decision.safeToRetry, true)
  assert.match(decision.reason, /超时/)
})

test('新请求等待完成', () => {
  const decision = decideRecoveryStrategy({ dispatched_at: Date.now() - 30_000, state: 'dispatched' })
  assert.equal(decision.strategy, 'skip')
  assert.equal(decision.safeToRetry, false)
})

test('中间状态需要人工确认', () => {
  const decision = decideRecoveryStrategy({ dispatched_at: Date.now() - 5 * 60_000, expected_completion_ms: 20 * 60_000, state: 'dispatched' })
  assert.equal(decision.strategy, 'manual')
})

test('缺少时间信息保持向后兼容', () => {
  const decision = decideRecoveryStrategy({ state: 'dispatched' })
  assert.equal(decision.strategy, 'manual')
  assert.match(decision.reason, /缺少时间信息/)
})

test('请求类型使用稳定的完成时间估算', () => {
  assert.equal(estimateCompletionTime('directory_page'), 60_000)
  assert.equal(estimateCompletionTime('story_synthesis'), 90_000)
  assert.equal(estimateCompletionTime('quality_repair'), 120_000)
  assert.equal(estimateCompletionTime('unknown'), 60_000)
})
