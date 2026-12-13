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

test('a missing biography leaves every parsed endpoint explicitly unverified', () => {
  const issues = relationshipEndpointIssues(undefined, '## 林舟与王五\n关系。')
  assert.deepEqual(issues.map(issue => issue.category), ['relationship_endpoint_unverified', 'relationship_endpoint_unverified'])
  assert.match(issues.map(issue => issue.message).join(' '), /缺少人物小传/)
})

test('a 和 inside a name is not treated as the edge separator when the real separator resolves both endpoints', () => {
  const content = '## 阿和\n修复师，保管钥匙。\n\n## 林舟\n返乡记者。'
  assert.deepEqual(relationshipEndpointIssues(content, '## 阿和与林舟\n第1集建立信任。'), [])
})

test('numbered biographies and bold aliases build the same endpoint index', () => {
  const content = '1. **林舟**：返乡记者。\n**别名**：阿舟、林哥\n\n2. **阿禾**：修复师。'
  assert.deepEqual(relationshipEndpointIssues(content, '## 阿舟与阿禾\n两人互相试探。'), [])
  assert.equal(relationshipEndpointIssues(content, '## 林哥与王五\n两人争执。').length, 1)
})

test('dash, paragraph and two-column table entries are checked instead of silently accepted', () => {
  assert.equal(relationshipEndpointIssues(biography, '## 林舟—王五\n两人争执。')[0]!.category, 'relationship_endpoint_unverified')
  assert.equal(relationshipEndpointIssues(biography, '林舟与王五：第2集强行加入。')[0]!.category, 'relationship_endpoint_unverified')
  assert.equal(relationshipEndpointIssues(biography, '| 林舟 | 王五 |')[0]!.category, 'relationship_endpoint_unverified')
})

test('a known character heading without a second endpoint is reported as missing, not skipped', () => {
  const issues = relationshipEndpointIssues(biography, '## 林舟\n独自调查旧宅。')
  assert.equal(issues.length, 1)
  assert.equal(issues[0]!.category, 'relationship_endpoint_missing')
  assert.match(issues[0]!.message, /双方端点/)
})

test('a structural section title is not treated as an edge while a real edge beside it still validates', () => {
  const content = '## 林舟\n返乡记者。\n\n## 阿禾\n修复师。'
  assert.deepEqual(relationshipEndpointIssues(content, '## 人物关系与冲突\n\n## 林舟与阿禾\n第1集建立信任。'), [])
})

test('bare bold biographies, bold relationships and list aliases are parsed as the same formats', () => {
  const boldBio = '**林舟**：返乡记者。\n\n**阿禾**：修复师。'
  assert.deepEqual(relationshipEndpointIssues(boldBio, '**林舟与阿禾**：第1集建立信任。'), [])
  const listAlias = '## 林舟\n- 别名：阿舟、林哥\n\n## 阿禾\n修复师。'
  assert.deepEqual(relationshipEndpointIssues(listAlias, '## 阿舟与阿禾\n第1集建立信任。'), [])
})

test('a both-unknown heading may be structure, but an explicit entry with two unknown endpoints is still an edge', () => {
  const content = '## 林舟\n返乡记者。\n\n## 阿禾\n修复师。'
  assert.deepEqual(relationshipEndpointIssues(content, '## 人物关系与冲突\n\n## 林舟与阿禾\n第1集建立信任。'), [])
  assert.equal(relationshipEndpointIssues(content, '- 张三与李四：第2集结盟。').length, 2,
    'a bullet with two unknown endpoints is not a section title')
  assert.equal(relationshipEndpointIssues(content, '| 张三 | 李四 |').length, 2,
    'a table row with two unknown endpoints is not a section title')
  assert.equal(relationshipEndpointIssues(content, '张三与李四：第2集结盟。').length, 2,
    'a labelled paragraph with two unknown endpoints is not a section title')
})

test('a heading with two unknown endpoints is the same edge as its bullet, while section titles stay structure', () => {
  const content = '## 林舟\n返乡记者。'
  const headingIssues = relationshipEndpointIssues(content, '## 许宁与阿禾\n第1集结盟。')
  assert.deepEqual(headingIssues.map(issue => issue.category), ['relationship_endpoint_unverified', 'relationship_endpoint_unverified'])
  assert.deepEqual(headingIssues.map(issue => issue.message.match(/「(.+?)」/)?.[1]), ['许宁', '阿禾'])
  assert.deepEqual(relationshipEndpointIssues(content, '- 许宁与阿禾：第1集结盟。').map(issue => issue.category),
    headingIssues.map(issue => issue.category), 'the heading and the bullet describe the same edge')
  assert.deepEqual(relationshipEndpointIssues(content, '## 人物关系与冲突'), [], 'a named section title is not an edge')
  assert.deepEqual(relationshipEndpointIssues(content, '## 关系变化'), [])
})

test('a name containing 和 resolves as a whole, and same-name or empty endpoints stay explicit', () => {
  const content = '## 阿和\n修复师。\n\n## 林舟\n记者。'
  assert.deepEqual(relationshipEndpointIssues(content, '## 阿和与林舟\n第1集建立信任。'), [])
  assert.deepEqual(relationshipEndpointIssues(content, '## 林舟与阿和\n第1集建立信任。'), [])
  assert.equal(relationshipEndpointIssues(content, '## 林舟与林舟\n自我拉扯。')[0]?.category, 'relationship_endpoint_missing')
  assert.equal(relationshipEndpointIssues(content, '## 林舟与\n半条关系。')[0]?.category, 'relationship_endpoint_missing')
  assert.equal(relationshipEndpointIssues(content, '## 与阿和\n半条关系。')[0]?.category, 'relationship_endpoint_missing')
})
