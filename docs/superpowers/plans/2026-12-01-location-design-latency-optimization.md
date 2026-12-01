# 场景设计延迟优化实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 缩短空间与动线的批量生成时间，同时保留每个地点分页的顺序和可恢复检查点。

**Architecture:** 场景正文每份文档最多同时处理两个地点。后一页读取同一地点上一页通过校验的结果。模型直接写 Markdown，程序负责封装、校验和保存断点。

**Tech Stack:** TypeScript、Node.js test runner、Zod、现有 GenerationSteps 检查点。

**Spec:** [场景设计执行流程](2026-12-01-location-design-execution.md)及本轮《夜巡三更》Langfuse 排查结果。

## Global Constraints

- 未完成校验的模型结果不得写入正式结果。
- 交付状态未知时不得自动重复请求。
- 同一地点的分页必须按页顺序生成。
- 其他工作流继续使用默认串行调度。

## Review Focus

- 同一地点的第二页不能在第一页完成前发起请求，测试依赖调度。
- 独立地点可以同时执行，测试并发上限。
- 某个单元失败后，正在执行的独立单元仍可保存校验通过的答案，续跑复用结果。
- 并发任务中取消信号不能启动新的单元，沿用现有取消测试。
- 升级前结果未知的请求沿用原输入和断点保护，验证请求数为零。

### Task 1: 生成单元有限并发调度

**Files:**
- Modify: `backend/src/modules/generation/generation-unit-execution.ts`
- Test: `backend/test/generation-unit-resume.test.ts`

- [x] 新增并发和恢复用例，确认默认串行执行时用例失败。
- [x] 通过 `concurrency` 和 `predecessor` 参数指定并发上限及上一页依赖。
- [x] 回归单元校验、断点、失败隔离和取消测试。

### Task 2: 接入场景设计

**Files:**
- Modify: `backend/src/modules/script/script-location-design.ts`
- Modify: `backend/src/app.ts`、`backend/src/modules/script/script-task-execution.ts`、`backend/src/modules/skills/skills.ts`
- Test: `backend/test/script-stage-workset-integration.test.ts`

- [x] 空间与动线等地点文档使用 2 路并发，进度显示已完成份数和当前地点。
- [x] 新正文请求直接接收 Markdown，保留历史结构响应和发包记录。地点提取和归并继续使用结构化输出。
- [x] 地点写作请求携带编写规则和本地点资料，去除重复引用及短剧开发技能中面向整剧开发的三份参考文件。
- [x] 验证正常正文、旧响应兼容、断点恢复、进度及草稿保存边界。
