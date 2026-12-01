# Script Analysis Evidence Matching Refactor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans.

**Goal:** Make screenplay character coverage evidence-based and punctuation-independent, then make checkpoint retry reuse saved valid answers and retry only the failed character batch.

**Architecture:** Preserve the original directory label for display and derive identity mentions from directory evidence rather than delimiter-specific parsing. Match a model character card against all identity mentions using normalized names, source-section evidence, and one-card ownership. Keep existing unknown-request barriers and checkpoint lineage.

**Tech Stack:** TypeScript, Zod, SQLite-backed source analysis, Node test runner.

**Spec:** User-approved redesign described in the conversation on 2026-11-28.

## Global Constraints

- Preserve original source text and all existing completed analysis results.
- Keep dispatched or unknown provider requests protected from duplicate dispatch.
- Retire only local unsent recovery permits.
- Do not add a new model request when local validation can settle the saved response.
- Keep tests isolated from the real `data/studio.db`.

## Review Focus

- Directory labels with full-width parentheses, corner brackets, book-title brackets, slash, comma, and explanatory suffixes.
- One model card containing multiple directory mentions.
- Two separate model cards containing names that appear in one directory label.
- Alias evidence spread across multiple source sections.
- Saved character responses that can pass after local validation without another model request.

### Task 1: Evidence-based directory identity matching

**Files:**
- Modify `backend/src/modules/script/script-source-character-evidence.ts`
- Modify `backend/src/modules/script/script-source-story-parts.ts`
- Test existing character evidence and character-part tests

**Interfaces:**
- Keep `coversDirectoryName` as the caller-facing predicate, but make it delimiter-independent.
- Preserve the original directory label and use source evidence to derive identity mentions.

- [ ] Add failing tests for `黑水龙王/九门尸魁（幕后大Boss）`, `「」`, `《》`, comma explanation, and separate-card rejection.
- [ ] Implement identity mention extraction using normalized source evidence, without hard-coding one bracket style.
- [ ] Run focused character tests and verify they pass.

### Task 2: Machine-readable character coverage failures

**Files:**
- Modify `backend/src/modules/script/script-source-story-parts.ts`
- Modify `backend/src/modules/script/script-source-story-progress.ts`
- Test `backend/test/script-source-part-candidate-recovery.test.ts`

**Interfaces:**
- Persist `sourceCoverageIssue.missing_names` and task key as the retry contract.
- Use structured failure fields for retry classification, with legacy message fallback only for old snapshots.

- [ ] Add a test proving the missing identity list survives persistence and is independent of localized error wording.
- [ ] Replace message-only retry recognition with structured issue recognition.
- [ ] Run the focused recovery test.

### Task 3: Local revalidation before model dispatch

**Files:**
- Modify `backend/src/modules/script/script-source-analysis.ts`
- Modify `backend/src/modules/script/script-source-documents.ts`
- Test `backend/test/script-source-analysis-control.test.ts`

**Interfaces:**
- The retry endpoint revalidates the saved character candidate with the current evidence matcher before creating a successor run.
- A saved candidate that passes is committed locally and unblocks dependent tasks without a provider call.

- [ ] Add a regression fixture containing the saved `characters:0` candidate and assert zero new model calls when valid.
- [ ] Implement local candidate promotion and dependency unblocking.
- [ ] Run focused control and recovery tests.

### Task 4: Targeted retry context

**Files:**
- Modify `backend/src/modules/script/script-source-story-parts.ts`
- Modify `backend/src/modules/script/script-source-evidence-input.ts`
- Test `backend/test/script-source-part-candidate-recovery.test.ts`

**Interfaces:**
- A failed character task receives only its target entries, missing mentions, and required evidence units.
- Completed tasks remain reusable and are excluded from the retry payload.

- [ ] Add a test asserting retry context excludes unrelated completed batches and full-source payloads.
- [ ] Implement targeted context construction.
- [ ] Run focused tests and verify the request ledger contains one targeted request.

### Task 5: Regression and compatibility verification

- [ ] Run backend build and shared build.
- [ ] Run source-analysis recovery and character tests.
- [ ] Run `git diff --check`.
- [ ] Confirm no test server or port was started by verification commands.
