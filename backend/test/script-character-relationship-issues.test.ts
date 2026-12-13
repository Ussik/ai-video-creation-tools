import assert from 'node:assert/strict'
import { test } from 'node:test'
import { indexCharacters, relationshipEndpointIssues } from '../src/modules/script/script-character-relationship-issues.js'

const biography = `## 林舟
别名：阿舟、林哥
返乡记者。

## 阿禾
修复师，保管钥匙。`

test('a relationship edge using a declared alias is valid while an unknown endpoint is not', () => {
  assert.deepEqual(relationshipEndpointIssues(biography, '## 阿舟与阿禾\n第1集由钥匙建立信任。'), [])
  const issues = relationshipEndpointIssues(biography, '## 林舟与王五\n第1集王五强行加入。')
  assert.equal(issues.length, 1)
  assert.equal(issues[0]!.category, 'relationship_endpoint_unverified')
  assert.match(issues[0]!.message, /王五/)
  assert.match(issues[0]!.message, /没有依据/)
})

test('same-name characters stay ambiguous and are never merged by the checker', () => {
  const ambiguous = `## 林舟\n旧宅继承人。\n\n## 林舟\n返乡记者，另一个身份。\n\n## 阿禾\n修复师。`
  const index = indexCharacters(ambiguous)
  assert.equal(index.duplicates.has('林舟'), true)
  const issues = relationshipEndpointIssues(ambiguous, '## 林舟与阿禾\n两人互相试探。')
  assert.equal(issues.length, 1)
  assert.equal(issues[0]!.category, 'relationship_endpoint_ambiguous')
  assert.match(issues[0]!.message, /多个同名人物/)
})

test('table rows and bullets are checked from their actual pair text', () => {
  assert.deepEqual(relationshipEndpointIssues(biography, '| 关系 | 性质 |\n| --- | --- |\n| 林舟与阿禾 | 信任 |'), [])
  assert.equal(relationshipEndpointIssues(biography, '- 林舟与王五：争执。').length, 1)
  assert.deepEqual(relationshipEndpointIssues(biography, '林舟与王五在正文中相遇，但这不是一条结构化关系。'), [],
    'free prose without a locatable entry is not invented into an edge')
})

test('a missing biography does not invent endpoint conflicts; the missing-column guard handles it', () => {
  assert.deepEqual(relationshipEndpointIssues(undefined, '## 林舟与王五\n关系。'), [])
})
