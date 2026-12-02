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
analysis state into `analysis_tasks`. Character tasks now keep versioned task
inputs, create a ledger attempt before their model call, and carry the attempt through the
existing `sourceModelRecovery` dispatch callback. Provider request identity,
source scope/request key, delivery, and response key remain owned by
`source_model_requests`. Complete bytes become response artifacts and pass
through syntax, evidence, and domain reports before a lease-checked artifact
commit. A completed response with an exact source revision, task key, and
normalized request hash is linked to a continuation task and replayed locally.

## Known boundaries

The current source workflow still stores its active task execution and
validation state in the legacy analysis snapshot. This Phase C slice only
closes the loop for `characters:*` and `characters_merge:*`. Directory,
event, thread, uncertainty, and fact-verification tasks remain on the old
execution path. Legacy snapshots remain readable and are not deleted during
this migration.

## Rollout and rollback

Phase A keeps the request/checkpoint recovery tests unchanged and adds ledger
unit tests with synthetic responses and a temporary SQLite database. Phase B
backfills revisions and runs from existing snapshots. Phase C is this
character-task vertical slice. It connects model attempts, provider identity,
replayable responses, layered validation, and per-task artifact commits while
leaving the old snapshot as the fallback. Later phases migrate the remaining
task kinds. Removing the legacy path requires an explicit consistency
observation period and is outside this PR.

## Verification

Synthetic temporary-SQLite ledger tests cover task input versions, attempt
numbering, provider identity linkage, complete and partial responses, validation
failure followed by a new validator version, cross-run response replay, unknown
dispatch protection, and expired lease rejection. The focused ledger, source
story-parts, and source request recovery workflow suites pass, along with the
backend TypeScript build and `git diff --check`.

The existing `source-model-recovery` suite has three failures and
`source-story-dispatch` has two failures. Both sets reproduce on a clean
worktree at main commit `7a51de0`.
