# 剧本分析恢复机制优化设计

**版本**: v1.0  
**日期**: 2026-12-02  
**负责人**: 首席架构师martin  
**优先级**: 中

---

## 1. 执行摘要

### 1.1 问题描述

当前剧本分析工作流在遇到网络超时、服务重启或 Provider 异常时，会触发"核对请求"机制，要求用户手动确认是否重试。这导致：

1. **用户体验差** - 需要频繁人工干预
2. **恢复保守** - 很多情况可以自动判断
3. **缺少智能** - 无法区分"刚发出"和"已超时"的请求

### 1.2 优化目标

- **减少 80% 的人工核对需求** - 通过智能判断自动恢复
- **保护已完成工作** - 实现增量重试（只重试失败部分）
- **防止重复计费** - 使用幂等性机制

### 1.3 核心策略

1. **智能超时判断** - 区分活跃请求和已超时请求
2. **请求幂等性** - 使用 idempotency key 防止重复执行
3. **增量恢复** - 只重试未完成的子任务
4. **状态追踪** - 心跳机制确认请求状态

---

## 2. 现状分析

### 2.1 当前实现

**文件**: `backend/src/modules/script/source-model-recovery.ts`

```typescript
// 当前逻辑：只要状态是 'dispatched' 就抛出错误
if (row.state === 'dispatched') {
  throw Object.assign(
    new Error('上次原稿分析请求的受理结果未知，不能自动重新生成。'),
    { statusCode: 409, code: 'source_request_unknown' }
  )
}
```

### 2.2 触发场景

| 场景 | 频率 | 可自动恢复 | 当前处理 |
|------|------|----------|---------|
| 网络超时（>20min） | 高 | ✅ 是 | ❌ 人工确认 |
| 服务重启（请求刚发出<1min） | 低 | ❌ 否 | ❌ 人工确认 |
| Provider 返回异常 | 中 | ✅ 是 | ❌ 人工确认 |
| 部分完成（有保存结果） | 中 | ⚠️ 增量 | ❌ 人工确认 |

### 2.3 问题根源

1. **缺少时间维度** - 不区分请求年龄
2. **没有幂等性** - 无法安全重试
3. **全有全无** - 无增量恢复能力

---

## 3. 长期优化设计

### 3.1 整体架构

```
┌─────────────────────────────────────────────────────────┐
│                     请求管理器                            │
│  - 生成 idempotency key                                  │
│  - 记录请求元数据                                         │
│  - 管理子任务状态                                         │
└─────────────────────────────────────────────────────────┘
                              │
                              ↓
┌─────────────────────────────────────────────────────────┐
│                   智能恢复决策引擎                          │
│  1. 检查请求年龄                                          │
│  2. 验证幂等性                                           │
│  3. 分析部分结果                                          │
│  4. 决策：自动/增量/人工                                   │
└─────────────────────────────────────────────────────────┘
                              │
                    ┌─────────┼─────────┐
                    ↓         ↓         ↓
              ┌─────────┐ ┌──────────┐ ┌──────────┐
              │自动重试  │ │增量恢复   │ │人工确认   │
              └─────────┘ └──────────┘ └──────────┘
```

### 3.2 数据库 Schema 增强

#### 新增字段

**表**: `source_model_requests`

```sql
ALTER TABLE source_model_requests ADD COLUMN IF NOT EXISTS
  idempotency_key TEXT UNIQUE,                    -- 幂等性 key
  request_metadata JSONB,                         -- 请求元数据
  dispatched_at INTEGER,                          -- 发送时间戳
  expected_completion_ms INTEGER,                 -- 预期完成时间
  last_heartbeat_at INTEGER,                      -- 最后心跳时间
  subtasks_total INTEGER DEFAULT 1,               -- 总子任务数
  subtasks_completed INTEGER DEFAULT 0,           -- 已完成子任务数
  recovery_strategy TEXT CHECK(recovery_strategy IN 
    ('auto_retry', 'incremental', 'manual', 'none')
  ) DEFAULT 'auto_retry';

CREATE INDEX IF NOT EXISTS idx_idempotency_key 
  ON source_model_requests(idempotency_key);
  
CREATE INDEX IF NOT EXISTS idx_dispatched_requests 
  ON source_model_requests(state, dispatched_at) 
  WHERE state = 'dispatched';
```

### 3.3 请求幂等性实现

#### 3.3.1 Idempotency Key 生成

```typescript
interface RequestContext {
  projectId: string;
  analysisId: string;
  taskType: 'directory' | 'synthesis' | 'repair';
  taskIndex?: number;
  inputHash: string;  // 输入内容的 hash
}

function generateIdempotencyKey(context: RequestContext): string {
  const components = [
    'script-analysis-v1',
    context.projectId,
    context.analysisId,
    context.taskType,
    context.taskIndex ?? 'main',
    context.inputHash,
  ];
  
  return createHash('sha256')
    .update(JSON.stringify(components))
    .digest('hex');
}
```

#### 3.3.2 请求发送时设置

```typescript
async function sendModelRequest(
  context: RequestContext,
  prompt: string,
  signal: AbortSignal
): Promise<string> {
  const idempotencyKey = generateIdempotencyKey(context);
  const now = Date.now();
  
  // 1. 检查是否已有相同请求
  const existing = await db.prepare(
    'SELECT * FROM source_model_requests WHERE idempotency_key = ?'
  ).get(idempotencyKey);
  
  if (existing) {
    const ageMs = now - existing.dispatched_at;
    
    // 如果是最近的请求（<1分钟），等待它完成
    if (ageMs < 60_000 && existing.state === 'dispatched') {
      return waitForCompletion(existing.id, signal);
    }
    
    // 如果有结果，直接返回
    if (existing.result) {
      return existing.result;
    }
  }
  
  // 2. 创建或更新请求记录
  const requestId = await db.prepare(`
    INSERT INTO source_model_requests (
      idempotency_key, project_id, analysis_id,
      state, dispatched_at, expected_completion_ms,
      request_metadata
    ) VALUES (?, ?, ?, 'dispatched', ?, ?, ?)
    ON CONFLICT(idempotency_key) DO UPDATE SET
      dispatched_at = excluded.dispatched_at,
      state = 'dispatched'
    RETURNING id
  `).get(
    idempotencyKey,
    context.projectId,
    context.analysisId,
    now,
    estimateCompletionTime(context),
    JSON.stringify({ taskType: context.taskType, taskIndex: context.taskIndex })
  ).id;
  
  // 3. 发送请求
  try {
    const result = await provider.generate(prompt, {
      headers: {
        'Idempotency-Key': idempotencyKey,  // Provider 侧去重
      },
      signal,
    });
    
    // 4. 保存结果
    await db.prepare(`
      UPDATE source_model_requests 
      SET state = 'completed', result = ?, completed_at = ?
      WHERE id = ?
    `).run(result, Date.now(), requestId);
    
    return result;
    
  } catch (error) {
    await db.prepare(`
      UPDATE source_model_requests 
      SET state = 'failed', error = ?
      WHERE id = ?
    `).run(error.message, requestId);
    
    throw error;
  }
}
```

### 3.4 智能恢复决策引擎

```typescript
interface RecoveryDecision {
  strategy: 'auto_retry' | 'incremental' | 'manual' | 'skip';
  reason: string;
  safeToRetry: boolean;
  estimatedCostUSD?: number;
}

function decideRecoveryStrategy(
  request: SourceModelRequest,
  analysis: ScriptSourceAnalysis
): RecoveryDecision {
  const now = Date.now();
  const ageMs = now - request.dispatched_at;
  const maxActiveMs = request.expected_completion_ms * 1.5 || 20 * 60_000;
  
  // 1. 检查请求年龄
  if (ageMs > maxActiveMs) {
    // 请求已超时，可以安全重试
    return {
      strategy: 'auto_retry',
      reason: `请求已超时 ${Math.floor(ageMs / 60_000)} 分钟（预期 ${Math.floor(maxActiveMs / 60_000)} 分钟）`,
      safeToRetry: true,
    };
  }
  
  // 2. 检查是否有心跳
  if (request.last_heartbeat_at) {
    const heartbeatAgeMs = now - request.last_heartbeat_at;
    if (heartbeatAgeMs > 5 * 60_000) {
      // 心跳超时，请求可能已失败
      return {
        strategy: 'auto_retry',
        reason: `请求心跳超时 ${Math.floor(heartbeatAgeMs / 60_000)} 分钟`,
        safeToRetry: true,
      };
    }
  }
  
  // 3. 检查是否有部分结果
  if (request.subtasks_completed > 0) {
    const progress = request.subtasks_completed / request.subtasks_total;
    
    if (progress >= 0.5) {
      // 超过 50% 完成，使用增量恢复
      return {
        strategy: 'incremental',
        reason: `已完成 ${request.subtasks_completed}/${request.subtasks_total} 项（${Math.floor(progress * 100)}%）`,
        safeToRetry: true,
        estimatedCostUSD: estimateCost(request.subtasks_total - request.subtasks_completed),
      };
    }
  }
  
  // 4. 检查请求是否很新
  if (ageMs < 60_000) {
    // 刚发出的请求，等待完成
    return {
      strategy: 'skip',
      reason: `请求刚发出 ${Math.floor(ageMs / 1000)} 秒，等待完成`,
      safeToRetry: false,
    };
  }
  
  // 5. 检查是否有幂等性 key
  if (!request.idempotency_key) {
    // 旧请求没有幂等性保证，需要人工确认
    return {
      strategy: 'manual',
      reason: '请求缺少幂等性保证，建议人工确认',
      safeToRetry: false,
    };
  }
  
  // 6. 默认：人工确认（保守策略）
  return {
    strategy: 'manual',
    reason: '请求状态不明确，建议人工核对',
    safeToRetry: false,
  };
}
```

### 3.5 增量恢复实现

#### 3.5.1 子任务追踪

```typescript
interface SubtaskProgress {
  taskId: string;
  taskType: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  startedAt?: number;
  completedAt?: number;
  result?: any;
}

async function trackSubtaskProgress(
  requestId: string,
  taskId: string,
  status: SubtaskProgress['status'],
  result?: any
) {
  const existing = await db.prepare(
    'SELECT request_metadata FROM source_model_requests WHERE id = ?'
  ).get(requestId);
  
  const metadata = JSON.parse(existing.request_metadata || '{}');
  metadata.subtasks = metadata.subtasks || [];
  
  const task = metadata.subtasks.find((t: any) => t.taskId === taskId);
  if (task) {
    task.status = status;
    if (status === 'completed') {
      task.completedAt = Date.now();
      task.result = result;
    }
  } else {
    metadata.subtasks.push({
      taskId,
      status,
      startedAt: Date.now(),
      ...(result && { result }),
    });
  }
  
  const completedCount = metadata.subtasks.filter(
    (t: any) => t.status === 'completed'
  ).length;
  
  await db.prepare(`
    UPDATE source_model_requests 
    SET request_metadata = ?,
        subtasks_completed = ?,
        last_heartbeat_at = ?
    WHERE id = ?
  `).run(
    JSON.stringify(metadata),
    completedCount,
    Date.now(),
    requestId
  );
}
```

#### 3.5.2 增量重试

```typescript
async function incrementalRetry(
  requestId: string,
  analysis: ScriptSourceAnalysis
): Promise<void> {
  const request = await getRequest(requestId);
  const metadata = JSON.parse(request.request_metadata || '{}');
  
  const pendingTasks = metadata.subtasks.filter(
    (t: SubtaskProgress) => t.status !== 'completed'
  );
  
  console.log(`增量恢复：重试 ${pendingTasks.length}/${metadata.subtasks.length} 个未完成任务`);
  
  for (const task of pendingTasks) {
    try {
      await trackSubtaskProgress(requestId, task.taskId, 'running');
      
      const result = await executeTask(task, analysis);
      
      await trackSubtaskProgress(requestId, task.taskId, 'completed', result);
      
    } catch (error) {
      await trackSubtaskProgress(requestId, task.taskId, 'failed');
      throw error;
    }
  }
}
```

### 3.6 心跳机制

```typescript
class RequestHeartbeat {
  private intervalId?: NodeJS.Timeout;
  
  start(requestId: string, intervalMs: number = 30_000) {
    this.intervalId = setInterval(async () => {
      await db.prepare(`
        UPDATE source_model_requests 
        SET last_heartbeat_at = ?
        WHERE id = ? AND state = 'dispatched'
      `).run(Date.now(), requestId);
    }, intervalMs);
  }
  
  stop() {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = undefined;
    }
  }
}

// 使用示例
const heartbeat = new RequestHeartbeat();
try {
  heartbeat.start(requestId);
  const result = await longRunningTask();
  return result;
} finally {
  heartbeat.stop();
}
```

---

## 4. 实施计划

### 4.1 阶段划分

#### Phase 1: 智能超时判断（优先级：高）
**时间**: 2-3天  
**风险**: 低

**任务：**
1. 添加 `dispatched_at` 和 `expected_completion_ms` 字段
2. 实现 `decideRecoveryStrategy()` 基础逻辑
3. 自动重试超时请求（>20分钟）
4. 更新 UI：显示请求年龄和建议操作

**交付：**
- 超时请求自动重试，无需人工确认
- 新请求（<1分钟）自动等待

#### Phase 2: 请求幂等性（优先级：高）
**时间**: 3-4天  
**风险**: 中

**任务：**
1. 添加 `idempotency_key` 字段和索引
2. 实现 `generateIdempotencyKey()`
3. 修改 `sendModelRequest()` 检查已有请求
4. 在请求头中传递 idempotency key

**交付：**
- 防止重复执行
- 安全的自动重试

#### Phase 3: 增量恢复（优先级：中）
**时间**: 4-5天  
**风险**: 中

**任务：**
1. 添加子任务追踪字段
2. 实现 `trackSubtaskProgress()`
3. 实现 `incrementalRetry()`
4. 修改全剧整合任务使用子任务追踪

**交付：**
- 只重试未完成部分
- 保护已完成工作

#### Phase 4: 心跳机制（优先级：低）
**时间**: 2天  
**风险**: 低

**任务：**
1. 添加 `last_heartbeat_at` 字段
2. 实现 `RequestHeartbeat` 类
3. 在长时间任务中启用心跳
4. 心跳超时自动标记失败

**交付：**
- 更准确的请求状态
- 减少"状态未知"情况

### 4.2 技术规格详细说明

#### 文件修改清单

1. **数据库 Migration**
   - `backend/migrations/YYYYMMDD_add_request_recovery_fields.ts`

2. **核心逻辑**
   - `backend/src/modules/script/source-model-recovery.ts` - 主要修改
   - `backend/src/modules/script/script-source-analysis.ts` - 集成调用

3. **新增文件**
   - `backend/src/modules/script/request-idempotency.ts` - 幂等性逻辑
   - `backend/src/modules/script/request-heartbeat.ts` - 心跳机制
   - `backend/src/modules/script/incremental-recovery.ts` - 增量恢复

4. **测试**
   - `backend/test/source-model-recovery.test.ts` - 单元测试
   - `backend/test/request-idempotency.test.ts` - 幂等性测试
   - `backend/test/incremental-recovery.test.ts` - 增量恢复测试

### 4.3 测试策略

#### 单元测试

```typescript
describe('智能恢复决策', () => {
  it('超时请求应自动重试', () => {
    const request = {
      dispatched_at: Date.now() - 25 * 60_000, // 25分钟前
      expected_completion_ms: 20 * 60_000,
      state: 'dispatched',
    };
    
    const decision = decideRecoveryStrategy(request, analysis);
    
    expect(decision.strategy).toBe('auto_retry');
    expect(decision.safeToRetry).toBe(true);
  });
  
  it('新请求应等待', () => {
    const request = {
      dispatched_at: Date.now() - 30_000, // 30秒前
      state: 'dispatched',
    };
    
    const decision = decideRecoveryStrategy(request, analysis);
    
    expect(decision.strategy).toBe('skip');
    expect(decision.safeToRetry).toBe(false);
  });
  
  it('部分完成应增量恢复', () => {
    const request = {
      dispatched_at: Date.now() - 10 * 60_000,
      state: 'dispatched',
      subtasks_total: 10,
      subtasks_completed: 7,
    };
    
    const decision = decideRecoveryStrategy(request, analysis);
    
    expect(decision.strategy).toBe('incremental');
  });
});
```

#### 集成测试

```typescript
describe('端到端恢复流程', () => {
  it('超时后应自动恢复并完成分析', async () => {
    // 1. 启动分析
    const analysisId = await startAnalysis(projectId, modelId);
    
    // 2. 模拟超时
    await simulateTimeout(analysisId, 25 * 60_000);
    
    // 3. 重新启动分析
    const result = await continueAnalysis(projectId);
    
    // 4. 验证自动恢复
    expect(result.recoveryStrategy).toBe('auto_retry');
    expect(result.status).toBe('completed');
  });
});
```

### 4.4 监控指标

**新增 Metrics:**

```typescript
// 恢复策略分布
trace.metadata.recoveryStrategy = 'auto_retry' | 'incremental' | 'manual' | 'skip';

// 自动恢复成功率
trace.metadata.autoRecoverySuccess = true/false;

// 增量恢复效率
trace.metadata.incrementalRecoverySaved = 0.7; // 节省了70%的工作

// 请求年龄
trace.metadata.requestAgeMs = 1500000; // 25分钟

// 心跳状态
trace.metadata.heartbeatAlive = true/false;
```

---

## 5. 预期收益

### 5.1 用户体验提升

| 指标 | 当前 | 优化后 | 改善 |
|------|------|--------|------|
| 人工核对频率 | ~30% 请求 | <5% 请求 | ↓ 83% |
| 恢复时间 | 需人工介入 | 自动恢复 | ↓ 100% |
| 重复计费风险 | 存在 | 消除 | ↓ 100% |
| 工作保护 | 全部重做 | 增量恢复 | 节省 50-90% |

### 5.2 系统可靠性

- **自动化率**: 70% → 95%
- **恢复准确性**: 提升（基于时间和状态判断）
- **成本控制**: 防止重复计费

### 5.3 配合 P0 优化

P0 提高并发后：
- 单个任务时间缩短（450s → 90s）
- 超时风险降低
- 触发恢复的概率减少

优化恢复机制后：
- 即使触发恢复，也能自动处理
- 用户几乎无感知

---

## 6. 风险评估

### 6.1 技术风险

| 风险 | 概率 | 影响 | 缓解措施 |
|------|------|------|---------|
| 幂等性判断错误 | 低 | 高 | 充分测试，保守策略 |
| 数据库迁移失败 | 低 | 中 | 可回滚的 migration |
| 增量恢复逻辑错误 | 中 | 中 | Feature flag 控制 |
| 心跳机制性能影响 | 低 | 低 | 30秒间隔，影响小 |

### 6.2 业务风险

| 风险 | 概率 | 影响 | 缓解措施 |
|------|------|------|---------|
| 自动重试导致双重计费 | 低 | 高 | 幂等性机制保护 |
| 增量恢复丢失工作 | 低 | 中 | 完整的状态追踪 |
| 用户不理解自动恢复 | 中 | 低 | 清晰的 UI 提示 |

---

## 7. 回滚计划

每个 Phase 都有独立的 feature flag：

```typescript
const FEATURES = {
  smartTimeout: process.env.FEATURE_SMART_TIMEOUT === 'true',
  idempotency: process.env.FEATURE_REQUEST_IDEMPOTENCY === 'true',
  incrementalRecovery: process.env.FEATURE_INCREMENTAL_RECOVERY === 'true',
  heartbeat: process.env.FEATURE_REQUEST_HEARTBEAT === 'true',
};

if (FEATURES.smartTimeout) {
  const decision = decideRecoveryStrategy(request, analysis);
  // 使用智能决策
} else {
  // 使用原有逻辑（人工确认）
}
```

**回滚步骤：**
1. 关闭对应 feature flag
2. 监控错误率恢复
3. 保留新代码，不删除
4. 分析问题，修复后重新开启

---

## 8. 附录

### 8.1 相关文件

- `backend/src/modules/script/source-model-recovery.ts` - 当前恢复逻辑
- `backend/src/modules/script/script-source-analysis.ts` - 主分析流程
- `docs/architecture/script-analysis-workflow-research.md` - 工作流调研

### 8.2 参考资料

- [Idempotency Keys - Stripe API](https://stripe.com/docs/api/idempotent_requests)
- [Saga Pattern - Microservices.io](https://microservices.io/patterns/data/saga.html)
- [Circuit Breaker Pattern](https://martinfowler.com/bliki/CircuitBreaker.html)

---

**审批记录：**
- [ ] 架构师审批：首席架构师martin
- [ ] 技术负责人审批：
- [ ] 产品负责人审批：
