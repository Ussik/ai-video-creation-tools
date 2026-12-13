import { z } from 'zod'
import { episodeSceneIssueLimits } from '@video-studio/shared/script/episode-scene-coverage'

// Only the server creates these diagnostics. They survive a conversation
// roundtrip, so generation, draft previews and stored history all validate the
// same bounded, strict record instead of maintaining separate shapes.
const problemSchema = z.object({
  field: z.string().max(episodeSceneIssueLimits.field_chars),
  message: z.string().max(episodeSceneIssueLimits.message_chars),
}).strict()

function rawSize(value: unknown) {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? 0 : text.length
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

const issueSchema = z.object({
  index: z.number().int().min(0).max(episodeSceneIssueLimits.items - 1),
  // The complete rejected slot is retained so the author can repair it in
  // place. Reject non-JSON values and records too large to persist safely.
  raw: z.unknown().refine(value => value !== undefined && rawSize(value) <= episodeSceneIssueLimits.raw_chars,
    '坏场原始内容不可序列化或超过长度限制'),
  problems: z.array(problemSchema).min(1).max(episodeSceneIssueLimits.problems),
}).strict()

export const episodeSceneIssueListSchema = z.array(issueSchema).max(episodeSceneIssueLimits.items)
export const episodeSceneIssuesSchema = episodeSceneIssueListSchema.min(1).optional()
