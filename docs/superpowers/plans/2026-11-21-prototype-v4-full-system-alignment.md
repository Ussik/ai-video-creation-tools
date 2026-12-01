# Prototype v4 Full System Alignment Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Align every implemented workspace in the React video studio with the 15-screen video-studio-system-prototype-v4 reference while preserving existing API and editing behavior.

**Architecture:** Keep the current React/Mantine feature components and API contracts. Consolidate prototype visual tokens and page-specific layout overrides in the existing workspace style layers, then adjust shared navigation and page composition only where the reference requires a different structure. Use the prototype HTML as the visual specification and the current App/workspace components as the behavior source.

**Tech Stack:** React 19, TypeScript, Mantine, CSS, Vite.

**Spec:** `/Users/caoyanzu/Library/Application Support/orca/chat-scratch/85a31517fad8555ea54c4cd40856c44a/video-studio-system-prototype-v4.html`

## Global Constraints

- Preserve existing project, asset, generation, script, canvas, speech, storyboard and export behavior.
- Keep the existing React/Mantine stack.
- Match the prototype's graphite dark surfaces, blue accent, compact icon rail, 65px workspace header and responsive breakpoints.
- Keep the light theme available through the existing theme toggle.
- Avoid placeholder controls or dead navigation entries.

## Review Focus

- Project home must keep the asymmetric featured-card layout and continue-creation rows.
- Every prototype page must remain reachable through existing project navigation and menus.
- Empty, loading and error states must retain readable contrast in both themes.
- Project switching must keep the selected workspace and clear stale page-local state.
- Canvas, speech and final-cut pages must preserve editing state while their chrome changes.

### Task 1: Global shell and project home

**Files:**
- Modify `web/src/styles/premium-workspaces.css`
- Modify `web/src/styles/project-workspaces.css`
- Modify `web/src/features/projects/project-home.css`

Align the rail, project header, home title/tools, featured project grid, cover overlays and continue-creation rows with the prototype.

### Task 2: Global-center pages

**Files:**
- Modify `web/src/styles/premium-workspaces.css`
- Modify `web/src/features/assets/asset-library.css`
- Modify `web/src/features/jobs/task-records.css`
- Modify `web/src/features/models/*.css`
- Modify `web/src/features/skills/skills-center.css`

Align assets, jobs, models and skills page shells, tabs, filters, list/card proportions, inspector panels and empty states.

### Task 3: Script and visual workspaces

**Files:**
- Modify `web/src/styles/project-workspaces.css`
- Modify `web/src/features/script/*.css`
- Modify `web/src/features/visuals/*.css`

Align creative brief, source analysis, script director, script editor and visual settings layouts with the prototype's split panes and local headers.

### Task 4: Storyboard, canvas, speech and delivery workspaces

**Files:**
- Modify `web/src/features/storyboard/*.css`
- Modify `web/src/features/canvas/project-canvas.css`
- Modify `web/src/features/speech/speech-studio.css`
- Modify `web/src/features/final-cut/*.css`

Align storyboard planning, shot management, workflow canvas, speech studio, independent cut and storyboard cut surfaces without changing editing operations.

### Task 5: Verification

- Run `npm run build`.
- Run `npm run check`.
- Run targeted web tests for project home, assets, jobs, canvas, speech and final cut.
- Inspect dark and light theme screenshots at desktop and narrow widths when the local server is available.
