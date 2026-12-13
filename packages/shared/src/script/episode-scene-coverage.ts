/** Server-authored diagnostics for scene entries that could not be parsed.
 * Keep the bounds in one pure shared place so the generation, draft-preview
 * and conversation-history validators reject the same malformed records. */
export const episodeSceneIssueLimits = {
  /** At most one issue per input slot; one episode has at most 100 scenes. */
  items: 100,
  problems: 20,
  field_chars: 200,
  message_chars: 2000,
  /** A rejected scene is retained verbatim for the author to repair in place. */
  raw_chars: 40000,
} as const

export type EpisodeSceneIssue = {
  index: number
  raw: unknown
  problems: { field: string; message: string }[]
}

/** One saved scene proposed as the identity of a generated scene. */
export type SceneIdentityCandidate = { id: string; heading: string; location?: string; time_of_day?: string; characters?: string; action?: string; dialogue?: string; narration?: string; duration?: number }
/** A generated scene that still needs an explicit saved-scene identity. A
 * null scene_index marks an old scene missing from the draft; suggested_index
 * is an index into the draft's valid scenes. */
export type SceneIdentityReview = { scene_index: number | null; message: string; candidates: SceneIdentityCandidate[]; suggested_index?: number | null }

type Scene = { heading: string; action?: string; narration?: string; dialogue?: string; source_scene_id?: string }
type Coverage = { status: 'complete' | 'blocked' | 'review'; message: string }
const marker = /^(?:【|\[)?(?:第\s*[零〇一二两三四五六七八九十百\d]+\s*场|场[景次]?\s*[零〇一二两三四五六七八九十百\d]+|\d{1,3}[-－—]\d{1,3}|INT\/EXT|INT|EXT|SCENE\s+\d+)(?=[\s、.．：:｜|】\]*\-—]|$)/i
const clean = (value = '') => value.normalize('NFKC').replace(/[\s\p{P}]/gu, '').toLowerCase()
const blocked = (message: string): Coverage => ({ status: 'blocked', message })
function sceneSections(body: string) {
  const sections: { title: string; lines: string[] }[] = []
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim().replace(/^[#*\s>]+/, '')
    if (marker.test(line)) sections.push({ title: line.replace(marker, ''), lines: [] })
    else sections.at(-1)?.lines.push(line)
  }
  return sections
}

/** Ordered section titles from the episode body. The server uses this only as
 * insertion evidence for a missing old scene; free prose stays ambiguous. */
export function episodeSceneSectionTitles(body: string) {
  return sceneSections(body).map(section => section.title)
}

/** Match evidence within each numbered paragraph. Free prose and paraphrases
 * need a reader, and a known missing or swapped scene cannot be approved away. */
export function episodeSceneCoverage(body: string, scenes: readonly Scene[], issues?: EpisodeSceneIssue[]): Coverage {
  if (issues?.length) return blocked(issues.map(issue =>
    `第 ${issue.index + 1} 场 · ${issue.problems.map(p => p.message).join('，')}`).join('。'))
  if (!scenes.length || !body.trim()) return blocked('请补全分集正文及分场')
  const sections = sceneSections(body)
  if (sections.length && sections.length !== scenes.length) {
    return blocked(`正文标明 ${sections.length} 场，分场有 ${scenes.length} 场，请补全或修正对应关系`)
  }
  const evidence = scenes.map(scene => ({
    title: clean(scene.heading),
    passages: [scene.action, scene.dialogue, scene.narration].map(clean).filter(Boolean),
  }))
  let uncertain = !sections.length
  for (const [i, section] of sections.entries()) {
    const title = clean(section.title), text = clean(section.lines.join('\n'))
    const id = /(?:source_scene_id|场次ID)["']?\s*[:：=]\s*["']?([\w-]+)/i.exec(section.title)?.[1]
    if (id && (id.toLowerCase() === 'null' ? undefined : id) !== scenes[i]!.source_scene_id) {
      return blocked(`第 ${i + 1} 场的原场次标识与正文不符`)
    }
    const own = evidence[i]!
    const titleMatch = !!own.title && (title.includes(own.title) || !!title && own.title.includes(title))
    const passageMatch = own.passages.length > 0 && own.passages.every(part => text.includes(part))
    if (evidence.some((other, j) => i !== j && (
      !!title && title === other.title && title !== own.title ||
      !passageMatch && other.passages.some(part => part.length >= 4 && text.includes(part) &&
        !own.passages.some(ownPart => ownPart.includes(part)))
    ))) return blocked(`第 ${i + 1} 场对应了其他场的标题或正文，请核对顺序`)
    if (!titleMatch || !passageMatch) uncertain = true
  }
  return uncertain ? { status: 'review', message: '无法自动确认正文与分场逐一对应，请核对全部场次' }
    : { status: 'complete', message: '' }
}
