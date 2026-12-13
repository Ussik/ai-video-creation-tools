import assert from 'node:assert/strict'
import { test } from 'node:test'
import { storyboardAcceptanceNotice, storyboardAcceptanceReviewGap } from '../src/features/storyboard/storyboard-production'
import type { StoryboardProductionJudgment } from '@video-studio/shared/storyboard/storyboard-planning-types'

const base = {
  status: 'verified' as const, reason: '按提交时的原始目标复验通过', mode: 'update' as const, duration_mode: 'preserve' as const,
  target_duration: 8, scene_ids: ['scene-a', 'scene-b'], shot_ids: ['shot-a', 'shot-b'], credential_id: 'credential', review_status: 'passed' as const,
}
const labels = { scene: (id: string) => id === 'scene-a' ? '月台告别' : '列车入站', shot: (id: string) => id === 'manual-shot' ? '补拍特写' : id }

test('a fully reviewed transfer stays a short verified statement', () => {
  const judgment: StoryboardProductionJudgment = { ...base }
  assert.equal(storyboardAcceptanceNotice(judgment), '分镜已按原始目标复验；成稿独立评审通过。')
  assert.equal(storyboardAcceptanceReviewGap(judgment), false)
})

test('per-scene judgments name scenes that were never independently reviewed', () => {
  const judgment: StoryboardProductionJudgment = { ...base, review_status: null, scene_judgments: [
    { scene_id: 'scene-a', status: 'verified', credential_id: 'credential', review_status: 'passed', mode: 'update', duration_mode: 'preserve', target_duration: 4, shot_ids: ['shot-a'] },
    { scene_id: 'scene-b', status: 'verified', credential_id: 'credential', review_status: 'not_reviewed', mode: 'update', duration_mode: 'preserve', target_duration: 4, shot_ids: ['shot-b'] },
  ] }
  const notice = storyboardAcceptanceNotice(judgment, labels)
  assert.match(notice, /列车入站的成稿独立评审未进行/)
  assert.doesNotMatch(notice, /月台告别/)
  assert.equal(storyboardAcceptanceReviewGap(judgment), true)
})

test('manual additions are listed by scene and shot without claiming a pass', () => {
  const judgment: StoryboardProductionJudgment = { ...base, review_status: null, scene_judgments: [
    { scene_id: 'scene-b', status: 'verified', credential_id: 'credential', review_status: null, mode: 'update', duration_mode: 'preserve',
      target_duration: 8, shot_ids: ['shot-b'], unreviewed_shot_ids: ['manual-shot'] },
  ] }
  const notice = storyboardAcceptanceNotice(judgment, labels)
  assert.match(notice, /列车入站含未独立评审的补加内容或混合评审状态/)
  assert.match(notice, /列车入站的补加补拍特写未独立评审/)
  assert.doesNotMatch(notice, /独立评审通过|导演复核通过/)
  assert.equal(storyboardAcceptanceReviewGap(judgment), true)
})

test('legacy history keeps the existing unverified wording and still pauses', () => {
  const judgment: StoryboardProductionJudgment = { ...base, status: 'legacy_unverified', reason: '历史分镜没有原始目标凭据。', mode: null,
    duration_mode: null, target_duration: null, credential_id: null, review_status: null }
  const notice = storyboardAcceptanceNotice(judgment)
  assert.match(notice, /历史分镜没有原始目标验收记录：历史分镜没有原始目标凭据；继续只会使用当前已保存镜头，不会显示为独立评审通过/)
  assert.equal(storyboardAcceptanceReviewGap(judgment), true)
})

test('a mixed verified and historical handoff names each scene instead of calling the whole batch historical', () => {
  const judgment: StoryboardProductionJudgment = { ...base, status: 'legacy_unverified', review_status: null,
    reason: '部分场次已按原目标复验（1 场），部分场次为历史未核验（1 场）；不能视为全体已复验。',
    verified_scene_ids: ['scene-a'], legacy_scene_ids: ['scene-b'], scene_judgments: [
      { scene_id: 'scene-a', status: 'verified', credential_id: 'credential', review_status: 'passed', mode: 'update', duration_mode: 'preserve', target_duration: 4, shot_ids: ['shot-a'] },
      { scene_id: 'scene-b', status: 'legacy_unverified', credential_id: null, review_status: null, mode: null, duration_mode: null, target_duration: null, shot_ids: ['shot-b'] },
    ] }
  const notice = storyboardAcceptanceNotice(judgment, labels)
  assert.match(notice, /^分镜未全部按原始目标复验/)
  assert.match(notice, /月台告别已按原目标复验并通过/)
  assert.match(notice, /列车入站缺少原始目标验收记录/)
  assert.doesNotMatch(notice, /^历史分镜没有原始目标验收记录/)
  assert.equal(storyboardAcceptanceReviewGap(judgment), true)
})

test('verified inconclusive and needs-work review states stay distinct from a pass', () => {
  const cases = [
    ['review_inconclusive_no_action', /成稿独立评审无结论（无需进一步处理）/],
    ['review_inconclusive_needs_user', /成稿独立评审无结论，需要作者核对/],
    ['inconclusive', /成稿独立评审无结论/],
    ['needs_work', /成稿独立评审需修改/],
  ] as const
  for (const [status, text] of cases) {
    const judgment: StoryboardProductionJudgment = { ...base, review_status: status, scene_judgments: [
      { scene_id: 'scene-a', status: 'verified', credential_id: 'credential', review_status: status, mode: 'update',
        duration_mode: 'preserve', target_duration: 4, shot_ids: ['shot-a'] },
    ] }
    const notice = storyboardAcceptanceNotice(judgment, labels)
    assert.match(notice, text)
    assert.doesNotMatch(notice, /成稿独立评审通过/)
    assert.equal(storyboardAcceptanceReviewGap(judgment), true, status)
  }
})

test('mixed passed and inconclusive scenes name every actual state', () => {
  const judgment: StoryboardProductionJudgment = { ...base, review_status: null, scene_judgments: [
    { scene_id: 'scene-a', status: 'verified', credential_id: 'credential', review_status: 'passed', mode: 'update',
      duration_mode: 'preserve', target_duration: 4, shot_ids: ['shot-a'] },
    { scene_id: 'scene-b', status: 'verified', credential_id: 'credential', review_status: 'review_inconclusive_no_action',
      mode: 'update', duration_mode: 'preserve', target_duration: 4, shot_ids: ['shot-b'] },
  ] }
  const notice = storyboardAcceptanceNotice(judgment, labels)
  assert.match(notice, /列车入站的成稿独立评审无结论（无需进一步处理）/)
  assert.doesNotMatch(notice, /列车入站的成稿独立评审通过|月台告别.*无结论/)
  assert.equal(storyboardAcceptanceReviewGap(judgment), true)
})
