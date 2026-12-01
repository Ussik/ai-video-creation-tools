import { createHash } from 'node:crypto'
import { modelStepSignal } from './model-execution.js'
import type { GenerationSteps } from '../script/script-generation-steps.js'
import { currentModelRequestContext, reportModelUnitProgress, withModelRequestContext } from './model-task-policy.js'
export type { GenerationSteps } from '../script/script-generation-steps.js'

/** Only complete validated business units become checkpoints. A business
 * merge remains a separate final validation and explicit commit operation. */
export async function executeGenerationUnits<T>(options: {
  identity: unknown; units: readonly string[]; steps: GenerationSteps; signal?: AbortSignal
  label: (id: string) => string
  generate: (id: string, completed: ReadonlyMap<string, T>) => Promise<unknown>
  validate: (value: unknown, id: string) => T
  validateAll?: (values: ReadonlyMap<string, T>) => void
  /** Keep validated siblings when one unit is deterministically blocked. */
  onUnitFailure?: (id: string, error: unknown) => void
  /** A workflow with independent units can persist a transport failure under
   * its unit without clearing that unit's pending dispatch intent. */
  isolateUnitFailure?: (error: unknown) => boolean
  concurrency?: number
  predecessor?: (id: string) => string | undefined
  onProgress?: (completed: number, total: number, active: readonly string[]) => void
}): Promise<Map<string, T>> {
  if (!options.units.length || options.units.some(id => !id.trim()) || new Set(options.units).size !== options.units.length) {
    throw new Error('生成单元必须非空且标识唯一')
  }
  const identity = createHash('sha256').update(JSON.stringify(options.identity)).digest('hex')
  const values = new Map<string, T>()
  const active = new Set<string>()
  const progress = (id: string) => {
    reportModelUnitProgress({ phase_id: identity, label: options.label(active.values().next().value ?? id),
      completed_units: values.size, total_units: options.units.length })
    options.onProgress?.(values.size, options.units.length, [...active])
  }
  const execute = async (id: string) => {
    active.add(id)
    progress(id)
    const stepId = `unit:${identity}:${id}`
    try {
      const value = await options.steps.run<T>(stepId, options.label(id), { identity: options.identity, id }, async () => {
        const context = currentModelRequestContext()
        const work = () => options.generate(id, values)
        return options.validate(await (context ? withModelRequestContext({ ...context, stepId }, work) : work()), id)
      }, value => options.validate(value, id))
      values.set(id, value)
    } catch (error) {
      const failure = error as { retryable?: unknown; name?: string; code?: string; delivery?: string } | null
      const deterministic = failure?.retryable === false && failure.name !== 'AbortError' && failure.delivery !== 'unknown'
        && !/(?:delivery_(?:unknown|pending)|(?:initial|correction)_delivery_pending)$/.test(failure.code || '')
      modelStepSignal(options.signal)?.throwIfAborted()
      if (!options.onUnitFailure || !deterministic && !options.isolateUnitFailure?.(error)) throw error
      options.onUnitFailure(id, error)
    } finally {
      active.delete(id)
    }
    progress(id)
  }
  const signal = modelStepSignal(options.signal)
  if (options.concurrency === undefined && !options.predecessor) {
    for (const id of options.units) {
      signal?.throwIfAborted()
      await execute(id)
    }
  } else {
    const pending = new Set(options.units)
    const running = new Set<Promise<void>>()
    const concurrency = options.concurrency ?? 1
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('生成单元的并发数无效')
    let failure: { error: unknown } | undefined
    while (pending.size || running.size) {
      for (const id of pending) {
        if (failure || signal?.aborted || running.size >= concurrency) break
        const predecessor = options.predecessor?.(id)
        if (predecessor !== undefined && !values.has(predecessor)) continue
        pending.delete(id)
        const work = execute(id).catch(error => { failure ??= { error } }).finally(() => { running.delete(work) })
        running.add(work)
      }
      if (running.size) { await Promise.race(running); continue }
      signal?.throwIfAborted()
      if (failure) throw failure.error
      if (pending.size) throw new Error('生成单元的前置结果尚未完成')
    }
    if (failure) throw failure.error
  }
  signal?.throwIfAborted()
  const ordered = new Map(options.units.filter(id => values.has(id)).map(id => [id, values.get(id)!]))
  options.validateAll?.(ordered)
  return ordered
}
