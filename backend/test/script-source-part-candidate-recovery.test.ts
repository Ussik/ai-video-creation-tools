import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ScriptSourceAnalysis, ScriptSourceSection } from '@video-studio/shared/script/script-source-document'
import { CompletedOutputReplayMiss, generateStructuredOutput, type StructuredGenerator } from '../src/modules/generation/model-output.js'
import { sourceStorySchema, synthesizeSourceStoryParts } from '../src/modules/script/script-source-story-parts.js'
import { z } from 'zod'
import { TextOutputLimitError } from '../src/infrastructure/providers/text-errors.js'

function fixture() {
  const source = { filename: 'original.txt', content: '甲辰和乙巳一起回来。' }
  const evidence = { offset: 0, quote: source.content }
  const section: ScriptSourceSection = { offset: 0, length: source.content.length, title: '第一章', summary: '两人回来',
    characters: ['甲辰', '乙巳'].map(name => ({ name, description: name, evidence })), events: [{ summary: '两人回来', evidence }], open_threads: [] }
  const state: ScriptSourceAnalysis = { id: 'original-run', source_version: 'original-source', model_id: 'model', configuration_hash: 'same-config',
    status: 'running', phase: 'synthesis', completed_chunks: 1, total_chunks: 1, sections: [section], error: null, updated_at: 'now' }
  return { source, state, materials: [{ covered_section_ids: [0], section }] }
}
function input(prompt: string): { part: { key: string; kind: string; target_names?: string[] } } {
  const marker = '【全剧整合资料】\n'; return JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length))
}
function reply(prompt: string) {
  const part = input(prompt).part
  if (part.kind === 'overview') return { summary: '甲辰和乙巳回来', ending: { summary: '两人回来', section_ids: [0] }, covered_section_ids: [0] }
  if (part.kind === 'characters') return { characters: part.target_names!.map(name => ({ name, aliases: [], description: '原稿人物'+name, section_ids: [0] })) }
  if (part.kind === 'timeline') return { timeline: [{ summary: '两人回来', section_ids: [0] }], covered_section_ids: [0] }
  if (part.kind === 'threads') return { threads: [] }
  return { uncertainties: [] }
}
const run = (f: ReturnType<typeof fixture>, generate: StructuredGenerator, persist = () => {}) => synthesizeSourceStoryParts(
  f.state, generate, persist, new AbortController().signal, f.source, f.materials, value => sourceStorySchema.parse(value))

async function interrupted(formatCorrection: boolean) {
  const f = fixture(), recorded = new Map<string, string>(); let interrupted = false, characterCalls = 0
  const generate: StructuredGenerator = async (prompt, contract) => {
    const value = reply(prompt)
    if (input(prompt).part.kind === 'characters' && ++characterCalls === 1 && formatCorrection) {
      const person = (value as { characters: Array<{ description?: string; key_attributes?: string }> }).characters[0]!
      person.key_attributes = person.description; delete person.description
    }
    const raw = JSON.stringify(value); recorded.set(JSON.stringify([prompt, contract]), raw); return raw
  }
  await assert.rejects(run(f, generate, () => {
    const candidate = f.state.story_work?.tasks.find(task => task.key === 'characters:0')?.output_candidate
    if (!interrupted && (formatCorrection ? candidate?.checkpoint.correction : candidate?.checkpoint.raw)) { interrupted = true; throw new Error('fixture interruption after complete output') }
  }), /检查点保存失败/)
  return { f, recorded }
}

test('private complete part raw and correction are revalidated before a stale coverage recovery branch without another provider call', async () => {
  for (const formatCorrection of [false, true]) {
    const { f } = await interrupted(formatCorrection)
    const parent = f.state.story_work!.tasks.find(task => task.key === 'characters:0')!
    assert.ok(parent.output_candidate?.checkpoint.raw)
    if (formatCorrection) assert.ok(parent.output_candidate?.checkpoint.correction)
    parent.recovery = 'character-coverage-v1'; parent.failure = { message: 'old coverage bug' }
    f.state.id = 'explicit-resumed-run'
    let characterCalls = 0
    const result = await run(f, async prompt => { if (input(prompt).part.kind === 'characters') characterCalls++; return JSON.stringify(reply(prompt)) })
    assert.equal(characterCalls, 0)
    assert.equal(result.characters.length, 2)
  }
})

test('legacy exact historical prompt and correction replay can recover a complete part even after failure and coverage change the normal prompt', async () => {
  const { f, recorded } = await interrupted(true)
  const parent = f.state.story_work!.tasks.find(task => task.key === 'characters:0')!
  delete parent.output_candidate
  parent.recovery = 'character-coverage-v1'; parent.failure = { message: 'old complete-name coverage bug' }
  let characterCalls = 0, peeks = 0
  const generate: StructuredGenerator = async prompt => { if (input(prompt).part.kind === 'characters') characterCalls++; return JSON.stringify(reply(prompt)) }
  generate.readCompleted = async (prompt, contract) => { peeks++; return recorded.get(JSON.stringify([prompt, contract])) }
  const result = await run(f, generate)
  assert.equal(result.characters.length, 2); assert.equal(characterCalls, 0); assert.equal(peeks, 2)
})

test('a completed-only correction miss retains raw and resumes only the unfinished correction', async () => {
  const f = fixture()
  let interrupted = false, initialCharacterCalls = 0
  await assert.rejects(run(f, async prompt => {
    const value = reply(prompt)
    if (input(prompt).part.kind === 'characters') {
      initialCharacterCalls++
      const person = (value as { characters: Array<{ description?: string; key_attributes?: string }> }).characters[0]!
      person.key_attributes = person.description; delete person.description
    }
    return JSON.stringify(value)
  }, () => {
    const candidate = f.state.story_work?.tasks.find(task => task.key === 'characters:0')?.output_candidate
    if (!interrupted && candidate?.checkpoint.raw) { interrupted = true; throw new Error('interrupted before correction') }
  }), /检查点保存失败/)
  assert.equal(initialCharacterCalls, 1)
  const candidate = f.state.story_work!.tasks.find(task => task.key === 'characters:0')!.output_candidate!
  assert.ok(candidate.checkpoint.raw); assert.equal(candidate.checkpoint.correction, undefined)
  let resumedCharacters = 0, correctionOnly = true
  const generate: StructuredGenerator = async prompt => {
    if (input(prompt).part.kind === 'characters') {
      resumedCharacters++; correctionOnly &&= prompt.includes('【一次格式修正】')
    }
    return JSON.stringify(reply(prompt))
  }
  generate.readCompleted = async () => undefined
  const result = await run(f, generate)
  assert.equal(result.characters.length, 2); assert.equal(resumedCharacters, 1); assert.equal(correctionOnly, true)
})

test('private raw part candidates cannot cross source, model, configuration or task identities', async () => {
  for (const mutation of ['source', 'model', 'configuration', 'task'] as const) {
    const { f } = await interrupted(false)
    if (mutation === 'source') f.source.content += '原文改变'
    if (mutation === 'model') f.state.model_id = 'another-model'
    if (mutation === 'configuration') f.state.configuration_hash = 'another-configuration'
    if (mutation === 'task') f.state.sections[0]!.characters.push({ ...f.state.sections[0]!.characters[0]!, name: '丙午' })
    let characterCalls = 0
    await run(f, async prompt => { if (input(prompt).part.kind === 'characters') characterCalls++; return JSON.stringify(reply(prompt)) })
    assert.ok(characterCalls > 0, mutation)
  }
})

test('completed-only structured probe never falls through to generation on a miss and preserves unknown-state errors', async () => {
  let calls = 0
  const generate: StructuredGenerator = async () => { calls++; return '{"ok":true}' }
  await assert.rejects(generateStructuredOutput('script_source_story_characters', z.object({ ok: z.boolean() }), generate, 'exact', { completedOnly: true }), CompletedOutputReplayMiss)
  generate.readCompleted = async () => { throw Object.assign(new Error('unknown dispatch'), { code: 'source_request_unknown', statusCode: 409 }) }
  await assert.rejects(generateStructuredOutput('script_source_story_characters', z.object({ ok: z.boolean() }), generate, 'exact', { completedOnly: true }), /unknown dispatch/)
  assert.equal(calls, 0)
})

test('a complete but unsupported legacy alias remains rejected rather than becoming a saved parent result', async () => {
  const { f } = await interrupted(false)
  const parent = f.state.story_work!.tasks.find(task => task.key === 'characters:0')!
  delete parent.output_candidate
  parent.failure = { message: 'prior evidence error', evidence: { task_key: 'characters:0', character_name: '甲辰', name: '虚构别名', section_ids: [0], evidence_section_ids: [] } }
  const invalid = (prompt: string) => {
    const value = reply(prompt)
    if (input(prompt).part.kind === 'characters') (value as { characters: Array<{ aliases: string[] }> }).characters[0]!.aliases = ['虚构别名']
    return JSON.stringify(value)
  }
  const respond: StructuredGenerator = async (prompt, contract) => contract?.name === 'script_source_story_characters_local_repair'
    ? '{"repairs":{"characters_0_aliases":["虚构别名"]}}' : invalid(prompt)
  const generate: StructuredGenerator = (...args) => respond(...args)
  generate.readCompleted = (...args) => respond(...args)
  await assert.rejects(run(f, generate), /虚构别名.*没有所引章节的原文或目录证据/)
  assert.equal(f.state.story_work!.tasks.find(task => task.key === 'characters:0')!.result, undefined)
  assert.equal(f.state.story_work!.tasks.find(task => task.key === 'characters:0')!.failure!.evidence!.name, '虚构别名')
})

test('an exhausted part retains its original proposal and correction across changing failure text with zero redispatch', async () => {
  const f = fixture(); let uncertaintyCalls = 0
  const generate: StructuredGenerator = async prompt => {
    if (input(prompt).part.kind === 'uncertainties') { uncertaintyCalls++; return '{"uncertainties":[{"description":"原回答仍需核对","section_ids":[8]}]}' }
    return JSON.stringify(reply(prompt))
  }
  await assert.rejects(run(f, generate), /真实且不重复的章节ID/)
  assert.equal(uncertaintyCalls, 2)
  const part = f.state.story_work!.tasks.find(task => task.key === 'uncertainties:0')!, candidate = structuredClone(part.output_candidate!)
  assert.ok(candidate.checkpoint.raw); assert.ok(candidate.checkpoint.correction)
  part.failure = { message: '显示层诊断已经变化' }
  await assert.rejects(run(f, async () => assert.fail('cannot regenerate an exhausted logical task')), /真实且不重复的章节ID/)
  assert.equal(part.output_candidate!.checkpoint.original_raw, candidate.checkpoint.original_raw)
  assert.deepEqual(part.output_candidate!.checkpoint.correction, candidate.checkpoint.correction)
  assert.equal(part.result, undefined)
})
test('an unknown initial part remains guarded across continuation instead of becoming a fresh proposal', async () => {
  const f = fixture(); let calls = 0
  await assert.rejects(run(f, async prompt => {
    if (input(prompt).part.kind === 'characters') { calls++; throw new Error('accepted then disconnected') }
    return JSON.stringify(reply(prompt))
  }), /accepted then disconnected/)
  const part = f.state.story_work!.tasks.find(task => task.key === 'characters:0')!
  assert.ok(part.output_candidate!.checkpoint.initial_started)
  await assert.rejects(run(f, async () => assert.fail('unknown request cannot be resent')), error => (error as any).code === 'structured_initial_delivery_pending')
  assert.equal(calls, 1)
})

test('an evidence-first character page resumes its exact saved response and verifies roles from both pages', async () => {
  const f = fixture()
  Object.assign(f.state, { analysis_mode: 'extract', story_fact_policy: 'evidence-first' })
  f.source.content = '|姓名|身份|\n|---|---|\n|甲辰|守灯人|\n|乙巳|领航员|\n两人回来。'
  const section = f.state.sections[0]!
  section.length = f.source.content.length
  section.characters.forEach(person => { person.evidence = { offset: 0, quote: f.source.content } })
  section.events = []
  const person = (name: string, text: string) => ({ name, roles: [{ text, section_ids: [0] }], aliases: [], description: '原稿人物', section_ids: [0] })
  const first = person('甲辰', '守灯人'), last = person('乙巳', '领航员')
  let initialCalls = 0, pageCalls = 0
  let pageKey: string | undefined
  const initial: StructuredGenerator = async (prompt, contract) => {
    if (contract?.name === 'script_source_story_characters_page') {
      pageCalls++
      pageKey = JSON.stringify([prompt, contract])
      throw new Error('interrupted after saving the first character')
    }
    if (contract?.name === 'script_source_story_characters') {
      initialCalls++
      throw new TextOutputLimitError('{"characters":[' + JSON.stringify(first) + ',{"name":"cut', 'length')
    }
    return JSON.stringify(reply(prompt))
  }
  const journal = () => f.state.story_work!.tasks.find(task => task.key === 'characters:0')!
  await assert.rejects(run(f, initial), /interrupted after saving/)
  assert.ok(journal().output_checkpoint)

  const resume: StructuredGenerator = async (prompt, contract) => {
    assert.ok(!contract?.name.startsWith('script_source_story_characters'), 'character part and exact page must be reused')
    return JSON.stringify(reply(prompt))
  }
  resume.readCompleted = async (prompt, contract) => {
    if (JSON.stringify([prompt, contract]) !== pageKey) return
    throw Object.assign(new Error('pending page delivery'), { code: 'source_request_unknown', delivery: 'unknown', statusCode: 409 })
  }
  await assert.rejects(run(f, resume), /pending page delivery/)
  assert.ok(journal().output_checkpoint)

  resume.readCompleted = async (prompt, contract) => JSON.stringify([prompt, contract]) === pageKey
    ? JSON.stringify({ items: [last], complete: true }) : undefined
  const story = await run(f, resume)
  assert.deepEqual(story.characters, [first, last])
  assert.equal(initialCalls, 1)
  assert.equal(pageCalls, 1)
})

test('a later character page drops an unmatched role and does not buy a repair', async () => {
  const f = fixture()
  f.source.content = '甲辰是守灯人。乙巳是领航员。'
  const section = f.state.sections[0]!
  section.length = f.source.content.length
  section.events = []
  const person = (name: string, text?: string) => ({ name, ...(text ? { roles: [{ text, section_ids: [0] }] } : {}), aliases: [], description: '原稿人物', section_ids: [0] })
  const first = person('甲辰', '守灯人')
  let pageCalls = 0, correctionCalls = 0
  const generate: StructuredGenerator = async (prompt, contract) => {
    if (contract?.name === 'script_source_story_characters') {
      throw new TextOutputLimitError('{"characters":[' + JSON.stringify(first) + ',{"name":"cut', 'length')
    }
    if (contract?.name === 'script_source_story_characters_page') {
      pageCalls++
      return JSON.stringify({ items: [person('乙巳', '图书管理员')], complete: true })
    }
    if (contract?.name?.endsWith('_local_repair')) correctionCalls++
    return JSON.stringify(contract?.name === 'script_source_story_timeline' ? { timeline: [], covered_section_ids: [0] } : reply(prompt))
  }
  const story = await run(f, generate)
  assert.deepEqual(story.characters, [first, person('乙巳')])
  assert.equal(pageCalls, 1)
  assert.equal(correctionCalls, 0)
  assert.equal(f.state.story_work, undefined)
})

function sentenceSource(f: ReturnType<typeof fixture>) {
  f.source.content = '甲辰是守灯人。乙巳是领航员。'
  const section = f.state.sections[0]!
  section.length = f.source.content.length
  section.characters.forEach(person => { person.evidence = { offset: 0, quote: f.source.content } })
  section.events = []
  return f
}

function storyPart(prompt: string) {
  const marker = '【全剧整合资料】\n'
  const at = prompt.lastIndexOf(marker)
  return at < 0 ? undefined : input(prompt).part as { kind: string; section_ids?: number[]; target_names?: string[] }
}

function characterPayload(roles: Record<string, string[]>, mutate?: (character: { name: string; aliases: string[]; description: string; section_ids: number[] }) => void) {
  return {
    characters: ['甲辰', '乙巳'].map(name => {
      const character = {
        name, aliases: [] as string[], description: '原稿人物' + name, section_ids: [0],
        ...(roles[name]?.length ? { roles: roles[name]!.map(text => ({ text, section_ids: [0] })) } : {}),
      }
      mutate?.(character)
      return character
    }),
  }
}

function storyReply(prompt: string, characters?: unknown) {
  const part = storyPart(prompt)
  if (!part) throw new Error('unexpected model prompt')
  if (part.kind === 'characters') return JSON.stringify(characters)
  if (part.kind === 'timeline') return JSON.stringify({ timeline: [], covered_section_ids: part.section_ids })
  if (part.kind === 'overview') return JSON.stringify({ summary: '甲辰和乙巳回来', ending: { summary: '两人回来', section_ids: [0] }, covered_section_ids: part.section_ids ?? [0] })
  return JSON.stringify(reply(prompt))
}

test('one unmatched role is dropped and the matching role is kept without a second character call', async () => {
  const f = sentenceSource(fixture())
  let characterCalls = 0
  const generate: StructuredGenerator = async (prompt, contract) => {
    if (contract?.name?.startsWith('script_source_story_characters')) characterCalls++
    return storyReply(prompt, characterPayload({ 甲辰: ['守灯人', '阳间镇守者'], 乙巳: ['领航员'] }))
  }
  const story = await run(f, generate)
  assert.deepEqual(story.characters.find(character => character.name === '甲辰')?.roles, [{ text: '守灯人', section_ids: [0] }])
  assert.deepEqual(story.characters.find(character => character.name === '乙巳')?.roles, [{ text: '领航员', section_ids: [0] }])
  assert.equal(characterCalls, 1)
  assert.equal(f.state.story_work, undefined)
})

test('a character task completes when every role fails to match the cited sentence', async () => {
  const f = sentenceSource(fixture())
  let characterCalls = 0
  const generate: StructuredGenerator = async (prompt, contract) => {
    if (contract?.name?.startsWith('script_source_story_characters')) characterCalls++
    return storyReply(prompt, characterPayload({ 甲辰: ['阳间镇守者'], 乙巳: ['图书管理员'] }))
  }
  const story = await run(f, generate)
  assert.deepEqual(story.characters.map(character => character.name), ['甲辰', '乙巳'])
  assert.ok(story.characters.every(character => character.roles === undefined))
  assert.equal(story.characters[0]!.description, '原稿人物甲辰')
  assert.equal(characterCalls, 1)
  assert.equal(f.state.story_work, undefined)
})

test('a saved unmatched-role answer is rechecked and submitted without buying it again', async () => {
  const f = sentenceSource(fixture())
  let purchases = 0
  await assert.rejects(run(f, async (prompt, contract) => {
    if (contract?.name === 'script_source_story_characters') purchases++
    return storyReply(prompt, characterPayload({ 甲辰: ['守灯人', '阳间镇守者'], 乙巳: ['领航员'] }))
  }, () => {
    const candidate = f.state.story_work?.tasks.find(task => task.key === 'characters:0')?.output_candidate
    if (candidate?.checkpoint.raw) throw new Error('stop after the complete character answer')
  }), /检查点保存失败/)
  assert.equal(purchases, 1)
  const parent = f.state.story_work!.tasks.find(task => task.key === 'characters:0')!
  assert.ok(parent.output_candidate?.checkpoint.raw)
  parent.failure = { message: '无法安全定位一次局部纠正目标；已保留完整回答，未重发全文。原因：人物任务「characters:0」中「甲辰」的身份描述「阳间镇守者」没有所引章节的原文证据' }
  const resume: StructuredGenerator = async (prompt, contract) => {
    assert.ok(!contract?.name?.startsWith('script_source_story_characters'), contract?.name)
    return storyReply(prompt)
  }
  const story = await run(f, resume)
  assert.deepEqual(story.characters.find(character => character.name === '甲辰')?.roles, [{ text: '守灯人', section_ids: [0] }])
  assert.equal(purchases, 1)
  assert.equal(f.state.story_work, undefined)
})

test('invented aliases and missing directory names still fail the character task', async () => {
  const invented = sentenceSource(fixture())
  await assert.rejects(run(invented, async (prompt, contract) => {
    if (contract?.name?.endsWith('_local_repair')) return '{"repairs":{"characters_0_aliases":["虚构别名"]}}'
    const part = storyPart(prompt)
    if (part?.kind !== 'characters') return storyReply(prompt)
    return JSON.stringify(characterPayload({ 甲辰: ['守灯人'], 乙巳: ['领航员'] }, character => {
      if (character.name === '甲辰') character.aliases = ['虚构别名']
    }))
  }), /虚构别名.*没有所引章节的原文或目录证据/)
  assert.equal(invented.state.story, undefined)
  assert.equal(invented.state.story_work!.tasks.find(task => task.key === 'characters:0')!.result, undefined)

  const missing = sentenceSource(fixture())
  await assert.rejects(run(missing, async prompt => {
    const part = storyPart(prompt)
    if (part?.kind !== 'characters') return storyReply(prompt)
    return JSON.stringify({ characters: characterPayload({ 甲辰: ['守灯人'] }).characters.filter(character => character.name === '甲辰') })
  }), /遗漏了目录已有证据的姓名或别名/)
  assert.equal(missing.state.story, undefined)
  assert.equal(missing.state.story_work!.tasks.find(task => task.key === 'characters:0')!.result, undefined)
})

test('a role that cites a missing or unread chapter still stops the character task', async () => {
  const missingChapter = sentenceSource(fixture())
  await assert.rejects(run(missingChapter, async prompt => {
    const part = storyPart(prompt)
    if (part?.kind !== 'characters') return storyReply(prompt)
    const payload = characterPayload({ 甲辰: ['守灯人'], 乙巳: ['领航员'] })
    payload.characters[0]!.roles![0]!.section_ids = [99]
    return JSON.stringify(payload)
  }), /真实且不重复的章节ID/)
  assert.equal(missingChapter.state.story, undefined)

  // The first name batch reads the whole manuscript. A later batch reads only
  // the sections that contain its names, plus their immediate neighbors.
  const unread = fixture()
  const names = Array.from({ length: 13 }, (_, index) => `人${String(index + 1).padStart(2, '0')}`)
  const parts = [names.map(name => `${name}是守灯人。`).join(''), '邻章只写天气。', '远处没有这两人。']
  unread.source.content = parts.join('')
  const offsets = [0, parts[0]!.length, parts[0]!.length + parts[1]!.length]
  unread.state.sections = parts.map((text, index) => ({
    offset: offsets[index]!, length: text.length, title: `第${index + 1}章`, summary: text,
    characters: index === 0 ? names.map(name => ({ name, description: name, evidence: { offset: offsets[index]!, quote: text } })) : [],
    events: [], open_threads: [],
  }))
  unread.materials = unread.state.sections.map((section, id) => ({ covered_section_ids: [id], section }))
  const covered = unread.state.sections.map((_, id) => id)
  await assert.rejects(run(unread, async prompt => {
    const part = storyPart(prompt)
    if (part?.kind === 'overview') return JSON.stringify({ summary: '众人回来', ending: { summary: '众人回来', section_ids: [0] }, covered_section_ids: covered })
    if (part?.kind !== 'characters') return storyReply(prompt)
    const targets = part.target_names || []
    const characters = targets.map(name => ({
      name, aliases: [] as string[], description: '原稿人物' + name, section_ids: [0],
      ...(name === '人13' ? { roles: [{ text: '守灯人', section_ids: [2] }] } : {}),
    }))
    return JSON.stringify({ characters })
  }), /人物身份引用了本批尚未读取的章节/)
  assert.equal(unread.state.story, undefined)
})
