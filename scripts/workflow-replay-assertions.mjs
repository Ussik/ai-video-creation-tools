import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

/** External fixed inventory. It is intentionally separate from the scenario
 * implementation so deleting a scenario block and its local ID cannot make the
 * strict run pass. */
export function readExpectedInventory() {
  const path = fileURLToPath(new URL('./workflow-replay-expected.json', import.meta.url))
  const value = JSON.parse(readFileSync(path, 'utf8'))
  return { gaps: [...value.gaps], correlation: [...value.correlation] }
}

export function inventoryDiff(expected, actualIds) {
  const expectedCounts = new Map(), actualCounts = new Map()
  for (const id of expected) expectedCounts.set(id, (expectedCounts.get(id) || 0) + 1)
  for (const id of actualIds) actualCounts.set(id, (actualCounts.get(id) || 0) + 1)
  const duplicates = [...new Set([
    ...[...expectedCounts].filter(([, count]) => count > 1).map(([id]) => id),
    ...[...actualCounts].filter(([, count]) => count > 1).map(([id]) => id),
  ])]
  return {
    missing: [...expectedCounts.keys()].filter(id => !actualCounts.has(id)),
    duplicates,
    extra: [...actualCounts.keys()].filter(id => !expectedCounts.has(id)),
  }
}

export function unknownViolations(facts, policy) {
  const list = Array.isArray(facts) ? facts : []
  return {
    unexpected: list.filter(fact => !policy.allowed.has(fact)),
    missing: policy.required.filter(fact => !list.includes(fact)),
  }
}

export function unknownPolicyOk(facts, policy) {
  const violations = unknownViolations(facts, policy)
  return violations.unexpected.length === 0 && violations.missing.length === 0
}

export function forbiddenFacts(facts, forbidden) {
  return (Array.isArray(facts) ? facts : []).filter(fact => forbidden.has(fact))
}

export function businessCodeMatches(actual, expected) {
  return !!actual && actual.statusCode === expected.statusCode && actual.code === expected.code
}

export function countMatches(actual, expected) {
  return actual === expected
}
