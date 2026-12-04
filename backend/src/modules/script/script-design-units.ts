import { createHash } from 'node:crypto'
import { z } from 'zod'
import { generateStructuredOutput, type StructuredGenerator } from '../generation/model-output.js'
import { completeStructuredRoot } from '../generation/structured-output.js'
import { currentModelRequestContext, resolveModelTaskPolicy, withModelRequestContext } from '../generation/model-task-policy.js'
import type { EffectiveManuscript } from './script-effective-manuscript.js'
import type { GenerationSteps } from './script-generation-steps.js'
import { scriptSourcePassages } from './script-source-map.js'

export type Passage = { id: string; offset: number; episode: number | null; text: string; source: 'manuscript' | 'confirmed_list' }
export const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
type ModelCall = <T>(name: string, schema: z.ZodType<T>, text: string, sourceChars: number, validate?: (value: T) => void) => Promise<T>
type DesignRequestOptions = {
  assertCurrent: () => void; generate: StructuredGenerator; signal?: AbortSignal; fixedThinkingTokens?: number
}

export function sourcePassages(manuscript: EffectiveManuscript): Passage[] {
  // Effective manuscript blocks provide episode and scene boundaries even when
  // the uploaded wording has no conventional heading. Long blocks use the
  // source mapper's lossless passage boundaries.
  const starts = manuscript.blocks.filter((block, index) =>
    block.scene_start || block.episode_number !== (manuscript.blocks[index - 1]?.episode_number ?? null))
  let previous = 0
  return [...starts.map(block => block.offset), manuscript.content.length].flatMap((end, index) => {
    const offset = previous
    previous = end
    return scriptSourcePassages(manuscript.content.slice(offset, end)).map(part => ({
      id: `p${offset + part.offset}`, offset: offset + part.offset,
      episode: starts[index - 1]?.episode_number ?? null, text: part.content, source: 'manuscript',
    }))
  })
}

/** Inventory extraction stays one submission until the manuscript itself exceeds
 * a single context. Further cuts are independent slices, never one item each. */
export const designInventorySliceChars = 12_000

export function textSlices(text: string, size = designInventorySliceChars): string[] {
  if (!text) return []
  if (text.length <= size) return [text]
  const slices: string[] = []
  for (let offset = 0; offset < text.length; offset += size) slices.push(text.slice(offset, offset + size))
  return slices
}

export function batchBy<T>(values: readonly T[], max: number, size: (value: T) => number): T[][] {
  const batches: T[][] = []
  let used = 0
  for (const value of values) {
    const weight = size(value)
    if (!batches.length || used + weight > max) { batches.push([]); used = 0 }
    batches.at(-1)!.push(value)
    used += weight
  }
  return batches
}

export function designModelCall(options: DesignRequestOptions, steps: GenerationSteps, namespace: string, label: string, prose = false): ModelCall {
  return async (name, schema, text, sourceChars, validate) => {
    options.assertCurrent()
    const input = { name, text }
    const key = namespace + '/' + hash(input)
    const retryKey = key + '/next'
    const attempt = z.number().int().positive().catch(1).parse(steps.checkpoint.steps[retryKey]?.value)
    const accept = (raw: unknown) => { const value = schema.parse(raw); validate?.(value); return value }
    try {
      return await steps.run(key + '/' + attempt, label, input,
        () => generateStructuredOutput(name, schema, async (prompt, contract) => {
          options.assertCurrent()
          const context = currentModelRequestContext()
          const policy = resolveModelTaskPolicy(name)
          const reasoning = options.fixedThinkingTokens ?? 0
          return withModelRequestContext({ ...context, policy: reasoning ? { ...policy,
            outputTokens: Math.max(policy.outputTokens ?? 0, reasoning + 2048),
            minimumOutputTokens: reasoning + 2048 } : policy,
            resultDetails: { ...context?.resultDetails, request_category: 'targeted', input_source_chars: sourceChars } },
          async () => {
            if (!prose) return options.generate(prompt, contract)
            const content = await options.generate(text)
            // Accept the exact single-field envelope from a provider template
            // that still uses JSON, without another model request.
            const envelope = schema.safeParse(completeStructuredRoot(content, { strictSyntax: true })?.value)
            return JSON.stringify(envelope.success ? envelope.data : { content })
          })
        }, text, { signal: options.signal, validate, retryTransport: false, recoverCompletedSyntax: true,
          recoverUniqueSyntax: true, correctionContext: 'response_only', minimalCorrectionContext: true,
          ...(prose ? { maxAttempts: 1 as const } : {}) }), accept)
    } catch (error) {
      const failure = error as { code?: string; delivery?: string; structuredOutputContract?: string }
      if (failure?.delivery === 'completed' && failure.structuredOutputContract === name &&
          ['model_json_syntax', 'model_field_contract', 'model_business_validation'].includes(failure.code ?? '')) {
        // Validation conclusively rejected the completed output.
        // An explicit resume can generate this unit again in a separate slot.
        steps.retain(retryKey, label, input, attempt + 1, z.number().int().positive().parse)
      }
      throw error
    }
  }
}
