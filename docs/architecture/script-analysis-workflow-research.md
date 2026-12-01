# 剧本分析工作流并行化研究

**研究日期**: 2026-12-02
**研究目标**: 分析 ai-video-creation-tools 项目的剧本分析工作流，找出可以并行化的操作

## 实施状态

- [x] P0: 提高全剧整合并发度 - 已实施（PR #1）

紧凑任务计划默认并发 5，旧版计划默认并发 2。`VIDEO_STUDIO_SOURCE_STORY_CONCURRENCY` 可覆盖默认值，范围为 1–5。旧版计划保留概览与人物发现的依赖屏障，人物合并继续等待基础任务完成。

以仓库内《归墟灯火·灯债》作为输入，复用同一份目录并选用第 5 版计划，只测全剧整合。固定每个模拟模型请求等待 300 毫秒，单次对比从 955 毫秒降至 319 毫秒，约 3.0 倍。隔离 SQLite 两轮各保存 47 次，完整性检查通过。Langfuse 两轮均回读 5 个已结束的请求观测，峰值分别为 2 和 5。

使用同一份剧本与目录，豆包 `doubao-seed-2-1-pro-260628` 的两组对照分别从 38.1 秒降至 24.6 秒、从 31.6 秒降至 21.0 秒，约 1.55 倍和 1.51 倍。第二组先测并发 5，再测并发 2。四轮均保存最终整合结果，隔离 SQLite 每轮保存 49 次，完整性检查通过。Langfuse 每轮回读 5 次基础请求、1 次人物局部修复及对应校验，HTTP 均为 200。应用任务峰值从 2 升至 5，Langfuse 记录的 HTTP 请求峰值从 2 升至 4。Gemini 对照未完成，其中并发 2 在测试时限内超时，并发 5 在人物结果的角色字段校验处停止。

对 5 个等耗时独立任务，并发 2 需要 3 批，并发 5 需要 1 批。下文 450 秒至 90 秒的估算以串行运行 5 个请求为起点。实际收益受任务耗时差异、补读、重试、服务商限制及目录分析耗时影响。

---

## 执行摘要

通过深入分析 `script-source-analysis.ts` 中的 LangGraph 工作流，我们发现当前的剧本分析流程主要采用**串行执行**设计，但存在以下并行化机会：

1. **目录分析阶段**：多个目录页可以并行处理（当前串行）
2. **全剧整合阶段**：characters/timeline/threads/uncertainties 任务可以并行执行（部分已实现）
3. **格式修正阶段**：JSON 修复与证据校验可以并行（当前串行）

---

## 一、Langfuse Trace 标签的来源

### 1.1 Trace 标签定义位置

**文件**: `/backend/src/infrastructure/observability/model-results.ts`

```typescript
export const modelOperationStageLabels: Record<ModelOperationStage, string> = {
  source_analysis: '原稿分析',      // GENERATION - 整体工作流
  source_directory: '目录分析',    // GENERATION - map_source 节点
  source_synthesis: '全剧整合',    // GENERATION - synthesize_story 节点
  format_correction: '格式修正',   // GENERATION - 结构修复
  content_repair: '内容修复',      // SPAN - 证据修复
  source_review: '原稿复核',       // GENERATION - 质量审核
  // ... 其他标签
}
```

### 1.2 Trace 对应的代码位置

| Langfuse Trace | 对应函数/节点 | 文件位置 | 执行次数原因 |
|---------------|--------------|---------|-------------|
| **原稿分析:text** (×1) | `processSource()` 主流程 | `script-source-analysis.ts:265` | 整个工作流执行一次 |
| **原稿分析:结构校验** (×1) | 最终覆盖率校验 | `script-source-analysis.ts:448` | 全部目录完成后校验一次 |
| **目录分析:text** (×3) | `generateSourceMapOutput()` | `script-source-map-output.ts:28` | 每个目录页调用一次（3页） |
| **目录分析:结构校验** (×7) | 多层证据校验 | `script-source-map.ts:resolveSourceSections()` | 每页多次校验：<br/>1. 初始边界校验<br/>2. 章节解析校验<br/>3. 人物证据校验<br/>4. 事件证据校验<br/>5. 续传边界校验<br/>6. 局部修复校验<br/>7. 最终覆盖率校验 |
| **格式修正:text** (×2) | JSON 语法修复 | `script-source-map-output.ts:51` | 格式错误时重试（最多2次） |
| **格式修正:结构校验** (×2) | 修复后再校验 | `model-output.ts:generateStructuredOutput()` | 每次修复后校验一次 |

---

## 二、LangGraph 工作流分析

### 2.1 工作流节点定义

**文件**: `/backend/src/modules/script/script-source-analysis.ts:296-537`

```typescript
const graph = new StateGraph(GraphState)
  .addNode('map_source', async () => { /* 目录分析 */ })
  .addNode('synthesize_story', async () => { /* 全剧整合 */ })
  .addNode('repair_findings', async () => { /* 修复问题 */ })
  .addNode('review_source', async () => { /* 质量审核 */ })
  .addNode('finish_analysis', async () => { /* 完成分析 */ })
```

### 2.2 节点执行流程图

```mermaid
graph TD
    START([开始]) --> map_source[map_source<br/>目录分析]
    map_source --> synthesize_story[synthesize_story<br/>全剧整合]

    synthesize_story --> extract_mode{extract模式?}
    extract_mode -->|是| finish[finish_analysis<br/>完成]
    extract_mode -->|否| repair[repair_findings<br/>修复问题]

    repair --> rebuild1{需要重建?}
    rebuild1 -->|是| map_source
    rebuild1 -->|否| review[review_source<br/>质量审核]

    review --> rebuild2{需要重建?}
    rebuild2 -->|是| map_source
    rebuild2 -->|否| finish

    finish --> END([结束])

    style map_source fill:#ffcccc
    style synthesize_story fill:#ccffcc
    style repair fill:#ccccff
    style review fill:#ffffcc
    style finish fill:#ffccff
```

### 2.3 节点依赖关系

| 节点 | 依赖输入 | 输出 | 可否并行 |
|------|---------|------|---------|
| **map_source** | 原稿内容 | `state.sections[]` (目录) | ❌ 页间串行 |
| **synthesize_story** | `state.sections[]` | `state.story` (全剧信息) | ✅ 部分任务可并行 |
| **repair_findings** | `state.quality.findings` | 修复后的sections | ❌ 依赖review结果 |
| **review_source** | 完整story | `state.quality` | ❌ 需要完整数据 |
| **finish_analysis** | 所有节点完成 | 最终状态 | ❌ 收尾节点 |

---

## 三、`map_source` 节点内部分析

### 3.1 目录分析循环（串行执行）

**代码位置**: `script-source-analysis.ts:320-443`

```typescript
while (state.completed_chunks < state.work!.length) {
  const work = state.work![state.completed_chunks]!

  // 1. 检查是否可以沿用旧版本（串行）
  if (candidate && candidate.reuse_sections?.length) {
    appendSourceSections(state, copied)
    state.completed_chunks++
    continue
  }

  // 2. 生成目录页（串行调用模型）
  if (!work.result) {
    work.result = await generateSourceMapOutput(...)
  }

  // 3. 修复边界问题（串行）
  const result = await repairSourceMapBoundaries(...)

  // 4. 修复证据问题（串行循环）
  for (const sectionIndex of problematicSections) {
    await generateStructuredOutput('script_source_evidence_repair', ...)
  }

  // 5. 验证覆盖率（串行）
  validateSourceCoverage(...)

  // 6. 追加到状态（串行）
  appendSourceSections(state, resolved.sections)
  state.completed_chunks++
}
```

### 3.2 为什么"目录分析"重复7次？

根据代码分析，这7次操作是**对不同层级的校验**，而非7次目录生成：

1. **初始边界校验** (`sourceMapBoundaryProblems`) - 检查章节边界是否重叠/遗漏
2. **章节解析** (`resolveSourceSections`) - 将原始输出解析为章节对象
3. **人物证据校验** (`resolved.problems.filter(p => p.kind === 'characters')`) - 检查人物引用的原文证据
4. **事件证据校验** (`resolved.problems.filter(p => p.kind === 'events')`) - 检查事件引用的原文证据
5. **续传边界校验** (分页模式) - 检查新页与已有页的衔接
6. **局部修复校验** (`repairSourceMapBoundaries`) - 修复边界后再次校验
7. **最终覆盖率校验** (`validateSourceCoverage`) - 确认已覆盖全部原文

---

## 四、`synthesize_story` 节点内部分析

### 4.1 全剧整合任务分解

**文件**: `/backend/src/modules/script/script-source-story-parts.ts:27`

```typescript
const groups = {
  overview: ['overview'],              // 全剧概览（单任务）
  characters: [...],                   // 人物整合（可能多任务）
  timeline: [...],                     // 时间线（可能多任务）
  threads: ['threads'],                // 伏笔整合（单任务）
  uncertainties: ['uncertainties']     // 不确定事项（单任务）
}
```

### 4.2 任务执行模式

**代码位置**: `script-source-story-parts.ts:68-71`

```typescript
function sourceStoryConcurrency(compactPlan: boolean): number {
  const configured = Number(process.env.VIDEO_STUDIO_SOURCE_STORY_CONCURRENCY || (compactPlan ? 2 : 1))
  return Number.isFinite(configured) ? Math.max(1, Math.min(2, Math.trunc(configured))) : 2
}
```

**关键发现**：
- 默认并发度为 **1**（串行）
- `compactPlan=true` 时默认为 **2**（有限并行）
- 可通过环境变量 `VIDEO_STUDIO_SOURCE_STORY_CONCURRENCY` 配置
- 最大并发限制为 **2**

### 4.3 任务依赖关系

```mermaid
graph LR
    A[目录完成] --> B[overview任务]
    A --> C1[characters批次1]
    A --> C2[characters批次2]
    A --> D1[timeline批次1]
    A --> D2[timeline批次2]
    A --> E[threads任务]
    A --> F[uncertainties任务]

    C1 --> G[characters_merge]
    C2 --> G

    B -.无严格依赖.-> H[完成]
    G --> H
    D1 --> H
    D2 --> H
    E --> H
    F --> H

    style B fill:#ffffcc
    style G fill:#ccffcc
    style D1 fill:#ccccff
    style D2 fill:#ccccff
    style E fill:#ffcccc
    style F fill:#ffccff
```

**依赖分析**：
- ✅ `overview`、`characters`、`timeline`、`threads`、`uncertainties` **理论上可以完全并行**
- ⚠️ `characters_merge` **必须等待所有 `characters` 批次完成**
- ⚠️ `timeline` 批次之间有**作用域转移**依赖（`splitSourceStoryScope`）

---

## 五、并行化机会分析

### 5.1 目录分析阶段（`map_source`）

#### 🔴 当前实现：完全串行
```typescript
// 伪代码
for (let page = 0; page < totalPages; page++) {
  result[page] = await generateDirectory(page)  // 串行等待
}
```

#### ✅ 并行化方案

**方案 A：独立页并行**
```typescript
// 每页独立生成，最后按顺序组装
const results = await Promise.all(
  pages.map(page => generateDirectory(page, fullSource))
)
// 顺序校验覆盖率
for (const result of results) {
  validateCoverage(result)
}
```

**优势**：
- 目录页生成时间可从 **3×T** 降至 **max(T1, T2, T3)**
- 适用于 `map_input_policy !== 'normalized-source-v1'` 的场景

**风险**：
- 失去续传能力（`checkpoint.seed` 机制依赖顺序）
- 边界校验需要重新设计（`continues_previous` 标记）
- 格式修正重试会更复杂

**方案 B：流水线并行**
```typescript
// 页N生成时，页N-1进行证据修复
const pipeline = new Pipeline()
pipeline.stage('generate', page => generateRaw(page))
pipeline.stage('repair', page => repairEvidence(page))
pipeline.stage('validate', page => validateCoverage(page))
await pipeline.run(pages)
```

**优势**：
- 保留顺序语义
- 减少空闲时间

**风险**：
- 实现复杂度高
- 单页失败会阻塞后续

#### 📊 预期收益

假设：
- 每页生成耗时 **60秒**
- 证据修复耗时 **20秒**
- 总页数 **3页**

| 执行模式 | 总耗时 | 加速比 |
|---------|--------|-------|
| 当前（串行） | 3×(60+20) = **240秒** | 1.0× |
| 方案A（完全并行） | max(60, 60, 60) + 20 = **80秒** | 3.0× |
| 方案B（流水线） | 60 + 60 + 20×2 = **160秒** | 1.5× |

---

### 5.2 全剧整合阶段（`synthesize_story`）

#### 🟡 当前实现：有限并行

**代码位置**: `script-source-story-parts.ts:settleBounded()`

```typescript
const concurrency = sourceStoryConcurrency(compactPlan)  // 默认1，最大2
await settleBounded(tasks, concurrency, (task) => executeTask(task))
```

#### ✅ 并行化方案

**方案：提高并发度**
```typescript
// 调整环境变量
VIDEO_STUDIO_SOURCE_STORY_CONCURRENCY=5

// 或修改代码
function sourceStoryConcurrency(compactPlan: boolean): number {
  return Math.max(1, Math.min(5, configured))  // 允许最多5个并发
}
```

**依赖约束**：
- `characters` 批次间可以完全并行
- `timeline` 批次间有**作用域转移**依赖，需要串行或设计无冲突分区
- `threads`、`uncertainties` 可以与其他任务并行

#### 📊 预期收益

假设：
- 5个任务：`overview`, `characters1`, `characters2`, `timeline`, `threads`
- 每个任务耗时 **90秒**

| 并发度 | 总耗时 | 加速比 |
|-------|--------|-------|
| 1 (当前默认) | 5×90 = **450秒** | 1.0× |
| 2 (compactPlan) | 3×90 = **270秒** | 1.7× |
| 5 (完全并行) | 1×90 = **90秒** | 5.0× |

---

### 5.3 格式修正阶段

#### 🔴 当前实现：串行修复

**代码位置**: `model-output.ts:generateStructuredOutput()`

```typescript
// 1. 生成原始输出
const raw = await provider.generate(prompt)

// 2. 检测JSON错误（串行）
if (!isValidJSON(raw)) {
  raw = await repairJSON(raw)  // 串行等待修复
}

// 3. 检测schema错误（串行）
if (!matchesSchema(parsed)) {
  parsed = await repairSchema(parsed)  // 串行等待修复
}
```

#### ✅ 并行化方案

**方案：预测性并行修复**
```typescript
// 生成输出的同时，预测可能的错误类型
const [raw, predictedErrors] = await Promise.all([
  provider.generate(prompt),
  predictCommonErrors(prompt)  // 基于历史数据预测
])

// 并行启动多种修复策略
if (hasErrors(raw)) {
  const repairs = await Promise.race([
    repairJSON(raw),
    repairSchema(raw),
    retryWithHints(prompt, raw)
  ])
}
```

**优势**：
- 减少修复等待时间
- 失败快速回退

**风险**：
- 增加计算资源消耗
- 可能浪费无用的修复尝试

#### 📊 预期收益

假设：
- 生成耗时 **60秒**
- JSON修复耗时 **15秒**
- Schema修复耗时 **15秒**

| 执行模式 | 总耗时 | 加速比 |
|---------|--------|-------|
| 当前（串行） | 60 + 15 + 15 = **90秒** | 1.0× |
| 预测并行 | 60 + max(15, 15) = **75秒** | 1.2× |

---

## 六、依赖关系总结

### 6.1 必须串行的操作

| 操作 | 原因 | 位置 |
|------|------|------|
| 目录页顺序生成 | 续传机制（`checkpoint.seed`）依赖前缀 | `map_source` 循环 |
| 证据修复 | 需要完整章节上下文 | `resolveSourceSections()` |
| `characters_merge` | 必须等待所有 `characters` 批次 | `synthesize_story` |
| `repair_findings` → `review_source` | 修复后才能审核 | LangGraph edges |
| 质量审核 | 需要完整 `story` | `review_source` |

### 6.2 可以并行的操作

| 操作 | 并行对象 | 预期加速比 | 实现难度 |
|------|---------|-----------|---------|
| 目录页生成 | 多个目录页 | **3.0×** | 🔴 高（需重构续传） |
| 全剧整合任务 | `overview`/`characters`/`timeline`/`threads`/`uncertainties` | **5.0×** | 🟢 低（已有框架） |
| 格式修复 | JSON/Schema修复 | **1.2×** | 🟡 中（需要预测机制） |

---

## 七、具体实施建议

### 7.1 短期优化（低风险）

#### 1. 提高全剧整合并发度 ⭐⭐⭐

**修改文件**: `script-source-story-parts.ts`

```diff
function sourceStoryConcurrency(compactPlan: boolean): number {
  const configured = Number(process.env.VIDEO_STUDIO_SOURCE_STORY_CONCURRENCY || (compactPlan ? 2 : 1))
- return Number.isFinite(configured) ? Math.max(1, Math.min(2, Math.trunc(configured))) : 2
+ return Number.isFinite(configured) ? Math.max(1, Math.min(5, Math.trunc(configured))) : 5
}
```

**收益**: 提升全剧整合阶段 **2.5-5.0×** 速度
**风险**: 低（只是放宽限制）
**测试重点**: 多任务并发时的数据库锁冲突

---

### 7.2 中期优化（中等风险）

#### 2. 目录页流水线并行 ⭐⭐

**设计思路**:
1. 保留当前的顺序生成逻辑
2. 在每页生成完成后，**异步启动**下一页的证据修复
3. 使用 Promise 队列管理依赖

**伪代码**:
```typescript
const pagePromises: Promise<void>[] = []

for (let i = 0; i < totalPages; i++) {
  // 等待前一页生成完成
  await waitForGeneration(i)

  // 异步启动修复（不阻塞下一页生成）
  const repairPromise = repairEvidence(i)
  pagePromises.push(repairPromise)

  // 立即开始下一页生成
}

// 等待所有修复完成
await Promise.all(pagePromises)
```

**收益**: 提升目录分析 **1.3-1.5×** 速度
**风险**: 中等（续传逻辑需要调整）
**测试重点**: 分页边界正确性、续传恢复

---

### 7.3 长期优化（高风险）

#### 3. 目录页完全独立并行 ⭐

**重构方案**:
1. **阶段1**: 完全并行生成所有页
   ```typescript
   const pages = await Promise.all(
     chunks.map(chunk => generateSourceMapOutput(chunk, fullSource))
   )
   ```

2. **阶段2**: 顺序验证边界
   ```typescript
   for (let i = 0; i < pages.length; i++) {
     validatePageBoundary(pages[i], pages[i - 1])
   }
   ```

3. **阶段3**: 组装最终结果
   ```typescript
   state.sections = pages.flatMap((page, i) =>
     assignContinuityFlags(page.sections, i)
   )
   ```

**收益**: 提升目录分析 **3.0×** 速度
**风险**: 高（需要重新设计续传、边界校验）
**测试重点**:
- 跨页章节的 `continues_previous` 标记正确性
- 续传恢复机制重构
- 证据引用跨页一致性

---

## 八、潜在风险与缓解措施

### 8.1 数据一致性风险

**风险**: 并行任务可能产生不一致的 `section_ids` 引用

**缓解措施**:
- 在所有并行任务完成后，统一执行 `validateSourceStory()`
- 添加原子性校验：确保 `characters` 引用的 `section_ids` 在 `timeline` 中存在

### 8.2 资源竞争风险

**风险**: 高并发导致数据库连接池耗尽、模型API限流

**缓解措施**:
- 动态调整并发度（监控响应时间）
- 添加重试机制（指数退避）
- 实现任务优先级队列

### 8.3 续传失败风险

**风险**: 并行执行破坏续传逻辑（`checkpoint.seed`）

**缓解措施**:
- 保留串行模式作为降级方案
- 续传时强制使用串行模式
- 添加完整性校验：`checkpoint.continuation_floor`

---

## 九、监控指标建议

### 9.1 新增性能指标

```typescript
{
  "parallel_speedup": 2.5,                    // 并行加速比
  "concurrent_tasks": 5,                      // 实际并发任务数
  "task_wait_time_ms": 150,                   // 任务等待时间
  "page_generation_time_ms": [60000, 65000],  // 各页生成耗时
  "evidence_repair_time_ms": [20000, 18000],  // 各页修复耗时
  "story_task_times": {
    "overview": 90000,
    "characters1": 85000,
    "timeline": 95000
  }
}
```

### 9.2 新增错误监控

```typescript
{
  "parallel_conflict_count": 2,         // 并发冲突次数
  "boundary_validation_failures": 1,    // 边界校验失败
  "continuation_breaks": 0,             // 续传中断
  "concurrent_db_locks": 3              // 数据库锁等待
}
```

---

## 十、结论

### 10.1 当前瓶颈

1. **目录分析阶段**：完全串行执行，3页耗时约 **240秒**
2. **全剧整合阶段**：并发度限制为2，5个任务耗时约 **270秒**
3. **总体流程**：缺乏节点间并行（`map_source` 和 `synthesize_story` 串行）

### 10.2 优化优先级

| 优先级 | 优化项 | 预期收益 | 实现难度 | 建议时间 |
|-------|-------|---------|---------|---------|
| **P0** | 提高全剧整合并发度至5 | **2.5-5.0×** | 🟢 低 | 1天 |
| **P1** | 目录页流水线并行 | **1.3-1.5×** | 🟡 中 | 1周 |
| **P2** | 目录页完全独立并行 | **3.0×** | 🔴 高 | 2-3周 |
| **P3** | 格式修正预测并行 | **1.2×** | 🟡 中 | 1周 |

### 10.3 预期总体收益

假设实施 P0 + P1：
- **目录分析**: 240秒 → **170秒** (1.4× 加速)
- **全剧整合**: 450秒 → **90秒** (5.0× 加速)
- **总体流程**: 690秒 → **260秒** (**2.65× 加速**)

---

## 附录：关键代码位置索引

| 功能 | 文件路径 | 行数 |
|------|---------|------|
| LangGraph 工作流定义 | `backend/src/modules/script/script-source-analysis.ts` | 296-537 |
| 目录分析循环 | `backend/src/modules/script/script-source-analysis.ts` | 320-443 |
| 目录页生成 | `backend/src/modules/script/script-source-map-output.ts` | 28-138 |
| 全剧整合入口 | `backend/src/modules/script/script-source-story.ts` | 62-157 |
| 任务并发控制 | `backend/src/modules/script/script-source-story-parts.ts` | 68-71 |
| 任务执行循环 | `backend/src/modules/script/script-source-story-parts.ts` | 500+ |
| 证据校验 | `backend/src/modules/script/script-source-map.ts` | `resolveSourceSections()` |
| Langfuse 标签定义 | `backend/src/infrastructure/observability/model-results.ts` | 7-14 |
