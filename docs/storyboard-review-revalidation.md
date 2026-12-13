# 分镜评审状态与转制作复验

本文说明分镜规划结果里的评审状态如何区分，以及“只保存分镜后加入画布”时服务端如何复验原始目标。画布开发只需读取服务端返回的判断，不用自己推断或信任客户端回填的通过标志。

## 状态怎么区分

分镜结果里的 `directing_review` 同时记录三层事实：

| 字段 | 含义 |
| --- | --- |
| `rules_passed` | 成稿通过了必填字段、镜头/场次时长、台词来源、旧镜 ID 等确定性规则。 |
| `outline_reviewed`、`outline_issues` | 镜头扩写前的大纲已由模型独立审查；这与成稿评审不是一回事。 |
| `independent_review` | 成稿的独立导演评审：`not_performed`、`passed`、`warnings`、`needs_work`、`inconclusive`、`invalidated`。 |

`status` 与界面的对应关系：

| `status` | 界面含义 |
| --- | --- |
| `not_reviewed` | 成稿规则通过、大纲已独立审查，但成稿独立评审未进行；可直接保存，不额外调用模型。 |
| `passed` | 成稿独立评审通过。 |
| `warnings` | 独立评审通过，但有需要创作者判断的提醒。 |
| `needs_work` | 独立评审未通过，需先修改并复查；不能保存或转制作。 |
| `review_inconclusive_no_action` / `review_inconclusive_needs_user` / `inconclusive` | 独立评审已发起但没有可采纳结论（无结论），与“未进行”明确不同。 |
| `pending_review` | 独立评审仍在进行。 |
| `edited` | 草稿被手工修改，原评审和凭据失效。 |

首次成稿默认是 `not_reviewed`。规划阶段只调用大纲生成、大纲独立审查和镜头扩写，不额外购买一轮成稿付费评审。用户需要时再点“复查当前草稿”。

## 服务端保存的原始目标

规划、独立复查和保存时，服务端把本次可信目标写入 `storyboard_plan_credentials` / `storyboard_plan_acceptances`：

- 原始选场（服务端 `scene_ids`）。
- 时长方式（`preserve` / `reestimate` / 指定总时长）和指定总时长。
- 旧方案每个场次的镜头 ID。
- 每个场次的来源指纹和来源版本签名。
- 每个已保存镜头所属方案（`shot_designs`）和评审相关内容签名（`shot_content_signatures`）。
- 目标视频模型签名。
- 规划或复核文本模型与供应商配置的 SHA-256 签名（只存签名，不存原始配置或密钥）。

提交与“只保存后加入画布”都按这个目标复验，而不是把候选自己的镜头时长总和当成目标。候选内容、来源、选场、旧镜或目标时长变化后，旧凭据失效，接口返回 409。提交和复核使用同一来源/规划要求校验：有效稿版本或仅 `instructions` 改变后，即使客户端用新上下文签名搭配旧 `review_id`，仅保存和直接提交也都会在写入前返回 409 `storyboard_target_source_changed`，不写镜头、验收或模型请求。正常同源保存、幂等重放和显式新规划不受影响。

`needs_work` 永远不能通过 `save_only` 或以无结论状态旁路；手工修改后原凭据不再匹配。未保存的旧凭据在文本模型或供应商配置变化后失效，返回 `storyboard_model_changed`，草稿仍可编辑并重新复查；已保存分镜保留提交时的验收记录，后续模型配置变化不会把历史成果改判为未保存草稿。

复核请求未带 `plan_credential_id` 或提交未带 `review_id` 时，服务端按同选场、同来源签名、同方案/时长方式、同目标视频模型查找原规划凭据并复用其目标，不会改用候选或源场次总和，也不会因缺凭据降级后反向签发通过结果。同一场次存在多个不同目标（例如不同指定总时长）时返回 409 `storyboard_target_ambiguous`，要求使用原规划凭据或重新规划；错误发生在模型派发和评审证据签发之前。

## 时长与选场的边界

- `preserve` 模式的原始目标就是源场次时长，不能用候选自己的镜头时长总和替代。固定 8 秒的场次，合法分配 4+4 可以保存并保持 8 秒；把场次改成 9 秒（5+4）会在复核和提交时被拒绝，既不能靠抬高处次时长绕过，也不能把 5+4 留在 8 秒场次里。
- 指定总时长仍以服务端绑定的目标为准；`reestimate` 才允许按剧情重新估时。
- 同一份完整规划不能通过重算子集场次的上下文签名缩成更少的场次提交。只要服务端保存过更大的规划意图（预览或任务），且候选场次内容与其中一致，复核、直接提交和仅保存提交都会拒绝。作者重新发起的单场规划有自己的精确范围记录，仍可正常复核和保存。
- 只保存后只选择其中部分场次加入画布属于部分制作：响应里的 `plan_acceptance.scene_ids` / `shot_ids` 仍然是完整原始目标，不会把方案说成单场方案。

## 画布开发可用的转制作判断

`POST /api/projects/:id/script/storyboard/canvas` 的响应新增：

```ts
handoff_signature?: string
plan_acceptance?: {
  status: 'verified' | 'legacy_unverified'
  reason: string
  mode: 'update' | 'redesign' | null
  duration_mode: 'preserve' | 'reestimate' | null
  target_duration: number | null
  scene_ids: string[]
  shot_ids: string[]
  credential_id: string | null
  review_status: 'not_reviewed' | 'passed' | 'warnings' | 'needs_work'
    | 'review_inconclusive_no_action' | 'review_inconclusive_needs_user' | 'inconclusive' | null
  verified_scene_ids?: string[]
  legacy_scene_ids?: string[]
  scene_judgments?: Array<{
    scene_id: string
    status: 'verified' | 'legacy_unverified'
    acceptance_id?: string
    credential_id: string | null
    review_status: 'not_reviewed' | 'passed' | 'warnings' | 'needs_work'
      | 'review_inconclusive_no_action' | 'review_inconclusive_needs_user' | 'inconclusive' | null
    mode: 'update' | 'redesign' | null
    duration_mode: 'preserve' | 'reestimate' | null
    target_duration: number | null
    shot_ids: string[]
    /** 手工补加或评审后手改、未被原独立评审覆盖的镜头。 */
    unreviewed_shot_ids?: string[]
  }>
}
```

- `verified`：所选范围全部按保存/提交时的原始目标复验通过；`scene_ids`、`shot_ids`、`duration_mode`、`target_duration`、`review_status` 可直接用于画布侧判断。`scene_ids`/`shot_ids` 是完整原目标，不一定等于本次交接镜头；`scene_judgments`、`verified_scene_ids` 只列本次实际选择的场次。
- `legacy_unverified`：所选范围并非全部可复验。可能是纯历史分镜，也可能是新方案与历史场次混选；`verified_scene_ids` / `legacy_scene_ids` / `scene_judgments` 给出逐场结果。画布不得把这种结果改称“已复核通过”，也不得把混合状态显示成全体已验；前端提示逐场列出“已复验通过 / 成稿独立评审未进行 / 含未评审补加或手改 / 缺少原始目标验收记录”，不能把新验收场次也归成历史。
- 每个场次按最新已保存世代及其验收证据判定：较新的保存版本缺少 acceptance 时，旧 acceptance 不能抵新，返回 409 `storyboard_production_acceptance_missing`；未保存预览不构成世代。多个场次分别保存时逐场选用各自最新验收；多份目标不同时 `credential_id`、`target_duration`、`review_status` 为 null。同一时刻存在多个无法唯一归属的已保存版本时返回 409 `storyboard_production_acceptance_ambiguous`。
- 验收查询按选中场次走 `storyboard_plan_acceptance_scenes` 关联表，不再用项目级 `LIMIT 200` 截断。同项目其它场次新增 199/200/201 条较新验收不会遮掉目标场的有效记录；旧库记录在首次初始化时从 payload 一次性回填关联行。保存世代和凭据也按选中场次筛选，不扫描无关历史。新保存版本缺验收、改时长或丢镜仍按原规则拦截。
- 共享总时长目标的验收在部分选场时仍核对全部场次、固定逐镜时长、丢镜和合计；独立逐场目标只核对所选场次，未选场次的时长/镜头时长/旧镜变化不阻塞当前部分制作。共享目标不能通过只选子集绕过。
- 一次 update 保存可以沿用分属不同方案的旧镜；验收按场次绑定实际镜头所属方案，不把跨方案更新当成项目级歧义。显式或省略 `design_id` 交接时，都取该场最新保存版本及其对应方案。只有同一场次内部镜头归属互相冲突或证据缺失时，才对该场返回 409 `storyboard_production_acceptance_ambiguous`，其他场次仍可交接；重新保存该场次即可恢复。旧数据没有 `shot_designs` 时按仍可查到的镜头归属兼容；无法确证归属的旧记录只保守拒绝相关场次。
- 保存后通过 `PATCH /api/shots/:id` 修改评审相关文本（标题、提示词、首尾状态、连续性等）时，当前镜头内容签名与验收不一致：该场 `review_status` 变为 null，`unreviewed_shot_ids` 列出被改镜头；同一验收内未改的场次仍保留原评审状态。不会自动发起新的付费评审。旧验收没有 `shot_content_signatures` 时无法追溯保存后的手改，保持历史兼容；重新保存该场次后开始记录。
- 转制作会检查本次实际返回的全部镜头（含手工补加）：prompt/图片/视频提示词为空时按基线返回 422 `storyboard_production_incomplete`。有效的完整补加镜头保留，但它不在原 acceptance 内，逐场 `review_status` 为 null 且 `unreviewed_shot_ids` 列出它，不能被旧独立评审冒充为已审。
- 新流程保存过同选场、且该凭据实际保存过计划（`saved_request_id` 非空）但验收记录缺失时，不按历史绕过：返回 409 `storyboard_production_acceptance_missing`，要求重新保存分镜。部分选场时只要所选场次属于该已保存方案的活跃镜头，也同样拒绝；只有同场存在未保存预览凭据或完全无关的旧方案时不会封锁。
- 已保存方案的镜头时长是原目标的一部分：转制作会逐个核对已验收镜头的当前时长。手动把 4+4 改成 5+4 返回 422 `storyboard_production_shot_duration_changed`，不写入画布节点、不新增模型派发。恢复原时长，或按明确的新目标（如 `reestimate`）重新规划并保存后，可正常交接。
- 固定场次时长、指定总时长与 `reestimate` 分别以保存时的场次/逐镜时长和总时长为目标；不会因为源库旧时长是 30 秒而拦截合法的指定总时长 40 秒。只有无总时长且 `preserve` 时才额外核对源场次时长。
- 旧规则证据直接转制作形成的验收记录没有 target-bound 凭据，`review_status` 返回 `not_reviewed`，表示独立评审未进行，不表示通过。
- `review_inconclusive_no_action`、`review_inconclusive_needs_user` 和旧 `inconclusive` 都表示成稿独立评审没有结论，不表示通过；制作提示分别说明“无结论（无需进一步处理）”“无结论，需要作者核对”和“无结论”，并继续使用既有确认弹窗，不新增付费复查或硬门槛。`needs_work` 单独提示需修改；只有 `passed` 显示独立评审通过，`warnings` 显示有提醒。
- `intent=canvas` 的嵌入规划页在 no_action、needs_user 或旧 inconclusive 时不直接提交会被拒绝的加入画布请求：显示“保存草稿，稍后复核”并禁用直接加入；保存使用 `save_only`，之后从已保存方案走现有预检/确认/取消。`needs_work` 的保存与直接提交都被拒绝，页面只提供“仅修复已确认问题”，须先修复并复查。`not_reviewed` 表示成稿独立评审未运行，不表示已通过。未明确点击保存不会静默写入。
- 历史 `candidate_review_evidence` 为 `inconclusive`/两类无结论时，保存后 acceptance 仍记录该无结论状态（`credential_id` 仍为 null）；重启、按场复验和 handoff 都显示“无结论”，不会降级为 `not_reviewed` 或 `passed`。历史 passed/warnings 的兼容路径保持不变。
- 操作记录复用同一状态映射，`not_reviewed` 显示“成稿独立评审未进行”，两类新无结论分别显示无需处理/需作者核对；其他追踪逻辑不在本 PR 范围。
- 来源在保存后变化返回 422 `storyboard_production_source_changed`，与历史 422 行为一致。
- 失败时接口返回 409/422，`code` 可能是 `storyboard_candidate_changed`、`storyboard_candidate_scope_shrunk`、`storyboard_model_changed`、`storyboard_target_ambiguous`、`storyboard_target_*`、`storyboard_review_not_accepted`、`storyboard_production_source_changed`、`storyboard_production_shot_duration_changed`、`storyboard_production_confirmation_required`、`storyboard_production_handoff_changed`、`storyboard_production_*`；画布不应重试写图或交接。

该判断只描述分镜与目标是否仍然一致，不替代画布自身的授权、预算和写图校验。实际画布写图、素材交接和自动融合仍由画布侧负责。

规划页、制作确认弹窗和画布直接交接都会读取 `scene_judgments` 与 `unreviewed_shot_ids`：逐场列出缺少独立评审的场次、补加镜头或历史场次，制作弹窗在继续前要求明确确认。提示只复用现有展示，不新增模型评审，也不写入画布节点。

制作确认弹窗先以 `preflight: true` 调用同一个 canvas 交接接口：完整执行目标、选场、丢镜、时长、评审和参考准备检查，但不创建待建方案画布、不写节点、不记录交接派发。响应携带 `handoff_signature`，绑定用户看到的实际版本：完整 `plan_acceptance`（含逐场评审状态、acceptance id、补加/手改镜头）、实际选场与镜头、逐镜内容签名、来源签名、设计范围和目标时长。`handoff_signature` 不包含画布创建结果，因此确认成功后的网络重试仍可幂等返回同一画布。

用户取消、关闭、按 ESC 或点外只结束预检。明确继续时，新建画布、已有画布、update 以及暂停后继续都统一以 `preflight: false` + 原 `handoff_signature` 再调用一次。服务端在任何画布创建/更新和完成回调之前重新复验并比较签名；同内容重存产生新 acceptance、`audio_plan` 或评审相关文本变化、选场/目标/来源变化都会返回 409 `storyboard_production_handoff_changed`。缺少签名返回 409 `storyboard_production_confirmation_required`。发生冲突时不创建/更新画布、不写节点、不调用完成回调；客户端丢弃旧预检，要求重新查看后明确确认。直接调用可继续省略 `preflight` 字段；一旦显式发送 `preflight: false` 就必须带签名，不能凭无凭证的确认绕过。

选场是集合语义：预检 `[A,B]`、确认 `[B,A]` 只要选场集合、镜头、目标和评审证据一致就允许；`scene_judgments`、`scene_ids`、目标时长映射在签名和响应前规范化。真实逐镜 `position` 顺序单独进入 `shot_order` 签名，音频/连续性等内容签名和源版本也保留，因此实际重排镜头仍会被拦截，不因参数顺序改变。上游统一稿版本变化会先使参考准备签名失效，交接返回 422 参考设定变化，不创建画布或节点；旧验收无该类新证据时保持既有兼容边界。

## 预览过期与重新打开

- 显式复核得到 `needs_work` 后，重新打开同一候选/来源的预览会恢复最新独立结论和问题清单，草稿仍可编辑，保存继续被 `needs_work` 拒绝。
- 文本模型或供应商配置变化后，只要规划意图不变（选场、参考文档、镜头数、技能、时长方式、明确给出的总时长和推理等级一致），预览不会返回 `preview:null` 并悄悄启动新的付费规划；服务端按规划身份找到草稿，返回 `directing_review.status='edited'`、`error.code='storyboard_credential_expired'`，清空 `review_id`，保留上次问题作为参考。镜头数或技能选择变化不属于同一意图，不会自动恢复，旧预览仍保留。旧 `candidate_review_evidence` 预览在模型配置变化后同样保留可编辑内容，并按证据的旧问题标记过期。作者只能继续编辑或显式复查；复查请求会携带原 `plan_credential_id` 复用目标。
- 旧结论不会套到新草稿：任何手改仍把状态标成未复核，必须重新复查；不会自动重规划或新增默认收费步骤。

## 现有数据能证明到的边界

- 已保存镜头仍活跃时，凭据的 `saved_request_id` + `shot_plan_requests.shot_ids` + 当前镜头身份可以证明部分选场属于缺验收的新方案，因此拒绝降级。
- 如果原方案镜头被彻底删除或全部被新方案替换，旧凭据无法再把当前镜头证明为同一方案；此时按显式历史兼容处理，避免封锁无关旧稿。需要重新保存新方案后才能获得新的验收。
- 旧验收缺少 `shot_durations` 时，只能按已验收镜头集合的时长合计与场次目标核对；缺少分场映射时只能做整组合计核对，并在错误中说明这是旧证据限制。

## 兼容与边界

- 旧分镜结果、旧预览和旧任务在读取时会把旧代码记录的“规则通过”改写为 `not_reviewed`，不再显示为模型复核通过。
- 升级后旧标签页可能不认识新的评审状态，请刷新页面再继续；未经端到端实测，不把旧页面与新服务端的组合写成已验证的故障。
- 旧的分镜复核凭据仍可用于兼容保存；旧凭据表升级时补 `model_signature` 空值并按显式历史路径处理，新凭据始终写入模型签名。
- 新规划会签发绑定目标、模型和供应商配置的新凭据；缺少凭据、目标或模型变化会给出可处理原因，不写入镜头或验收记录。
- `target_duration` 未记录的历史方案无法重建固定总时长，按明确的兼容路径处理。
- 原始剪辑、旧素材、有效幂等重放、合法的一秒归整和不调用模型的编辑操作保持不变。
