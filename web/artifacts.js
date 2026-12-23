// File deliveries, project snapshots and files on a member's machine share a presentation.
// Only links supplied by the application are actionable. Never infer access from the file name.
const shapes = {
  stack: '<path d="M12 3 2 8l10 5 10-5-10-5ZM2 12l10 5 10-5M2 16l10 5 10-5"/>',
  text: '<path d="M14 2.5H6A1.5 1.5 0 0 0 4.5 4v16A1.5 1.5 0 0 0 6 21.5h12a1.5 1.5 0 0 0 1.5-1.5V8L14 2.5ZM14 3v5h5M8.5 12h7M8.5 16H14"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9h18M3 14.5h18M9 9v11"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="8.5" cy="8.5" r="1.6"/><path d="m3 17 4-4 3 3 5.5-6 5.5 6"/>',
  slides: '<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 17v4M9 21h6M8 13v-2m4 2V8m4 5V9"/>',
  code: '<path d="m7.5 7-5 5 5 5m9-10 5 5-5 5M14 4l-4 16"/>',
  web: '<circle cx="12" cy="12" r="9.5"/><ellipse cx="12" cy="12" rx="4" ry="9.5"/><path d="M3 12h18"/>',
  down: '<path d="M12 3v12m-5-5 5 5 5-5M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
  arrow: '<path d="m9 6 6 6-6 6"/>',
}
const formats = [
  ['text', '文档', /\.(docx?|pdf|md|txt|markdown|rtf|odt)$/i],
  ['table', '表格', /\.(csv|tsv|xls[xm]?|ods)$/i],
  ['image', '图片', /\.(png|jpe?g|gif|webp|tiff?|bmp|svg)$/i],
  ['slides', '演示文稿', /\.(pptx?|key|odp)$/i],
  ['web', '网页', /\.html?$/i],
  ['code', '代码', /\.(py|r|m|jl|sh|ipynb|[cm]?[jt]sx?|css|sql|cpp|c|go|rs|java|json|ya?ml)$/i],
]
function node(tag, cls, text) {
  const item = document.createElement(tag)
  item.className = cls
  if (text !== undefined) item.textContent = text
  return item
}
function symbol(kind) {
  const mark = node('span', 'artifact-icon ' + kind)
  mark.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${shapes[kind]}</svg>`
  return mark
}
function format(file) {
  return formats.find(([, , pattern]) => pattern.test(file.name)) ?? ['text', '文件']
}
export function fileMark(file) { return symbol(format(file)[0]) }

// Show a bounded sample. Quoted fields may contain delimiters, escaped quotes and line breaks.
export function tablePreview(text, separator) {
  const wrap = node('div', 'file-table'), table = document.createElement('table')
  const maxRows = 100, maxCols = 40
  let quoted = false, field = '', columns = 0, truncated = false
  let row = document.createElement('tr')
  for (let i = 0; i <= text.length; i++) {
    const ch = text[i]
    if (ch === '"' && (quoted || !field)) {
      if (quoted && text[i + 1] === '"') { field += '"'; i++ }
      else quoted = !quoted
    } else if (ch === undefined || (!quoted && (ch === separator || ch === '\n' || ch === '\r'))) {
      if (ch === undefined && !columns && !field) break
      if (++columns <= maxCols) {
        const cell = node(table.rows.length ? 'td' : 'th', '', field)
        cell.title = field
        row.append(cell)
      } else truncated = true
      field = ''
      if (ch === separator) continue
      if (ch === '\r' && text[i + 1] === '\n') i++
      if (table.rows.length >= maxRows) { truncated = true; break }
      table.append(row)
      row = document.createElement('tr')
      columns = 0
    } else field += ch
  }
  if (!table.rows.length) return node('div', 'none', '文件为空')
  wrap.append(table)
  if (truncated) wrap.append(node('div', 'file-cut hint-text', '仅预览前 100 行、40 列，下载可查看完整数据。'))
  return wrap
}

function action(cls, text, onclick) {
  return Object.assign(node('button', cls, text), { type: 'button', onclick })
}
// Known binary formats should offer their download directly instead of an empty preview.
export const downloadOnly = /\.(pdf|docx?|xls[xm]?|pptx?|od[stp]|key|zip|gz|7z|rar|tiff?)$/i
function fileAction(file, open) {
  if (!file.href) return node('div', 'artifact-open')
  if (downloadOnly.test(file.name)) return Object.assign(node('a', 'artifact-open'), { href: file.href, download: file.name })
  return action('artifact-open', '', open)
}
function save(file, label = false) {
  const link = Object.assign(node('a', label ? 'artifact-action' : 'artifact-save'), { href: file.href, download: file.name, title: '下载 ' + file.name })
  link.setAttribute('aria-label', link.title)
  link.append(symbol('down'))
  if (label) link.append('下载')
  return link
}
function nameOf(file) {
  const name = node('span', 'artifact-name')
  // Keep the suffix visible when a long name is clipped.
  const suffix = file.name.match(/\.\w{1,10}$/)?.[0] ?? ''
  if (file.folder) {
    const path = node('span', 'artifact-path')
    path.append(node('bdi', '', file.folder))
    name.append(path)
  }
  name.append(node('span', 'artifact-stem', file.name.slice(0, file.name.length - suffix.length)), suffix)
  if (file.version) name.append(node('small', '', 'v' + file.version))
  return name
}

// The live timeline is redrawn on stream events. Preserve the user's expansion for that delivery.
const expanded = new Set()
export function artifactCard(files, preview, sizeText) {
  const single = files.length === 1, first = files[0]
  const card = node('section', 'artifacts' + (single ? ' single' : ''))
  card.setAttribute('aria-label', '产物文件')
  const head = node('div', 'artifact-head')
  card.append(head)
  if (single) {
    const open = () => preview(files, first.key)
    const main = fileAction(first, open)
    const copy = node('span', 'artifact-copy')
    const ext = first.name.match(/\.(\w{1,10})$/)?.[1]?.toUpperCase()
    copy.append(nameOf(first), node('span', 'artifact-detail', [ext || format(first)[1], first.note, first.status].filter(Boolean).join(' · ')))
    main.title = first.title
    main.append(fileMark(first), copy)
    head.append(main)
    if (first.href && downloadOnly.test(first.name)) head.append(save(first, true))
    else if (first.href) {
      const tools = node('div', 'artifact-tools')
      tools.append(action('artifact-action', '打开', open), save(first))
      head.append(tools)
    }
    return card
  }
  const copy = node('div', 'artifact-copy')
  const verb = first.folder !== undefined ? '已更新' : '已交付'
  const size = files.every(file => Number.isFinite(file.size)) ? sizeText(files.reduce((n, file) => n + file.size, 0)) : ''
  const kinds = [...new Set(files.map(file => format(file)[1]))]
  copy.append(node('strong', '', `${verb} ${files.length} 个文件`),
    node('span', 'artifact-detail', [size, kinds.join('、')].filter(Boolean).join(' · ')))
  head.append(symbol('stack'), copy)
  const readable = files.filter(file => file.href && !downloadOnly.test(file.name))
  if (readable.length) head.append(action('artifact-action', readable.length === files.length ? '预览全部' : '预览', () => preview(readable)))

  const list = node('div', 'artifact-list')
  card.append(list)
  for (const file of files) {
    const row = node('div', 'artifact-row')
    const title = fileAction(file, () => preview(readable, file.key))
    title.title = file.title
    title.append(fileMark(file), nameOf(file), node('span', 'artifact-detail', file.status || file.note))
    row.append(title)
    if (file.href) row.append(save(file))
    list.append(row)
  }
  if (files.length > 3) {
    const key = files.map(file => file.href ?? file.key).join('\n')
    const toggle = action('artifact-more', '', () => {
      if (expanded.has(key)) expanded.delete(key)
      else expanded.add(key)
      update()
      // Keep the next rows in view without jumping to the end of a long delivery.
      const anchor = expanded.has(key) && files.length > 6 ? list.children[3] : toggle
      anchor.scrollIntoView({ block: 'nearest' })
    })
    function update() {
      const open = expanded.has(key)
      list.classList.toggle('short', !open)
      toggle.setAttribute('aria-expanded', String(open))
      toggle.replaceChildren(open ? '收起' : `再显示 ${files.length - 3} 个文件`, symbol('arrow'))
    }
    update()
    card.append(toggle)
  }
  return card
}
