# V4 Prototype Conformance Audit

**Reference:** /Users/caoyanzu/Library/Application Support/orca/chat-scratch/85a31517fad8555ea54c4cd40856c44a/video-studio-system-prototype-v4.html

## Audit result

The current React application is functionally broader than the prototype, but it is not structurally conformant. The biggest mismatch is the project workspace shell. The prototype uses one local project header per workspace. The application currently combines a global ProjectWorkspaceNav, component-level headers, and overlays.

| Prototype page | Actual implementation | Conformance | Main gap |
| --- | --- | --- | --- |
| 项目首页 | App project page | Partial | Actual page uses featured mosaic, prototype uses uniform project grid |
| 资产库 | App asset-library-shell | Partial | Actual right rail and collection controls replace prototype top tabs and grid |
| 任务记录 | TaskRecords | Close | Header action and some toolbar grouping differ |
| 模型设置 | ModelSettings | Partial | Three-column intent matches, labels and provider/editor shell differ |
| 技能中心 | SkillsCenter | Partial | Extra banner/search/source controls alter the compact browsing composition |
| 剧本与导演 | ScriptEditor + ScriptDirectorPanel | Mismatch | Duplicate navigation layers and overlay director replace the prototype three-column page |
| 创作设定 | ScriptDirectorPanel workspace=settings | Partial | Split page is close, but local header and field grouping differ |
| 原稿与分析 | ScriptSourcePreview workspace | Partial | Source rail, analysis steps, and fixed actions are regrouped |
| 视觉设定 | VisualWorkspace | Partial | Local workspace tabs and inspector composition differ |
| 配音工作台 | SpeechStudio | Partial | Local tabs and scene rail differ |
| 分镜规划 | StoryboardPlanner | Partial | Prototype four-step header is absent in full-page mode |
| 分镜管理 | ShotManager | Close | Toolbar and local project header differ |
| 工作流画布 | ProjectCanvas | Partial | Global shell replaces prototype local topbar |
| 独立剪辑 | BasicFinalCutStudio | Partial | Global mode bar duplicates the prototype local header |
| 分镜成片 | Final cut workspace | Partial | Production scope bar and global mode switch are extra layers |

## Priority

1. Unify project workspace chrome and remove duplicate navigation presentation.
2. Restore prototype-local headers for script, canvas, visual, speech, storyboard, shots, basic cut, and final cut.
3. Align home and asset library page composition.
4. Align source, model, skill, and task toolbar groupings.
5. Re-run page-level visual and interaction acceptance in dark, light, and narrow modes.

## Guardrails

- Keep all current handlers, API payloads, recovery controls, dirty guards, and paid-request protections.
- Move lower-priority recovery details into existing disclosures when necessary to match the prototype viewport.
- Do not delete business capabilities to achieve visual similarity.
- Track each page shell with a stable page-level test hook.
