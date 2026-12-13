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

/** Minimal stage output whose document types are read from the actual contract. */
export function workflowReplayStageDraft(prompt: string, types: readonly string[]) {
  return {
    artifacts: types.map(type => ({
      artifact_type: type,
      title: type,
      content: `${type}的离线验收夹具正文，保留原稿事实与未知，不冒充真实模型质量。`,
    })),
    scenes: [],
  }
}

export function workflowReplayArtifactTypes(prompt: string, fallback: readonly string[]) {
  const matches = [...prompt.matchAll(/本次文档类型必须且只允许 ([^，\n]+)/g)]
  return matches.length ? matches.at(-1)![1]!.split('、') : [...fallback]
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
  return shots.map(shot => ({
    scene_id: shot.source_scene_id!,
    shot_id: shot.id,
    source_excerpt: shot.prompt,
    objects: [],
    no_reference_reason: '纯环境与人物动作镜头无需独立视觉参考档案',
  }))
}
