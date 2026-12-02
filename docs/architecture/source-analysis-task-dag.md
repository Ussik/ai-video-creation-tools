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
pages are mirrored from the existing analysis state into `analysis_tasks` and
are now the Phase D-1 vertical slice together with the `overview` story task.
Timeline/event tasks are the Phase D-2 vertical slice. Thread and uncertainty
tasks are the Phase D-3 vertical slice. Fact verification and supplement tasks
are the Phase D-4 vertical slice. These task kinds keep
versioned task inputs, create a ledger attempt before a model call, and carry
the attempt through the existing `sourceModelRecovery`
dispatch callback. Provider request identity, source scope/request key,
delivery, and response key remain owned by `source_model_requests`; the
checkpoint remains the compatibility snapshot and recovery boundary. Complete
bytes become response artifacts and pass through syntax, evidence, and domain
reports before a lease-checked artifact commit. A completed response with an
exact source revision, task key, and normalized request hash is linked to a
continuation task and replayed locally.

## Known boundaries

The current source workflow still stores its active task execution and
validation state in the legacy analysis snapshot. Phase D-1 closes the durable
loop for `overview` and `directory:*` tasks. Phase D-2 closes it for
`timeline:*` event tasks, including the evidence-first local event projection
path. Phase D-3 closes the durable loop for `threads:*` and `uncertainties:*`,
including evidence expansion, cross-range transfer, and local correction
identities. `characters:*` and `characters_merge:*` retain the Phase C
implementation and behavior. Phase D-4 closes the durable loop for
`fact_verify:*` and `fact_supplement:*` tasks. Fact supplements remain
admissible only for verified source gaps and cannot overwrite fact verification
artifacts. Legacy snapshots and `source_model_requests` remain readable and
continue as fallback and consistency-observation boundaries. No legacy path is
removed in this phase.

## Rollout and rollback

Phase A keeps the request/checkpoint recovery tests unchanged and adds ledger
unit tests with synthetic responses and a temporary SQLite database. Phase B
backfills revisions and runs from existing snapshots. Phase C migrated the
character-task vertical slice. Phase D-1 migrated overview and directory pages
using the same ledger and kept the old snapshot as the fallback. Phase D-2
migrates timeline/event tasks using the same ledger and keeps the old snapshot
as the fallback. Phase D-3 migrates threads and uncertainties using the same
ledger while retaining their snapshot fallback. Phase D-4 migrates fact
verification and supplements using the same ledger while retaining legacy fact
snapshots and source request recovery. Removing the
legacy path requires an explicit consistency observation period and is outside
this PR.

## Phase E observation and consistency audit

The internal `readSourceAnalysisConsistency(projectId, runId)` helper reads
SQLite in a single transaction. It reports task and artifact counts alongside
the snapshot for the exact run. The active legacy snapshot, checkpoints, and
`source_model_requests` still drive execution and recovery.

| Legacy observation | Ledger comparison |
| --- | --- |
| Directory index below `completed_chunks` | Compare to `ready` with a current committed artifact |
| Directory candidate or saved response | Candidate bytes are visible before artifact commit |
| Story task result, including fact batches | Compare to `ready` with a current committed artifact |
| Unknown delivery checkpoint | Compare to task and attempt state and count request blockers separately |
| Saved response, running, failure, or blocked story task | Report the checkpoint and execution status alongside the ledger status |
| Final story with compacted task checkpoints | Compare run status and directory progress. Per-task story comparison is unavailable |

Current artifact counts follow `result_artifact_id`. Historical artifact counts
include superseded results. Readiness applies to registered tasks. A finalized
snapshot can contain work that never registered a task, and optional task kinds
can be absent. Legacy snapshots can also be replaced by newer runs. A missing
counterpart is reported explicitly. Payload equivalence, validation decisions,
lease ownership, normalization, and quality-review progress have no complete
cross-store mapping. Legacy and ledger writes can become visible at different
points in an active run.

The helper reports unresolved ledger attempts and legacy request blockers
independently because the same dispatch can appear in both stores. The request
blocker reader excludes accepted background responses with a recoverable
provider identity. Use the existing recovery APIs to decide what can resume.

The synthetic extraction retry finishes with a ready legacy snapshot while
the continued directory and event fact verification tasks lack current
artifacts. It exposes the directory mismatch and missing ledger readiness
without changing the published story. Ready status mirrored from a snapshot
can also lack a committed artifact. The audit flags that condition per task.
The lease test confirms a superseded worker cannot commit once a successor
takes over. The current commit check compares owner and lease version.
Elapsed wall-clock expiry before takeover appears as an audit diagnostic on
running or validating tasks.

`readSourceAnalysisAttemptTrace(projectId, attemptId)` resolves the origin
run and task through SQLite relations and exposes persisted source scope,
request key, dispatch request ID, and response key when available. The
`provider_request_id` column carries the dispatch callback's local request
identity in the synthetic transport. Local and
replayed responses can lack a dispatch identity. Langfuse records an opaque
task and request reference with sampling and delivery handled separately.
Phase E verifies local correlation with synthetic dispatches. Live Langfuse
export, process restarts against real providers, and sustained parity on
production snapshots still need operational observation before a cutover.

## Verification

Synthetic temporary-SQLite ledger tests cover fact verification and supplement
completion with evidence gating, thread and uncertainty task completion and
cross-run replay, timeline task completion,
cross-run replay, task input versions, attempt numbering, provider identity
linkage, complete and partial responses, validation failure followed by a new
validator version, unknown dispatch protection, sibling isolation, and expired
lease rejection. The focused ledger, source-story, and source request recovery
workflow suites, backend TypeScript build, and `git diff --check` are the
verification targets for this PR.

Phase E's focused run covers 249 tests, with 232 passing and 17 failing.
The same set on base `5669567e3b8b762112407e80383e4ba51405ab98` has 227
passes and the same 17 failures across 244 tests. All five new
consistency tests pass. The backend TypeScript build and `git diff --check`
also pass.

The existing `source-model-recovery` suite has three failures and
`source-story-dispatch` has two failures. Both sets reproduce on the Phase C
baseline `b212622c646c2aba6f43cc540fab806233652b80` and are retained as
baseline failures. The broader source-analysis control and extraction suites
also retain their pre-existing failures on that same baseline. The legacy
`script-source-part-candidate-recovery` suite has five baseline failures on
that commit, all in old snapshot candidate replay cases.

When fact checkpoints appear before the planned story tasks in a saved
snapshot, plan matching skips those independently scheduled entries. This
preserves the selected fact batch's retry round and keeps its replacement
request distinct from the original completed response. The explicit retry
test completes on the requested run with `automatic_retry_attempt` at 0.
All 13 `script-source-analysis-no-review-gate` tests pass on Phase D-4 and the
D-3 base `8796963ebd1db2d5d1908005e5d0c3fb490e65f2`.
