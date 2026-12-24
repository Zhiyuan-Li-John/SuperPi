// The person's chat with the assistant: one stream of messages, and the tickets that came of them. Each ticket has a
// conversation of its own, where the person talks to its worker: picked from the chat or from the list beside the
// rail, it takes the chat's place, with the same box to write in, until the person goes back.
// A project is a team's: a lead, which the person writes to, and the members the lead or the person wrote. A project
// takes the chat's place, in one of two forms: the team's chat, where every request and every answer stands, whoever
// made it; or the research tree, the same requests each under the one it is a part of, with the chat beside it. What
// the lead or a member did is its own conversation, which takes the chat's place in turn.
import { messageInput } from './composer.js'
import { chatTurns } from './chat-turns.js'
import { replyFeedback } from './feedback.js'
import { actionLabel, activityGroups, answerSources, elapsedLabel, readTurn, resumes, taskRounds, transcriptRows } from './turn-process.js'
import { escape, tableCells, userMessage } from './message-format.js'
import { authFields } from './auth-fields.js'
import { showSilk } from './brand.js'
import { devicePanel } from './devices.js'
import { previewSnapshot, researchWorkspace, projectCards, branchModel, findingLabel, interruption, jobNotice } from './research.js'
import { turnGuide } from './turn-guide.js'
import { artifactCard, downloadOnly, fileMark, tablePreview } from './artifacts.js'

const $ = (id) => document.getElementById(id)
const timeline = $('timeline'), scroller = $('scroll'), session = $('session')
const input = messageInput($('input'), inputChanged)
const updateGuide = turnGuide($('turn-guide'), scroller, timeline, older)
/** What is shown in the chat's place: a ticket's conversation by its id, or `@<name>` for that of one of the shown project's team; undefined while a chat is. */
let view
/** In `view`'s place while the conversation shown is one the person is about to begin: it has no ticket until their first message starts one. */
const NEW = 'new'
/** The project that is shown; undefined outside of projects. */
let scope
/** By what names a project's lead and the person stand in its requests. */
const LEAD = 'lead', PERSON = 'person'
/** Whose conversation is shown, of the shown project's team; undefined while none is. */
const whose = () => (scope && view?.startsWith('@') ? view.slice(1) : undefined)
/** Whether a box that scrolls is at its end, or near enough to follow what comes. */
const near = (box) => box.scrollHeight - box.scrollTop - box.clientHeight < 80

const STATES = {
  'working': ['进行中', 'run'], 'working/queued': ['排队中', 'run'], 'idle': ['等待中', ''], 'person/answer': ['等你回答', 'warn'],
  'person/review': ['待确认', 'ok'], 'person/blocked': ['受阻', 'bad'], 'person/failed': ['失败', 'bad'], 'person/delivery': ['消息未送达', 'bad'],
  'completed': ['已完成', 'ok'], 'merged': ['已完成', 'ok'], 'closed': ['已关闭', ''], 'dropped': ['无需处理', ''], 'stopped': ['已停止', ''],
}
/** The states of a ticket that has ended. */
const ENDED = ['completed', 'merged', 'closed', 'dropped', 'stopped']
const TOOLS = { bash: '执行命令', read: '读取文件', write: '写入文件', edit: '修改文件', orchestrator_report: '汇报', orchestrator_ack: '确认', orchestrator_read: '查阅',
  subagent: '子代理', ask_human: '询问', deliver: '交付文件', read_ticket: '查阅任务', machines: '查看机器', memory_search: '检索记忆', memory_note: '记住', web_search: '搜索网页', web_fetch: '读取网页', ocr: '识别文档', skills_read: '读取技能',
  member: '安排成员', assign: '分派任务', stop: '停止任务', document: '写项目文档', list: '查看目录', ask: '向同事提问', answer: '回答提问', wait: '等待', copy: '拷贝文件', deliver: '登记成果', evidence: '核对证据' }
/** What an agent does right now, in a line. */
const doingText = (doing) => (doing?.waiting ? '等待回应…' : doing?.tool ? `${TOOLS[doing.tool] ?? doing.tool}${doing.detail ? `：${doing.detail}` : ''}` : '正在处理…')

/**
 * What is shown: the lines of the chat with the assistant by seq, the tickets and the projects by id, and what each
 * agent is doing right now: a ticket's worker by the ticket's id, a subagent by `<ticket>/<name>`, one of a project's
 * team by `project:<id>/<name>`. `first` is the earliest line read of the chat, `whole` whether it was read to its
 * beginning. `pending` are the messages on their way. `known` is whether the tickets were told yet.
 */
const state = { entries: new Map(), tickets: new Map(), known: false, projects: new Map(), activity: new Map(), pending: [], first: undefined, whole: false, last: 0 }
/**
 * The project shown: what it is now (`data`: its document, its places, its members, its requests, who is at work),
 * the lines of its chat that were read, by id, whether they were read to the first, and the person's messages on
 * their way. One read at a time (`run`); of what came since, at most one more waits to start (`next`).
 */
// Only links rendered from actual replies are offered as sources. Never interpret a link as a verified finding.
const sourceLinks = new Map()
const team = { id: undefined, data: undefined, lines: new Map(), whole: false, sending: [], run: Promise.resolve(), next: undefined }

// Markdown, as far as a chat needs it. Everything is escaped first, so nothing a message holds becomes markup.
// Where the text is of someone who works on a machine, `file` leads to the files it names there: it gives the
// address of a path, of any a link or a picture names, and of one named in passing when it is in the project's folder.
/** A text as one line of plain words: without the marks of Markdown, and the brackets of a formula. */
const flat = (text) => text.replace(/!?\[([^\]]*)\]\([^)]+\)/g, '$1').replace(/[*`#]|\\[()[\]]/g, '').replace(/\s+/g, ' ').trim()
const plain = (text) => text.replace(/&(amp|lt|gt|quot|#39);/g, (_, c) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[c])
function inline(text, file) {
  const to = (path, named) => { const href = file?.(plain(path), named); return href && escape(href) }
  const open = (href, body) => `<a href="${href}" target="_blank" rel="noopener">${body}</a>`
  return escape(text)
    .replace(/(!?)\[([^\]]*)\]\(([^\s)]+)\)/g, (all, picture, words, path) => {
      const href = to(path, true)
      return !href || (!picture && !words) ? all : open(href, picture && IMAGE.test(path) ? `<img src="${href}" alt="${words}" loading="lazy">` : words || path)
    })
    .replace(/`([^`]+)`/g, (_, code) => { const href = to(code, false); return href ? `<a class="path" href="${href}" target="_blank" rel="noopener" title="打开这个文件"><code>${code}</code></a>` : `<code>${code}</code>` })
    .replace(/\*\*((?:[^*]|\*(?!\*))+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
}
// Mathematics (`\( \)`, `\[ \]`, `$ $`, `$$ $$`) is taken out of a text before anything else reads it, so that nothing
// of Markdown is seen in a formula, and is put back set by KaTeX; where the page has none, as it was written. Code keeps
// what it holds, and so does a sum of money: a dollar opens a formula only before a character, and closes one only
// after a character and before no digit.
const MATH = /\\\*|(```[\s\S]*?(?:```|$)|`[^`\n]+`)|\\\[([\s\S]+?)\\\]|\$\$([\s\S]+?)\$\$|\\\((.+?)\\\)|(?<![\\$\w])\$(?=[^\s$])([^$\n]*?[^\s$\\])\$(?![\d$])/g
const HELD = /\uE000(\d+)\uE001/g, set = new Map()
function formula(tex, display, written) {
  const key = `${display ? 1 : 0}${tex}`
  if (!set.has(key)) {
    if (set.size > 2000) set.clear()
    try { set.set(key, window.katex.renderToString(tex.trim(), { displayMode: display, throwOnError: false, strict: false })) } catch { return escape(written) }
  }
  return set.get(key)
}
function markdown(source, file) {
  const out = [], held = []
  const hold = (html) => `\uE000${held.push(html) - 1}\uE001`
  const lines = source.replace(/\r/g, '').replace(/[\uE000\uE001]/g, '').replace(MATH, (all, code, block, dollars, inlined, dollar) => (all === '\\*' ? hold('*') : code !== undefined ? all
    : hold(formula(block ?? dollars ?? inlined ?? dollar, (block ?? dollars) !== undefined, all)))).split('\n')
  const startsTable = i => /^\|.*\|\s*$/.test(lines[i]) && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? '')
  for (let i = 0; i < lines.length;) {
    const line = lines[i]
    if (/^```/.test(line)) {
      const code = []
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i])
      i++
      out.push(`<pre><code>${escape(code.join('\n'))}</code></pre>`)
    } else if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line), items = []
      // A nested item is one that is indented: it stays in the same list, moved in.
      for (; i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i]); i++) {
        const depth = Math.min(2, Math.floor(/^\s*/.exec(lines[i])[0].length / 2))
        items.push(`<li${depth ? ` class="in${depth}"` : ''}>${inline(lines[i].replace(/^\s*([-*]|\d+\.)\s+/, ''), file)}</li>`)
      }
      out.push(`<${ordered ? 'ol' : 'ul'}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`)
    } else if (startsTable(i)) {
      const cells = (row) => tableCells(row).map(cell => inline(cell, file))
      const head = cells(line), rows = []
      for (i += 2; i < lines.length && /^\|.*\|\s*$/.test(lines[i]); i++) rows.push(cells(lines[i]))
      out.push(`<table><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`)
    } else if (/^#{1,6}\s+/.test(line)) {
      const level = Math.min(4, /^#+/.exec(line)[0].length)
      out.push(`<h${level}>${inline(line.replace(/^#{1,6}\s+/, ''), file)}</h${level}>`)
      i++
    } else if (!line.trim()) {
      i++
    } else {
      const text = []
      for (; i < lines.length && lines[i].trim() && !startsTable(i) && !/^```|^#{1,6}\s|^\s*([-*]|\d+\.)\s+/.test(lines[i]); i++) text.push(inline(lines[i], file))
      out.push(`<p>${text.join('<br>')}</p>`)
    }
  }
  return out.join('').replace(HELD, (_, index) => held[index])
}

function answerMarkdown(text) {
  const sources = answerSources(text)
  if (!sources) return markdown(text)
  const links = [...sources.links].map(([href, title]) =>
    `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${escape(title)}</a>`)
  return markdown(sources.body) + `<p class="answer-sources">${sources.label}${links.join(' <span>·</span> ')}</p>`
}

const day = (at) => new Date(at).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' })
const clock = (at) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
/** When something was said, including its date. */
const moment = (at) => `${new Date(at).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })} ${clock(at)}`
const icon = (shape) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${shape}</svg>`
const el = (tag, className, html) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (html !== undefined) node.innerHTML = html
  return node
}

const readUpdates = new Map()
const readKey = id => `chat:${account.person.id}:read:${id}`
function unread(ticket) {
  const update = ticket.followUp
  if (!update?.answer) return false
  if (!readUpdates.has(ticket.id)) {
    let seen
    try { seen = localStorage.getItem(readKey(ticket.id)) } catch {}
    readUpdates.set(ticket.id, seen)
  }
  return readUpdates.get(ticket.id) !== update.id + update.at
}
function markRead(ticket) {
  if (!unread(ticket)) return
  const stamp = ticket.followUp.id + ticket.followUp.at
  readUpdates.set(ticket.id, stamp)
  try { localStorage.setItem(readKey(ticket.id), stamp) } catch {}
  renderSessions()
}
const openArrow = icon('<path d="M6 18 18 6M7 6h11v11"/>')
// Open the question that was clicked, even when later replies have filled a page.
// An unread marker, on the other hand, leads to the latest update.
async function enterTurn(ticket, questionId) {
  go(ticket.id)
  if (!questionId) return
  const { seen } = transcript
  await transcript.run
  while (seen === transcript.seen && !seen.has(questionId) && transcript.more) {
    const first = transcript.first
    await loadTranscript('before')
    if (first === transcript.first) break
  }
  if (seen !== transcript.seen) return
  const request = $('transcript').querySelector(`[data-question="${CSS.escape(questionId)}"]`)
  request?.scrollIntoView({ block: 'start' })
}
function sessionLink(ticket, label, fresh = false, questionId) {
  const button = el('button', 'open-session', (fresh ? '<i class="new-update"></i>' : '') + label + openArrow)
  button.setAttribute('aria-label', fresh ? label + '，有新回复' : label)
  return Object.assign(button, { type: 'button', title: ticket.title, onclick: () => enterTurn(ticket, fresh ? undefined : questionId) })
}

// Keep technical arguments inside the expandable process, off the main reading surface.
function progressOf(ticket) {
  const doing = state.activity.get(ticket.id)
  if (ticket.asks?.length) return { label: '等待授权' }
  if (awaits(ticket)) return { label: `等待设备 ${ticket.machine} 上线`, detail: '设备连接后会自动继续。' }
  if (ticket.state === 'working/queued' && !ticket.working) return { label: '排队中', detail: '等待可用的执行资源。' }
  if (!ticket.state.startsWith('working') && !ticket.working) return { label: STATES[ticket.state]?.[0] ?? '查看过程' }
  const team = ticket.team?.filter(member => member.working)
  const label = team?.length ? `${team.length} 个智能体正在协作`
    : doing?.waiting ? '等待结果' : doing?.tool && TOOLS[doing.tool] ? '正在' + TOOLS[doing.tool] : '正在处理'
  return { label, running: true, progress: doing?.progress, detail: team?.length ? team.map(member => member.name).join('、') : undefined }
}

// Only newly received questions may show a placeholder before assignment.
const routing = new Set()
function routingStatus(label) {
  const row = el('div', 'routing-status', label)
  row.setAttribute('role', 'status')
  return row
}

function pendingAnswer(ticket, question) {
  const status = progressOf(ticket)
  const row = el('div', 'pending-answer')
  row.dataset.line = 'work:' + question.id
  if (status.running) row.dataset.running = question.id
  row.append(mainProcess(ticket, question, undefined, false, status))
  return row
}

/** The nodes of the steps that wait for the person's word, by ticket and step: one that is drawn stays as it is while the page is drawn again. */
const permits = new Map()
let pendingPermit
/** Paths of a step that are listed before the rest is counted. */
const PATHS = 6
/**
 * The steps of agents that wait for the person's word before they write on a device of theirs: what each would do
 * there, why it asks, and the answers there are. Allowing its folder from now on is offered where there is one.
 * `owner` is whose agents they are, a ticket's id or a project's Session; `who` names the agent of a step; `decide`
 * tells the service the person's answer.
 */
function permitNodes(owner, asks, who, decide) {
  return asks.map((ask) => {
    const key = JSON.stringify([owner, ask]), had = permits.get(key)
    if (had) return had
    const what = TOOLS[ask.tool] ?? ask.tool
    const singlePath = ask.paths.length === 1 && ask.paths[0] === ask.detail
    const why = [ask.system ? `这项操作会改动系统（${escape(ask.system)}）。` : '', ask.paths.length
      ? singlePath ? '这个位置在免授权目录之外。' : `以下位置在免授权目录之外　${ask.paths.slice(0, PATHS).map((path) => `<code>${escape(path)}</code>`).join('、')}${ask.paths.length > PATHS ? ` 等 ${ask.paths.length} 处` : ''}` : ''].filter(Boolean).join('')
    const shield = icon('<path d="M12 3 4 6v5c0 5 4 8 8 10 4-2 8-5 8-10V6z"/><path d="m9 12 2 2 4-4"/>')
    const request = el('button', 'permission-request', `${shield}<span><b>允许${escape(what)}？</b><small>${escape(who(ask))} · ${escape(ask.machine)}</small></span><em>查看请求</em>`)
    request.type = 'button'
    request.setAttribute('aria-haspopup', 'dialog')
    const node = el('dialog', 'permit', `<div class="permit-head"><b>${shield}需要你的授权</b><span class="chip">${ICONS.device}${escape(ask.machine)}</span>${ask.agent ? `<span class="chip">${escape(ask.agent)}</span>` : ''}</div>`
      + `<p>${escape(who(ask))} · ${escape(what)}</p><pre>${escape(ask.detail)}</pre><p>${why}</p>`
      + (ask.until ? `<p>请在 ${escape(new Date(ask.until).toLocaleString())} 前决定。超时后这一步不会执行。</p>` : ''))
    node.setAttribute('aria-label', '操作授权')
    const dismiss = el('button', 'dismiss', '×')
    dismiss.setAttribute('aria-label', '稍后处理')
    dismiss.onclick = () => node.close()
    node.querySelector('.permit-head').append(dismiss)
    node.onclose = () => {
      node.remove()
      if (pendingPermit?.node === node) pendingPermit = undefined
    }
    request.onclick = () => {
      pendingPermit = { request, node }
      document.body.append(node)
      node.showModal()
    }
    const acts = el('div', 'acts'), error = el('div', 'machine-error')
    error.hidden = true
    const answer = (choice) => async () => {
      for (const button of acts.children) button.disabled = true
      try {
        await decide(ask, choice)
        node.close()
        render()
      } catch (problem) {
        Object.assign(error, { textContent: problem.message, hidden: false })
        for (const button of acts.children) button.disabled = false
      }
    }
    const button = (text, choice, className = '') => Object.assign(el('button', className, text), { type: 'button', onclick: answer(choice) })
    acts.append(button('允许这一次', 'once', 'primary'), ...(ask.folders.length ? [Object.assign(button('以后都允许这个目录', 'always'), { title: ask.folders.join('\n') })] : []), button('拒绝', 'deny', 'danger'))
    node.append(acts, error, el('p', 'hint-text', ask.folders.length
      ? `选择「以后都允许这个目录」后，写入 ${ask.folders.map((folder) => `<code>${escape(folder)}</code>`).join('、')} 将无需再次确认。可在「设备」中撤销。`
      : ask.system ? '改动系统的步骤只能逐次授权。' : '这一步写入的位置太多，或者是整块磁盘，只能逐次授权。'))
    permits.set(key, request)
    return request
  })
}

/** The steps of a ticket's agents that wait for the person's word. */
const ticketPermits = (ticket) => (ticket ? permitNodes(ticket.id, ticket.asks ?? [], () => ticket.title, async (ask, choice) => {
  state.tickets = new Map((await api(`/api/tickets/${ticket.id}/asks/${encodeURIComponent(ask.id)}`, 'POST', { choice })).tickets.map((each) => [each.id, each]))
}) : [])

/** The person's own attachments keep their compact appearance. */
function sentFiles(files) {
  const sent = el('div', 'sent-files')
  for (const file of files) {
    const link = el('a', 'sent-file', `<span>${escape(file.name)}</span>`)
    link.title = `${file.name} · ${sizeText(file.size)}`
    if (file.id) Object.assign(link, { href: `/api/uploads/${file.id}`, target: '_blank', rel: 'noopener' })
    link.prepend(thumb(file.name, file.id && IMAGE.test(file.name) && file.size <= PREVIEW ? link.href : undefined))
    sent.append(link)
  }
  return sent
}
function deliveries(files) {
  return [...new Map(files.map(file => [file.id, file])).values()].map(({ id, name, size }) =>
    ({ key: id, name, size, note: sizeText(size), title: name, href: `/api/uploads/${id}` }))
}

// A project's chat is its team's. In it stands what was asked and what was answered, whoever it was: the person and
// the lead to each other, the lead's tasks for the members and their answers, what the members asked each other, and
// what the person wrote to a member by name; who joined the team or left it; and what was stopped.
/** By what name the assistant speaks in its own chat. */
const ASSISTANT = 'ScienceLab'
const TONES = ['#60658b', '#427370', '#936752', '#786592', '#925d77', '#456d85', '#66744d', '#975950']
/** One of the shown project's team as the page shows them: the lead, a member as it is now, or one that left (`gone`). A member keeps its colour whoever else comes or goes. */
function face(name) {
  if (name === LEAD) return { id: LEAD, name: '负责人', mark: '负', tone: '#474666', machine: 'cloud' }
  const archived = name.startsWith('@') && team.data?.nodes[name.slice(1)]
  if (archived) return { id: name, name: (archived.to === LEAD ? '负责人' : archived.to) + ' · ' + name.slice(1), mark: [...archived.to][0], machine: archived.machine, tone: '#777996', gone: true }
  const member = team.data?.members.find((each) => each.name === name)
  return { id: name, name, mark: [...name][0].toUpperCase(), tone: member ? TONES[[...name].reduce((sum, letter) => sum + letter.codePointAt(0), 0) % TONES.length] : '#a1a1aa', gone: !member, ...member }
}
/** Whose a member is, as the person reads it. */
const BY = { person: '你定义的', lead: '负责人定义的' }
const avatar = (member, mini) => `<span class="face${mini ? ' mini' : ''}" style="--face:${member.tone}">${escape(member.mark)}</span>`
const at = (name, title) => `<span class="at"${title ? ` title="${escape(title)}"` : ''}>@${escape(name)}</span>`
/** Puts a box over the page: a click beside it, or Escape, closes it. Gives the way to close it. */
function overlay(box) {
  const over = el('dialog', 'peek')
  over.setAttribute('aria-label', box.querySelector('header b')?.textContent || '详情')
  const close = () => { over.close(); over.remove() }
  over.onclick = (event) => { if (event.target === over) close() }
  over.oncancel = close
  over.append(box)
  document.body.append(over)
  over.showModal()
  return close
}
/**
 * A member of the shown project's team, over the page: its brief and where it works, which the person may write
 * themselves, and the ways to write to it, to what it did, and out of the team. Without a name: a member the person adds.
 */
function showMember(name) {
  const project = team.id, member = team.data?.members.find((each) => each.name === name), places = team.data?.places ?? []
  if (name && !member) return
  const box = el('form', 'peek-box role-box')
  box.innerHTML = `<header>${member ? `${avatar(face(name), true)}<b>${escape(name)}</b><span class="chip">${BY[member.by]}</span>` : '<b>新增成员</b>'}<button type="button" aria-label="关闭">×</button></header>`
    + `<div class="role-body">${member ? `<div class="md">${markdown(member.brief)}</div><p class="hint-text">${member.unavailable ? '设备授权已失效，请编辑并重新确认工作位置。原设备为' : '工作设备为'} ${escape(placeTitle(member.machine))} · <code>${escape(member.folder)}</code></p>` : ''}`
    + `<input name="name" placeholder="成员名称，如：结构预测员" maxlength="30" autocomplete="off"${member ? ' hidden' : ' required'}>`
    + '<textarea name="brief" maxlength="4000" placeholder="这个成员负责什么、擅长什么、交付什么。它每次工作都会读到。" required></textarea>'
    + `<label class="member-place">在哪里工作<select name="machine" required>${member?.unavailable ? '<option value="" disabled>请重新选择设备</option>' : ''}${places.map((place) => `<option value="${escape(place.machine)}">${escape(placeTitle(place.machine))}</option>`).join('')}</select></label>`
    + '<div class="machine-error" hidden></div></div>'
    + '<div class="ask-foot"><span class="hint-text"></span><button type="button" class="link danger">移出团队</button><button type="button">工作过程</button><button type="button">发消息</button><button type="button">编辑</button><button type="submit">保存</button></div>'
  const [shut, remove, process, write, edit, save] = box.querySelectorAll('button'), error = box.querySelector('.machine-error'), hint = box.querySelector('.ask-foot .hint-text')
  const { brief, machine } = box.elements, shown = [...box.querySelectorAll('.role-body > .md, .role-body > p')], close = overlay(box)
  let editing = !member
  const draw = () => {
    for (const node of shown) node.hidden = editing
    brief.hidden = machine.parentNode.hidden = save.hidden = !editing
    remove.hidden = process.hidden = write.hidden = editing
    edit.hidden = !member || !!member.once
    edit.textContent = editing ? '取消' : '编辑'
    save.textContent = member ? '保存' : '添加'
    write.disabled = !!member?.unavailable || !!member?.once
    hint.textContent = member?.once ? '临时会话只接一次派工，结束后自动归档。' : !editing ? (member.by === 'person' ? '这个成员由你定义，负责人不会改动。' : '负责人按任务定义的成员。你改过之后它就归你，负责人不再改动。')
      : member ? '仅你可以在成员空闲时换设备。当前项目的会话会保留，文件不会自动迁移。'
      : places.length === 1 ? '成员只在本项目工作。可在「团队与资源」中勾选其他设备。' : '成员只在本项目工作，负责人不能更换它的设备。'
  }
  const fail = (problem) => Object.assign(error, { textContent: problem.message, hidden: false })
  const took = (data) => { if (team.id === project) team.data = data; close(); frame(); render() }
  if (member) Object.assign(brief, { value: member.brief })
  machine.value = member?.unavailable ? '' : member?.machine ?? 'cloud'
  shut.onclick = close
  remove.onclick = () => ask({ title: `把「${name}」移出团队`, danger: true, label: '移出团队', text: '它正在做的任务会被停止，之后不再接任务。它做过的事留在群聊和研究树里。',
    run: async () => took(await api(`/api/projects/${project}/members/${encodeURIComponent(name)}`, 'DELETE')) })
  process.onclick = () => { close(); go(`@${name}`, project) }
  write.onclick = () => { close(); if (view) go(undefined, project); mention(name) }
  edit.onclick = () => {
    if (!editing) return void (editing = true, error.hidden = true, draw(), brief.focus())
    editing = false
    draw()
  }
  box.onsubmit = async (event) => {
    event.preventDefault()
    save.disabled = true
    try {
      // A member that stays where it is is not asked to move.
      took(await api(`/api/projects/${project}/members/${encodeURIComponent(member ? name : box.elements.name.value.trim())}`, 'PUT',
        { brief: brief.value, ...(member?.unavailable || machine.value !== member?.machine ? { machine: machine.value } : {}) }))
    } catch (problem) {
      fail(problem)
    }
    save.disabled = false
  }
  draw()
  ;(member ? shut : box.elements.name).focus()
}
/** The long lines of a chat the person spread out. */
const spread = new Set()
const LONG = 600
/** In the assistant's chat a result is what the person asked for, and is read whole up to this length. */
const LONG_RESULT = 2400
/** What is said at length is shown by its beginning, and whole when asked for: the way to either, or nothing for what is short. */
function spreader(entry, bubble, long = LONG) {
  if (entry.text.length <= long) return []
  const open = spread.has(entry.id)
  bubble.classList.toggle('clamp', !open)
  return [Object.assign(el('button', '', open ? '收起' : '展开全文'), { type: 'button', onclick: () => { open ? spread.delete(entry.id) : spread.add(entry.id); render() } })]
}
/** The question may be on an older page or removed. Never invent a quote. */
function conversationLink(ticket) {
  return Object.assign(el('button', 'quote', escape(ticket.title) + MARKS.next), { type: 'button', onclick: () => go(ticket.id) })
}
/** A task that waits for its machine to connect: nothing is at work on it until then. */
const awaits = (ticket) => !!ticket?.away && ticket.state.startsWith('working') && !ticket.working
/** A line of the shown project's chat: its row, and who of the team says it, when it is not the person. */
/**
 * The way to the files a text of a project's chat names, on the machine of whoever wrote it: any path a link names,
 * and of the paths named in passing those in the project's folder there.
 */
const fileOf = (name) => {
  const member = name === PERSON ? LEAD : name, folder = (team.data?.members.find((one) => one.name === member) ?? team.data?.places[0])?.folder
  return (path, named) => (/^[a-z][a-z0-9+.-]*:|^#/i.test(path) || (!named && !(folder && path.startsWith(`${folder}/`) && !path.endsWith('/'))) ? undefined
    : `/api/files/made?${new URLSearchParams({ project: team.id, member, path })}`.replace(/\*/g, '%2A'))
}
function groupLine(line) {
  // Someone joined the team, was written anew, or left: the line leads to the member.
  if (line.type === 'member') {
    const by = line.by === PERSON ? '你' : '负责人', text = { joined: `${by}新增了成员`, changed: `${by}改写了成员`, archived: '你归档了成员', restored: '你恢复了成员', left: `${by}把成员移出了团队：` }[line.change]
    return { row: Object.assign(el('button', 'join', `${avatar(face(line.name), true)}<span>${text} <b>${escape(line.name)}</b>${line.change !== 'left' && line.machine !== 'cloud' ? ` · 在 ${escape(line.machine)} 上工作` : ''}</span>`),
      { type: 'button', title: '查看成员', onclick: () => showMember(line.name) }) }
  }
  // What was under way was stopped: by the person, by the lead, or as a member left.
  if (line.type === 'stop') return { row: el('div', 'join', `${line.by === PERSON ? '你' : '负责人'}停止了${line.member ? ` ${escape(line.member)} 的` : ''}任务 ${line.nodes.map(escape).join('、')}`) }
  const row = el('div', `row ${line.from === PERSON ? 'user' : 'agent'}`)
  // The person: to the lead, or by name to a member.
  if (line.from === PERSON) {
    row.append(el('div', 'bubble', `${line.to === LEAD && !line.mentioned ? '' : `${at(mentionName(line.to))} `}${userMessage(line.text)}`))
    if (line.files?.length) row.append(sentFiles(line.files))
    return { row }
  }
  const who = face(line.from), foot = el('div', 'said-foot')
  // The request a line is of leads to it: what was asked, what was answered, and what was done for it.
  const ref = (id) => {
    const action = line.type === 'fail' ? '查看异常' : line.type === 'ask' ? (line.from === LEAD ? '分派' : '提问') : '答复'
    const button = el('button', 'node-ref', action + icon('<path d="M6 18 18 6M7 6h11v11"/>'))
    button.title = team.data?.nodes[id]?.title ?? '查看研究节点'
    button.onclick = () => showNode(id)
    return button
  }
  if (line.type === 'fail') {
    const bubble = el('div', 'bubble report bad', '<p>' + escape(interruption(line.reason)) + '</p>')
    bubble.append(el('details', 'r-more', '<summary>查看中断原因</summary><p>' + escape(line.reason) + '</p>'))
    if (line.node) foot.append(ref(line.node))
    row.append(bubble, foot)
    return { row, who }
  }
  // To the person: what the lead concluded, or what a member answered them.
  if (line.type === 'say' || line.to === PERSON) {
    const bubble = el('div', 'bubble md', markdown(line.text, fileOf(line.from)))
    row.dataset.publicReply = ''
    if (line.node) foot.append(ref(line.node))
    row.append(bubble, ...(foot.childNodes.length ? [foot] : []))
    return { row, who }
  }
  // Within the team: a task or a question, or the answer to one.
  const bubble = el('div', 'bubble md collaboration', markdown(line.text, fileOf(line.from)))
  foot.append(ref(line.node), ...spreader(line, bubble, line.type === 'answer' ? LONG_RESULT : LONG))
  row.append(bubble, foot)
  return { row, who }
}
/** The shown project's chat as rows: who speaks is named where they begin to, and what they go on to say stands under it. */
function groupNodes() {
  const nodes = []
  sourceLinks.clear()
  // A project's result belongs to its task's answer, with the original version and access rules.
  workspace.validatePreview()
  const outputs = new Map()
  for (const result of team.data?.evidence ?? []) {
    if (result.author === PERSON) continue
    if (!outputs.has(result.task)) outputs.set(result.task, [])
    outputs.get(result.task).push({
      key: result.id, name: result.name, title: result.name, version: result.version,
      size: result.size, note: sizeText(result.size),
      ...(result.available ? { href: `/api/projects/${scope}/results?id=${encodeURIComponent(result.id)}` }
        : { status: result.sha256 ? '访问受限' : '仅原机' }),
    })
  }
  let lastDay, speaker, activity, continued = false
  const seen = team.data?.review?.seen
  const expanded = new Set([...timeline.querySelectorAll('.team-events[open]')].map(e => e.dataset.line))
  for (const line of [...team.lines.values()].sort((a, b) => a.id - b.id)) {
    if (!continued && seen && line.at > seen) {
      if (lastDay) nodes.push(el('div', 'team-unread', '上次查看到这里'))
      continued = true
    }
    if (day(line.at) !== lastDay) {
      nodes.push(el('div', 'day', `${(lastDay = day(line.at))} ${clock(line.at)}`))
      speaker = activity = undefined
    }
    const { row, who } = groupLine(line)
    const bubble = row.querySelector('.bubble')
    if (bubble) workspace.linkEvidence(bubble, line.at)
    row.dataset.line = String(line.id)
    // Give the floor to the people replying. Keep the exact handoffs available in context.
    if (line.type === 'member' || (line.type === 'ask' && line.from !== PERSON)) {
      if (!activity) {
        activity = el('details', 'team-events')
        activity.dataset.line = row.dataset.line
        activity.open = expanded.has(activity.dataset.line)
        activity.append(el('summary'))
        nodes.push(activity)
      }
      const item = el('div', 'event-line')
      if (who) item.append(el('small', '', escape(who.name + ' → ' + face(line.to).name + ' · ' + clock(line.at))))
      item.append(row)
      activity.append(item)
      activity.firstChild.textContent = '团队动态 · ' + (activity.childElementCount - 1)
      continue
    }
    activity = undefined
    if (line.type === 'answer' && outputs.has(line.node)) row.append(artifactCard(outputs.get(line.node), preview, sizeText))
    const n = team.data?.nodes[line.node]
    const subject = n && n.to === who?.id && n.state !== 'working' && (n.once || who.gone || who.at > n.at) ? '@' + line.node : who?.id
    if (who) {
      const heading = el('div', 'speaker')
      row.classList.add('named')
      if (line.node) row.dataset.ref = line.node
      heading.append(Object.assign(el('button', 'who', `${subject !== speaker ? avatar(who) : ''}<b>${escape(who.name)}</b>`),
        { type: 'button', title: `查看 ${who.name} 的工作过程`, onclick: () => go(`@${subject}`, team.id) }))
      if (line.to && line.to !== PERSON && line.type !== 'say') {
        heading.append(el('span', 'recipient', `→　${escape(face(line.to).name)}`))
      }
      if (line.type === 'say' && !line.node) heading.append(el('span', 'recipient', '项目级答复'))
      heading.append(el('time', '', clock(line.at)))
      if (line.type === 'answer' || line.type === 'say') {
        const links = [...row.querySelectorAll('.md a[href^="https://"],.md a[href^="http://"]')]
        for (const anchor of links) {
          const link = { url: anchor.href, title: anchor.textContent, at: line.at, task: line.node,
            excerpt: anchor.closest('p,li')?.textContent }
          sourceLinks.set(line.id + ':' + link.url, link)
          anchor.onclick = event => {
            if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
            event.preventDefault()
            if (treeShown && workspace.source(link)) return
            const prior = row.querySelector('.chat-source')
            if (prior) prior.remove()
            const source = workspace.sourceRow(link)
            source.classList.add('chat-source')
            source.open = true
            row.querySelector('.bubble').after(source)
            source.scrollIntoView({ block: 'nearest' })
          }
        }
        const tools = replyActions(line, `project:${scope}:${line.id}`)
        tools.querySelector('time')?.remove()
        const quote = studyLink('引用追问', () => {
          const selected = window.getSelection()
          const excerpt = selected?.rangeCount && row.contains(selected.getRangeAt(0).commonAncestorContainer) && selected.toString().trim()
          citeProject(`${who.name} · ${moment(line.at)}${line.node ? ' · ' + line.node : ''}`, excerpt || line.text)
        }, 'ask-again')
        tools.append(quote)
        row.append(tools)
      }
      const action = row.querySelector('.node-ref')
      if (action && (line.type === 'answer' || line.type === 'say')) {
        action.firstChild.textContent = '研究节点'
        action.onclick = () => treeShown ? workspace.locate(line.node) : showNode(line.node)
      }
      if (action) {
        const foot = action.parentElement
        heading.append(action)
        if (!foot.childElementCount) foot.remove()
      }
      row.prepend(heading)
    }
    speaker = subject
    nodes.push(row)
  }
  for (const { text, to } of team.sending) nodes.push(el('div', 'row user pending', `<div class="bubble">${to ? `${at(mentionName(to))} ` : ''}${userMessage(text)}</div>`))
  return nodes
}
function renderMembers() {
  const data = !view && scope === team.id ? team.data : undefined
  $('project-at').hidden = !data
  $('project-pill').title = data
    ? `研究概览 · ${data.revision.finding ? '结论与依据' : findingLabel(data.revision)} · 成果 ${data.evidence.length}`
    : '研究概览与项目资源'
  if (!data) return
  $('project-at').title = `自主请求 ${data.requests} / ${data.limit}`
}
/** Under the chat: who of the team is at work right now and on what, each leading to its conversation; the steps that wait for the person's word; and that the team stopped at its limit. */
function renderLive() {
  const data = !view && scope === team.id ? team.data : undefined, rows = []
  for (const name of data?.busy ?? []) {
    const member = face(name), doing = state.activity.get(`project:${scope}/${name}`)
    rows.push(Object.assign(el('button', 'live-row', `${avatar(member, true)}<b>${escape(member.name)}</b><span>${escape(doingText(doing))}</span>`), { type: 'button', title: `查看${member.name}的工作过程`, onclick: () => go(`@${name}`, scope) }))
  }
  // Decisions stay at the live edge, even if the request has scrolled out of the loaded history.
  if (!view && !scope) {
    for (const ticket of state.tickets.values()) if (ticket.asks?.length) rows.push(...ticketPermits(ticket))
  }
  if (data) {
    rows.push(...teamPermits(data.asks))
    const reviews = data.review?.entries ?? []
    const resolved = new Set(reviews.map(entry => entry.parent))
    const pending = reviews.findLast(entry => entry.kind === 'question' && !resolved.has(entry.id))
    if (pending) rows.push(studyLink('待你决定 · ' + pending.title, () => workspace.question(pending), 'team-question'))
  }
  if (data && !data.working && data.requests >= data.limit) rows.push(el('div', 'note warn', `团队已经用完这一轮的 ${data.limit} 次自主请求，停下来了。看看进展，再发一条消息让它继续。`))
  $('live').hidden = !rows.length
  $('live').replaceChildren(...rows)
}
/** The steps of the shown project's members that wait for the person's word, to answer where they are shown. */
const teamPermits = (asks = []) => {
  const project = team.id
  return permitNodes(`project:${project}`, asks, (ask) => `成员 ${ask.agent} `, async (ask, choice) => {
    const data = await api(`/api/projects/${project}/asks/${encodeURIComponent(ask.id)}`, 'POST', { choice })
    if (team.id === project) team.data = data
  })
}
/** Takes a page of the shown project's chat: a message of the person's that is among its lines is on its way no more. */
function takeLines(lines) {
  for (const line of lines) {
    team.lines.set(line.id, line)
    const at = line.type === 'ask' && line.from === PERSON ? team.sending.findIndex((message) => message.text === line.text && (message.to ?? LEAD) === line.to) : -1
    if (at >= 0) team.sending.splice(at, 1)
  }
}
/**
 * Reads the project shown: what it is now, and the lines of its chat that came since those read, or its newest. One
 * read at a time; at most one more waits to start, and reads all that came meanwhile.
 */
function loadTeam() {
  return (team.next ??= team.run = team.run.then(async () => {
    team.next = undefined
    const id = team.id, last = Math.max(0, ...team.lines.keys())
    if (!id) return
    try {
      const [data, page] = await Promise.all([api(`/api/projects/${id}`), api(`/api/projects/${id}/lines${last ? `?after=${last}` : ''}`)])
      if (team.id !== id) return
      team.data = data
      takeLines(page.lines)
      if (!last) team.whole = !page.more
      else if (page.more) void loadTeam()
    } catch (error) {
      if (team.id === id) problem(error.message)
    }
    frame()
    render()
    renderProject()
  }))
}

/**
 * The line of the assistant's chat the pointer rests on: who said it and when shows above it once the pointer stayed on
 * it for a while, also as the chat is drawn anew under the pointer, and goes as soon as the pointer leaves it.
 */
let pointed
function point(id) {
  if (id === pointed) return
  pointed = id
  for (const said of timeline.querySelectorAll('.said')) said.classList.toggle('shown', said.dataset.id === id)
}
const DWELL = 2000, hover = { id: undefined, timer: undefined }
function rest(id) {
  if (id === hover.id) return
  clearTimeout(hover.timer)
  hover.id = id
  point()
  if (id) hover.timer = setTimeout(() => point(id), DWELL)
}
timeline.addEventListener('mouseover', (event) => rest(event.target.closest('.said:has(> .meta)')?.dataset.id))
timeline.addEventListener('mouseleave', () => rest())

// Copy uses the message source, including any folded text. Feedback is per answer.
const thumbUp = '<path d="M7.4 10 11 4.1c.9-1.5 3.2-.9 3.2 1v4H19c1.7 0 2.5 1.1 2.1 2.8l-1.7 7c-.3 1.2-1 1.8-2.2 1.8H10l-2.6-1.3zM4 10H3v9h1"/>'
const thumbDown = `<g transform="rotate(180 12 12)">${thumbUp}</g>`
const replyTools = el('div', 'reply-actions', `
  <button type="button" aria-label="复制" data-copy>${icon('<rect x="3.5" y="8.5" width="12" height="12" rx="2.7"/><path d="M8.5 8.5V6.2a2.7 2.7 0 0 1 2.7-2.7h6.6a2.7 2.7 0 0 1 2.7 2.7v6.6a2.7 2.7 0 0 1-2.7 2.7h-2.3"/>')}</button>
  <button type="button" aria-label="反馈" data-menu="feedback"></button>`)
replyTools.setAttribute('role', 'group')
replyTools.setAttribute('aria-label', '回复操作')
const feedback = replyFeedback({ api, el, icon, thumbUp, thumbDown })
const forkIcon = icon('<path d="M6 6v12m0-3c0-6 12 0 12-9"/><circle cx="6" cy="4" r="2"/><circle cx="6" cy="20" r="2"/><circle cx="18" cy="4" r="2"/>')
const dotsIcon = icon('<g fill="currentColor" stroke="none"><circle cx="4.5" cy="12" r="1.75"/><circle cx="12" cy="12" r="1.75"/><circle cx="19.5" cy="12" r="1.75"/></g>')
const replyIcon = icon('<path d="M9 5 4 10l5 5M4 10h9a6 6 0 0 1 6 6v3"/>')
// Select only assistant prose. Progress, neighbouring turns, attachments and
// the action bar cannot accidentally become part of a quoted passage.
function selectedReply() {
  const selection = getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return
  const range = selection.getRangeAt(0)
  const parent = range.commonAncestorContainer
  const bubble = (parent.nodeType === 1 ? parent : parent.parentElement)?.closest('.chat-answer > .said > .bubble, .transcript-reply > .said')
  const row = bubble?.closest('#timeline > .chat-answer, #transcript .transcript-reply')
  const source = row?.querySelector('[data-menu=explore]')?.dataset
  if (!source || scope) return
  const excerpt = selection.toString().trim()
  if (excerpt) return { row, ticket: source.ticket, id: source.reply, excerpt, range }
}
function pinReply(ticket, id, text, excerpt, explore = false) {
  if (excerpt?.length > 20_000) return problem('选段超过 20000 个字符，请缩短选段或引用整条回答。')
  more.follow = { ticket, explore, quote: { id, ...(excerpt ? { excerpt } : {}) }, preview: excerpt || flat(text) }
  more.level = undefined
  hideSelectionAsk()
  getSelection()?.removeAllRanges()
  renderMore()
  input.focus()
}
const selectionBar = el('div', 'selection-bar')
const selectionAsk = el('button', 'selection-ask', replyIcon + '接着问')
const selectionExplore = el('button', 'selection-explore', forkIcon + '独立探索')
selectionAsk.setAttribute('aria-label', '引用选中文字接着问')
selectionExplore.setAttribute('aria-label', '从选中文字独立探索')
selectionBar.append(selectionAsk, selectionExplore)
selectionBar.hidden = true
selectionBar.onmousedown = event => event.preventDefault()
document.body.append(selectionBar)
let selectionTimer
function hideSelectionAsk() {
  clearTimeout(selectionTimer)
  selectionBar.hidden = true
  selectionAsk.onclick = selectionExplore.onclick = null
}
document.addEventListener('selectionchange', () => {
  hideSelectionAsk()
  if (scope || getSelection()?.isCollapsed) return
  selectionTimer = setTimeout(() => {
    const selected = selectedReply()
    if (!selected || scope) return
    const rect = [...selected.range.getClientRects()].findLast(rect => rect.width && rect.height)
    const area = (view ? session : scroller).getBoundingClientRect()
    if (!rect || rect.bottom < area.top || rect.top > area.bottom) return
    selectionAsk.hidden = !!view || !selected.row.querySelector('.ask-again')
    selectionBar.hidden = false
    const { offsetHeight: height, offsetWidth: width } = selectionBar
    const below = rect.bottom + 9
    const top = below + height <= area.bottom ? below : rect.top - height - 9
    selectionBar.style.left = Math.max(8, Math.min(rect.right - width / 2, innerWidth - width - 8)) + 'px'
    selectionBar.style.top = Math.max(area.top, top) + 'px'
    const choose = explore => {
      if (selected.row.isConnected && !scope) pinReply(selected.ticket, selected.id, '', selected.excerpt, explore)
      hideSelectionAsk()
    }
    selectionAsk.onclick = () => choose(false)
    selectionExplore.onclick = () => choose(true)
  }, 160)
})
for (const box of [scroller, session]) box.addEventListener('scroll', hideSelectionAsk)
addEventListener('resize', hideSelectionAsk)
document.addEventListener('keydown', event => { if (event.key === 'Escape') hideSelectionAsk() })

function explorationMenu(bar, ticket, id, text) {
  const button = el('button', '', dotsIcon)
  button.type = 'button'
  button.setAttribute('aria-label', '更多')
  Object.assign(button.dataset, { menu: 'explore', ticket, reply: id })
  const menu = el('div', 'reply-menu explore-menu')
  menu.popover = 'auto'
  button.popoverTargetElement = menu
  const item = el('button', '', forkIcon + '<span>独立探索<small>从这条回答开始，保留原会话</small></span>')
  item.type = 'button'
  item.setAttribute('aria-label', '独立探索')
  menu.append(item)
  let excerpt
  menu.onbeforetoggle = event => {
    if (event.newState !== 'open') {
      button.removeAttribute('aria-expanded')
      return
    }
    button.setAttribute('aria-expanded', 'true')
    const selected = selectedReply()
    excerpt = selected?.row === bar.parentElement ? selected.excerpt : undefined
    item.querySelector('small').textContent = excerpt ? '从选中文字开始，保留原会话' : '从这条回答开始，保留原会话'
    hideSelectionAsk()
    const rect = button.getBoundingClientRect()
    const above = rect.top > 84 && rect.bottom + 84 > (bar.closest('.scroll')?.getBoundingClientRect().bottom ?? innerHeight)
    menu.style.left = Math.max(8, Math.min(rect.left - 4, innerWidth - 242)) + 'px'
    menu.style.top = above ? 'auto' : rect.bottom + 5 + 'px'
    menu.style.bottom = above ? innerHeight - rect.top + 5 + 'px' : 'auto'
  }
  item.onclick = () => {
    menu.hidePopover()
    pinReply(ticket, id, text, excerpt, true)
  }
  const time = bar.querySelector('time')
  if (time) time.before(button, menu)
  else bar.append(button, menu)
}

function questionBody(message) {
  const quote = message.quote
  if (!quote || (quote.exploration && quote.scope !== 'selection')) return userMessage(message.text)
  return `<span class="quoted-reply" data-source="${escape(quote.id)}" title="${escape(quote.preview)}">${escape(quote.preview || '引用的回答')}</span>` + userMessage(message.text)
}
function replyActions({ id, at, text, question, purpose, ticket: sourceTicket }, target, ticket, fresh = false, questionId) {
  const bar = replyTools.cloneNode(true)
  if (sourceTicket && purpose === 'reply') explorationMenu(bar, sourceTicket, id, text)
  if (ticket && purpose === 'reply' && sourceTicket === ticket.id) {
    const ask = el('button', 'ask-again', replyIcon + '接着问')
    ask.setAttribute('aria-label', '接着问')
    ask.dataset.ticket = ticket.id
    ask.onclick = () => {
      const selected = selectedReply()
      pinReply(ticket.id, id, text, selected?.row === bar.parentElement ? selected.excerpt : undefined)
    }
    bar.append(ask)
  }
  const copier = bar.querySelector('[data-copy]')
  const source = question ? [text, question].filter(Boolean).join('\n\n') : text
  copier.hidden = !source
  const original = copier.firstElementChild
  let reset
  copier.onclick = async () => {
    if (copier.ariaBusy === 'true') return
    copier.ariaBusy = 'true'
    clearTimeout(reset)
    try {
      await copy(source)
      copier.dataset.copy = 'done'
      copier.ariaLabel = '已复制'
      copier.innerHTML = icon('<path d="m5 12.5 4.5 4.5L19 7"/>')
    } catch {
      copier.dataset.copy = 'failed'
      copier.ariaLabel = '复制失败，请手动复制'
      copier.replaceChildren(original)
    } finally {
      copier.ariaBusy = 'false'
      reset = setTimeout(() => {
        copier.dataset.copy = ''
        copier.ariaLabel = '复制'
        copier.replaceChildren(original)
      }, copier.dataset.copy === 'done' ? 1600 : 3000)
    }
  }
  const date = new Date(at)
  if (at != null && Number.isFinite(date.getTime())) {
    const time = el('time', '', clock(at))
    time.dateTime = date.toISOString()
    time.title = moment(at)
    bar.append(time)
  }
  if (ticket) {
    bar.classList.add('chat-actions')
    bar.append(sessionLink(ticket, '进入会话', fresh, questionId))
  }
  // A mouse click should not leave a keyboard focus ring and a visible bar after Escape.
  bar.onmousedown = event => { if (event.button === 0 && event.target.closest('button')) event.preventDefault() }
  feedback.attach(bar, target)
  return bar
}
const hideReplyMenu = () => document.querySelector('.reply-menu:popover-open')?.hidePopover()
for (const box of [scroller, session]) box.addEventListener('scroll', hideReplyMenu)
addEventListener('resize', hideReplyMenu)

/** The HTTP deployment may lack the Clipboard API. Keep the user's draft and selection intact. */
async function copy(text, parent = document.body) {
  try {
    await navigator.clipboard.writeText(text)
    return
  } catch { /* Try copying a temporary selection in the active document or dialog. */ }
  const focus = document.activeElement, selection = getSelection()
  const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : undefined
  const field = Object.assign(document.createElement('textarea'), { value: text, readOnly: true })
  Object.assign(field.style, { position: 'fixed', top: '0', left: '0', opacity: 0 })
  parent.append(field)
  try {
    field.focus({ preventScroll: true })
    field.select()
    if (!document.execCommand('copy')) throw new Error()
  } catch {
    throw new Error(parent === document.body ? '复制失败，请手动复制' : '请选中安装命令，手动复制')
  } finally {
    field.remove()
    focus?.focus({ preventScroll: true })
    if (range && !focus?.matches('textarea, input')) {
      selection.removeAllRanges()
      selection.addRange(range)
    }
  }
}
// The menu of a line of the chat, under the right button of the mouse: copy what it says, go to the task it is of,
// or take it out of the chat. Where the person marked some text, or points at a link or an image, the browser's own
// menu comes instead. Taking a line out changes the chat alone: the task and what is remembered stay as they are.
const lineMenu = { box: undefined, bubble: undefined }
function closeLineMenu() {
  lineMenu.box?.remove()
  lineMenu.bubble?.classList.remove('picked')
  lineMenu.box = lineMenu.bubble = undefined
}
timeline.addEventListener('contextmenu', (event) => {
  const bubble = event.target.closest('.bubble'), id = bubble?.closest('[data-line]')?.dataset.line
  const entry = id && [...state.entries.values()].find((line) => line.id === id)
  if (!entry || String(getSelection()) || event.target.closest('a, img')) return
  event.preventDefault()
  closeLineMenu()
  const row = (label, run) => Object.assign(el('button', 'menu-row', `<span>${label}</span>`), { type: 'button', onclick: async () => {
    closeLineMenu()
    try { await run() } catch (error) { problem(error.message) }
  } })
  const box = el('div', 'line-menu')
  box.setAttribute('role', 'menu')
  box.append(row('复制消息内容', () => copy(entry.text)))
  // The task the line is of: for a message of the person's, the one that answered it.
  const ticket = entry.ticket ?? [...state.entries.values()].find((line) => line.replyTo === entry.id && line.ticket)?.ticket
  if (state.tickets.has(ticket)) box.append(row('进入对应会话', () => go(ticket)))
  box.append(row('从聊天中移除', async () => {
    await api(`/api/timeline/${encodeURIComponent(entry.id)}`, 'DELETE')
    for (const [seq, line] of state.entries) if (line.id === entry.id) state.entries.delete(seq)
    render()
  }))
  document.body.append(box)
  bubble.classList.add('picked')
  Object.assign(lineMenu, { box, bubble })
  // Where the pointer is, as far as the window has room for it.
  const { width, height } = box.getBoundingClientRect()
  box.style.left = `${Math.max(8, Math.min(event.clientX, innerWidth - width - 8))}px`
  box.style.top = `${Math.max(8, Math.min(event.clientY, innerHeight - height - 8))}px`
})
document.addEventListener('pointerdown', (event) => { if (lineMenu.box && !lineMenu.box.contains(event.target)) closeLineMenu() }, true)
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeLineMenu() })
scroller.addEventListener('scroll', closeLineMenu)
addEventListener('blur', closeLineMenu)
addEventListener('resize', closeLineMenu)

function explorationLink(source) {
  const label = el('button', 'follow-link exploration-link', `${forkIcon}<span>独立探索 · ${escape(source.title)}</span>${MARKS.next}`)
  return Object.assign(label, { type: 'button', title: `回到探索起点 · ${source.title}`, onclick: () => {
    const origin = state.tickets.get(source.ticket)
    if (origin) return enterTurn(origin, source.question)
    // Older tickets can fall outside the live list of 200 recent tasks.
    const here = view
    api(`/api/tickets/${source.ticket}/transcript`).then(page => {
      if (here !== view || scope) return
      if (page.items.length) return enterTurn({ id: source.ticket }, source.question)
      problem('原会话已不可用，仍可在这里继续探索。')
    }).catch(error => problem(error.message))
  } })
}

function followLink(ticket, questionId) {
  const label = el('button', 'follow-link', `${replyIcon}<span>接着*${escape(ticket.title)}</span>${MARKS.next}`)
  return Object.assign(label, { type: 'button', title: ticket.title, onclick: () => enterTurn(ticket, questionId) })
}

// A single disclosure per request. Inside it, public messages stay in sequence
// with the actions they describe. A tool row opens straight to inputs and output.
const runIcon = icon('<path d="m4 6 6 6-6 6m9 0h7"/>')
const findIcon = icon('<circle cx="10" cy="10" r="6.5"/><path d="m15 15 5 5"/>')
const editIcon = icon('<path d="m4 16 12-12 4 4-12 12H4zm10-10 4 4"/>')
const readIcon = icon('<path d="M5 3h10l4 4v14H5zM9 12h6m-6 4h6"/>')
const operationIcons = { bash: runIcon, web_search: findIcon, edit: editIcon, write: editIcon }
const pictureIcon = icon('<rect x="2.5" y="4" width="19" height="16" rx="3"/><circle cx="8" cy="9" r="1.5"/><path d="m3 17 5-4 3 2 5-5 5 6"/>')
function viewObservation(images, index) {
  const box = el('div', 'peek-box process-view', '<header><b>过程图片</b><button type="button" aria-label="关闭图片预览">×</button></header>'
    + '<div class="peek-body"></div><footer><button type="button">上一张</button><span aria-live="polite"></span><button type="button">下一张</button></footer>')
  const body = box.querySelector('.peek-body')
  const [close, prev, next] = box.querySelectorAll('button')
  function move(by) {
    index = (index + by + images.length) % images.length
    const { href, name } = images[index]
    box.querySelector('header b').textContent = name
    box.querySelector('span').textContent = `${index + 1} / ${images.length}`
    const image = Object.assign(el('img', 'file-image'), { alt: name })
    image.onerror = () => image.replaceWith(el('div', 'none', '暂时无法查看这张图片'))
    body.replaceChildren(image)
    image.src = href
  }
  prev.hidden = next.hidden = images.length === 1
  prev.onclick = () => move(-1)
  next.onclick = () => move(1)
  box.onkeydown = event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    move(event.key === 'ArrowLeft' ? -1 : 1)
  }
  move(0)
  close.onclick = overlay(box)
}

function observationStrip(calls, ticket) {
  const images = []
  for (const call of calls) {
    let path
    try { path = JSON.parse(call.args).path } catch { /* Legacy or shortened input. */ }
    const file = typeof path === 'string' && path.split(/[\\/]/).at(-1)
    for (const ref of (call.result ?? call).images) {
      if (!/^\d+\/\d+\/\d+$/.test(ref)) continue
      images.push({ name: file || `过程图片 ${images.length + 1}`, href: `/api/tickets/${ticket}/transcript/images/${ref}` })
    }
  }
  const strip = el('div', 'process-images')
  images.forEach(({ name, href }, index) => {
    const button = Object.assign(el('button'), { type: 'button', title: name, onclick: () => viewObservation(images, index) })
    button.setAttribute('aria-label', `放大第 ${index + 1} 张图像，${name}`)
    const thumb = Object.assign(el('img'), { alt: name, loading: 'lazy', decoding: 'async' })
    thumb.onerror = () => thumb.replaceWith(el('span', '', '预览不可用'))
    thumb.src = href + '?thumbnail'
    button.append(thumb)
    strip.append(button)
  })
  return strip
}

function actionGroup(group, { opened, live, ticket }) {
  const { tool, calls, key } = group
  const pictures = group.kind === 'images'
  const mark = pictures ? pictureIcon : calls.some(c => c.tool === 'edit' || c.tool === 'write') ? editIcon : operationIcons[tool] ?? readIcon
  const label = actionLabel(group, live, TOOLS[tool] ?? tool)
  const node = el('details', 'process-action')
  const summary = el('summary', '', mark + `<span>${escape(label)}</span>`)
  if (calls.some(c => c.error || c.result?.error)) summary.classList.add('failed')
  node.append(summary)
  // Do not add large terminal outputs to the DOM until explicitly requested.
  const reveal = () => {
    if (node.childElementCount > 1) return
    if (pictures) node.append(observationStrip(calls, ticket))
    const content = el('div', 'process-output')
    for (const call of calls) {
      const result = call.kind === 'result' ? call : call.result
      if (pictures && call.tool === 'read' && !result?.text?.replaceAll('[图片]', '').trim()) continue
      let command
      try { command = JSON.parse(call.args).command } catch {}
      const input = typeof command === 'string' ? '$ ' + command : call.args && pretty(call.args)
      const pre = el('pre', 'term')
      if (input) pre.append(el('b', '', escape(input)))
      if (result) pre.append(document.createTextNode((input ? '\n' : '') + (result.error ? '出错 · ' : '') + (result.text || '没有输出')))
      else pre.append(document.createTextNode((input ? '\n' : '') + (live ? '等待返回' : '没有输出记录')))
      content.append(pre)
    }
    if (content.childElementCount) node.append(content)
  }
  node.open = opened.has(key)
  if (node.open) reveal()
  node.ontoggle = () => {
    if (!node.isConnected) return
    if (node.open) { opened.add(key); reveal() }
    else opened.delete(key)
  }
  return node
}

function processBody(data) {
  const body = el('div', 'process-list')
  if (data.error) {
    const retry = el('button', 'process-retry', '重新加载')
    retry.type = 'button'
    retry.onclick = data.refresh
    body.append('暂时无法读取这次过程。', retry)
    return body
  }
  const { round, live } = data
  if (data.loading && !round) { body.textContent = '正在读取过程…'; return body }
  if (round) {
    for (const group of activityGroups(round.steps)) {
      if (group.calls) body.append(actionGroup(group, data))
      else body.append(el('div', 'process-note md', markdown(group.text)))
    }
  }
  if (live) {
    const activeCall = round?.steps.some(step => step.kind === 'call' && !step.result)
    if (!activeCall && data.now) body.append(el('div', 'process-now', escape(data.now)))
    else if (!body.childElementCount) body.textContent = '正在准备…'
  } else if (!body.childElementCount) {
    body.textContent = round?.answers.length ? '直接回答，未调用工具。' : '没有可显示的中间步骤。'
  }
  return body
}

// Main chat is quiet by default. Read a transcript only on explicit expansion,
// and only keep it while that question is expanded.
const openProcesses = new Map()
function watchProcess(key, ticket, question, live) {
  const data = { live, ticket: ticket?.id, opened: new Set(), loading: false }
  const cursor = {}
  const current = () => openProcesses.get(key) === data
  openProcesses.set(key, data)
  data.refresh = async () => {
    if (!current()) return
    if (data.loading) { data.again = true; return }
    data.error = false
    data.loading = true
    if (!data.round) data.paint?.()
    try {
      data.round = ticket && await readTurn(question.id, (before, after) => {
        const query = after != null ? '?after=' + after : before != null ? '?before=' + before : ''
        return api(`/api/tickets/${ticket.id}/transcript${query}`)
      }, current, live, cursor)
    } catch { data.error = true }
    finally {
      data.loading = false
      if (current()) {
        data.paint()
        if (data.again) { data.again = false; void data.refresh() }
      }
    }
  }
  return data
}

function processHeader(label, running = false) {
  const panel = el('div', 'turn-process')
  const head = el('div', 'process-head')
  const button = el('button', 'process-toggle' + (running ? ' running' : ''), `<span>${escape(label)}</span>${MARKS.next}`)
  button.type = 'button'
  if (running) button.firstChild.setAttribute('role', 'status')
  head.append(button)
  panel.append(head)
  return { panel, head, button }
}
function mainProcess(ticket, question, entry, link, status) {
  const live = !entry && ticket.state.startsWith('working')
  const key = JSON.stringify([ticket?.id, question.id, entry?.id, live])
  const { panel, head, button } = processHeader(status?.label ?? elapsedLabel(question.at, entry.at), status?.running)
  panel.dataset.process = key
  if (live && status.progress?.id === question.id && status.progress?.text) {
    panel.prepend(el('div', 'process-intro md', markdown(status.progress.text)))
  }
  if (entry && question.quote?.exploration) head.append(explorationLink(question.quote.exploration))
  else if (link) head.append(followLink(ticket, question.id))
  if (!entry && ticket) head.append(sessionLink(ticket, '进入会话', false, question.id))
  function paint(target = panel) {
    if (!target) return
    const data = openProcesses.get(key)
    target.querySelector('.process-toggle').setAttribute('aria-expanded', String(!!data))
    target.querySelector('.process-list')?.remove()
    if (data) target.append(processBody(data))
  }
  button.onclick = () => {
    if (openProcesses.delete(key)) paint()
    else {
      const data = watchProcess(key, ticket, question, live)
      data.now = status?.detail
      data.paint = () => paint(timeline.querySelector(`[data-process="${CSS.escape(key)}"]`))
      void data.refresh()
    }
  }
  const expanded = openProcesses.get(key)
  if (expanded) expanded.now = status?.detail
  paint()
  return panel
}

function chatNodes() {
  const nodes = []
  let lastDay
  const turns = chatTurns(state.entries.values(), state.tickets)
  for (const turn of turns) {
    const { question, lines } = turn
    const ticket = state.tickets.get(turn.ticket)
    const date = day((question ?? lines[0]).at)
    if (date !== lastDay) nodes.push(el('div', 'day', (lastDay = date)))
    if (question) {
      const row = el('div', 'row user')
      row.dataset.line = question.id
      const said = el('div', `said${question.id === pointed ? ' shown' : ''}`)
      said.dataset.id = question.id
      said.append(el('div', 'meta', `<span><b>${escape(account.person?.name ?? '')}</b>${moment(question.at)}</span>`),
        el('div', 'bubble', questionBody(question)))
      row.append(said)
      if (question.machine) row.append(el('div', 'step-tag', `指定设备：${escape(placeTitle(question.machine))}`))
      if (question.files?.length) row.append(sentFiles(question.files))
      nodes.push(row)
    }
    for (const entry of lines) {
      if (entry.kind === 'unhandled') {
        nodes.push(el('div', 'note', '这条消息没有被处理。助手暂时不可用，请稍后再发一次。'))
        continue
      }
      const task = state.tickets.get(entry.ticket ?? turn.ticket)
      const row = el('div', 'row agent'), said = el('div', `said${entry.id === pointed ? ' shown' : ''}`)
      row.dataset.line = entry.id
      said.dataset.id = entry.id
      if (question && entry.purpose === 'reply') {
        const linked = !!question.quote?.exploration || (turn.link && task === ticket)
        if (linked) {
          row.classList.add('continued')
          row.tabIndex = -1 // A tap also reveals the source on touch screens.
        }
        row.append(mainProcess(task, question, entry, linked))
      }
      const bubble = el('div', 'bubble md', entry.purpose === 'reply' ? answerMarkdown(entry.text) : markdown(entry.text))
      if (task && !question) bubble.prepend(conversationLink(task))
      said.append(bubble)
      row.append(said)
      if (entry.files?.length) row.append(artifactCard(deliveries(entry.files), preview, sizeText))
      if (task && turn.clarification === entry.id) {
        said.classList.add('clarify')
        const respond = el('button', '', '回答这个问题')
        respond.onclick = () => ask({ title: task.title, text: entry.text, draft: '', label: '发送回答', inputLabel: '你的回答',
          run: async (text) => {
            if (!text) throw new Error('请填写回答')
            if (state.tickets.get(task.id)?.question !== entry.text) throw new Error('这个问题已更新，请查看最新消息。')
            await api('/api/messages', 'POST', { id: uuid(), text, ticket: task.id, inChat: true })
          } })
        const actions = el('div', 'clarify-actions')
        actions.append(respond, sessionLink(task, '查看过程'))
        said.append(actions)
      } else if (entry.purpose !== 'acknowledgement') {
        const more = spreader(entry, bubble, LONG_RESULT)
        if (more.length) { const foot = el('div', 'said-foot'); foot.append(...more); said.append(foot) }
        row.classList.add('chat-answer')
        if (task && question && !entry.files?.length && entry.text.length <= 24 && !entry.text.includes('\n')) row.classList.add('brief')
        const actions = replyActions(entry, 'message:' + entry.id, task, turn.update === entry.id && unread(task), question?.id)
        row.append(actions)
      }
      nodes.push(row)
    }
    if (turn.waiting) nodes.push(pendingAnswer(ticket, question))
    else if (question && !ticket && !lines.length && routing.has(question.id)) nodes.push(routingStatus('正在处理'))
  }
  for (const { text, follow } of state.pending) {
    const body = questionBody({ text, quote: follow && (!follow.explore || follow.quote.excerpt) && { id: follow.quote.id, preview: follow.preview } })
    nodes.push(el('div', 'row user pending', `<div class="bubble">${body}</div>`), routingStatus('正在发送'))
  }
  return nodes
}
// When several questions are active, cycle through them in reading order.
const runningJump = Object.assign(el('button', 'running-jump'), { type: 'button', hidden: true, title: '定位下一条正在处理的问题' })
$('composer').append(runningJump)
let lastRunning
runningJump.onclick = () => {
  const rows = [...timeline.querySelectorAll('[data-running]')]
  if (!rows.length) return
  const next = rows[(rows.findIndex(node => node.dataset.running === lastRunning) + 1) % rows.length]
  lastRunning = next.dataset.running
  lineAt(lastRunning)?.scrollIntoView({ block: 'center' })
  if (!matchMedia('(prefers-reduced-motion: reduce)').matches) next.animate([{ opacity: .4 }, { opacity: 1 }], 420)
}

const newReplies = new Set()
const replyJump = Object.assign(el('button', 'reply-jump'), { type: 'button', hidden: true })
$('composer').append(replyJump)
const lineAt = id => timeline.querySelector(`[data-line="${CSS.escape(id)}"]`)
function focusReply(row) {
  scroller.scrollTop += row.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 16
}
function showNewReplies() {
  if (scope || view) { replyJump.hidden = true; return }
  const bounds = scroller.getBoundingClientRect()
  for (const id of newReplies) {
    const rect = lineAt(id)?.getBoundingClientRect()
    if (!rect || (rect.top >= bounds.top && rect.top < bounds.bottom - 32)) newReplies.delete(id)
  }
  replyJump.hidden = !newReplies.size
  if (newReplies.size) replyJump.textContent = `${newReplies.size} 条新回复 · 查看`
}
replyJump.onclick = () => {
  const id = newReplies.values().next().value
  if (!id) return
  const row = lineAt(id)
  row?.scrollIntoView({ block: 'center' })
  row?.animate([{ opacity: .4 }, { opacity: 1 }], { duration: 500 })
  newReplies.delete(id)
  showNewReplies()
}
// Keep unchanged answers mounted across live progress events. Replacing the whole
// timeline clears a text selection or keyboard focus even on an unrelated reply.
function drawChat(empty, nodes) {
  const answers = new Map([...timeline.querySelectorAll(':scope > .chat-answer, :scope > .pending-answer')].map(row => [row.dataset.line, row]))
  let last = empty
  for (const node of nodes) {
    const old = answers.get(node.dataset.line)
    if (old?.parentNode === timeline && (old.isEqualNode(node) || old.querySelector('.explore-menu:popover-open'))) {
      answers.delete(node.dataset.line)
      while (last.nextSibling !== old) last.nextSibling.remove()
      last = old
    } else {
      last.after(node)
      last = node
    }
  }
  while (last.nextSibling) last.nextSibling.remove()
}

function render(paging = false) {
  const stick = near(scroller)
  const edge = scroller.getBoundingClientRect().top
  const anchor = !paging && !view && !stick && [...timeline.querySelectorAll('[data-line]')].find(node => node.getBoundingClientRect().bottom > edge)
  const top = anchor && anchor.getBoundingClientRect().top
  // A conversation of the person's own is theirs to remove.
  const retry = $('memory-retry'), issue = state.tickets.get(view)?.memoryIssue
  $('memory-review').hidden = !!issue || !state.tickets.get(view)?.memoryProposal
  retry.hidden = !issue
  retry.textContent = issue === 'stale' ? '摘要过期 · 补写' : '摘要缺失 · 补写'
  $('session-remove').hidden = !state.tickets.has(view)
  // A project's chat is its team's.
  const project = state.projects.get(scope), nodes = project ? groupNodes() : chatNodes()
  timeline.classList.toggle('group', !!project)
  const empty = $('empty')
  // An empty chat says what it is for: the assistant's own, or a project's once it was read.
  empty.hidden = nodes.length > 0 || (!!project && !team.data) || (!scope && [...state.tickets.values()].some((ticket) => ticket.asks?.length))
  const about = project ? '把研究问题发给团队。随时展开研究树，查看进展和依据。' : ''
  empty.querySelector('h1').textContent = project ? project.name : BEGINNING
  Object.assign(empty.querySelector('p'), { textContent: about, hidden: !about })
  const lastRow = project && stick && !paging && nodes.at(-1)
  const arriving = lastRow && lastRow.hasAttribute('data-public-reply') && !lineAt(lastRow.dataset.line)
  if (project) timeline.replaceChildren(empty, ...nodes)
  else drawChat(empty, nodes)
  for (const key of openProcesses.keys()) {
    if (scope || view || !timeline.querySelector(`[data-process="${CSS.escape(key)}"]`)) openProcesses.delete(key)
  }
  const running = view || scope ? 0 : timeline.querySelectorAll('[data-running]').length
  runningJump.hidden = running < 2
  if (running >= 2) runningJump.textContent = `${running} 项进行中`
  updateGuide(!scope && !view)
  settle(!view && !scope && !empty.hidden)
  // Who the chat is with is at work: the assistant. Who of a project's team is at work stands under its chat by name.
  $('typing').hidden = !!project || !!running || !state.activity.get('router')?.working || !!timeline.querySelector('.routing-status')
  renderMembers()
  renderLive()
  const focus = $('focus-title')
  focus.hidden = !view || !!scope
  focus.textContent = view === NEW ? '单独讨论' : state.tickets.get(view)?.title ?? ''
  updateRail()
  const open = [...state.tickets.values()].filter((ticket) => ticket.asks?.length || ticket.working || ['working', 'working/queued', 'person/answer'].includes(ticket.state)).length
  for (const [id, count] of [['tasks-count', open], ['projects-count', [...state.projects.values()].filter((each) => each.working).length]]) Object.assign($(id), { hidden: !count, textContent: String(count) })
  renderSessions()
  if (panel === 'projects') renderBoard()
  renderTree()
  if (view) renderTalk()
  if (pendingPermit && !pendingPermit.request.isConnected) pendingPermit.node.close()
  for (const [key, request] of permits) if (!request.isConnected) permits.delete(key)
  if (view) { replyJump.hidden = true; return }
  if (stick) {
    scroller.scrollTop = scroller.scrollHeight
    // A new report can span several screens. Start at its heading, and leave readers of older lines in place.
    if (arriving && lastRow.getBoundingClientRect().top < edge) focusReply(lastRow)
  } else if (anchor) scroller.scrollTop += (lineAt(anchor.dataset.line)?.getBoundingClientRect().top ?? top) - top
  $('jump').hidden = near(scroller)
  showNewReplies()
}

/** What the chat with the assistant says before anything was said in it, as the page came. */
const BEGINNING = $('empty').querySelector('h1').textContent
/**
 * Puts the box where it belongs: in the middle, under the one line, while nothing was said in the chat with the
 * assistant, and below what was said otherwise. With the first message it glides down from the middle.
 */
function settle(blank) {
  const agent = whose()
  $('composer').hidden = !!agent && (agent.startsWith('@') || !!team.data?.archived.includes(agent) || !!face(agent).once)
  const talk = $('talk'), box = $('composer'), began = !blank && !view && !scope && talk.classList.contains('blank'), from = box.getBoundingClientRect().top
  talk.classList.toggle('blank', blank)
  if (blank) showSilk(talk)
  if (began && !matchMedia('(prefers-reduced-motion: reduce)').matches) box.animate([{ transform: `translateY(${from - box.getBoundingClientRect().top}px)` }, { transform: 'none' }], { duration: 280, easing: 'cubic-bezier(.2, .7, .2, 1)' })
}
function updateRail() {
  const home = !view && !scope && !panel
  $('turn-guide').inert = panel === 'projects' || panel === 'machines'
  $('to-router').title = home ? 'ScienceLab · 近期工作' : '回到 ScienceLab 主对话'
  $('to-router').classList.toggle('on', !scope && !['projects', 'machines'].includes(panel))
  document.querySelector('[data-panel="projects"]').classList.toggle('on', panel === 'projects' || (!!scope && panel !== 'machines'))
}
function recent(open) {
  $('recent').hidden = !open
  $('to-router').setAttribute('aria-expanded', String(open))
  if (open) renderSessions()
}
function renderSessions() {
  if ($('recent').hidden) return
  const rows = [...state.tickets.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((ticket) => {
    const [status, tone] = ticket.asks?.length ? ['待授权', 'warn'] : awaits(ticket) ? ['等待设备', 'warn'] : STATES[ticket.state] ?? [ticket.state, '']
    return { id: ticket.id, title: ticket.title, status, tone, unread: unread(ticket) }
  })
  const now = JSON.stringify(rows)
  if (now === renderSessions.shown) return
  renderSessions.shown = now
  $('sessions').replaceChildren(...(rows.length ? rows.map((row) => {
    const button = el('button', 'side-row', `${row.unread ? '<i class="new-update" aria-label="会话有新进展"></i>' : ''}<span>${escape(row.title)}</span><small class="chip ${row.tone}">${escape(row.status)}</small>`)
    return Object.assign(button, { type: 'button', title: row.title, onclick: () => go(row.id) })
  }) : [el('p', '', '还没有需要跟进的工作')]))
}
/** How long ago something was, in words. */
function ago(at) {
  const minutes = Math.max(0, (Date.now() - Date.parse(at)) / 60_000)
  const [count, unit] = minutes < 1 ? [] : minutes < 60 ? [minutes, '分钟'] : minutes < 1440 ? [minutes / 60, '小时'] : minutes < 43_200 ? [minutes / 1440, '天']
    : minutes < 525_600 ? [minutes / 43_200, '个月'] : [minutes / 525_600, '年']
  return unit ? `${Math.floor(count)} ${unit}前` : '刚刚'
}
// The projects, in the chat's place: the way to a new one, then each as a card that leads to it. `query` is what the
// person looks for among them.
const board = { query: '' }
/** Draws the cards: the project that last moved first, and of those the person looks for only the ones whose name has it. */
function renderBoard() {
  projectCards([...state.projects.values()], board.query, {
    create: newProject, open: id => go(undefined, id),
    place: placeTitle, ago, flat, folder: MARKS.folder,
  })
}
$('project-search').oninput = (event) => { board.query = event.target.value; renderBoard() }
// The panels beside the chat, and the pages in its place: one is open at a time, and each is drawn when it opens.
const PANELS = { account: loadAccount, projects: renderBoard, machines: loadMachines, preview: () => loadPreview(), project: () => loadProject() }
let panel
function show(name) {
  // A panel takes its width from what is beside it: what was read to its end stays at its end.
  const box = view ? session : scroller, end = near(box)
  if (panel === 'preview' && name !== 'preview') {
    $('preview').replaceChildren()
    if (!name && made.opener?.isConnected) made.opener.focus({ preventScroll: true })
    made.opener = undefined
    made.files = []
  }
  panel = name
  $('tree-tip').hidden = true
  recent(false)
  for (const key of Object.keys(PANELS)) {
    $(`panel-${key}`).hidden = key !== name
    document.querySelector(`[data-panel="${key}"]`)?.classList.toggle('on', key === name)
  }
  updateRail()
  if (end) box.scrollTop = box.scrollHeight
  if (name) void PANELS[name]()
}
for (const button of document.querySelectorAll('[data-panel]')) button.onclick = () => show(panel === button.dataset.panel ? undefined : button.dataset.panel)
for (const button of document.querySelectorAll('[data-close]')) button.onclick = () => show()

/** The sign-in ended, here or from another browser: the browser signs in again. */
const leave = () => location.replace('/sign-in')
/**
 * A request to the service. What lets agents into the person's machines, and what changes how they sign in, is refused
 * to whoever did not show lately that it is them: they are asked to, and then it is asked again.
 */
async function reach(path, init) {
  const response = await fetch(path, init)
  if (response.status === 401) leave()
  if (response.status !== 403 || !(await response.clone().json().catch(() => ({}))).confirm) return response
  await confirmSelf()
  return fetch(path, init)
}
/** A request to the service that answers JSON; what it refuses is thrown in its words. */
async function api(path, method = 'GET', body) {
  const response = await reach(path, { method, ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) })
  const value = await response.json()
  if (!response.ok) throw new Error(value.error ?? response.statusText)
  return value
}

function take(entry) {
  state.last = Math.max(state.last, entry.seq)
  // A line that was taken out of the chat, here or from another browser: it is no longer shown.
  if (entry.kind === 'gone') {
    newReplies.delete(entry.id)
    for (const [seq, line] of state.entries) if (line.id === entry.id) state.entries.delete(seq)
    return
  }
  state.entries.set(entry.seq, entry)
  state.first = Math.min(state.first ?? entry.seq, entry.seq)
  if (entry.kind === 'user') {
    const at = state.pending.findIndex((message) => message.text === entry.text && !!message.follow?.explore === !!entry.quote?.exploration && message.follow?.ticket === (entry.quote?.exploration?.ticket ?? entry.ticket) && message.follow?.quote.id === entry.quote?.id)
    if (at >= 0) state.pending.splice(at, 1)
  }
}
/** Reads a page of the chat with the assistant, from its end or from before the earliest line read. */
async function page(before) {
  const { entries } = await (await fetch(`/api/timeline${before ? `?before=${before}` : ''}`)).json()
  entries.forEach(take)
  if (entries.length < 50) state.whole = true
}

// A message's id. crypto.randomUUID exists only on pages served over https or from localhost, and this page is
// also served over plain http from an address in the local network: random bytes are there everywhere.
function uuid() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/**
 * Sends what was written, with what was added: to the assistant, in a task's conversation to its worker, or in a
 * project to its lead, or to the member whose conversation is shown or whose name the message begins with after an @.
 */
async function send(text) {
  const here = view, project = scope, member = whose(), named = project && !member ? addressed(text) : undefined
  const to = project ? member ?? named?.to ?? LEAD : undefined, ticket = project || here === NEW ? undefined : here
  // The message takes along what was added, and to the assistant the machine chosen: the menu's 添加 is empty for the next one.
  const { machine, files, follow } = more
  const exploring = !project && follow?.explore
  if ($('status').textContent.startsWith('没有发出去')) problem()
  const citation = project && !here ? projectQuote : undefined
  if (citation) setProjectQuote()
  const sending = { text: (named?.text ?? text) + (citation ? '\n\n' + citation : ''), files, follow, ...(to && (to !== LEAD || named) ? { to } : {}) }
  // It shows at once as one on its way, where it was written: in a chat until the chat has it, in a conversation until the service does.
  const list = here ? transcript.sending : project ? team.sending : state.pending
  more.files = []
  more.follow = undefined
  renderMore()
  list.push(sending)
  const box = here ? session : scroller
  render()
  box.scrollTop = box.scrollHeight
  let failed
  try {
    // A file still on its way is waited for.
    await Promise.all(files.map((file) => file.sent))
    const lost = files.find((file) => !file.id)
    if (lost) throw new Error(`“${lost.name}”没有传上去${lost.failed ? `（${lost.failed}）` : ''}`)
    const message = { id: uuid(), text: sending.text, ...(files.length ? { files: files.map((file) => file.id) } : {}) }
    const sent = project ? await api(`/api/projects/${project}/messages`, 'POST', { ...message, ...(sending.to ? { to } : {}) })
      : exploring ? await api('/api/explorations', 'POST', { ...message, source: { ticket: follow.ticket, ...follow.quote },
        ...(here ? { session: true } : {}), ...(machine ? { machine } : {}) })
      : await api('/api/messages', 'POST', { ...message, ...(follow ? { ticket: follow.ticket, inChat: true, quote: follow.quote } : ticket ? { ticket } : { ...(here === NEW ? { session: true } : {}), ...(machine ? { machine } : {}) }) })
    for (const file of files) if (file.url) URL.revokeObjectURL(file.url)
    // The first message of a conversation began its task: the page goes on in that task's conversation, where the message waits for its worker.
    if (here && (here === NEW || exploring) && view === here && !project) go(sent.ticket)
    else if (project) await loadTeam()
    else if (ticket && ticket === view) await loadTranscript('after')
  } catch (error) {
    failed = error.message
  }
  // The assistant's chat tells when it has the message. A chat or a conversation that was left meanwhile has forgotten what was on its way.
  if ((failed || list !== state.pending) && list.includes(sending)) list.splice(list.indexOf(sending), 1)
  if (failed) {
    problem(`没有发出去：${failed}`)
    // What the day cost may be why: the account's panel, where it is open, shows the day as it is now.
    if (panel === 'account') void api('/api/usage').then(showUsage, () => {})
    // The text is back in the box it was written in, with the files that got to the service: the send button follows the text.
    const kept = files.filter((file) => file.id)
    if (here === view && project === scope) {
      input.value = text
      more.follow = follow
      if (citation) setProjectQuote(citation)
      more.files = [...kept, ...more.files].slice(0, FILES)
      renderMore()
    } else drafts.set(keyOf(here, project), { text, files: kept, follow, citation })
  }
  render()
}
// A member may also be called 负责人. A slash cannot occur in a member name.
function mentionName(name) {
  const lead = face(LEAD).name
  return name === LEAD ? lead : name === lead ? lead + '/成员' : name
}
function recipients() {
  return [{ name: LEAD, brief: '统筹项目与团队' }, ...(team.data?.members ?? [])]
}
/** Only a leading mention addresses the message. Keep the recipient out of the request text. */
function addressed(text) {
  if (!text.startsWith('@')) return
  const match = recipients().map(({ name }) => ({ to: name, prefix: '@' + mentionName(name) }))
    .filter(({ prefix }) => text.startsWith(prefix) && (text.length === prefix.length || /[\s,，:：]/.test(text[prefix.length])))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0]
  if (match) return { to: match.to, text: text.slice(match.prefix.length).replace(/^[\s,，:：]+/, '').trim() }
}
// The reference travels as readable text only after the user sends the draft.
let projectQuote
function setProjectQuote(text) {
  projectQuote = text
  const bar = $('project-quote')
  bar.hidden = !text
  bar.title = text || ''
  bar.firstChild.textContent = bar.title.replace(/ · 成果 [a-f0-9]{32,}/, '')
}
function citeProject(source, excerpt = '') {
  const text = flat(excerpt)
  const clipped = Array.from(text).slice(0, 600).join('')
  setProjectQuote(`引用「${source}」${text ? ' ' + clipped + (text !== clipped ? '…' : '') : ''}`)
  input.focus()
}
$('project-quote').lastChild.onclick = () => { setProjectQuote(); input.focus() }
function mention(name) {
  const prefix = `@${mentionName(name)} `
  input.value = prefix + (addressed(input.value)?.text ?? input.value.replace(/^@\S*\s*$/, ''))
  renderMention()
  input.focus()
}
function renderMention(all = false) {
  const begun = scope && !view ? all ? '' : /^@(\S*)$/.exec(input.value)?.[1] : undefined
  const members = begun === undefined ? [] : recipients().filter(m => !m.once && !m.unavailable && mentionName(m.name).startsWith(begun))
  const menu = $('mention')
  menu.hidden = !all && !members.length
  $('project-at').setAttribute('aria-expanded', String(!menu.hidden))
  menu.replaceChildren(...members.map((member, index) => Object.assign(el('button', index ? '' : 'on', `${avatar(face(member.name), true)}<span>${escape(mentionName(member.name))}</span><i>${escape(member.brief.replace(/\s+/g, ' ').slice(0, 40))}</i>`),
    { type: 'button', onclick: () => mention(member.name) })))
  if (all) menu.append(studyLink('管理团队', () => { dismissMention(); researchView('team') }))
  return members[0]?.name
}
$('project-at').onclick = () => {
  if ($('mention').hidden) renderMention(true)
  else dismissMention()
}
function dismissMention() {
  $('mention').hidden = true
  $('project-at').setAttribute('aria-expanded', 'false')
}
document.addEventListener('pointerdown', e => { if (!e.target.closest('#mention,#project-at,#input')) dismissMention() })
$('composer').addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('mention').hidden) { dismissMention(); input.focus() }
})
function problem(text) {
  $('status').textContent = text ?? ''
  $('status').hidden = !text
}

function listen() {
  const events = new EventSource(`/api/events?after=${state.last}`)
  events.addEventListener('entry', (event) => {
    const entry = JSON.parse(event.data)
    if (entry.kind === 'user' && !entry.ticket && entry.seq > state.last) routing.add(entry.id)
    if (entry.replyTo || entry.kind === 'gone') routing.delete(entry.replyTo ?? entry.id)
    if (entry.purpose === 'reply' && entry.seq > state.last && (!view || view !== entry.ticket)) newReplies.add(entry.id)
    take(entry)
    render()
  })
  events.addEventListener('tickets', (event) => {
    const had = state.tickets.has(view)
    state.tickets = new Map(JSON.parse(event.data).map((ticket) => [ticket.id, ticket]))
    state.known = true
    if (routing.size) for (const ticket of state.tickets.values()) {
      routing.delete(ticket.origin)
      routing.delete(ticket.current)
    }
    if (more.follow) renderMore()
    // A task that was removed, here or from another browser, leaves no conversation to show.
    if (had && !state.tickets.has(view)) return go()
    render()
    if (had) void loadTranscript('after')
  })
  events.addEventListener('machines', () => { void loadMachines() })
  events.addEventListener('projects', (event) => {
    state.projects = new Map(JSON.parse(event.data).map((project) => [project.id, project]))
    // A project that was removed, here or from another browser, leaves nothing to show.
    if (scope && !state.projects.has(scope)) return go()
    frame()
    render()
  })
  // Something of a project changed: a request, an answer, its team, a step that waits for the person. The one shown is read again.
  events.addEventListener('project', (event) => {
    if (JSON.parse(event.data).project !== scope) return
    void loadTeam()
    if (whose()) void loadTranscript('after')
  })
  events.addEventListener('activity', (event) => {
    const notice = JSON.parse(event.data)
    if (notice.agent) state.activity.set(`${notice.session}/${notice.agent}`, notice)
    else {
      // A short first action may last only milliseconds. Keep its introduction
      // visible for this question until a new public update or the end of work.
      if (notice.working && !notice.progress) notice.progress = state.activity.get(notice.session)?.progress
      state.activity.set(notice.session, notice)
      if (notice.session === 'router' && !notice.working) routing.clear()
      // A ticket, or a project, whose work rests has no agent at work either.
      if (!notice.working) for (const key of [...state.activity.keys()]) if (key.startsWith(`${notice.session}/`)) state.activity.delete(key)
    }
    render()
    for (const data of openProcesses.values()) if (data.live && data.ticket === notice.session) void data.refresh()
    // What the agent whose conversation is shown just did is read as it comes: a ticket's worker, or one of a project's team.
    if (view && (notice.session === view && !notice.agent || notice.session === `project:${scope}` && notice.agent === whose())) void loadTranscript('after')
  })
  events.addEventListener('problem', (event) => problem(JSON.parse(event.data).message))
  events.onopen = () => problem()
  events.onerror = () => {
    problem('连接中断，正在重连…')
    // A stream ends when its sign-in does.
    void fetch('/api/me').then((response) => { if (response.status === 401) leave() }, () => {})
  }
}

/** Reads what was said before the earliest line read of the chat shown, the assistant's or a project's, and stays where the person reads. */
async function older() {
  const first = scope ? Math.min(...team.lines.keys()) : state.first, id = scope
  if (view || !Number.isFinite(first) || (scope ? team.whole : state.whole) || older.busy) return
  older.busy = true
  try {
    if (!id) await page(first)
    else {
      const { lines, more } = await api(`/api/projects/${id}/lines?before=${first}`)
      if (team.id === id) { takeLines(lines); team.whole = !more }
    }
  } catch (error) {
    problem(error.message)
  }
  older.busy = false
  if (view || id !== scope) return
  const height = scroller.scrollHeight
  render(true)
  scroller.scrollTop += scroller.scrollHeight - height
}

function inputChanged() {
  $('input').toggleAttribute('data-empty', !input.value)
  $('send').disabled = !input.value.trim()
  renderMention()
  if (!$('more-menu').hidden) openMore(false)
}
// Pick a project member before sending. Leave composing keys and Shift+Enter to the editor.
$('input').addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229 || (event.key !== 'Tab' && event.key !== 'Enter')) return
  const first = renderMention()
  if (!first && (event.key !== 'Enter' || event.shiftKey)) return
  event.preventDefault()
  event.stopPropagation()
  if (first) mention(first)
  else $('composer').requestSubmit()
}, true)
$('composer').addEventListener('submit', event => {
  event.preventDefault()
  const text = input.value.trim()
  if (!text) return
  if (scope && !view && addressed(text)?.text === '') {
    problem('请在成员名后输入消息。')
    return
  }
  input.value = ''
  void send(text)
})
scroller.addEventListener('scroll', () => {
  $('jump').hidden = near(scroller)
  if (newReplies.size) showNewReplies()
  if (scroller.scrollTop < 40) void older()
})
session.addEventListener('scroll', () => {
  $('jump').hidden = near(session)
  if (near(session) && state.tickets.has(view)) markRead(state.tickets.get(view))
})
$('jump').onclick = () => { const box = view ? session : scroller; box.scrollTop = box.scrollHeight }

// The page, the project picker and the composer share the server's list.
let machines = { devices: [], cloud: false }
const ICONS = {
  cloud: icon('<path d="M7 18a4 4 0 0 1-.6-7.96A6 6 0 0 1 18 9.6a4.2 4.2 0 0 1-.5 8.4z"/>'),
  device: icon('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'),
}
/** A machine as the person reads it: the cloud's by what it is, theirs by the name they gave it. */
const placeTitle = (name) => (name === 'cloud' ? '云端环境' : name)
/**
 * Every machine there is, as the page shows one: `ready` is one work can be done on, `away` one that does not answer now, `set` one the person
 * has settled: its adding is done.
 */
const everyMachine = () => [
  ...(machines.cloud ? [{ kind: 'cloud', name: 'cloud', title: placeTitle('cloud'), ready: true, set: true, state: '随时可用', tone: 'ok' }] : []),
  ...machines.devices.map((item) => ({ ...item, kind: 'device', ready: item.bound, set: item.bound && !!item.settledAt, away: !item.online,
    state: !item.bound ? '未安装' : !item.settledAt ? '待设置' : item.online ? '在线' : '离线', tone: !item.bound || !item.settledAt ? 'warn' : item.online ? 'ok' : '' })),
]
/** What an agent that looked at the machine says it is, in a line; nothing before one looked. */
const aboutLine = (item) => item?.found?.split('\n').find((line) => line.trim())

/**
 * Lets the person choose a folder of a device among those the machine has: the machine is asked for each folder they open. They go up and
 * in, write a path, or make a folder where they are.
 * @returns the folder chosen, as the machine names it; nothing when they chose none.
 */
function pickFolder(item, { title, start }) {
  const { promise, resolve } = Promise.withResolvers()
  const windows = item.system?.startsWith('windows'), sep = windows ? '\\' : '/'
  const over = el('dialog', 'peek'), box = el('div', 'peek-box picker')
  box.innerHTML = `<header><b>${escape(title)}</b><em>${escape(item.name)}</em><button type="button" aria-label="关闭">×</button></header>`
    + `<div class="picker-bar"><button type="button" title="上一级" aria-label="上一级">${MARKS.up}</button><button type="button" title="主目录" aria-label="主目录">${MARKS.home}</button>`
    + `<input name="path" autocomplete="off" spellcheck="false" aria-label="路径" placeholder="这台电脑上的完整路径，回车打开"></div>`
    + `<div class="picker-list"></div><div class="machine-error" hidden></div>`
    + `<div class="ask-foot"><button type="button" class="link">${MARKS.plus}新建文件夹</button><button type="button">取消</button><button type="submit">选这个文件夹</button></div>`
  const field = box.querySelector('.picker-bar input'), [shut, up, home, make, cancel, pick] = box.querySelectorAll('button'), list = box.querySelector('.picker-list'), error = box.querySelector('.machine-error')
  // The folder that is open, as the machine told it; `asked` counts what was asked, for the answer to the last to be the one shown.
  let at, asked = 0
  const close = (chosen) => { over.close(); over.remove(); resolve(chosen) }
  over.oncancel = (event) => { event.preventDefault(); close() }
  const fail = (text) => { error.textContent = text ?? ''; error.hidden = !text }
  const draw = () => {
    field.value = at.path
    up.disabled = !at.parent
    pick.disabled = false
    list.replaceChildren(...(at.folders.length ? at.folders.map((name) => Object.assign(el('button', 'picker-row', `${MARKS.folder}<span>${escape(name)}</span>${MARKS.next}`),
      { type: 'button', onclick: () => open(`${at.path.endsWith(sep) ? at.path : at.path + sep}${name}`) })) : [el('div', 'none', '这里没有子文件夹')]),
    ...(at.more ? [el('div', 'none', '文件夹太多，只列出前 500 个：其余的请直接写路径')] : []))
    list.scrollTop = 0
  }
  /** Opens a folder of the machine; one it does not open leaves the one before open, and says why. */
  const open = async (path, run = () => api(`/api/machines/${item.name}/folders${path ? `?path=${encodeURIComponent(path)}` : ''}`, 'GET')) => {
    const mine = ++asked
    fail()
    box.classList.add('busy')
    pick.disabled = true
    try {
      const told = await run()
      if (mine !== asked) return false
      at = told
      draw()
      return true
    } catch (problem) {
      if (mine !== asked) return false
      fail(problem.message)
      if (!at) list.replaceChildren()
      return false
    } finally {
      if (mine === asked) { box.classList.remove('busy'); pick.disabled = !at }
    }
  }
  up.onclick = () => at?.parent && open(at.parent)
  home.onclick = () => open(at?.home)
  field.onkeydown = (event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void open(field.value.trim()) } }
  // A folder is made where the person is: its name is written in the list's first line, and the new folder is then the one open.
  make.onclick = () => {
    if (!at || list.querySelector('form')) return list.querySelector('input')?.focus()
    const form = el('form', 'picker-row new', `${MARKS.folder}<input name="name" placeholder="新文件夹的名字" maxlength="80" autocomplete="off" required><button type="submit">创建</button>`)
    form.onsubmit = (event) => { event.preventDefault(); void open(undefined, () => api(`/api/machines/${item.name}/folders`, 'POST', { within: at.path, name: form.elements.name.value.trim() })) }
    list.prepend(form)
    list.scrollTop = 0
    form.elements.name.focus()
  }
  // A path that was written and not yet opened is opened first: what is chosen is a folder the machine has.
  pick.onclick = async () => {
    const written = field.value.trim()
    if (at && (written === at.path || !written || await open(written))) close(at.path)
  }
  pick.disabled = true
  shut.onclick = cancel.onclick = () => close()
  over.onclick = (event) => { if (event.target === over) close() }
  over.append(box)
  document.body.append(over)
  over.showModal()
  list.replaceChildren(el('div', 'none', '正在读取…'))
  // Where it starts is the folder there is now; one the machine does not have gives way to the home.
  void open(start).then((opened) => opened || !start || open())
  return promise
}

/** How the look at a machine by an agent stands, as the person reads it. */
function looked(item) {
  if (item.check?.working) return ['后台更新中', 'run']
  if (item.check?.failed) return ['更新失败', 'warn']
  if (!item.found) return ['暂无概况', '']
  return item.settledAt > item.foundAt ? ['目录已变更', 'warn'] : ['已更新', 'ok']
}
/** The machines a project works on, for the person to tick: the cloud's, which it always has, and their own. */
function placesPicker(project) {
  const own = everyMachine().filter((item) => item.kind !== 'cloud' && item.ready), given = new Set(project.machines)
  const cloud = el('div', 'place fixed', `<input type="checkbox" checked disabled><span><b>${ICONS.cloud}云端环境</b><em>项目默认工作位置</em></span>`)
  const rows = own.map((item) => {
    const first = aboutLine(item), [label] = looked(item)
    const row = el('label', `place${given.has(item.name) ? ' on' : ''}`, `<input type="checkbox" ${given.has(item.name) ? 'checked' : ''}><span><b>${ICONS[item.kind]}${escape(item.name)}<i class="dot ${item.tone}" title="${item.state}"></i></b>`
      + `<em class="${first ? '' : 'warn'}" title="${escape(first ?? '')}">${first ? `${escape(first)} · ${label}` : item.set ? '已设置目录，暂无设备概况' : '请先在「设备」中设置工作目录'}</em></span>`)
    row.querySelector('input').onchange = async (event) => {
      try {
        const { projects, ...data } = await api(`/api/projects/${project.id}/machines`, 'PUT', { machines: event.target.checked ? [...given, item.name] : [...given].filter((name) => name !== item.name) })
        state.projects = new Map(projects.map((each) => [each.id, each]))
        if (team.id === project.id) team.data = data
      } catch (problem) {
        event.target.checked = !event.target.checked
        const note = el('p', 'machine-error')
        note.textContent = problem.message
        $('panel-project').querySelector('header').after(note)
        setTimeout(() => note.remove(), 6000)
      }
      render()
      renderProject()
    }
    return row
  })
  return [cloud, ...rows, el('p', 'hint-text', own.length
    ? '勾选后，项目成员可使用该设备。写入审批在「设备」中设置。交付快照会上传文件，仅登记原机引用则不会上传。撤销授权不会删除已交付的副本。'
    : '还没有接入自己的电脑。在左侧「设备」里添加后，可以在这里勾选给这个项目用。')]
}
const devicePage = devicePanel($('panel-machines'), {
  api, pickFolder, copyText: copy, markdown, looked, escape,
  time: (at) => at ? `${day(at)} ${clock(at)}` : '',
  changed(data) {
    machines = data
    $('machines-count').hidden = data.cloud || data.devices.some((item) => item.bound)
    renderMore()
    renderProject()
  },
})
function loadMachines() { return devicePage.load() }

// What a message comes with, chosen from the menu at the box's left: each row opens what there is to choose of its kind.
// 设备 is where the message's work is done: Auto leaves it to the assistant, which works in the cloud unless the request
// is about a machine of the person's; a machine chosen is where all of the work is done. The choice stays for the
// messages after it, until it is changed, and shows in the menu's row alone: nothing of it is in the box. 添加 is what
// is given along with the next message: files of the computer the page is open on, picked one at a time and sent to the
// service as they are picked. Each shows after 添加 as a round mark, and in the box, above what is written, as a square
// one that opens the file to be looked at; either has a cross at its corner that takes the file back.
const more = { machine: undefined, level: undefined, files: [], follow: undefined }
/** Files a message comes with at most, bytes one of them has at most, and bytes of an image that is shown as its own mark in the chat. */
const FILES = 5, BYTES = 100 * 1024 * 1024, PREVIEW = 5 * 1024 * 1024
const IMAGE = /\.(png|jpe?g|gif|webp)$/i
/** A file as a small round mark: the image at `url`, or what the file's name ends with. */
function thumb(name, url) {
  const mark = el('i', 'thumb')
  if (url) mark.style.backgroundImage = `url("${url}")`
  else mark.textContent = (/\.([^.]{1,4})$/.exec(name)?.[1] ?? '文件').toUpperCase()
  return mark
}
/** Adds a file to the next message, and sends it to the service at once: the message waits for it if it is sent first. */
function attach(file) {
  problem()
  if (more.files.length >= FILES) return problem(`一条消息最多带 ${FILES} 个文件`)
  if (file.size > BYTES) return problem(`“${file.name}”超过了 ${BYTES / 1024 ** 2} MB，不能添加`)
  const item = { name: file.name, size: file.size, file, url: file.type.startsWith('image/') ? URL.createObjectURL(file) : undefined, stop: new AbortController() }
  item.sent = fetch(`/api/uploads?${new URLSearchParams({ name: file.name })}`, { method: 'POST', body: file, signal: item.stop.signal }).then(async (response) => {
    if (response.status === 401) leave()
    const value = await response.json()
    if (!response.ok) throw new Error(value.error ?? response.statusText)
    item.id = value.upload.id
  }).catch((error) => {
    item.failed = error.message
    // Taken back meanwhile, or on its way with a message, which then says so itself.
    if (!more.files.includes(item)) return
    detach(item)
    problem(`“${file.name}”没有传上去：${error.message}`)
  }).finally(renderMore)
  more.files.push(item)
  renderMore()
}
/** Takes a file back: what is on its way stops, and what the service has of it goes. */
function detach(item) {
  problem()
  more.files = more.files.filter((other) => other !== item)
  item.stop.abort()
  if (item.id) void fetch(`/api/uploads/${item.id}`, { method: 'DELETE' }).catch(() => {})
  if (item.url) URL.revokeObjectURL(item.url)
  renderMore()
}
$('file-pick').onchange = (event) => {
  const [file] = event.target.files
  // The same file can be picked again after it was taken back.
  event.target.value = ''
  if (file) attach(file)
}
const MARKS = { next: icon('<path d="m9 6 6 6-6 6"/>'), back: icon('<path d="m15 6-6 6 6 6"/>'), chosen: icon('<path d="m5 12.5 4.5 4.5L19 7.5"/>'),
  auto: icon('<path d="m12 4 1.9 5.1L19 11l-5.1 1.9L12 18l-1.9-5.1L5 11l5.1-1.9z"/><path d="M18.5 16v4M16.5 18h4"/>'),
  files: icon('<path d="m20 11.5-7.8 7.8a5 5 0 0 1-7.1-7.1l8.1-8.1a3.4 3.4 0 0 1 4.8 4.8l-8 8a1.7 1.7 0 0 1-2.5-2.4l7.4-7.4"/>'),
  folder: icon('<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'), plus: icon('<path d="M12 5v14M5 12h14"/>'),
  up: icon('<path d="M12 19V5M6 11l6-6 6 6"/>'), home: icon('<path d="M4 11.5 12 4l8 7.5"/><path d="M6 10v9h12v-9"/>'),
  clock: icon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>') }
function renderMore() {
  const ready = everyMachine().filter((item) => item.ready), chosen = ready.find((item) => item.name === more.machine)
  // A task works where it began: in its conversation the machine is told, and is not to choose. Nor in a project: its lead works on the cloud's machine, and each member where it was put.
  const member = whose(), place = view === NEW || more.follow?.explore ? undefined : member ? face(member).machine ?? 'cloud' : view || more.follow ? state.tickets.get(view ?? more.follow?.ticket)?.machine ?? '' : scope ? 'cloud' : undefined
  const row = (className, html, run, off = false) => { const button = el('button', `menu-row ${className}`, html); button.type = 'button'; button.disabled = off; button.onclick = run; return button }
  const level = (name) => () => { more.level = name; renderMore() }
  // What is picked shows at once, in the row the menu starts with; the menu goes as the person writes.
  const pick = (name) => () => { more.machine = name; level()(); input.focus() }
  const levels = {
    devices: () => [row('up', `${MARKS.back}<span>设备</span>`, level()),
      row('', `${MARKS.auto}<span>自动选择</span>${more.machine ? '<em>由助手判断</em>' : MARKS.chosen}`, pick()),
      ...ready.map((item) => Object.assign(row('', `${ICONS[item.kind]}<span>${escape(item.title ?? item.name)}</span>${item.away ? '<em>离线</em>' : item === chosen ? MARKS.chosen : ''}`, pick(item.name), !!item.away), { title: aboutLine(item) ?? '' }))],
  }
  // 添加 opens the computer's own file picker. The files picked follow it in the row.
  const add = row('add', `${MARKS.files}<span>添加文件</span>`, () => (more.files.length < FILES ? $('file-pick').click() : problem(`一条消息最多带 ${FILES} 个文件`)))
  const marks = el('span', 'thumbs')
  marks.append(...more.files.map((file) => {
    const mark = thumb(file.name, file.url), cross = el('b', 'thumb-x', '×')
    mark.title = `${file.name} · ${sizeText(file.size)}${file.id ? '' : ' · 正在上传'}`
    mark.classList.toggle('busy', !file.id)
    cross.title = '移除'
    cross.onclick = (event) => { event.stopPropagation(); detach(file) }
    // A mark is not the row: only what is beside the marks opens the picker.
    mark.onclick = (event) => event.stopPropagation()
    mark.append(cross)
    return mark
  }))
  add.append(marks)
  // In the box the files are squares above what is written: the box grows by them, and is as it was once they are gone.
  $('attached').hidden = !more.files.length
  $('attached').replaceChildren(...more.files.map((file) => {
    const tile = el('button', `tile${file.id ? '' : ' busy'}`), cross = el('b', 'tile-x', '×')
    if (file.url) tile.style.backgroundImage = `url("${file.url}")`
    else tile.append(el('span', '', escape((/\.([^.]{1,5})$/.exec(file.name)?.[1] ?? '文件').toUpperCase())), el('em', '', escape(file.name)))
    Object.assign(tile, { type: 'button', title: `${file.name} · ${sizeText(file.size)}${file.id ? '' : ' · 正在上传'}`, onclick: () => peek(file) })
    cross.title = '移除'
    cross.onclick = (event) => { event.stopPropagation(); detach(file) }
    tile.append(cross)
    return tile
  }))
  // A project works on the cloud's machine and on those the person gave it: its lead says where each member works.
  const destination = $('destination')
  destination.classList.toggle('reply-target', !!more.follow)
  destination.hidden = !more.follow && (place !== undefined || !more.machine)
  destination.removeAttribute('aria-label')
  if (more.follow) {
    const { ticket, preview, quote, explore } = more.follow
    const title = state.tickets.get(ticket)?.title ?? '会话已失效'
    const label = explore ? '独立探索' : quote.excerpt ? '引用选段' : '引用回答'
    destination.innerHTML = `${explore ? forkIcon : replyIcon}<b>${label}${explore && more.machine ? ' · ' + escape(placeTitle(more.machine)) : ''}</b><span>${escape(preview.slice(0, 280) || title)}</span>${icon('<path d="M6 6l12 12M6 18 18 6"/>')}`
    destination.title = `${explore ? '从此处独立探索，不影响原会话\n' : ''}${title}\n${preview.slice(0, 600)}`
    destination.setAttribute('aria-label', `取消${label} · ${title} · ${preview.slice(0, 120)}`)
    destination.onclick = () => { more.follow = undefined; renderMore(); input.focus() }
  } else if (!destination.hidden) {
    destination.textContent = placeTitle(more.machine) + '  ×'
    destination.title = '取消指定设备，恢复自动选择'
    destination.onclick = pick()
  }
  const given = !view && scope ? state.projects.get(scope)?.machines ?? [] : []
  $('more-menu').replaceChildren(...(place !== undefined ? [row('', `${ICONS.device}<span>设备</span><em>${escape([place && placeTitle(place), ...given].filter(Boolean).join(' + '))}</em>`, undefined, true), add] : levels[more.level]?.() ?? [
    row('', `${ICONS.device}<span>设备</span><em>${escape(more.machine ? placeTitle(more.machine) : '自动选择')}</em>${MARKS.next}`, level('devices')), add]))
}
/** Preview a local file before sending it. */
function peek(item) {
  const href = item.url ?? URL.createObjectURL(item.file)
  const over = el('div', 'peek'), box = el('div', 'peek-box'), body = el('div', 'peek-body', '<div class="none">正在读取…</div>')
  const head = el('header', '', `<b>${escape(item.name)}</b><em>${sizeText(item.size)}</em><button type="button" aria-label="关闭">×</button>`)
  const close = () => {
    over.remove()
    document.removeEventListener('keydown', key, true)
    if (!item.url) URL.revokeObjectURL(href)
  }
  const key = (event) => { if (event.key === 'Escape') { event.stopPropagation(); close() } }
  over.onclick = (event) => { if (event.target === over) close() }
  head.querySelector('button').onclick = close
  document.addEventListener('keydown', key, true)
  box.append(head, body)
  over.append(box)
  document.body.append(over)
  void fileNode(href, item.name, !!item.url).then((content) => body.replaceChildren(content), (error) => body.replaceChildren(el('div', 'none', escape(error.message))))
}
/** Opens the menu at what it starts with, or closes it. The machines are asked for as it opens: which of them answer changes. */
function openMore(open) {
  $('more-menu').hidden = !open
  $('more').setAttribute('aria-expanded', String(open))
  more.level = undefined
  renderMore()
  if (open) void loadMachines()
}
$('more').onclick = () => openMore($('more-menu').hidden)
document.addEventListener('pointerdown', (event) => { if (!$('more-menu').hidden && !event.target.closest('.more')) openMore(false) })
document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !$('more-menu').hidden) openMore(false) })
$('to-router').onclick = () => {
  if (view || scope || panel) return go()
  recent($('recent').hidden)
}
$('new-session').innerHTML = MARKS.plus + '<span>单独讨论一件事</span>'
$('new-session').onclick = () => go(NEW)
document.addEventListener('pointerdown', (event) => {
  if (!$('recent').hidden && !event.target.closest('.nav')) recent(false)
})
document.addEventListener('focusin', (event) => {
  if (!$('recent').hidden && !event.target.closest('.nav')) recent(false)
})
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || document.querySelector('.peek, dialog[open], .reply-menu:popover-open')) return
  if (!$('recent').hidden) { recent(false); $('to-router').focus() }
  else if (panel && $('more-menu').hidden) show()
})
// Back from the conversation of one of a project's team leads to the project, from a project to the projects, and from
// a task's conversation to the chat with the assistant.
$('back').onclick = () => {
  if (whose()) return go(undefined, scope)
  const project = !view && scope
  go()
  if (project) show('projects')
}
$('project-pill').onclick = () => panel === 'project' ? show() : researchView('overview')
// The person stops the project's team: everything it has under way.
$('team-stop').onclick = async () => {
  const project = scope
  try {
    const data = await api(`/api/projects/${project}/stop`, 'POST', {})
    if (team.id === project) team.data = data
  } catch (error) {
    problem(error.message)
  }
  frame()
  render()
}
// A ticket's conversation, in the chat's place: what the person wrote to it and what its worker told them, as a page
// reads; between them what the worker did, folded into a line that says how long it took, which opens to its steps;
// and after a round of work the files it made, each to be looked at beside the conversation. The newest page first,
// older ones when asked for, and what comes while it is shown. What the person writes here goes to the worker itself.
// The conversation of one of a project's team reads the same way: what it was asked, by whom, what it did, and what it
// answered. What the person writes there is a request to that one.
const transcript = { ticket: undefined, first: undefined, last: undefined, more: false,
  /** The reads of the conversation, one after the other, and the one that waits to start, which reads all that came meanwhile. */
  run: Promise.resolve(), next: undefined,
  /** The rows read so far, oldest first: each with a key of its own, and when its entry was made. */
  rows: [],
  /** What is drawn, by key: a part that did not change stays the node it is, opened or closed as the person left it. */
  drawn: new Map(),
  /** The person's messages the stream shows, by id; those the worker has yet to take up; and those on their way to the service. */
  seen: new Set(), waiting: [], sending: [] }
const pretty = (json) => { try { return JSON.stringify(JSON.parse(json), null, 2) } catch { return json } }
/** What a call is about, in a few words: the command, the path, what is looked for. */
const briefOf = (args) => {
  try {
    const value = JSON.parse(args)
    return String(value.command ?? value.path ?? value.query ?? value.url ?? value.name ?? value.action ?? Object.values(value)[0] ?? '').replace(/\s+/g, ' ').slice(0, 120)
  } catch { return '' }
}
/** How long something took, in a word. */
const tookText = (ms) => (ms >= 3600_000 ? `${Math.floor(ms / 3600_000)} 小时 ${Math.round((ms % 3600_000) / 60_000)} 分钟` : ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.max(1, Math.round(ms / 1000))} 秒`)
const fileName = (path) => path.split(/[\\/]/).pop()
/** The node drawn under `key`: the one there is while `sig` says nothing changed, else a new one, open if the old one was. */
function drawn(key, sig, make) {
  const had = transcript.drawn.get(key)
  if (had?.sig === sig) return had.node
  const node = make()
  if (had?.node.open) node.open = true
  transcript.drawn.set(key, { sig, node })
  return node
}
/** A line that opens what is folded under it. */
const fold = (className, html) => { const node = el('details', className); node.append(el('summary', '', `<span>${html}</span>`)); return node }

/**
 * The conversation's rows as what is shown of them, in order: a message of the person's, what the worker told them,
 * its last words before it rested, the work between those, and after a round of work its files. Those are the files
 * the worker handed the person, as the service keeps them. In the conversation of a `member` of a project's team,
 * where none is handed over, they are the files it wrote on its machine, by their paths; and what it was asked or
 * told, by the person or by one of the team, is shown as given, each beginning a round.
 */
function blocksOf(rows, live, member) {
  // What a call got back belongs to it: to the earliest call of its tool that has nothing yet.
  const calls = new Map()
  for (const row of rows) {
    if (row.kind === 'call') { row.result = undefined; calls.set(row.tool, [...(calls.get(row.tool) ?? []), row]) }
    else if (row.kind === 'result') { const call = calls.get(row.tool)?.shift(); row.paired = !!call; if (call) call.result = row }
  }
  const out = []
  let run = [], before, made = [], woken
  // Ends the work so far: `told` is when the worker told the person something, which ends it there; without, the worker
  // rested, or, at the `last` of what is read, may still be at it.
  const close = (told, last = false) => {
    // The words the worker ended on are read as they are. What it said on the way is part of the work.
    const tail = []
    if (!told) while (run.at(-1)?.kind === 'said') tail.unshift(run.pop())
    const steps = run.filter((row) => !row.paired)
    if (steps.length) {
      const from = before ?? steps[0].at, to = told ?? (tail[0] ?? run.at(-1)).at, going = last && live && !tail.length
      out.push({ kind: 'work', key: `work:${steps[0].key}`, steps, live: going, label: going ? '处理中' : from && to >= from ? `处理了 ${tookText(to - from)}` : '处理过程' })
    }
    // Words that only follow what it just told the person say it again.
    if (tail.length && (steps.length || out.at(-1)?.kind !== 'reply')) out.push(...tail.map((row) => ({ kind: 'said', row })))
    run = []
  }
  // A round of work ends where the worker rests, or the person writes again. Its files are told there, each once.
  const round = () => {
    const files = member
      ? [...new Set(made.flatMap((row) => (row.result && !row.result.error ? row.path : [])))].map((path) => {
        const name = fileName(path)
        return { key: path, name, folder: path.slice(0, -name.length), note: '', title: path, href: `/api/files/made?${new URLSearchParams({ project: scope, member, path })}` }
      })
      : deliveries(made.flatMap(row => row.result?.file ?? row.files ?? []))
    const last = out.at(-1)
    if (files.length && (last?.kind === 'reply' || last?.kind === 'said')) last.files = files
    else if (files.length) out.push({ kind: 'files', key: `files:${made[0].key}`, files })
    made = []
  }
  for (const [index, row] of rows.entries()) {
    if (row.kind === 'request' && row.person) {
      transcript.seen.add(row.person.id)
      // A worker that was woken may look around before it reads the message that woke it: the message is told first.
      if (woken !== undefined) out.splice(woken, 0, { kind: 'person', row })
      else {
        close()
        round()
        out.push({ kind: 'person', row })
      }
      woken = undefined
    } else if (row.kind === 'reply') {
      close(row.at)
      out.push({ kind: 'reply', row })
      if (row.files) made.push(row)
      woken = undefined
    } else if (row.kind === 'request' && resumes(row)) {
      // The worker rested until here: a round of its work ended, and what it does next is counted from now.
      close()
      round()
      woken = out.length
    } else if (row.kind === 'request' && member) {
      close()
      round()
      out.push({ kind: 'given', row })
    } else {
      if (!run.length) before = rows[index - 1]?.at
      run.push(row)
      if (row.kind === 'call' && (member ? row.path : row.tool === 'deliver')) made.push(row)
    }
  }
  close(undefined, true)
  round()
  return out
}
/** A message of the person's in a conversation: its words, and the files it came with. */
function personNode(message, waiting = false) {
  const node = el('div', `step person${waiting ? ' waiting' : ''}`)
  node.append(el('div', 'bubble', questionBody(message)))
  if (message.quote?.exploration) node.prepend(explorationLink(message.quote.exploration))
  if (message.files?.length) node.append(sentFiles(message.files))
  return node
}
/** Who one of a project's team was given something by, as its conversation says it, by the words the request begins with. */
const GIVEN = [[/^task from the lead$/, () => '负责人的任务'], [/^question from (.+)$/, (name) => `${name} 的提问`], [/^(.+) answered$/, (name) => `${name} 的回答`],
  [/^(.+) did not answer$/, (name) => `${name} 没有回答`], [/^the person asked (.+) directly$/, (name) => `你直接问了 ${name}`]]
/** What one of a project's team was given: the person's request as a message of theirs, anyone else's with whose it is and the request it is of, which leads to it. What the lead is told of a request the person made of a member is the request and then its answer. */
function givenNode(row) {
  // How the team stood, which the lead is told with each message, is for the lead.
  const node = el('div', 'step given'), given = row.text.replace(/\n*<team at="[^"]*">\n[\s\S]*?\n<\/team>\s*$/, '')
  for (const part of /^\[t\d+ · the person asked /.test(given) ? given.split(/\n\n(?=\[t\d+ · )/) : [given]) {
    const [, id, head, text = part] = /^\[(t\d+) · ([^\]]+)\]\n?([\s\S]*)$/.exec(part) ?? []
    if (head === 'from the person') return personNode({ text })
    const tag = el('div', 'step-tag', escape(GIVEN.flatMap(([form, say]) => { const found = form.exec(head ?? ''); return found ? say(found[1]) : [] })[0] ?? '收到的内容'))
    if (id) tag.append(Object.assign(el('button', 'node-ref', escape(id)), { type: 'button', title: '查看这个任务', onclick: () => showNode(id) }))
    node.append(tag, el('div', 'bubble md', markdown(text)))
  }
  return node
}
/** What the worker told the person: a report's summary, with its question for them, or an acknowledgement. */
function replyNode(row) {
  const node = el('div', 'answer'), stuck = { blocked: '受阻', failed: '失败' }[row.state]
  if (stuck) node.append(el('div', 'chip bad', stuck))
  if (row.text) node.append(el('div', 'md', markdown(row.text)))
  if (row.question) node.append(el('div', 'task-question', `需要你决定：${escape(row.question)}`))
  return node
}
/** One thing the worker did, as a line that opens: a call with what came of it, a thought, or what it was given. */
function stepNode(row) {
  return drawn(row.key, row.result ? 1 : 0, () => {
    if (row.kind === 'request') {
      let card
      try { card = JSON.parse(row.text) } catch { /* Plain words. */ }
      const node = fold('step', row.from ? `子代理 ${escape(row.from)} 的回复` : '收到的内容')
      node.append(el('div', 'step-body md', markdown(String(row.from ? row.text : card?.trigger?.text ?? card?.user_message ?? card?.text ?? card?.note ?? row.text))))
      return node
    }
    if (row.kind === 'thinking') {
      const node = fold('step', '思考')
      node.append(el('div', 'step-body md', markdown(row.text)))
      return node
    }
    if (row.kind === 'result') {
      const node = fold(`step${row.error ? ' bad' : ''}`, `<b>${escape(TOOLS[row.tool] ?? row.tool)}</b> 的结果${row.error ? '<em>出错</em>' : ''}`)
      node.append(el('pre', 'term', escape(row.text || '（没有输出）')))
      return node
    }
    const { result } = row
    const node = fold(`step${result?.error ? ' bad' : ''}`, `<b>${escape(TOOLS[row.tool] ?? row.tool)}</b> <code>${escape(row.path ?? briefOf(row.args))}</code>${result?.error ? '<em>出错</em>' : ''}`)
    // A command reads as on a terminal: what was run, then what it printed. Anything else: what was asked, then what came back.
    let command
    try { command = JSON.parse(row.args).command } catch { /* Cut short. */ }
    const output = result ? escape(result.text || '（没有输出）') : ''
    if (typeof command === 'string') node.append(el('pre', 'term', `<b>$ ${escape(command)}</b>${output && `\n${output}`}`))
    else node.append(el('pre', 'term', escape(pretty(row.args))), ...(result ? [el('pre', 'term', output)] : []))
    return node
  })
}
/** What a row of steps was, in a few words: the kinds of what was done. */
function stepsText(steps) {
  const names = [...new Set(steps.flatMap((row) => (row.kind === 'call' ? TOOLS[row.tool] ?? row.tool : row.kind === 'request' && row.from ? '子代理回复' : [])))]
  return `${names.length ? `${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}` : '思考'} · ${steps.length} 步`
}
/**
 * What the worker did between two things it told the person, folded into a line that says how long it took. Opened:
 * its own words as it went, and between them its steps, several in a row folded once more under what they were.
 */
function workNode(block) {
  return drawn(block.key, `${block.steps.length}:${block.steps.filter((row) => row.result).length}:${block.label}`, () => {
    const node = fold(`work${block.live ? ' live' : ''}`, escape(block.label)), body = el('div', 'work-body')
    let row = []
    const flush = () => {
      const steps = row
      row = []
      if (steps.length === 1) body.append(stepNode(steps[0]))
      else if (steps.length) body.append(drawn(`steps:${steps[0].key}`, `${steps.length}:${steps.filter((step) => step.result).length}`, () => {
        const group = fold('batch', escape(stepsText(steps)))
        group.append(...steps.map(stepNode))
        return group
      }))
    }
    for (const step of block.steps) {
      if (step.kind !== 'said') { row.push(step); continue }
      flush()
      body.append(el('div', 'said md', markdown(step.text)))
    }
    flush()
    node.append(body)
    return node
  })
}
/** Keep the whole reply, including its files, under one hover target. */
function transcriptNode(block) {
  const { kind, row, files } = block
  if (kind === 'work') return workNode(block)
  const signature = kind + (block.target ?? '') + (files?.map(file => file.key).join('\n') ?? '')
  return drawn(block.key ?? row.key, signature, () => {
    if (kind === 'person') return personNode(row.person)
    if (kind === 'given') return givenNode(row)
    if (kind === 'files') return artifactCard(files, preview, sizeText)
    const reply = el('div', 'transcript-reply')
    reply.append(kind === 'reply' ? replyNode(row) : el('div', 'said md', whose() ? markdown(row.text) : answerMarkdown(row.text)))
    if (files) reply.append(artifactCard(files, preview, sizeText))
    const target = whose() ? `member:${scope}:${row.key}:${whose()}` : block.target
    const bar = replyActions(row, target)
    if (!scope && kind === 'said' && view) explorationMenu(bar, view, row.key, row.text)
    reply.append(bar)
    return reply
  })
}
/**
 * Reads a part of the conversation shown: the newest page, the page before what is held, or what came after it. One
 * read at a time; of what came after, at most one more waits to start. Resolves once a read that began after the
 * call is shown.
 */
function loadTranscript(part) {
  if (part !== 'after') return (transcript.run = transcript.run.then(() => readTranscript(part)))
  return (transcript.next ??= transcript.run = transcript.run.then(() => {
    transcript.next = undefined
    return readTranscript('after')
  }))
}
async function readTranscript(part) {
  const { ticket } = transcript, member = whose()
  if (!ticket) return
  try {
    const at = part === 'before' ? { before: transcript.first } : part === 'after' && transcript.last !== undefined ? { after: transcript.last } : {}
    const page = await api(`${member ? `/api/projects/${scope}` : `/api/tickets/${ticket}`}/transcript?${new URLSearchParams({ ...(member ? { member } : {}), ...at })}`)
    if (ticket !== transcript.ticket) return
    transcript.waiting = page.waiting ?? []
    const rows = transcriptRows(page.items)
    const stick = near(session), height = session.scrollHeight
    if ('after' in at) {
      transcript.rows.push(...rows)
      transcript.last = page.last ?? transcript.last
      if (page.more) void loadTranscript('after')
    } else if ('before' in at) {
      transcript.rows.unshift(...rows)
      Object.assign(transcript, { first: page.first ?? transcript.first, more: page.more })
    } else Object.assign(transcript, { rows, first: page.first, last: page.last, more: page.more, read: true })
    renderTalk()
    // Older rows come above what is read; anything else is followed to its end by whoever was there.
    if ('before' in at) session.scrollTop += session.scrollHeight - height
    else if (!('after' in at) || stick) session.scrollTop = session.scrollHeight
    if (near(session) && state.tickets.has(view)) markRead(state.tickets.get(view))
    $('jump').hidden = near(session)
  } catch (error) {
    if (ticket === transcript.ticket) $('transcript').replaceChildren(el('div', 'none', escape(error.message)))
  }
}
const OLDER = Object.assign(el('button', 'file-more', '更早的'), { type: 'button', onclick: () => loadTranscript('before') }), NOTHING = el('div', 'none', '还没有内容')
/** What a conversation that has not begun says. */
const BEGIN = el('div', 'empty', '<h1>想深入研究什么？</h1><p>这里的追问会接着同一件事进行。</p>')
// A session follows its active turn, never the entire ticket. A user's explicit
// collapse survives new actions. A finished turn always starts folded.
function focusedProcess(round, ticket, timing) {
  const key = 'process:' + round.key
  const progress = round.live && ticket ? progressOf(ticket) : undefined
  const label = round.live ? (progress?.label ?? '正在处理') : timing ?? elapsedLabel(round.start, round.end)
  const signature = JSON.stringify([round.live, label, progress?.detail, round.steps.map(step => [step.key, step.result?.key])])
  const had = transcript.drawn.get(key)
  if (had?.sig === signature) return had.node
  const data = had?.data?.live === round.live ? had.data : { live: round.live, expanded: round.live, opened: new Set() }
  data.round = round
  data.ticket = ticket?.id
  data.now = progress?.detail
  const { panel, head, button } = processHeader(label, round.live && (!progress || progress.running))
  function paint() {
    button.setAttribute('aria-expanded', String(data.expanded))
    head.nextElementSibling?.remove()
    if (data.expanded) panel.append(processBody(data))
  }
  button.onclick = () => { data.expanded = !data.expanded; paint() }
  paint()
  transcript.drawn.set(key, { node: panel, sig: signature, data })
  return panel
}

function focusedNodes(ticket, live) {
  const nodes = [], timings = new Map(), published = new Map()
  // Use the same question-to-delivery interval on both surfaces when available.
  for (const turn of chatTurns(state.entries.values(), state.tickets)) {
    if (turn.ticket !== ticket?.id || !turn.question) continue
    const reply = turn.lines.findLast(line => line.purpose === 'reply')
    if (reply) {
      timings.set(turn.question.id, elapsedLabel(turn.question.at, reply.at))
      published.set(turn.question.id, reply.id)
    }
  }
  const rounds = taskRounds(transcript.rows, live && !timings.has(ticket?.current), ticket?.current)
  for (const round of rounds) {
    const { person, answers } = round
    if (person) {
      transcript.seen.add(person.id)
      const request = transcriptNode({ kind: 'person', row: { key: round.key, person } })
      request.dataset.question = person.id
      nodes.push(request)
    }
    nodes.push(focusedProcess(round, ticket, timings.get(person?.id)))
    const files = deliveries(round.files)
    for (const row of answers) {
      const last = row === answers.at(-1)
      const reply = last && (published.get(person?.id) ?? person?.replyId)
      const target = reply ? 'message:' + reply : `ticket:${ticket?.id ?? transcript.ticket}:${row.key}`
      nodes.push(transcriptNode({ kind: row.kind, row, target, files: last && files.length ? files : undefined }))
    }
    if (!answers.length && files.length) nodes.push(transcriptNode({ kind: 'files', key: 'files:' + round.key, files }))
  }
  return nodes
}

function renderTalk() {
  const ticket = state.tickets.get(view), member = whose(), stick = near(session)
  // One of a project's team is at work while it has a request under way; what it does right now is told as it does it.
  const live = member ? !!team.data?.busy.includes(member) : !!(ticket?.working || state.activity.get(view)?.working)
  const doing = member ? (live ? state.activity.get(`project:${scope}/${member}`) : undefined) : state.activity.get(view)
  const nodes = member ? blocksOf(transcript.rows, live, member).map(transcriptNode) : focusedNodes(ticket, live)
  // What the person wrote that its agent has not taken up: to a ticket as the service tells it, to one of a team their requests that are not in its conversation yet.
  const given = new Set(transcript.rows.flatMap((row) => (row.kind === 'request' ? /^\[(t\d+) · from the person\]/.exec(row.text)?.[1] ?? [] : [])))
  const queued = member ? Object.entries(team.data?.nodes ?? {}).flatMap(([id, node]) => (node.to === member && node.from === PERSON && node.state === 'working' && !given.has(id) ? { text: team.lines.get(node.ask)?.text ?? node.title } : []))
    : transcript.waiting.filter((message) => !transcript.seen.has(message.id))
  // A message on its way to one of a team is its request from when the service has it.
  const waiting = [...queued, ...transcript.sending.filter((message) => !member || !queued.some((each) => each.text === message.text))]
  const list = [...(transcript.more ? [OLDER] : []), ...nodes, ...(transcript.read && !nodes.length && !waiting.length ? [view === NEW ? BEGIN : NOTHING] : [])], shown = $('transcript').children
  // Only what changed is touched: what the person opened, or marked, stays as it is while the agent goes on.
  if (list.length !== shown.length || list.some((node, at) => node !== shown[at])) $('transcript').replaceChildren(...list)
  const tail = waiting.map((message) => {
    if (message.follow?.explore) return el('div', 'step-tag', '正在创建独立探索…')
    const node = personNode(message, true)
    node.append(el('div', 'step-tag', '等待处理'))
    return node
  })
  if (awaits(ticket)) tail.push(el('div', 'step-tag', `设备 ${escape(ticket.machine)} 现在没有连接：它连上后，这个会话自动开始。`))
  const asks = member ? teamPermits((team.data?.asks ?? []).filter((ask) => ask.agent === member)) : ticketPermits(ticket)
  tail.push(...asks)
  // A placeholder is only needed before the first steps of a question arrive.
  const starting = !waiting.length && !ENDED.includes(ticket?.state) && !nodes.some(node => node.querySelector('.process-toggle.running'))
  if (live && !asks.length && (member || starting)) tail.push(el('div', 'talk-doing', escape(doingText(doing))))
  const had = $('transcript-tail').children
  if (tail.length !== had.length || tail.some((node, at) => node !== had[at])) $('transcript-tail').replaceChildren(...tail)
  if (stick) session.scrollTop = session.scrollHeight
  $('jump').hidden = near(session)
  // In a project the box says whom it writes to as the page is laid out.
  if (!member) input.placeholder = view === NEW ? '说说你想单独讨论的问题' : ticket?.state === 'stopped' ? '已停止，发消息继续'
    : ENDED.includes(ticket?.state) ? '继续追问，或补充新的要求' : '继续讨论这件事'
}

// The files of a round of a task's work, beside its conversation: each as the service keeps it since the worker handed
// it over, or, of one of a project's team, as it is now on the machine it works on. An image is itself, Markdown
// reads as it is meant to, other text has its lines numbered; of a long one the beginning. What is no text is only
// offered to save.
const made = { files: [], at: undefined }
/** Bytes of a file that are read to show it. */
const SHOWN = 256 * 1024
/** Shows the files beside the conversation, at the one named. */
function preview(files, at) {
  Object.assign(made, { files, at, opener: document.activeElement })
  show('preview')
  $('panel-preview').querySelector('[data-close]').focus({ preventScroll: true })
}
async function fileNode(href, name, image = IMAGE.test(name)) {
  if (image) {
    const image = Object.assign(el('img', 'file-image'), { src: href, alt: name })
    await image.decode().catch(() => { throw new Error('这个文件现在读不到') })
    return image
  }
  if (downloadOnly.test(name)) return el('div', 'none', '此格式暂不支持在线预览。')
  const response = await fetch(href)
  if (response.status === 401) leave()
  if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? response.statusText)
  const reader = response.body.getReader(), parts = []
  for (let size = 0; size < SHOWN;) {
    const { done, value } = await reader.read()
    if (done) break
    parts.push(value)
    size += value.length
  }
  void reader.cancel().catch(() => {})
  const bytes = new Uint8Array(await new Blob(parts).arrayBuffer()).subarray(0, SHOWN)
  if (bytes.includes(0)) return el('div', 'none', '此格式暂不支持在线预览，请下载原文件查看。')
  const text = new TextDecoder().decode(bytes), node = el('div')
  if (/\.(md|markdown)$/i.test(name)) node.append(el('div', 'file-text md', markdown(text)))
  else if (/\.(csv|tsv)$/i.test(name)) node.append(tablePreview(text, /\.tsv$/i.test(name) ? '\t' : ','))
  else node.append(el('div', 'file-code', `<pre>${text.replace(/\n$/, '').split('\n').map((_, line) => line + 1).join('\n')}</pre><pre>${escape(text)}</pre>`))
  if (Number(response.headers.get('content-length')) > SHOWN) node.append(el('div', 'hint-text file-cut', `文件较长，只显示了开头的 ${SHOWN / 1024} KB`))
  return node
}
function loadPreview() {
  const { files, at } = made
  const container = $('preview')
  $('preview-count').textContent = `${files.length} 个文件`
  container.replaceChildren(...files.map(file => {
    const { key, name, note, href, version } = file
    const versioned = version ? `${name} · v${version}` : name
    const node = fold('file-view', `<b title="${escape(file.title)}">${escape(versioned)}</b><em>${escape(note)}</em>`)
    const save = Object.assign(el('a', '', '下载'), { href, download: name, title: `下载 ${name}` })
    node.firstChild.firstChild.prepend(fileMark(file))
    node.firstChild.append(save)
    // A click on one file never fetches the rest of the batch.
    node.ontoggle = () => {
      if (!node.open || node.childElementCount > 1 || !node.isConnected) return
      const body = el('div', 'file-body', '<div class="none">正在读取…</div>')
      node.append(body)
      void fileNode(href, name).then(content => body.replaceChildren(content),
        error => body.replaceChildren(el('div', 'none', escape(error.message))))
    }
    node.open = at === undefined || key === at
    return node
  }))
  container.scrollTop = 0
  if (at !== undefined) container.querySelector('[open]')?.scrollIntoView({ block: 'nearest' })
}

// Where the page is: the chat with the assistant, a task's conversation or one the person is about to begin, a
// project, or the conversation of one of a project's team. The address says which, so the browser's own way back leads
// back, and a reload stays where it was.
const SESSION = /^#\/c\/([0-9a-f]{32})$/, PROJECT = /^#\/p\/([0-9a-f]{32})(?:\/@(.+))?$/, ROUTER = input.placeholder
/** What is written and added and not yet sent, by where it was: a ticket, `p:<project>` for a project's chat and `p:<project>/@<name>` for one of its team, or '' for the chat outside of projects. */
const drafts = new Map()
const keyOf = (view, scope) => (scope ? `p:${scope}${view ? `/${view}` : ''}` : view ?? ''), draftKey = () => keyOf(view, scope)
/** Where each chat was scrolled to when something else took its place; none for one that was at its end. */
const left = new Map()
/** Shows a ticket's conversation in the chat's place, that of one of a project's team (`@<name>`), or without either a chat again, as it was left: a project's, or the one with the assistant. */
function open(ticket, project) {
  // A task's conversation belongs to no project.
  if (ticket && !ticket.startsWith('@')) project = undefined
  if (ticket === view && project === scope) return
  hideSelectionAsk()
  drafts.set(draftKey(), { text: input.value, files: more.files, follow: more.follow, citation: projectQuote })
  if (!view) near(scroller) ? left.delete(scope ?? '') : left.set(scope ?? '', scroller.scrollTop)
  recent(false)
  view = ticket
  scope = project
  // Another project is read from nothing.
  if (team.id !== scope) {
    workspace.reset()
    treeShown = false
    if (scope) {
      try { treeShown = localStorage.getItem('project-view:' + scope) === 'tree' } catch {}
    }
    $('tree-scroll').scrollTop = 0
    Object.assign(team, { id: scope, data: undefined, lines: new Map(), whole: false, sending: [] })
  }
  const draft = drafts.get(draftKey())
  more.files = draft?.files ?? []
  more.follow = draft?.follow
  setProjectQuote(draft?.citation)
  input.value = draft?.text ?? ''
  frame()
  renderMore()
  scroller.hidden = !!view
  session.hidden = !view
  Object.assign(transcript, { ticket: view === NEW ? undefined : keyOf(view, scope), first: undefined, last: undefined, more: false, read: view === NEW, rows: [], drawn: new Map(), seen: new Set(), waiting: [], sending: [] })
  $('transcript').replaceChildren()
  $('transcript-tail').replaceChildren()
  render()
  if (view) void loadTranscript()
  else scroller.scrollTop = left.get(scope ?? '') ?? scroller.scrollHeight
  // Let render position the first page just like an incoming project reply.
  if (scope) void loadTeam()
  $('jump').hidden = near(view ? session : scroller)
  input.focus()
}
// The two layouts share one live scrollback and one editor, even while reviewing past work.
let treeShown = false
for (const [id, tree] of [['form-chat', false], ['form-tree', true]]) {
  $(id).onclick = () => {
    if (panel) show()
    if (view || !scope) return
    const stick = near(scroller), edge = scroller.getBoundingClientRect().top
    const anchor = !stick && [...timeline.children].find(row => row.getBoundingClientRect().bottom > edge)
    const offset = anchor && anchor.getBoundingClientRect().top - edge
    treeShown = tree
    try { localStorage.setItem('project-view:' + scope, tree ? 'tree' : 'chat') } catch {}
    frame()
    renderTree()
    if (stick) scroller.scrollTop = scroller.scrollHeight
    else if (anchor) scroller.scrollTop += anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset
  }
}
/** Project map, team chat, or an individual conversation. */
function frame() {
  const project = state.projects.get(scope), page = !view && project, tree = !!page && treeShown, member = whose()
  $('back').title = member ? '返回研究项目' : page ? '返回科研项目列表' : '回到主对话'
  $('back').setAttribute('aria-label', $('back').title)
  input.placeholder = member ? (member === LEAD ? '直接对负责人说' : `直接对 ${member} 说`) : page ? '给负责人发消息，或用 @ 指定成员' : ROUTER
  $('project-pill').hidden = !project
  $('project-pill').lastElementChild.textContent = project ? `${project.name}${member ? ` · ${face(member).name}` : ''}` : ''
  $('forms').hidden = !page
  $('form-chat').setAttribute('aria-pressed', String(!tree))
  $('form-tree').setAttribute('aria-pressed', String(tree))
  $('talk').classList.toggle('team-chat', !!page)
  $('form-chat').classList.toggle('on', !tree)
  $('form-tree').classList.toggle('on', tree)
  $('team-stop').hidden = !page || !team.data?.working
  $('tree').hidden = !tree
  if (!tree) $('tree-tip').hidden = true
  document.querySelector('.chat').classList.toggle('planned', tree)
  $('back').hidden = !view && !scope
}
function route() {
  const [, project, member] = PROJECT.exec(location.hash) ?? []
  const ticket = location.hash === '#/new' ? NEW : SESSION.exec(location.hash)?.[1] ?? (member ? `@${decodeURIComponent(member)}` : undefined)
  // A project that is not there, as after it was removed, leads to the chat outside of projects.
  if (project && !state.projects.has(project)) return go()
  open(ticket, project)
}
/** Goes to a ticket's conversation, to a project or to one of its team (`@<name>`), or without either back to the chat with the assistant; what is open beside either closes. */
function go(ticket, project) {
  show()
  if (ticket?.startsWith('@')) location.hash = `/p/${project}/@${encodeURIComponent(ticket.slice(1))}`
  else if (ticket) location.hash = ticket === NEW ? '/new' : `/c/${ticket}`
  else if (project) location.hash = `/p/${project}`
  else if (location.hash) history.pushState(null, '', location.pathname + location.search)
  route()
}

/** Asks the person something over the page: a name, or whether to go on. `run` is given what they wrote; what it refuses is told here, and the question stays. */
function ask({ title, text, field, draft, label, danger, run, inputLabel = '待确认的记忆' }) {
  const box = el('form', 'peek-box ask')
  box.innerHTML = `<header><b>${escape(title)}</b><button type="button" aria-label="关闭">×</button></header><div class="ask-body">${text ? `<p>${escape(text)}</p>` : ''}`
    + `${draft !== undefined ? `<textarea name="answer" aria-label="${escape(inputLabel)}" rows="${draft ? 6 : 3}" required></textarea>` : field ? `<input name="answer" placeholder="${escape(field)}" maxlength="60" autocomplete="off" required>` : ''}<div class="machine-error" hidden></div>`
    + `<div class="ask-foot"><button type="button">取消</button><button type="submit" class="${danger ? 'danger' : ''}">${escape(label)}</button></div></div>`
  if (draft !== undefined) box.elements.answer.value = draft
  const [shut, cancel, submit] = box.querySelectorAll('button'), error = box.querySelector('.machine-error'), close = overlay(box)
  shut.onclick = cancel.onclick = close
  box.onsubmit = async (event) => {
    event.preventDefault()
    submit.disabled = true
    try {
      await run(box.elements.answer?.value.trim())
      close()
    } catch (problem) {
      error.textContent = problem.message
      error.hidden = false
      submit.disabled = false
    }
  }
  ;(box.elements.answer ?? cancel).focus()
}
$('memory-review').onclick = async ({ currentTarget: button }) => {
  const id = view, path = `/api/tickets/${id}/memory/proposal`
  button.disabled = true
  try {
    const proposal = await api(path)
    if (view !== id) return
    ask({ title: '核对记忆', text: '以下内容由本次任务提取。请核对并修改，确认后将用于今后的任务。取消会保留候选内容。', draft: proposal.text, label: '确认记住',
      run: async text => {
        await api(path, 'POST', { version: proposal.version, text })
        if (view === id) button.hidden = true
      } })
  } catch (error) {
    if (view === id) problem(error.message)
  } finally { button.disabled = false }
}
$('memory-retry').onclick = async ({ currentTarget: button }) => {
  const id = view
  button.disabled = true
  try {
    await api(`/api/tickets/${id}/memory/retry`, 'POST')
    if (view === id) problem('已提交补写，成功后补写按钮会消失')
  } catch (error) {
    if (view === id) problem(error.message)
  } finally { button.disabled = false }
}
$('session-remove').onclick = () => {
  const ticket = state.tickets.get(view)
  if (!ticket) return
  ask({ title: `删除会话「${ticket.title}」`, danger: true, label: '删除会话',
    text: '这个会话的对话、主聊天里的相关消息、云端的会话文件夹和里面的文件、任务记忆都会被删除，正在进行的工作会被停止。如果已启用远端摘要联动删除，也会删除匹配的导入摘要。你自己设备上的文件不会动。删除后无法恢复。',
    run: async () => {
      const { tickets } = await api(`/api/tickets/${ticket.id}`, 'DELETE')
      state.tickets = new Map(tickets.map((each) => [each.id, each]))
      for (const [seq, entry] of state.entries) if (entry.ticket === ticket.id) state.entries.delete(seq)
      drafts.delete(keyOf(ticket.id))
      go()
    } })
}
/** A new project is named, and is there: what the person writes in it next starts its team. */
const newProject = () => ask({ title: '创建项目', field: '项目名称，如长上下文推理评测', label: '创建',
  text: '项目会获得独立工作目录。建好后可以设定研究约束，或直接把任务交给负责人。',
  run: async (name) => {
    const { project, projects } = await api('/api/projects', 'POST', { name })
    state.projects = new Map(projects.map((each) => [each.id, each]))
    go(undefined, project.id)
  } })
function removeProject(project) {
  ask({ title: `删除项目「${project.name}」`, danger: true, label: '删除项目',
    text: `云端的项目文件夹 ${project.folder} 和里面的所有文件、这个项目的团队和对话都会被删除，正在进行的工作会被停止。你自己设备上的文件不会动。删除后无法恢复。`,
    run: async () => {
      const { projects } = await api(`/api/projects/${project.id}`, 'DELETE')
      state.projects = new Map(projects.map((each) => [each.id, each]))
      for (const key of [...drafts.keys()]) if (key.startsWith(`p:${project.id}`)) drafts.delete(key)
      go()
      show('projects')
    } })
}
// A project, beside its chat: its document, which its lead writes as the work goes and the person may write themselves,
// the machines it works on, and the way to remove it. `editing` while the person writes the document.
// Project views share the durable board. An annotation starts an editable chat draft with an exact reference.
const relations = { direct: '直接使用', indirect: '间接使用', 'reported-copy': '成员报告使用了匹配的快照副本，未经独立核验', 'same-source': '原机同路径，校验值相同', 'different-version': '原机同路径不同版本', 'unknown-version': '原机同路径，版本未知' }
const studyLink = (label, onclick, style = 'link') => Object.assign(el('button', style, escape(label)), { type: 'button', onclick })
function researchView(page) {
  shownProject.page = page
  if (panel !== 'project') show('project')
  else renderProject()
}
function researchPanel(project, data, about, where, foot) {
  const ref = data.revision, route = `/api/projects/${project.id}`
  const tabs = el('nav', 'study-tabs'), items = [tabs], page = shownProject.page ?? 'overview'
  const add = (key, label) => tabs.append(studyLink(label, () => researchView(key), page === key ? 'selected' : ''))
  add('overview', '研究概览')
  tabs.append(studyLink('对话', () => { show(); if (view) go(undefined, project.id); $('form-chat').click() }, ''))
  add('evidence', '成果与证据')
  add('runs', '研究过程')
  add('team', '团队与资源')
  const note = text => el('p', 'hint-text', escape(text))
  const card = title => el('article', 'task study-card', `<b>${escape(title)}</b>`)
  const actions = (...buttons) => { const row = el('div', 'study-actions'); row.append(...buttons); return row }
  const annotate = text => {
    show()
    if (view) go(undefined, project.id)
    input.value = (input.value ? input.value + '\n' : '') + text + ' '
    input.focus()
  }
  const meter = data.budget
  const spending = `模型估算 $${meter.cost.toFixed(4)}${meter.ceiling == null ? '' : ' / $' + meter.ceiling} · ${meter.calls} 次调用`
  const lookup = new Map(data.evidence.map(e => [e.id, e]))
  const jump = id => {
    researchView('evidence')
    const dest = document.getElementById('proof-' + id)
    if (dest) { dest.scrollIntoView({ block: 'center' }); dest.focus() }
  }
  const cite = (ids, label) => ids.map(id => {
    const e = lookup.get(id)
    return studyLink(label + ' · ' + (e ? `${e.machine} / ${e.name} v${e.version}` : id), () => jump(id))
  })
  const stale = n => n.protocol != null && n.protocol !== ref.protocolVersion
  const entries = [...branchModel(data).nodes.entries()].slice(1).reverse()
  const byTask = new Map()
  for (const e of data.evidence) {
    if (!byTask.has(e.task)) byTask.set(e.task, [])
    byTask.get(e.task).push(e.id)
  }
  const open = entries.filter(([, n]) => n.state === 'working')
  const stop = name => studyLink('停止该成员', () => ask({ title: '停止 ' + name, label: '停止', danger: true,
    text: '将停止这位成员正在进行和排队的任务。已提交到外部的作业需要单独核对。',
    run: async () => { await api(route + '/stop?member=' + encodeURIComponent(name), 'POST', {}); await loadTeam() } }))
  const runCard = ([id, n]) => {
    const [status] = nodeStatus(n)
    const row = card(`${id} · ${status} · ${n.to === LEAD ? '负责人' : n.to}${n.machine ? ' / ' + n.machine : ''}`)
    row.append(note(n.title))
    if (stale(n)) row.append(note('使用旧口径 v' + n.protocol))
    if (n.reason) row.append(note(n.reason))
    if (n.replyKind === 'combined') row.append(note('下方回报来自主任务，问题可能仍未解决。'))
    if (n.checkpoint) row.append(note(jobNotice(n)))
    row.append(actions(studyLink('任务与回报', () => showNode(id)),
      ...(n.retryOf ? [studyLink('重试自 ' + n.retryOf, () => showNode(n.retryOf))] : []),
      ...(n.once ? [studyLink('临时成员记录', () => { show(); go('@' + (n.state === 'working' ? n.to : '@' + id), project.id) })] : []),
      ...cite(n.inputs ?? [], '输入'), ...cite(byTask.get(id) ?? [], '交付'),
      ...(n.state === 'working' && n.to !== LEAD ? [stop(n.to)] : []),
      studyLink('追问', () => annotate(`[任务 ${id}]`))))
    return row
  }
  if (page === 'overview') {
    const badge = card(ref.finding || `${findingLabel(ref)} · 研究记录 v${ref.version}`)
    if (ref.finding) badge.append(note(`上述结论 · ${findingLabel(ref)} · 研究记录 v${ref.version}`))
    if ([...ref.basis, ...ref.against].some(id => !lookup.get(id)?.available)) badge.append(note('部分引用缺少可用快照，复核前请先确认来源。'))
    if (ref.version > 0) badge.append(note(`${ref.by === 'lead' ? '负责人' : '你'}更新于 ${new Date(ref.at).toLocaleString()}`))
    badge.append(note(spending + (ref.localOnly ? ' · 个人设备仅登记原机引用' : '')), note(`${open.length} 项进行中 · ${data.evidence.length} 份成果 · ${data.members.length} 名成员`),
      note(ref.protocol ? `研究约束 v${ref.protocolVersion} · ${ref.protocol}` : '可在研究记录中设定研究约束，只有你能改动。'),
      actions(...cite(ref.basis, '依据'), ...cite(ref.against, '反证'), studyLink('批注', () => annotate(`[研究记录 v${ref.version} · 口径 v${ref.protocolVersion}]`))))
    const history = card('历史版本'), picker = el('select'), body = el('div', 'study-history')
    picker.setAttribute('aria-label', '查看研究记录版本')
    for (let i = ref.version; i >= 0; i--) picker.add(new Option('v' + i, String(i)))
    const display = async () => {
      const v = Number(picker.value)
      try {
        const r = v === ref.version ? ref : await api(route + '/document?version=' + v)
        if (Number(picker.value) !== v) return
        body.replaceChildren(...(r.finding ? [el('b', '', escape(r.finding))] : []),
          note(`${findingLabel(r)} · ${({ lead: '负责人', person: '你', legacy: '初始版本' })[r.by]} ${r.at ? new Date(r.at).toLocaleString() : ''}`),
          note(r.protocol || '未设研究约束'), el('div', 'task-body md', markdown(r.text)),
          actions(...cite(r.basis,'依据'), ...cite(r.against,'反证'), studyLink('追问此版本', () => annotate(`[研究记录 v${v}]`))))
      } catch (err) { body.replaceChildren(note(err.message)) }
    }
    history.append(picker, body)
    picker.add(new Option('选择版本', ''), 0)
    picker.value = ''
    picker.onchange = () => picker.value === '' ? body.replaceChildren() : void display()
    items.push(badge, about, ...open.slice(0, 3).map(runCard), ...(ref.version ? [history] : []))
  } else if (page === 'evidence') {
    if (data.evidence.length >= 2) items.push(studyLink('对比两份成果', () => workspace.compare()))
    items.push(Object.assign(el('a', 'study-export', '导出研究记录与成果清单 ↓'), { href: route + '/export', download: '' }))
    if (!data.evidence.length) items.push(note('成员交付后，成果版本、方法和数据来源会显示在这里。'))
    for (const e of [...data.evidence].reverse()) {
      const row = card(`${e.name} · v${e.version}`)
      row.id = 'proof-' + e.id
      row.tabIndex = -1
      row.append(note(`${e.author} / ${e.machine} · ${sizeText(e.size)} · ${new Date(e.at).toLocaleString()}`),
        note(`${stale(e) ? '旧口径' : '研究口径'} v${e.protocol} · ${e.method}`))
      const detail = el('details', '', '<summary>来源与校验</summary>')
      detail.append(note(e.id), note(e.path), note(e.sha256 ? 'SHA-256 ' + e.sha256 : '仅原机引用，文件可能变化。'))
      for (const s of e.sources ?? []) detail.append(note(`成员声明的原机输入 · ${s.path}\n${s.sha256 ? 'SHA-256 ' + s.sha256 : '版本未知'}`))
      const impact = el('details', '', '<summary>查看影响范围</summary>')
      const links = el('div', 'study-links')
      impact.append(links)
      const load = async (offset = 0) => {
        const pending = note('正在读取…')
        links.append(pending)
        try {
          const result = await api(route + '/results?impact=' + e.id + '&offset=' + offset)
          const role = kind => kind ? ` · 记录 v${result.revision} 的${kind === 'basis' ? '依据' : '反证'}` : ''
          if (!offset) {
            if (result.cited) links.append(note('本成果' + role(result.cited)))
            links.append(note('仅列出已登记且有权查看的关联。原机输入由成员声明。未列出的成果仍可能受影响。'))
            if (!result.page.length) links.append(note('暂无关联成果。'))
          }
          for (const r of result.page) {
            const label = relations[r.relation] + (r.path ? ' · ' + r.path : '') + role(r.cited)
            links.append(actions(...cite([r.id], label)))
          }
          if (result.next != null) {
            const more = studyLink('更多关联', () => { more.remove(); void load(result.next) })
            links.append(more)
          }
        } catch (err) {
          links.append(note(err.message))
        } finally { pending.remove() }
      }
      impact.ontoggle = () => { if (impact.open && !links.childElementCount) void load() }
      const preview = el('div', 'study-preview')
      const reference = `[成果 ${e.id} · ${e.name} v${e.version} · ${e.task} · 口径 v${e.protocol}]`
      const inspect = studyLink('查看与选段', async () => {
        if (preview.childElementCount) { preview.replaceChildren(); return }
        inspect.disabled = true
        try {
          await previewSnapshot(preview, route + '/results?id=' + encodeURIComponent(e.id), e, (range, text) =>
            annotate(reference + ' ' + range + '\n> ' + text.replaceAll('\n', '\n> ') + '\n'))
        } finally { inspect.disabled = false }
      })
      row.append(detail, impact, actions(
        ...(e.available && e.size <= 2 * 1024 * 1024 ? [inspect] : []),
        e.available ? Object.assign(el('a', 'link', '下载快照'), { href: route + '/results?id=' + e.id, download: e.name }) : note(e.sha256 ? '访问受限' : '仅原机'),
        studyLink(e.task + ' 回报', () => showNode(e.task)), ...cite(e.used, '输入'),
        studyLink('引用并追问', () => annotate(reference))), preview)
      items.push(row)
    }
  } else if (page === 'runs') {
    items.push(studyLink('打开研究树', () => { show(); if (view) go(undefined, project.id); $('form-tree').click() }))
    if (!entries.length) items.push(note('发出研究问题后，可以在这里逐项核对任务、回报和交付。'))
    if (entries.length) {
      const query = el('select')
      query.setAttribute('aria-label', '按研究问题筛选')
      query.add(new Option('全部研究问题', ''))
      for (const [id, n] of entries) if (!n.under) query.add(new Option(id + ' · ' + n.title, id))
      const key = project.id + ':question'
      query.value = shownProject[key] ?? ''
      if (query.selectedIndex < 0) query.value = ''
      query.onchange = () => { shownProject[key] = query.value; renderProject() }
      items.push(query)
      const related = ([id, n]) => {
        if (!query.value) return true
        if (n.origin) return n.origin === query.value
        let root = id
        while (n?.under) { root = n.under; n = data.nodes[root] }
        return root === query.value
      }
      items.push(...entries.filter(related).map(runCard))
    }
  } else {
    const roster = card('项目成员')
    if (data.members.some(m => m.unavailable && !m.once)) roster.append(note('有成员的设备授权已失效。先在下方勾选设备，再点成员名称，选择「编辑」并重新确认工作位置。'))
    const archive = async (member, restore) => {
      try { await api(route + '/archive', 'POST', { member, restore }); await loadTeam() } catch (err) { problem(err.message) }
    }
    roster.append(studyLink('负责人 · 工作过程', () => go('@' + LEAD, scope)))
    for (const m of data.members) roster.append(actions(studyLink(`${m.name} · ${m.machine}${m.once ? ' · 临时' : m.unavailable ? ' · 待授权' : ''}`, () => showMember(m.name)),
      ...(data.busy.includes(m.name) ? [stop(m.name)] : m.once ? [] : [studyLink('归档', () => archive(m.name, false))])))
    for (const name of data.archived) roster.append(actions(note(name + ' · 已归档'), studyLink('恢复', () => archive(name, true))))
    roster.append(studyLink('新增成员', () => showMember()))
    const budget = card('项目模型预算')
    const ceiling = Object.assign(el('input'), { type: 'number', min: '0', step: 'any', placeholder: '项目上限（美元）', value: meter.ceiling ?? '' })
    ceiling.setAttribute('aria-label', '项目累计模型预算')
    budget.append(note(spending), note('自启用项目计量起累计。达到上限后暂停新派工，已开始的调用可能超出预算。留空仅使用账户限额。'),
      actions(ceiling, studyLink('保存预算', async () => {
        if (!ceiling.reportValidity()) return
        try { await api(route + '/budget', 'PUT', { ceiling: ceiling.value === '' ? null : Number(ceiling.value) }); await loadTeam() }
        catch (err) { problem(err.message) }
      })))
    items.push(budget, roster, where, foot)
  }
  $('project').replaceChildren(...items)
}

const shownProject = { editing: false }
function loadProject() {
  if (!state.projects.has(scope)) return show()
  shownProject.editing = false
  renderProject()
  if (!team.data) void loadTeam()
}
function renderProject() {
  const project = state.projects.get(scope)
  if (!project || panel !== 'project' || shownProject.editing) return
  $('project-name').textContent = project.name
  const data = team.id === project.id && team.data
  if (!data) return $('project').replaceChildren()
  const { document: text, revision } = data
  const about = el('div', 'task'), head = el('div', 'card-head', '<span class="card-title">研究记录</span>'), edit = el('button', 'link', '编辑')
  edit.type = 'button'
  edit.onclick = () => {
    shownProject.editing = true
    const form = el('form', 'machine-form', '<label>研究约束 · 仅你可改<textarea name="protocol" maxlength="4000" placeholder="判据、数据使用范围、实验窗口"></textarea></label><label class="local-only"><input type="checkbox" name="localOnly">个人设备仅登记原机引用</label><small>限制成果快照的交付与读取。不会清除已有副本，也不约束 Shell、模型或网络。</small><label>研究记录<textarea name="text" maxlength="16000" placeholder="# 研究问题&#10;&#10;# 目标与完成标准&#10;&#10;# 方法与思路&#10;&#10;# 已经确定的结论"></textarea></label><div class="machine-error" hidden></div><div class="task-foot"><span>临时成员只读约束，不读研究记录</span><button type="button" class="plain">取消</button><button type="submit">保存</button></div>')
    form.elements.text.value = text
    form.elements.protocol.value = revision.protocol
    form.elements.localOnly.checked = revision.localOnly
    const done = () => { shownProject.editing = false; renderProject() }
    form.querySelector('.plain').onclick = done
    form.onsubmit = async (event) => {
      event.preventDefault()
      try {
        const data = await api(`/api/projects/${project.id}/document`, 'PUT', { text: form.elements.text.value, protocol: form.elements.protocol.value, localOnly: form.elements.localOnly.checked, base: revision.version })
        if (team.id === project.id) { team.data = data; renderTree() }
        done()
      } catch (problem) {
        Object.assign(form.querySelector('.machine-error'), { textContent: problem.message, hidden: false })
      }
    }
    about.replaceChildren(head, form)
    form.elements.text.focus()
  }
  head.append(edit)
  about.append(head, text.trim() ? el('div', 'task-body md', markdown(text))
    : el('p', 'hint-text', '写下研究问题、方法与判据，负责人会在工作中更新研究记录。'))
  // The machines the project works on: the person may give it more, or take one back, while the work goes on.
  const where = el('div', 'task', '<div class="card-head"><span class="card-title">设备</span></div>'), places = el('div', 'places')
  places.append(...placesPicker(project))
  where.append(places)
  const remove = el('button', 'link danger', '删除项目'), foot = el('div', 'task-foot', `<span title="${escape(project.folder)}">云端 ${escape(project.folder)}</span>`)
  remove.type = 'button'
  remove.onclick = () => removeProject(project)
  foot.append(remove)
  researchPanel(project, data, about, where, foot)
}

// Keep task completion separate from research findings.
const STANDS = { assigned: ['已分派', 'run'], reporting: ['汇总中', 'run'], unanswered: ['暂无答复', ''], combined: ['未单独答复', ''], working: ['进行中', 'run'], answered: ['已答复', 'ok'], failed: ['未完成', 'bad'], stopped: ['已停止', ''] }
const nodeStatus = node => STANDS[node.state] ?? [node.state, '']
const workspace = researchWorkspace({
  api, overlay, flat, markdown, researchView, showNode, lineOf: id => lineOf(id), problem, loadTeam,
  current: () => team.data,
  cite: citeProject, sourceLinks,
  revealReply: id => {
    const row = lineAt(id)
    if (!row) return false
    focusReply(row)
    row.querySelector('.who')?.focus({ preventScroll: true })
    return true
  },
  askLead: (source, excerpt, exact = false) => {
    const project = team.id, recipient = addressed(input.value)?.to
    const prepare = () => {
      if (project !== team.id || view) return
      if (exact) setProjectQuote('引用「' + source + '」\n> ' + excerpt.replaceAll('\n', '\n> '))
      else citeProject(source, excerpt)
      mention(LEAD)
    }
    if (projectQuote || recipient && recipient !== LEAD) {
      ask({ title: '改为追问负责人？', text: '将引用选中的研究内容并提及负责人。草稿正文和附件会保留，原引用和收件人会被替换。', label: '替换并起草', run: prepare })
    } else prepare()
  },
  chat: (text = '') => {
    if (panel) show()
    if (text) {
      input.value = (input.value ? input.value + '\n' : '') + text + ' '
      input.dispatchEvent?.(new Event('input'))
    }
    input.focus()
  },
})
function renderTree() {
  if (view || !scope || !treeShown) return
  const data = team.data
  workspace.render(data, team.lines, face, state.activity)
}
/** A line of the project's chat by its id: one that was read, or read now. */
const lineOf = async (id) => team.lines.get(id) ?? (await api(`/api/projects/${team.id}/lines?after=${id - 1}`)).lines.find((line) => line.id === id)
/** A request of the project's team, over the page: what was asked and what was answered, and the way to what the one asked did. */
async function showNode(id) {
  const node = team.data && branchModel(team.data).nodes.get(id), project = team.id
  if (!node) return
  const [label, tone] = nodeStatus(node), to = face(node.to), from = node.from === PERSON ? '你' : face(node.from).name
  const box = el('div', 'peek-box role-box', `<header><b>${escape(id)}</b><span class="chip ${tone}">${escape(label)}</span><em>${escape(from)} → ${escape(to.name)}</em><button type="button" aria-label="关闭">×</button></header>`
    + '<div class="role-body"><div class="md"><div class="none">正在读取…</div></div></div><div class="ask-foot"><span class="hint-text"></span><button type="button"></button></div>')
  const [shut, process] = box.querySelectorAll('button'), body = box.querySelector('.md'), close = overlay(box)
  shut.onclick = close
  box.querySelector('.hint-text').textContent = [node.under ? `属于 ${node.under}` : '', node.after ? `接着 ${node.after} 的结果` : '', node.machine, node.reason, node.replyKind === 'combined' ? '沿用主任务报告' : ''].filter(Boolean).join(' · ')
  const target = () => [...timeline.querySelectorAll('.row[data-ref]')].findLast((row) => row.dataset.ref === id)
  if (!view && target()) {
    const locate = el('button', 'locate', '定位对话')
    locate.onclick = () => {
      close()
      if (team.id !== project) return
      const row = target()
      row?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
      row?.querySelector('.node-ref')?.focus({ preventScroll: true })
    }
    process.before(locate)
  }
  let follow, citation
  if (!to.gone && !to.unavailable && !node.once && !to.once && !(to.at > node.at)) {
    follow = el('button', 'follow', `追问 ${escape(to.name)}`)
    follow.disabled = true
    follow.onclick = () => {
      close()
      if (team.id !== project) return
      if (view) go(undefined, project)
      citeProject(citation.source, citation.text)
      mention(node.to)
    }
    process.before(follow)
  }
  Object.assign(process, { textContent: `查看 ${to.name} 的工作过程`, onclick: () => { close(); if (team.id === project) go(`@@${id}`, project) } })
  try {
    const [asked, answer] = await Promise.all([lineOf(node.ask), node.answer ? lineOf(node.answer) : undefined])
    const direct = node.state === 'answered' && answer?.text
    const source = direct ? answer : asked
    if (follow && source?.text) {
      citation = { source: (direct ? '答复 ' : '问题 ') + id + ' · ' + moment(source.at), text: source.text }
      follow.disabled = false
    }
    const rest = answer ? `<h4>${escape(to.name)}${answer.type === 'fail' ? '没有得出结果' : '的回答'}</h4>${answer.type === 'fail' ? `<p>${escape(answer.reason)}</p>` : markdown(answer.text, fileOf(node.to))}`
      : `<p class="quiet">${['working', 'assigned', 'reporting'].includes(node.state) ? '还在进行中…' : node.state === 'stopped' ? '已被停止，没有回答。' : '这一轮结束了，没有留下回答。'}</p>`
    if (team.id !== project || !body.isConnected) return
    body.innerHTML = '<h4>' + escape(from) + '的请求</h4>' + markdown(asked?.text ?? node.title, fileOf(node.from))
    workspace.linkEvidence(body, node.at)
    const reply = el('div', '', rest)
    workspace.linkEvidence(reply, answer?.at)
    body.append(reply)
  } catch (problem) {
    body.innerHTML = `<div class="none">${escape(problem.message)}</div>`
  }
}
addEventListener('hashchange', route)
addEventListener('popstate', route)

/** A size as it is read: in the unit that fits it. */
const sizeText = (bytes) => (bytes < 1024 ? `${bytes} B` : bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : bytes < 1024 ** 3 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${(bytes / 1024 ** 3).toFixed(2)} GB`)

// Who is signed in: their name and password, their sign-ins, which they end one by one, and for an administrator the people.
const account = { person: undefined, signIn: undefined, singleUser: false }
const masked = (phone) => `${phone.slice(0, 3)}****${phone.slice(-4)}`
function accountProblem(text) {
  $('account-error').textContent = text ?? ''
  $('account-error').hidden = !text
}
const accountAct = (text, run) => {
  const button = el('button', '', text)
  button.onclick = () => run().then(() => accountProblem(), (error) => accountProblem(error.message))
  return button
}
/**
 * Asks the person to show that it is them, over the page: with their password, when they have one, or with a code sent
 * to their phone. Settles once they did; whoever shuts it did not, and what asked for it is not done.
 */
function confirmSelf() {
  const { promise, resolve, reject } = Promise.withResolvers()
  const over = el('dialog', 'peek'), box = el('div', 'peek-box confirm-box'), phone = masked(account.person.phone)
  box.innerHTML = `<header><b>验证身份</b><button type="button" aria-label="关闭">×</button></header>
    <form novalidate>
      <div class="sign-ways" role="group" aria-label="验证方式">
        <button type="button" data-way="code">短信验证码</button>
        <button type="button" data-way="password">登录密码</button>
      </div>
      <p class="hint-text" role="status"></p>
      <div class="sign-field"><input name="password" type="password" autocomplete="current-password" aria-label="登录密码" placeholder="登录密码" maxlength="128"></div>
      <div class="sign-field">
        <input name="code" inputmode="numeric" aria-label="短信验证码" autocomplete="one-time-code" placeholder="短信验证码" maxlength="6">
        <button type="button">获取验证码</button>
      </div>
      <div class="machine-error" role="alert" hidden></div>
      <div class="ask-foot"><button type="button">取消</button><button type="submit">确认</button></div>
    </form>`
  const form = box.querySelector('form'), [ways, hint, passwords, codes, error, foot] = form.children
  const [cancel, go] = foot.children, send = codes.querySelector('button'), password = form.elements.password
  const hidePassword = authFields(form)
  ways.hidden = !account.person.password
  let byCode = !account.person.password
  const close = (settle) => { over.close(); over.remove(); settle() }
  const refuse = () => close(() => reject(new Error('没有验证身份，这个操作没有进行')))
  over.oncancel = refuse
  const fail = (text) => { error.textContent = text ?? ''; error.hidden = !text }
  const draw = () => {
    passwords.hidden = password.disabled = byCode
    codes.hidden = form.elements.code.disabled = !byCode
    hidePassword()
    for (const button of ways.children) button.setAttribute('aria-pressed', String((button.dataset.way === 'code') === byCode))
    hint.textContent = byCode ? `向 ${phone} 发送验证码，验证码 5 分钟内有效。` : '请输入登录密码，验证后 10 分钟内无需再次验证。'
    fail()
    const field = byCode ? form.elements.code : password
    field.focus()
  }
  for (const button of ways.children) button.onclick = () => {
    if (button.getAttribute('aria-pressed') === 'true' || go.disabled) return
    byCode = button.dataset.way === 'code'
    draw()
  }
  send.onclick = async () => {
    send.disabled = true
    try {
      const response = await fetch('/api/auth/sms/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ purpose: 'confirm' }) })
      const result = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(result.error ?? '验证码没有发出去')
      fail()
      if (byCode) {
        if (result.delivery === 'log') hint.textContent = '本地开发模式不会发送短信。请改用密码，或在服务日志中查看验证码。'
        else if (result.delivery === 'sms') hint.textContent = `请查看 ${phone} 的短信，验证码 5 分钟内有效。`
        form.elements.code.focus()
      }
      for (let left = 60; left > 0 && over.isConnected; left--) {
        send.textContent = `${left} 秒后重发`
        await new Promise((next) => setTimeout(next, 1000))
      }
    } catch (problem) {
      fail(problem.message)
    }
    send.textContent = '获取验证码'
    send.disabled = false
  }
  box.querySelector('header button').onclick = cancel.onclick = refuse
  over.onclick = (event) => { if (event.target === over) refuse() }
  form.onsubmit = async (event) => {
    event.preventDefault()
    go.disabled = true
    try {
      const response = await fetch('/api/auth/reverify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(byCode ? { code: form.elements.code.value.trim() } : { password: password.value }) })
      if (response.status === 401) leave()
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? '没有验证成功')
      close(resolve)
    } catch (problem) {
      fail(problem.message)
    } finally {
      go.disabled = false
    }
  }
  over.append(box)
  document.body.append(over)
  over.setAttribute('aria-label', '验证身份')
  over.showModal()
  draw()
  return promise
}
function showPerson(person) {
  account.person = person
  $('admin-entry').hidden = account.singleUser || !person.admin
  $('avatar').textContent = [...person.name][0]?.toUpperCase() ?? '·'
  $('account-name').textContent = person.name
  $('account-role').textContent = account.singleUser ? '单用户' : person.admin ? '管理员' : '成员'
  $('account-phone').textContent = account.singleUser
    ? '单用户免登录模式（已关闭注册与短信登录）'
    : `${person.username ? `用户名 ${person.username} · ` : ''}手机号 ${masked(person.phone)} · ${person.password ? '已设置密码' : '没有设置密码，用短信验证码登录'}`
  $('account-password').hidden = account.singleUser
  $('sign-out').hidden = account.singleUser
  if (!account.singleUser) $('account-password').textContent = person.password ? '修改密码' : '设置密码'
}
/** What the models cost the person today: the sum, of how much a day may cost, and what each model had of it. */
function showUsage({ cost, limit, models }) {
  const tokens = (count) => (count >= 1e6 ? `${(count / 1e6).toFixed(2)}M` : count >= 1e3 ? `${(count / 1e3).toFixed(1)}k` : String(count))
  const limited = limit !== undefined, over = limited && cost >= limit
  $('usage').replaceChildren(
    el('div', 'card-head', `<span class="card-title">$${cost.toFixed(2)}${limited ? ` / $${limit.toFixed(2)}` : ''}</span>${over ? '<span class="chip bad">已到上限</span>' : ''}`),
    ...(limited ? [Object.assign(el('progress', over ? 'bad' : ''), { max: limit, value: Math.min(cost, limit) })] : []),
    el('div', 'task-body', models.map((model) => `${escape(model.model)}：${model.calls} 次调用，输入 ${tokens(model.input + model.cached)}（缓存命中 ${tokens(model.cached)}），输出 ${tokens(model.output)}，$${model.cost.toFixed(2)}`).join('<br>')
      || '今天还没有用过模型。'),
    el('p', 'hint-text', `费用按模型的标价估算，北京时间早上 8 点起重新计算。${limited ? '到了上限，当天不再接新的消息和任务，已经在做的会做完。' : ''}`))
}
async function loadAccount() {
  const [me, usage] = await Promise.all([api('/api/me'), api('/api/usage')])
  showUsage(usage)
  account.signIn = me.signIn
  account.singleUser = !!me.singleUser
  showPerson(me.person)
  const signInsEl = $('sign-ins'), signInsTitle = signInsEl.previousElementSibling
  if (signInsTitle) signInsTitle.hidden = account.singleUser
  signInsEl.hidden = account.singleUser
  if (!account.singleUser) {
    signInsEl.replaceChildren(...me.signIns.map((signIn) => {
      const node = el('div', 'task'), current = signIn.id === me.signIn
      node.append(el('div', 'card-head', `<span class="card-title">${escape(signIn.label)}</span>${current ? '<span class="chip ok">当前</span>' : signIn.kind === 'token' ? '<span class="chip">令牌</span>' : ''}`))
      const foot = el('div', 'task-foot', `<span>最近使用 ${day(signIn.lastUsed)} ${clock(signIn.lastUsed)}</span>`)
      if (!current) foot.append(accountAct('结束', async () => { await api(`/api/sign-ins/${signIn.id}`, 'DELETE'); await loadAccount() }))
      node.append(foot)
      return node
    }))
  }
  $('people-section').hidden = account.singleUser || !me.person.admin
  if (!account.singleUser && me.person.admin) renderPeople((await api('/api/people')).people)
}
// The person's name, and their password: one form, shown for the one being changed.
const accountForm = $('account-form'), CHANGES = {
  name: { title: '改名', hint: '', type: 'text', placeholder: '怎么称呼你', complete: 'name', max: 60, save: (name) => api('/api/me', 'PATCH', { name }) },
  password: { title: '登录密码', hint: '至少 8 位。保存后，其它浏览器上的登录会全部退出。', type: 'password', placeholder: '新密码', complete: 'new-password', max: 128, save: (password) => api('/api/auth/password', 'POST', { password }) },
}
let changing
function change(what) {
  changing = what
  accountForm.hidden = !what
  accountProblem()
  if (!what) return
  const { title, hint, type, placeholder, complete, max } = CHANGES[what], [head, note] = accountForm.children, field = accountForm.elements.value
  head.textContent = title
  note.textContent = hint
  note.hidden = !hint
  Object.assign(field, { type, placeholder, autocomplete: complete, maxLength: max, value: what === 'name' ? account.person.name : '' })
  field.focus()
}
$('account-rename').onclick = () => change(changing === 'name' ? undefined : 'name')
$('account-password').onclick = () => change(changing === 'password' ? undefined : 'password')
accountForm.querySelector('.plain').onclick = () => change()
accountForm.addEventListener('submit', async (event) => {
  event.preventDefault()
  try {
    await CHANGES[changing].save(accountForm.elements.value.value)
    change()
    await loadAccount()
  } catch (error) {
    accountProblem(error.message)
  }
})
function renderPeople(people) {
  $('people').replaceChildren(...people.map((person) => {
    const node = el('div', 'task'), self = person.id === account.person.id
    node.append(el('div', 'card-head', `<span class="card-title">${escape(person.name)}</span>${person.admin ? '<span class="chip">管理员</span>' : ''}${person.disabled ? '<span class="chip bad">已停用</span>' : ''}`))
    node.append(el('div', 'task-body', `${escape(person.phone)} · ${day(person.created)} 注册`))
    const foot = el('div', 'task-foot', `<span>${person.signIns ? `${person.signIns} 处登录 · 最近 ${day(person.lastUsed)}` : '现在没有登录'}</span>`)
    if (!self) foot.append(
      accountAct(person.disabled ? '启用' : '停用', async () => {
        const change = async () => renderPeople((await api(`/api/people/${person.id}/${person.disabled ? 'enable' : 'disable'}`, 'POST')).people)
        if (person.disabled) await change()
        else ask({ title: `停用 ${person.name}？`, text: '对方会立刻退出登录，重新启用前无法登录。', danger: true, label: '停用', run: change })
      }),
      accountAct('删除', async () => ask({ title: `删除 ${person.name}？`, danger: true, label: '删除成员',
        text: '对方会立刻退出登录。这个手机号再登录就是一个新成员，看不到现在的对话、项目和设备。',
        run: async () => renderPeople((await api(`/api/people/${person.id}`, 'DELETE')).people) })),
    )
    node.append(foot)
    return node
  }))
}
$('sign-out').onclick = async () => {
  await fetch('/api/sign-out', { method: 'POST' }).catch(() => {})
  leave()
}

// A browser that is not signed in signs in first, and is shown nothing else; nor is one whose person is new, until they filled in their profile.
const me = await fetch('/api/me').then((response) => (response.ok ? response.json() : response.status), () => 0)
if (me === 401 || me.person?.complete === false) leave()
else if (typeof me === 'number') problem('连不上服务，请稍后刷新页面')
else {
  account.signIn = me.signIn
  account.singleUser = !!me.singleUser
  showPerson(me.person)
  void feedback.load().catch(() => { /* A failed preference read must not block chat. */ })
  state.projects = new Map((await api('/api/projects')).projects.map((project) => [project.id, project]))
  await page()
  render()
  $('talk').classList.remove('waiting')
  scroller.scrollTop = scroller.scrollHeight
  listen()
  void loadMachines()
  // An address that names a conversation opens it.
  route()
  input.focus()
}
