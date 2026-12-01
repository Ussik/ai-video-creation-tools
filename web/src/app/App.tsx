import { StudioMediaPlayer } from '../shared/ui/media/StudioMediaPlayer'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Tabs, FileButton, UnstyledButton,
  Accordion, ActionIcon, Badge, Button, Checkbox, Drawer, Modal, NumberInput,
  Menu as MantineMenu, Notification, Select, Textarea, TextInput, Tooltip,
  } from '@mantine/core'
import { Dropzone } from '@mantine/dropzone'
import {
  ArrowDown, ArrowDownWideNarrow, ArrowRight, ArrowUp, ArrowUpRight, ArrowUpWideNarrow, Check, Clapperboard,
  ChevronDown, Clock3, Download, Eye, FileText, Film, Image as ImageIcon, Layers3, LayoutGrid, List, Menu,
  MoreHorizontal, Music2, PanelLeftClose, PanelLeftOpen, Play, Plus, RefreshCcw, Save, Scissors, ScrollText, Search, Settings2,
  Upload, FolderOpen, X, Puzzle, Mic2, Trash2, Pencil, SquareCheckBig, Workflow,
} from 'lucide-react'
import { api, json } from '../shared/api/api'
import type { Asset, ContinuityReport, Model, ProductionRange, Project, ProjectDetail, Provider, Shot, TimelineClip } from '../shared/api/api'
import ModelSettings from '../features/models/ModelSettings'
import { useSharedModelSelection } from '../features/models/useSharedModelSelection'
import { TaskReasoningSelect, useTaskReasoning } from '../features/models/TaskReasoningSelect'
import SkillsCenter from '../features/skills/SkillsCenter'
import SpeechStudio from '../features/speech/SpeechStudio'
import VisualWorkspace from '../features/visuals/VisualWorkspace'
import ProjectWorkspaceNav, { type ProjectWorkspace } from '../features/projects/ProjectWorkspaceNav'
import BasicFinalCutStudio from '../features/final-cut/BasicFinalCutStudio'
import TimelinePreview from '../features/final-cut/TimelinePreview'
import FinalCutSpeechPanel from '../features/final-cut/FinalCutSpeechPanel'
import FinalCutOutputSettings from '../features/final-cut/FinalCutOutputSettings'
import FinalCutTimeline from '../features/final-cut/FinalCutTimeline'
import { buildPartialTimelinePreview } from '../features/final-cut/partial-timeline-preview'
import { exportBelongsToFinalCut, finalCutPath, useFinalCutScope } from '../features/final-cut/final-cut-scope'
import { resolveSpeechTimeline, sliceSpeechAudio } from '@video-studio/shared/media/speech-timeline'
import CutReviewPanel from '../features/final-cut/CutReviewPanel'
import CandidateCompare from '../features/final-cut/CandidateCompare'
import TaskRecords from '../features/jobs/TaskRecords'
import { isTaskActive } from '../features/jobs/task-records'
import { jobRecoveryPresentation } from '../features/jobs/job-recovery'
import { canvasGraphPath, preferredCanvas, rememberCanvas, rememberedCanvas, type ProjectCanvasInfo } from '../features/canvas/project-canvases'
import { findShotCanvasTarget, requestShotCanvas } from '../features/canvas/canvas-shot-navigation'
import ProjectCanvas, { type CanvasLocation, type ScriptAction, type CanvasNodeProposalActions } from '../features/canvas/ProjectCanvas'
import type { CanvasNodeProposalSource } from '@video-studio/shared/canvas/canvas-node-proposal'
import { validateOptimizedPromptReferences, type OptimizedPromptDraft } from '../features/canvas/canvas-optimized-prompt'
import ScriptDirectorPanel from '../features/script/ScriptDirectorPanel'
import type { WorkflowRequest } from '../features/script/script-workflow'
import StoryboardPlanner from '../features/storyboard/StoryboardPlanner'
import ScriptEditor, { type DocumentSection } from '../features/script/ScriptEditor'
import { useAppDialog } from '../shared/ui/AppDialog'
import { filterLibraryAssets, libraryCollection, libraryEmptyText } from '../features/assets/asset-library'
import type { AssetLibraryView } from '../features/assets/asset-library'
import { useProjectDetailRefresh } from './hooks/useProjectDetailRefresh'
import { useAssetDownload } from '../features/assets/useAssetDownload'
import ThemeToggle from '../shared/ui/ThemeToggle'
import { assetPresentations, type AssetNameNode } from '../features/assets/asset-presentation'
import AssetRenameDialog from '../features/assets/AssetRenameDialog'
import '../features/final-cut/final-cut-workspace.css'

type Tab = 'projects' | 'canvas' | 'studio' | 'assets' | 'jobs' | 'models' | 'skills' | 'shots' | 'visuals' | 'speech' | 'settings' | 'source'
type CandidateReview = {
  shotId: string
  assetId: string
  note: string
  durationMs: number | null
  durationError: string | null
}

type CanvasStoredNode = {
  id: string
  type: 'text' | 'image' | 'video' | 'generation' | 'image_analysis' | 'project_script_ref'
  x: number
  y: number
  width: number
  height: number
  title: string
  text: string
  asset_id: string | null
  shot_id: string | null
  model_id: string | null
  job_id: string | null
  prompt: string
  settings: Record<string, unknown>
}

type CanvasSnapshot = {
  revision: string
  nodes: CanvasStoredNode[]
  edges: Array<{ id: string; source: string; target: string }>
}

const tabs: { id: Tab; label: string; icon: typeof Clapperboard }[] = [
  { id: 'projects', label: '项目', icon: FolderOpen },
  { id: 'assets', label: '资产', icon: Layers3 },
  { id: 'jobs', label: '任务记录', icon: Clock3 },
  { id: 'models', label: '模型设置', icon: Settings2 },
  { id: 'skills', label: '技能中心', icon: Puzzle },
]

const reviewStatusText = { pending: '待审核', approved: '已通过', rejected: '已拒绝' } as const

function firstEpisodeSection(project: ProjectDetail): DocumentSection {
  const episode = project.script.artifacts
    ?.filter(artifact => artifact.artifact_type === 'episode_script' && artifact.episode_number && artifact.content.trim())
    .reduce<number | undefined>((first, artifact) => first === undefined ? artifact.episode_number! : Math.min(first, artifact.episode_number!), undefined)
  return episode ? `episode-${episode}` : 'outline'
}

function dateLabel(value: string) {
  return new Date(value).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function secondsLabel(ms: number) {
  return `${(ms / 1000).toFixed(3).replace(/\.?0+$/, '')}s`
}

function assetKindLabel(kind: Asset['kind']) {
  return kind === 'image' ? '图片' : kind === 'video' ? '视频' : kind === 'audio' ? '音频' : '文本'
}

function assetSourceLabel(source: Asset['source']) {
  return source === 'generated' ? '模型生成' : source === 'export' ? '成片导出' : '本地导入'
}

function clipDuration(clip?: TimelineClip) {
  return clip ? Math.max(0, clip.out_ms - clip.in_ms) : 0
}

function continuitySeverityColor(severity: 'ok' | 'warning' | 'error') {
  return severity === 'error' ? 'red' : severity === 'warning' ? 'yellow' : 'teal'
}

function continuitySeverityLabel(severity: 'ok' | 'warning' | 'error') {
  return severity === 'error' ? '需处理' : severity === 'warning' ? '建议检查' : '通过'
}

function CutFrame({ asset, timeMs, caption }: { asset?: Asset; timeMs: number; caption: string }) {
  const [failed, setFailed] = useState(false)
  const src = asset?.kind === 'video' ? `/api/assets/${asset.id}/frame?time_ms=${Math.max(0, timeMs)}` : asset?.kind === 'image' ? asset.url : ''
  useEffect(() => setFailed(false), [src])
  return <div className="cut-frame">
    <div className="cut-frame-image">{src && !failed ? <img src={src} alt={caption} onError={() => setFailed(true)} /> : <span>{asset ? '画面暂不可用' : '尚未选择素材'}</span>}</div>
    <div className="cut-frame-caption"><strong>{caption}</strong><span>{asset ? secondsLabel(timeMs) : '待选素材'}</span></div>
  </div>
}

function AssetPreview({ asset, compact = false }: { asset?: Asset | null; compact?: boolean }) {
  if (!asset) return <div className="empty-preview"><Film size={compact ? 18 : 30} strokeWidth={1.5} /></div>
  if (asset.kind === 'image') return <img className="media-preview" src={asset.url} alt={asset.filename} />
  if (asset.kind === 'video') return compact
    ? <video className="media-preview" src={asset.url} muted playsInline preload="metadata" onLoadedMetadata={(event) => { if (event.currentTarget.duration > 0.2) event.currentTarget.currentTime = 0.1 }} />
    : <StudioMediaPlayer className="media-preview" src={asset.url} controls preload="metadata" />
  if (asset.kind === 'audio') return compact
    ? <div className="empty-preview"><Music2 size={18} /></div>
    : <StudioMediaPlayer className="audio-preview" src={asset.url} controls preload="metadata" kind="audio" />
  return <div className="empty-preview"><FileText size={compact ? 18 : 28} /></div>
}

function App() {
  const { confirm, prompt, dialog } = useAppDialog()
  const [projects, setProjects] = useState<Project[]>([])
  const [providers, setProviders] = useState<Provider[]>([])
  const [models, setModels] = useState<Model[]>([])
  const [projectId, setProjectId] = useState<string | null>(null)
  const { detail: projectDetail, setDetail, refreshDetail: refreshProjectDetail } = useProjectDetailRefresh(projectId)
  const activeProjectId = useRef(projectId)
  activeProjectId.current = projectId
  const [shotId, setShotId] = useState<string | null>(null)
  const [tab, setTab] = useState<Tab>('projects')
  const [finalCutMode, setFinalCutMode] = useState<'basic' | 'storyboard'>('basic')
  const [basicCutDirty, setBasicCutDirty] = useState(false)
  const storyboardCutOpen = tab === 'studio' && finalCutMode === 'storyboard'
  const finalCut = useFinalCutScope(projectId, storyboardCutOpen)
  const detail = storyboardCutOpen ? finalCut.detail : projectDetail
  const finalCutCanvasId = storyboardCutOpen ? finalCut.canvasId : null
  const finalCutRefresh = useRef(finalCut.refresh)
  finalCutRefresh.current = finalCut.refresh
  const activeView = useRef('')
  activeView.current = `${projectId}:${tab}:${finalCutCanvasId || ''}`
  const taskPollingState = useRef({ tab, active: false })
  taskPollingState.current = { tab, active: !!detail?.jobs.some(isTaskActive) }
  const [scriptDirectorOpen, setScriptDirectorOpen] = useState(false)
  const [canvasDirectorVisible, setCanvasDirectorVisible] = useState(false)
  const [scriptDirectorOpenRequest, setScriptDirectorOpenRequest] = useState(0)
  const [scriptDirectorFocus, setScriptDirectorFocus] = useState<ScriptAction>('all')
  const [scriptDirectorContext, setScriptDirectorContext] = useState('')
  const [scriptDirectorNodeSource, setScriptDirectorNodeSource] = useState<CanvasNodeProposalSource>()
  const canvasNodeProposalActions = useRef<CanvasNodeProposalActions | null>(null)
  const [scriptDirectorStageRequest, setScriptDirectorStageRequest] = useState<WorkflowRequest>()
  const [scriptEditorSection, setScriptEditorSection] = useState<DocumentSection | undefined>('outline')
  const canvasLocations = useRef(new Map<string, CanvasLocation>())
  const [optimizedPromptDraft, setOptimizedPromptDraft] = useState<OptimizedPromptDraft | null>(null)
  const [scriptEditorOpen, setScriptEditorOpen] = useState(false)
  const [storyboardTaskSceneIds, setStoryboardTaskSceneIds] = useState<string[] | null>(null)
  const [storyboardOpen, setStoryboardOpen] = useState(false)
  const [shotManagementRequest, setShotManagementRequest] = useState<{ projectId: string; id: string; sceneIds: string[] } | null>(null)
  const [speechProjectId, setSpeechProjectId] = useState<string | null>(null)
  const [speechFocus, setSpeechFocus] = useState<{ lineId?: string; sceneId?: string | null; shotId?: string | null }>({})
  const [cutPreviewMode, setCutPreviewMode] = useState('cut')
  const [projectCovers, setProjectCovers] = useState<Record<string, Asset | null>>({})
  const [projectQuery, setProjectQuery] = useState('')
  const [projectView, setProjectView] = useState('all')
  const [recentProjectIds, setRecentProjectIds] = useState<string[]>(() => {
    try { const value: unknown = JSON.parse(window.localStorage.getItem('studio-recent-projects') || '[]'); return Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string').slice(0, 50) : [] } catch { return [] }
  })
  const [recentCanvas, setRecentCanvas] = useState<ProjectCanvasInfo>()
  const recentProjectId = recentProjectIds.find(id => projects.some(project => project.id === id))
  useEffect(() => {
    if (tab !== 'projects' || !recentProjectId) return
    const controller = new AbortController()
    void api<ProjectCanvasInfo[]>(`/projects/${recentProjectId}/canvases`, { signal: controller.signal })
      .then(canvases => {
        if (!controller.signal.aborted) setRecentCanvas(preferredCanvas(canvases, rememberedCanvas(recentProjectId)))
      }).catch(() => {
        if (!controller.signal.aborted) setRecentCanvas(undefined)
      })
    return () => controller.abort()
  }, [tab, recentProjectId])
  const recentDetail = projectDetail?.id === recentProjectId ? projectDetail : undefined
  const recentDocument = recentDetail?.script.artifacts?.find(artifact => artifact.episode_number && artifact.content.trim())
    || recentDetail?.script.artifacts?.find(artifact => artifact.content.trim())
  const continueCanvas = recentCanvas?.project_id === recentProjectId ? recentCanvas : undefined
  const [projectSort, setProjectSort] = useState<'updated' | 'name' | 'created'>('updated')
  const [projectSelectionMode, setProjectSelectionMode] = useState(false)
  const [newProject, setNewProject] = useState<{ name: string; ratio: Project['ratio']; entry: 'settings' | 'source' } | null>(null)
  const [newProjectError, setNewProjectError] = useState('')
  const creatingProject = useRef(false)
  const [assetCanvasTarget, setAssetCanvasTarget] = useState<{ projectId: string; ids: string[]; canvases: ProjectCanvasInfo[]; canvasId: string | null } | null>(null)
  const [assetCanvasError, setAssetCanvasError] = useState('')
  const addingAssets = useRef(false)
  const [assetImportFiles, setAssetImportFiles] = useState<File[] | null>(null)
  const [assetImportError, setAssetImportError] = useState('')
  const [selectedProjectIds, setSelectedProjectIds] = useState<string[]>([])
  const [assetQuery, setAssetQuery] = useState('')
  const [assetKindFilter, setAssetKindFilter] = useState<'all' | Asset['kind']>('all')
  const [assetSourceFilter, setAssetSourceFilter] = useState<'all' | Asset['source']>('all')
  const [assetSort, setAssetSort] = useState<'newest' | 'oldest'>('newest')
  const [assetViewMode, setAssetViewMode] = useState<'grid' | 'list'>('grid')
  const [assetLibraryView, setAssetLibraryView] = useState<AssetLibraryView>('history')
  const [assetPreview, setAssetPreview] = useState<Asset | null>(null)
  const [assetRename, setAssetRename] = useState<Asset | null>(null)
  const [assetNameNodes, setAssetNameNodes] = useState<{ projectId: string; nodes: AssetNameNode[] } | null>(null)
  const [selectedAssetIds, setSelectedAssetIds] = useState<string[]>([])
  const [candidateReview, setCandidateReview] = useState<CandidateReview | null>(null)
  const [trimIn, setTrimIn] = useState<number | string>(0)
  const [trimOut, setTrimOut] = useState<number | string>(0)
  const [sourceAudioPercent, setSourceAudioPercent] = useState<number | string>(100)
  const [sourceAudioFadeMs, setSourceAudioFadeMs] = useState<number | string>(0)
  const [showTimelinePreview, setShowTimelinePreview] = useState(false)
  const [showProductionRange, setShowProductionRange] = useState(false)
  const [rangeDraft, setRangeDraft] = useState<ProductionRange>({ start_shot_id: null, end_shot_id: null })
  const [productionTarget, setProductionTarget] = useState<number | string>(45)
  const [continuity, setContinuity] = useState<ContinuityReport | null>(null)
  const [semanticChecking, setSemanticChecking] = useState(false)
  const [continuityLoading, setContinuityLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const assetDownload = useAssetDownload(setNotice)
  const [mobileMenu, setMobileMenu] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(true)
  const [speechCanvasScope, setSpeechCanvasScope] = useState<string | null>(null)
  const scriptGuard = useRef<(() => Promise<boolean>) | null>(null)
  const workspaceGuard = useRef<(() => Promise<boolean>) | null>(null)
  const directorGuard = useRef<(() => Promise<boolean>) | null>(null)
  const registerScriptGuard = useCallback((guard: (() => Promise<boolean>) | null) => { scriptGuard.current = guard }, [])
  const registerWorkspaceGuard = useCallback((guard: (() => Promise<boolean>) | null) => { workspaceGuard.current = guard }, [])
  const registerDirectorGuard = useCallback((guard: (() => Promise<boolean>) | null) => { directorGuard.current = guard }, [])
  const fileInput = useRef<HTMLInputElement>(null)
  const continuityRequest = useRef(0)

  // 画布默认把空间留给节点工作区，仍可通过导航底部的按钮展开。
  useEffect(() => {
    if (tab === 'canvas') setSidebarCollapsed(true)
  }, [tab])

  const currentShot = detail?.shots.find((shot) => shot.id === shotId)
  const shotIndex = detail?.shots.findIndex((shot) => shot.id === shotId) ?? -1
  const previousShot = shotIndex > 0 ? detail?.shots[shotIndex - 1] : undefined
  const currentScene = detail?.script.scenes.find((scene) => scene.id === currentShot?.source_scene_id)
  const selectedAsset = detail?.assets.find((asset) => asset.id === currentShot?.selected_asset_id)
  const reviewAsset = detail?.assets.find((asset) => asset.id === candidateReview?.assetId)
  const reviewShot = detail?.shots.find((shot) => shot.id === candidateReview?.shotId)
  const reviewClip = detail?.timeline_clips.find((clip) => clip.shot_id === candidateReview?.shotId &&
    clip.asset_id === candidateReview?.assetId && reviewShot?.selected_asset_id === clip.asset_id)
  const reviewInMs = reviewClip?.in_ms ?? 0
  const reviewOutMs = reviewClip?.out_ms ?? candidateReview?.durationMs ?? 0
  const reviewRecord = detail?.asset_reviews.find((review) => review.shot_id === candidateReview?.shotId && review.asset_id === candidateReview?.assetId)
  const reviewsByAsset = useMemo(() => new Map(detail?.asset_reviews.filter((review) => review.shot_id === shotId)
    .map((review) => [review.asset_id, review])), [detail, shotId])
  const assetMap = useMemo(() => new Map(detail?.assets.map((asset) => [asset.id, asset])), [detail])
  const clipMap = useMemo(() => new Map(detail?.timeline_clips.map((clip) => [clip.shot_id, clip])), [detail])
  const startIndex = detail?.production_range?.start_shot_id
    ? detail.shots.findIndex((shot) => shot.id === detail.production_range.start_shot_id) : 0
  const endIndex = detail?.production_range?.end_shot_id
    ? detail.shots.findIndex((shot) => shot.id === detail.production_range.end_shot_id) : (detail?.shots.length ?? 0) - 1
  const productionRangeValid = !!detail && (detail.shots.length === 0
    ? !detail.production_range?.start_shot_id && !detail.production_range?.end_shot_id
    : startIndex >= 0 && endIndex >= startIndex)
  const productionShots = productionRangeValid ? detail!.shots.slice(startIndex, endIndex + 1) : []
  const draftStartIndex = rangeDraft.start_shot_id
    ? detail?.shots.findIndex((shot) => shot.id === rangeDraft.start_shot_id) ?? -1 : 0
  const draftEndIndex = rangeDraft.end_shot_id
    ? detail?.shots.findIndex((shot) => shot.id === rangeDraft.end_shot_id) ?? -1 : (detail?.shots.length ?? 0) - 1
  const rangeDraftValid = !!detail?.shots.length && draftStartIndex >= 0 && draftEndIndex >= draftStartIndex
  const draftShots = rangeDraftValid ? detail!.shots.slice(draftStartIndex, draftEndIndex + 1) : []
  const draftDuration = draftShots.reduce((sum, shot) => sum + shot.duration, 0)
  const draftSceneCount = new Set(draftShots.map(shot => shot.source_scene_id).filter(Boolean)).size
  const scriptDuration = detail?.script.scenes.reduce((sum, scene) => sum + scene.duration, 0) ?? 0
  const targetSeconds = Number(productionTarget)
  const rangeChanged = rangeDraft.start_shot_id !== (detail?.production_range?.start_shot_id ?? null) ||
    rangeDraft.end_shot_id !== (detail?.production_range?.end_shot_id ?? null)
  const currentClip = clipMap.get(shotId || '')
  const previousClip = clipMap.get(previousShot?.id || '')
  const previousAsset = assetMap.get(previousClip?.asset_id || '')
  const shotAssets = detail?.assets.filter((asset) => ((asset.shot_id === shotId && asset.source !== 'export') || asset.id === currentShot?.selected_asset_id) && (asset.kind === 'image' || asset.kind === 'video')) || []
  const continuityModels = models.filter(model => model.modality === 'text' && model.enabled && providers.some(provider => provider.id === model.provider_id && provider.enabled))
  const { modelId: continuityModelId, selectModel: selectContinuityModel } = useSharedModelSelection('text', continuityModels, { locked: semanticChecking })
  const continuityReasoning = useTaskReasoning(continuityModels.find(model => model.id === continuityModelId))
  const plannedDuration = productionShots.reduce((sum, shot) => sum + shot.duration, 0)
  const speechTimeline = resolveSpeechTimeline(productionShots, detail?.timeline_clips || [], detail?.speech?.placements || [])
  const timelinePreview = buildPartialTimelinePreview({ shots: productionShots, clips: detail?.timeline_clips || [],
    assets: detail?.assets || [], assetReviews: detail?.asset_reviews || [], speechAudio: speechTimeline.audio })
  const readyCount = timelinePreview.shots.length
  const totalDurationMs = timelinePreview.durationMs
  const canPreview = readyCount > 0
  const allSpeechTimeline = resolveSpeechTimeline(detail?.shots || [], detail?.timeline_clips || [], detail?.speech?.placements || [])
  const currentSpeechTimeline = productionShots.some(shot => shot.id === shotId) ? speechTimeline : allSpeechTimeline
  const currentStart = currentSpeechTimeline.shot_starts.get(shotId || '') || 0
  const currentSpeechAudio = sliceSpeechAudio(currentSpeechTimeline.audio, currentStart, currentStart + clipDuration(currentClip))
  const productionSceneIds = new Set(productionShots.map(shot => shot.source_scene_id).filter(Boolean))
  const unplacedSpeechLines = (detail?.speech?.lines || []).filter(line => line.selected_asset_id && (!line.scene_id || productionSceneIds.has(line.scene_id)) &&
    !detail?.speech?.placements?.some(item => item.line_id === line.id))
  const unplacedSpeechCount = unplacedSpeechLines.length
  const speechAttentionLineId = detail?.speech?.placements?.find(item => item.id === speechTimeline.issues[0]?.placement_id)?.line_id || unplacedSpeechLines[0]?.id
  const canExport = timelinePreview.complete && speechTimeline.issues.length === 0
  const inMs = Math.round(Number(trimIn) * 1000)
  const outMs = Math.round(Number(trimOut) * 1000)
  const trimIssue = !currentClip ? null
    : trimIn === '' || trimOut === '' || !Number.isFinite(inMs) || !Number.isFinite(outMs) ? '请输入有效秒数'
      : inMs < 0 || outMs <= inMs ? '出点必须晚于入点'
        : currentClip.source_duration_ms === null && inMs !== 0 ? '图片素材的入点固定为 0 秒'
          : currentClip.source_duration_ms !== null && outMs > currentClip.source_duration_ms ? `出点不能超过素材时长 ${secondsLabel(currentClip.source_duration_ms)}`
            : outMs - inMs < 200 ? '入片片段至少 0.2 秒'
              : currentClip.source_duration_ms === null && outMs > 30000 ? '图片停留最多 30 秒'
                : null
  const trimChanged = !!currentClip && (inMs !== currentClip.in_ms || outMs !== currentClip.out_ms)
  const audioGain = Number(sourceAudioPercent) / 100
  const audioFade = Number(sourceAudioFadeMs)
  const audioIssue = sourceAudioPercent === '' || sourceAudioFadeMs === '' || !Number.isFinite(audioGain) || audioGain < 0 || audioGain > 2 || !Number.isSafeInteger(audioFade) || audioFade < 0 || audioFade > 500
    ? '原声音量需在 0–200%，首尾淡变需在 0–500 毫秒之间'
    : null
  const audioChanged = !!currentClip && (audioGain !== currentClip.source_audio_gain || audioFade !== currentClip.source_audio_fade_ms)
  const latestExport = detail?.jobs.find((job) => job.job_type === 'export' && job.status === 'succeeded' &&
    exportBelongsToFinalCut(job, finalCutCanvasId, finalCut.canvases))
  const latestExportAsset = detail?.assets.find((asset) => asset.id === latestExport?.result_asset_id)
  const visibleProjects = useMemo(() => {
    const query = projectQuery.trim().toLocaleLowerCase()
    return [...projects]
      .filter(project => projectView !== 'recent' || recentProjectIds.includes(project.id))
      .filter((project) => !query || `${project.name} ${project.brief}`.toLocaleLowerCase().includes(query))
      .sort((left, right) => projectSort === 'name'
        ? left.name.localeCompare(right.name, 'zh-CN')
        : projectSort === 'created'
          ? right.created_at.localeCompare(left.created_at)
          : projectView === 'recent' ? recentProjectIds.indexOf(left.id) - recentProjectIds.indexOf(right.id) : right.updated_at.localeCompare(left.updated_at))
  }, [projectQuery, projectSort, projects, projectView, recentProjectIds])
  const selectedVisibleProjectCount = visibleProjects.filter(project => selectedProjectIds.includes(project.id)).length
  const libraryAssets = useMemo(() => libraryCollection(detail?.assets || [], 'personal'), [detail])
  const historyAssets = useMemo(() => libraryCollection(detail?.assets || [], 'history'), [detail])
  const assetLabels = useMemo(() => assetPresentations(detail, assetNameNodes?.projectId === detail?.id ? assetNameNodes?.nodes : []), [detail, assetNameNodes])
  const assetSearchNames = useMemo(() => new Map([...assetLabels].map(([id, label]) => [id, `${label.title} ${label.context} ${label.specs}`])), [assetLabels])
  const assetCollection = assetLibraryView === 'history' ? historyAssets : libraryAssets
  const visibleLibraryAssets = useMemo(() => {
    if (!detail) return []
    return filterLibraryAssets(assetCollection, detail.shots, { kind: assetKindFilter, source: assetSourceFilter, query: assetQuery, sort: assetSort }, assetSearchNames)
  }, [assetCollection, assetKindFilter, assetQuery, assetSort, assetSourceFilter, assetSearchNames, detail])
  const selectedVisibleAssetCount = visibleLibraryAssets.filter((asset) => selectedAssetIds.includes(asset.id)).length
  async function refreshCatalog() {
    const [nextProviders, nextModels] = await Promise.all([
      api<Provider[]>('/providers'), api<Model[]>('/models'),
    ])
    setProviders(nextProviders)
    setModels(nextModels)
  }

  async function refreshProjects() {
    const next = await api<Project[]>('/projects')
    setProjects(next)
    setSelectedProjectIds(selected => selected.filter(id => next.some(project => project.id === id)))
    return next
  }

  async function refreshDetail(id = activeProjectId.current) {
    const next = await refreshProjectDetail(id)
    if (!next) return
    await finalCutRefresh.current(id || undefined)
    void continuityRefresh.current(id, true).catch(report)
    return next
  }

  const continuityContext = useRef({ projectId, tab, canvasId: finalCutCanvasId })
  continuityContext.current = { projectId, tab, canvasId: finalCutCanvasId }
  const continuityRefresh = useRef(refreshContinuity)
  continuityRefresh.current = refreshContinuity

  async function refreshContinuity(id = activeProjectId.current, background = false) {
    const scope = continuityContext.current
    if (!id || id !== scope.projectId || scope.tab !== 'studio' || !scope.canvasId) return
    const isCurrent = () => continuityContext.current.projectId === id && continuityContext.current.tab === 'studio' && continuityContext.current.canvasId === scope.canvasId
    const requestId = ++continuityRequest.current
    if (!background) setContinuityLoading(true)
    try {
      const next = await api<ContinuityReport>(finalCutPath(`/projects/${id}/continuity`, scope.canvasId))
      if (requestId === continuityRequest.current && isCurrent()) {
        setContinuity(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next)
      }
      return next
    } catch (error) {
      if (requestId === continuityRequest.current && isCurrent()) throw error
    } finally {
      if (requestId === continuityRequest.current && isCurrent()) setContinuityLoading(false)
    }
  }

  async function analyzeContinuity() {
    if (!projectId || !finalCutCanvasId || !continuityModelId || semanticChecking) return
    const targetProject = projectId
    const view = activeView.current
    setSemanticChecking(true)
    try {
      await api(finalCutPath(`/projects/${targetProject}/continuity/analyze`, finalCutCanvasId), json('POST', { model_id: continuityModelId, ...continuityReasoning.request }))
      if (view === activeView.current) await refreshContinuity(targetProject)
    } catch (error) { if (view === activeView.current) report(error) } finally { if (view === activeView.current) setSemanticChecking(false) }
  }

  function report(error: unknown) {
    setNotice(error instanceof Error ? error.message : String(error))
  }

  async function action(task: () => Promise<unknown>, success?: string) {
    const scope = finalCutCanvasId ? { projectId, canvasId: finalCutCanvasId } : null
    const isCurrent = () => !scope || activeProjectId.current === scope.projectId &&
      (continuityContext.current.tab !== 'studio' || continuityContext.current.canvasId === scope.canvasId)
    setBusy(true)
    setNotice(null)
    try {
      await task()
      if (success && isCurrent()) setNotice(success)
    } catch (error) {
      if (isCurrent()) report(error)
    } finally {
      setBusy(false)
    }
  }

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), 6000)
    return () => window.clearTimeout(timer)
  }, [notice])

  useEffect(() => {
    setCandidateReview(null)
    setShowTimelinePreview(false)
    setShowProductionRange(false)
    setContinuity(null)
    setContinuityLoading(false)
    setSemanticChecking(false)
    continuityRequest.current += 1
    if (tab === 'studio' && finalCutCanvasId) void refreshContinuity().catch(report)
  }, [projectId, tab, finalCutCanvasId])

  useEffect(() => {
    if (detail) setShotId(current => detail.shots.some(shot => shot.id === current) ? current : detail.shots[0]?.id || null)
  }, [detail?.id, detail?.shots])

  useEffect(() => {
    setRangeDraft({ start_shot_id: detail?.production_range?.start_shot_id ?? null,
      end_shot_id: detail?.production_range?.end_shot_id ?? null })
  }, [detail?.id, detail?.production_range?.start_shot_id, detail?.production_range?.end_shot_id, finalCutCanvasId])

  useEffect(() => {
    if (!projectId) return
    const saved = Number(window.localStorage.getItem(`production-target:${projectId}`))
    setProductionTarget(Number.isFinite(saved) && saved >= 5 && saved <= 600 ? saved : 45)
  }, [projectId])

  useEffect(() => {
    if (tab !== 'assets' || !projectId || !detail) return
    let active = true
    const id = projectId
    // Optional naming context from every canvas also covers assets without a
    // shot/profile. Never write a graph or let a former project publish titles.
    void api<ProjectCanvasInfo[]>(`/projects/${id}/canvases`).then(async canvases => {
      const snapshots = await Promise.allSettled(canvases.map(canvas => api<CanvasSnapshot>(canvasGraphPath(id, canvas.is_default ? undefined : canvas.id))))
      if (active) setAssetNameNodes({ projectId: id, nodes: snapshots.flatMap(result => result.status === 'fulfilled' ? result.value.nodes : []) })
    }).catch(() => { if (active) setAssetNameNodes(null) })
    return () => { active = false }
  }, [tab, projectId, detail?.assets, detail?.jobs])

  useEffect(() => {
    Promise.all([refreshProjects(), refreshCatalog()]).then(([items]) => {
      if (items.length) setProjectId(items[0].id)
    }).catch(report)
  }, [])

  useEffect(() => {
    if (tab !== 'projects') return
    let cancelled = false
    Promise.all(projects.map(async (project) => {
      try {
        const projectDetail = await api<ProjectDetail>(`/projects/${project.id}`)
        const cover = projectDetail.assets.find((asset) => asset.kind === 'image' || asset.kind === 'video') || null
        return [project.id, cover] as const
      } catch {
        return [project.id, null] as const
      }
    })).then((covers) => { if (!cancelled) setProjectCovers(Object.fromEntries(covers)) })
    return () => { cancelled = true }
  }, [projects, tab])

  useEffect(() => {
    if (!projectId) return
    let active = true
    setSelectedAssetIds([])
    setDetail(null)
    setSelectedAssetIds([])
    setAssetPreview(null)
    setAssetRename(null)
    setShotId(null)
    setCandidateReview(null)
    setShowTimelinePreview(false)
    continuityRequest.current += 1
    setContinuity(null)
    setContinuityLoading(false)
    // Wait for each background request before scheduling another. Slow local
    // or remote responses must not pile up and supersede every prior result.
    let timer: number | undefined
    const poll = async () => {
      try {
        const taskState = taskPollingState.current
        if (taskState.tab !== 'jobs' || (document.visibilityState !== 'hidden' && taskState.active)) await refreshDetail(projectId)
      } catch (error) { if (active) report(error) }
      finally { if (active) timer = window.setTimeout(poll, 4000) }
    }
    void refreshDetail(projectId).then((next) => {
      if (active && next?.shots.length) setShotId(next.shots[0].id)
    }).catch(error => { if (active) report(error) }).finally(() => {
      if (active) timer = window.setTimeout(poll, 4000)
    })
    return () => { active = false; window.clearTimeout(timer); continuityRequest.current += 1 }
  }, [projectId])

  useEffect(() => {
    // Let the initial project load establish its selected shot before refreshing history.
    if (!projectId || tab !== 'jobs' || detail?.id !== projectId) return
    const refreshVisibleTasks = () => {
      if (document.visibilityState !== 'hidden') void refreshDetail(projectId).catch(report)
    }
    refreshVisibleTasks()
    document.addEventListener('visibilitychange', refreshVisibleTasks)
    return () => document.removeEventListener('visibilitychange', refreshVisibleTasks)
  }, [projectId, tab, detail?.id])

  useEffect(() => {
    setTrimIn((currentClip?.in_ms ?? 0) / 1000)
    setTrimOut((currentClip?.out_ms ?? 0) / 1000)
    setSourceAudioPercent(Math.round((currentClip?.source_audio_gain ?? 1) * 100))
    setSourceAudioFadeMs(currentClip?.source_audio_fade_ms ?? 0)
  }, [shotId, currentClip?.id, currentClip?.asset_id])

  function openNewProject() {
    setNewProjectError('')
    setNewProject({ name: '', ratio: '16:9', entry: 'settings' })
  }

  async function createProject() {
    if (busy || creatingProject.current || !newProject?.name.trim()) return
    creatingProject.current = true
    setBusy(true)
    setNewProjectError('')
    try {
      const created = await api<Project>('/projects', json('POST', { name: newProject.name.trim(), brief: '', ratio: newProject.ratio }))
      setProjects(current => current.some(project => project.id === created.id) ? current : [created, ...current])
      setDetail(null)
      setProjectId(created.id)
      rememberProjectOpen(created.id)
      setScriptEditorOpen(false)
      setScriptDirectorOpen(true)
      setNewProject(null)
      setTab(newProject.entry)
      setNotice('项目已创建')
    } catch (error) {
      setNewProjectError(error instanceof Error ? error.message : String(error))
    } finally {
      creatingProject.current = false
      setBusy(false)
    }
  }

  async function deleteProject() {
    const project = projects.find((item) => item.id === projectId)
    if (!project || !await confirm({ title: `删除项目「${project.name}」`, message: '项目中的镜头、素材和任务记录都会被删除。', confirmLabel: '删除项目', danger: true })) return
    await action(async () => {
      await api(`/projects/${project.id}`, { method: 'DELETE' })
      const remaining = await refreshProjects()
      setDetail(null)
      setProjectId(remaining[0]?.id || null)
      setScriptDirectorOpen(false)
      setTab('projects')
    }, '项目已删除')
  }

  function toggleProjectSelection(id: string) {
    setSelectedProjectIds(selected => selected.includes(id) ? selected.filter(item => item !== id) : [...selected, id])
  }

  async function deleteSelectedProjects() {
    const selected = projects.filter(project => selectedProjectIds.includes(project.id))
    if (busy || !selected.length || !await confirm({
      title: `删除 ${selected.length} 个项目`,
      message: '所选项目中的剧本、镜头、素材和任务记录都会被永久删除，无法恢复。',
      details: <ul className="project-delete-list">{selected.map(project => <li key={project.id}>{project.name}</li>)}</ul>,
      confirmLabel: `确认删除 ${selected.length} 个项目`, danger: true,
    })) return
    await action(async () => {
      const result = await api<{ deleted_ids: string[] }>('/projects/batch-delete', json('POST', { project_ids: selected.map(project => project.id) }))
      const deleted = new Set(result.deleted_ids)
      const remaining = projects.filter(project => !deleted.has(project.id))
      setProjects(remaining)
      setSelectedProjectIds([])
      setProjectSelectionMode(false)
      if (activeProjectId.current && deleted.has(activeProjectId.current)) {
        setDetail(null)
        setProjectId(remaining[0]?.id || null)
        setScriptDirectorOpen(false)
      }
      await refreshProjects()
    }, `已删除 ${selected.length} 个项目`)
  }

  async function renameCurrentProject(nextName: string): Promise<boolean> {
    const project = projects.find((item) => item.id === projectId)
    const name = nextName.trim()
    if (!project || !name) return false
    if (name === project.name) return true
    setBusy(true)
    setNotice(null)
    try {
      await api(`/projects/${project.id}`, json('PATCH', { name }))
      await refreshProjects()
      await refreshDetail(project.id)
      setNotice('项目已重命名')
      return true
    } catch (error) {
      report(error)
      return false
    } finally {
      setBusy(false)
    }
  }

  async function renameProject(project: Project) {
    const nextName = await prompt({ title: '重命名项目', message: '修改项目名称。', defaultValue: project.name, placeholder: '项目名称', confirmLabel: '保存' })
    if (!nextName || nextName === project.name) return
    await action(async () => {
      await api(`/projects/${project.id}`, json('PATCH', { name: nextName }))
      await refreshProjects()
      if (project.id === projectId) await refreshDetail(project.id)
    }, '项目已重命名')
  }

  function switchAssetLibrary(view: AssetLibraryView) {
    setAssetLibraryView(view)
    setAssetKindFilter('all')
    setAssetSourceFilter('all')
    setAssetQuery('')
    setSelectedAssetIds([])
  }

  async function renameAsset(asset: Asset, displayName: string) {
    if (activeProjectId.current !== asset.project_id) return
    const updated = await api<Asset>(`/assets/${encodeURIComponent(asset.id)}`, json('PATCH', { display_name: displayName }))
    if (activeProjectId.current !== asset.project_id) return
    // Supersede any poll that captured the asset before this save.
    void refreshProjectDetail(asset.project_id).catch(error => {
      if (activeProjectId.current === asset.project_id) setNotice(`素材名称已保存，刷新失败：${error instanceof Error ? error.message : String(error)}`)
    })
    setDetail(current => current?.id === asset.project_id
      ? { ...current, assets: current.assets.map(item => item.id === asset.id ? updated : item) } : current)
    setAssetPreview(current => current?.id === asset.id ? updated : current)
    setNotice('素材已重命名')
  }

  function clearAssetFilters() {
    setAssetKindFilter('all')
    setAssetSourceFilter('all')
    setAssetQuery('')
    setSelectedAssetIds([])
  }

  function toggleAssetSelection(id: string) {
    setSelectedAssetIds((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])
  }

  function toggleVisibleAssets() {
    const visibleIds = visibleLibraryAssets.map((asset) => asset.id)
    setSelectedAssetIds((current) => selectedVisibleAssetCount === visibleIds.length
      ? current.filter((id) => !visibleIds.includes(id))
      : [...new Set([...current, ...visibleIds])])
  }

  async function openAssetCanvasTarget(assetIds: string[]) {
    if (!projectId || busy || !assetIds.length) return
    const ids = (detail?.assets || []).filter(asset => assetIds.includes(asset.id) && asset.kind !== 'audio').map(asset => asset.id)
    if (!ids.length) {
      setNotice('音频素材需要在时间线中使用，暂时不能作为画布节点')
      return
    }
    await action(async () => {
      const canvases = await api<ProjectCanvasInfo[]>(`/projects/${projectId}/canvases`)
      if (activeProjectId.current !== projectId) return
      if (!canvases.length) throw new Error('项目没有可用画布')
      setAssetCanvasError('')
      setAssetCanvasTarget({ projectId, ids, canvases, canvasId: preferredCanvas(canvases, rememberedCanvas(projectId))?.id ?? null })
      setAssetPreview(null)
    })
  }

  async function addAssetsToCanvas() {
    const target = assetCanvasTarget
    if (!target || activeProjectId.current !== target.projectId || addingAssets.current || busy) return
    const selected = target.canvases.find(canvas => canvas.id === target.canvasId)
    const canvasAssets = (detail?.assets || []).filter(asset => target.ids.includes(asset.id))
    if (!selected || !canvasAssets.length) return
    addingAssets.current = true
    setAssetCanvasError('')
    setBusy(true)
    try {
      const path = canvasGraphPath(target.projectId, selected.is_default ? undefined : selected.id)
      const canvas = await api<CanvasSnapshot>(path)
      const existing = new Set(canvas.nodes.map((node) => node.asset_id).filter((id): id is string => !!id))
      const missing = canvasAssets.filter((asset) => !existing.has(asset.id))
      const capacity = Math.max(0, 500 - canvas.nodes.length)
      const addable = missing.slice(0, capacity)
      const skipped = missing.length - addable.length
      const maxX = canvas.nodes.reduce((max, node) => Math.max(max, node.x + node.width), 0)
      const nodes: CanvasStoredNode[] = addable.map((asset, index) => ({
        id: crypto.randomUUID(), type: asset.kind as CanvasStoredNode['type'],
        x: maxX + 180 + (index % 3) * 350, y: 100 + Math.floor(index / 3) * 300,
        width: 320, height: asset.kind === 'text' ? 220 : 260,
        title: assetLabels.get(asset.id)?.title || asset.filename, text: asset.kind === 'text' ? asset.text || '' : '', asset_id: asset.id,
        shot_id: asset.shot_id, model_id: null, job_id: null, prompt: '', settings: {},
      }))
      if (nodes.length) await api(path, json('PUT', { ...canvas, nodes: [...canvas.nodes, ...nodes] }))
      if (activeProjectId.current !== target.projectId) return
      rememberCanvas(target.projectId, selected.id)
      canvasLocations.current.set(target.projectId, { view: 'canvas', storyboardId: null })
      setSelectedAssetIds([])
      setAssetCanvasTarget(null)
      setTab('canvas')
      setNotice(!missing.length ? '选中的素材已经在画布中' : !addable.length ? '画布已达到 500 个节点上限' :
        skipped ? `已加入 ${addable.length} 个素材，${skipped} 个素材因画布容量上限未加入` : `${addable.length} 个素材已加入画布`)
    } catch (error) {
      setAssetCanvasError(error instanceof Error ? error.message : String(error))
    } finally {
      addingAssets.current = false
      setBusy(false)
    }
  }

  function downloadAssets(assetIds: string[]) {
    if (detail) void assetDownload.download(detail.id, assetIds)
  }

  async function saveTrim() {
    if (!currentClip || trimIssue || !trimChanged) return
    await action(async () => {
      await api(finalCutPath(`/timeline-clips/${currentClip.id}`, finalCutCanvasId), json('PATCH', { in_ms: inMs, out_ms: outMs }))
      await refreshDetail()
    }, '入片区间已保存')
  }

  async function openShotInCanvas(targetShotId: string) {
    if (!detail || busy || !detail.shots.some(shot => shot.id === targetShotId)) return
    const project = detail
    await action(async () => {
      const canvases = await api<ProjectCanvasInfo[]>(`/projects/${project.id}/canvases`)
      const target = await findShotCanvasTarget(canvases, rememberedCanvas(project.id), targetShotId,
        project.shots.find(shot => shot.id === targetShotId)?.selected_asset_id || null, async canvas => {
          const storageId = canvas.id === project.id ? project.id : `${project.id}:${canvas.id}`
          try {
            const draft = JSON.parse(window.localStorage.getItem(`project-canvas-draft:${storageId}`) || '')
            if (Array.isArray(draft.base?.nodes) && Array.isArray(draft.graph?.nodes) && Array.isArray(draft.graph.edges)) return draft.graph
          } catch { /* Read the persisted graph if a draft is unavailable. */ }
          return api<import('../features/canvas/ProjectCanvas').CanvasGraph>(canvasGraphPath(project.id, canvas.is_default ? undefined : canvas.id))
        })
      if (activeProjectId.current !== project.id) return
      rememberCanvas(project.id, target.canvasId)
      requestShotCanvas(project.id, { ...target, requestId: crypto.randomUUID() })
      canvasLocations.current.set(project.id, { view: 'canvas', storyboardId: null })
      setShotId(targetShotId); setTab('canvas')
    })
  }

  async function saveSourceAudio() {
    if (!currentClip || audioIssue || !audioChanged) return
    await action(async () => {
      await api(finalCutPath(`/timeline-clips/${currentClip.id}`, finalCutCanvasId), json('PATCH', {
        source_audio_gain: audioGain, source_audio_fade_ms: audioFade,
      }))
      await refreshDetail()
    }, '片段原声设置已保存')
  }

  async function moveShot(shot: Shot, direction: number) {
    await action(async () => {
      await api(finalCutPath(`/shots/${shot.id}`, finalCutCanvasId), json('PATCH', { position: Math.max(0, (detail?.shots.findIndex(item => item.id === shot.id) ?? 0) + direction) }))
      await refreshDetail()
    })
  }

  async function uploadFiles(files: FileList | File[] | null) {
    if (!files || !projectId) return
    await action(async () => {
      for (const file of Array.from(files)) {
        const form = new FormData()
        form.append('file', file)
        if (tab === 'studio' && shotId) form.append('shot_id', shotId)
        await api(`/projects/${projectId}/assets`, { method: 'POST', body: form })
      }
      await refreshDetail()
      if (tab === 'assets') switchAssetLibrary('personal')
      if (fileInput.current) fileInput.current.value = ''
    }, '素材已导入')
  }

  async function importLibraryAssets() {
    if (!projectId || busy || !assetImportFiles?.length) return
    const pending = [...assetImportFiles]
    setBusy(true)
    setAssetImportError('')
    try {
      while (pending.length) {
        const form = new FormData()
        form.append('file', pending[0])
        await api(`/projects/${projectId}/assets`, { method: 'POST', body: form })
        pending.shift()
      }
      setAssetImportFiles(null)
      switchAssetLibrary('personal')
      setNotice(`已导入 ${assetImportFiles.length} 个素材`)
    } catch (error) {
      setAssetImportFiles(pending)
      setAssetImportError(error instanceof Error ? error.message : String(error))
    } finally {
      await refreshDetail(projectId).catch(report)
      setBusy(false)
    }
  }

  async function selectCandidate(assetId: string) {
    if (!shotId || currentShot?.selected_asset_id === assetId) return
    await action(async () => {
      await api(finalCutPath(`/shots/${shotId}/selection`, finalCutCanvasId), json('PUT', { asset_id: assetId }))
      await refreshDetail()
    }, '已选为成片镜头')
  }

  function openCandidateReview(asset: Asset) {
    if (!shotId || (asset.kind !== 'image' && asset.kind !== 'video')) return
    const knownDuration = currentClip?.asset_id === asset.id ? currentClip.source_duration_ms : null
    setCandidateReview({
      shotId, assetId: asset.id, note: reviewsByAsset.get(asset.id)?.note || '',
      durationMs: knownDuration, durationError: null,
    })
    if (asset.kind === 'video' && knownDuration === null) {
      void api<{ duration_ms: number }>(`/assets/${asset.id}/metadata`).then(({ duration_ms }) => {
        setCandidateReview((current) => current?.shotId === shotId && current.assetId === asset.id
          ? { ...current, durationMs: duration_ms } : current)
      }).catch((error: unknown) => {
        setCandidateReview((current) => current?.shotId === shotId && current.assetId === asset.id
          ? { ...current, durationError: error instanceof Error ? error.message : String(error) } : current)
      })
    }
  }

  async function saveCandidateReview(status: 'pending' | 'approved' | 'rejected') {
    if (!candidateReview) return
    const { shotId: reviewedShotId, assetId, note } = candidateReview
    const wasSelected = detail?.shots.find((shot) => shot.id === reviewedShotId)?.selected_asset_id === assetId
    await action(async () => {
      await api(finalCutPath(`/shots/${reviewedShotId}/assets/${assetId}/review`, finalCutCanvasId), json('PUT', { status, note }))
      await refreshDetail()
      setCandidateReview(null)
    }, status === 'approved' ? '候选已通过审核' : status === 'rejected'
      ? wasSelected ? '候选已拒绝并从时间线移除' : '候选已拒绝' : '审核记录已保存')
  }

  async function saveAssetToLibrary(asset: Asset) {
    if (asset.saved) return
    await action(async () => {
      await api(`/assets/${asset.id}/save`, { method: 'POST' })
      await refreshDetail()
    }, '素材已保存到资产')
  }

  async function exportVideo() {
    if (!projectId || !finalCutCanvasId || !canExport) return
    const view = activeView.current
    if (unplacedSpeechCount && !await confirm({ title: '还有配音未入片', message: `${unplacedSpeechCount} 句已选用的配音尚未设置播放位置，本次导出不会包含这些配音。`, confirmLabel: '继续导出当前成片', cancelLabel: '返回检查' })) return
    if (view !== activeView.current) return
    await action(async () => {
      await api(finalCutPath(`/projects/${projectId}/export`, finalCutCanvasId), json('POST', { allow_unplaced_speech: unplacedSpeechCount > 0 }))
      if (view === activeView.current) setTab('jobs')
      await refreshDetail()
    }, '导出任务已开始')
  }

  async function openSpeech(lineId?: string, fromShot = currentShot) {
    if (!detail || !await canLeaveProjectWorkspace()) return
    const line = detail.speech?.lines.find(item => item.id === lineId)
    const placement = detail.speech?.placements?.find(item => item.line_id === lineId)
    const anchor = detail.shots.find(shot => shot.id === placement?.shot_id) || fromShot
    setSpeechFocus({ lineId, sceneId: line ? line.scene_id : anchor?.source_scene_id, shotId: anchor?.id })
    setSpeechProjectId(null)
    setSpeechCanvasScope(finalCutCanvasId)
    setScriptEditorOpen(false)
    setTab('speech')
  }

  async function saveProductionRange() {
    if (!projectId || !rangeDraftValid) return
    await action(async () => {
      await api(finalCutPath(`/projects/${projectId}/production-range`, finalCutCanvasId), json('PUT', rangeDraft))
      await refreshDetail()
      setShowProductionRange(false)
    }, '制作范围已更新')
  }

  function selectRangeByTarget() {
    if (!detail?.shots.length || !Number.isFinite(targetSeconds) || targetSeconds < 5) return
    const start = rangeDraft.start_shot_id ? detail.shots.findIndex(shot => shot.id === rangeDraft.start_shot_id) : 0
    if (start < 0) return
    let total = 0
    let end = start
    for (let index = start; index < detail.shots.length; index += 1) {
      const next = total + detail.shots[index]!.duration
      if (index > start && next > targetSeconds) break
      total = next
      end = index
    }
    setRangeDraft({ start_shot_id: detail.shots[start]!.id, end_shot_id: detail.shots[end]!.id })
  }

  function openScriptDirector(focusArtifact: ScriptAction = 'all', stageRequest?: WorkflowRequest, context = '', nodeSource?: CanvasNodeProposalSource) {
    setScriptDirectorContext(context)
    setScriptDirectorNodeSource(nodeSource)
    setScriptDirectorStageRequest(stageRequest)
    setScriptDirectorOpenRequest(request => request + 1)
    setScriptDirectorFocus(focusArtifact)
    setCanvasDirectorVisible(true)
    setScriptDirectorOpen(true)
    setTab('canvas')
  }

  function openScriptEditor(section?: DocumentSection) {
    setScriptEditorSection(section)
    setCanvasDirectorVisible(false)
    setScriptEditorOpen(true)
    setScriptDirectorOpen(true)
    setTab('canvas')
  }

  async function canLeaveProjectWorkspace() {
    if (scriptEditorOpen && scriptGuard.current && !await scriptGuard.current()) return false
    if ((tab === 'settings' || tab === 'source') && directorGuard.current && !await directorGuard.current()) return false
    if (!scriptEditorOpen && workspaceGuard.current && !await workspaceGuard.current()) return false
    return canLeaveBasicCut()
  }

  async function navigateProjectWorkspace(destination: ProjectWorkspace, showSpeechTrack = false) {
    const current = scriptEditorOpen ? 'script' : tab
    if (destination === current) return
    if (!await canLeaveProjectWorkspace()) return
    setMobileMenu(false)
    setSpeechProjectId(null)
    if (destination === 'script') { openScriptEditor(scriptEditorSection); return }
    setScriptEditorOpen(false)
    if (destination !== 'canvas') setCanvasDirectorVisible(false)
    if (destination === 'settings' || destination === 'source') setScriptDirectorOpen(true)
    if (destination === 'speech') { setSpeechFocus({}); setSpeechCanvasScope(finalCutCanvasId) }
    if (destination === 'canvas' && tab === 'studio' && projectId && finalCutCanvasId) rememberCanvas(projectId, finalCutCanvasId)
    if (destination === 'studio' && showSpeechTrack) setFinalCutMode('storyboard')
    setTab(destination)
  }

  async function canLeaveBasicCut() {
    if (tab !== 'studio' || finalCutMode !== 'basic' || !basicCutDirty) return true
    return confirm({ title: '离开当前剪辑？', message: '还有尚未保存的修改。离开后会保留本机草稿，返回时可恢复；也可以取消并先保存。', confirmLabel: '保留草稿并离开' })
  }

  async function changeFinalCutMode(mode: 'basic' | 'storyboard') {
    if (mode === finalCutMode || !await canLeaveBasicCut()) return
    setBasicCutDirty(false)
    setFinalCutMode(mode)
  }

  async function returnToCanvas() {
    if (!await canLeaveBasicCut()) return
    if (projectId && finalCutCanvasId) rememberCanvas(projectId, finalCutCanvasId)
    setTab('canvas')
  }

  async function selectedNav(id: Tab) {
    if ((id !== tab || scriptEditorOpen) && !await canLeaveProjectWorkspace()) return
    if (id !== 'canvas') {
      setScriptEditorOpen(false)
    }
    setTab(id)
    setMobileMenu(false)
  }

  const continuityIssues = continuity ? continuity.shots.filter(item => item.issues.length).map(item => ({
      key: `shot-${item.shot_id}`,
      heading: item.title,
      severity: item.issues.some(issue => issue.severity === 'error') ? 'error' as const : 'warning' as const,
      checks: item.issues,
    })) : []

  function rememberProjectOpen(id: string) {
    setRecentProjectIds(current => {
      const next = [id, ...current.filter(value => value !== id)].slice(0, 50)
      try { window.localStorage.setItem('studio-recent-projects', JSON.stringify(next)) } catch { /* The in-memory history remains available. */ }
      return next
    })
  }

  function openProject(id: string, workspace: 'script' | 'canvas' = 'script') {
    rememberProjectOpen(id)
    if (id !== projectId) {
      setDetail(null)
      setAssetPreview(null)
      setScriptDirectorOpen(false)
      setScriptDirectorContext('')
      setScriptDirectorNodeSource(undefined)
      setScriptDirectorStageRequest(undefined)
    }
    setProjectId(id)
    if (workspace === 'script') openScriptEditor()
    else { setScriptEditorOpen(false); setTab('canvas') }
    setMobileMenu(false)
  }

  function openRecentCanvas(canvas: ProjectCanvasInfo) {
    rememberCanvas(canvas.project_id, canvas.id)
    canvasLocations.current.set(canvas.project_id, { view: 'canvas', storyboardId: null })
    openProject(canvas.project_id, 'canvas')
  }

  async function switchProject(id: string | null) {
    if (!id || id === projectId || busy || assetDownload.downloading || !projects.some(project => project.id === id)) return
    if (!await canLeaveProjectWorkspace()) return
    setBasicCutDirty(false)
    rememberProjectOpen(id)
    setDetail(null)
    setAssetPreview(null)
    setSelectedAssetIds([])
    setAssetNameNodes(null)
    setCandidateReview(null)
    setShowProductionRange(false)
    setShowTimelinePreview(false)
    setSpeechProjectId(null)
    setStoryboardOpen(false)
    setScriptDirectorOpen(false)
    setScriptDirectorContext('')
    setScriptDirectorNodeSource(undefined)
    setScriptDirectorStageRequest(undefined)
    setScriptEditorOpen(false)
    clearAssetFilters()
    setNotice(null)
    setProjectId(id)
  }

  const canvasOpen = tab === 'canvas' && !scriptEditorOpen
  const directorWorkspace = tab === 'settings' || tab === 'source' ? tab : null
  const projectWorkspace: ProjectWorkspace | null = scriptEditorOpen
    ? 'script'
    : ['canvas', 'visuals', 'studio'].includes(tab)
      ? tab as ProjectWorkspace
      : null
  const openMobileNavigation = () => setMobileMenu(true)
  const globalControls = <><ThemeToggle /><ActionIcon className="mobile-toggle" variant="subtle" aria-label="打开导航" onClick={openMobileNavigation}><Menu size={18} /></ActionIcon></>
  const projectScope = <Select className="header-project-switcher" aria-label="切换项目" placeholder="选择项目" value={projectId}
    onChange={switchProject} data={projects.map(project => ({ value: project.id, label: project.name }))} searchable allowDeselect={false}
    disabled={busy || assetDownload.downloading} rightSection={<ChevronDown size={14} />} comboboxProps={{ width: 300, position: 'bottom-end' }} />
  const deliveryNavigation = <div className="delivery-navigation">
    <Tabs value={finalCutMode} onChange={value => { if (value === 'basic' || value === 'storyboard') void changeFinalCutMode(value) }}>
      <Tabs.List aria-label="成片工作区"><Tabs.Tab value="basic">独立剪辑</Tabs.Tab><Tabs.Tab value="storyboard">分镜成片</Tabs.Tab></Tabs.List>
    </Tabs>
    <Button variant="subtle" size="compact-sm" onClick={() => void openSpeech()} disabled={!detail} leftSection={<Mic2 size={15} />}>配音</Button>
  </div>
  return <div className={`app-shell has-workspace-navigation ${canvasOpen ? 'canvas-workspace' : ''} ${scriptEditorOpen ? 'script-editor-fullscreen' : ''} ${tab === 'projects' ? 'projects-workspace' : ''}`}>
    <FileButton ref={fileInput} accept="image/png,image/jpeg,image/webp,video/mp4,video/quicktime,audio/mpeg,audio/wav,audio/mp4" multiple onChange={files => void uploadFiles(files)}>{() => null}</FileButton>
    <aside className={`sidebar ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
      <div className="brand">
        <div className="brand-mark"><Clapperboard size={21} /></div>
        <div className="brand-copy"><strong>视频创作台</strong><span>我的工作区</span></div>
        <ActionIcon className="sidebar-close" variant="subtle" aria-label="关闭导航" onClick={() => setMobileMenu(false)}><X size={19} /></ActionIcon>
      </div>
      <nav className="main-nav" aria-label="主导航">
        {tabs.map(({ id, label, icon: Icon }) => <UnstyledButton key={id} className={tab === id ? 'active' : ''} onClick={() => selectedNav(id)} aria-label={label} aria-current={tab === id ? 'page' : undefined} title={label}><Icon size={17} /><span>{label}</span></UnstyledButton>)}
      </nav>
      <div className="sidebar-footer">
        <span className="sidebar-status-label"><span className="status-dot" /><span className="sidebar-status-text">本地工作区</span></span>
        <Tooltip label={sidebarCollapsed ? '展开导航' : '收起导航'} position="right">
          <ActionIcon className="sidebar-collapse" variant="subtle" aria-label={sidebarCollapsed ? '展开导航' : '收起导航'} onClick={() => setSidebarCollapsed((collapsed) => !collapsed)}>
            {sidebarCollapsed ? <PanelLeftOpen size={18} /> : <PanelLeftClose size={18} />}
          </ActionIcon>
        </Tooltip>
      </div>
    </aside>
    <Drawer opened={mobileMenu} onClose={() => setMobileMenu(false)} title="视频创作台" size={260} zIndex={300} closeButtonProps={{ 'aria-label': '关闭导航' }} classNames={{ content: 'mobile-nav-panel', header: 'mobile-nav-header', body: 'mobile-nav-body' }}>
      <nav className="main-nav" aria-label="主导航">
        {tabs.map(({ id, label, icon: Icon }) => <UnstyledButton key={id} className={tab === id ? 'active' : ''} onClick={() => selectedNav(id)} aria-label={label} aria-current={tab === id ? 'page' : undefined} title={label}><Icon size={17} /><span>{label}</span></UnstyledButton>)}
      </nav>
    </Drawer>

    <main className={`main-content ${canvasOpen ? 'is-canvas' : ''} ${tab === 'studio' ? 'is-final-cut' : ''} ${tab === 'studio' && finalCutMode === 'basic' ? 'is-basic-final-cut' : ''}`}>
      {projectWorkspace && projectDetail && <ProjectWorkspaceNav projects={projects} projectId={projectDetail.id} value={projectWorkspace}
        onChange={value => { void navigateProjectWorkspace(value) }} onProjectChange={value => { void switchProject(value) }}
        onBack={() => { void selectedNav('projects') }} onMenu={() => setMobileMenu(true)} onRename={() => { void renameProject(projectDetail) }} />}

      {notice && <Notification className="app-notice" classNames={{ closeButton: 'app-notice-close' }} role="status" style={{ pointerEvents: 'none' }} closeButtonProps={{ 'aria-label': '关闭提示' }} onClose={() => setNotice(null)} color={notice.includes('失败') || notice.includes('错误') ? 'var(--fc-danger)' : 'var(--workspace-muted)'}>{notice}</Notification>}

      {tab === 'projects' && <section className="project-page" aria-label="项目">
        <div className="project-page-head">
          <div className="project-page-title"><h2>我的项目</h2></div>
          <div className="project-page-actions"><ThemeToggle /><Button size="sm" disabled={busy} leftSection={<Plus size={15} />} onClick={openNewProject}>新建项目</Button><ActionIcon className="mobile-toggle" variant="subtle" aria-label="打开导航" onClick={() => setMobileMenu(true)}><Menu size={20} /></ActionIcon></div>
        </div>
        <div className="project-page-toolbar">
          <div className="project-page-toolbar-start"><Tabs className="project-view-tabs" value={projectView} onChange={value => value && setProjectView(value)}><Tabs.List aria-label="项目列表范围"><Tabs.Tab value="all">全部项目</Tabs.Tab><Tabs.Tab value="recent">最近打开</Tabs.Tab></Tabs.List></Tabs>{projectQuery.trim() && <span className="project-search-count" role="status">{visibleProjects.length} 个结果</span>}</div>
          <div className="project-page-tools"><TextInput size="sm" aria-label="搜索项目" placeholder="搜索项目或简介" leftSection={<Search size={15} />} value={projectQuery} onChange={(event) => setProjectQuery(event.currentTarget.value)} /><Select size="sm" aria-label="项目排序" value={projectSort} onChange={(value) => { if (value) setProjectSort(value as typeof projectSort) }} data={[{ value: 'updated', label: projectView === 'recent' ? '最近打开' : '最近更新' }, { value: 'created', label: '最近创建' }, { value: 'name', label: '名称排序' }]} allowDeselect={false} />
            {!projectSelectionMode && <Tooltip label="批量管理"><ActionIcon variant="subtle" aria-label="批量管理" disabled={busy || !projects.length}
              onClick={() => setProjectSelectionMode(true)}><SquareCheckBig size={16} /></ActionIcon></Tooltip>}
          </div>
        </div>
        {projectSelectionMode && <div className="project-batch-toolbar" role="region" aria-label="项目批量管理">
          <Checkbox label="全选当前结果" checked={visibleProjects.length > 0 && selectedVisibleProjectCount === visibleProjects.length} indeterminate={selectedVisibleProjectCount > 0 && selectedVisibleProjectCount < visibleProjects.length} disabled={busy || !visibleProjects.length} onChange={(event) => {
            const checked = event.currentTarget.checked
            setSelectedProjectIds(selected => checked ? [...new Set([...selected, ...visibleProjects.map(project => project.id)])] : selected.filter(id => !visibleProjects.some(project => project.id === id)))
          }} />
          <span className="project-batch-count" role="status">已选 {selectedProjectIds.length} 个项目{selectedProjectIds.length > selectedVisibleProjectCount && <small>（{selectedProjectIds.length - selectedVisibleProjectCount} 个不在当前结果中）</small>}</span>
          <div className="project-batch-actions">
            <Button size="sm" variant="default" disabled={busy} onClick={() => { setSelectedProjectIds([]); setProjectSelectionMode(false) }}>取消批量管理</Button>
            <Button size="sm" color="red" leftSection={<Trash2 size={15} />} loading={busy} disabled={!selectedProjectIds.length} onClick={() => void deleteSelectedProjects()}>删除所选项目</Button>
          </div>
        </div>}
        <div className={`project-gallery${projectSelectionMode ? ' is-selecting' : ''}`} data-project-count={visibleProjects.length}>
          {visibleProjects.map(project => { const cover = project.id === detail?.id ? detail.assets.find((asset) => asset.kind === 'image' || asset.kind === 'video') || null : projectCovers[project.id]; return <article className={`project-card${!cover ? ' project-card-no-cover' : ''}${projectSelectionMode && selectedProjectIds.includes(project.id) ? ' project-card-selected' : ''}`} key={project.id}>
            <UnstyledButton className="project-card-main" disabled={busy} aria-pressed={projectSelectionMode ? selectedProjectIds.includes(project.id) : undefined} onClick={() => projectSelectionMode ? toggleProjectSelection(project.id) : openProject(project.id)}><div className="project-cover">{cover ? <AssetPreview asset={cover} compact /> : <div className="project-cover-empty" aria-hidden="true"><Clapperboard size={29} strokeWidth={1.25} /></div>}<span className="project-cover-ratio">{project.ratio}</span></div><div className="project-card-meta"><strong className="truncate">{project.name}</strong><small>{dateLabel(project.updated_at)} 更新</small></div></UnstyledButton>
            {projectSelectionMode ? <Checkbox className="project-card-select" aria-label={`选择项目：${project.name}`} checked={selectedProjectIds.includes(project.id)} disabled={busy} onChange={() => toggleProjectSelection(project.id)} /> : <MantineMenu shadow="md" width={164} position="bottom-end">
              <MantineMenu.Target><ActionIcon className="project-card-more" variant="subtle" aria-label={`项目操作：${project.name}`} onClick={(event) => event.stopPropagation()}><MoreHorizontal size={17} /></ActionIcon></MantineMenu.Target>
              <MantineMenu.Dropdown><MantineMenu.Item onClick={() => void renameProject(project)}>重命名</MantineMenu.Item><MantineMenu.Divider /><MantineMenu.Item color="red" onClick={() => { if (project.id === projectId) void deleteProject(); else void (async () => { if (!await confirm({ title: `删除项目「${project.name}」`, message: '项目中的镜头、素材和任务记录都会被删除。', confirmLabel: '删除项目', danger: true })) return; await action(async () => { await api(`/projects/${project.id}`, { method: 'DELETE' }); await refreshProjects() }, '项目已删除') })() }}>删除项目</MantineMenu.Item></MantineMenu.Dropdown>
            </MantineMenu>}
          </article> })}
          {!visibleProjects.length && <div className="project-page-empty">{projectView === 'recent' && !projectQuery.trim() ? <><Clock3 size={26} /><strong>还没有最近打开的项目</strong><Button variant="subtle" onClick={() => setProjectView('all')}>查看全部项目</Button></> : projectQuery.trim() ? <><Search size={26} strokeWidth={1.5} /><strong>没有匹配的项目</strong><span>换个关键词试试。</span></> : <><Clapperboard size={34} strokeWidth={1.25} /><strong>下一个故事，从这里开始</strong><Button disabled={busy} leftSection={<Plus size={15} />} onClick={openNewProject}>新建项目</Button></>}</div>}
        </div>
        {!projectSelectionMode && !projectQuery.trim() && (recentDocument || continueCanvas) && <section className="project-continue" aria-label="继续创作">
          <header><h3>继续创作</h3><span>{projects.find(project => project.id === recentProjectId)?.name}</span></header>
          {recentDocument && <div className="project-continue-row">
            <FileText size={18} /><div><strong>{recentDocument.title}</strong><small>{recentDocument.episode_number ? '分集剧本' : '剧本文档'}</small></div>
            <Button size="compact-sm" variant="subtle" rightSection={<ArrowRight size={13} />}
              onClick={() => openScriptEditor(recentDocument.episode_number ? `episode-${recentDocument.episode_number}` : recentDocument.artifact_type)}>打开剧本</Button>
          </div>}
          {continueCanvas && <div className="project-continue-row">
            <Workflow size={18} /><div><strong>{continueCanvas.name}</strong><small>工作流画布</small></div>
            <Button size="compact-sm" variant="subtle" rightSection={<ArrowRight size={13} />} onClick={() => openRecentCanvas(continueCanvas)}>打开画布</Button>
          </div>}
        </section>}
      </section>}

      {!projectDetail && tab !== 'models' && tab !== 'projects' && tab !== 'skills' ? <div className="empty-workspace">
        <div className="empty-workspace-controls">{globalControls}</div>
        <div className="empty-workspace-icon"><Clapperboard size={31} /></div>
        <h1>还没有项目</h1><p>先创建项目，再在画布中添加内容和生成节点。</p>
        <Button onClick={openNewProject} leftSection={<Plus size={17} />}>新建项目</Button>
      </div> : null}

      {detail && scriptEditorOpen && <div className="script-page-host script-page-overlay">
        <ScriptEditor
          key={`script-editor-${detail.id}`}
          initialSection={scriptEditorSection || firstEpisodeSection(detail)}
          detail={detail}
          models={models}
          providers={providers}
          onRefresh={() => refreshDetail(detail.id)}
          registerNavigationGuard={registerScriptGuard}
          onOpenModels={() => { void selectedNav('models') }}
          onOpenCanvas={() => { void navigateProjectWorkspace('canvas') }}
          onOpenShotManager={sceneIds => {
            setShotManagementRequest({ projectId: detail.id, id: crypto.randomUUID(), sceneIds: sceneIds || [] })
            void navigateProjectWorkspace('shots')
          }}
          onOpenSource={() => { void navigateProjectWorkspace('source') }}
          onSupplementStage={async (stage, artifactType) => {
            if (!await canLeaveProjectWorkspace()) return
            setScriptEditorOpen(false)
            openScriptDirector('all', { stage, episode_number: 0, intent: 'stage_design',
              operation: artifactType ? 'generate' : 'supplement', ...(artifactType ? { artifact_types: [artifactType] } : {}) })
          }}
          onNotice={setNotice}
        />
      </div>}

      {detail && (canvasOpen || tab === 'shots') && <ProjectCanvas key={`project-canvas-${detail.id}`} detail={detail} models={models} providers={providers}
        initialLocation={canvasLocations.current.get(detail.id)}
        projectHeader={canvasOpen}
        shotHeaderControls={tab === 'shots' ? globalControls : undefined}
        workspace={tab === 'shots' ? 'shots' : 'canvas'}
        registerNavigationGuard={registerWorkspaceGuard}
        onCloseShotWorkspace={() => { setTab('canvas') }}
        onOpenShotWorkspace={() => { setScriptEditorOpen(false); setTab('shots') }}
        onOpenVisualWorkspace={() => { void navigateProjectWorkspace('visuals') }}
        shotManagementRequest={shotManagementRequest?.projectId === detail.id ? shotManagementRequest : null}
        onShotManagementRequestHandled={id => setShotManagementRequest(current => current?.id === id ? null : current)}
        optimizedPromptDraft={optimizedPromptDraft?.projectId === detail.id ? optimizedPromptDraft : null}
        onOptimizedPromptDraftApplied={() => setOptimizedPromptDraft(null)}
        onLocationChange={location => { canvasLocations.current.set(detail.id, location) }}
        onRefresh={async () => { await refreshDetail(detail.id) }}
        onRenameProject={renameCurrentProject}
        onOpenModels={() => { void selectedNav('models') }}
        onOpenScriptCreator={() => openScriptEditor()}
        onOpenSpeech={() => { void navigateProjectWorkspace('speech') }}
        onOpenScriptDocument={artifact => openScriptEditor(artifact.episode_number ? `episode-${artifact.episode_number}` : artifact.artifact_type)}
        registerNodeProposalActions={actions => { canvasNodeProposalActions.current = actions }}
        onOpenScriptDirector={(focusArtifact = 'all', context, source) => {
          openScriptDirector(focusArtifact, undefined, context, source)
        }}
        onNavigate={(destination) => { void selectedNav(destination) }} />}

      {detail && tab === 'visuals' && <VisualWorkspace detail={detail} models={models} providers={providers}
        onRefresh={async () => { await refreshDetail(detail.id) }} onClose={() => { setTab('canvas') }}
        onNotice={setNotice} registerNavigationGuard={registerWorkspaceGuard} onWorkspaceChange={value => { void navigateProjectWorkspace(value) }} onOpenCanvas={profile => {
          window.sessionStorage.setItem(`visual-canvas-open:${detail.id}`, JSON.stringify([profile.id]))
          void navigateProjectWorkspace('canvas')
        }} />}
      {detail && (tab === 'speech' || speechProjectId === detail.id) && <SpeechStudio key={`speech-${detail.id}:${finalCutCanvasId || 'project'}`} projectId={detail.id} projectName={detail.name}
        presentation={tab === 'speech' ? 'page' : 'modal'} registerNavigationGuard={registerWorkspaceGuard}
        headerControls={globalControls}
        scenes={detail.script.scenes} shots={detail.shots} finalCutCanvasId={tab === 'speech' ? speechCanvasScope : finalCutCanvasId} initialLineId={speechFocus.lineId} initialSceneId={speechFocus.sceneId} initialShotId={speechFocus.shotId}
        onWorkspaceChange={workspace => { void navigateProjectWorkspace(workspace, workspace === 'studio') }}
        onOpenFinalCut={() => { setSpeechProjectId(null); setTab('studio'); void refreshDetail(detail.id) }}
        onClose={() => { setSpeechProjectId(null); if (tab === 'speech') setTab('canvas'); void refreshDetail(detail.id) }} onAssetsChanged={() => refreshDetail(detail.id)} />}

      {projectDetail && scriptDirectorOpen && <ScriptDirectorPanel
        key={`script-director-${projectDetail.id}`}
        hidden={!directorWorkspace && !(canvasOpen && canvasDirectorVisible)}
        presentation={directorWorkspace ? 'workspace' : 'floating'}
        workspace={directorWorkspace ?? 'chat'}
        headerControls={globalControls}
        onWorkspaceChange={value => { void navigateProjectWorkspace(value === 'chat' ? 'script' : value) }}
        registerNavigationGuard={registerDirectorGuard}
        openRequestId={scriptDirectorOpenRequest}
        detail={projectDetail}
        models={models}
        providers={providers}
        focusArtifact={scriptDirectorFocus}
        initialContext={scriptDirectorContext}
        canvasNodeSource={scriptDirectorNodeSource}
        onApplyCanvasNodeProposal={async proposal => {
          const actions = canvasNodeProposalActions.current
          if (!actions) throw new Error('对应画布尚未打开，请返回来源画布后再确认方案')
          return actions.apply(proposal)
        }}
        initialStageRequest={scriptDirectorStageRequest}
        onRefresh={async () => { await refreshDetail(projectDetail.id) }}
        onClose={() => { if (tab === 'settings' || tab === 'source') { void navigateProjectWorkspace('script') } else setCanvasDirectorVisible(false) }}
        onOpenModels={() => { void selectedNav('models') }}
        onOpenDocument={artifact => openScriptEditor(artifact.episode_number ? `episode-${artifact.episode_number}` : artifact.artifact_type)}
        onOpenShotManager={sceneIds => {
          setShotManagementRequest({ projectId: projectDetail.id, id: crypto.randomUUID(), sceneIds: sceneIds || [] })
          void navigateProjectWorkspace('shots')
        }}
        onNotice={setNotice}
      />}

      {projectDetail && tab === 'studio' && finalCutMode === 'basic' && <BasicFinalCutStudio
        key={`basic-final-cut-${projectDetail.id}`}
        detail={projectDetail}
        sourceCanvasId={rememberedCanvas(projectDetail.id)}
        onRefresh={() => refreshDetail(projectDetail.id)}
        onOpenSpeech={lineId => openSpeech(lineId)}
        onNotice={setNotice}
        onDirtyChange={setBasicCutDirty}
        navigation={deliveryNavigation}
      />}

      {projectDetail && storyboardCutOpen && <header className="delivery-header" aria-label="分镜成片工具栏">
        {deliveryNavigation}
        <div className="delivery-actions">
        <Select className="delivery-scope" aria-label="切换成片制作方案" placeholder={finalCut.loading ? '正在读取方案…' : '选择制作方案'}
          value={finalCutCanvasId} data={finalCut.choices.map(canvas => ({ value: canvas.id, label: canvas.design_id ? canvas.name : `${canvas.name} · 默认方案` }))}
          onChange={value => { setNotice(null); finalCut.choose(value) }} allowDeselect={false} searchable disabled={busy || !finalCut.choices.length} />
        {detail && <><FinalCutOutputSettings detail={detail} onRefresh={() => refreshDetail(detail.id)} />
          {latestExportAsset && <Tooltip label="下载最近成片"><ActionIcon component="a" variant="default" href={latestExportAsset.url} download aria-label="下载最近成片"><Download size={16} /></ActionIcon></Tooltip>}
          <Button onClick={exportVideo} disabled={busy || !canExport} title={!canExport ? '请先为制作范围内的镜头选定有效片段' : '导出视频'} leftSection={<Download size={16} />}>导出成片</Button></>}
        </div>
      </header>}
      {projectDetail && storyboardCutOpen && !detail && <div className="final-cut-scope-state" role={finalCut.error ? 'alert' : 'status'}>
        {finalCut.error || '正在读取所选方案的镜头与成片…'}
        {finalCut.error && <Button variant="subtle" size="xs" onClick={finalCut.retry}>重新加载</Button>}
      </div>}

      {detail && storyboardCutOpen && <div className="studio-layout final-cut-workspace" aria-label="成片工作台">
        <section className="shot-rail" aria-label="分镜列表">
          <div className="panel-heading"><div><span className="eyebrow">入片顺序</span><h2>镜头 <span className="panel-count">{detail.shots.length}</span></h2></div></div>
          <div className="shot-list">
            {detail.shots.map((shot, index) => {
              const asset = assetMap.get(shot.selected_asset_id || '')
              return <UnstyledButton key={shot.id} className={`shot-item ${shot.id === shotId ? 'selected' : ''}`} onClick={() => setShotId(shot.id)}>
                <div className="shot-thumb"><AssetPreview asset={asset} compact /></div>
                <div className="shot-item-copy"><span className="shot-number">{String(index + 1).padStart(2, '0')} · {clipMap.has(shot.id) ? `${secondsLabel(clipDuration(clipMap.get(shot.id)))} 入片` : `${shot.duration}s 规划`}</span><strong className="truncate">{shot.title}</strong><small className="truncate">{detail.script.scenes.find((scene) => scene.id === shot.source_scene_id)?.heading || (asset ? '已选成片素材' : '待选素材')}</small></div>
                {asset && <Check className="shot-check" size={14} />}
              </UnstyledButton>
            })}
            {!detail.shots.length && <div className="rail-empty">还没有镜头</div>}
          </div>
          <Button variant="default" onClick={returnToCanvas} leftSection={<Layers3 size={16} />}>在画布制作镜头</Button>
        </section>

        <section className="workspace-center">
          {currentShot ? <>
            <div className="workspace-header"><div><span className="eyebrow">镜头 {String(shotIndex + 1).padStart(2, '0')} / {String(detail.shots.length).padStart(2, '0')}{currentScene && ` · ${currentScene.heading}`}</span><h1>{currentShot.title}</h1></div><div className="workspace-header-actions"><Tooltip label="前移镜头"><ActionIcon variant="subtle" aria-label="前移镜头" disabled={shotIndex <= 0} onClick={() => moveShot(currentShot, -1)}><ArrowUp size={17} /></ActionIcon></Tooltip><Tooltip label="后移镜头"><ActionIcon variant="subtle" aria-label="后移镜头" disabled={shotIndex === detail.shots.length - 1} onClick={() => moveShot(currentShot, 1)}><ArrowDown size={17} /></ActionIcon></Tooltip></div></div>
            <Tabs value={cutPreviewMode} onChange={value => value && setCutPreviewMode(value)} className="final-cut-preview-tabs"><Tabs.List><Tabs.Tab value="cut">实际入片</Tabs.Tab><Tabs.Tab value="source">原始素材</Tabs.Tab></Tabs.List></Tabs>
            {currentClip && cutPreviewMode === 'cut' ? <div className="final-cut-current-preview"><TimelinePreview key={`${currentShot.id}:${currentClip.id}`} clips={[currentClip]} assets={detail.assets} shots={[currentShot]} ratio={detail.ratio} speechAudio={currentSpeechAudio} audioSettings={detail.audio_settings} musicOffsetMs={currentStart} active={!showTimelinePreview && speechProjectId !== detail.id && !candidateReview}
              musicAsset={detail.assets.find(asset => asset.id === detail.music_asset_id && asset.kind === 'audio')} /></div>
              : <div className={`viewer ${detail.ratio === '9:16' ? 'viewer-portrait' : ''}`}>{selectedAsset ? <AssetPreview asset={selectedAsset} /> : <div className="viewer-overlay"><span className="viewer-reticle"><Film size={29} strokeWidth={1.3} /></span><strong>预览画面</strong><span>从下方选定成片素材后显示在这里</span></div>}</div>}
            <section className="cut-editor" aria-label="镜头衔接">
              <div className="cut-editor-head"><div><span className="eyebrow">镜头衔接</span><h2>{previousShot ? '与上一镜对照' : '开场状态'}</h2></div><span className={`cut-status ${currentClip ? 'ready' : ''}`}>{currentClip ? `实际入片 ${secondsLabel(clipDuration(currentClip))}` : '先选成片素材'}</span></div>
              {!previousShot && <div className="cut-continuity"><div><span>当前镜开始状态</span><p>{currentShot.start_state || '尚未记录'}</p></div><div><span>当前镜结束状态</span><p>{currentShot.end_state || '尚未记录'}</p></div></div>}
              {previousShot && <>
                <div className="cut-compare">
                  <CutFrame asset={previousAsset} timeMs={previousClip ? Math.max(previousClip.in_ms, previousClip.out_ms - 40) : 0} caption="上一镜 · 尾帧" />
                  <ArrowRight className="cut-compare-arrow" size={18} aria-hidden="true" />
                  <CutFrame asset={selectedAsset} timeMs={Number.isFinite(inMs) ? Math.max(0, inMs) : currentClip?.in_ms || 0} caption="当前镜 · 首帧" />
                </div>
                <div className="cut-continuity"><div><span>上一镜结束状态</span><p>{previousShot.end_state || '尚未记录'}</p></div><div><span>当前镜开始状态</span><p>{currentShot.start_state || '尚未记录'}</p></div></div>
                {currentShot.cut_note && <p className="cut-note"><strong>接镜要求</strong>{currentShot.cut_note}</p>}
                <Button variant="default" size="xs" onClick={() => void openShotInCanvas(currentShot.id)} loading={busy} leftSection={<Layers3 size={14} />}>回画布调整接镜</Button>
              </>}

            </section>
            <div className="candidates-head"><div><h2>可用素材 <Badge variant="light" color="gray">{shotAssets.length}</Badge></h2><span className="section-note">选择用于最终成片的版本</span></div><div className="candidate-head-actions"><CandidateCompare shot={currentShot} assets={detail.assets} reviews={detail.asset_reviews} selectedAssetId={currentShot.selected_asset_id} /><Button variant="default" onClick={() => fileInput.current?.click()} leftSection={<Upload size={16} />}>导入素材</Button></div></div>
            <div className="candidate-grid">
              {shotAssets.map((asset) => {
                const review = reviewsByAsset.get(asset.id)
                const status = review?.status || 'pending'
                return <div className={`candidate ${currentShot.selected_asset_id === asset.id ? 'chosen' : ''} ${status === 'rejected' ? 'rejected' : ''}`} key={asset.id}>
                <div className="candidate-media"><AssetPreview asset={asset} compact /></div>
                <div className="candidate-info"><span>{asset.source === 'upload' ? '本地导入' : models.find((model) => model.id === asset.model_id)?.name || '生成素材'}</span><small>{dateLabel(asset.created_at)}</small></div>
                {asset.kind !== 'text' && <div className="candidate-review-summary"><Badge size="xs" variant="light" color={status === 'approved' ? 'teal' : status === 'rejected' ? 'red' : 'gray'}>{reviewStatusText[status]}</Badge>{currentShot.selected_asset_id === asset.id && <span>已入片</span>}</div>}
                {review?.note && <p className="candidate-review-note" title={review.note}>{review.note}</p>}
                <div className="candidate-actions"><Button variant="default" size="xs" onClick={() => openCandidateReview(asset)} disabled={busy} leftSection={<Eye size={14} />}>审核</Button><Button variant={currentShot.selected_asset_id === asset.id ? 'light' : 'default'} color={currentShot.selected_asset_id === asset.id ? 'teal' : 'studio'} size="xs" onClick={() => selectCandidate(asset.id)} disabled={busy || status === 'rejected' || currentShot.selected_asset_id === asset.id} leftSection={currentShot.selected_asset_id === asset.id ? <Check size={14} /> : undefined}>{status === 'rejected' ? '已拒绝' : currentShot.selected_asset_id === asset.id ? '已选用' : '选为成片'}</Button>{!asset.saved && <Button variant="subtle" size="xs" onClick={() => void saveAssetToLibrary(asset)} disabled={busy} leftSection={<Save size={13} />}>保存到资产</Button>}</div>
              </div>
              })}
              {!shotAssets.length && <div className="candidate-empty"><ImageIcon size={22} /><span>该镜头还没有可用素材，请回画布制作或导入素材</span></div>}
            </div>
            {continuity && <section className="continuity-panel" aria-label="连续性检查">
              <div className="continuity-head">
                <div><strong>连续性检查</strong><span>仅检查当前制作范围的镜头与相邻接镜</span></div>
                <Button variant="default" size="xs" loading={continuityLoading} onClick={() => void refreshContinuity()} leftSection={<RefreshCcw size={14} />}>刷新检查</Button>
              </div>
              <div className="continuity-semantic-controls">
                <Select aria-label="连续性语义检查模型" placeholder="选择文本模型" value={continuityModelId || null} onChange={value => selectContinuityModel(value || '')} data={continuityModels.map(model => ({ value: model.id, label: model.name }))} disabled={semanticChecking} />
                <TaskReasoningSelect reasoning={continuityReasoning} disabled={semanticChecking} />
                <Button variant="default" size="xs" loading={semanticChecking} disabled={!continuityModels.some(model => model.id === continuityModelId)} onClick={() => void analyzeContinuity()}>模型检查接镜状态</Button>
                <small>{continuity.semantic_review?.status === 'checked' ? '镜头文字状态已检查' : continuity.semantic_review?.status === 'stale' ? '镜头或资料已变化，请重新进行模型检查' : '素材与时长已检查，镜头文字状态尚未进行模型检查'}</small>
              </div>
              <div className="continuity-summary">
                <Badge variant="light" color={continuity.summary.error_count ? 'red' : 'teal'}>{continuity.summary.error_count} 个错误</Badge>
                <Badge variant="light" color={continuity.summary.warning_count ? 'yellow' : 'gray'}>{continuity.summary.warning_count} 个提醒</Badge>
                <span>{continuity.summary.status === 'ready' ? '已具备进入连续预览的基础条件' : continuity.summary.status === 'warning' ? '可以预览，但建议先处理提醒' : '处理错误后再进入连续预览'}</span>
              </div>
              {continuityIssues.length ? <div className="continuity-issues">
                {continuityIssues.map((item) => <div className={`continuity-issue continuity-${item.severity}`} key={item.key}>
                  <div className="continuity-issue-head"><Badge size="xs" variant="light" color={continuitySeverityColor(item.severity)}>{continuitySeverityLabel(item.severity)}</Badge><strong>{item.heading}</strong></div>
                  <ul>{item.checks.map((check) => <li key={`${item.key}-${check.code}`}>{check.message}</li>)}</ul>
                </div>)}
              </div> : <div className="continuity-empty"><Check size={15} />未发现素材与时长问题{continuity.semantic_review?.status === 'checked' ? '，文字状态检查无提醒' : '；文字状态尚未完成模型检查'}</div>}
            </section>}
          </> : <div className="no-shot"><Clapperboard size={30} /><h2>还没有入片镜头</h2>{detail.script.scenes.length > 0 && <Button variant="default" onClick={() => openScriptEditor()} leftSection={<ScrollText size={16} />}>打开剧本创作</Button>}<Button onClick={returnToCanvas} leftSection={<Layers3 size={16} />}>前往画布制作</Button></div>}
        </section>

        <aside className="inspector final-cut-inspector" aria-label="成片片段设置">
          <div className="inspector-scroll">
            <section className="final-cut-delivery-checks" aria-label="导出前检查">
              <h3>导出前检查</h3>
              <div><span>镜头就绪</span><strong>{readyCount} / {productionShots.length}</strong></div>
              <div><span>制作范围</span><strong>{productionRangeValid ? `${productionShots.length} 个镜头` : '待重新选择'}</strong></div>
              <div className="final-cut-delivery-actions">
                <CutReviewPanel key={`${detail.id}:${finalCutCanvasId}`} detail={detail} finalCutCanvasId={finalCutCanvasId} onChanged={async () => { await refreshDetail(detail.id) }} />
                <Button variant="default" size="xs" onClick={() => {
                  setRangeDraft({ start_shot_id: detail.production_range?.start_shot_id ?? null,
                    end_shot_id: detail.production_range?.end_shot_id ?? null })
                  setShowProductionRange(true)
                }} leftSection={<Scissors size={15} />}>制作范围</Button>
              </div>
            </section>
            {currentShot ? <>
              <div className="final-cut-shot-summary"><strong>{currentShot.title}</strong><span>{selectedAsset ? selectedAsset.filename : '尚未选定成片素材'}</span><small>规划 {currentShot.duration} 秒{currentClip ? ` · 实际入片 ${secondsLabel(clipDuration(currentClip))}` : ''}</small></div>
              {currentClip ? <div className="trim-editor"><div className="trim-editor-heading"><Scissors size={16} /><strong>成片取段</strong><span>规划 {currentShot.duration}s · 素材 {currentClip.source_duration_ms === null ? '静帧' : secondsLabel(currentClip.source_duration_ms)}</span></div><div className="trim-fields"><NumberInput label="素材入点" suffix=" 秒" min={0} max={currentClip.source_duration_ms === null ? 0 : currentClip.source_duration_ms / 1000} step={0.1} decimalScale={3} hideControls disabled={currentClip.source_duration_ms === null} value={trimIn} onChange={setTrimIn} /><NumberInput label={currentClip.source_duration_ms === null ? '画面停留至' : '素材出点'} suffix=" 秒" min={0.2} max={currentClip.source_duration_ms === null ? 30 : currentClip.source_duration_ms / 1000} step={0.1} decimalScale={3} hideControls value={trimOut} onChange={setTrimOut} /><Button variant="default" onClick={saveTrim} disabled={busy || !!trimIssue || !trimChanged} leftSection={<Save size={15} />}>保存取段</Button></div>{trimIssue && <span className="trim-error" role="status">{trimIssue}</span>}{selectedAsset?.kind === 'video' && <div className="source-audio-editor"><div className="trim-editor-heading"><Music2 size={16} /><strong>片段原声</strong><span>预览与导出使用同一设置</span></div><div className="source-audio-fields"><NumberInput label="原声音量" suffix=" %" min={0} max={200} step={10} decimalScale={0} hideControls value={sourceAudioPercent} onChange={setSourceAudioPercent} /><NumberInput label="首尾淡变" suffix=" 毫秒" min={0} max={500} step={50} decimalScale={0} hideControls value={sourceAudioFadeMs} onChange={setSourceAudioFadeMs} /><Button variant="default" onClick={() => setSourceAudioPercent(Number(sourceAudioPercent) === 0 ? 100 : 0)}>{Number(sourceAudioPercent) === 0 ? '恢复原声' : '静音'}</Button><Button variant="default" onClick={saveSourceAudio} disabled={busy || !!audioIssue || !audioChanged} leftSection={<Save size={15} />}>保存原声</Button></div>{audioIssue && <span className="trim-error" role="status">{audioIssue}</span>}</div>}</div> : <p className="cut-empty">选定候选素材后，可从素材中截取自然的动作片段，成片将按这里的入点和出点导出。</p>}
              <div className="inspector-divider" />
              <FinalCutSpeechPanel detail={detail} shot={currentShot} finalCutCanvasId={finalCutCanvasId} onRefresh={() => refreshDetail(detail.id)} onOpenSpeech={lineId => openSpeech(lineId)} />
            </> : <div className="final-cut-empty">选择一个镜头后，可设置入片区间和原声。</div>}
          </div>
          {currentShot && <div className="inspector-actions"><Button variant="default" onClick={() => void openShotInCanvas(currentShot.id)} loading={busy} leftSection={<Layers3 size={16} />}>在画布调整此镜头</Button></div>}
        </aside>
        <section className="timeline">
          <div className="timeline-head">
            <div><strong>成片时间线</strong><span className="timeline-duration">{productionRangeValid
              ? `本次 ${productionShots.length} 镜 · 可预览 ${secondsLabel(totalDurationMs)} / 规划 ${plannedDuration.toFixed(1)}s · ${readyCount}/${productionShots.length} 镜就绪`
              : '制作范围已失效，请重新选择'}</span>{productionRangeValid && <span className={`timeline-target ${totalDurationMs > targetSeconds * 1000 ? 'is-over' : ''}`}>目标约 {targetSeconds} 秒{totalDurationMs > targetSeconds * 1000 ? ` · 超出 ${secondsLabel(totalDurationMs - targetSeconds * 1000)}` : ''}</span>}</div>
            <div className="timeline-actions">
              <Button variant="default" size="xs" onClick={() => setShowTimelinePreview(true)} disabled={!canPreview}
                title={canPreview ? timelinePreview.complete ? '预览制作范围内的全部镜头' : `预览 ${readyCount} 个可用镜头，跳过 ${timelinePreview.missingShots.length} 个暂不可入片的镜头` : '选定至少一个有效片段后即可预览'}
                leftSection={<Play size={15} />}>连续预览</Button>
              <Button variant="default" size="xs" onClick={exportVideo} disabled={busy || !canExport} title={!canExport ? '请先为制作范围内的镜头选定有效片段' : '导出视频'} leftSection={<Download size={15} />}>导出视频</Button>
            </div>
          </div>
          {(speechTimeline.issues.length > 0 || unplacedSpeechCount > 0) && <div className="final-cut-audio-notice" role="status">{speechTimeline.issues[0]?.message || `${unplacedSpeechCount} 句已选用配音尚未加入成片`}<Button variant="subtle" size="compact-xs" onClick={() => openSpeech(speechAttentionLineId)}>处理配音</Button></div>}
          <FinalCutTimeline shots={productionShots} clips={detail.timeline_clips} assets={detail.assets} audio={speechTimeline.audio} musicAsset={detail.assets.find(asset => asset.id === detail.music_asset_id)} selectedShotId={shotId} onSelectShot={setShotId}
            onSelectSpeech={lineId => openSpeech(lineId, detail.shots.find(shot => shot.id === detail.speech?.placements?.find(item => item.line_id === lineId)?.shot_id))} />
        </section>
      </div>}

      {detail && tab === 'assets' && <section className="page-section asset-library-page">
        <div className="asset-library-shell">
          <section className="asset-library-main" aria-label={assetLibraryView === 'history' ? '生成历史' : '个人资产库'}>
            <div className="asset-history-head">
              <h1>资产库</h1>
              <div className="asset-history-actions">
                {projectScope}{globalControls}
                <Button className="asset-import-button" size="sm" disabled={busy} onClick={() => { setAssetImportFiles([]); setAssetImportError('') }} leftSection={<Upload size={16} />}>导入素材</Button>
              </div>
            </div>
            <nav className="asset-library-rail" aria-label="资产分类">
              <UnstyledButton type="button" className={assetLibraryView === 'history' ? 'active' : ''} aria-current={assetLibraryView === 'history' ? 'page' : undefined} onClick={() => switchAssetLibrary('history')}><span>生成历史</span><b>{historyAssets.length}</b></UnstyledButton>
              <UnstyledButton type="button" className={assetLibraryView === 'personal' ? 'active' : ''} aria-current={assetLibraryView === 'personal' ? 'page' : undefined} onClick={() => switchAssetLibrary('personal')}><span>个人资产库</span><b>{libraryAssets.length}</b></UnstyledButton>
            </nav>
            <div className="asset-library-filter-bar">
            <Tabs value={assetKindFilter} onChange={value => { if (value) setAssetKindFilter(value as typeof assetKindFilter) }} activateTabWithKeyboard={true} className="asset-history-tabs-root"><Tabs.List className="asset-history-tabs" aria-label="素材类型筛选">
              {[{ value: 'all', label: '全部' }, { value: 'image', label: '图片' }, { value: 'video', label: '视频' }, { value: 'audio', label: '音频' }, { value: 'text', label: '文本' }].map((item) => <Tabs.Tab type="button"   className={assetKindFilter === item.value ? 'active' : ''} key={item.value} onClick={() => { setAssetKindFilter(item.value as typeof assetKindFilter); setSelectedAssetIds([]) }} value={item.value}>{item.label} <span>{item.value === 'all' ? assetCollection.length : assetCollection.filter((asset) => asset.kind === item.value).length}</span></Tabs.Tab>)}
            </Tabs.List></Tabs>
            {(assetCollection.length > 0 || assetQuery) && <div className="asset-library-tools">
              <TextInput className="asset-search" aria-label="搜索素材" placeholder="搜索文件名、提示词或镜头" leftSection={<Search size={15} />} value={assetQuery} onChange={(event) => { setAssetQuery(event.currentTarget.value); setSelectedAssetIds([]) }} />
              <Select aria-label="素材来源筛选" value={assetSourceFilter} onChange={(value) => { if (value) { setAssetSourceFilter(value as typeof assetSourceFilter); setSelectedAssetIds([]) } }} data={[{ value: 'all', label: '全部来源' }, { value: 'generated', label: '模型生成' }, { value: 'upload', label: '本地导入' }, { value: 'export', label: '成片导出' }]} allowDeselect={false} />
              <div className="asset-display-controls">
                <Tooltip label={assetSort === 'newest' ? '最新创建在前' : '最早创建在前'}><ActionIcon variant="subtle" aria-label={assetSort === 'newest' ? '按创建时间倒序排列' : '按创建时间正序排列'} onClick={() => setAssetSort(current => current === 'newest' ? 'oldest' : 'newest')}>{assetSort === 'newest' ? <ArrowDownWideNarrow size={18} /> : <ArrowUpWideNarrow size={18} />}</ActionIcon></Tooltip>
                {visibleLibraryAssets.length > 0 && <Checkbox aria-label="全选当前筛选素材" checked={selectedVisibleAssetCount === visibleLibraryAssets.length} indeterminate={selectedVisibleAssetCount > 0 && selectedVisibleAssetCount < visibleLibraryAssets.length} onChange={toggleVisibleAssets} />}
                <Tooltip label={assetViewMode === 'grid' ? '切换为列表' : '切换为网格'}><ActionIcon variant="subtle" aria-label={assetViewMode === 'grid' ? '切换为列表' : '切换为网格'} onClick={() => setAssetViewMode(current => current === 'grid' ? 'list' : 'grid')}>{assetViewMode === 'grid' ? <List size={18} /> : <LayoutGrid size={18} />}</ActionIcon></Tooltip>
              </div>
            </div>}
            </div>

            {selectedAssetIds.length > 0 && <div className="asset-bulk-bar"><span>已选 {selectedAssetIds.length} 个</span><Button size="xs" variant="subtle" onClick={() => setSelectedAssetIds([])}>清除选择</Button><div className="asset-bulk-actions"><Button size="xs" variant="default" onClick={() => downloadAssets(selectedAssetIds)} loading={assetDownload.downloading} leftSection={<Download size={14} />}>{assetDownload.downloading ? '准备下载' : selectedAssetIds.length > 1 ? '下载 ZIP' : '下载'}</Button><Button size="xs" onClick={() => void openAssetCanvasTarget(selectedAssetIds)} leftSection={<Layers3 size={14} />}>加入画布</Button></div></div>}
            <Dropzone className="asset-content-dropzone" enablePointerEvents activateOnClick={false} activateOnKeyboard={false} activateOnDrag={assetLibraryView === 'personal'} disabled={busy} loading={busy && assetLibraryView === 'personal'}
              onDrop={files => { if (assetLibraryView === 'personal') void uploadFiles(files) }} onReject={() => assetLibraryView === 'personal' && setNotice('仅支持 PNG/JPG/WebP、MP4/MOV、MP3/WAV/M4A，单文件不超过 300 MB')} maxSize={300 * 1024 * 1024}
              accept={['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/quicktime', 'audio/mpeg', 'audio/wav', 'audio/mp4']}>
              {assetLibraryView === 'personal' && <div className="asset-drag-hint" aria-hidden="true"><Upload size={24} /><span>松开以导入图片、视频或音频</span></div>}
            <div className={`asset-grid asset-grid-${assetViewMode}`}>{visibleLibraryAssets.map((asset) => {
          const review = reviewsByAsset.get(asset.id)
          const selected = selectedAssetIds.includes(asset.id)
          const label = assetLabels.get(asset.id)
          const title = label?.title || asset.filename
          return <div className={`library-item ${selected ? 'is-selected' : ''}`} key={asset.id}>
          <div className="library-media"><UnstyledButton className="library-preview-button" aria-label={`预览 ${title}`} onClick={() => setAssetPreview(asset)}><AssetPreview asset={asset} compact /></UnstyledButton><label className="library-select" onClick={(event) => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}><Checkbox aria-label={`选择 ${title}`} checked={selected} onChange={() => toggleAssetSelection(asset.id)} /></label></div>
          <div className="library-copy"><strong className="library-asset-title" title={title}>{title}</strong>{(label?.context || label?.specs) && <small className="library-asset-context">{[label.context, label.specs].filter(Boolean).join(' · ')}</small>}<small>{assetKindLabel(asset.kind)} · {assetSourceLabel(asset.source)} · {dateLabel(asset.created_at)}</small>{asset.shot_id && <small className="library-shot">镜头：{detail.shots.find((shot) => shot.id === asset.shot_id)?.title || '未命名镜头'}</small>}{shotId && review && <Badge size="xs" variant="light" color={review.status === 'approved' ? 'teal' : review.status === 'rejected' ? 'red' : 'gray'}>{reviewStatusText[review.status]}</Badge>}</div>
          <div className="library-actions"><MantineMenu shadow="md" width={210} position="bottom-end"><MantineMenu.Target><ActionIcon variant="subtle" className="asset-card-more" aria-label={`素材操作：${title}`}><MoreHorizontal size={18} /></ActionIcon></MantineMenu.Target><MantineMenu.Dropdown>
            <MantineMenu.Item leftSection={<Pencil size={14} />} onClick={() => setAssetRename(asset)} disabled={busy}>重命名</MantineMenu.Item>
            {!asset.saved && <MantineMenu.Item leftSection={<Save size={14} />} onClick={() => void saveAssetToLibrary(asset)} disabled={busy}>保存到资产库</MantineMenu.Item>}
            {asset.kind === 'audio' && <MantineMenu.Item disabled={busy} leftSection={<Music2 size={14} />} onClick={() => action(async () => { await api(`/projects/${detail.id}`, json('PATCH', { music_asset_id: detail.music_asset_id === asset.id ? null : asset.id })); await refreshDetail() })}>{detail.music_asset_id === asset.id ? '取消用作配乐' : '用作配乐'}</MantineMenu.Item>}
            {asset.kind !== 'audio' && <MantineMenu.Item leftSection={<Layers3 size={14} />} onClick={() => void openAssetCanvasTarget([asset.id])} disabled={busy}>加入画布</MantineMenu.Item>}
            <MantineMenu.Item onClick={() => downloadAssets([asset.id])} disabled={assetDownload.downloading} leftSection={<Download size={14} />}>下载素材</MantineMenu.Item>
            </MantineMenu.Dropdown></MantineMenu>
          </div>
        </div>})}</div>
            {!visibleLibraryAssets.length && <div className="asset-history-empty" role="status">
              <span>{libraryEmptyText(assetLibraryView, assetCollection.length)}</span>
              {assetCollection.length > 0 && <Button type="button" onClick={clearAssetFilters} data-workspace-control="" variant="subtle">清除筛选</Button>}
            </div>}
            </Dropzone>
          </section>
        </div>
      </section>}

      {detail && tab === 'jobs' && <TaskRecords key={`task-records-${detail.id}`} detail={detail} models={models} providers={providers} busy={busy} headerControls={<>{projectScope}{globalControls}</>}
        onRefresh={() => refreshDetail(detail.id)} onPreview={setAssetPreview}
        onPromptOptimized={(job, prompt) => {
          validateOptimizedPromptReferences(job, detail)
          canvasLocations.current.set(detail.id, { view: 'canvas', storyboardId: null })
          setOptimizedPromptDraft({ id: crypto.randomUUID(), projectId: detail.id, job, prompt }); setTab('canvas')
        }}
        onOpenBusinessTask={task => {
          if (task.entry === 'storyboard') { setStoryboardTaskSceneIds(task.scope.scene_ids); setStoryboardOpen(true) }
          else if (task.entry === 'script') setScriptEditorOpen(true)
          else if (task.entry === 'speech') { setSpeechFocus({ shotId: task.scope.shot_ids[0], sceneId: task.scope.scene_ids[0] }); setSpeechProjectId(detail.id) }
          else if (task.entry === 'assets') setTab('assets')
          else if (task.scope.shot_ids[0]) void openShotInCanvas(task.scope.shot_ids[0])
          else setTab('canvas')
        }}
        onOpenCanvas={id => { if (id) void openShotInCanvas(id); else setTab('canvas') }}
        onOpenSpeech={() => { void navigateProjectWorkspace('speech') }}
        onRetry={job => { void action(async () => { await api(`/jobs/${job.id}/retry`, { method: 'POST' }); await refreshDetail() },
          jobRecoveryPresentation(job, models.find(model => model.id === job.model_id)?.modality)?.notice || '任务已重新入队') }} />}

      {tab === 'models' && <ModelSettings providers={providers} models={models} refresh={refreshCatalog} action={action} busy={busy} headerControls={globalControls} />}
      {tab === 'skills' && <SkillsCenter projectId={detail?.id} projectName={detail?.name} headerControls={globalControls} />}
      {detail && <StoryboardPlanner key={`storyboard-planner-${detail.id}`} opened={storyboardOpen} onClose={() => { setStoryboardOpen(false); setStoryboardTaskSceneIds(null) }} detail={detail} models={models.filter(model => providers.some(provider => provider.id === model.provider_id && provider.enabled))}
        initialSceneIds={storyboardTaskSceneIds || (currentScene ? [currentScene.id] : detail.script.scenes.map(scene => scene.id))} onRefresh={() => refreshDetail(detail.id)}
        onOpenCanvas={() => setTab('canvas')} onNotice={setNotice} />}
    </main>

    <Modal opened={!!newProject} onClose={() => { if (!busy) setNewProject(null) }} title="新建项目" size="sm" centered
      closeOnClickOutside={!busy} closeOnEscape={!busy} closeButtonProps={{ disabled: busy }}
      classNames={{ content: 'v4-fixed-dialog', body: 'v4-fixed-dialog-body' }}>
      {newProject && <form className="v4-dialog-form" onSubmit={event => { event.preventDefault(); void createProject() }}>
        <div className="v4-dialog-scroll">
          <TextInput label="项目名称" placeholder="给故事起个名字" value={newProject.name} onChange={event => {
            const name = event.currentTarget.value
            setNewProject(current => current && { ...current, name })
          }} maxLength={120} required disabled={busy} data-autofocus />
          <fieldset className="v4-dialog-ratio"><legend>画幅</legend><Button.Group>
            <Button type="button" variant={newProject.ratio === '16:9' ? 'filled' : 'default'} aria-pressed={newProject.ratio === '16:9'} disabled={busy} onClick={() => setNewProject(current => current && { ...current, ratio: '16:9' })}>16:9 横屏</Button>
            <Button type="button" variant={newProject.ratio === '9:16' ? 'filled' : 'default'} aria-pressed={newProject.ratio === '9:16'} disabled={busy} onClick={() => setNewProject(current => current && { ...current, ratio: '9:16' })}>9:16 竖屏</Button>
          </Button.Group></fieldset>
          <Select label="创作起点" value={newProject.entry} allowDeselect={false} disabled={busy}
            data={[{ value: 'settings', label: '从创作设定开始' }, { value: 'source', label: '上传已有剧本' }]}
            onChange={entry => { if (entry === 'settings' || entry === 'source') setNewProject(current => current && { ...current, entry }) }} />
          {newProjectError && <p role="alert" className="v4-dialog-error">{newProjectError}</p>}
        </div>
        <footer className="v4-dialog-actions"><Button type="button" variant="default" disabled={busy} onClick={() => setNewProject(null)}>取消</Button>
          <Button type="submit" loading={busy} disabled={!newProject.name.trim()}>开始创作</Button></footer>
      </form>}
    </Modal>
    <Modal opened={!!assetCanvasTarget && assetCanvasTarget.projectId === projectId} onClose={() => { if (!busy) setAssetCanvasTarget(null) }}
      title="加入画布" size="sm" centered closeOnClickOutside={!busy} closeOnEscape={!busy} closeButtonProps={{ disabled: busy }}
      classNames={{ content: 'v4-fixed-dialog', body: 'v4-fixed-dialog-body' }}>
      {assetCanvasTarget && <div className="v4-dialog-form">
        <div className="v4-dialog-scroll">
          <Select label="目标画布" value={assetCanvasTarget.canvasId} allowDeselect={false} disabled={busy}
            data={assetCanvasTarget.canvases.map(canvas => ({ value: canvas.id, label: canvas.name }))}
            onChange={canvasId => setAssetCanvasTarget(current => current && { ...current, canvasId })} />
          {assetCanvasError && <p className="v4-dialog-error" role="alert">{assetCanvasError}</p>}
        </div>
        <footer className="v4-dialog-actions"><Button variant="default" disabled={busy} onClick={() => setAssetCanvasTarget(null)}>取消</Button>
          <Button loading={busy} disabled={!assetCanvasTarget.canvasId} onClick={() => void addAssetsToCanvas()}>加入画布</Button></footer>
      </div>}
    </Modal>
    <Modal opened={assetImportFiles !== null} onClose={() => { if (!busy) setAssetImportFiles(null) }} title="导入素材" size="sm" centered
      closeOnClickOutside={!busy} closeOnEscape={!busy} closeButtonProps={{ disabled: busy }}
      classNames={{ content: 'v4-fixed-dialog', body: 'v4-fixed-dialog-body' }}>
      <div className="v4-dialog-form">
        <div className="v4-dialog-scroll">
          <Dropzone className="v4-import-zone" activateOnClick={false} activateOnKeyboard={false} disabled={busy}
            accept={['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/quicktime', 'audio/mpeg', 'audio/wav', 'audio/mp4']}
            maxSize={300 * 1024 * 1024} onDrop={files => { setAssetImportFiles(files); setAssetImportError('') }}
            onReject={() => setAssetImportError('格式不支持或文件超过 300 MB')}>
            <Upload size={21} aria-hidden="true" /><strong>将素材拖到这里</strong><small>PNG、JPG、WebP、MP4、MOV、MP3、WAV、M4A · 单文件不超过 300 MB</small>
            <FileButton multiple accept=".png,.jpg,.jpeg,.webp,.mp4,.mov,.mp3,.wav,.m4a" onChange={files => { if (files.length) { setAssetImportFiles(files); setAssetImportError('') } }}>
              {props => <Button {...props} variant="default" size="compact-sm" disabled={busy}>选择文件</Button>}
            </FileButton>
          </Dropzone>
          {!!assetImportFiles?.length && <ul className="v4-import-files" aria-label="待导入文件">{assetImportFiles.map((file, index) => <li key={`${file.name}:${index}`}>{file.name}</li>)}</ul>}
          {assetImportError && <p className="v4-dialog-error" role="alert">{assetImportError}</p>}
        </div>
        <footer className="v4-dialog-actions"><Button variant="default" disabled={busy} onClick={() => setAssetImportFiles(null)}>取消</Button>
          <Button loading={busy} disabled={!assetImportFiles?.length} onClick={() => void importLibraryAssets()}>导入{assetImportFiles?.length ? ` ${assetImportFiles.length} 个文件` : '素材'}</Button></footer>
      </div>
    </Modal>
    {assetRename && assetRename.project_id === detail?.id && <AssetRenameDialog key={assetRename.id}
      asset={assetRename} currentName={assetLabels.get(assetRename.id)?.title || assetRename.display_name || assetRename.filename}
      onSave={name => renameAsset(assetRename, name)}
      onClose={() => setAssetRename(current => current?.id === assetRename.id ? null : current)} />}
    <Modal opened={assetPreview !== null} onClose={() => setAssetPreview(null)} closeOnEscape={!assetRename} closeOnClickOutside={!assetRename} trapFocus={!assetRename} title={assetPreview && assetLabels.get(assetPreview.id)?.title || assetPreview?.filename || '素材预览'} size="min(1080px, calc(100vw - 32px))" centered classNames={{ content: 'asset-detail-dialog v4-fixed-dialog', body: 'v4-fixed-dialog-body' }}>
      {assetPreview && <><div className="asset-preview-modal">
        <div className="asset-preview-stage"><AssetPreview asset={assetPreview} /></div>
        <aside className="asset-preview-info"><div className="asset-preview-meta">
          <div><span>类型</span><strong>{assetKindLabel(assetPreview.kind)}</strong></div>
          <div><span>来源</span><strong>{assetSourceLabel(assetPreview.source)}</strong></div>
          <div><span>创建时间</span><strong>{dateLabel(assetPreview.created_at)}</strong></div>
          <div><span>原始文件名</span><strong title={assetPreview.filename}>{assetPreview.filename}</strong></div>
          {assetLabels.get(assetPreview.id)?.context && <div><span>素材信息</span><strong>{assetLabels.get(assetPreview.id)?.context}</strong></div>}
          {assetLabels.get(assetPreview.id)?.specs && <div><span>生成规格</span><strong>{assetLabels.get(assetPreview.id)?.specs}</strong></div>}
          {assetPreview.shot_id && <div><span>关联镜头</span><strong>{detail?.shots.find((shot) => shot.id === assetPreview.shot_id)?.title || '未命名镜头'}</strong>
            <Button className="asset-preview-canvas-button" variant="default" size="compact-sm" onClick={() => { void openShotInCanvas(assetPreview.shot_id!); setAssetPreview(null) }} disabled={busy} leftSection={<LayoutGrid size={15} />} rightSection={<ArrowUpRight size={14} />}>打开关联画布</Button></div>}
        </div>
        {assetPreview.prompt && <div className="asset-preview-prompt"><span>生成提示词</span><p>{assetPreview.prompt}</p></div>}
        {assetPreview.text && <div className="asset-preview-prompt"><span>文本内容</span><p>{assetPreview.text}</p></div>}
        </aside></div><footer className="asset-preview-actions">
          <Button variant="default" onClick={() => setAssetRename(assetPreview)} disabled={busy} leftSection={<Pencil size={15} />}>重命名</Button>
          <Button variant="default" onClick={() => downloadAssets([assetPreview.id])} loading={assetDownload.downloading} leftSection={<Download size={15} />}>下载素材</Button>
          {assetPreview.kind !== 'audio' && <Button onClick={() => void openAssetCanvasTarget([assetPreview.id])} leftSection={<Layers3 size={15} />}>加入画布</Button>}
        </footer>
      </>}
    </Modal>
    <Modal className="candidate-review-modal" opened={!!candidateReview} onClose={() => { if (!busy) setCandidateReview(null) }} closeOnEscape={!busy} closeOnClickOutside={!busy} title="候选审核" size="xl" centered classNames={{ content: 'v4-fixed-dialog', body: 'v4-fixed-dialog-body' }}>
      {candidateReview && reviewAsset && <div className="candidate-review-detail"><div className="candidate-review-scroll">
        <div className="candidate-review-heading"><div><strong>{detail?.shots.find((shot) => shot.id === candidateReview.shotId)?.title}</strong><span>{reviewAsset.source === 'upload' ? '本地导入' : models.find((model) => model.id === reviewAsset.model_id)?.name || '生成素材'} · {dateLabel(reviewAsset.created_at)}</span></div><Badge variant="light" color={reviewRecord?.status === 'approved' ? 'teal' : reviewRecord?.status === 'rejected' ? 'red' : 'gray'}>{reviewStatusText[reviewRecord?.status || 'pending']}</Badge></div>
        <div className="candidate-review-media"><AssetPreview asset={reviewAsset} /></div>
        {reviewAsset.kind === 'video' && (candidateReview.durationMs && candidateReview.durationMs > 0
          ? <div className="candidate-review-frames" aria-label="视频关键画面">
            {([
              { caption: '首帧', timeMs: reviewInMs },
              { caption: '中帧', timeMs: Math.floor((reviewInMs + reviewOutMs) / 2) },
              { caption: '尾帧', timeMs: Math.max(reviewInMs, reviewOutMs - 100) },
            ]).map((frame) => <CutFrame key={frame.caption} asset={reviewAsset} {...frame} />)}
          </div>
          : <div className="candidate-review-frame-status" role="status">{candidateReview.durationError || '正在读取视频关键画面…'}</div>)}
        <Textarea label="审核备注" placeholder="记录角色、动作、画面或接镜问题" minRows={3} maxRows={6} autosize maxLength={2000}
          value={candidateReview.note} onChange={(event) => setCandidateReview({ ...candidateReview, note: event.currentTarget.value })} />
        {reviewAsset.id === detail?.shots.find((shot) => shot.id === candidateReview.shotId)?.selected_asset_id &&
          <p className="candidate-review-selected-warning">拒绝当前入片版本后，该镜头会从时间线移除。</p>}
        </div><footer className="candidate-review-actions">
          {!reviewAsset.saved && <Button variant="default" onClick={() => void saveAssetToLibrary(reviewAsset)} disabled={busy} leftSection={<Save size={15} />}>保存到资产</Button>}
          <Button variant="default" onClick={() => saveCandidateReview('pending')} disabled={busy || reviewRecord?.status !== 'approved' && reviewRecord?.status !== 'rejected' && candidateReview.note === (reviewRecord?.note || '')}>{reviewRecord?.status === 'pending' || !reviewRecord ? '保存备注' : '改为待审核'}</Button>
          <Button variant="light" color="red" onClick={() => saveCandidateReview('rejected')} disabled={busy || !candidateReview.note.trim() || reviewRecord?.status === 'rejected' && candidateReview.note === reviewRecord.note} leftSection={<X size={15} />}>{reviewAsset.id === detail?.shots.find((shot) => shot.id === candidateReview.shotId)?.selected_asset_id ? '拒绝并移出时间线' : '拒绝候选'}</Button>
          <Button color="teal" onClick={() => saveCandidateReview('approved')} disabled={busy || reviewRecord?.status === 'approved' && candidateReview.note === reviewRecord.note} leftSection={<Check size={15} />}>通过审核</Button>
        </footer>
      </div>}
    </Modal>
    <Modal className="timeline-preview-modal" opened={showTimelinePreview} onClose={() => setShowTimelinePreview(false)} title="成片连续预览" size="xl" centered>
      {detail && <>
        <div className="final-cut-preview-summary">
          <div className="final-cut-preview-summary-heading"><Badge variant="light" color={timelinePreview.complete ? 'teal' : 'gray'}>{timelinePreview.complete ? '完整预览' : '部分预览'}</Badge>
            <strong>{readyCount} / {productionShots.length} 镜</strong><span>预览时长 {secondsLabel(totalDurationMs)}</span></div>
          {!timelinePreview.complete && <>
            <p>自动跳过暂不可入片的镜头，配音随画面对齐。补齐制作范围后可导出完整成片。</p>
            <Accordion className="final-cut-preview-missing" variant="default">
              <Accordion.Item value="missing"><Accordion.Control>已跳过 {timelinePreview.missingShots.length} 个镜头</Accordion.Control>
                <Accordion.Panel><div className="final-cut-preview-missing-shots">{timelinePreview.missingShots.map(shot => <Button key={shot.id} variant="subtle" size="compact-xs" onClick={() => {
                  setShowTimelinePreview(false); setShotId(shot.id)
                }} title="查看并处理此镜头">{String(shot.position + 1).padStart(2, '0')} · {shot.title}</Button>)}</div></Accordion.Panel>
              </Accordion.Item>
            </Accordion>
          </>}
        </div>
        <TimelinePreview clips={timelinePreview.clips} assets={detail.assets} shots={timelinePreview.shots} ratio={detail.ratio}
          speechAudio={timelinePreview.audio} audioSettings={detail.audio_settings}
          musicAsset={detail.assets.find((asset) => asset.id === detail.music_asset_id && asset.kind === 'audio') || null} />
      </>}
    </Modal>
    <Modal opened={showProductionRange} onClose={() => { if (!busy) setShowProductionRange(false) }} title="本次制作范围" centered
      closeOnClickOutside={!busy} closeOnEscape={!busy} closeButtonProps={{ disabled: busy }}
      classNames={{ content: 'v4-fixed-dialog', body: 'v4-fixed-dialog-body' }}>
      {detail && <div className="v4-dialog-form"><div className="v4-dialog-scroll production-range-editor">
        <Button.Group aria-label="制作范围类型">
          <Button variant={!rangeDraft.start_shot_id && !rangeDraft.end_shot_id ? 'filled' : 'default'}
            aria-pressed={!rangeDraft.start_shot_id && !rangeDraft.end_shot_id} disabled={busy || !detail.shots.length}
            onClick={() => setRangeDraft({ start_shot_id: null, end_shot_id: null })}>全部镜头</Button>
          <Button variant={rangeDraft.start_shot_id || rangeDraft.end_shot_id ? 'filled' : 'default'}
            aria-pressed={!!(rangeDraft.start_shot_id || rangeDraft.end_shot_id)} disabled={busy || !detail.shots.length}
            onClick={() => { if (!rangeDraft.start_shot_id && !rangeDraft.end_shot_id) setRangeDraft({ start_shot_id: detail.shots[0].id, end_shot_id: null }) }}>连续镜头</Button>
        </Button.Group>
        <div className="production-target-field"><NumberInput label="成片目标时长" suffix=" 秒" min={5} max={600} step={1} value={productionTarget} onChange={(value) => {
          setProductionTarget(value)
          const next = Number(value)
          if (Number.isFinite(next) && next >= 5 && next <= 600) window.localStorage.setItem(`production-target:${detail.id}`, String(next))
        }} /><Button variant="default" onClick={selectRangeByTarget} disabled={!detail.shots.length || !Number.isFinite(targetSeconds) || targetSeconds < 5} leftSection={<Scissors size={15} />}>按目标选镜头</Button></div>
        <div className="production-range-fields">
          <Select label="起始镜头" placeholder="第一镜" clearable searchable value={rangeDraft.start_shot_id}
            data={detail.shots.map((shot, index) => ({ value: shot.id, label: `${String(index + 1).padStart(2, '0')} · ${shot.title}` }))}
            onChange={(value) => setRangeDraft((current) => ({ ...current, start_shot_id: value }))} />
          <Select label="结束镜头" placeholder="最后一镜" clearable searchable value={rangeDraft.end_shot_id}
            data={detail.shots.map((shot, index) => ({ value: shot.id, label: `${String(index + 1).padStart(2, '0')} · ${shot.title}` }))}
            onChange={(value) => setRangeDraft((current) => ({ ...current, end_shot_id: value }))} />
        </div>
        <div className={`production-range-summary ${!rangeDraftValid ? 'is-invalid' : ''}`} role="status">
          {rangeDraftValid
            ? `${draftShots.length} 镜 · 规划 ${draftDuration} 秒${Number.isFinite(targetSeconds) && draftDuration > targetSeconds ? ` · 超出目标 ${draftDuration - targetSeconds} 秒` : ''}`
            : detail.shots.length ? '起始镜头不能晚于结束镜头' : '请先创建分镜'}
        </div>
        {rangeDraftValid && detail.script.scenes.length > 0 && <p className="production-story-coverage">完整剧本 {detail.script.scenes.length} 场 · 约 {scriptDuration} 秒；本次镜头覆盖 {draftSceneCount} 场。剧本其他场次仍保留。</p>}
        </div>
        <footer className="v4-dialog-actions">
          <Button variant="default" disabled={busy} onClick={() => setShowProductionRange(false)}>取消</Button>
          <Button onClick={saveProductionRange} loading={busy} disabled={!rangeDraftValid || !rangeChanged}>应用范围</Button>
        </footer>
      </div>}
    </Modal>
    {dialog}
  </div>
}

export default App
