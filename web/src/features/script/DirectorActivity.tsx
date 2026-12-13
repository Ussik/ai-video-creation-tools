import { Button, UnstyledButton } from '@mantine/core'
import { useEffect, useId, useState } from 'react'
import { ChevronDown, ChevronRight, Clock3, FileText, Layers3, RotateCcw, Square } from 'lucide-react'
import { formatProcessingDuration } from './DirectorMessageTiming'
import { activityDepth, executionView, type ScriptActivity, type ScriptExecution } from './director-activity'
import { activityCalls, activityDuration, activityDurationTitle, activityPresentation, activitySequence } from './director-activity-view'
import { ActivityCallDetails, ActivityStatusIcon, ActivityTargets } from './DirectorActivityDetails'
import type { ScriptActivityTarget } from '@video-studio/shared/script/script-activity-types'
import { WorkspaceDisclosure } from '../../shared/ui/WorkspaceDisclosure'
import { scriptDiagnosticDisplayText } from './script-display-text'
import DirectorTaskPreview from './DirectorTaskPreview'
import './director-activity.css'

export default function DirectorActivity({ activity, execution, pending, failed, historical = false, disabled, compact = false, suppressDraftAction = false, suppressStopAction = false, suppressResultSummary = false, onOpenDraft, onOpenDocuments, onOpenSource, onRetry, onRecover, onStop, onContinue, onContinueWithModel, continueModelName }: {
  activity?: ScriptActivity[]; execution?: ScriptExecution; pending?: boolean; failed?: boolean; disabled?: boolean;
  historical?: boolean;
  compact?: boolean; suppressDraftAction?: boolean; suppressStopAction?: boolean; suppressResultSummary?: boolean;
  onOpenDraft?: () => void; onOpenDocuments?: () => void; onOpenSource?: (source: ScriptActivityTarget) => void;
  onContinueWithModel?: () => void; continueModelName?: string;
  onContinue?: () => void; onRetry?: () => void; onRecover?: () => void; onStop?: () => void;
}) {
  const displayExecution = historical && execution ? { ...execution, outcome: { ...execution.outcome, kind: 'reply' as const, summary: '该阶段后来已保存，原失败记录仅供查看。' } } : execution
  const view = executionView(activity, displayExecution, pending, historical ? false : failed)
  const [expanded, setExpanded] = useState(false)
  const [detailsExpanded, setDetailsExpanded] = useState(false)
  const detailsId = useId()
  const [previewId, setPreviewId] = useState<string | null>(null)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!pending) return
    setDetailsExpanded(false)
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [pending])
  if (!view.events.length && !execution) return null
  const sequence = activitySequence(view.events, { pending, failed: failed || view.state === 'failed' || view.state === 'cancelled' })
  const active = sequence.active?.event
  let taskActivity = active
  const ancestry = new Set<string>()
  while (taskActivity && taskActivity.scope !== 'task' && !ancestry.has(taskActivity.id)) {
    ancestry.add(taskActivity.id)
    taskActivity = view.events.find(event => event.id === taskActivity?.parent_id)
  }
  const current = taskActivity?.scope === 'task' ? taskActivity : sequence.current?.event
  const activeMs = active ? Math.max(0, now - active.started_at) : 0
  const waiting = pending && active?.kind === 'model' && activeMs >= 45_000
  const showStopAction = !!onStop && !suppressStopAction
  const interrupted = view.state === 'failed' || view.state === 'cancelled'
  const compactCompleted = compact && !pending && !failed && !interrupted && view.state !== 'partial' && !onContinue && !onContinueWithModel
  const showDraftAction = onOpenDraft && (!suppressDraftAction || interrupted || view.state === 'partial')
  const summary = scriptDiagnosticDisplayText(pending ? current?.summary || active?.summary || '正在准备项目资料和对话内容' : view.outcome?.summary || (interrupted ? '本轮没有返回完整结果，可先检查已有成果。' : '本轮回复已返回，可在下方查看。'))
  const currentLabel = (current?.label || active?.label || '准备创作请求') + (pending && current?.summary?.startsWith('正在纠正输出格式') ? ' · 格式纠正中' : '')
  const preview = view.events.find(event => event.id === previewId && event.artifact_preview)
  return <section className={`sd-activity is-${view.state}${compactCompleted ? ' is-compact' : ''}`} aria-label="本条回复的任务进度">
    {compactCompleted && <UnstyledButton type="button" className="sd-activity-compact-summary" aria-expanded={detailsExpanded} aria-controls={detailsId} onClick={() => setDetailsExpanded(!detailsExpanded)}>
      <span className={`sd-activity-state is-${view.state}`}>{historical ? '历史记录' : view.stateLabel}</span><span className="sd-activity-compact-title" title={execution?.title}>{execution?.title || '本轮任务'}</span>
      <span className="sd-activity-compact-label">{detailsExpanded ? '收起过程' : '查看过程'}</span>{detailsExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
    </UnstyledButton>}
    <div id={detailsId} className="sd-activity-details" hidden={compactCompleted && !detailsExpanded}>
    {!compactCompleted && <header className="sd-activity-head"><div className="sd-activity-heading"><span className="sd-activity-eyebrow">本轮任务</span><strong>{execution?.title || '本轮任务'}</strong></div>
      <span className={`sd-activity-state is-${view.state}`}>{pending && <Clock3 size={11} />}{historical ? '历史记录' : view.stateLabel}</span>
    </header>}
    {execution?.targets?.length ? <p className="sd-activity-scope">处理范围：{execution.targets.join('、')}</p> : null}
    {pending ? <div className="sd-activity-current" role="status"><span className="sd-activity-current-dot" /><div><strong>{currentLabel}</strong><p>{summary}</p></div>
      {active && <time title="当前步骤已用时">{formatProcessingDuration(activeMs)}</time>}
    </div> : !suppressResultSummary && <p className="sd-activity-result">{summary}</p>}
    {pending && (waiting || showStopAction) && <div className="sd-activity-wait">{waiting && <span>当前步骤仍在处理中，已等待 {formatProcessingDuration(activeMs)}。</span>}{showStopAction && <Button type="button" className="sd-activity-stop" onClick={onStop} data-workspace-control="" variant="subtle"><Square size={11} fill="currentColor" aria-hidden="true" />停止任务</Button>}</div>}
    {!pending && onContinue && <Button type="button" className="sd-activity-continue" disabled={disabled} onClick={onContinue} variant="light" size="xs">继续未完成步骤</Button>}
    {!pending && onContinueWithModel && <Button type="button" disabled={disabled} onClick={onContinueWithModel} variant="subtle" size="xs">换用{continueModelName || '所选模型'}继续</Button>}
    {!!view.stats.length && <p className="sd-activity-stats">{view.stats.join(' · ')}</p>}
    {!!sequence.tasks.length && <div className="sd-activity-plan"><strong className="sd-activity-plan-heading">任务与成果</strong><ol className="sd-activity-tasks" aria-label="本轮任务清单">{sequence.tasks.map(node => {
      const { status, label } = activityPresentation(node, pending)
      const duration = activityDuration(node.event, now, pending)
      return <li className={`sd-activity-task is-${status}${activityDepth(node.event, view.events) ? ' is-child' : ''}`} key={node.event.id} data-activity-id={node.event.id} title={scriptDiagnosticDisplayText(node.event.summary)}>
        <div className="sd-activity-row"><span className={`sd-activity-icon is-${status}`}><ActivityStatusIcon status={status} hasActiveChildren={node.waiting} /></span><strong className="sd-activity-title">{node.event.label}</strong><span className="sd-activity-status">{label}</span>
          {typeof duration === 'number' && <time title={activityDurationTitle(node.event)}>{formatProcessingDuration(duration)}</time>}</div>
        <p className="sd-activity-summary">{status === 'unconfirmed' ? '已保留处理记录，可继续未完成步骤。' : scriptDiagnosticDisplayText(node.event.summary)}</p>
        <ActivityTargets events={[node.event]} onOpenSource={onOpenSource} />
        {node.event.artifact_preview && <Button type="button" className="sd-activity-preview" variant="subtle" size="compact-xs" onClick={() => setPreviewId(node.event.id)}><FileText size={12} />预览成果<ChevronRight size={12} /></Button>}
      </li>
    })}</ol></div>}
    {!!(sequence.steps.length || sequence.notices.length) && <UnstyledButton type="button" className="sd-activity-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      <span>{sequence.steps.length ? expanded ? '收起执行步骤' : '查看执行步骤' : expanded ? '收起处理提示' : '查看处理提示'}</span>{expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
    </UnstyledButton>}
    {expanded && <>{!!sequence.steps.length && <ol className="sd-activity-steps" aria-label="按执行顺序排列的步骤">{sequence.steps.map((node, index) => {
      const { event } = node, { status, label } = activityPresentation(node, pending)
      const duration = activityDuration(event, now, pending)
      return <li className={`sd-activity-step is-${event.kind}${event.scope === 'task' ? ' is-task' : ''}`} key={event.id} data-activity-id={event.id}>
        <div className="sd-activity-step-number" aria-hidden="true">{index + 1}</div>
        <div className="sd-activity-step-content">
          <div className="sd-activity-row"><span className={`sd-activity-icon is-${status}`}><ActivityStatusIcon status={status} hasActiveChildren={node.waiting} /></span>
            <span className="sd-activity-title">{event.kind === 'skill' && <Layers3 size={12} />}{event.label}</span>
            <span className="sd-activity-status">{label}</span>
            {event.kind !== 'skill' && typeof duration === 'number' && <time title={activityDurationTitle(event)}>{formatProcessingDuration(duration)}</time>}
          </div>
          <p className="sd-activity-summary">{status === 'unconfirmed' ? '本轮已结束，但未收到此步骤的完成记录。' : scriptDiagnosticDisplayText(event.summary)}</p>
          <ActivityTargets events={[event, ...activityCalls(node).map(call => call.node.event)]} onOpenSource={onOpenSource} />
          <ActivityCallDetails step={node} now={now} pending={pending} onOpenSource={onOpenSource} />
        </div>
      </li>
    })}</ol>}
      {!!sequence.notices.length && <WorkspaceDisclosure className="sd-activity-notices" label={<><span>过程提示</span><small>{sequence.notices.length} 条</small></>}>
        <ul className="sd-activity-notice-list" aria-label="过程提示">{sequence.notices.map(({ event }) => <li key={event.id} data-activity-id={event.id}>
          <strong>{event.label}</strong><p>{scriptDiagnosticDisplayText(event.summary)}</p>
        </li>)}</ul>
      </WorkspaceDisclosure>}
    </>}
    {!pending && <div className="sd-activity-actions">
      {showDraftAction && <Button type="button" className="sd-activity-action-primary" disabled={disabled} onClick={onOpenDraft} data-workspace-control="" variant="subtle"><FileText size={13} />{view.state === 'saved' ? '查看保存结果' : '查看并编辑草稿'}<ChevronRight size={13} /></Button>}
      {view.state === 'saved' && !suppressDraftAction && !onOpenDraft && onOpenDocuments && <Button type="button" disabled={disabled} onClick={onOpenDocuments} data-workspace-control="" variant="subtle">查看项目文档<ChevronRight size={13} /></Button>}
      {(view.state === 'partial' || view.state === 'draft' && !suppressDraftAction) && !onOpenDraft && onRecover && <Button type="button" disabled={disabled} onClick={onRecover} data-workspace-control="" variant="subtle">检查草稿与保存结果<ChevronRight size={13} /></Button>}
      {interrupted && (view.canRetry && onRetry ? <Button type="button" disabled={disabled} onClick={onRetry} data-workspace-control="" variant="subtle"><RotateCcw size={12} />重试本轮</Button>
        : onRecover && <Button type="button" disabled={disabled} onClick={onRecover} data-workspace-control="" variant="subtle">检查草稿与保存结果<ChevronRight size={13} /></Button>)}
    </div>}
    </div>
    <DirectorTaskPreview key={preview?.id || 'closed'} activity={preview} onClose={() => setPreviewId(null)} />
  </section>
}
