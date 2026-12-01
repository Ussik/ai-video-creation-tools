# Script Analysis Latency Optimization Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use native execution in the current session.

**Goal:** Reduce script-analysis latency and model rework while preserving durable checkpoints, evidence validation, and safe retry behavior.

**Architecture:** Keep the existing LangGraph/checkpoint pipeline. Make evidence packages the default input for long-story synthesis, bound generated list sizes from verified directory facts, and run independent story tasks through the existing bounded scheduler. Preserve full-source access only for tasks that require a global decision.

**Tech Stack:** TypeScript, LangGraph, Zod, SQLite checkpoints, Langfuse request observations, Node test runner.

**Spec:** `docs/superpowers/plans/2026-11-28-script-analysis-latency-optimization.md`

## Global Constraints

- Preserve exact source coordinates and existing checkpoint identities.
- Never re-dispatch an accepted or unknown provider request automatically.
- Keep old `story_work` plans resumable.
- Keep model output validation authoritative.

## Review Focus

- Long source tasks must not include the full manuscript when a verified evidence package is sufficient.
- A failed local repair must preserve the original candidate and retry only its task.
- Independent timeline, thread, uncertainty, and character batches must not wait on unrelated batches.
- Existing short-source and legacy checkpoints must continue to validate.
- Langfuse must report source character counts and request categories for the reduced inputs.

### Task 1: Bound evidence packages

**Files:**
- Modify: `backend/src/modules/script/script-source-evidence-input.ts`
- Modify: `backend/src/modules/script/script-source-story-plan.ts`
- Test: `backend/test/source-evidence-optimization.test.ts`

- [ ] Add a deterministic evidence-range budget based on section boundaries and adjacent evidence.
- [ ] Split oversized targeted ranges at section boundaries while retaining the task's section IDs and expansion path.
- [ ] Verify long character, thread, and uncertainty tasks stay below the budget and preserve source coordinates.

### Task 2: Use bounded evidence for long synthesis

**Files:**
- Modify: `backend/src/modules/script/script-source-story-parts.ts`
- Test: `backend/test/script-source-story-density.test.ts`

- [ ] Route long extraction tasks through bounded evidence packages by default.
- [ ] Keep overview on compact directory facts plus explicit expansion when the directory is insufficient.
- [ ] Keep legacy saved plans on their existing input strategy.
- [ ] Verify request input size and exact reuse of completed tasks.

### Task 3: Reduce correction round trips

**Files:**
- Modify: `backend/src/modules/script/script-source-story-parts.ts`
- Modify: `backend/src/modules/generation/source-output-normalization.ts`
- Test: `backend/test/source-output-normalization.test.ts`

- [ ] Normalize known wrapper and array encodings locally before model correction.
- [ ] Keep semantic and evidence failures as validation failures with task-local checkpoints.
- [ ] Verify malformed syntax does not trigger a full task redispatch.

### Task 4: Verify end-to-end latency signals

**Files:**
- Modify: `docs/langfuse-observability.md`
- Test: `backend/test/script-source-analysis-paging.test.ts`

- [ ] Add assertions for request category and source-character telemetry on bounded tasks.
- [ ] Run focused backend and frontend recovery suites, then the production build.
- [ ] Compare the new Trace against the 15-minute baseline by wall time, request count, and largest input.
