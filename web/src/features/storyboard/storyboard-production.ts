import type { ProjectDetail } from '../../shared/api/api'
import type { ShotManagementSnapshot } from '@video-studio/shared/storyboard/shot-management'
import type { StoryboardProductionJudgment } from '@video-studio/shared/storyboard/storyboard-planning-types'

type ProductionDesignSnapshot = Pick<ShotManagementSnapshot, 'designs' | 'shots' | 'canvases'>

export type StoryboardAcceptanceLabels = {
  scene?: (sceneId: string) => string | undefined
  shot?: (shotId: string) => string | undefined
}
const acceptanceScene = (id: string) => `场次 ${id.slice(0, 8)}`
const acceptanceShot = (id: string) => `镜头 ${id.slice(0, 8)}`
const quote = (values: string[]) => [...new Set(values)].join('、')

/** One user-facing sentence for a server production judgment. Verified
 * transfers still expose per-scene review gaps and manual additions; never
 * turn those gaps into a blanket review pass. */
export function storyboardAcceptanceNotice(acceptance?: StoryboardProductionJudgment, labels: StoryboardAcceptanceLabels = {}): string {
  if (!acceptance) return ''
  const sceneLabel = (id: string) => labels.scene?.(id) || acceptanceScene(id)
  const shotLabel = (id: string) => labels.shot?.(id) || acceptanceShot(id)
  const judgments = acceptance.scene_judgments || []
  if (acceptance.status === 'legacy_unverified' && !judgments.length) {
    const reason = (acceptance.reason || '按当前有效镜头继续').replace(/[。；;]\s*$/, '')
    return `历史分镜没有原始目标验收记录：${reason}；继续只会使用当前已保存镜头，不会显示为独立评审通过。`
  }
  // A mixed handoff is not one historical batch. Name every selected scene and
  // its actual state instead of saying all of them lack an original target.
  if (acceptance.status === 'legacy_unverified') {
    const parts = judgments.map(judgment => {
      const label = sceneLabel(judgment.scene_id)
      if (judgment.status === 'legacy_unverified') return `${label}缺少原始目标验收记录`
      if (judgment.unreviewed_shot_ids?.length) return `${label}含未独立评审的${quote(judgment.unreviewed_shot_ids.map(shotLabel))}`
      if (judgment.review_status === 'passed') return `${label}已按原目标复验并通过`
      if (judgment.review_status === 'warnings') return `${label}已按原目标复验但有提醒`
      if (judgment.review_status === 'not_reviewed') return `${label}已按原目标复验，成稿独立评审未进行`
      if (judgment.review_status === 'review_inconclusive_no_action') return `${label}已按原目标复验，成稿独立评审无结论（无需进一步处理）`
      if (judgment.review_status === 'review_inconclusive_needs_user') return `${label}已按原目标复验，成稿独立评审无结论，需要作者核对`
      if (judgment.review_status === 'inconclusive') return `${label}已按原目标复验，成稿独立评审无结论`
      if (judgment.review_status === 'needs_work') return `${label}已按原目标复验，成稿独立评审需修改`
      return `${label}含未独立评审的补加内容或混合评审状态`
    })
    return `分镜未全部按原始目标复验；${parts.join('；')}。`
  }
  const reviewStatuses = [...new Set(judgments.filter(judgment => judgment.status === 'verified').map(judgment => judgment.review_status))]
  const statusScenes = (status: string) => quote(judgments
    .filter(judgment => judgment.status === 'verified' && judgment.review_status === status)
    .map(judgment => sceneLabel(judgment.scene_id)))
  const mixed = judgments.filter(judgment => judgment.status === 'verified' && judgment.review_status === null)
  const manual = judgments.filter(judgment => judgment.unreviewed_shot_ids?.length)
  const gaps: string[] = []
  if (reviewStatuses.includes('not_reviewed')) gaps.push(`${statusScenes('not_reviewed')}的成稿独立评审未进行`)
  if (reviewStatuses.includes('review_inconclusive_no_action')) gaps.push(`${statusScenes('review_inconclusive_no_action')}的成稿独立评审无结论（无需进一步处理）`)
  if (reviewStatuses.includes('review_inconclusive_needs_user')) gaps.push(`${statusScenes('review_inconclusive_needs_user')}的成稿独立评审无结论，需要作者核对`)
  if (reviewStatuses.includes('inconclusive')) gaps.push(`${statusScenes('inconclusive')}的成稿独立评审无结论`)
  if (reviewStatuses.includes('needs_work')) gaps.push(`${statusScenes('needs_work')}的成稿独立评审需修改`)
  if (gaps.length && reviewStatuses.includes('warnings')) gaps.push(`${statusScenes('warnings')}的成稿独立评审判定有提醒`)
  if (mixed.length) gaps.push(`${quote(mixed.map(judgment => sceneLabel(judgment.scene_id)))}含未独立评审的补加内容或混合评审状态`)
  for (const judgment of manual) {
    gaps.push(`${sceneLabel(judgment.scene_id)}的补加${quote(judgment.unreviewed_shot_ids!.map(shotLabel))}未独立评审`)
  }
  if (!judgments.length) {
    if (acceptance.review_status === 'not_reviewed') gaps.push('成稿独立评审未进行')
    else if (acceptance.review_status === 'review_inconclusive_no_action') gaps.push('成稿独立评审无结论（无需进一步处理）')
    else if (acceptance.review_status === 'review_inconclusive_needs_user') gaps.push('成稿独立评审无结论，需要作者核对')
    else if (acceptance.review_status === 'inconclusive') gaps.push('成稿独立评审无结论')
    else if (acceptance.review_status === 'needs_work') gaps.push('成稿独立评审需修改')
    else if (acceptance.review_status === null) gaps.push('含未独立评审的补加内容或混合评审状态')
  }
  if (gaps.length) return `分镜已按原始目标复验；${gaps.join('；')}。`
  const reviewed = (judgments.length ? reviewStatuses : [acceptance.review_status]).filter(status => status !== undefined)
  if (reviewed.length && reviewed.every(status => status === 'passed')) return '分镜已按原始目标复验；成稿独立评审通过。'
  if (reviewed.length && reviewed.every(status => status === 'passed' || status === 'warnings')) return '分镜已按原始目标复验；成稿独立评审判定有提醒。'
  return acceptance.review_status === 'warnings' ? '分镜已按原始目标复验；成稿独立评审判定有提醒。' : '分镜已按原始目标复验。'
}

/** A verified transfer can still contain unreviewed scenes or manual shots.
 * The handoff dialogs pause on those gaps before calling onComplete. */
export function storyboardAcceptanceReviewGap(acceptance?: StoryboardProductionJudgment): boolean {
  if (!acceptance) return false
  if (acceptance.status === 'legacy_unverified') return true
  const judgments = acceptance.scene_judgments || []
  if (judgments.some(judgment => judgment.status === 'legacy_unverified'
    || ['not_reviewed', 'review_inconclusive_no_action', 'review_inconclusive_needs_user', 'inconclusive', 'needs_work', null]
      .includes(judgment.review_status) || !!judgment.unreviewed_shot_ids?.length)) return true
  return !judgments.length && ['not_reviewed', 'review_inconclusive_no_action', 'review_inconclusive_needs_user', 'inconclusive', 'needs_work', null]
    .includes(acceptance.review_status)
}

/** Current shots are accepted directly. A previous saved plan can start
 * or continue production only after fresh metadata verifies its pending design
 * or its canvas still exists in this project's management snapshot. */
export function assertStoryboardProductionScope(detail: ProjectDetail, projectId: string, sceneIds: string[], shotIds: string[], designId: string | null, productionSnapshot?: ProductionDesignSnapshot): void {
  if (detail.id !== projectId || !sceneIds.length || !shotIds.length || new Set(sceneIds).size !== sceneIds.length || new Set(shotIds).size !== shotIds.length) {
    throw new Error('分镜选择已更新，请返回分镜管理重新选择。')
  }
  if (sceneIds.some(sceneId => !detail.script.scenes.some(scene => scene.id === sceneId))) {
    throw new Error('所选场次已更新，请返回分镜管理重新选择。')
  }
  const containsHistorical = shotIds.some(shotId => !detail.shots.some(shot => shot.id === shotId && !shot.superseded_by))
  const selected = shotIds.map(shotId => detail.shots.find(shot => shot.id === shotId)
    || detail.historical_shots?.find(shot => shot.id === shotId))
  let verifiedHistoricalDesign = false
  if (containsHistorical && designId && productionSnapshot) {
    const design = productionSnapshot.designs.find(item => item.id === designId)
    const hasCanvas = !!design?.canvas_id && productionSnapshot.canvases.some(canvas => canvas.id === design.canvas_id)
    verifiedHistoricalDesign = !!design && (design.canvas_pending === true || hasCanvas) && shotIds.every((shotId, index) => {
      const entry = productionSnapshot.shots.find(item => item.shot.id === shotId), shot = selected[index]
      return !!entry && !entry.deleted_at && !entry.shot.deleted_at && entry.shot.project_id === projectId
        && entry.shot.design_id === designId && sceneIds.includes(entry.shot.source_scene_id || '')
        && !!shot && shot.project_id === projectId && shot.design_id === entry.shot.design_id && shot.source_scene_id === entry.shot.source_scene_id
    })
  }
  if (containsHistorical && !verifiedHistoricalDesign) {
    throw new Error('所选历史方案尚未通过制作校验，请刷新分镜管理后重新选择；仅未加入画布或仍有关联画布的已保存方案可在此准备制作。')
  }
  if (selected.some(shot => !shot || shot.deleted_at || shot.superseded_by && !verifiedHistoricalDesign || (shot.design_id || null) !== designId || !sceneIds.includes(shot.source_scene_id || ''))
    || sceneIds.some(sceneId => !selected.some(shot => shot?.source_scene_id === sceneId))) {
    throw new Error('所选镜头已不属于当前有效方案，请刷新分镜管理后重新选择；历史方案可在原画布继续制作。')
  }
}
