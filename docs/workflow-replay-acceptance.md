# 剧本冻结到画布的离线验收基线

> 固定基线：main `7a9d735257e7fb1faa35e25406d67ff8564fd01b`。
> 本次返修起点：PR 分支 `Ussik/workflow-replay` `32f2cf34c891bb36c925ba86004f0a071df43308`。
> 验收 PR：<https://github.com/Ussik/ai-video-creation-tools/pull/27>。
> 本记录只使用隔离临时数据库、合成原稿和模拟文本供应商；不代表真实模型质量、时延、费用、真实媒体生成或真实画布节点写入。

## 运行方式

```bash
npm ci
npm run build:shared

# 默认测试：只断言已确认的正确行为，不锁定错误行为
node --import tsx --test backend/test/workflow-offline-acceptance.test.ts

# 单次运行全部对照场景；report 模式总退出 0，strict 模式遇到偏差非零退出
node --import tsx scripts/workflow-replay-gaps.mjs
node --import tsx scripts/workflow-replay-gaps.mjs --strict
```

相关既有覆盖：

```bash
node --import tsx --test backend/test/script-source-production.test.ts
node --import tsx --test --test-name-pattern='long-script maps cover' backend/test/script-source-analysis.test.ts
node --import tsx --test --test-name-pattern='two independent people with the same name' backend/test/script-source-story-parts.test.ts
node --import tsx --test --test-name-pattern='saved truncated text' backend/test/script-source-story-list-cursor.test.ts
node --import tsx --test backend/test/script-canvas-preparation.test.ts
TSX_TSCONFIG_PATH=web/tsconfig.json node --import tsx --test web/test/canvas-storyboard-import.test.ts
```

## 冻结样例与真值

夹具：`backend/test/fixtures/workflow-replay.ts`；贯通测试：`backend/test/workflow-offline-acceptance.test.ts`；对照脚本：`scripts/workflow-replay-gaps.mjs`。

合成稿为两集三场：第 1 集两场、第 2 集一场，含两名人物、对白与明确集标题。固定观测值：

| 环节 | 冻结真值 |
| --- | --- |
| 上传分析 | 7 类契约各一次：统一稿、目录、全剧概览、人物、时间线、伏笔、不确定事项；按集合和依赖校验，允许独立任务并发；状态 `ready`，完整有效稿可读 |
| 阶段确认 | 大纲九栏 9 份、人物与关系 2 份、场景 4 份、道具 4 份，共 19 份正式文档；逐项核对实际存在、标题、正文和 `ready` 状态 |
| 分集场次 | 原稿目录第 1 集 2 场、第 2 集 1 场；只导入第 1 集时新增 2 场，不串集；重复提交复用，旧版本/手改不覆盖（既有 production 回归） |
| 分镜 | 选 2 场生成 4 镜，每场 8 秒、每镜 4 秒；复核通过后一次写入 |
| 画布参考 | 无独立参考档案时，两个场次都要求显式“无需参考”决定；提交后两场 `needs_analysis` 为空 |
| 画布交接 | 返回 4 个已确认镜头；后端不直接写 `canvas_nodes` |
| 媒体派发 | 此路径 `jobs=0`、`asset_tasks=0`、文本/图片/视频新增请求均为 0 |

## 对照矩阵

默认测试中的“✓”表示已断言；对照脚本的“pass”表示基线行为符合要求，“fail”是明确保留的已知缺项。

| 场景 | 基线现况 | 证据 |
| --- | --- | --- |
| 合法小稿贯通 | 10/10 新测试通过 | 新贯通测试 |
| 分析任务并发与依赖 | 按集合和数量校验；统一稿早于目录，目录早于全剧任务 | 新贯通测试 |
| 阶段文档实际存在 | 19 份逐项核对标题、正文、状态；模型阶段不再落入“人物”默认分支 | 新贯通测试 |
| 长稿跨段 / 同名人物 | 既有专门用例通过 | 既有测试 |
| 已结算截断 | 已保存截断正文再次进入时提交合法条目，不重复购买 | 既有测试 |
| 真实未知 | 重启后仍保留：快照 `failed`、请求 `dispatched/unknown`、尝试 `settled/unknown`、分析任务未完成；再次操作 409，实际派发仍为 1 | 新贯通测试 |
| 人物漏关系 / 九栏缺一 | 阶段契约拒绝并指出缺失项 | 新契约用例 |
| 新场空 ID | 缺失 ID 的场次新建，原场次 ID 保留 | 新场景用例 |
| 中间坏场 | 整次提交回滚，已有场次内容不变 | 新场景用例 |
| 过期确认 / 旧页面 | 旧签名 409，未写镜头或画布缓存 | 新分镜、画布用例 |
| 并发编辑 | 旧页面确认期间编辑场次后提交被拒绝，零镜头写入 | 新分镜用例 |
| 重复提交 | 相同 `request_id` 经屏障并发提交，一次写入、一次回执重放，镜头不重复 | 新分镜用例 |
| 明确删除 | 删除场次后旧确认 422，无画布缓存；旧镜头不挂到其他场次 | 新分镜、画布用例 |
| 选两场只回一场 | 旧两场签名提交单场子集 409，不静默丢场；原两场候选与签名保留在报告中 | 新测试与对照脚本 |
| 用户真正发起单场新请求 | 用单场重算签名可正常写入 2 镜，另一场无镜头 | 对照脚本 |
| 逆序 ID | 候选逆序仍按 `scene_id` 对齐，镜头顺序跟随场景身份 | 新测试与对照脚本 |
| 固定时长 | **已知缺项**：原 8 秒被改成 5+4 后，显式 review 与独立 commit/仅保存均仍返回 200 并写入；commit 使用候选自身合计，未独立核对原目标 | 对照脚本 3 个 fail |
| 参考已齐 | 复查 `needs_analysis=[]`，文本/图片/视频请求计数不增 | 新贯通测试 |
| 真实画布事务失败 | 通过临时库触发器强制事务失败：接口 500，档案、镜头、准备缓存和成功回执全部回滚 | 新画布用例与对照脚本 |
| 画布回执丢失 | 成功后模拟客户端丢失回执并重试：返回原镜头，准备缓存和回执各 1 份，不重复写 | 新画布用例与对照脚本 |
| 图片/视频派发 | 加入画布和参考复查均不派发媒体任务 | 新贯通测试 |

### 负向控制（为什么不是只靠绿数）

| 检查 | 正向断言 | 能判错的反例 |
| --- | --- | --- |
| 分析调用 | 7 类各一次，集合相等、依赖顺序成立 | 缺一项、重复一项或总量变化都会失败；统一稿/目录顺序颠倒也会失败 |
| 阶段文档 | 19 份逐项存在、标题/正文/状态相等 | 删掉一份、复用旧正文或让模型输出落入人物分支都会失败 |
| 无场次覆盖 | 正常镜头生成覆盖行 | 传入 `source_scene_id=null` 时夹具直接抛出，不生成伪造覆盖 |
| 分集导入 | 只导入所选集的 2 场 | 导入其他集、重复场次或覆盖手改场次会失败；重复提交用例断言复用而非新增 |
| 逆序 ID | 镜头跟随 `scene_id` | 若按候选数组位置写入，source_scene_id 顺序与预期不同 |
| 旧页面 / 删除 | 旧签名和删除后的确认被拒绝，零写入 | 若返回 200 或写缓存/镜头即失败 |
| 重复提交 | 屏障并发只写一次、一次 `replayed` | 若两次都新建镜头，总数为 4 而不是 2 |
| 参考已齐 | 复查无缺项，文本/图片/视频计数不增 | 初始 `needs_analysis` 非空；错误覆盖预写返回 422 |
| 真实事务失败 | 触发器造成 500，档案/镜头/缓存/回执全回滚 | 任一行残留或出现成功回执即失败；重试成功并只有一份回执 |
| 固定时长 | review/commit 应 422 且零写入 | 当前实际 200 且写入，`--strict` 已因此非零退出 |
| 未知结果 | 重启后 409，派发数仍为 1 | 再发一次或新增分析运行会使计数失败 |

`--strict` 当前因固定时长三项真实偏差退出 1，说明对照器不是“只写通过”；其余场景同时保留合法正例与错误反例，生产修复后应全部转为 pass。

## 固定时长与单场边界

固定时长缺项分三层保留，避免只修一道检查就假绿：

1. 显式 `review`：`duration_mode=preserve` 时，候选把原 8 秒改成 9 秒（5+4），必须拒绝。
2. 独立 `commit`：不依赖 review 的当前返回，直接为同一候选写入通过的复核证据，分别验证 `save_only=false` 与 `save_only=true`；两者都必须拒绝，且镜头、`shot_plan_requests`、转制作均为零。
3. 直接验库：镜头数、准备缓存、方案提交记录、回执均从 SQLite 读取，不以接口返回代替持久化事实。

对照脚本当前结果：12 个场景中 9 个 pass、3 个 fail，失败项正是上述 review、仅保存 commit、转制作 commit。`--strict` 退出码为 1；修复生产实现后同一命令应全部 pass 并退出 0。默认测试未对错误行为写通过断言。

单场边界同时保留正反例：

- 两场原请求的旧签名提交单场子集：409，零写入；报告保留原两场 scene ID、候选数量和原签名。
- 用户真正发起单场新请求并重算签名：200，可正常保存和继续制作。
- 候选数组逆序：仍按 `scene_id` 对齐，不按数组位置错配。
- 真实合同原因以响应中的业务码/说明为准；409/422 但原因不符或仍写入，对照脚本判定失败。

## 原稿未知与重启

未知用例不把观察到的 `failed` 当业务终态：

- 原稿快照保留 `failed` 和错误文本，仅表示当前观察。
- `source_model_requests` 保留 `dispatched` / `unknown`。
- `model_request_attempts` 保留 `settled` / `unknown`。
- `analysis_tasks` 未完成，`analysis_runs` 仍只有一次。
- 在新应用实例（同一临时库，模拟服务重启）读取恢复信息后再次发起分析：409，实际供应商请求数不增加。
- 没有调用放弃/重开接口，因此没有授权新的付费请求。

## 集成接口与观测点

贯通路径实际调用：

1. `POST /api/projects/:id/script/source?model_id=...`（上传并启动分析）
2. `GET /api/projects/:id/script/source`、`.../production`
3. `POST /api/projects/:id/script/director/chat`、`PUT /api/projects/:id/script/director/draft`
4. `POST /api/projects/:id/script/source/production/prepare`
5. `POST /api/projects/:id/script/storyboard/context`、`.../review`、`.../commit`
6. `POST /api/projects/:id/script/canvas/check`、`.../commit`
7. `POST /api/projects/:id/script/storyboard/canvas`

观测直接读取项目文档、场次、镜头、画布准备缓存、`model_unit_checkpoints`、`jobs`、`asset_tasks` 和模拟供应商实际请求名，没有复制业务判断。

## 局限与未核实范围

- **画布节点写入回执**：基线没有后端“写入节点并返回回执”的接口，`storyboard/canvas` 只返回镜头与可选目标画布；节点由前端 `importStoryboardGraph`/`addScriptCanvasNodes` 生成。本次不伪造未来接口，只验证后端交接和 `canvas_nodes=0`，节点复用由既有 web 测试覆盖；真实 Web 节点写入回执需联调后再测。
- **画布写入失败**：本次触发的是准备缓存写入阶段的真实 SQLite 事务失败；前端节点图提交失败/远端写入失败尚未接入，不能称为完整画布写入失败。
- **阶段模型派发**：大纲与人物走阶段合同和模拟供应商；场景、道具与分集正文使用同一确认/文档接口写入合成夹具，未为每一项再模拟提取/设计子任务，不证明真实生成质量。
- **原稿分析**：统一稿、目录和全剧整合为确定性夹具；长稿、同名人物和截断恢复引用既有专门回归，不把合成结果当作真实语义质量或账单证据。
- **固定时长**：当前生产实现仍使用候选自身的场次合计；review 与 commit 都缺少原目标校验。对照脚本已记录，但本次未修改生产代码。
- **选两场只回一场**：旧签名拒绝是真实的 409 来源冲突，但没有“缺少场次”的精确业务码；没有丢场或写入，错误信息仍可改进。
- **未知结果**：只验证不自动重发和重启后的只读恢复，不覆盖真实供应商账单核对、放弃/重开授权或迟到回包。
- 未使用真实业务数据、模型、媒体、Langfuse 凭据或部署，也没有读取任何密钥。

## 修复前后记录

| 项目 | 返修前（`32f2cf3`） | 本次返修后 |
| --- | --- | --- |
| 贯通测试 | 7/7 | 10/10 |
| 分析调用校验 | 固定顺序精确数组 | 集合、数量和依赖；允许独立任务并发 |
| 阶段文档 | 只核对类型集合，存在 `?.length || 0` 掩盖缺失 | 必须存在并逐项核对标题、正文、状态 |
| 画布写入失败 | 写前 422 被当作写入失败 | 触发器强制真实事务失败并验回滚 |
| 回执丢失 | 仅重复提交 | 重复提交 + 持久化回执/准备/镜头计数 |
| 固定时长 / 子集 / 逆序 | 未覆盖或只覆盖单一检查 | 12 场景单次报告；strict 对偏差非零 |
| 未知重启 | 仅同进程重试 | 新应用实例、台账、尝试、派发数 |

新增失败只来自新增的严格场景：固定时长 review、仅保存 commit、转制作 commit 三项与生产实现不符；没有把失败改成功，也没有删除既有断言。既有基线旧失败仍为 `script-source-analysis.test.ts` 的 13 项整合/恢复场景，与本次新增文件无关。

基线对照前提：在 main `7a9d735` 的独立临时副本执行 `npm ci && npm run build:shared`，不带本 PR 新增测试，再运行上面“相关既有覆盖”的同一组命令；基线该组为 141 项中 128 通过、13 失败，失败项均在 `script-source-analysis.test.ts`。本分支同组多出的项是新增测试，新增测试本身 10/10 通过。该副本只用于只读核对，未修改主工作区或其他分支。

`npm run build` 在基线和本分支同样失败于既有业务类型错误（`script-source-analysis.ts`、`script-source-map.ts`、`visual-profiles.ts`），不是本次测试改动造成。`npm run check` 通过。以上是测试观测，不是生产修复或真实模型验收。
