# Source analysis task DAG migration

This change adds a durable, additive ledger for source-analysis work. It is
initialized by the existing `source-model-recovery` path and does not replace
the `script_source_analyses` snapshot, `script_step_checkpoints`, or
`source_model_requests` tables.

## Vertical slice

`source-analysis-task-ledger.ts` persists the first migration boundary.

- `source_revisions` stores immutable extracted text, content hash, parser
  version, locator data, and extraction quality.
- `analysis_runs` stores source revision and configuration/version bindings.
- `analysis_tasks` stores stable keys, input hashes, dependency lists, budgets,
  priorities, leases, and committed result references.
- `model_attempts` and `model_attempt_events` preserve monotonic attempts and
  state history. An `unknown` state is never converted to a retry implicitly.
- `response_artifacts` stores complete or explicitly partial bytes by response
  hash. Complete bytes are locally replayable.
- `validation_reports` binds layered validation data to the exact response
  hash and validator version.
- `analysis_artifacts` can only be committed after a passed validation report,
  with provenance and a lease/version check in one transaction.

The analyzer creates a source revision and a run before queueing. Directory
pages and character discovery/merge tasks are mirrored from the existing
analysis state into `analysis_tasks`. The existing request ledger remains
responsible for provider dispatch and its unknown-result barrier. No paid
provider is called by this slice.

## Known boundaries

The current source workflow still stores its active task execution and
validation state in the legacy analysis snapshot. Event, thread, uncertainty,
and quality tasks are not yet mirrored. `model_attempts`, `response_artifacts`,
`validation_reports`, and `analysis_artifacts` have durable APIs and synthetic
tests, but existing `source_model_requests` are not yet automatically linked
to them, and UI readiness still reads the legacy snapshot. Legacy snapshots
remain readable and are not deleted during this migration.

## Rollout and rollback

Phase A keeps the request/checkpoint recovery tests unchanged and adds ledger
unit tests with synthetic responses and a temporary SQLite database. Phase B
backfills revisions and runs from existing snapshots. Phase C connects
character model attempts, replayable responses, validation, and per-task
artifact commits to the mirrored character tasks, then compares readiness
summaries with the legacy progress view. Later phases migrate the remaining
task kinds. Removing the legacy path requires an explicit consistency
observation period and is outside this PR.

