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
- 目标视频模型签名。

提交与“只保存后加入画布”都按这个目标复验，而不是把候选自己的镜头时长总和当成目标。候选内容、来源、选场、旧镜或目标时长变化后，旧凭据失效，接口返回 409。

`needs_work` 永远不能通过 `save_only` 或以无结论状态旁路；手工修改后原凭据不再匹配。

## 时长与选场的边界

- `preserve` 模式的原始目标就是源场次时长，不能用候选自己的镜头时长总和替代。固定 8 秒的场次，合法分配 4+4 可以保存并保持 8 秒；把场次改成 9 秒（5+4）会在复核和提交时被拒绝，既不能靠抬高处次时长绕过，也不能把 5+4 留在 8 秒场次里。
- 指定总时长仍以服务端绑定的目标为准；`reestimate` 才允许按剧情重新估时。
- 同一份完整规划不能通过重算子集场次的上下文签名缩成更少的场次提交。只要服务端保存过更大的规划意图（预览或任务），且候选场次内容与其中一致，复核、直接提交和仅保存提交都会拒绝。作者重新发起的单场规划有自己的精确范围记录，仍可正常复核和保存。
- 只保存后只选择其中部分场次加入画布属于部分制作：响应里的 `plan_acceptance.scene_ids` / `shot_ids` 仍然是完整原始目标，不会把方案说成单场方案。

## 画布开发可用的转制作判断

`POST /api/projects/:id/script/storyboard/canvas` 的响应新增：

```ts
plan_acceptance?: {
  status: 'verified' | 'legacy_unverified'
  reason: string
  mode: 'update' | 'redesign' | null
  duration_mode: 'preserve' | 'reestimate' | null
  target_duration: number | null
  scene_ids: string[]
  shot_ids: string[]
  credential_id: string | null
}
```

- `verified`：已按保存/提交时的原始目标复验通过；`scene_ids`、`shot_ids`、`duration_mode`、`target_duration` 可直接用于画布侧判断。
- `legacy_unverified`：历史分镜没有目标凭据，按当前有效镜头继续；画布不得把这种结果改称“已复核通过”。这是旧项目仍可打开的明确兼容状态。
- 失败时接口返回 409，`code` 可能是 `storyboard_candidate_changed`、`storyboard_target_*`、`storyboard_review_not_accepted`、`storyboard_production_*`；画布不应重试写图或交接。

该判断只描述分镜与目标是否仍然一致，不替代画布自身的授权、预算和写图校验。实际画布写图、素材交接和自动融合仍由画布侧负责。

## 兼容与边界

- 旧分镜结果、旧预览和旧任务在读取时会把旧代码记录的“规则通过”改写为 `not_reviewed`，不再显示为模型复核通过。
- 旧的分镜复核凭据仍可用于兼容保存；新规划会签发绑定目标的新凭据。
- `target_duration` 未记录的历史方案无法重建固定总时长，按明确的兼容路径处理。
- 原始剪辑、旧素材、有效幂等重放、合法的一秒归整和不调用模型的编辑操作保持不变。
