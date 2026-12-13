import assert from 'node:assert/strict'
import { register } from 'node:module'
import { after, beforeEach, test } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { MantineProvider } from '@mantine/core'
import type { Asset, Job, Model, ProjectDetail, Provider } from '../src/shared/api/api'
import { chooseCombobox } from './component-controls'

register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, nextLoad) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : nextLoad(url, context) }`)}`, import.meta.url)
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const key of ['window', 'document', 'navigator', 'Node', 'Document', 'HTMLElement', 'HTMLAnchorElement', 'Element', 'ShadowRoot', 'Event', 'MouseEvent', 'MutationObserver']) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as unknown as Record<string, unknown>)[key] })
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } })
Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
Object.defineProperty(dom.window.document, 'fonts', { value: { addEventListener() {}, removeEventListener() {} } })
dom.window.HTMLElement.prototype.scrollIntoView = () => {}
const { createRoot } = await import('react-dom/client')
const { default: TaskRecords } = await import('../src/features/jobs/TaskRecords')
after(() => dom.window.close())
beforeEach(t => {
  t.mock.method(globalThis,'fetch',async(url:unknown)=>Response.json(String(url).endsWith('/task-history') ? {tasks:[],legacy_unlinked_count:0} : {concurrency:3,max_concurrency:10,running:0,queued:0}))
})
const {projectTaskRecords,filterTaskRecords,taskRecordCounts,taskRecordStatus}=await import('../src/features/jobs/task-records')

const timestamp = '2026-10-11T10:00:00Z'
const models = [{ id: 'image', name: '图片模型', modality: 'image', provider_id: 'provider' },
  { id: 'video', name: '视频模型', modality: 'video', provider_id: 'provider' }] as Model[]
const providers = [{ id: 'provider', name: '测试服务商' }] as Provider[]
const result = { id: 'result', project_id: 'project', kind: 'image', filename: '雨夜.png', source: 'generated', url: '/image.png', created_at: timestamp } as Asset
function job(id: string, status: Job['status'], extras: Partial<Job> = {}): Job {
  return { id, project_id: 'project', shot_id: 'shot', model_id: 'image', job_type: 'generation', request: '{}', status,
    external_id: null, result_asset_id: null, recovery_available: false, error: null, created_at: timestamp, ...extras }
}
const detail = { id: 'project', name: '夜班列车', jobs: [
  job('queued', 'queued'), job('ready', 'succeeded', { result_asset_id: 'result' }),
  job('recover', 'failed', { recovery_available: true, error: '下载失败' }),
  job('resume', 'failed', { task_resume_available: true, external_id: 'remote-existing' }),
  job('unsafe', 'failed', { error: '生成服务连接中断' }),
  job('speech', 'failed', { model_id: null, request: JSON.stringify({ tts: { speaker: 'voice' }, voice_name: '林晚' }) }),
  job('video-failed', 'failed', { model_id: 'video' }),
  job('archived', 'succeeded', { model_id: 'removed-model', request: 'broken json', result_asset_id: 'result' }),
], shots: [{ id: 'shot', title: '雨夜站台' }], assets: [result] } as ProjectDetail

async function mount(data = detail, onRefresh: () => Promise<unknown> = async () => {}) {
  const events: Array<{ type: string; id?: string }> = []
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  await act(() => root.render(<MantineProvider env="test"><TaskRecords detail={data} models={models} providers={providers} busy={false}
    onRefresh={onRefresh} onPreview={asset => events.push({ type: 'preview', id: asset.id })}
    onOpenCanvas={id => events.push({ type: 'canvas', id })} onOpenSpeech={() => events.push({ type: 'speech' })}
    onRetry={task => events.push({ type: 'retry', id: task.id })}
    onPromptOptimized={task => { events.push({ type: 'optimized', id: task.id }) }} /></MantineProvider>))
  return { container, events, async close() { await act(() => root.unmount()); container.remove() } }
}
function button(container: Element, label: string) {
  const found = [...container.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === label || node.getAttribute('aria-label') === label)
  assert.ok(found, `button ${label}`); return found
}
async function tab(container: Element, label: string) {
  const found = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(node => node.textContent?.startsWith(label))
  assert.ok(found); await act(() => found.click())
}
async function search(container: Element, value: string) {
  const field = container.querySelector<HTMLInputElement>('input[aria-label="搜索任务"]')!
  await act(() => {
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(field, value)
    field.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

test('status, task type and search compose; clearing filters restores tasks including archived-model results', async () => {
  const view = await mount()
  try {
    assert.equal(view.container.querySelectorAll('.task-records-list > [data-task-id]').length, 8)
    await tab(view.container, '进行中')
    assert.equal(view.container.querySelectorAll('.task-records-list > [data-task-id]').length, 1)
    assert.match(view.container.querySelector('.task-records-list')!.textContent!, /排队中/)
    await tab(view.container, '失败')
    assert.equal(view.container.querySelectorAll('.task-records-list > [data-task-id]').length, 3)
    await chooseCombobox(view.container.querySelector<HTMLInputElement>('input[aria-label="任务类型"]')!, '配音生成')
    assert.equal(view.container.querySelectorAll('.task-records-list > [data-task-id]').length, 1)
    await search(view.container, ' 林晚 ')
    assert.match(view.container.querySelector('.task-records-list')!.textContent!, /林晚/)
    await search(view.container, '不存在')
    assert.equal(view.container.querySelector('.task-records-list'), null)
    assert.match(view.container.textContent!, /没有符合条件的任务/)
    await act(() => button(view.container, '清除筛选').click())
    assert.equal(view.container.querySelectorAll('.task-records-list > [data-task-id]').length, 8)
    await search(view.container, 'archived')
    assert.match(view.container.querySelector('.task-records-list')!.textContent!, /图片生成/)
    assert.deepEqual(view.events, [])
  } finally { await view.close() }
})

test('failed tasks keep download recovery and query continuation separate from paid regeneration', async () => {
  const view = await mount()
  try {
    for (const label of ['恢复下载', '继续查询', '回到画布', '返回配音']) await act(() => button(view.container, label).click())
    assert.deepEqual(view.events, [
      { type: 'retry', id: 'recover' }, { type: 'retry', id: 'resume' }, { type: 'canvas', id: 'shot' },
      { type: 'speech' },
    ])
    assert.match(view.container.textContent!, /核对提供商任务记录与账单/)
    assert.equal([...view.container.querySelectorAll('button')].some(node => node.textContent === '重试'), false)
  } finally { await view.close() }
})

test('result action opens existing image, video, audio and text assets without navigation or a new task', async () => {
  for (const kind of ['image', 'video', 'audio', 'text'] as const) {
    const asset = { ...result, kind }
    const view = await mount({ ...detail, jobs: [job('done', 'succeeded', { result_asset_id: asset.id })], assets: [asset] })
    try {
      const preview = button(view.container, '查看结果')
      assert.equal(preview.tagName, 'BUTTON')
      await act(() => preview.click())
      assert.deepEqual(view.events, [{ type: 'preview', id: 'result' }])
    } finally { await view.close() }
  }
})

test('empty history keeps available filters and offers direct canvas navigation', async () => {
  const view = await mount({ ...detail, jobs: [] })
  try {
    assert.equal(view.container.querySelector('.task-records-list'), null)
    assert.ok(view.container.querySelector('[aria-label="搜索任务"]'))
    assert.match(view.container.textContent!, /还没有任务记录/)
    await act(() => button(view.container, '进入画布').click())
    assert.deepEqual(view.events, [{ type: 'canvas', id: undefined }])
  } finally { await view.close() }
})

test('manual refresh guards duplicate clicks, reports failure inline and allows another attempt', async () => {
  let reject!: (error: Error) => void, calls = 0
  const view = await mount(detail, async () => { calls++; if (calls === 1) return new Promise((_, fail) => { reject = fail }) })
  try {
    async function openRefresh() {
      await act(() => button(view.container, '任务更多选项').click())
      return button(document.body, '刷新')
    }
    const refresh = await openRefresh()
    await act(() => { refresh.click(); refresh.click() })
    assert.equal(calls, 1)
    await act(async () => reject(new Error('服务暂不可用')))
    assert.match(view.container.querySelector('[role="alert"]')!.textContent!, /服务暂不可用/)
    const retry = await openRefresh()
    assert.equal(retry.disabled, false)
    await act(async () => retry.click())
    assert.equal(calls, 2)
    assert.equal(view.container.querySelector('[role="alert"]'), null)
  } finally { await view.close() }
})

test('only content-policy image failures offer optimization and never show continuation for a terminal refusal', async () => {
  const policy = job('policy', 'failed', { request: '{"prompt":"原始画面描述"}', error: 'content_policy_violation', task_resume_available: true })
  const view = await mount({ ...detail, jobs: [policy, ...detail.jobs] })
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls++; throw new Error('No automatic requests allowed') }
  try {
    assert.equal([...view.container.querySelectorAll('button')].filter(node => node.getAttribute('aria-label') === '优化提示词').length, 1)
    const row = view.container.querySelector('[data-task-id="policy"]')!
    assert.doesNotMatch(row.textContent!,/content_policy_violation/)
    assert.doesNotMatch(row.textContent!, /继续查询/)
    await act(() => button(view.container, '优化提示词').click())
    assert.match(document.querySelector('[role="dialog"]')!.textContent!, /优化提示词/)
    assert.equal(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="优化前的提示词"]')!.value, '原始画面描述')
    assert.equal(calls, 0); assert.deepEqual(view.events, [])
  } finally { globalThis.fetch = originalFetch; await view.close() }
})

test('uncertain restarted video tasks show verification and read-only original request details without retrying', async t => {
  const task = job('video-unknown', 'failed', { model_id: 'video', recovery_action: 'verify', recovery_modality: 'video',
    request: '{"prompt":"不可覆盖的原提示词","duration":8}', error: '服务重启，生成提交状态待核对' })
  const requests: Array<{ path: string; method: string }> = []
  t.mock.method(globalThis, 'fetch', async (path: unknown, init?: RequestInit) => {
    requests.push({ path: String(path), method: init?.method || 'GET' })
    return Response.json({ concurrency: 3, max_concurrency: 10, running: 0, queued: 0 })
  })
  const view = await mount({ ...detail, jobs: [task] })
  try {
    const row = view.container.querySelector('.task-records-list > [data-task-id]')!
    assert.match(row.textContent!, /视频生成/); assert.match(row.querySelector('.task-records-status')!.textContent!, /待核对/)
    assert.match(row.textContent!, /核对提供商任务记录与账单/)
    assert.doesNotMatch(row.textContent!, /重试|继续查询|恢复下载|优化提示词/)
    await act(() => row.querySelector<HTMLButtonElement>('[aria-label="查看任务信息"]')!.click())
    const dialog = document.querySelector('[role="dialog"][aria-label="任务详情"]')!
    assert.match(dialog.textContent!, /待核对/); assert.match(dialog.textContent!, /不可覆盖的原提示词/)
    assert.equal(dialog.querySelector('textarea, input[contenteditable], [contenteditable="true"]'), null)
    assert.ok(requests.every(request => request.method === 'GET'))
    assert.deepEqual(view.events, [])
  } finally { await view.close() }
})

test('video query continuation uses the existing job and exposes no prompt editing', async () => {
  const task = job('video-query', 'failed', { model_id: 'video', external_id: 'vendor-task-existing',
    recovery_action: 'query', recovery_modality: 'video', task_resume_available: true,
    request: '{"prompt":"原提示词","reference_asset_ids":["fixed"]}' })
  const before = JSON.stringify(task), view = await mount({ ...detail, jobs: [task] })
  try {
    assert.match(view.container.querySelector('.task-records-list')!.textContent!, /可继续查询已有任务/)
    assert.doesNotMatch(view.container.querySelector('.task-records-list')!.textContent!, /恢复下载|优化提示词|重试/)
    await act(() => button(view.container, '继续查询').click())
    assert.deepEqual(view.events, [{ type: 'retry', id: task.id }])
    assert.equal(JSON.stringify(task), before)
    assert.equal(view.container.querySelector('textarea'), null)
  } finally { await view.close() }
})

test('video download checkpoints retain their video identity when the model is removed or edited', async () => {
  for (const model_id of ['missing-model', 'image']) {
    const task = job('video-checkpoint', 'failed', { model_id, recovery_action: 'download', recovery_modality: 'video',
      recovery_available: true, task_resume_available: true, error: '下载失败' })
    const view = await mount({ ...detail, jobs: [task] })
    try {
      assert.match(view.container.querySelector('.task-records-list')!.textContent!, /视频生成/)
      assert.doesNotMatch(view.container.querySelector('.task-records-list')!.textContent!, /图片生成|继续查询|重试|优化提示词/)
      await chooseCombobox(view.container.querySelector<HTMLInputElement>('input[aria-label="任务类型"]')!, '视频生成')
      assert.equal(view.container.querySelectorAll('.task-records-list > [data-task-id]').length, 1)
      await act(() => button(view.container, '恢复下载').click())
      assert.deepEqual(view.events, [{ type: 'retry', id: task.id }])
      await act(() => view.container.querySelector<HTMLButtonElement>('[aria-label="查看任务信息"]')!.click())
      const dialog = document.querySelector('[role="dialog"][aria-label="任务详情"]')!
      assert.match(dialog.textContent!, /视频生成/); assert.match(dialog.textContent!, /继续下载已有结果/)
    } finally { await view.close() }
  }
})

test('legacy video recovery flags do not classify the task as an image or expose generic retry', async () => {
  for (const flags of [{ recovery_available: true }, { task_resume_available: true, external_id: 'legacy-video-id' }]) {
    const task = job('legacy-video', 'failed', { model_id: 'video', ...flags })
    const view = await mount({ ...detail, jobs: [task] })
    try {
      assert.match(view.container.querySelector('.task-records-list')!.textContent!, /视频生成/)
      assert.doesNotMatch(view.container.querySelector('.task-records-list')!.textContent!, /图片生成|重试/)
      await act(() => button(view.container, flags.recovery_available ? '恢复下载' : '继续查询').click())
      assert.deepEqual(view.events, [{ type: 'retry', id: task.id }])
    } finally { await view.close() }
  }
})

test('explicit unavailable video recovery never falls back to paid retry despite stale legacy flags', async () => {
  const view = await mount({ ...detail, jobs: [job('blocked', 'failed', { model_id: 'video', recovery_action: null,
    recovery_available: true, task_resume_available: true })] })
  try {
    assert.doesNotMatch(view.container.querySelector('.task-records-list')!.textContent!, /恢复下载|继续查询|重试/)
    assert.match(view.container.querySelector('.task-records-list')!.textContent!, /核对提供商任务记录与账单/)
  } finally { await view.close() }
})

test('download-only image recovery suppresses optimization even when old flags are absent and error mentions policy', async () => {
  const view = await mount({ ...detail, jobs: [job('saved-image', 'failed', { recovery_action: 'download', recovery_modality: 'image',
    recovery_available: false, error: 'content_policy_violation', request: '{"prompt":"旧提示词"}' })] })
  try {
    assert.doesNotMatch(view.container.querySelector('.task-records-list')!.textContent!, /优化提示词|回到画布|继续查询/)
    await act(() => button(view.container, '恢复下载').click())
    assert.deepEqual(view.events, [{ type: 'retry', id: 'saved-image' }])
  } finally { await view.close() }
})

test('unrelated export retries and active generation polling labels keep their existing behavior', async () => {
  const view = await mount({ ...detail, jobs: [job('export-retry', 'failed', { job_type: 'export', model_id: null }),
    job('running-video', 'running', { model_id: 'video', recovery_action: 'verify' })] })
  try {
    await act(() => button(view.container, '重试').click())
    assert.deepEqual(view.events, [{ type: 'retry', id: 'export-retry' }])
    assert.equal(view.container.querySelector('.task-records-summary strong')?.textContent, '1')
    await tab(view.container, '进行中')
    assert.match(view.container.querySelector('.task-records-list')!.textContent!, /进行中/)
    assert.doesNotMatch(view.container.querySelector('.task-records-list')!.textContent!, /待核对|重试/)
  } finally { await view.close() }
})


test('explicit speech local-result and proven-undispatched preparation actions resume the original task', async () => {
  const data = { ...detail, jobs: [job('speech-local', 'failed', { model_id: null, request: JSON.stringify({ tts: {} }), recovery_action: 'local', recovery_modality: 'audio' }),
    job('speech-prepare', 'failed', { model_id: null, request: JSON.stringify({ tts: {} }), recovery_action: 'prepare', recovery_modality: 'audio' })] }
  const view = await mount(data)
  try {
    await act(() => button(view.container, '接管已保存成果').click()); await act(() => button(view.container, '继续未派发任务').click())
    assert.deepEqual(view.events, [{ type: 'retry', id: 'speech-local' }, { type: 'retry', id: 'speech-prepare' }])
    assert.match(view.container.textContent!, /不请求模型重新生成/); assert.match(view.container.textContent!, /已确认未派发/)
  } finally { await view.close() }
})


test('AI operation history separates completed execution from candidate quality and only stops local processing', async () => {
  const original = globalThis.fetch, calls: string[] = []
  globalThis.fetch = async (url, init) => {
    calls.push(`${init?.method || 'GET'} ${url}`)
    if (String(url).endsWith('/task-history')) return Response.json({tasks:[],legacy_unlinked_count:2})
    if (String(url).endsWith('/ai-operations/running/stop')) return Response.json({ detail: '已请求停止本地处理，上游状态以提供商记录为准。' })
    if (String(url).endsWith('/ai-operations')) return Response.json([
      { id: 'complete', project_id: 'project', route: '/api/projects/project/skills/refine-prompt', state: 'completed', status_code: 200,
        result: { prompt_body: '需要继续修改的完整草稿', quality: { status: 'needs_work' } }, created_at: timestamp, updated_at: timestamp },
      { id: 'running', project_id: 'project', route: '/api/projects/project/script/storyboard/review', state: 'running', created_at: timestamp, updated_at: timestamp },
      { id: 'not-reviewed', project_id: 'project', route: '/api/projects/project/review/not-reviewed', state: 'completed', result: { quality: { status: 'not_reviewed' } }, created_at: timestamp, updated_at: timestamp },
      { id: 'no-action', project_id: 'project', route: '/api/projects/project/review/no-action', state: 'completed', result: { quality: { status: 'review_inconclusive_no_action' } }, created_at: timestamp, updated_at: timestamp },
      { id: 'needs-user', project_id: 'project', route: '/api/projects/project/review/needs-user', state: 'completed', result: { quality: { status: 'review_inconclusive_needs_user' } }, created_at: timestamp, updated_at: timestamp },
    ])
    return Response.json([])
  }
  const view = await mount({ ...detail, jobs: [] })
  try {
    assert.equal(view.container.querySelector('[aria-label="内部操作与恢复记录"]'),null)
    assert.equal(calls.some(call=>call.endsWith('/ai-operations')),false)
    await act(async()=>button(view.container,'任务更多选项').click())
    const historyEntry=[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent?.includes('历史诊断'))!
    assert.match(historyEntry.textContent!,/历史诊断/)
    await act(async()=>historyEntry.click())
    const history = document.querySelector('[aria-label="内部操作与恢复记录"]')!
    assert.ok(history)
    for (const name of ['提示词整理与复查', '分镜规划与复查']) {
      const trigger = [...history.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.includes(name))!
      assert.ok(trigger); await act(() => trigger.click())
    }
    for (const trigger of [...history.querySelectorAll<HTMLButtonElement>('button')].filter(node => node.textContent?.includes('素材核对'))) await act(() => trigger.click())
    assert.match(history.textContent!, /处理完成/); assert.match(history.textContent!, /完整候选已保留，仍需修改并复查/)
    assert.match(history.textContent!, /完整候选已保留，成稿独立评审未进行/)
    assert.match(history.textContent!, /完整候选已保留，复查无结论（无需进一步处理）/)
    assert.match(history.textContent!, /完整候选已保留，复查无结论，需作者核对/)
    assert.equal(history.querySelector<HTMLTextAreaElement>('textarea')!.value, '需要继续修改的完整草稿')
    await act(async () => button(history, '停止本地处理').click())
    assert.match(history.textContent!, /上游状态以提供商记录为准/)
    assert.deepEqual(calls.filter(call => call.startsWith('POST')), ['POST /api/ai-operations/running/stop'])
  } finally { await view.close(); globalThis.fetch = original }
})

test('interrupted clip operation history exposes retained shots for review without resubmitting generation', async () => {
  const original = globalThis.fetch, calls: string[] = []
  globalThis.fetch = async (url, init) => {
    calls.push(`${init?.method || 'GET'} ${url}`)
    if (String(url).endsWith('/task-history')) return Response.json({tasks:[],legacy_unlinked_count:2})
    return Response.json(String(url).endsWith('/ai-operations') ? [{ id: 'interrupted-clip', project_id: 'project', route: '/api/projects/project/storyboard/clip/plan',
      state: 'interrupted', status_code: null, created_at: timestamp, updated_at: timestamp,
      candidate: { shots: [{ title: '进站', prompt: '少女进入车站', image_prompt: '少女站在门口', video_prompt: '少女推门，镜头跟随', start_state: '门外', end_state: '月台', cut_note: '接空月台' }],
        directing_review: { status: 'inconclusive', issues: [], repaired: false } },
    }] : [])
  }
  const view = await mount({ ...detail, jobs: [] })
  try {
    assert.equal(view.container.querySelector('[aria-label="内部操作与恢复记录"]'),null)
    assert.equal(calls.some(call=>call.endsWith('/ai-operations')),false)
    await act(async()=>button(view.container,'任务更多选项').click())
    const historyEntry=[...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent?.includes('历史诊断'))!
    assert.match(historyEntry.textContent!,/历史诊断/)
    await act(async()=>historyEntry.click())
    const history = document.querySelector('[aria-label="内部操作与恢复记录"]')!
    assert.ok(history)
    const trigger = [...history.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.includes('分镜规划与复查'))!
    assert.ok(trigger); await act(() => trigger.click())
    assert.match(history.textContent!, /结果待核对/)
    assert.match(history.textContent!, /完整候选已保留，复查无结论/)
    assert.match(history.textContent!, /完整草稿已保留，请回到原功能编辑与复查后应用/)
    const candidate = history.querySelector<HTMLTextAreaElement>('textarea')!
    assert.equal(candidate.readOnly, true)
    for (const expected of ['第 1 镜 · 进站', '少女进入车站', '少女站在门口', '少女推门，镜头跟随', '门外', '月台', '接空月台']) assert.ok(candidate.value.includes(expected), expected)
    assert.equal(history.querySelectorAll('textarea').length, 1)
    assert.equal([...history.querySelectorAll('button')].some(node => /重试|生成|停止本地/.test(node.textContent || '')), false)
    assert.ok(calls.every(call => call.startsWith('GET ')))
    assert.deepEqual(view.events, [])
  } finally { await view.close(); globalThis.fetch = original }
})

test('all status filters form a disjoint partition, including an active verification and a terminal refusal', () => {
  const jobs=Array.from({length:52},(_,i)=>job(`partition-${i}`,i<24?'failed':'succeeded',{
    model_id:'video',recovery_action:i<4?'verify':null,
  }))
  const records=projectTaskRecords({...detail,jobs},models,providers),before=JSON.stringify(jobs)
  assert.deepEqual(taskRecordCounts(records),{all:52,active:0,failed:20,succeeded:28,interrupted:4})
  const ids=(['active','failed','succeeded','interrupted'] as const).flatMap(status=>filterTaskRecords(records,status,'all','').map(record=>record.job.id))
  assert.equal(ids.length,52);assert.equal(new Set(ids).size,52)
  const active=projectTaskRecords({...detail,jobs:[job('active-query','running',{model_id:'video',recovery_action:'verify'})]},models,providers)[0]!
  assert.equal(taskRecordStatus(active),'active')
  const refusal=projectTaskRecords({...detail,jobs:[job('policy','failed',{error:'content_policy_violation',recovery_action:'verify'})]},models,providers)[0]!
  assert.equal(taskRecordStatus(refusal),'failed')
  const videoRefusal=projectTaskRecords({...detail,jobs:[job('video-policy','failed',{model_id:'video',error:'content_policy_violation',recovery_action:'verify'})]},models,providers)[0]!
  assert.equal(taskRecordStatus(videoRefusal),'failed')
  assert.equal(JSON.stringify(jobs),before)
})

test('pagination limits rendered rows, searches the full history and resets to the first matching page',async()=>{
  const jobs=Array.from({length:52},(_,i)=>job(`page-${i}`,'succeeded',{result_asset_id:'result'}))
  const view=await mount({...detail,jobs})
  try {
    assert.equal(view.container.querySelectorAll('.task-records-list > [data-task-id]').length,20)
    await act(()=>button(view.container,'2').click())
    assert.match(view.container.querySelector('.task-records-pagination')!.textContent!,/21–40/)
    await search(view.container,'page-51')
    assert.equal(view.container.querySelectorAll('.task-records-list > [data-task-id]').length,1)
    assert.equal(view.container.querySelector('.task-records-list > [data-task-id]')!.getAttribute('data-task-id'),'page-51')
    assert.match(view.container.querySelector('.task-records-pagination')!.textContent!,/第 1–1 条，共 1 条/)
  } finally {await view.close()}
})

test('same-title business tasks remain separate; technical errors and their exact children load only in details',async t=>{
  const raw='structured_output_validation_failed /Users/local/backend/contract.ts evidence_refs[0] '+('内部诊断；').repeat(35)
  const tasks=['one','two'].map(id=>({id,project_id:'project',kind:'storyboard',title:'第1集分镜规划',scope:{label:'第1集',shot_ids:[],scene_ids:[],episode_numbers:[1]},status:'failed',summary:raw,operation_ids:[`op-${id}`],model_task_ids:[],job_ids:[],entry:'storyboard',created_at:timestamp,updated_at:timestamp}))
  const calls:string[]=[]
  t.mock.method(globalThis,'fetch',async(url:unknown)=>{
    const path=String(url);calls.push(path)
    if(path.endsWith('/task-history'))return Response.json({tasks,legacy_unlinked_count:152})
    if(path.includes('/task-history/'))return Response.json({...tasks.find(task=>path.endsWith(task.id)),details:{models:[],operations:[]}})
    if(path.endsWith('/ai-operations'))return Response.json(tasks.map(task=>({id:task.operation_ids[0],route:`/api/projects/project/script/storyboard/${task.id}`,state:'completed',project_id:'project',result:{content:`保留结果-${task.id}`},created_at:timestamp,updated_at:timestamp})))
    return Response.json([])
  })
  const view=await mount({...detail,jobs:[]})
  try {
    const rows=[...view.container.querySelectorAll('.task-records-list > [data-task-id]')]
    assert.equal(rows.length,2);assert.deepEqual(rows.map(row=>row.getAttribute('data-task-id')),['one','two'])
    for(const row of rows){assert.equal(row.textContent!.match(/第1集/g)?.length,1);assert.doesNotMatch(row.textContent!,/structured_output|\/Users\/|evidence_refs|任务步骤与诊断|已完成/)}
    assert.equal(view.container.textContent?.includes('152'),false)
    assert.equal(calls.some(path=>path.includes('/task-history/')||path.endsWith('/ai-operations')),false)
    await act(async()=>rows[0]!.querySelector<HTMLButtonElement>('[aria-label="查看任务步骤与诊断"]')!.click())
    const dialog=document.querySelector('[aria-label="业务任务详情"]')!
    assert.match(dialog.textContent!,/structured_output_validation_failed/)
    assert.ok(calls.some(path=>path.endsWith('/task-history/one')))
    assert.equal(calls.some(path=>path.endsWith('/task-history/two')),false)
    assert.equal(dialog.textContent?.includes('/two'),false)
  } finally {await view.close()}
})


test('the task overview uses real counts and selecting a row opens its inspector without running an action', async () => {
  const recentAsset = { ...result, id: 'recent-result', created_at: new Date().toISOString() }
  const recentDetail = { ...detail, assets: [...detail.assets, recentAsset],
    jobs: detail.jobs.map(job => job.id === 'ready' ? { ...job, result_asset_id: recentAsset.id } : job) }
  const view = await mount(recentDetail)
  try {
    const counts = taskRecordCounts(projectTaskRecords(recentDetail, models, providers))
    const summary = [...view.container.querySelectorAll('.task-records-summary strong')].map(node => node.textContent)
    assert.deepEqual(summary, [String(counts.active), '1', String(counts.failed + counts.interrupted)])
    const row = view.container.querySelector('[data-task-id="ready"]')!
    await act(() => row.querySelector<HTMLButtonElement>('.task-records-select')!.click())
    assert.equal(row.querySelector('.task-records-select')!.getAttribute('aria-pressed'), 'true')
    const inspector = view.container.querySelector('[aria-label="选中任务详情"]')!
    assert.match(inspector.textContent!, /任务详情.*雨夜站台.*已完成/)
    assert.match(inspector.textContent!, /任务 IDready/)
    assert.deepEqual(view.events, [])
    await search(view.container, 'queued')
    assert.match(view.container.querySelector('[aria-label="选中任务详情"]')!.textContent!, /任务 IDqueued/)
    assert.doesNotMatch(view.container.querySelector('[aria-label="选中任务详情"]')!.textContent!, /任务 IDready/)
  } finally { await view.close() }
})
