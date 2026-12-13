import { WorkspaceDisclosure } from '../../shared/ui/WorkspaceDisclosure'
import { useId, useMemo, useRef, useState } from 'react'
import { Progress, TextInput, NumberInput, Textarea, Button, ActionIcon, UnstyledButton, Select } from '@mantine/core'
import { CheckCircle2, ChevronDown, ChevronRight, CircleAlert, FileText, LoaderCircle, PenLine, X } from 'lucide-react'
import type { ScriptGenerationOptions } from '../../shared/api/api'
import { CanvasTextPreview } from '../canvas/CanvasTextEditor'
import { omitRepeatedScriptTitle, parseScriptDocument } from './script-rich-document'
import { textDocumentText } from '../../shared/lib/editor/text-document'
import { artifactKey, workflowLabels } from './script-workflow'
import type { WorkflowArtifact, WorkflowRequest, WorkflowScene } from './script-workflow'
import type { ScriptToolDraft } from './script-tools'
import { documentChangePreview, editedToolDraft, columnSupplementNeeded } from './script-tools'
import { maxScriptSceneDuration } from '@video-studio/shared/script/script-duration'
import { episodeSceneCoverage, episodeSceneIdentityMatch, episodeSceneInsertionIndexes, type EpisodeSceneIssue, type SceneIdentityReview } from '@video-studio/shared/script/episode-scene-coverage'
import { scriptArtifactLabels } from '@video-studio/shared/script/script-stage-content'
import { blockingColumnIssues } from '@video-studio/shared/script/script-column-draft'
import type { RevisionTask } from '@video-studio/shared/script/script-revision-types'
import type { ResourceChange } from '@video-studio/shared/script/script-resource-types'
import type { ScriptSourceUpdate } from '@video-studio/shared/script/script-source-document'
import DirectorResourceDraft from './DirectorResourceDraft'

type DirectorDraft = {
  scene_issues?: EpisodeSceneIssue[]
  identity_review?: SceneIdentityReview[]
  source_update?: ScriptSourceUpdate
  workflow?: WorkflowRequest; generation_options?: ScriptGenerationOptions
  tool_draft?: ScriptToolDraft
  resource_changes?: ResourceChange[]
  outline: string; characters: string; scenes: WorkflowScene[]; artifacts: WorkflowArtifact[]
}

function applyIdentityReview(draft: DirectorDraft, reviews: SceneIdentityReview[]): DirectorDraft {
  const identity_review = reviews.length ? reviews : undefined
  return { ...draft, identity_review,
    ...(draft.tool_draft ? { tool_draft: { ...draft.tool_draft, identity_review } } : {}) }
}

function recomputeIdentityReview(body: string, scenes: WorkflowScene[], reviews: SceneIdentityReview[]) {
  const missing = reviews.filter(review => review.scene_index === null)
  const suggestions = episodeSceneInsertionIndexes(body, scenes, missing.map(review => review.candidates[0]?.heading || ''))
  let cursor = 0
  return reviews.map(review => review.scene_index === null
    ? { ...review, suggested_index: suggestions[cursor++] ?? null } : review)
}

export function DirectorDocumentBody({ text, title }: { text: string; title?: string }) {
  const document = useMemo(() => omitRepeatedScriptTitle(parseScriptDocument(text), title), [text, title])
  return <CanvasTextPreview text={textDocumentText(document)} document={document} />
}

function SceneProblem({ issue, onResolve, disabled }: {
  issue: EpisodeSceneIssue; onResolve?: (scene: WorkflowScene) => void; disabled: boolean
}) {
  const raw = (issue.raw && typeof issue.raw === 'object' && !Array.isArray(issue.raw) ? issue.raw : {}) as Record<string, unknown>
  const text = (key: string) => { const value = raw[key]; return typeof value === 'string' ? value : Array.isArray(value) ? value.filter(item => typeof item === 'string').join('、') : '' }
  const [values, setValues] = useState({ heading: text('heading'), location: text('location'), time_of_day: text('time_of_day'),
    characters: text('characters'), action: text('action'), dialogue: text('dialogue'), narration: text('narration') })
  const [duration, setDuration] = useState<number | string>(typeof raw.duration === 'number' ? raw.duration : '')
  const [sourceId, setSourceId] = useState(typeof raw.source_scene_id === 'string' ? raw.source_scene_id : '')
  const update = (key: keyof typeof values, value: string) => setValues(current => ({ ...current, [key]: value }))
  const valid = values.heading.trim().length > 0 && values.heading.trim().length <= 120 && Number.isInteger(duration)
    && Number(duration) > 0 && Number(duration) <= maxScriptSceneDuration
  return <WorkspaceDisclosure className="sd-scene" initiallyOpen label={<>
    <span className="sd-scene-number">{String(issue.index + 1).padStart(2, '0')}</span>
    <span><strong>{issue.problems.map(p => p.message).join('，')}</strong></span><CircleAlert size={14} />
  </>}>
    <div className="sd-scene-content">
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(issue.raw, null, 2)}</pre>
      {onResolve && <div className="sd-scene-fields">
        <TextInput label="场次标题" aria-label={`第${issue.index + 1}场坏场标题`} value={values.heading} disabled={disabled} onChange={event => update('heading', event.currentTarget.value)} />
        <NumberInput label="时长（秒）" value={duration} disabled={disabled} min={1} max={maxScriptSceneDuration} onChange={setDuration} />
        {(['location', 'time_of_day', 'characters'] as const).map((key, index) => <TextInput key={key} label={['地点', '时间', '人物'][index]} aria-label={`第${issue.index + 1}场坏场${['地点', '时间', '人物'][index]}`} value={values[key]} disabled={disabled} onChange={event => update(key, event.currentTarget.value)} />)}
        <TextInput label="原场次ID" aria-label={`第${issue.index + 1}场坏场原场次ID`} value={sourceId} disabled={disabled} onChange={event => setSourceId(event.currentTarget.value)} />
        {(['action', 'dialogue', 'narration'] as const).map((key, index) => <label key={key}>{['画面与动作', '对白', '旁白'][index]}<Textarea aria-label={`第${issue.index + 1}场坏场${['动作', '对白', '旁白'][index]}`} value={values[key]} disabled={disabled} onChange={event => update(key, event.currentTarget.value)} /></label>)}
        <Button leftSection={<CheckCircle2 size={14} />} disabled={disabled || !valid} onClick={() => onResolve({
          ...raw,
          source_scene_id: sourceId.trim() || undefined, heading: values.heading.trim(), duration: Number(duration),
          location: values.location, time_of_day: values.time_of_day, characters: values.characters,
          action: values.action, dialogue: values.dialogue, narration: values.narration,
        } as WorkflowScene)}>补全此场</Button>
      </div>}
    </div>
  </WorkspaceDisclosure>
}

export function DirectorSceneList({ scenes, issues = [], identityReview = [], redesign, onChange, onResolve, disabled = false }: {
  scenes: WorkflowScene[]; issues?: EpisodeSceneIssue[]; identityReview?: SceneIdentityReview[]; redesign?: boolean; disabled?: boolean
  onChange?: (index: number, scene: WorkflowScene) => void
  onResolve?: (issue: EpisodeSceneIssue, index: number, scene: WorkflowScene) => void
}) {
  const errors = new Map(issues.map(issue => [issue.index, issue]))
  let next = 0
  return <div className="sd-scene-list">{Array.from({ length: scenes.length + issues.length }, (_, slot) => {
    const issue = errors.get(slot), index = next
    if (issue) return <SceneProblem key={slot} issue={issue} disabled={disabled}
      onResolve={onResolve ? scene => onResolve(issue, index, scene) : undefined} />
    const scene = scenes[next++]!
    return <WorkspaceDisclosure className="sd-scene" key={slot} initiallyOpen={slot === 0 ? true : undefined} label={<><span className="sd-scene-number">{String(slot + 1).padStart(2, '0')}</span><span><strong>{scene.heading || scene.location || '未命名场次'}</strong><small>{[scene.location, scene.time_of_day, scene.characters].filter(Boolean).join(' · ')}</small></span><em>{redesign && !scene.source_scene_id && '新增 · '}{scene.duration} 秒</em><ChevronDown size={14} /></>}>

    <div className="sd-scene-content">{onChange ? <>
      {(() => { const review = identityReview.find(item => item.scene_index === index); return review && <div className="sd-scene-fields"><label>对应旧场{review.candidates.length
        ? <Select aria-label={`第${slot + 1}场对应旧场`} value={scene.source_scene_id || null} disabled={disabled} clearable
          data={review.candidates.map(item => ({ value: item.id, label: `${item.heading} · ${item.id}` }))}
          placeholder="从本集旧场中认领" onChange={value => onChange(index, { ...scene, source_scene_id: value || undefined })} />
        : <TextInput aria-label={`第${slot + 1}场原场次ID`} value={scene.source_scene_id || ''} disabled={disabled}
          placeholder="清除或填写本集原场次ID" onChange={event => onChange(index, { ...scene, source_scene_id: event.currentTarget.value.trim() || undefined })} />}</label><p className="sd-scene-identity">{review.message}</p></div> })()}
      <div className="sd-scene-fields">{(['heading', 'location', 'time_of_day', 'characters'] as const).map((key, fieldIndex) => <label key={key}>{['场次标题', '地点', '时间', '人物'][fieldIndex]}<TextInput aria-label={`第${slot + 1}场${['标题', '地点', '时间', '人物'][fieldIndex]}`} value={scene[key]} disabled={disabled} onChange={event => onChange(index, { ...scene, [key]: event.currentTarget.value })} /></label>)}
      <label>时长（秒）<NumberInput  min={1} max={maxScriptSceneDuration} value={scene.duration} disabled={disabled} aria-label={`第${slot + 1}场时长`} onChange={value => onChange(index, { ...scene, duration: Math.max(1, Math.min(maxScriptSceneDuration, Number(value) || 1)) })} clampBehavior="none" /></label></div>
      {(['action', 'dialogue', 'narration'] as const).map((key, fieldIndex) => <label key={key}>{['画面与动作', '对白', '旁白'][fieldIndex]}<Textarea value={scene[key]} disabled={disabled} aria-label={`第${slot + 1}场${['动作', '对白', '旁白'][fieldIndex]}`} onChange={event => onChange(index, { ...scene, [key]: event.currentTarget.value })} /></label>)}
    </> : <>{(['action', 'dialogue', 'narration'] as const).filter(key => scene[key]?.trim()).map(key => <div className={`sd-scene-passage is-${key}`} key={key}><small>{{ action: '画面与动作', dialogue: '对白', narration: '旁白' }[key]}</small><DirectorDocumentBody text={scene[key]} /></div>)}</>}</div>
  </WorkspaceDisclosure>
  })}</div>
}

export function RevisionProgress({ task, working = false }: { task: RevisionTask; working?: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  const complete = task.documents.filter(doc => ['verified', 'unchanged'].includes(doc.status)).length
  const blocked = [...task.documents, ...task.references].filter(item => item.status === 'blocked').length
  const needsAttention = task.status === 'needs_attention' || blocked > 0
  const status = needsAttention ? '需要处理' : working ? '进行中' : task.status === 'ready' ? '已核对' : '未完成'
  const labels = { pending: '待处理', revised: '已修订，待核对', verified: '核对通过', unchanged: '无需修改', blocked: '需要处理' }
  return <div className={`sd-revision-progress${needsAttention ? ' needs-attention' : ''}`} aria-label="统一修订进度">
    <div className="sd-revision-summary">
      <Button type="button" className="sd-revision-toggle" aria-expanded={expanded} aria-controls={detailsId} onClick={() => setExpanded(value => !value)} data-workspace-control="" variant="subtle">
        {expanded ? '收起修订进度' : '查看修订进度'}{expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </Button>
      <span className="sd-revision-meta" role="status"><span>文档 {complete}/{task.documents.length}</span><span className="sd-revision-state">{needsAttention && <CircleAlert size={12} aria-hidden="true" />}{status}</span></span>
    </div>
    {needsAttention && <p className="sd-revision-attention">{blocked ? `${blocked} 项内容需要处理` : '统一修订需要进一步处理'}，展开可查看原因。</p>}
    {expanded && <div id={detailsId} className="sd-revision-details">
      <div className="sd-revision-detail-head"><strong>{needsAttention ? '统一修订需要处理' : working ? '正在统一修订' : task.status === 'ready' ? '统一核对完成' : '统一修订未完成'}</strong><span>已提交 {task.batches} 批</span></div>
      <Progress value={complete / Math.max(1, task.documents.length) * 100} aria-label="已核对文档" />
      <WorkspaceDisclosure label={<>处理范围与待办 · {task.documents.length} 份文档{task.references.length ? ` · ${task.references.length} 项关联内容` : ''}</>}><ul>{task.documents.map(doc => <li key={doc.id}><span>{doc.title}</span><em>{labels[doc.status]}</em>{doc.note && <p>{doc.note}</p>}</li>)}{task.references.map(ref => <li key={`${ref.kind}:${ref.id}`}><span>{ref.title} · 关联核对</span><em>{labels[ref.status]}</em>{ref.note && <p>{ref.note}</p>}</li>)}</ul></WorkspaceDisclosure>
      {!!task.decisions.length && <WorkspaceDisclosure label={<>拟定的统一设定 · {task.decisions.length} 项</>}><p>这些决定随草稿保存后才正式采用。</p><ul>{task.decisions.map(choice => <li key={choice.topic}><strong>{choice.topic}</strong><p>{choice.choice}</p><small>{choice.reason}</small></li>)}</ul></WorkspaceDisclosure>}
    </div>}
  </div>
}

export default function DirectorDraftReview({ draft, busy, saving, saved, onChange, onClose, onSave, onRecheck, onDiscard, onContinue, onSupplement, onResolveIssues, supplementing = false, profileNames = {}, sceneNames = {} }: {
  draft: DirectorDraft; busy: boolean; saving: boolean; saved: boolean
  onChange: (draft: DirectorDraft) => void; onClose: () => void; onSave: (confirmed?: boolean) => void; onRecheck?: () => void
  onDiscard?: () => void
  onContinue?: () => void
  onSupplement?: () => void; onResolveIssues?: () => void; supplementing?: boolean
  profileNames?: Record<string, string>; sceneNames?: Record<string, string>
}) {
  const [selection, setSelection] = useState('')
  const [editing, setEditing] = useState(false)
  // Guard a double click that arrives before the parent re-renders the list.
  const inserted = useRef<{ draft: DirectorDraft; ids: Set<string> }>({ draft, ids: new Set() })
  if (inserted.current.draft !== draft) inserted.current = { draft, ids: new Set() }
  const stageDocuments = draft.workflow || draft.tool_draft ? draft.artifacts.map(artifact => ({ key: artifactKey(artifact), title: artifact.title, content: artifact.content })) : [
    { key: 'legacy-outline', title: '故事大纲', content: draft.outline },
    { key: 'legacy-characters', title: '人物设定', content: draft.characters },
    ...draft.artifacts.filter(artifact => !['outline', 'characters', 'structure'].includes(artifact.artifact_type)).map(artifact => ({ key: artifactKey(artifact), title: artifact.title, content: artifact.content })),
  ]
  const documents = [...(draft.source_update ? [{ key: 'source-revision', title: '文稿修订 · 当前有效稿', content: draft.source_update.content }] : []), ...stageDocuments]
  const columnMissing = draft.tool_draft?.column_draft?.missing || []
  const columnStale = draft.tool_draft?.column_draft?.stale || []
  const columnResponseIssues = draft.tool_draft?.column_draft?.issues || []
  const columnRelationshipIssues = draft.tool_draft?.column_draft?.relationship_issues || []
  const columnIssues = [...columnResponseIssues, ...columnRelationshipIssues]
  const relationshipBlocked = blockingColumnIssues(columnIssues).length > 0
  const columnNeedsSupplement = columnSupplementNeeded({ missing: columnMissing, stale: columnStale, issues: columnIssues })
  const columnGap = columnNeedsSupplement || columnResponseIssues.length > 0
  const resources = draft.resource_changes || draft.tool_draft?.resource_changes || []
  const issues = draft.scene_issues ?? draft.tool_draft?.workflow?.scene_issues
  const total = draft.scenes.length + (issues?.length || 0)
  const redesign = draft.workflow?.stage === 'episode' && draft.workflow.operation === 'regenerate'
  const added = redesign ? draft.scenes.filter(scene => !scene.source_scene_id).length : 0
  const episodeBody = draft.artifacts.find(doc => doc.artifact_type === 'episode_script')?.content || ''
  // Re-derive every missing-scene anchor from the current valid scenes. This
  // also normalises a pending draft created by an older suggestion formula.
  const identityReview = recomputeIdentityReview(episodeBody, draft.scenes, draft.identity_review ?? draft.tool_draft?.identity_review ?? [])
  const coverage = draft.workflow?.stage === 'episode' ? episodeSceneCoverage(episodeBody, draft.scenes, issues) : undefined
  const resolveScene = (issue: EpisodeSceneIssue, index: number, scene: WorkflowScene) => {
    const scenes = [...draft.scenes]
    scenes.splice(index, 0, { ...scene, episode_number: draft.workflow?.episode_number })
    const reviews = identityReview
      .filter(review => !(review.scene_index === null && review.candidates.some(candidate =>
        candidate.id === scene.source_scene_id || episodeSceneIdentityMatch(scene, candidate))))
      .map(review => review.scene_index !== null && review.scene_index >= index ? { ...review, scene_index: review.scene_index + 1 } : review)
    const next = recomputeIdentityReview(episodeBody, scenes, reviews)
    onChange(applyIdentityReview({ ...draft, scenes, scene_issues: (issues || []).filter(item => item.index !== issue.index) }, next))
  }
  const entries = [...documents.map(document => ({ value: document.key, label: document.title })), ...resources.map((change, index) => ({ value: `resource:${index}`, label: change.title })), ...(total ? [{ value: 'scene-list', label: `分场信息 · ${total} 场` }] : [])]
  const activeKey = entries.some(entry => entry.value === selection) ? selection : entries[0]?.value || ''
  const activeDocument = documents.find(document => document.key === activeKey)
  const title = draft.tool_draft?.kind === 'resource' ? '视觉设定与分镜草稿' : draft.tool_draft?.kind === 'patch' ? '文档修订草稿' : draft.workflow ? draft.workflow.stage === 'episode' ? `第 ${draft.workflow.episode_number} 集草稿` : workflowLabels[draft.workflow.stage] : '创作草稿'
  const resourceIndex = activeKey.startsWith('resource:') ? Number(activeKey.slice(9)) : -1
  const activeResource = resources[resourceIndex]
  const original = activeKey === 'source-revision' ? draft.source_update : draft.tool_draft?.documents.find(document => artifactKey(document) === activeKey)
  const activeToolDocument = draft.tool_draft?.documents.find(document => artifactKey(document) === activeKey)
  const replacedCandidate = activeToolDocument ? draft.tool_draft?.column_draft?.replaced_candidates?.[activeToolDocument.artifact_type] : undefined
  const task = draft.tool_draft?.revision_task
  const dirty = !!task && editedToolDraft(draft.tool_draft!, draft.artifacts, draft.scenes, draft.resource_changes, draft.source_update).changed
  const incomplete = !!task && (task.status !== 'ready' || dirty)
  const progressTask: RevisionTask | undefined = dirty && task ? { ...task, status: 'in_progress',
    documents: task.documents.map(doc => ({ ...doc, status: draft.tool_draft!.documents.some(proposed => proposed.id === doc.id) ? 'revised' : 'pending', note: '手动调整后，需重新核对整组一致性' })),
    references: task.references.map(ref => ({ ...ref, status: 'pending', note: '手动调整后，需重新核对关联内容' })) } : task
  const diff = original && activeDocument ? documentChangePreview(original.original_content, activeDocument.content) : undefined
  const updateContent = (content: string) => onChange(activeKey === 'source-revision' && draft.source_update ? { ...draft, source_update: { ...draft.source_update, content } } : activeKey === 'legacy-outline' ? { ...draft, outline: content } : activeKey === 'legacy-characters' ? { ...draft, characters: content } : { ...draft, artifacts: draft.artifacts.map(artifact => artifactKey(artifact) === activeKey ? { ...artifact, content } : artifact) })
  return <section className="script-director-preview sd-draft-review" aria-label="剧本草稿预览">
    <div className="script-director-preview-head"><div><FileText size={17} /><strong>{task ? '统一修订草稿' : title}</strong><span className="sd-document-status">{saved ? '已保存' : incomplete ? '尚未完成' : '待确认'}</span></div><ActionIcon type="button" onClick={onClose} aria-label="收起预览" title="收起后可从创作成果重新打开" data-workspace-control=""><X size={17} /></ActionIcon></div>
    <div className="sd-document-toolbar"><Select className="sd-document-select" aria-label="选择草稿文档" value={activeKey || null} data={entries} allowDeselect={false} rightSection={<ChevronDown size={14} />} comboboxProps={{ withinPortal: true, zIndex: 400 }} onChange={value => value && setSelection(value)} />
      <div className="sd-view-switch" role="group" aria-label="草稿展示方式"><UnstyledButton type="button" aria-pressed={!editing} onClick={() => setEditing(false)}>阅读</UnstyledButton><UnstyledButton type="button" aria-pressed={editing} disabled={busy || saved} onClick={() => setEditing(true)}><PenLine size={12} />编辑</UnstyledButton></div>
    </div>
    <div className="sd-document-meta"><span>{resources.length ? `${resources.length} 项视觉设定或分镜修改` : `${documents.length} 份文档`}{total ? ` · ${total} 场` : ''}{added > 0 && ` · 新增 ${added} 场`}{!!draft.scenes.length && !issues?.length && ` · ${draft.scenes.reduce((sum, scene) => sum + scene.duration, 0)} 秒`}{columnMissing.length ? ` · 缺 ${columnMissing.map(type => scriptArtifactLabels[type]).join('、')}` : ''}{columnStale.length ? ` · 依赖已变化：${columnStale.map(type => scriptArtifactLabels[type]).join('、')}` : ''}{relationshipBlocked ? ' · 关系端点待核对' : ''}</span><span>{columnGap ? '先补齐缺项，再一次确认' : editing ? '修改将随确认一起保存' : '确认后写入项目'}</span></div>
    {columnIssues.length > 0 && <div className="sd-document-meta" role="status"><span>校验提示：{columnIssues.map(issue => issue.message).join('；')}</span></div>}
    <div className="script-director-preview-scroll" key={`${activeKey}:${editing}`}>
    {!saved && identityReview.length > 0 && <div className="sd-revision-attention" role="alert"><strong>分场身份待核对</strong><ul>{identityReview.map((review, reviewIndex) => <li key={`${review.scene_index}:${reviewIndex}`}>
      {review.message}{review.scene_index === null && review.candidates.map(candidate => {
        const scene = { source_scene_id: candidate.id, heading: candidate.heading, location: candidate.location || '', time_of_day: candidate.time_of_day || '', characters: candidate.characters || '', action: candidate.action || '', dialogue: candidate.dialogue || '', narration: candidate.narration || '', duration: candidate.duration || 5, episode_number: draft.workflow?.episode_number }
        const insertAt = (index: number) => {
          if (inserted.current.ids.has(candidate.id) || draft.scenes.some(item => item.source_scene_id === candidate.id)) return
          inserted.current.ids.add(candidate.id)
          const at = Math.max(0, Math.min(index, draft.scenes.length))
          // Translate the valid-scene index into a slot position and shift
          // existing unresolved slots so their originals stay in place.
          let slot = 0, validSeen = 0
          while (validSeen < at) { if (!(issues || []).some(item => item.index === slot)) validSeen++; slot++ }
          const shifted = (issues || []).map(item => item.index >= slot ? { ...item, index: item.index + 1 } : item)
          const scenes = [...draft.scenes]; scenes.splice(at, 0, scene)
          const reviews = identityReview
            .filter(review => !(review.scene_index === null && review.candidates.some(source => source.id === candidate.id)))
            .map(item => item.scene_index !== null && item.scene_index >= at ? { ...item, scene_index: item.scene_index + 1 } : item)
          const next = recomputeIdentityReview(episodeBody, scenes, reviews)
          onChange(applyIdentityReview({ ...draft, scenes, scene_issues: shifted }, next))
        }
        return review.suggested_index === null || review.suggested_index === undefined
          ? <Select key={candidate.id} aria-label={`补回旧场「${candidate.heading}」的位置`} placeholder="选择补回位置" disabled={busy || saved}
            data={[...draft.scenes.map((item, index) => ({ value: String(index), label: `第 ${index + 1} 场前 · ${item.heading || '未命名'}` })), { value: String(draft.scenes.length), label: '追加到末尾' }]}
            onChange={value => value !== null && insertAt(Number(value))} />
          : <Button key={candidate.id} variant="subtle" size="compact-xs" disabled={busy || saved}
            onClick={() => insertAt(review.suggested_index!)}>补回旧场「{candidate.heading}」{review.suggested_index! >= draft.scenes.length ? '到末尾' : `到第 ${review.suggested_index! + 1} 场前`}</Button>
      })}
    </li>)}</ul><small>重新核对只更新草稿状态，不写入正式文档；确认保存才会写入。</small></div>}
    {!saved && coverage?.message && <p className="sd-revision-attention" role="alert">{coverage.message}
      {activeKey !== 'scene-list' && total > 0 && <Button variant="subtle" size="compact-sm" rightSection={<ChevronRight size={14} />} onClick={() => setSelection('scene-list')}>查看分场</Button>}
    </p>}
    {draft.tool_draft && <p className="sd-draft-summary">{draft.tool_draft.summary}</p>}
    {draft.source_update && <p className="sd-draft-summary">{saved ? '文稿修订已保存，后续创作读取当前有效稿。' : '确认保存将同时更新当前有效稿和本阶段文档；后续创作使用修订后的文稿。'}上传原稿保留，可在文稿预览中查看。</p>}
    {progressTask && <RevisionProgress task={progressTask} working={busy && !saving} />}
    {dirty && <p className="sd-revision-note">正文或分场已手动调整，请继续任务核对当前版本后再保存。</p>}
    {!!draft.tool_draft?.impacts?.length && <WorkspaceDisclosure className="sd-draft-impacts" label={<>关联内容需核对 · {draft.tool_draft.impacts.length} 项</>}><p>以下是依赖关系或文本匹配线索。本次只保存草稿中的修改，其他内容需进一步核对。</p>{draft.tool_draft.impacts.map(item => <div key={`${item.kind}:${item.id}`}><strong>{item.title}</strong><span>{item.explanation}</span></div>)}</WorkspaceDisclosure>}
      {activeResource ? <DirectorResourceDraft change={activeResource} editing={editing} disabled={busy || saved} profileNames={profileNames} sceneNames={sceneNames}
        onChange={change => onChange({ ...draft, resource_changes: resources.map((item, index) => index === resourceIndex ? change : item) })} /> : activeKey === 'scene-list' ? <DirectorSceneList scenes={draft.scenes} issues={issues} identityReview={identityReview} redesign={redesign} onResolve={editing ? resolveScene : undefined} disabled={busy || saved} onChange={editing ? (index, scene) => onChange({ ...draft, scenes: draft.scenes.map((item, itemIndex) => itemIndex === index ? scene : item) }) : undefined} />
        : activeDocument && <div className="sd-document-page"><h2>{activeDocument.title}</h2>{diff?.changed && <WorkspaceDisclosure className="sd-change-preview" label={<>查看当前修改前后对比</>}><div className="sd-change-columns"><section><strong>修改前</strong><pre>{diff.before || '（新增内容）'}</pre></section><section><strong>修改后</strong><pre>{diff.after || '（删除内容）'}</pre></section></div></WorkspaceDisclosure>}{original?.original_content && <WorkspaceDisclosure className="sd-original-document" label={<>查看修改前原文</>}><DirectorDocumentBody text={original.original_content} /></WorkspaceDisclosure>}{replacedCandidate && <WorkspaceDisclosure className="sd-original-document" label={<>查看被补齐替换的上一版候选</>}><DirectorDocumentBody text={replacedCandidate.content} /></WorkspaceDisclosure>}{editing ? <label className="sd-document-edit-label"><span>文档正文</span><Textarea className="sd-document-editor" maxLength={100000} aria-label={`编辑草稿：${activeDocument.title}`} value={activeDocument.content} disabled={busy || saved} onChange={event => updateContent(event.currentTarget.value)} /></label> : <DirectorDocumentBody text={activeDocument.content} title={activeDocument.title} />}{!!original?.replacements.length && <WorkspaceDisclosure className="sd-patch-reasons" label={<>模型修改依据 · {original.replacements.length} 项</>}>{original.replacements.map((edit, index) => <p key={index}>{edit.reason}</p>)}<small>依据对应模型最初提出的修改；上方正文为当前将保存的完整版本。</small></WorkspaceDisclosure>}</div>}
    </div>
    <div className="script-director-preview-actions">{onDiscard && !saved && <Button type="button" className="sd-document-secondary" disabled={busy || supplementing} onClick={onDiscard} data-workspace-control="" variant="subtle">放弃草稿</Button>}<Button type="button" className="sd-document-secondary" onClick={onClose} data-workspace-control="" variant="subtle">稍后处理</Button>{onContinue && incomplete && !saved && <Button type="button" className="sd-document-primary" disabled={busy} onClick={onContinue} data-workspace-control="" variant="subtle">继续统一修订<ChevronRight size={14} /></Button>}{identityReview.length > 0 && onRecheck && !saved && <Button type="button" className="sd-document-secondary" disabled={busy} onClick={onRecheck} data-workspace-control="" variant="subtle">重新核对分场身份</Button>}{columnResponseIssues.length > 0 && onResolveIssues && !saved && <Button type="button" className="sd-document-secondary" disabled={busy} onClick={onResolveIssues} data-workspace-control="" variant="subtle">排除额外/重复项</Button>}{columnNeedsSupplement && onSupplement && !saved && <Button type="button" className="sd-document-secondary" disabled={busy || supplementing} onClick={onSupplement} data-workspace-control="" variant="subtle">{supplementing ? <LoaderCircle size={14} className="script-director-spinner" /> : <PenLine size={14} />}只补齐缺项<ChevronRight size={14} /></Button>}<Button type="button" className="sd-document-primary" onClick={() => onSave(coverage?.status === 'review')} disabled={busy || saved || incomplete || columnGap || coverage?.status === 'blocked' || identityReview.length > 0} data-workspace-control="" variant="subtle">{saving ? <LoaderCircle size={14} className="script-director-spinner" /> : <CheckCircle2 size={14} />}{saved ? '已保存' : columnGap ? '先补齐缺项' : identityReview.length ? '先核对分场身份' : coverage?.status === 'review' ? '已核对分场，确认保存' : '确认保存'}{!saving && !saved && <ChevronRight size={14} />}</Button></div>
  </section>
}
