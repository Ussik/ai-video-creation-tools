import { AsyncLocalStorage } from 'node:async_hooks'
import type { OperationDomain } from './operation-correlation.js'

/** A request-scoped safe identity. It never contains prompts, content or
 * provider payloads. */
export type ActiveOperationCorrelation = Readonly<{
  id: string
  projectId?: string
  domain: OperationDomain
  stage?: string
  operationId?: string
  roundKind?: 'business' | 'subtask' | 'recovery'
  parentId?: string
}>

const storage = new AsyncLocalStorage<ActiveOperationCorrelation>()

export const currentOperationCorrelation = () => storage.getStore()

export function withOperationCorrelation<T>(value: ActiveOperationCorrelation, work: () => T): T {
  return storage.run(value, work)
}
