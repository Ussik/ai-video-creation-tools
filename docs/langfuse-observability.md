# Langfuse 本机部署与追踪

本项目使用自部署 Langfuse 查看一次 AI 业务中的生成、复核、修复、实际请求和用量。默认配置不启用追踪；本机部署脚本会创建独立的追踪环境及应用配置，不需要注册云端账号。

## 启动本机 Langfuse

先启动 Docker Desktop、OrbStack 或当前 Docker context 对应的容器运行环境。在仓库根目录执行：

```bash
npm run langfuse:local -- setup
npm run langfuse:local -- up
npm run langfuse:local -- status
```

首次启动需要下载镜像并初始化数据库，耗时取决于网络与机器资源。`setup` 只准备本机文件，不启动 Docker；`up` 启动独立 Compose 项目并等待服务健康。完成后打开：

[http://127.0.0.1:3035](http://127.0.0.1:3035)

本地管理员邮箱为 `admin@langfuse.local`。密码保存在仓库根目录 `.env.langfuse.docker.local` 的 `LANGFUSE_INIT_USER_PASSWORD`；用本机编辑器查看并登录，不要把整份文件贴到聊天或提交到 Git。脚本使用 Langfuse 官方 headless 初始化变量，首次自动创建组织、项目、管理员及项目 API Keys，不必在网页重复注册。

部署固定 Langfuse web/worker **v4.79.0**，独立 Compose 名为 `ai-video-studio-langfuse`。只有以下端口映射到本机回环地址：

| 服务 | 地址 | 用途 |
| --- | --- | --- |
| Langfuse web/API | `127.0.0.1:3035` | 浏览记录、写入与读取追踪 |
| 本机对象存储 | `127.0.0.1:9095` | Langfuse 的本机 S3 端点 |

PostgreSQL、ClickHouse、Redis 和 worker 没有映射宿主机端口。部署关闭 Langfuse 与 Next.js telemetry，使用独立命名卷；应用媒体、正式项目和现有数据库不挂载到该环境。

## 本机配置文件

`setup` 使用安全随机数生成凭据，将两个文件设为仅当前用户可读写（`0600`），且都已被 Git 忽略：

| 文件 | 内容 |
| --- | --- |
| `.env.langfuse.docker.local` | 数据库、Redis、对象存储、初始化管理员及项目 API Keys |
| `.env.langfuse.local` | 应用接入本机 Langfuse 的地址、项目公钥/密钥及追踪开关 |

重复运行 `setup` 保留已有值；应用文件丢失时可从现有 Docker 配置恢复匹配的 API Keys。发现两份配置不一致时停止并保留文件，不自动覆盖或轮换凭据。若删除 Docker 配置但保留卷，重新生成的密码不会自动替换已有数据库或管理员密码，因此应一并保留本机配置和数据备份。

生成的应用配置使用：

```dotenv
LANGFUSE_TRACING=true
LANGFUSE_PUBLIC_KEY=由setup在本机生成
LANGFUSE_SECRET_KEY=由setup在本机生成
LANGFUSE_BASE_URL=http://127.0.0.1:3035
LANGFUSE_TRACING_SAMPLING_RATE=1
VIDEO_STUDIO_LANGFUSE_TIMEOUT_MS=3000
VIDEO_STUDIO_LANGFUSE_MAX_PENDING=256
```

共享 `.env.example` 只放空凭据与默认关闭的开关。`npm run dev` 仅自动读取当前仓库根目录 `.env.langfuse.local` 中上述 Langfuse 字段，不读取其他 `.env` 文件或 Docker 凭据。已有进程环境优先，包括显式的 `LANGFUSE_TRACING=false`；没有本机文件时仍可正常启动。使用远端自部署时，在这份本机配置中填写该实例提供的 HTTPS 地址和项目 Keys。

本机配置被 Git 忽略，不会随分支或 worktree 自动迁移。切换工作区时，安全保留并复用已有应用配置，权限设为 `0600`；不要为此重新初始化或轮换已有部署的凭据。

## 检查连接并启动应用

在仓库根目录运行本地配置检查：

```bash
npm run langfuse:check -- --config=.env.langfuse.local
```

该命令检查启用条件和配置，不发网络请求，也不输出密钥。随后运行一次合成追踪烟雾检查：

```bash
npm run langfuse:smoke -- --config=.env.langfuse.local
```

烟雾检查写入合成追踪并读取同一记录确认入库，不调用付费模型、不读取或修改正式项目。只有读取验证成功才算接入连通。在 Langfuse 中选择初始化的 **AI Video Studio Local** 项目查看记录。

使用 Node.js 22 或更新版本，从仓库根目录正常启动开发环境：

```bash
npm run dev
```

启动时会显示追踪配置已启用、已关闭或配置不完整；启用配置不代表已验证服务连接，仍应通过上述烟雾检查确认。启用但配置不完整时追踪保持关闭，不阻止业务启动。文件不可读取、不是普通文件或存在损坏的配置语法时，启动器只显示固定错误并停止，不输出文件内容或凭据。

已有构建产物时可启动后端：

```bash
node --env-file=.env.langfuse.local backend/dist/server.js
```

开发启动器的子进程会继承环境。直接运行构建后的后端仍需显式传入 `--env-file`；不要把它放入 `NODE_OPTIONS`，Node.js 不允许这种用法。修改本机配置后需要按正常流程重启应用，现有进程不会自动加载新配置。

## 停止、再次启动与备份

```bash
npm run langfuse:local -- down
npm run langfuse:local -- up
```

`down` 只停止并移除本项目容器和网络，保留命名卷与本机配置；脚本不提供删除数据卷的选项。`status` 只显示本项目服务名、运行与健康状态，不显示展开的配置或密钥。

备份时保存两份本机配置，以及 `ai-video-studio-langfuse` 项目的 PostgreSQL、ClickHouse、对象存储和 Redis 卷；需要一致性快照时先停止写入与容器，再按容器运行环境的卷备份方式处理。单独复制 Compose 文件不包含追踪数据，也不能恢复丢失的凭据。Langfuse 本地追踪数据与应用原有项目数据分别备份。

## 记录内容与范围

应用使用 OTLP/HTTP 将追踪写入本机 Langfuse，兼容 v4 的事件存储。应用只发送固定阶段、传输和状态枚举、数值诊断及不可逆关联引用。实际生成、复核与修复请求按原业务根记录关联，多任务并发保持隔离。没有实际 token 报告时保留未知，不填零；没有可靠模型价格映射时不虚构成本。

不会发送剧本/原稿、提示词、候选或复核正文、工具参数/结果、错误正文与堆栈、凭据/请求头、模型返回文本、媒体地址/文件路径、base64 或私有推理。自部署也沿用这组数据边界。

项目内的“任务记录 → 任务详情”会按需读取本地调用明细。每次实际派发的请求都有独立编号，可查看脱敏后的请求结构、可见模型响应、上游请求编号、HTTP 状态、首事件/首段文本耗时、结构化输出模式、失败原因和校验结果。请求与响应各自限制为 64 KiB，媒体数据、签名地址、凭据、工具参数中的敏感字段和私有推理会被隐藏。该明细只按项目、任务和请求编号读取，不进入 Langfuse，也不会因为记录失败改变模型请求或触发重试。

模型设置页的“调用记录”用于查看没有项目归属的模型目录、结构化输出探测和配置请求。项目任务详情只显示该业务任务及其明确关联的子调用。后台素材任务还会显示产物是否已保存以及素材是否已被移入回收站。参考设定整理和加入画布分成两个结果，参考准备完成不代表参考设定已经提交，更不代表画布节点已经保存。

Langfuse v4 的观察记录不可变，因此请求只有在收到最终指标时才导出。同步业务根记录在请求结束时导出；持久任务如果模型执行先结束、业务终态稍后才写入数据库，则延迟到同一操作关联出现业务终态后再导出，并在有界时间内对账。超时仍无法确认时以 `terminal_export_timeout` 明确未知，不把旧的 `running` 当成最终成功。任务结束时尚未结算的请求只计入根记录的 `incomplete_children`，迟到的最终指标仍可补入同一根记录；该计数保留任务结束时的快照。子观察只携带脱敏关联引用和自身请求指标，不重复传播会变化的业务终态。追踪未启用、未采样、缺凭据或端点无效时分别保留 `trace_reason` 白名单原因，不能统一记作成功或可重试；任意错误文本、原值 ID 和正文不会进入导出。

导演持久 SSE 的查看端断开只记入历史：数据库字段为 `historical_facts`，读取视图暴露为 `history_facts`，不结束仍在执行的业务任务；任务终态由持久快照对账。无持久任务的断流、查看取消与真正未知分别保留 `stream_terminal_unobserved`、`cancelled` 和显式 unknown。已获取的回复分类校验版本写入 `validation_version`；无法取得供应商合同版本时保留 `contract_version_unknown`，不用猜测值填充。

分镜两条独立复核接口的顶层 `status` 只在 `/script/storyboard/review` 与 `/storyboard/clip/review` 按其响应合同解释：`passed/warnings` 为候选可用，`needs_work` 为 partial，`inconclusive`、`review_inconclusive_needs_user`、`review_inconclusive_no_action` 为可区分的 partial 原因；不把 HTTP 200 或模型成功当作业务成功。显式 499 取消记 `cancelled` 和 `request_cancelled`；已派发但未结算或 `delivery=unknown` 的尝试另留 `provider_delivery_unknown`，取消不表示供应商未收费。`reused:true` 只是同一动作的幂等回执，记 `idempotent_receipt`，不新增复用计数；prepare/reconcile 的实际本地复用取分析快照的 `local_validation.reused_tasks`，记 `local_validation_reused` 并计入 `reuse_count`，重复请求与重启沿用同一计数。`model_requests_started=false` 时 `model_expected=false`，不产生新增派发或模型成功。台账中带 `replay`、`local_replay`、`legacy_checkpoint_replay`、`local_projection`、`completed_request_read` 等标记的已保存回答读取只记复用，不计派发、结算或模型成功；真正派发过的原尝试仍保留其远程事实。导演 generation-progress/resolutions 丢弃记 `cancelled` 与 `candidate_discarded`。片段规划的候选身份是产生该结果的 plan 操作：成功响应回传 `plan_operation_id`，页面在 review/commit 原样带回；review 以 `storyboard_clip_review` 关联候选，commit 以 `storyboard_clip_adopt` 关联实际采纳的候选，canvas 再用既有 design 标识关联 commit。旧页面或历史记录没有可靠标识时保留 `clip_plan_key_unknown` / `clip_design_key_unknown`，同一标识对应多条记录时记 `clip_plan_identity_ambiguous`，不按输入、最近一次或推测去重。commit 记保存，canvas 只记交接和 `canvas_nodes_not_confirmed`，没有节点回执不称节点保存。有真实子轮派发时父行不再报 `zero_dispatch_success`。画布 `recovery/discard/cancel` 归入 `canvas_recovery` 阶段；既有记录不迁移。

`build_version` 只取注入的构建标识（`VIDEO_STUDIO_BUILD_VERSION` 或 `BUILD_VERSION`）；取不到时保留 `build_version_unknown`，不再用包版本冒充构建版本。包版本单独记录为 `package_version`，取不到时保留 `package_version_unknown`。环境优先取 `VIDEO_STUDIO_ENVIRONMENT`，否则取 `NODE_ENV`；未注入时保留 `environment_unknown`。仓库不改变现有启动或部署注入流程。域推导的合同/校验版本、结果/复用计数和稳定缺证会写回 `operation_correlations`，重复读取、重启和导出使用同一事实；`terminal_source` 记录终态来源，导演持久快照给出的终态记 `domain`。2xx 同步响应没有可识别业务终态时保留原状态并记 `terminal_unobserved`，不把回执当作成功，也不把仍运行的持久异步任务改成未知。原稿 `contract_version` 取实际请求的 `model_attempts.contract_version`，运行管线 `schema_version` 不再被当作请求合同版本。原稿/输入指纹优先复用现有内容哈希、任务请求哈希、检查点输入键与运行摘要，出站只发送 64 位 SHA-256 值；取不到时在视图保留 `source_fingerprint_unknown` / `input_fingerprint_unknown`。旧库启动时自动补 `terminal_source`（默认 `correlation`）、`source_fingerprint`、`input_fingerprint` 列，旧行在下次对账时补可获取事实；此前已写入 `historical_facts` 的错位初始事实不会自动迁移。

原稿整合可按 `task_key` 核对批次。结构校验记录中的 `input_source_chars` 是该批原文字符数，`input_index_chars` 是位置索引字符数。定向读取标为 `request_category=targeted`，补读后记录 `evidence_expanded`。用户确认后重新处理的批次可通过 `recovery_type=unit_resume` 和 `attempt` 识别。根记录的 `failed` 表示该轮整合未完成，页面的已保存项数来自持久化的批次结果。

追踪导出有超时与队列上限，导出失败或队列满允许丢弃追踪，不影响业务成果、不增加模型重试，也不改变原任务的取消、断点与付费请求防重。拥塞或退出时可能缺少根记录或部分请求；追踪的缺失与可见时间不能用来判断业务是否仍在运行，业务状态以应用任务记录为准。采样率按整条记录决定；低于 1 时并非每次操作都有追踪。导出限制不增加剧本创作或原稿分析的请求、token、业务时长或修复轮数上限。

本机合成烟雾检查仅证明追踪写入与读取。实际模型质量、网关稳定性、耗时和计费仍需用临时项目中的代表性业务另行验收，不能从追踪接入通过推断这些指标已改善。

## 执行、结构和质量结果

追踪的业务根状态表示本次流程是否执行完成，不能据 `succeeded` 判断候选质量。模型请求记录实际交付状态；独立结果 span 分别记录结构 `valid / invalid_json / invalid_contract / invalid_business` 与质量 `passed / needs_work / inconclusive`，以及大纲生成、大纲校验、镜头扩写、格式修正、导演复核、修复范围复核、内容修复、修复复查等中文细阶段。

修复范围复核只为已有错误补齐精确字段证据，结构有效不能解释为候选质量通过；它仍需后续内容修改与完整复查。只有实际独立质量核对可产生相应通过结论；只有结构校验、未新增语义复核的理解或方案接口使用 `inconclusive`。修复效果记录为 `improved / unchanged / regressed`，失败历史不因后续成功而删除。结果 span 每任务最多导出 128 项，超过上限后仍更新 root 最新质量和省略计数；诊断数量上限不增加业务请求。

原稿质量修补初次结果标为content_repair，后续格式纠正仍为format_correction，独立复核的recheck不被覆盖。此映射只影响后续记录，不重写历史追踪。

请求已结算与实际费用完整可知是不同事实。accepted 后断流即使账本没有 pending/uncertain，也仍需按 delivery 和 failure_reason 判断最终输出与计费是否未知，不能将未报告输出的 0 当成零费用。真实样本与这些边界见[本轮验收报告](./ai-workflow-quality-expansion-acceptance-2026-11-13.md)。

## 原稿分析断流诊断（2026-11-14）

新记录细分目录分析、全剧整合、人物整合、时间线、伏笔线索与未决问题；格式修正仍保留独立阶段。`completion_start_time` 使用实际首正文耗时 `first_text_ms`，首 SSE 事件仍单独记录为 `first_event_ms`，不能将上游已接收或思考事件当成正文开始。

`upstream_error_code` 只导出固定白名单错误码，例如 `stream_read_error`；`response_terminated` 表示收到上游明确终止事件，普通连接断开不会设置为真。二者与交付状态一起判断恢复资格，不能只根据 HTTP 200 推断成功。

请求在 `accepted / output_started / unknown` 状态结束且输出 token 报为 0 时，导出隐藏该 0，并记录 `output_usage_complete=false`；仅思考后断流也适用。已有非零用量可保留，但不代表最终费用已知。旧追踪不会被改写；新增诊断需在后续真实请求完成后查看。

上述断流补丁验收通过模拟协议和临时数据库核对指标采集、持久化、严格接口 Schema 与导出链路，没有调用真实模型或补造业务追踪。实现及验证范围见[断流恢复验收记录](./source-stream-recovery-2026-11-14.md)。

后续真实Ego原稿验证另核对过一轮14个completed请求/16个结果，以及一轮5个请求/5个结果，均与本地唯一对应。后一轮最后请求因累计预算被本地取消，仅收到969个字符、delivery=accepted；generation虽已ERROR并结算，仍无上游最终完成证据。root的incomplete_children=0只表示本地观测已关闭，不能解释为上游已取消、零费用或可以自动重发。完整业务验收尚未完成。

## 官方依据

- [Langfuse v4.79.0 固定版本 Compose](https://github.com/langfuse/langfuse/blob/v4.79.0/docker-compose.yml)
- [本机 Docker Compose 部署](https://langfuse.com/self-hosting/deployment/docker-compose)
- [Headless 初始化组织、项目、管理员和 API Keys](https://langfuse.com/self-hosting/administration/headless-initialization)
