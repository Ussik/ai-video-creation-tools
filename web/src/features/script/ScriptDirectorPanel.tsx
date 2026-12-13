import { isSavedDirectorWorkflow, isSupersededDirectorDraft, isSupersededDirectorFailure } from './director-message-history'
import SourceRuntimeActivity from './SourceRuntimeActivity'
import ScriptStageActions from './ScriptStageActions'
import { stageOperationError, missingSavedStageArtifacts, stageLabels, type StageOperation, type StageTarget } from '@video-studio/shared/script/script-stage-access'
import { useAppDialog } from '../../shared/ui/AppDialog'
import { WorkspaceDisclosure } from '../../shared/ui/WorkspaceDisclosure'
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import { Menu, UnstyledButton, Slider, Button, TextInput, Textarea, ActionIcon, NumberInput, Popover, Modal, Switch, Select, FileButton } from '@mantine/core'
import {
  ArrowDown,
  ArrowUp,
  PanelRight,
  Maximize2,
  Plus,
  Square,
  Clapperboard,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  FileText,
  History,
  LoaderCircle,
  MessageCirclePlus,
  Minus,
  PenLine,
  Settings2,
  UserRound,
  MapPin,
  Package,
  Sparkles,
  WandSparkles,
  Copy,
  RotateCcw,
  CheckCircle2,
  X,
  Target,
  Users,
  Clock3,
  Lightbulb,
  Palette,
  Paperclip,
  Ellipsis,
  BookOpen,
} from 'lucide-react'
import { api, json, type ApiError } from '../../shared/api/api'
import type { Asset, Job, Model, ProjectDetail, Provider, ScriptArtifact, ScriptArtifactType, ScriptGenerationOptions } from '../../shared/api/api'
import type { ScriptAction } from '../canvas/ProjectCanvas'
import CreativeSkillSelector from '../skills/CreativeSkillSelector'
import { useSharedModelSelection } from '../models/useSharedModelSelection'
import { TaskReasoningSelect, useTaskReasoning } from '../models/TaskReasoningSelect'
import { useCreativeSkills } from '../skills/useCreativeSkills'
import type { SkillTaskContext } from '../../shared/api/skills-api'
import StoryboardPlanner from '../storyboard/StoryboardPlanner'
import './script-director.css'
import './script-director-chat.css'
import './director-documents.css'
import './script-source.css'
import DirectorQuestionPanel from './DirectorQuestionPanel'
import DirectorDraftResolution from './DirectorDraftResolution'
import DirectorCandidatePreview from './DirectorCandidatePreview'
import type { ScriptDraftResolution, ScriptDraftResolutionInput } from '@video-studio/shared/script/script-draft-resolution'
import DirectorMessageTiming, { finishMessageTiming, type MessageTiming } from './DirectorMessageTiming'
import DirectorActivity from './DirectorActivity'
import DirectorSourceContext from './DirectorSourceContext'
import DirectorCreationOptions from './DirectorCreationOptions'
import DirectorMessageFailure from './DirectorMessageFailure'
import { directorFailureText, directorMessageFailure } from './director-message-failure'
import { scriptDiagnosticDisplayText } from './script-display-text'
import { activityDraftId, canRetryExecution, conversationMessage, readActivity, updateActivity, settleActivity, type ScriptActivity, type ScriptExecution } from './director-activity'
import { directorConversationStorageKey, releaseVerifiedDirectorConversationCache } from './director-conversation-storage'
import type { ScriptActivityTarget } from '@video-studio/shared/script/script-activity-types'
import { createStreamScope, directorStreamIdleTimeoutMs, directorReconnectDelay } from '@video-studio/shared/script/script-stream-policy'
import type { DirectorMode } from '@video-studio/shared/script/script-creation-mode'
import { scriptArtifactLabels, scriptStageArtifacts } from '@video-studio/shared/script/script-stage-content'
import { scriptTaskDeliverables } from '@video-studio/shared/script/script-task-contract'
import { maxScriptSceneDuration } from '@video-studio/shared/script/script-duration'
import { scriptSourceExtensions, scriptSourceFileLimit, type ScriptSourceDocument, type ScriptSourceUpdate } from '@video-studio/shared/script/script-source-document'
import { ScriptSourcePreview, ScriptSourceAnalysisStatus } from './ScriptSourceAnalysisView'
import ScriptSourceRequestRecovery from './ScriptSourceRequestRecovery'
import { type SourceQualityCreationScope } from '@video-studio/shared/script/script-source-quality-access'
import type { CreationNextStep, ScriptCreationState } from '@video-studio/shared/script/script-creation-state-types'
import type { ResourceChange } from '@video-studio/shared/script/script-resource-types'
import type { DocumentReview } from '@video-studio/shared/script/script-review-types'
import DirectorReviewReport from './DirectorReviewReport'
import DirectorReferences from './DirectorReferences'
import DirectorCanvasNodeProposal, { type CanvasNodeProposalApplyResult } from './DirectorCanvasNodeProposal'
import type { CanvasNodeProposal, CanvasNodeProposalSource } from '@video-studio/shared/canvas/canvas-node-proposal'
import { addReference, readReferences, referenceMessages, type DirectorReference } from './director-references'
import DirectorDraftReview, { DirectorDocumentBody, DirectorSceneList, RevisionProgress } from './DirectorDocuments'
import { restoreChoiceAnswer, choiceAnswerText, type ChoiceAnswer } from './DirectorQuestionPanel'
import { parseMessageChoices } from './director-choices'
import ScriptMessageContent from './ScriptMessageContent'
import { clampDirectorWindow, defaultDirectorWindow, shouldSendDirectorMessage, type DirectorViewport, type DirectorWindowRect } from './director-window'
import { artifactKey, workflowLabels, workflowStages, workflowProgress, directorStageContext, type DirectorStageContext } from './script-workflow'
import { workflowRequestForStage, workflowRequestSnapshot, outlineGenerationIssue, exploreStoryDirectionMessage, type WorkflowDraft, type WorkflowRequest, type WorkflowStage } from './script-workflow'
import { canAdoptReply, classificationBatch, classificationKey, followingMessages, replyRecognitionState, activeReplyChoice, replyChoices, replyDisplayText, replyClassificationVersion, contextualReplyTypes, type ReplyClassification } from './script-reply'
import { regenerationSource } from './director-regeneration'
import { directorChatContext } from './director-chat-context'
import { documentTaskPrompt, scriptOperationSkillTask, toolDraftArtifacts, toolDraftScenes, toolDraftStage, toolDraftOutcome, editedToolDraft, type DocumentAction, type ScriptToolDraft, type StoryDecision } from './script-tools'
import type { SceneIdentityReview } from '@video-studio/shared/script/episode-scene-coverage'
import type { RevisionTask } from '@video-studio/shared/script/script-revision-types'
import { useThemeVisuals } from './useThemeVisuals'
import { isScriptThemeCategory, neutralThemeArtwork, scriptThemeArtwork, scriptThemeCategories } from '@video-studio/shared/script/script-theme-catalog'
import './script-theme-visuals.css'
import './script-director-settings.css'

type GeneratedScene = {
  source_scene_id?: string
  episode_number?: number
  heading: string
  location: string
  time_of_day: string
  characters: string
  action: string
  dialogue: string
  narration: string
  duration: number
}

type GeneratedArtifact = {
  episode_number?: number
  artifact_type: ScriptArtifactType
  title: string
  content: string
}

type GenerationCheckpointReference = { checkpoint_key: string; updated_at: string }
type GeneratedScript = {
  episode_version?: string
  identity_review?: SceneIdentityReview[]
  scene_issues?: WorkflowDraft['scene_issues']
  source_version?: string | null
  source_update?: ScriptSourceUpdate
  source_message_id?: string
  generation_checkpoint?: GenerationCheckpointReference
  workflow?: WorkflowRequest
  tool_draft?: ScriptToolDraft
  resource_changes?: ResourceChange[]
  generation_options?: ScriptGenerationOptions
  outline: string
  characters: string
  scenes: GeneratedScene[]
  artifacts: GeneratedArtifact[]
}

type Message = MessageTiming & {
  id: string
  role: 'assistant' | 'user'
  text: string
  pending?: boolean
  task_id?: string
  task_can_resume?: boolean
  failed?: boolean
  activity?: ScriptActivity[]
  execution?: ScriptExecution
  has_reply_text?: boolean
  reference_documents?: DirectorReference[]
  question_response?: { status: 'skipped' | 'answered'; question: string }
  stage_context?: DirectorStageContext
  classification?: ReplyClassification
  classification_version?: number
  classification_context?: string
  classification_source?: 'function_call' | 'model_extraction' | 'application'
  review?: DocumentReview
}

function isStructuredChoiceStream(text: string): boolean {
  const prefix = text.trimStart()
  return prefix.startsWith('{') || prefix.startsWith('```') || /"kind"\s*:\s*"(?:choices|input_request|confirmation|question_set)"/.test(prefix)
}

type StreamEvent = {
  generation_checkpoint?: GenerationCheckpointReference
  source_update?: ScriptSourceUpdate
  draft_resolution?: ScriptDraftResolution | null
  task_id?: string
  task_can_resume?: boolean
  task_status?: string
  can_resume?: boolean
  snapshot_sequence?: number
  sequence?: number
  execution?: ScriptExecution
  execution_outcome?: ScriptExecution['outcome']
  task?: RevisionTask
  draft_id?: string
  completion_kind?: 'creator_interaction' | 'draft_review' | 'next_step' | 'explanation'
  creation?: ScriptCreationState
  activity?: ScriptActivity | ScriptActivity[]
  stage_context?: DirectorStageContext
  workflow?: WorkflowRequest
  generation_options?: ScriptGenerationOptions
  draft?: WorkflowDraft
  tool_draft?: ScriptToolDraft | null
  classification?: ReplyClassification
  classification_version?: number
  classification_source?: 'function_call' | 'model_extraction' | 'application'
  review?: DocumentReview
  project_changed?: boolean
  type?: string
  text?: string
  delta?: string
  reply?: string
  label?: string
  stage?: string
  summary?: string
  message?: string
}

class StreamUnavailableError extends Error {}
class DirectorTaskTerminalError extends Error {
  constructor(message: string, public status: string) { super(message); this.name = status === 'cancelled' ? 'AbortError' : 'DirectorTaskTerminalError' }
}
type RunningDirectorTask = { id: string; conversation_id: string; message_id: string; started_at: number; execution: ScriptExecution }

type ConversationSnapshot = {
  id: string
  label: string
  messages: Message[]
}

type PersistedConversation = {
  id: string
  label: string
  messages: Array<Pick<Message, 'id' | 'role' | 'text' | 'reference_documents' | 'processing_duration_ms' | 'stage_context' | 'classification' | 'classification_version' | 'classification_context' | 'classification_source' | 'review' | 'activity' | 'execution' | 'task_id' | 'task_can_resume' | 'pending' | 'failed'>>
  updated_at?: string
}


const welcomeMessage: Message = {
  id: 'welcome', role: 'assistant',
  text: '我会和你一起完成剧本。先聊故事方向、人物和希望呈现的情绪，准备好后再整理成分场剧本。',
}

function directorStorageKey(projectId: string) {
  return directorConversationStorageKey(projectId)
}

function saveDirectorConversationFallback(projectId: string, messages: Message[], history: ConversationSnapshot[]): boolean {
  try {
    window.localStorage.setItem(directorStorageKey(projectId), JSON.stringify({
      messages: messages.filter(message => !message.pending).slice(-80), history: history.slice(0, 20),
    }))
    return true
  } catch { return false }
}

function loadDirectorState(projectId: string): { messages: Message[]; history: ConversationSnapshot[] } {
  try {
    const value = window.localStorage.getItem(directorStorageKey(projectId))
    if (!value) return { messages: [welcomeMessage], history: [] }
    const parsed = JSON.parse(value) as { messages?: Message[]; history?: ConversationSnapshot[] }
    const messages = Array.isArray(parsed.messages) ? parsed.messages.filter((item) =>
      item && typeof item.id === 'string' && (item.role === 'assistant' || item.role === 'user') && typeof item.text === 'string' && !item.pending,
    ).slice(-80) : []
    const history = Array.isArray(parsed.history) ? parsed.history.filter((item) =>
      item && typeof item.id === 'string' && typeof item.label === 'string' && Array.isArray(item.messages),
    ).slice(0, 20) : []
    return { messages: messages.length ? messages : [welcomeMessage], history }
  } catch {
    return { messages: [welcomeMessage], history: [] }
  }
}

function scriptExists(detail: ProjectDetail): boolean {
  return Boolean(detail.brief?.trim() || detail.script?.outline?.trim() || detail.script?.characters?.trim() || detail.script?.scenes?.length)
}

export interface ScriptDirectorPanelProps {
  detail: ProjectDetail
  models: Model[]
  providers: Provider[]
  focusArtifact?: ScriptAction
  initialContext?: string
  canvasNodeSource?: CanvasNodeProposalSource
  onApplyCanvasNodeProposal?: (proposal: CanvasNodeProposal) => Promise<CanvasNodeProposalApplyResult>
  initialStageRequest?: WorkflowRequest
  openRequestId?: number
  hidden?: boolean
  presentation?: 'floating' | 'embedded' | 'workspace'
  workspace?: 'chat' | 'settings' | 'source'
  headerControls?: React.ReactNode
  onWorkspaceChange?: (workspace: 'chat' | 'settings' | 'source') => void
  registerNavigationGuard?: (guard: (() => Promise<boolean>) | null) => void
  onRefresh: () => Promise<unknown>
  onClose: () => void
  onOpenModels: () => void
  onOpenShotManager?: (sceneIds?: string[]) => void
  onOpenDocument?: (artifact: ScriptArtifact) => void
  onNotice: (message: string) => void
}

const emptyOptions: ScriptGenerationOptions = {
  genre: '',
  genre_fusion: '',
  audience: '',
  era: '',
  character_notes: '',
  core_hook: '',
  visual_style: '',
  story_structure: '',
  episode_count: 20,
}

function normaliseScene(scene: Partial<GeneratedScene>): GeneratedScene {
  return {
    ...(typeof scene.source_scene_id === 'string' && scene.source_scene_id ? { source_scene_id: scene.source_scene_id } : {}),
    ...(scene.episode_number !== undefined ? { episode_number: scene.episode_number } : {}),
    heading: typeof scene.heading === 'string' ? scene.heading : '',
    location: typeof scene.location === 'string' ? scene.location : '',
    time_of_day: typeof scene.time_of_day === 'string' ? scene.time_of_day : '',
    characters: typeof scene.characters === 'string' ? scene.characters : '',
    action: typeof scene.action === 'string' ? scene.action : '',
    dialogue: typeof scene.dialogue === 'string' ? scene.dialogue : '',
    narration: typeof scene.narration === 'string' ? scene.narration : '',
    duration: typeof scene.duration === 'number' && Number.isFinite(scene.duration)
      ? Math.max(1, Math.min(maxScriptSceneDuration, Math.round(scene.duration))) : 5,
  }
}

const generatedArtifactTitles: Record<ScriptArtifactType, string> = scriptArtifactLabels

function normaliseArtifact(artifact: Partial<GeneratedArtifact>): GeneratedArtifact | null {
  const type = artifact.artifact_type
  if (!type || !(type in generatedArtifactTitles) || typeof artifact.content !== 'string' || !artifact.content.trim()) return null
  return {
    artifact_type: type,
    ...(artifact.episode_number !== undefined ? { episode_number: artifact.episode_number } : {}),
    title: typeof artifact.title === 'string' && artifact.title.trim() ? artifact.title.trim() : generatedArtifactTitles[type],
    content: artifact.content.trim(),
  }
}

function restoreWorkflowDraft(projectId: string, script?: ProjectDetail['script']): GeneratedScript | null {
  try {
    const source = window.localStorage.getItem(`script-director-draft:${projectId}`)
    if (!source || source.length > 2000000) return null
    const value = JSON.parse(source) as GeneratedScript
    if (((!value.workflow || !workflowStages.includes(value.workflow.stage)) && !value.tool_draft?.id) || !Array.isArray(value.artifacts) || !Array.isArray(value.scenes)) return null
    if (value.workflow?.stage === 'episode' && (!Number.isInteger(value.workflow.episode_number) || value.workflow.episode_number < 1 || value.workflow.episode_number > 200)) return null
    // A saved episode may be the base of a redesign or a concurrent edit.
    // Keep unsent changes until the server can check the actual draft version.
    const versionedEpisode = value.workflow?.stage === 'episode' && (value.episode_version || value.tool_draft?.status === 'pending')
    if (!versionedEpisode && script && isSavedDirectorWorkflow(value.workflow, script)) {
      window.localStorage.removeItem(`script-director-draft:${projectId}`)
      return null
    }
    return {
      ...(value.source_version !== undefined ? { source_version: value.source_version } : {}),
      episode_version: value.episode_version,
      scene_issues: value.scene_issues ?? value.tool_draft?.workflow?.scene_issues,
      identity_review: Array.isArray(value.identity_review) ? value.identity_review : value.tool_draft?.identity_review,
      ...(value.workflow ? { workflow: workflowRequestSnapshot(value.workflow) } : {}),
      ...(value.tool_draft ? { tool_draft: value.tool_draft } : {}),
      ...(value.source_update ? { source_update: value.source_update } : value.tool_draft?.source_update ? { source_update: value.tool_draft.source_update } : {}),
      ...(Array.isArray(value.resource_changes) ? { resource_changes: value.resource_changes } : {}),
      ...(typeof value.source_message_id === 'string' ? { source_message_id: value.source_message_id } : {}),
      ...(typeof value.generation_checkpoint?.checkpoint_key === 'string' && typeof value.generation_checkpoint.updated_at === 'string'
        ? { generation_checkpoint: value.generation_checkpoint } : {}),
      ...(value.generation_options && typeof value.generation_options === 'object' ? { generation_options: value.generation_options } : {}),
      outline: typeof value.outline === 'string' ? value.outline : '',
      characters: typeof value.characters === 'string' ? value.characters : '',
      artifacts: value.artifacts.filter(item => item && typeof item === 'object').map(normaliseArtifact).filter((item): item is GeneratedArtifact => item !== null),
      scenes: value.scenes.filter(item => item && typeof item === 'object').map(normaliseScene),
    }
  } catch { return null }
}

function optionsFromDetail(detail: ProjectDetail): ScriptGenerationOptions {
  return { ...emptyOptions, ...(detail.script?.generation_options || {}) }
}

function readableError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isAbortError(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && (error as { name?: unknown }).name === 'AbortError')
}

function parseStreamEvent(raw: string): StreamEvent | null {
  const value = raw.trim()
  if (!value || value === '[DONE]') return null
  const data = value.startsWith('data:') ? value.slice(5).trim() : value
  if (!data || data === '[DONE]') return null
  try {
    const parsed = JSON.parse(data) as StreamEvent
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    // A provider may emit plain text chunks. Treat them as response deltas.
    return { type: 'delta', text: data }
  }
}

const directorStoryStructures = [
  '三幕式',
  '五幕式',
  '英雄旅程',
  '平行结构',
  '交叉结构',
  '非线性结构',
  '环形结构',
  '单元结构',
]

function DirectorStructurePicker({
  value,
  episodeCount,
  open,
  onToggle,
  onChange,
  onEpisodeCountChange,
}: {
  value: string
  episodeCount?: number
  open: boolean
  onToggle: () => void
  onChange: (value: string) => void
  onEpisodeCountChange: (value: number) => void
}) {
  const count = Number.isFinite(episodeCount) ? Math.max(1, Math.min(200, Math.round(episodeCount as number))) : 20
  return <div className={`script-director-structure-picker${open ? ' is-open' : ''}`}><Popover opened={open} onClose={() => { if (open) onToggle() }} withinPortal zIndex={400} position="top-start" trapFocus returnFocus offset={8}><Popover.Target>
    <UnstyledButton type="button" className="script-director-structure-card" onClick={onToggle} aria-expanded={open} aria-haspopup="dialog">
      <span className="script-director-setting-heading">
        <Clapperboard size={14} aria-hidden="true" />
        <span className="script-director-structure-label">剧本结构</span>
        <ChevronDown size={13} className="script-director-structure-chevron" aria-hidden="true" />
      </span>
      <span className="script-director-structure-summary">
        <span className={`script-director-structure-value${value ? '' : ' is-auto'}`}>{value || '自动判断'}</span>
        <span className="script-director-structure-meta">{episodeCount ? `${count} 集` : '集数自动判断'}</span>
      </span>
    </UnstyledButton></Popover.Target>
    {open && <Popover.Dropdown className="script-director-structure-popover" role="dialog" aria-label="剧本结构与集数">
      <div className="script-director-structure-popover-head"><strong>剧本结构</strong><span>选择叙事节奏</span></div>
      <div className="script-director-structure-options" role="group" aria-label="结构选项">
        {directorStoryStructures.map((structure) => <UnstyledButton
          type="button"
          key={structure}
          className={value === structure ? 'is-selected' : ''}
          aria-pressed={value === structure}
          onClick={() => onChange(structure)}
        >{structure}</UnstyledButton>)}
      </div>
      <div className="script-director-episode-control">
        <div className="script-director-episode-head"><span>预计集数</span><strong>{count} 集</strong></div>
        <Slider

          min={1}
          max={200}
          step={1}
          value={count}
          aria-label="预计集数" thumbLabel="预计集数"
          onChange={value => onEpisodeCountChange(Number(value))}
        />
        <div className="script-director-episode-scale"><span>1</span><span>200</span></div>
      </div>
    </Popover.Dropdown>}
  </Popover></div>
}

type DirectorAutoFieldProps = {
  label: string
  value?: string
  placeholder: string
  options: string[]
  icon: typeof Target
  open: boolean
  onToggle: () => void
  onChange: (value: string) => void
}

function DirectorAutoField({ label, value, placeholder, options, icon: Icon, open, onToggle, onChange }: DirectorAutoFieldProps) {
  return <div className={`script-director-auto-field${open ? ' is-open' : ''}`}><Popover opened={open} onClose={() => { if (open) onToggle() }} withinPortal zIndex={400} position="top-start" trapFocus returnFocus offset={8}>
    <Popover.Target><UnstyledButton type="button" className="script-director-auto-card" onClick={onToggle} aria-expanded={open} aria-haspopup="dialog">
      <span className="script-director-setting-heading">
        <Icon size={14} aria-hidden="true" />
        <small>{label}</small>
        <ChevronDown size={13} className="script-director-auto-chevron" aria-hidden="true" />
      </span>
      <strong className={`script-director-setting-value${value ? '' : ' is-auto'}`}>{value || '自动'}</strong>
    </UnstyledButton></Popover.Target>
    {open && <Popover.Dropdown className="script-director-auto-popover" role="dialog" aria-label={`${label}选项`}>
      <div className="script-director-auto-popover-head"><strong>{label}</strong><span>可选，也可以交给模型判断</span></div>
      <div className="script-director-auto-options">
        <Button type="button" className={!value ? 'is-selected' : ''} onClick={() => onChange('')} data-workspace-control="" variant="subtle">自动</Button>
        {options.map((option) => <Button type="button" key={option} className={value === option ? 'is-selected' : ''} onClick={() => onChange(option)} data-workspace-control="" variant="subtle">{option}</Button>)}
      </div>
      <TextInput value={value || ''} placeholder={placeholder} onChange={(event) => onChange(event.currentTarget.value)} aria-label={`自定义${label}`} />
    </Popover.Dropdown>}
  </Popover></div>
}

const directorTop8Artwork = '/topic-art/covers/top/top-8.jpg'

const directorSettingPresets: Array<{ label: string; values: Partial<ScriptGenerationOptions>; artwork?: string }> = [
  { label: '玄幻修仙逆袭', artwork: '/topic-art/covers/top/top-1.jpg', values: { genre: '玄幻修仙', core_hook: '身份反转、成长与热血对决', visual_style: '东方幻想、电影感光影', story_structure: '成长线与主线谜团交织' } },
  { label: '现实职场成长', artwork: '/topic-art/covers/top/top-2.jpg', values: { genre: '都市现实', audience: '成年观众', core_hook: '现实困境与人物成长', visual_style: '写实、克制、自然光' } },
  { label: '末世生存基建', artwork: '/topic-art/covers/top/top-3.jpg', values: { genre: '末世科幻', core_hook: '资源争夺与团队协作', visual_style: '冷峻工业感、低饱和色彩', era: '灾变后的近未来' } },
  { label: '非遗国潮视觉', artwork: '/topic-art/covers/top/top-4.jpg', values: { genre: '文旅非遗', visual_style: '国风、手工质感、鲜明色彩', core_hook: '传统技艺与当代生活相遇' } },
  { label: '古代女频甜宠', artwork: '/topic-art/covers/top/top-5.jpg', values: { genre: '古装言情', audience: '女性观众', visual_style: '古典质感、柔和光影', core_hook: '双向奔赴与身份秘密' } },
  { label: '规则怪谈悬疑', artwork: '/topic-art/covers/top/top-6.jpg', values: { genre: '悬疑推理', core_hook: '规则陷阱、线索递进与反转', story_structure: '逐层升级，结尾回收线索' } },
  { label: '重生复仇爽剧', artwork: '/topic-art/covers/top/top-7.jpg', values: { genre: '重生复仇', audience: '成年观众', core_hook: '信息差、反击与连续爽点', story_structure: '阶段性反转与目标升级' } },
  { label: '仙门团宠日常', artwork: directorTop8Artwork, values: { genre: '玄幻修仙', audience: '泛人群', core_hook: '轻喜剧群像与日常冒险', visual_style: '明快国风动画' } },
]

const directorThemeChoices = [...scriptThemeCategories, '其他']

const defaultPrimaryTheme = '玄幻修仙'

function directorArtworkForTheme(theme: string): string {
  return isScriptThemeCategory(theme) ? scriptThemeArtwork[theme] : neutralThemeArtwork
}

const directorThemeDescriptions: Record<string, string> = {
  玄幻修仙: '主角成长、门派与秘境',
  都市现实: '职业选择与关系变化',
  末世科幻: '资源、危机与团队协作',
  文旅非遗: '民俗、传承与当代生活',
  古装言情: '情感关系与时代身份',
  惊悚怪谈: '规则背后的未知真相',
}

const atelierThemes = [...new Set([...Object.keys(directorThemeDescriptions), ...directorThemeChoices])]
const atelierSections = [
  { id: 'theme', title: '叙事基因', detail: '主题与情绪' },
  { id: 'fields', title: '创作要素', detail: '人物与世界' },
  { id: 'structure', title: '结构节奏', detail: '集数与推进' },
] as const

const directorAutoFieldOptions: Record<'audience' | 'character_notes' | 'era' | 'core_hook' | 'visual_style', string[]> = {
  audience: ['男频', '女频', '泛人群', '出海', '银发'],
  character_notes: ['单主角', '双主角', '群像', '成长型主角'],
  era: ['当代', '近未来', '古代', '架空世界', '灾变之后'],
  core_hook: ['成长', '反转', '动作', '情感', '悬念'],
  visual_style: ['电影感', '二维动画', '国风幻想', '写实', '低饱和'],
}

const directorAutoFieldMeta: Array<{
  key: 'audience' | 'character_notes' | 'era' | 'core_hook' | 'visual_style'
  label: string
  placeholder: string
  icon: typeof Target
}> = [
  { key: 'audience', label: '目标受众', placeholder: '例如：全年龄、成年观众', icon: Target },
  { key: 'character_notes', label: '角色设定', placeholder: '例如：双主角、群像', icon: Users },
  { key: 'era', label: '时代背景', placeholder: '例如：当代沿海小城', icon: Clock3 },
  { key: 'core_hook', label: '核心看点', placeholder: '例如：反转、成长、动作', icon: Lightbulb },
  { key: 'visual_style', label: '画风', placeholder: '例如：电影感、二维动画', icon: Palette },
]

const focusArtifactLabels: Record<ScriptAction, string> = {
  all: '全能创作',
  character: '角色视觉资产',
  location: '场景视觉资产',
  prop: '道具视觉资产',
}

const focusArtifactPrompts: Record<ScriptAction, string> = {
  all: '',
  character: '请读取剧本中的人物资料，整理主要角色的视觉设定，并告诉我生成角色图前还需要确认什么。',
  location: '请读取剧本中的场景资料，整理关键场景的空间、光线和氛围设定，并告诉我生成场景图前还需要确认什么。',
  prop: '请读取剧本中的道具资料，整理关键道具的外观、材质和剧情作用，并告诉我生成道具图前还需要确认什么。',
}

type AssetTaskStatus = 'idle' | 'analyzing' | 'awaiting-confirmation' | 'generating' | 'ready' | 'succeeded' | 'failed'

type AssetTaskMeta = {
  label: string
  noun: string
  description: string
  icon: typeof UserRound
  fields: string[]
}

const assetTaskMeta: Record<Exclude<ScriptAction, 'all'>, AssetTaskMeta> = {
  character: {
    label: '角色视觉资产', noun: '角色图', icon: UserRound,
    description: '从人物小传中提取外观、身份与情绪锚点，先确认角色资料，再生成统一的视觉提示词。',
    fields: ['角色身份', '外观特征', '服装与材质', '情绪与动作'],
  },
  location: {
    label: '场景视觉资产', noun: '场景图', icon: MapPin,
    description: '从分场中提取空间、时间和光线线索，先确认场景基调，再生成可复用的场景提示词。',
    fields: ['空间结构', '时间与天气', '光线氛围', '镜头视角'],
  },
  prop: {
    label: '道具视觉资产', noun: '道具图', icon: Package,
    description: '从剧情线索中提取道具的形制、材质与叙事作用，先确认关键细节，再生成道具提示词。',
    fields: ['道具名称', '形制材质', '关键细节', '剧情作用'],
  },
}

function sourceTextForAssetTask(detail: ProjectDetail, generated: GeneratedScript | null, focus: Exclude<ScriptAction, 'all'>): string {
  if (focus === 'character') return generated?.characters || generated?.artifacts.find((artifact) => artifact.artifact_type === 'characters')?.content || detail.script?.characters || '尚未整理人物小传。可以先在对话中补充人物身份、外观和关系。'
  const types = scriptStageArtifacts[focus === 'location' ? 'locations' : 'props']
  const documents = types.map(type => generated?.artifacts.find(artifact => artifact.artifact_type === type && artifact.content.trim()) || detail.script?.artifacts?.find(artifact => artifact.artifact_type === type && artifact.content.trim()))
    .filter((artifact): artifact is GeneratedArtifact | ScriptArtifact => !!artifact)
  if (documents.length) return documents.map(artifact => `${artifact.title}\n${artifact.content}`).join('\n\n')
  if (focus === 'location') {
    const scenes = generated?.scenes || detail.script?.scenes || []
    const locations = scenes.map((scene) => [scene.heading, scene.location, scene.time_of_day, scene.action].filter(Boolean).join('｜')).filter(Boolean)
    return locations.length ? locations.slice(0, 4).join('\n') : '尚未整理场景资料。可以先在对话中补充地点、时间和氛围。'
  }
  return '尚未整理道具资料。可以先在对话中补充道具外观、材质和剧情作用。'
}

function AssetTaskCard({
  detail, generated, focus, status, prompt, imageModels, imageModelId, resultAsset, onImageModelChange, onPromptChange, onConfirm, onRetry, onGenerate, onSave, onCopy, onOpenModels,
}: {
  detail: ProjectDetail
  generated: GeneratedScript | null
  focus: Exclude<ScriptAction, 'all'>
  status: AssetTaskStatus
  prompt: string
  imageModels: Model[]
  imageModelId: string
  resultAsset?: Asset
  onImageModelChange: (value: string) => void
  onPromptChange: (value: string) => void
  onConfirm: () => void
  onRetry: () => void
  onGenerate: () => void
  onSave: () => void
  onCopy: () => void
  onOpenModels: () => void
}) {
  const meta = assetTaskMeta[focus]
  const Icon = meta.icon
  const source = sourceTextForAssetTask(detail, generated, focus)
  const statusLabel: Record<AssetTaskStatus, string> = {
    idle: '等待读取', analyzing: '正在读取剧本', 'awaiting-confirmation': '等待确认资料', generating: '正在生成任务', ready: '提示词已准备', succeeded: '已生成', failed: '生成失败',
  }
  const statusClass = status === 'analyzing' || status === 'generating' ? 'is-working' : status === 'ready' || status === 'succeeded' ? 'is-ready' : status === 'failed' ? 'is-failed' : ''
  return <section className={`script-director-asset-task ${statusClass}`} aria-label={meta.label}>
    <header className="script-director-asset-task-head">
      <div className="script-director-asset-task-title"><span className="script-director-asset-task-icon"><Icon size={15} /></span><div><strong>{meta.label}</strong><small>{meta.description}</small></div></div>
      <span className="script-director-asset-task-status"><i />{statusLabel[status]}</span>
    </header>
    <div className="script-director-asset-task-fields">{meta.fields.map((field) => <span key={field}>{field}</span>)}</div>
    <div className="script-director-asset-task-source"><div><FileText size={12} /><span>剧本资料</span></div><p>{source}</p></div>
    {(status === 'awaiting-confirmation' || status === 'idle') && <div className="script-director-asset-task-actions"><Button type="button" className="script-director-task-secondary" onClick={onRetry} data-workspace-control="" variant="subtle"><WandSparkles size={13} />重新分析</Button><Button type="button" className="script-director-task-primary" onClick={onConfirm} data-workspace-control="" variant="subtle"><CheckCircle2 size={14} />确认资料并生成提示词</Button></div>}
    {status === 'analyzing' && <div className="script-director-asset-task-progress"><LoaderCircle size={13} className="script-director-spinner" />正在从剧本中提取{meta.noun}所需信息…</div>}
    {status === 'generating' && <div className="script-director-asset-task-progress"><LoaderCircle size={13} className="script-director-spinner" />正在生成可直接使用的{meta.noun}提示词…</div>}
    {(status === 'ready' || status === 'succeeded' || status === 'failed') && <div className="script-director-asset-task-prompt"><div className="script-director-asset-task-prompt-head"><span>生成提示词（可编辑）</span><Button type="button" onClick={onCopy} data-workspace-control="" variant="subtle"><Copy size={12} />复制</Button></div><Textarea value={prompt} onChange={(event) => onPromptChange(event.currentTarget.value)} placeholder={`等待模型生成${meta.noun}提示词…`} />
      {(status === 'ready' || status === 'failed' || status === 'succeeded') && (imageModels.length ? <div className="script-director-asset-task-generate-row"><Select size="xs" allowDeselect={false} value={imageModelId || null} placeholder="选择图片模型" data={imageModels.map((model) => ({ value: model.id, label: model.name }))} onChange={(value) => onImageModelChange(value || '')} /><Button type="button" className="script-director-task-primary" onClick={onGenerate} disabled={!imageModelId || !prompt.trim()} data-workspace-control="" variant="subtle"><WandSparkles size={13} />重新生成{meta.noun}</Button></div> : <Button type="button" className="script-director-model-link" onClick={onOpenModels} data-workspace-control="" variant="subtle">还没有可用的图片模型，前往模型设置添加</Button>)}
      {status === 'succeeded' && resultAsset && <div className="script-director-asset-result"><img src={resultAsset.url} alt={`${meta.label}结果`} /><div><strong>{resultAsset.filename}</strong><span>{resultAsset.saved ? '已保存到资产' : '生成结果未保存'}</span></div><Button type="button" className="script-director-task-secondary" onClick={onSave} disabled={resultAsset.saved} data-workspace-control="" variant="subtle">{resultAsset.saved ? '已保存' : '保存资产'}</Button></div>}
      {status === 'succeeded' && !resultAsset && <div className="script-director-asset-task-ready"><CheckCircle2 size={13} />任务已完成，正在刷新生成结果…</div>}
      {status === 'failed' && <div className="script-director-asset-task-ready is-error">生成失败，可修改提示词后重新提交</div>}
    </div>}
  </section>
}

function DirectorMessageText({ text }: { text: string }) {
  return <ScriptMessageContent text={text} />
}

const defaultDockWidth = 520
const minDockWidth = 320
const minResizableDockViewport = 480
const maxDockWidth = (viewportWidth: number) => Math.min(760, Math.round(viewportWidth * .65))

function readWindowLayout() {
  const viewport = { width: window.innerWidth, height: window.innerHeight }
  try {
    const value = JSON.parse(window.localStorage.getItem('script-director-window') || '') as { rect?: DirectorWindowRect; docked?: boolean; dockWidth?: number; layoutVersion?: number }
    if (value.rect && [value.rect.x, value.rect.y, value.rect.width, value.rect.height].every(Number.isFinite)) {
      const dockWidth = typeof value.dockWidth === 'number' && Number.isFinite(value.dockWidth) ? value.dockWidth : defaultDockWidth
      // The original layout defaulted to a floating window. Upgrade that
      // legacy preference once so existing users receive the new docked default.
      return { rect: clampDirectorWindow(value.rect, viewport), docked: value.layoutVersion === 1 ? value.docked === true : true, dockWidth, layoutVersion: 1 }
    }
  } catch { /* Use the default window when preferences are unavailable. */ }
  return { rect: defaultDirectorWindow(viewport), docked: true, dockWidth: defaultDockWidth, layoutVersion: 1 }
}

function readQuestionState(projectId: string): { answers: Record<string, ChoiceAnswer>; dismissed: Record<string, boolean>; retryId: string | null } {
  const fallback = { answers: {}, dismissed: {}, retryId: null }
  try {
    const saved = JSON.parse(window.localStorage.getItem(`script-director-questions:${projectId}`) || '{}')
    const answers: Record<string, ChoiceAnswer> = {}
    for (const [id, value] of Object.entries(saved.answers || {}).slice(-160)) {
      const answer = restoreChoiceAnswer(value)
      if (answer) answers[id] = answer
    }
    const dismissed = Object.fromEntries(Object.entries(saved.dismissed || {}).filter(([, value]) => value === true).slice(-160)) as Record<string, boolean>
    return { answers, dismissed, retryId: typeof saved.retryId === 'string' ? saved.retryId : null }
  } catch { return fallback }
}

function readComposerDraft(projectId: string) {
  try { return (window.localStorage.getItem(`script-director-input:${projectId}`) || '').slice(0, 8000) }
  catch { return '' }
}

function restoreStageTask(detail: ProjectDetail): WorkflowRequest | null {
  try {
    const saved = JSON.parse(window.localStorage.getItem(`script-director-stage-task:${detail.id}`) || '{}')
    const target = saved.request as WorkflowRequest | undefined
    if (!target || target.operation !== 'revise' || !workflowStages.includes(target.stage) || !Number.isInteger(target.episode_number) || target.episode_number < 0 || target.episode_number > 200) return null
    if (saved.progress !== JSON.stringify(workflowProgress(detail.script)) || stageOperationError(detail.script, target)) return null
    return workflowRequestSnapshot({ ...target, operation: 'revise' })
  } catch { return null }
}

function stageRevisionPrompt(target: Pick<WorkflowRequest, 'stage' | 'episode_number'>) {
  return `请读取${target.stage === 'episode' ? `第 ${target.episode_number} 集正文与分场` : stageLabels[target.stage]}原文，只修改这个阶段。我希望修改：`
}

function removeRevisionPrefill(input: string, prompt: string) {
  return input.startsWith(prompt) ? input.slice(prompt.length).replace(/^\r?\n/, '') : input
}

function ScriptDirectorPanel({ detail, models, providers, focusArtifact = 'all', initialContext, canvasNodeSource, onApplyCanvasNodeProposal, initialStageRequest, openRequestId, hidden = false, presentation = 'floating', workspace = 'chat', headerControls, onWorkspaceChange, registerNavigationGuard, onRefresh, onClose, onOpenModels, onOpenShotManager, onOpenDocument, onNotice }: ScriptDirectorPanelProps) {
  const { confirm: confirmNavigation, dialog: navigationDialog } = useAppDialog({ zIndex: 450 })
  const [windowLayout, setWindowLayout] = useState(readWindowLayout)
  const [minimized, setMinimized] = useState(false)
  const [minimizedDockPosition, setMinimizedDockPosition] = useState<Pick<DirectorWindowRect, 'x' | 'y'> | null>(null)
  const [windowViewport, setWindowViewport] = useState<DirectorViewport>(() => ({ width: window.innerWidth, height: window.innerHeight }))
  const minimizedHeight = minimized ? 68 : undefined
  const minimizedDocked = windowLayout.docked && minimized
  const dockWidthLimit = maxDockWidth(windowViewport.width)
  const dockResizable = windowViewport.width > minResizableDockViewport
  const dockWidthMinimum = Math.min(minDockWidth, dockWidthLimit)
  const dockWidth = dockResizable ? Math.min(dockWidthLimit, Math.max(dockWidthMinimum, windowLayout.dockWidth)) : windowViewport.width
  const windowRect = clampDirectorWindow(minimizedDocked ? {
    ...windowLayout.rect,
    width: dockWidth,
    ...(minimizedDockPosition ?? { x: windowViewport.width, y: 0 }),
  } : windowLayout.rect, windowViewport, minimizedHeight)
  const windowDocked = windowLayout.docked && !minimized
  const compactComposer = (windowDocked ? windowViewport.height - (windowViewport.top ?? 0) : windowRect.height) <= 520
  const [workflowOpen, setWorkflowOpen] = useState(false)
  const [composerMenuOpen, setComposerMenuOpen] = useState(false)
  const [composerOptionsOpen, setComposerOptionsOpen] = useState(false)
  const [readerReference, setReaderReference] = useState<DirectorReference | null>(null)
  const [references, setReferences] = useState<DirectorReference[]>(() => {
    try { return readReferences(JSON.parse(window.localStorage.getItem(`script-director-references:${detail.id}`) || '[]')) } catch { return [] }
  })
  const [scriptSource, setScriptSource] = useState<ScriptSourceDocument | null>(null)
  const [sourceLoading, setSourceLoading] = useState(true)
  const [sourceUploading, setSourceUploading] = useState(false)
  const [sourceAnalysisActing, setSourceAnalysisActing] = useState(false)
  const [sourceRecoveryAnalysisId, setSourceRecoveryAnalysisId] = useState<string | null>(null)
  const [sourcePollError, setSourcePollError] = useState('')
  const sourceAnalysisLock = useRef(false)
  const [sourcePreviewOpen, setSourcePreviewOpen] = useState(false)
  const [pendingSourceFile, setPendingSourceFile] = useState<File | null>(null)
  const [sourceRemovalOpen, setSourceRemovalOpen] = useState(false)
  const sourceReadVersion = useRef(0)
  const sourceUploadLock = useRef(false)
  const [readerKey, setReaderKey] = useState<string | null>(null)
  const [readerView, setReaderView] = useState<'body' | 'scenes'>('body')
  const [stageTask, setStageTask] = useState<WorkflowRequest | null>(() => restoreStageTask(detail))
  const [workflowOperation, setWorkflowOperation] = useState<StageOperation>('generate')
  const [workflowContract, setWorkflowContract] = useState<Pick<WorkflowRequest, 'intent' | 'artifact_types'>>({})
  const [documentTask, setDocumentTask] = useState<DocumentAction & { title: string } | null>(null)
  const [recoveringMessageId, setRecoveringMessageId] = useState<string | null>(null)
  const executionDraftIds = useRef(new Map<string, string>())
  const [decisions, setDecisions] = useState<StoryDecision[]>([])
  const [showLatest, setShowLatest] = useState(false)
  const [closing, setClosing] = useState(false)
  const composerRef = useRef<HTMLTextAreaElement>(null)
  const gestureRef = useRef<{ pointer: number; x: number; y: number; rect: DirectorWindowRect; resize: boolean } | null>(null)
  const dockDragRef = useRef<{ pointer: number; x: number; width: number } | null>(null)
  const availableModels = useMemo(() => models.filter((model) => {
    const provider = providers.find((item) => item.id === model.provider_id)
    return model.modality === 'text' && model.enabled && !!provider?.enabled && provider.adapter !== 'demo'
  }), [models, providers])
  const imageModels = useMemo(() => models.filter((model) => {
    const provider = providers.find((item) => item.id === model.provider_id)
    return model.modality === 'image' && model.enabled && !!provider?.enabled && provider.adapter !== 'demo'
  }), [models, providers])
  const [options, setOptions] = useState<ScriptGenerationOptions>(() => restoreWorkflowDraft(detail.id, detail.script)?.generation_options || optionsFromDetail(detail))
  const [idea, setIdea] = useState(detail.brief || '')
  const [working, setWorking] = useState<'chat' | 'prompt' | 'save' | 'recheck' | 'shots' | null>(null)
  const [canvasNodeProposalBusy, setCanvasNodeProposalBusy] = useState(false)
  const { modelId, selectModel } = useSharedModelSelection('text', availableModels, {
    locked: working !== null || sourceUploading || canvasNodeProposalBusy, active: !hidden,
  })
  const [activeFocus, setActiveFocus] = useState<ScriptAction>(focusArtifact)
  const [creation, setCreation] = useState<ScriptCreationState | null>(null)
  const creationRefreshId = useRef(0)
  const completedDocumentRefreshes = useRef(new Set<string>())
  const documentProgressRefresh = useRef({ running: false, pending: false })
  const [mode, setMode] = useState<DirectorMode>('script')
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsName, setSettingsName] = useState(detail.name)
  const [settingsBrief, setSettingsBrief] = useState(detail.brief || '')
  const [settingsRatio, setSettingsRatio] = useState(detail.ratio)
  const [settingsSaving, setSettingsSaving] = useState(false)
  const settingsSavingRef = useRef(false)
  const settingsSnapshot = useRef('')
  const [briefAtelierSnapshot, setBriefAtelierSnapshot] = useState<{ draft: ScriptGenerationOptions; artwork?: string } | null>(null)
  const [showSettingPresets, setShowSettingPresets] = useState(true)
  const [structurePickerOpen, setStructurePickerOpen] = useState(false)
  const [autoFieldOpen, setAutoFieldOpen] = useState<DirectorAutoFieldProps['label'] | null>(null)
  const [fusionRailOpen, setFusionRailOpen] = useState(false)
  const [settingsDraft, setSettingsDraft] = useState<ScriptGenerationOptions>(() => optionsFromDetail(detail))
  const [settingsPresetArtwork, setSettingsPresetArtwork] = useState<string | undefined>(undefined)
  const themeVisuals = useThemeVisuals(detail.id, modelId, settingsDraft.genre || '', settingsDraft.genre_fusion || '', settingsOpen)
  const primaryThemeArtwork = (settingsPresetArtwork === directorTop8Artwork ? undefined : settingsPresetArtwork)
    || directorArtworkForTheme(themeVisuals.primary || '')
  const [settingsSection, setSettingsSection] = useState<(typeof atelierSections)[number]['id']>('theme')
  const [input, setInput] = useState(() => readComposerDraft(detail.id))
  const receivedContext = useRef('')
  const [contextComposerActive, setContextComposerActive] = useState(false)
  const [adoptingMessageId, setAdoptingMessageId] = useState<string | null>(null)
  const [handoffEpisode, setHandoffEpisode] = useState(() => Math.max(0, ...(detail.script.artifacts || []).filter(item => item.artifact_type === 'episode_script').map(item => item.episode_number || 0)))
  const [storyboardOpen, setStoryboardOpen] = useState(false)
  const [planningSceneIds, setPlanningSceneIds] = useState<string[]>([])
  const [connectionStatus, setConnectionStatus] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [generated, setGenerated] = useState<GeneratedScript | null>(() => restoreWorkflowDraft(detail.id, detail.script))
  const [draftResolution, setDraftResolution] = useState<ScriptDraftResolution | null>(null)
  const [candidatePreviewOpen, setCandidatePreviewOpen] = useState(false)
  const [resolutionOpen, setResolutionOpen] = useState(false)
  const resolutionSeen = useRef('')
  const resolutionDiscardLock = useRef(false)
  useEffect(() => { setDraftResolution(null); setResolutionOpen(false); resolutionSeen.current = '' }, [detail.id])
  const [liveRevision, setLiveRevision] = useState<RevisionTask | null>(null)
  const [previewOpen, setPreviewOpen] = useState(() => Boolean(restoreWorkflowDraft(detail.id, detail.script)))
  const [artifactsOpen, setArtifactsOpen] = useState(false)
  const [scriptSaved, setScriptSaved] = useState(false)
  const [lastSavedArtifactKey, setLastSavedArtifactKey] = useState<string | null>(null)
  const [workflowStage, setWorkflowStage] = useState<WorkflowStage>(() => generated?.workflow?.stage || workflowProgress(detail.script).next_stage || 'episode')
  const [episodeNumber, setEpisodeNumber] = useState(() => (generated?.workflow?.stage === 'episode' ? generated.workflow.episode_number : undefined) || workflowProgress(detail.script).next_episode || 1)
  const [episodeDuration, setEpisodeDuration] = useState<number | undefined>(() => (generated?.workflow?.stage === 'episode' ? generated.workflow.target_duration : undefined) || options.episode_duration)
  const [assetTaskStatus, setAssetTaskStatus] = useState<AssetTaskStatus>(focusArtifact === 'all' ? 'idle' : 'analyzing')
  const [assetPrompt, setAssetPrompt] = useState('')
  const { modelId: assetImageModelId, selectModel: selectAssetImageModel } = useSharedModelSelection('image', imageModels,
    { locked: working !== null || assetTaskStatus === 'generating', active: !hidden })
  const [assetJobId, setAssetJobId] = useState<string | null>(null)
  const [assetTaskId, setAssetTaskId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>(() => loadDirectorState(detail.id).messages)
  const [history, setHistory] = useState<ConversationSnapshot[]>(() => loadDirectorState(detail.id).history)
  const [choiceAnswers, setChoiceAnswers] = useState<Record<string, ChoiceAnswer>>(() => readQuestionState(detail.id).answers)
  const [choiceDismissed, setChoiceDismissed] = useState<Record<string, boolean>>(() => readQuestionState(detail.id).dismissed)
  const [answeringChoiceId, setAnsweringChoiceId] = useState<string | null>(() => readQuestionState(detail.id).retryId)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [conversationId, setConversationId] = useState<string | null>(null)
  const [conversationLoaded, setConversationLoaded] = useState(false)
  const [classificationPending, setClassificationPending] = useState<Record<string, string>>({})
  const [classificationErrors, setClassificationErrors] = useState<Record<string, string>>({})
  const [forceClassificationId, setForceClassificationId] = useState<string | null>(null)
  const classificationAttempts = useRef(new Set<string>())
  const classificationRequest = useRef<{ controller: AbortController; scope: string; batch: ReturnType<typeof classificationBatch> } | null>(null)
  const conversationSyncReady = useRef(false)
  // Tracks whether the initial remote conversation matched the local cache and
  // allowed us to release that old duplicate. While remote saves work, suppress
  // routine local copies so they do not consume the quota we just reclaimed;
  // failed remote saves explicitly recreate a local fallback below.
  const remoteConversationCacheReleased = useRef(false)
  const conversationSaveSerial = useRef(0)
  const localConversationSaveTimer = useRef<number | null>(null)
  const remoteConversationSaveTimer = useRef<number | null>(null)
  const streamAbortController = useRef<AbortController | null>(null)
  const taskPersistence = useRef(true)
  const activeTask = useRef<{ id: string; acknowledged: boolean; stopping: boolean } | null>(null)
  const mountedRef = useRef(true)
  const chatSubmitLock = useRef(false)
  const focusTaskStarted = useRef<string | null>(null)
  const directorPanelRef = useRef<HTMLElement>(null)
  const messagesViewportRef = useRef<HTMLDivElement>(null)
  const followMessagesRef = useRef(true)
  const messageScrollFrameRef = useRef<number | null>(null)
  const streamMessageFrameRef = useRef<number | null>(null)
  const streamMessageUpdateRef = useRef<{ pendingId: string; text: string } | null>(null)
  const hasSavedScript = scriptExists(detail)
  const handoffScenes = (detail.script?.scenes || []).filter(scene => !handoffEpisode || scene.episode_number === handoffEpisode)
  const savedEpisodes = (detail.script.artifacts || []).filter(artifact => artifact.artifact_type === 'episode_script' && (artifact.episode_number || 0) > 0).sort((a, b) => (a.episode_number || 0) - (b.episode_number || 0))
  const selectedModel = availableModels.find((model) => model.id === modelId)
  const reasoning = useTaskReasoning(selectedModel)
  const textModelSelector = <Select
          className="script-director-model-select"
          aria-label="文本模型"
          title={selectedModel?.name}
          placeholder="选择文本模型"
          value={modelId || null}
          data={availableModels.map((model) => ({
            value: model.id,
            label: model.name,
          }))}
          allowDeselect={false}
          disabled={working !== null || sourceUploading || canvasNodeProposalBusy || sourceAnalysisActing || ['queued', 'running'].includes(scriptSource?.analysis?.status || '')}
          size="xs"
          comboboxProps={{ withinPortal: true, zIndex: 400, position: 'top-start', width: 320 }}
          styles={{ dropdown: { maxWidth: 'calc(100vw - 24px)' }, option: { whiteSpace: 'normal', overflowWrap: 'anywhere' } }}
          onChange={value => selectModel(value || '')}
        />
  const sourceAnalysisBusy = sourceAnalysisActing || ['queued', 'running'].includes(scriptSource?.analysis?.status || '')
  const reasoningDisabled = working !== null || sourceUploading || canvasNodeProposalBusy || sourceAnalysisBusy
  const modelSelector = <>{textModelSelector}<TaskReasoningSelect reasoning={reasoning} disabled={reasoningDisabled} /></>

  const assetJob = assetJobId ? detail.jobs.find((job) => job.id === assetJobId) : undefined
  const assetResult = assetJob?.result_asset_id ? detail.assets.find((asset) => asset.id === assetJob.result_asset_id) : undefined
  // Project detail is refreshed periodically by the shell. Compare the
  // serialized values instead of the nested object reference so that a
  // background refresh cannot replace an in-progress local edit.
  const persistedOptionsKey = JSON.stringify(optionsFromDetail(detail))
  const optionsSyncKey = `${detail.id}:${detail.brief}:${persistedOptionsKey}`
  const syncedOptionsKey = useRef(optionsSyncKey)
  const busy = working !== null
  const effectiveManuscriptReady = scriptSource?.manuscript_status === 'ready' || scriptSource?.analysis?.effective_manuscript_ready
  const manuscriptPending = scriptSource?.manuscript_status === 'pending' && !effectiveManuscriptReady
  const sourcePreviewLabel = effectiveManuscriptReady || scriptSource?.revision ? '当前有效稿' : '原剧本'
  const sourceLoadingReason = sourceLoading ? '正在读取剧本来源，可先填写要求' : ''
  const sourceReasonForScope = (_scope?: SourceQualityCreationScope) => manuscriptPending ? '统一稿尚未就绪，请先完成剧本格式整理' : ''
  const sourceAnalysisReason = sourceAnalysisBusy ? '原稿分析中，请稍候' : sourceReasonForScope(stageTask || undefined)
  const sourceSendBlockReason = sourceLoadingReason || sourceAnalysisReason
  const sourceOutlineBlocked = activeFocus === 'all' && Boolean(sourceLoadingReason || sourceReasonForScope())
  const sourceChatBlocked = activeFocus === 'all' && Boolean(sourceSendBlockReason)
  const generatedStructure = generated?.scenes.map((scene, index) => `第${index + 1}场｜${scene.heading || scene.location || '未命名场景'}\n${scene.action || scene.dialogue || scene.narration || ''}`).join('\n\n') || ''
  const artifactCards = useMemo(() => {
    const cards = new Map<string, GeneratedArtifact & { status: ScriptArtifact['status']; isUnsaved: boolean }>()
    detail.script.artifacts?.forEach(artifact => cards.set(artifactKey(artifact), { ...artifact, isUnsaved: false }))
    for (const type of ['outline', 'characters'] as const) if (detail.script[type].trim() && !cards.has(`${type}:0`)) cards.set(`${type}:0`, {
      artifact_type: type, title: type === 'outline' ? '故事大纲' : '人物设定', content: detail.script[type], status: 'ready', isUnsaved: false,
    })
    if (generated && !scriptSaved) {
      const draftArtifacts = [...generated.artifacts]
      if (!generated.workflow && !generated.tool_draft) {
        if (!draftArtifacts.some(item => item.artifact_type === 'outline')) draftArtifacts.push({ artifact_type: 'outline', title: '故事大纲', content: generated.outline })
        if (!draftArtifacts.some(item => item.artifact_type === 'characters')) draftArtifacts.push({ artifact_type: 'characters', title: '人物小传', content: generated.characters })
        if (!draftArtifacts.some(item => item.artifact_type === 'structure')) draftArtifacts.push({ artifact_type: 'structure', title: '全剧分段', content: generatedStructure })
      }
      draftArtifacts.filter(artifact => artifact.content.trim()).forEach(artifact => cards.set(artifactKey(artifact), { ...artifact, status: scriptSaved ? 'ready' : 'draft', isUnsaved: !scriptSaved }))
    }
    return [...cards.values()]
  }, [detail.script.artifacts, detail.script.outline, detail.script.characters, generated, generatedStructure, scriptSaved])
  const progress = workflowProgress(detail.script)
  const stageContext = directorStageContext(detail.script, { pending: generated && !scriptSaved ? toolDraftStage(generated.tool_draft) || generated.workflow : undefined,
    ...(stageTask ? { explicit: stageTask } : {}), previous: [...messages].reverse().find(message => message.role === 'assistant')?.stage_context })
  const activeChoice = activeReplyChoice(messages, choiceDismissed, answeringChoiceId, activeFocus === 'all' ? stageContext : undefined)
  useEffect(() => {
    try {
      if (stageTask) window.localStorage.setItem(`script-director-stage-task:${detail.id}`, JSON.stringify({ request: stageTask, progress: JSON.stringify(workflowProgress(detail.script)) }))
      else window.localStorage.removeItem(`script-director-stage-task:${detail.id}`)
    } catch { /* Keep the selected scope in memory. */ }
  }, [stageTask, detail.id, detail.script])
  const nextStep = stageTask || stageContext.mode === 'explicit' && (creation?.next_step?.stage !== stageContext.stage || stageContext.stage === 'episode' && creation?.next_step?.episode_number !== stageContext.episode_number) ? null : creation?.next_step
  const outlineIssue = scriptSource ? null : outlineGenerationIssue(detail.script, { input, brief: detail.brief, referenceContents: references.map(reference => reference.content), nextStep })
  const workflowTarget = workflowRequestForStage(workflowStage, episodeNumber, episodeDuration, workflowOperation, {
    hasSource: Boolean(scriptSource), script: detail.script, ...workflowContract,
    ...(workflowStage === 'outline' && workflowOperation === 'generate' && !workflowContract.artifact_types ? { intent: 'stage_design', artifact_types: [...scriptStageArtifacts.outline] } : {}),
  })
  const workflowSourceBlockReason = activeFocus === 'all' ? sourceLoadingReason || sourceAnalysisReason || sourceReasonForScope(workflowTarget) : ''
  const nextStageSourceBlockReason = activeFocus === 'all' && progress.next_stage ? sourceLoadingReason || sourceReasonForScope({ stage: progress.next_stage, episode_number: progress.next_episode || 0 }) : ''
  const currentSkillStage = activeFocus === 'all' ? 'script' : 'visual_assets'
  const skillTask: SkillTaskContext | undefined = activeFocus !== 'all' ? { selection_mode: 'model' }
    : scriptOperationSkillTask(workflowOpen ? null : documentTask, workflowOpen ? workflowTarget : stageTask, detail.script.artifacts || [])
  const skillControl = useCreativeSkills(detail.id, true, { task: skillTask })
  const skillSelector = (withinPortal = true) => <CreativeSkillSelector stage={currentSkillStage} policies={skillControl.policies} ids={skillControl.ids(currentSkillStage)} onChange={values => skillControl.change(currentSkillStage, values)}
    selection={skillControl.selection(currentSkillStage)} onUseAutomatic={() => skillControl.useAutomatic(currentSkillStage)}
    projectId={detail.id} appearance="chat" withinPortal={withinPortal} disabled={!!working || closing} loading={skillControl.loading} error={skillControl.error} onDefaultsChanged={() => skillControl.reload(currentSkillStage)} />
  const creationOptions = <DirectorCreationOptions mode={mode} onModeChange={setMode} opened={composerOptionsOpen} onOpenedChange={setComposerOptionsOpen}
    disabled={busy || sourceAnalysisBusy || closing} skillSelector={skillSelector(false)} skillLabel={currentSkillStage === 'script' ? '创作技能' : '视觉设定技能'} />
  const workflowIssue = stageOperationError(detail.script, workflowTarget, Boolean(scriptSource || detail.brief.trim()))
    || (workflowOperation === 'supplement' && workflowTarget.artifact_types?.length === 0 ? '所选栏目已保存，无需补齐' : null)
    || (workflowStage === 'outline' && workflowOperation === 'generate' ? outlineIssue : null)
  const directionStart = !scriptSource && !messages.some(message => message.role === 'user') && creation?.status === 'direction'
  const primaryArtifact = artifactCards.find(artifact => artifactKey(artifact) === lastSavedArtifactKey)
    || artifactCards.find(artifact => artifact.artifact_type === 'episode_script' && artifact.episode_number === handoffEpisode)
    || [...artifactCards].reverse().find(artifact => artifact.artifact_type === 'episode_script') || artifactCards.at(-1)
  const primaryArtifactScenes = detail.script.scenes.filter(scene => scene.episode_number === primaryArtifact?.episode_number)
  const currentStageLabel = activeFocus !== 'all' ? focusArtifactLabels[activeFocus]
    : stageContext.stage === 'episode' ? `第 ${stageContext.episode_number || episodeNumber} 集正文` : stageContext.stage ? stageLabels[stageContext.stage] : '剧本创作'
  const currentDraftLabel = generated?.tool_draft?.kind === 'resource' ? '视觉设定与分镜'
    : generated?.tool_draft?.kind === 'patch' ? '文档修订'
    : generated?.workflow?.stage === 'episode' ? `第 ${generated.workflow.episode_number} 集`
    : generated?.workflow ? workflowLabels[generated.workflow.stage] : currentStageLabel
  const currentStageSaved = stageContext.stage === 'episode' ? progress.episodes.includes(stageContext.episode_number || episodeNumber)
    : stageContext.stage ? progress.started[stageContext.stage] : false
  const currentStatus = busy ? working === 'save' ? '正在保存' : '正在处理'
    : generated && !scriptSaved ? generated.tool_draft?.revision_task && generated.tool_draft.revision_task.status !== 'ready' ? '待完成' : '草稿待确认'
    : activeChoice ? '待回答' : currentStageSaved ? '已保存' : '讨论中'
  const composerObject = documentTask?.title || (stageTask ? stageTask.stage === 'episode' ? `第 ${stageTask.episode_number} 集正文` : stageLabels[stageTask.stage]
    : generated && !scriptSaved ? `${currentDraftLabel}草稿` : currentStageLabel)
  const composerPlaceholder = activeFocus !== 'all' ? `描述你希望如何处理${focusArtifactLabels[activeFocus]}…` : generated && !scriptSaved ? '这份草稿，你想调整哪里？' : documentTask || stageTask ? `描述你希望如何修改${composerObject}…` : '聊聊你的故事想法…'
  const questionComposerActive = !!(activeChoice && !previewOpen && !references.length && !(contextComposerActive && input.trim()))
  useEffect(() => { if (skillControl.error) setComposerOptionsOpen(true) }, [skillControl.error])

  const readerArtifact = readerReference ? { ...readerReference, status: 'ready', isUnsaved: false } : artifactCards.find(artifact => artifactKey(artifact) === readerKey)
  const readerScenes = !readerReference && readerArtifact?.artifact_type === 'episode_script'
    ? (readerArtifact.isUnsaved ? generated?.scenes || [] : detail.script.scenes).filter(scene => scene.episode_number === readerArtifact.episode_number) : []
  useEffect(() => { setReaderView('body') }, [readerKey, readerReference])
  useEffect(() => {
    let active = true
    const version = ++sourceReadVersion.current
    setScriptSource(null); setSourceLoading(true)
    void api<ScriptSourceDocument | null>(`/projects/${detail.id}/script/source`)
      .then(source => { if (active && version === sourceReadVersion.current) setScriptSource(source) })
      .catch(issue => { if (active && version === sourceReadVersion.current) setError(`读取原剧本失败：${readableError(issue)}`) })
      .finally(() => { if (active && version === sourceReadVersion.current) setSourceLoading(false) })
    return () => { active = false }
  }, [detail.id])
  useEffect(() => {
    if (hidden || !scriptSource?.analysis || !['queued', 'running'].includes(scriptSource.analysis.status)) return
    let active = true
    const controller = new AbortController()
    const version = sourceReadVersion.current, sourceUpdatedAt = scriptSource.updated_at, analysisId = scriptSource.analysis.id
    const retrySeries = scriptSource.analysis.retry_series_id || analysisId
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      let nextDelay = 1000
      try {
        const analysis = await api<NonNullable<ScriptSourceDocument['analysis']>>(`/projects/${detail.id}/script/source/analysis`, { signal: controller.signal })
        if (!active || version !== sourceReadVersion.current || !analysis || (analysis.id !== analysisId && analysis.retry_series_id !== retrySeries)) return
        setSourcePollError('')
        setScriptSource(current => current?.updated_at === sourceUpdatedAt && current.analysis?.id === analysisId ? { ...current, analysis } : current)
        if (!['queued', 'running'].includes(analysis.status)) return
      } catch (issue) {
        if (!active || controller.signal.aborted) return
        setSourcePollError(readableError(issue)); nextDelay = 5000
      }
      if (active) timer = setTimeout(() => void poll(), nextDelay)
    }
    timer = setTimeout(() => void poll(), 1000)
    return () => { active = false; clearTimeout(timer); controller.abort() }
  }, [detail.id, scriptSource?.updated_at, scriptSource?.analysis?.id, scriptSource?.analysis?.status, hidden])

  useEffect(() => {
    try { window.localStorage.setItem(`script-director-references:${detail.id}`, JSON.stringify(references)) } catch { /* Keep references in memory when storage is full. */ }
  }, [detail.id, references])

  useEffect(() => {
    try { window.localStorage.setItem('script-director-window', JSON.stringify(windowLayout)) } catch { /* Keep the current geometry in memory. */ }
  }, [windowLayout])
  useLayoutEffect(() => {
    if (hidden || presentation !== 'floating') return
    const nav = directorPanelRef.current?.closest('main')?.querySelector('.project-workspace-nav')
    const resize = () => setWindowViewport({ width: window.innerWidth, height: window.innerHeight, top: nav?.getBoundingClientRect().bottom })
    resize()
    const observer = nav && typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null
    if (nav) observer?.observe(nav)
    window.addEventListener('resize', resize)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', resize)
    }
  }, [hidden, presentation])
  useEffect(() => {
    try { window.localStorage.setItem(`script-director-input:${detail.id}`, input) } catch { /* Keep the unsent input in memory. */ }
    const textarea = composerRef.current
    if (textarea) { textarea.style.height = 'auto'; textarea.style.height = `${Math.min(compactComposer ? 72 : previewOpen ? 96 : 160, Math.max(compactComposer || previewOpen ? 48 : 72, textarea.scrollHeight))}px` }
  }, [input, minimized, readerKey, readerReference, hidden, compactComposer, previewOpen, artifactsOpen, workflowOpen, activeChoice?.messageId, references.length])
  useEffect(() => {
    const surfaces = directorPanelRef.current?.querySelectorAll('.sd-composer-context, .sd-composer-area')
    if (!surfaces?.length) return
    const observer = new ResizeObserver(() => {
      const height = [...surfaces].reduce((total, surface) => total + surface.getBoundingClientRect().height, 0)
      directorPanelRef.current?.style.setProperty('--composer-height', `${height}px`)
    })
    surfaces.forEach(surface => observer.observe(surface))
    return () => observer.disconnect()
  }, [minimized, readerKey, readerReference, previewOpen, activeChoice?.messageId, references.length, artifactsOpen, workflowOpen, activeFocus])
  useEffect(() => {
    if (!composerMenuOpen && !historyOpen) return
    const closeMenus = (event: PointerEvent) => {
      const target = event.target as HTMLElement
      if (!target.closest('.sd-composer-menu, .sd-composer-add')) setComposerMenuOpen(false)
      if (!target.closest('.script-director-history, [aria-label="历史对话"]')) setHistoryOpen(false)
    }
    document.addEventListener('pointerdown', closeMenus)
    return () => document.removeEventListener('pointerdown', closeMenus)
  }, [composerMenuOpen, historyOpen])

  useEffect(() => {
    try {
      window.localStorage.setItem(`script-director-questions:${detail.id}`, JSON.stringify({
        answers: Object.fromEntries(Object.entries(choiceAnswers).slice(-160)),
        dismissed: Object.fromEntries(Object.entries(choiceDismissed).slice(-160)), retryId: answeringChoiceId,
      }))
    } catch { /* Answers remain available in the current panel. */ }
  }, [detail.id, choiceAnswers, choiceDismissed, answeringChoiceId])

  useEffect(() => {
    const request = `${detail.id}:${openRequestId ?? ''}:${initialContext}`
    if (!initialContext || receivedContext.current === request) return
    receivedContext.current = request
    setContextComposerActive(true)
    setPreviewOpen(false); setArtifactsOpen(false); setWorkflowOpen(false)
    setReaderKey(null); setReaderReference(null)
    if (input.includes(initialContext) || references.some(reference => reference.content === initialContext)) return
    const combined = input ? `${input}\n\n${initialContext}` : initialContext
    if (combined.length <= 8000) setInput(combined)
    else {
      try {
        // Long context uses the existing reference transport so the composer
        // and its persisted 8,000-character draft remain intact.
        setReferences(addReference(references, {
          key: `context:${crypto.randomUUID()}`,
          title: initialContext.startsWith('【画布节点配置快照') ? '画布节点配置快照' : '补充创作上下文',
          artifact_type: 'constraints', episode_number: 0, content: initialContext,
        }))
      } catch (issue) { setError(`未能添加上下文，原输入已保留：${readableError(issue)}`) }
    }
  }, [detail.id, initialContext, openRequestId])

  useEffect(() => {
    if (openRequestId === undefined) return
    // Reopening the existing conversation should reveal its messages without
    // remounting it, replacing the draft or interrupting a running request.
    setMinimized(false)
    setReaderKey(null)
    setReaderReference(null)
    setArtifactsOpen(false)
    if (initialStageRequest) {
      setWorkflowStage(initialStageRequest.stage)
      setWorkflowOperation(initialStageRequest.operation || 'generate')
      setWorkflowContract({ ...(initialStageRequest.intent ? { intent: initialStageRequest.intent } : {}), ...(initialStageRequest.artifact_types ? { artifact_types: initialStageRequest.artifact_types } : {}) })
      if (initialStageRequest.stage === 'episode') setEpisodeNumber(initialStageRequest.episode_number)
      setWorkflowOpen(true)
    } else { setWorkflowOpen(false); setWorkflowContract({}) }
  }, [openRequestId, initialStageRequest])

  useEffect(() => {
    if (syncedOptionsKey.current === optionsSyncKey) return
    syncedOptionsKey.current = optionsSyncKey
    setOptions(optionsFromDetail(detail))
    setIdea(detail.brief || '')
  }, [detail.id, detail.brief, optionsSyncKey])

  useEffect(() => {
    try {
      const key = `script-director-draft:${detail.id}`
      if ((generated?.workflow || generated?.tool_draft) && !scriptSaved) window.localStorage.setItem(key, JSON.stringify({ ...generated, generation_options: options }))
      else window.localStorage.removeItem(key)
    } catch { /* Draft preview remains available when local storage is full. */ }
  }, [detail.id, generated, scriptSaved, options])

  useEffect(() => {
    setActiveFocus(focusArtifact)
    if (focusArtifact === 'all') {
      setAssetTaskStatus('idle')
      setAssetPrompt('')
      setAssetTaskId(null)
      setAssetJobId(null)
      return
    }
    const previousTask = detail.asset_tasks?.find((task) => task.focus_artifact === focusArtifact)
    const previousJob = previousTask?.generation_job
    const previousStatus: AssetTaskStatus = previousJob?.status === 'queued' || previousJob?.status === 'running'
      ? 'generating'
      : previousJob?.status === 'succeeded' && previousTask?.result_asset ? 'succeeded'
        : previousJob?.status === 'failed' || previousTask?.status === 'failed' ? 'failed'
          : previousTask?.status === 'awaiting_confirmation' && previousTask.prompt ? 'ready'
            : previousTask?.status === 'awaiting_confirmation' ? 'awaiting-confirmation' : 'analyzing'
    setAssetTaskStatus(previousTask ? previousStatus : 'analyzing')
    setAssetPrompt(previousTask?.prompt || '')
    setAssetTaskId(previousTask?.id || null)
    setAssetJobId(previousTask?.generation_job_id || null)
    const starter = focusArtifactPrompts[focusArtifact]
    if (starter) setInput(starter)
  }, [detail.id, focusArtifact])

  useEffect(() => {
    if (focusArtifact === 'all' || !selectedModel || !modelId || !conversationLoaded) return
    if (detail.asset_tasks?.some((task) => task.focus_artifact === focusArtifact)) return
    const hasConversation = messages.some((message) => message.role === 'user')
    if (hasConversation) return
    const taskKey = `${detail.id}:${focusArtifact}`
    if (focusTaskStarted.current === taskKey) return
    focusTaskStarted.current = taskKey
    const starter = focusArtifactPrompts[focusArtifact]
    if (starter) void sendChatMessage(starter)
  }, [detail.id, focusArtifact, modelId, selectedModel, messages, conversationLoaded])

  useEffect(() => {
    if (localConversationSaveTimer.current !== null) window.clearTimeout(localConversationSaveTimer.current)
    localConversationSaveTimer.current = window.setTimeout(() => {
      localConversationSaveTimer.current = null
      if (remoteConversationCacheReleased.current) return
      saveDirectorConversationFallback(detail.id, messages, history)
    }, 220)
    return () => {
      if (localConversationSaveTimer.current !== null) {
        window.clearTimeout(localConversationSaveTimer.current)
        localConversationSaveTimer.current = null
      }
    }
  }, [detail.id, history, messages])

  const messagesVisible = !hidden && !minimized && !readerArtifact && !(previewOpen && generated)
  useLayoutEffect(() => {
    if (!messagesVisible) return
    // Each entry opens at the latest reply, including history loaded after
    // mounting. Ordinary message updates still respect manual history reading.
    followMessagesRef.current = true
    setShowLatest(false)
    const viewport = messagesViewportRef.current
    if (viewport && viewport.clientHeight > 0) viewport.scrollTo({ top: messageScrollEnd(viewport), behavior: 'auto' })
  }, [detail.id, openRequestId, messagesVisible, conversationId, conversationLoaded])

  useLayoutEffect(() => {
    if (!messagesVisible || !followMessagesRef.current) return
    const frame = window.requestAnimationFrame(() => {
      messageScrollFrameRef.current = null
      const viewport = messagesViewportRef.current
      if (!viewport || viewport.clientHeight <= 0 || !followMessagesRef.current) return
      viewport.scrollTo({ top: messageScrollEnd(viewport), behavior: 'auto' })
    })
    messageScrollFrameRef.current = frame
    return () => {
      window.cancelAnimationFrame(frame)
      if (messageScrollFrameRef.current === frame) messageScrollFrameRef.current = null
    }
  }, [messages, assetTaskStatus, artifactsOpen, previewOpen, workflowOpen, minimized, readerKey, hidden, nextStep?.id, messagesVisible, openRequestId, conversationLoaded])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      // For durable tasks, abort only this viewer's connection on unmount.
      if (activeTask.current?.acknowledged) streamAbortController.current?.abort()
      if (messageScrollFrameRef.current !== null) {
        window.cancelAnimationFrame(messageScrollFrameRef.current)
        messageScrollFrameRef.current = null
      }
      if (streamMessageFrameRef.current !== null) {
        window.cancelAnimationFrame(streamMessageFrameRef.current)
        streamMessageFrameRef.current = null
      }
      if (localConversationSaveTimer.current !== null) {
        window.clearTimeout(localConversationSaveTimer.current)
        localConversationSaveTimer.current = null
      }
      if (remoteConversationSaveTimer.current !== null) {
        window.clearTimeout(remoteConversationSaveTimer.current)
        remoteConversationSaveTimer.current = null
      }
    }
  }, [])

  useEffect(() => {
    let active = true
    conversationSyncReady.current = false
    remoteConversationCacheReleased.current = false
    setConversationLoaded(false)
    void api<{ conversations: PersistedConversation[]; task_persistence?: boolean; tasks?: RunningDirectorTask[]; draft_results?: Array<RunningDirectorTask & { events: StreamEvent[] }> }>(`/projects/${detail.id}/script/conversations`)
      .then((result) => {
        if (!active) return
        taskPersistence.current = result.task_persistence === true
        const remote = Array.isArray(result.conversations) ? result.conversations : []
        remoteConversationCacheReleased.current = releaseVerifiedDirectorConversationCache(detail.id, remote)
        const runningTask = result.tasks?.[0]
        if (runningTask) remote.sort((left, right) => Number(right.id === runningTask.conversation_id) - Number(left.id === runningTask.conversation_id))
        if (remote.length) {
          const [current, ...rest] = remote
          if (current) {
            setConversationId(current.id)
            setMessages(current.messages.length
              ? current.messages.map(message => ({ ...messages.find(local => local.id === message.id && local.text === message.text), ...message }))
              : [welcomeMessage])
          }
          setHistory(rest.map((conversation) => ({
            id: conversation.id,
            label: conversation.label,
            messages: conversation.messages,
          })))
        } else {
          setConversationId(crypto.randomUUID())
        }
        if (runningTask) void resumeDirectorTask(runningTask)
        else {
          const recoverable = result.draft_results?.find(task => task.conversation_id === remote[0]?.id)
          const completion = recoverable?.events.find(event => event.type === 'done')
          if (completion?.draft && !generated?.tool_draft) receiveWorkflowDraft(completion.draft, recoverable!.message_id, completion.source_update, completion.generation_checkpoint)
        }
      })
      .catch(() => { /* Keep the local fallback when the service is temporarily unavailable. */ })
      .finally(() => {
        if (active) { conversationSyncReady.current = true; setConversationLoaded(true) }
      })
    return () => { active = false; conversationSyncReady.current = false }
  }, [detail.id])

  useEffect(() => {
    cancelClassification()
    classificationAttempts.current.clear()
    setClassificationErrors({})
    setForceClassificationId(null)
  }, [detail.id, modelId, conversationId])

  useEffect(() => () => {
    classificationRequest.current?.controller.abort()
    classificationRequest.current = null
  }, [])

  useEffect(() => {
    if (!conversationLoaded || activeFocus !== 'all' || !selectedModel || busy || closing) { cancelClassification(); return }
    const scope = JSON.stringify([detail.id, conversationId, modelId])
    const running = classificationRequest.current
    if (running) {
      const unchanged = running.scope === scope && running.batch.every(source => {
        const index = messages.findIndex(message => message.id === source.id && message.text === source.text)
        return index >= 0 && JSON.stringify(followingMessages(messages, index)) === JSON.stringify(source.following_messages) && JSON.stringify(messages[index].stage_context) === JSON.stringify(source.stage_context)
      })
      if (unchanged && !forceClassificationId) return
      cancelClassification()
    }
    const batch = classificationBatch(messages, classificationAttempts.current, forceClassificationId, true)
    if (!batch.length) return
    const force = batch.length === 1 && batch[0].id === forceClassificationId
    if (force) setForceClassificationId(null)
    for (const message of batch) classificationAttempts.current.add(classificationKey(message))
    const request = { controller: new AbortController(), scope, batch }
    classificationRequest.current = request
    setClassificationPending(Object.fromEntries(batch.map(source => [source.id, classificationKey(source)])))
    setClassificationErrors(current => Object.fromEntries(Object.entries(current).filter(([id]) => !batch.some(source => source.id === id))))
    void api<{ classification_version: number; messages: Array<{ id: string; classification: ReplyClassification }> }>(`/projects/${detail.id}/script/replies/classify`, { ...json('POST', { model_id: modelId, stage_controlled: true, messages: batch, ...(force ? { force: true } : {}) }), signal: request.controller.signal })
      .then(result => {
        if (classificationRequest.current !== request) return
        setMessages(current => current.map((message, index) => {
          const source = batch.find(item => item.id === message.id)
          const resultItem = result.messages.find(item => item.id === message.id)
          return source && message.text === source.text && JSON.stringify(followingMessages(current, index)) === JSON.stringify(source.following_messages) && JSON.stringify(message.stage_context) === JSON.stringify(source.stage_context) && resultItem ? { ...message, classification: resultItem.classification, classification_version: result.classification_version, classification_context: JSON.stringify(source.following_messages), classification_source: 'model_extraction' } : message
        }))
      })
      .catch(() => {
        if (classificationRequest.current !== request || request.controller.signal.aborted) return
        setClassificationErrors(current => ({ ...current, ...Object.fromEntries(batch.map(source => [source.id, classificationKey(source)])) }))
      })
      .finally(() => {
        if (classificationRequest.current !== request) return
        classificationRequest.current = null
        setClassificationPending({})
      })
  }, [detail.id, conversationId, conversationLoaded, activeFocus, selectedModel, modelId, busy, closing, classificationPending, messages, forceClassificationId])

  useEffect(() => {
    if (!conversationSyncReady.current) return
    if (!history.length && messages.length === 1 && messages[0]?.id === welcomeMessage.id) return
    if (messages.some((message) => message.pending)) return
    const serial = ++conversationSaveSerial.current
    if (remoteConversationSaveTimer.current !== null) window.clearTimeout(remoteConversationSaveTimer.current)
    remoteConversationSaveTimer.current = window.setTimeout(() => {
      remoteConversationSaveTimer.current = null
      const currentId = conversationId || crypto.randomUUID()
      if (!conversationId) setConversationId(currentId)
      const currentSnapshot = {
        id: currentId,
        label: messages.find((message) => message.role === 'user')?.text || '当前对话',
        messages,
      }
      // Save older entries first and the active conversation last, so the API's
      // updated-at ordering reliably restores the active conversation on reload.
      const snapshots = [...history.slice(0, 20), currentSnapshot]
      void (async () => {
        for (const conversation of snapshots) {
          if (conversationSaveSerial.current !== serial) return
          const saved = await api<PersistedConversation>(`/projects/${detail.id}/script/conversations`, json('PUT', {
            id: conversation.id,
            label: conversation.label,
            messages: conversation.messages.filter((message) => !message.pending).slice(-80).map(conversationMessage),
          })).then(() => true).catch(() => false)
          if (!saved) {
            if (conversationSaveSerial.current === serial) saveDirectorConversationFallback(detail.id, messages, history)
            return
          }
        }
      })()
    }, 360)
    return () => {
      if (remoteConversationSaveTimer.current !== null) {
        window.clearTimeout(remoteConversationSaveTimer.current)
        remoteConversationSaveTimer.current = null
      }
    }
  }, [detail.id, conversationId, history, messages])

  useEffect(() => {
    if (!assetJob) return
    if (assetJob.status === 'queued' || assetJob.status === 'running') setAssetTaskStatus('generating')
    else if (assetJob.status === 'succeeded') setAssetTaskStatus('succeeded')
    else if (assetJob.status === 'failed') setAssetTaskStatus('failed')
  }, [assetJob?.id, assetJob?.status])

  function openBriefAtelier() {
    setBriefAtelierSnapshot({ draft: settingsDraft, artwork: settingsPresetArtwork })
    setAutoFieldOpen(null)
    setStructurePickerOpen(false)
    setFusionRailOpen(false)
    setSettingsSection('theme')
  }

  function closeAtelier(accept = false) {
    if (!briefAtelierSnapshot) {
      setSettingsOpen(false)
      return
    }
    if (!accept) {
      setSettingsDraft(briefAtelierSnapshot.draft)
      setSettingsPresetArtwork(briefAtelierSnapshot.artwork)
    }
    setBriefAtelierSnapshot(null)
    setAutoFieldOpen(null)
    setStructurePickerOpen(false)
    setFusionRailOpen(false)
  }

  function openSettings() {
    setSettingsName(detail.name); setSettingsBrief(detail.brief || idea); setSettingsRatio(detail.ratio)
    const nextDraft = {
      ...options,
      genre: options.genre || defaultPrimaryTheme,
    }
    // Restore the cover of a ranked preset when its distinctive fields are
    // still present. Top 1 and Top 8 share the same genre, so genre alone is
    // insufficient to identify which cover should be shown.
    const matchingPreset = directorSettingPresets.find((preset) => {
      if (!preset.artwork || preset.values.genre !== nextDraft.genre) return false
      return Object.entries(preset.values).every(([key, value]) => nextDraft[key as keyof ScriptGenerationOptions] === value)
    })
    setSettingsPresetArtwork(matchingPreset?.artwork)
    setSettingsDraft(nextDraft)
    settingsSnapshot.current = JSON.stringify([nextDraft, detail.name, detail.brief || idea, detail.ratio])
    setAutoFieldOpen(null)
    setStructurePickerOpen(false)
    setFusionRailOpen(false)
    setSettingsSection('theme')
    setSettingsOpen(true)
  }

  function selectTheme(theme: string) {
    if (!theme) {
      setSettingsDraft((current) => ({ ...current, genre: '', genre_fusion: '' }))
      setSettingsPresetArtwork(undefined)
      setFusionRailOpen(false)
      return
    }
    setSettingsDraft((current) => ({
      ...current,
      genre: theme,
      genre_fusion: current.genre_fusion === theme ? '' : current.genre_fusion,
    }))
    setSettingsPresetArtwork(undefined)
  }

  function selectFusionTheme(theme: string) {
    if (theme === settingsDraft.genre) return
    setSettingsDraft((current) => ({ ...current, genre_fusion: theme }))
    setFusionRailOpen(false)
  }

  function updateSettingsDraft(key: keyof ScriptGenerationOptions, value: string | number | undefined) {
    setSettingsDraft((current) => ({ ...current, [key]: value,
      ...(key === 'visual_style' && value !== current.visual_style ? { visual_style_details: undefined } : {}) }))
  }

  function applySettings() {
    const confirmed = { ...settingsDraft }
    setOptions(confirmed)
    setAutoFieldOpen(null)
    setStructurePickerOpen(false)
    if (workspace !== 'settings') setSettingsOpen(false)
    setSettingsSaving(true); settingsSavingRef.current = true
    let savedSettings = false
    const summary = [
      confirmed.genre && `题材：${confirmed.genre}`,
      confirmed.genre_fusion && `融合题材：${confirmed.genre_fusion}`,
      confirmed.audience && `受众：${confirmed.audience}`,
      confirmed.era && `时代：${confirmed.era}`,
      confirmed.core_hook && `核心看点：${confirmed.core_hook}`,
      confirmed.visual_style && `画风：${confirmed.visual_style}`,
      confirmed.story_structure && `结构：${confirmed.story_structure}`,
      confirmed.episode_count && `集数：${confirmed.episode_count} 集`,
    ].filter(Boolean).join('；')
    if (summary) appendMessage('assistant', `已确认剧本设定：${summary}。后续对话和剧本生成都会以这组设定为共同上下文。`)

    // Persist the confirmed direction immediately as a durable checkpoint before
    // moving on to outline and character work.
    // Keep existing documents and scenes intact while only replacing the
    // generation options and the current project brief.
    const saveProject = workspace === 'settings' && (settingsName.trim() !== detail.name || settingsRatio !== detail.ratio)
      ? api(`/projects/${detail.id}`, json('PATCH', { name: settingsName.trim(), ratio: settingsRatio })) : Promise.resolve()
    void saveProject.then(() => api<ProjectDetail['script']>(`/projects/${detail.id}/script`, json('PUT', {
      brief: workspace === 'settings' ? settingsBrief.trim() : idea.trim() || detail.brief || undefined,
      outline: detail.script?.outline || '',
      characters: detail.script?.characters || '',
      generation_options: confirmed,
    }))).then(async () => {
      settingsSnapshot.current = JSON.stringify([confirmed, settingsName, settingsBrief, settingsRatio])
      if (workspace === 'settings') setIdea(settingsBrief)
      await onRefresh()
      onNotice('剧本设定已保存')
      savedSettings = true
    }).catch(issue => {
      const message = `设定保存失败：${readableError(issue)}`
      setError(message); onNotice(message)
    }).finally(() => {
      settingsSavingRef.current = false; setSettingsSaving(false)
      if (savedSettings && workspace === 'settings') onWorkspaceChange?.('chat')
    })
  }

  function appendMessage(role: Message['role'], text: string, pending = false) {
    followMessagesRef.current = true
    setMessages((current) => [...current, { id: crypto.randomUUID(), role, text, pending, classification_version: replyClassificationVersion, classification: { type: 'other' } as ReplyClassification }].slice(-80))
  }

  function messageScrollEnd(element: HTMLElement) {
    const latest = [...element.querySelectorAll<HTMLElement>('[data-message-id]')].at(-1)
    // Keep the latest task/reply visible; the project deliverables below it
    // should not push the current execution card above the viewport.
    if (latest?.querySelector('.sd-activity')) return Math.max(0, element.scrollTop + latest.getBoundingClientRect().bottom - element.getBoundingClientRect().top - element.clientHeight + 8)
    return Math.max(0, element.scrollHeight - element.clientHeight)
  }

  function updateMessageFollow() {
    if (!messagesVisible || !messagesViewportRef.current?.clientHeight) return
    const isAtBottom = (element: HTMLElement | null) => !element || messageScrollEnd(element) - element.scrollTop < 72
    // The panel is a fixed flex shell with overflow hidden. Its scrollHeight
    // includes the composer and other fixed sections, so checking it here
    // incorrectly disables follow mode after the first message grows.
    followMessagesRef.current = isAtBottom(messagesViewportRef.current)
    setShowLatest(!followMessagesRef.current)
  }

  function flushQueuedStreamMessage() {
    if (streamMessageFrameRef.current !== null) {
      window.cancelAnimationFrame(streamMessageFrameRef.current)
      streamMessageFrameRef.current = null
    }
    const update = streamMessageUpdateRef.current
    streamMessageUpdateRef.current = null
    if (!update) return
    setMessages((current) => current.map((item) => item.id === update.pendingId
      ? { ...item, text: update.text, pending: true } : item))
  }

  function queueStreamMessage(pendingId: string, text: string) {
    streamMessageUpdateRef.current = { pendingId, text }
    if (streamMessageFrameRef.current !== null) return
    streamMessageFrameRef.current = window.requestAnimationFrame(() => {
      streamMessageFrameRef.current = null
      const update = streamMessageUpdateRef.current
      streamMessageUpdateRef.current = null
      if (!update) return
      setMessages((current) => current.map((item) => item.id === update.pendingId
        ? { ...item, text: update.text, pending: true } : item))
    })
  }

  async function refreshDocumentProgress() {
    const refresh = documentProgressRefresh.current
    refresh.pending = true
    if (refresh.running) return
    refresh.running = true
    try {
      while (refresh.pending && mountedRef.current) {
        refresh.pending = false
        // Completed columns are already persisted. A failed background refresh
        // can be recovered by the existing project poll without retrying models.
        await onRefresh().catch(() => {})
      }
    } finally { refresh.running = false }
  }

  function appendProcessEvent(pendingId: string, event: StreamEvent) {
    if (event.activity) {
      const incoming = readActivity(Array.isArray(event.activity) ? event.activity : [event.activity])
      let completedDocument = false
      for (const entry of incoming) {
        if (entry.status !== 'succeeded' || !entry.artifact_preview?.artifacts.length) continue
        const key = `${detail.id}:${pendingId}:${entry.id}`
        if (completedDocumentRefreshes.current.has(key)) continue
        completedDocumentRefreshes.current.add(key)
        if (completedDocumentRefreshes.current.size > 400) completedDocumentRefreshes.current.delete(completedDocumentRefreshes.current.values().next().value!)
        completedDocument = true
      }
      if (completedDocument) void refreshDocumentProgress()
      const draftId = activityDraftId(incoming)
      if (draftId) {
        executionDraftIds.current.set(pendingId, draftId)
        if (executionDraftIds.current.size > 80) executionDraftIds.current.delete(executionDraftIds.current.keys().next().value!)
      }
      setMessages(current => current.map(message => message.id === pendingId ? { ...message,
        activity: incoming.reduce((entries, entry) => updateActivity(entries, entry), readActivity(message.activity)) } : message))
      return
    }
    const summary = (event.summary || event.text || '').trim()
    if (!summary) return
    const label = event.label || '创作依据'
    const eventId = event.task_id && event.sequence ? `${event.task_id}:${event.sequence}` : crypto.randomUUID()
    setMessages(current => current.map(message => {
      if (message.id !== pendingId) return message
      const events = readActivity(message.activity)
      // Native calls emit rich activity and a compatibility process summary.
      if (events.some(item => item.id === eventId || item.kind === 'tool' && item.label === label)) return message
      return { ...message, activity: [...events, { id: eventId, label, summary: summary.slice(0, 3000), kind: 'context' as const, status: 'succeeded' as const, started_at: Date.now() }] }
    }))
  }

  async function streamDirectorChat(
    pendingId: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
    restoredTaskId?: string,
  ): Promise<string> {
    const scope = createStreamScope(signal, { totalMs: null, idleMs: directorStreamIdleTimeoutMs,
      idleMessage: restoredTaskId || body.task ? undefined : `对话连接已中断：连续 ${directorStreamIdleTimeoutMs / 1000} 秒未收到服务事件。请检查草稿后重试。` })
    try {
      const response = await scope.wait(fetch(restoredTaskId ? `/api/projects/${detail.id}/script/director/tasks/${restoredTaskId}/stream` : `/api/projects/${detail.id}/script/director/chat/stream`, {
        method: restoredTaskId ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/x-ndjson' },
        ...(restoredTaskId ? {} : { body: JSON.stringify(body) }),
        signal: scope.signal,
      }))
      if (!restoredTaskId && !body.task && (response.status === 404 || response.status === 405)) {
        throw new StreamUnavailableError('流式接口暂不可用')
      }
      if (!response.ok) {
        const payload = await scope.wait(response.json()).catch(() => {
          if (scope.signal.aborted) throw scope.signal.reason
          return {}
        }) as { detail?: unknown; message?: unknown }
        const detail = payload.detail ?? payload.message
        const message = typeof detail === 'string' ? detail : `请求失败 (${response.status})`
        if ((restoredTaskId || body.task) && response.status < 500 && ![408, 429].includes(response.status)) throw new DirectorTaskTerminalError(message, 'rejected')
        throw new Error(message)
      }
      if (!response.body) throw new StreamUnavailableError('浏览器不支持流式响应')

      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      let reply = ''
      let documentWorkflow = Boolean(body.workflow || body.adopt_source)
      let completed = false
      let sseLines: string[] = []

      const applyEvent = (event: StreamEvent) => {
        const kind = String(event.type || '').toLowerCase()
        if (kind === 'heartbeat') return
        if (kind === 'task' && event.task_id) {
          setConnectionStatus(null)
          setMessages(current => current.map(message => message.id === pendingId ? { ...message, task_can_resume: event.can_resume === true, ...(event.execution ? { execution: event.execution } : {}) } : message))
          if (activeTask.current?.id === event.task_id) {
            activeTask.current.acknowledged = true
            if (!mountedRef.current) { streamAbortController.current?.abort(); return }
            if (activeTask.current.stopping) void cancelDirectorTask(event.task_id)
          }
          return
        }
        if (kind === 'revision_progress' && event.task) {
          setLiveRevision(event.task)
          if (event.draft_id) executionDraftIds.current.set(pendingId, event.draft_id)
          return
        }
        if (kind === 'close' && !completed) throw new Error('服务连接已结束，但未返回完整创作结果；请检查草稿后重试')
        if (event.activity) appendProcessEvent(pendingId, event)
        if (kind === 'activity') return
        if (kind === 'draft_resolution_progress') { if (event.draft_resolution) receiveDraftResolution(event.draft_resolution); return }
        if (event.stage_context || event.workflow) setMessages(current => current.map(message => message.id === pendingId ? { ...message, ...(event.stage_context ? { stage_context: event.stage_context } : {}), ...(event.workflow && message.execution ? { execution: { ...message.execution, workflow: event.workflow } } : {}) } : message))
        if (kind === 'intent') {
          documentWorkflow = Boolean(event.workflow)
          if (event.generation_options) setOptions(event.generation_options)
          if (event.generation_options?.episode_duration) setEpisodeDuration(event.generation_options.episode_duration)
          return
        }
        if (kind === 'progress' || kind === 'stage') {
          if (!reply && event.text) queueStreamMessage(pendingId, event.text)
          return
        }
        if (kind === 'process' || kind === 'summary' || kind === 'reasoning_summary') {
          appendProcessEvent(pendingId, event)
          return
        }
        if (kind === 'error') {
          if (event.task_status) setMessages(current => current.map(message => message.id === pendingId ? { ...message, task_can_resume: event.can_resume === true } : message))
          if (event.task_status) throw new DirectorTaskTerminalError(event.message || event.text || '任务未完成', event.task_status)
          throw new Error(event.message || event.text || '流式生成失败')
        }
        if (kind === 'done' || kind === 'complete') {
          flushQueuedStreamMessage()
          completed = true
          receiveToolResult(event, pendingId)
          if (typeof event.reply === 'string') reply = event.reply
          if (event.draft) {
            receiveWorkflowDraft(event.draft, pendingId, event.source_update, event.generation_checkpoint)
            setMessages(current => current.map(message => message.id === pendingId ? { ...message, classification_version: replyClassificationVersion, classification: { type: 'other' } } : message))
          }
          return
        }
        const chunk = typeof event.delta === 'string' ? event.delta : typeof event.text === 'string' ? event.text : ''
        if (chunk) {
          reply += chunk
          if (!documentWorkflow && !isStructuredChoiceStream(reply)) setMessages(current => current.map(message => message.id === pendingId ? { ...message, has_reply_text: true } : message))
          queueStreamMessage(pendingId, documentWorkflow ? '正在编写阶段草稿，完成后可预览和确认…' : isStructuredChoiceStream(reply) ? '正在整理可选方向…' : reply)
        }
      }

      const flushSse = () => {
        if (!sseLines.length) return
        const event = parseStreamEvent(sseLines.join('\n'))
        sseLines = []
        if (event) applyEvent(event)
      }

      try {
        while (!completed) {
          const { value, done } = await scope.wait(reader.read())
          if (value?.length) scope.touch()
          buffer += decoder.decode(value || new Uint8Array(), { stream: !done })
          const lines = buffer.split(/\r?\n/)
          buffer = lines.pop() || ''
          for (const line of lines) {
            if (!line.trim()) {
              flushSse()
              if (completed) break
              continue
            }
            if (line.startsWith('event:')) continue
            if (line.startsWith('data:')) {
              sseLines.push(line)
              continue
            }
            // NDJSON responses have one JSON object per line.
            const event = parseStreamEvent(line)
            if (event) applyEvent(event)
            if (completed) break
          }
          if (done && !completed) {
            if (buffer.trim()) {
              if (buffer.startsWith('data:')) sseLines.push(buffer)
              else {
                const event = parseStreamEvent(buffer)
                if (event) applyEvent(event)
              }
            }
            flushSse()
            break
          }
        }
      } finally {
        flushQueuedStreamMessage()
        void reader.cancel().catch(() => {})
        reader.releaseLock()
      }
      if (!completed) throw new Error('连接中断，创作结果尚未完整返回；请检查草稿和已保存文档后重试')
      if (!reply.trim()) {
        const current = messages.find((item) => item.id === pendingId)?.text || ''
        reply = current.trim()
      }
      if (!reply.trim()) throw new Error('文本模型未返回对话内容')
      return reply
    } finally { scope.close() }
  }

  async function durableDirectorStream(pendingId: string, body: Record<string, unknown>, signal: AbortSignal) {
    let reconnectAttempt = 0
    for (;;) {
      try { return await streamDirectorChat(pendingId, body, signal, activeTask.current?.acknowledged ? activeTask.current.id : undefined) }
      catch (issue) {
        if (!mountedRef.current || signal.aborted || issue instanceof DirectorTaskTerminalError) throw issue
        // Reattach to the same task; before acknowledgement, resend the same
        // idempotent request so a lost response cannot start a second task.
        const delayMs = directorReconnectDelay(++reconnectAttempt)
        setConnectionStatus(`连接已断开，${Math.ceil(delayMs / 1000)} 秒后重新连接当前任务；后台继续处理。`)
        await new Promise<void>((resolve, reject) => {
          const abort = () => { window.clearTimeout(timer); signal.removeEventListener('abort', abort); reject(signal.reason) }
          const timer = window.setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, delayMs)
          signal.addEventListener('abort', abort, { once: true })
          if (signal.aborted) abort()
        })
      }
    }
  }

  async function continueDirectorTask(message: Message, switchModel = false) {
    if (!message.task_id || busy || chatSubmitLock.current) return
    try {
      const task = await api<RunningDirectorTask>(`/projects/${detail.id}/script/director/tasks/${message.task_id}/continue`, json('POST', switchModel && selectedModel ? {model_id:selectedModel.id} : {}))
      setError(null)
      await resumeDirectorTask(task)
    } catch (issue) { setError(readableError(issue)) }
  }

  async function resumeDirectorTask(task: RunningDirectorTask) {
    if (chatSubmitLock.current) return
    chatSubmitLock.current = true
    activeTask.current = { id: task.id, acknowledged: true, stopping: false }
    const controller = new AbortController()
    streamAbortController.current = controller
    const scope = createStreamScope(controller.signal, { totalMs: null })
    const startedAt = performance.now() - Math.max(0, Date.now() - task.started_at)
    setActiveFocus(task.execution.focus_artifact || 'all')
    setWorking('chat')
    setMessages(current => current.map(message => message.id === task.message_id
      ? { ...message, task_id: task.id, pending: true, failed: false, execution: task.execution, processing_started_at: startedAt } : message))
    try {
      const reply = await durableDirectorStream(task.message_id, {}, scope.signal)
      if (!mountedRef.current) return
      setMessages(current => current.map(message => message.id === task.message_id ? { ...message, text: reply, pending: false, ...finishMessageTiming(startedAt) } : message))
      await refreshToolState(true).catch(() => {})
    } catch (issue) {
      if (!mountedRef.current) return
      const cancelled = isAbortError(issue)
      const text = readableError(issue)
      setMessages(current => current.map(message => message.id === task.message_id ? { ...message, text: cancelled ? text : directorFailureText(message, text), pending: false, failed: true,
        ...finishMessageTiming(startedAt), activity: settleActivity(message.activity, cancelled ? 'cancelled' : 'failed'),
        execution: message.execution ? { ...message.execution, outcome: { ...message.execution.outcome, kind: cancelled ? 'cancelled' : issue instanceof DirectorTaskTerminalError && issue.status === 'paused' ? 'partial' : 'failed', summary: text.slice(0, 3000) } } : undefined } : message))
      await refreshToolState(true, task.message_id).catch(() => {})
    } finally {
      scope.close()
      setConnectionStatus(null)
      if (streamAbortController.current === controller) { streamAbortController.current = null; activeTask.current = null }
      chatSubmitLock.current = false
      setWorking(null); setLiveRevision(null)
    }
  }

  async function cancelDirectorTask(id: string) {
    try { await api(`/projects/${detail.id}/script/director/tasks/${id}/cancel`, json('POST', {})) }
    catch (issue) {
      if (!mountedRef.current) return
      if (activeTask.current?.id === id) activeTask.current.stopping = false
      setError(`停止任务失败：${readableError(issue)}，可再次点击停止生成`)
    }
  }

  function startNewConversation() {
    setInput('')
    setReferences([])
    setReaderReference(null)
    setReaderKey(null)
    followMessagesRef.current = true
    if (messages.some((message) => message.role === 'user')) {
      const currentId = conversationId || crypto.randomUUID()
      const firstIdea = messages.find((message) => message.role === 'user')?.text || '未命名对话'
      setHistory((current) => [{
        id: currentId,
        label: firstIdea.length > 28 ? `${firstIdea.slice(0, 28)}…` : firstIdea,
        messages,
      }, ...current.filter(item => item.id !== currentId)].slice(0, 20))
    }
    setMessages([{ id: crypto.randomUUID(), role: 'assistant', text: '新的创作已经开始。告诉我你的故事想法，我会先和你讨论创作方向。', classification_version: replyClassificationVersion, classification: { type: 'other' } }])
    setAnsweringChoiceId(null)
    setConversationId(crypto.randomUUID())
    // `idea` is also used as the fallback when building the generation input.
    // Clear any idea captured from the previous conversation while retaining
    // the project-level brief that was present when this panel opened.
    setIdea(detail.brief || '')
    setGenerated(null)
    setPreviewOpen(false)
    setArtifactsOpen(false)
    setWorkflowOpen(false)
    setScriptSaved(false)
    setError(null)
    setHistoryOpen(false)
    setDocumentTask(null)
    void refreshToolState(true).catch(() => {})
  }

  function switchConversation(conversation: ConversationSnapshot) {
    if (busy) return
    setInput('')
    setReferences([])
    setReaderReference(null)
    setReaderKey(null)
    followMessagesRef.current = true
    if (messages.some((message) => message.role === 'user')) {
      const currentId = conversationId || crypto.randomUUID()
      const firstIdea = messages.find((message) => message.role === 'user')?.text || '未命名对话'
      setHistory((current) => [{
        id: currentId,
        label: firstIdea.length > 28 ? `${firstIdea.slice(0, 28)}…` : firstIdea,
        messages,
      }, ...current.filter(item => item.id !== currentId && item.id !== conversation.id)].slice(0, 20))
    }
    setMessages(conversation.messages)
    setAnsweringChoiceId(null)
    setConversationId(conversation.id)
    // Do not prepend the current conversation's unsaved idea to a restored
    // history. A restored conversation should be generated from its own
    // messages and the project's original brief only.
    setIdea(detail.brief || '')
    setHistoryOpen(false)
    setGenerated(null)
    setPreviewOpen(false)
    setArtifactsOpen(false)
    setWorkflowOpen(false)
    setScriptSaved(false)
    setError(null)
    setDocumentTask(null)
    void refreshToolState(true).catch(() => {})
  }

  function receiveWorkflowDraft(draft: WorkflowDraft, sourceMessageId?: string, sourceUpdate?: ScriptSourceUpdate, generationCheckpoint?: GenerationCheckpointReference) {
    setGenerated({
      source_version: draft.source_version,
      episode_version: draft.episode_version,
      scene_issues: draft.scene_issues,
      ...(generationCheckpoint ? { generation_checkpoint: generationCheckpoint } : {}),
      ...(sourceMessageId ? { source_message_id: sourceMessageId } : {}),
      source_update: sourceUpdate,
      workflow: workflowRequestSnapshot(draft),
      outline: draft.artifacts.find(item => item.artifact_type === 'outline')?.content || detail.script.outline,
      characters: draft.artifacts.find(item => item.artifact_type === 'characters')?.content || detail.script.characters,
      artifacts: draft.artifacts.map(item => ({ ...item, episode_number: draft.stage === 'episode' ? draft.episode_number : 0 })),
      scenes: draft.scenes.map(scene => ({ ...normaliseScene(scene), episode_number: draft.episode_number })),
    })
    setWorkflowStage(draft.stage)
    setWorkflowContract({ ...(draft.intent ? { intent: draft.intent } : {}), ...(draft.artifact_types ? { artifact_types: draft.artifact_types } : {}) })
    if (draft.stage === 'episode') setEpisodeNumber(draft.episode_number)
    setScriptSaved(false)
    setPreviewOpen(true)
    setWorkflowOpen(false)
    setArtifactsOpen(false)
  }

  function refreshedToolOutcome(draft: ScriptToolDraft, previous?: ScriptExecution['outcome']): NonNullable<ScriptExecution['outcome']> {
    const current = toolDraftOutcome(draft)
    // A state refresh is not a new execution result. Keep the real interruption
    // reason until the candidate version or its pending/saved status changes.
    return current.kind === 'partial' && previous?.kind === 'partial' && previous.draft_id === draft.id && previous.draft_version === draft.version
      ? previous : current
  }

  function receiveToolDraft(draft: ScriptToolDraft | null, showPreview = true) {
    if (draft) setMessages(current => current.map(message => message.execution?.outcome?.draft_id === draft.id ? { ...message,
      execution: { ...message.execution, outcome: refreshedToolOutcome(draft, message.execution.outcome) } } : message))
    if (!draft || draft.status === 'discarded') { setGenerated(current => current?.tool_draft ? null : current); setPreviewOpen(false); return }
    const artifacts = toolDraftArtifacts(draft)
    if (draft.status === 'saved' && artifacts.length) setLastSavedArtifactKey(artifactKey(artifacts[0]))
    setGenerated({ tool_draft: draft, source_update: draft.source_update, ...(draft.workflow ? { workflow: draft.workflow } : {}), identity_review: draft.identity_review, resource_changes: draft.resource_changes,
      scene_issues: draft.workflow?.scene_issues,
      outline: artifacts.find(item => item.artifact_type === 'outline')?.content || detail.script.outline,
      characters: artifacts.find(item => item.artifact_type === 'characters')?.content || detail.script.characters,
      artifacts, scenes: toolDraftScenes(draft) })
    setScriptSaved(draft.status === 'saved')
    if (showPreview) setPreviewOpen(draft.status === 'pending')
    setArtifactsOpen(false); setWorkflowOpen(false); setReaderKey(null); setReaderReference(null)
  }

  function continueRevisionTask() {
    const task = generated?.tool_draft?.revision_task
    if (!task || sourceChatBlocked) return
    setPreviewOpen(false)
    void sendChatMessage(`继续统一修订任务 ${task.id}，沿用原范围和拟定决定，处理未完成项，核对当前有效草稿、全部分场和关联内容，完成后给我统一预览。不重建任务，不重复确认授权，不自动保存。`, false, undefined, true, undefined, undefined, undefined, undefined, undefined, undefined, task.id)
  }

  async function refreshToolState(restoreDraft = false, sourceMessageId?: string) {
    const requestId = ++creationRefreshId.current
    const result = await api<{ draft: ScriptToolDraft | null; decisions: StoryDecision[]; creation?: ScriptCreationState; draft_resolution?: ScriptDraftResolution | null }>(`/projects/${detail.id}/script/director/tools-state`)
    if (requestId !== creationRefreshId.current) return result
    if (result.draft_resolution !== undefined) receiveDraftResolution(result.draft_resolution)
    setDecisions(result.decisions)
    setCreation(result.creation || null)
    const knownDraftId = sourceMessageId && executionDraftIds.current.get(sourceMessageId)
    if (restoreDraft && knownDraftId && result.draft?.id !== knownDraftId) {
      const draft = await api<ScriptToolDraft>(`/projects/${detail.id}/script/director/tool-drafts/${knownDraftId}`)
      if (requestId !== creationRefreshId.current) return result
      receiveExecutionResult({ tool_draft: draft }, sourceMessageId!)
      if (!result.draft) receiveToolDraft(draft)
      if (draft.status === 'saved') await onRefresh()
      return result
    }
    if (restoreDraft && result.draft) {
      receiveToolDraft(result.draft, !sourceMessageId || Boolean(knownDraftId))
      if (sourceMessageId && knownDraftId === result.draft.id) receiveExecutionResult({ tool_draft: result.draft }, sourceMessageId)
    }
    else if (restoreDraft && generated?.tool_draft && !scriptSaved) {
      const draft = await api<ScriptToolDraft>(`/projects/${detail.id}/script/director/tool-drafts/${generated.tool_draft.id}`)
      if (requestId !== creationRefreshId.current) return result
      receiveToolDraft(draft, !sourceMessageId || Boolean(knownDraftId))
      if (sourceMessageId && knownDraftId === draft.id) receiveExecutionResult({ tool_draft: draft }, sourceMessageId)
      if (draft.status === 'saved') await onRefresh()
    }
    return result
  }

  const savedCreationKey = JSON.stringify([detail.id, detail.brief, detail.script])
  useEffect(() => {
    let active = true
    const requestId = ++creationRefreshId.current
    void api<{ draft: ScriptToolDraft | null; decisions: StoryDecision[]; creation?: ScriptCreationState; draft_resolution?: ScriptDraftResolution | null }>(`/projects/${detail.id}/script/director/tools-state`).then(result => {
      if (!active || requestId !== creationRefreshId.current) return
      if (result.draft_resolution !== undefined) receiveDraftResolution(result.draft_resolution)
      setDecisions(result.decisions)
      setCreation(result.creation || null)
      if (result.draft) {
        if (result.draft.version !== generated?.tool_draft?.version) receiveToolDraft(result.draft)
      } else setGenerated(current => current?.tool_draft ? null : current)
    }).catch(() => { /* Local draft remains visible if the server is unavailable. */ })
    return () => { active = false }
  }, [savedCreationKey])

  function receiveToolResult(event: StreamEvent, pendingId: string) {
    if (event.draft_resolution !== undefined) {
      ++creationRefreshId.current
      receiveDraftResolution(event.draft_resolution)
    }
    if (event.creation) {
      ++creationRefreshId.current
      setCreation(event.creation)
    }
    if (event.generation_options) setOptions(event.generation_options)
    if (event.generation_options?.episode_duration) setEpisodeDuration(event.generation_options.episode_duration)
    if (event.tool_draft !== undefined) receiveToolDraft(event.tool_draft)
    if (event.review) setMessages(current => current.map(message => message.id === pendingId ? { ...message, review: event.review } : message))
    if (event.classification_version && event.classification) setMessages(current => current.map(message => message.id === pendingId
      ? { ...message, classification_version: event.classification_version, classification: event.classification, classification_context: '[]', classification_source: event.classification_source } : message))
    if (event.project_changed) void onRefresh().catch(() => onNotice('项目已更新，刷新失败，请稍后重试'))
    else if (event.draft || event.tool_draft !== undefined || event.draft_resolution !== undefined) void refreshDocumentProgress()
    receiveExecutionResult(event, pendingId)
  }

  function receiveDraftResolution(resolution: ScriptDraftResolution | null) {
    setDraftResolution(resolution)
    if (!resolution) { resolutionSeen.current = ''; setResolutionOpen(false); setCandidatePreviewOpen(false); return }
    const key = `${resolution.id}:${resolution.version}`
    if (key !== resolutionSeen.current) { resolutionSeen.current = key; setResolutionOpen(!resolution.run) }
  }

  async function resolveDraft(input: ScriptDraftResolutionInput) {
    if (busy || chatSubmitLock.current || resolutionDiscardLock.current) return
    const message = input.strategy === 'continue' ? '沿用候选稿已保存的处理方案和授权，从已完成进度继续修订并独立复核，完成后提供预览，等待我确认保存。'
      : input.strategy === 'ai' ? '请将候选稿中列出的冲突和缺口全部交给 AI 决定，补齐相关段落后继续校验，保留原稿已明确的集数、主线、人物和结局。'
      : `请按我填写的方案补齐候选稿并继续校验，保留原稿已明确的集数、主线、人物和结局。\n${input.answers?.map((answer, index) => `第 ${index + 1} 项：${answer}`).join('\n')}`.slice(0, 8000)
    setResolutionOpen(false)
    await sendChatMessage(message, false, undefined, true, undefined, undefined, undefined, undefined, undefined, input)
  }

  async function discardDraftResolution() {
    if (!draftResolution || busy || chatSubmitLock.current || resolutionDiscardLock.current) return
    resolutionDiscardLock.current = true; setWorking('save'); setError(null)
    try {
      await api(`/projects/${detail.id}/script/director/resolutions/${draftResolution.id}/discard`, json('POST', { version: draftResolution.version }))
      receiveDraftResolution(null)
      void refreshDocumentProgress()
      onNotice('已放弃候选稿，可以重新生成')
    } catch (issue) { setError(readableError(issue)); void refreshToolState().catch(() => {}) }
    finally { resolutionDiscardLock.current = false; setWorking(null) }
  }

  function receiveExecutionResult(event: StreamEvent, pendingId: string) {
    setMessages(current => current.map(message => {
      if (message.id !== pendingId || !message.execution) return message
      let outcome: ScriptExecution['outcome'] = { kind: 'reply', summary: '本轮回复已完成，可在下方阅读或继续讨论。' }
      const draft = event.tool_draft
      let targets = message.execution.targets, title = message.execution.title
      if (draft) {
        targets = [...draft.documents.map(doc => doc.title), ...(draft.resource_changes || []).map(change => change.title)].slice(0, 50).map(title => title.slice(0, 200))
        if (!message.execution.document_action && !message.execution.workflow) title = draft.kind === 'resource' ? '视觉设定与分镜处理' : draft.kind === 'patch' ? '修订项目文档' : '整理创作草稿'
        outcome = refreshedToolOutcome(draft, message.execution.outcome)
      } else if (event.draft) {
        targets = event.draft.artifacts.map(doc => doc.title).slice(0, 50).map(title => title.slice(0, 200))
        title = `生成${event.draft.stage === 'episode' ? `第 ${event.draft.episode_number} 集正文` : workflowLabels[event.draft.stage]}`
        outcome = { kind: 'draft', summary: '创作草稿已准备，尚未写入项目。请预览、编辑后确认保存。', draft_id: `workflow:${pendingId}` }
      } else if (event.review) outcome = { kind: 'review', summary: `已整理 ${event.review.findings.length} 项有依据的发现与建议${event.review.pending_evidence?.length ? `，另有 ${event.review.pending_evidence.length} 项依据待核实` : ''}。报告见下方。` }
      else if (event.classification && 'status' in event.classification && event.classification.status === 'pending') outcome = { kind: 'question', summary: '需要你确认当前设定，请在下方回答。回答后继续讨论。' }
      else if (event.completion_kind === 'next_step') outcome = { kind: 'next_step', summary: '下一步建议已准备，请查看对话下方的当前创作操作。' }
      if (event.execution_outcome) outcome = { ...outcome, ...event.execution_outcome }
      return { ...message, execution: { ...message.execution, title, targets, outcome,
        ...(event.workflow ? { workflow: event.workflow } : event.tool_draft?.workflow ? { workflow: event.tool_draft.workflow } : event.draft ? { workflow: workflowRequestSnapshot(event.draft) } : {}) } }
    }))
  }

  async function syncEditedToolDraft() {
    if (!generated?.tool_draft || scriptSaved) return generated?.tool_draft
    const edited = editedToolDraft(generated.tool_draft, generated.artifacts, generated.scenes, generated.resource_changes, generated.source_update, generated.scene_issues)
    if (!edited.changed) return generated.tool_draft
    const draft = await api<ScriptToolDraft>(`/projects/${detail.id}/script/director/tool-drafts/${generated.tool_draft.id}`, json('PUT', edited.input))
    receiveToolDraft(draft, false)
    return draft
  }

  async function discardGenerated() {
    if (busy) return
    if (generated?.tool_draft) {
      setWorking('save')
      try { await api(`/projects/${detail.id}/script/director/tool-drafts/${generated.tool_draft.id}/discard`, json('POST', { version: generated.tool_draft.version })) }
      catch (issue) { setError(readableError(issue)); return }
      finally { setWorking(null) }
    }
    if (taskPersistence.current && generated?.workflow && !generated.tool_draft && generated.source_message_id) {
      try { await api(`/projects/${detail.id}/script/director/tasks/${generated.source_message_id}/discard-draft`, json('POST', {})) }
      catch (issue) { setError(readableError(issue)); return }
    }
    if (!taskPersistence.current && generated?.workflow && !generated.tool_draft && generated.generation_checkpoint) {
      try {
        await api(`/projects/${detail.id}/script/director/generation-progress/discard`, json('POST', generated.generation_checkpoint))
      } catch (issue) {
        // A newer generation may have replaced this exact checkpoint. Dropping
        // the old local preview must not hide that newer draft.
        if ((issue as { status?: number }).status !== 409) { setError(readableError(issue)); return }
      }
    }
    if (generated?.source_message_id) setMessages(current => current.map(message => message.id === generated.source_message_id && message.execution ? { ...message,
      execution: { ...message.execution, outcome: { kind: 'discarded', summary: '草稿已放弃，正式资料保持原状。' } } } : message))
    if (generated?.tool_draft) setMessages(current => current.map(message => message.execution?.outcome?.draft_id === generated.tool_draft!.id ? { ...message,
      execution: { ...message.execution, outcome: { ...message.execution.outcome!, kind: 'discarded', summary: '草稿已放弃，正式资料保持原状。' } } } : message))
    setGenerated(null); setPreviewOpen(false); setError(null)
    setCreation(null)
    void refreshDocumentProgress()
    void refreshToolState().catch(() => {})
  }

  function reviewDocument(operation: DocumentAction['operation'] | 'dialogue') {
    if (!readerArtifact || readerReference || readerArtifact.isUnsaved || busy || !selectedModel) return
    if (operation === 'dialogue' && readerArtifact.artifact_type !== 'episode_script') return
    const saved = detail.script.artifacts?.find(item => artifactKey(item) === artifactKey(readerArtifact))
    const id = saved?.id || `legacy:${readerArtifact.artifact_type}`
    const task: DocumentAction & { title: string } = { operation: operation === 'dialogue' ? 'revise' : operation, document_ids: [id], title: readerArtifact.title,
      ...(operation === 'dialogue' ? { revision_kind: 'dialogue' } : {}) }
    setStageTask(null)
    setDocumentTask(operation === 'revise' ? task : null)
    setReaderKey(null); setReaderReference(null); setArtifactsOpen(false)
    if (operation === 'review' || operation === 'dialogue') void sendChatMessage(documentTaskPrompt(readerArtifact.title, operation), false, undefined, true, undefined, undefined, undefined, task)
    else { setInput(current => current.trim() ? current : documentTaskPrompt(readerArtifact.title, 'revise')); window.requestAnimationFrame(() => composerRef.current?.focus()) }
  }

  function cancelStageRevision() {
    if (!stageTask) return
    setInput(current => removeRevisionPrefill(current, stageRevisionPrompt(stageTask)))
    setStageTask(null)
    window.requestAnimationFrame(() => composerRef.current?.focus())
  }

  function cancelDocumentRevision() {
    if (!documentTask) return
    setInput(current => removeRevisionPrefill(current, documentTaskPrompt(documentTask.title, 'revise')))
    setDocumentTask(null)
    window.requestAnimationFrame(() => composerRef.current?.focus())
  }

  function chooseScriptFile(file: File | null) {
    if (!file || busy || sourceUploading) return
    if (file.size > scriptSourceFileLimit) { setError('剧本文件不能超过 10 MB'); return }
    if (!scriptSourceExtensions.some(extension => file.name.toLowerCase().endsWith(extension))) { setError('仅支持 TXT、Markdown、DOCX、PDF 剧本文件'); return }
    if (scriptSource) setPendingSourceFile(file)
    else void uploadScriptFile(file)
  }

  async function uploadScriptFile(file: File) {
    if (sourceUploadLock.current || busy) return
    sourceUploadLock.current = true; sourceReadVersion.current++
    setPendingSourceFile(null); setSourceUploading(true); setError(null)
    try {
      const form = new FormData(); form.append('file', file)
      const query = new URLSearchParams()
      if (selectedModel) query.set('model_id', selectedModel.id)
      if (reasoning.request.text_generation_options) query.set('reasoning', reasoning.value)
      const source = await api<ScriptSourceDocument>(`/projects/${detail.id}/script/source${selectedModel ? `?${query}` : ''}`, { method: 'POST', body: form })
      if (!mountedRef.current) return
      setScriptSource(source)
      setSourcePollError('')
      onNotice(source.analysis?.status === 'ready' ? '原稿未变，已复用保存的分析资料' : source.analysis ? '原稿已保存，正在分析故事资料' : '原稿已保存；选择文本模型后可开始原稿分析')
    } catch (issue) { if (mountedRef.current) setError(`上传剧本失败：${readableError(issue)}`) }
    finally { sourceUploadLock.current = false; if (mountedRef.current) { setSourceUploading(false); setSourceLoading(false) } }
  }

  async function actOnSourceAnalysis(action: 'start' | 'pause' | 'retry') {
    if (!scriptSource || sourceAnalysisLock.current || sourceUploading ||
      (action === 'start' ? !selectedModel : !scriptSource.analysis)) return
    sourceAnalysisLock.current = true; setSourceAnalysisActing(true); setError(null)
    const currentSource = scriptSource, version = sourceReadVersion.current
    const suffix = action === 'start' ? '' : '/' + action
    try {
      const { retry_requires_confirmation, ...analysis } = await api<NonNullable<ScriptSourceDocument['analysis']> & { retry_requires_confirmation?: boolean }>(`/projects/${detail.id}/script/source/analysis${suffix}`,
        json('POST', action === 'start' ? { model_id: selectedModel!.id, source_updated_at: currentSource.updated_at, ...reasoning.request }
          : action === 'pause' ? { analysis_id: currentSource.analysis!.id }
            : { analysis_id: currentSource.analysis!.id, source_updated_at: currentSource.updated_at }))
      if (!mountedRef.current || version !== sourceReadVersion.current) return
      setScriptSource(current => current?.updated_at === currentSource.updated_at ? { ...current, analysis } : current)
      setSourceRecoveryAnalysisId(retry_requires_confirmation ? analysis.id : null)
      setSourcePollError('')
    } catch (issue) { if (mountedRef.current && version === sourceReadVersion.current) setError(`原稿分析操作失败：${readableError(issue)}`) }
    finally { sourceAnalysisLock.current = false; if (mountedRef.current) setSourceAnalysisActing(false) }
  }

  async function removeScriptSource() {
    if (busy || sourceUploading) return
    sourceReadVersion.current++
    setSourceUploading(true); setError(null)
    try {
      await api(`/projects/${detail.id}/script/source`, { method: 'DELETE' })
      setScriptSource(null); setSourceRemovalOpen(false); setSourcePreviewOpen(false)
      onNotice('已移除原剧本来源，已生成的阶段文档仍保留')
    } catch (issue) { setError(`移除原剧本失败：${readableError(issue)}`) }
    finally { setSourceUploading(false); setSourceLoading(false) }
  }

  function handleStageAction(target: StageTarget & Pick<WorkflowRequest, 'intent' | 'artifact_types'>) {
    if (sourceUploading) return
    if (draftResolution) { setResolutionOpen(true); return }
    const sourceIssue = activeFocus === 'all' ? sourceLoadingReason || sourceReasonForScope(target) : ''
    if (sourceIssue) { setError(sourceIssue); return }
    const issue = stageOperationError(detail.script, target, Boolean(scriptSource || detail.brief.trim()))
    if (issue) { setError(issue); return }
    setWorkflowStage(target.stage); setWorkflowOperation(target.operation || 'generate')
    setWorkflowContract({ ...(target.intent ? { intent: target.intent } : {}), ...(target.artifact_types ? { artifact_types: target.artifact_types } : {}) })
    if (target.stage === 'episode') setEpisodeNumber(target.episode_number)
    setWorkflowOpen(false); setArtifactsOpen(false); setReaderKey(null); setDocumentTask(null)
    if (target.operation === 'revise') {
      setStageTask(workflowRequestSnapshot({ ...target, target_duration: episodeDuration, operation: 'revise' }))
      setInput(current => current.trim() ? current : stageRevisionPrompt(target))
      window.requestAnimationFrame(() => composerRef.current?.focus())
    } else {
      setStageTask(null)
      generateWorkflow(target.stage, undefined, target.episode_number, undefined, target.operation, target)
    }
  }

  function generateWorkflow(stage: WorkflowStage = workflowStage, label?: string, targetEpisode = episodeNumber, step?: CreationNextStep, operation: StageOperation = step?.purpose === 'revise' ? 'revise' : 'generate', contract?: Pick<WorkflowRequest, 'intent' | 'artifact_types'>) {
    if (draftResolution) { setResolutionOpen(true); return }
    if (busy || generated && !scriptSaved) return
    setWorkflowStage(stage)
    setWorkflowContract({ ...(contract?.intent ? { intent: contract.intent } : {}), ...(contract?.artifact_types ? { artifact_types: contract.artifact_types } : {}) })
    if (stage === 'episode') setEpisodeNumber(targetEpisode)
    const request = workflowRequestForStage(stage, targetEpisode, episodeDuration, operation === 'generate' ? undefined : operation,
      { hasSource: Boolean(scriptSource), script: detail.script, ...contract,
        ...(stage === 'outline' && operation === 'generate' && !contract?.artifact_types ? { intent: 'stage_design', artifact_types: [...scriptStageArtifacts.outline] } : {}) })
    const issue = stageOperationError(detail.script, request, Boolean(scriptSource || detail.brief.trim()))
      || (operation === 'supplement' && request.artifact_types?.length === 0 ? '所选栏目已保存，无需补齐' : null)
      || (stage === 'outline' && operation === 'generate' ? outlineIssue : null)
    if (issue) { setError(issue); return }
    const prefix = operation === 'regenerate' ? '重新设计' : operation === 'supplement' ? '补齐' : operation === 'revise' ? '修订' : '生成'
    const action = label || `${prefix}${stage === 'episode' ? `第 ${targetEpisode} 集正文` : stageLabels[stage]}`
    const message = input.trim() ? `${input.trim()}\n\n${action}` : action
    void sendChatMessage(message, false, request, false, undefined, undefined, undefined, undefined, step?.id)
  }

  async function answerQuestion(messageId: string, question: string, answer: string) {
    setAnsweringChoiceId(messageId)
    const reply = await sendChatMessage(`关于“${question}”，我的回答是：${answer}`, false, undefined, true, undefined, undefined,
      { status: 'answered', question })
    if (reply !== null) {
      setChoiceAnswers(current => ({ ...current, [messageId]: { ...current[messageId], custom: current[messageId]?.custom || false, text: current[messageId]?.text || '', status: 'answered' } }))
      setChoiceDismissed(current => ({ ...current, [messageId]: true }))
      setAnsweringChoiceId(null)
    }
  }

  async function skipQuestion(messageId: string, question: string) {
    setAnsweringChoiceId(messageId)
    const reply = await sendChatMessage(`关于“${question}”，我交给你决定。请结合已有故事和已确认的约束，选定最合适的方案或补齐具体设定，简短说明理由并继续推进。这项不要保留待定或再次询问确认，后续创作沿用你的决定，除非我提出修改。`, false, undefined, true, undefined, undefined, { status: 'skipped', question })
    if (reply !== null) {
      setChoiceAnswers(current => ({ ...current, [messageId]: { ...current[messageId], custom: current[messageId]?.custom || false, text: current[messageId]?.text || '', status: 'skipped' } }))
      setChoiceDismissed(current => ({ ...current, [messageId]: true }))
      setAnsweringChoiceId(null)
    }
  }

  function reclassifyReply(message: Message) {
    if (busy || classificationPending[message.id] || !selectedModel || activeFocus !== 'all') return
    cancelClassification()
    const index = messages.findIndex(item => item.id === message.id)
    classificationAttempts.current.delete(classificationKey({ ...message, following_messages: followingMessages(messages, index) }))
    setClassificationErrors(current => Object.fromEntries(Object.entries(current).filter(([id]) => id !== message.id)))
    setForceClassificationId(message.id)
    setMessages(current => current.map(item => item.id === message.id ? { ...item, classification: undefined, classification_version: undefined, classification_context: undefined } : item))
  }

  async function regenerateReply(message: Message) {
    if (busy || classificationPending[message.id] || closing) return
    if (!canRetryExecution(message.activity) || ['draft', 'saved', 'discarded'].includes(message.execution?.outcome?.kind || '')) { await recoverExecution(message); return }
    if (generated && !scriptSaved) { setPreviewOpen(true); setError('请先保存或放弃当前草稿，再重新生成回复'); return }
    setAnsweringChoiceId(null)
    setAdoptingMessageId(null)
    setForceClassificationId(null)
    await sendChatMessage(undefined, false, message.execution?.workflow, true, undefined, message.id, undefined, message.execution?.document_action)
  }

  async function sendChatMessage(overrideInput?: string, skipAssetStatus = false, workflowOverride?: WorkflowRequest, preserveComposer = false, adoptSource?: { text: string; episode_number: number }, regenerateId?: string, questionResponse?: Message['question_response'], actionOverride?: DocumentAction, nextStepId?: string, resolutionInput?: ScriptDraftResolutionInput, revisionTaskId?: string): Promise<string | null> {
    const retry = regenerateId ? regenerationSource(messages, regenerateId) : null
    if (regenerateId && !retry) return null
    const usesComposer = !preserveComposer && !adoptSource
    const attached = usesComposer ? references : []
    const message = (retry?.question.text ?? overrideInput ?? (input.trim() || (attached.length ? '请参考引用文档，帮我分析并建议下一步。' : scriptSource ? '请阅读已上传的原剧本，分析已有内容并建议如何按阶段整理。' : ''))).trim()
    if (!message) return null
    if (busy || sourceUploading || sourceAnalysisBusy || chatSubmitLock.current || skillControl.loading || !conversationLoaded) return null
    if (skillControl.error) { setError(`技能配置读取失败：${skillControl.error}`); return null }
    const previousExecution = regenerateId ? messages.find(item => item.id === regenerateId)?.execution : undefined
    const requestFocus = revisionTaskId ? 'all' : previousExecution?.focus_artifact || activeFocus
    if (draftResolution && requestFocus === 'all' && !resolutionInput) { setResolutionOpen(true); return null }
    // Candidate completion uses its saved source context and must remain recoverable.
    const workflow = requestFocus === 'all' && !questionResponse ? workflowOverride || usesComposer && stageTask || undefined : undefined
    const sourceRequestIssue = sourceLoadingReason || sourceReasonForScope(workflow || (adoptSource ? { stage: 'episode', episode_number: adoptSource.episode_number } : undefined))
    if (requestFocus === 'all' && sourceRequestIssue && !(resolutionInput && draftResolution)) { setError(sourceRequestIssue); return null }
    const requestMode = previousExecution?.mode || mode
    if ((workflow || adoptSource) && generated && !scriptSaved) { setPreviewOpen(true); setError('请先确认保存或放弃当前草稿'); return null }
    if (!modelId || !selectedModel) { setError('请选择文本模型'); return null }
    const userMessage: Message = retry ? { ...retry.question, failed: false } : { id: crypto.randomUUID(), role: 'user', text: message, ...(questionResponse ? { question_response: questionResponse } : {}), ...(attached.length ? { reference_documents: attached } : {}) }
    let conversation: ReturnType<typeof referenceMessages>
    try { conversation = referenceMessages(directorChatContext(retry ? retry.context : [...messages, userMessage])) }
    catch (issue) { setError(readableError(issue)); return null }
    chatSubmitLock.current = true
    const generationOptions = options
    setError(null)
    setLiveRevision(null)
    setCreation(null)
    ++creationRefreshId.current
    if (activeFocus !== 'all' && !skipAssetStatus) setAssetTaskStatus('analyzing')
    const pendingId = crypto.randomUUID()
    const startedAt = performance.now()
    const selectedAction = (actionOverride || usesComposer && documentTask) && !workflow && !adoptSource && !questionResponse ? actionOverride || documentTask! : undefined
    const requestSkillSelections = skillControl.snapshot()
    const targets = selectedAction?.document_ids.map(id => detail.script.artifacts?.find(doc => doc.id === id)?.title || artifactCards.find(doc => id === `legacy:${doc.artifact_type}`)?.title || '指定文档')
    const execution: ScriptExecution = { title: resolutionInput ? '补齐候选草稿' : workflow ? `${workflow.operation === 'regenerate' ? '重新设计' : workflow.operation === 'supplement' ? '补齐' : workflow.operation === 'revise' ? '修订' : '生成'}${workflow.stage === 'episode' ? `第 ${workflow.episode_number} 集正文` : workflowLabels[workflow.stage]}` : selectedAction ? `${selectedAction.operation === 'review' ? '评审' : '修订'}项目文档` : requestFocus === 'all' ? '剧本创作对话' : `${assetTaskMeta[requestFocus].label}创作讨论`,
      request: message.slice(0, 8000), started_at: Date.now(), focus_artifact: requestFocus, mode: requestMode, ...(targets ? { targets: targets.map(title => title.slice(0, 200)) } : {}), ...(selectedAction ? { document_action: { operation: selectedAction.operation, document_ids: selectedAction.document_ids, ...(selectedAction.revision_kind ? { revision_kind: selectedAction.revision_kind } : {}) } } : {}), ...(workflow ? { workflow } : {}) }
    const pendingMessage: Message = { id: pendingId, role: 'assistant', text: '正在整理你的想法…', pending: true, processing_started_at: startedAt, execution, ...(taskPersistence.current ? { task_id: pendingId } : {}) }
    const originalMessages = messages
    const originalConversationId = conversationId || crypto.randomUUID()
    const requestConversationId = retry ? crypto.randomUUID() : originalConversationId
    setConversationId(requestConversationId)
    if (taskPersistence.current) activeTask.current = { id: pendingId, acknowledged: false, stopping: false }
    followMessagesRef.current = true
    setMessages((current) => (retry ? [...retry.before, pendingMessage] : [...current, userMessage, pendingMessage]).slice(-80))
    const composerInput = input
    if (usesComposer) setInput('')
    if (usesComposer) setReferences([])
    if (!idea.trim()) setIdea(message)
    setWorking('chat')
    if (usesComposer) setPreviewOpen(false)
    const controller = new AbortController()
    const scope = createStreamScope(controller.signal, { totalMs: null })
    streamAbortController.current = controller
    let toolRequestStarted = false
    try {
      if (requestFocus === 'all' && !adoptSource) await scope.wait(syncEditedToolDraft())
      const requestBody = {
        ...(taskPersistence.current ? { task: { id: pendingId, execution,
          conversation: { id: requestConversationId, label: (retry?.question.text || messages.find(message => message.role === 'user')?.text || userMessage.text).slice(0, 120),
            messages: (retry ? retry.before : [...messages, userMessage]).filter(message => !message.pending).slice(-79).map(conversationMessage) } } } : {}),
        model_id: modelId,
        ...reasoning.request,
        ...(resolutionInput ? { draft_resolution: resolutionInput } : {}),
        mode: requestMode,
        focus_artifact: requestFocus,
        skill_selections: requestSkillSelections,
        generation_options: generationOptions,
        use_tools: requestFocus === 'all' && !adoptSource,
        ...(revisionTaskId ? { revision_task_id: revisionTaskId } : {}),
        ...(nextStepId ? { next_step_id: nextStepId } : {}),
        ...(selectedAction ? { document_action: { operation: selectedAction.operation, document_ids: selectedAction.document_ids, ...(selectedAction.revision_kind ? { revision_kind: selectedAction.revision_kind } : {}) } } : {}),
        ...(workflow ? { workflow } : {}),
        ...(adoptSource ? { adopt_source: adoptSource } : {}),
        ...(userMessage.question_response ? { question_response: userMessage.question_response } : {}),
        intent_context: { ...(stageContext.mode === 'explicit' ? { discussion: stageContext } : {}), ...(workflow && workflow.stage !== 'episode' ? {} : { selected_episode: workflow?.episode_number || episodeNumber }), ...(generated && !scriptSaved && !generated.tool_draft ? { pending_draft: generated.workflow || workflowRequestForStage('episode', episodeNumber) } : {}) },
        messages: conversation,
      }
      let reply: string
      toolRequestStarted = requestBody.use_tools
      try {
        reply = taskPersistence.current ? await durableDirectorStream(pendingId, requestBody, scope.signal) : await streamDirectorChat(pendingId, requestBody, scope.signal)
      } catch (issue) {
        if (!(issue instanceof StreamUnavailableError)) throw issue
        const result = await scope.wait(api<StreamEvent & { reply: string }>(`/projects/${detail.id}/script/director/chat`, { ...json('POST', requestBody), signal: scope.signal }))
        reply = result.reply
        receiveToolResult(result, pendingId)
        if (result.activity) appendProcessEvent(pendingId, result)
        if (result.stage_context) setMessages(current => current.map(message => message.id === pendingId ? { ...message, stage_context: result.stage_context } : message))
        if (result.generation_options) setOptions(result.generation_options)
        if (result.generation_options?.episode_duration) setEpisodeDuration(result.generation_options.episode_duration)
        if (result.draft) {
          receiveWorkflowDraft(result.draft, pendingId, result.source_update, result.generation_checkpoint)
          setMessages(current => current.map(message => message.id === pendingId ? { ...message, classification_version: replyClassificationVersion, classification: { type: 'other' } } : message))
        }
      }
      const timing = finishMessageTiming(startedAt)
      if (!mountedRef.current) return null
      if (requestBody.use_tools) void refreshToolState().catch(() => {})
      if (usesComposer) { setDocumentTask(null); setStageTask(null) }
      setMessages((current) => current.map((item) => item.id === pendingId
        ? { ...item, ...timing, text: reply, pending: false } : item))
      if (retry) {
        setHistory(current => [{ id: originalConversationId, label: `原回复 · ${retry.question.text.slice(0, 80)}`, messages: originalMessages }, ...current.filter(item => item.id !== originalConversationId)].slice(0, 20))
        setConversationId(requestConversationId)
        onNotice('回复已重新生成，原版本可在历史对话中查看')
      }
      if (activeFocus !== 'all' && !skipAssetStatus) setAssetTaskStatus('awaiting-confirmation')
      return reply
    } catch (issue) {
      if (!mountedRef.current) return null
      if (toolRequestStarted) void refreshToolState(true, pendingId).catch(() => {})
      if (retry) {
        flushQueuedStreamMessage()
        setHistory(current => [{ id: originalConversationId, label: `原回复 · ${retry.question.text.slice(0, 80)}`, messages: originalMessages }, ...current.filter(item => item.id !== originalConversationId)].slice(0, 20))
        setConversationId(requestConversationId)
      }
      if (usesComposer) setInput(current => current || composerInput)
      if (usesComposer) setReferences(current => current.length ? current : attached)
      const timing = finishMessageTiming(startedAt)
      if (controller.signal.aborted || isAbortError(issue)) {
        flushQueuedStreamMessage()
        setMessages((current) => current.map((item) => item.id === pendingId
          ? { ...item, ...timing, execution: item.execution ? { ...item.execution, outcome: { ...item.execution.outcome, kind: 'cancelled', summary: '已停止等待本轮结果。已完成的读取和操作记录会保留。' } } : undefined, activity: settleActivity(item.activity, 'cancelled'), text: item.text && item.text !== '正在整理你的想法…' ? `${item.text}\n\n已停止生成` : '已停止生成', pending: false, failed: true }
          : item.id === userMessage.id ? { ...item, failed: true } : item))
        return null
      }
      flushQueuedStreamMessage()
      setMessages((current) => current.map((item) => item.id === pendingId
        ? { ...item, ...timing, execution: item.execution ? { ...item.execution, outcome: { ...item.execution.outcome, kind: issue instanceof DirectorTaskTerminalError && issue.status === 'paused' ? 'partial' : 'failed', summary: readableError(issue).slice(0, 3000) } } : undefined, activity: settleActivity(item.activity, 'failed'), text: directorFailureText(item, readableError(issue)), pending: false, failed: true } : item.id === userMessage.id ? { ...item, failed: true } : item))
    } finally {
      scope.close()
      setConnectionStatus(null)
      if (streamAbortController.current === controller) { streamAbortController.current = null; activeTask.current = null }
      chatSubmitLock.current = false
      setWorking(null)
      setLiveRevision(null)
    }
    return null
  }

  async function adoptMessage(message: Message) {
    setAdoptingMessageId(null)
    await sendChatMessage(`将选中的正文采用为第 ${episodeNumber} 集，保留原文并整理分场。`, false, undefined, false, { text: message.text, episode_number: episodeNumber })
  }

  function openExecutionDocuments() {
    setReaderKey(null); setReaderReference(null); setPreviewOpen(false); setWorkflowOpen(false); setArtifactsOpen(true)
  }

  function openExecutionSource(source: ScriptActivityTarget) {
    const saved = detail.script.artifacts?.find(item => item.id === source.id)
    const artifact = artifactCards.find(item => saved ? artifactKey(item) === artifactKey(saved) : source.id === `legacy:${item.artifact_type}`)
    if (!artifact) { openExecutionDocuments(); onNotice('这份来源文档已不存在，请在文档库查看当前资料'); return }
    setReaderKey(artifactKey(artifact))
    setReaderReference(saved && artifact.isUnsaved ? { key: artifactKey(saved), title: saved.title, artifact_type: saved.artifact_type, episode_number: saved.episode_number || 0, content: saved.content } : null)
    setArtifactsOpen(false); setPreviewOpen(false); setWorkflowOpen(false)
  }

  async function recoverExecution(message: Message) {
    if (busy || recoveringMessageId || closing) return
    setRecoveringMessageId(message.id)
    setError(null)
    try {
      const draftId = message.execution?.outcome?.draft_id || activityDraftId(message.activity)
      if (draftId && !draftId.startsWith('workflow:')) {
        const draft = await api<ScriptToolDraft>(`/projects/${detail.id}/script/director/tool-drafts/${draftId}`)
        receiveExecutionResult({ tool_draft: draft }, message.id)
        // A historical draft must not replace the current pending preview.
        if (draft.status === 'pending' && (!generated || scriptSaved || generated.tool_draft?.id === draft.id)) { receiveToolDraft(draft); return }
        if (draft.status === 'saved') await onRefresh()
        openExecutionDocuments()
        if (draft.status === 'pending') onNotice('当前还有另一份待确认草稿，请先处理它，再打开这份历史草稿')
        if (draft.status === 'discarded') onNotice('这份草稿已放弃，可以继续讨论或查看项目文档')
        return
      }
      if (message.task_id && message.execution?.outcome?.kind === 'draft' && (!generated || scriptSaved)) {
        const task = await api<{ events: StreamEvent[] }>(`/projects/${detail.id}/script/director/tasks/${message.task_id}`)
        const completed = task.events.find(event => event.type === 'done')
        if (completed?.draft) { receiveWorkflowDraft(completed.draft, message.id, completed.source_update, completed.generation_checkpoint); return }
      }
      const result = await refreshToolState(message.id === messages.at(-1)?.id, message.id === messages.at(-1)?.id ? message.id : undefined)
      await onRefresh()
      if (result?.draft && message.id === messages.at(-1)?.id) { setPreviewOpen(true); return }
      openExecutionDocuments()
      onNotice('已检查当前项目状态，未发现本轮可恢复的待确认草稿，请查看已保存文档')
    } catch (issue) { setError(`检查执行结果失败：${readableError(issue)}`) }
    finally { setRecoveringMessageId(null) }
  }

  function renderActivity(message: Message, historicalFailure = false) {
    let execution = message.execution
    const currentDraft = generated && (generated.source_message_id === message.id || execution?.outcome?.draft_id && generated.tool_draft?.id === execution.outcome.draft_id)
    if (!currentDraft && !historicalFailure && isSupersededDirectorDraft(message, detail.script)) {
      execution = execution ? { ...execution, outcome: { ...execution.outcome, kind: 'saved', summary: '该阶段已保存，原草稿记录仅供查看。' } } : execution
    }
    if (!historicalFailure && execution?.outcome?.kind === 'failed' && directorMessageFailure(message)) {
      execution = { ...execution, outcome: { ...execution.outcome, summary: '本轮未返回完整结果，原因见下方提示。' } }
    }
    if (execution?.outcome?.kind === 'reply' && activeChoice?.messageId === message.id) {
      execution = { ...execution, outcome: { kind: 'question', summary: '需要你确认当前设定，请在下方回答。回答后继续讨论。' } }
    } else if (execution?.outcome?.kind === 'question' && activeChoice?.messageId !== message.id) {
      const status = choiceAnswers[message.id]?.status
      execution = { ...execution, outcome: { ...execution.outcome, kind: 'reply', summary: status === 'skipped' ? '此问题已跳过，交由模型决定。' : status === 'answered' || message.classification && 'status' in message.classification && message.classification.status === 'answered' ? '此问题已回答，后续讨论沿用已确认的设定。' : '此问题已归入历史记录，当前可操作的问题见对话下方。' } }
    } else if (execution?.outcome?.kind === 'next_step' && message.id !== messages.at(-1)?.id) {
      execution = { ...execution, outcome: { ...execution.outcome, kind: 'reply', summary: '本轮下一步建议已记录，当前创作进度和操作见对话下方。' } }
    }
    const openDraft = currentDraft ? () => { setReaderKey(null); setReaderReference(null); setArtifactsOpen(false); setWorkflowOpen(false); setPreviewOpen(true) }
      : ['draft', 'partial'].includes(execution?.outcome?.kind || '') && execution?.outcome?.draft_id ? () => void recoverExecution(message) : undefined
    const interrupted = !historicalFailure && (message.failed || execution?.outcome?.kind === 'failed' || execution?.outcome?.kind === 'cancelled')
    const plain = (value?: string) => (value || '').replace(/\s+/g, '').replace(/[。.!！?？]+$/u, '')
    const suppressResultSummary = !message.pending && !historicalFailure && !!execution?.outcome?.summary && plain(execution.outcome.summary) === plain(replyDisplayText(message))
    return <DirectorActivity activity={message.activity} execution={execution} pending={message.pending} failed={historicalFailure ? false : message.failed} historical={historicalFailure}
      compact suppressDraftAction={Boolean(currentDraft)} suppressStopAction={working === 'chat' && !artifactsOpen && !workflowOpen} suppressResultSummary={suppressResultSummary}
      disabled={busy || closing || Boolean(recoveringMessageId)} onOpenDraft={openDraft} onOpenDocuments={openExecutionDocuments} onOpenSource={openExecutionSource}
      onContinueWithModel={!historicalFailure && message.task_can_resume && interrupted && !sourceChatBlocked && selectedModel ? () => void continueDirectorTask(message,true) : undefined} continueModelName={selectedModel?.name}
      onContinue={!historicalFailure && message.task_can_resume && interrupted && !sourceChatBlocked ? () => void continueDirectorTask(message) : undefined}
      onRetry={!historicalFailure && !sourceChatBlocked && interrupted && regenerationSource(messages, message.id) && selectedModel ? () => void regenerateReply(message) : undefined}
      onRecover={!historicalFailure ? () => void recoverExecution(message) : undefined} onStop={message.pending ? stopChatGeneration : undefined} />
  }

  function replyActions(message: Message) {
    if (!regenerationSource(messages, message.id)) return null
    const retryable = canRetryExecution(message.activity) && !['draft', 'saved', 'discarded'].includes(message.execution?.outcome?.kind || '')
    const interrupted = message.failed || ['failed', 'cancelled'].includes(message.execution?.outcome?.kind || '')
    return <div className="sd-reply-actions" aria-label="回复操作">
      {retryable && !interrupted && <Button type="button" disabled={busy || sourceChatBlocked || Boolean(classificationPending[message.id]) || closing || !selectedModel || Boolean(generated && !scriptSaved)} onClick={() => void regenerateReply(message)}
        title={generated && !scriptSaved ? '请先保存或放弃当前草稿' : '沿用原问题和引用资料重新回答；原版本保留在历史对话'} data-workspace-control="" variant="subtle"><RotateCcw size={13} />重新生成</Button>}
      {activeFocus === 'all' && !message.failed && <Menu withinPortal position="bottom-start" shadow="sm">
        <Menu.Target><ActionIcon type="button" className="sd-reply-more" aria-label="更多回复操作" title="更多回复操作" data-workspace-control=""><Ellipsis size={16} /></ActionIcon></Menu.Target>
        <Menu.Dropdown><Menu.Item leftSection={<RotateCcw size={13} aria-hidden="true" />} disabled={busy || Boolean(classificationPending[message.id]) || closing || !selectedModel} onClick={() => reclassifyReply(message)}>重新识别选项</Menu.Item></Menu.Dropdown>
      </Menu>}
    </div>
  }

  function cancelClassification() {
    const request = classificationRequest.current
    if (!request) return
    classificationRequest.current = null
    request.controller.abort()
    for (const source of request.batch) classificationAttempts.current.delete(classificationKey(source))
    setClassificationPending({})
  }

  function replyRecognition(message: Message) {
    if (activeFocus !== 'all' || busy) return null
    const state = replyRecognitionState(messages, message.id, classificationPending, classificationErrors, true)
    if (!state) return null
    return <div className="sd-reply-classification-status" role="status">
      {state === 'processing' ? <><LoaderCircle size={12} className="script-director-spinner" aria-hidden="true" />正在整理可操作项…</>
        : <>操作项整理失败，正文仍可阅读和继续讨论。<Button type="button" disabled={closing || !selectedModel} onClick={() => reclassifyReply(message)} data-workspace-control="" variant="subtle">重试识别</Button></>}
    </div>
  }

  async function handleAssetConfirm() {
    if (activeFocus === 'all' || busy || !selectedModel || skillControl.loading || skillControl.error) return
    const meta = assetTaskMeta[activeFocus]
    setAssetTaskStatus('generating')
    setWorking('prompt')
    setError(null)
    try {
      const result = await api<{ prompt_zh: string; prompt_en: string; notes: string }>(`/projects/${detail.id}/script/director/asset-prompt`, json('POST', {
        model_id: modelId, ...reasoning.request, focus_artifact: activeFocus, generation_options: options, skill_selections: skillControl.selections,
        messages: messages.filter(message => !message.pending && !message.failed).slice(-32).map(({ role, text }) => ({ role, text })),
      }))
      setAssetPrompt(result.prompt_zh)
      const task = await api<{ id: string; status: string }>(`/projects/${detail.id}/asset-tasks`, json('POST', {
        focus_artifact: activeFocus,
        prompt: result.prompt_zh,
      }))
      setAssetTaskId(task.id)
      setAssetTaskStatus('ready')
      appendMessage('assistant', `已整理${meta.label}生图提示词，当前编辑区使用中文版本。\n\n### 中文提示词\n${result.prompt_zh}\n\n### 英文提示词\n${result.prompt_en}${result.notes ? `\n\n### 需要核实\n${result.notes}` : ''}`)
      onNotice(`${meta.label}资料已确认，可选择图片模型生成`)
    } catch (issue) {
      setAssetTaskStatus('failed')
      setError(`保存${meta.label}任务失败：${readableError(issue)}`)
    } finally { setWorking(null) }
  }

  function retryAssetAnalysis() {
    if (activeFocus === 'all') return
    const starter = focusArtifactPrompts[activeFocus]
    setAssetPrompt('')
    setAssetTaskStatus('analyzing')
    if (starter) void sendChatMessage(starter)
  }

  function copyAssetPrompt() {
    if (!assetPrompt.trim()) return
    const write = navigator.clipboard?.writeText(assetPrompt)
    if (write) void write.then(() => onNotice('提示词已复制'))
  }

  async function generateAssetImage() {
    if (activeFocus === 'all' || !assetTaskId || !assetPrompt.trim() || !assetImageModelId || busy) return
    const model = imageModels.find((item) => item.id === assetImageModelId)
    if (!model) return
    setError(null)
    setAssetTaskStatus('generating')
    try {
      const settings = model.settings || {}
      const firstConfigured = (...keys: string[]) => {
        for (const key of keys) {
          const value = settings[key]
          if (typeof value === 'string' && value.trim()) return value
          if (Array.isArray(value)) {
            const first = value.find((item): item is string => typeof item === 'string' && item.trim().length > 0)
            if (first) return first
          }
        }
        return null
      }
      const response = await api<{ task: { id: string }; job: Job }>(`/asset-tasks/${assetTaskId}/generate`, json('POST', {
        model_id: model.id,
        prompt: assetPrompt.trim(),
        mode: 'text',
        reference_asset_ids: [],
        resolution: firstConfigured('default_resolution', 'resolution', 'resolutions'),
        clarity: firstConfigured('default_clarity', 'clarity', 'clarities'),
        quality: firstConfigured('default_quality', 'quality', 'qualities'),
        background: firstConfigured('default_background', 'background', 'backgrounds'),
        ratio: detail.ratio,
      }))
      setAssetJobId(response.job.id)
      setAssetTaskStatus('generating')
      await onRefresh()
      onNotice(`已提交${assetTaskMeta[activeFocus].noun}生成任务`)
    } catch (issue) {
      setAssetTaskStatus('failed')
      setError(`提交${assetTaskMeta[activeFocus].noun}失败：${readableError(issue)}`)
    }
  }

  async function saveAssetResult() {
    if (!assetResult || assetResult.saved) return
    try {
      await api<Asset>(`/assets/${assetResult.id}/save`, json('POST', {}))
      await onRefresh()
      onNotice('资产已保存，可在资产库中继续使用')
    } catch (issue) {
      setError(`保存资产失败：${readableError(issue)}`)
    }
  }

  function stopChatGeneration() {
    if (activeTask.current) {
      if (activeTask.current.stopping) return
      activeTask.current.stopping = true
      if (activeTask.current.acknowledged) void cancelDirectorTask(activeTask.current.id)
      return
    }
    streamAbortController.current?.abort()
  }

  async function refreshSavedSource() {
    const version = ++sourceReadVersion.current
    setSourceLoading(true)
    try {
      const source = await api<ScriptSourceDocument | null>(`/projects/${detail.id}/script/source`)
      if (mountedRef.current && version === sourceReadVersion.current) setScriptSource(source)
    } catch { onNotice('文稿修订已保存，文稿显示刷新失败，请稍后重新打开') }
    finally { if (mountedRef.current && version === sourceReadVersion.current) setSourceLoading(false) }
  }

  async function recheckGeneratedIdentity() {
    if (!generated || busy || scriptSaved) return
    setWorking('recheck'); setError(null)
    try {
      if (generated.tool_draft) {
        const draft = await syncEditedToolDraft()
        if (draft?.identity_review?.length) setError('仍有分场身份待核对：请从本集旧场中认领，或更正标题和正文后重新核对。')
        else if (draft?.workflow?.scene_issues?.length) setError(`仍有未修复的分场：${draft.workflow.scene_issues.map(issue => `第 ${issue.index + 1} 场`).join('、')}；请先逐项补全。`)
        else onNotice('分场身份已核对，可以确认保存')
        return
      }
      if (!generated.workflow) return
      const payload = {
        ...generated.workflow,
        ...(generated.source_version !== undefined ? { source_version: generated.source_version } : {}),
        episode_version: generated.episode_version,
        scene_issues: generated.scene_issues?.length ? generated.scene_issues : undefined,
        ...(generated.source_update ? { source_update: generated.source_update } : {}),
        artifacts: generated.artifacts.map(({ artifact_type, title, content }) => ({ artifact_type, title, content })),
        scenes: generated.scenes.map(({ episode_number: _episode, ...scene }) => scene),
      }
      const result = await api<{ identity_review?: SceneIdentityReview[]; episode_version?: string; scenes?: GeneratedScene[]; coverage?: { status: 'complete' | 'blocked' | 'review'; message: string } }>(`/projects/${detail.id}/script/director/draft/check`, json('POST', payload))
      const review = result.identity_review || []
      setGenerated(current => current ? { ...current, identity_review: review,
        ...(result.episode_version ? { episode_version: result.episode_version } : {}),
        ...(result.scenes ? { scenes: result.scenes.map((scene, index) => ({ ...current.scenes[index], ...scene, episode_number: current.workflow?.episode_number })) } : {}) } : current)
      setPreviewOpen(true)
      if (review.length) setError('仍有分场身份待核对：请从本集旧场中认领，或更正标题和正文后重新核对。')
      else if (result.coverage?.status === 'blocked') setError(`分场仍不完整：${result.coverage.message} 请补全后重新核对。`)
      else onNotice('分场身份已核对，可以确认保存')
    } catch (issue) {
      const review = (issue as ApiError).identity_review
      if (Array.isArray(review)) setGenerated(current => current ? { ...current, identity_review: review as SceneIdentityReview[] } : current)
      setPreviewOpen(true)
      setError(`核对分场身份失败：${readableError(issue)}`)
    } finally { setWorking(null) }
  }

  async function supplementGenerated() {
    if (!generated?.tool_draft?.column_draft || busy || working) return
    setWorking('save'); setError(null)
    try {
      // Persist edits first so the targeted request binds the biography the
      // author is looking at, not the previous server copy.
      const draft = await syncEditedToolDraft()
      if (!draft) return
      const result = await api<{ tool_draft?: ScriptToolDraft; reply?: string }>(`/projects/${detail.id}/script/director/chat`, json('POST', {
        model_id: modelId, mode, focus_artifact: 'all', use_tools: false,
        generation_options: options, ...reasoning.request,
        supplement_draft: { draft_id: draft.id, version: draft.version },
        messages: [{ role: 'user', text: '只补齐当前候选缺少或依赖已过期的栏目，保留并绑定我已修改的候选正文，完成后给我预览。' }],
      }))
      if (result.tool_draft) receiveToolDraft(result.tool_draft)
      await onRefresh()
      onNotice(result.reply || '缺失栏目已补齐，仍需你确认后才会写入项目')
    } catch (issue) {
      setError(`补齐栏目失败：${readableError(issue)}`)
      await refreshToolState(true).catch(() => undefined)
    } finally { setWorking(null) }
  }

  async function resolveGeneratedIssues() {
    if (!generated?.tool_draft?.column_draft?.issues?.length || busy || working) return
    setWorking('save'); setError(null)
    try {
      const draft = await syncEditedToolDraft()
      if (!draft) return
      const issues = draft.column_draft?.issues || []
      if (!issues.length) return
      const resolved = await api<ScriptToolDraft>(`/projects/${detail.id}/script/director/tool-drafts/${draft.id}/issues/resolve`,
        json('POST', { version: draft.version, indexes: issues.map((_, index) => index) }))
      receiveToolDraft(resolved)
      await onRefresh()
      onNotice('已明确排除额外/重复项，历史证据仍保留')
    } catch (issue) {
      setError(`处理校验问题失败：${readableError(issue)}`)
      await refreshToolState(true).catch(() => undefined)
    } finally { setWorking(null) }
  }

  async function saveGenerated(confirmed?: boolean) {
    const coverage = confirmed ? { scene_coverage_confirmed: true } : {}
    const brief = messages.find((message) => message.role === 'user')?.text.trim() || idea.trim()
    if (!generated) return
    if (!generated.workflow && !generated.tool_draft && !brief) { setError('请先补充故事想法，再保存完整剧本。'); return }
    setWorking('save')
    setError(null)
    try {
      if (generated.tool_draft) {
        const draft = (await syncEditedToolDraft())!
        const saved = await api<ScriptToolDraft>(`/projects/${detail.id}/script/director/tool-drafts/${draft.id}/commit`, json('POST', { version: draft.version, approved: true, ...coverage }))
        receiveToolDraft(saved)
        if (saved.source_update) await refreshSavedSource()
        if (saved.workflow?.stage === 'episode') setHandoffEpisode(saved.workflow.episode_number)
        appendMessage('assistant', saved.kind === 'resource' ? '视觉设定或分镜修改已保存。可以在视觉设定列表或分镜中查看。' : '文档已保存，未涉及的资料继续保留。')
        await onRefresh().catch(() => onNotice('文档已保存，项目刷新失败，请稍后重试'))
        await refreshToolState().catch(() => { setCreation(null) })
        onNotice(saved.kind === 'resource' ? '视觉设定或分镜已保存' : '文档已保存')
        return
      }
      if (generated.workflow) {
        const saved = await api<ProjectDetail['script']>(`/projects/${detail.id}/script/director/draft`, json('PUT', {
          ...generated.workflow,
          ...(generated.source_version !== undefined ? { source_version: generated.source_version } : {}),
          episode_version: generated.episode_version,
          scene_issues: generated.scene_issues?.length ? generated.scene_issues : undefined,
          ...coverage,
          ...(generated.source_update ? { source_update: generated.source_update } : {}),
          ...(taskPersistence.current && generated.source_message_id ? { task_id: generated.source_message_id } : {}),
          ...(!detail.brief.trim() && brief ? { brief } : {}),
          generation_options: options,
          artifacts: generated.artifacts.map(({ artifact_type, title, content }) => ({ artifact_type, title, content })),
          scenes: generated.scenes.map(({ episode_number: _episode, ...scene }) => scene),
        }))
        if (generated.source_update) await refreshSavedSource()
        const completed = generated.workflow.stage
        setPreviewOpen(false)
        setScriptSaved(true)
        if (generated.artifacts.length) setLastSavedArtifactKey(artifactKey(generated.artifacts[0]))
        if (generated.source_message_id) setMessages(current => current.map(message => message.id === generated.source_message_id && message.execution ? { ...message,
          execution: { ...message.execution, outcome: { ...message.execution.outcome, kind: 'saved', summary: '当前阶段草稿已写入项目，可以查看保存结果。' } } } : message))
        const next = workflowProgress(saved)
        setWorkflowStage(next.next_stage || 'episode')
        setWorkflowContract({})
        if (next.next_episode) setEpisodeNumber(next.next_episode)
        if (completed === 'episode') {
          setHandoffEpisode(generated.workflow.episode_number)
        }
        const suggestion = next.next_stage ? `按已保存成果，建议接下来${next.next_stage === 'episode' ? `写第 ${next.next_episode} 集正文` : `补充${workflowLabels[next.next_stage]}`}。` : '已设定集数的正文已保存，可以核对连续性或制作分镜。'
        appendMessage('assistant', `${completed === 'episode' ? `第 ${generated.workflow.episode_number} 集` : workflowLabels[completed]}已保存。${suggestion}${completed === 'outline' && next.completed.characters ? '已有全剧人物设定会继续复用；如主线变化影响人物，只需针对相关部分更新。' : ''}`)
        await onRefresh().catch(() => onNotice('草稿已保存，项目刷新失败，请稍后重试'))
        await refreshToolState().catch(() => { setCreation(null) })
        onNotice('当前阶段已保存')
        return
      }
      const linkedSceneIds = new Set(detail.shots.map((shot) => shot.source_scene_id).filter((id): id is string => !!id))
      const linkedScenes = detail.script.scenes.filter((scene) => linkedSceneIds.has(scene.id) || (scene.episode_number || 0) > 0).map((scene) => ({
        id: scene.id,
        episode_number: scene.episode_number,
        heading: scene.heading,
        location: scene.location,
        time_of_day: scene.time_of_day,
        characters: scene.characters,
        action: scene.action,
        dialogue: scene.dialogue,
        narration: scene.narration,
        duration: scene.duration,
      }))
      const artifactMap = new Map<string, GeneratedArtifact>()
      detail.script.artifacts?.forEach(artifact => artifactMap.set(artifactKey(artifact), artifact))
      generated.artifacts.forEach(artifact => artifactMap.set(artifactKey(artifact), artifact))
      if (!artifactMap.has('outline:0') && generated.outline.trim()) artifactMap.set('outline:0', { artifact_type: 'outline', title: '故事大纲', content: generated.outline })
      if (!artifactMap.has('characters:0') && generated.characters.trim()) artifactMap.set('characters:0', { artifact_type: 'characters', title: '人物小传', content: generated.characters })
      if (!artifactMap.has('structure:0') && generatedStructure.trim()) artifactMap.set('structure:0', { artifact_type: 'structure', title: '全剧分段', content: generatedStructure })
      const artifactPayload = [...artifactMap.values()]
        .map((artifact, position) => ({ ...artifact, position, status: 'ready' as const }))
      await api<ProjectDetail['script']>(`/projects/${detail.id}/script/commit`, json('PUT', {
        brief,
        outline: generated.outline,
        characters: generated.characters,
        generation_options: options,
        scenes: [...linkedScenes, ...generated.scenes],
        artifacts: artifactPayload,
      }))
      setPreviewOpen(false)
      setScriptSaved(true)
      if (generated.artifacts.length) setLastSavedArtifactKey(artifactKey(generated.artifacts[0]))
      if (generated.source_message_id) setMessages(current => current.map(message => message.id === generated.source_message_id && message.execution ? { ...message,
        execution: { ...message.execution, outcome: { ...message.execution.outcome, kind: 'saved', summary: '创作文本已写入项目，可以查看保存结果。' } } } : message))
      setMessages((current) => [...current, {
        id: crypto.randomUUID(),
        role: 'assistant' as const,
        text: `创作文本已保存到项目：${artifactPayload.length} 份剧本文档、${generated.scenes.length} 个场次。你可以继续补充内容，或将场次加入故事板。`,
        classification_version: replyClassificationVersion, classification: { type: 'other' } as ReplyClassification,
      }].slice(-80))
      try {
        await onRefresh()
        onNotice('剧本已写入项目')
      } catch {
        onNotice('剧本已写入项目，项目刷新失败，请稍后重试')
      }
    } catch (issue) {
      const review = (issue as ApiError).identity_review
      if (Array.isArray(review)) {
        setGenerated(current => current ? { ...current, identity_review: review as SceneIdentityReview[] } : current)
        setPreviewOpen(true)
      }
      setError(`保存失败：${readableError(issue)}`)
    } finally {
      setWorking(null)
    }
  }

  function handleInputKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (shouldSendDirectorMessage({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing, keyCode: event.nativeEvent.keyCode })) {
      event.preventDefault()
      void sendChatMessage()
    }
  }

  function startWindowGesture(event: React.PointerEvent<HTMLElement>, resize = false) {
    if (presentation !== 'floating' || windowDocked || event.button !== 0 || (!resize && (event.target as Element).closest('button, input'))) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    gestureRef.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, rect: windowRect, resize }
  }
  function moveWindowGesture(event: React.PointerEvent<HTMLElement>) {
    const gesture = gestureRef.current
    if (!gesture || gesture.pointer !== event.pointerId) return
    const dx = event.clientX - gesture.x, dy = event.clientY - gesture.y
    const rect = gesture.resize ? { ...gesture.rect, width: gesture.rect.width + dx, height: gesture.rect.height + dy }
      : { ...gesture.rect, x: gesture.rect.x + dx, y: gesture.rect.y + dy }
    const nextRect = clampDirectorWindow(rect, windowViewport, minimizedHeight)
    if (minimizedDocked) setMinimizedDockPosition({ x: nextRect.x, y: nextRect.y })
    else setWindowLayout(current => ({ ...current, rect: nextRect }))
  }
  function latestMessages() {
    followMessagesRef.current = true
    setShowLatest(false)
    messagesViewportRef.current?.scrollTo({ top: messagesViewportRef.current.scrollHeight, behavior: 'smooth' })
  }

  async function closeDirector() {
    if (closing) return
    if (busy) {
      setMinimized(true)
      onNotice('任务仍在运行，对话已收起，可展开查看或停止生成')
      return
    }
    setClosing(true)
    // Flush the active conversation before unmounting; the normal debounce
    // would otherwise drop a just-completed reply when the user closes it.
    ++conversationSaveSerial.current
    if (remoteConversationSaveTimer.current !== null) window.clearTimeout(remoteConversationSaveTimer.current)
    if (!remoteConversationCacheReleased.current) saveDirectorConversationFallback(detail.id, messages, history)
    if (conversationSyncReady.current) {
      const snapshots = [...history.slice(0, 20), { id: conversationId || crypto.randomUUID(), label: messages.find(message => message.role === 'user')?.text || '当前对话', messages }]
      try {
        for (const conversation of snapshots) await api(`/projects/${detail.id}/script/conversations`, json('PUT', {
          id: conversation.id, label: conversation.label,
          messages: conversation.messages.filter(message => !message.pending).slice(-80).map(conversationMessage),
        }))
      } catch {
        const cached = saveDirectorConversationFallback(detail.id, messages, history)
        onNotice(cached ? '对话已缓存在本机，服务端保存失败，请稍后重试' : '服务端保存失败，且本机存储无法保存这份对话；请保持页面打开并恢复浏览器存储')
      }
    }
    setClosing(false)
    onClose()
  }

  const sourceTaskMessage = (activeFocus === 'all' && scriptSource && <div className={workspace === 'source' ? 'source-workspace-analysis' : 'script-director-message assistant'} data-source-analysis={scriptSource.analysis?.id}>
        <ScriptSourceAnalysisStatus source={scriptSource} extractionOnly showPhasePrefix={workspace !== 'source'} starting={sourceAnalysisActing} unavailable={!selectedModel || sourceUploading || busy} pollError={Boolean(sourcePollError)}
        onStart={() => void actOnSourceAnalysis('start')} onPause={() => void actOnSourceAnalysis('pause')}
        onRetry={() => void actOnSourceAnalysis('retry')} />
        {sourceRecoveryAnalysisId && sourceRecoveryAnalysisId === scriptSource.analysis?.id &&
          <ScriptSourceRequestRecovery source={scriptSource} selectedModelId={scriptSource.analysis.model_id} opened
            preparedOnly onClose={() => setSourceRecoveryAnalysisId(null)}
            onRecovered={analysis => setScriptSource(current => current?.analysis?.id === sourceRecoveryAnalysisId ? { ...current, analysis } : current)}
            onRefreshed={analysis => setScriptSource(current => current?.analysis?.id === sourceRecoveryAnalysisId ? { ...current, analysis } : current)}
            onStateChange={state => { if (state.state === 'stopped') setError(state.message) }} />}
        {scriptSource.analysis && <SourceRuntimeActivity analysis={scriptSource.analysis} />}
      </div>)
  const renderConversationMessage = (message: Message) => {
        const historicalFailure = isSupersededDirectorFailure(message, detail.script)
        const failure = historicalFailure ? null : directorMessageFailure(message)
        const parsedChoices = failure ? null : replyChoices(message)
        const semanticChoices = contextualReplyTypes.includes(message.classification?.type || '') && !parseMessageChoices(message.text)
        const dismissed = Boolean(choiceDismissed[message.id])
        const storedAnswer = choiceAnswers[message.id]
        const answer = storedAnswer?.status === 'skipped' ? undefined : storedAnswer?.status === 'answered'
          ? parsedChoices ? choiceAnswerText(parsedChoices, storedAnswer) : storedAnswer.text
          : undefined
        if (parsedChoices) return <div className="script-director-message assistant" data-message-id={message.id} key={message.id}>
          {renderActivity(message, historicalFailure)}
          <div className="sd-choice-explanation">
            {semanticChoices ? <DirectorMessageText text={replyDisplayText(message)} /> : <>
            {parsedChoices.intro && <DirectorMessageText text={parsedChoices.intro} />}
            {parsedChoices.confirmation && <DirectorMessageText text={parsedChoices.question} />}
            {(parsedChoices.questions || [parsedChoices]).map((item, index) => <div key={index}>
            {parsedChoices.questions && <DirectorMessageText text={item.question} />}
            {!item.confirmation && item.options.filter(option => option.kind !== 'custom').map(option => <div className="sd-choice-direction" key={option.label}>
              {!option.text.replace(/[*#`]/g, '').startsWith(option.title.split(/[｜|]/)[0].trim()) && <strong>{option.title}</strong>}
              <DirectorMessageText text={option.text} />
            </div>)}</div>)}
            {parsedChoices.trailing && <DirectorMessageText text={parsedChoices.trailing} />}
            </>}
          </div>
          {activeChoice?.messageId === message.id ? <span className="sd-question-status">请在下方回答</span>
            : <WorkspaceDisclosure className="sd-answered-question" label={<>{storedAnswer?.status === 'skipped' ? '已跳过' : answer || message.classification && 'status' in message.classification && message.classification.status === 'answered' ? '已回答' : dismissed ? '已结束' : '历史问题'}</>}><p>{parsedChoices.question}</p>{answer && <p>{answer}</p>}</WorkspaceDisclosure>}
          <DirectorMessageTiming {...message} />
          {replyRecognition(message)}
          {!historicalFailure && replyActions(message)}
        </div>
        return <div className={`script-director-message ${message.role}`} data-message-id={message.id} key={message.id}>
          <DirectorReferences documents={readReferences(message.reference_documents)} onOpen={setReaderReference} />
          {message.role === 'assistant' && renderActivity(message, historicalFailure)}
          {(!failure || failure.body) && (!message.pending || message.has_reply_text || !message.execution && !message.activity?.length) && <div className={`script-director-bubble${message.pending && !message.has_reply_text ? ' is-pending' : ''}`}>
            {message.pending && !message.has_reply_text ? <><LoaderCircle size={13} className="script-director-spinner" /><span>{message.text}</span></> : message.role === 'assistant' ? <DirectorMessageText text={historicalFailure ? '该阶段后来已保存，原失败记录已归档。' : failure?.body || replyDisplayText(message)} /> : message.text}
          </div>}
          {failure && <DirectorMessageFailure detail={failure.detail} processing_duration_ms={message.processing_duration_ms} />}
          {message.review && !message.pending && <DirectorReviewReport review={message.review} />}
          {message.role === 'assistant' && !failure && <DirectorMessageTiming {...message} />}
          {activeFocus === 'all' && stageContext.stage === 'episode' && stageContext.mode !== 'review' && canAdoptReply(message) && <div className="sd-message-adopt">
            {adoptingMessageId === message.id ? <>
              <label>采用为第 <NumberInput  min={1} max={200} value={episodeNumber} aria-label="采用为第几集" onChange={value => setEpisodeNumber(Math.max(1, Math.min(200, Number(value) || 1)))} clampBehavior="none" /> 集</label>
              <Button type="button" disabled={busy || sourceChatBlocked} onClick={() => void adoptMessage(message)} data-workspace-control="" variant="subtle">整理为分集草稿</Button>
              <Button type="button" onClick={() => setAdoptingMessageId(null)} data-workspace-control="" variant="subtle">取消</Button>
            </> : <Button type="button" disabled={busy || Boolean(generated && !scriptSaved)} onClick={() => { if (message.classification?.type === 'episode_script' && message.classification.episode_number) setEpisodeNumber(message.classification.episode_number); setAdoptingMessageId(message.id) }} data-workspace-control="" variant="subtle">采用为分集剧本</Button>}
          </div>}
          {replyRecognition(message)}
          {!historicalFailure && replyActions(message)}
        </div>
  }

  useEffect(() => {
    setBriefAtelierSnapshot(null)
    if (workspace === 'settings') openSettings()
    else setSettingsOpen(false)
  }, [workspace])
  useEffect(() => {
    registerNavigationGuard?.(async () => {
      if (briefAtelierSnapshot) return false
      if (settingsSavingRef.current || sourceUploading) { onNotice('请等待当前保存完成'); return false }
      if (workspace === 'settings' && settingsSnapshot.current !== JSON.stringify([settingsDraft, settingsName, settingsBrief, settingsRatio])) {
        return await confirmNavigation({title:'离开创作设定？', message:'当前设定尚未保存，离开将放弃本次修改。', confirmLabel:'放弃修改并离开', cancelLabel:'继续编辑'})
      }
      return true
    })
    return () => registerNavigationGuard?.(null)
  }, [registerNavigationGuard, workspace, settingsDraft, settingsName, settingsBrief, settingsRatio, settingsSaving, sourceUploading, briefAtelierSnapshot, onNotice, confirmNavigation])
  function renderSettingsContent(isBrief: boolean) {
    const structurePicker = <DirectorStructurePicker
        value={settingsDraft.story_structure || ''}
        episodeCount={settingsDraft.episode_count}
        open={(!isBrief || !briefAtelierSnapshot) && structurePickerOpen}
        onToggle={() => { setAutoFieldOpen(null); setStructurePickerOpen((value) => !value) }}
        onChange={(value) => updateSettingsDraft('story_structure', value)}
        onEpisodeCountChange={(value) => updateSettingsDraft('episode_count', value)}
    />
    return <>
    {isBrief && <aside className="creative-brief-art" style={{backgroundImage: `linear-gradient(180deg, #10141808, #101418c9), url("${detail.assets.find(asset => asset.kind === 'image')?.url || primaryThemeArtwork}")`}}>
      <Button type="button" className="creative-brief-open-atelier" variant="default" size="xs" leftSection={<Sparkles size={14} />}
        onClick={openBriefAtelier} disabled={settingsSaving}>打开剧本设定器</Button>
      <div className="creative-brief-art-copy">
        <span>{settingsDraft.genre || '故事创作'}</span>
        <h1>{settingsName || '未命名项目'}</h1>
        {settingsBrief && <p>{settingsBrief}</p>}
        <small>{settingsRatio} · {settingsDraft.visual_style || '画风待设定'}</small>
      </div>
    </aside>}

        {!isBrief && <aside className="script-director-settings-presets">
          <nav className="script-director-settings-path" aria-label="设定构建路径">
            {atelierSections.map(({ id, title, detail }, index) => <UnstyledButton
              key={id} type="button" className="script-director-settings-path-item" aria-current={settingsSection === id ? 'location' : undefined}
              onClick={() => {
                setSettingsSection(id)
                document.getElementById(`script-settings-${id}`)?.scrollIntoView({ block: 'start' })
              }} data-workspace-control=""
            ><b>0{index + 1}</b><span><strong>{title}</strong><small>{detail}</small></span></UnstyledButton>)}
          </nav>
          {showSettingPresets && <div className="script-director-settings-inspiration">
            <div className="script-director-settings-inspiration-label">灵感样本</div>
            <div className="atelier-preset-list">
              {directorSettingPresets.map((preset, index) => <UnstyledButton
                type="button" key={preset.label}
                aria-pressed={settingsDraft.genre === preset.values.genre && settingsPresetArtwork === preset.artwork}
                onClick={() => {
                  setAutoFieldOpen(null)
                  setStructurePickerOpen(false)
                  setFusionRailOpen(false)
                  setSettingsPresetArtwork(preset.artwork)
                  setSettingsDraft(current => ({ ...current, ...preset.values,
                    ...(preset.values.visual_style ? { visual_style_details: undefined } : {}) }))
                }}
              ><span className="atelier-preset-copy"><b>0{index + 1}</b><span>{preset.label}</span><em>精选</em></span></UnstyledButton>)}
            </div>
          </div>}
          <Button type="button" className="script-director-settings-custom" onClick={() => { setAutoFieldOpen(null); setStructurePickerOpen(false); setSettingsPresetArtwork(undefined); setFusionRailOpen(false); setSettingsDraft(emptyOptions) }} data-workspace-control="" variant="subtle"><PenLine size={13} />新建一套设定</Button>
        </aside>}
        <div className="script-director-settings-main">
          <div className="script-director-settings-scroll" onMouseDown={(event) => {
            const target = event.target as HTMLElement
            if (!target.closest('.script-director-structure-picker') && !target.closest('.script-director-structure-popover')) setStructurePickerOpen(false)
            if (!target.closest('.script-director-auto-field') && !target.closest('.script-director-auto-popover')) setAutoFieldOpen(null)
          }}>
            {isBrief ? <section className="creative-brief-fields">
              <h2>故事从一个念头开始。</h2>
              <TextInput label="项目名称" value={settingsName} onChange={event => setSettingsName(event.currentTarget.value)} maxLength={120} />
              <Textarea label="故事起点" value={settingsBrief} onChange={event => setSettingsBrief(event.currentTarget.value)} minRows={4} autosize maxRows={8} />
              <div className="creative-brief-pair"><Select label="主题材" value={settingsDraft.genre || null} searchable allowDeselect={false}
                data={[...new Set([...directorThemeChoices, settingsDraft.genre || ''].filter(Boolean))]} onChange={value => value && selectTheme(value)} />
                <Select label="融合题材" value={settingsDraft.genre_fusion || null} clearable searchable data={[...new Set([...directorThemeChoices, settingsDraft.genre_fusion || ''].filter(Boolean))].filter(value => value !== settingsDraft.genre)} onChange={value => selectFusionTheme(value || '')} /></div>
              <div className="creative-brief-pair">
                <NumberInput label="目标集数" min={1} max={200} value={settingsDraft.episode_count || ''} placeholder="自动"
                  onChange={value => updateSettingsDraft('episode_count', value ? Number(value) : undefined)} />
                <NumberInput label="单集时长" suffix=" 秒" min={5} max={600} value={settingsDraft.episode_duration || ''} placeholder="自动"
                  onChange={value => updateSettingsDraft('episode_duration', value ? Number(value) : undefined)} />
              </div>
              <TextInput label="视觉画风" value={settingsDraft.visual_style || ''} onChange={event => updateSettingsDraft('visual_style', event.currentTarget.value)} />
              <Select label="画幅" value={settingsRatio} allowDeselect={false}
                data={[{ value: '16:9', label: '16:9 横屏' }, { value: '9:16', label: '9:16 竖屏' }]}
                onChange={value => { if (value === '16:9' || value === '9:16') setSettingsRatio(value) }} />
            </section> : <>
            <div className="script-director-settings-hero"><div><span>STORY DNA / 01</span><h1>先确定故事的基调。</h1><p>题材、人物和节奏会共同决定剧本的方向。你可以从一套成熟方案开始，再逐项改写。</p></div><div className="script-director-settings-hero-mark"><strong>01</strong><small>草稿</small></div></div>
            <section id="script-settings-theme" className="script-director-settings-theme" aria-labelledby="script-settings-theme-heading">
              <header className="atelier-section-heading">
                <span aria-hidden="true">01</span>
                <div><h2 id="script-settings-theme-heading">叙事基因</h2><p>先决定故事落在哪一种情绪里。</p></div>
              </header>
              <div className="atelier-theme-layout">
                <div className="atelier-topic-list" role="group" aria-label="主题材">
                  {[
                    ...(settingsDraft.genre && !atelierThemes.includes(settingsDraft.genre) ? [settingsDraft.genre] : []),
                    ...atelierThemes,
                  ].map(theme => <UnstyledButton key={theme} type="button" className="atelier-topic" aria-pressed={theme === settingsDraft.genre}
                    onClick={() => selectTheme(theme)} data-workspace-control="">
                    <span>{theme}</span>{directorThemeDescriptions[theme] && <small>{directorThemeDescriptions[theme]}</small>}
                  </UnstyledButton>)}
                </div>
                <div className="atelier-theme-stage">
                  <img src={primaryThemeArtwork} alt="" onError={event => {
                    if (!event.currentTarget.src.endsWith(neutralThemeArtwork)) event.currentTarget.src = neutralThemeArtwork
                  }} />
                  <div className="atelier-theme-copy">
                    <span>当前主题材</span>
                    <strong>{settingsDraft.genre || '自定义题材'}</strong>
                    {directorThemeDescriptions[settingsDraft.genre || ''] && <p>{directorThemeDescriptions[settingsDraft.genre || '']}</p>}
                    {themeVisuals.status === 'error' && <Button type="button" variant="subtle" size="compact-xs" onClick={themeVisuals.retry}>重试封面匹配</Button>}
                  </div>
                  <Popover opened={fusionRailOpen} onChange={setFusionRailOpen} onDismiss={() => setFusionRailOpen(false)} position="top-end" zIndex={420} width={260} withArrow>
                    <Popover.Target>
                      <Button type="button" variant="default" className="atelier-fusion" aria-expanded={fusionRailOpen}
                        aria-label="融合题材" leftSection={<Plus size={16} />} onClick={() => setFusionRailOpen(open => !open)} data-workspace-control="">
                        融合题材{settingsDraft.genre_fusion && <small>{settingsDraft.genre_fusion}</small>}
                      </Button>
                    </Popover.Target>
                    <Popover.Dropdown>
                      <Select label="选择融合题材" searchable clearable value={settingsDraft.genre_fusion || null}
                        data={[...new Set([...atelierThemes, settingsDraft.genre_fusion || ''])].filter(theme => theme && theme !== settingsDraft.genre)}
                        onChange={value => selectFusionTheme(value || '')} comboboxProps={{ withinPortal: false }} />
                      {settingsDraft.genre_fusion && <Button type="button" variant="subtle" size="compact-sm" onClick={() => selectFusionTheme('')}>移除融合题材</Button>}
                    </Popover.Dropdown>
                  </Popover>
                </div>
              </div>
            </section>
            </>}
            <section id={isBrief ? "brief-settings-fields" : "script-settings-fields"} className="script-director-settings-fields" aria-labelledby={isBrief ? "brief-settings-fields-heading" : "script-settings-fields-heading"}>
              {isBrief ? <header className="script-director-settings-section-heading">
                <div><strong id="brief-settings-fields-heading">创作要素</strong></div>
              </header> : <header className="atelier-section-heading">
                <span aria-hidden="true">02</span>
                <div><h2 id="script-settings-fields-heading">创作要素</h2><p>没有指定的内容，会在写作时交给模型判断。</p></div>
              </header>}
              <div className="script-director-settings-grid">
                {directorAutoFieldMeta.filter(field => !isBrief || field.key !== 'visual_style').map((field) => <DirectorAutoField
                  key={field.key}
                  label={field.label}
                  value={settingsDraft[field.key] || ''}
                  placeholder={field.placeholder}
                  options={directorAutoFieldOptions[field.key]}
                  icon={field.icon}
                  open={(!isBrief || !briefAtelierSnapshot) && autoFieldOpen === field.label}
                  onToggle={() => {
                    setStructurePickerOpen(false)
                    setAutoFieldOpen((current) => current === field.label ? null : field.label)
                  }}
                  onChange={(value) => updateSettingsDraft(field.key, value)}
                />)}
                {isBrief && structurePicker}
              </div>
            </section>
            {!isBrief && <section id="script-settings-structure" className="atelier-structure script-director-settings-grid">
              <header className="atelier-section-heading">
                <span aria-hidden="true">03</span><div><h2>结构节奏</h2><p>设定集数与叙事推进。</p></div>
              </header>
              {structurePicker}
            </section>}
          </div>
          {!isBrief && <footer className="script-director-settings-modal-foot">
            <Switch className="script-director-presets-toggle" label="展示爆款预设" checked={showSettingPresets}
              onChange={event => setShowSettingPresets(event.currentTarget.checked)} />
            <div>
              <Button type="button" className="script-director-settings-cancel" onClick={() => closeAtelier()} variant="subtle" data-workspace-control="">取消</Button>
              <Button type="button" className="script-director-settings-confirm" onClick={() => briefAtelierSnapshot ? closeAtelier(true) : applySettings()}
                loading={settingsSaving} variant="subtle" data-workspace-control="">确认设定</Button>
            </div>
          </footer>}
        </div>
        {!isBrief && <aside className="script-director-settings-summary">
          <div className="script-director-settings-summary-poster" style={{ backgroundImage: `linear-gradient(0deg, var(--fc-surface), transparent 85%), url("${primaryThemeArtwork}")` }}>
            <div><span>主题材</span><strong>{settingsDraft.genre || '自定义题材'}</strong><small>{settingsDraft.genre_fusion || '未指定融合题材'} / {settingsDraft.visual_style || '画风自动判断'}</small></div>
          </div>
          <div className="script-director-settings-summary-list">
            {[
              ['受众', settingsDraft.audience || '自动判断'],
              ['角色', settingsDraft.character_notes || '自动判断'],
              ['时代', settingsDraft.era || '自动判断'],
              ['看点', settingsDraft.core_hook || '自动判断'],
              ['结构', settingsDraft.story_structure || ('自动判断 · ' + (settingsDraft.episode_count || 20) + ' 集')],
            ].map(([label, value]) => <div key={label}><span>{label}</span><strong>{value}</strong></div>)}
          </div>
          <p>未指定的内容会保留为自动判断，不会提前写入剧本。</p>
        </aside>}

  </>
  }
  return <aside
    hidden={hidden}
    className={`script-director-panel sd-chat presentation-${presentation} workspace-${workspace}${previewOpen && generated ? ' is-reviewing' : ''}${windowDocked ? ' is-docked' : ''}${minimized ? ' is-minimized' : ''}${compactComposer ? ' is-compact' : ''}`}
    style={{ '--chat-x': `${windowRect.x}px`, '--chat-y': `${windowRect.y}px`, '--chat-width': `${windowRect.width}px`, '--chat-height': `${windowRect.height}px`, '--chat-nav-bottom': `${windowViewport.top ?? 0}px`, '--chat-dock-width': `${dockWidth}px` } as CSSProperties}
    data-canvas-overlay
    onKeyDown={event => {
      if (event.key !== 'Escape') return
      if (settingsOpen) {
        if (fusionRailOpen) setFusionRailOpen(false)
        else if (autoFieldOpen) setAutoFieldOpen(null)
        else if (structurePickerOpen) setStructurePickerOpen(false)
        else if (briefAtelierSnapshot || workspace !== 'settings') closeAtelier()
        else return
      }
      else if (composerMenuOpen) setComposerMenuOpen(false)
      else if (historyOpen) setHistoryOpen(false)
      else if (workflowOpen) setWorkflowOpen(false)
      else if (artifactsOpen) setArtifactsOpen(false)
      else if (readerKey || readerReference) { setReaderKey(null); setReaderReference(null) }
      else return
      event.preventDefault(); event.stopPropagation()
    }}
    aria-label="剧本导演"
    ref={directorPanelRef}
  >
    {presentation === 'floating' && windowDocked && dockResizable && <div className="sd-dock-resize" role="separator" tabIndex={0}
      aria-label="调整对话侧栏宽度" aria-orientation="vertical" aria-valuemin={dockWidthMinimum} aria-valuemax={dockWidthLimit}
      aria-valuenow={dockWidth} title="拖动调整对话侧栏宽度"
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary) return
        event.currentTarget.focus()
        event.currentTarget.setPointerCapture(event.pointerId)
        dockDragRef.current = { pointer: event.pointerId, x: event.clientX, width: dockWidth }
      }}
      onPointerMove={event => {
        const drag = dockDragRef.current
        if (drag?.pointer !== event.pointerId) return
        const width = Math.min(dockWidthLimit, Math.max(dockWidthMinimum, drag.width + drag.x - event.clientX))
        setWindowLayout(current => ({ ...current, dockWidth: width }))
      }}
      onLostPointerCapture={() => { dockDragRef.current = null }}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const width = Math.min(dockWidthLimit, Math.max(dockWidthMinimum, dockWidth + (event.key === 'ArrowLeft' ? 10 : -10)))
        setWindowLayout(current => ({ ...current, dockWidth: width }))
      }} />}
    <header className="script-director-header" onPointerDown={event => startWindowGesture(event)} onPointerMove={moveWindowGesture} onLostPointerCapture={() => { gestureRef.current = null }}>
      <div className="script-director-title">
        <strong>剧本对话</strong>
        <div className="sd-title-meta"><small>{detail.name || '未命名项目'}</small>
        </div>
      </div>
      <div className="script-director-header-actions">
        <ActionIcon type="button" title="历史对话" aria-label="历史对话" className={historyOpen ? 'is-active' : 'is-muted'} onClick={() => setHistoryOpen((value) => !value)} data-workspace-control=""><History size={16} /></ActionIcon>
        <Menu withinPortal position="bottom-end" width={200} shadow="sm">
          <Menu.Target><ActionIcon type="button" aria-label="更多剧本工具" title="更多剧本工具" data-workspace-control=""><Ellipsis size={18} /></ActionIcon></Menu.Target>
          <Menu.Dropdown>
            <Menu.Item leftSection={<MessageCirclePlus size={15} />} onClick={startNewConversation} disabled={busy}>新建对话</Menu.Item>
            <Menu.Item leftSection={<Settings2 size={15} />} onClick={openSettings}>剧本设定</Menu.Item>
            <Menu.Item aria-label="项目文档" leftSection={<FileText size={15} />} onClick={() => { setArtifactsOpen(true); setWorkflowOpen(false); setReaderKey(null); setMinimized(false) }}>项目文档 · {artifactCards.length}</Menu.Item>
            <Menu.Divider />
            {presentation === 'floating' && <Menu.Item leftSection={<PanelRight size={15} />} onClick={() => setWindowLayout(current => ({ ...current, docked: !current.docked }))}>{windowLayout.docked ? '切换为浮窗' : '停靠到右侧'}</Menu.Item>}
          </Menu.Dropdown>
        </Menu>
        <Button type="button" title={minimized ? '展开对话' : '收起对话'} aria-label={minimized ? '展开对话' : '收起对话'} onClick={() => setMinimized(value => !value)} data-workspace-control="" variant="subtle">{minimized ? <Maximize2 size={16} /> : <Minus size={16} />}</Button>
        <Button type="button" title={busy ? '收起运行中的对话' : '关闭'} aria-label="关闭剧本导演" disabled={closing} onClick={() => void closeDirector()} data-workspace-control="" variant="subtle">{closing ? <LoaderCircle size={16} className="script-director-spinner" /> : <X size={18} />}</Button>
      </div>
    </header>
    {!minimized && <div className="sd-current-context" aria-label="当前创作状态">
      <span><FileText size={14} aria-hidden="true" /><strong>{currentStageLabel}</strong></span>
      <span className={`sd-current-status${generated && !scriptSaved ? ' is-pending' : ''}`} role="status">{busy && <LoaderCircle size={12} className="script-director-spinner" aria-hidden="true" />}{currentStatus}</span>
    </div>}
    {historyOpen && <div className="script-director-history" role="listbox" aria-label="历史对话">
      <strong>历史对话</strong>
      {history.length ? history.map((conversation) => <UnstyledButton type="button" key={conversation.id} disabled={busy} onClick={() => switchConversation(conversation)}>
        <History size={13} /><span>{conversation.label}</span>
      </UnstyledButton>) : <p>当前还没有历史对话</p>}
    </div>}

    <div className="sd-chat-main" hidden={minimized || Boolean(readerArtifact)}>
    <div
      className="script-director-messages"
      role="log"
      aria-label="导演对话消息"
      aria-live="polite"
      ref={messagesViewportRef}
      onScroll={updateMessageFollow}
    >
      {activeFocus !== 'all' && <AssetTaskCard
      detail={detail}
      generated={generated}
      focus={activeFocus}
      status={assetTaskStatus}
      prompt={assetPrompt}
      imageModels={imageModels}
      imageModelId={assetImageModelId}
      resultAsset={assetResult}
      onImageModelChange={selectAssetImageModel}
      onPromptChange={setAssetPrompt}
      onConfirm={() => void handleAssetConfirm()}
      onRetry={retryAssetAnalysis}
      onGenerate={() => void generateAssetImage()}
      onSave={() => void saveAssetResult()}
      onCopy={copyAssetPrompt}
      onOpenModels={onOpenModels}
    />}
      {messages.map((message, index) => <Fragment key={message.id}>
        {renderConversationMessage(message)}
        {workspace !== 'source' && (message.id === 'welcome' || index === 0 && !messages.some(item => item.id === 'welcome')) && sourceTaskMessage}
      </Fragment>)}
    {(!!artifactCards.length || hasSavedScript && detail.script.scenes.length > 0) && <section className="sd-deliverables" aria-label="创作成果">
      <header><span>创作成果</span><UnstyledButton type="button" onClick={() => { setArtifactsOpen(true); setWorkflowOpen(false); setReaderKey(null) }}>文档库 <span>{artifactCards.length}</span><ChevronRight size={13} /></UnstyledButton></header>
      {generated && !scriptSaved ? <div className="sd-current-deliverable">
        <div className="sd-deliverable-document">
          <span className="sd-document-icon"><FileText size={18} /></span><span><strong>{generated.artifacts.length === 1 ? generated.artifacts[0].title : `${currentDraftLabel}草稿`}</strong><small>{generated.tool_draft?.kind === 'resource' ? `${generated.resource_changes?.length || 0} 项修改` : `${generated.artifacts.length} 份文档`} · 确认后写入项目</small></span><span className="sd-document-status">待确认</span>
        </div>
        {generated.tool_draft?.summary && <p className="sd-deliverable-summary">{generated.tool_draft.summary}</p>}
        <div className="sd-deliverable-actions">
          <Button type="button" className="sd-document-primary" leftSection={<BookOpen size={14} />} disabled={busy} onClick={() => { setReaderKey(null); setReaderReference(null); setArtifactsOpen(false); setWorkflowOpen(false); setPreviewOpen(true) }} data-workspace-control="" variant="subtle">审阅草稿</Button>
          <Button type="button" className="sd-deliverable-discuss" leftSection={<PenLine size={14} />} disabled={busy} onClick={() => { window.requestAnimationFrame(() => composerRef.current?.focus()) }} data-workspace-control="" variant="subtle">提出修改</Button>
        </div>
      </div> : primaryArtifact && <UnstyledButton type="button" className="sd-deliverable-document" onClick={() => { setReaderKey(artifactKey(primaryArtifact)); setArtifactsOpen(false); setWorkflowOpen(false) }}>
        <span className="sd-document-icon"><FileText size={18} /></span><span><strong>{primaryArtifact.artifact_type === 'episode_script' ? `第 ${primaryArtifact.episode_number} 集剧本` : primaryArtifact.title}</strong><small>{primaryArtifact.title}{primaryArtifact.artifact_type === 'episode_script' && primaryArtifactScenes.length ? ` · ${primaryArtifactScenes.length} 场 · ${primaryArtifactScenes.reduce((sum, scene) => sum + scene.duration, 0)} 秒` : ''}</small></span><span className="sd-document-status">已保存</span><ChevronRight size={15} />
      </UnstyledButton>}
      {hasSavedScript && detail.script.scenes.length > 0 && <section className="sd-production-row" aria-label="故事板制作">
        <div className="sd-production-target"><span><Clapperboard size={14} />制作分镜</span>
          {!!savedEpisodes.length && <Select className="sd-episode-select" aria-label="选择制作分镜的集数" value={String(handoffEpisode)} allowDeselect={false}
            rightSection={<ChevronDown size={14} />} comboboxProps={{ withinPortal: true, zIndex: 400 }}
            data={[{ value: '0', label: '全部场次' }, ...savedEpisodes.map(artifact => ({ value: String(artifact.episode_number), label: `第 ${artifact.episode_number} 集` }))]}
            onChange={value => value !== null && setHandoffEpisode(Number(value))} />}
        </div>
        <div className="sd-production-action"><small>{handoffScenes.length} 场 · 规划后保存</small>
          <Button type="button" className="sd-document-primary" title="规划并保存分镜方案" onClick={() => { const ids = handoffScenes.map(scene => scene.id); if (onOpenShotManager) onOpenShotManager(ids); else { setPlanningSceneIds(ids); setStoryboardOpen(true) } }} disabled={busy || !handoffScenes.length} data-workspace-control="" variant="subtle"><Plus size={14} />规划分镜</Button>
        </div>
      </section>}
    </section>}

    {activeFocus === 'all' && !previewOpen && !artifactsOpen && !workflowOpen && <nav className="sd-creation-actions" aria-label="创作操作">
      {(creation?.status !== 'direction' || busy || generated && !scriptSaved) && <span className="sd-creation-progress" role="status">{generated && !scriptSaved ? generated.tool_draft?.revision_task && generated.tool_draft.revision_task.status !== 'ready' ? '统一修订未完成' : '草稿待确认' : busy ? '正在处理当前创作'
        : creation?.status === 'complete' ? '可核对连续性或制作分镜' : nextStep ? '下一步：' : '继续讨论当前创作'}</span>}
      {generated?.tool_draft?.revision_task && generated.tool_draft.revision_task.status !== 'ready' && !scriptSaved && <Button type="button" disabled={busy || sourceChatBlocked || closing || !selectedModel} onClick={continueRevisionTask} data-workspace-control="" variant="subtle">继续统一修订<ChevronRight size={14} /></Button>}
      {!busy && !closing && !activeChoice && !(generated && !scriptSaved) && !draftResolution && nextStep && <Button type="button" disabled={sourceChatBlocked || !selectedModel}
        title={nextStep.basis || nextStep.summary}
        onClick={() => generateWorkflow(nextStep.stage, `${nextStep.purpose === 'revise' ? '修订' : '生成'}${nextStep.stage === 'episode' ? `第 ${nextStep.episode_number} 集正文` : workflowLabels[nextStep.stage]}`, nextStep.episode_number, nextStep)} data-workspace-control="" variant="subtle">
        <FileText size={14} aria-hidden="true" />{nextStep.purpose === 'revise' ? '修订' : '生成'}{nextStep.stage === 'episode' ? `第 ${nextStep.episode_number} 集正文` : workflowLabels[nextStep.stage]}
      </Button>}
      {directionStart && !draftResolution && !busy && !activeChoice && !(generated && !scriptSaved) && <Button type="button" disabled={sourceChatBlocked || closing || !selectedModel}
        title="提供几个故事方向供你选择"
        onClick={() => void sendChatMessage(exploreStoryDirectionMessage)} data-workspace-control="" variant="subtle">
        <Lightbulb size={14} aria-hidden="true" />探索故事方向
      </Button>}
      <ScriptStageActions script={detail.script} hasSource={Boolean(scriptSource)} outlineIssue={outlineIssue} analysisWait={activeFocus === 'all' ? target => sourceAnalysisReason || sourceReasonForScope(target) : ''} disabled={busy || sourceAnalysisBusy || sourceUploading || sourceOutlineBlocked || closing || !selectedModel || Boolean(generated && !scriptSaved) || Boolean(draftResolution)} onAction={handleStageAction} />
      {outlineIssue && !busy && !closing && progress.next_stage === 'outline' && !(generated && !scriptSaved) && <span className="sd-creation-progress" role="status">{outlineIssue}</span>}
    </nav>}
    </div>
    <StoryboardPlanner intent="plan" opened={storyboardOpen && !hidden} onClose={() => setStoryboardOpen(false)} detail={detail} models={availableModels} initialSceneIds={planningSceneIds}
      onRefresh={onRefresh} onOpenCanvas={onClose} onNotice={onNotice} />
    {artifactsOpen && <section className="sd-utility-panel" aria-label="项目文档列表">
      <header><strong>项目文档 · {artifactCards.length}</strong><ActionIcon type="button" aria-label="关闭项目文档" onClick={() => setArtifactsOpen(false)} data-workspace-control=""><X size={16} /></ActionIcon></header>
      <div className="sd-utility-body">
        {!!decisions.length && <WorkspaceDisclosure className="sd-story-decisions" label={<>已确认设定 · {decisions.length}</>}>{decisions.map(decision => <div key={decision.id}><strong>{decision.topic}</strong><p>{decision.content}</p><small>{decision.basis === 'delegated_model' ? '跳过后由模型确定' : '创作者确认'}</small><WorkspaceDisclosure label={<>查看确认来源</>}><p>{decision.source_text}</p></WorkspaceDisclosure></div>)}<small>需要调整时，在对话中说明要修改的设定。</small></WorkspaceDisclosure>}
        {artifactCards.length ? artifactCards.map(artifact => <UnstyledButton type="button" className="sd-artifact-card" key={artifactKey(artifact)} aria-label={`阅读文档：${artifact.title}`} onClick={() => { setReaderKey(artifactKey(artifact)); setArtifactsOpen(false) }}>
          <FileText size={18} /><span><strong>{artifact.title}</strong><small>{artifact.isUnsaved ? '草稿待确认' : '已保存文档'}{artifact.episode_number ? ` · 第 ${artifact.episode_number} 集` : ''}</small></span><ChevronRight size={14} />
        </UnstyledButton>) : <p className="sd-utility-empty">还没有项目文档。可以先讨论故事方向，再生成并确认保存大纲、人物和分集正文。</p>}
      </div>
    </section>}
    {workflowOpen && <section className="sd-utility-panel" aria-label="分阶段生成面板">
      <header><strong>分阶段生成</strong><ActionIcon type="button" aria-label="关闭分阶段生成" onClick={() => setWorkflowOpen(false)} data-workspace-control=""><X size={16} /></ActionIcon></header>
      <div className="sd-utility-body">
        <p>{workflowStage === 'episode' ? `本次仅创作第 ${episodeNumber} 集正文，承接全剧资料，不修改其他集。` : '本次整理全剧资料，覆盖整个故事；不会生成下一集正文。'}生成后可编辑、确认保存。</p>
        <p>首次生成顺序：大纲 → 人物与关系 → 场景 → 道具 → 分集正文。{progress.next_stage ? `当前建议：${progress.next_stage === 'episode' ? `第 ${progress.next_episode} 集正文` : workflowLabels[progress.next_stage]}。` : '已设定集数的正文已保存。'}单个栏目也可以在剧本编辑器里按需生成。</p>
        {availableModels.length ? <>{modelSelector}{skillSelector()}</> : <Button type="button" className="script-director-model-link" onClick={onOpenModels} data-workspace-control="" variant="subtle">配置可用文本模型</Button>}
        <p>本次交付：{scriptTaskDeliverables(workflowTarget) || '没有需要补齐的栏目'}。</p>
        {workflowOperation === 'supplement' && <p>只生成以上缺失栏目，已保存栏目的标题和正文保持原样，生成后由你确认保存。</p>}
        <Select label="创作阶段" aria-label="创作阶段" value={workflowStage} allowDeselect={false}
          data={workflowStages.map(stage => ({ value: stage, label: `${workflowLabels[stage]}${stage !== 'episode' && progress.started[stage] ? ` · 已保存 ${progress.columns[stage].saved}/${progress.columns[stage].total}` : ''}`, disabled: stage !== workflowStage && stage !== progress.next_stage && !(stage === 'episode' ? progress.episodes.length : progress.started[stage]) }))}
          disabled={busy || Boolean(generated && !scriptSaved)} onChange={value => { if (!value) return; const stage = value as WorkflowStage; setWorkflowStage(stage); setWorkflowContract({}); setWorkflowOperation(stage === 'episode' ? progress.episodes.includes(episodeNumber) ? 'revise' : 'generate' : progress.started[stage] ? 'revise' : 'generate') }} />
        {!(workflowOperation === 'generate' && workflowContract.artifact_types?.length === 1) && (workflowStage === 'episode' ? progress.episodes.includes(episodeNumber) : progress.started[workflowStage]) && <Select label="处理方式" aria-label="阶段处理方式" value={workflowOperation} allowDeselect={false} disabled={busy || Boolean(generated && !scriptSaved)}
          data={[{ value: 'revise', label: '局部修改' }, { value: 'regenerate', label: workflowStage === 'episode' ? '重新设计本集' : '重新设计整阶段' }, ...(workflowStage !== 'episode' && missingSavedStageArtifacts(detail.script, workflowTarget).length ? [{ value: 'supplement', label: '补齐缺失栏目' }] : [])]} onChange={value => { if (value) { setWorkflowOperation(value as StageOperation); setWorkflowContract({}) } }} />}
        {workflowStage === 'episode' && <div className="script-director-episode-fields">
          <label>第 <NumberInput  min={1} max={200} value={episodeNumber} aria-label="生成第几集" disabled={busy} onChange={value => { const episode = Math.max(1, Math.min(200, Number(value) || 1)); setEpisodeNumber(episode); setWorkflowOperation(progress.episodes.includes(episode) ? 'revise' : 'generate') }} clampBehavior="none" /> 集</label>
          <label>单集 <NumberInput  min={5} max={600} value={episodeDuration ?? ''} placeholder="自动" aria-label="单集目标秒数" disabled={busy} onChange={value => { const duration = value ? Math.max(5, Math.min(600, Number(value) || 5)) : undefined; setEpisodeDuration(duration); setOptions(current => ({ ...current, episode_duration: duration })) }} clampBehavior="none" /> 秒</label>
        </div>}
        {generated && !scriptSaved ? <div className="script-director-workflow-actions">
          <Button type="button" onClick={() => { setWorkflowOpen(false); setPreviewOpen(true) }} data-workspace-control="" variant="subtle">查看待确认草稿</Button>
          <Button type="button" disabled={busy} onClick={() => void discardGenerated()} data-workspace-control="" variant="subtle">放弃草稿</Button>
        </div> : <Button type="button" className="script-director-workflow-generate" disabled={busy || sourceUploading || Boolean(workflowSourceBlockReason) || Boolean(workflowIssue) || !selectedModel} title={workflowSourceBlockReason || undefined} onClick={() => handleStageAction(workflowTarget)} data-workspace-control="" variant="subtle"><FileText size={13} />{`${workflowOperation === 'regenerate' ? '重新设计' : workflowOperation === 'supplement' ? '补齐' : workflowOperation === 'revise' ? '填写修改要求' : '生成'}${workflowStage === 'episode' ? `第 ${episodeNumber} 集正文` : (workflowTarget.artifact_types?.length === 1 && workflowOperation === 'generate' ? scriptArtifactLabels[workflowTarget.artifact_types[0]!] : stageLabels[workflowStage])}`}</Button>}
        {workflowIssue && <p className="sd-utility-empty" role="status">{workflowIssue}</p>}
      </div>
    </section>}
    {showLatest && <Button type="button" className="sd-latest" onClick={latestMessages} data-workspace-control="" variant="subtle"><ArrowDown size={14} />回到最新消息</Button>}

    {connectionStatus && <div className="sd-activity-wait" role="status">{connectionStatus}</div>}
    {error && <div className="script-director-error" role="alert">{scriptDiagnosticDisplayText(error)}<ActionIcon type="button" onClick={() => setError(null)} aria-label="关闭错误" data-workspace-control=""><X size={14} /></ActionIcon></div>}

    {activeFocus === 'all' && <DirectorDraftResolution resolution={draftResolution} opened={resolutionOpen && !hidden && !minimized} busy={busy || closing}
      onClose={() => setResolutionOpen(false)} onOpen={() => setResolutionOpen(true)} onResolve={value => void resolveDraft(value)} onDiscard={() => void discardDraftResolution()}
      onPreview={() => setCandidatePreviewOpen(true)} />}
    <DirectorCandidatePreview projectId={detail.id} resolution={draftResolution} opened={candidatePreviewOpen && activeFocus === 'all' && !hidden && !minimized}
      onClose={() => setCandidatePreviewOpen(false)} onRefresh={refreshToolState} />
    {liveRevision && <RevisionProgress task={liveRevision} working={working === 'chat'} />}
    {previewOpen && generated && <DirectorDraftReview draft={generated} busy={busy} saving={working === 'save'} saved={scriptSaved} onChange={setGenerated} onClose={() => setPreviewOpen(false)} onSave={confirmed => void saveGenerated(confirmed)} onRecheck={() => void recheckGeneratedIdentity()} onDiscard={() => void discardGenerated()}
      onContinue={generated.tool_draft?.revision_task ? continueRevisionTask : undefined}
      onSupplement={generated.tool_draft?.column_draft ? () => void supplementGenerated() : undefined}
      onResolveIssues={generated.tool_draft?.column_draft?.issues?.length ? () => void resolveGeneratedIssues() : undefined}
      supplementing={working === 'save'}
      profileNames={Object.fromEntries((detail.visual_profiles || []).map(profile => [profile.id, `${profile.name} · ${profile.variant}`]))} sceneNames={Object.fromEntries(detail.script.scenes.map(scene => [scene.id, scene.heading]))} />}
    {!artifactsOpen && !workflowOpen && <>
      <div className="sd-composer-context">
      {canvasNodeSource?.project_id === detail.id && onApplyCanvasNodeProposal && <DirectorCanvasNodeProposal source={canvasNodeSource}
        modelId={selectedModel?.id || ''} modelName={selectedModel?.name} textGenerationOptions={reasoning.request.text_generation_options} composerInput={input} initialContext={initialContext}
        disabled={busy || closing} hidden={hidden || minimized} onBusyChange={setCanvasNodeProposalBusy} onApply={onApplyCanvasNodeProposal} />}
      {activeFocus === 'all' && scriptSource && <DirectorSourceContext source={scriptSource} starting={sourceAnalysisActing} disabled={sourceAnalysisBusy} pollError={Boolean(sourcePollError)}><div className="sd-script-source-container" aria-label="原剧本来源"><div className="sd-script-source">
          <UnstyledButton className="sd-script-source-open" onClick={() => onWorkspaceChange ? onWorkspaceChange('source') : setSourcePreviewOpen(true)} aria-label={`查看${sourcePreviewLabel}：${scriptSource.filename}`} title={scriptSource.filename}>
            <FileText size={15} aria-hidden="true" /><span>{scriptSource.filename}</span>
          </UnstyledButton>
          <FileButton onChange={chooseScriptFile} accept={scriptSourceExtensions.join(',')} disabled={busy || sourceUploading || sourceAnalysisBusy}>{fileProps => <Button {...fileProps} className="sd-script-source-action" type="button" variant="subtle" size="compact-xs" loading={sourceUploading} disabled={busy || sourceUploading || sourceAnalysisBusy}>替换</Button>}</FileButton>
          <ActionIcon className="sd-script-source-action" aria-label="移除原剧本来源" disabled={busy || sourceUploading || sourceAnalysisBusy} onClick={() => setSourceRemovalOpen(true)} variant="subtle"><X size={14} /></ActionIcon>
      </div></div></DirectorSourceContext>}
      <DirectorReferences documents={references} disabled={busy} onOpen={setReaderReference} onRemove={key => setReferences(current => current.filter(document => document.key !== key))} />
      {stageTask && <div className="sd-document-task"><span>修订：{stageTask.stage === 'episode' ? `第 ${stageTask.episode_number} 集正文` : stageLabels[stageTask.stage]}</span><ActionIcon type="button" aria-label="取消阶段修订" disabled={busy} onClick={cancelStageRevision} data-workspace-control=""><X size={13} /></ActionIcon></div>}
      {documentTask && <div className="sd-document-task"><span>修订：{documentTask.title}</span><ActionIcon type="button" aria-label="取消定向修订" disabled={busy} onClick={cancelDocumentRevision} data-workspace-control=""><X size={13} /></ActionIcon></div>}
      </div>
    <section className="sd-composer-area" aria-label="对话输入区">
      <div className="sd-composer-area-content">
    {questionComposerActive && activeChoice ? <DirectorQuestionPanel key={activeChoice.messageId}
      choice={activeChoice.choice} answer={choiceAnswers[activeChoice.messageId] || { custom: false, text: '' }} busy={busy} unavailable={!selectedModel || sourceChatBlocked} controls={<>{creationOptions}{availableModels.length ? modelSelector : <Button type="button" className="script-director-model-link" onClick={onOpenModels} variant="subtle">配置文本模型</Button>}</>} onConfigure={onOpenModels} onStop={working === 'chat' ? stopChatGeneration : undefined}
      onChange={answer => setChoiceAnswers(current => ({ ...current, [activeChoice.messageId]: answer }))}
      onSkip={() => skipQuestion(activeChoice.messageId, activeChoice.choice.question)}
      onContinue={answer => answerQuestion(activeChoice.messageId, activeChoice.choice.question, answer)} />
      : <div className="script-director-composer">
      <Textarea ref={composerRef} value={input} maxLength={8000} onChange={(event) => setInput(event.currentTarget.value)} onKeyDown={handleInputKeyDown} placeholder={composerPlaceholder} aria-label="剧本创作对话" disabled={busy || sourceAnalysisBusy} />
      <div className="script-director-composer-toolbar">
        <FileButton onChange={chooseScriptFile} accept={scriptSourceExtensions.join(',')} disabled={busy || sourceUploading || sourceAnalysisBusy}>{fileProps => <Menu opened={composerMenuOpen} onChange={setComposerMenuOpen} withinPortal position="top-start" width={220} offset={8}><Menu.Target><ActionIcon type="button" className="sd-composer-add" aria-label="对话工具" aria-expanded={composerMenuOpen} disabled={busy || sourceAnalysisBusy || sourceUploading} onClick={() => setComposerMenuOpen(value => !value)} data-workspace-control=""><Plus size={19} /></ActionIcon></Menu.Target>
        {composerMenuOpen && <Menu.Dropdown className="sd-composer-menu" role="menu" aria-label="对话工具菜单">
          {activeFocus === 'all' && <Menu.Item {...fileProps} role="menuitem" disabled={busy || sourceUploading || sourceAnalysisBusy} leftSection={<Paperclip size={15} />}>{scriptSource ? '替换原剧本文件' : '上传剧本文件'}</Menu.Item>}
          <Menu.Item type="button" role="menuitem" disabled={busy || sourceAnalysisBusy} onClick={() => { setComposerMenuOpen(false); openSettings() }} data-workspace-control=""><Settings2 size={15} />剧本设定</Menu.Item>
          <Menu.Item type="button" role="menuitem" disabled={busy || sourceAnalysisBusy} onClick={() => { setComposerMenuOpen(false); setWorkflowOpen(true); setArtifactsOpen(false); setWorkflowOperation(workflowStage === 'episode' ? progress.episodes.includes(episodeNumber) ? 'revise' : 'generate' : progress.started[workflowStage] ? 'revise' : 'generate') }} data-workspace-control=""><FileText size={15} />分阶段生成</Menu.Item>
          <Menu.Item type="button" role="menuitem" onClick={() => { setComposerMenuOpen(false); setArtifactsOpen(true); setWorkflowOpen(false) }} data-workspace-control=""><FileText size={15} />项目文档 · {artifactCards.length}</Menu.Item>
        </Menu.Dropdown>}
        </Menu>}</FileButton>
        {creationOptions}
        <div className="sd-composer-models">
          {textModelSelector}
          <TaskReasoningSelect reasoning={reasoning} disabled={reasoningDisabled} inline />
        </div>
        <Button type="button" className="script-director-send" onClick={() => working === 'chat' ? stopChatGeneration() : void sendChatMessage()} disabled={working === 'chat' ? false : busy || sourceUploading || sourceChatBlocked || !conversationLoaded || skillControl.loading || !!skillControl.error || (!input.trim() && !references.length && !scriptSource) || !selectedModel} aria-label={working === 'chat' ? '停止生成' : '发送消息'} title={working === 'chat' ? '停止生成' : sourceChatBlocked ? sourceSendBlockReason : '发送消息'} data-workspace-control="" variant="subtle">{working === 'chat' ? <Square size={13} fill="currentColor" /> : <ArrowUp size={16} />}</Button>
      </div>
      {!availableModels.length && <Button type="button" className="script-director-model-link" onClick={onOpenModels} data-workspace-control="" variant="subtle">还没有可用文本模型，前往模型设置添加</Button>}
      <div className="sd-composer-hint" data-blocked={sourceChatBlocked || undefined}><span role="status">{sourceChatBlocked ? sourceSendBlockReason : 'Enter 发送 · Shift+Enter 换行'}</span><span>{input.length ? `${input.length}/8000` : ''}</span></div>
    </div>}
      </div>
    </section></>}
    </div>

    {readerArtifact && !minimized && <section className="sd-document-reader" aria-label="导演文档阅读器">
      <header><ActionIcon type="button" aria-label="返回导演对话" onClick={() => { setReaderKey(null); setReaderReference(null) }} data-workspace-control=""><ChevronLeft size={18} /></ActionIcon><strong>{readerReference ? '引用文档' : '项目文档'}</strong><ActionIcon type="button" aria-label="关闭文档阅读器" onClick={() => { setReaderKey(null); setReaderReference(null) }} data-workspace-control=""><X size={17} /></ActionIcon></header>
      <div className="sd-document-toolbar">{!readerReference && <Select className="sd-document-select" aria-label="选择阅读文档" value={readerKey} data={artifactCards.map(artifact => ({ value: artifactKey(artifact), label: artifact.title }))} allowDeselect={false} rightSection={<ChevronDown size={14} />} comboboxProps={{ withinPortal: true, zIndex: 400 }} onChange={setReaderKey} />}
        {!!readerScenes.length && <div className="sd-view-switch" role="group" aria-label="剧本展示方式"><UnstyledButton type="button" aria-pressed={readerView === 'body'} onClick={() => setReaderView('body')}>正文</UnstyledButton><UnstyledButton type="button" aria-pressed={readerView === 'scenes'} onClick={() => setReaderView('scenes')}>分场</UnstyledButton></div>}
      </div>
      <div className="sd-document-meta"><span className="sd-document-status">{readerReference ? '引用快照' : readerArtifact.isUnsaved ? '草稿待确认' : readerArtifact.status === 'draft' ? '已保存草稿' : '已保存'}</span><span>{readerScenes.length ? `${readerScenes.length} 场 · ${readerScenes.reduce((sum, scene) => sum + scene.duration, 0)} 秒` : '创作资料'}</span></div>
      <article key={`${readerKey}:${readerView}`}>{readerView === 'scenes' && readerScenes.length ? <DirectorSceneList scenes={readerScenes} /> : <div className="sd-document-page"><h2>{readerArtifact.title}</h2><DirectorDocumentBody text={readerArtifact.content} title={readerArtifact.title} /></div>}</article>
      <footer><Button type="button" className="sd-document-secondary" disabled={busy} onClick={() => {
        try {
          const reference = { key: artifactKey(readerArtifact), title: readerArtifact.title, artifact_type: readerArtifact.artifact_type, episode_number: readerArtifact.episode_number || 0, content: readerArtifact.content }
          setReferences(addReference(references, reference))
                setArtifactsOpen(false)
          setReaderKey(null); setReaderReference(null); setError(null)
          window.requestAnimationFrame(() => composerRef.current?.focus())
        } catch (issue) { setError(readableError(issue)); setReaderKey(null); setReaderReference(null) }
      }} data-workspace-control="" variant="subtle"><Plus size={14} />引用到对话</Button>
        {!readerReference && !readerArtifact.isUnsaved && activeFocus === 'all' && <><Button type="button" disabled={busy || sourceChatBlocked || !selectedModel} onClick={() => reviewDocument('review')} data-workspace-control="" variant="subtle"><FileText size={14} />模型评审</Button><Button type="button" disabled={busy || sourceChatBlocked || !selectedModel} onClick={() => reviewDocument('revise')} data-workspace-control="" variant="subtle"><PenLine size={14} />对话修订</Button>{readerArtifact.artifact_type === 'episode_script' && <Button type="button" disabled={busy || sourceChatBlocked || !selectedModel} onClick={() => reviewDocument('dialogue')} data-workspace-control="" variant="subtle"><MessageCirclePlus size={14} />改台词</Button>}</>}
        {!readerReference && (readerArtifact.isUnsaved ? <Button type="button" className="sd-document-primary" onClick={() => { setReaderKey(null); setPreviewOpen(true) }} data-workspace-control="" variant="subtle">查看待确认草稿<ChevronRight size={14} /></Button> : onOpenDocument && <Button type="button" className="sd-document-primary" onClick={() => { const saved = detail.script.artifacts?.find(artifact => artifactKey(artifact) === readerKey); if (saved) onOpenDocument(saved) }} data-workspace-control="" variant="subtle"><PenLine size={14} />编辑文档</Button>)}
      </footer>
    </section>}
    {presentation === 'floating' && !windowDocked && !minimized && <div className="sd-window-resize-strip"><UnstyledButton type="button" className="sd-window-resize" aria-label="调整对话窗口大小" title="拖动或用方向键调整窗口大小" onPointerDown={event => startWindowGesture(event, true)} onPointerMove={moveWindowGesture} onLostPointerCapture={() => { gestureRef.current = null }} onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
      event.preventDefault()
      const step = event.shiftKey ? 40 : 10
      setWindowLayout(current => ({ ...current, rect: clampDirectorWindow({ ...windowRect, width: windowRect.width + (event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0), height: windowRect.height + (event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0) }, windowViewport) }))
    }} /></div>}

    {workspace === 'source' && <section className="source-reading-workspace" aria-label="原稿与分析" data-v4-page="source">
      <header className="source-workspace-head">
        <div>
          <Button variant="subtle" onClick={() => onWorkspaceChange?.('chat')}>返回剧本</Button>
          <h1>原稿与分析</h1>
          {headerControls}
        </div>
        <div className="source-workspace-reading-actions">
          <FileButton onChange={chooseScriptFile} accept={scriptSourceExtensions.join(',')} disabled={busy || sourceUploading || sourceAnalysisBusy}>
            {props => <Button {...props} variant={scriptSource ? 'default' : 'filled'} size="sm" loading={sourceUploading} disabled={busy || sourceAnalysisBusy}>
              {scriptSource ? '替换原稿' : '上传原稿'}
            </Button>}
          </FileButton>
          {scriptSource && <Button variant="filled" size="sm" disabled={busy || sourceUploading || sourceAnalysisBusy} onClick={() => setSourcePreviewOpen(true)}>
            确认当前有效稿
          </Button>}
        </div>
      </header>
      <aside className="source-workspace-files">
        <header><strong>来源文档</strong></header>
        {scriptSource ? <><div className="source-workspace-file"><FileText size={22} /><strong>{scriptSource.filename}</strong><span>{scriptSource.content.length.toLocaleString('zh-CN')} 字 · {scriptSource.revision ? `有效稿 V${scriptSource.revision}` : effectiveManuscriptReady ? '有效稿' : '上传原稿'}</span></div>{sourceTaskMessage}
          <Button variant="subtle" color="red" disabled={busy || sourceUploading || sourceAnalysisBusy} onClick={() => setSourceRemovalOpen(true)}>移除来源</Button></>
          : <p className="source-workspace-empty">上传已有剧本后，可在这里阅读原文、查看剧本地图与分析结果。</p>}
        <Button variant="default" onClick={() => onWorkspaceChange?.('settings')}>创作设定</Button>
      </aside>
      <div className="source-workspace-reading">
        {sourceLoading ? <p className="source-workspace-empty">正在读取原稿…</p> : scriptSource ? <ScriptSourcePreview source={scriptSource} reading /> : <div className="source-workspace-empty"><FileText size={38} /><h2>还没有来源文档</h2></div>}
      </div>
    </section>}
    {navigationDialog}
    <Modal opened={sourcePreviewOpen && !hidden && !!scriptSource} onClose={() => setSourcePreviewOpen(false)} title={`${sourcePreviewLabel} · ${scriptSource?.filename || ''}`} size="xl" centered zIndex={300} classNames={{content:'v4-fixed-dialog source-preview-dialog',body:'v4-fixed-dialog-body'}}>
      <div className="source-preview-dialog-scroll"><p className="sd-source-preview-hint">后续生成与工具读取使用当前有效稿；上传原稿保留供追溯。每个阶段仍需预览并确认保存。</p>
      {scriptSource && <ScriptSourcePreview source={scriptSource} />}</div>
      <footer className="sd-source-dialog-actions"><Button variant="default" onClick={() => setSourcePreviewOpen(false)}>关闭</Button>
        {progress.next_stage && <Button disabled={busy || sourceUploading || Boolean(nextStageSourceBlockReason) || !selectedModel || Boolean(generated && !scriptSaved)} title={nextStageSourceBlockReason || undefined} onClick={() => { setSourcePreviewOpen(false); handleStageAction({ stage: progress.next_stage!, episode_number: progress.next_stage === 'episode' ? progress.next_episode || 1 : 0, operation: 'generate' }) }}>生成{progress.next_stage === 'episode' ? `第 ${progress.next_episode} 集正文` : stageLabels[progress.next_stage]}</Button>}
      </footer>
    </Modal>
    <Modal opened={!!pendingSourceFile && !hidden} onClose={() => setPendingSourceFile(null)} title="替换原剧本来源" centered zIndex={300}>
      <p>将“{scriptSource?.filename}”替换为“{pendingSourceFile?.name}”。已有阶段文档保持不变，后续生成使用新文件；解析失败会保留原来源。</p>
      <div className="sd-source-dialog-actions"><Button variant="default" onClick={() => setPendingSourceFile(null)}>取消</Button><Button onClick={() => { if (pendingSourceFile) void uploadScriptFile(pendingSourceFile) }}>上传并替换</Button></div>
    </Modal>
    <Modal opened={sourceRemovalOpen && !hidden} onClose={() => setSourceRemovalOpen(false)} title="移除原剧本来源" centered zIndex={300}>
      <p>移除“{scriptSource?.filename}”后，后续生成不再读取此文件。已生成并保存的阶段文档会保留。</p>
      <div className="sd-source-dialog-actions"><Button variant="default" disabled={sourceUploading} onClick={() => setSourceRemovalOpen(false)}>取消</Button><Button color="red" loading={sourceUploading} onClick={() => void removeScriptSource()}>移除来源</Button></div>
    </Modal>

    {workspace === 'settings' && <section className="creative-brief-workspace" aria-label="创作设定" data-v4-page="brief">
      <header className="creative-brief-head">
        <Button type="button" className="workspace-project-back" variant="subtle" size="xs" leftSection={<ChevronLeft size={15} />}
          onClick={() => onWorkspaceChange?.('chat')} aria-label="返回剧本" title={detail.name}>
          {detail.name}
        </Button>
        <h1>创作设定</h1>
        <div>
          {headerControls}
          <Button type="button" variant="subtle" disabled={settingsSaving} onClick={() => onWorkspaceChange?.('source')}>导入已有剧本</Button>
          <Button type="button" onClick={applySettings} loading={settingsSaving} disabled={!settingsName.trim()}>保存并继续创作</Button>
        </div>
      </header>
      {renderSettingsContent(true)}
    </section>}
    <Modal opened={!hidden && (workspace === 'settings' ? !!briefAtelierSnapshot : settingsOpen)} centered yOffset={8}
      onClose={() => closeAtelier()} title="剧本设定器" closeOnEscape={!autoFieldOpen && !structurePickerOpen && !fusionRailOpen}
      withCloseButton closeButtonProps={{ 'aria-label': '关闭剧本设定器' }} size="min(1240px, calc(100vw - 16px))" zIndex={300}
      styles={{ header: { padding: 0, borderBottom: 0, background: 'transparent' } }}
      classNames={{ content: 'script-director-settings-modal', body: 'script-director-settings-modal-body', header: 'script-director-settings-modal-header' }}>
      {renderSettingsContent(false)}
    </Modal>
  </aside>
}

export default ScriptDirectorPanel
