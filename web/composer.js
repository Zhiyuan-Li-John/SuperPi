import { Decoration, EditorState, EditorView, StateField, history, historyKeymap, insertNewline, keymap, standardKeymap } from './vendor/codemirror.min.js'
import { messageSpans } from './message-format.js'

// Hide only the punctuation. The editable document remains plain Markdown and the arrow keys
// skip over a delimiter as a unit, even when it is more than one character wide.
function decorate(doc) {
  const spans = messageSpans(doc.toString()), hidden = [], marks = []
  for (const { from, start, end, to, tag, level } of spans) {
    hidden.push(Decoration.replace({}).range(from, start))
    if (end < to) hidden.push(Decoration.replace({}).range(end, to))
    marks.push(Decoration.mark(level ? { class: `msg-h${level}` } : { tagName: tag }).range(start, end))
  }
  return { spans, all: Decoration.set([...hidden, ...marks], true), hidden: Decoration.set(hidden, true) }
}
const formatting = StateField.define({
  create: state => decorate(state.doc),
  update: (value, tr) => tr.docChanged ? decorate(tr.newDoc) : value,
  provide: field => [
    EditorView.decorations.from(field, value => value.all),
    EditorView.atomicRanges.of(view => view.state.field(field).hidden),
  ],
})

// Selecting visible text may leave the invisible delimiters just outside the selection.
// Clear stranded pairs in the same undo step, including cuts and mobile deletions.
const clearMarkers = EditorState.transactionFilter.of(tr => {
  if (!tr.isUserEvent('delete') && !tr.isUserEvent('input.type') && !tr.isUserEvent('input.paste')) return tr
  const changes = []
  tr.changes.iterChangedRanges((a, b, c, d) => {
    if (a === b) return
    for (const { from, start, end, to } of tr.startState.field(formatting).spans) {
      if (b <= from || a >= to || (a <= from && b >= to)) continue
      const emptied = c === d && a <= start && b >= end
      if (!emptied && a >= start && b <= end) continue
      if (a >= start) changes.push({ from, to: start })
      if (end < to && b <= end) changes.push({ from: end, to })
    }
  })
  return changes.length ? [tr, { changes }] : tr
})

function unwrap(view, span) {
  const { from, start, end, to } = span
  view.dispatch({ changes: [{ from, to: start }, { from: end, to }], userEvent: 'input.format' })
  return true
}
// Deleting an invisible delimiter removes its partner too.
function eraseMark(view, backwards) {
  const { empty, head } = view.state.selection.main
  if (!empty) return false
  const mark = view.state.field(formatting).spans.find(({ from, start, end, to }) =>
    (backwards ? head === start : head === from) || (end < to && head === (backwards ? to : end)))
  return mark ? unwrap(view, mark) : false
}

function bold(view) {
  const { from, to } = view.state.selection.main
  const span = view.state.field(formatting).spans.find(s => s.tag === 'strong' && s.from <= from && s.to >= to)
  if (span) return unwrap(view, span)
  if (view.state.field(formatting).spans.some(s => s.tag === 'code' && from >= s.start && to <= s.end)) return false
  const text = view.state.sliceDoc(from, to)
  if (!text.trim() || text.includes('\n')) return false
  const start = from + text.length - text.trimStart().length, end = from + text.trimEnd().length
  view.dispatch({ changes: [{ from: start, insert: '**' }, { from: end, insert: '**' }],
    selection: { anchor: start + 2, head: end + 2 }, userEvent: 'input.format' })
  return true
}

function textSize(element) {
  if (/^H[1-6]$/.test(element.tagName)) return Number(element.tagName[1])
  if (element.matches('small')) return -1
  if (element.matches('big')) return 3
  const size = element.style?.fontSize ?? ''
  const px = parseFloat(size) * (size.endsWith('pt') ? 4 / 3 : size.endsWith('em') ? 16 : size.endsWith('px') ? 1 : 0)
  return px >= 28 ? 1 : px >= 22 ? 2 : px >= 18 ? 3 : px > 0 && px < 14 ? -1 : 0
}

// Use the clipboard's plain text for every character and line break. Read formatting from
// an inert template only where it matches that text. Never attach clipboard HTML to the page.
function richPaste(event, view) {
  const html = event.clipboardData?.getData('text/html')
  if (!html) return false
  const original = event.clipboardData.getData('text/plain').replace(/\r\n?/g, '\n')
  if (messageSpans(original).length || /^(?:```|~~~)/m.test(original)) return false
  const template = document.createElement('template')
  template.innerHTML = html
  const fragment = template.content
  for (const el of fragment.querySelectorAll('script,style,svg,template,[hidden]')) el.remove()
  // Some applications only supply HTML. Derive its visible text without mounting the fragment.
  if (!original) {
    for (const el of fragment.querySelectorAll('br,p,div,li,h1,h2,h3,h4,h5,h6')) el.after('\n')
  }
  const plain = original || fragment.textContent.trim()
  if (!plain) return false
  const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_TEXT)
  const lines = plain.split('\n'), styles = []
  let cursor = 0
  while (walker.nextNode()) {
    const node = walker.currentNode, value = node.data.trim()
    if (!value) continue
    const from = plain.indexOf(value, cursor)
    if (from < 0) continue
    cursor = from + value.length
    if (node.parentElement?.closest('pre')) continue
    let strong = false, code = false, level = 0
    for (let el = node.parentElement; el; el = el.parentElement) {
      const weight = el.style?.fontWeight
      strong ||= el.matches('b,strong') || weight === 'bold' || Number(weight) >= 600
      code ||= el.matches('code,kbd')
      level ||= textSize(el)
    }
    if (!level && !strong && !code) continue
    const last = styles.at(-1)
    if (last && last.strong === strong && last.code === code && last.level === level && /^[ \t]*$/.test(plain.slice(last.to, from))) last.to = cursor
    else styles.push({ from, to: cursor, level, strong, code })
  }
  if (original && !styles.length) return false
  const { from: left, to: right } = view.state.selection.main
  const atStart = view.state.doc.lineAt(left).from === left, atEnd = view.state.doc.lineAt(right).to === right
  let offset = 0, index = 0
  const text = lines.map(line => {
    const base = offset
    offset += line.length + 1
    let prefix = '', result = '', at = 0
    while (index < styles.length && styles[index].from < offset) {
      const { from, to, level, strong, code } = styles[index++]
      if (to >= offset) continue
      const word = line.slice(from - base, to - base)
      const wholeLine = (base > 0 || atStart) && (offset <= plain.length || atEnd) && word === line.trim()
      if (level > 0 && wholeLine) prefix = '#'.repeat(level) + ' '
      const mark = code && !word.includes('`') ? '`' : strong && !prefix && !word.includes('*') ? '**' : ''
      const size = !level || prefix ? '' : level < 0 ? 'small' : 'big'
      const marked = mark + word + mark
      result += line.slice(at, from - base) + (size ? `<${size}>${marked}</${size}>` : marked)
      at = to - base
    }
    return prefix + result + line.slice(at)
  }).join('\n')
  if (original === text) return false
  view.dispatch({ ...view.state.replaceSelection(text), scrollIntoView: true, userEvent: 'input.paste' })
  return true
}

// Keep the page usable with either app.js during a rolling upgrade. Mount the editor
// only once its module has loaded, leaving the original textarea for older clients.
export function messageInput(field, changed) {
  const parent = document.createElement('div')
  parent.id = field.id
  parent.className = 'message-input'
  parent.dataset.placeholder = field.placeholder
  parent.toggleAttribute('data-empty', !field.value)
  field.replaceWith(parent)
  const extensions = [
    EditorView.lineWrapping, history(), formatting, clearMarkers,
    EditorView.contentAttributes.of({ 'aria-label': field.getAttribute('aria-label'), 'aria-multiline': 'true', spellcheck: 'true' }),
    EditorView.domEventHandlers({ paste: richPaste }),
    keymap.of([
      { key: 'Mod-b', run: bold },
      { key: 'Shift-Enter', run: insertNewline },
      { key: 'Backspace', run: view => eraseMark(view, true) },
      { key: 'Delete', run: view => eraseMark(view, false) },
      ...historyKeymap, ...standardKeymap.filter(binding => binding.key !== 'Enter'),
    ]),
    EditorView.updateListener.of(update => { if (update.docChanged) changed() }),
  ]
  const view = new EditorView({ parent, extensions, doc: field.value })
  view.contentDOM.setAttribute('aria-placeholder', parent.dataset.placeholder)
  return {
    get value() { return view.state.doc.toString() },
    set value(text) {
      // Undo must never restore another chat's draft or a message that was already sent.
      const doc = view.state.toText(text)
      view.setState(EditorState.create({ doc, selection: { anchor: doc.length }, extensions }))
      changed()
    },
    get placeholder() { return parent.dataset.placeholder },
    set placeholder(value) {
      parent.dataset.placeholder = value
      view.contentDOM.setAttribute('aria-placeholder', value)
    },
    focus() { view.focus() },
  }
}
