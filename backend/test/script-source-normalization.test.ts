import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScriptSourceAnalysis } from '@video-studio/shared/script/script-source-document'
import { normalizeScriptSource, SourceAnnotationsPending } from '../src/modules/script/script-source-normalization.js'
import { planSourceCheckpointRetry } from '../src/modules/script/script-source-checkpoint-retry.js'
import { scriptSourcePassages } from '../src/modules/script/script-source-map.js'

const marker = '【统一剧本资料】\n'
const annotation = (first_unit: number, last_unit = first_unit, kind = 'action') => ({
  first_unit, last_unit, kind, speaker: null, scene_start: false, episode_number: null,
})
const response = (...spans: unknown[]) => JSON.stringify({ spans })
const input = (prompt: string) => JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length))
function fixture(content: string) {
  const state = { work: [{ offset: 0, length: content.length, depth: 0 }] } as ScriptSourceAnalysis
  const passages = scriptSourcePassages(content)
  const execute = (current: ScriptSourceAnalysis, generate: (prompt: string) => Promise<string>, persist = () => {}) =>
    normalizeScriptSource(current, passages, generate, persist, new AbortController().signal, () => {})
  return { state, passages, execute }
}

test('normalization resumes with the prior scene and preserves a long OS passage verbatim', async () => {
  const opening = '1\n众人走进客栈。\n'
  const dialogue = '林舟（OS）：我明明听见那扇门后传来三声锣响，为什么他们都说没听到？\n'
  const passages = scriptSourcePassages(opening + dialogue)
  const state = { work: [{ offset: 0, length: opening.length, depth: 0 },
    { offset: opening.length, length: dialogue.length, depth: 0 }] } as ScriptSourceAnalysis
  const signal = new AbortController().signal
  const requests: number[] = []
  const generate = async (prompt: string) => {
    const marker = '【统一剧本资料】\n'
    const input = JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length))
    requests.push(input.first_unit)
    const first = input.first_unit === 0
    if (!first) {
      assert.equal(input.previous_span.episode_number, 1)
      assert.equal(input.units.filter((unit: { id: number }) => unit.id >= input.first_unit)
        .map((unit: { text: string }) => unit.text).join(''), dialogue)
    }
    return JSON.stringify({ spans: [{ first_unit: input.first_unit, last_unit: input.last_unit,
      kind: first ? 'heading' : 'os', speaker: first ? null : '林舟', scene_start: first, episode_number: 1 }] })
  }
  const interrupted = new Error('停在第一块保存后')
  await assert.rejects(normalizeScriptSource(state, passages, generate, () => {
    if (state.normalized_source?.[0]?.spans) throw interrupted
  }, signal, () => {}), interrupted)
  const restarted = structuredClone(state)
  await normalizeScriptSource(restarted, passages, generate, () => {}, signal, () => {})
  assert.equal(requests.length, 2)
  assert.equal(requests.filter(id => id === 0).length, 1)
  assert.deepEqual(restarted.normalized_source?.[1]?.spans?.map(span => ({
    kind: span.kind, speaker: span.speaker, scene_start: span.scene_start, episode_number: span.episode_number,
  })), [{ kind: 'os', speaker: '林舟', scene_start: false, episode_number: 1 }])
})

test('sorts usable annotations and only sends missing or conflicting ranges for repair', async () => {
  const content = '第一集\n屋内\n\n演员入场\n举手\n灯灭\n门开\n结束\n'
  const { state, passages, execute } = fixture(content)
  const calls: unknown[] = []
  await execute(state, async prompt => {
    const request = input(prompt)
    calls.push(request.target_ranges)
    if (!request.target_ranges) return response(annotation(7), annotation(3), annotation(0, 0, 'heading'),
      annotation(3, 4, 'note'), annotation(5), annotation(99), annotation(6, 6, 'invalid'))
    assert.deepEqual(state.normalized_source?.[0]?.annotation_progress?.spans.map(item => item.first_unit), [0, 5, 7])
    assert.ok(!prompt.includes('原回答'))
    return response(annotation(1), annotation(3, 4), annotation(6), annotation(5, 5, 'note'))
  })
  assert.deepEqual(calls, [undefined, [{ first_unit: 1, last_unit: 1 }, { first_unit: 3, last_unit: 4 }, { first_unit: 6, last_unit: 6 }]])
  const units = passages.flatMap(passage => passage.units)
  const spans = state.normalized_source![0]!.spans!
  assert.equal(spans.find(item => item.first_unit === 5)?.kind, 'action')
  assert.equal(spans.map(item => units.slice(item.first_unit, item.last_unit + 1).map(unit => unit.text).join('')).join(''), content)
})

test('reuses a legacy complete response and persists new annotations before resuming a smaller range', async () => {
  const content = '甲\n乙\n丙\n丁\n戊\n'
  const { state, execute } = fixture(content)
  const stop = new Error('存下旧版完整回答')
  await assert.rejects(execute(state, async () => response(annotation(0), annotation(4)), () => {
    if (state.normalized_source?.[0]?.checkpoint?.raw) throw stop
  }), error => (error as Error).cause === stop)
  const failed = structuredClone(state)
  failed.status = 'failed'
  assert.deepEqual(planSourceCheckpointRetry(failed, content), { action: 'resume', automatic: true })
  await assert.rejects(execute(failed, async prompt => {
    assert.deepEqual(input(prompt).target_ranges, [{ first_unit: 1, last_unit: 3 }])
    return response(annotation(2))
  }), SourceAnnotationsPending)
  const restarted = structuredClone(failed)
  await execute(restarted, async prompt => {
    assert.deepEqual(input(prompt).target_ranges, [{ first_unit: 1, last_unit: 1 }, { first_unit: 3, last_unit: 3 }])
    return response(annotation(1), annotation(3))
  })
  assert.deepEqual(restarted.normalized_source?.[0]?.spans?.map(item => item.first_unit), [0, 1, 2, 3, 4])
})

test('stops after a no-progress repair and keeps an unresolved dispatch protected across restart', async () => {
  const content = '甲\n乙\n丙\n'
  const { state, execute } = fixture(content)
  let requests = 0
  await assert.rejects(execute(state, async prompt => {
    requests++
    return input(prompt).target_ranges ? response(annotation(0)) : response(annotation(0), annotation(2))
  }), SourceAnnotationsPending)
  assert.equal(requests, 2)
  state.status = 'failed'
  assert.equal(planSourceCheckpointRetry(state, content).action, 'replace_answer')
  delete state.normalized_source![0]!.checkpoint
  await assert.rejects(execute(state, async () => { throw new Error('连接断开，结果未知') }), /结果未知/)
  const restarted = structuredClone(state)
  assert.equal(planSourceCheckpointRetry(restarted, content).action, 'blocked')
  await assert.rejects(execute(restarted, async () => { assert.fail('unknown delivery must not be sent again') }), /没有完整响应/)
})
