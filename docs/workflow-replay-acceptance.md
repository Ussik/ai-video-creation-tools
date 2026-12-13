# 剧本冻结到画布的离线验收基线

> 固定基线：main `7a9d735257e7fb1faa35e25406d67ff8564fd01b`。
> 本次返修起点：PR 分支 `Ussik/workflow-replay` `580214c9ddf4c4fbe05c784d9a884ac13d854515`（原验收首提交 `32f2cf3`）。
> 验收 PR：<https://github.com/Ussik/ai-video-creation-tools/pull/27>。
> 本记录只使用隔离临时数据库、合成原稿和模拟文本供应商；不代表真实模型质量、时延、费用、真实媒体生成或真实画布节点写入。

## 运行方式

```bash
npm ci
npm run build:shared

# 默认测试：只断言已确认的正确行为，不锁定错误行为
node --import tsx --test backend/test/workflow-offline-acceptance.test.ts
# 独立进程复用同一临时库，验证未知请求不会新增派发
node --import tsx --test backend/test/workflow-offline-restart-process.test.ts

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

夹具：`backend/test/fixtures/workflow-replay.ts`；贯通测试：`backend/test/workflow-offline-acceptance.test.ts`；独立进程测试：`backend/test/workflow-offline-restart-process.test.ts`；子进程入口：`backend/test/fixtures/workflow-replay-restart-child.mjs`；对照脚本：`scripts/workflow-replay-gaps.mjs`；追踪最小集成脚本：`scripts/workflow-replay-correlation.mjs`。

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
| 合法小稿贯通 | 12/12 新测试通过（acceptance 11 + 独立进程 1） | 新贯通测试、独立进程测试 |
| 分析任务并发与依赖 | 按集合和数量校验；统一稿早于目录，目录早于全剧任务 | 新贯通测试 |
| 阶段文档实际存在 | 19 份逐项核对标题、正文、状态；模型阶段不再落入“人物”默认分支 | 新贯通测试 |
| 长稿跨段 / 同名人物 | 既有专门用例通过 | 既有测试 |
| 已结算截断 | 已保存截断正文再次进入时提交合法条目，不重复购买 | 既有测试 |
| 真实未知 | 同进程重建和独立进程复用同库都保留：快照 `failed`、请求 `dispatched/unknown`、尝试 `settled/unknown`、任务未完成；再次操作 409，独立进程派发 0、总派发仍为 1 | 新贯通测试、独立进程测试 |
| 人物漏关系 / 九栏缺一 | 阶段契约拒绝并指出缺失项 | 新契约用例 |
| 新场空 ID | 缺失 ID 的场次新建，原场次 ID 保留 | 新场景用例 |
| 中间坏场 | 整次提交回滚，已有场次内容不变 | 新场景用例 |
| 过期确认 / 旧页面 | 旧签名 409，业务码为 `ai_source_conflict` 或目标码，写前写后快照与派发数不变 | 新分镜、画布用例与对照脚本 |
| 并发编辑 | 旧页面确认期间编辑场次后提交被拒绝，零镜头写入 | 新分镜用例 |
| 重复提交 | 相同 `request_id` 经屏障并发提交，一次写入、一次回执重放，镜头不重复 | 新分镜用例 |
| 明确删除 | 删除场次后旧确认 422，业务码/说明明确“不属于当前项目”；无画布缓存，旧镜头不挂到其他场次，持久表和派发数不变 | 新分镜、画布用例与对照脚本 |
| 选两场只回一场 | 旧两场签名提交单场子集 409 `ai_source_conflict`，写前写后持久状态不变；原两场候选与签名保留在报告中 | 新测试与对照脚本 |
| 两场凭据重签一场 | 不能拿两场规划凭据缩成一场保存；PR #29 下 detail 明确“原规划选场与本次候选不一致/不能缩成部分场次”，不是通用签名冲突 | 对照脚本 `two-scenes-credential-resign-one` |
| 用户真正发起单场新请求 | 用单场重算签名可正常写入 2 镜，另一场无镜头；PR #29 下凭据/验收仅含该单场 | 对照脚本 |
| 逆序 ID | 候选逆序仍按 `scene_id` 对齐，镜头顺序跟随场景身份 | 新测试与对照脚本 |
| 固定时长（基线） | **已知缺项**：原 8 秒被改成 5+4 后，显式 review 与独立 commit/仅保存均仍返回 200 并写入；commit 使用候选自身合计，未独立核对原目标 | 对照脚本 3 个 fail，`--strict` 退出 1 |
| 固定时长（PR #29 副本） | 显式 review 和两种 commit 均 422，detail 明确“保留原时长”，写前写后快照不变、零派发 | `4484f04d`：25 项 23 pass/2 红；`2dcadd7`：25 项 24 pass/1 红 |
| 指定总时长携原凭据 | 源 30 秒按 40 秒目标规划，带原凭据 review/commit 200，验收 `target_duration=40`、镜头 20+20，源场次更新为 40 | 对照脚本 `target-duration-credential-40` |
| 指定总时长省略凭据 | `4484f04` 仍 200 实写 30（明确红项）；`2dcadd7` 恢复 40 秒目标并 422，detail“分镜规划总时长必须为 40 秒”，零镜头/验收/新证据/派发 | 对照脚本 `target-duration-credential-omitted-red` |
| 新稿仅预览 | 旧 40 秒方案先经生产入口验证 `verified`；真实 `/storyboard/plan`+`/storyboard/preview` 返回预览 1 场，旧 shots/验收/目标不变 | 对照脚本 `target-duration-preview-only-keeps-saved` |
| 保存后镜头改时长 | 固定 8 秒已保存 4+4，经真实 `PATCH /api/shots/:id` 改成 5+4，参考准备 200，`/storyboard/canvas` 仍 200 `verified`；当前镜头 [5,4]、保存目标场景时长 8，属明确红项 | `4484f04`/`2dcadd7` 均复现；对照脚本 `saved-fixed-duration-shot-edit-production` |
| 无历史合法 30/40 秒 | 30 秒源场和 40 秒源场各自无历史目标均可保存，镜头 15+15 / 20+20 | 对照脚本 `no-history-legal-30/40` |
| 错误来源控制 | “时长方式”无关 409、无关 422、仅新增评审证据、内容改写均被对应判定识别为失败/变更 | 4 个 executable negative controls |
| 参考已齐 | 复查 `needs_analysis=[]`，文本/图片/视频请求计数不增，PR #29 下返回 `plan_acceptance.status=verified` | 新贯通测试 |
| 非空视觉档案 | 首次写：1 档案/1 场景关联/1 镜头用途/1 回执；触发器失败后以上全部回滚为 0；重复提交后实际行、内容和关联仍为 1 份。注意响应 `created_profiles` 仍报 1，虽未新增行，属计数偏差，单独实报 | 新视觉档案用例与对照脚本 |
| 真实画布事务失败 | 通过临时库触发器强制事务失败：接口 500，档案、镜头、准备缓存、请求回执全部回滚，写前写后快照一致 | 新画布用例与对照脚本 |
| 画布回执丢失 | 成功后模拟客户端丢失回执并重试：返回原镜头，持久化快照不变，准备缓存/回执各 1 份，不重复写 | 新画布用例与对照脚本 |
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
| 固定时长 | review/commit 应 422 且 detail 明确保留原时长；零写入、零新增派发 | 基线实际 200 且写入；PR #29 副本实际 422，二者均被记录 |
| 未知结果 | 同进程重建/独立进程重启后均 409，独立进程派发 0、总派发仍为 1 | 再发一次、独立进程新增派发或新增分析运行都会失败 |

`--strict` 在基线因固定时长三项真实偏差退出 1；叠加 `4484f04` 后 25 项中 23 pass、2 个明确红项，strict 退出 1；再叠加 `2dcadd7` 后 25 项中 24 pass、1 个明确红项，strict 退出 1。这样既证明错误行为能判错，也证明新合同不是被默默跳过；红项未被隐藏或降级。

## 固定时长与单场边界

固定时长缺项分三层保留，避免只修一道检查就假绿：

1. 显式 `review`：`duration_mode=preserve` 时，候选把原 8 秒改成 9 秒（5+4），必须拒绝。
2. 独立 `commit`：不依赖 review 的当前返回，直接为同一候选写入可用复核凭据（基线为旧 review evidence，PR #29 为 target-bound credential），分别验证 `save_only=false` 与 `save_only=true`；两者都必须拒绝，且镜头、`shot_plan_requests`、凭据/验收、转制作均为零。
3. 直接验库：镜头、方案、准备缓存、请求回执、`storyboard_plan_credentials`/`storyboard_plan_acceptances`（存在时）的写前写后快照均从 SQLite 读取，不以接口返回代替持久化事实。

对照脚本当前结果：基线 21 个场景中 18 个 pass、3 个 fail；叠加 4484f04 后 25 个场景中 23 个 pass、2 个明确红项（省略目标凭据、保存后镜头改时长）；`--strict` 基线/4484 均退出 1。基线固定时长错误是 200（并非 422），PR #29 副本则三项均为 422。判定要求 detail 明确包含“保留原时长”，同时拒绝“时长方式”等无关错误；不能只看状态码或任意 422。默认测试未对错误行为写通过断言。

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
- 同进程新 application instance（同一临时库）读取恢复信息后再次发起分析：409，实际供应商请求数不增加；测试名称明确为 same-process app rebuild。
- 另一个独立进程脚本 `backend/test/fixtures/workflow-replay-restart-child.mjs` 复用同一临时库，读取恢复并再次发起分析：409，独立进程派发计数为 0，总请求/尝试/分析运行仍各 1。
- 没有调用放弃/重开接口，因此没有授权新的付费请求。

## 错误来源与持久状态

不是只看 409/422，也不是看到“时长”就通过。对照脚本按以下顺序判定：

1. 读取 HTTP 状态、`code`、`category`、`detail`，并记录实际业务合同，不把前端提示当作业务码。
2. 固定时长必须同时满足：状态 422、存在非空业务 `code` 且不是来源冲突码、detail 明确包含“保留原时长”、不包含“时长方式”等无关原因。
3. 删除、过期、旧页面、子集拒绝还必须满足：允许的业务码（`ai_output_contract`、`ai_source_conflict`、目标码）加匹配 detail；`stateStable` 为真；派发计数不变。
4. 写前写后快照覆盖：`shots`、`storyboard_designs`、`script_canvas_preparations`、`model_unit_checkpoints`、`shot_plan_requests`、存在时的 `storyboard_plan_credentials`/`storyboard_plan_acceptances`。
5. 可执行负向控制：`fixed-duration-unrelated-error-control` 制造真实 409 `ai_source_conflict`（detail 含“时长方式”），`negative-control-unrelated-422` 制造无关 422，`negative-control-review-evidence-write` 只新增评审证据，`negative-control-content-overwrite` 改写场次内容；前三者都验证固定时长/无写入判定返回失败，后者验证快照能识别内容改写。

实际合同观察：

| 场景 | 基线 7a9d735 | PR #29 副本 `4484f04d` |
| --- | --- | --- |
| 固定时长 review | 200 `passed`，新增 1 条 `candidate_review_evidence`、模型派发 +1；旧文档“无写入”已修正为 `stateStable=false` | 422 `ai_output_contract`，detail “保留原时长”，评审证据/镜头/方案/准备/回执快照不变，零派发 |
| 固定时长 save-only commit | 200，写入 2 镜和方案请求 | 422 同上，零写入 |
| 固定时长转制作 commit | 200，写入 2 镜和方案请求 | 422 同上，零写入 |
| 删除后旧确认 | 422 `ai_output_contract` “所选场次不属于当前项目或重复” | 同左，零写入、镜头不重挂 |
| 过期画布确认 | 409 `ai_source_conflict` “剧本或视觉设定已更新” | 同左，零写入 |
| 两场子集旧签名 | 409 `ai_source_conflict` “资料…已更新” | 同左，零写入，原两场证据保留 |

## 70 项与 141 项口径

这是两组不同命令、不同日期/基线的数字，不能混写：

| 口径 | 命令 | 结果 |
| --- | --- | --- |
| 70 项历史返修前 | `node --import tsx --test backend/test/workflow-offline-acceptance.test.ts backend/test/script-source-production.test.ts backend/test/script-canvas-preparation.test.ts`（当时 acceptance 7 项） | 2026-12-13 返修前 7+22+41=70 项，全部通过 |
| 当前新增验收 | `node --import tsx --test backend/test/workflow-offline-acceptance.test.ts backend/test/workflow-offline-restart-process.test.ts` | 2026-12-13：10+1=11 项，通过 |
| 另五文件基线组 | `script-source-analysis`（17）+ `script-source-story-parts`（55）+ `script-source-story-list-cursor`（6）+ `script-source-production`（22）+ `script-canvas-preparation`（41） | 2026-12-13 核对：141 项，128 通过、13 失败，均在 `script-source-analysis.test.ts` |

## PR #29 本地组合回放

隔离回放顺序：

1. 在固定基线 `7a9d735` 上运行本 PR #27 的测试和对照脚本：新增测试 12/12；脚本 21 项中 18 pass、3 fail（固定时长），strict 退出 1。
   叠加分镜 `4484f04`（不含追踪）后：默认 12/12；脚本 25 项中 23 pass、2 个明确红项，strict 退出 1。
2. 在一次性副本 `$TMPDIR/workflow-replay-plus29` 中执行 `git archive HEAD | tar -x`，再用 `git apply` 应用 PR #29 的 `4484f04dc3a382e548b39d87e4168cf18524d24b` 差异；仅本地，不修改/推送 `Ussik/board-revalidation`。
3. 副本执行 `npm ci && npm rebuild better-sqlite3 && npm run build:shared`，再运行同一测试与脚本：新增测试 12/12；叠加 4484f04 后脚本 23/25、strict 1；叠加 2dcadd7 后 24/25、strict 1；再叠加追踪 3b8c286 后同一脚本 24/25，correlation 5/5、strict 0。
4. 差异原因：PR #29 把 `duration_mode=preserve` 传入 review/commit，并用服务端 target-bound credential 恢复原目标，不再使用候选自身合计；基线两处都缺少该复核。不是跳过场景，也不是放宽断言。
5. 新合同能力按明确版本边界识别：凭据模块文件不存在才视为已知旧基线；文件存在但加载失败直接报错，不降级成旧合同。表存在时核对凭据和验收 target 仅含所选单场；基线不存在时记录 `contract=legacy`，不伪造凭据。

## 追踪分支最小集成验证

追踪能力不在当前基线，因此作为可单列验证，不进入默认测试，也不对未合并生产实现加硬依赖。

命令（在一次性追踪组合中执行）：

```bash
node --import tsx scripts/workflow-replay-correlation.mjs
node --import tsx scripts/workflow-replay-correlation.mjs --strict
```

临时组合：本 PR #27 验收文件 + 新分镜 `2dcadd7b902c169ec9e777704acda890a5518000` + 追踪 `3b8c28644c44eeefbf647356b15aeb06177b6fcc`（旧分镜组合 `4484f04` 另行记录），仅本地、未改任何对方文件或分支。

结果：

| 检查 | 结果 |
| --- | --- |
| 基线 7a9d735（无追踪模块） | `supported=false`，明确标为未支持，不是通过 |
| 成功写入回执 | 200；correlation `terminal=succeeded`、`confirmation=confirmed`、`persistence=saved`、`model_dispatch=0` |
| 同操作重试 | 两次 200，第二次 `replayed=true`；同一非空 correlation/alias，`shot_plan_requests=1`、`shots=2`，无重复建档 |
| 失败回执 | 409；correlation `terminal=failed`、`confirmation=unknown`、`persistence=unknown`，unknown 明确含 `request_rejected`、`ai_source_conflict`、`write_not_committed`；alias 仍归属同一 correlation，`model_dispatch=0`，零镜头写入 |
| 画布交接 | 200，`links` 含 `canvas_handoff_commit`，回执 `succeeded/confirmed/saved`，验收 `verified`，交接回执可追到原 commit |
| 缺失链条 | 成功带 `storyboard_snapshot_unknown`、`contract_version_unknown`、`validation_version_unknown`、`environment_unknown`、`build_version_unknown`、`zero_dispatch_success`；失败另有 rejected 链。按 expected unknown 校验，出现列表外 unknown 即失败 |
| 严格模式 | 追踪组合 5/5 检查通过，退出 0；缺能力/无检查的 strict 非零 |
| 假绿负向控制 | 双空、单空、串单操作、列表外 unknown 都判定失败；缺能力 strict 非零；普通报告保留 `supported=false` 与原因 |
| 未覆盖 | `unknown_delivery` 画布未知交付、0310e79 的 plan 控制/派发证据、规划候选链接、取消任务、真实 Web 节点落盘仍未覆盖；5/5 只证明提交→交接最小链路 |

脱敏最小复现：执行上面的 strict 命令；查看 `checks[]`。成功回执已有 confirmed/saved、0 派发和 `canvas_handoff_commit` 链接，但仍缺 planning snapshot 与版本/环境关联；这是追踪链缺口，不是验收脚本放宽。

Web 实际节点未就绪，仍列为待验证。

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
- **画布写入失败**：本次触发的是准备缓存写入阶段的真实 SQLite 事务失败；非空视觉档案也验证了档案/关联回滚。前端节点图提交失败/远端写入失败尚未接入，不能称为完整画布写入失败。
- **视觉档案重放计数**：重复提交未新增视觉档案/关联，但响应 `created_profiles` 仍为 1；已作为业务计数偏差实报，不改生产实现。
- **阶段模型派发**：大纲与人物走阶段合同和模拟供应商；场景、道具与分集正文使用同一确认/文档接口写入合成夹具，未为每一项再模拟提取/设计子任务，不证明真实生成质量。
- **原稿分析**：统一稿、目录和全剧整合为确定性夹具；长稿、同名人物和截断恢复引用既有专门回归，不把合成结果当作真实语义质量或账单证据。
- **固定时长**：基线生产实现仍使用候选自身的场次合计；review 与 commit 都缺少原目标校验。PR #29 副本已改为按凭据目标复核，三项场景通过；本次未修改生产代码，也未合并该副本。
- **选两场只回一场**：旧签名拒绝是真实的 409 `ai_source_conflict`；业务说明包含“已更新/重新规划”，没有丢场或写入。没有伪造一个尚不存在的“缺少场次”专用码，错误信息仍可改进。
- **未知结果**：只验证不自动重发和重启后的只读恢复，不覆盖真实供应商账单核对、放弃/重开授权或迟到回包。
- 未使用真实业务数据、模型、媒体、Langfuse 凭据或部署，也没有读取任何密钥。

## 修复前后记录

| 项目 | 返修前（`32f2cf3`） | 本次返修后 |
| --- | --- | --- |
| 贯通测试 | 7/7 | 12/12（含独立进程） |
| 分析调用校验 | 固定顺序精确数组 | 集合、数量和依赖；允许独立任务并发 |
| 阶段文档 | 只核对类型集合，存在 `?.length || 0` 掩盖缺失 | 必须存在并逐项核对标题、正文、状态 |
| 画布写入失败 | 写前 422 被当作写入失败 | 触发器强制真实事务失败并验回滚 |
| 回执丢失 | 仅重复提交 | 重复提交 + 持久化回执/准备/镜头计数 |
| 固定时长 / 子集 / 逆序 | 未覆盖或只覆盖单一检查 | 21 场景基线；叠加 4484 后 25 场景、23 pass/2 明确红项；叠加 2dcadd7 后 25 场景、24 pass/1 红；strict 对偏差非零 |
| 未知重启 | 仅同进程重试 | 同进程重建 + 独立进程复用同库、台账、尝试、派发数 |

基线新增严格场景有 3 项 fail：固定时长 review、仅保存 commit、转制作 commit，均与当时生产实现不符；没有把失败改成功，也没有删除既有断言。组合 PR #29 后这 3 项转为 pass。既有基线旧失败仍为 `script-source-analysis.test.ts` 的 13 项整合/恢复场景，与本次新增文件无关。

基线对照前提：在 main `7a9d735` 的独立临时副本执行 `npm ci && npm run build:shared`，不带本 PR 新增测试，再运行上面“相关既有覆盖”的同一组命令；基线该组为 141 项中 128 通过、13 失败，失败项均在 `script-source-analysis.test.ts`。本分支同组多出的项是新增测试，新增测试本身 12/12 通过（acceptance 11 + 独立进程 1）。该副本只用于只读核对，未修改主工作区或其他分支。

`npm run build` 在基线和本分支同样失败于既有业务类型错误（`script-source-analysis.ts`、`script-source-map.ts`、`visual-profiles.ts`），不是本次测试改动造成。`npm run check` 通过。以上是测试观测，不是生产修复或真实模型验收。
