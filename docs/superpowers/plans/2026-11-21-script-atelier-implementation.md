# Script Atelier Creative Settings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use the existing component patterns and preserve the current save and navigation contracts while implementing the approved Script Atelier prototype.

**Goal:** Replace the current script configurator presentation with the approved graphite/project-blue Script Atelier layout while preserving all existing settings state, save, cancel, preset, fusion-topic, navigation-guard, and responsive behavior.

**Architecture:** Keep ScriptDirectorPanel as the owner of settings state and handlers. Replace only the modal presentation markup for workspace !== settings with a three-part Script Atelier shell containing a path rail, a scrollable narrative workspace, and a current-setting summary. Reuse applySettings, selectTheme, selectFusionTheme, clearFusionTheme, updateSettingsDraft, DirectorAutoField, and DirectorStructurePicker through unchanged handlers and stable class/test hooks.

**Tech Stack:** React 19, TypeScript, Mantine, existing project CSS variables, CSS imported by ScriptDirectorPanel.

**Spec:** /Users/caoyanzu/Library/Application Support/orca/chat-scratch/85a31517fad8555ea54c4cd40856c44a/video-studio-system-prototype-v4.html, Script Atelier direction and graphite/project-blue palette.

## Global Constraints

- Preserve the existing PATCH /projects/:id and PUT /projects/:id/script save contracts.
- Preserve the existing unsaved settings navigation guard and modal Escape/cancel behavior.
- Preserve preset selection, custom settings, primary topic, fusion topic, automatic fields, and structure picker behavior.
- Reuse current project artwork and theme artwork APIs. Do not add example records or backend contracts.
- Keep the existing full-page workspace="settings" creative settings flow functional.
- Keep narrow layouts usable at the existing mobile breakpoints.
- Do not change unrelated script director or project workspace behavior.

## Review Focus

- A preset selection updates the primary topic, dependent fields, artwork summary, and fusion state without creating a save request.
- Opening a fusion topic rail, changing an automatic field, and opening the structure picker keeps the popovers reachable and closes them through the existing outside-click and Escape behavior.
- Cancel and Escape close the modal without PATCH or PUT calls and retain the existing draft when reopened.
- Confirm uses the existing save path and closes only after the current save state is handled.
- The 390px layout keeps the path controls, theme selection, summary values, and footer actions readable without horizontal overflow.

### Task 1: Script Atelier presentation markup

**Files:**
- Modify web/src/features/script/ScriptDirectorPanel.tsx around settingsContent and the workspace !== settings modal branch.
- Test web/test/script-tools.test.tsx.
- Test web/test/project-workspace-navigation.test.tsx.

**Interfaces:**
- Consumes existing settingsDraft, settingsPresetArtwork, primaryThemeArtwork, fusionThemeArtwork, directorSettingPresets, directorThemeChoices, directorAutoFieldMeta, selectTheme, selectFusionTheme, clearFusionTheme, updateSettingsDraft, applySettings, and showSettingPresets.
- Produces the same data-workspace-control, .script-director-settings-modal, .script-director-auto-card, .script-director-structure-card, and button labels used by existing tests and handlers.

- [ ] Add the Script Atelier shell for the modal presentation with a top identity bar, left construction-path rail, inspiration sample list, central narrative sections, right current-setting summary, and fixed footer actions. Keep the full-page workspace === settings branch on its current creative brief presentation.
- [ ] Reuse the current theme rail and ScriptThemeWaterCanvas in the narrative section. Place DirectorAutoField controls in a typographic two-column list and keep DirectorStructurePicker in the structure section. Keep data-workspace-control on actionable controls.
- [ ] Preserve the existing modal test paths and update only selectors that describe the previous visual wrapper. Keep assertions for no-write cancel, Escape draft retention, and exact PATCH/PUT save payloads.

### Task 2: Graphite/project-blue visual system

**Files:**
- Modify web/src/features/script/script-director-settings.css.
- Modify web/src/styles/project-workspaces.css only where the shared creative settings shell conflicts with the new modal presentation.

**Interfaces:**
- Consumes existing --fc-* project tokens and current artwork classes.
- Produces responsive Script Atelier classes for the modal shell, path rail, theme stage, current-setting summary, automatic fields, and footer.

- [ ] Replace the modal surface composition with project graphite surfaces, project blue focus color, restrained borders, generous whitespace, and serif display headings. Remove the old equal-card preset treatment from the modal while keeping preset buttons keyboard accessible.
- [ ] Style the theme stage and summary so the selected theme is the visual focal point, current theme artwork and animated theme canvas remain in use, and the fusion topic stays visually subordinate.
- [ ] Add narrow-layout overrides that collapse the right summary below the main content, keep the path rail compact, reduce the theme stage, and keep the footer reachable below 700px without horizontal overflow.

### Task 3: Regression verification

**Files:**
- Modify tests only if existing selectors need an explicit stable hook.
- No backend files.

- [ ] Run focused settings tests with node --import tsx --test web/test/script-tools.test.tsx web/test/project-workspace-navigation.test.tsx. Expected result is PASS with the existing no-write cancel, Escape retention, and save contract assertions intact.
- [ ] Run project checks with npm run check, npm run build:shared, npx tsc -b web/tsconfig.json, and npm run build --workspace=web in dependency order.
- [ ] Run git diff --check. Verify the modal at desktop and narrow widths through the existing browser fixture or component test harness, including document.body.scrollWidth === innerWidth at 390px where available.

## Acceptance record

- Implemented the Script Atelier modal shell in ScriptDirectorPanel.tsx with path rail, inspiration samples, narrative hero, current-setting summary, and preserved settings controls.
- Reused existing settings handlers and save contracts. No backend changes were added for this adjustment.
- npm run check passed.
- npm run build:shared passed.
- npx tsc -b web/tsconfig.json passed.
- npm run build --workspace=web passed with the existing large-chunk warning.
- git diff --check passed.
- Focused navigation and settings assertions passed when TSX_TSCONFIG_PATH explicitly pointed to web/tsconfig.json.
- The focused script-tools run still has the same pre-existing history and wording failures from the task baseline. The settings cancel, Escape retention, and save contract tests pass.
