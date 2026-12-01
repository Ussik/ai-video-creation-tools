# 剧本到成片架构调整实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将当前“剧本对话入口加多阶段生产流程”调整为“对话智能体、创作编排器、阶段工作流、项目事实与制作引擎”分层的可追溯架构。

**Architecture:** 对话智能体只负责理解、讨论、澄清和创建结构化任务请求。创作编排器负责阶段、依赖、版本、授权、恢复和确认。大纲、人物、场景、道具、分集剧本、分镜和媒体生产各自运行在可恢复的阶段工作流中，所有正式结果通过统一的事实和资产关系层连接。

**Tech Stack:** TypeScript、Fastify、Zod、SQLite、LangGraph、现有任务检查点、现有 Langfuse 追踪、React/Mantine。

**Spec:** [剧本创作到成片的智能体架构](../../script-to-video-agent-architecture.md)

## Global Constraints

- 当前有效稿是剧本分析和后续创作的输入来源。
- 原稿分析运行期间禁止替换当前有效稿。
- 聊天记录不能直接代替正式创作事实。
- 生成结果先进入候选草稿，用户确认后才能正式保存。
- 任务必须记录输入版本、依赖版本和恢复检查点。
- 修改上游内容后，受影响的下游结果必须进入待复核或失效状态。
- 已完成且未受影响的成果可以复用。
- 不能用统一的局部上下文策略处理全局任务。
- 本计划不改变现有业务文案和界面视觉风格，除非对应任务明确需要。

## Review Focus

- 对话中的“讨论”不能意外创建文档，测试归入任务 2。
- 原稿版本变化不能让旧草稿覆盖新结果，测试归入任务 4。
- 上游大纲局部变化只能失效受影响对象，测试归入任务 5。
- 全局伏笔任务必须读取完整有效稿，测试归入任务 6。
- 分镜和画布必须拒绝过期的场次、视觉档案和分镜版本，测试归入任务 8。

## 目标架构

```text
剧本创作对话智能体
  讨论、澄清、确认、创建任务请求
          ↓
创作任务编排器
  阶段、依赖、版本、授权、恢复、确认
          ↓
阶段工作流
  大纲、人物、场景、道具、分集剧本、分镜
          ↓
项目事实与资产关系层
  稿件、分析、文档、角色、地点、道具、场次、镜头、视觉档案、媒体
          ↓
制作引擎
  画布、图片、视频、配音、剪辑、导出
```

每个阶段使用统一生命周期。

```text
读取固定版本
→ 生成候选
→ 结构校验
→ 业务校验
→ 语义复核
→ 局部修补
→ 用户确认
→ 提交新版本
```

## 文件边界

| 文件或模块 | 调整后的职责 |
| --- | --- |
| `backend/src/modules/script/script-intent.ts` | 只负责解析对话意图和创作任务请求 |
| `backend/src/modules/script/script-workflow.ts` | 定义阶段范围、用户授权和工作流请求 |
| `backend/src/modules/script/script-orchestrator.ts` | 新增，负责创建、恢复、暂停和提交阶段任务 |
| `backend/src/modules/script/script-task-contract.ts` | 扩展为统一任务合同和版本依赖 |
| `backend/src/modules/script/script-task-execution.ts` | 执行阶段任务图，不负责聊天意图判断 |
| `backend/src/modules/script/script-fact-graph.ts` | 新增，维护文档、场次、镜头和资产关系 |
| `backend/src/modules/script/script-invalidation.ts` | 新增，计算上游变化造成的下游失效范围 |
| `backend/src/modules/script/script-context-policy.ts` | 新增，根据任务语义决定完整稿、分段证据或结构化事实 |
| `backend/src/modules/generation/model-request-observation.ts` | 保留模型请求级追踪 |
| `backend/src/modules/generation/model-business-observation.ts` | 新增，记录阶段质量和用户结果指标 |
| `backend/src/modules/storyboard/storyboard-planning.ts` | 保留分镜生成、复核和修补，接入统一任务合同 |
| `backend/src/modules/canvas/script-canvas-preparation.ts` | 保留画布准备，接入事实图和版本校验 |
| `backend/src/modules/final-cut/editing-cuts.ts` | 保留剪辑稿校验，接入制作任务关系 |
| `packages/shared/src/script/script-task-contract.ts` | 共享任务合同、版本依赖和确认状态类型 |
| `packages/shared/src/script/script-fact-graph.ts` | 新增，定义跨阶段事实和资产关系类型 |
| `packages/shared/src/script/script-task-state.ts` | 新增，定义统一任务状态和失败类型 |
| `docs/langfuse-observability.md` | 补充阶段质量指标和追踪层级 |

## Task 0: 建设统一 AI 执行可靠性底座

### 开工核对

第一段从文本模型执行入手。现有代码已经具备供应商错误归类、重试、模型能力配置、派发保护和检查点。先核对 `provider-failure.ts`、`read-only-retry.ts`、`model-task-policy.ts`、`text-output-capability.ts` 和 `model-output.ts` 的职责与重叠判断。下方拟新增文件需在核对后按实际缺口调整。

- [x] 核对原基线失败的结构化输出用例。测试已分别覆盖可恢复的正文引号和本地无法恢复的 JSON，核对原始响应、调用次数、修正额度和再次继续时的行为。
- [x] 对照原稿分析、普通故事大纲、分镜规划、画布视觉准备四条业务入口的故障判断与恢复边界。
- [x] 用离线用例核对原稿分析的派发账本、原响应 ID 查询、未知结果保护、分项复用和界面入口。
- [ ] 将经验证的公共规则逐条接到大纲、分镜和画布准备。通过模拟响应检查回归，再用固定项目、模型与任务范围采集真实样本，分别统计首次通过率、最终交付率、未知结果率和模型请求次数。

离线基线覆盖供应商错误、重试、派发保护、检查点、预算与 Langfuse 追踪。原基线 118 项中有 1 项失败。旧用例使用的正文引号可由通用解析器在本地恢复，原始响应仍保存在检查点，Langfuse 追踪通过 `repair_strategy` 记录本地引号修复。现分别测试可恢复的引号及修正后仍有语法错误的 JSON，重跑 119 项全部通过。测试使用模拟响应。

| 入口 | 断线和响应截断 | 格式或业务校验失败 |
| --- | --- | --- |
| 原稿分析 | 分页与分析分项保存在分析检查点。请求账本记录可能已派发的调用。后台响应有原 ID 时查询原响应，待确认记录走原稿分析恢复入口。 | 局部格式恢复后复查证据、归属和业务规则。待处理内容保留在当前任务。 |
| 普通故事大纲 | 创作任务记录生成状态。写作检查点保存完整文档或已接收的完整片段，续写通过任务继续。 | 校验本轮要求的文档，复核原稿依据和内容完整性，待确认稿保留在剧本创作流程。 |
| 分镜规划 | 任务保存大纲和已验证的镜头批次，受理待确认由派发检查点阻止重发。本轮修正了待确认请求显示为身份冲突的问题。 | 校验场次与镜头范围、时长和引用，复核后可针对问题修订。 |
| 加入画布前的视觉准备 | 按视觉档案和镜头用途保存可恢复单元，准备记录报告未知请求和可继续范围。 | 复查视觉档案、场次和镜头用途关联，保存已通过的单元。 |

原稿分析恢复后端 140 项、前端 28 项通过。扩展回归首次有 22 项失败。续写用例显式指定完整大纲的九个栏目，画布用例通过现行分镜管理入口回收镜头。分镜扩写收到正确编号但顺序有误时，按原编号排序后校验和保存。旧检查点按保存顺序严格校验，编号冲突或不属于本批的响应不得进入检查点。分镜把「模型请求结果待确认」作为独立状态保留候选和恢复额度。修正后扩展后端 155 项、分镜任务前端 14 项通过。本轮使用模拟响应。

**Files:**

- Create: `backend/src/modules/generation/ai-execution-state.ts`
- Create: `backend/src/modules/generation/ai-recovery-policy.ts`
- Create: `backend/src/modules/generation/model-capability-registry.ts`
- Modify: `backend/src/modules/generation/model-output.ts`
- Modify: `backend/src/infrastructure/providers/providers.ts`
- Modify: `backend/src/infrastructure/providers/text-errors.ts`
- Modify: `backend/src/modules/generation/model-request-observation.ts`
- Test: `backend/test/ai-execution-reliability.test.ts`

**Interfaces:**

- `AiExecutionState`统一表示 `preparing`、`queued`、`dispatched`、`receiving`、`unknown`、`structural_failed`、`business_failed`、`quality_pending`、`completed` 和 `terminated`。
- `classifyAiFailure(error, context): AiFailureClassification`。
- `recoveryPolicy(failure, context): { action: 'retry_transport' | 'repair_structure' | 'review_business' | 'query_original' | 'needs_user' | 'stop'; max_attempts: number }`。
- `modelCapabilities(model): ModelCapabilities`。

- [ ] **Step 1: Write the failing test**
  - 超时、限流、空响应、非法 JSON、Schema 错误、业务错误、版本冲突和未知结果分别得到不同分类。
  - 未知结果只能查询原请求，不能自动创建新请求。
  - 结构修补不能把业务错误改成结构错误。
  - 网络重试、结构修补和语义修补使用独立预算。
  - 不支持原生 Schema 的模型只能进入明确的降级协议。

- [ ] **Step 2: Run the focused test**
  - Run from `backend/` after building the shared workspace: `node --import tsx --test test/ai-execution-reliability.test.ts`
  - Expected: FAIL，因为当前错误分类和恢复策略分散在多个调用层。

- [ ] **Step 3: Implement the execution state and policy**
  - 复用现有请求身份、检查点、预算和 Langfuse 记录。
  - 将供应商原始状态和系统归一化状态同时保存。
  - 在模型派发前根据能力注册表选择 JSON、JSON Schema、工具调用或受控文本协议。
  - 保持现有未知结果屏障，不自动重复有副作用的请求。

- [ ] **Step 4: Run the focused test**
  - Run from `backend/` after building the shared workspace: `node --import tsx --test test/ai-execution-reliability.test.ts`
  - Expected: PASS。

### 当前实现进展

已新增 `ai-execution-state.ts`、`ai-recovery-policy.ts` 和 `model-capability-registry.ts`。它们先作为纯逻辑层使用，统一区分未知结果、传输失败、结构失败、业务失败、版本冲突和需要用户处理的情况，并为分镜任务接入了 `delivery_pending` 分类。当前只接入分镜任务，原稿分析、大纲和画布仍保留各自的领域恢复实现，待固定项目实测后再逐条迁移。

原稿分析现在也写入统一的失败 `kind`，但保留原有 `stage`、历史诊断和程序恢复优先级。原稿分析恢复和模型恢复相关 61 项测试全部通过。原稿分析的正式恢复动作仍由原有账本和授权入口控制，新分类用于统一诊断和后续 Langfuse 指标。

故事大纲的阶段任务活动现在也记录统一的 `failure_kind`。这样大纲的分项失败可以和分镜、原稿分析使用相同的诊断维度，而不会改变草稿保留、依赖并行或断点续写行为。新增共享字段已通过类型检查和原稿分析、可靠性测试。

画布准备的视觉单元状态现在也可以返回统一的 `failure_kind`，并保留原有的 `failure_code`、检查点来源、尝试次数和已有单元复用逻辑。画布不会因为分类字段新增而自动重试未知结果。画布准备、视觉档案状态和 AI 可靠性相关测试已通过，前后端类型检查通过。

Langfuse 的结构化结果事件和安全 metadata 现在也接受 `failure_kind`。当结果状态本身是 `invalid_json`、`invalid_contract`、`invalid_business`、`needs_work` 或 `inconclusive` 时，观测层会补充对应分类。这样可以按阶段比较失败类型，不携带正文、提示词、密钥或原始响应。Langfuse 相关 33 项测试通过。

新增测试覆盖未知结果只查询原请求、结构错误允许一次修补、业务错误不走网络重试、版本冲突需要用户处理和模型能力显式配置。通过命令是 `node --import tsx --test backend/test/ai-execution-reliability.test.ts`。

## Task 1: 固定领域对象和命名

**Files:**

- Modify: `packages/shared/src/script/script-stage-content.ts`
- Modify: `packages/shared/src/script/script-stage-access.ts`
- Create: `packages/shared/src/script/script-fact-graph.ts`
- Create: `packages/shared/src/script/script-task-state.ts`
- Test: `backend/test/script-domain-model.test.ts`

**Interfaces:**

- Produces `ScriptFactNode`, `ScriptFactEdge`, `ScriptVersionRef`, `ScriptTaskState` and `ScriptFailureCode`.
- `ScriptFactNode`至少包含 `id`、`kind`、`project_id`、`source_version`、`status`、`confirmed_at` 和 `updated_at`。
- `ScriptFactEdge`至少包含 `from_id`、`to_id`、`relation` 和 `source_task_id`。
- `ScriptVersionRef`至少包含 `source_type`、`source_id`、`version` 和 `fingerprint`。

- [ ] **Step 1: Write the failing test**
  - 覆盖原稿、分析资料、创作文档、场次、镜头、视觉档案和媒体的对象类型。
  - 覆盖对象版本变化后指纹不相等。
  - 覆盖不存在的关系类型被拒绝。

- [ ] **Step 2: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-domain-model.test.ts`
  - Expected: 初始失败，因为共享类型尚未定义。

- [ ] **Step 3: Implement the shared types**
  - 保持现有 `ScriptStage` 和 `StageArtifactType` 不变。
  - 将新类型限定为跨模块共享的最小结构，详细内容继续保存在现有业务表和模块中。

- [ ] **Step 4: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-domain-model.test.ts`
  - Expected: PASS。

## Task 2: 将对话入口收敛为任务请求

**Files:**

- Modify: `backend/src/modules/script/script-intent.ts`
- Modify: `backend/src/app.ts`
- Create: `backend/src/modules/script/script-task-request.ts`
- Test: `backend/test/script-director-task-request.test.ts`

**Interfaces:**

- `createScriptTaskRequest(projectId, intent, snapshot)`返回不可变的 `ScriptTaskRequest`。
- `ScriptTaskRequest`必须包含 `task_id`、`project_id`、`stage`、`scope`、`episode_number`、`operation`、`authorization`、`source_version`、`dependency_versions` 和 `creator_requirements`。
- `discuss`和`clarify`只返回对话结果，不创建生产任务。

- [ ] **Step 1: Write the failing test**
  - 讨论“这个人物动机是否合理”不得生成任务。
  - 明确点击生成大纲必须生成 `outline` 请求。
  - 明确“生成第一集”必须绑定第一集，不得使用当前默认集数。
  - 没有确认授权时，模型建议不得升级为 `draft`。

- [ ] **Step 2: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-director-task-request.test.ts`
  - Expected: FAIL，现有入口仍直接进入执行逻辑。

- [ ] **Step 3: Implement the request boundary**
  - 将 `executePreparedDirector` 中的任务创建逻辑移动到 `script-task-request.ts` 和编排器调用边界。
  - 保留现有自然语言意图识别和显式按钮工作流。
  - 不在意图识别阶段调用保存、付费媒体生成或正式文档写入。

- [ ] **Step 4: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-director-task-request.test.ts`
  - Expected: PASS。

## Task 3: 建立统一任务合同和状态机

**Files:**

- Modify: `packages/shared/src/script/script-task-contract.ts`
- Create: `packages/shared/src/script/script-task-state.ts`
- Create: `backend/src/modules/script/script-orchestrator.ts`
- Modify: `backend/src/modules/script/director-tasks.ts`
- Test: `backend/test/script-orchestrator.test.ts`

**Interfaces:**

- `createScriptTask(request): ScriptTaskRecord`
- `resumeScriptTask(taskId, options): Promise<ScriptTaskRecord>`
- `pauseScriptTask(taskId): ScriptTaskRecord`
- `cancelScriptTask(taskId): ScriptTaskRecord`
- `submitScriptCandidate(taskId, candidateVersion): ScriptDocumentVersion`
- 状态必须支持 `queued`、`running`、`paused`、`candidate_ready`、`awaiting_confirmation`、`succeeded`、`failed`、`cancelled` 和 `needs_user`。

- [ ] **Step 1: Write the failing test**
  - 一个任务只能从允许的前置状态进入目标状态。
  - 候选草稿未完成复核时不能提交正式文档。
  - 同一任务重复提交不能产生两个正式版本。
  - 停止任务后可以从最近检查点继续。

- [ ] **Step 2: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-orchestrator.test.ts`
  - Expected: FAIL。

- [ ] **Step 3: Implement the state machine**
  - 使用现有 `director-tasks` 持久化机制作为过渡存储。
  - 将状态转换校验放在服务端，前端状态只作为显示。
  - 为每次正式提交生成幂等键。

- [ ] **Step 4: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-orchestrator.test.ts`
  - Expected: PASS。

## Task 4: 固定输入版本和候选提交保护

**Files:**

- Modify: `backend/src/modules/script/script-source-versions.ts`
- Modify: `backend/src/modules/script/script-draft-resolution.ts`
- Create: `backend/src/modules/script/script-version-guards.ts`
- Test: `backend/test/script-version-guards.test.ts`

**Interfaces:**

- `captureTaskInputs(projectId, request): TaskInputSnapshot`
- `assertTaskInputsCurrent(snapshot): void`
- `candidateCommitFingerprint(snapshot, candidate): string`

- [ ] **Step 1: Write the failing test**
  - 任务运行后替换原稿，旧候选提交返回版本冲突。
  - 上游文档变化，旧候选提交返回依赖冲突。
  - 未变化的候选可以幂等提交。
  - 旧浏览器窗口不能覆盖新版本。

- [ ] **Step 2: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-version-guards.test.ts`
  - Expected: FAIL。

- [ ] **Step 3: Implement guards**
  - 将原稿版本、依赖文档版本、视觉风格版本和模型关键配置记录在任务快照中。
  - 提交前重新计算指纹。
  - 冲突时保留候选，不删除已有正式文档。

- [ ] **Step 4: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-version-guards.test.ts`
  - Expected: PASS。

## Task 5: 建立上游变更影响分析和失效规则

**Files:**

- Create: `backend/src/modules/script/script-invalidation.ts`
- Modify: `backend/src/modules/script/script-task-execution.ts`
- Modify: `backend/src/modules/storyboard/storyboard-planning.ts`
- Modify: `backend/src/modules/canvas/script-canvas-preparation.ts`
- Test: `backend/test/script-invalidation.test.ts`

**Interfaces:**

- `affectedNodes(change, factGraph): AffectedNode[]`
- `invalidationDecision(node, change): 'reuse' | 'review' | 'regenerate' | 'block'`
- `buildImpactPreview(change, factGraph): ImpactPreview`

- [ ] **Step 1: Write the failing test**
  - 修改一个人物外观只影响引用该人物的视觉档案和镜头。
  - 修改故事主线使相关分集进入待复核。
  - 修改原稿版本使依赖原稿的分析结果失效。
  - 无关场景和无关镜头可以继续复用。

- [ ] **Step 2: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-invalidation.test.ts`
  - Expected: FAIL。

- [ ] **Step 3: Implement impact analysis**
  - 先使用现有文档、场次、镜头和视觉绑定建立关系图。
  - 不自动删除候选或正式版本，只更新状态和待复核原因。
  - 用户确认后再触发大规模重生成。

- [ ] **Step 4: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-invalidation.test.ts`
  - Expected: PASS。

## Task 6: 按任务语义治理上下文读取范围

**Files:**

- Create: `backend/src/modules/script/script-context-policy.ts`
- Modify: `backend/src/modules/script/script-source-analysis.ts`
- Modify: `backend/src/modules/script/script-source-story-parts.ts`
- Modify: `backend/src/modules/script/script-workflow-context.ts`
- Test: `backend/test/script-context-policy.test.ts`

**Interfaces:**

- `contextPolicy(task): 'full_source' | 'section_evidence' | 'structured_facts' | 'hybrid'`
- `buildTaskContext(task, snapshot): TaskContext`
- `contextEvidenceSummary(context): ContextEvidenceSummary`

- [ ] **Step 1: Write the failing test**
  - 全剧伏笔、线程和不确定事项使用完整有效稿。
  - 时间线任务使用章节边界和必要邻接证据。
  - 单人物任务使用人物相关证据和全局约束。
  - 上下文不足时返回明确的 `needs_user` 或 `needs_more_context`，不能无限重试。

- [ ] **Step 2: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-context-policy.test.ts`
  - Expected: FAIL。

- [ ] **Step 3: Implement policy and evidence reporting**
  - 将当前 `threads` 和 `uncertainties` 的完整稿策略固化为任务语义规则。
  - 将读取范围、证据 ID、扩读次数和输入指纹写入任务检查点。
  - 禁止通用压缩逻辑覆盖全局任务策略。

- [ ] **Step 4: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-context-policy.test.ts`
  - Expected: PASS。

## Task 7: 统一创作文档的结构化事实和正文

**Files:**

- Modify: `packages/shared/src/script/script-stage-content.ts`
- Modify: `backend/src/modules/script/script-document-tools.ts`
- Create: `backend/src/modules/script/script-fact-extraction.ts`
- Test: `backend/test/script-fact-extraction.test.ts`

**Interfaces:**

- `extractScriptFacts(document): ScriptFactNode[]`
- `validateScriptFacts(facts, sourceFacts): FactConflict[]`
- `documentWithFacts(document, facts): ScriptDocumentWithFacts`

- [ ] **Step 1: Write the failing test**
  - 人物正文和人物关系可以被稳定读取。
  - 场景正文能提取地点、时间和状态。
  - 道具正文能提取功能和状态变化。
  - 正文与结构化事实冲突时阻止正式提交。

- [ ] **Step 2: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-fact-extraction.test.ts`
  - Expected: FAIL。

- [ ] **Step 3: Implement fact persistence**
  - 正文继续用于用户阅读和编辑。
  - 结构化事实用于依赖判断、分镜覆盖和连续性校验。
  - 模型无法确定的事实标记为 `unresolved`，不静默推断。

- [ ] **Step 4: Run the focused test**
  - Run: `pnpm vitest run backend/test/script-fact-extraction.test.ts`
  - Expected: PASS。

## Task 8: 让分镜、视觉资产和画布使用统一来源

**Files:**

- Modify: `backend/src/modules/storyboard/storyboard-planning.ts`
- Modify: `backend/src/modules/canvas/script-canvas-preparation.ts`
- Modify: `packages/shared/src/canvas/canvas-node-proposal.ts`
- Modify: `packages/shared/src/storyboard/storyboard-planning-types.ts`
- Test: `backend/test/storyboard-canvas-provenance.test.ts`

**Interfaces:**

- `resolveShotProvenance(shotId): ShotProvenance`
- `assertCanvasSourceCurrent(source): void`
- `visualAssetBindingsForShot(shotId): VisualAssetBinding[]`

- [ ] **Step 1: Write the failing test**
  - 镜头必须绑定有效场次。
  - 视觉生成必须能找到角色、地点和道具来源。
  - 分镜版本变化后旧画布提案不能提交。
  - 旧视觉档案不能覆盖新版本绑定。

- [ ] **Step 2: Run the focused test**
  - Run: `pnpm vitest run backend/test/storyboard-canvas-provenance.test.ts`
  - Expected: FAIL。

- [ ] **Step 3: Implement provenance checks**
  - 复用现有 `shot_id`、`scene_id`、`storyboard_revision` 和来源指纹。
  - 将人物、地点和道具绑定写入镜头来源快照。
  - 保持现有画布节点编辑行为，增加提交前校验。

- [ ] **Step 4: Run the focused test**
  - Run: `pnpm vitest run backend/test/storyboard-canvas-provenance.test.ts`
  - Expected: PASS。

## Task 9: 增加分镜覆盖和连续性质量检查

**Files:**

- Create: `backend/src/modules/storyboard/storyboard-coverage.ts`
- Modify: `backend/src/modules/storyboard/storyboard-planning.ts`
- Modify: `backend/src/modules/canvas/video-continuity-review.ts`
- Test: `backend/test/storyboard-coverage.test.ts`

**Interfaces:**

- `checkScriptCoverage(episodeId, storyboard): CoverageReport`
- `checkShotContinuity(shots, facts): ContinuityReport`
- `qualityGate(report): 'pass' | 'warnings' | 'needs_user'`

- [ ] **Step 1: Write the failing test**
  - 关键场次没有镜头时报告缺失。
  - 关键对白没有画面承接时报告缺失。
  - 前一镜头结束状态与后一镜头开始状态冲突时报告错误。
  - 只有文风建议时不阻断提交。

- [ ] **Step 2: Run the focused test**
  - Run: `pnpm vitest run backend/test/storyboard-coverage.test.ts`
  - Expected: FAIL。

- [ ] **Step 3: Implement quality checks**
  - 优先使用结构化事实和场次 ID。
  - 语义模型只负责结构化规则无法判断的内容。
  - 每个问题保留证据字段和修复范围。

- [ ] **Step 4: Run the focused test**
  - Run: `pnpm vitest run backend/test/storyboard-coverage.test.ts`
  - Expected: PASS。

## Task 10: 建立阶段级 Langfuse 追踪和业务指标

**Files:**

- Create: `backend/src/modules/generation/model-business-observation.ts`
- Modify: `backend/src/modules/generation/model-request-observation.ts`
- Modify: `backend/src/modules/script/script-orchestrator.ts`
- Modify: `backend/src/modules/storyboard/storyboard-planning.ts`
- Modify: `docs/langfuse-observability.md`
- Test: `backend/test/model-business-observation.test.ts`

**Interfaces:**

- `startBusinessTrace(task): BusinessTrace`
- `recordStageMetric(trace, metric): void`
- `finishBusinessTrace(trace, result): void`

- [ ] **Step 1: Write the failing test**
  - 一次创作任务只有一个根 trace。
  - 大纲、人物、分镜和导出作为阶段子节点。
  - 每个阶段记录输入版本、读取范围、候选状态、复核状态和最终状态。
  - 传输失败、结构失败、业务失败、版本冲突和用户拒绝可以区分。

- [ ] **Step 2: Run the focused test**
  - Run: `pnpm vitest run backend/test/model-business-observation.test.ts`
  - Expected: FAIL。

- [ ] **Step 3: Implement stage metrics**
  - 保留现有脱敏、采样和模型请求追踪。
  - 增加原文证据覆盖率、场次覆盖率、连续性问题数、重生成率、用户修改率和最终入片率。
  - 不把业务正文和敏感原文直接写入 Langfuse。

- [ ] **Step 4: Run the focused test**
  - Run: `pnpm vitest run backend/test/model-business-observation.test.ts`
  - Expected: PASS。

## Task 11: 统一高成本操作的人工确认

**Files:**

- Modify: `backend/src/modules/script/script-orchestrator.ts`
- Modify: `backend/src/modules/storyboard/storyboard-planning.ts`
- Modify: `backend/src/modules/canvas/canvas-node-proposals.ts`
- Modify: `backend/src/modules/final-cut/editing-cuts.ts`
- Test: `backend/test/production-confirmation-gates.test.ts`

**Interfaces:**

- `requiredConfirmation(task): ConfirmationGate[]`
- `confirmTask(taskId, gateId, expectedVersion): void`
- `rejectTask(taskId, gateId, reason): void`

- [ ] **Step 1: Write the failing test**
  - 大纲、人物、场景、道具和分集草稿不能跳过确认直接保存。
  - 批量图片和视频生成前需要确认范围。
  - 成片导出前缺失素材和音频异常必须明确处理。
  - 用户拒绝后候选仍可查看，不覆盖正式版本。

- [ ] **Step 2: Run the focused test**
  - Run: `pnpm vitest run backend/test/production-confirmation-gates.test.ts`
  - Expected: FAIL。

- [ ] **Step 3: Implement confirmation gates**
  - 使用统一任务状态承载确认，不在每个模块重复实现独立状态。
  - 高成本媒体生成使用范围和版本确认。
  - 导出使用现有确定性校验作为最终门槛。

- [ ] **Step 4: Run the focused test**
  - Run: `pnpm vitest run backend/test/production-confirmation-gates.test.ts`
  - Expected: PASS。

## Task 12: 建立真实项目质量基准和迁移验收

**Files:**

- Create: `docs/research/script-to-video-quality-benchmark.md`
- Create: `backend/test/fixtures/script-production-benchmark/`
- Modify: `docs/script-to-video-agent-architecture.md`
- Test: `backend/test/script-production-e2e.test.ts`

**Interfaces:**

- `benchmarkCase`包含原稿版本、创作要求、目标阶段、期望证据范围和验收指标。
- `benchmarkResult`包含结构通过率、业务冲突数、人工修改量、任务耗时、模型请求数和最终入片率。

- [ ] **Step 1: 建立基准剧本集合**
  - 至少包含短篇、长篇、多人物、开放结局和跨章节伏笔案例。
  - 每个案例固定原稿版本和关键事实。

- [ ] **Step 2: 写端到端验收**
  - 覆盖原稿分析、大纲、人物、分集、分镜、画布准备和导出校验。
  - 覆盖中断、恢复、版本变化、用户拒绝和局部重生成。

- [ ] **Step 3: 建立指标基线**
  - 记录生成质量、耗时、模型调用次数、人工修改量和失败分类。
  - 不用模拟模型结果替代真实供应商质量结论。

- [ ] **Step 4: 完成迁移验收**
  - 先在新任务合同下运行只读影子流程。
  - 对比旧流程和新流程的结果。
  - 确认没有旧文档覆盖、新旧版本混用或下游错误失效后，再切换正式写入。

## 依赖顺序

```text
任务 0 AI执行可靠性底座
  ↓
任务 1 领域对象和命名
  ↓
任务 2 对话任务请求
  ↓
任务 3 统一任务合同和状态机
  ↓
任务 4 版本保护
  ↓
任务 5 影响分析
  ↓
任务 6 上下文策略
  ↓
任务 7 结构化事实
  ↓
任务 8 分镜、视觉资产和画布来源
  ↓
任务 9 分镜质量检查
  ↓
任务 10 Langfuse 业务指标
  ↓
任务 11 人工确认门
  ↓
任务 12 真实项目验收和迁移
```

任务 7 和任务 10 可以在任务 6 完成后并行。任务 8 依赖任务 1、4 和 7。任务 11 依赖任务 3 和 4。

## 暂需产品决策的事项

以下问题需要在实现前固定，否则后续模块会出现不同解释。

1. 创作文档是否同时保存正文和结构化字段。
2. 原稿分析未完成时，哪些创作阶段可以提前运行。
3. 上游修改后，哪些下游对象自动失效，哪些只进入待复核。
4. 多集剧本是否允许并行生成。
5. 批量图片和视频生成的默认确认范围。
6. 正式文档、用户确认决定和当前有效稿之间的最终权威关系。

## 自检结论

本计划覆盖了总览文档中的目标架构、职责分层、版本追踪、上下文策略、结构化事实、分镜来源、质量复核、Langfuse 业务指标、人工确认和真实项目验收。每项调整都对应当前代码边界、接口方向、测试对象和前置依赖。

仍然需要产品决策的内容已经单独列出。没有这些决策时可以完成基础设施和只读影子流程，不能安全地完成所有正式写入规则。
