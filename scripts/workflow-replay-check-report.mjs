#!/usr/bin/env node
/**
 * Compare a gaps/correlation report with the expected fixed outcome. It is used
 * by the copy-paste acceptance commands so an expected red is asserted by exact
 * exit code plus exact failed/missing IDs, not by `|| true`.
 *
 * Usage:
 *   node scripts/workflow-replay-check-report.mjs <report.json> <failed-csv|-> <missing-csv|-> [--unsupported]
 */
import { readFileSync } from 'node:fs'

const [reportPath, failedCsv, missingCsv, ...flags] = process.argv.slice(2)
if (!reportPath) {
  console.error('usage: workflow-replay-check-report.mjs <report.json> <failed-csv|-> <missing-csv|-> [--unsupported]')
  process.exit(2)
}
const split = value => !value || value === '-' ? [] : value.split(',').filter(Boolean)
const expectedFailed = split(failedCsv).sort()
const expectedMissing = split(missingCsv).sort()
let report
try { report = JSON.parse(readFileSync(reportPath, 'utf8')) } catch (error) {
  console.error(`cannot parse ${reportPath}: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
const isCorrelation = Array.isArray(report.checks)
const actualFailed = (isCorrelation ? report.checks.filter(check => check.verdict === 'fail').map(check => check.id) : report.failed || []).sort()
const actualMissing = (isCorrelation ? report.inventory?.missing : report.missing) || []
const problems = []
const same = (left, right) => left.length === right.length && left.every((value, index) => value === right[index])
if (!same(actualFailed, expectedFailed)) problems.push(`failed expected=${expectedFailed.join(',') || '-'} actual=${actualFailed.join(',') || '-'}`)
if (!same([...actualMissing].sort(), expectedMissing)) problems.push(`missing expected=${expectedMissing.join(',') || '-'} actual=${[...actualMissing].sort().join(',') || '-'}`)
if (isCorrelation && report.inventory) {
  if ((report.inventory.duplicates || []).length) problems.push(`duplicates=${report.inventory.duplicates.join(',')}`)
  if ((report.inventory.extra || []).length) problems.push(`extra=${report.inventory.extra.join(',')}`)
}
if (flags.includes('--unsupported')) {
  if (report.supported !== false) problems.push('expected supported=false')
} else if (report.supported === false) problems.push('unexpected supported=false')
if (problems.length) {
  console.error(problems.join('\n'))
  process.exit(1)
}
console.log(JSON.stringify({ ok: true, failed: actualFailed, missing: actualMissing, unsupported: report.supported === false }))
