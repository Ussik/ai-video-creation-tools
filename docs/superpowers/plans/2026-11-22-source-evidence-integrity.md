# Source Evidence Integrity Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Prevent source-map analysis from failing on duplicate supporting evidence while preserving evidence meaning and retaining strict source validation.

**Architecture:** Canonicalize only lossless duplicate evidence references before semantic validation. Tighten the structured-output contract and prompt so models emit unique supporting IDs. Add focused regression tests around the map validator and output contract.

**Tech Stack:** TypeScript, Zod, Node test runner.

**Spec:** `docs/script-agent-workflow.md`

## Global Constraints

- Main evidence remains authoritative.
- Supporting evidence cannot duplicate the main evidence or itself.
- Invalid source coordinates still fail validation.
- Existing saved artifacts and recovery boundaries remain intact.

## Review Focus

- Repeated supporting IDs are reduced deterministically.
- Supporting IDs equal to the primary ID are removed without changing the primary evidence.
- Empty supporting evidence is omitted.
- Invalid coordinates continue to fail.
- Existing legacy map output remains readable.

### Task 1: Canonicalize evidence references

**Files:**
- Modify: `backend/src/modules/script/script-source-map.ts`
- Test: `backend/test/script-source-map.test.ts`

- [ ] Add a canonicalizer that preserves the first supporting ID occurrence and removes the primary ID from supporting references.
- [ ] Apply it at the map validation boundary before evidence location checks.
- [ ] Add regression tests for both duplicate forms and assert the canonical result.
- [ ] Run the focused map tests.

### Task 2: Tighten the model contract

**Files:**
- Modify: `backend/src/modules/script/script-source-map.ts`
- Modify: `backend/src/modules/script/script-source-map-output.ts`
- Test: `backend/test/script-source-map.test.ts`

- [ ] Keep the input schema backward-compatible while making the generation instruction explicit about uniqueness.
- [ ] Update the generation instruction to select stable IDs and emit each supporting ID at most once.
- [ ] Verify existing fixtures and focused tests.
