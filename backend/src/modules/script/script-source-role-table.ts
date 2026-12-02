type Cell = { text: string; offset: number }
type Declaration = { name: string; text: string; start: number; end: number }

const plain = (value: string) => value.normalize('NFKC').trim().replace(/^(\*{1,2})([^*]+)\1$/u, '$2')
const roleField = /^(?:身份|职业|职位|职务)$/u
const roleRow = /^(?:(?:人物|角色|主角|配角|主人公|男主|女主)(?:的)?)?(?:身份|职业|职位|职务)$/u
const nameField = /^(?:姓名|名字|人物|角色|角色名|人物名|角色姓名|人物姓名)$/u
const uncertain = /(?:并非|不再是|不是|假扮|冒充|自称|疑似|可能是|假如|如果|是否|未知|待定)|^非/u

function cells(line: string, offset: number): Cell[] | undefined {
  const parts: Cell[] = []
  let start = 0
  for (const match of line.matchAll(/\\.|\|/gu)) {
    if (match[0] !== '|') continue
    parts.push({ text: line.slice(start, match.index), offset: offset + start })
    start = match.index + 1
  }
  if (!parts.length) return
  parts.push({ text: line.slice(start), offset: offset + start })
  if (!parts[0]!.text.trim()) parts.shift()
  if (!parts.at(-1)?.text.trim() && /\|\s*$/u.test(line)) parts.pop()
  return parts.length >= 2 ? parts : undefined
}

/** Read whole physical rows before mapping declarations back to stable units.
 * Sentence punctuation may split a table row into several source units. */
export function sourceRoleTableDeclarations(content: string) {
  const declarations: Declaration[] = []
  const ranges: Array<{ start: number; end: number }> = []
  const lines = [...content.matchAll(/[^\r\n]*(?:\r\n?|\n|$)/gu)].flatMap(match => {
    if (!match[0]) return []
    const line = match[0].replace(/[\r\n]+$/u, '')
    return [{ start: match.index, end: match.index + match[0].length, cells: cells(line, match.index) }]
  })
  for (let index = 1; index < lines.length; index++) {
    const header = lines[index - 1]!.cells?.map(cell => plain(cell.text))
    const divider = lines[index]!.cells
    if (!header || divider?.length !== header.length || !divider.every(cell => /^:?-{3,}:?$/u.test(cell.text.trim()))) continue
    const names = header.flatMap((label, column) => nameField.test(label) ? [column] : [])
    const roles = header.flatMap((label, column) => roleField.test(label) ? [column] : [])
    const current = header.flatMap((label, column) => column > 0 &&
      /^(?:本(?:剧|稿|作|项目|故事|版本)|原创(?:设定|设计|剧本))/u.test(label) &&
      !/(?:参考|对照|旧版|旧稿)/u.test(label) ? [column] : [])
    const valueColumn = current.length === 1 ? current[0] : header.length === 2 &&
      !/(?:参考|对照|旧版|旧稿)/u.test(header[1]!) ? 1 : undefined
    ranges.push({ start: lines[index - 1]!.start, end: lines[index]!.end })
    while (lines[index + 1]?.cells) {
      const row = lines[++index]!, fields = row.cells!
      ranges.push({ start: row.start, end: row.end })
      if (fields.length !== header.length) continue
      const add = (name: string, cell: Cell, identity: string, nameCell = cell) => {
        if (name.length < 2 || !identity || uncertain.test(identity)) return
        declarations.push({ name, text: identity, start: Math.min(cell.offset, nameCell.offset),
          end: Math.max(cell.offset + cell.text.trimEnd().length, nameCell.offset + nameCell.text.trimEnd().length) })
      }
      if (names.length === 1 && roles.length > 0) {
        const nameCell = fields[names[0]!]!, name = plain(nameCell.text)
        if (!/^[\p{L}\p{M}\p{N}·・.'’ -]+$/u.test(name)) continue
        for (const column of roles) {
          const cell = fields[column]!
          add(name, cell, plain(cell.text), nameCell)
        }
      } else if (valueColumn !== undefined && roleRow.test(plain(fields[0]!.text))) {
        const cell = fields[valueColumn]!, first = cell.text.split(/[。！？!?]/u, 1)[0]!
        const entry = plain(first)
        // An opening declaration ending with an explicit name. Keep names
        // mentioned elsewhere in the cell or in another column out of scope.
        const named = /^(?<role>[^:]+?)[“「『"](?<name>[^“”「」『』"]+)[”」』"]$/u.exec(entry)?.groups
        if (named && !uncertain.test(entry)) add(named.name!.trim(), { ...cell, text: first }, named.role!.trim())
      }
    }
  }
  declarations.sort((left, right) => left.start - right.start)
  return { declarations, ranges }
}
