# 剧本冻结到画布的离线验收基线

> 固定基线：main `7a9d735257e7fb1faa35e25406d67ff8564fd01b`。
> 核对日期：2026-12-14。实际产品：本 PR #27 当前树（产品行为=基线）+ 从 `7a9d735` 一次性完整叠加 A `cffe0ab` + `7d5492c`、B `16763fd` + `712ae58`、C `b0aea1c` + `a67e3ddd`、D `c7b97fd` + `f849d8b`、E `5adbcff` + `b290d59`。被测代码 SHA：`c2bde7f888536570ecd458ca44efc821f4c5fc45`；本文件随后的文档提交仅改文档，不影响测试结果。脚本：本 PR 当前 `scripts/workflow-replay-gaps.mjs`（读取外部 `workflow-replay-expected.json` 的 33 项）与 `scripts/workflow-replay-correlation.mjs`（读取同一外部清单的 17 项）。
> 本次返修起点：PR 分支 `Ussik/workflow-replay` `dab20ce2c1f52d38b68844da831848805ecf428f`；本轮代码提交 `c2bde7f`，文档提交单独列在报告中。
> 历史对照版本：旧分镜 `2dcadd7b902c169ec9e777704acda890a5518000`；新分镜 `0a9cc75030a882f8f2e69557495dedbb38bdb0d9`；旧追踪 `9865b8150604da93cb42e6f8ea0a47f402733fbe`、`c319e4873d7d6540e2f4d5affd5526a96f95d380`、更旧 `3b8c28644c44eeefbf647356b15aeb06177b6fcc`。
> 验收 PR：<https://github.com/Ussik/ai-video-creation-tools/pull/27>。
> 本记录只使用隔离临时数据库、合成原稿和模拟文本供应商；不代表真实模型质量、时延、费用、真实媒体生成或真实画布节点写入。

## 运行方式

所有命令都在一次性副本中执行，并显式把数据库指到临时目录；不要在主工作区默认 `data/` 上跑既有套件。

```bash
set -e
WORK=$(mktemp -d)
REPO=/path/to/ai-video-creation-tools
BASE=7a9d735257e7fb1faa35e25406d67ff8564fd01b
PR=c2bde7f888536570ecd458ca44efc821f4c5fc45   # 被测代码 SHA
export VIDEO_STUDIO_DATA_DIR="$WORK/db"
mkdir -p "$VIDEO_STUDIO_DATA_DIR"
mkdir -p "$WORK/repo"
git -C "$REPO" archive "$BASE" | tar -x -C "$WORK/repo"
git -C "$REPO" diff "$BASE" "$PR" | git -C "$WORK/repo" apply
cd "$WORK/repo"
npm ci
npm run build:shared

# 正常验收：set -e，预期全绿
node --import tsx --test backend/test/workflow-offline-acceptance.test.ts
node --import tsx --test backend/test/workflow-offline-restart-process.test.ts

# 基线已知红：捕获精确退出码并逐项断言失败/缺项，不用 || true
set +e
node --import tsx scripts/workflow-replay-gaps.mjs --strict > "$WORK/baseline-gaps-strict.json" 2> "$WORK/baseline-gaps-strict.err"; baseline_gaps=$?
node --import tsx scripts/workflow-replay-correlation.mjs --strict > "$WORK/baseline-corr-strict.json" 2> "$WORK/baseline-corr-strict.err"; baseline_corr=$?
set -e
test "$baseline_gaps" -eq 1
test "$baseline_corr" -eq 1
node scripts/workflow-replay-check-report.mjs "$WORK/baseline-gaps-strict.json" \
  "fixed-duration-review,fixed-duration-commit-save-only,fixed-duration-commit-production" \
  "two-scenes-credential-resign-one,two-scenes-subset-new-single-request,references-ready-zero-dispatch,handoff-preflight-signature,target-duration-credential-40,target-duration-credential-omitted-red,target-duration-preview-only-keeps-saved,saved-fixed-duration-shot-edit-production,reestimated-shot-duration-legal-handoff,lost-old-shot-update-and-production,two-scenes-missing-acceptance-409,two-separately-saved-plans-combined,update-candidate-omits-existing-shot,physically-deleted-old-shot-production"
node scripts/workflow-replay-check-report.mjs "$WORK/baseline-corr-strict.json" - - --unsupported
echo "REACHED baseline strict"

# report 模式是只读摘要，不作为 strict 通过
node --import tsx scripts/workflow-replay-gaps.mjs > "$WORK/baseline-gaps-report.json"
node --import tsx scripts/workflow-replay-correlation.mjs > "$WORK/baseline-corr-report.json"
echo "REACHED baseline report"

# 既有覆盖
node --import tsx --test backend/test/script-source-production.test.ts
node --import tsx --test --test-name-pattern='long-script maps cover' backend/test/script-source-analysis.test.ts
node --import tsx --test backend/test/script-canvas-preparation.test.ts
TSX_TSCONFIG_PATH=web/tsconfig.json node --import tsx --test web/test/canvas-storyboard-import.test.ts
echo "REACHED existing coverage"
```

相关既有覆盖（同一临时库、单进程逐文件）：

```bash
node --import tsx --test backend/test/script-source-production.test.ts
node --import tsx --test --test-name-pattern='long-script maps cover' backend/test/script-source-analysis.test.ts
node --import tsx --test backend/test/script-canvas-preparation.test.ts
TSX_TSCONFIG_PATH=web/tsconfig.json node --import tsx --test web/test/canvas-storyboard-import.test.ts
```

`script-source-story-parts` 与 `script-source-story-list-cursor` 旧套件在未设置 `VIDEO_STUDIO_DATA_DIR` 时会建默认 `data/studio.db`，因此移出日常复跑清单；如确需运行，只在一次性副本内设置 `VIDEO_STUDIO_DATA_DIR="$WORK/db"` 后再跑，并在结束后核对副本未生成 `data/studio.db`，不得指向既有数据库。实测：设置该变量后，`script-source-story-parts` 与 `script-source-story-list-cursor` 的数据库写入 `$VIDEO_STUDIO_DATA_DIR/studio.db`，副本根目录未生成 `data/`。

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
| 两场凭据重签一场 | 不能拿两场规划凭据缩成一场保存；A-D/E 下 detail 明确“原规划选场与本次候选不一致/不能缩成部分场次”，不是通用签名冲突；基线无凭据能力时该专用断言未执行，记 missing | 对照脚本 `two-scenes-credential-resign-one` |
| 用户真正发起单场新请求 | 用单场重算签名可正常写入 2 镜，另一场无镜头；PR #29 下凭据/验收仅含该单场 | 对照脚本 |
| 逆序 ID | 候选逆序仍按 `scene_id` 对齐，镜头顺序跟随场景身份 | 新测试与对照脚本 |
| 固定时长（基线） | **已知缺项**：原 8 秒被改成 5+4 后，显式 review 与独立 commit/仅保存均仍返回 200 并写入；commit 使用候选自身合计，未独立核对原目标 | 对照脚本 3 个 fail，`--strict` 退出 1 |
| 固定时长（历史开发组合，非本轮主结论） | 显式 review 和两种 commit 均 422，detail 明确“保留原时长”，写前写后快照不变、零派发 | 历史：`2dcadd7b` 29/32；`0a9cc75` 31/32；`0a9cc75+16763fd` 32/32 |
| 指定总时长携原凭据 | 源 30 秒经真实 `/storyboard/plan` 按 40 秒目标规划，带原凭据 review/commit 200，验收 `target_duration=40`、镜头 20+20，源场次更新为 40 | 对照脚本 `target-duration-credential-40`（真实规划入口） |
| 指定总时长省略凭据 | `4484f04` 仍 200 实写 30（明确红项）；`2dcadd7` 恢复 40 秒目标并 422，detail“分镜规划总时长必须为 40 秒”，零镜头/验收/新证据/派发 | 对照脚本 `target-duration-credential-omitted-red` |
| 新稿仅预览 | 旧 40 秒方案先经生产入口验证 `verified`；真实 `/storyboard/plan`+`/storyboard/preview` 返回预览 1 场，旧 shots/验收/目标不变 | 对照脚本 `target-duration-preview-only-keeps-saved` |
| 保存后镜头改时长 | 固定 8 秒已保存 4+4，经真实 `PATCH /api/shots/:id` 改成 5+4，再准备参考并走 `/storyboard/canvas`：`2dcadd7` 仍 200 `verified`（真实误报红项）；`0a9cc75` 精确 422 `storyboard_production_shot_duration_changed`，detail 含“5 秒…4 秒/恢复原时长”，且验收/画布节点/派发均不变 | `2dcadd7` 红；`0a9cc75` 绿；对照脚本 `saved-fixed-duration-shot-edit-production` |
| 恢复原时长合法交接 | 5+4 被拒后将首镜改回 4 秒，重新准备参考，`/storyboard/canvas` 返回 200 `verified`，镜头 [4,4] | 同一场景；`0a9cc75` |
| 明确重新估时合法交接 | 8 秒场按真实 `/storyboard/plan` + `duration_mode=reestimate` 规划为 9 秒 5+4，commit 后场次 9 秒，准备参考并交接 200 `verified`、`duration_mode=reestimate` | 对照脚本 `reestimated-shot-duration-legal-handoff` |
| 丢失单枚旧镜头（更新/生产） | 同场两枚旧镜头，场次仍在，仅丢一枚：真实 review 后更新 409 `storyboard_target_shots_changed`（detail 明确“已有镜头已变化（丢失…）”）；生产入口 409 `storyboard_production_shots_lost`（detail 明确“原有镜头已丢失/回收站”）；验收数、派发数不变，两行镜头仍保留 | 对照脚本 `lost-old-shot-update-and-production`；`simulation boundary` 见下 |
| 新式两场缺验收 | 两场方案完整交接 `verified`；删除验收后部分选场与全选都 409 `storyboard_production_acceptance_missing`；无关单场历史 200 `legacy_unverified`，不写镜头 | 对照脚本 `two-scenes-missing-acceptance-409` |
| 两场分别保存合选 | 分别规划/保存 A、B 两场后合选：200 `verified`、`scene_judgments=2`、`credential_id=null`、`review_status=not_reviewed`、4 个 shot；丢一镜 409 `storyboard_production_shots_lost`；3+5 等总时长 422 `storyboard_production_shot_duration_changed` | 对照脚本 `two-separately-saved-plans-combined`；`0a9cc75` 缺 `16763fd` 时为红 |
| 预检签名交接（E） | 预检返回 64-hex `handoff_signature`，不建画布；缺失/旧签名 409 `storyboard_production_confirmation_required`/`storyboard_production_handoff_changed` 且零副作用；携正确签名正式确认 200 `verified`，只建 1 个画布、`canvas_pending=0` | 对照脚本 `handoff-preflight-signature`；A-D 能力缺失为 missing，E 通过 |
| 更新候选省略既有 ID | 行仍存在但更新候选省略一个既有 `shot_id`：422 且 detail 明确“不能删除/保留本场所有已”，镜头、验收、准备和规划请求不变；与生产丢镜 `shots_lost` 区分 | 对照脚本 `update-candidate-omits-existing-shot` |
| 物理删除旧镜头 | 隔离库物理删除一枚已保存镜头后生产入口 409 `storyboard_production_shots_lost`，验收/派发不变，另一行保留；与软删分列 | 对照脚本 `physically-deleted-old-shot-production` |
| 无历史合法 30/40 秒 | 30 秒源场和 40 秒源场各自无历史目标均可保存，镜头 15+15 / 20+20 | 对照脚本 `no-history-legal-30/40` |
| 错误来源控制 | “时长方式”无关 409、无关 422、仅新增评审证据、内容改写均被对应判定识别为失败/变更 | 4 个 executable negative controls |
| 参考已齐 | 复查 `needs_analysis=[]`，文本/图片/视频请求计数不增，PR #29 下返回 `plan_acceptance.status=verified` | 新贯通测试 |
| 非空视觉档案 | 首次写：1 档案/1 场景关联/1 镜头用途/1 回执；触发器失败后以上全部回滚为 0；重复提交后实际行、内容和关联仍为 1 份。重放响应 `created_profiles` 若为 1，只作为“首次回执原样回显”分类，脚本同时核对实际新增为 0，不再把回显计数当作新增行 | 新视觉档案用例与对照脚本 |
| 真实画布事务失败 | 通过临时库触发器强制事务失败：接口 500，档案、镜头、准备缓存、请求回执全部回滚，写前写后快照一致 | 新画布用例与对照脚本 |
| 画布回执丢失 | 成功后模拟客户端丢失回执并重试：返回原镜头，持久化快照不变，准备缓存/回执各 1 份，不重复写 | 新画布用例与对照脚本 |
| 图片/视频派发 | 加入画布和参考复查均不派发媒体任务 | 新贯通测试 |

### 用例清单与缺能力判定

`scripts/workflow-replay-gaps.mjs` 从外部 `scripts/workflow-replay-expected.json` 读取 33 个期望用例 ID，执行结束用同一个 `inventoryDiff` 与实际记录比对；缺失、跳过或断言未执行生成 `verdict=missing`，`--strict` 对 `fail`、`missing`、`duplicates`、`extra` 都非零退出。基线（无凭据/时长能力）为 16 pass / 3 fail / 14 missing，不把缺能力、未执行断言或任意 409/422 自动判过。`harness-negative-controls` 调用与正式清单相同的 `inventoryDiff`/`unknownPolicyOk`/`businessCodeMatches`：删一个场景、重复一个 ID、加一个额外项、跨场景 unknown、错误业务码都必须判错。实测跳过 `lost-old-shot-update-and-production`、把 `canvas-receipt-loss-replay` 改成重复的 `stale-page-confirmation`、添加 `extra-scenario` 均使 strict 退出 1。

### 负向控制（为什么不是只靠绿数）

| 检查 | 正向断言 | 能判错的反例 |
| --- | --- | --- |
| 分析调用 | 7 类各一次，集合相等、依赖顺序成立 | 缺一项、重复一项或总量变化都会失败；统一稿/目录顺序颠倒也会失败 |
| 阶段文档 | 19 份逐项存在、标题/正文/状态相等 | 删掉一份、复用旧正文或让模型输出落入人物分支都会失败 |
| 无场次覆盖 | 正常镜头生成覆盖行 | 传入 `source_scene_id=null` 时夹具直接抛出，不生成伪造覆盖 |
| 分集导入 | 只导入所选集的 2 场 | 导入其他集、重复场次或覆盖手改场次会失败；重复提交用例断言复用而非新增 |
| 中间坏场（跨项目真实场次） | 同一临时库另一项目的真实场次 ID 使整次提交回滚，两个项目的场次都不变 | 若写入任一项目、或只回滚当前项目即失败 |
| 逆序 ID | 镜头跟随 `scene_id` | 若按候选数组位置写入，source_scene_id 顺序与预期不同 |
| 旧页面 / 删除 | 旧签名和删除后的确认被拒绝，零写入 | 若返回 200 或写缓存/镜头即失败 |
| 重复提交 | 屏障并发只写一次、一次 `replayed` | 若两次都新建镜头，总数为 4 而不是 2 |
| 参考已齐 | 复查无缺项，文本/图片/视频计数不增 | 初始 `needs_analysis` 非空；错误覆盖预写返回 422 |
| 真实事务失败 | 触发器造成 500，档案/镜头/缓存/回执全回滚 | 任一行残留或出现成功回执即失败；重试成功并只有一份回执 |
| 固定时长 | review/commit 应 422 且 detail 明确保留原时长；零写入、零新增派发 | 基线实际 200 且写入；PR #29 副本实际 422，二者均被记录 |
| 未知结果 | 同进程重建/独立进程重启后均 409，独立进程派发 0、总派发仍为 1 | 再发一次、独立进程新增派发或新增分析运行都会失败 |

`--strict` 在基线因固定时长三项真实偏差退出 1。历史开发步骤（非本轮主结论）：叠加旧分镜 `2dcadd7` 后 32 项中 29 pass、3 红，strict 1；叠加 `0a9cc75` 后 31/32；再叠加 `16763fd` 后 32/32，strict 0。这样既证明错误行为能判错，也证明新合同不是被默默跳过；红项未被隐藏或降级。

## 固定时长与单场边界

固定时长缺项分三层保留，避免只修一道检查就假绿：

1. 显式 `review`：`duration_mode=preserve` 时，候选把原 8 秒改成 9 秒（5+4），必须拒绝。
2. 独立 `commit`：不依赖 review 的当前返回，直接为同一候选写入可用复核凭据（基线为旧 review evidence，PR #29 为 target-bound credential），分别验证 `save_only=false` 与 `save_only=true`；两者都必须拒绝，且镜头、`shot_plan_requests`、凭据/验收、转制作均为零。
3. 直接验库：镜头、方案、准备缓存、请求回执、`storyboard_plan_credentials`/`storyboard_plan_acceptances`（存在时）的写前写后快照均从 SQLite 读取，不以接口返回代替持久化事实。

对照脚本本轮结果：基线 33 个场景中 16 pass、3 fail、14 missing；A-D 各 32/33（handoff 能力缺失 1 项，strict 1），E 33/33。历史开发组合（非本轮主结论）：`2dcadd7` 29/32（3 红）、`0a9cc75` 31/32、`16763fd` 32/32；对应 strict 依次为 1/1/0。基线固定时长错误是 200（并非 422），新分镜副本则三项均为 422。判定要求 detail 明确包含“保留原时长”，同时拒绝“时长方式”等无关错误；不能只看状态码或任意 422。默认测试未对错误行为写通过断言。

保存后镜头改时长的负例不接受任意 409/422：旧版必须真的复现 200 `verified`（红项）；新版必须同时满足 422、业务码 `storyboard_production_shot_duration_changed`、detail 同时出现新时长与目标时长/恢复/重估提示、验收与画布节点与派发计数写前写后不变。恢复原时长与明确重新估时都必须走真实入口并得到 200 `verified`。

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
| 当前新增验收 | `node --import tsx --test backend/test/workflow-offline-acceptance.test.ts backend/test/workflow-offline-restart-process.test.ts` | 2026-12-14：11+1=12 项，通过 |
| 另五文件基线组 | `script-source-analysis`（17）+ `script-source-story-parts`（55）+ `script-source-story-list-cursor`（6）+ `script-source-production`（22）+ `script-canvas-preparation`（41） | 2026-12-13 核对：141 项，128 通过、13 失败，均在 `script-source-analysis.test.ts` |

## 组合回放（A/B/C/D）

严格使用固定锚点，不按版本改预期，不用最新头替代：

```bash
set -e
BASE=7a9d735257e7fb1faa35e25406d67ff8564fd01b
PR=c2bde7f888536570ecd458ca44efc821f4c5fc45   # 被测代码 SHA
A29=cffe0ab8b651c5e6d0fe50adeb6deed932a1885b
A28=7d5492c870b3f3a1f4a62340423ad9a491404425
B29=16763fd67b86b2a2908bfb16f3a4130b64aecaf0
B28=712ae58bfc99cc12ea8c01f413664bb0b667d92d
C29=b0aea1cfdc9e89374fe62b0a0e4076a95a5bdbcc
C28=a67e3dddb80ad245f2bc424e16850984473fee18
D29=c7b97fd4728c4cb9288eb12752528bea18d41634
D28=f849d8bb5a89388d8465b1ec8b266280cfa07d93
E29=5adbcff53af9067d05d05ed6c2945137a8f48028
E28=b290d59e1fa87ea829d4e230415a4a0b68a05075
WORK=$(mktemp -d)

build_combo() { # $1=dir $2=#29 $3=#28
  mkdir -p "$1"
  git -C "$REPO" archive "$BASE" | tar -x -C "$1"
  git -C "$REPO" diff "$BASE" "$PR"  | git -C "$1" apply   # #27 完整差异（含 fixtures/断言/JSON）
  git -C "$REPO" diff "$BASE" "$2"   | git -C "$1" apply   # #29 完整差异
  git -C "$REPO" diff "$BASE" "$3"   | git -C "$1" apply   # #28 完整差异
  (cd "$1" && npm ci && npm run build:shared)
}

build_combo "$WORK/A" "$A29" "$A28"
build_combo "$WORK/B" "$B29" "$B28"
build_combo "$WORK/C" "$C29" "$C28"
build_combo "$WORK/D" "$D29" "$D28"
build_combo "$WORK/E" "$E29" "$E28"
```

基线副本只叠加 `$BASE` 与 `$PR`，不叠加 #29/#28：

```bash
mkdir -p "$WORK/base27"; git -C "$REPO" archive "$BASE" | tar -x -C "$WORK/base27"
git -C "$REPO" diff "$BASE" "$PR" | git -C "$WORK/base27" apply
(cd "$WORK/base27" && npm ci && npm run build:shared)
```

每个副本串行运行（单进程、逐文件）；A/B 的 correlation 红项按固定清单断言：

```bash
for combo in A B C D E; do
  export VIDEO_STUDIO_DATA_DIR="$WORK/db-$combo"; rm -rf "$VIDEO_STUDIO_DATA_DIR"; mkdir -p "$VIDEO_STUDIO_DATA_DIR"
  cd "$WORK/$combo"
  node --import tsx --test backend/test/workflow-offline-acceptance.test.ts
  node --import tsx --test backend/test/workflow-offline-restart-process.test.ts
  set +e
  node --import tsx scripts/workflow-replay-gaps.mjs --strict > "$WORK/$combo-gaps-strict.json" 2> "$WORK/$combo-gaps-strict.err"; gaps_status=$?
  node --import tsx scripts/workflow-replay-correlation.mjs --strict > "$WORK/$combo-corr-strict.json" 2> "$WORK/$combo-corr-strict.err"; corr_status=$?
  set -e
  case "$combo" in
    A|B|C|D) test "$gaps_status" -eq 1; node scripts/workflow-replay-check-report.mjs "$WORK/$combo-gaps-strict.json" - "handoff-preflight-signature" ;;
    E) test "$gaps_status" -eq 0; node scripts/workflow-replay-check-report.mjs "$WORK/$combo-gaps-strict.json" - - ;;
  esac
  case "$combo" in
    A) test "$corr_status" -eq 1; node scripts/workflow-replay-check-report.mjs "$WORK/$combo-corr-strict.json" "failed-receipt" - ;;
    B) test "$corr_status" -eq 1; node scripts/workflow-replay-check-report.mjs "$WORK/$combo-corr-strict.json" "failed-receipt,same-operation-reject-then-success,late-conflict-after-success,source-recovery-422-real,parent-success-commit-409" - ;;
    C|D|E) test "$corr_status" -eq 0; node scripts/workflow-replay-check-report.mjs "$WORK/$combo-corr-strict.json" - - ;;
  esac
  echo "REACHED combo $combo"
done
```

主结果（仅本次实跑）：

| 组合 | default | gaps report | gaps strict | corr report | corr strict |
| --- | --- | --- | --- | --- | --- |
| 基线：`BASE` + #27 | 12/12，0 | 33：16 pass / 3 fail / 14 missing，0 | 1 | supported=false，0 | 1 |
| A：`cffe0ab` + `7d5492c` | 12/12，0 | 33：32 pass / 0 fail / 1 missing（handoff），0 | 1 | 16/17，0 | 1 |
| B：`16763fd` + `712ae58` | 12/12，0 | 33：32 pass / 0 fail / 1 missing（handoff），0 | 1 | 12/17，0 | 1 |
| C：`b0aea1c` + `a67e3dd` | 12/12，0 | 33：32 pass / 0 fail / 1 missing（handoff），0 | 1 | 17/17，0 | 0 |
| D：`c7b97fd` + `f849d8b` | 12/12，0 | 33：32 pass / 0 fail / 1 missing（handoff），0 | 1 | 17/17，0 | 0 |
| E：`5adbcff` + `b290d59`（联调快照） | 12/12，0 | 33/33，0 | 0 | 17/17，0 | 0 |

首次明确拒绝按请求实际语义判定为 `failed/failed`（无原有任务、无派发、无写入），同库重启后仍为 `failed`；成功后再遇迟到 409 保持 `succeeded/confirmed/saved`，先拒后同 request_id 成功只写一次。A 的 `failed-receipt` 实际仍为 `running/unknown`、重启为 `interrupted/unknown`，因此是**真红/已知缺口**（旧 15 项脚本把它判绿属伪绿）；B 另因拒绝原因仍在 `unknown_facts` 红。C/D 17/17、E 17/17 与 33/33 正确；E 的 `handoff-preflight-signature` 走预检+正式确认并证明写入一次，A-D 该项为能力缺失（missing），不迁就 A/B，也不按版本切换预期。

历史对照（旧脚本或旧锚点，非本轮主结论；只保留有明确脚本版本与实跑证据的行）：

| 历史组合 | 当时脚本/口径 | 结果 |
| --- | --- | --- |
| `2dcadd7` | 32 项脚本（历史组合） | 29/32，3 红 |
| `0a9cc75` | 32 项脚本（历史组合） | 31/32，1 红（合选） |
| `0a9cc75` + `9865b81` | 当时 15 项 correlation | 11/15 |
| `0a9cc75` + `c319e48` | 当时 15 项 correlation | 12/15 |
| `2dcadd7` + `3b8c286` | 当时 15 项 correlation | 10/15 |
| `16763fd` + `3691b7e` | 当时 15 项 correlation | 14/15（双重计数） |
| A `cffe0ab` + `7d5492c`（旧 15 项脚本） | 旧脚本 | 15/15 伪绿：首次拒绝 `running/unknown` 被判过 |
| A-D（旧 32 项脚本） | 旧脚本 | 32/32 strict 0；当前 33 项新增 E-only handoff 场景后为 32/33、strict 1 |

### 批次边界与未覆盖

- 1A 工具稿提交、1B 取消及迟到回包、九栏单补、Web 画布节点落盘分别属于后续对应批次；本轮不声称已覆盖，也不把合成分支写成应用联通证据。
- 供应商晚到：`source-recovery-422-real` 用真实 `request-recovery/prepare` 与可控 `analysis_runs` 状态 `running→ready` 做对照，断言拒绝子轮与仍运行的父级分离、派发/尝试数不增；使用确定性回包，不依赖随机延时。
- 取消：基线公开路由若只能经 #26 的任务台账到达，则留“#26 + #27”具名组合验证；本轮不修改业务、不放松断言。现有 `cancel-control` 仅证明 correlation 插件逻辑，已标 `synthetic-fastify-plugin-only`。
- “中间坏场”已改为同一临时库内另一项目的真实场次，并断言该项目场次未被改写；不再使用不存在的占位 ID。

差异原因：

- 旧分镜三红：保存后 4+4→5+4 的生产入口仍 200 `verified`；新式两场方案删验收后只选一场仍 200 `legacy_unverified`；两场分别保存的方案不能合选（`0a9cc75` 缺 `16763fd` 的逐场组合）。
- 新分镜 `0a9cc75` 在 `backend/src/modules/storyboard/storyboard-plan-credential.ts` 的 `assertStoryboardPlanAcceptance` 中加入 `shot_durations`、丢镜头/时长专用错误，并让 `hasSavedStoryboardCredentialForSceneScope` 按“相关已保存凭据”判定；`backend/src/modules/storyboard/storyboard-planning.ts` 的画布入口传入逐镜时长与来源。
- 新分镜增量 `16763fd` 把转制作改为 `composeStoryboardProduction` 逐场组合，新增 `scene_judgments`、`verified_scene_ids`、`legacy_scene_ids`、`storyboard_production_acceptance_ambiguous`，并让预览按 plan identity 恢复过期草稿；因此两场分别保存的合选、丢镜/等总时长调整、重开预览场次数都转为可断言。
- 基线三个固定时长红项来自 review/commit 仍用候选自身合计；`2dcadd7` 起改为 target-bound 复核，三个转绿。
- 追踪断言分母按脚本版本分列，不混写：早期 11 项脚本在 `9865b81` 为 11/11；`781709e` 脚本（13 项）在 `9865b81` 为 11/13、在 `3b8c286` 为 8/13；15 项脚本在 `9865b81` 为 11/15、在 `3b8c286` 为 10/15；当前 17 项脚本 A 16/17、B 12/17、C/D/E 17/17。新脚本不要求旧版仍保持旧分母。
- 叠加 `c319e48` 后追踪增至 13 项：`source-delivery-classification`（`not_sent` 不计派发/结算、`rejected` 计派发计结算但不计成功并产生 `provider_rejected`、无证据 `failed` 只计 `dispatch_evidence_missing`）与 `stop-operation-stage`（stop 子轮 `stage=operation_stop`、`local_stop_requested`、父级仍 `succeeded`）；在 `9865b81` 上这两项分别为 `dispatch=6/settlement=5` 和 `stage=canvas_preparation`，正好判错。

新合同能力按明确版本边界识别：凭据模块文件不存在才视为已知旧基线；文件存在但加载失败直接报错，不降级成旧合同。缺能力或断言未执行必须非零，不计为通过。

## 追踪分支最小集成验证

追踪能力不在当前基线，因此作为可单列验证，不进入默认测试，也不对未合并生产实现加硬依赖。本轮固定 #29 `cffe0ab8b651c5e6d0fe50adeb6deed932a1885b`、#28 `7d5492c870b3f3a1f4a62340423ad9a491404425`；`16763fd` + `712ae58` 为旧组合对照，`9865b81`、`c319e48`、`3b8c286`、`3691b7e` 另列，不互相替代。

命令（在一次性组合副本中执行；分镜基线为新分镜 `0a9cc75`，再叠加 #29/#28 指定提交）：

```bash
node --import tsx scripts/workflow-replay-correlation.mjs
node --import tsx scripts/workflow-replay-correlation.mjs --strict
```

临时组合必须从干净的 `7a9d735` 一次性叠加完整差异，不能只套某个增量：`git diff 7a9d735 <PR head>`（含 `backend/test/fixtures`）+ `git diff 7a9d735 cffe0ab` + `git diff 7a9d735 7d5492c`。仅本地、未改任何对方文件或分支。

结果（A 16/17、B 12/17、C/D/E 17/17；旧 15 项脚本的 A 15/15 为伪绿；逐项 `execution`/`integration` 见脚本输出）：

| 检查 | 结果 |
| --- | --- |
| 基线 7a9d735（无追踪模块） | `supported=false`，明确标为未支持，strict 1，不是通过 |
| 成功写入回执 | 200；correlation `terminal=succeeded`、`confirmation=confirmed`、`persistence=saved`、`model_dispatch=0`，operation alias 两端非空且同一 |
| 同操作重试 | 两次 200，第二次 `replayed=true`；同一非空 correlation/alias；独立 `fetch` 计数 0，写前 `{plans:0,shots:0,acceptances:0}` → 写后 `{plans:1,shots:2,acceptances:1}`，第二次重放后快照不变 |
| 首次明确拒绝 | 409 `ai_source_conflict`；业务 correlation `terminal=failed`、`termination=failed`、`confirmation/persistence=unknown`；拒绝原因在 view 的 `history_facts`（持久列 `historical_facts`）含 `request_rejected`、`ai_source_conflict`、`write_not_committed`，当前 `unknown_facts` 不携带；`model_dispatch=0`，镜头/规划请求/验收 0；独立进程重启（同库）后仍 `failed` |
| 先拒后同请求成功 | 首次 409 `ai_source_conflict`，随后同 `request_id`/operation 正确提交 200 `succeeded/confirmed/saved`；history 保留拒绝原因，当前 unknown 不携带；`shot_plan_requests=1`、`shots=2` |
| 成功后迟到 409 | 成功 200 后再发错误签名 409；终态仍 `succeeded/confirmed/saved`，history 保留拒绝原因，当前 unknown 不携带；`shot_plan_requests=1`、`shots=2`，不回退或追加写入 |
| 画布交接 | 200，`links` 含 `canvas_handoff_commit`，回执 `succeeded/confirmed/saved`，验收 `verified`，交接回执可追到原 commit |
| 真实 `unknown_delivery` | 真实 `canvasPreparationRuns` 被接受后中断，run 状态 `unknown`；correlation `terminal=unknown`、`business_success=false`、unknown 含 `unknown_delivery`；DB `terminal_state=unknown`，导出元数据 `unknown`，模拟重启后仍 `unknown` |
| 恢复子轮终态 | recovery 子轮按自身业务身份解析到 storyboard 成功，存储/导出/重启都为 `succeeded`；`parent_id` 指向根且不指向自身；后续不确定子轮保持 `unknown`，不借用父级旧成功 |
| 父成功后 commit 409 | 首次 409 直接返回 409 + `canvas_preparation_adoption_blocked`；独立 action receipt 为 `unknown`，`history_facts` 含 `commit_rejected`/`canvas_preparation_adoption_blocked`，当前 unknown 不携带；父级仍 `succeeded`；成功提交为 `succeeded/confirmed/saved`，再次 409 不回退 action 或父级 |
| 取消 | 明确取消为 `cancelled` 且 `business_success=false`，unknown 含 `cancel_confirmed`；未确认取消保持 `unknown` + `cancel_unconfirmed` |
| plan → commit 关联 | 不同 `request_id` 的 commit 通过稳定键关联到规划任务 `storyboard_commit_plan`，画布交接关联到该 commit；签名不匹配的 commit 不产生该关联 |
| 控制/候选不冒充派发与节点写入 | visual analyze 与 node proposal 均为 `succeeded` 且 `confirmation/persistence=not_requested`、`model_dispatch=0`；proposal 只记 `candidate_proposal`、`proposal_not_written`，`canvas_nodes=0` |
| 假绿负向控制 | 双空、单空、串单操作、列表外 unknown、跨场景 unknown、错误业务码都判定失败；缺能力 strict 非零；普通报告保留 `supported=false` 与原因 |

### 增量追踪 `c319e48` 与 `3691b7e`

当前脚本共 17 项，strict 从 `scripts/workflow-replay-expected.json` 读取独立固定清单逐项比对。A（`cffe0ab` + `7d5492c`）16/17（`failed-receipt` 真红），B（`16763fd` + `712ae58`）12/17（5 红），C（`b0aea1c` + `a67e3dd`）17/17，D（`c7b97fd` + `f849d8b`）17/17。历史 15 项脚本的 A 15/15 是伪绿；`3691b7e` 14/15、`c319e48` 12/15、`9865b81` 11/15、`3b8c286` 10/15 为当时口径。

| 检查 | 结果 |
| --- | --- |
| `not_sent` 不计派发/结算 | 8 条 attempt 聚合 `dispatch=6`、`settlement=3`、`unknown_dispatch=1`、`model_success=1`；`not_sent` 既不计派发也不计结算 |
| `rejected` 按交付事实分类 | `delivery=rejected` 计派发与结算，但不算模型成功，并产生 `provider_rejected`；不接受“failed 状态即失败事实”的粗略推断 |
| 无证据 `failed` 只计缺口 | 无 `delivery` 且未派发的 `failed` 进入 `unknown_dispatch`，产生 `dispatch_evidence_missing`，不冒充结算或成功 |
| `dispatched` + `delivery=unknown` | 逐条断言 `dispatch=dispatched`、`settlement=unknown`、`model_success=false`，且不计入 `unknown_dispatch`；只有没有派发证据的 `failed` 才计 `unknown_dispatch=1`。旧 #28 `3691b7e` 把该 attempt 同时计派发与未知派发（`unknown_dispatch=2`），本脚本判红；`712ae58`/`7d5492c` 的 `!dispatch && ...` 修正后为 1 |
| 独立计数与写入 | 首拒/重试/迟到冲突都在 `globalThis.fetch` 拦截计数（0）和真实表 `shot_plan_requests`/`shots`/`storyboard_plan_acceptances` 前后快照下断言；不依赖被测模块自报的 `model.dispatch_count` |
| `stop` 属于 `operation_stop` | `/api/ai-operations/:id/stop` 的子轮 `stage=operation_stop`，unknown 含 `local_stop_requested`，父级仍 `succeeded` |
| 版本对照 | `9865b81` 上 `source-delivery-classification`、`stop-operation-stage`、`recovery-child-terminal`、`source-recovery-422-real` 失败；`c319e48` 修正前两项与子轮身份，`3691b7e` 修正恢复拒绝隔离与逐条 attempt 但仍有双重计数，`712ae58` 修正 `!dispatch` 后才通过 |

### 真实路由与模拟注入分开计算

`workflow-replay-correlation.mjs` 输出的每项 `checks[]` 都带 `execution` 和 `integration`：

| execution | 检查 | 证据强度 |
| --- | --- | --- |
| `buildApp-real-route` | `success-receipt`、`canvas-handoff-link`、`same-operation-retry`、`failed-receipt`、`same-operation-reject-then-success`、`late-conflict-after-success`、`real-plan-commit-handoff`、`source-recovery-422-real` | 真实 `buildApp` + 临时 SQLite + 模拟模型；`plan→commit→交接` 和 `request-recovery/prepare 422→父后续成功` 都是应用路由证据 |
| `real-canvas-run-direct-business-op` | `unknown-delivery` | 真实 `canvasPreparationRuns` 产生 unknown run，但业务 operation 为直接创建 |
| `direct-db-source-ledger` / `direct-db-correlation-api` | `source-delivery-classification`、`recovery-child-terminal` | 直接写隔离库/直接调 correlation API，证明分类与持久化，不是路由联通 |
| `synthetic-fastify-plugin-only` | `parent-success-commit-409`、`cancel-control`、`plan-commit-link`、`candidate-not-dispatch`、`stop-operation-stage` | 仅注册 correlation 插件的合成 Fastify；只证明插件逻辑，不能写作应用联通证据 |
| `harness-logic` | `negative-controls` | 双空/串单操作/列表外 unknown/跨场景 unknown/错误业务码负控 |

`3691b7e` 的真实路由用例已直接复用并实跑：`source-recovery-422-real` 覆盖父已成功后再 422 不重写父、父仍运行后 run 变 ready 才成功、重启后仍一致；`real-plan-commit-handoff` 覆盖真实 plan→commit→画布交接的 `storyboard_commit_plan` 与 `canvas_handoff_commit` 链接。

责任模块：`backend/src/modules/observability/operation-correlation.ts`（source attempt 逐条分类、恢复拒绝隔离、stop 阶段）与 `backend/src/infrastructure/observability/operation-correlation-store.ts`（子轮/commit 回执持久化）。

固定清单与反向自测：

- `workflow-replay-correlation.mjs` 从外部 `scripts/workflow-replay-expected.json` 读取 17 个 `expectedChecks`，运行结束用同一 `inventoryDiff` 与实际 `checks[]` ID 比对；`missing`/`duplicates`/`extra` 任一非空，strict 退出非零。`inventoryDiff` 同时检查外部 expected 自身的重复（`inventoryDiff(['a','a'],['a'])` 返回 `duplicates:['a']`），不会因为同时删预期和漏运行而失真。
- `workflow-replay-check-report.mjs` 对 `records`/`checks` 都核对外部完整清单、重复、额外、缺失、失败，以及 `inventory`/`failed`/`missing`/`total`/`passed` 与记录矛盾；给基线报告人为加重复/额外/改 missing 均实测退出 1。
- `negative-controls` 调用与正式检查相同的 `inventoryDiff`、`unknownPolicyOk`、`businessCodeMatches`、`countMatches`：删项、重复、外部 expected 重复、额外项、成功回执混入 `cancel_confirmed`/`unknown_delivery`/`provider_rejected`/`ai_output_contract`、当前 unknown 与 history 互换、错误业务码、计数不匹配都必须判错；不是常量自证，也不按已运行集反推应测集。
- 拒绝事实集合 `rejectionFacts` 是 `rejectionHistoryPolicy.allowed` 与 `forbiddenCurrent` 的单一来源；`ai_output_contract` 同时在当前拒绝集合中，成功回执的当前 unknown 或 history 携带它都会判红。
- 成功回执使用 `successUnknownPolicy`（允许集 + 必须集）；失败回执使用 `rejectionHistoryPolicy` 并要求 `request_rejected`、`ai_source_conflict`、`write_not_committed` 同时存在。view 字段是 `history_facts`，持久列是 `historical_facts`；首次明确拒绝在 C/D 为 `state=failed`、`termination=failed`、`confirmation/persistence=unknown`，A 仍为 `running/unknown`（真红），B 因拒绝原因仍在 `unknown_facts` 红。
- 真实“曾失败后成功”不误伤：`parent-success-commit-409` 的 action 首次 409 为 `unknown` 且 history 含 `commit_rejected`/`canvas_preparation_adoption_blocked`；成功提交后 terminal 为 `succeeded/confirmed/saved`，history 仍保留上述原因，当前 unknown 不携带。
- 分镜 gaps 侧同样用 `inventoryDiff` 固定 33 项，并实测跳过一个场景、重复场景 ID、额外项都会 strict 非零。

脱敏最小复现：执行上面的 strict 命令；查看 `checks[]`。成功回执仍有 `storyboard_snapshot_unknown` 等 expected unknown，缺少 planning snapshot 与版本/环境关联；这是追踪链缺口，不是验收脚本放宽。

真实 Web 节点写入回执未就绪，留待后续画布阶段。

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
- **视觉档案重放计数**：重复提交实际新增档案/关联为 0；若响应 `created_profiles` 回显首次回执的 1，脚本把它分类为 `echoed_original_receipt_count`，并与实际新增数 0 一起断言；只有既报非原回执计数又新增行才判失败。未改生产实现。
- **阶段模型派发**：大纲与人物走阶段合同和模拟供应商；场景、道具与分集正文使用同一确认/文档接口写入合成夹具，未为每一项再模拟提取/设计子任务，不证明真实生成质量。
- **原稿分析**：统一稿、目录和全剧整合为确定性夹具；长稿、同名人物和截断恢复引用既有专门回归，不把合成结果当作真实语义质量或账单证据。
- **固定时长**：基线生产实现仍使用候选自身的场次合计；review 与 commit 都缺少原目标校验。`0a9cc75` 副本已改为保存时逐镜时长与丢镜头专用错误；本次未修改生产代码，也未合并该副本。
- **模拟边界（丢失单枚旧镜头）**：`DELETE /api/shots/:id` 需要回收站预览流程，无法通过公开 API 只丢一枚已保存镜头；脚本在隔离临时库直接软删该行，再走真实 review/commit 与真实 `/storyboard/canvas`。因此“更新 409 `storyboard_target_shots_changed`”和“生产 409 `storyboard_production_shots_lost`”是真实接口与真实错误码，但触发删除是测试夹具模拟。
- **模拟边界（物理删除旧镜头）**：公开 `DELETE /api/shots/:id` 需要回收站预览，不能在隔离库走真实物理删除；脚本直接 `DELETE FROM shots` 模拟数据丢失。软删与物理删除分列，二者都必须得到 `storyboard_production_shots_lost`，且不把自己算作业务写入。
- **模拟边界（更新候选省略既有 ID）**：走真实 `/storyboard/plan` 与真实校验，返回 422；模型审计派发会增加，但镜头、验收、准备、规划请求不变。它与生产入口的 `storyboard_production_shots_lost` 是不同层级的拒绝。
- **模拟边界（新式两场缺验收）**：已保存验收只能因数据丢失/迁移消失，无法用公开 API 删除；脚本在隔离临时库删除验收与历史凭据，再验证部分选场/全选 409 `storyboard_production_acceptance_missing` 与无关历史 200 `legacy_unverified`。`legacy_unverified` 和 `not_reviewed` 都不等于已独立评审，文档与断言均未这样表述。
- **默认测试的种子评审**：`workflow-offline-acceptance.test.ts` 中 reversed/duplicate/stale 等用例仍用 `retainCandidateReview` 直接种评审证据，这是夹具注入，不冒充真实复核；真实 `plan/review` 路由证据在对照脚本中另列。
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
| 固定时长 / 子集 / 逆序 | 未覆盖或只覆盖单一检查 | 当前脚本 33 个期望用例：基线 16 pass/3 fail/14 missing；+`2dcadd7` 29/32、+`0a9cc75` 31/32、+`16763fd` 32/32（历史 32 项口径）；A-D 32/33（handoff missing）、E 33/33；追踪 C/D/E 17/17（A 16/17、B 12/17 为真实红）；strict 对偏差、缺能力、缺记录均非零 |
| 未知重启 | 仅同进程重试 | 同进程重建 + 独立进程复用同库、台账、尝试、派发数 |

基线新增严格场景有 3 项 fail：固定时长 review、仅保存 commit、转制作 commit，均与当时生产实现不符；没有把失败改成功，也没有删除既有断言。组合 PR #29 后这 3 项转为 pass。既有基线旧失败仍为 `script-source-analysis.test.ts` 的 13 项整合/恢复场景，与本次新增文件无关。

基线对照前提：在 main `7a9d735` 的独立临时副本执行 `npm ci && npm run build:shared`，不带本 PR 新增测试，再运行上面“相关既有覆盖”的同一组命令；基线该组为 141 项中 128 通过、13 失败，失败项均在 `script-source-analysis.test.ts`。本分支同组多出的项是新增测试，新增测试本身 12/12 通过（acceptance 11 + 独立进程 1）。该副本只用于只读核对，未修改主工作区或其他分支。

`npm run build` 在基线和本分支同样失败于既有业务类型错误（`script-source-analysis.ts`、`script-source-map.ts`、`visual-profiles.ts`），不是本次测试改动造成。`npm run check` 通过。以上是测试观测，不是生产修复或真实模型验收。
