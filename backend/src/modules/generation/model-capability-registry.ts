export type ModelCapabilities = {
  native_json_schema: boolean
  json_object: boolean
  tool_call: boolean
  streaming: boolean
  vision: boolean
  cancellation: boolean
  max_input_tokens?: number
  max_output_tokens?: number
}

export type ModelCapabilityInput = { modality?: string; protocol?: string; settings?: string | Record<string, unknown> }

export function modelCapabilities(model: ModelCapabilityInput): ModelCapabilities {
  let settings: Record<string, unknown> = {}
  try { settings = typeof model.settings === 'string' ? JSON.parse(model.settings) : model.settings || {} } catch { settings = {} }
  const protocol = String(model.protocol || '').toLowerCase()
  const explicit = (key: string) => settings[key] === true
  const configured = (key: string, fallback: boolean) => typeof settings[key] === 'boolean' ? settings[key] as boolean : fallback
  return {
    native_json_schema: configured('supports_json_schema', protocol.includes('responses') || protocol.includes('openai')),
    json_object: configured('supports_json_object', protocol.includes('chat') || protocol.includes('openai')),
    tool_call: configured('supports_tools', protocol.includes('responses') || protocol.includes('chat')),
    streaming: configured('streaming', true),
    vision: model.modality === 'vision' || model.modality === 'multimodal' || explicit('supports_vision'),
    cancellation: explicit('supports_cancellation'),
    ...(Number.isSafeInteger(settings.max_input_tokens) ? { max_input_tokens: settings.max_input_tokens as number } : {}),
    ...(Number.isSafeInteger(settings.max_output_tokens) ? { max_output_tokens: settings.max_output_tokens as number } : {}),
  }
}
