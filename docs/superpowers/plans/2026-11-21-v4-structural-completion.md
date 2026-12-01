# V4 Structural Completion Implementation Plan

> **For agentic workers:** The user approved completing every confirmed prototype gap. Execute independent file groups in parallel and continue through browser acceptance; do not pause for another plan approval.

**Goal:** Implement the approved V4 page composition and workbench structure throughout the current system.

**Architecture:** Reuse React/Mantine feature components and their save, validation, recovery, and confirmation handlers. Add page presentations to existing modal workspaces, a shared project navigation, and a docked director alongside the script editor. Keep canvas-specific tools available.

**Tech Stack:** React 19, Mantine 9, TypeScript, Vite, CSS, React Flow, Tiptap.

**Spec:** `video-studio-system-prototype-v4.html` in this chat's scratch directory; readable local reference `/tmp/video-v4-readable.html`. The 2026-11-20 implementation supplied the visual foundation; this plan completes the missing structure.

## Global Constraints

- Preserve current data contracts, generation triggers, paid-request guards, save/recovery logic, and preexisting uncommitted work.
- Use existing Mantine components and graphite/project-blue tokens; dark/light and narrow layouts must work.
- Do not add prototype example records, fake state, unsupported backend actions, or unnecessary secondary labels.
- No commits, pushes, deployments, or backend changes for this UI task.
- Baseline frontend and tests copied to `/tmp/video-v4-structural-baseline`.

## Review Focus

- Switching workspaces must respect unsaved editor, voice, model, and cut changes and must preserve running director conversations.
- Zero, one, and many records must have working layouts; long titles, code, and error details must remain readable.
- Long modal bodies scroll independently while confirmation actions stay reachable; nested dialogs preserve focus/stacking.
- Three-column workbenches collapse into usable panels on narrow screens without hiding essential operations.
- Existing recovery, pagination, bulk actions, model configuration and inheritance controls remain reachable after layout changes.

### Task 1: Model and skills systems

**Files:** `features/models/ModelSettings.tsx`, model CSS; `features/skills/SkillsCenter.tsx`, skills CSS.

- [x] Implement provider/model/details columns with all current model options and defaults.
- [x] Implement skill classification navigation and compact browsing without removing installed/discovery/default capabilities.
- [x] Bound skill/repository dialogs with fixed actions and verify existing related tests.

### Task 2: Tasks and shots

**Files:** `features/jobs/TaskRecords.tsx`, task CSS/details; `features/storyboard/ShotManager.tsx`, shot CSS.

- [x] Add real task summary, selected-record list and detail inspector with current recovery controls.
- [x] Replace the central shot table with a visual card grid and retain selection, recycle and edit actions.
- [x] Add optional `presentation='page'` to ShotManager, keeping modal callers compatible; run related tests.

### Task 3: Visual and speech workspaces

**Files:** `features/visuals/VisualWorkspace.tsx` and local CSS; `features/speech/SpeechStudio.tsx`, speech CSS.

- [x] Build independent visual classification/card/inspector workspace reusing current profile components.
- [x] Add optional speech page presentation and scene/line/properties columns with current dirty guards.
- [x] Verify profile/voice operations and nested configuration layouts without generating paid results.

### Task 4: Project shell, script, settings and source

**Files:** `app/App.tsx`; `features/script/ScriptEditor.tsx`, `ScriptDirectorPanel.tsx`, source/context CSS; new project-navigation and structural CSS.

- [x] Add consistent project workspace tabs and independent shots/visual/speech destinations.
- [x] Display the existing script editor and director together, with a collapsible dock and stable running state.
- [x] Present creative settings as poster/form composition and source analysis as file-navigation/reading workspace.
- [x] Preserve existing canvas handoffs and unsaved-change guards during all navigation.

### Task 5: Remaining dialogs and acceptance

**Files:** Asset/candidate modal markup in `App.tsx`, feature review dialogs and structural styles.

- [x] Implement media/details layouts and fixed action bars for remaining long-content dialogs.
- [x] Run architecture/UI checks, shared build, web build and relevant frontend tests; compare unexpected failures with the baseline.
- [x] Browser-compare every prototype page and representative dialogs in dark/light and narrow states; document evidence and exact limitations.

## Acceptance record — 2026-11-21

- Structure completed for model settings (provider/model/details), skills (category rail and compact cards), task history (summary/list/details), shot management (scene rail/card grid/inspector), visual settings (category/cards/inspector), speech (scene/lines/voice properties), script/editor plus docked director, creative settings, source reading, project navigation, and final-cut dialogs.
- Existing modal presentations remain available for canvas and legacy feature entry points. New page presentations are opt-in and keep the existing handlers, save contracts, retry/recovery paths and dirty guards.
- Added recent-project filtering and a real continue-writing section backed by locally remembered project IDs and existing saved script artifacts; no prototype records were added.
- Browser checks at 1500px and 390px covered the new workspaces in dark/light themes. Measured `document.body.scrollWidth === innerWidth` for the representative 390px script, visual and speech pages. Isolated fixture writes remained blocked; no real project data was changed.
- New navigation guard integration tests: 3/3 passed without warnings. Model/skills checks: 57/57. Speech/visual checks: 32/32. Planner/clip checks: 87/87. Task/shot checks: 56/56. Final-cut dialog checks: 37/37. Candidate/prompt/recovery checks: 29/29 and 41/41.
- `npm run check`, `npm run build:shared`, `npx tsc -b web/tsconfig.json`, `npm run build --workspace=web`, and `git diff --check` passed. Build retains the existing large-chunk warning.
- Final frontend suite: 1,901 total, 1,876 passed, 25 failed. The 25 failing tests match the task-before baseline failures; no current-only failures were found. Evidence: `/tmp/video-v4-structural-final-tests.log`, `/tmp/video-v4-structural-baseline-comparison.json`, `/tmp/video-v4-structural-baseline-failures.log`.

Limits: live model generation, real paid requests, every modal path, and all backend integrations were not exercised. The UI work preserves those paths and verifies the surrounding controls with existing tests and isolated read-only fixtures.
