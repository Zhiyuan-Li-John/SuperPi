// Positions always refer to the original Markdown. Editing, sending, copying and saving a draft
// never require reconstructing a message from HTML.
export const escape = (text) => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

// The outer pipes have already been checked by the Markdown block parser.
// Escaped pipes (e.g. \|r\|) and inline code must stay in the same column.
export function tableCells(row) {
  const text = row.trim().slice(1, -1)
  const cells = []
  let start = 0
  for (const token of text.matchAll(/\\[\\|]|`[^`]+`|\|/g)) {
    if (token[0] !== '|') continue
    cells.push(text.slice(start, token.index))
    start = token.index + 1
  }
  cells.push(text.slice(start))
  return cells.map(cell => cell.trim().replace(/\\\|/g, '|'))
}

const inline = /\\[\\*`<]|\\\(.+?\\\)|\\\[.+?\\\]|\$\$.+?\$\$|(?<![\w\\$])\$[^\s$][^$]*?\$|(?<!`)(`+)([^`]+)\1(?!`)|(?<!\*)\*\*(?!\*)|<\/?(?:big|small)>/g

// Only complete pairs are decorated. Skip escaped delimiters, code and TeX before matching emphasis.
export function messageSpans(text) {
  const spans = []
  let offset = 0, fence
  for (const line of text.split('\n')) {
    const base = offset
    offset += line.length + 1
    if (fence) {
      if (line.trim().startsWith(fence)) fence = undefined
      continue
    }
    const block = /^\s*(`{3,}|~{3,}|\$\$|\\\[)/.exec(line)?.[1]
    if (block) {
      const close = block === '\\[' ? '\\]' : block
      if (!line.trimStart().includes(close, block.length)) fence = close
      continue
    }
    const heading = /^(#{1,6})[ \t]+(?=\S)/.exec(line)
    if (heading) spans.push({ from: base, start: base + heading[0].length, end: base + line.length, to: base + line.length, level: heading[1].length })
    const stack = []
    for (const match of line.matchAll(inline)) {
      const from = base + match.index
      if (match[1]) {
        const to = from + match[0].length, n = match[1].length
        spans.push({ from, start: from + n, end: to - n, to, tag: 'code' })
        continue
      }
      const mark = match[0], top = stack.at(-1)
      if (top?.close === mark && top.start < from && !/\s/.test(text[from - 1])) {
        const { from: left, start, tag } = stack.pop()
        spans.push({ from: left, start, end: from, to: from + mark.length, tag })
      } else if ((mark === '<small>' || mark === '<big>') && !stack.some(s => s.tag !== 'strong')) {
        const tag = mark.slice(1, -1)
        stack.push({ from, start: from + mark.length, tag, close: `</${tag}>` })
      } else if (mark === '**' && top?.tag !== 'strong' && /\S/.test(line[match.index + 2] ?? '')) {
        stack.push({ from, start: from + 2, tag: 'strong', close: '**' })
      }
    }
  }
  return spans
}

// Escape everything except the fixed tags emitted by the scanner. No pasted markup or style is reused.
export function userMessage(text) {
  const edits = []
  for (const { from, start, end, to, tag, level } of messageSpans(text)) {
    edits.push({ from, to: start, html: level ? `<span class="msg-h${level}">` : `<${tag}>` })
    edits.push({ from: end, to, html: `</${tag ?? 'span'}>` })
  }
  let html = '', at = 0
  for (const edit of edits.sort((a, b) => a.from - b.from)) {
    html += escape(text.slice(at, edit.from)) + edit.html
    at = edit.to
  }
  return html + escape(text.slice(at))
}
