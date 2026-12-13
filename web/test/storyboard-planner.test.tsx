import assert from 'node:assert/strict'
import { register } from 'node:module'
import { after, beforeEach, test, type TestContext } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { MantineProvider } from '@mantine/core'
import type { Model, ProjectDetail, ScriptCanvasResult } from '../src/shared/api/api'
import { modelSelectionStorageKey, rememberModelSelection } from '../src/features/models/model-selection-store'
register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, nextLoad) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : nextLoad(url, context) }`)}`, import.meta.url)
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const key of ['window', 'document', 'navigator', 'Node', 'Document', 'HTMLElement', 'HTMLAnchorElement', 'HTMLButtonElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'Element', 'ShadowRoot', 'Event', 'MouseEvent', 'CustomEvent']) Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as unknown as Record<string, unknown>)[key] })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })
Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
Object.defineProperty(dom.window.document, 'fonts', { value: new dom.window.EventTarget() })
Object.defineProperty(globalThis, 'ResizeObserver', { value: class { observe() {} unobserve() {} disconnect() {} } })
dom.window.HTMLElement.prototype.scrollTo = () => {}
dom.window.HTMLElement.prototype.scrollIntoView = () => {}
const { default: StoryboardPlanner } = await import('../src/features/storyboard/StoryboardPlanner')
const { createRoot } = await import('react-dom/client')
after(() => dom.window.close())
beforeEach(() => dom.window.localStorage.removeItem(modelSelectionStorageKey('text')))
const scene = { id: 'scene', episode_number: 1, heading: '车站', duration: 30 }
const detail = { id: 'planner', name: '分镜规划', brief: '站内救援', ratio: '9:16', script: { outline: '大纲', characters: '人物', scenes: [scene], artifacts: [] }, shots: [], jobs: [], assets: [] } as unknown as ProjectDetail
const models = [{ id: 'text', modality: 'text', enabled: true, name: '文本模型' }] as Model[]
const signature = 'a'.repeat(64)
const context = { signature, scenes: [{ ...scene, shot_count: 0, material_count: 0, planned: false }], documents: [{ id: 'outline', title: '故事大纲', characters: 100 }],
  skills: [{ id: 'storyboard-skill', name: '分镜技能', description: '镜头规则', revision: 'a'.repeat(40) }], project: { name: '分镜规划', style: '日漫风格' } }
const acceptedReview = { status: 'passed', review_id: 'current-review', repaired: false, issues: [], content_signature: 'b'.repeat(64) }
const draft = { signature, directing_review: acceptedReview, scenes: [{ scene_id: 'scene', scene_heading: '车站', scene_duration: 30, shots: [{ shot_id: null, title: '人物反应', prompt: '人物转身',
  image_prompt: '人物站在车站', video_prompt: '人物转身，镜头推近', duration: 30, start_state: '', end_state: '', cut_note: '' }] }],
  used_skills: [{ id: 'storyboard-skill', name: '分镜技能', revision: 'a'.repeat(40), files: ['SKILL.md'] }], source_documents: [{ id: 'outline', title: '故事大纲' }] }
function button(text: string) { const node = [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text || item.getAttribute('aria-label') === text); assert.ok(node, text); return node }
// Existing scenarios have no cached preview; cache-specific tests supply their own transport.
function mockPlanningFetch(t: TestContext, handler: typeof fetch, explicitReview = false) {
  return t.mock.method(globalThis, 'fetch', async (url, init) => String(url).endsWith('/canvas/recovery') ? Response.json({ signature, scene_ids: ['scene'] }) : String(url).endsWith('/storyboard/preview')
    ? Response.json({ preview: null }) : !explicitReview && String(url).endsWith('/storyboard/review') ? Response.json(acceptedReview) : handler(url, init))
}
async function mount(options: { refresh?: () => Promise<unknown>; openCanvas?: () => void; close?: () => void; project?: ProjectDetail; initialSceneIds?: string[]; models?: Model[]; intent?: 'plan' | 'canvas'; presentation?: 'page'; returnLabel?: string; notice?: (message: string) => void; saved?: (result: ScriptCanvasResult) => void | Promise<void> } = {}) {
  dom.window.sessionStorage.clear()
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  const render = async (opened = true) => act(async () => root.render(<MantineProvider env="test"><StoryboardPlanner opened={opened} onClose={options.close || (() => {})}
    intent={options.intent} presentation={options.presentation} returnLabel={options.returnLabel} onSaved={options.saved} detail={options.project || detail} models={options.models || models} initialSceneIds={options.initialSceneIds || ['scene']} onRefresh={options.refresh || (async () => {})} onOpenCanvas={options.openCanvas || (() => {})} onNotice={options.notice || (() => {})} /></MantineProvider>))
  await render()
  return { render, destroy: async () => { await act(() => root.unmount()); container.remove() } }
}
async function check(label: string) {
  const element = [...document.querySelectorAll<HTMLLabelElement>('label')].find(node => node.textContent === label)
  assert.ok(element, label); await act(async () => element.click())
}
async function choosePlanningMode(label: '复用已保存分镜' | '重新设计新方案' | '沿用当前方案更新') {
  const input = document.querySelector<HTMLInputElement>('input[aria-label="分镜规划方式"]')
  assert.ok(input)
  await act(() => input.click())
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent === label)
  assert.ok(option, label)
  await act(() => option.click())
}
async function chooseDurationMode(label: '保留原时长' | '按剧情重新估时' | '指定总时长') {
  const input = document.querySelector<HTMLInputElement>('input[aria-label="分镜时长方式"]')
  assert.ok(input)
  await act(async () => input.click())
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent === label)
  assert.ok(option, label)
  await act(async () => option.click())
}
async function chooseSkill(stage: 'storyboard' | 'visual_assets', value: string) {
  const trigger = stage === 'storyboard' ? '分镜规划技能选择' : '视觉设定技能选择'
  await act(() => button(trigger).click())
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${stage}主技能"]`)!
  assert.ok(input)
  await act(() => input.click())
  const option = document.querySelector<HTMLElement>(`[role="option"][value="${value}"]`)
  assert.ok(option, value)
  await act(() => option.click())
  await act(() => button(trigger).click())
}
async function fillTextarea(label: string, value: string) {
  const input = [...document.querySelectorAll<HTMLTextAreaElement>('textarea')].find(node => node.id === document.querySelector<HTMLLabelElement>(`label[for="${node.id}"]`)?.htmlFor && document.querySelector(`label[for="${node.id}"]`)?.textContent === label)!
  assert.ok(input, label)
  await act(() => { Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(input, value); input.dispatchEvent(new dom.window.Event('input', { bubbles: true })) })
}
function shotCountInput() {
  const label = [...document.querySelectorAll<HTMLLabelElement>('label')].find(node => node.textContent === '每场建议镜头数')
  assert.ok(label)
  const input = document.getElementById(label.htmlFor) as HTMLInputElement
  assert.ok(input); return input
}
async function fillShotCount(value: string) {
  await act(() => {
    const input = shotCountInput()
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
  })
}

test('an explicit start restores a matching completed preview and regeneration skips recovery', async t => {
  const requests: Array<{ path: string; body: any }> = [], notices: string[] = []
  const recovered = { ...draft, scenes: [{ ...draft.scenes[0], shots: [{ ...draft.scenes[0].shots[0], title: '已完成的镜头' }] }] }
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/preview')) return Response.json({ preview: recovered })
    if (path.endsWith('/plan')) return Response.json(draft)
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan', notice: message => notices.push(message) })
  try {
    assert.deepEqual(requests.map(request => request.path.split('/').at(-1)), ['context'])
    await fillTextarea('导演要求', '保留完整对白')
    assert.equal(requests.length, 1, 'changing settings does not dispatch planning or recovery')
    await act(async () => button('开始规划').click())
    assert.deepEqual(requests.map(request => request.path.split('/').at(-1)), ['context', 'preview'])
    assert.equal(requests[1].body.instructions, '保留完整对白')
    assert.equal(Object.hasOwn(requests[1].body, 'skill_ids'), false, 'automatic skills stay omitted on the preview request instead of becoming an empty list')
    assert.match(document.querySelector('.storyboard-planner-preview')!.textContent!, /已完成的镜头/)
    assert.equal(button('保存分镜方案').disabled, false)
    assert.deepEqual(notices, ['已恢复上次完成的分镜预览，可继续修改和保存'])
    await fillTextarea('首帧图片提示词', '恢复后继续修改')
    await act(() => button('重新规划').click())
    assert.equal(requests.length, 2, 'the existing discard guard protects edited recovered drafts')
    await act(async () => button('放弃草稿').click())
    assert.deepEqual(requests.map(request => request.path.split('/').at(-1)), ['context', 'preview', 'plan'])
    assert.deepEqual(requests[2].body, { ...requests[1].body, restart: true })
    assert.match(document.querySelector('.storyboard-planner-preview')!.textContent!, /人物反应/)
    assert.equal(requests.some(request => request.path.endsWith('/commit')), false)
  } finally { await view.destroy() }
})

test('a cache miss generates with the same explicit inputs and a cancelled recovery never starts a model', async t => {
  const requests: Array<{ path: string; body: any }> = []
  let resolvePreview!: (response: Response) => void, cacheCalls = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/preview')) return ++cacheCalls === 1 ? Response.json({ preview: null }) : new Promise<Response>(resolve => { resolvePreview = resolve })
    if (path.endsWith('/plan')) return Response.json(draft)
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount()
  try {
    await fillShotCount('4')
    await check('故事大纲 · 100 字')
    await act(async () => button('开始规划').click())
    assert.deepEqual(requests.map(request => request.path.split('/').at(-1)), ['context', 'preview', 'plan'])
    assert.deepEqual(requests[2].body, { ...requests[1].body, restart: false })
    assert.equal(requests[1].body.shots_per_scene, 4)
    assert.deepEqual(requests[1].body.document_ids, ['outline'])
    await act(() => button('规划设置').click())
    await fillShotCount('5')
    await act(async () => button('开始规划').click())
    assert.match(document.body.textContent!, /正在查找上次完成的预览/)
    await act(() => button('取消规划').click())
    await act(async () => resolvePreview(Response.json({ preview: draft })))
    assert.equal(document.querySelector('.storyboard-planner-preview'), null)
    assert.equal(requests.filter(request => request.path.endsWith('/plan')).length, 1)
    assert.equal(requests.some(request => request.path.endsWith('/commit')), false)
  } finally { await view.destroy() }
})

test('a recovered preview can be edited and saved without another generation request', async t => {
  const requests: Array<{ path: string; body: any }> = []
  let saved = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/review')) return Response.json(acceptedReview)
    if (path.endsWith('/preview')) return Response.json({ preview: draft })
    if (path.endsWith('/commit')) return Response.json({ scene_ids: ['scene'], shots: [], visual_profiles: [], shot_visual_bindings: [], created_profiles: 0, created_shots: 1 })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan', saved: () => { saved++ } })
  try {
    await act(async () => button('开始规划').click())
    await fillTextarea('镜头描述', '恢复后补充人物回头的动作')
    await act(async () => button('复查当前草稿').click())
    await act(async () => button('保存分镜方案').click())
    assert.deepEqual(requests.map(request => request.path.split('/').at(-1)), ['context', 'preview', 'review', 'commit'])
    assert.equal(requests[3].body.save_only, true)
    assert.equal(requests[3].body.signature, signature)
    assert.equal(requests[3].body.scenes[0].shots[0].prompt, '恢复后补充人物回头的动作')
    assert.equal(typeof requests[3].body.request_id, 'string')
    assert.equal(saved, 1)
  } finally { await view.destroy() }
})

test('planning failures retain expandable raw output and diagnostics in a downloadable report', async t => {
  const raw = '说明文字\n```json\n{"scenes": [{"broken": "<script>window.bad=true</script>"}]}\n```'
  const diagnostics = '$.scenes[0].shots：缺少必填字段。'
  let attempts = 0
  mockPlanningFetch(t, async url => {
    if (String(url).endsWith('/context')) return Response.json(context)
    if (String(url).endsWith('/plan')) return Response.json(++attempts === 1
      ? { detail: '模型结果不符合 controlled_storyboard 契约（已修正一次）：缺少镜头', raw_output: raw, diagnostics }
      : { detail: '新的请求连接失败' }, { status: 422 })
    throw new Error(`Unexpected ${url}`)
  })
  const view = await mount()
  try {
    await act(async () => button('开始规划').click())
    const disclosure = button('查看错误详情')
    assert.equal(disclosure.getAttribute('aria-expanded'), 'false')
    await act(() => disclosure.click())
    const details = document.querySelector('.storyboard-planner-error-details')!
    assert.equal(details.querySelectorAll('pre')[0].textContent, diagnostics)
    assert.equal(details.querySelectorAll('pre')[1].textContent, raw)
    assert.equal(details.querySelector('script'), null, 'raw model text is displayed as text')
    const download = [...details.querySelectorAll<HTMLAnchorElement>('a')].find(node => node.textContent === '下载错误详情')!
    assert.equal(download.download, '分镜规划错误详情.txt')
    const report = decodeURIComponent(download.getAttribute('href')!.split(',')[1])
    assert.ok(report.includes(raw)); assert.ok(report.includes(diagnostics))
    assert.match(report, /分镜规划结果未通过校验/)
    assert.equal(document.querySelector('.storyboard-planner-preview'), null)
    assert.equal(button('继续规划').disabled, false)
    await act(async () => button('继续规划').click())
    assert.match(document.querySelector('[role="alert"]')!.textContent!, /新的请求连接失败/)
    assert.equal(document.querySelector('.storyboard-planner-error-details'), null, 'a later failure does not retain the previous raw output')
  } finally { await view.destroy() }
})

test('directing review and motion skill provenance are visible and manual edits invalidate that review', async t => {
  const reviewed = { ...draft,
    motion_skills: [{ id: 'motion-skill', name: '专业视频运镜', revision: 'b'.repeat(40), files: ['camera-audio-continuity.md'] }],
    directing_review: { status: 'passed', review_id: 'current-review', repaired: true, issues: [] },
  }
  let reviewBody: any
  mockPlanningFetch(t, async (url, init) => {
    if (String(url).endsWith('/context')) return Response.json(context)
    if (String(url).endsWith('/plan')) return Response.json(reviewed)
    if (String(url).endsWith('/review')) { reviewBody = JSON.parse(String(init?.body)); return Response.json({ status: 'passed', review_id: 'current-review', repaired: false, issues: [], content_signature: 'b'.repeat(64) }) }
    throw new Error(`Unexpected ${url}`)
  }, true)
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    assert.match(document.body.textContent!, /分镜生成已完成，导演复核通过，已自动修订并复查/)
    const provenance = document.querySelector<HTMLElement>('.storyboard-planner-used-sources')
    assert.ok(provenance)
    assert.match(provenance.textContent!, /专业视频运镜/)
    await fillTextarea('镜头描述', '人物先看向门口，再转身')
    assert.match(document.body.textContent!, /分镜已修改，当前版本尚未复核运镜与接镜/)
    assert.doesNotMatch(document.body.textContent!, /分镜生成已完成，导演复核通过/)
    await act(async () => button('复查当前草稿').click())
    assert.equal(reviewBody.scenes[0].shots[0].prompt, '人物先看向门口，再转身')
    assert.equal(Object.hasOwn(reviewBody.scenes[0], 'scene_heading'), false)
    assert.match(document.body.textContent!, /分镜生成已完成，导演复核通过/)
    const prompt = [...document.querySelectorAll<HTMLTextAreaElement>('textarea')].find(node => node.value === '人物先看向门口，再转身')
    assert.ok(prompt, 'review does not rewrite manual text')
  } finally { await view.destroy() }
})

test('shared text choices freeze pending planning and retain an outdated preview until replanning', async t => {
  let finishPlan!: (response: Response) => void
  const paths: string[] = []
  mockPlanningFetch(t, async url => {
    const path = String(url); paths.push(path)
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/plan')) return new Promise<Response>(resolve => { finishPlan = resolve })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan', models: [...models, { ...models[0], id: 'other-text', name: '另一文本模型' }] })
  try {
    const selected = () => document.querySelector<HTMLInputElement>('[aria-label="分镜规划文本模型"]')!
    await act(async () => button('开始规划').click())
    await act(() => rememberModelSelection('text', 'other-text'))
    assert.equal(selected().value, '文本模型', 'the running request keeps its original model')
    await act(async () => finishPlan(Response.json(draft)))
    assert.ok(document.querySelector('.storyboard-planner-preview'), 'external choices preserve the generated draft')
    assert.equal(button('保存分镜方案').disabled, true)
    assert.match(document.body.textContent!, /文本模型已切换.*预览仍保留/)
    await act(() => rememberModelSelection('text', 'text'))
    assert.equal(button('保存分镜方案').disabled, false, 'restoring the generating model makes this preview current again')
    assert.equal(paths.some(path => path.endsWith('/commit')), false)
  } finally { await view.destroy() }
})

test('blank count enables automatic planning, numeric suggestions are sent, and clearing restores automatic mode', async t => {
  const plans: Array<Record<string, unknown>> = []
  mockPlanningFetch(t, async (url, init) => {
    if (String(url).endsWith('/context')) return Response.json(context)
    if (String(url).endsWith('/plan')) { plans.push(JSON.parse(String(init?.body))); return Response.json(draft) }
    throw new Error(`Unexpected ${url}`)
  })
  const view = await mount()
  try {
    assert.equal(shotCountInput().value, '')
    assert.equal(shotCountInput().placeholder, '自动分析')
    assert.equal(button('开始规划').disabled, false)
    await act(async () => button('开始规划').click())
    assert.equal(Object.hasOwn(plans[0], 'shots_per_scene'), false, 'blank must omit the count, not send zero or a fallback')

    await act(() => button('规划设置').click())
    await fillShotCount('4')
    assert.equal(button('开始规划').disabled, false)
    await act(async () => button('开始规划').click())
    assert.equal(plans[1].shots_per_scene, 4)

    await act(() => button('规划设置').click())
    await fillShotCount('')
    assert.equal(button('开始规划').disabled, false)
    await act(async () => button('开始规划').click())
    assert.equal(Object.hasOwn(plans[2], 'shots_per_scene'), false)

    await act(() => button('规划设置').click())
    await fillShotCount('1')
    assert.equal(button('开始规划').disabled, true, 'an explicit count must retain the existing valid range')
    assert.equal(plans.length, 3)
    await view.render(false); await view.render(true)
    assert.equal(shotCountInput().value, '', 'opening again defaults to automatic count')
    assert.equal(button('开始规划').disabled, false)
  } finally { await view.destroy() }
})

test('duration choices preserve the source by default and fixed totals start from a valid source duration', async t => {
  const plans: any[] = []
  mockPlanningFetch(t, async (url, init) => {
    if (String(url).endsWith('/context')) return Response.json(context)
    if (String(url).endsWith('/plan')) { plans.push(JSON.parse(String(init?.body))); return Response.json(draft) }
    throw new Error(`Unexpected ${url}`)
  })
  const view = await mount()
  try {
    const choice = () => document.querySelector<HTMLInputElement>('input[aria-label="分镜时长方式"]')!
    assert.equal(choice().value, '保留原时长')
    await act(async () => button('开始规划').click())
    assert.equal(plans[0].duration_mode, undefined)
    assert.equal(plans[0].target_duration, undefined)
    await act(() => button('规划设置').click())
    await chooseDurationMode('指定总时长')
    assert.equal(document.querySelector('.storyboard-planner-preview'), null, 'changing duration invalidates the old preview')
    const label = [...document.querySelectorAll<HTMLLabelElement>('label')].find(node => node.textContent === '本次目标时长')!
    const input = document.getElementById(label.htmlFor) as HTMLInputElement
    assert.equal(input.value, '30 秒')
    assert.equal(button('开始规划').disabled, false)
    await act(async () => button('开始规划').click())
    assert.equal(plans[1].target_duration, 30)
    assert.equal(plans[1].duration_mode, undefined)
    await act(() => button('规划设置').click())
    await chooseDurationMode('按剧情重新估时')
    assert.equal(choice().value, '按剧情重新估时')
    await act(async () => document.querySelector<HTMLInputElement>('input[aria-label="选择场次：车站"]')!.click())
    await act(async () => document.querySelector<HTMLInputElement>('input[aria-label="选择场次：车站"]')!.click())
    assert.equal(choice().value, '保留原时长', 'changing scope does not carry over a duration override')
    await chooseDurationMode('按剧情重新估时')
    await view.render(false); await view.render(true)
    assert.equal(choice().value, '保留原时长', 'reopening does not carry over a duration override')
  } finally { await view.destroy() }
})

test('re-estimated scene durations over thirty seconds retain their mode through edits, review and save', async t => {
  const requests: Array<{ path: string; body: any }> = []
  const reestimated = { ...draft, duration_mode: 'reestimate', directing_review: { status: 'passed', review_id: 'current-review', repaired: false, issues: [] },
    scenes: [{ ...draft.scenes[0], scene_duration: 60, shots: [draft.scenes[0].shots[0], { ...draft.scenes[0].shots[0], title: '人物回应' }] }] }
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json({ ...context, scenes: [{ ...context.scenes[0], duration: 2 }] })
    if (path.endsWith('/plan')) return Response.json(reestimated)
    if (path.endsWith('/review')) return Response.json({ status: 'passed', review_id: 'current-review', repaired: false, issues: [], content_signature: 'b'.repeat(64) })
    if (path.endsWith('/commit')) return Response.json({ scene_ids: ['scene'], shots: [], visual_profiles: [], shot_visual_bindings: [], created_profiles: 0, created_shots: 2 })
    throw new Error(`Unexpected ${path}`)
  }, true)
  const view = await mount({ intent: 'plan' })
  try {
    await chooseDurationMode('按剧情重新估时')
    await act(async () => button('开始规划').click())
    const plan = requests.find(request => request.path.endsWith('/plan'))!.body
    assert.equal(plan.duration_mode, 'reestimate')
    assert.equal(plan.target_duration, undefined)
    assert.equal(button('保存分镜方案').disabled, false, 'a scene may span multiple thirty-second shots')
    await fillTextarea('镜头描述', '人物听完对白后转身')
    await act(async () => button('复查当前草稿').click())
    const reviewed = requests.find(request => request.path.endsWith('/review'))!.body
    assert.equal(reviewed.duration_mode, 'reestimate')
    assert.equal(reviewed.scenes[0].scene_duration, 60)
    await act(async () => button('保存分镜方案').click())
    const saved = requests.find(request => request.path.endsWith('/commit'))!.body
    assert.equal(saved.duration_mode, 'reestimate')
    assert.equal(saved.scenes[0].scene_duration, 60)
    assert.equal(saved.scenes[0].shots[0].prompt, '人物听完对白后转身')
  } finally { await view.destroy() }
})

test('planning rejects a response that does not honor the requested duration mode', async t => {
  mockPlanningFetch(t, async url => {
    if (String(url).endsWith('/context')) return Response.json(context)
    if (String(url).endsWith('/plan')) return Response.json(draft)
    throw new Error(`Unexpected ${url}`)
  })
  const view = await mount({ intent: 'plan' })
  try {
    await chooseDurationMode('按剧情重新估时')
    await act(async () => button('开始规划').click())
    assert.match(document.body.textContent!, /返回的时长方式不匹配/)
    assert.equal(document.querySelector('.storyboard-planner-preview'), null)
    assert.equal(button('继续规划').disabled, false)
  } finally { await view.destroy() }
})

test('invalid planning preserves scene diagnostics and remains retryable without saving or opening the canvas', async t => {
  const diagnostics = '分镜方案与所选场次不一致：本次选择 1 场，返回 2 场。\n缺少场次：车站（scene_id=scene）；重复 scene_id：other；未选中的 scene_id：other。'
  const sourceError = `模型结果不符合 controlled_storyboard 契约（已修正一次）：${diagnostics}`
  const unknownError = '上游模型连接暂时中断（request_id=req-2）'
  const requests: string[] = []; let attempts = 0, opened = 0
  mockPlanningFetch(t, async url => {
    const path = String(url); requests.push(path)
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/plan')) {
      attempts++
      if (attempts === 1) return Response.json({ detail: sourceError }, { status: 422 })
      if (attempts === 2) return Response.json({ detail: unknownError }, { status: 503 })
      return Response.json(draft)
    }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ openCanvas: () => opened++ })
  const assertNoWrites = () => {
    assert.equal(requests.some(path => /\/(commit|canvas)$/.test(path)), false)
    assert.equal(opened, 0)
    assert.equal(dom.window.sessionStorage.getItem('script-canvas-open:planner'), null)
  }
  try {
    await act(async () => button('开始规划').click())
    assert.equal(document.querySelector('[role="alert"] span')!.textContent, `分镜规划结果未通过校验（自动修正后仍未通过）：${diagnostics}`)
    assert.equal(document.body.textContent!.includes('controlled_storyboard'), false)
    assert.equal(button('继续规划').disabled, false)
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '加入画布'), false)
    assert.equal(document.querySelector('.storyboard-planner-preview'), null)
    assertNoWrites()

    await act(async () => button('继续规划').click())
    assert.equal(document.querySelector('[role="alert"] span')!.textContent, unknownError)
    assert.equal(button('继续规划').disabled, false)
    assertNoWrites()

    await act(async () => button('继续规划').click())
    assert.equal(document.querySelector('[role="alert"]'), null)
    assert.ok(document.querySelector('.storyboard-planner-preview'))
    assert.equal(button('加入画布').disabled, false)
    assert.deepEqual(requests.map(path => path.split('/').at(-1)), ['context', 'plan', 'plan', 'plan'])
    assertNoWrites()
  } finally { await view.destroy() }
})

test('metadata does not generate; selected skill/docs are explicit and edited draft only saves on confirmation', async t => {
  const requests: Array<{ path: string; body: any }> = []; let opened = 0, closed = 0
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: [], needs_analysis: [] })
    if (path.endsWith('/context')) return Response.json({ ...context, default_skill_ids: ['storyboard-skill'] })
    if (path.endsWith('/plan')) return Response.json(draft)
    if (path.endsWith('/canvas')) return Response.json({ scene_ids: ['scene'], shots: [{ id: 'shot' }], visual_profiles: [], shot_visual_bindings: [], created_shots: 0, created_profiles: 0 })
    if (path.endsWith('/commit')) return Response.json({ scene_ids: ['scene'], shots: [{ id: 'shot' }], visual_profiles: [], shot_visual_bindings: [], created_shots: 1, created_profiles: 0 } as ScriptCanvasResult)
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ openCanvas: () => opened++, close: () => closed++ })
  try {
    assert.equal(requests.length, 1); assert.ok(requests[0].path.endsWith('/context'))
    assert.ok([...document.querySelectorAll<HTMLInputElement>('.storyboard-planner-source-list input[type=checkbox]')].every(node => !node.checked))
    await check('故事大纲 · 100 字'); assert.match(document.querySelector('.storyboard-planner-skill-card')!.textContent!, /按功能分配/)
    await chooseSkill('storyboard', 'storyboard-skill')
    await act(async () => button('开始规划').click())
    assert.deepEqual(requests[1].body.skill_ids, ['storyboard-skill']); assert.deepEqual(requests[1].body.document_ids, ['outline'])
    assert.equal(requests.length, 2); assert.equal(opened, 0)
    assert.match(document.querySelector('.storyboard-planner-used-sources .workspace-disclosure-control')!.textContent!, /已使用：分镜技能辅助技能 0 个·参考资料 1 份/)
    await fillTextarea('首帧图片提示词', '修改后的首帧')
    await act(async () => button('复查当前草稿').click())
    await act(async () => button('加入画布').click())
    assert.equal(requests[2].body.scenes[0].shots[0].image_prompt, '修改后的首帧')
    assert.ok(requests[3].path.endsWith('/script/canvas/check')); assert.deepEqual(requests[3].body.scene_ids, ['scene'])
    assert.deepEqual(requests[4].body, { scene_ids: ['scene'], mode: 'existing' })
    assert.equal(opened, 1); assert.equal(closed, 1)
    assert.ok(dom.window.sessionStorage.getItem('script-canvas-open:planner'))
  } finally { await view.destroy() }
})

test('empty skill selection uses base rules and changing configuration invalidates a generated draft', async t => {
  let planBody: any
  mockPlanningFetch(t, async (url, init) => {
    if (String(url).endsWith('/check')) return Response.json({ signature, scene_ids: [], needs_analysis: [] })
    if (String(url).endsWith('/context')) return Response.json(context)
    if (String(url).endsWith('/plan')) { planBody = JSON.parse(String(init?.body)); return Response.json({ ...draft, used_skills: [] }) }
    throw new Error(`Unexpected ${url}`)
  })
  const view = await mount()
  try {
    await chooseSkill('storyboard', '__base__')
    await act(async () => button('开始规划').click())
    assert.deepEqual(planBody.skill_ids, []); assert.deepEqual(planBody.document_ids, [])
    assert.equal(planBody.target_duration, undefined)
    assert.ok(button('加入画布'))
    await act(() => button('规划设置').click())
    await chooseDurationMode('指定总时长')
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '保存分镜'), false)
  } finally { await view.destroy() }
})

test('storyboard fixed defaults omit ids and manual base rules override the binding', async t => {
  const plans: Array<Record<string, unknown>> = []
  const skills = [
    { id: 'storyboard-skill', name: 'short-drama-storyboard', description: '通用分镜', revision: 'a'.repeat(40) },
    { id: 'segmented-skill', name: 'novel-storyboard', description: '多镜分段规划', revision: 'a'.repeat(40) },
  ]
  mockPlanningFetch(t, async (url, init) => {
    if (String(url).endsWith('/context')) return Response.json({ ...context, skills, default_skill_ids: ['storyboard-skill'],
      skill_policy: { stage: 'storyboard', label: '分镜规划', primary_id: 'storyboard-skill', auxiliary_ids: [], source: 'global', warning: '', skills } })
    if (String(url).endsWith('/plan')) { plans.push(JSON.parse(String(init?.body))); return Response.json({ ...draft,
      used_skills: [{ id: 'segmented-skill', name: 'novel-storyboard', revision: 'a'.repeat(40), files: ['SKILL.md'] }],
      skill_assignment: { source: 'automatic', ids: ['segmented-skill'], reason: '多镜分段任务适合按段组织镜头。' } }) }
    throw new Error(`Unexpected ${url}`)
  })
  const view = await mount()
  try {
    await fillTextarea('导演要求', '按 H3 做多镜分段，明确段内切镜和关键帧')
    assert.match(document.querySelector('[aria-label="本次分镜技能"]')!.textContent!, /按功能分配/)
    assert.equal(plans.length, 0, 'typing instructions does not make a model request')
    await act(() => button('开始规划').click())
    assert.equal(Object.hasOwn(plans[0], 'skill_ids'), false)
    assert.match(document.querySelector('.storyboard-planner-used-sources')!.textContent!, /novel-storyboard/)
    await act(() => document.querySelector<HTMLElement>('.storyboard-planner-used-sources .workspace-disclosure-control')!.click())
    assert.match(document.querySelector('.storyboard-planner-used-details')!.textContent!, /选择理由：多镜分段任务适合按段组织镜头/)
    await act(() => button('规划设置').click())
    await act(() => button('分镜规划技能选择').click())
    const input = document.querySelector<HTMLInputElement>('input[aria-label="storyboard主技能"]')!
    assert.ok(input)
    await act(() => input.click())
    const base = document.querySelector<HTMLElement>('[role="option"][value="__base__"]')
    assert.ok(base)
    await act(() => base.click())
    await act(() => button('分镜规划技能选择').click())
    await fillTextarea('导演要求', '按 H3 做多镜分段，调整每段的台词落点')
    await act(() => button('开始规划').click())
    assert.deepEqual(plans[1]?.skill_ids, [])
  } finally { await view.destroy() }
})

test('refresh failure retries the same saved result without a second commit', async t => {
  let commits = 0, refreshes = 0
  mockPlanningFetch(t, async url => {
    if (String(url).endsWith('/check')) return Response.json({ signature, scene_ids: [], needs_analysis: [] })
    if (String(url).endsWith('/context')) return Response.json(context)
    if (String(url).endsWith('/plan')) return Response.json(draft)
    if (String(url).endsWith('/canvas')) return Response.json({ scene_ids: ['scene'], shots: [], visual_profiles: [], shot_visual_bindings: [], created_profiles: 0, created_shots: 0 })
    if (String(url).endsWith('/commit')) { commits++; return Response.json({ scene_ids: ['scene'], shots: [], visual_profiles: [], shot_visual_bindings: [], created_profiles: 0, created_shots: 0 }) }
    throw new Error(`Unexpected ${url}`)
  })
  const view = await mount({ refresh: async () => { if (++refreshes === 1) throw new Error('刷新失败') } })
  try {
    await act(async () => button('开始规划').click())
    await act(async () => button('加入画布').click())
    assert.match(document.body.textContent!, /分镜已保存，后续操作失败/)
    await act(async () => button('继续加入画布').click())
    assert.equal(commits, 1); assert.equal(refreshes, 2)
  } finally { await view.destroy() }
})

const savedShot = { ...draft.scenes[0].shots[0], shot_id: 'saved-shot', scene_id: 'saved-scene', title: '已保存的镜头' }
const savedScene = { ...scene, id: 'saved-scene', heading: '已有场次' }
const emptyCanvas = { scene_ids: ['scene'], shots: [], visual_profiles: [], shot_visual_bindings: [], created_profiles: 0, created_shots: 0 }

test('updated screenplay scenes must be replanned from the current episode document before old shots can return to the canvas', async t => {
  const requests: Array<{ path: string; body: any }> = []
  const updatedScene = { ...savedScene, planned: false, needs_replan: true, replan_reason: 'episode_script_changed', shot_count: 1, material_count: 1 }
  const updatedDocument = { id: 'episode-current', title: '第一集（已修改）', artifact_type: 'episode_script', episode_number: 1, characters: 560 }
  const freshDraft = { ...draft, scenes: [{ ...draft.scenes[0], scene_id: savedScene.id,
    shots: [{ ...savedShot, prompt: '按修改后的正文重新规划', image_prompt: '修改后的新首帧' }] }] }
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json({ ...context, scenes: [updatedScene], documents: [updatedDocument],
      default_document_ids: [updatedDocument.id], existing_shots: [savedShot] })
    if (path.endsWith('/plan')) return Response.json(freshDraft)
    if (path.endsWith('/commit')) return Response.json({ ...emptyCanvas, updated_shot_ids: [savedShot.shot_id] })
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: [savedScene.id], needs_analysis: [] })
    if (path.endsWith('/canvas')) return Response.json({ ...emptyCanvas, scene_ids: [savedScene.id],
      shots: [{ ...freshDraft.scenes[0].shots[0], id: savedShot.shot_id }] })
    throw new Error(`Unexpected ${path}`)
  })
  const project = { ...detail, script: { ...detail.script, scenes: [savedScene] } } as ProjectDetail
  const view = await mount({ project, initialSceneIds: [savedScene.id] })
  try {
    assert.match(document.querySelector('.storyboard-planner-sidebar')!.textContent!, /正文已更新，需重新规划/)
    assert.match(document.body.textContent!, /旧分镜和素材仍会保留，请先按最新资料重新规划后再加入画布/)
    assert.equal(document.querySelector<HTMLButtonElement>('button[aria-label="分镜预览"]')!.disabled, true)
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '加入画布'), false)
    assert.equal(document.querySelector('.storyboard-planner-preview'), null, 'historical shots cannot be presented as a ready plan')
    assert.equal(document.querySelector<HTMLInputElement>('.storyboard-planner-source-list input')!.checked, true, 'the current edited episode is selected automatically')
    assert.deepEqual(requests.map(request => request.path.split('/').at(-1)), ['context'])
    await choosePlanningMode('沿用当前方案更新')
    await act(async () => button('开始规划').click())
    const plan = requests.find(request => request.path.endsWith('/plan'))!
    assert.deepEqual(plan.body.scene_ids, [savedScene.id])
    assert.deepEqual(plan.body.document_ids, [updatedDocument.id])
    assert.equal(document.querySelector<HTMLTextAreaElement>('.storyboard-planner-preview textarea')!.value, '按修改后的正文重新规划')
    assert.equal(requests.some(request => /\/(commit|canvas)$/.test(request.path)), false, 'planning still requires explicit save confirmation')
    await act(async () => button('加入画布').click())
    const handoff = JSON.parse(dom.window.sessionStorage.getItem('script-canvas-open:planner')!)
    assert.equal(handoff.result.shots[0].prompt, '按修改后的正文重新规划')
    assert.equal(requests.filter(request => request.path.endsWith('/plan')).length, 1)
  } finally { await view.destroy() }
})

test('a stale scene cannot bypass replanning even if a saved-plan flag remains true and no model is configured', async t => {
  const requests: string[] = []
  mockPlanningFetch(t, async url => {
    const path = String(url); requests.push(path)
    assert.ok(path.endsWith('/context'))
    return Response.json({ ...context, scenes: [{ ...savedScene, planned: true, needs_replan: true,
      replan_reason: '历史分镜缺少来源版本记录，请重新规划后使用', shot_count: 1, material_count: 1 }], existing_shots: [savedShot] })
  })
  const project = { ...detail, script: { ...detail.script, scenes: [savedScene] } } as ProjectDetail
  const view = await mount({ project, initialSceneIds: [savedScene.id], models: [] })
  try {
    assert.match(document.querySelector('.storyboard-planner-sidebar')!.textContent!, /资料已更新，需重新规划/)
    assert.equal(button('已规划').disabled, true)
    assert.equal(button('开始规划').disabled, true)
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '加入画布'), false)
    assert.equal(requests.length, 1, 'no saved-plan import or model work runs implicitly')
  } finally { await view.destroy() }
})

test('default episode documents follow the selected scenes while manual reference choices are retained', async t => {
  const secondScene = { ...scene, id: 'second-scene', heading: '车厢', episode_number: 2 }
  const episodeDocuments = [
    { id: 'episode-one', title: '第一集（已修改）', artifact_type: 'episode_script', episode_number: 1, characters: 560 },
    { id: 'episode-two', title: '第二集', artifact_type: 'episode_script', episode_number: 2, characters: 420 },
  ]
  const requests: Array<{ path: string; body: any }> = []
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json({ ...context,
      scenes: [...context.scenes, { ...secondScene, planned: false, shot_count: 0, material_count: 0 }],
      documents: [...context.documents, ...episodeDocuments], default_document_ids: episodeDocuments.map(document => document.id) })
    if (path.endsWith('/plan')) return Response.json(draft)
    throw new Error(`Unexpected ${path}`)
  })
  const project = { ...detail, script: { ...detail.script, scenes: [scene, secondScene] } } as ProjectDetail
  const view = await mount({ project, initialSceneIds: [scene.id, secondScene.id] })
  const checked = (name: string) => {
    const label = [...document.querySelectorAll<HTMLLabelElement>('label')].find(node => node.textContent === name)
    assert.ok(label, name)
    return (document.getElementById(label.htmlFor) as HTMLInputElement).checked
  }
  try {
    assert.equal(checked('第一集（已修改） · 560 字'), true)
    assert.equal(checked('第二集 · 420 字'), true)
    assert.equal(checked('故事大纲 · 100 字'), false)
    await check('故事大纲 · 100 字')
    await act(() => document.querySelector<HTMLInputElement>('input[aria-label="选择场次：车厢"]')!.click())
    assert.equal(checked('第一集（已修改） · 560 字'), true)
    assert.equal(checked('第二集 · 420 字'), false, 'another episode is not retained as an automatic reference after deselection')
    assert.equal(checked('故事大纲 · 100 字'), true, 'manual supplementary references survive scene changes')
    await act(async () => button('开始规划').click())
    assert.deepEqual(requests.find(request => request.path.endsWith('/plan'))!.body.document_ids, ['outline', 'episode-one'])
    await act(() => button('规划设置').click())
    await check('第一集（已修改） · 560 字')
    await act(() => document.querySelector<HTMLInputElement>('input[aria-label="选择场次：车厢"]')!.click())
    assert.equal(checked('第一集（已修改） · 560 字'), false, 'manual checkbox choices remain available')
    assert.equal(checked('第二集 · 420 字'), true)
    assert.equal(checked('故事大纲 · 100 字'), true)
  } finally { await view.destroy() }
})

test('deleted storyboard nodes take priority and full batches can switch to saved plans for model-free re-add', async t => {
  const sourceScenes = Array.from({ length: 24 }, (_, index) => ({ ...scene, id: `scene-${index}`, heading: `场次 ${index + 1}` }))
  const savedShots = sourceScenes.slice(0, 12).map((source, index) => ({ ...savedShot, shot_id: `shot-${index}`, scene_id: source.id }))
  const requests: Array<{ path: string; body: any }> = []
  let opened = 0
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json({ ...context, existing_shots: savedShots,
      scenes: sourceScenes.map((source, index) => ({ ...source, planned: index < 12, shot_count: index < 12 ? 1 : 0,
        material_count: 0, canvas_shot_count: index > 0 && index < 11 ? 1 : 0 })) })
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: body.scene_ids, needs_analysis: [] })
    if (path.endsWith('/canvas')) return Response.json({ ...emptyCanvas, scene_ids: body.scene_ids,
      shots: savedShots.filter(shot => body.scene_ids.includes(shot.scene_id)).map(shot => ({ ...shot, id: shot.shot_id, source_scene_id: shot.scene_id })) })
    throw new Error(`Unexpected ${path}`)
  })
  const project = { ...detail, script: { ...detail.script, scenes: sourceScenes } } as ProjectDetail
  const view = await mount({ project, initialSceneIds: sourceScenes.map(source => source.id), models: [], openCanvas: () => opened++ })
  const checkbox = (index: number) => document.querySelector<HTMLInputElement>(`input[aria-label="选择场次：场次 ${index + 1}"]`)!
  try {
    assert.match(document.querySelector('.storyboard-planner-sidebar')!.textContent!, /已选 2 \/ 24/)
    assert.equal(checkbox(0).checked, true); assert.equal(checkbox(11).checked, true)
    assert.equal(checkbox(12).checked, false, 'missing saved nodes take priority over unplanned scenes')
    assert.match(checkbox(0).closest('.storyboard-planner-scene-item')!.textContent!, /待加入/)
    assert.match(checkbox(1).closest('.storyboard-planner-scene-item')!.textContent!, /已加入/)
    assert.equal(button('加入画布').disabled, false)

    await act(() => button('待规划').click())
    assert.match(document.querySelector('.storyboard-planner-sidebar')!.textContent!, /已选 10 \/ 24/)
    assert.equal(checkbox(0).disabled, true)
    assert.equal(button('已规划').disabled, false, 'a full batch must still be able to switch back to saved plans')
    await act(() => button('已规划').click())
    assert.equal(checkbox(0).checked, true); assert.equal(checkbox(11).checked, true)
    assert.equal(checkbox(12).checked, false)
    assert.equal(button('加入画布').disabled, false)

    await act(() => button('清空选择').click())
    assert.equal(checkbox(11).disabled, false)
    await act(() => checkbox(11).click())
    assert.equal(document.querySelector('button[aria-label="分镜预览"]')!.getAttribute('aria-current'), 'step')
    await act(async () => button('加入画布').click())
    assert.equal(opened, 1)
    assert.deepEqual(requests.map(request => request.path.split('/').at(-1)), ['context', 'check', 'canvas'])
    assert.deepEqual(requests[2].body, { scene_ids: ['scene-11'], mode: 'existing' })
    const handoff = JSON.parse(dom.window.sessionStorage.getItem('script-canvas-open:planner')!)
    assert.deepEqual(handoff.result.shots.map((shot: { id: string }) => shot.id), ['shot-11'])
  } finally { await view.destroy() }
})

test('saved professional plans can be previewed and reused without a model or a commit', async t => {
  const requests: Array<{ path: string; body: any }> = []
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: [], needs_analysis: [] })
    if (path.endsWith('/context')) return Response.json({ ...context, scenes: [{ ...savedScene, shot_count: 1, material_count: 1, planned: true, needs_replan: false }], existing_shots: [savedShot] })
    if (path.endsWith('/canvas')) return Response.json({ ...emptyCanvas, scene_ids: ['saved-scene'] })
    throw new Error(`Unexpected ${path}`)
  })
  let opened = 0
  const project = { ...detail, script: { ...detail.script, scenes: [savedScene] } } as ProjectDetail
  const view = await mount({ project, initialSceneIds: ['saved-scene'], models: [], openCanvas: () => opened++ })
  try {
    assert.equal(button('加入画布').disabled, false)
    const field = document.querySelector<HTMLTextAreaElement>('.storyboard-planner-preview textarea')!
    assert.ok(field.readOnly); assert.equal(field.value, savedShot.prompt)
    await act(() => button('规划设置').click())
    assert.equal(document.querySelectorAll('input[aria-label="分镜规划方式"]').length, 1)
    assert.equal(document.querySelector<HTMLInputElement>('input[aria-label="分镜规划方式"]')!.value, '复用已保存分镜')
    assert.equal([...document.querySelectorAll('label')].some(node => node.textContent === '重新规划已有分镜'), false)
    await choosePlanningMode('重新设计新方案')
    assert.equal(button('开始规划').disabled, true, 'redesign still requires a text model')
    await choosePlanningMode('复用已保存分镜')
    assert.equal(button('加入画布').disabled, false)
    assert.equal(requests.length, 1, 'switching the single mode control never calls a model')
    await act(async () => button('加入画布').click())
    assert.equal(opened, 1)
    assert.deepEqual(requests.map(request => request.path.split('/').at(-1)), ['context', 'check', 'canvas'])
    assert.deepEqual(requests[2].body, { scene_ids: ['saved-scene'], mode: 'existing' })
  } finally { await view.destroy() }
})

test('mixed scope only plans missing scenes and imports both new and saved plans after confirmation', async t => {
  const requests: Array<{ path: string; body: any }> = []
  const subsetSignature = 'b'.repeat(64)
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: [], needs_analysis: [] })
    if (path.endsWith('/context')) return Response.json(body.scene_ids.length === 1 ? { ...context, signature: subsetSignature } : {
      ...context, scenes: [...context.scenes, { ...savedScene, shot_count: 1, material_count: 0, planned: true }], existing_shots: [savedShot],
    })
    if (path.endsWith('/plan')) return Response.json({ ...draft, signature: subsetSignature })
    if (path.endsWith('/commit') || path.endsWith('/canvas')) return Response.json(emptyCanvas)
    throw new Error(`Unexpected ${path}`)
  })
  const project = { ...detail, script: { ...detail.script, scenes: [scene, savedScene] } } as ProjectDetail
  const view = await mount({ project, initialSceneIds: ['scene', 'saved-scene'] })
  try {
    assert.equal(document.querySelector<HTMLInputElement>('input[aria-label="选择场次：已有场次"]')!.checked, false)
    await act(() => document.querySelector<HTMLInputElement>('input[aria-label="选择场次：已有场次"]')!.click())
    await choosePlanningMode('复用已保存分镜')
    await act(async () => button('开始规划').click())
    const plannedRequest = requests.find(request => request.path.endsWith('/plan'))!
    assert.deepEqual(plannedRequest.body.scene_ids, ['scene']); assert.equal(plannedRequest.body.signature, subsetSignature)
    assert.equal(requests.some(request => /\/(commit|canvas)$/.test(request.path)), false)
    await act(async () => button('加入画布').click())
    assert.deepEqual(requests.find(request => request.path.endsWith('/commit'))!.body.scenes.map((item: any) => item.scene_id), ['scene'])
    assert.deepEqual(requests.find(request => request.path.endsWith('/canvas'))!.body, { scene_ids: ['scene', 'saved-scene'], mode: 'existing' })
  } finally { await view.destroy() }
})

test('replanning passes updated shot identities to the canvas even when refresh needs a retry', async t => {
  let commits = 0, imports = 0, refreshes = 0
  const savedPlan = { ...draft, scenes: [{ ...draft.scenes[0], scene_id: savedScene.id,
    shots: [{ ...savedShot, prompt: '重新规划的镜头描述', image_prompt: '重新规划的首帧', video_prompt: '重新规划的动作' }] }] }
  mockPlanningFetch(t, async url => {
    const path = String(url)
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: [], needs_analysis: [] })
    if (path.endsWith('/context')) return Response.json({ ...context, scenes: [{ ...savedScene, shot_count: 1, material_count: 1, planned: true }], existing_shots: [savedShot] })
    if (path.endsWith('/plan')) return Response.json(savedPlan)
    if (path.endsWith('/commit')) { commits++; return Response.json({ ...emptyCanvas, updated_shot_ids: [savedShot.shot_id], created_shots: 1 }) }
    if (path.endsWith('/canvas')) { imports++; return Response.json({ ...emptyCanvas, scene_ids: [savedScene.id], shots: [{ ...savedPlan.scenes[0].shots[0], id: savedShot.shot_id }], updated_shot_ids: [] }) }
    throw new Error(`Unexpected ${path}`)
  })
  const project = { ...detail, script: { ...detail.script, scenes: [savedScene] } } as ProjectDetail
  const view = await mount({ project, initialSceneIds: [savedScene.id], refresh: async () => { if (++refreshes === 1) throw new Error('刷新失败') } })
  try {
    await act(() => button('规划设置').click())
    await choosePlanningMode('沿用当前方案更新')
    await act(async () => button('开始规划').click())
    await act(async () => button('加入画布').click())
    assert.equal(dom.window.sessionStorage.getItem('script-canvas-open:planner'), null)
    await act(async () => button('继续加入画布').click())
    const handoff = JSON.parse(dom.window.sessionStorage.getItem('script-canvas-open:planner')!)
    assert.deepEqual(handoff.result.updated_shot_ids, [savedShot.shot_id])
    assert.equal(handoff.result.shots[0].image_prompt, '重新规划的首帧')
    assert.equal(handoff.result.created_shots, 1)
    assert.equal(commits, 1); assert.equal(imports, 1)
  } finally { await view.destroy() }
})

test('redesign defaults to fresh shots and a dedicated canvas while retries keep the committed target', async t => {
  const requests: Array<{ path: string; body: any }> = []
  let refreshes = 0
  const freshDraft = { ...draft, mode: 'redesign', instructions: '重新设计开镜和人物状态', scenes: [
    { ...draft.scenes[0], scene_id: savedScene.id, shots: [{ ...draft.scenes[0].shots[0], shot_id: null, title: '全新开镜' }] },
  ] }
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json({ ...context, scenes: [{ ...savedScene, shot_count: 8, material_count: 5, planned: true }], existing_shots: [savedShot] })
    if (path.endsWith('/plan')) return Response.json(freshDraft)
    if (path.endsWith('/storyboard/commit')) return Response.json({ ...emptyCanvas, design_id: 'new-design', target_canvas_id: 'new-canvas', created_shots: 1 })
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: [savedScene.id], needs_analysis: [] })
    if (path.endsWith('/storyboard/canvas')) return Response.json({ ...emptyCanvas, shots: [{ ...freshDraft.scenes[0].shots[0], id: 'new-shot', design_id: 'new-design' }] })
    throw new Error(`Unexpected ${path}`)
  })
  const project = { ...detail, script: { ...detail.script, scenes: [savedScene] } } as ProjectDetail
  const view = await mount({ project, initialSceneIds: [savedScene.id], refresh: async () => { if (++refreshes === 1) throw new Error('刷新失败') } })
  try {
    await act(() => button('规划设置').click())
    assert.equal(document.querySelector<HTMLInputElement>('input[aria-label="分镜规划方式"]')!.value, '复用已保存分镜')
    await choosePlanningMode('重新设计新方案')
    assert.equal(document.querySelector<HTMLInputElement>('input[aria-label="分镜规划方式"]')!.value, '重新设计新方案')
    await fillTextarea('导演要求', freshDraft.instructions)
    await chooseDurationMode('指定总时长')
    const durationLabel = [...document.querySelectorAll<HTMLLabelElement>('label')].find(node => node.textContent === '本次目标时长')!
    const durationInput = document.getElementById(durationLabel.htmlFor) as HTMLInputElement
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!
    await act(() => { setter.call(durationInput, '1'); durationInput.dispatchEvent(new dom.window.Event('input', { bubbles: true })); durationInput.dispatchEvent(new dom.window.Event('blur', { bubbles: true })) })
    await act(async () => button('开始规划').click())
    const plan = requests.find(request => request.path.endsWith('/plan'))!
    assert.equal(plan.body.mode, 'redesign'); assert.equal(plan.body.instructions, freshDraft.instructions)
    assert.equal(plan.body.target_duration, 1, 'fresh designs are not constrained by the old eight-shot count')
    assert.equal(document.querySelector<HTMLTextAreaElement>('.storyboard-planner-preview textarea')!.readOnly, false)
    assert.ok(button('移除新增镜头'), 'fresh shots remain independently removable')
    await fillTextarea('首帧图片提示词', '只属于新方案的首帧')
    await act(async () => button('复查当前草稿').click())
    await act(async () => button('加入画布').click())
    assert.equal(dom.window.sessionStorage.getItem('script-canvas-open:planner'), null)
    await act(async () => button('继续加入画布').click())
    const commits = requests.filter(request => request.path.endsWith('/storyboard/commit'))
    assert.equal(commits.length, 1)
    assert.equal(commits[0].body.mode, 'redesign'); assert.equal(commits[0].body.instructions, freshDraft.instructions)
    assert.equal(commits[0].body.scenes[0].shots[0].shot_id, null)
    assert.equal(commits[0].body.scenes[0].shots[0].image_prompt, '只属于新方案的首帧')
    const handoff = JSON.parse(dom.window.sessionStorage.getItem('script-canvas-open:planner')!)
    assert.equal(handoff.canvas_id, 'new-canvas'); assert.equal(handoff.result.design_id, 'new-design')
    assert.equal(handoff.result.shots[0].id, 'new-shot')
  } finally { await view.destroy() }
})

test('recycled shots and deleted canvases keep redesign available and confirmation opens the newly created canvas', async t => {
  for (const scenario of [
    { shotCount: 0, missingCanvas: false, mixed: false },
    { shotCount: 0, missingCanvas: true, mixed: false },
    { shotCount: 1, missingCanvas: true, mixed: false },
    { shotCount: 0, missingCanvas: true, mixed: true },
  ]) await t.test(JSON.stringify(scenario), async t => {
    const requests: Array<{ path: string; body: any }> = []
    const sourceScenes = scenario.mixed ? [scene, savedScene] : [scene]
    let opened = 0
    mockPlanningFetch(t, async (url, init) => {
      const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
      if (path.endsWith('/context')) return Response.json({ ...context, scenes: [{ ...scene, planned: scenario.shotCount > 0,
        shot_count: scenario.shotCount, material_count: 0, has_previous_plan: true, requires_redesign: scenario.missingCanvas },
        ...(scenario.mixed ? [{ ...savedScene, planned: false, shot_count: 0, material_count: 0 }] : [])],
        existing_shots: scenario.shotCount ? [{ ...draft.scenes[0].shots[0], shot_id: 'old-shot', scene_id: scene.id }] : [] })
      if (path.endsWith('/plan')) return Response.json({ ...draft, mode: 'redesign', scenes: sourceScenes.map(source => ({ ...draft.scenes[0], scene_id: source.id, scene_heading: source.heading })) })
      if (path.endsWith('/storyboard/commit')) return Response.json({ ...emptyCanvas, design_id: 'recovery-design', target_canvas_id: 'recovery-canvas' })
      if (path.endsWith('/check')) return Response.json({ signature, scene_ids: [scene.id], needs_analysis: [] })
      if (path.endsWith('/storyboard/canvas')) return Response.json({ ...emptyCanvas, design_id: 'recovery-design', target_canvas_id: 'recovery-canvas' })
      throw new Error(`Unexpected ${path}`)
    })
    const view = await mount({ openCanvas: () => opened++, initialSceneIds: sourceScenes.map(source => source.id),
      project: { ...detail, script: { ...detail.script, scenes: sourceScenes } } as ProjectDetail })
    try {
      assert.equal(requests.length, 1, 'opening recovery must not call a model or save')
      assert.equal(button('规划设置').getAttribute('aria-current'), 'step')
      assert.equal(document.querySelector<HTMLInputElement>('input[aria-label="分镜规划方式"]')?.value, '重新设计新方案')
      const disclosure = document.querySelector<HTMLButtonElement>('.storyboard-planner-disclosure:last-child button.workspace-disclosure-control')
      assert.ok(disclosure)
      await act(() => disclosure.click())
      assert.equal([...document.querySelectorAll('label')].some(node => node.textContent === '重新规划已有分镜'), false)
      assert.match(disclosure.textContent!, /时长设置/)
      if (scenario.missingCanvas) assert.match(document.body.textContent!, /画布已删除[\s\S]*确认后自动创建新画布/)
      await act(async () => button('开始规划').click())
      assert.equal(requests.find(request => request.path.endsWith('/plan'))!.body.mode, 'redesign')
      assert.deepEqual(requests.find(request => request.path.endsWith('/plan'))!.body.scene_ids, sourceScenes.map(source => source.id))
      assert.equal(requests.some(request => request.path.endsWith('/storyboard/commit')), false)
      await act(async () => button('加入画布').click())
      assert.equal(requests.find(request => request.path.endsWith('/storyboard/commit'))!.body.mode, 'redesign')
      assert.equal(opened, 1)
      const handoff = JSON.parse(dom.window.sessionStorage.getItem('script-canvas-open:planner')!)
      assert.equal(handoff.canvas_id, 'recovery-canvas')
      assert.equal(handoff.result.design_id, 'recovery-design')
    } finally { await view.destroy() }
  })
})

test('redesign covers the entire selected scope and changing its mode invalidates the preview', async t => {
  const requests: any[] = []
  mockPlanningFetch(t, async (url, init) => {
    if (String(url).endsWith('/context')) return Response.json({ ...context, scenes: [...context.scenes, { ...savedScene, shot_count: 2, material_count: 1, planned: true }], existing_shots: [savedShot] })
    if (String(url).endsWith('/plan')) {
      requests.push(JSON.parse(String(init?.body)))
      return Response.json({ ...draft, mode: requests.at(-1).mode, scenes: [draft.scenes[0], { ...draft.scenes[0], scene_id: savedScene.id,
        shots: requests.at(-1).mode === 'update' ? [savedShot] : draft.scenes[0].shots }] })
    }
    throw new Error(`Unexpected ${url}`)
  })
  const project = { ...detail, script: { ...detail.script, scenes: [scene, savedScene] } } as ProjectDetail
  const view = await mount({ project, initialSceneIds: [scene.id, savedScene.id] })
  try {
    await act(() => document.querySelector<HTMLInputElement>('input[aria-label="选择场次：已有场次"]')!.click())
    await act(async () => button('开始规划').click())
    assert.deepEqual(requests[0].scene_ids, [scene.id, savedScene.id]); assert.equal(requests[0].mode, 'redesign')
    await act(() => button('规划设置').click())
    await choosePlanningMode('沿用当前方案更新')
    assert.equal(document.querySelector('.storyboard-planner-preview'), null)
    assert.ok(button('开始规划'))
    assert.equal(document.querySelector<HTMLButtonElement>('button[aria-label="分镜预览"]')!.disabled, true)
    await act(async () => button('开始规划').click())
    assert.equal(requests[1].mode, 'update')
    assert.deepEqual(requests[1].scene_ids, [scene.id, savedScene.id], 'explicit update replans the full selection through the same control')
  } finally { await view.destroy() }
})

test('redesign does not silently reuse a legacy shot identity returned by the model', async t => {
  mockPlanningFetch(t, async url => {
    if (String(url).endsWith('/context')) return Response.json({ ...context, scenes: [{ ...savedScene, shot_count: 1, material_count: 1, planned: false }], existing_shots: [savedShot] })
    if (String(url).endsWith('/plan')) return Response.json({ ...draft, mode: 'redesign', scenes: [{ ...draft.scenes[0], scene_id: savedScene.id, shots: [savedShot] }] })
    throw new Error(`Unexpected ${url}`)
  })
  const view = await mount({ project: { ...detail, script: { ...detail.script, scenes: [savedScene] } }, initialSceneIds: [savedScene.id] })
  try {
    await act(async () => button('开始规划').click())
    assert.match(document.body.textContent!, /新方案包含旧镜头/)
    assert.equal(document.querySelector('.storyboard-planner-preview'), null)
  } finally { await view.destroy() }
})

test('legacy scene shots are not treated as ready plans and oversized ranges make the batch explicit', async t => {
  const sourceScenes = Array.from({ length: 24 }, (_, i) => ({ ...scene, id: `scene-${i}`, heading: `场次 ${i + 1}` }))
  mockPlanningFetch(t, async url => {
    if (String(url).endsWith('/check')) return Response.json({ signature, scene_ids: [], needs_analysis: [] })
    if (String(url).endsWith('/context')) return Response.json({ ...context, scenes: sourceScenes.map(scene => ({ ...scene, shot_count: 1, material_count: 0, planned: false })) })
    throw new Error(`Unexpected ${url}`)
  })
  const project = { ...detail, script: { ...detail.script, scenes: sourceScenes } } as ProjectDetail
  const view = await mount({ project, initialSceneIds: sourceScenes.map(scene => scene.id) })
  try {
    assert.match(document.querySelector('.storyboard-planner-sidebar')!.textContent!, /已选 10 \/ 24/)
    assert.equal(document.querySelectorAll('.storyboard-planner-scene-item').length, 24)
    assert.equal([...document.querySelectorAll('button')].some(item => item.textContent === '加入画布'), false)
    assert.ok(button('开始规划'))
  } finally { await view.destroy() }
})

const referencePolicy = { stage: 'visual_assets', label: '视觉设定', primary_id: 'asset-skill', auxiliary_ids: [], source: 'project', warning: '',
  skills: [{ id: 'asset-skill', name: '信息图设定技能', description: '整理详细人物场景道具信息图', revision: 'b'.repeat(40) }] }
const referenceContext = { ...context, reference_preparation: { signature, scene_ids: ['scene'], needs_analysis: ['scene'], skill_policy: referencePolicy, default_skill_ids: ['asset-skill'] } }
const profileDraft = { kind: 'character', name: '林晚', variant: '校服', definition: '日漫风格，黑发与灰色制服', view_requirements: '正侧背及服装细节', scene_ids: ['scene'] }
const referenceCanvas = { ...emptyCanvas, shots: [{ id: 'shot', source_scene_id: 'scene' }], created_profiles: 1,
  visual_profiles: [{ id: 'profile', ...profileDraft, revision: 1, board_asset_id: null }],
  shot_visual_bindings: [{ shot_id: 'shot', profile_id: 'profile', name: '林晚', required: true, board_asset_id: null }] }

test('planner partial references show one result action and close without recommitting saved shots', async t => {
  const requests: Array<{ path: string; body: any }> = []
  const failures = [
    { unit_key: 'PROP-FRIED-NOODLE', name: '炒面', variant: '默认', code: 'visual_profile_locked_field_changed', message: 'private diagnostic', retryable: false,
      checkpoint_source: 'original_raw', attempt: 1, is_new_model_call: true, recovery_type: 'blocked', recovery: { action: 'retry', model_call: 'required', token: 'd'.repeat(64) } },
    { unit_key: 'PROP-BRONZE-GONG', name: '铜锣', variant: '默认', code: 'visual_profile_pending', message: 'private pending', retryable: false,
      checkpoint_source: 'none', attempt: 0, is_new_model_call: false, recovery_type: 'none', recovery: { action: 'continue', model_call: 'possible' } },
    { unit_key: 'PROP-WOOD-CLAPPER', name: '木梆', variant: '默认', code: 'structured_initial_delivery_pending', message: 'private unknown', retryable: false,
      checkpoint_source: 'none', attempt: 1, is_new_model_call: false, recovery_type: 'blocked', recovery: { action: 'inspect', model_call: 'unknown' } },
  ]
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json(referenceContext)
    if (path.endsWith('/plan')) return Response.json(draft)
    if (path.endsWith('/storyboard/commit')) return Response.json(emptyCanvas)
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: ['scene'], needs_analysis: ['scene'] })
    if (path.endsWith('/prepare')) return Response.json({ signature, scene_ids: ['scene'], profiles: [profileDraft], status: 'partial', failed_units: failures })
    throw new Error('Unexpected ' + path)
  })
  const view = await mount()
  try {
    await act(async () => button('开始规划').click())
    await act(async () => button('加入画布').click())
    const panel = document.querySelector('[aria-label="画布准备结果"]')!
    assert.ok(panel)
    assert.match(panel.textContent!, /未能加入画布/)
    assert.doesNotMatch(panel.textContent!, /private|original_raw|attempt|炒面|铜锣/)
    assert.equal(document.querySelector('.reference-failure-panel'), null)
    await act(async () => button('重试').click())
    assert.deepEqual(requests.filter(item => item.path.endsWith('/prepare')).at(-1)!.body.unit_keys, ['PROP-FRIED-NOODLE'])
    assert.equal(requests.filter(item => item.path.endsWith('/storyboard/commit')).length, 1)
    const before = requests.length
    await act(() => button('关闭').click())
    assert.equal(requests.length, before)
    assert.match(document.body.textContent!, /未能加入画布/)
    assert.ok(!requests.some(item => item.path.endsWith('/script/canvas/commit') || item.path.endsWith('/storyboard/canvas')))
  } finally { await view.destroy() }
})

test('confirmation uses a fresh source version to prepare references before importing the planned shots', async t => {
  const requests: Array<{ path: string; body: any }> = []; let opened = 0
  const freshSignature = 'c'.repeat(64)
  const coverage = [{ scene_id: 'scene', shot_id: 'shot', source_excerpt: '人物转身', objects: [{ kind: 'character', name: '林晚', variant: '校服', usage: 'both', requires_profile: true, reason: '人物实际出镜' }], no_reference_reason: '' }]
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json(referenceContext)
    if (path.endsWith('/plan')) return Response.json(draft)
    if (path.endsWith('/storyboard/commit')) return Response.json({ ...emptyCanvas, created_shots: 1 })
    if (path.endsWith('/check')) return Response.json({ signature: freshSignature, scene_ids: ['scene'], needs_analysis: ['scene'] })
    if (path.endsWith('/prepare')) return Response.json({ signature: freshSignature, scene_ids: ['scene'], profiles: [profileDraft], coverage_version: 1, visual_coverage: coverage, used_skills: [{ id: 'asset-skill', name: '信息图设定技能' }], loaded_files: ['SKILL.md'] })
    if (path.endsWith('/script/canvas/commit')) return Response.json(referenceCanvas)
    if (path.endsWith('/storyboard/canvas')) return Response.json({ ...referenceCanvas, created_profiles: 0 })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ openCanvas: () => opened++ })
  try {
    assert.equal(requests.length, 1)
    await act(async () => button('开始规划').click())
    assert.equal(requests.length, 2); assert.equal(opened, 0)
    assert.match(document.querySelector('.storyboard-planner-reference-preparation')!.textContent!, /按功能分配/)
    assert.equal(document.querySelector('[role="dialog"][aria-label="参考设定说明"]'), null)
    await act(() => button('查看参考设定说明').click())
    assert.match(document.querySelector('[role="dialog"][aria-label="参考设定说明"]')!.textContent!, /未变化的设定与确认图会复用/)
    await act(() => button('查看参考设定说明').click())
    assert.equal(document.querySelector('[role="dialog"][aria-label="参考设定说明"]'), null)
    assert.equal(requests.length, 2, 'viewing the reference explanation does not trigger generation')
    await act(async () => button('加入画布').click())
    assert.deepEqual(requests.map(request => request.path.split('/').slice(-2).join('/')), [
      'storyboard/context', 'storyboard/plan', 'storyboard/commit', 'canvas/check', 'canvas/prepare', 'canvas/commit', 'storyboard/canvas',
    ])
    assert.match(requests[4].body.request_id, /^[a-f0-9-]{36}$/)
    assert.deepEqual({ ...requests[4].body, request_id: undefined }, { signature: freshSignature, scene_ids: ['scene'], model_id: 'text', request_id: undefined })
    assert.deepEqual(requests[5].body, { signature: freshSignature, scene_ids: ['scene'], profiles: [profileDraft], coverage_version: 1, visual_coverage: coverage })
    const handoff = JSON.parse(dom.window.sessionStorage.getItem('script-canvas-open:planner')!).result
    assert.equal(handoff.visual_profiles[0].id, 'profile'); assert.equal(handoff.shot_visual_bindings[0].required, true)
    assert.equal(handoff.created_shots, 1); assert.equal(handoff.created_profiles, 1); assert.equal(opened, 1)
  } finally { await view.destroy() }
})

test('failed reference preparation keeps saved shots and retries without another storyboard commit', async t => {
  let commits = 0, preparations = 0, opened = 0
  mockPlanningFetch(t, async url => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json(referenceContext)
    if (path.endsWith('/plan')) return Response.json(draft)
    if (path.endsWith('/storyboard/commit')) { commits++; return Response.json(emptyCanvas) }
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: ['scene'], needs_analysis: ['scene'] })
    if (path.endsWith('/prepare')) {
      if (++preparations === 1) return Response.json({ error: '设定整理超时' }, { status: 504 })
      return Response.json({ signature, scene_ids: ['scene'], profiles: [profileDraft] })
    }
    if (path.endsWith('/script/canvas/commit') || path.endsWith('/storyboard/canvas')) return Response.json(referenceCanvas)
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ openCanvas: () => opened++ })
  try {
    await act(async () => button('开始规划').click())
    assert.match(document.querySelector('.storyboard-planner-section-title')!.textContent!, /未保存草稿，可修改后确认/)
    assert.equal(document.querySelector<HTMLTextAreaElement>('.storyboard-planner-preview textarea')!.readOnly, false)
    await act(async () => button('加入画布').click())
    assert.match(document.body.textContent!, /分镜已保存，后续操作失败/)
    assert.match(document.querySelector('.storyboard-planner-section-title')!.textContent!, /已保存分镜/)
    assert.doesNotMatch(document.querySelector('.storyboard-planner-section-title')!.textContent!, /未保存草稿/)
    assert.match(document.querySelector('.storyboard-planner-scene-list')!.textContent!, /已保存 · 1 镜/)
    assert.doesNotMatch(document.querySelector('.storyboard-planner-scene-list')!.textContent!, /草稿/)
    assert.equal(document.querySelector<HTMLTextAreaElement>('.storyboard-planner-preview textarea')!.readOnly, true)
    assert.equal([...document.querySelectorAll('button')].some(item => item.textContent === '添加镜头' || item.textContent === '移除新增镜头'), false)
    assert.equal(opened, 0); assert.equal(dom.window.sessionStorage.getItem('script-canvas-open:planner'), null)
    assert.equal(button('视觉设定技能选择').disabled, false, 'failed reference analysis can switch skills without unlocking the saved storyboard')
    assert.equal(button('继续加入画布').disabled, false)
    await act(async () => button('继续加入画布').click())
    assert.equal(commits, 1); assert.equal(preparations, 2); assert.equal(opened, 1)
  } finally { await view.destroy() }
})

test('a failed reference draft save resumes the saved new design without recreating shots or losing its canvas', async t => {
  const paths: string[] = []
  let referenceSaves = 0, opened = 0
  const freshSignature = 'd'.repeat(64)
  mockPlanningFetch(t, async url => {
    const path = String(url); paths.push(path)
    if (path.endsWith('/context')) return Response.json({ ...referenceContext, scenes: [{ ...scene, planned: true, shot_count: 1, material_count: 1 }],
      existing_shots: [{ ...savedShot, scene_id: scene.id }] })
    if (path.endsWith('/plan')) return Response.json({ ...draft, mode: 'redesign', instructions: '重新设计' })
    if (path.endsWith('/storyboard/commit')) return Response.json({ ...emptyCanvas, created_shots: 1, design_id: 'design-saved', target_canvas_id: 'canvas-saved' })
    if (path.endsWith('/check')) return Response.json({ signature: freshSignature, scene_ids: ['scene'], needs_analysis: ['scene'] })
    if (path.endsWith('/prepare')) return Response.json({ signature: freshSignature, scene_ids: ['scene'], profiles: [{ ...profileDraft, design_id: 'design-saved' }] })
    if (path.endsWith('/script/canvas/commit')) {
      if (++referenceSaves === 1) return Response.json({ error: '视觉草稿的设计方案与当前场次不一致' }, { status: 422 })
      return Response.json(referenceCanvas)
    }
    if (path.endsWith('/storyboard/canvas')) return Response.json({ ...referenceCanvas, created_profiles: 0 })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ openCanvas: () => opened++ })
  try {
    await act(() => button('规划设置').click())
    await choosePlanningMode('重新设计新方案')
    await act(async () => button('开始规划').click())
    await act(async () => button('加入画布').click())
    assert.match(document.querySelector('[role="alert"]')!.textContent!, /分镜已保存.*视觉草稿的设计方案/)
    assert.match(document.querySelector('.storyboard-planner-section-title')!.textContent!, /已保存分镜/)
    assert.equal(document.querySelector<HTMLTextAreaElement>('.storyboard-planner-preview textarea')!.readOnly, true)
    assert.equal(dom.window.sessionStorage.getItem('script-canvas-open:planner'), null)
    assert.equal(opened, 0)
    await act(async () => button('继续加入画布').click())
    assert.equal(paths.filter(path => path.endsWith('/storyboard/commit')).length, 1)
    assert.equal(paths.filter(path => path.endsWith('/plan')).length, 1)
    assert.equal(referenceSaves, 2); assert.equal(opened, 1)
    const handoff = JSON.parse(dom.window.sessionStorage.getItem('script-canvas-open:planner')!)
    assert.equal(handoff.canvas_id, 'canvas-saved')
    assert.equal(handoff.result.design_id, 'design-saved')
    assert.equal(handoff.result.created_shots, 1)
  } finally { await view.destroy() }
})

test('saved plans still prepare missing references and an explicit empty selection uses base rules', async t => {
  const requests: Array<{ path: string; body: any }> = []
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json({ ...referenceContext, scenes: [{ ...scene, planned: true, shot_count: 1, material_count: 0 }],
      existing_shots: [{ ...savedShot, scene_id: 'scene' }], reference_preparation: { ...referenceContext.reference_preparation, default_skill_ids: [], skill_policy: { ...referencePolicy, primary_id: null } } })
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: ['scene'], needs_analysis: ['scene'] })
    if (path.endsWith('/prepare')) return Response.json({ signature, scene_ids: ['scene'], profiles: [profileDraft] })
    if (path.endsWith('/script/canvas/commit') || path.endsWith('/storyboard/canvas')) return Response.json(referenceCanvas)
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount()
  try {
    assert.equal(requests.length, 1)
    await chooseSkill('visual_assets', '__base__')
    await act(async () => button('加入画布').click())
    assert.equal(requests.some(request => /\/storyboard\/(commit|plan)$/.test(request.path)), false)
    assert.deepEqual(requests.find(request => request.path.endsWith('/prepare'))!.body.skill_ids, [])
    assert.ok(dom.window.sessionStorage.getItem('script-canvas-open:planner'))
  } finally { await view.destroy() }
})

test('closing reference analysis detaches without cancelling work or committing a late result', async t => {
  let resolveAnalysis!: (value: Response) => void, opened = 0, closed = 0
  let acceptedSignal: AbortSignal | undefined
  const paths: string[] = []
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url); paths.push(path)
    if (path.endsWith('/context')) return Response.json(referenceContext)
    if (path.endsWith('/plan')) return Response.json(draft)
    if (path.endsWith('/storyboard/commit')) return Response.json(emptyCanvas)
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: ['scene'], needs_analysis: ['scene'] })
    if (path.endsWith('/prepare')) { acceptedSignal = init?.signal as AbortSignal; return new Promise<Response>(resolve => { resolveAnalysis = resolve }) }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ openCanvas: () => opened++, close: () => closed++ })
  try {
    await act(async () => button('开始规划').click())
    await act(async () => { button('加入画布').click(); await new Promise(resolve => setTimeout(resolve, 0)) })
    const activity = document.querySelector('footer [aria-label="画布准备进度"]')!
    assert.match(activity.textContent!, /^正在整理参考 · \d+ 秒$/)
    assert.equal(document.querySelector('.reference-run-status'), null)
    assert.equal(document.querySelector('.reference-stop-action'), null)
    assert.equal(document.querySelector('.storyboard-planner-primary'), null)
    assert.deepEqual([...document.querySelectorAll('.storyboard-planner-actions button')].map(node => node.textContent), ['关闭'])
    await act(() => button('关闭').click())
    assert.equal(closed, 1)
    assert.equal(acceptedSignal?.aborted, false)
    await view.render(false)
    assert.equal(acceptedSignal?.aborted, false, 'hiding the dialog must not abort accepted work')
    await act(async () => { resolveAnalysis(Response.json({ signature, scene_ids: ['scene'], profiles: [profileDraft] })); await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.equal(paths.some(path => path.endsWith('/script/canvas/commit') || path.endsWith('/storyboard/canvas')), false)
    assert.equal(opened, 0); assert.equal(dom.window.sessionStorage.getItem('script-canvas-open:planner'), null)
    assert.ok(!paths.some(path => path.endsWith('/canvas/cancel')), 'close never sends cancellation')
  } finally { await view.destroy() }
})

for (const dismissal of ['hide', 'unmount'] as const) test(`directly ${dismissal === 'hide' ? 'hiding' : 'unmounting'} reference analysis preserves accepted work and suppresses late commits`, async t => {
  let resolveAnalysis!: (value: Response) => void, opened = 0, destroyed = false
  let acceptedSignal: AbortSignal | undefined
  const paths: string[] = []
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url); paths.push(path)
    if (path.endsWith('/context')) return Response.json(referenceContext)
    if (path.endsWith('/plan')) return Response.json(draft)
    if (path.endsWith('/storyboard/commit')) return Response.json(emptyCanvas)
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: ['scene'], needs_analysis: ['scene'] })
    if (path.endsWith('/prepare')) {
      acceptedSignal = init?.signal as AbortSignal
      return new Promise<Response>(resolve => { resolveAnalysis = resolve })
    }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ openCanvas: () => opened++ })
  try {
    await act(async () => button('开始规划').click())
    await act(async () => { button('加入画布').click(); await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.ok(acceptedSignal)
    assert.equal(acceptedSignal.aborted, false)
    if (dismissal === 'hide') await view.render(false)
    else { await view.destroy(); destroyed = true }
    assert.equal(acceptedSignal.aborted, false, 'an external dismissal must detach without aborting accepted reference work')
    await act(async () => { resolveAnalysis(Response.json({ signature, scene_ids: ['scene'], profiles: [profileDraft] })); await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.equal(paths.some(path => path.endsWith('/script/canvas/commit') || path.endsWith('/storyboard/canvas') || path.endsWith('/canvas/cancel')), false)
    assert.equal(opened, 0)
    assert.equal(dom.window.sessionStorage.getItem('script-canvas-open:planner'), null)
  } finally { if (!destroyed) await view.destroy() }
})

test('saving reference skill defaults reloads only that policy and preserves the edited storyboard preview', async t => {
  const requests: string[] = []
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url); requests.push(path)
    if (path.endsWith('/context')) return Response.json(referenceContext)
    if (path.endsWith('/plan')) return Response.json(draft)
    if (path.endsWith('/skills/task-defaults/visual_assets') && init?.method === 'PUT') return Response.json({})
    if (path.endsWith('/skills/defaults')) return Response.json({ policies: [referencePolicy] })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount()
  try {
    await act(async () => button('开始规划').click())
    await fillTextarea('首帧图片提示词', '保留我编辑的首帧')
    await chooseSkill('visual_assets', 'asset-skill')
    await act(() => button('视觉设定技能选择').click())
    await act(() => document.querySelector<HTMLElement>('.creative-skill-more-config .workspace-disclosure-control')!.click())
    await act(async () => button('设为项目默认').click())
    assert.equal(requests.filter(path => path.endsWith('/context')).length, 1)
    assert.ok(requests.some(path => path.endsWith('/skills/defaults')))
    assert.ok([...document.querySelectorAll<HTMLTextAreaElement>('textarea')].some(field => field.value === '保留我编辑的首帧'))
    assert.equal(button('加入画布').disabled, true, 'changing reference defaults preserves the edited candidate and its pending review')
  } finally { await view.destroy() }
})


test('independent planning saves the edited scheme without references, canvas creation, or a canvas handoff', async t => {
  const requests: Array<{ path: string; body: any }> = [], callbacks: string[] = []
  const saved = { ...emptyCanvas, created_shots: 1, design_id: 'independent-design', target_canvas_id: null } as ScriptCanvasResult
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json(referenceContext)
    if (path.endsWith('/plan')) return Response.json(draft)
    if (path.endsWith('/storyboard/commit')) return Response.json(saved)
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan', refresh: async () => { callbacks.push('refresh') }, saved: async value => { assert.deepEqual(value, saved); callbacks.push('saved') },
    openCanvas: () => callbacks.push('canvas'), close: () => callbacks.push('close') })
  try {
    assert.match(document.querySelector('.mantine-Modal-title')!.textContent!, /规划分镜/)
    await act(async () => button('开始规划').click())
    assert.equal(document.querySelector('.storyboard-planner-reference-preparation'), null)
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '加入画布'), false)
    await fillTextarea('首帧图片提示词', '独立方案的首帧')
    await act(async () => button('复查当前草稿').click())
    await act(async () => button('保存分镜方案').click())
    assert.deepEqual(requests.map(request => request.path.split('/').at(-1)), ['context', 'plan', 'commit'])
    assert.equal(requests[2].body.save_only, true)
    assert.equal(requests[2].body.scenes[0].shots[0].image_prompt, '独立方案的首帧')
    assert.deepEqual(callbacks, ['refresh', 'saved', 'close'])
    assert.equal(dom.window.sessionStorage.getItem('script-canvas-open:planner'), null)
  } finally { await view.destroy() }
})

test('independent saving retries refresh without committing again or preparing references', async t => {
  let commits = 0, refreshes = 0, saved = 0, closed = 0
  mockPlanningFetch(t, async url => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/plan')) return Response.json(draft)
    if (path.endsWith('/storyboard/commit')) { commits++; return Response.json(emptyCanvas) }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan', refresh: async () => { if (++refreshes === 1) throw new Error('项目暂不可用') }, saved: () => { saved++ }, close: () => closed++ })
  try {
    await act(async () => button('开始规划').click())
    await act(async () => button('保存分镜方案').click())
    assert.match(document.querySelector('[role="alert"]')!.textContent!, /分镜方案已保存，刷新失败，可重试：项目暂不可用/)
    assert.equal(document.querySelector<HTMLTextAreaElement>('.storyboard-planner-preview textarea')!.readOnly, true)
    assert.equal(closed, 0); assert.equal(saved, 0)
    await act(async () => button('重试刷新').click())
    assert.equal(commits, 1); assert.equal(refreshes, 2); assert.equal(saved, 1); assert.equal(closed, 1)
  } finally { await view.destroy() }
})

test('independent saved plans return to management without manufacturing a draft or making a write', async t => {
  const paths: string[] = []; let closed = 0, saved = 0
  mockPlanningFetch(t, async url => {
    const path = String(url); paths.push(path)
    if (path.endsWith('/context')) return Response.json({ ...context, scenes: [{ ...scene, planned: true, shot_count: 1, canvas_shot_count: 0, material_count: 0 }], existing_shots: [{ ...savedShot, scene_id: scene.id }] })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan', models: [], close: () => closed++, saved: () => { saved++ } })
  try {
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '保存分镜方案'), false)
    assert.equal(document.querySelector('.storyboard-planner-reference-preparation'), null)
    await act(async () => button('返回分镜管理').click())
    assert.equal(closed, 1); assert.equal(saved, 0); assert.equal(paths.length, 1)
    assert.equal(dom.window.sessionStorage.getItem('script-canvas-open:planner'), null)
  } finally { await view.destroy() }
})

test('the planner page switches steps with one current step and returns to its caller', async t => {
  let closed = 0
  mockPlanningFetch(t, async url => {
    if (String(url).endsWith('/context')) return Response.json(context)
    throw new Error(`Unexpected ${url}`)
  })
  const view = await mount({ presentation: 'page', intent: 'plan', returnLabel: '返回剧本', close: () => closed++ })
  try {
    const stepper = document.querySelector('[aria-label="分镜规划步骤"]')!
    const currentStep = () => [...stepper.querySelectorAll('[aria-current="step"]')].map(step => step.textContent)
    assert.deepEqual(currentStep(), ['02生成计划'])
    assert.equal(button('03预览确认').disabled, true)
    await act(async () => button('01选择内容').click())
    assert.deepEqual(currentStep(), ['01选择内容'])
    assert.equal(document.activeElement?.getAttribute('aria-label'), `选择场次：${scene.heading}`)
    await act(async () => button('02生成计划').click())
    assert.deepEqual(currentStep(), ['02生成计划'])
    await act(async () => button('返回剧本').click())
    assert.equal(closed, 1)
  } finally { await view.destroy() }
})

test('independent drafts confirm before close and before changing planning settings', async t => {
  let closed = 0, plans = 0
  mockPlanningFetch(t, async url => {
    if (String(url).endsWith('/context')) return Response.json(context)
    if (String(url).endsWith('/plan')) { plans++; return Response.json(draft) }
    throw new Error(`Unexpected ${url}`)
  })
  const view = await mount({ intent: 'plan', close: () => closed++ })
  try {
    await act(async () => button('开始规划').click())
    await fillTextarea('首帧图片提示词', '需要保留的修改')
    const unload = new dom.window.Event('beforeunload', { cancelable: true })
    dom.window.dispatchEvent(unload); assert.equal(unload.defaultPrevented, true)
    await act(() => button('返回').click())
    assert.match(document.querySelector('[aria-label="放弃未保存的分镜草稿？"]')!.textContent!, /手动修改尚未保存/)
    assert.equal(closed, 0)
    await act(async () => button('继续编辑').click())
    const imageLabel = [...document.querySelectorAll<HTMLLabelElement>('label')].find(node => node.textContent === '首帧图片提示词')!
    assert.equal((document.getElementById(imageLabel.htmlFor) as HTMLTextAreaElement).value, '需要保留的修改')
    await act(() => button('规划设置').click())
    await fillShotCount('4')
    assert.ok(document.querySelector('[aria-label="放弃未保存的分镜草稿？"]'))
    await act(async () => button('继续编辑').click())
    assert.equal(shotCountInput().value, '')
    assert.ok(button('保存分镜方案'))
    await fillShotCount('4')
    await act(async () => button('放弃草稿').click())
    assert.equal(shotCountInput().value, '4')
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '保存分镜方案'), false)
    await act(async () => button('开始规划').click()); assert.equal(plans, 2)
    await act(() => button('返回').click())
    await act(async () => button('放弃草稿').click())
    assert.equal(closed, 1)
  } finally { await view.destroy() }
})

test('independent save ignores a late commit after the planner is closed', async t => {
  let resolveSave!: (response: Response) => void
  let refreshed = 0, saved = 0, closed = 0
  mockPlanningFetch(t, async url => {
    if (String(url).endsWith('/context')) return Response.json(context)
    if (String(url).endsWith('/plan')) return Response.json(draft)
    if (String(url).endsWith('/storyboard/commit')) return new Promise<Response>(resolve => { resolveSave = resolve })
    throw new Error(`Unexpected ${url}`)
  })
  const view = await mount({ intent: 'plan', refresh: async () => { refreshed++ }, saved: () => { saved++ }, close: () => closed++ })
  try {
    await act(async () => button('开始规划').click())
    await act(async () => { button('保存分镜方案').click(); await new Promise(resolve => setTimeout(resolve, 0)) })
    await view.render(false)
    await act(async () => { resolveSave(Response.json(emptyCanvas)); await new Promise(resolve => setTimeout(resolve, 0)) })
    assert.equal(refreshed, 0); assert.equal(saved, 0); assert.equal(closed, 0)
    assert.equal(dom.window.sessionStorage.getItem('script-canvas-open:planner'), null)
  } finally { await view.destroy() }
})

const taskCandidate = { ...draft, directing_review: { status: 'pending_review', repaired: false, issues: [] } }
const taskSnapshot = { id: 'task-id', project_id: 'planner', input_key: 'input-key', status: 'running', stage: 'reviewing',
  started_at: Date.now(), updated_at: Date.now(), active_duration_ms: 12000, stage_duration_ms: 2000, timings: { generating: 10000 },
  can_resume: false, candidate: taskCandidate }

test('an 18-shot outline checkpoint keeps a compact summary and resumes without a saveable preview', async t => {
  let resumes = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json({ ...context, planning_task_version: 1 })
    if (path.endsWith('/preview')) return Response.json({ preview: null })
    if (path.endsWith('/tasks/lookup')) return Response.json({ task: null })
    if (path.endsWith('/resume')) { resumes++; assert.equal(init?.method, 'POST') }
    else if (!path.endsWith('/tasks')) throw new Error(`Unexpected ${path}`)
    return Response.json({ ...taskSnapshot, candidate: undefined, status: 'failed', stage: 'generating', can_resume: true,
      progress: { phase: 'outline', completed_shots: 0, total_shots: 0 },
      outline_checkpoint: { validated: false, scenes: [{ scene_id: 'scene', shot_count: 18, scene_duration: 120, shot_duration_sum: 122 }] },
      error: { stage: 'generating', failure_type: 'timing_mismatch', message: '时长不符' } })
  })
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    assert.equal(document.querySelector('.storyboard-planner-task-progress'), null)
    assert.match(document.querySelector('.storyboard-planner-footer-status')!.textContent!, /已保留大纲 18 镜/)
    assert.match(document.querySelector('.storyboard-planner-scene-list')!.textContent!, /已保留大纲 · 18 镜/)
    assert.equal(document.querySelector('fieldset.storyboard-planner-preview'), null)
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '保存分镜方案'), false)
    assert.equal(button('继续规划').disabled, false)
    await act(async () => button('继续规划').click())
    assert.equal(resumes, 1)
  } finally { await view.destroy() }
})

test('an interrupted generation shows preserved batch progress without enabling a partial preview or save', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json({ ...context, planning_task_version: 1 })
    if (path.endsWith('/preview')) return Response.json({ preview: null })
    if (path.endsWith('/tasks/lookup')) return Response.json({ task: null })
    if (path.endsWith('/tasks')) return Response.json({ ...taskSnapshot, candidate: undefined, status: 'failed', stage: 'generating',
      can_resume: true, progress: { phase: 'shots', completed_shots: 2, total_shots: 6 },
      error: { stage: 'generating', message: '上游连接中断', code: 'stream_read_error' } })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    assert.equal(document.querySelector('.storyboard-planner-task-progress'), null)
    assert.match(document.querySelector('[role="alert"]')!.textContent!, /已完成的镜头已保存/)
    assert.equal(document.querySelector('fieldset.storyboard-planner-preview'), null)
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '保存分镜方案'), false)
    assert.equal(button('继续规划').disabled, false)
  } finally { await view.destroy() }
})

test('a saved candidate is editable after a review failure and can continue only the remaining task', async t => {
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = String(url); requests.push(`${options?.method || 'GET'} ${path}`)
    if (path.endsWith('/context')) return Response.json({ ...context, planning_task_version: 1 })
    if (path.endsWith('/preview')) return Response.json({ preview: null })
    if (path.endsWith('/tasks/lookup')) return Response.json({ task: null })
    if (path.endsWith('/tasks')) return Response.json({ ...taskSnapshot, status: 'failed', can_resume: true,
      error: { stage: 'reviewing', message: '上游连接中断', code: 'stream_read_error' } })
    if (path.endsWith('/task-id/resume')) return Response.json({ ...taskSnapshot, status: 'succeeded', stage: 'completed',
      can_resume: false, result: { ...draft, directing_review: { status: 'passed', review_id: 'current-review', repaired: false, issues: [] } } })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    assert.match(document.querySelector('[role="alert"]')!.textContent!, /分镜草稿已保存/)
    assert.equal(document.querySelector('.storyboard-planner-task-progress'), null)
    assert.equal((document.querySelector('fieldset.storyboard-planner-preview') as HTMLFieldSetElement).disabled, false)
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '保存分镜方案'), false)
    await act(async () => button('继续规划').click())
    assert.equal((document.querySelector('fieldset.storyboard-planner-preview') as HTMLFieldSetElement).disabled, false)
    assert.equal(button('保存分镜方案').disabled, false)
    assert.equal(requests.filter(path => path === 'POST /api/projects/planner/script/storyboard/tasks').length, 1)
    assert.equal(requests.filter(path => path.endsWith('/task-id/resume')).length, 1)
    assert.equal(requests.some(path => path.endsWith('/storyboard/plan')), false)
  } finally { await view.destroy() }
})

test('leaving a running task preserves its identity and reopening observes it without restarting a model', async t => {
  const requests: string[] = []; let closes = 0
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = String(url); requests.push(`${options?.method || 'GET'} ${path}`)
    if (path.endsWith('/context')) return Response.json({ ...context, planning_task_version: 1 })
    if (path.endsWith('/preview')) return Response.json({ preview: null })
    if (path.endsWith('/tasks/lookup')) return Response.json({ task: null })
    if (path.endsWith('/tasks')) return Response.json(taskSnapshot)
    if (path.endsWith('/task-id')) return Response.json({ ...taskSnapshot, status: 'succeeded', stage: 'completed',
      result: { ...draft, directing_review: { status: 'passed', review_id: 'current-review', repaired: false, issues: [] } } })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan', close: () => { closes++ } })
  try {
    await act(async () => button('开始规划').click())
    const footer = document.querySelector('footer.storyboard-planner-actions')!
    const status = footer.querySelector('[aria-label="分镜规划进度"]')!
    assert.ok(status, 'the compact progress stays in the fixed footer')
    assert.equal(footer.firstElementChild, status, 'progress occupies the left footer slot before actions')
    assert.match(status.textContent!, /^正在复核运镜与接镜 · \d+ 秒$/)
    assert.ok(status.querySelector('.lucide-loader-circle'))
    assert.equal(document.querySelectorAll('.storyboard-planner-footer-status').length, 1)
    assert.equal(document.querySelector('.storyboard-planner-scroll .storyboard-planner-footer-status'), null)
    assert.equal(document.querySelector('.storyboard-planner-task-progress'), null)
    assert.doesNotMatch(document.body.textContent!, /本阶段|累计|可以返回其他页面，后台会继续处理/)
    assert.equal(document.querySelector('.storyboard-planner-error')?.textContent || '', '', 'background review is progress, not a red error')
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '复查当前草稿'), false, 'do not offer duplicate review while background review is running')
    assert.equal((document.querySelector('fieldset.storyboard-planner-preview') as HTMLFieldSetElement).disabled, true)
    assert.equal([...footer.querySelectorAll('button')].some(node => node.textContent === '后台继续' || node.textContent === '取消规划'), false)
    await act(async () => button('关闭').click())
    assert.equal(closes, 1)
    await view.render(false)
    await view.render(true)
    assert.equal(button('保存分镜方案').disabled, false)
    assert.equal(requests.filter(path => path === 'POST /api/projects/planner/script/storyboard/tasks').length, 1)
    assert.equal(requests.filter(path => path.endsWith('/task-id')).length, 1)
    assert.equal(requests.some(path => path.endsWith('/cancel')), false)
  } finally { await view.destroy() }
})

test('reopening waits for fresh context before restoring a remembered task', async t => {
  let contexts = 0, queries = 0
  let finishContext!: (response: Response) => void
  t.mock.method(globalThis, 'fetch', async url => {
    const path = String(url)
    if (path.endsWith('/context')) {
      if (++contexts === 2) return new Promise<Response>(resolve => { finishContext = resolve })
      return Response.json({ ...context, planning_task_version: 1 })
    }
    if (path.endsWith('/tasks/lookup')) return Response.json({ task: null })
    if (path.endsWith('/preview')) return Response.json({ preview: null })
    if (path.endsWith('/tasks')) return Response.json({ ...taskSnapshot, status: 'failed', can_resume: true,
      error: { message: '复核连接中断', stage: 'reviewing' } })
    if (path.endsWith('/task-id')) { queries++; return Response.json({ ...taskSnapshot, status: 'succeeded', stage: 'completed',
      result: { ...draft, directing_review: { status: 'passed', review_id: 'current-review', repaired: false, issues: [] } } }) }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    await view.render(false)
    await view.render(true)
    assert.equal(queries, 0, 'stale metadata from the previous opening cannot supersede the fresh context request')
    await act(async () => finishContext(Response.json({ ...context, planning_task_version: 1 })))
    assert.equal(queries, 1)
    assert.match(document.querySelector('.storyboard-planner-preview')!.textContent!, /人物反应/)
    assert.equal(button('保存分镜方案').disabled, false)
    assert.doesNotMatch(document.body.textContent!, /没有可用场次/)
  } finally { await view.destroy() }
})

test('closing durable planning detaches its observer and preserves the accepted task identity', async t => {
  const requests: string[] = []
  let requestId = '', closes = 0, observerSignal: AbortSignal | null | undefined
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = String(url); requests.push(`${options?.method || 'GET'} ${path}`)
    if (path.endsWith('/context')) return Response.json({ ...context, planning_task_version: 1 })
    if (path.endsWith('/preview')) return Response.json({ preview: null })
    if (path.endsWith('/tasks/lookup')) return Response.json({ task: null })
    if (path.endsWith('/tasks')) {
      requestId = JSON.parse(String(options?.body)).request_id
      observerSignal = options?.signal
      return Response.json(taskSnapshot)
    }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan', close: () => { closes++ } })
  try {
    await act(async () => button('开始规划').click())
    assert.ok(requestId)
    assert.ok(observerSignal)
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '取消规划' || node.textContent === '后台继续'), false)
    await act(async () => button('关闭').click())
    assert.equal(closes, 1)
    assert.equal(observerSignal.aborted, true, 'closing releases the browser observer')
    const remembered = JSON.parse(dom.window.sessionStorage.getItem('storyboard-planning-task:planner')!)
    assert.equal(remembered.request_id, requestId)
    assert.equal(remembered.task_id, taskSnapshot.id)
    assert.equal(requests.some(path => /\/(?:cancel|cancel-request)$/.test(path)), false, 'closing never cancels server-owned planning')
    assert.match(document.querySelector('.storyboard-planner-preview')!.textContent!, /人物反应/)
  } finally { await view.destroy() }
})

test('closing before acceptance keeps its request identity when that response is lost without cancelling', async t => {
  let rejectStart!: (issue: Error) => void
  let acceptedId = '', starts = 0, closes = 0
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = String(url); requests.push(path)
    if (path.endsWith('/context')) return Response.json({ ...context, planning_task_version: 1 })
    if (path.endsWith('/tasks/lookup')) return Response.json({ task: null })
    if (path.endsWith('/preview')) return Response.json({ preview: null })
    if (path.endsWith('/tasks')) {
      starts++; acceptedId = JSON.parse(String(options?.body)).request_id
      return new Promise<Response>((_resolve, reject) => { rejectStart = reject })
    }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan', close: () => { closes++ } })
  try {
    await act(async () => button('开始规划').click())
    assert.ok(acceptedId)
    await act(async () => button('关闭').click())
    await view.render(false)
    await act(async () => rejectStart(new TypeError('acceptance response lost')))
    const remembered = JSON.parse(dom.window.sessionStorage.getItem('storyboard-planning-task:planner')!)
    assert.equal(remembered.request_id, acceptedId)
    assert.equal(closes, 1)
    assert.equal(starts, 1)
    assert.equal(requests.some(path => /\/(?:cancel|cancel-request)$/.test(path)), false)
    assert.doesNotMatch(document.body.textContent!, /acceptance response lost/)
  } finally { await view.destroy() }
})

test('a lost fresh acceptance resumes its own task before considering an older completed preview', async t => {
  let starts = 0, previews = 0, freshRequestId = ''
  const revised = { ...taskCandidate, scenes: taskCandidate.scenes.map(scene => ({ ...scene, shots: scene.shots.map(shot => ({ ...shot, title: '新任务草稿' })) })) }
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json({ ...context, planning_task_version: 1 })
    if (path.endsWith('/tasks/lookup')) return Response.json({ task: null })
    if (path.endsWith('/preview')) { previews++; return Response.json({ preview: previews === 1 ? null : draft }) }
    if (path.endsWith('/tasks')) {
      if (++starts === 1) return Response.json({ ...taskSnapshot, status: 'succeeded', stage: 'completed',
        result: { ...draft, directing_review: { status: 'passed', review_id: 'current-review', repaired: false, issues: [] } } })
      freshRequestId = JSON.parse(String(options?.body)).request_id
      throw new TypeError('acceptance response lost')
    }
    if (freshRequestId && path.endsWith(`/${freshRequestId}`)) return Response.json({ ...taskSnapshot, id: freshRequestId,
      status: 'failed', can_resume: true, candidate: revised, error: { message: '复核连接中断', stage: 'reviewing' } })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    await act(async () => button('重新规划').click())
    await act(async () => button('放弃草稿').click())
    assert.ok(freshRequestId)
    await act(async () => button('继续规划').click())
    assert.match(document.querySelector('.storyboard-planner-preview')!.textContent!, /新任务草稿/)
    assert.equal(button('继续规划').disabled, false)
    assert.equal(starts, 2)
    assert.equal(previews, 1)
  } finally { await view.destroy() }
})

test('reopening before acceptance only queries the remembered request and keeps its identity for retry', async t => {
  let starts = 0, lookups = 0, previews = 0, requestId = '', queried = 0
  let rejectStart!: (issue: Error) => void
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json({ ...context, planning_task_version: 1 })
    if (path.endsWith('/tasks/lookup')) { lookups++; return Response.json({ task: null }) }
    if (path.endsWith('/preview')) { previews++; return Response.json({ preview: null }) }
    if (path.endsWith('/tasks')) {
      starts++
      const id = JSON.parse(String(options?.body)).request_id
      if (starts === 1) {
        requestId = id
        return new Promise<Response>((_resolve, reject) => { rejectStart = reject })
      }
      assert.equal(id, requestId)
      return Response.json({ ...taskSnapshot, id: requestId, status: 'failed', can_resume: true,
        error: { stage: 'reviewing', message: '复核中断' } })
    }
    if (requestId && path.endsWith(`/${requestId}`)) {
      queried++
      return Response.json({ detail: '尚未接受' }, { status: 404 })
    }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    assert.ok(requestId)
    await act(async () => button('关闭').click())
    await view.render(false)
    await act(async () => rejectStart(new TypeError('acceptance response lost')))
    await view.render(true)
    assert.match(document.querySelector('[role="alert"]')!.textContent!, /启动结果尚未确认/)
    assert.equal(queried, 1)
    assert.equal(lookups, 1); assert.equal(previews, 1); assert.equal(starts, 1)
    await act(async () => button('继续规划').click())
    assert.equal(starts, 2)
    assert.equal(lookups, 1); assert.equal(previews, 1)
    assert.equal(button('继续规划').disabled, false)
  } finally { await view.destroy() }
})


test('a complete no-action inconclusive candidate can be saved and edits still require a fresh receipt', async t => {
  let reviews = 0
  mockPlanningFetch(t, async url => {
    if (String(url).endsWith('/context')) return Response.json(context)
    if (String(url).endsWith('/plan')) return Response.json({ ...draft, directing_review: { status: 'review_inconclusive_no_action', review_id: 'inconclusive-review', repaired: false, issues: [], error: { code: 'review_unavailable', message: '复查连接中断' } } })
    if (String(url).endsWith('/review')) { reviews++; return Response.json(acceptedReview) }
    throw new Error(`Unexpected ${url}`)
  }, true)
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    assert.match(document.body.textContent!, /独立评审未得出结论（无结论），且没有待处理问题；可以保存草稿/)
    assert.equal((document.querySelector('fieldset.storyboard-planner-preview') as HTMLFieldSetElement).disabled, false)
    assert.equal(button('保存分镜方案').disabled, false)
    await fillTextarea('镜头描述', '完整候选人工修改'); assert.equal(button('保存分镜方案').disabled, true)
    await act(async () => button('复查当前草稿').click()); assert.equal(reviews, 1)
    assert.equal(button('保存分镜方案').disabled, false)
  } finally { await view.destroy() }
})

test('unconfirmed director review requires consent before starting another model request', async t => {
  let reviews = 0
  mockPlanningFetch(t, async url => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/plan')) return Response.json({ ...draft, directing_review: { status: 'review_inconclusive_no_action', review_id: 'pending-review',
      repaired: false, issues: [], error: { code: 'structured_initial_delivery_pending', message: '导演复核尚未收到结果' } } })
    if (path.endsWith('/review')) { reviews++; return Response.json(acceptedReview) }
    throw new Error(`Unexpected ${url}`)
  }, true)
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    assert.equal(button('保存分镜方案').disabled, false)
    await act(async () => button('发起新的复核').click())
    assert.match(document.body.textContent!, /可能产生额外用量/)
    await act(async () => button('返回草稿').click())
    assert.equal(reviews, 0)
    await act(async () => button('发起新的复核').click())
    await act(async () => button('发起新复核').click())
    assert.equal(reviews, 1)
    assert.equal(button('保存分镜方案').disabled, false)
  } finally { await view.destroy() }
})

test('invalid review evidence with issues keeps an explicit save-draft path while confirmed errors stay blocked', async t => {
  const issue = { code: 'action_mismatch', scene_id: 'scene', shot_index: 0, related_scene_id: null, related_shot_index: null,
    severity: 'error', message: '动作起点需要人工确认', evidence: '引用未能校验', repair: '复核来源后再决定是否调整' }
  const inconclusive = { status: 'review_inconclusive_needs_user', review_id: 'invalid-evidence-review', repaired: false, issues: [issue],
    error: { code: 'storyboard_review_invalid', message: '复核证据无效' } }
  mockPlanningFetch(t, async url => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/plan')) return Response.json({ ...draft, directing_review: inconclusive })
    if (path.endsWith('/review')) return Response.json(acceptedReview)
    throw new Error(`Unexpected ${url}`)
  })
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    assert.match(document.body.textContent!, /独立评审未得出结论（无结论），存在待确认问题；草稿已保留，可以保存草稿或稍后复核/)
    assert.match(document.body.textContent!, /动作起点需要人工确认/)
    assert.equal(button('保存分镜方案').disabled, false)
    assert.equal([...document.querySelectorAll('button')].some(item => item.textContent === '仅修复已确认问题'), false)
  } finally { await view.destroy() }
})

test('canvas mode saves an inconclusive issue draft separately and blocks direct canvas import', async t => {
  const issue = { code: 'action_mismatch', scene_id: 'scene', shot_index: 0, related_scene_id: null, related_shot_index: null,
    severity: 'error', message: '动作起点需要人工确认', evidence: '引用未能校验', repair: '复核来源后再决定是否调整' }
  const requests: Array<{ path: string; body: any }> = []
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/plan')) return Response.json({ ...draft, directing_review: { status: 'review_inconclusive_needs_user', review_id: 'invalid-evidence-review', repaired: false, issues: [issue],
      error: { code: 'storyboard_review_invalid', message: '复核证据无效' } } })
    if (path.endsWith('/commit')) return Response.json({ scene_ids: ['scene'], shots: [], visual_profiles: [], shot_visual_bindings: [], created_profiles: 0, created_shots: 1 })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'canvas' })
  try {
    await act(async () => button('开始规划').click())
    assert.equal(button('加入画布').disabled, true)
    assert.equal(button('保存草稿，稍后复核').disabled, false)
    await act(async () => button('保存草稿，稍后复核').click())
    const commit = requests.find(request => request.path.endsWith('/commit'))
    assert.ok(commit)
    assert.equal(commit.body.save_only, true)
    assert.equal(requests.some(request => request.path.endsWith('/canvas')), false)
  } finally { await view.destroy() }
})

test('confirmed storyboard issues retain evidence after edits and targeted repair uses the current receipt', async t => {
  const issue = { code: 'state_conflict', scene_id: 'scene', shot_index: 0, related_scene_id: null, related_shot_index: null,
    severity: 'error', message: '起止状态不一致', evidence: '首帧站立，动作却从坐下开始', repair: '统一开始状态' }
  const report = { status: 'needs_work', repaired: false, review_id: 'confirmed-review', issues: [issue] }
  const requests: Array<{ path: string; body: any }> = []
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/plan')) return Response.json({ ...draft, directing_review: report })
    if (path.endsWith('/review')) return Response.json(report)
    if (path.endsWith('/repair')) return Response.json({ scenes: draft.scenes, directing_review: acceptedReview })
    throw new Error(`Unexpected ${path}`)
  }, true)
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click()); assert.equal(button('保存分镜方案').disabled, true)
    assert.match(document.body.textContent!, /首帧站立，动作却从坐下开始/)
    await fillTextarea('镜头描述', '先站立，再转身')
    assert.match(document.body.textContent!, /首帧站立，动作却从坐下开始/)
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '仅修复已确认问题'), false, 'an edited candidate cannot reuse the previous repair approval')
    await act(async () => button('复查当前草稿').click()); await act(async () => button('仅修复已确认问题').click())
    const repair = requests.find(request => request.path.endsWith('/repair'))!
    assert.equal(repair.body.review_id, 'confirmed-review'); assert.equal(repair.body.scenes[0].shots[0].prompt, '先站立，再转身')
    assert.equal(requests.filter(request => request.path.endsWith('/plan')).length, 1)
    assert.equal(button('保存分镜方案').disabled, false)
  } finally { await view.destroy() }
})


test('repeated problems disable paid repair until an edited candidate receives a new review', async t => {
  const stopped = { status: 'needs_work', repaired: true, review_id: 'stopped-review', issues: [],
    error: { code: 'storyboard_repeated_issues', message: '相同问题仍存在，已停止重复模型请求。请修改后复查。' } }
  const fresh = { status: 'needs_work', repaired: false, review_id: 'fresh-review', issues: [] }
  let repairs = 0, reviews = 0
  mockPlanningFetch(t, async url => {
    if (String(url).endsWith('/context')) return Response.json(context)
    if (String(url).endsWith('/plan')) return Response.json({ ...draft, directing_review: stopped })
    if (String(url).endsWith('/review')) { reviews++; return Response.json(fresh) }
    if (String(url).endsWith('/repair')) { repairs++; return Response.json({ scenes: draft.scenes, directing_review: acceptedReview }) }
    throw new Error(`Unexpected ${url}`)
  }, true)
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    assert.match(document.body.textContent!, /相同问题仍存在，已停止重复模型请求/)
    assert.equal(button('仅修复已确认问题').disabled, true); assert.equal(button('保存分镜方案').disabled, true)
    assert.equal(button('复查当前草稿').disabled, false)
    await fillTextarea('镜头描述', '人物保持站定，仅转头反应')
    assert.doesNotMatch(document.body.textContent!, /相同问题仍存在，已停止重复模型请求/)
    await act(async () => button('复查当前草稿').click())
    assert.equal(reviews, 1); assert.equal(button('仅修复已确认问题').disabled, false)
    await act(async () => button('仅修复已确认问题').click()); assert.equal(repairs, 1)
    assert.equal(button('保存分镜方案').disabled, false)
  } finally { await view.destroy() }
})


test('two review clicks in one render dispatch only one review request', async t => {
  let reviews = 0, finish!: (response: Response) => void
  mockPlanningFetch(t, async url => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/plan')) return Response.json(draft)
    if (path.endsWith('/review')) { reviews++; return new Promise<Response>(resolve => { finish = resolve }) }
    throw new Error(`Unexpected ${path}`)
  }, true)
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    const review = button('复查当前草稿')
    await act(async () => { review.click(); review.click() })
    assert.equal(reviews, 1)
    await act(async () => finish(Response.json(acceptedReview)))
  } finally { await view.destroy() }
})


test('outline relation failure shows scene heading and keeps technical coordinates collapsed', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json({ ...context, planning_task_version: 1 })
    if (path.endsWith('/preview')) return Response.json({ preview: null })
    if (path.endsWith('/tasks/lookup')) return Response.json({ task: null })
    if (!path.endsWith('/tasks')) throw new Error(`Unexpected ${path}`)
    return Response.json({ ...taskSnapshot, candidate: undefined, status: 'failed', stage: 'reviewing', can_resume: false,
      outline_checkpoint: { validated: true, scenes: [{ scene_id: 'scene', shot_count: 5, scene_duration: 30, shot_duration_sum: 30 }] },
      error: { message: '关联字段的一次受限纠正未通过；原报告和大纲已保留，停止重复请求。',
        code: 'storyboard_outline_relation_correction_failed', scene_id: 'scene', related_scene_id: 'scene', related_shot_index: 3,
        field_path: 'issues[1].related_shot_index', diagnostics: 'original evidence retained' } })
  })
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    const error = document.querySelector('.storyboard-planner-error')!
    assert.ok(error)
    const disclosure = error.querySelector('.storyboard-planner-error-details')!
    assert.ok(disclosure)
    const toggle = disclosure.querySelector('button')!
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    const inline = error.cloneNode(true) as HTMLElement
    inline.querySelector('.storyboard-planner-error-details')?.remove()
    assert.match(inline.textContent!, /车站.*第 2 条复核问题.*模型关联镜头 4/)
    assert.doesNotMatch(inline.textContent!, /issues\[1\]|related_shot_index/)
    assert.match(disclosure.textContent!, /issues\[1\]\.related_shot_index/)
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '继续规划'), false)
    await act(async () => toggle.click())
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  } finally { await view.destroy() }
})


test('a stopped structural patch offers explicit replanning without a misleading continue action', async t => {
  let starts = 0
  t.mock.method(globalThis, 'fetch', async url => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json({ ...context, planning_task_version: 1 })
    if (path.endsWith('/preview')) return Response.json({ preview: null })
    if (path.endsWith('/tasks/lookup')) return Response.json({ task: null })
    if (!path.endsWith('/tasks')) throw new Error(`Unexpected ${path}`)
    starts++
    return Response.json({ ...taskSnapshot, candidate: undefined, status: 'failed', stage: 'generating', can_resume: false,
      error: { message: '结构修复未采用，原回答和补丁已保留', failure_type: 'invalid_business',
        code: 'structural_validator_outside_targets', field_path: '$.scenes[0].title' } })
  })
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    assert.equal(starts, 1)
    assert.ok(button('重新规划'))
    assert.equal([...document.querySelectorAll('button')].some(node => node.textContent === '继续规划'), false)
    await view.render(); assert.equal(starts, 1)
  } finally { await view.destroy() }
})


test('dccd canvas reference failure keeps long diagnostics collapsed and footer actions reachable', async t => {
  const diagnostics = Array.from({ length: 24 }, (_, index) => `$.profiles[${index % 8}].name：缺少目录字段，请核对身份。`).join('\n')
  const longError = '无法安全定位一次局部纠正目标；已保留完整回答，未重发全文。原因：' + diagnostics
  const raw = '```json\n{"profiles":[{"category":"prop","name_zh":"测试物件"}]}\n```'
  const paths: string[] = []
  mockPlanningFetch(t, async url => {
    const path = String(url); paths.push(path)
    if (path.endsWith('/context')) return Response.json({ ...referenceContext, scenes: [{ ...scene, planned: true, shot_count: 1, material_count: 0 }],
      existing_shots: [{ ...savedShot, scene_id: 'scene' }] })
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: ['scene'], needs_analysis: ['scene'] })
    if (path.endsWith('/prepare')) return Response.json({ detail: longError, code: 'model_field_contract', raw_output: raw, diagnostics }, { status: 422 })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ project: { ...detail, id: 'dccd-isolated-ui' } })
  try {
    await act(async () => button('加入画布').click())
    const summary = document.querySelector('.storyboard-planner-error-message > span')!.textContent!
    assert.ok(summary.length < 220, `summary has ${summary.length} characters`)
    assert.ok(!summary.includes('$.profiles['))
    assert.match(summary, /保留|保存/)
    const disclosure = button('查看错误详情')
    assert.equal(disclosure.getAttribute('aria-expanded'), 'false')
    const actions = document.querySelector('.storyboard-planner-actions')!
    assert.ok(actions.querySelector('button'))
    assert.equal(actions.closest('.storyboard-planner-scroll'), null)
    assert.equal(button('加入画布').disabled, false)
    await act(() => disclosure.click())
    const details = document.querySelector('.storyboard-planner-error-details')!
    assert.equal(details.querySelectorAll('pre')[0].textContent, diagnostics)
    assert.equal(details.querySelectorAll('pre')[1].textContent, raw)
    assert.equal(button('加入画布').disabled, false)
    assert.equal(paths.some(path => /\/(commit|canvas)$/.test(path)), false)
  } finally { await view.destroy() }
})

test('historical visual conflicts block repeated preparation until model or reference input changes', async t => {
  let prepares = 0
  mockPlanningFetch(t, async url => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json({ ...referenceContext, scenes: [{ ...scene, planned: true, shot_count: 1, material_count: 0 }], existing_shots: [{ ...savedShot, scene_id: 'scene' }] })
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: ['scene'], needs_analysis: ['scene'] })
    if (path.endsWith('/prepare')) { prepares++; return Response.json({ message: '档案 LOOK 的历史候选需要处理', code: 'visual_profile_history_action_required', retryable: false,
      recovery: { kind: 'review_candidate' }, diagnostics: '{"unit":"LOOK"}' }, { status: 409 }) }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ project: { ...detail, id: '922-history-isolated-ui' } })
  try {
    await act(async () => button('加入画布').click())
    assert.equal(prepares, 1)
    assert.equal(button('加入画布').disabled, true)
    assert.doesNotMatch(document.querySelector('[role="alert"]')!.textContent!, /可重试/)
    assert.match(document.body.textContent!, /先处理保留的参考档案/)
    await act(async () => button('加入画布').click())
    assert.equal(prepares, 1)
    await act(async () => button('刷新资料').click())
    assert.equal(button('加入画布').disabled, true, 'refreshing unchanged sources does not unlock the same failed input')
    await chooseSkill('visual_assets', '__base__')
    assert.equal(button('加入画布').disabled, false, 'explicit reference input change permits backend revalidation')
  } finally { await view.destroy() }
})

test('a first draft shows rule and outline review without claiming a finished-draft pass', async t => {
  const credential = 'draft-credential', reviewBodies: any[] = []
  const notReviewed = { ...draft, plan_credential_id: credential,
    directing_review: { status: 'not_reviewed', review_id: credential, repaired: false, issues: [], content_signature: 'b'.repeat(64),
      rules_passed: true, outline_reviewed: true, outline_issues: 0, independent_review: 'not_performed' } }
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/plan')) return Response.json(notReviewed)
    if (path.endsWith('/review')) { reviewBodies.push(JSON.parse(String(init?.body))); return Response.json(acceptedReview) }
    throw new Error(`Unexpected ${path}`)
  }, true)
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    const basis = document.querySelector('.storyboard-planner-review-basis')!
    assert.equal(basis.getAttribute('data-review-status'), 'not_reviewed')
    assert.match(basis.textContent!, /成稿规则通过/)
    assert.match(basis.textContent!, /大纲已独立审查/)
    assert.match(basis.textContent!, /成稿独立评审未进行/)
    assert.match(document.body.textContent!, /成稿的独立导演评审尚未进行/)
    assert.doesNotMatch(document.body.textContent!, /导演复核通过/)
    assert.equal(button('保存分镜方案').disabled, false)
    await act(async () => { button('复查当前草稿').click(); await new Promise(resolve => setTimeout(resolve, 10)) })
    assert.equal(reviewBodies[0].plan_credential_id, credential)
    assert.equal(button('保存分镜方案').disabled, false)
  } finally { await view.destroy() }
})

test('an inconclusive finished-draft review is shown as no conclusion, not as unreviewed', async t => {
  mockPlanningFetch(t, async url => {
    const path = String(url)
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/plan')) return Response.json({ ...draft, plan_credential_id: 'review-credential',
      directing_review: { status: 'review_inconclusive_no_action', review_id: 'review-credential', repaired: false, issues: [],
        content_signature: 'b'.repeat(64), rules_passed: true, outline_reviewed: true, independent_review: 'inconclusive',
        error: { code: 'review_unavailable', message: '复查连接中断' } } })
    throw new Error(`Unexpected ${path}`)
  }, true)
  const view = await mount({ intent: 'plan' })
  try {
    await act(async () => button('开始规划').click())
    const basis = document.querySelector('.storyboard-planner-review-basis')!
    assert.equal(basis.getAttribute('data-review-status'), 'review_inconclusive_no_action')
    assert.match(basis.textContent!, /成稿独立评审无结论/)
    assert.doesNotMatch(basis.textContent!, /未进行/)
    assert.match(document.body.textContent!, /独立评审未得出结论（无结论）/)
    assert.equal(button('保存分镜方案').disabled, false)
  } finally { await view.destroy() }
})

test('saved storyboard handoff tells the author when the original target was not verified', async t => {
  const notices: string[] = []
  const judgment = { status: 'legacy_unverified' as const, reason: '历史分镜没有原始目标凭据，按当前已保存镜头继续制作。',
    mode: null, duration_mode: null, target_duration: null, scene_ids: ['saved-scene'], shot_ids: ['saved-shot'], credential_id: null, review_status: null }
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body))
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: [], needs_analysis: [] })
    if (path.endsWith('/context')) return Response.json({ ...context, scenes: [{ ...savedScene, shot_count: 1, material_count: 1, planned: true, needs_replan: false }], existing_shots: [savedShot] })
    if (path.endsWith('/canvas')) return Response.json({ ...emptyCanvas, scene_ids: body.scene_ids, plan_acceptance: judgment })
    throw new Error(`Unexpected ${path}`)
  })
  const project = { ...detail, script: { ...detail.script, scenes: [savedScene] } } as ProjectDetail
  const view = await mount({ project, initialSceneIds: ['saved-scene'], models: [], notice: message => notices.push(message) })
  try {
    await act(async () => button('加入画布').click())
    assert.ok(notices.some(message => /历史分镜没有原始目标凭据|历史分镜没有原始目标验收记录/.test(message)))
    assert.ok(notices.every(message => !/已通过独立评审|独立评审已通过|导演复核通过/.test(message)))
  } finally { await view.destroy() }
})

test('a verified saved handoff names unreviewed scenes and manual shots from scene judgments', async t => {
  const notices: string[] = []
  const judgment = { status: 'verified' as const, reason: '按提交时的原始目标复验通过', mode: 'update', duration_mode: 'preserve',
    target_duration: 10, scene_ids: ['saved-scene'], shot_ids: ['saved-shot'], credential_id: 'credential', review_status: null as null,
    scene_judgments: [{ scene_id: 'saved-scene', status: 'verified' as const, credential_id: 'credential', review_status: null as null,
      mode: 'update' as const, duration_mode: 'preserve' as const, target_duration: 10, shot_ids: ['saved-shot'], unreviewed_shot_ids: ['manual-shot'] }] }
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body))
    if (path.endsWith('/check')) return Response.json({ signature, scene_ids: [], needs_analysis: [] })
    if (path.endsWith('/context')) return Response.json({ ...context, scenes: [{ ...savedScene, shot_count: 1, material_count: 1, planned: true, needs_replan: false }], existing_shots: [savedShot] })
    if (path.endsWith('/canvas')) return Response.json({ ...emptyCanvas, scene_ids: body.scene_ids, plan_acceptance: judgment })
    throw new Error(`Unexpected ${path}`)
  })
  const project = { ...detail, script: { ...detail.script, scenes: [savedScene] } } as ProjectDetail
  const view = await mount({ project, initialSceneIds: ['saved-scene'], models: [], notice: message => notices.push(message) })
  try {
    await act(async () => button('加入画布').click())
    const message = notices.find(item => /分镜已按原始目标复验/.test(item))!
    assert.ok(message)
    assert.match(message, /已有场次/)
    assert.match(message, /已保存的镜头|manual-s/)
    assert.doesNotMatch(message, /独立评审通过|导演复核通过/)
  } finally { await view.destroy() }
})

test('an expired credential restores the editable draft and requires explicit review without auto-planning', async t => {
  const requests: string[] = [], notices: string[] = []
  const issue = { code: 'action_mismatch', scene_id: 'scene', shot_index: 0, related_scene_id: null, related_shot_index: null,
    severity: 'error', message: '待修复问题', evidence: '人物转身', repair: '调整动作' }
  const stale = { ...draft, plan_credential_id: 'stale-credential', directing_review: { status: 'edited', review_id: undefined,
    repaired: false, issues: [issue], content_signature: 'b'.repeat(64), rules_passed: true, outline_reviewed: true,
    independent_review: 'invalidated', error: { code: 'storyboard_credential_expired', message: '模型配置已变更' } } }
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url); requests.push(path)
    if (path.endsWith('/canvas/recovery')) return Response.json({ signature, scene_ids: ['scene'] })
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/preview')) return Response.json({ preview: stale })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'plan', notice: message => notices.push(message) })
  try {
    await act(async () => button('开始规划').click())
    assert.equal(requests.some(path => path.endsWith('/plan')), false, 'an expired preview never starts paid planning')
    assert.ok(requests.some(path => path.endsWith('/preview')))
    assert.match(document.body.textContent!, /复核凭据已过期/)
    assert.match(document.body.textContent!, /待修复问题/)
    assert.match(document.body.textContent!, /当前草稿尚未完成复核，请先复查后保存/)
    const field = document.querySelector<HTMLTextAreaElement>('.storyboard-planner-preview textarea')!
    assert.equal(field.readOnly, false)
    assert.equal(button('保存分镜方案').disabled, true)
    assert.equal(button('复查当前草稿').disabled, false)
    assert.ok(notices.some(message => /复核凭据已过期/.test(message)))
  } finally { await view.destroy() }
})

test('canvas mode no-action inconclusive has a save-only path and blocks the doomed direct import', async t => {
  const requests: Array<{ path: string; body: any }> = []
  mockPlanningFetch(t, async (url, init) => {
    const path = String(url), body = JSON.parse(String(init?.body)); requests.push({ path, body })
    if (path.endsWith('/context')) return Response.json(context)
    if (path.endsWith('/plan')) return Response.json({ ...draft, directing_review: { status: 'review_inconclusive_no_action', review_id: 'no-action-review', repaired: false, issues: [],
      error: { code: 'review_unavailable', message: '复查连接中断' } } })
    if (path.endsWith('/commit')) return Response.json({ scene_ids: ['scene'], shots: [], visual_profiles: [], shot_visual_bindings: [], created_profiles: 0, created_shots: 1 })
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount({ intent: 'canvas' })
  try {
    await act(async () => button('开始规划').click())
    assert.match(document.body.textContent!, /独立评审未得出结论（无结论），且没有待处理问题；可以保存草稿/)
    assert.equal(button('加入画布').disabled, true)
    assert.equal(button('保存草稿，稍后复核').disabled, false)
    await act(async () => button('保存草稿，稍后复核').click())
    const commit = requests.find(request => request.path.endsWith('/commit'))!
    assert.equal(commit.body.save_only, true)
    assert.equal(commit.body.directing_review, undefined)
    assert.equal(requests.some(request => request.path.endsWith('/canvas')), false)
  } finally { await view.destroy() }
})
