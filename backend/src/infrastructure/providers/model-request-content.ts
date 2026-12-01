import { currentModelRequestContext } from '../../modules/generation/model-task-policy.js'

export const modelContentLimit = 64 * 1024

export type ModelRequestContent = {
  request_id: string
  part: 'request' | 'response'
  text: string
  truncated: boolean
}

const hidden = '[已隐藏]'
const sensitiveField = /(?:password|secret|token|api.?key|authorization|cookie|credential|signature|reasoning|thinking|base64|^b64|^inline.?data$|^file.?data$|^bytes$|^encrypted.?content$|^partial.?json$)/i
const safeTokenSetting = /^(?:max_tokens|max_output_tokens|max_completion_tokens|input_tokens|output_tokens|total_tokens|prompt_tokens|completion_tokens|cached_tokens|budget_tokens)$/i
const hiddenBlock = /^(?:thinking|redacted_thinking|reasoning|reasoning_content)$/i
const payloadField = /^(?:data|audio|image|video|file|inline_data)$/i
const embeddedJsonField = /^(?:arguments|additions|input|output|content|text|message|detail)$/i

function cleanText(value: string, secrets: readonly string[]): string {
  for (const secret of secrets) if (secret.length >= 4) value = value.split(secret).join(hidden)
  return value.replace(/<(think|thinking|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, hidden)
    .replace(/data:[^,\s"']+,([^\s"'<>]+)/gi, hidden)
    .replace(/https?:\/\/[^\s"'<>]+/gi, hidden)
    .replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer ' + hidden)
    .replace(/((?:api[_-]?key|access[_-]?token|authorization|password)\s*[:=]\s*["']?)[^\s"'&,}]+/gi, '$1' + hidden)
    .replace(/[a-zA-Z0-9+/_=-]{128,}/g, hidden)
}

function projectContent(value: unknown, secrets: readonly string[], depth = 0): unknown {
  if (depth > 24) return hidden
  if (typeof value === 'string') return cleanText(value, secrets)
  if (Array.isArray(value)) return value.map(item => projectContent(item, secrets, depth + 1))
  if (value === null || typeof value !== 'object') return value
  const fields = value as Record<string, unknown>
  if ((typeof fields.type === 'string' && hiddenBlock.test(fields.type)) || fields.thought === true) return hidden
  return Object.fromEntries(Object.entries(fields).map(([key, item]) => [
    cleanText(key, secrets),
    projectField(key, item, secrets, depth + 1),
  ]))
}

function projectField(key: string, value: unknown, secrets: readonly string[], depth: number): unknown {
  if (sensitiveField.test(key) && !(safeTokenSetting.test(key) && typeof value === 'number')) return hidden
  if (typeof value !== 'string') return projectContent(value, secrets, depth)
  if (payloadField.test(key)) return hidden
  if (embeddedJsonField.test(key) && /^\s*(?:\{|\[)/.test(value)) {
    try { return projectContent(JSON.parse(value), secrets, depth) }
    catch { if (key === 'arguments' || key === 'additions') return hidden }
  }
  if (key === 'arguments' || key === 'additions') return hidden
  return projectContent(value, secrets, depth)
}

/** Capture the originating observer; response readers may outlive its scope. */
export function localModelContent(requestId: string | undefined, credentials: readonly string[] = []) {
  const sink = currentModelRequestContext()?.onContent
  if (!requestId || !sink) return undefined
  const secrets = [...new Set(credentials.flatMap(value => [value, value.replace(/^\S+\s+/, '')]))]
  return (part: ModelRequestContent['part'], value: string, format: 'json' | 'visible', truncated = false) => {
    try {
      if (truncated || value.length > 24 * modelContentLimit) {
        sink({ request_id: requestId, part, text: '[内容超过记录上限]', truncated: true })
        return
      }
      let text: string
      try { text = JSON.stringify(projectContent(JSON.parse(value), secrets), null, 2) }
      catch {
        if (format === 'json') return
        text = cleanText(value, secrets)
      }
      sink({ request_id: requestId, part, text: text.slice(0, modelContentLimit), truncated: text.length > modelContentLimit })
    } catch { /* Diagnostics must not change transport or retry behavior. */ }
  }
}
