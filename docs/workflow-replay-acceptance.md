# 剧本冻结到画布的离线验收基线

> 基线：main `7a9d735257e7fb1faa35e25406d67ff8564fd01b`（本任务分支 `Ussik/workflow-replay`）。
> 验收 PR：<https://github.com/Ussik/ai-video-creation-tools/pull/27>。
> 本记录只描述隔离临时数据库、合成原稿和模拟文本供应商的结果，不代表真实模型质量、时延、费用或真实媒体生成能力。

## 范围与运行方式

新增内容只包含独立集成/回放测试、合成夹具和只读对照脚本，不修改业务逻辑、全局配置、既有断言、锁文件或其他 worker 的测试。

```bash
npm ci
npm run build:shared
node --import tsx --test backend/test/workflow-offline-acceptance.test.ts
node --import tsx scripts/workflow-replay-gaps.mjs
```

相关既有回归：

```bash
node --import tsx --test backend/test/script-source-production.test.ts
node --import tsx --test --test-name-pattern='long-script maps cover' backend/test/script-source-analysis.test.ts
node --import tsx --test --test-name-pattern='two independent people with the same name' backend/test/script-source-story-parts.test.ts
node --import tsx --test --test-name-pattern='saved truncated text' backend/test/script-source-story-list-cursor.test.ts
node --import tsx --test backend/test/script-canvas-preparation.test.ts
```

## 冻结样例与已知真值

夹具：`backend/test/fixtures/workflow-replay.ts`；贯通测试：`backend/test/workflow-offline-acceptance.test.ts`。

合成稿为两集三场：第 1 集两场、第 2 集一场，含两名人物、对白与明确集标题。整条路径的固定观测值：

| 环节 | 冻结真值 |
| --- | --- |
| 上传分析 | 7 次契约请求：统一稿、目录、全剧概览、人物、时间线、伏笔、不确定事项；状态 `ready`，完整有效稿可读 |
| 阶段确认 | 大纲九栏 9 份、人物与关系 2 份、场景 4 份、道具 4 份，共 19 份正式文档；确认前无正式文档或场次 |
| 分集场次 | 原稿目录第 1 集 2 场、第 2 集 1 场；只导入第 1 集时新增 2 场，不串集 |
| 分镜 | 选 2 场生成 4 镜，每场 8 秒、每镜 4 秒；复核通过后一次写入 |
| 画布参考 | 无独立参考档案时，两个场次都要求显式“无需参考”决定；提交后两场 `needs_analysis` 为空 |
| 画布交接 | 返回 4 个已确认镜头；后端不直接写 `canvas_nodes` |
| 媒体派发 | 此路径 `jobs=0`、`asset_tasks=0`、图片/视频请求 0；图片与视频只能由后续显式操作发起 |

## 场景矩阵

| 场景 | 基线实际 | 证据 |
| --- | --- | --- |
| 合法小稿贯通 | 通过 | 新贯通测试第 1 项 |
| 长稿跨段 | 通过（整稿按位置读取，长稿目录覆盖全部原文） | 既有 `script-source-analysis.test.ts` 的长稿用例 |
| 同名人物 | 通过（全文身份核对可保留两个独立同名人物） | 既有 `script-source-story-parts.test.ts` 同名用例 |
| 已结算截断 | 通过（已保存截断正文再次进入时提交闭合并法条目，不重复购买） | 既有 `script-source-story-list-cursor.test.ts` |
| 真实未知 | 通过（未知派发只保留，不自动重发） | 新贯通测试未知用例 |
| 人物漏关系 | 拒绝（阶段契约提示缺少人物关系） | 新契约用例 |
| 九栏缺一 | 拒绝（缺少分集大纲时不能按完整大纲交付） | 新契约用例 |
| 新场空 ID | 通过（缺失 ID 的场次新建，原场次 ID 保留） | 新场景用例 |
| 中间坏场 | 拒绝（整次提交回滚，已有场次内容不变） | 新场景用例 |
| 过期确认 | 拒绝（旧画布签名 409，未写档案、镜头或准备缓存） | 新画布用例 |
| 选两场只回一场 | 拒绝（返回子集时 409，不静默丢场、不写入） | 新分镜用例 |
| 固定时长 | **已知缺项**：复核接口 `duration_mode=preserve` 仍接受被改动的场次时长并返回 200 | 对照脚本 `scripts/workflow-replay-gaps.mjs`；默认测试未把该行为写成通过 |
| 参考已齐 | 通过（显式空覆盖也能表示无需参考；复查无缺项） | 新贯通测试第 1 项 |
| 画布写入失败 | 拒绝且无缓存/档案写入 | 新画布用例 |
| 回执丢失 | 通过（相同成功后提交再次返回原回执，不重复写镜头/档案） | 新画布用例；既有画布准备回执重试用例 |
| 图片/视频派发 | 0 次（加入画布不等于开始生成） | 新贯通测试计数 |

矩阵按“场景 → 断言/证据 → 已知局限”组织，新增场景只需在夹具中追加场次或在新测试中追加分支；固定时长缺项保留在独立对照脚本，不加入默认必红测试。

## 集成接口与观测点

贯通路径实际调用：

1. `POST /api/projects/:id/script/source?model_id=...`（上传并启动分析）
2. `GET /api/projects/:id/script/source`、`GET /api/projects/:id/script/source/production`
3. `POST /api/projects/:id/script/director/chat`、`PUT /api/projects/:id/script/director/draft`
4. `POST /api/projects/:id/script/source/production/prepare`
5. `POST /api/projects/:id/script/storyboard/context`
6. `POST /api/projects/:id/script/storyboard/review`
7. `POST /api/projects/:id/script/storyboard/commit`
8. `POST /api/projects/:id/script/canvas/check`、`POST /api/projects/:id/script/canvas/commit`
9. `POST /api/projects/:id/script/storyboard/canvas`

观测直接读取项目文档、场次、镜头、画布准备缓存、`jobs`、`asset_tasks` 和模拟供应商实际请求名；没有复制一套业务判断。

## 局限（具体到环节）

- **画布节点**：`storyboard/canvas` 只返回镜头与可选的方案/目标画布；`canvas_nodes` 由前端 `importStoryboardGraph`/`addScriptCanvasNodes` 生成。本次后端验收因此只能确认 `canvas_nodes=0` 和交接结果完整；节点复用、参考节点和旧素材保留由既有 `web/test/canvas-storyboard-import.test.ts` 覆盖，不在本贯通测试中重复实现前端。
- **阶段模型派发**：大纲与人物两阶段走真实阶段合同和模拟供应商；场景与道具通过同一阶段确认接口写入合成夹具，分集正文通过文档保存接口写入，未为每一项再模拟提取/设计子任务。因此本基线证明确认、依赖和贯通写入，不证明各阶段真实生成质量。
- **原稿分析**：统一稿、目录和全剧整合均为确定性夹具；长稿、同名人物和截断恢复引用既有专门回归，不把合成结果当作真实模型语义质量。
- **固定时长**：复核接口未消费 `duration_mode`，会接受被改动的场次时长；保存接口同样缺少该参数校验。默认测试不对此写通过断言，独立脚本输出 `expected=422, actual=200, verdict=known_gap`。
- **选两场只回一场**：保存接口从返回的 `scenes` 反推范围，因此子集会以“资料已更新”409 被拒绝，而不是精确的“缺少场次”422；没有丢场或写入，但错误信息仍可改进。
- **未知结果**：只验证不自动重发一次未知分析请求，不覆盖真实供应商账单核对。
- 未使用真实业务数据、模型、媒体、Langfuse 凭据或部署，也没有读取任何密钥。

## 基线检查结果

- 新增贯通测试：7/7 通过（`node --import tsx --test backend/test/workflow-offline-acceptance.test.ts`）。
- 新增测试未改动业务代码；本分支只新增夹具、测试、对照脚本和本文档。
- `npm run check` 通过（架构与 UI 守卫）。
- `npm run build` 在基线 main `7a9d735` 和本分支同样失败，错误位于 `backend/src/modules/script/script-source-analysis.ts`、`script-source-map.ts`、`visual-profiles.ts` 的类型检查，不是本次新增测试造成；日志：`/private/var/folders/rm/6c0y215s7bb5h66h4kvqsv2w0000gn/T/opencode/workflow-replay-build.log` 与 `workflow-replay-baseline-build.log`。
- 相关既有回归存在基线旧失败，不是本任务新增。独立基线副本（main `7a9d735`，未修改源码，仅按锁文件安装依赖）重跑同一组文件：141 项测试中 128 通过、13 失败；13 项均在 `script-source-analysis.test.ts` 的整合/恢复场景，日志：`/private/var/folders/rm/6c0y215s7bb5h66h4kvqsv2w0000gn/T/opencode/workflow-replay-baseline-targeted.log`。本分支同组运行的多出项为新增测试；新增测试 7/7 通过。
- 目标回归中长稿、同名人物、已结算截断、原稿制作、画布准备等具名用例单独运行通过；并行运行全套文件时 `script-source-story-list-cursor.test.ts` 曾因负载超时文件级失败，单独运行 6/6 通过，未在本次修改中放宽断言。
- 固定时长对照脚本输出：`node --import tsx scripts/workflow-replay-gaps.mjs`，基线结果为 `expected=422, actual=200, verdict=known_gap`。
