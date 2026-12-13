#!/usr/bin/env node
/**
 * Compare a gaps/correlation report with the expected fixed outcome. It is used
 * by the copy-paste acceptance commands so an expected red is asserted by exact
 * exit code plus exact failed/missing IDs, not by `|| true`.
 *
 * It also checks the complete ID inventory, duplicates, extra IDs and
 * contradictions between the report's summary fields and its records/checks.
 *
 * Usage:
 *   node scripts/workflow-replay-check-report.mjs <report.json> <failed-csv|-> <missing-csv|-> [--unsupported]
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { inventoryDiff, readExpectedInventory } from './workflow-replay-assertions.mjs'

const [reportPath, failedCsv, missingCsv, ...flags] = process.argv.slice(2)
if (!reportPath) {
  console.error('usage: workflow-replay-check-report.mjs <report.json> <failed-csv|-> <missing-csv|-> [--unsupported]')
  process.exit(2)
}
const split = value => !value || value === '-' ? [] : value.split(',').filter(Boolean)
const sorted = values => [...values].sort()
const same = (left, right) => left.length === right.length && left.every((value, index) => value === right[index])
const expectedFailed = sorted(split(failedCsv))
const expectedMissing = sorted(split(missingCsv))
let report
try { report = JSON.parse(readFileSync(reportPath, 'utf8')) } catch (error) {
  console.error(`cannot parse ${reportPath}: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
if (flags.includes('--unsupported')) {
  if (report.supported !== false) { console.error('expected supported=false'); process.exit(1) }
  console.log(JSON.stringify({ ok: true, unsupported: true, failed: [], missing: [] }))
  process.exit(0)
}
const manifest = readExpectedInventory()
const isCorrelation = Array.isArray(report.checks)
const expectedIds = isCorrelation ? manifest.correlation : manifest.gaps
const records = isCorrelation ? report.checks : Array.isArray(report.records) ? report.records : []
const actualIds = records.map(record => record.id)
const computed = inventoryDiff(expectedIds, actualIds)
const actualFailed = sorted(records.filter(record => record.verdict === 'fail').map(record => record.id))
const missingVerdicts = isCorrelation ? [] : records.filter(record => record.verdict === 'missing').map(record => record.id)
const actualMissing = sorted([...new Set([...computed.missing, ...missingVerdicts])])
const problems = []
if (computed.missing.length) problems.push(`inventory missing=${computed.missing.join(',')}`)
if (computed.duplicates.length) problems.push(`inventory duplicates=${computed.duplicates.join(',')}`)
if (computed.extra.length) problems.push(`inventory extra=${computed.extra.join(',')}`)
if (!same(actualFailed, expectedFailed)) problems.push(`failed expected=${expectedFailed.join(',') || '-'} actual=${actualFailed.join(',') || '-'}`)
if (!same(actualMissing, expectedMissing)) problems.push(`missing expected=${expectedMissing.join(',') || '-'} actual=${actualMissing.join(',') || '-'}`)
if (report.inventory) {
  if (!same(sorted(report.inventory.missing || []), sorted(computed.missing))) problems.push('report.inventory.missing contradicts records')
  if (!same(sorted(report.inventory.duplicates || []), sorted(computed.duplicates))) problems.push('report.inventory.duplicates contradicts records')
  if (!same(sorted(report.inventory.extra || []), sorted(computed.extra))) problems.push('report.inventory.extra contradicts records')
}
if (!isCorrelation) {
  if (!same(sorted(report.failed || []), actualFailed)) problems.push('report.failed contradicts records')
  if (!same(sorted(report.missing || []), actualMissing)) problems.push('report.missing contradicts records')
  if (report.total !== undefined && report.total !== records.length) problems.push('report.total contradicts records')
  if (report.passed !== undefined && report.passed !== records.filter(record => record.verdict === 'pass').length) problems.push('report.passed contradicts records')
}
if (report.supported === false) problems.push('unexpected supported=false')
if (problems.length) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log(JSON.stringify({ ok: true, failed: actualFailed, missing: actualMissing, unsupported: report.supported === false }))
