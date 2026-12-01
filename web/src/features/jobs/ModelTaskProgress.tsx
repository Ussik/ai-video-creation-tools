import { useEffect, useState } from 'react'
import { Accordion, Alert, Badge, Button, Group, Loader, Modal, Paper, Progress, Stack, Table, Text } from '@mantine/core'
import { api, json, type ModelRequestTask } from '../../shared/api/api'
const states = { running: '处理中', succeeded: '调用流程已结束', failed: '未完成', cancelled: '已停止', interrupted: '已中断' }
const purposes: Record<string, string> = { generation: '创作生成', review: '审读核对', classification: '意图判断', prompt: '提示词整理', tool_decision: '工具决策', text: '文本处理', media_generation: '素材生成', image_analysis: '图片分析' }
const reasons: Record<string,string> = { output_limit:'单次输出达到额度', context_overflow:'输入超过模型容量', disconnected:'连接中断', refusal:'提供商拒绝返回', invalid_tool:'工具参数不完整', invalid_response:'返回格式异常', upstream_error:'提供商请求失败', cancelled:'本地停止' }
const resultLabels = { valid: '结构通过', invalid_json: 'JSON 无法读取', invalid_contract: '字段不符合要求', invalid_business: '业务校验失败', passed: '复核通过', needs_work: '复核需要修订', inconclusive: '复核未能确认' }
const quantity = (value: unknown) => typeof value === 'number' ? value.toLocaleString('zh-CN') : '未知'
type ContentPart = { part: 'request' | 'response'; text: string; truncated: boolean }
function ModelAttemptContent({ url, metrics, requestId }: { url: string; metrics: Record<string, unknown>; requestId: string }) {
  const [parts, setParts] = useState<ContentPart[]>()
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    void api<{ parts: ContentPart[] }>(url, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setParts(result.parts) })
      .catch(issue => { if (!controller.signal.aborted) setError(issue instanceof Error ? issue.message : '读取调用内容失败') })
    return () => controller.abort()
  }, [url])
  const diagnostics = [
    ['本地请求编号', requestId],
    ['上游请求编号', metrics.upstream_request_id],
    ['模型', metrics.remote_id || metrics.model_id],
    ['HTTP 状态', metrics.http_status],
    ['首个事件', typeof metrics.first_event_ms === 'number' ? quantity(metrics.first_event_ms) + ' ms' : undefined],
    ['首段文本', typeof metrics.first_text_ms === 'number' ? quantity(metrics.first_text_ms) + ' ms' : undefined],
    ['最后一个模型事件', typeof metrics.last_event_ms === 'number' ? quantity(metrics.last_event_ms) + ' ms' : undefined],
    ['末次事件后等待', typeof metrics.event_silence_ms === 'number' ? quantity(metrics.event_silence_ms) + ' ms' : undefined],
    ['输入 / 输出 tokens', quantity(metrics.input_tokens) + ' / ' + quantity(metrics.output_tokens)],
    ['结构化输出', metrics.request_structured_mode],
    ['结束原因', metrics.raw_reason || metrics.failure_reason],
  ].filter((entry): entry is [string, string | number] => typeof entry[1] === 'string' || typeof entry[1] === 'number')
  return <Stack gap="sm">
    <Table aria-label="请求诊断"><Table.Tbody>{diagnostics.map(([label, value]) => <Table.Tr key={label}>
      <Table.Th scope="row">{label}</Table.Th><Table.Td style={{ overflowWrap: 'anywhere' }}>{value}</Table.Td>
    </Table.Tr>)}</Table.Tbody></Table>
    {error ? <Alert color="red">{error}</Alert> : !parts ? <Loader size="sm" aria-label="正在读取调用内容" /> :
      !parts.length ? <Text size="sm" c="dimmed">暂无这次调用的内容记录</Text> : parts.map(part => <div key={part.part}>
        <Text fw={600} size="sm">{part.part === 'request' ? '请求内容' : '模型响应'}{part.truncated ? '（已截断）' : ''}</Text>
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: '35vh', overflowY: 'auto' }}>{part.text}</pre>
      </div>)}
  </Stack>
}
/** Business-specific resume/apply stays on its original screen. This ledger
 * shows only real dispatches and distinguishes actual from unsettled usage. */
export default function ModelTaskProgress({ projectId, taskIds, excludedIds = [], embedded = false }: { projectId?: string; taskIds?: string[]; excludedIds?: string[]; embedded?: boolean }) {
  const [tasks, setTasks] = useState<ModelRequestTask[]>([]), [error,setError] = useState('')
  const [loadedUrl, setLoadedUrl] = useState('')
  const [openedAttempt, setOpenedAttempt] = useState<{ taskId: string; requestId: string; endpoint: string }>()
  const endpoint = projectId ? `/projects/${projectId}/model-requests` : '/model-requests'
  const selection = taskIds ? new URLSearchParams(taskIds.map(id => ['task_id', id])).toString() || 'task_id=' : ''
  const historyUrl = selection ? `${endpoint}?${selection}` : endpoint
  useEffect(() => {
    let disposed = false, pending: AbortController | undefined
    const refresh = async () => {
      if (pending) return
      const controller = new AbortController(); pending = controller
      try { const rows = await api<ModelRequestTask[]>(historyUrl, { signal: controller.signal }); if (!Array.isArray(rows)) throw new Error('模型记录暂不可用'); if (!disposed) { setTasks(rows); setLoadedUrl(historyUrl); setError('') } }
      catch (issue) { if (!disposed && !controller.signal.aborted) setError(issue instanceof Error ? issue.message : '读取模型任务失败') }
      finally { if (pending === controller) pending = undefined }
    }
    void refresh(); const timer = setInterval(() => { void refresh() }, 5000)
    return () => { disposed = true; clearInterval(timer); pending?.abort() }
  },[historyUrl])
  async function stop(id: string) {
    try { await api(`${endpoint}/${encodeURIComponent(id)}/stop`,json('POST',{})); setTasks(await api<ModelRequestTask[]>(historyUrl)) }
    catch (issue) { setError(issue instanceof Error ? issue.message : '停止失败') }
  }
  const visible = loadedUrl === historyUrl ? tasks.filter(task => !excludedIds.includes(task.id)) : []
  const attemptDetails = openedAttempt?.endpoint === endpoint
    ? visible.find(task => task.id === openedAttempt.taskId)?.attempts.find(attempt => attempt.id === openedAttempt.requestId)
    : undefined
  if (!visible.length) {
    if (error) return <Alert color="red">{error}</Alert>
    return embedded ? <Text size="sm" c="dimmed">{loadedUrl === historyUrl ? '暂无模型调用记录' : '正在读取调用记录'}</Text> : null
  }
  const content = <Stack gap="sm">
    {!embedded && <Text fw={600}>模型处理记录</Text>}
    {error && <Alert color="red">{error}</Alert>}
    <Accordion variant="separated">{visible.map(task => <Accordion.Item key={task.id} value={task.id}>
      <Accordion.Control><Group justify="space-between"><Text size="sm">{task.label} · {new Date(task.created_at).toLocaleString('zh-CN')}</Text>
        <Badge color={task.state === 'succeeded' ? 'teal' : task.state === 'running' ? 'blue' : 'orange'}>{states[task.state]}</Badge></Group></Accordion.Control>
      <Accordion.Panel><Stack gap="xs">
        {task.progress?.map(progress => <div key={progress.phase_id}>
          <Text size="sm">{progress.label}：已保留 {progress.completed_units} 个完整单元{progress.total_units === null ? '；剩余范围待核对' : `，剩余 ${progress.total_units - progress.completed_units} 个`}。</Text>
          {progress.total_units !== null && progress.total_units > 0 && <Progress value={100 * progress.completed_units / progress.total_units} aria-label={`${progress.label}完成进度`} />}
        </div>)}
        <Text size="sm">{[task.route, task.operation_stage, task.model_id, task.provider_id].filter(Boolean).join(' · ') || '后台模型步骤'}</Text>
        <Text size="sm">模型请求 {task.usage.requests} 次，辅助请求 {task.attempts.filter(attempt => attempt.metrics.kind === 'transport').length} 次。</Text>
        <Text size="sm">已报告用量：输入 {quantity(task.attempts.some(attempt => typeof attempt.metrics.input_tokens === 'number') ? task.usage.input_tokens : undefined)} / 输出 {quantity(task.attempts.some(attempt => typeof attempt.metrics.output_tokens === 'number') ? task.usage.output_tokens : undefined)} tokens。</Text>
        {typeof task.trace_context?.trace_id === 'string' && <Text size="xs" c="dimmed">Langfuse 追踪编号 {task.trace_context.trace_id}</Text>}
        {task.job_result && <Text size="sm" style={{ overflowWrap: 'anywhere' }}>
          {task.job_result.asset_kind && task.job_result.result_asset_id
            ? `${task.job_result.asset_deleted_at ? '产物已移入回收站' : '产物已保存'} · ${task.job_result.result_asset_id}`
            : task.job_result.status === 'failed' ? '生成任务未保存产物' : '暂无已保存产物'}
        </Text>}
        {task.usage.uncertain_requests > 0 && <Text size="xs" c="orange">{task.usage.uncertain_requests} 次用量待核对，输入估算 {quantity(task.usage.estimated_input_tokens)} / 输出预留 {quantity(task.usage.estimated_output_tokens)}，不计作实际零用量。</Text>}
        {task.usage.cache_read_reported_requests > 0 && <Text size="xs" c="dimmed">提供商报告缓存读取 {quantity(task.usage.cache_read_tokens)} tokens。</Text>}
        {task.state === 'running' && task.can_cancel && task.owner !== 'director' && <Button variant="default" size="xs" onClick={() => void stop(task.id)}>停止本地处理</Button>}
        <Table.ScrollContainer minWidth={600}><Table><Table.Thead><Table.Tr><Table.Th>请求</Table.Th><Table.Th>用途</Table.Th><Table.Th>输出额度</Table.Th><Table.Th>结束情况</Table.Th></Table.Tr></Table.Thead>
          <Table.Tbody>{task.attempts.map(attempt => <Table.Tr key={attempt.id}>
            <Table.Td><Button variant="subtle" size="compact-xs" title={attempt.id} onClick={() => setOpenedAttempt({ taskId: task.id, requestId: attempt.id, endpoint })}>{attempt.id.slice(0,16)}</Button></Table.Td>
            <Table.Td>{purposes[String(attempt.metrics.request_purpose)] || '其他处理'}</Table.Td>
            <Table.Td>{quantity(attempt.metrics.output_limit)}</Table.Td>
            <Table.Td>{reasons[String(attempt.metrics.failure_reason)] || (attempt.metrics.delivery === 'completed' ? '完整接收' : attempt.metrics.delivery === 'rejected' ? '上游拒绝' : '结果待核对')}<Text size="xs" c="dimmed">{[attempt.metrics.operation_stage, attempt.metrics.transport_kind, attempt.metrics.step_id, attempt.metrics.unit_key, attempt.metrics.scene_id, attempt.metrics.shot_id, attempt.metrics.field_path, attempt.metrics.http_status ? `HTTP ${attempt.metrics.http_status}` : '', attempt.metrics.request_bytes ? `${attempt.metrics.request_bytes} bytes` : '', attempt.metrics.raw_reason].filter(Boolean).join(' · ')}</Text></Table.Td>
          </Table.Tr>)}</Table.Tbody></Table></Table.ScrollContainer>
        {!!task.results?.length && <Accordion variant="default">
          <Accordion.Item value="validation">
            <Accordion.Control>校验与复核（{task.results.length}）</Accordion.Control>
            <Accordion.Panel><Stack gap="xs">
              {task.results.map((event, index) => <div key={index}>
                <Text size="sm">{resultLabels[event.status]}</Text>
                <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>
                  {[event.stage, event.failure_code, event.scene_id, event.shot_id, event.unit_key, ...new Set([event.field_path, ...(event.field_paths || [])])].filter(Boolean).join(' · ')}
                </Text>
              </div>)}
            </Stack></Accordion.Panel>
          </Accordion.Item>
        </Accordion>}
      </Stack></Accordion.Panel>
    </Accordion.Item>)}</Accordion>
    <Modal opened={!!attemptDetails} onClose={() => setOpenedAttempt(undefined)} title="调用详情" size="xl" centered>
      {openedAttempt && attemptDetails && <ModelAttemptContent key={openedAttempt.requestId} requestId={openedAttempt.requestId} metrics={attemptDetails.metrics}
        url={endpoint + '/' + encodeURIComponent(openedAttempt.taskId) + '/attempts/' + encodeURIComponent(openedAttempt.requestId) + '/content'} />}
    </Modal>
  </Stack>
  return embedded ? content : <Paper withBorder p="md" mb="lg" aria-label="模型处理记录">{content}</Paper>
}
