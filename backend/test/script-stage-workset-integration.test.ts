import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import type { ScriptSourceAnalysis, ScriptSourceDocument } from '@video-studio/shared/script/script-source-document'
import { z } from 'zod'
import { scriptDesignArtifactGuidance } from '@video-studio/shared/script/script-design-content'
import { generateStructuredOutput } from '../src/modules/generation/model-output.js'
import { createGenerationSteps } from '../src/modules/script/script-generation-steps.js'
const directory = await mkdtemp(join(tmpdir(), 'stage-workset-app-'))
process.env.VIDEO_STUDIO_DATA_DIR = directory
const { buildApp } = await import('../src/app.js')
const { db, one, run, now, required, newId } = await import('../src/infrastructure/database/db.js')
const { scriptSourceVersion, sourceAnalysisConfiguration } = await import('../src/modules/script/script-source-analysis.js')
const { sourceAnalysisPipelineVersion } = await import('../src/modules/script/script-source-map.js')
const { buildEffectiveManuscript, saveEffectiveManuscript } = await import('../src/modules/script/script-effective-manuscript.js')
const { scriptSourcePassages } = await import('../src/modules/script/script-source-map.js')
const { sourceAnalysisConfigurationHash } = await import('../src/modules/script/script-source-revision-reuse.js')
const { createLocationDesign } = await import('../src/modules/script/script-location-design.js')
assert.ok(db.name.startsWith(directory))
const app = buildApp()
after(async () => { await app.close(); db.close(); await rm(directory, { recursive: true, force: true }) })
async function api(url: string, payload?: object, method: 'POST' | 'PUT' | 'GET' = 'POST') { const response = await app.inject({ method, url, payload }); assert.equal(response.statusCode, 200, response.body); return response.json() }
function events(body: string) { return body.split('\n').filter(line => line.startsWith('data:')).map(line => JSON.parse(line.slice(5))) }

async function fixture(protocol: 'chat_completions' | 'anthropic_messages' = 'chat_completions', manuscript?: string) {
  const project = await api('/api/projects', { name: '长统一稿创作' })
  const provider = await api('/api/providers', { name: 'offline workset', base_url: 'https://stage-workset.invalid' })
  const model = await api('/api/models', { provider_id: provider.id, name: 'fixture', remote_id: 'same-selected-model', modality: 'text', protocol, settings: {
    text_api: { mode: 'standard', output_mode: 'auto' }, context_window_tokens: 96_000, structured_output_mode: 'json_schema',
  } })
  const content = manuscript ?? 'FULL_ORIGINAL_START\n' + '林舟沿河追寻铜钥匙，保护伙伴，最终归还。'.repeat(4000) + '\nFULL_ORIGINAL_END'
  const creator = '生成所选栏目。CREATOR_EXACT：钥匙必须归还伙伴；保留全部故事，不授权保存正式文档。'
  const source: ScriptSourceDocument = { project_id: project.id, filename: 'large.txt', content, updated_at: now() }
  const storedModel = required<import('../src/infrastructure/database/db.js').Model>('models', model.id)
  const storedProvider = required<import('../src/infrastructure/database/db.js').Provider>('providers', provider.id)
  const configuration = sourceAnalysisConfiguration(storedModel, storedProvider)
  const analysis: ScriptSourceAnalysis = { pipeline_version: sourceAnalysisPipelineVersion, id: 'map', source_version: scriptSourceVersion(source), model_id: model.id,
    configuration_hash: sourceAnalysisConfigurationHash(configuration), status: 'ready', phase: 'ready', completed_chunks: 1, total_chunks: 1, completed_characters: content.length, error: null, updated_at: now(),
    sections: [{ offset: 0, length: content.length, title: '完整主线', episode_number: null, summary: '取得并归还钥匙', characters: [], events: [] }],
    story: { summary: '归还钥匙', characters: [], timeline: [], threads: [], ending: { summary: '钥匙归还', section_ids: [0] }, uncertainties: [] } }
  run('INSERT INTO script_source_documents (project_id,filename,content,updated_at,requires_normalization) VALUES (?,?,?,?,1)', project.id, source.filename, content, source.updated_at)
  const passages = scriptSourcePassages(content)
  const units = passages.flatMap(passage => passage.units)
  saveEffectiveManuscript(source, buildEffectiveManuscript(content, passages, [{
    first_unit: 0, last_unit: units.at(-1)!.id, kind: 'outline', speaker: null, scene_start: false, episode_number: null,
  }]))
  run('INSERT INTO script_source_analyses (project_id,id,source_version,status,snapshot,updated_at) VALUES (?,?,?,?,?,?)', project.id, analysis.id, analysis.source_version, analysis.status, JSON.stringify(analysis), analysis.updated_at)
  return { project, model, protocol, content, creator, chatUrl: `/api/projects/${project.id}/script/director/chat/stream` }
}

function reply(value: unknown, protocol: Awaited<ReturnType<typeof fixture>>['protocol']) {
  const text = JSON.stringify(value)
  return protocol === 'anthropic_messages'
    ? Response.json({ type: 'message', content: [{ type: 'text', text }], stop_reason: 'end_turn' })
    : Response.json({ choices: [{ message: { content: text }, finish_reason: 'stop' }] })
}
function request(f: Awaited<ReturnType<typeof fixture>>, workflow: object) {
  return { model_id: f.model.id, mode: 'script', use_tools: true, skill_selections: { script: [] },
    workflow, messages: [{ role: 'user', text: f.creator }] }
}


test('director extracts one location inventory and writes every location column once', async t => {
  const content = '林舟从村祠正门进来。\n' + '他静静等了一会。'.repeat(550) + '\n他从老祠堂的后门出去。\n他沿河岸寻找钥匙。'
  const f = await fixture('anthropic_messages', content)
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    assert.match(String(url), /^https:\/\/stage-workset\.invalid/)
    const body = JSON.parse(String(init?.body)), text: string = body.messages[0].content
    assert.match(text, /CREATOR_EXACT/)
    if (text.includes('【本段正文】')) {
      calls.push('script_location_extract')
      assert.ok(text.includes('村祠') && text.includes('河岸') && text.includes('老祠堂'))
      return reply({ locations: [
        { name: '村祠', setting: '村边', use: '进入', quote: '村祠' },
        { name: '老祠堂', setting: '祠堂', use: '离开', quote: '老祠堂' },
        { name: '河岸', setting: '水边', use: '寻找', quote: '河岸' },
      ] }, f.protocol)
    }
    calls.push('workflow_draft')
    assert.match(text, /【清单抽取结果】/)
    assert.doesNotMatch(text, /只编写「/)
    return reply({ artifacts: [
      { artifact_type: 'locations', title: '场景清单', content: '## 村祠\n\n村边入口。\n\n## 河岸\n\n沿河寻找钥匙。' },
      { artifact_type: 'location_layouts', title: '空间与动线', content: '从村祠正门进入，再沿河岸寻找钥匙。' },
    ], scenes: [] }, f.protocol)
  })
  const stream = await app.inject({ method: 'POST', url: f.chatUrl, payload: request(f, { stage: 'locations', intent: 'stage_design', artifact_types: ['locations', 'location_layouts'] }) })
  const done = events(stream.body).find(event => event.type === 'done')
  assert.ok(done, events(stream.body).find(event => event.type === 'error')?.message || stream.body)
  assert.deepEqual(calls, ['script_location_extract', 'workflow_draft'])
  assert.ok(events(stream.body).some(event => event.type === 'progress' && String(event.text).includes('提取场景清单')))
  assert.match(JSON.stringify(done), /村祠/)
  assert.match(JSON.stringify(done), /河岸/)
  assert.equal(one<{ count: number }>('SELECT COUNT(*) count FROM script_artifacts WHERE project_id=?', f.project.id)!.count, 0)
})

test('switching location writing to prose preserves an unresolved historical request', async () => {
  const content = '林舟从村祠正门进来。'
  const evidence = { id: 'p0-0', offset: 0, episode: null, source: 'manuscript' as const, quote: content }
  const catalog = [{ id: 'p0-1', name: '村祠', candidates: [
    { id: 'p0-1', name: '村祠', setting: '村边', use: '林舟行动的地点', evidence: [evidence] },
  ] }]
  const passages = scriptSourcePassages(content)
  const manuscript = buildEffectiveManuscript(content, passages, [{
    first_unit: 0, last_unit: passages.at(-1)!.units.at(-1)!.id, kind: 'outline', speaker: null, scene_start: false, episode_number: null,
  }])
  const instructions = '场景设计要求', source = { version: 'source-v1', manuscript }
  const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
  const stageSteps = createGenerationSteps(), steps = createGenerationSteps()
  stageSteps.retain('location-catalog', '场景清单', { strategy: 'location-catalog-v1', source: source.version,
    instructions: digest(instructions), confirmed: digest('') }, catalog, value => value)
  const context = { location: { id: 'p0-1', name: '村祠', aliases: ['村祠'], setting: '村边', evidence: content, confirmed_names: [] },
    evidence: [{ ...evidence, context: content }], documents: [] }
  const name = 'script_location_design_unit'
  const text = instructions + '\n只编写「村祠」的空间与动线。只返回正文，小节标题可自行安排，地点总标题由程序添加。\n' +
    scriptDesignArtifactGuidance.location_layouts + '\n本次资料：\n' + JSON.stringify(context)
  const input = { name, text }, key = 'location-response/' + digest(input) + '/1'
  const schema = z.object({ content: z.string().trim().min(1).max(12_000) }).strict()
  await assert.rejects(steps.run(key, '旧场景设计', input,
    () => generateStructuredOutput(name, schema, async () => { throw new Error('连接丢失') }, text, { retryTransport: false }),
    value => schema.parse(value)), /连接丢失/)

  const write = createLocationDesign({ source, stageSteps, instructions, writingInstructions: '精简指令',
    documents: [], assertCurrent: () => {} })
  let newRequests = 0
  await assert.rejects(write({ type: 'location_layouts', steps, dependencies: [],
    generate: async () => { newRequests++; return '新正文' },
  }), { code: 'structured_initial_delivery_pending' })
  assert.equal(newRequests, 0)
})


test('director extracts one prop inventory and writes every prop column once', async t => {
  const first = '林舟拿起刻有北字的铜锣。\n'
  const later = '\n林舟把那面旧锣交给阿宁。阿宁敲响旧锣，然后交还林舟。\n'
  const separate = '看守腰间另外挂着一面铜锣。'
  const f = await fixture('chat_completions', first + '众人等待。'.repeat(2100) + later + separate)
  await api(`/api/projects/${f.project.id}/script`, { outline: '已保存的故事大纲', characters: '已保存的人物设定' }, 'PUT')
  const timestamp = now()
  run('INSERT INTO script_artifacts (id,project_id,artifact_type,title,content,position,status,created_at,updated_at,episode_number) VALUES (?,?,?,?,?,?,\'ready\',?,?,0)',
    newId(), f.project.id, 'locations', '场景清单', '村祠与河岸已经确认。', 0, timestamp, timestamp)
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)), prompt: string = body.messages[0].content
    const contract = body.response_format?.json_schema?.name as string | undefined
    assert.ok(prompt.includes(f.creator))
    if (contract === 'script_prop_extract') {
      calls.push(contract)
      assert.ok(prompt.includes('铜锣') && prompt.includes('旧锣'))
      return reply({ props: [
        { name: '铜锣', category: '铜器', identifying_feature: '刻有北字', people: ['林舟', '看守'], importance: '关键', quote: '铜锣' },
        { name: '旧锣', category: '铜器', identifying_feature: '阿宁敲响', people: ['阿宁'], importance: '关键', quote: '旧锣' },
      ] }, f.protocol)
    }
    assert.equal(contract, 'workflow_draft')
    calls.push(contract)
    assert.match(prompt, /【清单抽取结果】/)
    assert.doesNotMatch(prompt, /只编写「/)
    return reply({ artifacts: ['props', 'prop_functions', 'prop_visuals', 'prop_continuity'].map(artifact_type => ({
      artifact_type, title: artifact_type, content: '铜锣与旧锣都要单独辨认，钥匙不在本阶段。',
    })), scenes: [] }, f.protocol)
  })
  const stream = await app.inject({ method: 'POST', url: f.chatUrl, payload: request(f, { stage: 'props', intent: 'stage_design',
    artifact_types: ['props', 'prop_functions', 'prop_visuals', 'prop_continuity'] }) })
  const done = events(stream.body).find(event => event.type === 'done')
  assert.ok(done, events(stream.body).find(event => event.type === 'error')?.message || stream.body)
  assert.deepEqual(calls, ['script_prop_extract', 'workflow_draft'])
  assert.match(JSON.stringify(done), /铜锣/)
  assert.match(JSON.stringify(done), /旧锣/)
  assert.equal(one<{ count: number }>("SELECT COUNT(*) count FROM script_artifacts WHERE project_id=? AND artifact_type LIKE 'prop%'", f.project.id)!.count, 0)
})

test('outline and character stages each send one body call', async t => {
  for (const [stage, targets] of [
    ['outline', ['outline', 'world']], ['characters', ['characters', 'relationships']],
  ] as const) await t.test(targets.join(', '), async t => {
    const f = await fixture('chat_completions', '林舟沿河追寻铜钥匙，保护伙伴，最终归还。')
    if (stage === 'characters') await api(`/api/projects/${f.project.id}/script`, { outline: '确认过的大纲', characters: '' }, 'PUT')
    const calls: string[] = []
    t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
      assert.match(String(url), /^https:\/\/stage-workset\.invalid/)
      const body = JSON.parse(String(init?.body))
      const name = body.response_format?.json_schema?.name as string
      calls.push(name)
      assert.equal(name, 'workflow_draft')
      return reply({ artifacts: targets.map(artifact_type => ({ artifact_type, title: artifact_type, content: artifact_type + '的完整正文，钥匙归还伙伴。' })), scenes: [] }, f.protocol)
    })
    const stream = await app.inject({ method: 'POST', url: f.chatUrl, payload: request(f, { stage, intent: 'stage_design', artifact_types: targets }) })
    const done = events(stream.body).find(event => event.type === 'done')
    assert.ok(done, events(stream.body).find(event => event.type === 'error')?.message || stream.body)
    assert.deepEqual(calls, ['workflow_draft'])
    assert.deepEqual(done.tool_draft.documents.map((document: { artifact_type: string }) => document.artifact_type), [...targets])
  })
})
