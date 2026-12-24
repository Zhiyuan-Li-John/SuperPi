import { tablePreview } from './artifacts.js'
import { researchFlow, researchRounds } from './research-flow.js'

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
const label = { unanswered: '暂无答复', reporting: '汇总中', assigned: '已分派', supported: '有证据支持', disputed: '受到质疑', inconclusive: '证据不足', open: '待验证', answered: '已答复', combined: '未单独答复', failed: '未完成', stopped: '已停止', working: '进行中', waiting: '待你决定', decision: '已决定' }
// A challenged claim may now have only opposing citations. Never infer a verdict from their number.
export function findingLabel(ref) {
  if (ref.status === 'disputed' && ref.against?.length) return ref.basis?.length ? '有正反证据' : '有反证'
  return label[ref.status]
}

export function jobNotice(task) {
  const { job, until, reconnectUntil } = task.checkpoint
  const timing = task.state === 'working' && reconnectUntil
    ? `等待 ${task.machine} 重连，最晚等到 ${new Date(reconnectUntil).toLocaleString()}`
    : `计划检查时间 ${new Date(until).toLocaleString()}`
  return `外部作业 ${job} · ${timing} · 实际状态请以作业回执为准`
}
const stamp = at => new Date(at).toLocaleString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const day = at => new Date(at).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
const dot = (tone, text = label[tone]) => element('span', 'r-dot ' + tone, text)
const headline = text => {
  if (Array.from(text).length <= 56) return text
  // Keep the actual question when a statement of context comes first.
  const first = text.match(/^[^？?]{4,85}[？?]/u)
  return first?.[0] ?? short(text, 64)
}
const short = (s, n) => Array.from(s).length > n ? Array.from(s).slice(0, n).join('') + '…' : s

export function interruption(reason) {
  const steps = /took (\d+) steps/.exec(reason)?.[1]
  return steps ? '已达到本轮 ' + steps + ' 步上限，未能完成答复。' : '本轮处理被中断，未能完成答复。'
}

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
  const stages = data.review?.stages ?? []
  const entries = (data.review?.entries ?? []).filter(e => e.at <= until)
  const evidence = data.evidence.filter(e => e.at <= until)
  const superseded = new Set(entries.map(e => e.parent))
  const pending = entries.filter(e => e.kind === 'question' && !superseded.has(e.id))
  const claims = entries.filter(e => e.kind === 'claim' && !superseded.has(e.id))
  const current = new Map(claims.filter(e => e.protocol === data.revision.protocolVersion).map(e => [e.task, e]))
  const questions = new Set(pending.map(e => e.task))
  const pendingReports = new Set(until === Infinity ? data.reporting : [])
  const assigned = new Set(), lastDelivery = new Map()
  const asks = []
  for (const n of Object.values(data.nodes)) {
    if (n.at > until || n.from !== 'lead') continue
    const id = n.origin ?? n.under
    if (n.state === 'working' || n.ended > until) assigned.add(id)
    else if (n.ended) lastDelivery.set(id, Math.max(lastDelivery.get(id) ?? 0, n.ended))
  }
  for (const [id, n] of Object.entries(data.nodes)) {
    if (n.at > until) continue
    const done = until === Infinity || n.ended <= until
    const reports = n.reports?.filter(r => r.at <= until)
    const report = reports?.at(-1)
    let state = !done ? 'working' : n.replyKind === 'combined' ? 'combined' : n.state
    if (report) state = report.reason ? 'failed' : 'answered'
    if (state === 'answered' && !report && !n.answer) state = 'unanswered'
    if (n.from === 'person' && state !== 'stopped') {
      if (assigned.has(id)) state = 'assigned'
      else if (pendingReports.has(id)) state = 'reporting'
      // An acknowledgement before the team delivered cannot summarize its later work.
      else if (state === 'answered' && lastDelivery.get(id) > (report?.at ?? n.ended)) state = 'unanswered'
    }
    const ended = report?.at ?? (done ? n.ended : undefined)
    const answerVersion = n.from === 'person' && state === 'answered' && ended
      ? stages.findLast(r => r.at <= ended)?.version ?? 0 : undefined
    const claim = current.get(id)
    nodes.set(id, { ...n, id, state, claim, kids: [], depth: 1, tone: questions.has(id) ? 'waiting' : claim?.status ?? state,
      reports, answer: report?.line ?? (done ? n.answer : undefined), ended, answerVersion,
      reason: report ? report.reason : done ? n.reason : undefined, checkpoint: until === Infinity ? n.checkpoint : undefined })
  }
  for (const n of nodes.values()) {
    if (!n.id) continue
    if (n.from === 'person') asks.push(n)
    const parent = nodes.get(n.under) ?? root
    n.parent = parent
    parent.kids.push(n)
  }
  const visit = n => {
    n.active = ['working', 'assigned', 'reporting'].includes(n.state) || ['waiting', 'disputed'].includes(n.tone)
    n.count = 0
    for (const child of n.kids) {
      child.depth = n.depth + 1
      visit(child)
      n.count += 1 + child.count
      n.active ||= child.active
    }
  }
  visit(root)
  for (const n of nodes.values()) {
    if (n.from !== 'lead' || !['failed', 'stopped'].includes(n.state)) continue
    const owner = nodes.get(n.origin ?? n.under)
    if (owner?.from === 'person') (owner.interruptedTasks ??= []).push(n.id)
  }
  asks.sort((a, b) => b.at - a.at || b.ask - a.ask)
  return { root, nodes, evidence, entries, pending, claims, asks, latestQuestion: asks[0]?.id }
}

// Preserve simultaneous events in the log even though they share a historical snapshot.
export function phaseEvents(data) {
  const events = []
  const delegated = new Map()
  for (const n of Object.values(data.nodes)) {
    if (n.from !== 'lead') continue
    const id = n.origin ?? n.under
    if (!delegated.has(id)) delegated.set(id, [])
    delegated.get(id).push(n)
  }
  for (const [task, node] of Object.entries(data.nodes)) {
    const question = node.from === 'person'
    events.push({ at: node.at, task, question, text: question ? '提出问题' : '分配任务', detail: node.title })
    if (node.ended) {
      const state = node.replyKind === 'combined' ? 'combined' : node.state === 'answered' && !node.answer ? 'unanswered' : node.state
      const assigned = question && delegated.get(task)?.some(n => n.at <= node.ended && (!n.ended || n.ended > node.ended))
      events.push({ at: node.ended, task, question, text: assigned ? label.assigned : label[state], detail: node.title })
    }
    for (const r of node.reports ?? []) events.push({ at: r.at, task, question, text: r.reason ? '汇总未完成' : '负责人答复', detail: node.title })
  }
  for (const file of data.evidence) events.push({ at: file.at, task: file.task, text: file.author === 'person' ? '补充材料' : '交付成果', detail: file.name + ' · v' + file.version, file })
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
    if (tasks.has(n.id) || node.from === 'person' && n.origin && n.origin !== node.id) return
    tasks.add(n.id)
    for (const id of n.inputs ?? []) ids.add(id)
    n.kids.forEach(collect)
  }
  collect(node)
  if (node.from === 'person') for (const task of model.nodes.values()) if (task.origin === node.id) collect(task)
  for (const entry of model.entries) {
    if (tasks.has(entry.task)) for (const id of [...(entry.basis ?? []), ...(entry.against ?? [])]) ids.add(id)
  }
  return model.evidence.filter(e => tasks.has(e.task) || ids.has(e.id))
}

// At project level, prefer an explicit assessment over activity. A branch has
// its own evidence scope and never inherits the project's overall assessment.
export function readingModel(model, revision, selected, checkpoint) {
  const node = selected ? model.nodes.get(selected) : undefined
  const tasks = [...model.nodes.values()].filter(n => n.id)
  const claims = model.claims.filter(c => (!node || c.task === node.id) && c.protocol === revision.protocolVersion).toReversed()
  const scoped = claims.find(c => c.task === (node?.id || ''))
  const record = !node && revision.text?.trim() && (revision.by === 'lead' || revision.status !== 'open')
  // A newly raised hypothesis is not a replacement for the study record.
  const claim = record ? undefined : scoped ?? claims[0]
  const questions = model.asks
  const newest = questions[0]
  // A project record is available separately. It cannot stand in for an answer to a question.
  const assessment = claim || (record ? revision : undefined)
  // A revision can be published while its answer is still being written.
  const atRecord = !node && revision.version > 0 && checkpoint === revision.at
  const focus = atRecord ? revision : (node ?? newest)?.from === 'person' ? undefined : assessment
  const latest = tasks.toSorted((a,b) => (b.ended ?? b.at) - (a.ended ?? a.at))
  const task = node ?? (focus ? undefined : newest ?? latest[0])
  const kind = atRecord ? 'record' : task ? 'task' : claim ? 'claim' : record ? 'record' : revision.text?.trim() ? 'notes' : 'empty'
  const pending = model.pending.filter(e => !node || e.task === node.id).toReversed()
  const issues = claims.filter(c => c !== focus && c.status !== 'supported')
  const subject = kind === 'claim' ? tasks.find(n => n.id === claim.task) : task
  return { kind, focus, subject, task, questions, pending, issues, claims, active: latest.filter(n => n.state === 'working' && (!node || n === node)) }
}

export function stageOptions(events, created, seen, selected) {
  const points = new Map()
  const add = (at, title) => {
    if (!at || at < created) return
    if (!points.has(at)) points.set(at, [])
    points.get(at).push(title)
  }
  add(created, '项目开始')
  add(seen, '上次标为已读')
  for (const e of events) {
    const name = e.version ? '研究记录 v' + e.version : e.entry?.kind === 'claim' ? findingLabel(e.entry) : e.text
    add(e.at, [name, e.entry?.choice || e.file?.method || e.detail].filter(Boolean).join(' · '))
  }
  if (selected && !points.has(selected)) add(selected, '当前回看位置')
  return [...points].sort(([a], [b]) => b - a)
}

// Only a complete project evidence key can point to a snapshot. Never guess by
// filename, prefix or version. Prose, hashes and external URLs stay intact.
export function evidenceParts(text, index, until = Infinity) {
  const parts = []
  let start = 0
  for (const match of text.matchAll(/(?<![0-9a-zA-Z_=/.-])[a-f0-9]{32}(?![0-9a-zA-Z_/-]|\.[a-zA-Z0-9])/g)) {
    const file = index.get(match[0])
    if (!file || file.at > until) continue
    const before = text.slice(start, match.index)
    const bracket = /[（(]$/.test(before) && /^[）)]/.test(text.slice(match.index + 32))
    parts.push(bracket ? before.slice(0, -1) : before, file)
    start = match.index + 32 + Number(bracket)
  }
  if (start) parts.push(text.slice(start))
  return parts
}

// Use only section labels the author wrote. Keep each section intact (nested
// lists, tables and negative evidence included) and retain unlabelled prose.
export function sectionKind(title) {
  const key = title.trim().replace(/^(?:#+\s*|[一二三四五六七八九十\d]+[.、）)]\s*)/, '').replace(/[：:]$/, '').trim()
  if (/^(?:当前|本轮|主要|核心|阶段性|研究|最新|最终)?(?:结论|发现|判断|摘要|建议)|^(?:findings|conclusions?|summary)\b/i.test(key)) return 'finding'
  if (/(?:相比|相对|相较|与上轮|较上轮|变化|变与未变|哪些变了|更新点|改变了什么|changes?\b)/i.test(key)) return 'change'
  if (/(?:局限|限制|边界|分歧|反证|待验证|不确定|未解决|未知|未验证|待确认|limitations?\b|uncertaint(?:y|ies)\b)/i.test(key)) return 'limit'
}

function organizeReading(body) {
  const parts = []
  let section
  for (const block of [...body.children]) {
    const heading = /^H[1-6]$/.test(block.tagName)
    const lead = block.matches('p') && block.firstChild?.nodeName === 'STRONG' ? block.firstChild.textContent : ''
    const kind = sectionKind(heading ? block.textContent : lead.split(/[：:]/, 1)[0])
    // A standalone bold subheading can also introduce a multi-block analysis.
    if (heading || kind || (lead && block.childNodes.length === 1)) {
      section = { kind, blocks: [] }
      parts.push(section)
    }
    if (!section) {
      section = { kind: 'intro', blocks: [] }
      parts.push(section)
    }
    section.blocks.push(block)
  }
  const finding = parts.some(p => p.kind === 'finding')
  if (!finding && parts[0]?.kind !== 'intro') {
    const sections = [...body.querySelectorAll(':scope > h2,:scope > h3')]
    if (sections.length > 3) {
      const jump = element('select', 'r-jump')
      jump.setAttribute('aria-label', '跳到段落')
      jump.add(new Option('跳到段落', ''))
      sections.forEach((el, i) => jump.add(new Option(el.textContent, String(i))))
      jump.onchange = () => sections[jump.value]?.scrollIntoView({ block: 'start' })
      body.prepend(jump)
    }
    return
  }
  if (!finding && !parts.some(p => p.kind === 'change' || p.kind === 'limit')) return
  const rest = element('details', 'r-more')
  rest.append(element('summary', '', '展开分析过程与其他段落'))
  for (const part of parts) {
    if (!part.kind) rest.append(...part.blocks)
  }
  for (const kind of ['intro', 'finding', 'change', 'limit']) {
    for (const part of parts) if (part.kind === kind) body.append(...part.blocks)
  }
  if (rest.childElementCount > 1) body.append(rest)
}

export async function previewSnapshot(preview, url, file, quote, markdown) {
  preview.replaceChildren(note('正在读取快照…'))
  try {
    const res = await fetch(url, { cache: 'no-store' })
    if (!res.ok) throw new Error('快照暂不可读，请核对访问权限和文件版本。')
    const bytes = await res.arrayBuffer()
    if (!preview.isConnected) return
    if (/\.(png|jpg|jpeg|gif|webp)$/i.test(file.name)) {
      const image = element('img')
      const src = URL.createObjectURL(new Blob([bytes], { type: 'image/' + file.name.split('.').pop().toLowerCase().replace(/^jpg$/, 'jpeg') }))
      image.onload = image.onerror = () => URL.revokeObjectURL(src)
      image.alt = file.name
      image.src = src
      preview.replaceChildren(image)
    } else {
      let text
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) } catch { /* binary */ }
      if (text == null || text.includes('\0')) {
        preview.replaceChildren(note('无法显示为文本，可下载原文件查看。'))
        return true
      }
      const area = Object.assign(element('textarea'), { value: text, readOnly: true, rows: 11 })
      area.setAttribute('aria-label', '选择原文片段')
      const hint = element('span', 'r-quote-hint', '选择原文后可引用到对话')
      const line = pos => area.value.slice(0, pos).split('\n').length
      const range = (start, end) => '第 ' + line(start) + '–' + line(end - 1) + ' 行'
      area.onselect = () => {
        const start = area.selectionStart, end = area.selectionEnd
        hint.textContent = start === end ? '选择原文后可引用到对话' :
          end - start > 2000 ? '选段超过 2000 个字符' : range(start, end) + ' · ' + (end - start) + ' 个字符'
      }
      const cite = button('引用选中段落', () => {
        const start = area.selectionStart, end = area.selectionEnd
        if (start === end || end - start > 2000) {
          hint.textContent = '请选择 1–2000 个字符'
          area.focus()
          return
        }
        quote(range(start, end), area.value.slice(start, end))
      }, 'link')
      const raw = element('div')
      raw.append(area, group(cite, hint))
      const table = /\.(csv|tsv)$/i.test(file.name)
      const document = markdown && /\.(md|markdown)$/i.test(file.name) && bytes.byteLength <= 256 * 1024
      if (table || document) {
        const formatted = table ? tablePreview(text, /\.tsv$/i.test(file.name) ? '\t' : ',') : element('div', 'md r-paper')
        if (document) formatted.innerHTML = markdown(text)
        raw.hidden = true
        const toggle = button('查看原文并选段', () => {
          raw.hidden = !raw.hidden
          formatted.hidden = !raw.hidden
          toggle.textContent = raw.hidden ? '查看原文并选段' : table ? '返回表格' : '返回文档'
          if (!raw.hidden) area.focus()
        }, 'link')
        preview.replaceChildren(group(toggle), formatted, raw)
      } else preview.replaceChildren(raw)
    }
  } catch (err) {
    preview.replaceChildren(note(err instanceof TypeError ? '暂时无法预览，请核对网络或下载原始文件。' : err.message))
    return false
  }
  return true
}

// Newer deliveries never hide earlier snapshots. Put the versions explicitly
// cited by this assessment first, then the latest remaining deliveries.
export function orderedFiles(files, links, mentioned = new Set()) {
  const cited = new Set([...links.against, ...links.basis])
  const score = file => cited.has(file.id) ? 2 : mentioned.has(file.id) ? 1 : 0
  return files.toSorted((a, b) => score(b) - score(a) || b.at - a.at)
}

// Follow explicit references across questions without mixing in every output
// from the earlier branch. The model already excludes later snapshots.
export function readingFiles(model, branch, links, mentioned) {
  const ids = new Set([...branch.map(f => f.id), ...mentioned])
  return orderedFiles(model.evidence.filter(f => ids.has(f.id)), links, mentioned)
}

// A lead can send a correction or close out other work after writing a
// conclusion. Keep every later update visible. Never look outside this
// question, its current record version, or the time being reviewed.
export async function answerForReading(task, lookup, stages, until = Infinity) {
  const last = await lookup(task.answer)
  if (!last?.text || last.at > until) throw new Error('答复不可用')
  const latest = { line: last, updates: [] }
  if (task.from !== 'person' || !task.reports?.length) return latest
  const since = stages?.find(r => r.version === task.answerVersion)?.at ?? task.at
  const hasFinding = line => line.text.replace(/```[\s\S]*?(?:```|$)/g, '').split('\n').some(s => {
    const match = /^(?:#{1,6}\s+|\*\*)(.+)/.exec(s)
    return match && sectionKind(match[1]) === 'finding'
  })
  if (hasFinding(last)) return latest
  const updates = [last]
  for (const report of task.reports.toReversed()) {
    if (report.line === last.id || report.at > last.at) continue
    if (report.at < since || report.reason) break
    let line
    try { line = await lookup(report.line) } catch { return latest }
    if (!line?.text || line.node !== task.id || line.at < since || line.at > last.at) return latest
    if (hasFinding(line)) return { line, updates }
    updates.unshift(line)
  }
  return latest
}

export function researchWorkspace({ cite, askLead, revealReply, sourceLinks, api, overlay, flat, markdown, researchView, showNode, lineOf, problem, loadTeam, current, chat }) {
  const area = $('tree-scroll'), canvas = $('tree-canvas'), inspector = $('tree-inspector'), tip = $('tree-tip')
  const tree = $('tree'), fold = $('tree-fold'), expand = $('tree-expand'), time = $('tree-time')
  let live, data, model, selected, checkpoint, lines, face, activity, project, lastKey, stageRead = 0
  const recordLinks = new Map()
  let processOpen = false, proofOpen = false, expandedFile, events = [], revealQuestion
  function closeDetails() {
    processOpen = proofOpen = false
    expandedFile = undefined
  }
  const setWide = wide => {
    tree.classList.toggle('r-wide', wide)
    expand.setAttribute('aria-pressed', String(wide))
    expand.title = wide ? '恢复画布' : '展开画布'
    expand.setAttribute('aria-label', expand.title)
  }
  const reset = () => {
    live = data = model = project = selected = checkpoint = lastKey = undefined
    stageRead++
    indexed = byId = undefined
    recordLinks.clear()
    opened?.close()
    opened = undefined
    closeDetails()
    events = []
    study = graph = layoutKey = picked = undefined
    showReply = overview = false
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
    return (n.state === 'failed' && interruption(n.reason)) || n.claim?.note || (n.state === 'answered' && flat(lines.get(n.answer)?.text ?? '')) || (n.checkpoint ? jobNotice(n) : doing?.working && running(n) ? '正在处理这项任务' : '')
  }
  const since = () => live.review?.seen ?? 0
  const route = () => '/api/projects/' + project
  const refs = ids => model.evidence.filter(e => ids.includes(e.id))
  const taskTitle = n => n.claim?.title || flat(n.title).replace(/^回答用户[：:]\s*/, '') || n.title
  let study, graph, overview = false, picked, showReply, layoutKey
  const previous = $('tree-prev'), nextRound = $('tree-next'), count = $('tree-count')
  const targetFor = id => study.owner.get(id) ?? study.rounds.at(-1)
  const openRound = r => select(r.question.id || r.tasks[0]?.id, true)
  const versionAt = n => n.answerVersion ? '答复时 v' + n.answerVersion : ''
  const textFor = p => {
    const n = p.task, round = p.round
    const title = taskTitle(n)
    const number = round.number ? '第 ' + round.number + ' 问' : '项目任务'
    const state = n.checkpoint ? (n.state === 'working' && n.checkpoint.reconnectUntil ? '等待重连' : '待核对') :
      n.claim && n.tone === n.claim.status ? findingLabel(n.claim) : label[n.tone] || ''
    if (!n.id) return [model.asks.length ? '项目任务' : '研究问题', round.tasks.length ? round.tasks.length + ' 项' : '等待提问']
    if (p.kind === 'stage') return [title, number + ' · ' + (state === '已答复' && n.answerVersion ? 'v' + n.answerVersion : state)]
    if (p.kind === 'question') return [title, number + (n.state === 'answered' ? '' : ' · ' + state)]
    if (p.kind === 'reply') {
      const partial = n.interruptedTasks?.length
      const name = n.from !== 'person' ? face(n.to).name + '答复' :
        partial ? '部分答复' : round.tasks.length && n.to === 'lead' ? '汇总答复' : face(n.to).name + '答复'
      return [name, [n.claim || n.tone === 'waiting' ? state : '', versionAt(n)].filter(Boolean).join(' · ') || stamp(n.ended).split(' ').at(-1)]
    }
    const inputs = study.inputs.get(n.id)
    const upstream = new Set([...(inputs ?? [])].map(id => study.owner.get(id)?.number).filter(i => i && i !== round.number))
    const step = n.retryOf ? '重试' : upstream.size === 1 ? '引用第 ' + [...upstream][0] + ' 问' :
      inputs?.size > 1 ? '合并输入' : n.after ? '接续' : n.from !== 'lead' ? '协作' : ''
    const files = study.outputs.get(n.id)
    const delivered = files ? files[0].name + (files.length > 1 ? ' 等 ' + files.length + ' 份' : '') : '已回报'
    return [face(n.to).name, [step, n.state === 'answered' && n.tone === 'answered' ? delivered : state].filter(Boolean).join(' · ')]
  }
  function highlight(point) {
    const path = new Set()
    function mark(p) {
      if (!p || path.has(p.key)) return
      path.add(p.key)
      p.parents.forEach(mark)
    }
    // Selecting a whole round keeps all its branches readable.
    if (point?.kind === 'task' || point?.kind === 'reply') mark(point)
    canvas.classList.toggle('r-focus', path.size > 0)
    for (const item of canvas.querySelectorAll('[data-path]')) item.classList.toggle('r-lit', path.has(item.dataset.path))
  }
  const hideTip = () => {
    tip.hidden = true
    highlight(picked)
  }
  const hover = (p, target) => {
    const n = p.task
    highlight(p)
    const reply = p.kind === 'reply'
    tip.replaceChildren(element('b', '', reply ? textFor(p)[0] : taskTitle(n)))
    if (n.id) tip.append(note([face(n.to).name, label[n.state], stamp(reply ? n.ended : n.at)].join(' · ')))
    if (reply) {
      const contributors = p.parents.filter(x => x.task !== n).map(x => face(x.task.to).name)
      if (contributors.length) tip.append(note('收到回报 · ' + [...new Set(contributors)].join('、')))
    }
    if (n.claim && !reply) tip.append(note(flat(n.title)))
    if (summary(n)) tip.append(note(short(flat(summary(n)), 190)))
    linkEvidence(tip, checkpoint ?? Infinity, false)
    const rect = target.getBoundingClientRect()
    tip.hidden = false
    tip.style.left = Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, rect.left + rect.width / 2 - tip.offsetWidth / 2)) + 'px'
    tip.style.top = Math.max(8, rect.top > tip.offsetHeight + 14 ? rect.top - tip.offsetHeight - 8 : Math.min(innerHeight - tip.offsetHeight - 8, rect.bottom + 9)) + 'px'
  }
  const select = (id, locate = false, reply = false) => {
    selected = id || undefined
    showReply = reply
    overview = false
    closeDetails()
    setWide(false)
    revealQuestion = locate
    draw()
    materials()
    inspector.scrollTop = 0
    if (reply && selected && !checkpoint) {
      const n = model.nodes.get(selected)
      if (n?.answer) revealReply(n.answer)
    }
  }
  const goRound = offset => {
    const r = study.rounds[graph.index + offset]
    if (r) openRound(r)
  }
  previous.onclick = () => goRound(-1)
  nextRound.onclick = () => goRound(1)
  function draw() {
    if (!model || !area.offsetWidth || !area.offsetHeight) return
    tip.hidden = true
    const focused = canvas.contains(document.activeElement) && document.activeElement.dataset.point
    // Work from the stable outer box. Changing scrollbars must never change
    // the layout choice at fractional browser zoom.
    const width = area.offsetWidth, narrow = width < 480
    const focus = targetFor(selected)
    graph = researchFlow(study, focus.question.id, overview, 0)
    const columns = Math.min(4, Math.max(3, graph.end + 1))
    const slot = narrow ? Math.max(64, Math.min(105, Math.floor((width - 14) / columns))) : 132
    // Show context only if it leaves enough room for this round's return path.
    const room = Math.floor((width - 18) / slot) - graph.end - 1
    if (!overview && !narrow && room > 0) graph = researchFlow(study, focus.question.id, false, Math.min(2, room))
    const { points, edges, end, index } = graph
    const multiple = study.rounds.length > 1
    previous.hidden = nextRound.hidden = !multiple
    previous.disabled = !index
    nextRound.disabled = index === study.rounds.length - 1
    count.textContent = overview ? model.asks.length + ' 问 · 按时间排列' :
      focus.number ? '第 ' + focus.number + ' / ' + model.asks.length + ' 问' : focus.tasks.length ? '项目任务' : '尚未提问'
    count.title = checkpoint ? '回看 ' + stamp(checkpoint) + ' · 对话仍为最新' : '虚线表示提问顺序，实线表示分工和回报'
    fold.hidden = !multiple && !focus.tasks.length
    fold.textContent = overview ? '展开分支' : '看主线'
    fold.setAttribute('aria-pressed', String(overview))
    const mobileList = narrow && overview
    const gap = narrow ? 58 : 68
    const min = Math.min(...points.map(p => p.lane)), max = Math.max(...points.map(p => p.lane))
    const rows = max - min
    // The outer branches carry labels on the outside of the fork.
    const padding = !rows ? 90 : narrow ? 102 : 110
    canvas.classList.toggle('r-vertical', mobileList)
    canvas.classList.toggle('r-narrow', narrow && !mobileList)
    canvas.style.setProperty('--map-label', (slot - 4) + 'px')
    canvas.style.minWidth = mobileList ? '0' : (end + 1) * slot + 8 + 'px'
    canvas.style.minHeight = (mobileList ? points.length * 52 + 6 : rows * gap + padding) + 'px'
    const w = canvas.clientWidth, h = canvas.clientHeight
    const dx = Math.min(212, (w - slot - 8) / Math.max(1, end))
    const dy = Math.min(112, (h - padding) / Math.max(1, rows))
    for (const p of points) {
      p.x = mobileList ? 24 : (w - end * dx) / 2 + p.col * dx
      p.y = mobileList ? 30 + p.col * 52 : h / 2 + (rows ? 0 : 9) + (p.lane - (max + min) / 2) * dy
    }
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    svg.setAttribute('width', w)
    svg.setAttribute('height', h)
    svg.setAttribute('aria-hidden', 'true')
    const parts = [svg]
    for (const { from, to, relation } of edges) {
      const wire = document.createElementNS(svg.namespaceURI, 'path')
      const bend = (to.x - from.x) * .48
      wire.setAttribute('d', mobileList ? `M24 ${from.y} V${to.y}` :
        `M${from.x} ${from.y} C${from.x + bend} ${from.y} ${to.x - bend} ${to.y} ${to.x} ${to.y}`)
      wire.setAttribute('class', 'r-wire ' + (relation === 'time' ? 'r-order' : relation === 'return' ? from.task.tone : to.task.tone))
      wire.dataset.relation = relation
      wire.dataset.path = to.key
      svg.append(wire)
      if (relation !== 'time' && running(to.task)) {
        const flow = wire.cloneNode()
        flow.classList.add('r-flow')
        svg.append(flow)
      }
    }
    picked = points.find(p => p.task.id === (overview ? focus.question.id : selected) && (p.kind === 'reply') === !!showReply)
    for (const p of points) {
      const n = p.task, reply = p.kind === 'reply'
      const pt = element('div', 'r-point r-' + p.kind + ' ' + (n.tone ?? 'root'))
      if (rows && p.lane === max && !mobileList) pt.classList.add('r-below')
      pt.dataset.path = p.key
      Object.assign(pt.style, { left: p.x + 'px', top: p.y + 'px' })
      const hit = button('', () => {
        if (p.kind === 'stage') openRound(p.round)
        else if (reply) select(n.id, false, true)
        else select(p === picked && p.round.question === model.asks[0] ? undefined : n.id)
      }, 'r-node')
      hit.dataset.point = p.key
      hit.dataset[reply ? 'result' : 'node'] = n.id
      hit.setAttribute('aria-pressed', String(picked === p))
      const [title, status] = textFor(p)
      hit.setAttribute('aria-label', [title, status, p.kind === 'task' ? taskTitle(n) : '', p.kind === 'stage' ? '展开本问' : ''].filter(Boolean).join(' · '))
      hit.append(element('b', '', title))
      if (status) hit.append(element('small', '', status))
      linkEvidence(hit.firstChild, checkpoint ?? Infinity, false)
      hit.append(element('i', running(n) ? 'r-live' : ''))
      hit.onmouseenter = () => hover(p, hit)
      hit.onfocus = () => hover(p, hit)
      hit.onmouseleave = hit.onblur = hideTip
      hit.onkeydown = e => { if (e.key === 'Escape') hideTip() }
      pt.append(hit)
      parts.push(pt)
    }
    const key = [focus.question.id, overview, narrow, end, rows, w, h].join('/')
    canvas.replaceChildren(...parts)
    if (revealQuestion || key !== layoutKey) {
      const anchor = picked ?? points.find(p => p.round === focus && p.kind === 'reply' && p.task === focus.question)
        ?? points.find(p => p.round === focus)
      if (anchor) {
        const start = anchor.x - area.clientWidth / 2
        area.scrollLeft = Math.max(0, Math.min(w - area.clientWidth, start))
        area.scrollTop = anchor.y - area.clientHeight / 2
      }
      revealQuestion = false
      layoutKey = key
    }
    if (focused) canvas.querySelector('[data-point="' + CSS.escape(focused) + '"]')?.focus({ preventScroll: true })
    highlight(picked)
  }
  area.onscroll = () => { if (!tip.hidden) hideTip() }
  new ResizeObserver(draw).observe(area, { box: 'border-box' })
  expand.onclick = () => setWide(!tree.classList.contains('r-wide'))
  $('tree-brief').onclick = () => select(undefined, true)
  fold.onclick = () => {
    overview = !overview
    if (overview && selected) selected = targetFor(selected).question.id || selected
    showReply = false
    revealQuestion = true
    draw()
    materials()
    inspector.scrollTop = 0
  }

  function entryRow(entry) {
    const old = entry.protocol !== data.revision.protocolVersion
    const status = entry.kind === 'claim' ? old ? '旧口径 · 待复核' : findingLabel(entry) : entry.kind === 'question' ? '研究方向' : '已决定'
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
    head.append(element('b', '', (link.number ? '[' + link.number + '] ' : '') + link.title), element('small', '', (link.origin || '答复引用') + ' · ' + new URL(link.url).hostname))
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
    return revealSource(link.url)
  }

  // A chat row has its own timestamp even while the tree is rewound.
  let indexed, byId, opened
  function linkEvidence(root, at = Infinity, interactive = true) {
    const board = current()
    if (!board?.evidence.length) return
    if (indexed !== board.evidence) {
      indexed = board.evidence
      byId = new Map(indexed.map(e => [e.id, e]))
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    const nodes = []
    while (walker.nextNode()) {
      const node = walker.currentNode
      if (node.length >= 32 && !node.parentElement.closest('pre,button,a,textarea,script,style,.katex')) nodes.push(node)
    }
    for (const node of nodes) {
      const parts = evidenceParts(node.data, byId, at)
      if (!parts.length) continue
      const chips = []
      node.replaceWith(...parts.map(value => {
        if (typeof value === 'string') return value
        if (!interactive) return value.name + ' · v' + value.version
        const chip = fileLink(value, at)
        chip.dataset.evidence = value.id
        chips.push(chip)
        return chip
      }))
      // Avoid repeating an exact inline filename beside its versioned link.
      // Keep paths, links, and authored descriptions intact.
      for (const chip of chips) {
        const wrapper = chip.parentElement
        const target = wrapper.matches('strong,code') && wrapper.textContent === chip.textContent ? wrapper : chip
        let prev = target.previousSibling
        while (prev?.nodeType === Node.TEXT_NODE && !prev.textContent.trim()) prev = prev.previousSibling
        if (prev?.nodeName === 'CODE' && prev.textContent === chip.firstChild.textContent) prev.remove()
      }
    }
  }
  function fileLink(file, at) {
    const item = button('', () => openFile(file.id, at), 'r-snapshot')
    item.append(element('span', '', file.name), element('span', '', ' · v' + file.version))
    if (!file.available) item.append(element('small', '', file.sha256 ? '受限' : '仅原机'))
    item.title = [file.method, file.author, stamp(file.at), file.available ? '打开快照' : file.sha256 ? '访问受限' : '仅原机引用'].filter(Boolean).join(' · ')
    item.setAttribute('aria-haspopup', 'dialog')
    return item
  }
  function validatePreview() {
    if (!opened) return
    const board = current()
    const file = board?.evidence.find(e => e.id === opened.id)
    if (!opened.body.isConnected || board?.project.id !== opened.project || !file || file.available !== opened.available) {
      opened.close()
      opened = undefined
    }
  }
  async function openFile(id, at, trail) {
    validatePreview()
    if (!trail) trail = opened ? [...opened.trail, { id: opened.id, at: opened.at, name: opened.name }] : []
    const board = current()
    const file = board?.evidence.find(e => e.id === id && e.at <= at)
    if (!file) return problem('未找到此版本的材料。')
    const { name, version, method, available } = file
    // Keep only ids and dates on the return path. Recheck access and
    // refetch each document when going back, never restore cached bytes.
    if (opened?.id === id) return
    opened?.close()
    const { body, close } = modal(name + ' · v' + version)
    opened = { body, close, id, at, trail, name: name + ' · v' + version, available, project: board.project.id }
    const previous = trail.at(-1)
    if (previous) body.append(button('← 返回 ' + previous.name, () =>
      openFile(previous.id, previous.at, trail.slice(0, -1)), 'r-back'))
    body.classList.add('r-reader')
    body.append(note([file.author, stamp(file.at), file.machine].filter(Boolean).join(' · ')))
    if (method) {
      const description = element('p', '', method)
      linkEvidence(description, file.at, false)
      body.append(description)
    }
    const inputs = board.evidence.filter(e => file.used?.includes(e.id) && e.at <= file.at)
    if (inputs.length) body.append(group(element('span', '', '使用的材料'), ...inputs.map(e =>
      fileLink(e, file.at))))
    if (!available) {
      body.append(note(file.sha256 ? '访问受限，当前无法查看或下载此快照。' : '仅原机引用，未保存快照。原文件可能已有变化。'))
      return
    }
    const url = '/api/projects/' + board.project.id + '/results?id=' + encodeURIComponent(id)
    const preview = element('div', 'study-preview')
    body.append(preview)
    const quote = (range, text) => {
      validatePreview()
      if (!body.isConnected) return
      close()
      const parent = document.querySelector('dialog[open] .r-modal')
      parent?.querySelector('header button[aria-label="关闭"]')?.click()
      askLead([name + ' v' + version, range, '成果 ' + id].filter(Boolean).join(' · '), text, !!range)
    }
    if (file.size <= 2 * 1024 * 1024) {
      if (!await previewSnapshot(preview, url, file, quote, markdown)) return
      validatePreview()
      if (!body.isConnected) return
      const paper = preview.querySelector('.r-paper')
      if (paper) linkEvidence(paper, file.at)
    } else preview.append(note('文件超过 2 MB，请下载查看。'))
    body.append(group(button('引用这份材料', () => quote('', method)),
      Object.assign(element('a', '', '下载快照'), { href: url, download: name })))
  }

  function fileRow(e, links) {
    const box = element('details', 'r-material')
    const summary = element('summary')
    box.dataset.file = e.id
    const tag = links.against.includes(e.id) ? '反证' : links.basis.includes(e.id) ? '依据' : ''
    summary.append(element('b', '', (tag ? tag + ' · ' : '') + e.name + ' · v' + e.version),
      element('small', '', short(flat(e.method || ''), 92) || e.author))
    const url = route() + '/results?id=' + encodeURIComponent(e.id)
    box.append(summary, note([e.author, e.machine, stamp(e.at), '口径 v' + e.protocol].join(' · ')))
    if (e.method) {
      const description = note(e.method)
      linkEvidence(description, e.at)
      box.append(description)
    }
    linkEvidence(summary, e.at, false)
    const actions = group(button('查看来源与原文', () => showEvidence(e.id)),
      e.available && Object.assign(element('a', '', '下载快照'), { href: url, download: e.name }))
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
        linkEvidence(text, line?.at ?? n.at)
        if (line?.text) actions.firstChild.onclick = () => cite('任务 ' + n.id + ' · ' + stamp(line.at), line.text)
      } catch { text.textContent = '答复读取失败，请重试。' }
    }
    return box
  }

  function processRows(n, rows = events) {
    const log = element('div', 'r-process')
    for (const event of rows) {
      if (event.at > (checkpoint ?? Infinity) || n?.id && event.task !== n.id) continue
      const task = model.nodes.get(event.task)
      const who = task?.id ? face(task.to).name : ''
      const item = button('', () => {
        if (event.entry) inspectEntry(event.entry)
        else if (event.version) stage(event.at)
        else if (event.file) {
          select(event.task, true)
          revealFile(event.file.id)
        } else if (task && !checkpoint) showNode(task.id)
        else select(event.task, true)
      })
      item.append(element('time', '', stamp(event.at)), element('span', '', [who, event.text, event.detail && short(flat(event.detail), 64)].filter(Boolean).join(' · ')))
      log.append(item)
    }
    return log
  }

  function readingText(text, sources, context) {
    const body = element('div', 'md r-reading')
    body.innerHTML = markdown(text)
    organizeReading(body)
    linkEvidence(body, context.at)
    // Only links authored in this text get inline numbers. A file associated
    // with a whole revision cannot establish a citation for one of its sentences.
    const numbers = new Map()
    const anchors = [...body.querySelectorAll('a[href]')]
    const excerpts = anchors.map(a => a.closest('p,li')?.textContent)
    for (const [index, a] of anchors.entries()) {
      if (!/^https?:$/.test(a.protocol)) continue
      const url = a.href
      if (!numbers.has(url)) numbers.set(url, numbers.size + 1)
      const number = numbers.get(url)
      const link = { ...context, url, title: a.textContent || new URL(url).hostname, excerpt: excerpts[index], number }
      sources.set(url, link)
      const ref = button(String(number), () => revealSource(url), 'r-citation')
      ref.setAttribute('aria-label', '查看引用 ' + number + ' · ' + link.title)
      a.after(ref)
    }
    return body
  }

  function revealSource(url) {
    const box = [...inspector.querySelectorAll('.r-source')].find(item => item.dataset.url === url)
    if (!box) return false
    reveal(box)
    return true
  }
  function reveal(box) {
    const panel = box.closest('.r-section')
    if (panel?.hidden) inspector.querySelector('[aria-controls="' + panel.id + '"]').click()
    box.open = true
    box.querySelector('summary')?.focus({ preventScroll: true })
    box.scrollIntoView({ block: 'nearest' })
  }

  // A response is readable without opening a file or leaving the tree. If the
  // chat has paged it out, resolve just this line and discard stale responses.
  function readAnswer(task) {
    const id = project
    return answerForReading(task, key => {
      if (id !== current()?.project.id) throw new Error()
      return lines.get(key) ?? lineOf(key)
    }, data.review?.stages, checkpoint)
  }
  function addUpdates(target, updates) {
    for (const update of updates) {
      const box = element('div', 'r-update')
      const text = element('div', 'md')
      text.innerHTML = markdown(update.text)
      linkEvidence(text, update.at)
      box.append(element('b', '', '后续补充'), text)
      target.append(box)
    }
  }
  function readTask(slot, task, show, citeButton) {
    const ask = async () => {
      const line = lines.get(task.ask) ?? await lineOf(task.ask)
      if (!line?.text || checkpoint && line.at > checkpoint) throw new Error()
      return line.text
    }
    const showQuestion = button('问题原文', async () => {
      if (full.hidden) {
        try { full.textContent = await ask(); linkEvidence(full, task.at) } catch { problem('未能读取原文，请重试。'); return }
      }
      full.hidden = !full.hidden
      showQuestion.textContent = full.hidden ? '问题原文' : '收起原文'
      showQuestion.setAttribute('aria-expanded', String(!full.hidden))
    }, 'r-original')
    showQuestion.setAttribute('aria-expanded', 'false')
    const full = element('div', 'r-question-text')
    full.hidden = true
    slot.before(showQuestion, full)
    citeButton.textContent = task.interruptedTasks?.length || ['failed', 'stopped'].includes(task.state) ? '引用原问题继续' : '就原问题追问'
    citeButton.onclick = async () => {
      try {
        const text = await ask()
        if (slot.isConnected) askLead('问题 ' + task.id + ' · ' + stamp(task.at), text)
      } catch { problem('未能读取问题，请重试。') }
    }
    if (task.checkpoint) {
      slot.append(note(jobNotice(task)))
    } else if (task.state !== 'answered' || !task.answer) {
      const saved = branchFiles(model, task).filter(e => e.author !== 'person' && e.available)
      const status = {
        working: checkpoint ? '当时尚未收到答复。' : face(task.to).name + (running(task) ? '正在处理这项任务。' : '尚未提交答复。'),
        assigned: '团队正在处理分支任务，等待负责人答复。',
        reporting: '负责人正在处理成员回报。',
        combined: '本轮与其他任务合并答复，没有单独结论。',
        failed: interruption(task.reason), stopped: '任务已停止。',
        unanswered: '这轮没有关联到单独答复，可在团队对话中核对。',
      }
      slot.append(note(status[task.state] ?? label[task.state]))
      if (saved.length) slot.append(note('可查看 ' + saved.length + ' 份相关快照。'))
      if (task.interruptedTasks?.length || ['failed', 'stopped'].includes(task.state)) {
        slot.append(note('可先核对已完成的工作，再引用原问题请负责人继续。'))
      }
      if (task.reason && task.state === 'failed') {
        const details = element('details', 'r-more')
        details.append(element('summary', '', '查看中断原因'), note(task.reason))
        slot.append(details)
      }
    } else {
      citeButton.textContent = '追问负责人'
      citeButton.disabled = true
      const read = async () => {
        slot.replaceChildren(note('正在读取答复…'))
        try {
          const { line, updates } = await readAnswer(task)
          if (!slot.isConnected) return
          slot.replaceChildren()
          show(line, updates)
          citeButton.disabled = false
          citeButton.onclick = () => askLead('答复 ' + task.id + ' · ' + stamp(line.at),
            [...updates.map(u => '后续补充 · ' + u.text), line.text].join('\n'))
        } catch {
          slot.replaceChildren(button('答复读取失败，点击重试', read, 'r-light'))
        }
      }
      void read()
    }
  }

  function priorAnswer(previous) {
    const card = element('details', 'r-more r-prior')
    card.append(element('summary', '', '对照上一问 · ' + headline(flat(previous.title))))
    const read = async () => {
      const slot = element('div', 'md r-reading')
      card.append(slot)
      if (previous.state !== 'answered' || !previous.answer) {
        slot.append(note(label[previous.state]))
        return
      }
      slot.append(note('正在读取上一问…'))
      try {
        const { line, updates } = await readAnswer(previous)
        if (!slot.isConnected) return
        slot.innerHTML = markdown(line.text)
        organizeReading(slot)
        linkEvidence(slot, line.at)
        addUpdates(slot, updates)
      } catch {
        slot.replaceChildren(button('未能读取，点击重试', () => { slot.remove(); read() }))
      }
    }
    card.ontoggle = () => { if (card.open && card.childElementCount === 1) read() }
    return card
  }

  function materials() {
    const ref = data.revision, n = model.nodes.get(selected)
    const { kind, focus, subject, task, questions, pending, issues, claims, active } = readingModel(model, ref, selected, checkpoint)
    const scope = n ?? (task?.from === 'person' ? task : undefined)
    const version = task?.answerVersion
    const recordAtAnswer = version && version > (task.notesVersion ?? 0) && data.review?.stages.some(s =>
      s.version === version && s.at >= task.at && s.at <= task.ended)
    const record = version === ref.version ? ref : recordLinks.get(version)
    let links = focus ?? (recordAtAnswer && record || { basis: [], against: [] })
    const available = kind === 'record' ? refs([...ref.basis, ...ref.against]) : branchFiles(model, scope)
    const strip = element('div', 'r-files')
    let checking = recordAtAnswer && !record, checkFailed = false
    const sources = new Map()
    if (kind !== 'record') for (const link of sourceLinks.values()) {
      if (link.at <= (checkpoint ?? Infinity) && (!scope || scope.id === link.task || model.nodes.get(link.task)?.origin === scope.id)) sources.set(link.url, link)
    }
    $('tree-brief').hidden = !n || checkpoint != null
    const title = kind === 'claim' ? focus.title : kind === 'record' ? '研究记录 v' + ref.version :
      subject?.from === 'person' ? flat(subject.title) : subject ? taskTitle(subject) : data.project.name
    const main = element('article', 'r-brief')
    inspector.replaceChildren(main)
    timeline(questions)
    const heading = element('h2', '', task ? headline(title) : title)
    if (heading.textContent !== title) heading.title = title
    linkEvidence(heading, task?.at ?? checkpoint ?? Infinity)
    main.append(heading)
    const sourceName = kind === 'claim' ? '研究判断 ' + focus.id : '研究记录 v' + ref.version
    const excerpt = kind === 'claim' ? [focus.title, focus.note].filter(Boolean).join(' · ') : ref.text
    const follow = button('追问负责人', () => askLead(sourceName + ' · ' + stamp(focus?.at || task?.at || ref.at), excerpt), 'r-follow')
    const content = element('div')
    main.append(content)
    const details = element('div', 'r-section'), process = element('div', 'r-section')
    const controls = element('div', 'r-reading-actions')
    const proof = button('', () => toggle('proof'), 'r-disclosure')
    const log = button('研究过程', () => toggle('process'), 'r-disclosure')
    // Long replies can put the evidence and the previous answer many screens
    // below the question. Jump to the existing sections, keeping one copy.
    const jumpProof = button('', () => {
      if (!proofOpen) toggle('proof')
      proof.focus({ preventScroll: true })
      controls.scrollIntoView({ block: 'start' })
    }, 'r-original r-jump-proof')
    function sync() {
      for (const [control, block, visible] of [[proof, details, proofOpen], [log, process, processOpen]]) {
        block.hidden = !visible
        control.setAttribute('aria-expanded', String(visible))
      }
    }
    function toggle(part) {
      proofOpen = part === 'proof' && !proofOpen
      processOpen = part === 'process' && !processOpen
      sync()
      if (proofOpen || processOpen) controls.scrollIntoView({ block: 'start' })
    }
    details.id = 'r-evidence'
    process.id = 'r-events'
    proof.setAttribute('aria-controls', details.id)
    log.setAttribute('aria-controls', process.id)
    function populateProof() {
      const mentioned = new Set([...content.querySelectorAll('.r-reading [data-evidence]')]
        .filter(el => !el.closest('.r-prior')).map(el => el.dataset.evidence))
      const files = readingFiles(model, available, links, mentioned)
      strip.replaceChildren()
      if (checking) strip.append(note('正在核对本轮材料…'))
      else if (files.length) {
        strip.append(element('span', '', kind === 'record' ? '记录材料' : '相关材料'))
        for (const file of files.slice(0, 4)) strip.append(fileLink(file, checkpoint ?? Infinity))
        if (files.length > 4) strip.append(button('另 ' + (files.length - 4) + ' 份', () => toggle('proof')))
      }
      if (checkFailed) strip.append(note('暂时无法核对当时的记录引用。'))
      strip.hidden = !strip.childElementCount
      const cited = files.filter(file => links.basis.includes(file.id) || links.against.includes(file.id))
      const rest = files.filter(file => !links.basis.includes(file.id) && !links.against.includes(file.id))
      const numbered = [...sources.values()].filter(link => link.number).sort((a,b) => a.number - b.number)
      const other = [...sources.values()].filter(link => !link.number)
      const sections = []
      const section = (heading, rows) => {
        if (rows.length) sections.push(element('h3', '', heading), ...rows)
      }
      section('正文引用', numbered.map(sourceRow))
      for (const [list, title] of [[links.against,'相冲突的材料'], [links.basis,kind === 'claim' ? '这条判断的依据' : '整份研究记录的依据']]) {
        section(title, cited.filter(f => list.includes(f.id)).map(f => fileRow(f, links)))
      }
      section('正文提及的材料', rest.filter(f => mentioned.has(f.id)).map(f => fileRow(f, links)))
      section('其他相关材料', rest.filter(f => !mentioned.has(f.id)).map(f => fileRow(f, links)))
      if (files.length > 1) sections.push(group(button('对比两份成果', () => compare(files))))
      section('团队答复中的其他引用', other.map(sourceRow))
      details.replaceChildren(...sections)
      proof.hidden = !sections.length
      proof.textContent = (cited.length || numbered.length ? '查看依据' : '查看材料')
      const counts = [files.length && files.length + ' 份材料', sources.size && sources.size + ' 个来源'].filter(Boolean)
      proof.append(element('small', '', counts.join(' · ')))
      jumpProof.hidden = proof.hidden
      jumpProof.textContent = counts.join(' · ')
    }
    if (focus) {
      content.append(dot(focus.status, findingLabel(focus)))
      if (kind === 'record' && questions.length) {
        const recent = questions[0]
        content.append(button('当时最近一问 · ' + headline(flat(recent.title)), () => select(recent.id, true), 'r-recent'))
      }
      if (kind === 'record' && focus.finding) {
        const finding = element('b', '', focus.finding)
        linkEvidence(finding, focus.at)
        content.append(finding)
      }
      const text = kind === 'claim' ? focus.note : focus.text
      if (text) content.append(readingText(text, sources, { at: focus.at, task: n?.id, origin: kind === 'claim' ? '判断引用' : '记录引用' }))
      if (focus.against.length || focus.status === 'disputed') {
        const conflict = element('div', 'r-caveat')
        conflict.append(element('b', '', focus.against.length ? '相关反证' : '受到质疑'))
        const opposing = refs(focus.against)
        for (const f of opposing) conflict.append(button(f.method || f.name, () => revealFile(f.id), 'r-opposing'))
        if (!opposing.length) conflict.append(note('记录标注了分歧，尚未关联具体反证。'))
        main.append(conflict)
      }
    } else if (task) {
      const saved = available.some(e => e.author !== 'person' && e.sha256)
      const partial = task.interruptedTasks?.length || (saved && ['stopped', 'failed'].includes(task.state))
      content.append(dot(task.state, face(task.to).name + ' · ' + label[task.state]))
      if (partial && task.state !== 'answered') content.append(dot('disputed', '部分中断'))
      if (task.answerVersion != null) {
        const stageAt = data.review?.stages.find(r => r.version === task.answerVersion)?.at
        const base = task.notesVersion
        if (stageAt) {
          const versions = base && base < task.answerVersion ? 'v' + base + ' → ' : ''
          const title = base === task.answerVersion ? '记录未变 · ' : '答复时记录 · '
          content.append(button(title + versions + 'v' + task.answerVersion, () => stage(stageAt), 'r-original'))
        }
      }
      for (const id of task.interruptedTasks ?? []) {
        const member = model.nodes.get(id)
        const target = task.state === 'answered' ? process : content
        target.append(button(face(member.to).name + ' · ' + label[member.state] + '，查看任务详情', () => select(id, true), 'r-active'))
      }
      const response = element('div')
      const round = targetFor(task.id)
      if (task.from === 'person' && round.tasks.length) {
        const work = element('details', 'r-contributions')
        work.append(element('summary', '', '本问分工 · ' + round.tasks.length))
        const list = element('div')
        for (const part of round.tasks) {
          const item = button('', () => select(part.id, true))
          item.append(dot(part.tone, face(part.to).name), element('span', '', taskTitle(part)), element('small', '', label[part.state]))
          list.append(item)
        }
        work.append(list)
        content.append(work)
      } else if (task.from !== 'person') {
        const links = new Map()
        if (round.number) links.set(round.question.id, '回到第 ' + round.number + ' 问')
        if (task.under && task.under !== round.question.id) links.set(task.under, '原分支')
        if (task.after) links.set(task.after, '接续')
        if (task.retryOf) links.set(task.retryOf, '重试自')
        for (const source of study.inputs.get(task.id) ?? []) links.set(source, '输入来自')
        for (const [id, name] of links) {
          const linked = model.nodes.get(id)
          if (!linked) continue
          const source = name === '输入来自' && study.outputs.get(id)?.find(f => task.inputs.includes(f.id))
          const fromRound = targetFor(id)
          const number = fromRound.number && (fromRound !== round || linked.from === 'person') ? '第 ' + fromRound.number + ' 问' : ''
          const detail = id === round.question.id ? [] : [number, source?.name || (linked.from === 'person' ? '' : face(linked.to).name)]
          const jump = button([name, ...detail].filter(Boolean).join(' · '), () => select(id, true), 'r-original')
          jump.title = taskTitle(linked)
          content.append(jump)
        }
      }
      content.append(response)
      readTask(response, task, (line, updates) => {
        const body = readingText(line.text, sources, { at: line.at, task: task.id })
        response.append(body)
        if (updates.length) {
          const extra = element('div')
          addUpdates(extra, updates)
          const finding = body.querySelector(':scope > :is(h1,h2,h3,h4,p)')
          if (finding) finding.after(extra)
          else response.append(extra)
        }
        if (task.from === 'person') {
          const question = content.querySelector('.r-question-text')
          question.before(jumpProof)
          const previous = questions[questions.indexOf(task) + 1]
          if (previous) {
            const prior = priorAnswer(previous)
            question.before(button('对照上一问', () => {
              prior.open = true
              prior.querySelector('summary').focus({ preventScroll: true })
              prior.scrollIntoView({ block: 'start' })
            }, 'r-original'))
            response.append(prior)
          }
          response.append(button('查看完整答复', () => {
            if (revealReply(line.id)) return
            const { body } = modal(face(task.to).name + '的答复 · ' + stamp(line.at))
            const full = element('div', 'md')
            full.innerHTML = markdown(line.text)
            linkEvidence(full, line.at)
            body.append(full)
            addUpdates(body, updates)
          }, 'r-active'))
        }
        populateProof()
      }, follow)
    } else if (kind === 'notes') {
      content.append(note('研究问题与说明'), readingText(ref.text, sources, { at: ref.at, origin: '记录引用' }))
    } else {
      content.append(note(checkpoint ? '当时还没有收到研究问题。' : '在团队对话里提出第一个问题，答复和研究判断会出现在这里。'))
    }
    if (n?.protocol != null && n.protocol !== ref.protocolVersion) main.append(note('这项任务使用了之前的研究约束，需要重新核对。'))
    for (const q of pending) {
      const card = element('div', 'r-choice')
      card.append(dot('waiting', checkpoint ? '当时待决定' : '待你决定'), element('b', '', q.title),
        button(checkpoint ? '查看当时的方案' : '比较方案', () => inspectEntry(q), 'r-light'))
      main.append(card)
    }
    for (const issue of issues) {
      const item = element('div', 'r-caveat')
      item.append(element('b', '', findingLabel(issue)), button(issue.title, () => inspectEntry(issue), 'r-opposing'))
      main.append(item)
    }
    for (const item of active) {
      if (n || item === task) continue
      const row = button(face(item.to).name + ' · ' + short(taskTitle(item), 42), () => select(item.id, true), 'r-active')
      row.title = taskTitle(item)
      main.append(row)
    }
    if (!checkpoint && since()) {
      const changed = events.filter(e => e.at > since() && (!n || e.task === n.id))
      if (changed.length) main.append(changes(changed, n))
    }
    const recordText = kind === 'record' && content.querySelector('.r-reading')
    if (recordText) recordText.before(strip)
    else main.append(strip)
    if (checking) {
      api(route() + '/document?version=' + version).then(saved => {
        if (!strip.isConnected) return
        if (saved.version !== version || saved.at > task.ended) throw new Error()
        links = { basis: saved.basis, against: saved.against }
        recordLinks.set(version, links)
      }).catch(() => { checkFailed = true }).finally(() => {
        checking = false
        if (strip.isConnected) populateProof()
      })
    }
    controls.append(proof, log)
    if (task?.from === 'person' && task.state === 'answered') {
      controls.append(button('回到本问 ↑', () => {
        content.querySelector('.r-original')?.focus({ preventScroll: true })
        inspector.scrollTop = 0
      }))
    }
    if (kind === 'record') controls.append(button('原始记录', () => revision(ref)))
    if (kind !== 'empty') controls.append(follow)
    main.append(controls)
    inspector.append(details, process)
    populateProof()
    if (proof.hidden) proofOpen = false
    if (n) {
      if (focus) process.append(answerRow(n))
      if (!checkpoint) process.append(group(button('任务与回报', () => showNode(n.id))))
      for (const [name, id] of [['承接', n.after], ['重试自', n.retryOf]]) {
        if (model.nodes.has(id)) process.append(row(name + ' ' + id, model.nodes.get(id).title, () => select(id, true)))
      }
    } else if (ref.version || ref.text) {
      process.append(group(button('研究记录 v' + ref.version + ' · ' + findingLabel(ref), () => revision(ref))))
    }
    if (kind === 'claim') process.append(group(button('查看判断与依据', () => inspectEntry(focus))))
    const related = [...claims.filter(c => c !== focus && !issues.includes(c)), ...model.entries.filter(e => e.kind === 'decision' && (!n || e.task === n.id))]
    for (const entry of related.sort((a,b) => b.at - a.at)) process.append(entryRow(entry))
    process.append(processRows(n))
    log.hidden = !model.root.count && !ref.version && !model.entries.length && !ref.text
    if (log.hidden) processOpen = false
    sync()
    const foot = group()
    const direct = claims.find(c => c.task === (n?.id ?? ''))
    if (data.review && !checkpoint) {
      foot.append(button(direct ? '更新判断' : '记录假设', () => edit('claim', n ?? model.root, direct)),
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
    if (foot.childNodes.length) {
      const tools = element('details', 'r-tools')
      tools.append(element('summary', '', '研究操作'), foot)
      inspector.append(tools)
    }
  }

  function revealFile(id) {
    const box = [...inspector.querySelectorAll('[data-file]')].find(item => item.dataset.file === id)
    if (box) reveal(box)
  }
  function changes(changed, n) {
    const prior = live.review.stages.findLast(s => s.at <= since())
    const result = element('details', 'r-changes')
    const updates = new Set(changed.map(e => {
      if (e.version) return '记录已更新'
      if (e.entry?.kind === 'claim') return e.entry.parent ? '判断有修订' : '新增研究判断'
      if (e.entry?.kind === 'question') return '新增待决问题'
      if (e.entry?.kind === 'decision') return '有新决定'
      if (e.file) return '新增材料'
    }).filter(Boolean))
    result.append(element('summary', '', '上次已读后 · ' + ([...updates].join('、') || '任务有新进展')))
    const list = element('div')
    result.append(list)
    result.ontoggle = async () => {
      if (!result.open || list.childNodes.length) return
      list.append(processRows(n, changed))
      if (n || !prior || prior.version === data.revision.version) return
      const now = data.revision
      try {
        const before = await api(route() + '/document?version=' + prior.version)
        if (!list.isConnected) return
        list.prepend(element('h3', '', '上次已读时的记录'), row(findingLabel(before) + ' → ' + findingLabel(now), before.finding || before.text, () => revision(before)))
      } catch { if (list.isConnected) list.prepend(note('暂时无法读取上次的研究记录。')) }
    }
    return result
  }

  function timeline(questions = model.asks) {
    const head = element('div', 'r-time-head')
    const name = checkpoint ? '历史阶段' : selected ? '节点进展' : '项目进展'
    head.append(element('strong', '', name))
    const last = checkpoint || events.at(-1)?.at
    if (last) head.append(element('time', '', checkpoint ? stamp(last) : day(last) + ' 更新'))
    if (checkpoint) head.append(button('回到最新', () => stage(), 'r-live'))
    const stages = live.review?.stages ?? []
    if (stages.length) {
      const picker = element('select', 'r-versions')
      picker.setAttribute('aria-label', '回看研究记录版本')
      picker.add(new Option('研究记录', ''))
      for (const stage of stages.toReversed()) {
        picker.add(Object.assign(new Option('记录 v' + stage.version, String(stage.version)), { title: stamp(stage.at) }))
      }
      if (!selected && checkpoint && checkpoint === data.revision.at) picker.value = String(data.revision.version)
      picker.onchange = () => stage(stages.find(s => String(s.version) === picker.value)?.at)
      head.append(picker)
    }
    if (questions.length > 1) head.append(button('全部问题 · ' + questions.length, () => {
      const { body, close } = modal('全部问题')
      const list = element('div', 'r-stages')
      for (const [i, q] of questions.entries()) {
        const item = button('', () => { close(); select(q.id, true) })
        item.setAttribute('aria-pressed', String(q.id === (selected ?? questions[0].id)))
        item.append(element('span', '', '第 ' + (questions.length - i) + ' 问 · ' + short(flat(q.title), 78)),
          element('time', '', stamp(q.at) + ' · ' + label[q.state]))
        list.append(item)
      }
      body.append(list)
    }))
    const choose = button('阶段回看', () => {
      const { body, close } = modal('阶段回看')
      const options = stageOptions(events, Date.parse(live.project.createdAt), since(), checkpoint)
      body.append(note('研究内容会回到所选时间，团队对话保持最新。'))
      const list = element('div', 'r-stages')
      const pick = (at, title, detail) => {
        const item = button('', () => { close(); stage(at) })
        item.setAttribute('aria-pressed', String(at === checkpoint))
        item.append(element('span', '', title), element('time', '', detail))
        list.append(item)
      }
      const milestones = new Set(events.filter(e => e.question || e.file || e.entry || e.version).map(e => e.at))
      for (const at of [Date.parse(live.project.createdAt), since(), checkpoint]) milestones.add(at)
      const display = (all) => {
        list.replaceChildren()
        pick(undefined, '最新进展', '')
        for (const [at, titles] of options) {
          if (all || milestones.has(at)) pick(at, [...new Set(titles)].join(' · '), stamp(at))
        }
      }
      const filter = options.some(([at]) => !milestones.has(at)) && events.some(e => e.file || e.entry || e.version)
      display(!filter)
      if (filter) {
        const toggle = button('显示全部事件', () => {
          const all = toggle.getAttribute('aria-pressed') !== 'true'
          toggle.setAttribute('aria-pressed', String(all))
          toggle.textContent = all ? '只看关键阶段' : '显示全部事件'
          display(all)
        })
        toggle.setAttribute('aria-pressed', 'false')
        body.append(group(toggle))
      }
      body.append(list)
    }, 'r-rewind')
    choose.setAttribute('aria-haspopup', 'dialog')
    head.append(choose)
    time.replaceChildren(head)
  }

  async function stage(at) {
    if (!live) return
    const serial = ++stageRead
    const v = at ? live.review?.stages.findLast(r => r.at <= at)?.version ?? 0 : live.revision.version
    try {
      const revision = v === live.revision.version ? live.revision : await api(route() + '/document?version=' + v)
      if (serial !== stageRead) return
      if (revision.version !== v || at && revision.at > at) throw new Error('版本与所选时间不符，请重试。')
      checkpoint = at
      selected = undefined
      closeDetails()
      data = at ? { ...live, revision, document: revision.text } : live
      showReply = overview = false
      area.scrollTo(0, 0)
      revealQuestion = true
      redraw()
      inspector.scrollTop = 0
    } catch (err) { if (serial === stageRead) { problem(err.message); timeline() } }
  }
  function redraw() {
    const previous = model?.latestQuestion
    model = branchModel(data, checkpoint)
    study = researchRounds(model)
    if (!checkpoint && previous !== model.latestQuestion) {
      showReply = overview = false
      revealQuestion = true
      selected = undefined
      closeDetails()
      inspector.scrollTop = 0
    }
    events = phaseEvents(live)
    if (!model.nodes.has(selected)) selected = undefined
    draw()
    materials()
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
  function showEvidence(id) {
    openFile(id, checkpoint ?? Infinity)
  }
  function revision(ref) {
    const { body, close } = modal('研究记录 v' + ref.version)
    if (ref.finding) body.append(element('b', '', ref.finding))
    body.append(dot(ref.status, findingLabel(ref)), note(ref.at ? stamp(ref.at) : '初始版本'), element('h3', '', '研究约束 · v' + ref.protocolVersion), note(ref.protocol || '未设定'))
    const text = element('div', 'md')
    text.innerHTML = markdown(ref.text)
    linkEvidence(text, ref.at)
    body.append(text)
    for (const [title, ids] of [['依据', ref.basis], ['反证', ref.against]]) {
      if (ids.length) body.append(element('h3', '', title), ...refs(ids).map(e => button(e.name + ' · v' + e.version, () => { close(); showEvidence(e.id) }, 'r-file')))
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
    body.append(row('当前视图 · v' + ref.version + ' · ' + findingLabel(ref), ref.finding || ref.text || '还没有研究记录', () => { close(); revision(ref) }))
    for (const entry of rows) {
      if (entry.kind) body.append(row(({ claim: '研究判断', question: '研究方向', decision: '决定' })[entry.kind] + ' · ' + entry.title,
        stamp(entry.at) + ' · ' + (entry.choice || entry.note || findingLabel(entry)), () => { close(); inspectEntry(entry) }))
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
      const inputs = e => e.used.map(id => list.find(x => x.id === id) ?? (checkpoint ? model : current()).evidence.find(x => x.id === id))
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
      cell('核对', ...pair.map(e => button('查看原件 ↗', () => { close(); showEvidence(e.id) }, 'link')))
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
      for (const k of ['open','supported','disputed','inconclusive']) state.add(new Option(k === 'disputed' ? '有反证' : label[k], k))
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
    } else if (claim) body.append(note('标记有证据支持或有反证时，需要先关联对应的项目证据。'))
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
    if (e.kind === 'claim') body.append(dot(e.status, findingLabel(e)))
    if (e.protocol !== currentData.revision.protocolVersion) body.append(note('研究约束已变化，请按当前口径复核。'))
    if (e.choice) body.append(element('b', '', e.choice))
    if (e.note) { const text = note(e.note); linkEvidence(text, e.at); body.append(text) }
    const files = currentModel.evidence.filter(file => e.basis.includes(file.id) || e.against.includes(file.id))
    for (const file of files) body.append(button((e.basis.includes(file.id) ? '依据' : '反证') + ' · ' + file.name + ' v' + file.version, () => { close(); openFile(file.id, e.at) }, 'r-file'))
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
  return { render, reset, compare, locate, source, sourceRow, question, linkEvidence, validatePreview }
}
