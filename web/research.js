/** Research views use the project board and immutable evidence. Never infer a finding from an answer. */
const $ = id => document.getElementById(id)
const element = (tag, cls = '', text = '') => Object.assign(document.createElement(tag), { className: cls, textContent: text })
const button = (text, action, cls = '') => Object.assign(element('button', cls, text), { type: 'button', onclick: action })
const note = text => element('p', 'r-note', text)
const group = (...items) => {
  const row = element('div', 'r-actions')
  row.append(...items.filter(Boolean))
  return row
}
const label = { supported: '有证据支持', disputed: '存在分歧', inconclusive: '证据不足', open: '待验证', answered: '已答复', combined: '未单独答复', failed: '未完成', stopped: '已停止', working: '进行中', waiting: '待你决定', decision: '已决定' }
const stamp = at => new Date(at).toLocaleString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const day = at => new Date(at).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
const dot = (tone, text = label[tone]) => element('span', 'r-dot ' + tone, text)
const short = (s, n) => Array.from(s).length > n ? Array.from(s).slice(0, n).join('') + '…' : s

export function projectCards(projects, query, { create, open, place, ago, flat, folder }) {
  const search = query.trim().toLowerCase()
  const cards = projects.map(p => {
    const c = p.card ?? {}
    const at = Math.max(Date.parse(p.movedAt), c.edited ?? 0, c.reviewed ?? 0)
    const tone = c.pending ? 'waiting' : c.outcome === 'disputed' ? 'disputed' : p.working ? 'working' : c.outcome ?? 'open'
    const places = ['cloud', ...p.machines].map(place).join(' · ')
    const summary = c.pending || (c.reviewed === at && c.subject) || (c.edited === at && c.intro) || c.title || c.intro || (p.movedAt === p.createdAt ? '还没有研究记录。' : '查看研究进展与材料')
    return { id: p.id, name: p.name, at, tone, summary: flat(summary), tasks: c.tasks ?? (p.movedAt === p.createdAt ? 0 : undefined), places, age: ago(new Date(at).toISOString()) }
  }).filter(p => !search || (p.name + ' ' + p.summary).toLowerCase().includes(search))
    .sort((a, b) => Number(b.tone === 'waiting') - Number(a.tone === 'waiting') || b.at - a.at)
  const key = JSON.stringify([search, cards])
  if (key === projectCards.key) return
  projectCards.key = key
  const first = button('', create, 'r-create')
  first.id = 'create-project'
  first.append(element('span', '', '+'), element('b', '', '创建项目'), element('small', '', '从一个研究问题开始'))
  const rows = cards.map(p => {
    const card = button('', () => open(p.id), 'board-card')
    card.title = p.name + ' · ' + p.places
    const head = element('span'), foot = element('small')
    head.innerHTML = folder
    head.append(dot(p.tone, p.tone === 'open' ? p.tasks === 0 ? '新项目' : '待验证' : label[p.tone]))
    foot.append(element('span', '', p.tasks != null ? p.tasks + ' 个任务' : p.places), element('time', '', p.age + '更新'))
    card.append(head, element('b', '', p.name), element('span', 'r-intro', p.summary), foot)
    return card
  })
  $('project-cards').replaceChildren(...(!search ? [first] : []), ...rows)
  if (search && !rows.length) $('project-cards').append(note('没有找到匹配的项目'), button('清除搜索', () => {
    $('project-search').value = ''
    $('project-search').dispatchEvent(new Event('input'))
  }, 'link'))
}

// Visible topology at a checkpoint. Only "under" implies ancestry. A retry or continuation is a reference.
export function branchModel(data, until = Infinity) {
  const nodes = new Map(), root = { id: '', title: data.project.name, state: 'root', kids: [], depth: 0 }
  nodes.set('', root)
  const entries = (data.review?.entries ?? []).filter(e => e.at <= until)
  const evidence = data.evidence.filter(e => e.at <= until)
  const superseded = new Set(entries.map(e => e.parent))
  const pending = entries.filter(e => e.kind === 'question' && !superseded.has(e.id))
  const claims = entries.filter(e => e.kind === 'claim' && !superseded.has(e.id))
  const current = new Map(claims.filter(e => e.protocol === data.revision.protocolVersion).map(e => [e.task, e]))
  const questions = new Set(pending.map(e => e.task))
  for (const [id, n] of Object.entries(data.nodes)) {
    if (n.at > until) continue
    const done = n.ended != null && n.ended <= until
    const state = until < Infinity && !done ? 'working' : n.replyKind === 'combined' ? 'combined' : n.state
    const claim = current.get(id)
    nodes.set(id, { ...n, id, state, claim, kids: [], depth: 1, tone: questions.has(id) ? 'waiting' : claim?.status ?? state,
      answer: done || until === Infinity ? n.answer : undefined, ended: done ? n.ended : undefined,
      reason: done || until === Infinity ? n.reason : undefined, checkpoint: until === Infinity ? n.checkpoint : undefined })
  }
  for (const n of nodes.values()) {
    if (!n.id) continue
    const parent = nodes.get(n.under) ?? root
    n.parent = parent
    parent.kids.push(n)
  }
  const visit = n => {
    n.active = n.state === 'working' || ['waiting', 'disputed'].includes(n.tone)
    n.count = 0
    for (const child of n.kids) {
      child.depth = n.depth + 1
      visit(child)
      n.count += 1 + child.count
      n.active ||= child.active
    }
  }
  visit(root)
  return { root, nodes, evidence, entries, pending, claims }
}

// Keep every event for the detailed log. The rail is a small set of bookmarks into it.
export function phaseEvents(data) {
  const events = []
  for (const [task, node] of Object.entries(data.nodes)) {
    events.push({ at: node.at, task, text: node.from === 'person' ? '提出问题' : '分配任务', detail: node.title })
    if (node.ended) events.push({ at: node.ended, task, text: node.replyKind === 'combined' ? label.combined : label[node.state], detail: node.reason || node.title })
  }
  for (const file of data.evidence) events.push({ at: file.at, task: file.task, text: '交付成果', detail: file.name + ' · v' + file.version, file })
  for (const r of data.review?.stages ?? []) events.push({ at: r.at, text: '记录 v' + r.version, version: r.version })
  for (const entry of data.review?.entries ?? []) events.push({ at: entry.at, task: entry.task,
    text: ({claim:'研究判断', question:'提出决策', decision:'记录决定'})[entry.kind], detail: entry.title, entry })
  return events.sort((a, b) => a.at - b.at)
}

// A branch can use a file from outside it, or a reviewer can explicitly cite a counterexample.
export function branchFiles(model, node) {
  if (!node?.id) return model.evidence
  const tasks = new Set(), ids = new Set()
  const collect = n => {
    tasks.add(n.id)
    for (const id of n.inputs ?? []) ids.add(id)
    n.kids.forEach(collect)
  }
  collect(node)
  for (const entry of model.entries) {
    if (tasks.has(entry.task)) for (const id of [...(entry.basis ?? []), ...(entry.against ?? [])]) ids.add(id)
  }
  return model.evidence.filter(e => tasks.has(e.task) || ids.has(e.id))
}

export function researchWorkspace({ cite, sourceLinks, api, overlay, flat, markdown, researchView, showNode, lineOf, problem, loadTeam, current, chat, evidence }) {
  const area = $('tree-scroll'), canvas = $('tree-canvas'), inspector = $('tree-inspector'), tip = $('tree-tip')
  const tree = $('tree'), fold = $('tree-fold'), expand = $('tree-expand'), time = $('tree-time')
  let live, data, model, selected, checkpoint, lines, face, activity, project, lastKey, stageRead = 0
  const collapsed = new Set()
  let processOpen = false, expandedFile, events = []
  const setWide = wide => {
    tree.classList.toggle('r-wide', wide)
    expand.setAttribute('aria-pressed', String(wide))
    expand.title = wide ? '恢复画布' : '展开画布'
    expand.setAttribute('aria-label', expand.title)
  }
  const reset = () => {
    live = data = model = project = selected = checkpoint = lastKey = undefined
    stageRead++
    processOpen = false
    expandedFile = undefined
    events = []
    collapsed.clear()
    setWide(false)
    tip.hidden = true
    area.scrollTo(0, 0)
    inspector.replaceChildren()
    time.replaceChildren()
    canvas.replaceChildren()
    fold.hidden = true
    $('tree-count').textContent = '正在读取…'
  }
  const running = n => !checkpoint && n.state === 'working' && !n.checkpoint && data.busy.includes(n.to) && !data.members.find(m => m.name === n.to)?.unavailable
  const summary = n => {
    if (!n.id) return data.document || '研究问题'
    const doing = !checkpoint && activity.get('project:' + project + '/' + n.to)
    return n.reason || n.claim?.note || flat(lines.get(n.answer)?.text ?? '') || (n.checkpoint ? '等待核对外部作业' : doing?.working && running(n) ? '正在处理这项任务' : '')
  }
  const since = () => live.review?.seen ?? 0
  const route = () => '/api/projects/' + project
  const refs = ids => model.evidence.filter(e => ids.includes(e.id))
  const taskTitle = n => n.claim?.title || flat(n.title).replace(/^回答用户[：:]\s*/, '') || n.title
  const highlight = id => {
    const path = new Set()
    for (let node = model.nodes.get(id); node; node = node.parent) path.add(node.id)
    canvas.classList.toggle('r-focus', path.size > 0)
    for (const item of canvas.querySelectorAll('[data-path]')) item.classList.toggle('r-lit', path.has(item.dataset.path))
  }
  const hideTip = () => {
    tip.hidden = true
    if (model) highlight(selected)
  }
  const hover = (n, target) => {
    highlight(n.id)
    tip.replaceChildren(element('b', '', taskTitle(n)))
    if (n.id) tip.append(note([n.id, face(n.to).name, label[n.state], stamp(n.at)].join(' · ')))
    if (n.claim || n.id && n.title !== taskTitle(n)) tip.append(note(flat(n.title)))
    if (summary(n)) tip.append(note(short(flat(summary(n)), 190)))
    const rect = target.getBoundingClientRect()
    tip.hidden = false
    tip.style.left = Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, rect.left + rect.width / 2 - tip.offsetWidth / 2)) + 'px'
    tip.style.top = Math.max(8, rect.top > tip.offsetHeight + 14 ? rect.top - tip.offsetHeight - 8 : Math.min(innerHeight - tip.offsetHeight - 8, rect.bottom + 9)) + 'px'
  }
  const select = (id, locate = false) => {
    selected = id
    expandedFile = undefined
    hideTip()
    setWide(false)
    if (locate && id != null) {
      for (let n = model.nodes.get(id)?.parent; n; n = n.parent) collapsed.delete(n.id)
      draw()
      canvas.querySelector('[data-node="' + CSS.escape(id) + '"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    for (const b of canvas.querySelectorAll('[data-node]')) b.setAttribute('aria-pressed', String(b.dataset.node === id))
    materials()
    inspector.scrollTop = 0
  }

  // Assign each leaf a lane. The middle of the first and last child anchors their parent.
  function draw() {
    if (!model || !area.offsetWidth || !area.offsetHeight) return
    tip.hidden = true
    const focus = canvas.contains(document.activeElement) && document.activeElement.dataset.node
    // A scrollbar must not flip the layout and thereby remove itself.
    const rows = [], mobile = area.offsetWidth < 390
    let leaves = 0, depth = 0
    function visit(n) {
      n.order = rows.length
      rows.push(n)
      depth = Math.max(depth, n.depth)
      if (n.kids.length && !collapsed.has(n.id)) {
        n.kids.forEach(visit)
        n.lane = (n.kids[0].lane + n.kids.at(-1).lane) / 2
      } else {
        n.lane = leaves++
      }
    }
    visit(model.root)
    // Let CSS fit the fractional scrollport. Feeding rounded client sizes back
    // as pixel dimensions can toggle both scrollbars on every frame at zoom.
    canvas.classList.toggle('r-vertical', mobile)
    canvas.style.minWidth = (mobile ? depth * 24 + 192 : depth * 136 + 144) + 'px'
    canvas.style.minHeight = (mobile ? rows.length * 58 + 12 : leaves * 80 + 34) + 'px'
    const width = canvas.clientWidth, height = canvas.clientHeight
    const dx = Math.min(248, (width - 144) / Math.max(1, depth)), dy = Math.min(115, (height - 108) / Math.max(1, leaves - 1))
    const x0 = (width - depth * dx) / 2, y0 = (height - (leaves - 1) * dy) / 2 + 10
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('width', width)
    svg.setAttribute('height', height)
    svg.setAttribute('aria-hidden', 'true')
    const parts = [svg]
    for (const n of rows) {
      const x = n.x = mobile ? 24 + n.depth * 24 : x0 + dx * n.depth
      const y = n.y = mobile ? 34 + n.order * 58 : y0 + dy * n.lane
      const p = n.parent
      if (p) {
        const wire = document.createElementNS(svg.namespaceURI, 'path')
        const a = dx * .46
        wire.setAttribute('d', mobile ? `M${p.x} ${p.y} V${y - 26} Q${p.x} ${y} ${x} ${y}` :
          `M${p.x} ${p.y} C${p.x + a} ${p.y} ${x - a} ${y} ${x} ${y}`)
        wire.setAttribute('class', 'r-wire ' + n.tone)
        wire.dataset.path = n.id
        svg.append(wire)
        if (running(n)) {
          const flow = wire.cloneNode()
          flow.classList.add('r-flow')
          svg.append(flow)
        }
      }
      const pt = element('div', 'r-point ' + (n.tone ?? 'root'))
      pt.dataset.path = n.id
      Object.assign(pt.style, { left: x + 'px', top: y + 'px' })
      const hit = button('', () => select(n.id && selected !== n.id ? n.id : undefined), 'r-node')
      hit.dataset.node = n.id
      hit.setAttribute('aria-pressed', String(selected === n.id))
      const title = taskTitle(n)
      const status = n.checkpoint ? '待核对外部作业' : label[n.tone]
      hit.setAttribute('aria-label', [n.id, title, status].filter(Boolean).join(' · '))
      const text = n.id ? title : '研究问题'
      hit.append(element('b', '', text))
      if (status && n.tone !== 'answered') hit.append(element('small', '', status))
      hit.append(element('i', running(n) ? 'r-live' : ''))
      hit.onmouseenter = () => hover(n, hit)
      hit.onfocus = () => hover(n, hit)
      hit.onmouseleave = hit.onblur = hideTip
      hit.onkeydown = e => { if (e.key === 'Escape') hideTip() }
      pt.append(hit)
      if (n.id && (n.kids.length > 1 || n.count > 2)) {
        const folded = collapsed.has(n.id)
        const toggle = button(folded ? '+' + n.count : '−', () => {
          if (folded) collapsed.delete(n.id)
          else {
            collapsed.add(n.id)
            for (let a = model.nodes.get(selected)?.parent; a; a = a.parent) if (a === n) select(n.id)
          }
          draw()
        }, 'r-toggle')
        toggle.setAttribute('aria-label', (folded ? '展开' : '收起') + '分支 ' + n.id)
        toggle.setAttribute('aria-expanded', String(!folded))
        pt.append(toggle)
      }
      parts.push(pt)
    }
    canvas.replaceChildren(...parts)
    if (focus !== false && focus != null) canvas.querySelector('[data-node="' + CSS.escape(focus) + '"]')?.focus({ preventScroll: true })
    highlight(selected)
    fold.hidden = !collapsed.size && !rows.some(n => n.id && n.count > 1 && !n.active)
    fold.textContent = collapsed.size ? '展开全部' : '收起已结束分支'
  }
  area.onscroll = () => { if (!tip.hidden) hideTip() }
  new ResizeObserver(draw).observe(area, { box: 'border-box' })
  expand.onclick = () => setWide(!tree.classList.contains('r-wide'))
  $('tree-brief').onclick = () => select(undefined)
  fold.onclick = () => {
    if (collapsed.size) collapsed.clear()
    else for (const n of model.nodes.values()) if (n.id && n.count > 1 && !n.active) collapsed.add(n.id)
    select(undefined)
    draw()
  }

  function entryRow(entry) {
    const old = entry.protocol !== data.revision.protocolVersion
    const status = entry.kind === 'claim' ? old ? '旧口径 · 待复核' : label[entry.status] : entry.kind === 'question' ? '研究方向' : '已决定'
    return row(status + ' · ' + entry.title, entry.choice || entry.note || stamp(entry.at), () => inspectEntry(entry))
  }
  function row(title, detail, act) {
    const b = button('', act, 'r-row')
    b.append(element('b', '', title))
    if (detail) b.append(element('small', '', short(flat(detail), 112)))
    return b
  }
  function sourceRow(link) {
    const box = element('details', 'r-material r-source')
    const head = element('summary')
    head.append(element('b', '', link.title), element('small', '', '答复引用 · ' + new URL(link.url).hostname))
    box.dataset.url = link.url
    box.append(head)
    if (link.excerpt) {
      const start = Math.max(0, link.excerpt.indexOf(link.title) - 72)
      box.append(note((start ? '…' : '') + short(link.excerpt.slice(start), 180)))
    }
    box.append(note(link.url), group(
      button('引用到对话', () => cite(link.title + ' · ' + stamp(link.at), link.url)),
      Object.assign(element('a', '', '打开原文 ↗'), { href: link.url, target: '_blank', rel: 'noopener noreferrer' })))
    return box
  }
  function source(link) {
    if (!model || link.at > (checkpoint ?? Infinity) || link.task && !model.nodes.has(link.task)) return false
    select(link.task, true)
    const box = [...inspector.querySelectorAll('.r-source')].find(item => item.dataset.url === link.url)
    if (!box) return false
    box.open = true
    box.scrollIntoView({ block: 'nearest' })
    return true
  }

  function fileRow(e, links) {
    const box = element('details', 'r-material')
    const summary = element('summary')
    const tag = links.against.includes(e.id) ? '反证' : links.basis.includes(e.id) ? '依据' : ''
    summary.append(element('b', '', (tag ? tag + ' · ' : '') + e.name + ' · v' + e.version),
      element('small', '', short(flat(e.method || ''), 92) || e.author))
    const url = route() + '/results?id=' + encodeURIComponent(e.id)
    box.append(summary, note([e.author, e.machine, stamp(e.at), '口径 v' + e.protocol].join(' · ')))
    if (e.method) box.append(note(e.method))
    const actions = group(button('引用到对话', () => cite(e.name + ' v' + e.version + ' · ' + stamp(e.at) + ' · 成果 ' + e.id, e.method)),
      e.available && Object.assign(element('a', '', '下载快照'), { href: url, download: e.name }),
      !checkpoint && button('查看来源与原文', () => evidence(e.id)))
    box.append(actions)
    if (!e.available) box.append(note(e.sha256 ? '访问受限' : '仅原机引用，文件可能变化。'))
    box.open = expandedFile === e.id
    box.ontoggle = () => {
      if (!box.isConnected) return
      if (box.open) {
        expandedFile = e.id
        for (const other of inspector.querySelectorAll('.r-material[open]')) if (other !== box) other.open = false
      } else if (expandedFile === e.id) expandedFile = undefined
    }
    return box
  }

  // Answer details never replace the discussion or expose a later answer during review.
  function answerRow(n) {
    const box = element('details', 'r-answer')
    const header = element('summary')
    header.append(element('b', '', face(n.to).name + ' · ' + label[n.state]),
      element('small', '', short(summary(n) || taskTitle(n), 102)))
    const text = element('div', 'md')
    const actions = group(button('引用到对话', () => cite('任务 ' + n.id + ' · ' + stamp(n.ended ?? n.at), summary(n) || n.title)),
      !checkpoint && button('任务与回报', () => showNode(n.id)))
    box.append(header, text, actions)
    box.ontoggle = async () => {
      if (!box.open || text.childNodes.length) return
      text.textContent = '读取中…'
      try {
        const line = n.answer && await lineOf(n.answer)
        if (!box.isConnected) return
        text.innerHTML = markdown(line?.text || n.reason || n.title)
        if (line?.text) actions.firstChild.onclick = () => cite('任务 ' + n.id + ' · ' + stamp(line.at), line.text)
      } catch { text.textContent = '答复读取失败，请重试。' }
    }
    return box
  }

  function processRows(n) {
    const log = element('div', 'r-process')
    for (const event of events) {
      if (event.at > (checkpoint ?? Infinity) || n?.id && event.task !== n.id) continue
      const task = model.nodes.get(event.task)
      const who = task?.id ? face(task.to).name : ''
      const item = button('', () => {
        if (event.entry) inspectEntry(event.entry)
        else if (event.version) stage(event.at)
        else if (event.file) {
          select(event.task, true)
          expandedFile = event.file.id
          materials()
          inspector.querySelector('.r-material[open]')?.scrollIntoView({ block: 'nearest' })
        } else if (task && !checkpoint) showNode(task.id)
        else select(event.task, true)
      })
      item.append(element('time', '', stamp(event.at)), element('span', '', [who, event.text, event.detail && short(flat(event.detail), 64)].filter(Boolean).join(' · ')))
      log.append(item)
    }
    return log
  }

  function materials() {
    const ref = data.revision, n = model.nodes.get(selected)
    const files = branchFiles(model, n)
    const sources = new Map()
    for (const link of sourceLinks.values()) {
      if (link.at <= (checkpoint ?? Infinity) && (!n || n.id === link.task)) sources.set(link.url, link)
    }
    const head = element('div', 'r-overline')
    const related = entry => !n?.id || entry.task === n.id
    $('tree-brief').hidden = !n
    const title = n ? short(taskTitle(n), 26) : files.length || ref.basis.length ? '结论依据' : '阶段进展'
    head.append(element('strong', '', title))
    if (model.root.count || ref.version || model.entries.length) {
      const toggle = button(processOpen ? '收起过程' : '查看过程', () => {
        processOpen = !processOpen
        materials()
        inspector.scrollTop = 0
        inspector.querySelector('.r-overline button')?.focus({ preventScroll: true })
      })
      toggle.setAttribute('aria-expanded', String(processOpen))
      head.append(toggle)
    }
    inspector.replaceChildren(head)
    if (processOpen) inspector.append(processRows(n))
    for (const q of model.pending.filter(related).reverse()) {
      const card = element('div', 'r-choice')
      card.append(dot('waiting', '待你决定'), element('b', '', q.title),
        button(checkpoint ? '查看当时的方案' : '比较方案', () => inspectEntry(q), 'r-light'))
      inspector.append(card)
    }
    if (n) {
      inspector.append(answerRow(n))
      if (n.protocol != null && n.protocol !== ref.protocolVersion) inspector.append(note('使用旧口径 v' + n.protocol))
      if (n.checkpoint) inspector.append(note('外部作业 ' + n.checkpoint.job + ' · 请核对实际状态'))
      for (const [title, other] of [['承接', n.after], ['重试自', n.retryOf]]) {
        if (model.nodes.has(other)) inspector.append(row(title + ' ' + other, model.nodes.get(other).title, () => select(other, true)))
      }
    }
    const links = n?.claim ?? (n ? { basis: [], against: [] } : ref)
    for (const link of sources.values()) inspector.append(sourceRow(link))
    for (const file of files.toReversed()) inspector.append(fileRow(file, links))
    if (files.length > 1) inspector.append(group(button('对比两份成果', () => compare(files))))
    const findings = [...model.claims, ...model.entries.filter(e => e.kind === 'decision')].filter(related).sort((a,b) => b.at - a.at)
    for (const e of findings.slice(0, 4)) inspector.append(entryRow(e))
    if (!n && ref.version) inspector.append(row('研究记录 v' + ref.version + ' · ' + label[ref.status], ref.text || ref.protocol, () => revision(ref)))
    if (!n && !files.length && !ref.version && !findings.length && !model.pending.length) {
      const recent = [...model.nodes.values()].filter(t => t.id).sort((a,b) => (b.ended || b.at) - (a.ended || a.at))
      if (recent.length) inspector.append(...recent.slice(0, 3).map(answerRow))
      else inspector.append(note(checkpoint ? '这个阶段还没有研究记录。' : '发出第一个问题后，可以在这里回看团队的工作。'))
    }
    const foot = group()
    if (data.review && !checkpoint) {
      foot.append(button(n?.claim ? '更新判断' : '记录假设', () => edit('claim', n ?? model.root, n?.claim)),
        button('提出决策', () => edit('question', n ?? model.root)))
    }
    if (!checkpoint && model.evidence.length) foot.append(button('全部成果', () => researchView('evidence')))
    if (model.entries.length || ref.version) foot.append(button('历次记录', history))
    if (!checkpoint && data.review && (model.root.count || ref.version || model.entries.length)) {
      const unread = events.some(e => e.at > since())
      const seen = button(unread ? '标为已读' : '已读', async () => {
        const id = project
        try {
          await api(route() + '/review', 'POST', { kind: 'seen', base: data.review.base })
          if (id === project) await loadTeam()
        } catch (err) { problem(err.message) }
      })
      seen.disabled = !unread
      foot.append(seen)
    }
    if (foot.childNodes.length) inspector.append(foot)
  }

  function timeline() {
    const created = Date.parse(live.project.createdAt)
    const labels = new Map(events.map(e => [e.at, e.text]))
    if (since()) labels.set(since(), '上次查看')
    labels.set(created, '开始')
    const points = [...labels.keys()].sort((a,b) => a-b)
    const head = element('div', 'r-time-head')
    const picker = element('select')
    picker.setAttribute('aria-label', '查看研究阶段')
    picker.add(new Option('最新', ''))
    const descriptions = new Map(events.map(e => [e.at, e.detail]))
    for (const at of points.toReversed()) {
      const detail = descriptions.get(at)
      const caption = [stamp(at), labels.get(at), detail && short(flat(detail), 32)].filter(Boolean)
      picker.add(new Option(caption.join(' · '), String(at)))
    }
    picker.value = checkpoint ? String(checkpoint) : ''
    picker.onchange = () => stage(Number(picker.value) || undefined)
    head.append(element('strong', '', '阶段回看'), picker)
    if (checkpoint) head.append(button('回到最新', () => stage()))
    const ticks = element('div', 'r-ticks')
    const marks = new Set([created, checkpoint, since()].filter(Boolean))
    const count = time.clientWidth < 460 ? 3 : 4
    // Keep equivalent steps off the rail. The picker still lists every event.
    const types = new Set()
    const middle = points.slice(1, -1).filter(at => {
      const label = labels.get(at)
      if (types.has(label) || marks.has(at)) return false
      types.add(label)
      return true
    })
    for (const fraction of [.5, .85, .15]) {
      if (middle.length && marks.size < count) marks.add(middle[Math.floor(middle.length * fraction)])
    }
    const same = new Date(created).toDateString() === new Date(points.at(-1)).toDateString()
    const dates = [...marks].map(day)
    for (const at of [...marks].sort((a,b) => a-b).concat(undefined)) {
      const text = !at ? '最新' : same || at === created || at === since() || dates.indexOf(day(at)) !== dates.lastIndexOf(day(at)) ? labels.get(at) : day(at)
      const tick = button(text, () => stage(at))
      tick.setAttribute('aria-pressed', String(checkpoint === at))
      tick.title = at ? stamp(at) + ' · ' + labels.get(at) : '回到最新'
      ticks.append(tick)
    }
    time.replaceChildren(head, ticks)
  }
  async function stage(at) {
    if (!live) return
    const serial = ++stageRead
    const v = at ? live.review?.stages.findLast(r => r.at <= at)?.version ?? 0 : live.revision.version
    try {
      const revision = v === live.revision.version ? live.revision : await api(route() + '/document?version=' + v)
      if (serial !== stageRead) return
      checkpoint = at
      selected = expandedFile = undefined
      data = at ? { ...live, revision, document: revision.text } : live
      collapsed.clear()
      redraw()
      area.scrollTo(0, 0)
      inspector.scrollTop = 0
    } catch (err) { problem(err.message); timeline() }
  }
  function redraw() {
    model = branchModel(data, checkpoint)
    events = phaseEvents(live)
    if (!model.nodes.has(selected)) selected = undefined
    $('tree-count').textContent = checkpoint ? '回看 ' + stamp(checkpoint) + ' · 对话仍为最新' : day(Date.parse(data.project.createdAt)) + '起'
    draw()
    materials()
    timeline()
  }
  function render(next, page, member, active) {
    if (!next) return
    project = next.project.id
    lines = page
    face = member
    activity = active
    const key = [next, lines.size]
    const same = lastKey && lastKey[0] === next && lastKey[1] === lines.size
    live = next
    if (same) return
    lastKey = key
    if (!checkpoint) {
      data = live
      redraw()
    } else {
      data = { ...live, document: data.document, revision: data.revision }
      redraw()
    }
  }

  function modal(title) {
    const box = element('section', 'peek-box r-modal'), header = element('header'), body = element('div', 'r-body')
    const closeButton = button('×')
    closeButton.setAttribute('aria-label', '关闭')
    header.append(element('b', '', title), closeButton)
    box.append(header, body)
    const close = overlay(box)
    closeButton.onclick = close
    return { body, close }
  }
  function revision(ref) {
    const { body, close } = modal('研究记录 v' + ref.version)
    body.append(dot(ref.status), note(ref.at ? stamp(ref.at) : '初始版本'), element('h3', '', '研究约束 · v' + ref.protocolVersion), note(ref.protocol || '未设定'))
    const text = element('div', 'md')
    text.innerHTML = markdown(ref.text)
    body.append(text)
    for (const [title, ids] of [['依据', ref.basis], ['反证', ref.against]]) {
      if (ids.length) body.append(element('h3', '', title), ...refs(ids).map(e => button(e.name + ' · v' + e.version, () => { close(); evidence(e.id) }, 'r-file')))
    }
    body.append(group(!checkpoint && button('管理研究记录', () => { close(); researchView('overview') }),
      button('引用此版本', () => { close(); cite('研究记录 v' + ref.version + ' · ' + stamp(ref.at), ref.text) })))
  }

  function history() {
    if (!current()) return
    const { body, close } = modal('研究记录')
    const rows = [...model.entries, ...(data.review?.stages ?? []).filter(r => !checkpoint || r.at <= checkpoint)].sort((a,b) => b.at - a.at)
    const ref = data.revision
    if (!checkpoint) body.append(group(button('研究约束与笔记', () => { close(); researchView('overview') }), button('团队与资源', () => { close(); researchView('team') }),
      button('全部任务', () => { close(); researchView('runs') })))
    body.append(row('当前视图 · v' + ref.version + ' · ' + label[ref.status], ref.text || '还没有研究记录', () => { close(); revision(ref) }))
    for (const entry of rows) {
      if (entry.kind) body.append(row(({ claim: '研究判断', question: '研究方向', decision: '决定' })[entry.kind] + ' · ' + entry.title,
        stamp(entry.at) + ' · ' + (entry.choice || entry.note || label[entry.status]), () => { close(); inspectEntry(entry) }))
      else body.append(row('研究记录 v' + entry.version, stamp(entry.at), async () => {
        const id = project
        try {
          const ref = await api(route() + '/document?version=' + entry.version)
          if (project === id && body.isConnected) { close(); revision(ref) }
        } catch (e) { problem(e.message) }
      }))
    }
    if (!checkpoint) body.append(Object.assign(element('a', 'r-light', '导出研究记录与成果清单 ↓'), { href: route() + '/export', download: '' }))
  }

  function compare(items) {
    const list = items ?? current()?.evidence ?? []
    if (list.length < 2) return
    const id = current().project.id
    const { body, close } = modal('对比两份成果')
    const a = element('select'), b = element('select')
    for (const [i, picker] of [a, b].entries()) {
      picker.setAttribute('aria-label', i ? '对照成果' : '原始成果')
      for (const e of list) picker.add(new Option(e.name + ' · v' + e.version + ' · ' + e.task, e.id))
      picker.selectedIndex = i
    }
    const table = element('div', 'r-table'), content = element('div')
    body.append(note('选择两份交付，核对方法、来源和版本。'), table, content)
    const cell = (name, x, y) => table.append(element('b', '', name), x, y)
    function update() {
      table.replaceChildren()
      content.replaceChildren()
      cell('成果', a, b)
      const pair = [list[a.selectedIndex], list[b.selectedIndex]]
      if (a.value === b.value) { content.append(note('请选取不同的成果。')); return }
      const inputs = e => e.used.map(id => list.find(x => x.id === id) ?? current().evidence.find(x => x.id === id))
      for (const [title, get] of [
        ['任务', e => e.task + ' · ' + e.author], ['方法', e => e.method], ['口径', e => 'v' + e.protocol],
        ['输入', e => inputs(e).map(x => x ? x.name + ' v' + x.version : '引用不可用').join('、') || '未登记'],
        ['来源', e => e.machine + ' · ' + stamp(e.at)], ['快照', e => e.available ? '可查看' : e.sha256 ? '访问受限' : '仅原机'],
      ]) cell(title, ...pair.map(e => element('span', '', get(e))))
      const samples = pair.map(() => element('pre', 'r-sample', '读取中…'))
      cell('原文', ...samples)
      pair.forEach(async (e, i) => {
        const sample = samples[i]
        if (!e.available || e.size > 2097152) {
          sample.textContent = e.available ? '文件较大，请查看原件' : '当前无法读取'
          return
        }
        try {
          const res = await fetch('/api/projects/' + id + '/results?id=' + encodeURIComponent(e.id))
          if (!res.ok) throw new Error()
          const raw = new TextDecoder('utf-8', { fatal: true }).decode(await res.arrayBuffer())
          if (raw.includes('\0')) throw new Error()
          sample.textContent = short(raw, 1200) || '空文件'
        } catch { sample.textContent = '无法预览文本，请核对原件' }
      })
      cell('核对', ...pair.map(e => button('查看原件 ↗', () => { close(); evidence(e.id) }, 'link')))
      const common = pair[0].used.filter(id => pair[1].used.includes(id))
      if (pair[0].protocol !== pair[1].protocol) content.append(note('两份成果使用不同的研究口径，请先核对判据。'))
      if (pair[0].sha256 && pair[0].sha256 === pair[1].sha256) content.append(note('两份快照内容相同。'))
      else content.append(note(common.length ? '两份成果引用了相同输入，复算不能单独证明独立实验复现。' : '仅凭交付记录无法确认数据是否独立。'))
      if (!checkpoint) content.append(group(button('追问差异', () => {
        close()
        chat(pair.map(e => `[成果 ${e.id} · ${e.name} v${e.version}]`).join(' ') + ' 请比较两份成果的方法、样本与结论，指出仍需核对的差异。')
      })))
    }
    a.onchange = b.onchange = update
    update()
  }
  function saveButton(body, close, text, read, context) {
    const base = (context?.data ?? data).review.base, id = context?.project ?? project
    const error = element('p', 'r-error')
    const save = button(text, async () => {
      if (id !== current()?.project.id || !context && checkpoint) return
      save.disabled = true
      try {
        await api('/api/projects/' + id + '/review', 'POST', { ...read(), base })
        close()
        if (id === current()?.project.id) {
          await loadTeam()
          if (!context && id === project && model) select(undefined)
        }
      } catch (err) { error.textContent = err.message }
      finally { save.disabled = false }
    }, 'r-primary')
    error.setAttribute('role', 'alert')
    body.append(error, save)
  }
  function edit(kind, n, prior) {
    const claim = kind === 'claim'
    const { body, close } = modal(claim ? '记录研究判断' : '提出待决问题')
    const field = (name, placeholder, value = '', lines = 1, limit = 160) => {
      const label = element('label', 'r-field', name)
      const input = Object.assign(element(lines > 1 ? 'textarea' : 'input'), { placeholder, value, maxLength: limit })
      if (lines > 1) input.rows = lines
      label.append(input)
      body.append(label)
      return input
    }
    body.append(note((n.id ? n.id + ' · ' + n.title : n.title) + ' · 研究口径 v' + data.revision.protocolVersion))
    const title = field(claim ? '假设' : '需要决定什么？', claim ? '一句话说明要检验的判断' : '哪个方向需要选择？', prior?.title)
    const state = element('select')
    if (claim) {
      state.setAttribute('aria-label', '研究判断')
      for (const k of ['open','supported','disputed','inconclusive']) state.add(new Option(label[k], k))
      if (prior && prior.protocol === data.revision.protocolVersion) state.value = prior.status
      body.append(state)
    }
    const notes = field(claim ? '观察与限制' : '背景和影响', '还有什么不确定？', prior?.note, 3, 4000)
    const options = claim ? [] : ['方案一','方案二'].map(t => field(t, '方法、预计用时和资源需求', '', 2, 1000))
    const tags = []
    if (model.evidence.length) {
      body.append(element('h3', '', '关联证据'))
      for (const e of model.evidence) {
        const pick = element('select')
        for (const [key, text] of [['', '未选择'], ['basis', '依据'], ['against', '反证']]) pick.add(new Option(text, key))
        pick.value = prior?.basis.includes(e.id) ? 'basis' : prior?.against.includes(e.id) ? 'against' : ''
        const line = element('label', 'r-attach', e.name + ' · v' + e.version + ' · ' + e.task + ' · 口径 v' + e.protocol)
        line.append(pick)
        tags.push({ pick, id: e.id })
        body.append(line)
      }
    } else if (claim) body.append(note('获得支持或存在分歧的判断，需要先关联项目证据。'))
    const files = key => tags.filter(t => t.pick.value === key).map(t => t.id)
    saveButton(body, close, claim ? '保存判断' : '保存待决问题', () => ({
      kind, parent: prior?.id, task: n.id, title: title.value, note: notes.value, status: state.value,
      basis: files('basis'), against: files('against'), options: options.map(o => o.value),
    }))
    title.focus()
  }

  function inspectEntry(e, context) {
    const currentModel = context?.model ?? model
    const currentData = context?.data ?? data
    const historical = !context && checkpoint
    const resolved = currentModel.entries.find(r => r.parent === e.id)
    const pending = e.kind === 'question' && !resolved
    const { body, close } = modal(e.kind === 'claim' ? '研究判断' : pending ? '待你决定' : '研究记录')
    body.append(note(stamp(e.at) + ' · 研究记录 v' + e.version + ' · 口径 v' + e.protocol),
      element('h2', '', e.title))
    if (e.kind === 'claim') body.append(dot(e.status))
    if (e.protocol !== currentData.revision.protocolVersion) body.append(note('研究约束已变化，请按当前口径复核。'))
    if (e.choice) body.append(element('b', '', e.choice))
    if (e.note) body.append(note(e.note))
    const files = currentModel.evidence.filter(file => e.basis.includes(file.id) || e.against.includes(file.id))
    for (const file of files) body.append(button((e.basis.includes(file.id) ? '依据' : '反证') + ' · ' + file.name + ' v' + file.version, () => { close(); evidence(file.id) }, 'r-file'))
    if (files.length > 1) body.append(button('比较两份成果', () => { close(); compare(files) }, 'r-light'))
    if (resolved) body.append(button('查看后续记录 →', () => { close(); inspectEntry(resolved, context) }, 'r-light'))
    const prior = currentModel.entries.find(r => r.id === e.parent)
    if (prior) body.append(button('查看原记录与依据', () => { close(); inspectEntry(prior, context) }, 'r-light'))
    if (e.task) body.append(button('定位 ' + e.task, () => { close(); $('form-tree').click(); locate(e.task) }, 'r-light'))
    body.append(button('引用到对话', () => {
      close()
      cite(e.title + ' · 记录 v' + e.version + ' · ' + stamp(e.at), e.choice || e.note)
    }, 'r-light'))
    if (!historical && e.kind === 'claim' && !resolved) body.append(group(
      button('更新判断', () => { close(); edit('claim', model.nodes.get(e.task), e) }),
      button('提出决策', () => { close(); edit('question', model.nodes.get(e.task)) })))
    if (e.kind === 'question') {
      const options = element('div', 'r-options')
      let choice = ''
      for (const option of e.options) {
        const pick = button(option, () => {
          choice = option
          for (const item of options.children) item.setAttribute('aria-pressed', String(item === pick))
        })
        pick.disabled = !!resolved || !!historical
        pick.setAttribute('aria-pressed', String(resolved?.choice === option))
        options.append(pick)
      }
      body.append(options)
      if (pending && !historical) {
        const reason = Object.assign(element('textarea'), { rows: 3, maxLength: 4000, placeholder: '决策理由与边界' })
        reason.setAttribute('aria-label', '决策理由与边界')
        body.append(reason, note('记录决定只保存选择和理由。需要执行时，请另行发给负责人。'))
        saveButton(body, close, '记录决定', () => ({ kind: 'decision', parent: e.id, choice, note: reason.value }), context)
        body.append(button('稍后决定', close, 'r-light'))
      }
    }
    if (e.kind === 'decision' && !historical) body.append(button('起草给负责人的消息', () => {
      close()
      chat(`[决策 ${e.id} · 研究记录 v${e.version}] ${e.title}\n选择了${e.choice}\n理由与边界：${e.note}`)
    }, 'r-primary'))
  }
  function locate(id) {
    if (!model?.nodes.has(id)) {
      problem('该节点在所选阶段还没有出现，请先回到最新。')
      return
    }
    select(id, true)
  }
  // A pending choice in the live conversation belongs to the current project, even during a rewind.
  function question(entry) {
    const now = current()
    if (!now?.review?.entries.includes(entry)) return
    const context = { data: now, model: branchModel(now), project: now.project.id }
    inspectEntry(entry, context)
  }
  return { render, reset, compare, locate, source, sourceRow, question }
}
