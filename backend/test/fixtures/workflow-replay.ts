import { sourceAnalysisFixture } from './script-source-analysis.js'

/**
 * Frozen synthetic manuscript for the offline script-to-canvas acceptance path.
 * It deliberately keeps two scenes in episode 1 and one scene in episode 2 so
 * source-production ordering and episode boundaries are observable.
 */
export const workflowReplaySource = [
  '# 第1集 归站',
  '1-1 夜 外 旧车站',
  '林晚拎着旧箱子回到站台。',
  '林晚：“三年了，钟还停在这里。”',
  '值夜人老周从值班室走出。',
  '老周：“你姐姐走的那天，也下着雨。”',
  '1-2 夜 内 值班室',
  '林晚翻开登记簿，找到姐姐留下的签名。',
  '林晚：“她不是被带走的。”',
  '',
  '# 第2集 留灯',
  '2-1 日 内 候车厅',
  '清晨的候车厅只剩一排空椅。',
  '林晚把铜钥匙交给老周，请他继续留着那盏灯。',
].join('\n')

/** Frozen observations for the cross-module replay; extend this object with the
 * new expected value whenever a scenario is added. */
export const workflowReplayBaseline = {
  analysisCalls: ['script_source_normalize', 'script_source_map', 'script_source_story_overview', 'script_source_story_characters',
    'script_source_story_timeline', 'script_source_story_threads', 'script_source_story_uncertainties'],
  productionEpisodes: [[1, 2], [2, 1]],
  sceneHeadings: ['1-1 夜 外 旧车站', '1-2 夜 内 值班室', '2-1 日 内 候车厅'],
  confirmedArtifactsBeforeEpisode: 19,
  importedEpisodeOneScenes: 2,
  storyboardSceneCount: 2,
  storyboardShotCount: 4,
  storyboardShotDurations: [4, 4, 4, 4],
  canvasProfileCount: 0,
  canvasPreparationCount: 2,
  mediaJobs: 0,
  mediaAssetTasks: 0,
} as const

export const workflowReplayStageTypes = {
  outline: ['outline', 'synopsis', 'world', 'structure', 'hooks', 'foreshadowing', 'reversals', 'constraints', 'episode_outline'],
  characters: ['characters', 'relationships'],
  locations: ['locations', 'location_layouts', 'location_atmosphere', 'location_continuity'],
  props: ['props', 'prop_visuals', 'prop_functions', 'prop_continuity'],
} as const

type SourceUnit = { id: number; text: string }

/** Normalize the fixture deterministically from unit text, never from a model. */
export function workflowReplayNormalizeSpans(prompt: string) {
  const marker = '【统一剧本资料】\n'
  const input = JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)) as { units: SourceUnit[] }
  let episode = 1
  return input.units.map(unit => {
    const text = unit.text.trim()
    const episodeHeading = /^#\s*第(\d+)集/.exec(text)
    if (episodeHeading) episode = Number(episodeHeading[1])
    const scene = /^\d+-\d+\s/.test(text)
    const dialogue = /^[^：:\n]{1,20}[：:]/.test(text) && /[“「『"]/.test(text)
    return {
      first_unit: unit.id,
      last_unit: unit.id,
      kind: episodeHeading ? 'heading' as const : scene ? 'outline' as const : dialogue ? 'dialogue' as const : 'action' as const,
      speaker: dialogue ? text.slice(0, text.search(/[：:]/)) : null,
      scene_start: scene,
      episode_number: episode,
    }
  })
}

/** One provider stub for the whole upload-analysis stage. */
export function workflowReplaySourceAnalysis(prompt: string) {
  if (prompt.includes('【统一剧本资料】\n')) return JSON.stringify({ spans: workflowReplayNormalizeSpans(prompt) })
  const fixture = sourceAnalysisFixture(prompt)
  if (!fixture) throw new Error(`unexpected source-analysis request: ${prompt.slice(0, 120)}`)
  return fixture
}

export function workflowReplayModelArtifactContent(type: string) {
  return `${type}的离线验收夹具正文，保留原稿事实与未知，不冒充真实模型质量。`
}

export function workflowReplayLocalArtifactContent(type: string) {
  return `${type}离线确认正文。`
}

/** Minimal stage output whose document types are read from the actual contract. */
export function workflowReplayStageDraft(prompt: string, types: readonly string[]) {
  return {
    artifacts: types.map(type => ({
      artifact_type: type,
      title: type,
      content: workflowReplayModelArtifactContent(type),
    })),
    scenes: [],
  }
}

/** Never guess a missing target: the caller supplies the stage it actually
 * asked for, and the provider prompt must declare exactly that set. */
export function workflowReplayArtifactTypes(prompt: string, expected: readonly string[]) {
  const matches = [...prompt.matchAll(/本次文档类型必须且只允许 ([^，\n]+)/g)]
  if (!matches.length) throw new Error('provider prompt does not declare the requested artifact types')
  const actual = matches.at(-1)![1]!.split('、')
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`provider prompt declares ${actual.join('、')}, expected ${expected.join('、')}`)
  }
  return actual
}

export type ReplayScene = { id: string; heading: string; duration: number }

export function workflowReplayStoryboardCandidate(scenes: readonly ReplayScene[]) {
  const audio = { version: 1 as const, speech: [], sound_effects: [], music: '', silent: true }
  return scenes.map(scene => ({
    scene_id: scene.id,
    scene_duration: scene.duration,
    shots: [
      { shot_id: null, title: `${scene.heading} 起幅`, prompt: `${scene.heading}，人物进入画面。`,
        image_prompt: `${scene.heading}开镜构图`, video_prompt: '人物走向画面中央并停下。', audio_plan: audio,
        duration: Math.floor(scene.duration / 2), start_state: '人物在门外', end_state: '人物站定在画面中央', cut_note: '动作完成后切' },
      { shot_id: null, title: `${scene.heading} 收束`, prompt: `${scene.heading}，人物停步回望。`,
        image_prompt: `${scene.heading}中景构图`, video_prompt: '人物回望并收住动作。', audio_plan: audio,
        duration: scene.duration - Math.floor(scene.duration / 2), start_state: '人物站定在画面中央', end_state: '人物回望', cut_note: '视线落定后切' },
    ],
  }))
}

/** The project intentionally has no visual profiles in this fixture, so the
 * empty coverage rows prove the handoff can carry explicit no-reference
 * decisions instead of inventing a model response. */
export function workflowReplayCoverage(shots: ReadonlyArray<{ id: string; source_scene_id: string | null; prompt: string }>) {
  return shots.map(shot => {
    if (!shot.source_scene_id) throw new Error(`shot ${shot.id} has no source scene; coverage cannot be synthesized`)
    return {
      scene_id: shot.source_scene_id,
      shot_id: shot.id,
      source_excerpt: shot.prompt,
      objects: [],
      no_reference_reason: '纯环境与人物动作镜头无需独立视觉参考档案',
    }
  })
}

type InjectApp = { inject(options: { method: string; url: string; headers?: Record<string, string>; payload?: unknown }): Promise<{ statusCode: number; body: string; json(): any }> }

/** Shared multipart upload used by both the in-process and separate-process tests. */
export async function uploadWorkflowReplaySource(app: InjectApp, projectId: string, content: string, modelId?: string) {
  const boundary = `workflow-replay-${Date.now()}-${Math.random().toString(16).slice(2)}`
  const response = await app.inject({ method: 'POST', url: `/api/projects/${projectId}/script/source${modelId ? `?model_id=${modelId}` : ''}`,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="replay.txt"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--${boundary}--\r\n`) })
  if (response.statusCode !== 200) throw new Error(`upload failed: ${response.statusCode} ${response.body}`)
  return response.json()
}

/** Poll only the public source snapshot; the caller decides which terminal state is expected. */
export async function waitForWorkflowReplayAnalysis(app: InjectApp, projectId: string) {
  let document = await app.inject({ method: 'GET', url: `/api/projects/${projectId}/script/source` }).then(response => {
    if (response.statusCode !== 200) throw new Error(`source read failed: ${response.statusCode} ${response.body}`)
    return response.json()
  })
  for (let attempt = 0; attempt < 300 && document.analysis && !['ready', 'failed', 'paused'].includes(document.analysis.status); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10))
    document = await app.inject({ method: 'GET', url: `/api/projects/${projectId}/script/source` }).then(response => {
      if (response.statusCode !== 200) throw new Error(`source read failed: ${response.statusCode} ${response.body}`)
      return response.json()
    })
  }
  return document
}
