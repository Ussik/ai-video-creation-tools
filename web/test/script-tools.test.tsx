import assert from 'node:assert/strict'
import { register } from 'node:module'
import { after, test } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { MantineProvider } from '@mantine/core'
import type { Model, Provider, ProjectDetail } from '../src/shared/api/api'
import { editedToolDraft, toolDraftArtifacts, toolDraftScenes, toolDraftStage, toolDraftOutcome, documentChangePreview, type ScriptToolDraft } from '../src/features/script/script-tools'
import { directorStageContext, outlineGenerationIssue } from '../src/features/script/script-workflow'
import { activeReplyChoice, replyClassificationVersion } from '../src/features/script/script-reply'
import { directorStreamIdleTimeoutMs, directorStreamTotalTimeoutMs } from '@video-studio/shared/script/script-stream-policy'
import type { ScriptCreationState, CreationNextStep } from '@video-studio/shared/script/script-creation-state-types'
import { scriptStageArtifacts, scriptArtifactLabels } from '@video-studio/shared/script/script-stage-content'
import { creativeReviewCategories, documentFindingLabels } from '@video-studio/shared/script/script-quality'
import { episodeSceneInsertionIndexes } from '@video-studio/shared/script/episode-scene-coverage'
import { skillStageOptions } from '../src/shared/api/skills-api'
register(`data:text/javascript,${encodeURIComponent(`export async function load(url, context, nextLoad) { return url.endsWith('.css') ? { format: 'module', source: '', shortCircuit: true } : nextLoad(url, context) }`)}`, import.meta.url)
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
for (const key of ['window', 'document', 'navigator', 'Node', 'Document', 'HTMLElement', 'Element', 'ShadowRoot', 'Event', 'MouseEvent']) Object.defineProperty(globalThis, key, { configurable: true, value: (dom.window as unknown as Record<string, unknown>)[key] })
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window) })
Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) })
Object.defineProperty(globalThis, 'ResizeObserver', { value: class { observe() {} unobserve() {} disconnect() {} } })
dom.window.HTMLElement.prototype.scrollTo = () => {}
dom.window.HTMLElement.prototype.scrollIntoView = () => {}
const { default: ScriptDirectorPanel } = await import('../src/features/script/ScriptDirectorPanel')
const { createRoot } = await import('react-dom/client')
after(() => dom.window.close())
const doc = { id: 'character-doc', project_id: 'project-tools', artifact_type: 'characters' as const, episode_number: 0, title: '全剧人物设定', content: '# 林晚\n身份待定。\n# 陈默\n外科医生。', status: 'ready', position: 0 }
const detail = { id: 'project-tools', name: '对话工具测试', brief: '', ratio: '9:16', script: { outline: '大纲已保存', characters: doc.content, scenes: [], artifacts: [doc], generation_options: {} }, shots: [], jobs: [], assets: [], asset_tasks: [] } as unknown as ProjectDetail
const model = { id: 'text-model', provider_id: 'provider', name: '文本模型', remote_id: 'test', modality: 'text', protocol: 'chat_completions', enabled: true, settings: {} } as Model
const provider = { id: 'provider', name: '提供商', enabled: true, adapter: 'http' } as Provider
const draft: ScriptToolDraft = { id: 'draft-1', version: 'version-1', kind: 'patch', summary: '补齐林晚职业', status: 'pending', documents: [{ ...doc, version: 'doc-version', original_content: doc.content, content: doc.content.replace('身份待定。', '调查记者。'), replacements: [{ find: '身份待定。', replace: '调查记者。', reason: '创作者确认' }] }] }
function revisionDraft(ready = false): ScriptToolDraft {
  return { ...draft, revision_task: { id: 'revision-task-1', summary: '补齐全剧待定设定', scope: 'all_documents', source_text: '全部由模型补齐', created_at: '2026-10-09', updated_at: '2026-10-09', status: ready ? 'ready' : 'in_progress', batches: 2,
    documents: [{ id: doc.id, title: doc.title, source_version: 'doc-version', status: ready ? 'verified' : 'revised', note: ready ? '设定一致' : '需要核对全文' }], references: [], decisions: [{ topic: '林晚职业', choice: '调查记者', reason: '推动调查主线' }] } }
}
const stream = (value: object) => new Response(`data: ${JSON.stringify({ type: 'done', ...value })}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
function button(text: string) { const node = [...document.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent === text || item.getAttribute('aria-label') === text); assert.ok(node, text); return node }
async function mount(projectDetail = detail, preserveDraft = false, sourceDocument: unknown = null, initialStageRequest?: import('../src/features/script/script-workflow').WorkflowRequest, refreshProject?: () => ProjectDetail) {
  const mockedFetch = globalThis.fetch
  const fixtureFetch: typeof fetch = async (...args) => String(args[0]).endsWith('/skills/defaults')
    ? Response.json({ policies: skillStageOptions.map(({ value: stage, label }) => ({ stage, label, primary_id: null, auxiliary_ids: [], source: 'global', warning: '', skills: [] })) })
    : String(args[0]).endsWith('/script/source') ? Response.json(sourceDocument)
    : mockedFetch(...args)
  globalThis.fetch = fixtureFetch
  for (const key of ['script-director-conversations:project-tools', 'script-director-draft:project-tools', 'script-director-composer:project-tools']) {
    if (!preserveDraft || key !== 'script-director-draft:project-tools') dom.window.localStorage.removeItem(key)
  }
  dom.window.localStorage.setItem('script-director-model:project-tools', model.id)
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  const render = (next = projectDetail) => root.render(<MantineProvider env="test"><ScriptDirectorPanel detail={next} models={[model]} providers={[provider]} initialStageRequest={initialStageRequest} openRequestId={initialStageRequest ? 1 : undefined} onRefresh={async () => { if (refreshProject) render(refreshProject()) }} onClose={() => {}} onOpenModels={() => {}} onNotice={() => {}} /></MantineProvider>)
  await act(async () => render())
  return { container, destroy: async () => { await act(() => root.unmount()); container.remove(); if (globalThis.fetch === fixtureFetch) globalThis.fetch = mockedFetch } }
}
function setInput(selector: string, value: string) { const field = document.querySelector<HTMLTextAreaElement>(selector)!; Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value); field.dispatchEvent(new dom.window.Event('input', { bubbles: true })) }
async function openDoc() { await act(() => button('对话工具').click()); await act(() => button('项目文档 · 2').click()); await act(() => button('阅读文档：全剧人物设定').click()) }
async function openHeaderTool(label: string) {
  await act(() => button('更多剧本工具').click())
  const item = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(node => node.textContent === label || node.getAttribute('aria-label') === label)
  assert.ok(item, `header tool: ${label}`)
  await act(() => item.click())
}

test('episode integrity / show original positions, resolve in place, require explicit review for free prose', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scenes = ['门口', '院子', '里屋'].map((heading, i) => ({
    heading, location: '', time_of_day: '', characters: '', action: `林舟走进${heading}。`, dialogue: '', narration: '',
    duration: 10, source_scene_id: i === 0 ? 'old-id' : undefined,
  }))
  const content = scenes.map((s, i) => `第${i + 1}场 ${s.heading}\n${s.action}`).join('\n')
  let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'regenerate', episode_number: 1 },
    artifacts: [{ title: '第1集', artifact_type: 'episode_script', content }], scenes: [scenes[0]!, scenes[2]!],
    scene_issues: [{ index: 1, raw: { ...scenes[1], heading: ' ', source_scene_id: null }, problems: [{ field: 'heading', message: '标题不能为空' }] }] }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const confirmations: (boolean | undefined)[] = []
  function render(draft: Candidate) {
    state = draft
    root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
      onChange={render} onSave={value => confirmations.push(value)} onClose={() => {}} /></MantineProvider>)
  }
  try {
    await act(() => render(state))
    assert.equal(button('确认保存').disabled, true)
    assert.match(container.textContent!, /第 2 场 · 标题不能为空/)
    await act(() => button('查看分场').click())
    assert.deepEqual(Array.from(container.querySelectorAll('.sd-scene-number'), n => n.textContent), ['01', '02', '03'])
    assert.match(container.querySelector('pre')!.textContent!, /林舟走进院子/)
    await act(() => button('编辑').click())
    const heading = container.querySelector('.sd-scene:nth-child(2) input')!
    await act(() => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(heading, '院子')
      heading.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    await act(() => button('补全此场').click())
    assert.deepEqual(state.scenes.map(s => s.heading), ['门口', '院子', '里屋'])
    assert.deepEqual(state.scenes.map(s => s.source_scene_id), ['old-id', undefined, undefined])
    assert.match(container.textContent!, /3 场 · 新增 2 场 · 30 秒/)
    await act(() => button('确认保存').click())
    await act(() => render({ ...state, artifacts: [{ ...state.artifacts[0]!, content: '连续手改正文' }] }))
    await act(() => button('已核对分场，确认保存').click())
    assert.deepEqual(confirmations, [false, true])
  } finally {
    await act(() => root.unmount())
    container.remove()
  }
})

test('episode integrity / null, empty, extra-field and zero-duration slots render and stay editable in place', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scene = (heading: string) => ({ heading, location: '', time_of_day: '', characters: '', action: `林舟走进${heading}。`, dialogue: '', narration: '', duration: 10 })
  const issues = [
    { index: 0, raw: null, problems: [{ field: '', message: '场次必须为对象' }] },
    { index: 1, raw: {}, problems: [{ field: 'heading', message: '标题不能为空' }] },
    { index: 2, raw: { ...scene('额外字段'), unexpected: true }, problems: [{ field: '', message: '包含未知字段' }] },
    { index: 3, raw: { ...scene('零时长'), duration: 0 }, problems: [{ field: 'duration', message: '时长须为正整数' }] },
  ]
  const state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', episode_number: 1 },
    artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: '连续正文' }], scenes: [scene('门口'), scene('院子')], scene_issues: issues }
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  try {
    await act(() => root.render(<MantineProvider env="test"><Review draft={state} busy={false} saved={false} saving={false}
      onChange={() => {}} onSave={() => {}} onClose={() => {}} /></MantineProvider>))
    await act(() => button('查看分场').click())
    assert.deepEqual(Array.from(container.querySelectorAll('.sd-scene-number'), n => n.textContent), ['01', '02', '03', '04', '05', '06'])
    assert.match(container.querySelector('.sd-scene:nth-child(1) pre')!.textContent!, /null/)
    assert.match(container.querySelector('.sd-scene:nth-child(2) pre')!.textContent!, /\{\}/)
    assert.match(container.querySelector('.sd-scene:nth-child(3) pre')!.textContent!, /unexpected/)
    assert.equal(button('编辑').disabled, false)
    await act(() => button('编辑').click())
    for (const slot of [1, 2, 3, 4]) assert.ok(container.querySelector(`.sd-scene:nth-child(${slot}) input`), `slot ${slot} keeps an editable heading`)
    assert.equal([...container.querySelectorAll<HTMLButtonElement>('button')].filter(node => node.textContent === '补全此场').length, 4)
  } finally {
    await act(() => root.unmount())
    container.remove()
  }
})

test('episode identity review blocks confirmation and exposes an explicit old-scene id field', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scene = { heading: '甲', location: '', time_of_day: '', characters: '', action: '甲动作。', dialogue: '', narration: '', duration: 10 }
  let rechecks = 0
  let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'supplement', episode_number: 1 },
    artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: '手写正文没有分场标记。' }], scenes: [scene],
    tool_draft: { id: 'draft', version: 'v1', kind: 'create', summary: '补齐全集', status: 'pending', documents: [],
      workflow: { stage: 'episode', operation: 'supplement', episode_number: 1, artifacts: [{ artifact_type: 'episode_script', title: '第1集', content: '手写正文没有分场标记。' }], scenes: [scene] },
      identity_review: [{ scene_index: 0, message: '第 1 场无法唯一确认对应旧场', candidates: [{ id: 'old-1', heading: '甲' }] }] } }
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  const render = (draft: Candidate) => { state = draft; root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
    onChange={render} onSave={() => {}} onRecheck={() => { rechecks++ }} onClose={() => {}} /></MantineProvider>) }
  try {
    await act(() => render(state))
    assert.equal(button('先核对分场身份').disabled, true)
    await act(() => button('查看分场').click())
    await act(() => button('编辑').click())
    const field = container.querySelector<HTMLInputElement>('input[aria-label="第1场对应旧场"]')!
    assert.ok(field)
    await act(() => button('重新核对分场身份').click())
    assert.equal(rechecks, 1)
    await act(() => render({ ...state, identity_review: [] }))
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.includes('确认保存'))!
    assert.equal(confirm.disabled, false, 'a clean server recheck unlocks confirmation')
    await act(() => render({ ...state, identity_review: state.identity_review }))
    await act(() => field.click())
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(node => node.textContent?.includes('old-1'))
    if (option) {
      await act(() => option.click())
      assert.equal(state.scenes[0]!.source_scene_id, 'old-1')
    }
  } finally { await act(() => root.unmount()); container.remove() }
})

test('an ordinary non-tool draft shows identity review and unlocks after a clean recheck', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scene = { heading: '甲', location: '', time_of_day: '', characters: '', action: '甲动作。', dialogue: '', narration: '', duration: 10 }
  let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'generate', episode_number: 1 },
    artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: '手写正文没有分场标记。' }], scenes: [scene],
    identity_review: [{ scene_index: 0, message: '第 1 场无法唯一确认对应旧场', candidates: [{ id: 'old-1', heading: '甲' }] }] }
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  const render = (draft: Candidate) => { state = draft; root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
    onChange={render} onSave={() => {}} onRecheck={() => {}} onClose={() => {}} /></MantineProvider>) }
  try {
    await act(() => render(state))
    assert.equal(button('先核对分场身份').disabled, true)
    assert.match(container.textContent!, /第 1 场无法唯一确认对应旧场/)
    await act(() => render({ ...state, identity_review: [] }))
    const confirm = [...document.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.includes('确认保存'))!
    assert.equal(confirm.disabled, false)
  } finally { await act(() => root.unmount()); container.remove() }
})

test('a missing old scene is visible and restored at first, middle or tail position', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scene = (heading: string) => ({ heading, location: '', time_of_day: '', characters: '', action: `${heading}动作。`, dialogue: '', narration: '', duration: 10 })
  const body = '第1场 甲\n甲动作。\n第2场 乙\n乙动作。\n第3场 丙\n丙动作。'
  for (const [label, missing, scenes, suggested, expected] of [
    ['first', '甲', [scene('乙'), scene('丙')], 0, ['甲', '乙', '丙']],
    ['middle', '乙', [scene('甲'), scene('丙')], 1, ['甲', '乙', '丙']],
    ['tail', '丙', [scene('甲'), scene('乙')], 2, ['甲', '乙', '丙']],
  ] as const) {
    let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'supplement', episode_number: 1 },
      artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: body }], scenes: [...scenes],
      identity_review: [{ scene_index: null, message: `旧场「${missing}」尚未在草稿中保留，请补回或填写其原场次ID`, suggested_index: suggested,
        candidates: [{ id: `old-${missing}`, heading: missing, action: `${missing}动作。`, duration: 10 }] }] }
    const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
    const render = (draft: Candidate) => { state = draft; root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
      onChange={render} onSave={() => {}} onRecheck={() => {}} onClose={() => {}} /></MantineProvider>) }
    try {
      await act(() => render(state))
      assert.match(container.textContent!, new RegExp(`旧场「${missing}」尚未在草稿中保留`))
      const text = suggested >= scenes.length ? `补回旧场「${missing}」到末尾` : `补回旧场「${missing}」到第 ${suggested + 1} 场前`
      await act(() => button(text).click())
      assert.deepEqual(state.scenes.map(item => item.heading), expected, label)
      assert.equal(state.scenes.find(item => item.heading === missing)!.source_scene_id, `old-${missing}`)
    } finally { await act(() => root.unmount()); container.remove() }
  }
})

test('restoring a missing first scene keeps an unrelated bad slot after it', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scene = (heading: string) => ({ heading, location: '', time_of_day: '', characters: '', action: `${heading}动作。`, dialogue: '', narration: '', duration: 10 })
  let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'supplement', episode_number: 1 },
    artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: '第1场 甲\n甲动作。\n第2场 乙\n乙动作。\n第3场 坏场\n坏场动作。' }], scenes: [scene('乙')],
    scene_issues: [{ index: 1, raw: { ...scene('坏场'), heading: '' }, problems: [{ field: 'heading', message: '标题不能为空' }] }],
    identity_review: [{ scene_index: null, message: '旧场「甲」尚未在草稿中保留', suggested_index: 0, candidates: [{ id: 'old-a', heading: '甲', action: '甲动作。', duration: 10 }] }] }
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  const render = (draft: Candidate) => { state = draft; root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
    onChange={render} onSave={() => {}} onRecheck={() => {}} onClose={() => {}} /></MantineProvider>) }
  try {
    await act(() => render(state))
    await act(() => button('补回旧场「甲」到第 1 场前').click())
    assert.deepEqual(state.scenes.map(item => item.heading), ['甲', '乙'])
    assert.equal(state.scene_issues?.length, 1)
    assert.equal(state.scene_issues[0]!.index, 2, 'the bad slot stays after the restored scene')
  } finally { await act(() => root.unmount()); container.remove() }
})

test('missing old scenes restore in every click order across deterministic body gaps', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scene = (heading: string) => ({ heading, location: '', time_of_day: '', characters: '', action: `${heading}动作。`, dialogue: '', narration: '', duration: 10 })
  const permutations = (items: string[]): string[][] => items.length < 2 ? [items]
    : items.flatMap((item, index) => permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]))
  const cases = [
    { body: ['甲', '乙', '丙', '丁'], present: ['甲', '丙'], missing: ['乙', '丁'] },
    { body: ['甲', '乙', '丙', '丁'], present: ['乙', '丁'], missing: ['甲', '丙'] },
    { body: ['甲', '乙', '丙', '丁'], present: ['甲', '丁'], missing: ['乙', '丙'] },
    { body: ['甲', '乙', '丙', '丁', '戊'], present: ['甲', '丙', '戊'], missing: ['乙', '丁'] },
  ]
  for (const item of cases) for (const order of permutations(item.missing)) {
    const body = item.body.map((heading, index) => `第${index + 1}场 ${heading}\n${heading}动作。`).join('\n')
    const suggestions = episodeSceneInsertionIndexes(body, item.present.map(scene), item.missing)
    assert.ok(suggestions.every(index => index !== null), `${item.body.join('')} / ${item.missing.join('')} stays deterministic`)
    let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'supplement', episode_number: 1 },
      artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: body }],
      scenes: item.present.map(scene),
      identity_review: item.missing.map((heading, index) => ({ scene_index: null,
        message: `旧场「${heading}」尚未在草稿中保留`, suggested_index: suggestions[index]!,
        candidates: [{ id: `old-${heading}`, heading, action: `${heading}动作。`, duration: 10 }] })) }
    const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
    const render = (draft: Candidate) => { state = draft; root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
      onChange={render} onSave={() => {}} onRecheck={() => {}} onClose={() => {}} /></MantineProvider>) }
    try {
      await act(() => render(state))
      for (const heading of order) {
        const target = [...container.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent?.includes(`补回旧场「${heading}」`))!
        assert.ok(target, `${order.join('→')} ${heading}`)
        await act(() => target.click())
        assert.ok(!container.textContent?.includes(`旧场「${heading}」尚未在草稿中保留`), 'a restored review disappears')
        assert.ok(![...container.querySelectorAll<HTMLButtonElement>('button')].some(node => node.textContent?.includes(`补回旧场「${heading}」`)),
          'a restored scene has no duplicate insertion entry')
      }
      assert.deepEqual(state.scenes.map(scene => scene.heading), item.body, `${item.present.join('')} → ${order.join('→')}`)
      assert.equal(state.identity_review, undefined)
    } finally { await act(() => root.unmount()); container.remove() }
  }
})

test('restoring a missing old scene keeps a legal new scene in its authored body position', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scene = (heading: string) => ({ heading, location: '', time_of_day: '', characters: '', action: `${heading}动作。`, dialogue: '', narration: '', duration: 10 })
  const body = ['甲', '乙', '新', '丙'].map((heading, index) => `第${index + 1}场 ${heading}\n${heading}动作。`).join('\n')
  let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'supplement', episode_number: 1 },
    artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: body }],
    scenes: [{ ...scene('甲'), action: '作者手改的甲动作。' }, scene('新'), scene('丙')],
    identity_review: [{ scene_index: null, message: '旧场「乙」尚未在草稿中保留', suggested_index: 1,
      candidates: [{ id: 'old-b', heading: '乙', action: '乙动作。', duration: 10 }] }] }
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  const render = (draft: Candidate) => { state = draft; root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
    onChange={render} onSave={() => {}} onRecheck={() => {}} onClose={() => {}} /></MantineProvider>) }
  try {
    await act(() => render(state))
    await act(() => button('补回旧场「乙」到第 2 场前').click())
    assert.deepEqual(state.scenes.map(scene => scene.heading), ['甲', '乙', '新', '丙'])
    assert.equal(state.scenes[0]!.action, '作者手改的甲动作。', 'a manual edit is never rewritten')
    assert.equal(state.scenes[2]!.source_scene_id, undefined, 'the legal new scene keeps no old identity')
    assert.equal(state.scenes[1]!.source_scene_id, 'old-b')
  } finally { await act(() => root.unmount()); container.remove() }
})

test('a duplicate body title waits for an explicit position instead of guessing', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scene = (heading: string) => ({ heading, location: '', time_of_day: '', characters: '', action: `${heading}动作。`, dialogue: '', narration: '', duration: 10 })
  const body = '第1场 同名\n同名动作。\n第2场 同名\n同名动作。'
  assert.deepEqual(episodeSceneInsertionIndexes(body, [scene('甲')], ['同名']), [null])
  let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'supplement', episode_number: 1 },
    artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: body }], scenes: [scene('甲')],
    identity_review: [{ scene_index: null, message: '旧场「同名」尚未在草稿中保留', suggested_index: null,
      candidates: [{ id: 'old-same', heading: '同名', action: '同名动作。', duration: 10 }] }] }
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  const render = (draft: Candidate) => { state = draft; root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
    onChange={render} onSave={() => {}} onRecheck={() => {}} onClose={() => {}} /></MantineProvider>) }
  try {
    await act(() => render(state))
    assert.ok(container.querySelector('input[aria-label="补回旧场「同名」的位置"]'))
    assert.ok(![...container.querySelectorAll('button')].some(node => node.textContent?.includes('补回旧场「同名」')))
    assert.equal(state.scenes.length, 1)
  } finally { await act(() => root.unmount()); container.remove() }
})

test('fixing a malformed old slot and restoring a missing scene agree in either order', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scene = (heading: string) => ({ heading, location: '', time_of_day: '', characters: '', action: `${heading}动作。`, dialogue: '', narration: '', duration: 10 })
  const body = ['甲', '乙', '丙', '丁'].map((heading, index) => `第${index + 1}场 ${heading}\n${heading}动作。`).join('\n')
  for (const order of ['fix-first', 'restore-first'] as const) {
    let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'supplement', episode_number: 1 },
      artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: body }], scenes: [scene('甲'), scene('丙')],
      scene_issues: [{ index: 1, raw: { ...scene('乙'), location: 12 }, problems: [{ field: 'location', message: '地点须为字符串' }] }],
      identity_review: [{ scene_index: null, message: '旧场「丁」尚未在草稿中保留', suggested_index: 2,
        candidates: [{ id: 'old-d', heading: '丁', action: '丁动作。', duration: 10 }] }] }
    const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
    const render = (draft: Candidate) => { state = draft; root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
      onChange={render} onSave={() => {}} onRecheck={() => {}} onClose={() => {}} /></MantineProvider>) }
    try {
      await act(() => render(state))
      await act(() => button('查看分场').click())
      await act(() => button('编辑').click())
      const fix = () => button('补全此场').click()
      const restore = () => [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find(node => node.textContent?.includes('补回旧场「丁」'))!.click()
      if (order === 'fix-first') {
        await act(fix)
        assert.deepEqual(state.scenes.map(scene => scene.heading), ['甲', '乙', '丙'])
        assert.equal(state.identity_review?.[0]?.suggested_index, 3, 'remaining insertion re-anchors after the fix')
        await act(restore)
      } else {
        await act(restore)
        assert.deepEqual(state.scenes.map(scene => scene.heading), ['甲', '丙', '丁'])
        assert.equal(state.scene_issues?.[0]?.index, 1, 'the malformed slot keeps its original position')
        await act(fix)
      }
      assert.deepEqual(state.scenes.map(scene => scene.heading), ['甲', '乙', '丙', '丁'], order)
      assert.equal(state.scene_issues?.length, 0)
      assert.equal(state.identity_review, undefined)
    } finally { await act(() => root.unmount()); container.remove() }
  }
})

test('a pending draft with a stale insertion anchor is normalised before rendering', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scene = (heading: string) => ({ heading, location: '', time_of_day: '', characters: '', action: `${heading}动作。`, dialogue: '', narration: '', duration: 10 })
  const body = '第1场 甲\n甲动作。\n第2场 乙\n乙动作。\n第3场 丙\n丙动作。'
  let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'supplement', episode_number: 1 },
    artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: body }], scenes: [scene('甲'), scene('丙')],
    identity_review: [{ scene_index: null, message: '旧场「乙」尚未在草稿中保留', suggested_index: 2,
      candidates: [{ id: 'old-b', heading: '乙', action: '乙动作。', duration: 10 }] }] }
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  const render = (draft: Candidate) => { state = draft; root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
    onChange={render} onSave={() => {}} onRecheck={() => {}} onClose={() => {}} /></MantineProvider>) }
  try {
    await act(() => render(state))
    await act(() => button('补回旧场「乙」到第 2 场前').click())
    assert.deepEqual(state.scenes.map(scene => scene.heading), ['甲', '乙', '丙'])
  } finally { await act(() => root.unmount()); container.remove() }
})

test('a double click before rerender inserts a missing old scene only once', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scene = (heading: string) => ({ heading, location: '', time_of_day: '', characters: '', action: `${heading}动作。`, dialogue: '', narration: '', duration: 10 })
  let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'supplement', episode_number: 1 },
    artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: '第1场 甲\n第2场 乙\n第3场 丙' }], scenes: [scene('甲'), scene('丙')],
    identity_review: [{ scene_index: null, message: '旧场「乙」尚未在草稿中保留', suggested_index: 1,
      candidates: [{ id: 'old-b', heading: '乙', action: '乙动作。', duration: 10 }] }] }
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  const render = (draft: Candidate) => { state = draft; root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
    onChange={render} onSave={() => {}} onRecheck={() => {}} onClose={() => {}} /></MantineProvider>) }
  try {
    await act(() => render(state))
    const target = button('补回旧场「乙」到第 2 场前')
    await act(() => { target.click(); target.click() })
    assert.deepEqual(state.scenes.map(scene => scene.heading), ['甲', '乙', '丙'])
    assert.equal(state.scenes.filter(scene => scene.source_scene_id === 'old-b').length, 1)
  } finally { await act(() => root.unmount()); container.remove() }
})

test('a missing old scene without body evidence waits for an explicit position', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const scene = { heading: '甲', location: '', time_of_day: '', characters: '', action: '甲动作。', dialogue: '', narration: '', duration: 10 }
  let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'supplement', episode_number: 1 },
    artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: '无分场标记正文' }], scenes: [scene],
    identity_review: [{ scene_index: null, message: '旧场「乙」尚未在草稿中保留', suggested_index: null,
      candidates: [{ id: 'old-b', heading: '乙', action: '乙动作。', duration: 10 }] }] }
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  const render = (draft: Candidate) => { state = draft; root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
    onChange={render} onSave={() => {}} onRecheck={() => {}} onClose={() => {}} /></MantineProvider>) }
  try {
    await act(() => render(state))
    assert.ok(container.querySelector('input[aria-label="补回旧场「乙」的位置"]'), 'ambiguous insertion exposes a position choice')
    assert.equal(state.scenes.length, 1)
  } finally { await act(() => root.unmount()); container.remove() }
})

test('a bad scene row edits every field type, including characters arrays and non-objects', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  let state: Candidate = { outline: '', characters: '', workflow: { stage: 'episode', operation: 'generate', episode_number: 1 },
    artifacts: [{ title: '第1集', artifact_type: 'episode_script', content: '正文' }], scenes: [],
    scene_issues: [{ index: 0, raw: { heading: '院子', duration: 10, location: 12, characters: ['林舟'], action: { text: '走进' } },
      problems: [{ field: 'location', message: '地点须为字符串' }, { field: 'characters', message: '人物须为字符串' }, { field: 'action', message: '动作须为字符串' }] }] }
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  const render = (draft: Candidate) => { state = draft; root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
    onChange={render} onSave={() => {}} onRecheck={() => {}} onClose={() => {}} /></MantineProvider>) }
  try {
    await act(() => render(state))
    await act(() => button('查看分场').click())
    await act(() => button('编辑').click())
    assert.ok(container.querySelector('input[aria-label="第1场坏场地点"]'))
    assert.ok(container.querySelector('input[aria-label="第1场坏场人物"]'))
    assert.ok(container.querySelector('textarea[aria-label="第1场坏场动作"]'))
    await act(() => button('补全此场').click())
    assert.deepEqual(state.scenes[0], { heading: '院子', duration: 10, location: '', characters: '林舟', action: '', dialogue: '', narration: '', time_of_day: '', episode_number: 1, source_scene_id: undefined })
    await act(() => render({ ...state, scene_issues: [{ index: 0, raw: null, problems: [{ field: '', message: '场次必须是对象' }] }], scenes: [] }))
    assert.ok(container.querySelector('input[aria-label="第1场坏场标题"]'))
    assert.equal(button('补全此场').disabled, true, 'an empty non-object slot stays editable and does not invent a scene')
  } finally { await act(() => root.unmount()); container.remove() }
})

test('activity result summary is not repeated when the assistant reply already displays it', async () => {
  const { default: DirectorActivity } = await import('../src/features/script/DirectorActivity')
  const execution = { title: '确认分场', request: '保存草稿', started_at: Date.now(), outcome: { kind: 'draft' as const, summary: '分场需要作者核对。' } }
  const container = document.createElement('div'); document.body.append(container); const root = createRoot(container)
  try {
    const render = (suppressResultSummary: boolean) => root.render(<MantineProvider env="test"><DirectorActivity execution={execution}
      suppressResultSummary={suppressResultSummary} /></MantineProvider>)
    await act(() => render(false))
    assert.match(container.textContent!, /分场需要作者核对/)
    await act(() => render(true))
    assert.doesNotMatch(container.textContent!, /分场需要作者核对/)
  } finally { await act(() => root.unmount()); container.remove() }
})

test('partial task restores progress and proposed decisions, resumes the same scope, then enables unified save', async t => {
  let pending: ScriptToolDraft | null = revisionDraft(), submitted: any, commits = 0
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url), body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (path.endsWith('/tools-state')) return Response.json({ draft: pending, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) {
      submitted = body
      pending = { ...pending!, version: 'version-2', revision_task: { ...pending!.revision_task!, status: 'ready', documents: pending!.revision_task!.documents.map(item => ({ ...item, status: 'verified' })) } }
      return stream({ reply: '已核对有效草稿。', tool_draft: pending, classification: { type: 'other' }, classification_version: replyClassificationVersion })
    }
    if (path.endsWith('/commit')) { commits++; assert.equal(body.version, 'version-2'); const saved = { ...pending!, status: 'saved' }; pending = null; return Response.json(saved) }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount()
  try {
    assert.equal(button('确认保存').disabled, true)
    assert.match(view.container.textContent!, /文档 0\/1/)
    assert.equal(button('查看修订进度').getAttribute('aria-expanded'), 'false')
    await act(() => button('查看修订进度').click())
    assert.match(view.container.textContent!, /拟定的统一设定/); assert.match(view.container.textContent!, /推动调查主线/)
    await act(() => button('继续统一修订').click())
    assert.equal(submitted.use_tools, true); assert.equal(submitted.document_action, undefined); assert.equal(submitted.workflow, undefined)
    assert.equal(submitted.revision_task_id, 'revision-task-1')
    assert.match(submitted.messages.at(-1).text, /revision-task-1/)
    assert.match(view.container.textContent!, /文档 1\/1/); assert.equal(button('确认保存').disabled, false)
    await act(async () => button('确认保存').click()); assert.equal(commits, 1); assert.match(view.container.textContent!, /已保存/)
  } finally { await view.destroy() }
})

test('manual changes to verified bulk draft update before/after preview, require recheck and sync before resume', async t => {
  let pending = revisionDraft(true), edited: any, submitted: any
  const order: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url), body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (path.endsWith('/tools-state')) return Response.json({ draft: pending, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/tool-drafts/draft-1') && init?.method === 'PUT') {
      order.push('sync'); edited = body
      pending = { ...pending, version: 'edited-version', documents: pending.documents.map(item => ({ ...item, content: body.documents[0].content })), revision_task: { ...pending.revision_task!, status: 'in_progress' } }
      return Response.json(pending)
    }
    if (path.endsWith('/chat/stream')) { order.push('resume'); submitted = body; return stream({ reply: '核对尚未完成。', tool_draft: pending, execution_outcome: { kind: 'partial', summary: '仍有未完成项，需要继续核对。', draft_id: pending.id, draft_version: pending.version }, classification_version: replyClassificationVersion, classification: { type: 'other' } }) }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount()
  try {
    assert.equal(button('确认保存').disabled, false)
    await act(() => button('编辑').click())
    await act(() => setInput('textarea[aria-label="编辑草稿：全剧人物设定"]', '# 林晚\n独立调查记者。\n# 陈默\n外科医生。'))
    assert.equal(button('确认保存').disabled, true); assert.match(view.container.textContent!, /请继续任务核对当前版本/)
    assert.match(view.container.textContent!, /文档 0\/1/); assert.doesNotMatch(view.container.querySelector('.sd-revision-progress')!.textContent!, /统一核对完成/)
    const diff = view.container.querySelector('.sd-change-preview')!
    assert.match(diff.textContent!, /身份待定/); assert.match(diff.textContent!, /独立调查记者/)
    await act(async () => button('继续统一修订').click())
    assert.deepEqual(order, ['sync', 'resume']); assert.match(edited.documents[0].content, /独立调查记者/); assert.match(submitted.messages.at(-1).text, /revision-task-1/)
    assert.equal(submitted.revision_task_id, 'revision-task-1')
    assert.match(view.container.querySelector('.sd-activity-state')!.textContent!, /部分完成/)
    assert.match(view.container.querySelector('.sd-activity-result')!.textContent!, /仍有未完成项/)
  } finally { await view.destroy() }
})

test('refreshing the same revision preserves its interruption reason until the draft version or status changes', async t => {
  let pending = revisionDraft(), chats = 0
  const reason = '本轮中断原因：相同读取已重复多次，任务没有产生新进展。'
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: pending, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) {
      chats++
      return stream({ reply: chats === 1 ? reason : '已取得当前草稿状态。', tool_draft: pending,
        ...(chats === 1 ? { execution_outcome: { kind: 'partial', summary: `统一修订尚未完成。\n${reason}`, draft_id: pending.id, draft_version: pending.version } } : {}),
        classification: { type: 'other' }, classification_version: replyClassificationVersion })
    }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount()
  const refreshStatus = async () => {
    await act(() => button('稍后处理').click())
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '只说明当前草稿状态。'))
    await act(async () => button('发送消息').click())
  }
  try {
    await act(async () => button('继续统一修订').click())
    assert.match(view.container.querySelector('.sd-activity-result')!.textContent!, /相同读取已重复多次/)
    await refreshStatus()
    assert.match(view.container.querySelector('.sd-activity-result')!.textContent!, /相同读取已重复多次/)
    pending = { ...pending, version: 'new-draft-version' }
    await refreshStatus()
    assert.doesNotMatch(view.container.querySelector('.sd-activity-result')!.textContent!, /相同读取已重复多次/)
    assert.match(view.container.querySelector('.sd-activity-result')!.textContent!, /进度已保留/)
    pending = { ...pending, status: 'saved' }
    await refreshStatus()
    assert.match(view.container.querySelector('.sd-activity-state')!.textContent!, /已保存/)
    assert.match(view.container.querySelector('.sd-activity-result')!.textContent!, /已写入项目/)
  } finally { await view.destroy() }
})

test('ordinary composer questions never authorize resuming a pending unified revision', async t => {
  const pending = revisionDraft()
  let submitted: any
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: pending, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) {
      submitted = JSON.parse(String(init?.body))
      return stream({ reply: '当前还有未核对文档。', tool_draft: pending, classification: { type: 'other' }, classification_version: replyClassificationVersion })
    }
    throw new Error(`Unexpected ${path}`)
  })
  const view = await mount()
  try {
    await act(() => button('稍后处理').click())
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '现在只是看看任务进度，先别继续修订。'))
    await act(async () => button('发送消息').click())
    assert.equal(submitted.use_tools, true)
    assert.equal(submitted.revision_task_id, undefined)
    assert.equal(submitted.document_action, undefined)
    assert.equal(submitted.workflow, undefined)
    assert.match(submitted.messages.at(-1).text, /先别继续修订/)
  } finally { await view.destroy() }
})

test('current difference includes manual additions and bulk tasks never pretend to be a single-stage workflow', () => {
  assert.equal(toolDraftStage(revisionDraft()), undefined)
  assert.equal(toolDraftOutcome(revisionDraft()).kind, 'partial')
  assert.equal(toolDraftOutcome(revisionDraft(true)).kind, 'draft')
  assert.deepEqual(documentChangePreview('开头\n原文\n结尾', '开头\n当前修改\n结尾'), { changed: true, before: '原文', after: '当前修改' })
  assert.deepEqual(documentChangePreview('同文', '同文'), { changed: false, before: '', after: '' })
})

test('manual draft edits synchronize content and scenes; questions for saved stages remain selectable', () => {
  const artifacts = toolDraftArtifacts(draft); assert.equal(editedToolDraft(draft, artifacts, []).changed, false)
  assert.equal(editedToolDraft(draft, artifacts, []).input.documents[0].id, 'character-doc', 'the director entry sends the candidate document identity unchanged')
  artifacts[0].content += '\n手动补充'; assert.equal(editedToolDraft(draft, artifacts, []).changed, true); assert.equal(editedToolDraft(draft, artifacts, []).input.documents[0].content, artifacts[0].content)
  assert.equal(editedToolDraft(draft, [{ ...artifacts[0], content: '' }], []).input.documents[0].content, '', 'empty edits reach validation instead of silently saving the old text')
  const scene = { heading: '车站', location: '车站', time_of_day: '夜', characters: '林晚', action: '等待', dialogue: '别走', narration: '', duration: 8 }
  assert.equal(toolDraftScenes({ ...draft, scene_changes: [{ id: 'scene', version: 'sv', episode_number: 1, original: scene, scene: { ...scene, dialogue: '等等' } }] })[0].dialogue, '等等')
  const context = directorStageContext(detail.script, { pending: toolDraftStage(draft) }); assert.equal(context.stage, 'characters')
  const choice = activeReplyChoice([{ id: 'm', role: 'assistant', text: '', classification_version: replyClassificationVersion, classification_context: '[]', stage_context: context, classification: { type: 'choice_request', status: 'pending', interaction: { stage: 'characters', purpose: 'setting' }, question: '职业？', options: [{ id: 'a', title: '记者', text: '调查记者' }, { id: 'b', title: '律师', text: '律师' }] } }], {}, null, context)
  assert.equal(choice?.choice.options.length, 2)
})

test('native text without a classification still extracts and displays creator choices', async t => {
  let extracted = 0
  const writes: any[] = []
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url), body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) { if (body) writes.push(body); return Response.json(body ? {} : { conversations: [] }) }
    if (path.endsWith('/chat/stream')) return stream({ reply: '你倾向记者调查，还是医生追查？', classification_version: replyClassificationVersion, stage_context: directorStageContext(detail.script) })
    if (path.endsWith('/replies/classify')) {
      extracted++
      return Response.json({ classification_version: replyClassificationVersion, messages: body.messages.map((source: any) => ({ id: source.id, classification: {
        type: 'choice_request', status: 'pending', interaction: { stage: source.stage_context.stage, purpose: 'setting' }, question: '选择故事切入方向',
        options: [{ id: 'a', title: '记者方向', text: '调查记者寻找线索' }, { id: 'b', title: '医生方向', text: '医生追查病历' }],
      } })) })
    }
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '帮我比较故事方向'))
    await act(async () => button('发送消息').click())
    assert.equal(extracted, 1)
    assert.match(view.container.textContent!, /记者方向/); assert.match(view.container.textContent!, /医生方向/)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 410)) })
    assert.equal(writes.at(-1).messages.at(-1).reply_metadata.classification_source, 'model_extraction')
  } finally { await view.destroy() }
})

test('visual and storyboard resource edits synchronize before saving without changing IDs', async t => {
  let pending: ScriptToolDraft | null = { id: 'resource-1', version: 'resource-v1', kind: 'resource', status: 'pending', summary: '调整分镜运动', documents: [], resource_changes: [{
    type: 'shot', id: 'existing-shot', title: '雨夜车站', base_version: 'shot-v1', original: { title: '雨夜车站', prompt: '林晚进入车站', image_prompt: '林晚在门口', video_prompt: '林晚向前走', duration: 8, start_state: '', end_state: '', cut_note: '' },
    value: { title: '雨夜车站', prompt: '林晚进入车站', image_prompt: '林晚在门口', video_prompt: '缓慢跟随林晚', duration: 8, start_state: '', end_state: '', cut_note: '' },
  }] }
  const requests: Array<{ path: string; body: any }> = []
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url), body = init?.body ? JSON.parse(String(init.body)) : undefined; requests.push({ path, body })
    if (path.endsWith('/tools-state')) return Response.json({ draft: pending, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/tool-drafts/resource-1') && init?.method === 'PUT') {
      assert.deepEqual(Object.keys(body).sort(), ['documents', 'resource_values', 'version'])
      assert.deepEqual(body.documents, []); assert.equal(body.resource_values[0].index, 0)
      pending = { ...pending!, version: 'resource-v2', resource_changes: pending!.resource_changes!.map(change => ({ ...change, value: body.resource_values[0].value })) }
      return Response.json(pending)
    }
    if (path.endsWith('/commit')) { assert.equal(body.version, 'resource-v2'); assert.equal(body.approved, true); const saved = { ...pending!, status: 'saved' }; pending = null; return Response.json(saved) }
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    assert.match(view.container.textContent!, /视觉设定与分镜草稿/)
    await act(() => button('编辑').click())
    await act(() => setInput('textarea[aria-label="视频动作与运镜提示词"]', '镜头从背后平稳跟拍林晚'))
    await act(async () => button('确认保存').click())
    const edit = requests.find(item => item.path.endsWith('/tool-drafts/resource-1') && item.body)!
    assert.equal(edit.body.resource_values[0].value.video_prompt, '镜头从背后平稳跟拍林晚')
    assert.equal(edit.body.resource_values[0].value.image_prompt, '林晚在门口')
    assert.match(view.container.textContent!, /已保存/)
    assert.equal(requests.filter(item => item.path.endsWith('/commit')).length, 1)
  } finally { await view.destroy() }
})

test('structured professional review and native provenance remain readable after history reload', async t => {
  const review = { id: 'review-1', created_at: new Date().toISOString(), summary: '人物动机需要补全', documents: [{ id: doc.id, version: 'doc-v1' }], findings: [{ document_id: doc.id, document_version: 'doc-v1', category: 'pending', severity: 'warning', quote: '身份待定。', explanation: '缺少调查权限来源', suggestion: '补齐记者职业和调查动机', related: [] }] }
  let saved: any
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url), body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) { if (body) saved = body; return Response.json({ conversations: [] }) }
    if (path.endsWith('/chat/stream')) return stream({ reply: '林晚职业需要补全。', classification_version: replyClassificationVersion, classification: { type: 'other' }, classification_source: 'application', review })
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '请评审林晚人物设定'))
    await act(async () => button('发送消息').click())
    assert.match(view.container.querySelector('.sd-review-report')!.textContent!, /补齐记者职业/)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 410)) })
    assert.deepEqual(saved.messages.at(-1).reply_metadata.review, review)
    assert.equal(saved.messages.at(-1).reply_metadata.classification_source, 'application')
    await view.destroy()
    t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
      const path = String(url)
      if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
      if (path.endsWith('/conversations')) return Response.json(init?.method === 'PUT' ? {} : { conversations: [{ ...saved, messages: saved.messages.map((message: any) => ({ ...message, ...message.reply_metadata })) }] })
      throw new Error(`Unexpected reload request ${path}`)
    })
    const restored = await mount()
    try { assert.match(restored.container.querySelector('.sd-review-report')!.textContent!, /人物动机需要补全/); assert.match(restored.container.querySelector('.sd-review-report')!.textContent!, /身份待定/) }
    finally { await restored.destroy() }
  } finally { if (view.container.isConnected) await view.destroy() }
})

test('review sends only strict action fields and revision prefills editable instructions', async t => {
  const requests: Array<{ url: string; body: any }> = []
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url), body = init?.body ? JSON.parse(String(init.body)) : undefined; requests.push({ url: path, body })
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) return stream({ reply: '林晚职业仍待定，建议补齐调查动机。', classification_version: 8, classification: { type: 'other' } })
    if (path.includes('/conversations/')) return Response.json({})
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await openDoc(); await act(async () => button('模型评审').click())
    const request = requests.find(item => item.url.endsWith('/chat/stream'))!
    assert.equal(request.body.use_tools, true); assert.deepEqual(request.body.document_action, { operation: 'review', document_ids: ['character-doc'] }); assert.match(view.container.textContent!, /职业仍待定/)
    assert.match(request.body.messages.at(-1).text, /专业审读维度/)
    assert.match(request.body.messages.at(-1).text, /causality[\s\S]*coherence/)
    await openDoc(); await act(() => button('对话修订').click())
    assert.match(view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="剧本创作对话"]')!.value, /我希望修改：/)
    assert.match(view.container.textContent!, /修订：全剧人物设定/)
  } finally { await view.destroy() }
})

test('dialogue revision targets the saved episode, preserves manual base rules and waits for draft confirmation', async t => {
  const episode = { ...doc, id: 'episode-dialogue', artifact_type: 'episode_script' as const, episode_number: 1, title: '第一集正文', content: '夜，家门外。\n林晚：我绝不会向命运低头。' }
  const revised = { ...episode, content: '夜，家门外。林晚按住袖口。\n林晚：回去就说我摔的。', version: 'episode-v1', original_content: episode.content,
    replacements: [{ find: '我绝不会向命运低头。', replace: '回去就说我摔的。', reason: '以掩饰伤势的交流目的替代空泛宣言。' }] }
  const dialogueDraft: ScriptToolDraft = { id: 'dialogue-draft', version: 'dialogue-v1', kind: 'patch', summary: '修订第一集台词', status: 'pending', documents: [revised] }
  let submitted: any, commits = 0
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) { submitted = JSON.parse(String(init?.body)); return stream({ reply: '已准备台词修订草稿。', tool_draft: dialogueDraft, classification: { type: 'other' }, classification_version: replyClassificationVersion }) }
    if (path.endsWith('/commit')) { commits++; return Response.json({ ...dialogueDraft, status: 'saved' }) }
    if (path.includes('/conversations/')) return Response.json({})
    throw new Error(`Unexpected ${path}`)
  })
  const project = { ...detail, script: { ...detail.script, artifacts: [doc, episode] } }
  const view = await mount(project)
  try {
    await act(() => button('创作选项').click())
    await act(() => button('剧本创作技能选择').click())
    const input = document.querySelector<HTMLInputElement>('input[aria-label="script主技能"]')!
    await act(() => input.click())
    await act(() => document.querySelector<HTMLElement>('[role="option"][value="__base__"]')!.click())
    await act(() => button('剧本创作技能选择').click())
    await act(() => button('创作选项').click())
    await openHeaderTool('项目文档')
    await act(() => button('阅读文档：第一集正文').click())
    await act(async () => button('改台词').click())
    assert.deepEqual(submitted.document_action, { operation: 'revise', document_ids: [episode.id], revision_kind: 'dialogue' })
    assert.deepEqual(submitted.skill_selections, { script: [] })
    assert.match(submitted.messages.at(-1).text, /台词专项修订[\s\S]*等待我确认保存/)
    assert.equal(commits, 0)
    assert.match(view.container.textContent!, /修订第一集台词/)
    await act(async () => button('确认保存').click())
    assert.equal(commits, 1)
  } finally { await view.destroy() }
})

test('creative review reports render every quality dimension from saved conversation history', async t => {
  const review = { id: 'quality-review', summary: '人物选择与剧情兑现的审读建议', documents: [{ id: doc.id, version: 'doc-version' }], created_at: '2026-10-12', findings: creativeReviewCategories.map(category => ({
    document_id: doc.id, document_version: 'doc-version', category, severity: 'info', quote: '身份待定。', explanation: '需结合具体行动核对。', suggestion: '明确选择与后果。', related: [],
  })) }
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [{ id: 'quality-conversation', title: '作品审读', messages: [{ id: 'quality-message', role: 'assistant', text: '专业评审已完成', review }] }] })
    throw new Error(`Unexpected review request ${path}`)
  })
  const view = await mount()
  try {
    const report = view.container.querySelector('.sd-review-report')!
    assert.ok(report)
    for (const category of creativeReviewCategories) assert.ok(report.textContent!.includes(documentFindingLabels[category]))
    assert.equal(report.querySelectorAll('blockquote').length, 5)
  } finally { await view.destroy() }
})

test('server patch restores, compares original, syncs manual edits before dialogue and saves the current version', async t => {
  let pending: ScriptToolDraft | null = structuredClone(draft)
  let refreshedProject = detail
  const requests: Array<{ url: string; method: string; body: any }> = []
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url), body = init?.body ? JSON.parse(String(init.body)) : undefined, method = init?.method || 'GET'; requests.push({ url: path, method, body })
    if (path.endsWith('/tools-state')) return Response.json({ draft: pending, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/tool-drafts/draft-1') && method === 'PUT') { pending = { ...pending!, version: 'version-2', documents: pending!.documents.map(doc => ({ ...doc, content: body.documents[0].content })) }; return Response.json(pending) }
    if (path.endsWith('/chat/stream')) return stream({ reply: '已读取补充的采访经历。', classification_version: 8, classification: { type: 'other' }, tool_draft: pending,
      activity: [{ id: 'source', kind: 'tool', name: 'read_documents', status: 'succeeded', label: '阅读项目文档', summary: '已读取修改前文档', started_at: Date.now(), targets: [{ kind: 'document', id: doc.id, title: doc.title }] }] })
    if (path.endsWith('/commit')) {
      assert.equal(body.version, 'version-2'); assert.equal(body.approved, true)
      const saved = { ...pending!, status: 'saved' }
      refreshedProject = { ...detail, script: { ...detail.script, characters: saved.documents[0].content, artifacts: [{ ...doc, content: saved.documents[0].content }] } }
      pending = null
      return Response.json(saved)
    }
    if (path.includes('/conversations/')) return Response.json({})
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount(detail, false, null, undefined, () => refreshedProject)
  try {
    assert.match(view.container.textContent!, /文档修订草稿/); assert.match(view.container.querySelector('.sd-original-document')!.textContent!, /身份待定/)
    await act(() => button('编辑').click()); const revised = draft.documents[0].content + '\n她曾采访过失踪案。'
    await act(() => setInput('textarea[aria-label="编辑草稿：全剧人物设定"]', revised))
    const composer = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="剧本创作对话"]')!
    assert.ok(composer, 'the composer stays available alongside the draft preview')
    assert.equal(composer.disabled, false)
    assert.equal(composer.closest('[hidden]'), null)
    assert.ok(view.container.querySelector('[aria-label="剧本草稿预览"]'))
    assert.equal(requests.filter(item => item.url.endsWith('/commit')).length, 0)
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '看看补充的采访经历'))
    assert.ok(view.container.querySelector('[aria-label="剧本草稿预览"]'), 'typing a revision does not require closing the preview')
    await act(async () => button('发送消息').click())
    const sync = requests.find(item => item.method === 'PUT' && item.url.endsWith('/tool-drafts/draft-1'))!, chat = requests.find(item => item.url.endsWith('/chat/stream'))!
    assert.equal(sync.body.documents[0].content, revised); assert.ok(requests.indexOf(sync) < requests.indexOf(chat))
    assert.equal(requests.filter(item => item.url.endsWith('/commit')).length, 0, 'discussing the edited draft does not adopt it')
    assert.match(view.container.querySelector('[aria-label="剧本草稿预览"]')!.textContent!, /采访过失踪案/)
    assert.match(view.container.querySelector('.sd-activity-state')!.textContent!, /草稿待确认/)
    await act(() => button('稍后处理').click())
    assert.equal([...document.querySelectorAll('[role="menuitem"]')].some(item => item.textContent === '重新识别选项'), false, 'recognition recovery does not compete with the main result action')
    const replyMore = view.container.querySelector<HTMLButtonElement>('[aria-label="更多回复操作"]')!
    assert.ok(replyMore)
    await act(() => replyMore.click())
    const recognize = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === '重新识别选项')!
    assert.ok(recognize, 'recognition recovery remains reachable through reply actions')
    assert.equal(recognize.disabled, false)
    await act(() => recognize.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    assert.equal(view.container.querySelector('.sd-activity-action-primary'), null, 'the current draft has a single result entry')
    await act(() => button('审阅草稿').click())
    assert.match(view.container.querySelector('[aria-label="剧本草稿预览"]')!.textContent!, /采访过失踪案/)
    await act(() => button('稍后处理').click())
    await act(() => view.container.querySelector<HTMLButtonElement>('.sd-activity-compact-summary')!.click())
    await act(() => view.container.querySelector<HTMLButtonElement>('.sd-activity-toggle')!.click())
    await act(() => view.container.querySelector<HTMLButtonElement>('.sd-activity-targets button')!.click())
    assert.match(view.container.querySelector('.sd-document-reader')!.textContent!, /身份待定/)
    assert.doesNotMatch(view.container.querySelector('.sd-document-reader')!.textContent!, /采访过失踪案/)
    await act(() => button('关闭文档阅读器').click())
    await act(() => button('审阅草稿').click())
    await act(async () => button('确认保存').click()); assert.match(view.container.textContent!, /已保存/); assert.equal(requests.filter(item => item.url.endsWith('/commit')).length, 1)
    assert.match(view.container.querySelector('.sd-activity-state')!.textContent!, /已保存/)
    const savedResult = view.container.querySelector<HTMLButtonElement>('.sd-deliverables .sd-deliverable-document')!
    assert.ok(savedResult)
    assert.equal(savedResult.disabled, false)
    assert.match(savedResult.textContent!, /已保存/)
    await act(() => savedResult.click())
    assert.match(view.container.querySelector('.sd-document-reader')!.textContent!, /采访过失踪案/)
  } finally { await view.destroy() }
})

test('a short draft window keeps input available and preserves its draft while creation options open', async t => {
  const storageKey = 'script-director-window'
  const previousLayout = dom.window.localStorage.getItem(storageKey)
  let view: Awaited<ReturnType<typeof mount>> | undefined
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: structuredClone(draft), decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    throw new Error(`Unexpected short-window request ${path}`)
  })
  try {
    dom.window.localStorage.setItem(storageKey, JSON.stringify({ rect: { x: 12, y: 12, width: 360, height: 400 }, docked: false }))
    view = await mount()
    const area = view.container.querySelector<HTMLElement>('[aria-label="对话输入区"]')!
    const composer = area.querySelector<HTMLTextAreaElement>('textarea[aria-label="剧本创作对话"]')!
    assert.ok(composer, 'input remains immediately available in a short window')
    assert.equal(composer.closest('[hidden]'), null)
    assert.equal(composer.disabled, false)
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '补充人物采访经历。'))
    assert.equal(composer.value, '补充人物采访经历。')
    const save = button('确认保存')
    const preview = view.container.querySelector('[aria-label="剧本草稿预览"]')!
    assert.ok(preview)
    assert.equal(save.closest('[hidden]'), null)
    await act(() => button('创作选项').click())
    assert.ok(document.querySelector('[role="dialog"][aria-label="创作选项面板"]'))
    assert.equal(area.querySelector('textarea[aria-label="剧本创作对话"]'), composer)
    assert.equal(composer.closest('[hidden]'), null)
    assert.equal(composer.disabled, false)
    assert.equal(composer.value, '补充人物采访经历。', 'opening options preserves the unsent draft')
    assert.equal(button('确认保存'), save)
    assert.equal(view.container.querySelector('[aria-label="剧本草稿预览"]'), preview)
    await act(() => button('创作选项').click())
    assert.equal(document.querySelector('[role="dialog"][aria-label="创作选项面板"]'), null)
    assert.equal(area.querySelector('textarea[aria-label="剧本创作对话"]'), composer)
    assert.equal(composer.closest('[hidden]'), null)
    assert.equal(composer.disabled, false)
    assert.equal(composer.value, '补充人物采访经历。', 'closing options keeps the same unsent draft available')
    assert.equal(button('确认保存'), save, 'opening and closing options keeps draft confirmation mounted')
    assert.equal(view.container.querySelector('[aria-label="剧本草稿预览"]'), preview)
  } finally {
    if (view) await view.destroy()
    if (previousLayout === null) dom.window.localStorage.removeItem(storageKey)
    else dom.window.localStorage.setItem(storageKey, previousLayout)
  }
})

test('read-only failed review retries the same question and document scope without appending the failed answer', async t => {
  const chats: any[] = []
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) {
      chats.push(JSON.parse(String(init!.body)))
      if (chats.length === 1) return new Response(`data: ${JSON.stringify({ type: 'activity', activity: { id: 'read', kind: 'tool', status: 'succeeded', name: 'read_documents', label: '阅读项目文档', summary: '已读取人物设定', started_at: Date.now() } })}\n\ndata: {"type":"error","message":"模拟模型连接中断"}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
      return stream({ reply: '评审完成，职业仍需确认。', classification_version: 8, classification: { type: 'other' } })
    }
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await openDoc(); await act(async () => button('模型评审').click())
    assert.match(view.container.querySelector('.sd-activity-scope')!.textContent!, /全剧人物设定/)
    await act(async () => button('重试本轮').click())
    assert.equal(chats.length, 2)
    assert.deepEqual(chats[1].document_action, chats[0].document_action)
    assert.deepEqual(chats[1].messages, chats[0].messages)
    assert.match(view.container.querySelector('.sd-activity-state')!.textContent!, /回复已完成/)
  } finally { await view.destroy() }
})

test('an interrupted write offers recovery and restores its exact saved draft without repeating the model request', async t => {
  let calls = 0, recoveries = 0
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/tool-drafts/draft-1')) {
      recoveries++
      // The first automatic check is temporarily unavailable; manual recovery works.
      if (recoveries === 1) return Response.json({ detail: '模拟刷新失败' }, { status: 503 })
      return Response.json({ ...draft, status: 'saved' })
    }
    if (path.endsWith('/chat/stream')) {
      calls++
      return new Response(`data: ${JSON.stringify({ type: 'activity', activity: { id: 'save', kind: 'tool', status: 'running', name: 'commit_document_draft', label: '确认并保存文档', summary: '正在保存', started_at: Date.now(), input: '{"draft_id":"draft-1","version":"version-1"}' } })}\n\ndata: {"type":"error","message":"模拟连接中断"}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } })
    }
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '确认保存当前草稿'))
    await act(async () => button('发送消息').click())
    assert.equal([...view.container.querySelectorAll('button')].some(node => /重试本轮|重试生成|重新生成/.test(node.textContent || '')), false)
    await act(async () => button('检查草稿与保存结果').click())
    assert.equal(calls, 1); assert.equal(recoveries, 2)
    assert.match(view.container.querySelector('.sd-activity-state')!.textContent!, /已保存/)
    assert.ok(button('查看项目文档'))
    assert.equal([...view.container.querySelectorAll('button')].some(node => node.textContent === '确认保存'), false)
  } finally { await view.destroy() }
})

test('a failed discussion never claims a preexisting draft as its result or reopens its preview', async t => {
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) return new Response('data: {"type":"error","message":"模拟讨论中断"}\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await act(() => button('稍后处理').click())
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '分析人物关系'))
    await act(async () => button('发送消息').click())
    assert.match(view.container.querySelector('.sd-activity-state')!.textContent!, /未完成/)
    assert.equal(view.container.querySelector('[aria-label="剧本草稿预览"]'), null)
    assert.match(view.container.querySelector('.sd-message-failure')!.textContent!, /模拟讨论中断/)
    assert.doesNotMatch(view.container.querySelector('.sd-activity-result')!.textContent!, /模拟讨论中断/)
  } finally { await view.destroy() }
})

test('discarding a returned draft updates the originating task and removes the editable draft action', async t => {
  let pending: ScriptToolDraft | null = null
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: pending, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) { pending = draft; return stream({ reply: '草稿已准备。', tool_draft: pending, classification_version: 8, classification: { type: 'other' } }) }
    if (path.endsWith('/discard')) { pending = null; return Response.json({}) }
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '补齐人物设定'))
    await act(async () => button('发送消息').click())
    assert.match(view.container.querySelector('.sd-activity-state')!.textContent!, /草稿待确认/)
    await act(async () => button('放弃草稿').click())
    assert.match(view.container.querySelector('.sd-activity-state')!.textContent!, /草稿已放弃/)
    assert.equal([...view.container.querySelectorAll('button')].some(node => node.textContent === '查看并编辑草稿'), false)
  } finally { await view.destroy() }
})

test('native completion synchronizes confirmed settings into the next dialogue request', async t => {
  const requests: any[] = []
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) { requests.push(JSON.parse(String(init!.body))); return stream({ reply: '已确认全剧5集，每集60秒。', generation_options: { episode_count: 5, episode_duration: 60 }, classification_version: 8, classification: { type: 'other' } }) }
    if (path.includes('/conversations/')) return Response.json({})
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '全剧5集，每集60秒'))
    await act(async () => button('发送消息').click())
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '继续讨论故事方向'))
    await act(async () => button('发送消息').click())
    assert.equal(requests[1].generation_options.episode_count, 5); assert.equal(requests[1].generation_options.episode_duration, 60)
  } finally { await view.destroy() }
})

test('a lost stream after a save recovers the actual saved draft status instead of offering another save', async t => {
  let saved = false, recovered = false
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: saved ? null : draft, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) { saved = true; return new Response('data: {"type":"progress","text":"正在保存文档…"}\n\n', { headers: { 'Content-Type': 'text/event-stream' } }) }
    if (path.endsWith('/tool-drafts/draft-1')) { recovered = true; return Response.json({ ...draft, status: 'saved' }) }
    if (path.includes('/conversations/')) return Response.json({})
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await act(() => button('稍后处理').click())
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '确认保存当前草稿'))
    await act(async () => button('发送消息').click())
    assert.equal(recovered, true)
    assert.equal([...view.container.querySelectorAll('button')].some(item => item.textContent === '确认写入项目剧本'), false)
  } finally { await view.destroy() }
})

test('execution UI updates live calls, preserves repeated invocations and persists expandable details with history', async t => {
  let channel: ReadableStreamDefaultController<Uint8Array>
  const encoder = new TextEncoder(), requests: Array<{ path: string; body: any }> = []
  const read = { id: 'read-0', kind: 'tool' as const, status: 'running' as const, name: 'read_documents', label: '阅读项目文档', summary: '正在读取人物原文', started_at: Date.now(), round: 1, input: '{"document_ids":["character-doc"]}' }
  const skill = { ...read, id: 'skill', kind: 'skill', status: 'succeeded', name: 'character-consistency', label: '人物一致性', summary: '已加载规则', revision: 'abc123456789', files: ['SKILL.md', 'references/character.md'], input: undefined, duration_ms: 0 }
  const complete = { ...read, status: 'succeeded', summary: '人物原文读取完成', duration_ms: 123, output: '{"content":"林晚是记者"}', targets: [{ kind: 'document', id: doc.id, title: doc.title }] }
  const activity = [skill, ...Array.from({ length: 9 }, (_, index) => ({ ...complete, id: `read-${index}` }))]
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url), body = init?.body ? JSON.parse(String(init.body)) : undefined; requests.push({ path, body })
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json(init?.method === 'PUT' ? {} : { conversations: [] })
    if (path.endsWith('/chat/stream')) return new Response(new ReadableStream({ start(controller) { channel = controller; controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'activity', activity: skill })}\n\ndata: ${JSON.stringify({ type: 'activity', activity: read })}\n\n`)) } }), { headers: { 'Content-Type': 'text/event-stream' } })
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '阅读人物资料'))
    await act(async () => button('发送消息').click())
    const section = view.container.querySelector('.sd-activity')!
    assert.equal(section.querySelector('.sd-activity-toggle')!.getAttribute('aria-expanded'), 'false')
    assert.match(section.querySelector('.sd-activity-current')!.textContent!, /阅读项目文档.*正在读取人物原文/)
    assert.match(section.textContent!, /处理中/)
    assert.equal(view.container.querySelector('.script-director-bubble.is-pending'), null)
    await act(async () => {
      for (const item of activity) channel!.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'activity', activity: item })}\n\n`))
      channel!.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'done', activity, reply: '林晚职业已明确。', classification_version: 8, classification: { type: 'other' } })}\n\n`)); channel!.close()
    })
    assert.equal(section.querySelector('button')!.getAttribute('aria-expanded'), 'false')
    assert.match(section.textContent!, /查阅 1 份文档 · 1 个 Skill 已加载/)
    await act(() => section.querySelector<HTMLButtonElement>('button')!.click())
    await act(() => section.querySelector<HTMLButtonElement>('.sd-activity-toggle')!.click())
    assert.equal(section.querySelectorAll('.is-tool').length, 9)
    assert.equal(section.querySelector('.sd-activity-technical'), null, 'there is no second global copy of the calls')
    const readDetail = section.querySelectorAll('.sd-activity-step.is-tool')[0].querySelector('.sd-activity-calls')!
    assert.equal(readDetail.querySelector('.workspace-disclosure-control')!.getAttribute('aria-expanded'), 'false')
    await act(() => readDetail.querySelector<HTMLElement>('.workspace-disclosure-control')!.click())
    assert.equal(readDetail.querySelector('.workspace-disclosure-control')!.getAttribute('aria-expanded'), 'true')
    assert.match(readDetail.textContent!, /read_documents/); assert.match(readDetail.textContent!, /document_ids/); assert.match(readDetail.textContent!, /林晚是记者/)
    assert.match(section.textContent!, /references\/character.md/)
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 410)) })
    const saved = requests.filter(item => item.path.endsWith('/conversations') && item.body).at(-1)!.body
    assert.equal(saved.messages.at(-1).activity.length, 10)
    assert.equal(saved.messages.at(-1).activity[1].status, 'succeeded')
    assert.equal(saved.messages.at(-1).reply_metadata.execution.request, '阅读人物资料')
    assert.equal(saved.messages.at(-1).reply_metadata.execution.outcome.kind, 'reply')
    const chat = requests.find(item => item.path.endsWith('/chat/stream'))!.body
    assert.ok(chat.messages.every((message: any) => !message.activity), 'trace does not inflate the model conversation or become instructions')
    await view.destroy()
    t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
      if (String(url).endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
      if (String(url).endsWith('/conversations')) return Response.json(init?.method === 'PUT' ? {} : { conversations: [saved] })
      throw new Error(`Unexpected reload request ${url}`)
    })
    const restored = await mount()
    try {
      assert.match(restored.container.querySelector('.sd-activity')!.textContent!, /查阅 1 份文档 · 1 个 Skill 已加载/)
      await act(() => restored.container.querySelector<HTMLButtonElement>('.sd-activity-compact-summary')!.click())
      await act(() => restored.container.querySelector<HTMLButtonElement>('.sd-activity-toggle')!.click())
      assert.equal(restored.container.querySelectorAll('.sd-activity-step.is-tool').length, 9)
      await act(() => restored.container.querySelector<HTMLButtonElement>('.sd-activity-targets button')!.click())
      assert.match(restored.container.querySelector('.sd-document-reader')!.textContent!, /全剧人物设定.*身份待定/s)
    } finally { await restored.destroy() }
  } finally { if (view.container.isConnected) await view.destroy() }
})

test('stopping a streamed operation settles its trace without turning completed steps into failures', async t => {
  const encoder = new TextEncoder()
  const activity = { id: 'model-active', kind: 'model', status: 'running', label: '模型处理请求', summary: '正在处理', started_at: Date.now() - 46_000 }
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ type: 'activity', activity })}\n\n`))
      init!.signal!.addEventListener('abort', () => controller.error(new DOMException('Stopped', 'AbortError')))
    } }), { headers: { 'Content-Type': 'text/event-stream' } })
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '讨论故事'))
    await act(async () => button('发送消息').click())
    assert.match(view.container.querySelector('.sd-activity')!.textContent!, /处理中/)
    assert.match(view.container.querySelector('.sd-activity-wait')!.textContent!, /当前步骤仍在处理中/)
    assert.equal([...view.container.querySelectorAll('.sd-activity button')].some(node => node.textContent === '停止任务'), false, 'the task card does not duplicate the composer stop action')
    const stop = view.container.querySelectorAll<HTMLButtonElement>('button[aria-label="停止生成"]')
    assert.equal(stop.length, 1, 'the composer exposes one stop action while generation is running')
    await act(async () => stop[0].click())
    await act(() => view.container.querySelector<HTMLButtonElement>('.sd-activity-toggle')!.click())
    assert.match(view.container.querySelector('.sd-activity')!.textContent!, /已停止/)
    assert.ok(!view.container.querySelector('.sd-activity-icon.is-running'))
  } finally { await view.destroy() }
})

test('a completed document draft opens its preview immediately even if the server leaves the stream open', async t => {
  let cancelled = false, calls = 0
  const result = { type: 'done', reply: '人物设定草稿已准备。', classification_version: 8, classification: { type: 'other' },
    draft: { stage: 'characters', scope: 'project', episode_number: 0, artifacts: [{ artifact_type: 'characters', title: '全剧人物设定', content: '# 林晚\n调查记者，追踪失踪案件。' }], scenes: [] } }
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/director/draft')) return Response.json({ ...detail.script, artifacts: [{ ...doc, content: '林晚：调查记者。' }] })
    if (path.endsWith('/chat/stream')) {
      calls++
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(result)}\n\n`)) },
        cancel() { cancelled = true },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '继续创作'))
    await act(async () => button('发送消息').click())
    assert.equal(cancelled, true); assert.equal(calls, 1)
    assert.match(view.container.textContent!, /人物设定草稿已准备/)
    assert.match(view.container.querySelector('[aria-label="剧本草稿预览"]')!.textContent!, /调查记者，追踪失踪案件/)
    assert.ok(button('确认保存'))
    assert.match(view.container.querySelector('.sd-activity-state')!.textContent!, /草稿待确认/)
    await act(async () => button('确认保存').click())
    assert.match(view.container.querySelector('.sd-activity-state')!.textContent!, /已保存/)
    assert.equal(view.container.querySelector('button[aria-label="停止生成"]'), null)
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '继续讨论'))
    assert.equal(button('发送消息').disabled, false)
  } finally { await view.destroy() }
})

test('workflow draft keeps the server source version through save conflicts and local restoration instead of adopting the current source', async t => {
  for (const sourceVersion of ['generated-source-version', null]) await t.test(sourceVersion === null ? 'generated without a source' : 'generated from an earlier source', async t => {
    const content = '# 林晚\n调查记者，追踪失踪案件。\n候选原文与未涉及的设定须保留。'
    const result = { reply: '人物设定草稿已准备。', classification_version: replyClassificationVersion, classification: { type: 'other' },
      draft: { stage: 'characters', scope: 'project', episode_number: 0, source_version: sourceVersion, intent: 'stage_design', artifact_types: ['characters'],
        artifacts: [{ artifact_type: 'characters', title: '全剧人物设定', content }], scenes: [] } }
    const sourceDocument = { project_id: detail.id, filename: '已经替换的当前原稿.txt', content: '这是后来上传的新剧本，不能成为旧候选稿的保存基准。', updated_at: '2026-10-16T10:00:00.000Z',
      analysis: { id: 'current-analysis', source_version: 'current-analysis-source', model_id: model.id, status: 'ready', phase: 'ready', completed_chunks: 1, total_chunks: 1, sections: [], error: null, updated_at: '2026-10-16T10:00:01.000Z' } }
    const submitted: any[] = []
    t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
      const path = String(url), body = init?.body ? JSON.parse(String(init.body)) : undefined
      if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
      if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
      if (path.endsWith('/chat/stream')) return stream(result)
      if (path.endsWith('/director/draft')) {
        assert.equal(init?.method, 'PUT'); submitted.push(body)
        return Response.json({ detail: '文稿来源已变化，草稿仍保留，请重新生成核对后保存' }, { status: 409 })
      }
      throw new Error(`Unexpected request ${path}`)
    })
    const draftKey = `script-director-draft:${detail.id}`
    const view = await mount()
    try {
      await act(() => setInput('textarea[aria-label="剧本创作对话"]', '生成全剧人物设定'))
      await act(async () => button('发送消息').click())
      assert.equal(JSON.parse(window.localStorage.getItem(draftKey)!).source_version, sourceVersion)
      assert.deepEqual(JSON.parse(window.localStorage.getItem(draftKey)!).workflow.artifact_types, ['characters'])
      assert.equal(JSON.parse(window.localStorage.getItem(draftKey)!).workflow.intent, 'stage_design')
      await act(async () => button('确认保存').click())
      assert.equal(submitted[0].source_version, sourceVersion)
      assert.equal(submitted[0].intent, 'stage_design'); assert.deepEqual(submitted[0].artifact_types, ['characters'])
      assert.equal(submitted[0].artifacts[0].content, content)
      assert.match(view.container.textContent!, /文稿来源已变化/)
      assert.ok(view.container.querySelector('[aria-label="剧本草稿预览"]'), 'a rejected save leaves the preview open')
      assert.equal(JSON.parse(window.localStorage.getItem(draftKey)!).artifacts[0].content, content)
      assert.equal(JSON.parse(window.localStorage.getItem(draftKey)!).source_version, sourceVersion)
    } finally { await view.destroy() }

    const reopened = await mount(detail, true, sourceDocument)
    try {
      assert.equal(JSON.parse(window.localStorage.getItem(draftKey)!).source_version, sourceVersion, 'restoring local data retains an explicit null as well as a hash')
      await act(() => button('稍后处理').click())
      assert.match(reopened.container.querySelector('[aria-label="原剧本来源"]')!.textContent!, /已经替换的当前原稿/)
      await act(() => button('审阅草稿').click())
      assert.match(reopened.container.querySelector('[aria-label="剧本草稿预览"]')!.textContent!, /候选原文与未涉及的设定须保留/)
      await act(async () => button('确认保存').click())
      assert.deepEqual(submitted.map(body => body.source_version), [sourceVersion, sourceVersion], 'a current upload never replaces the draft source version')
      assert.equal(submitted[1].intent, 'stage_design'); assert.deepEqual(submitted[1].artifact_types, ['characters'], 'reopening never expands the retained task contract')
      assert.equal(submitted[1].artifacts[0].content, content)
      assert.match(reopened.container.textContent!, /文稿来源已变化/)
      assert.ok(reopened.container.querySelector('[aria-label="剧本草稿预览"]'))
      const preserved = JSON.parse(window.localStorage.getItem(draftKey)!)
      assert.equal(preserved.source_version, sourceVersion)
      assert.equal(preserved.artifacts[0].content, content, '409 preserves the candidate for review or a later retry')
    } finally { await reopened.destroy() }
  })
})

test('a skipped question becomes a completed historical task while keeping the skip button wording', async t => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) {
      calls++
      return calls === 1 ? stream({ reply: '你想采用哪个职业？', stage_context: directorStageContext(detail.script, { explicit: { stage: 'characters', episode_number: 0 } }), classification_version: replyClassificationVersion, classification_source: 'function_call', classification: {
        type: 'choice_request', status: 'pending', interaction: { stage: 'characters', purpose: 'setting' }, question: '选择林晚职业', options: [{ id: 'a', title: '记者', text: '调查记者' }, { id: 'b', title: '医生', text: '外科医生' }],
      } }) : stream({ reply: '我选择调查记者，后续沿用这个设定。', classification_version: replyClassificationVersion, classification: { type: 'other' } })
    }
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '讨论林晚职业'))
    await act(async () => button('发送消息').click())
    assert.match(view.container.querySelector('.sd-activity-state')!.textContent!, /待你回答/)
    await act(async () => button('跳过').click())
    assert.equal(calls, 2)
    assert.match(view.container.querySelector('.sd-activity-result')!.textContent!, /已跳过，交由模型决定/)
    assert.equal([...view.container.querySelectorAll('.sd-activity-state')].some(node => node.textContent === '待你回答'), false)
  } finally { await view.destroy() }
})

test('a stalled connection exits pending state, preserves received text and fails only the unfinished steps', async t => {
  let cancelled = false, calls = 0
  const modelStep = { id: 'model-wait', kind: 'model', status: 'running', label: '模型处理请求', summary: '正在处理', started_at: Date.now() }
  const skill = { id: 'skill-ok', kind: 'skill', status: 'succeeded', label: '人物一致性', summary: '规则已加载', started_at: Date.now(), duration_ms: 0 }
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) {
      calls++
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode([ { type: 'activity', activity: skill }, { type: 'activity', activity: modelStep }, { type: 'delta', text: '已收到的人物分析内容。' } ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''))) },
        cancel() { cancelled = true },
      }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '分析人物'))
    await act(async () => button('发送消息').click())
    assert.ok(button('停止生成'))
    await act(async () => { t.mock.timers.tick(directorStreamIdleTimeoutMs - 1) })
    assert.ok(button('停止生成'))
    await act(async () => { t.mock.timers.tick(1) })
    assert.equal(cancelled, true); assert.equal(calls, 1, 'timeout must not retry a request that may have written a draft')
    assert.equal(view.container.querySelector('button[aria-label="停止生成"]'), null)
    assert.match(view.container.textContent!, /已收到的人物分析内容/)
    assert.match(view.container.textContent!, /60 秒未收到服务事件/)
    assert.equal(view.container.querySelector('.script-director-error'), null, 'a chat failure belongs to its reply, without a second global banner')
    assert.equal(view.container.querySelectorAll('.sd-message-failure').length, 1)
    assert.match(view.container.querySelector('.sd-message-failure')!.textContent!, /本轮未完成.*60 秒未收到服务事件/s)
    assert.equal(view.container.querySelectorAll('.sd-message-failure .sd-message-timing').length, 1)
    const failedReply = view.container.querySelector('.sd-message-failure')!.closest('.script-director-message')!
    assert.match(failedReply.querySelector('.script-director-bubble')!.textContent!, /已收到的人物分析内容/)
    assert.doesNotMatch(failedReply.querySelector('.script-director-bubble')!.textContent!, /60 秒未收到服务事件/)
    assert.doesNotMatch(failedReply.querySelector('.sd-activity-result')!.textContent!, /60 秒未收到服务事件/)
    await act(() => view.container.querySelector<HTMLButtonElement>('.sd-activity-toggle')!.click())
    assert.match(view.container.querySelector('.sd-activity-step.is-model')!.textContent!, /未完成/)
    assert.match(view.container.querySelector('.sd-activity-step.is-skill')!.textContent!, /规则已加载/)
    assert.ok(!view.container.querySelector('.sd-activity-icon.is-running'))
    assert.equal(button('发送消息').disabled, false)
  } finally { await view.destroy() }
})

test('execution sequence nests calls, keeps active ancestors in progress and retains durations and disclosure state', async () => {
  const { default: DirectorActivity } = await import('../src/features/script/DirectorActivity')
  const started_at = Date.now() - 5000
  const task = { id: 'task', kind: 'context' as const, scope: 'task' as const, status: 'running' as const, label: '生成阶段草稿', summary: '按栏目生成', started_at }
  const phase = { ...task, id: 'phase', scope: 'step' as const, parent_id: task.id, label: '生成故事梗概' }
  const directory = { ...phase, id: 'directory', parent_id: phase.id, label: '筛选第 1/2 批剧情目录' }
  const request = { ...phase, id: 'request', kind: 'model' as const, parent_id: directory.id, label: '模型筛选剧情目录', request_bytes: 12345,
    input_tokens: 60315, output_tokens: 28391, reasoning_tokens: 4096, output_limit: 32768,
    estimated_input_tokens: 72000, context_window_tokens: 128000, reserved_output_tokens: 32768 }
  const reused = { ...phase, id: 'reused', label: '建立共同骨架', status: 'succeeded' as const, reused: true, duration_ms: 0 }
  const notice = { id: 'notice', kind: 'context' as const, status: 'succeeded' as const, label: '正在生成旧栏目', summary: '开始处理', started_at, duration_ms: 1 }
  const activity = [task, reused, phase, directory, request, notice]
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  try {
    await act(async () => root.render(<MantineProvider><DirectorActivity activity={activity} pending /></MantineProvider>))
    assert.match(container.querySelector('.sd-activity-current')!.textContent!, /生成故事梗概.*按栏目生成/)
    assert.doesNotMatch(container.querySelector('.sd-activity-current')!.textContent!, /当前调用/)
    assert.match(container.querySelector('.sd-activity-task')!.textContent!, /生成阶段草稿.*进行中/)
    assert.equal(container.querySelector('.sd-activity-task .script-director-spinner'), null)
    await act(() => container.querySelector<HTMLButtonElement>('.sd-activity-toggle')!.click())
    const rows = container.querySelectorAll('.sd-activity-step')
    assert.equal(rows.length, 2)
    assert.match(rows[0].textContent!, /建立共同骨架.*已复用/); assert.equal(rows[0].querySelector('.sd-activity-row time'), null)
    assert.match(rows[1].querySelector('.sd-activity-row')!.textContent!, /生成故事梗概.*进行中/)
    assert.equal(rows[1].querySelector('.sd-activity-row .script-director-spinner'), null)
    const notices = container.querySelector('.sd-activity-notices')!
    assert.equal(notices.querySelector('.workspace-disclosure-control')!.getAttribute('aria-expanded'), 'false')
    await act(() => notices.querySelector<HTMLElement>('.workspace-disclosure-control')!.click())
    assert.match(notices.textContent!, /过程提示.*1 条.*正在生成旧栏目.*开始处理/s)
    assert.equal(notices.querySelector('.sd-activity-status, time, .sd-activity-calls'), null)
    assert.equal(container.querySelector('.sd-activity-technical'), null)
    const calls = rows[1].querySelector('.sd-activity-calls')!
    await act(() => calls.querySelector<HTMLElement>('.workspace-disclosure-control')!.click())
    assert.match(calls.textContent!, /步骤用时包含内部调用/)
    const directoryCall = calls.querySelector('[data-activity-id="directory"]')!
    assert.match(directoryCall.textContent!, /进行中/)
    assert.equal(directoryCall.querySelector('.script-director-spinner'), null)
    const requestCall = calls.querySelector('[data-activity-id="request"]')!
    assert.ok(requestCall.querySelector('.script-director-spinner'))
    assert.equal(container.querySelectorAll('.script-director-spinner').length, 1)
    await act(() => requestCall.querySelector<HTMLElement>('.workspace-disclosure-control')!.click())
    await act(async () => root.render(<MantineProvider><DirectorActivity activity={activity.map(event => event.status === 'running' ? { ...event, status: 'succeeded', duration_ms: 2345 } : event)} /></MantineProvider>))
    assert.equal(container.querySelector('.sd-activity-icon.is-running'), null)
    assert.equal(requestCall.querySelector('.workspace-disclosure-control')!.getAttribute('aria-expanded'), 'true', 'live updates preserve expanded call details')
    assert.match(requestCall.querySelector('time')!.textContent!, /2.3 秒/)
    assert.doesNotMatch(requestCall.textContent!, /字节|Token|tokens|容量预检|请求输出上限|60,315|28,391|4,096|32,768/)
    assert.equal(requestCall.querySelector('.sd-activity-capacity'), null)
    assert.match(container.querySelector('.sd-activity-task time')!.textContent!, /2.3 秒/)
    await act(async () => root.render(<MantineProvider><DirectorActivity activity={activity.map(event => event.id === request.id
      ? { ...event, context_window_tokens: undefined, reserved_output_tokens: undefined } : event)} /></MantineProvider>))
    assert.equal(requestCall.querySelector('.sd-activity-capacity'), null)
    await act(async () => root.render(<MantineProvider><DirectorActivity activity={activity.map(event => event.id === request.id
      ? { ...event, estimated_input_tokens: undefined, context_window_tokens: undefined, reserved_output_tokens: undefined } : event)} /></MantineProvider>))
    assert.equal(requestCall.querySelector('.sd-activity-capacity'), null, 'legacy requests without capacity metrics do not invent a checked window')
    assert.doesNotMatch(requestCall.textContent!, /实际 Token 用量以供应商返回为准/)
    assert.doesNotMatch(requestCall.textContent!, /输入 60,315/)
    await act(async () => root.render(<MantineProvider><DirectorActivity activity={activity} /></MantineProvider>))
    assert.equal(container.querySelector('.script-director-spinner'), null, 'terminal history cannot leave old running records spinning')
    assert.match(container.querySelector('.sd-activity-task')!.textContent!, /未记录完成/)
  } finally { await act(() => root.unmount()); container.remove() }
})

for (const noticeParent of ['task', 'draft']) {
  test(`continuation progress under ${noticeParent} stays a process notice while the draft and real calls retain their states`, async () => {
    const { default: DirectorActivity } = await import('../src/features/script/DirectorActivity')
    const started_at = Date.now() - 605000
    const task = { id: 'task', kind: 'context' as const, scope: 'task' as const, status: 'running' as const, label: '生成阶段草稿', summary: '正在生成全剧大纲', started_at }
    const completed = ['读取原剧本', '核对创作要求', '建立共同骨架', '准备阶段资料'].map((label, index) => ({
      ...task, id: `prepare-${index}`, scope: 'step' as const, parent_id: task.id, status: 'succeeded' as const, label, duration_ms: 100,
    }))
    const phase = { ...task, id: 'draft', scope: 'step' as const, parent_id: task.id, step_id: 'draft', label: '编写阶段草稿', summary: '完成后校验并保留当前步骤结果' }
    const initial = { ...phase, id: 'initial', kind: 'model' as const, parent_id: phase.id, status: 'failed' as const,
      label: '模型编写完整阶段草稿', summary: '输出截断，已保留 8 份文档', duration_ms: 562000, output: '已完成的八份文档内容' }
    const continuation = { ...phase, id: 'continuation', kind: 'model' as const, parent_id: phase.id,
      label: '模型继续编写未完成内容', summary: '正在补齐剩余文档', started_at: started_at + 562000 }
    const notice = { ...phase, id: 'notice', scope: 'notice' as const, parent_id: noticeParent, status: 'succeeded' as const,
      label: '继续未完成内容', summary: '已保留 8 份完整文档，正在接续第 9 份文档。', started_at: continuation.started_at, duration_ms: 1 }
    const activity = [task, ...completed, phase, initial, notice, continuation]
    const original = structuredClone(activity)
    const container = document.createElement('div'); document.body.append(container)
    const root = createRoot(container)
    try {
      await act(async () => root.render(<MantineProvider><DirectorActivity activity={activity} pending /></MantineProvider>))
      assert.match(container.querySelector('.sd-activity-state')!.textContent!, /处理中/)
      assert.match(container.querySelector('.sd-activity-current')!.textContent!, /编写阶段草稿.*正在补齐剩余文档/s)
      await act(() => container.querySelector<HTMLButtonElement>('.sd-activity-toggle')!.click())
      const steps = container.querySelectorAll('.sd-activity-step')
      assert.equal(steps.length, 5, 'continuation notices must not create a sixth execution step')
      const draftStep = steps[4]
      assert.equal(draftStep.getAttribute('data-activity-id'), phase.id)
      assert.equal(draftStep.querySelector('.sd-activity-step-number')!.textContent, '5')
      assert.match(draftStep.querySelector('.sd-activity-row')!.textContent!, /编写阶段草稿.*进行中/)
      assert.equal(container.querySelector('.sd-activity-step[data-activity-id="notice"]'), null)
      assert.doesNotMatch(container.textContent!, /等待子步骤|历史记录仅表示开始处理|开始提示/)

      const calls = draftStep.querySelector('.sd-activity-calls')!
      assert.match(calls.querySelector('.workspace-disclosure-control')!.textContent!, /2 条记录/)
      await act(() => calls.querySelector<HTMLElement>('.workspace-disclosure-control')!.click())
      assert.equal(calls.querySelectorAll('.sd-activity-call').length, 2)
      const initialCall = calls.querySelector('[data-activity-id="initial"]')!
      const continuationCall = calls.querySelector('[data-activity-id="continuation"]')!
      assert.match(initialCall.textContent!, /模型编写完整阶段草稿.*未完成.*输出截断，已保留 8 份文档/s)
      assert.match(initialCall.querySelector('time')!.textContent!, /9 分 22 秒/)
      await act(() => initialCall.querySelector<HTMLElement>('.workspace-disclosure-control')!.click())
      assert.match(initialCall.textContent!, /已完成的八份文档内容/)
      assert.match(continuationCall.textContent!, /模型继续编写未完成内容.*进行中/s)
      await act(() => continuationCall.querySelector<HTMLElement>('.workspace-disclosure-control')!.click())
      assert.equal(container.querySelectorAll('.script-director-spinner').length, 1)

      const notices = container.querySelector('.sd-activity-notices')!
      const noticeToggle = notices.querySelector<HTMLElement>('.workspace-disclosure-control')!
      assert.equal(noticeToggle.getAttribute('aria-expanded'), 'false')
      await act(() => noticeToggle.click())
      assert.match(notices.textContent!, /过程提示.*1 条.*继续未完成内容.*已保留 8 份完整文档，正在接续第 9 份文档。/s)
      assert.equal(notices.querySelectorAll('[data-activity-id="notice"]').length, 1)
      assert.equal(notices.querySelector('.sd-activity-step-number, .sd-activity-status, time, .sd-activity-calls, .script-director-spinner'), null)

      const finished = activity.map(event => event.id === continuation.id ? { ...event, status: 'succeeded' as const, duration_ms: 43800 }
        : event.status === 'running' ? { ...event, status: 'succeeded' as const, duration_ms: 605800 } : event)
      await act(async () => root.render(<MantineProvider><DirectorActivity activity={finished} /></MantineProvider>))
      assert.equal(container.querySelectorAll('.sd-activity-step').length, 5)
      assert.equal(continuationCall.querySelector('.workspace-disclosure-control')!.getAttribute('aria-expanded'), 'true')
      assert.equal(noticeToggle.getAttribute('aria-expanded'), 'true')
      assert.match(continuationCall.textContent!, /已完成/)
      assert.match(continuationCall.querySelector('time')!.textContent!, /43.8 秒/)
      assert.match(initialCall.textContent!, /未完成/)
      assert.match(initialCall.querySelector('time')!.textContent!, /9 分 22 秒/)
      assert.equal(container.querySelector('.script-director-spinner'), null)
      assert.deepEqual(activity, original, 'display updates never rewrite the original trace')
    } finally { await act(() => root.unmount()); container.remove() }
  })
}

test('server heartbeats keep work pending beyond the browser deadline until an authoritative server result', async t => {
  let channel!: ReadableStreamDefaultController<Uint8Array>, cancelled = false, calls = 0
  const encoder = new TextEncoder()
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) {
      calls++
      return new Response(new ReadableStream({ start(controller) { channel = controller }, cancel() { cancelled = true } }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount()
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '编写阶段草稿'))
    await act(async () => button('发送消息').click())
    for (let elapsed = 30_000; elapsed < directorStreamTotalTimeoutMs; elapsed += 30_000) {
      await act(async () => { t.mock.timers.tick(30_000); channel.enqueue(encoder.encode('data: {"type":"heartbeat"}\n\n')) })
      assert.ok(button('停止生成'))
    }
    assert.doesNotMatch(view.container.textContent!, /heartbeat|连接已中断/)
    await act(async () => { t.mock.timers.tick(30_000) })
    assert.equal(cancelled, false); assert.equal(calls, 1)
    assert.ok(button('停止生成'))
    await act(async () => { channel.enqueue(encoder.encode('data: {"type":"done","reply":"后端已完成独立复核，草稿待确认。"}\n\n')); channel.close() })
    assert.equal(view.container.querySelector('button[aria-label="停止生成"]'), null)
    assert.match(view.container.textContent!, /后端已完成独立复核/)
    assert.doesNotMatch(view.container.textContent!, /本轮对话处理超时|已停止生成/)
  } finally { await view.destroy() }
})


const emptyProject = { ...detail, script: { ...detail.script, outline: '', characters: '', artifacts: [], scenes: [], generation_options: {} } } as ProjectDetail
function stateFor(project: ProjectDetail, next_step: CreationNextStep | null = null, status: ScriptCreationState['status'] = next_step ? 'ready' : 'direction'): ScriptCreationState {
  return { version: 'state-version', status, next_step, stage_context: directorStageContext(project.script), saved_episodes: [] }
}
const outlineStep: CreationNextStep = { id: 'ready-outline', stage: 'outline', episode_number: 0, purpose: 'generate', summary: '主线已明确，可以整理大纲。', basis: '林晚调查怪谈，创作者授权补齐细节。', document_ids: [], source: 'model' }

test('initial direction discussion leads to one native outline action, then saving advances to characters', async t => {
  let creation = stateFor(emptyProject), pending: ScriptToolDraft | null = null, chatCalls = 0
  let refreshedProject = emptyProject
  const requests: any[] = []
  const artifacts = scriptStageArtifacts.outline.map(artifact_type => ({ artifact_type, title: scriptArtifactLabels[artifact_type], content: `${scriptArtifactLabels[artifact_type]}：林晚调查城市怪谈。` }))
  const created: ScriptToolDraft = { id: 'outline-draft', version: 'outline-v1', kind: 'create', summary: '全剧大纲草稿', status: 'pending',
    workflow: { stage: 'outline', scope: 'project', episode_number: 0, intent: 'stage_design', artifact_types: [...scriptStageArtifacts.outline], artifacts, scenes: [] },
    documents: artifacts.map(doc => ({ ...doc, id: `${doc.artifact_type}:0`, episode_number: 0, version: '', original_content: '', replacements: [] })) }
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url), body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (path.endsWith('/tools-state')) return Response.json({ draft: pending, decisions: [], creation })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) {
      requests.push(body); chatCalls++
      if (chatCalls === 1) return stream({ reply: JSON.stringify({ kind: 'choices', question: '怪谈的代价是什么？', interaction: { stage: 'outline', purpose: 'setting' }, options: [{ id: 'memory', title: '失去记忆', text: '每次使用力量失去一段记忆。' }, { id: 'life', title: '消耗寿命', text: '每次使用力量消耗寿命。' }] }), classification_version: replyClassificationVersion, classification: { type: 'choice_request', status: 'pending', question: '怪谈的代价是什么？', interaction: { stage: 'outline', purpose: 'setting' }, options: [{ id: 'memory', title: '失去记忆', text: '每次使用力量失去一段记忆。' }, { id: 'life', title: '消耗寿命', text: '每次使用力量消耗寿命。' }] }, creation })
      if (chatCalls === 2) { creation = stateFor(emptyProject, outlineStep); return stream({ reply: outlineStep.summary, classification_version: replyClassificationVersion, classification: { type: 'other' }, creation }) }
      pending = created; creation = stateFor(emptyProject, null, 'review')
      return stream({ reply: '大纲草稿已准备，请检查后保存。', tool_draft: pending, classification_version: replyClassificationVersion, classification: { type: 'other' }, creation })
    }
    if (path.endsWith('/tool-drafts/outline-draft') && init?.method === 'PUT') {
      assert.equal(body.documents.length, 9)
      assert.equal(body.documents.find((doc: any) => doc.id === 'outline:0').content, '林晚沿线索追查城市怪谈。')
      pending = { ...created, version: 'outline-v2', documents: created.documents.map(doc => ({ ...doc, content: body.documents.find((item: any) => item.id === doc.id).content })) }
      return Response.json(pending)
    }
    if (path.endsWith('/commit')) {
      assert.equal(body.approved, true); assert.equal(body.version, 'outline-v2')
      const saved = { ...pending, status: 'saved' }; pending = null
      refreshedProject = { ...emptyProject, script: { ...emptyProject.script, outline: saved.documents![0].content,
        artifacts: saved.documents!.map(document => ({ ...doc, ...document, id: `saved-${document.artifact_type}` })) } }
      creation = stateFor(refreshedProject, { ...outlineStep, id: 'ready-characters', stage: 'characters', summary: '大纲已保存', source: 'progress' })
      return Response.json(saved)
    }
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount(emptyProject, false, null, undefined, () => refreshedProject)
  try {
    assert.ok(button('探索故事方向'))
    await act(() => button('对话工具').click())
    assert.ok(!view.container.textContent!.includes('编辑发送提示词'))
    await act(() => button('对话工具').click())
    assert.equal([...view.container.querySelectorAll('button')].filter(item => item.textContent === '生成全剧大纲').length, 0)
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '林晚调查城市怪谈，帮我确定故事方向。'))
    await act(async () => button('发送消息').click())
    assert.ok(view.container.querySelector('[aria-label="当前待回答问题"]'))
    assert.equal(view.container.querySelector('.sd-creation-actions > button'), null)
    await act(async () => button('跳过').click())
    assert.equal(requests[1].question_response.status, 'skipped'); assert.equal(requests[1].use_tools, true)
    assert.equal(view.container.querySelectorAll('.sd-creation-actions > button').length, 1)
    await act(async () => button('生成全剧故事大纲').click())
    assert.equal(requests[2].use_tools, true); assert.equal(requests[2].next_step_id, outlineStep.id)
    assert.deepEqual(requests[2].workflow, { stage: 'outline', scope: 'project', episode_number: 0, intent: 'stage_design', artifact_types: [...scriptStageArtifacts.outline] })
    assert.match(view.container.querySelector('[aria-label="剧本草稿预览"]')!.textContent!, /林晚调查城市怪谈/)
    assert.equal(view.container.querySelector('.sd-creation-actions'), null)
    assert.match(view.container.querySelector('.sd-document-meta')!.textContent!, /9 份文档/)
    const draftSelect = view.container.querySelector<HTMLInputElement>('[aria-label="选择草稿文档"]')!
    await act(() => draftSelect.click())
    const draftListbox = document.getElementById(draftSelect.getAttribute('aria-controls')!)!
    assert.ok(draftListbox)
    const options = [...draftListbox.querySelectorAll<HTMLElement>('[role="option"]')]
    assert.equal(options.length, 9)
    await act(() => options.find(option => option.textContent === '概要设计')!.click())
    await act(() => button('编辑').click())
    await act(() => setInput('textarea[aria-label="编辑草稿：概要设计"]', '林晚沿线索追查城市怪谈。'))
    await act(async () => button('确认保存').click())
    assert.ok(button('生成全剧人物设定'))
    const nextStage = view.container.querySelector('[aria-label="当前创作状态"]')!
    assert.match(nextStage.querySelector('strong')!.textContent!, /人物/)
    assert.equal(nextStage.querySelector('[role="status"]')!.textContent, '讨论中', 'the next stage does not inherit the saved state of the previous outline')
    assert.equal(view.container.querySelectorAll('.sd-creation-actions > button').length, 1)
    assert.equal([...view.container.querySelectorAll('button')].some(item => item.textContent === '探索故事方向' || item.textContent === '更新全剧大纲'), false)
  } finally { await view.destroy() }
})

test('historical workflow text does not recreate an unvalidated or duplicate generate button', async t => {
  const context = directorStageContext(emptyProject.script)
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [], creation: stateFor(emptyProject) })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [{ id: 'old', label: '旧对话', messages: [{ id: 'user', role: 'user', text: '我想聊聊方向' }, { id: 'old-action', role: 'assistant', text: JSON.stringify({ kind: 'workflow_action', interaction: { stage: 'outline', purpose: 'generate' }, intro: '可以生成大纲' }), stage_context: context, classification_version: replyClassificationVersion, classification: { type: 'workflow_action', interaction: { stage: 'outline', purpose: 'generate' } } }] }] })
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount(emptyProject)
  try {
    assert.equal(Boolean(view.container.querySelector('.sd-creation-actions > button')), false, 'history must not recreate a generation action')
    assert.equal(Boolean(view.container.querySelector('[aria-label="当前阶段创作操作"]')), false, 'history must not create a stage operation')
    assert.doesNotMatch(view.container.textContent!, /正在确定故事方向/)
    assert.equal(view.container.querySelector('.sd-creation-progress')?.textContent, outlineGenerationIssue(emptyProject.script), 'only the current outline prerequisite is shown')
  } finally { await view.destroy() }
})

test('stale next-step response clears the button and never reissues generation automatically', async t => {
  let invalidated = false, calls = 0
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [], creation: stateFor(emptyProject, invalidated ? null : outlineStep) })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) { calls++; invalidated = true; return Response.json({ message: '创作进度或设定已变化，请查看当前步骤后重新操作' }, { status: 409 }) }
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount(emptyProject)
  try {
    await act(async () => button('生成全剧故事大纲').click())
    assert.equal(calls, 1)
    assert.equal([...view.container.querySelectorAll('button')].some(item => item.textContent === '生成全剧故事大纲'), false)
    assert.match(view.container.textContent!, /创作进度或设定已变化/)
  } finally { await view.destroy() }
})

test('a saved first episode exposes storyboard handoff while later episodes remain unwritten', async t => {
  const episodeProject = { ...detail, script: { ...detail.script, artifacts: [doc, { ...doc, id: 'locations', artifact_type: 'locations', content: '车站' }, { ...doc, id: 'props', artifact_type: 'props', content: '怀表' }, { ...doc, id: 'episode-1', artifact_type: 'episode_script', episode_number: 1, title: '第1集正文' }], scenes: [{ id: 'scene-1', project_id: detail.id, episode_number: 1, heading: '车站', duration: 8 }], generation_options: { episode_count: 3 } } } as unknown as ProjectDetail
  const next = { ...outlineStep, id: 'episode-2', stage: 'episode' as const, episode_number: 2, source: 'progress' as const }
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [], creation: stateFor(episodeProject, next) })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount(episodeProject)
  try {
    assert.ok(button('生成第 2 集正文'))
    assert.ok(view.container.querySelector('[aria-label="故事板制作"]'))
    assert.equal(button('规划分镜').disabled, false)
    assert.equal(view.container.querySelector<HTMLInputElement>('[aria-label="选择制作分镜的集数"]')!.value, '第 1 集')
  } finally { await view.destroy() }
})

test('a delayed initial state cannot overwrite a newer native proposal', async t => {
  let releaseInitial!: (response: Response) => void, stateCalls = 0
  const initial = new Promise<Response>(resolve => { releaseInitial = resolve })
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return ++stateCalls === 1 ? initial : Response.json({ draft: null, decisions: [], creation: stateFor(emptyProject, outlineStep) })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) return stream({ reply: outlineStep.summary, classification_version: replyClassificationVersion, classification: { type: 'other' }, creation: stateFor(emptyProject, outlineStep) })
    if (path.includes('/conversations/')) return Response.json({})
    throw new Error(`Unexpected request ${path}`)
  })
  const view = await mount(emptyProject)
  try {
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '林晚调查怪谈，其他细节你来定。'))
    await act(async () => button('发送消息').click())
    assert.ok(button('生成全剧故事大纲'))
    await act(async () => releaseInitial(Response.json({ draft: null, decisions: [], creation: stateFor(emptyProject) })))
    assert.ok(button('生成全剧故事大纲'))
    assert.equal(view.container.querySelectorAll('.sd-creation-actions > button').length, 1)
  } finally { await view.destroy() }
})

test('settings option Escape retains the dialog and draft; cancelling never saves project settings', async t => {
  const writes: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url)
    if (init?.method && init.method !== 'GET') writes.push(path)
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    return Response.json({})
  })
  const view = await mount()
  const escape = async (node: HTMLElement) => act(() => node.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
  try {
    await openHeaderTool('剧本设定')
    const dialog = document.querySelector('.script-director-settings-modal')!
    assert.ok(dialog)
    const audience = [...document.querySelectorAll<HTMLButtonElement>('.script-director-auto-card')].find(node => node.textContent?.includes('目标受众'))!
    await act(() => audience.click())
    await act(() => button('男频').click())
    const audienceInput = document.querySelector<HTMLInputElement>('.script-director-auto-popover input')!
    await act(() => audienceInput.dispatchEvent(new dom.window.MouseEvent('mousedown', { bubbles: true })))
    assert.ok(document.querySelector('.script-director-auto-popover'), 'clicking a portaled input keeps its editor open')
    await act(() => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')!.set!.call(audienceInput, '全年龄观众')
      audienceInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
    })
    assert.ok(document.querySelector('.script-director-auto-popover'), 'typing in the portaled input keeps its editor open')
    assert.match(audience.textContent!, /全年龄观众/)
    await escape(audienceInput)
    assert.equal(document.querySelector('.script-director-settings-modal'), dialog)
    assert.equal(document.querySelector('.script-director-auto-popover'), null)
    assert.match(audience.textContent!, /全年龄观众/)
    await act(() => document.querySelector<HTMLButtonElement>('.script-director-structure-card')!.click())
    await escape(document.querySelector<HTMLElement>('[role="slider"][aria-label="预计集数"]')!)
    assert.equal(document.querySelector('.script-director-settings-modal'), dialog)
    assert.equal(document.querySelector('.script-director-structure-popover'), null)
    await act(() => button('取消').click())
    assert.equal(document.querySelector('.script-director-settings-modal'), null)
    assert.equal(writes.filter(path => path.endsWith('/script') || path.includes('/canvas')).length, 0)
    await openHeaderTool('剧本设定')
    assert.match(document.querySelector('.script-director-auto-card')!.textContent!, /自动/)
  } finally { await view.destroy() }
})

function savedStagesProject(): ProjectDetail {
  return { ...detail, script: { ...detail.script, artifacts: [
    ...['outline', 'characters', 'locations', 'props'].map((stage, index) => ({ ...doc, id: `${stage}-saved`, artifact_type: stage, title: stage, content: `${stage}完整原文`, position: index })),
    { ...doc, id: 'episode-1', artifact_type: 'episode_script', episode_number: 1, title: '第一集', content: '确认的分集正文', position: 4 },
  ] } } as ProjectDetail
}
function mockStageChat(t: any, project: ProjectDetail, requests: any[], response?: object) {
  const next = { id: 'next-episode', stage: 'episode', episode_number: 2, purpose: 'generate', summary: '继续第二集', basis: '', document_ids: [], source: 'progress' } as CreationNextStep
  const creation = stateFor(project, next)
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const path = String(url)
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [], creation })
    if (path.endsWith('/chat/stream')) {
      const request = JSON.parse(String(init?.body)); requests.push(request)
      return stream({ reply: '正在处理所选阶段', creation, classification: { type: 'other' }, classification_version: replyClassificationVersion,
        stage_context: directorStageContext(project.script, { explicit: request.workflow }), ...response })
    }
    throw new Error(`Unexpected ${path}`)
  })
}

test('new stage buttons lock future work and saved scenes expose three distinct actions', async t => {
  const requests: any[] = []
  mockStageChat(t, detail, requests)
  const view = await mount()
  try {
    const row = view.container.querySelector('[aria-label="阶段处理"]')!
    assert.equal([...row.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === '道具设计')!.disabled, true)
    assert.equal([...row.querySelectorAll<HTMLButtonElement>('button')].find(node => node.textContent === '场景设计')!.disabled, false)
    assert.ok(button('处理已保存的人物设定'))
    assert.deepEqual(requests, [])
  } finally { await view.destroy() }
  const saved = savedStagesProject()
  mockStageChat(t, saved, requests)
  const second = await mount(saved)
  try {
    await act(() => button('处理已保存的场景设计').click())
    assert.ok(button('局部修改')); assert.ok(button('重新设计')); assert.ok(button('补齐栏目 · 缺 3 项'))
    assert.deepEqual(requests, [], 'opening the stage menu does not call a model')
  } finally { await second.destroy() }
})

test('stage redesign and missing-section completion send exact typed actions without selecting episode two', async t => {
  for (const [label, operation] of [['重新设计', 'regenerate'], ['补齐栏目 · 缺 3 项', 'supplement']]) {
    const project = savedStagesProject(), requests: any[] = []
    mockStageChat(t, project, requests)
    const view = await mount(project)
    try {
      await act(() => button('处理已保存的场景设计').click())
      await act(async () => button(label).click())
      assert.equal(requests.length, 1)
      assert.deepEqual(requests[0].workflow, { stage: 'locations', scope: 'project', episode_number: 0, operation,
        ...(operation === 'supplement' ? { intent: 'stage_design', artifact_types: ['location_layouts', 'location_atmosphere', 'location_continuity'] } : {}) })
      assert.equal(requests[0].use_tools, true)
      assert.match(requests[0].messages.at(-1).text, /不生成或改写分集正文/)
      assert.equal(view.container.querySelector('.sd-creation-actions > button')?.textContent?.includes('第 2 集'), undefined)
    } finally { await view.destroy() }
  }
})

test('editor missing-section request opens an exact delivery preview and waits for the explicit generate click', async t => {
  const project = savedStagesProject(), requests: any[] = []
  mockStageChat(t, project, requests)
  const view = await mount(project, false, null, { stage: 'outline', episode_number: 0, scope: 'project', operation: 'supplement', intent: 'stage_design' })
  try {
    const panel = view.container.querySelector('[aria-label="分阶段生成面板"]')!
    assert.ok(panel)
    assert.deepEqual(requests, [], 'opening from an empty editor section must never start paid generation')
    assert.match(panel.textContent!, /本次交付：故事简述、背景设定、全剧分段、钩子预设、伏笔与回收、反转预设、创作禁区、分集大纲/)
    assert.doesNotMatch(panel.textContent!, /本次交付：概要设计/)
    assert.match(panel.textContent!, /已保存栏目的标题和正文保持原样/)
    await act(async () => button('补齐故事大纲').click())
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0].workflow, { stage: 'outline', episode_number: 0, scope: 'project', operation: 'supplement', intent: 'stage_design', artifact_types: scriptStageArtifacts.outline.filter(type => type !== 'outline') })
    assert.match(requests[0].messages.at(-1).text, /原样保留其标题和正文，只补齐缺失栏目/)
  } finally { await view.destroy() }
})

test('outline-stage revision retains its typed scope and bypasses the eight-document action limit', async t => {
  const project = savedStagesProject(), requests: any[] = []
  mockStageChat(t, project, requests)
  const view = await mount(project)
  try {
    await act(() => button('处理已保存的故事大纲').click())
    await act(() => button('局部修改').click())
    assert.deepEqual(requests, [])
    assert.match(view.container.querySelector('.sd-document-task')!.textContent!, /修订：故事大纲/)
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '调整主线及结局，保留已有角色和分集。'))
    await act(async () => button('发送消息').click())
    assert.deepEqual(requests[0].workflow, { stage: 'outline', scope: 'project', episode_number: 0, operation: 'revise' })
    assert.equal(requests[0].document_action, undefined)
  } finally { await view.destroy() }
})

test('saved episodes can be selected for revision and pending drafts disable all stage actions', async t => {
  const project = savedStagesProject(), requests: any[] = []
  mockStageChat(t, project, requests)
  const view = await mount(project)
  try {
    await act(() => button('处理已保存的分集剧本').click())
    await act(() => button('修改第 1 集正文').click())
    await act(() => setInput('textarea[aria-label="剧本创作对话"]', '修改第一集对白，保留分场和镜头关联。'))
    await act(async () => button('发送消息').click())
    assert.equal(requests[0].workflow.stage, 'episode'); assert.equal(requests[0].workflow.episode_number, 1); assert.equal(requests[0].workflow.operation, 'revise')
  } finally { await view.destroy() }
  t.mock.method(globalThis, 'fetch', async (url: unknown) => String(url).endsWith('/tools-state') ? Response.json({ draft, decisions: [] }) : Response.json({ conversations: [] }))
  const pending = await mount(project)
  try {
    await act(() => button('收起预览').click())
    for (const node of pending.container.querySelectorAll<HTMLButtonElement>('.sd-stage-actions button')) assert.equal(node.disabled, true)
  } finally { await pending.destroy() }
})

test('saved episode redesign sends the selected saved episode rather than generating the next one', async t => {
  const project = savedStagesProject(), requests: any[] = []
  project.script.artifacts.push({ ...doc, id: 'episode-3', artifact_type: 'episode_script', episode_number: 3, title: '第三集', content: '第三集正文', position: 5 })
  mockStageChat(t, project, requests)
  const view = await mount(project)
  try {
    await act(() => button('处理已保存的分集剧本').click())
    assert.ok(button('修改第 1 集正文'))
    assert.ok(button('重新设计第 1 集正文'))
    assert.ok(button('重新设计第 3 集正文'))
    assert.ok(button('生成第 2 集正文'))
    assert.deepEqual(requests, [], 'opening the menu does not generate')
    await act(async () => button('重新设计第 3 集正文').click())
    assert.equal(requests.length, 1)
    assert.deepEqual(requests[0].workflow, { stage: 'episode', scope: 'episode', episode_number: 3, operation: 'regenerate' })
    assert.equal(requests[0].use_tools, true)
    assert.match(requests[0].messages.at(-1).text, /重新设计本集完整正文及对应分场/)
    assert.match(requests[0].messages.at(-1).text, /source_scene_id/)
    assert.match(requests[0].messages.at(-1).text, /仅处理第 3 集正文/)
  } finally { await view.destroy() }
})

test('reopening a cached episode redesign preserves scene identity through normalization and manual edit serialization', async t => {
  const project = savedStagesProject()
  const source = project.script.artifacts.find(item => item.artifact_type === 'episode_script')!
  const pending: ScriptToolDraft = { ...draft, kind: 'create', summary: '重新设计第一集', documents: [{ ...draft.documents[0], ...source, version: 'source-version', original_content: source.content, content: '新的第一集完整正文' }],
    workflow: { stage: 'episode', scope: 'episode', episode_number: 1, operation: 'regenerate', artifacts: [{ artifact_type: 'episode_script', title: source.title, content: '新的第一集完整正文' }],
      scenes: [{ source_scene_id: 'saved-scene-1', heading: '车站', location: '车站', time_of_day: '日', characters: '林晚', action: '追上列车', dialogue: '请等等我', narration: '', duration: 8 }] } }
  const localScenes = toolDraftScenes(pending).map(scene => ({ ...scene, dialogue: '尚未提交的手改对白' }))
  window.localStorage.setItem(`script-director-draft:${project.id}`, JSON.stringify({ tool_draft: pending, workflow: pending.workflow, artifacts: toolDraftArtifacts(pending), scenes: localScenes, outline: project.script.outline, characters: project.script.characters }))
  t.mock.method(globalThis, 'fetch', async (url: unknown) => String(url).endsWith('/tools-state') ? Response.json({ draft: pending, decisions: [] }) : Response.json({ conversations: [] }))
  const view = await mount(project, true)
  try {
    const restored = JSON.parse(window.localStorage.getItem(`script-director-draft:${project.id}`)!)
    assert.equal(restored.workflow.operation, 'regenerate')
    assert.equal(restored.scenes[0].source_scene_id, 'saved-scene-1')
    assert.equal(restored.scenes[0].dialogue, '尚未提交的手改对白')
    const edited = editedToolDraft(pending, restored.artifacts, restored.scenes.map((scene: any) => ({ ...scene, dialogue: '手动调整对白' })))
    assert.equal(edited.input.scenes![0].source_scene_id, 'saved-scene-1')
    assert.equal(edited.input.scenes![0].dialogue, '手动调整对白')
  } finally { await view.destroy() }
})

test('cancelling a stage revision removes its automatic prompt while preserving creator text', async t => {
  const project = savedStagesProject(), requests: any[] = []
  mockStageChat(t, project, requests)
  const requirements = '保留原有空间关系，只调整医院大厅的灯光。'
  const cases = [
    { name: 'untouched template', initial: '', edit: undefined, expected: '' },
    { name: 'requirements appended directly', initial: '', edit: (prompt: string) => `${prompt}${requirements}`, expected: requirements },
    { name: 'requirements on the next line', initial: '', edit: (prompt: string) => `${prompt}\n${requirements}`, expected: requirements },
    { name: 'creator paragraph spacing', initial: '', edit: (prompt: string) => `${prompt}\n\n${requirements}`, expected: `\n${requirements}` },
    { name: 'completely rewritten request', initial: '', edit: () => `  ${requirements}\n`, expected: `  ${requirements}\n` },
    { name: 'input written before selecting revision', initial: '  上次尚未发送的场景设定。\n', edit: undefined, expected: '  上次尚未发送的场景设定。\n' },
  ]
  for (const item of cases) {
    const view = await mount(project)
    try {
      await act(() => setInput('textarea[aria-label="剧本创作对话"]', item.initial))
      await act(() => button('处理已保存的场景设计').click())
      await act(() => button('局部修改').click())
      const composer = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="剧本创作对话"]')!
      if (!item.initial) assert.match(composer.value, /我希望修改：/, item.name)
      else assert.equal(composer.value, item.initial, 'choosing a revision preserves existing input')
      if (item.edit) await act(() => setInput('textarea[aria-label="剧本创作对话"]', item.edit!(composer.value)))
      await act(() => button('取消阶段修订').click())
      assert.equal(view.container.querySelector('.sd-document-task'), null, item.name)
      assert.equal(composer.value, item.expected, item.name)
      assert.equal(window.localStorage.getItem(`script-director-input:${project.id}`), item.expected, 'the retained draft also survives reopening')
      assert.deepEqual(requests, [], 'cancelling a local task never starts model generation')
    } finally { await view.destroy() }
  }
})

test('cancelling a document revision removes its automatic prompt while preserving creator text', async t => {
  let chats = 0
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    const path = String(url)
    if (path.endsWith('/tools-state')) return Response.json({ draft: null, decisions: [] })
    if (path.endsWith('/conversations')) return Response.json({ conversations: [] })
    if (path.endsWith('/chat/stream')) chats++
    throw new Error(`Unexpected cancellation request ${path}`)
  })
  const requirements = '保留陈默的职业，只补充林晚的采访经历。'
  const cases = [
    { name: 'untouched template', initial: '', edit: undefined, expected: '' },
    { name: 'requirements appended directly', initial: '', edit: (prompt: string) => `${prompt}${requirements}`, expected: requirements },
    { name: 'requirements on the next line', initial: '', edit: (prompt: string) => `${prompt}\n${requirements}`, expected: requirements },
    { name: 'creator paragraph spacing', initial: '', edit: (prompt: string) => `${prompt}\n\n${requirements}`, expected: `\n${requirements}` },
    { name: 'completely rewritten request', initial: '', edit: () => `  ${requirements}\n`, expected: `  ${requirements}\n` },
    { name: 'input written before selecting revision', initial: '  上次尚未发送的人物设定。\n', edit: undefined, expected: '  上次尚未发送的人物设定。\n' },
  ]
  for (const item of cases) {
    const view = await mount()
    try {
      await act(() => setInput('textarea[aria-label="剧本创作对话"]', item.initial))
      await openDoc()
      await act(() => button('对话修订').click())
      const composer = view.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="剧本创作对话"]')!
      if (!item.initial) assert.match(composer.value, /请读取「全剧人物设定」原文。我希望修改：/, item.name)
      else assert.equal(composer.value, item.initial, 'choosing a revision preserves existing input')
      if (item.edit) await act(() => setInput('textarea[aria-label="剧本创作对话"]', item.edit!(composer.value)))
      await act(() => button('取消定向修订').click())
      assert.equal(view.container.querySelector('.sd-document-task'), null, item.name)
      assert.equal(composer.value, item.expected, item.name)
      assert.equal(window.localStorage.getItem(`script-director-input:${detail.id}`), item.expected, 'the retained draft also survives reopening')
      assert.equal(chats, 0, 'cancelling a local task never starts model generation')
    } finally { await view.destroy() }
  }
})

test('an unsent stage revision restores its target after reopening and cancelling clears its saved scope and automatic prompt', async t => {
  const project = savedStagesProject(), requests: any[] = []
  mockStageChat(t, project, requests)
  const first = await mount(project)
  await act(() => setInput('textarea[aria-label="剧本创作对话"]', ''))
  await act(() => button('处理已保存的场景设计').click())
  await act(() => button('局部修改').click())
  const prompt = first.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="剧本创作对话"]')!.value
  assert.match(prompt, /我希望修改：/)
  await first.destroy()
  const reopened = await mount(project)
  try {
    assert.match(reopened.container.querySelector('.sd-document-task')!.textContent!, /场景设计/)
    assert.equal(reopened.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="剧本创作对话"]')!.value, prompt)
    await act(() => button('取消阶段修订').click())
    assert.equal(reopened.container.querySelector('.sd-document-task'), null)
    assert.equal(window.localStorage.getItem(`script-director-stage-task:${project.id}`), null)
    assert.equal(reopened.container.querySelector<HTMLTextAreaElement>('textarea[aria-label="剧本创作对话"]')!.value, '')
    assert.equal(window.localStorage.getItem(`script-director-input:${project.id}`), '')
    assert.deepEqual(requests, [])
  } finally { await reopened.destroy() }
})

test('the director preview offers a supplement only for a real gap, never for response issues alone', async () => {
  const { default: Review } = await import('../src/features/script/DirectorDocuments')
  type Candidate = React.ComponentProps<typeof Review>['draft']
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  const candidate = (column: Record<string, unknown>): Candidate => ({
    outline: '', characters: '', scenes: [],
    artifacts: [{ title: '人物设定', artifact_type: 'characters', content: '## 林舟\n小传。' }],
    tool_draft: { id: 'd-director', version: 'v1', kind: 'create', summary: '逐栏候选', status: 'pending', documents: [
      { id: 'characters:0', artifact_type: 'characters', episode_number: 0, title: '人物设定', content: '## 林舟\n小传。', version: '', original_content: '', replacements: [] },
    ], column_draft: { requested: ['characters', 'relationships'], missing: [], stale: [], dependencies: {}, ...column } },
  })
  const render = (draft: Candidate) => root.render(<MantineProvider env="test"><Review draft={draft} busy={false} saved={false} saving={false}
    onChange={() => {}} onSave={() => {}} onClose={() => {}} onSupplement={() => {}} onResolveIssues={() => {}} /></MantineProvider>)
  const labels = () => [...container.querySelectorAll('button')].map(node => node.textContent || '')
  try {
    await act(() => render(candidate({ issues: [{ category: 'out_of_scope', index: 1, artifact_type: 'outline', message: '多出大纲' }] })))
    assert.equal(labels().some(label => label.includes('只补齐缺项')), false, 'an issue is excluded explicitly, not supplemented')
    assert.ok(labels().some(label => label.includes('排除额外/重复项')))
    assert.equal(button('先补齐缺项').disabled, true)
    await act(() => render(candidate({ stale: ['relationships'] })))
    assert.ok(labels().some(label => label.includes('只补齐缺项')), 'a stale dependent is a real supplement target')
  } finally {
    await act(() => root.unmount()); container.remove()
  }
})
