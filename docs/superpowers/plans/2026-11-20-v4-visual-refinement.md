# V4 Visual Refinement Implementation Plan

> **For agentic workers:** Implement the bounded tasks below in parallel where file ownership is independent. The user has approved implementation; continue through verification in this session.

**Goal:** Apply the approved V4 system prototype to the existing application, including project composition, workbench surfaces and dialogs.

**Architecture:** Keep React, Mantine, React Flow and current business components. Refine shared theme tokens and controls first, then apply focused project and workbench styles. Preserve data, APIs, handlers and existing uncommitted work.

**Tech Stack:** React 19, TypeScript, Mantine 9, Vite 6, CSS.

**Spec:** Approved `video-studio-system-prototype-v4.html` in this chat's scratch directory. The prototype uses cool graphite surfaces, project blue, Avenir Next/PingFang typography, fine borders and restrained depth. Existing production data supplies all artwork and content.

## Global Constraints

- Preserve all current functionality, save contracts and existing user changes.
- Avoid unnecessary secondary labels and descriptions; let the layout itself explain.
- Keep the existing project blue and creative artwork; support dark and light themes.
- Use installed Mantine controls, without adding dependencies or fake project data.
- Keep production workbench controls stable and provide usable narrow layouts.
- Do not commit, push or deploy as part of this task.

## Review Focus

- Project counts of zero, one, two and many; search, sorting, selection and missing covers.
- Long dialog bodies and narrow screens; primary/cancel/destructive actions remain reachable.
- Portal menus, inputs and overlays inherit the active theme with readable contrast.
- Fullscreen script, storyboard and speech tools retain their own scroll and sizing.
- Canvas/media/editor controls retain selection, focus and operational feedback.

### Task 1: Shared visual foundation

**Files:** `web/src/styles/theme.css`, `web/src/shared/ui/theme.ts`, `controls.css`, `dropdown-theme.css`.

**Interfaces:** Retain `--fc-*` tokens and the existing exported Mantine `theme`.

- [x] Align dark/light surfaces, typography, status colors and shadows with V4.
- [x] Refine button, input, selection, hover, focus and disabled states.
- [x] Verify theme toggle, menus and semantic action colors in the browser.

### Task 2: Project home

**Files:** Project-home JSX in `web/src/app/App.tsx`; create `web/src/features/projects/project-home.css`.

**Interfaces:** Keep existing project handlers, asset cover lookup and selection/sort/search state.

- [x] Move creation to the page heading and compose a featured project with compact companions.
- [x] Preserve arbitrary project counts, missing artwork, menus and batch operations.
- [x] Verify search, sort and selection; inspect desktop and narrow layouts.

### Task 3: Dialogs

**Files:** `web/src/shared/ui/AppDialog.tsx`, `creation-surfaces.css`; create `web/src/styles/premium-dialogs.css`.

**Interfaces:** Keep `useAppDialog()` return values and all existing dialog handlers.

- [x] Apply floating material, precise header/body/footer hierarchy and action alignment.
- [x] Bound long content while preserving fullscreen workbench scroll areas.
- [x] Inspect representative confirmation, form, media, review and fullscreen dialogs across dark and light themes.

### Task 4: System workbenches and integration

**Files:** Create `web/src/styles/premium-workspaces.css`; import final style layers in `web/src/main.tsx`.

**Interfaces:** Use current feature classes and shared tokens; retain feature behavior and responsive layout.

- [x] Refine assets, tasks, models, skills, script/source, visual settings, planning, shots, canvas, speech and final-cut surfaces.
- [x] Apply a serif display face only to creative document titles and consistent UI typography elsewhere.
- [x] Run UI checks, web build and relevant existing frontend tests.
- [x] Inspect rendered representative pages, dark/light themes, dialogs and narrow layouts. Record current evidence and any limitations.

## Acceptance record — 2026-11-20

Implementation is applied to the existing frontend at `http://127.0.0.1:8888/`.

- Real application data: one project without a cover, dark/light home, long title, search with no results, batch entry/cancel, rename open/cancel, model/skill/task pages. The 390px home had no horizontal document overflow.
- Isolated browser fixtures: 0/2/4 project layouts, cover and no-cover cards, name sorting, canvas with sidebar, fullscreen script, shot scene filtering and detail actions, speech studio, global voice configuration, asset list/menu/preview, basic editing, storyboard editing, and the adjacent-cut review dialog. Fixture API requests never forwarded to the backend; canvas autosaves were acknowledged only in browser memory. Other writes were blocked.
- Light voice configuration at 390px and the actual AppDialog component in an isolated harness at 320px had no horizontal document overflow. The long primary label “继续导出当前成片” remained fully visible. The harness was unmounted afterwards.
- Canvas sidebar checks at 1500px found and corrected two collisions: bottom utilities now sit above the creation dock, and the import-shots prompt sits beside the sidebar instead of behind it.
- Representative screenshots are in `/tmp/video-v4-implemented-*.png`. These are local acceptance artifacts, not application assets.

Validation:

- `npm run check` — passed.
- `npm run build:shared` — passed.
- `npm run build --workspace=web` — passed after the final visual fixes. Existing large-chunk warning remains.
- AppDialog and project batch-management tests — 10/10 passed.
- Full frontend suite — 1,868 passed, 25 failed out of 1,893. All 25 failing test names reproduced in the pre-task source reconstruction, with no current-only failures. Evidence: `/tmp/video-v4-baseline-comparison.json`, `/tmp/video-v4-baseline-failures.log`, `/tmp/video-v4-web-tests.log`.
- `git diff --check` — passed. Existing frontend business diffs were compared with the task baseline and preserved.

Limits: this was representative visual and interaction acceptance, not verification of every modal path or live model generation. The planning-context POST was intentionally blocked by the fixture, so the planner's error/close layout was inspected without generating a plan. No real project writes, commit, push, deployment, or service restart were performed for acceptance.
