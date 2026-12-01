# Script Analysis Recovery and Context Refactor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Make script analysis use bounded context, preserve partial results as first-class state, and let users resume only failed analysis units without repeating successful model work.

**Architecture:** Keep the existing source evidence model and durable checkpoints, then split the runtime contract into independently persisted analysis units. Each unit records its source/version/input identity, result, failure classification, and recovery action. The aggregate analysis derives `partial`, `blocked`, and `ready` states from unit outcomes. Context builders provide the current source window plus a bounded global index and relevant evidence instead of repeatedly sending the full manuscript.

**Tech Stack:** TypeScript, Fastify, SQLite, Zod, React, Vitest, existing model-output checkpoint and Langfuse tracing layers.

**Spec:** This plan implements the user-approved refactor described in the conversation. The required behavior is bounded model context, partial completion, unit-level retry, explicit failure reasons, and resumable UI behavior.

## Global Constraints

- Preserve existing successful source sections, story results, evidence IDs, and model-request uncertainty barriers.
- Do not rewrite or invalidate unrelated uncommitted work already present in the working tree.
- A retry must reuse the same source version and unit identity, and must not resend a request whose provider outcome is still unknown.
- Existing callers that expect a single source-analysis status continue to receive a compatible aggregate status while richer unit details are added.
- No silent truncation of source facts or model output.

## Review Focus

- A long manuscript must produce bounded per-request input metadata and no full-source repetition for page-level extraction.
- A run with successful and failed units must expose partial results and retry only failed units.
- An invalid JSON response must preserve the raw/checkpoint evidence and classify the unit as format failure.
- A changed source version or model configuration must invalidate stale unit reuse safely.
- An unknown provider outcome must remain blocked from automatic resubmission and show an explicit recovery action.

### Task 1: Establish the unit-level source-analysis contract

**Files:**
- Modify: `packages/shared/src/script/script-source-document.ts`
- Modify: `backend/src/modules/script/script-source-checkpoints.ts`
- Modify: `backend/src/modules/script/script-source-runtime-events.ts`
- Test: `backend/test/script-source-analysis-units.test.ts`

**Interfaces:**
- Produces `SourceAnalysisUnit`, `SourceAnalysisUnitStatus`, and aggregate status helpers consumed by backend and web code.
- Produces stable unit identity fields for source version, configuration hash, unit key, input hash, result, failure, and recovery action.

- [ ] Add the unit and aggregate types with backward-compatible optional fields.
- [ ] Add tests for deriving `partial`, `blocked`, `ready`, and `failed` from mixed unit states.
- [ ] Add checkpoint serialization tests covering old snapshots without unit data.
- [ ] Run the focused unit test file and the existing source checkpoint tests.

### Task 2: Bound extraction context and persist unit outcomes

**Files:**
- Modify: `backend/src/modules/script/script-source-map.ts`
- Modify: `backend/src/modules/script/script-source-analysis.ts`
- Modify: `backend/src/modules/script/script-source-map-output.ts`
- Modify: `backend/src/modules/script/script-source-story-progress.ts`
- Test: `backend/test/script-source-analysis-units.test.ts`
- Test: `backend/test/script-source-map-output.test.ts`

**Interfaces:**
- Consumes the unit contract from Task 1.
- Produces bounded context builders and persisted unit transitions used by retry and public status endpoints.

- [ ] Separate source-window input from global context input and cap each with explicit character/token budgets.
- [ ] Make page extraction use the current window, adjacent evidence, and a compact accepted index by default.
- [ ] Persist a unit as succeeded immediately after validation and as failed with its exact failure class and checkpoint reference.
- [ ] Ensure one failed unit does not stop independent units whose dependencies are satisfied.
- [ ] Add tests for bounded context size, partial persistence, invalid JSON classification, and dependency ordering.
- [ ] Run focused source map, model-output, and source-analysis tests.

### Task 3: Add unit-level recovery without duplicate dispatch

**Files:**
- Modify: `backend/src/modules/script/script-source-recovery.ts`
- Modify: `backend/src/modules/script/source-request-recovery-admission.ts`
- Modify: `backend/src/modules/script/script-source-analysis.ts`
- Modify: `backend/src/modules/script/script-source-documents.ts`
- Test: `backend/test/source-request-recovery-workflow.test.ts`
- Test: `backend/test/script-source-analysis-units.test.ts`

**Interfaces:**
- Consumes failed-unit records and aggregate status from Tasks 1 and 2.
- Produces recovery details with `failed_unit_keys`, `retryable_unit_keys`, `unknown_unit_keys`, and an explicit next action.

- [ ] Return the failed unit list and human-readable cause from the existing analysis status endpoint.
- [ ] Implement retry of only retryable failed units while preserving successful units and their hashes.
- [ ] Route saved complete responses through local validation before making a new model call.
- [ ] Block automatic retry for unknown provider outcomes and require the existing recovery/confirmation path.
- [ ] Add tests proving successful units are not regenerated and stale source/configuration snapshots are rejected.
- [ ] Run all focused recovery and source-analysis tests.

### Task 4: Expose partial and resumable states in the script UI

**Files:**
- Modify: `web/src/features/script/ScriptSourceAnalysisView.tsx`
- Modify: `web/src/features/script/ScriptSourceRequestRecovery.tsx`
- Modify: `web/src/features/script/ScriptDirectorPanel.tsx`
- Modify: `packages/shared/src/script/script-activity-types.ts`
- Test: `web/test/script-source-request-recovery.test.tsx`
- Test: `web/test/script-source-analysis-view.test.tsx`

**Interfaces:**
- Consumes public unit status and recovery details from Task 3.
- Produces visible counts, failed-unit details, and a continue action that targets only retryable units.

- [ ] Show completed, running, failed, blocked, and waiting-for-confirmation counts.
- [ ] Show the exact failed unit, failure class, and whether a saved response exists.
- [ ] Label the primary action according to the recovery action instead of always presenting whole-analysis retry.
- [ ] Preserve source viewing and existing attachment controls during analysis.
- [ ] Add UI tests for mixed success/failure state and unknown-result recovery.
- [ ] Run focused UI tests and the existing source recovery suite.

### Task 5: Align Langfuse and operational diagnostics

**Files:**
- Modify: `backend/src/infrastructure/observability/langfuse-tracing.ts`
- Modify: `backend/src/infrastructure/observability/model-results.ts`
- Modify: `docs/langfuse-observability.md`
- Test: `backend/test/langfuse-tracing.test.ts`

**Interfaces:**
- Consumes unit keys and failure classifications from the analysis runtime.
- Produces root metadata with aggregate status plus per-unit failure and retry diagnostics.

- [ ] Attach unit key, source window bounds, input size, retry count, and failure class to each relevant observation.
- [ ] Keep root `incomplete_children` semantics separate from aggregate business status.
- [ ] Add tests proving a completed root can have partial business results and that unknown outcomes remain visible.
- [ ] Update the Langfuse documentation with the new interpretation of root and unit status.
- [ ] Run the focused tracing tests.

### Task 6: Full verification and change review

**Files:**
- Modify only files required by Tasks 1–5.

- [ ] Run the focused backend and web suites.
- [ ] Run the project typecheck/build commands available in the repository.
- [ ] Run `git diff --check`.
- [ ] Review the diff against the pre-existing dirty working tree and confirm unrelated changes were not altered.
- [ ] Manually verify one mixed-success recovery flow against the local UI and Langfuse if the local services are available.
