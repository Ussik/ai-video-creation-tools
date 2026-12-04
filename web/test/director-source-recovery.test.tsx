import assert from 'node:assert/strict'
import { register } from 'node:module'
import { after, test, type TestContext } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { MantineProvider } from '@mantine/core'
import type { Model, Provider, ProjectDetail } from '../src/shared/api/api'
import type { ScriptSourceAnalysis, ScriptSourceDocument } from '@video-studio/shared/script/script-source-document'
import { skillStageOptions } from '../src/shared/api/skills-api'

register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, nextLoad) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : nextLoad(url, context) }`)}`, import.meta.url)
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const key of ['window', 'document', 'navigator', 'Node', 'Document', 'HTMLElement', 'Element', 'ShadowRoot', 'Event', 'MouseEvent', 'FormData']) {
  Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as unknown as Record<string, unknown>)[key] })
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} } })
Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
dom.window.HTMLElement.prototype.scrollTo = () => {}
dom.window.HTMLElement.prototype.scrollIntoView = () => {}
const { createRoot } = await import('react-dom/client')
const { default: ScriptDirectorPanel } = await import('../src/features/script/ScriptDirectorPanel')
after(() => dom.window.close())

const model = { id: 'text-model', provider_id: 'provider', name: '文本模型', remote_id: 'mock', modality: 'text', protocol: 'chat_completions', enabled: true, settings: {} } as Model
const provider = { id: 'provider', name: '提供商', enabled: true, adapter: 'http' } as Provider
const detail = { id: 'recovery-project', name: '恢复父路径验收', brief: '', ratio: '9:16',
  script: { outline: '', characters: '', scenes: [], artifacts: [], generation_options: {} },
  shots: [], jobs: [], assets: [], asset_tasks: [] } as unknown as ProjectDetail
const analysis: ScriptSourceAnalysis = { id: 'analysis-1', source_version: 'source-v1', model_id: model.id, status: 'failed', completed_chunks: 1,
  total_chunks: 1, sections: [], updated_at: 'now', error: null,
  resume: { available: true, blocked: true, action: 'reconcile_request', message: '上次请求的最终结果待确认。' } }
const source: ScriptSourceDocument = { project_id: detail.id, filename: '夜巡剧本.txt', content: '用于父路径恢复验收的已保存剧本。', updated_at: 'source-1', analysis }
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === label)
const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) }) }

async function mount(t: TestContext, recovery: (path: string, init?: RequestInit) => Response | Promise<Response>, sourceValue: ScriptSourceDocument | (() => ScriptSourceDocument) = source) {
  dom.window.localStorage.clear(); dom.window.sessionStorage.clear()
  dom.window.localStorage.setItem(`script-director-model:${detail.id}`, model.id)
  const requests: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [], notices: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url), method = init?.method || 'GET'
    requests.push({ path, method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) })
    if (path.endsWith('/skills/defaults')) return Response.json({ policies: skillStageOptions.map(({ value: stage, label }) => ({ stage, label, primary_id: null, auxiliary_ids: [], source: 'global', warning: '', skills: [] })) })
    if (path.endsWith('/script/source')) return Response.json(typeof sourceValue === 'function' ? sourceValue() : sourceValue)
    if ((path.endsWith('/script/source/analysis') || path.endsWith('/script/source/analysis/retry')) && method === 'POST') return recovery(path, init)
    if (path.endsWith('/script/source/analysis') && method === 'GET') return Response.json((typeof sourceValue === 'function' ? sourceValue() : sourceValue).analysis)
    if (path.endsWith('/request-recovery') || path.endsWith('/request-recovery/reconcile') || path.endsWith('/request-recovery/prepare')) return recovery(path, init)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json(method === 'GET' ? { conversations: [] } : {})
    throw new Error(`Unexpected ${method} ${path}`)
  })
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  await act(() => root.render(<MantineProvider env="test"><ScriptDirectorPanel detail={detail} models={[model]} providers={[provider]}
    onRefresh={async () => {}} onClose={() => {}} onOpenModels={() => {}} onNotice={value => notices.push(value)} /></MantineProvider>))
  await settle()
  return { container, requests, notices, async destroy() { await act(() => root.unmount()); container.remove() } }
}

// Extraction progress is restored; quality loops and implicit recovery remain retired.
test('saved manuscript states show analysis progress without automatic dispatch or production gates', async t => {
  for (const status of ['failed', 'paused', 'queued', 'running', 'ready'] as const) await t.test(status, async t => {
    const archived = { ...source, analysis: { ...analysis, status, ...(status === 'ready' ? { resume: undefined } : {}) } }
    const view = await mount(t, () => { throw new Error('unexpected recovery request') }, archived)
    try {
      assert.equal(button('选择本次制作范围'), undefined)
      assert.ok(button('故事大纲'))
      if (status === 'queued' || status === 'running') {
        assert.ok(button('暂停分析'))
        assert.ok(view.container.querySelector('[aria-label="剧本分析状态"]'))
      } else if (status !== 'ready') {
        assert.match(view.container.textContent!, /请求结果未知/)
        assert.equal(button('继续原稿分析'), undefined)
        assert.ok(button('核对请求'))
      } else {
        assert.match(view.container.textContent!, /地图已就绪/)
      }
      assert.equal(button('确认可能重复计费并恢复'), undefined)
      assert.equal(view.requests.filter(r => /request-recovery|production/.test(r.path)).length, 0)
      assert.equal(view.requests.filter(r => r.method === 'POST').length, 0)
      assert.equal(document.querySelector('[role="dialog"]'), null)
      assert.deepEqual(view.notices, [])
    } finally { await view.destroy() }
  })
})


test('unknown requests use the same endpoint to reconcile without displaying a fresh run', async t => {
  const view = await mount(t, path => {
    assert.ok(path.endsWith('/analysis/retry'))
    return Response.json(analysis)
  })
  try {
    assert.equal(view.requests.filter(r => r.method === 'POST').length, 0)
    assert.equal(button('请求详情'), undefined)
    await act(() => button('核对请求')!.click()); await settle()
    assert.equal(document.querySelector('[role="dialog"]'), null)
    assert.equal(view.requests.filter(r => r.method === 'POST').length, 1)
    assert.ok(button('核对请求'))
  } finally { await view.destroy() }
})

test('a recoverable unknown request can resume after one explicit confirmation', async t => {
  const cas = 'a'.repeat(64)
  const legacy = { analysis_id: analysis.id, cas_token: cas, client_action_id: 'resume-action', workflow_id: 'workflow-1',
    max_model_requests: 1, saved_count: 1, pending_items: [], warning: '重新请求可能产生重复费用' }
  const view = await mount(t, (path, init) => {
    if (path.endsWith('/retry')) return Response.json({ ...analysis, retry_requires_confirmation: true })
    if (init?.method === 'POST') {
      assert.equal(path.endsWith('/request-recovery'), true)
      assert.deepEqual(JSON.parse(String(init.body)), { analysis_id: analysis.id, cas_token: cas, client_action_id: legacy.client_action_id,
        workflow_id: legacy.workflow_id, decision: 'abandon_and_resume', acknowledged_duplicate_risk: true })
      return Response.json({ action_id: 'resumed', analysis: { ...analysis, id: 'resumed', status: 'queued' } })
    }
    return Response.json({ analysis_id: analysis.id, source_updated_at: source.updated_at, model_id: model.id, cas_token: cas,
      local_active: false, budget: { can_resume: true }, blockers: [],
      recovery_workflow: { action_id: legacy.workflow_id, client_action_id: 'check-action', analysis_id: analysis.id,
        recovery: { outcome: 'risk_required', phase: 'awaiting_risk', message: legacy.warning, legacy_resume: legacy } } })
  })
  try {
    await act(() => button('核对请求')!.click()); await settle()
    assert.ok(document.querySelector('[role="dialog"]'))
    assert.equal(view.requests.filter(r => r.method === 'POST').length, 1)
    await act(() => button('确认可能重复计费并恢复')!.click()); await settle()
    assert.equal(view.requests.filter(r => r.method === 'POST').length, 2)
    assert.ok(button('暂停分析'))
  } finally { await view.destroy() }
})

test('safe user pause offers continuation while failure remains visibly distinct', async t => {
  for (const status of ['paused', 'failed'] as const) await t.test(status, async t => {
    const archived = { ...source, analysis: { ...analysis, analysis_mode: 'extract' as const, status, pause_reason: 'user' as const,
      ...(status === 'failed' ? { failure: { stage: 'format' as const, message: '完整回答格式尚未通过校验' } } : {}),
      resume: { available: true, action: 'continue' as const, message: '已保存结果会复用' } } }
    const view = await mount(t, () => assert.fail('no recovery request before user action'), archived)
    try {
      const card = view.container.querySelector('[aria-label="剧本分析状态"]')!
      assert.match(card.textContent!, status === 'paused' ? /已暂停/ : /分析失败/)
      assert.ok(button('继续这一页'))
      assert.equal(button('重试'), undefined)
      assert.equal(button('核对请求'), undefined)
      assert.equal(button('处理未完成请求'), undefined)
      assert.equal(view.requests.filter(r => r.method === 'POST').length, 0)
    } finally { await view.destroy() }
  })
})

test('partial extraction retries the current analysis without a confirmation', async t => {
  const archived: ScriptSourceDocument = { ...source, analysis: { ...analysis, analysis_mode: 'extract', phase: 'synthesis', completion: 'partial',
    resume: { available: true, action: 'revalidate', message: '已保存回答' },
    story_progress: { completed: 19, total: 21, can_retry: true, retryable_keys: ['threads:0'], pending: [
      { key: 'threads:0', label: '伏笔与回收', status: 'saved_response', execution: 'failed', failure_code: 'source_evidence_selection_invalid', message: '补读编号无效' },
      { key: 'overview', label: '全剧概览', status: 'pending' },
    ] },
  } }
  const view = await mount(t, () => Response.json({ ...archived.analysis, id: 'retry-1', status: 'queued' }), archived)
  try {
    assert.match(view.container.textContent!, /部分完成/)
    assert.match(view.container.textContent!, /补读编号无效/)
    assert.equal(button('重新校验保存回答'), undefined)
    await act(async () => button('重试')!.click())
    assert.equal(document.querySelector('[role="dialog"]'), null)
    const posts = view.requests.filter(r => r.method === 'POST')
    assert.equal(posts.length, 1)
    assert.equal(posts[0]?.path.endsWith('/analysis/retry'), true)
    assert.deepEqual(posts[0]?.body, { analysis_id: analysis.id, source_updated_at: source.updated_at })
  } finally { await view.destroy() }
})


test('safe paused extraction continues through the normal analysis API with source binding', async t => {
  const archived = { ...source, analysis: { ...analysis, analysis_mode: 'extract' as const, status: 'paused' as const,
    pause_reason: 'user' as const, resume: { available: true, action: 'continue' as const, message: '复用完成项' } } }
  const view = await mount(t, (path, init) => {
    assert.ok(path.endsWith('/script/source/analysis/retry'))
    assert.deepEqual(JSON.parse(String(init?.body)), { analysis_id: analysis.id, source_updated_at: source.updated_at })
    return Response.json({ ...archived.analysis, status: 'queued' })
  }, archived)
  try {
    await act(() => button('继续这一页')!.click()); await settle()
    assert.equal(view.requests.filter(r => r.method === 'POST').length, 1)
    assert.ok(button('暂停分析'))
    assert.equal(view.requests.filter(r => r.path.includes('request-recovery')).length, 0)
  } finally { await view.destroy() }
})


test('an unconfirmed request and an unknown saved answer stay on reconciliation', async t => {
  const unconfirmed = { ...source, analysis: { ...analysis, analysis_mode: 'extract' as const, status: 'failed' as const,
    completion: 'request_unconfirmed' as const, error: '上次请求结果仍待核对。已保存的结果可继续复用。',
    resume: { available: true, action: 'continue' as const, message: '已保存的结果可继续复用。' } } }
  const view = await mount(t, () => Response.json(unconfirmed.analysis), unconfirmed)
  try {
    assert.ok(button('核对请求'))
    assert.equal(button('继续这一页'), undefined)
  } finally { await view.destroy() }
  const unknown = { ...source, analysis: { ...analysis, analysis_mode: 'extract' as const, status: 'paused' as const,
    story_progress: { completed: 1, total: 2, protected_keys: [], pending: [{ key: 'overview', label: '全剧总览', status: 'unknown_response' as const }] },
    resume: { available: false, action: 'reconcile_request' as const, message: '上次请求结果仍待核对。已保存的结果可继续复用。' } } }
  const second = await mount(t, () => Response.json(unknown.analysis), unknown)
  try {
    assert.ok(button('核对请求'))
    assert.equal(button('继续这一页'), undefined)
    assert.equal(second.requests.filter(r => r.method === 'POST').length, 0)
  } finally { await second.destroy() }
})

test('local validation requiring a model offers one normal generation action without another replay', async t => {
  const archived = { ...source, analysis: { ...analysis, analysis_mode: 'extract' as const, status: 'paused' as const,
    pause_reason: 'local_validation' as const, local_validation: { checked_at: 'now', reused_tasks: 1, model_required: true, summary: '本地回答已复用，剩余需模型生成。' },
    story_progress: { completed: 10, total: 11, protected_keys: [], pending: [{ key: 'characters:1', label: '人物与身份', status: 'pending' as const }] },
    resume: { available: true, action: 'continue' as const, message: '继续只生成未派发内容。' } } }
  const view = await mount(t, (path, init) => {
    assert.ok(path.endsWith('/script/source/analysis/retry'))
    assert.deepEqual(JSON.parse(String(init?.body)), { analysis_id: analysis.id, source_updated_at: source.updated_at })
    return Response.json({ ...archived.analysis, status: 'queued' })
  }, archived)
  try {
    assert.equal(button('重新校验保存回答'), undefined)
    assert.match(view.container.querySelector('[aria-label="分析状态说明"]')!.textContent!, /会产生用量/)
    await act(() => { button('继续这一页')!.click(); button('继续这一页')!.click() }); await settle()
    assert.equal(view.requests.filter(r => r.method === 'POST').length, 1)
    assert.equal(view.requests.some(r => /revalidate|request-recovery/.test(r.path)), false)
    assert.ok(button('暂停分析'))
  } finally { await view.destroy() }
})
