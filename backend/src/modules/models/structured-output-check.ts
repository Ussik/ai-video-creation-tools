import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { StructuredOutputCheck } from '@video-studio/shared/models/text-capabilities'
import { one, now, run, type Model, type Provider } from '../../infrastructure/database/db.js'
import { streamText } from '../../infrastructure/providers/providers.js'
import { structuredOutputStrategy } from '../../infrastructure/providers/text-output-capability.js'
import { decryptKey } from '../../infrastructure/security/secrets.js'
import { initialStructuredOutputRequest } from '../generation/model-output.js'
import { currentModelRequestContext, modelTaskPolicies, withModelRequestContext } from '../generation/model-task-policy.js'

const contractName = 'structured_output_check_v1'
const sample = z.object({ category: z.literal('record'), entries: z.array(
  z.object({ id: z.literal('sample-1'), count: z.literal(2) }).strict(),
).length(1) }).strict()
const instruction = 'Return category record and one entry for sample-1 with integer count 2. This is a synthetic interface check.'

type Connection = Pick<Provider, 'id' | 'base_url' | 'auth_header' | 'auth_prefix' | 'key_ciphertext'>
function configurationHash(model: Model, provider: Connection) {
  return createHash('sha256').update(JSON.stringify([contractName, model.id, model.remote_id, model.protocol, model.settings,
    provider.id, provider.base_url, provider.auth_header, provider.auth_prefix, provider.key_ciphertext])).digest('hex')
}

export function savedStructuredOutputCheck(model: Model, provider: Connection): StructuredOutputCheck | undefined {
  const row = one<{ result: string }>('SELECT result FROM model_structured_output_checks WHERE model_id=? AND configuration_hash=?',
    model.id, configurationHash(model, provider))
  return row && JSON.parse(row.result) as StructuredOutputCheck
}

const checks = new Map<string, Promise<StructuredOutputCheck>>()
export async function checkModelStructuredOutput(model: Model, provider: Provider, signal?: AbortSignal): Promise<StructuredOutputCheck> {
  const hash = configurationHash(model, provider)
  const existing = checks.get(hash)
  if (existing) return existing
  const { mode } = structuredOutputStrategy(model, provider)
  const { contract, prompt } = initialStructuredOutputRequest(contractName, sample, instruction)
  const result = withModelRequestContext({ ...currentModelRequestContext(), policy: { ...modelTaskPolicies.decision, purpose: 'structured_output_check',
    outputTokens: 256, minimumOutputTokens: 64 }, signal }, async () => {
    let status: StructuredOutputCheck['status'] = 'request_failed'
    try {
      const raw = await streamText(model, provider, { prompt, structured_output: contract, exact_output_mode: true },
        target => decryptKey(target.key_ciphertext || null), undefined, signal)
      status = 'format_mismatch'
      if (sample.safeParse(JSON.parse(raw)).success) status = 'passed'
    } catch {
      // A probe timeout is a failed sample and gets the same reviewable status.
    }
    const checked: StructuredOutputCheck = { mode, status, checked_at: now() }
    const currentModel = one<Model>('SELECT * FROM models WHERE id=?', model.id)
    const currentProvider = currentModel && one<Provider>('SELECT * FROM providers WHERE id=?', currentModel.provider_id)
    if (currentModel && currentProvider && configurationHash(currentModel, currentProvider) === hash) {
      run(`INSERT INTO model_structured_output_checks (model_id,configuration_hash,result) VALUES(?,?,?)
        ON CONFLICT(model_id) DO UPDATE SET configuration_hash=excluded.configuration_hash,result=excluded.result`,
      model.id, hash, JSON.stringify(checked))
    }
    return checked
  })
  checks.set(hash, result)
  try { return await result } finally { checks.delete(hash) }
}
