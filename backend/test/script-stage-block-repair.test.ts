import assert from 'node:assert/strict'
import { test } from 'node:test'
import { emptyStageBlockStructure, normalizeStageBlock, stageSemanticBlock } from '../src/modules/script/script-stage-block-repair.js'

const scope = { stage: 'outline', mode: 'document', target: 'synopsis', episode_number: 0 } as const
const unit = { id: 'synopsis:1', title: '故事简述', content: '  首段原文。\n后半段落。  ', scenes: [] }

test('matching task metadata is removed locally without changing the unit or the original response', () => {
  const raw = { ...unit, artifact_type: 'synopsis', type: 'document', stage: 'outline', episode_number: 0, status: 'draft', kind: 'document', modelComment: '附注' }
  const snapshot = structuredClone(raw)
  assert.deepEqual(normalizeStageBlock(raw, scope), unit)
  assert.deepEqual(raw, snapshot)
})

test('local fallback identities are repeatable and distinct and use the task title', () => {
  const raw = { content: unit.content }
  const result = stageSemanticBlock.parse(normalizeStageBlock(raw, scope))
  assert.equal(result.title, unit.title)
  assert.equal(result.content, unit.content)
  assert.deepEqual(result.scenes, [])
  assert.deepEqual(normalizeStageBlock(raw, scope), result)
  assert.notEqual(stageSemanticBlock.parse(normalizeStageBlock({ content: '另一段正文。' }, scope)).id, result.id)
})

test('conflicting task metadata cannot be projected away', () => {
  for (const extra of [{ artifact_type: 'outline' }, { type: 'characters' }, { stage: 'props' },
    { episode_number: 2 }, { status: { content: '额外正文' } }, { complete: 'true' }, { sourceSceneId: '另一场' }]) {
    const raw = { ...unit, ...extra }
    assert.equal(normalizeStageBlock(raw, scope), raw)
    assert.equal(stageSemanticBlock.safeParse(raw).success, false)
  }
})

test('only a bare empty scenes array is an empty project placeholder', () => {
  assert.equal(emptyStageBlockStructure({ scenes: [] }, 'outline', 'document'), true)
  for (const raw of [{ scenes: null }, { scenes: [], content: '' }, { scenes: [], id: 'name' }, { scenes: [], notes: '额外正文' }]) {
    assert.equal(emptyStageBlockStructure(raw, 'outline', 'document'), false)
  }
  assert.equal(emptyStageBlockStructure({ scenes: [] }, 'episode', 'document'), false)
})
