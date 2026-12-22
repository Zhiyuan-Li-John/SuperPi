// The person's chat with the assistant: one stream of messages, and the tickets that came of them. Each ticket has a
// conversation of its own, where the person talks to its worker: picked from the chat or from the list beside the
// rail, it takes the chat's place, with the same box to write in, until the person goes back.
// A project is a team's: a lead, which the person writes to, and the members the lead or the person wrote. A project
// takes the chat's place, in one of two forms: the team's chat, where every request and every answer stands, whoever
// made it; or the research tree, the same requests each under the one it is a part of, with the chat beside it. What
// the lead or a member did is its own conversation, which takes the chat's place in turn.
const $ = (id) => document.getElementById(id)
const timeline = $('timeline'), scroller = $('scroll'), session = $('session'), input = $('input')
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

// The robot of each logo wears its everyday face, and now and then another one for a moment, as a child pulls faces.
// While the pointer is over the logo's square it wears the everyday face and looks where the pointer is.
for (const logo of document.querySelectorAll('.logo')) {
  logo.append($('bot').content.cloneNode(true))
  const [everyday, ...others] = logo.querySelectorAll('.bot-face > g')
  const wear = (face) => [everyday, ...others].forEach((each) => each.classList.toggle('on', each === face))
  let timer
  const play = () => {
    timer = setTimeout(() => {
      wear(others[Math.floor(Math.random() * others.length)])
      timer = setTimeout(() => { wear(everyday); play() }, 4000)
    }, 30000 + Math.random() * 30000)
  }
  const look = (event) => {
    const box = logo.getBoundingClientRect()
    const x = (event.clientX - box.left) / box.width * 2 - 1, y = (event.clientY - box.top) / box.height * 2 - 1, far = Math.max(1, Math.hypot(x, y))
    logo.style.setProperty('--x', x / far)
    logo.style.setProperty('--y', y / far)
  }
  logo.addEventListener('pointerenter', (event) => { clearTimeout(timer); wear(everyday); look(event); logo.classList.add('awake') })
  logo.addEventListener('pointermove', look)
  logo.addEventListener('pointerleave', () => { logo.classList.remove('awake'); clearTimeout(timer); play() })
  play()
}

const STATES = {
  'working': ['进行中', 'run'], 'working/queued': ['排队中', 'run'], 'idle': ['等待中', ''], 'person/answer': ['等你回答', 'warn'],
  'person/review': ['待确认', 'ok'], 'person/blocked': ['受阻', 'bad'], 'person/failed': ['失败', 'bad'], 'person/delivery': ['消息未送达', 'bad'],
  'completed': ['已完成', 'ok'], 'merged': ['已完成', 'ok'], 'closed': ['已关闭', ''], 'dropped': ['无需处理', ''], 'stopped': ['已停止', ''],
}
/** The states of a ticket that has ended. */
const ENDED = ['completed', 'merged', 'closed', 'dropped', 'stopped']
const TOOLS = { bash: '执行命令', read: '读取文件', write: '写入文件', edit: '修改文件', orchestrator_report: '汇报', orchestrator_ack: '确认', orchestrator_read: '查阅',
  subagent: '子代理', ask_human: '询问', deliver: '交付文件', read_ticket: '查阅任务', machines: '查看机器', memory_search: '检索记忆', memory_note: '记住', web_search: '搜索网页', web_fetch: '读取网页', ocr: '识别文档', skills_read: '读取技能',
  member: '安排成员', assign: '分派任务', stop: '停止任务', document: '写项目文档', list: '查看目录', ask: '向同事提问', answer: '回答提问', wait: '等待', copy: '拷贝文件' }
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
const team = { id: undefined, data: undefined, lines: new Map(), whole: false, sending: [], run: Promise.resolve(), next: undefined }

// Markdown, as far as a chat needs it. Everything is escaped first, so nothing a message holds becomes markup.
// Where the text is of someone who works on a machine, `file` leads to the files it names there: it gives the
// address of a path, of any a link or a picture names, and of one named in passing when it is in the project's folder.
const escape = (text) => text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])
/** A text as one line of plain words: without the marks of Markdown, and the brackets of a formula. */
const flat = (text) => text.replace(/[*`#]|\\[()[\]]/g, '').replace(/\s+/g, ' ')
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
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
}
// Mathematics (`\( \)`, `\[ \]`, `$ $`, `$$ $$`) is taken out of a text before anything else reads it, so that nothing
// of Markdown is seen in a formula, and is put back set by KaTeX; where the page has none, as it was written. Code keeps
// what it holds, and so does a sum of money: a dollar opens a formula only before a character, and closes one only
// after a character and before no digit.
const MATH = /(```[\s\S]*?(?:```|$)|`[^`\n]+`)|\\\[([\s\S]+?)\\\]|\$\$([\s\S]+?)\$\$|\\\((.+?)\\\)|(?<![\\$\w])\$(?=[^\s$])([^$\n]*?[^\s$\\])\$(?![\d$])/g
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
  const lines = source.replace(/\r/g, '').replace(/[\uE000\uE001]/g, '').replace(MATH, (all, code, block, dollars, inlined, dollar) => (code !== undefined ? all
    : hold(formula(block ?? dollars ?? inlined ?? dollar, (block ?? dollars) !== undefined, all)))).split('\n')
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
    } else if (/^\|.*\|\s*$/.test(line) && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? '')) {
      const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((cell) => inline(cell.trim(), file))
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
      for (; i < lines.length && lines[i].trim() && !/^```|^#{1,6}\s|^\s*([-*]|\d+\.)\s+/.test(lines[i]); i++) text.push(inline(lines[i], file))
      out.push(`<p>${text.join('<br>')}</p>`)
    }
  }
  return out.join('').replace(HELD, (_, index) => held[index])
}

const day = (at) => new Date(at).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' })
const clock = (at) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
/** When something was said, as it stands above it: the date and the time. */
const moment = (at) => `${new Date(at).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })} ${clock(at)}`
const el = (tag, className, html) => {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (html !== undefined) node.innerHTML = html
  return node
}

/** A ticket's card: how its task stands. On its own it leads to the task's conversation; `within` a line of the chat that does, it is a part of that line. */
function card(ticket, within) {
  const [label, tone] = STATES[ticket.state] ?? [ticket.state, '']
  const doing = state.activity.get(ticket.id)
  const live = ticket.working || doing?.working
  const team = (ticket.team ?? []).filter((member) => member.working), asks = ticket.asks ?? []
  const line = asks.length ? `等你授权：${asks[0].detail.replace(/\s+/g, ' ')}` : awaits(ticket) ? `等待设备 ${ticket.machine} 上线，连上后自动开始` : live ? (team.length ? `子代理工作中：${team.map((member) => `${member.name}（${member.machine}）`).join('、')}` : doingText(doing))
    : ticket.question ? `问题：${ticket.question}` : flat(ticket.summary).slice(0, 200)
  const node = el(within ? 'div' : 'button', 'card', `<div class="card-head"><span class="card-title">${escape(ticket.title)}</span><span class="chip ${asks.length || awaits(ticket) ? 'warn' : live ? 'run' : tone}">${asks.length ? '等你授权' : awaits(ticket) ? '等待设备' : live ? '进行中' : label}</span></div>${line ? `<div class="card-line ${asks.length || awaits(ticket) ? '' : live ? 'live' : ticket.question ? 'asks' : ''}">${escape(line)}</div>` : ''}`)
  if (within) return node
  node.type = 'button'
  // A ticket's card leads to its conversation, where the person talks to its worker.
  node.onclick = () => go(ticket.id)
  return node
}

/** The nodes of the steps that wait for the person's word, by ticket and step: one that is drawn stays as it is while the page is drawn again. */
const permits = new Map()
/** Paths of a step that are listed before the rest is counted. */
const PATHS = 6
/**
 * The steps of agents that wait for the person's word before they write on a device of theirs: what each would do
 * there, why it asks, and the answers there are. Allowing its folder from now on is offered where there is one.
 * `owner` is whose agents they are, a ticket's id or a project's Session; `who` names the agent of a step; `decide`
 * tells the service the person's answer.
 */
function permitNodes(owner, asks, who, decide) {
  const keys = new Set(asks.map((ask) => `${owner}/${ask.id}`))
  for (const key of permits.keys()) if (key.startsWith(`${owner}/`) && !keys.has(key)) permits.delete(key)
  return asks.map((ask) => {
    const key = `${owner}/${ask.id}`, had = permits.get(key)
    if (had) return had
    const what = ask.tool === 'bash' ? '执行这条命令' : `${TOOLS[ask.tool] ?? ask.tool}`
    const why = [ask.system ? `它会改动这台电脑的系统（${escape(ask.system)}）。` : '', ask.paths.length
      ? `它要写到免授权目录之外：${ask.paths.slice(0, PATHS).map((path) => `<code>${escape(path)}</code>`).join('、')}${ask.paths.length > PATHS ? ` 等 ${ask.paths.length} 处` : ''}` : ''].filter(Boolean).join('')
    const node = el('div', 'permit', `<div class="permit-head"><b>需要你的授权</b><span class="chip">${ICONS.device}${escape(ask.machine)}</span>${ask.agent ? `<span class="chip">${escape(ask.agent)}</span>` : ''}</div>`
      + `<p>${escape(who(ask))}要在 ${escape(ask.machine)} 上${what}：</p><pre>${escape(ask.detail)}</pre><p>${why}</p>`)
    const acts = el('div', 'acts'), error = el('div', 'machine-error')
    error.hidden = true
    const answer = (choice) => async () => {
      for (const button of acts.children) button.disabled = true
      try {
        await decide(ask, choice)
        render()
      } catch (problem) {
        Object.assign(error, { textContent: problem.message, hidden: false })
        for (const button of acts.children) button.disabled = false
      }
    }
    const button = (text, choice, className = '') => Object.assign(el('button', className, text), { type: 'button', onclick: answer(choice) })
    acts.append(button('允许这一次', 'once', 'primary'), ...(ask.folders.length ? [Object.assign(button('以后都允许这个目录', 'always'), { title: ask.folders.join('\n') })] : []), button('拒绝', 'deny', 'danger'))
    node.append(acts, error, el('p', 'hint-text', ask.folders.length
      ? `“以后都允许这个目录”会把 ${ask.folders.map((folder) => `<code>${escape(folder)}</code>`).join('、')} 加入 ${escape(ask.machine)} 的免授权目录，之后写这里不再询问；可以在「设备」里收回。`
      : ask.system ? '改动系统的步骤只能逐次授权。' : '这一步写入的位置太多，或者是整块磁盘，只能逐次授权。'))
    permits.set(key, node)
    return node
  })
}

/** The steps of a ticket's agents that wait for the person's word. */
const ticketPermits = (ticket) => (ticket ? permitNodes(ticket.id, ticket.asks ?? [], (ask) => (ask.agent ? '子代理' : '智能体'), async (ask, choice) => {
  state.tickets = new Map((await api(`/api/tickets/${ticket.id}/asks/${encodeURIComponent(ask.id)}`, 'POST', { choice })).tickets.map((each) => [each.id, each]))
}) : [])

/**
 * The files a message came with, each opening: an image is its own mark. One still on its way to the service only has
 * its name. With `look`, those a task handed the person, each is shown over the page first, where it can be saved.
 */
function sentFiles(files, look = false) {
  const sent = el('div', 'sent-files')
  for (const file of files) {
    const link = el('a', 'sent-file', `<span>${escape(file.name)}</span>`)
    link.title = `${file.name} · ${sizeText(file.size)}`
    if (file.id) Object.assign(link, { href: `/api/uploads/${file.id}`, target: '_blank', rel: 'noopener' })
    // Not when the person asks for it in a tab of its own.
    if (file.id && look) link.onclick = (event) => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey) { event.preventDefault(); peek({ href: link.href, name: file.name, size: file.size }) } }
    link.prepend(thumb(file.name, file.id && IMAGE.test(file.name) && file.size <= PREVIEW ? link.href : undefined))
    sent.append(link)
  }
  return sent
}

// A project's chat is its team's. In it stands what was asked and what was answered, whoever it was: the person and
// the lead to each other, the lead's tasks for the members and their answers, what the members asked each other, and
// what the person wrote to a member by name; who joined the team or left it; and what was stopped.
/** By what name the assistant speaks in its own chat. */
const ASSISTANT = 'ScienceLab'
const TONES = ['#2563eb', '#059669', '#d97706', '#7c3aed', '#db2777', '#0891b2', '#65a30d', '#dc2626']
/** One of the shown project's team as the page shows them: the lead, a member as it is now, or one that left (`gone`). A member keeps its colour whoever else comes or goes. */
function face(name) {
  if (name === LEAD) return { id: LEAD, name: '负责人', mark: '负', tone: 'var(--accent)', machine: 'cloud' }
  const member = team.data?.members.find((each) => each.name === name)
  return { id: name, name, mark: [...name][0].toUpperCase(), tone: member ? TONES[[...name].reduce((sum, letter) => sum + letter.codePointAt(0), 0) % TONES.length] : '#a1a1aa', gone: !member, ...member }
}
/** Whose a member is, as the person reads it. */
const BY = { person: '你定义的', lead: '负责人定义的' }
const avatar = (member, mini) => `<span class="face${mini ? ' mini' : ''}" style="background:${member.tone}">${escape(member.mark)}</span>`
const at = (name, title) => `<span class="at"${title ? ` title="${escape(title)}"` : ''}>@${escape(name)}</span>`
/** Puts a box over the page: a click beside it, or Escape, closes it. Gives the way to close it. */
function overlay(box) {
  const over = el('div', 'peek')
  const close = () => { over.remove(); document.removeEventListener('keydown', key, true) }
  const key = (event) => { if (event.key === 'Escape') { event.stopPropagation(); close() } }
  over.onclick = (event) => { if (event.target === over) close() }
  document.addEventListener('keydown', key, true)
  over.append(box)
  document.body.append(over)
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
    edit.hidden = !member
    edit.textContent = editing ? '取消' : '编辑'
    save.textContent = member ? '保存' : '添加'
    write.disabled = !!member?.unavailable
    hint.textContent = !editing ? (member.by === 'person' ? '这个成员由你定义，负责人不会改动。' : '负责人按任务定义的成员。你改过之后它就归你，负责人不再改动。')
      : member ? '仅你可以在成员空闲时换设备。当前项目的会话会保留，文件不会自动迁移。'
      : places.length === 1 ? '成员只在本项目工作。可在「项目文档与设备」中勾选其他设备。' : '成员只在本项目工作，负责人不能更换它的设备。'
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
/** What a task's line in the assistant's chat is said to, at its head: the person's message by its beginning, which leads back to it, or the task, where that message is not among the lines shown. */
function quoted(to, ticket) {
  const said = (to?.text || (to?.files?.length ? '[文件]' : '')).replace(/\s+/g, ' '), text = said.length > 40 ? `${said.slice(0, 40)}…` : said
  return Object.assign(el('button', 'quote', to ? `回复 ${escape(account.person?.name ?? '')}：${escape(text)}` : `回复任务：${escape(ticket.title)}`), { type: 'button', title: to ? '查看这个消息' : '查看这个任务的完整过程', onclick: () => {
    if (!to) return go(ticket.id)
    const line = timeline.querySelector(`.said[data-id="${CSS.escape(to.id)}"]`)
    line?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    line?.animate([{ opacity: .3 }, { opacity: 1 }], { duration: 900 })
  } })
}
/** A task that waits for its machine to connect: nothing is at work on it until then. */
const awaits = (ticket) => !!ticket?.away && ticket.state.startsWith('working') && !ticket.working
/** Why a run came to no answer, as the person reads it. */
const failed = (reason) => (/took (\d+) steps/.test(reason) ? `这一轮用完了 ${/took (\d+) steps/.exec(reason)[1]} 步的上限，还没有得出回答。` : `这一轮没有得出回答：${reason}`)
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
    const by = line.by === PERSON ? '你' : '负责人', text = { joined: `${by}新增了成员`, changed: `${by}改写了成员`, left: `${by}把成员移出了团队：` }[line.change]
    return { row: Object.assign(el('button', 'join', `${avatar(face(line.name), true)}<span>${text} <b>${escape(line.name)}</b>${line.change !== 'left' && line.machine !== 'cloud' ? ` · 在 ${escape(line.machine)} 上工作` : ''}</span>`),
      { type: 'button', title: '查看成员', onclick: () => showMember(line.name) }) }
  }
  // What was under way was stopped: by the person, by the lead, or as a member left.
  if (line.type === 'stop') return { row: el('div', 'join', `${line.by === PERSON ? '你' : '负责人'}停止了${line.member ? ` ${escape(line.member)} 的` : ''}任务 ${line.nodes.map(escape).join('、')}`) }
  const row = el('div', `row ${line.from === PERSON ? 'user' : 'agent'}`)
  // The person: to the lead, or by name to a member.
  if (line.from === PERSON) {
    row.append(el('div', 'bubble', `${line.to === LEAD ? '' : `${at(line.to)} `}${escape(line.text)}`))
    if (line.files?.length) row.append(sentFiles(line.files))
    return { row }
  }
  const who = face(line.from), foot = el('div', 'said-foot')
  // The request a line is of leads to it: what was asked, what was answered, and what was done for it.
  const ref = (id) => Object.assign(el('button', 'node-ref', escape(id)), { type: 'button', title: '查看这个任务', onclick: () => showNode(id) })
  if (line.type === 'fail') {
    const bubble = el('div', 'bubble report bad', `<p>${escape(failed(line.reason))}</p>`)
    if (line.node) foot.append(ref(line.node))
    row.append(bubble, foot)
    return { row, who }
  }
  // To the person: what the lead concluded, or what a member answered them.
  if (line.type === 'say' || line.to === PERSON) {
    const bubble = el('div', 'bubble md', markdown(line.text, fileOf(line.from)))
    foot.append(...(line.node ? [ref(line.node)] : []), ...spreader(line, bubble, LONG_RESULT))
    row.append(bubble, ...(foot.childNodes.length ? [foot] : []))
    return { row, who }
  }
  // Within the team: a task or a question, or the answer to one.
  const asks = line.type === 'ask', bubble = el('div', `bubble md ${asks ? 'assign' : 'report'}`, `<div class="assign-head">${asks ? '' : '回复 '}${at(face(line.to).name)}</div>${markdown(line.text, fileOf(line.from))}`)
  foot.append(ref(line.node), ...spreader(line, bubble))
  row.append(bubble, foot)
  return { row, who }
}
/** The shown project's chat as rows: who speaks is named where they begin to, and what they go on to say stands under it. */
function groupNodes() {
  const nodes = []
  let lastDay, speaker
  for (const line of [...team.lines.values()].sort((a, b) => a.id - b.id)) {
    if (day(line.at) !== lastDay) {
      nodes.push(el('div', 'day', `${(lastDay = day(line.at))} ${clock(line.at)}`))
      speaker = undefined
    }
    const { row, who } = groupLine(line)
    if (who && who.id !== speaker) {
      row.classList.add('named')
      row.prepend(Object.assign(el('button', 'who', `${avatar(who)}<b>${escape(who.name)}</b><time>${clock(line.at)}</time>`), { type: 'button', title: `查看${who.name}的工作过程`, onclick: () => go(`@${who.id}`, team.id) }))
    }
    speaker = who?.id
    nodes.push(row)
  }
  for (const { text, to } of team.sending) nodes.push(el('div', 'row user pending', `<div class="bubble">${to ? `${at(to)} ` : ''}${escape(text)}</div>`))
  return nodes
}
/** Who is in the team of the project shown, above its chat: the lead and the members, one at work marked, each leading to what it is; the way to add one; and how many requests the team made on its own since the person last wrote. */
function renderMembers() {
  const data = !view && scope === team.id ? team.data : undefined
  $('members').hidden = !data
  const now = JSON.stringify([scope, data?.members, data?.busy, data?.requests])
  if (now === renderMembers.shown) return
  renderMembers.shown = now
  if (!data) return
  const busy = new Set(data.busy), chip = (name, title, run) => {
    const member = face(name)
    const device = member.unavailable ? '待授权' : member.machine !== 'cloud' ? member.machine : ''
    return Object.assign(el('button', `member${busy.has(name) ? ' live' : ''}`, `${avatar(member, true)}${escape(member.name)}${device ? `<i>${escape(device)}</i>` : ''}`), { type: 'button', title, onclick: run })
  }
  $('members').replaceChildren(chip(LEAD, '负责人：查看它的工作过程', () => go(`@${LEAD}`, scope)), ...data.members.map((member) => chip(member.name, `${member.name}：查看职责`, () => showMember(member.name))),
    Object.assign(el('button', 'member add', `${MARKS.plus}成员`), { type: 'button', title: '自己定义一名成员', onclick: () => showMember() }),
    Object.assign(el('span', `member-count${data.requests >= data.limit ? ' bad' : ''}`, `自主请求 ${data.requests} / ${data.limit}`), { title: '你上一次发话之后，团队自己发起的任务和提问的数量。到了上限团队会停下，等你再发话。' }))
}
/** Under the chat: who of the team is at work right now and on what, each leading to its conversation; the steps that wait for the person's word; and that the team stopped at its limit. */
function renderLive() {
  const data = !view && scope === team.id ? team.data : undefined, rows = []
  for (const name of data?.busy ?? []) {
    const member = face(name), doing = state.activity.get(`project:${scope}/${name}`)
    rows.push(Object.assign(el('button', 'live-row', `${avatar(member, true)}<b>${escape(member.name)}</b><span>${escape(doingText(doing))}</span>`), { type: 'button', title: `查看${member.name}的工作过程`, onclick: () => go(`@${name}`, scope) }))
  }
  if (data) rows.push(...teamPermits(data.asks))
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
timeline.addEventListener('mouseover', (event) => rest(event.target.closest('.said')?.dataset.id))
timeline.addEventListener('mouseleave', () => rest())

/** Puts a text on the clipboard: also where the page is not served over HTTPS, and the browser keeps its clipboard to itself. */
async function copy(text) {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    const field = Object.assign(document.createElement('textarea'), { value: text })
    Object.assign(field.style, { position: 'fixed', opacity: 0 })
    document.body.append(field)
    field.select()
    document.execCommand('copy')
    field.remove()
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

/** The chat with the assistant as rows: what was said, and the tickets that came of it. */
function chatNodes() {
  const nodes = []
  let lastDay
  const entries = [...state.entries.values()].sort((a, b) => a.seq - b.seq)
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const shown = new Set()
  for (const entry of entries) {
    // The time is each line's own, above it.
    if (day(entry.at) !== lastDay) nodes.push(el('div', 'day', (lastDay = day(entry.at))))
    if (entry.kind === 'unhandled') {
      // A message that got no decision, as when the model could not be reached: the person is told to send it again.
      const about = byId.get(entry.replyTo)
      nodes.push(el('div', 'note', `这条消息没有被处理${about ? `：“${escape(about.text.replace(/\s+/g, ' ').slice(0, 40))}”` : ''}。助手暂时不可用，请稍后再发一次。`))
      continue
    }
    const row = el('div', `row ${entry.kind}`)
    row.dataset.line = entry.id
    const bubble = el('div', entry.kind === 'user' ? 'bubble' : 'bubble md', entry.kind === 'user' ? escape(entry.text) : markdown(entry.text))
    // Who said it and when stands above it, folded away until the pointer is on it.
    const said = el('div', `said${entry.id === pointed ? ' shown' : ''}`)
    said.dataset.id = entry.id
    said.append(el('div', 'meta', `<span><b>${escape(entry.kind === 'user' ? account.person?.name ?? '' : ASSISTANT)}</b>${moment(entry.at)}</span>`), bubble)
    row.append(said)
    // The machine the person chose for what they asked.
    if (entry.machine) row.append(el('div', 'step-tag', `指定设备：${escape(placeTitle(entry.machine))}`))
    // The files it came with: each opens, an image in place. Those a task handed the person are looked at here.
    if (entry.files?.length) row.append(sentFiles(entry.files, entry.kind === 'agent'))
    // A ticket's card stands between what was asked and what came of it: in the ticket's acknowledgement, the whole of
    // which leads to the task's conversation, or, where it was begun without one, ahead of the first thing the chat tells of it.
    const ticket = entry.kind === 'agent' && entry.ticket && state.tickets.get(entry.ticket)
    if (ticket && !shown.has(ticket.id)) {
      shown.add(ticket.id)
      if (entry.purpose === 'acknowledgement') {
        said.classList.add('opens')
        bubble.className = 'bubble'
        bubble.replaceChildren(el('div', 'md', markdown(entry.text)), card(ticket, true))
        // Not where the person picked a link of it, or marked some of its text.
        const open = (event) => { if (!event.target.closest('a') && !String(getSelection())) go(ticket.id) }
        Object.assign(bubble, { tabIndex: 0, title: '查看这个任务的完整过程', onclick: open, onkeydown: (event) => { if (event.key === 'Enter' && event.target === bubble) go(ticket.id) } })
        bubble.setAttribute('role', 'button')
      } else nodes[nodes.push(el('div', 'row agent')) - 1].append(card(ticket))
      // The steps of its agents that wait for the person's word are answered right here.
      if (!view) row.append(...ticketPermits(ticket))
    }
    // What a task says after its acknowledgement leads with the message it is said to, which tells the lines of several tasks at work apart.
    if (ticket && entry.purpose !== 'acknowledgement') bubble.prepend(quoted(byId.get(entry.replyTo), ticket))
    // What a worker reports is told as it wrote it, however long: a very long one is shown by its beginning.
    if (entry.kind === 'agent' && entry.purpose !== 'acknowledgement') {
      const more = spreader(entry, bubble, LONG_RESULT)
      if (more.length) { const foot = el('div', 'said-foot'); foot.append(...more); said.append(foot) }
    }
    nodes.push(row)
  }
  for (const { text } of state.pending) nodes.push(el('div', 'row user pending', `<div class="bubble">${escape(text)}</div>`))
  return nodes
}
function render() {
  const stick = near(scroller)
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
  empty.hidden = nodes.length > 0 || (!!project && !team.data)
  const about = project ? '把研究任务告诉负责人，它会直接开始：按需要组建团队、把问题拆开分派给成员、核对他们的结果。谁在做什么、各自的结论都在这个群里；只有到了上限，或者有必须由你决定的事，它才会停下来问你。' : ''
  empty.querySelector('h1').textContent = project ? project.name : BEGINNING
  Object.assign(empty.querySelector('p'), { textContent: about, hidden: !about })
  timeline.replaceChildren(empty, ...nodes)
  settle(!view && !scope && !empty.hidden)
  // Who the chat is with is at work: the assistant. Who of a project's team is at work stands under its chat by name.
  $('typing').hidden = !!project || !state.activity.get('router')?.working
  renderMembers()
  renderLive()
  // How many are at work, on the buttons that list them: the tasks on the robot, the projects on theirs.
  const open = [...state.tickets.values()].filter((ticket) => ticket.working || ['working', 'working/queued', 'person/answer'].includes(ticket.state)).length
  for (const [id, count] of [['tasks-count', open], ['projects-count', [...state.projects.values()].filter((each) => each.working).length]]) Object.assign($(id), { hidden: !count, textContent: String(count) })
  renderSessions()
  if (panel === 'projects') renderBoard()
  renderTree()
  if (view) return renderTalk()
  if (stick) scroller.scrollTop = scroller.scrollHeight
  $('jump').hidden = stick
}

/** What the chat with the assistant says before anything was said in it, as the page came. */
const BEGINNING = $('empty').querySelector('h1').textContent
/**
 * Puts the box where it belongs: in the middle, under the one line, while nothing was said in the chat with the
 * assistant, and below what was said otherwise. With the first message it glides down from the middle.
 */
function settle(blank) {
  const talk = $('talk'), box = $('composer'), began = !blank && !view && !scope && talk.classList.contains('blank'), from = box.getBoundingClientRect().top
  talk.classList.toggle('blank', blank)
  if (began) box.animate([{ transform: `translateY(${from - box.getBoundingClientRect().top}px)` }, { transform: 'none' }], { duration: 280, easing: 'cubic-bezier(.2, .7, .2, 1)' })
}
/** The tasks' conversations, in the list beside the rail: each by its title alone, the one that last moved first, the one shown marked. Above them the way to a new one. */
function renderSessions() {
  $('new-session').classList.toggle('on', view === NEW)
  const rows = [...state.tickets.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((ticket) => ({ id: ticket.id, title: ticket.title, on: ticket.id === view }))
  // Drawn only when it changed: a row is not taken from under the pointer by what the agents do meanwhile.
  const now = JSON.stringify(rows)
  if (now === renderSessions.shown) return
  renderSessions.shown = now
  $('sessions').replaceChildren(...(rows.length ? rows.map((row) => {
    const button = el('button', `side-row ${row.on ? 'on' : ''}`, `<span>${escape(row.title)}</span>`)
    // The list goes once something is picked from it, and is back the next time the pointer comes.
    return Object.assign(button, { type: 'button', title: row.title, onclick: () => { button.closest('.nav').classList.add('shut'); go(row.id) } })
  }) : [el('p', '', '还没有会话')]))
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
  const query = board.query.trim().toLowerCase()
  const rows = [...state.projects.values()].sort((a, b) => b.movedAt.localeCompare(a.movedAt))
    .map((project) => ({ id: project.id, name: project.name, places: ['cloud', ...project.machines].map(placeTitle).join(' + '), moved: ago(project.movedAt), working: project.working }))
    .filter((row) => !query || row.name.toLowerCase().includes(query))
  // Drawn only when it changed: a card is not taken from under the pointer by what the agents do meanwhile.
  const now = JSON.stringify([query, rows])
  if (now === renderBoard.shown) return
  renderBoard.shown = now
  const add = el('button', 'board-card add', `<span class="board-plus">${MARKS.plus}</span><b>创建项目</b><span>让每一次探索，都成为可累积、可复用的科研资产</span>`)
  Object.assign(add, { type: 'button', onclick: newProject })
  $('project-cards').replaceChildren(add, ...rows.map((row) => {
    const card = el('button', 'board-card', `<span class="board-name">${MARKS.folder}<b>${escape(row.name)}</b>${row.working ? '<span class="chip run">进行中</span>' : ''}</span>`
      + `<span class="board-foot"><span>${ICONS.device}${escape(row.places)}</span><i></i><span>${MARKS.clock}${row.moved}更新</span></span>`)
    return Object.assign(card, { type: 'button', title: row.name, onclick: () => go(undefined, row.id) })
  }), ...(query && !rows.length ? [el('p', 'board-none', '没有找到匹配的项目')] : []))
}
$('project-search').oninput = (event) => { board.query = event.target.value; renderBoard() }
// The list beside the robot, which went once something was picked from it, is back the next time the pointer comes.
document.querySelector('.nav').addEventListener('pointerleave', (event) => event.currentTarget.classList.remove('shut'))
// The panels beside the chat, and the pages in its place: one is open at a time, and each is drawn when it opens.
const PANELS = { account: loadAccount, projects: renderBoard, machines: loadMachines, preview: () => loadPreview(), project: () => loadProject() }
let panel
function show(name) {
  // A panel takes its width from what is beside it: what was read to its end stays at its end.
  const box = view ? session : scroller, end = near(box)
  panel = name
  for (const key of Object.keys(PANELS)) {
    $(`panel-${key}`).hidden = key !== name
    document.querySelector(`[data-panel="${key}"]`)?.classList.toggle('on', key === name)
  }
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
    for (const [seq, line] of state.entries) if (line.id === entry.id) state.entries.delete(seq)
    return
  }
  state.entries.set(entry.seq, entry)
  state.first = Math.min(state.first ?? entry.seq, entry.seq)
  if (entry.kind === 'user') {
    const at = state.pending.findIndex((message) => message.text === entry.text)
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
  const { machine, files } = more, sending = { text: named?.text ?? text, files, ...(to && to !== LEAD ? { to } : {}) }
  // It shows at once as one on its way, where it was written: in a chat until the chat has it, in a conversation until the service does.
  const list = here ? transcript.sending : project ? team.sending : state.pending
  more.files = []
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
      : await api('/api/messages', 'POST', { ...message, ...(ticket ? { ticket } : { ...(here === NEW ? { session: true } : {}), ...(machine ? { machine } : {}) }) })
    for (const file of files) if (file.url) URL.revokeObjectURL(file.url)
    // The first message of a conversation began its task: the page goes on in that task's conversation, where the message waits for its worker.
    if (here === NEW && view === NEW) go(sent.ticket)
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
      more.files = [...kept, ...more.files].slice(0, FILES)
      renderMore()
      input.dispatchEvent(new Event('input'))
    } else drafts.set(keyOf(here, project), { text, files: kept })
  }
  render()
}
/** Whom of the shown project's team a message is for that begins with an @ and a member's name: the member, and the message without the name. Nothing for a message to the lead, which is one without a name, or with one of no member. */
function addressed(text) {
  const to = (team.data?.members ?? []).map((member) => member.name).filter((name) => text.startsWith(`@${name}`)).sort((a, b) => b.length - a.length)[0]
  const rest = to && /^[\s,，:：]+([\s\S]*)$/.exec(text.slice(to.length + 1))?.[1].trim()
  return rest ? { to, text: rest } : undefined
}
/** Begins a message to a member of the project's team. */
function mention(name) {
  input.value = `@${name} ${input.value.replace(/^@\S*\s*/, '')}`
  input.dispatchEvent(new Event('input'))
  input.focus()
}
/** The members to pick from while a message in a project's chat is an @ and the beginning of a name; Tab or Enter takes the first. */
function renderMention() {
  const begun = scope && !view ? /^@(\S*)$/.exec(input.value)?.[1] : undefined
  const members = begun === undefined ? [] : (team.data?.members ?? []).filter((member) => member.name.startsWith(begun))
  $('mention').hidden = !members.length
  $('mention').replaceChildren(...members.map((member, index) => Object.assign(el('button', index ? '' : 'on', `${avatar(face(member.name), true)}<span>${escape(member.name)}</span><i>${escape(member.brief.replace(/\s+/g, ' ').slice(0, 40))}</i>`),
    { type: 'button', onclick: () => mention(member.name) })))
  return members[0]?.name
}
input.addEventListener('input', renderMention)
input.addEventListener('keydown', (event) => {
  const first = (event.key === 'Tab' || event.key === 'Enter') && !event.isComposing && renderMention()
  if (!first) return
  event.preventDefault()
  event.stopImmediatePropagation()
  mention(first)
})
function problem(text) {
  $('status').textContent = text ?? ''
  $('status').hidden = !text
}

function listen() {
  const events = new EventSource(`/api/events?after=${state.last}`)
  events.addEventListener('entry', (event) => { take(JSON.parse(event.data)); render() })
  events.addEventListener('tickets', (event) => {
    const had = state.tickets.has(view)
    state.tickets = new Map(JSON.parse(event.data).map((ticket) => [ticket.id, ticket]))
    state.known = true
    // A task that was removed, here or from another browser, leaves no conversation to show.
    if (had && !state.tickets.has(view)) return go()
    render()
    // What a look at a machine found changes with the tickets.
    if (panel === 'machines') void loadMachines()
    if (had) void loadTranscript('after')
  })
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
      state.activity.set(notice.session, notice)
      // A ticket, or a project, whose work rests has no agent at work either.
      if (!notice.working) for (const key of [...state.activity.keys()]) if (key.startsWith(`${notice.session}/`)) state.activity.delete(key)
    }
    render()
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
  if (!Number.isFinite(first) || (scope ? team.whole : state.whole) || older.busy) return
  older.busy = true
  const height = scroller.scrollHeight
  try {
    if (!id) await page(first)
    else {
      const { lines, more } = await api(`/api/projects/${id}/lines?before=${first}`)
      if (team.id === id) { takeLines(lines); team.whole = !more }
    }
  } catch (error) {
    problem(error.message)
  }
  render()
  scroller.scrollTop += scroller.scrollHeight - height
  older.busy = false
}

/** A box to write in: it grows with what is written, Enter sends, and what is sent is given to `send`. */
function composer(form, box, send) {
  const button = form.querySelector('button[type=submit]')
  box.addEventListener('input', () => {
    box.style.height = 'auto'
    // Its lines are a fraction of a pixel taller than the height it reports: it scrolls only once it is as tall as it gets.
    box.style.overflowY = box.scrollHeight > 180 ? 'auto' : 'hidden'
    box.style.height = `${Math.min(box.scrollHeight, 180)}px`
    button.disabled = !box.value.trim()
  })
  box.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault()
      form.requestSubmit()
    }
  })
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const text = box.value.trim()
    if (!text) return
    box.value = ''
    box.dispatchEvent(new Event('input'))
    void send(text)
  })
}
composer($('composer'), input, send)
scroller.addEventListener('scroll', () => {
  $('jump').hidden = near(scroller)
  if (scroller.scrollTop < 40) void older()
})
session.addEventListener('scroll', () => { $('jump').hidden = near(session) })
$('jump').onclick = () => { const box = view ? session : scroller; box.scrollTop = box.scrollHeight }

// The person's devices: the machines their agents work on. On the left of their page is what there is: adding one, the ones that are in and
// the ones on their way in. On the right is what is chosen: the steps of adding a device, which one that is not settled yet is still on, or what
// is known of a machine.
// `system` is the kind of machine the one being added is: it only chooses what the person is shown to do there. `editor` is what the person
// settles of a device and has not saved. `access` is what agents write on the devices without asking: the one switch for all of them, and each device's own.
const KINDS = { darwin: 'macOS', windows: 'Windows', linux: 'Linux' }
const machines = { devices: [], systems: [], cloud: false, notes: new Map(), chosen: undefined, limits: { requirements: 4000, folders: 50, note: 200 }, editor: undefined, access: { auto: false, devices: {} },
  system: sessionStorage.getItem('superpi.system') ?? (/Windows/i.test(navigator.userAgent) ? 'windows' : /Mac/i.test(navigator.userAgent) ? 'darwin' : 'linux') }
const machine = (path, method = 'POST', body) => api(`/api/machines${path}`, method, body)
const SYSTEMS = { 'linux-x64': 'Linux x64', 'linux-arm64': 'Linux ARM64', 'darwin-arm64': 'macOS（Apple 芯片）', 'darwin-x64': 'macOS（Intel）', 'windows-x64': 'Windows x64', 'windows-arm64': 'Windows ARM64' }
const icon = (shape) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${shape}</svg>`
const ICONS = {
  cloud: icon('<path d="M7 18a4 4 0 0 1-.6-7.96A6 6 0 0 1 18 9.6a4.2 4.2 0 0 1-.5 8.4z"/>'),
  device: icon('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'),
}
/** The machines as the service tells them. */
function takeMachines(loaded) {
  Object.assign(machines, { devices: loaded.devices ?? [], systems: loaded.systems ?? [], cloud: !!loaded.cloud, limits: loaded.limits ?? machines.limits, access: loaded.access ?? { auto: false, devices: {} } })
}
/** Does something to a machine, then shows them all again. What it has to say takes the place of the machine's note; what is refused is the note. */
async function attempt(name, run) {
  machines.notes.delete(name)
  try { await run() } catch (error) { machines.notes.set(name, { text: error.message, bad: true }) }
  // What was done shows, also where it left everything as it was.
  delete $('device-info').dataset.shown
  await loadMachines()
}
const action = (name, text, run) => {
  const button = el('button', '', text)
  button.onclick = () => { button.disabled = true; void attempt(name, run) }
  return button
}
const test = async (name) => { const { info } = await machine(`/${name}/test`); machines.notes.set(name, { text: `连接正常：${info.platform} ${info.arch}，主目录 ${info.home}` }) }
function choose(name) {
  machines.chosen = name
  machines.editor = undefined
  renderMachines()
  void loadMachines()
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

// A machine becomes a device by what it takes from an address the service makes for it: the address carries a code that binds the first
// machine that comes with it, within a day. It is asked for once and kept for this tab; the one before stops working as another is made.
const offerKey = (name) => `superpi.install.${name}`
async function offer(name, anew = false) {
  if (anew || !sessionStorage.getItem(offerKey(name))) sessionStorage.setItem(offerKey(name), (await api(`/api/devices/${name}/offer`, 'POST')).install)
  return sessionStorage.getItem(offerKey(name))
}
/** The kinds of machine, to choose one of. */
function kinds(chosen, turn) {
  return Object.entries(KINDS).map(([kind, title]) => {
    const button = Object.assign(el('button', kind === chosen ? 'on' : '', title), { type: 'button', onclick: () => turn(kind) })
    button.setAttribute('role', 'radio')
    button.setAttribute('aria-checked', String(kind === chosen))
    return button
  })
}
function setSystem(kind) {
  machines.system = kind
  sessionStorage.setItem('superpi.system', kind)
  renderMachines()
}
/** A button that puts a text on the clipboard, and says so for a moment. */
function copier(text, label) {
  const button = Object.assign(el('button', '', label), { type: 'button' })
  button.onclick = async () => {
    await copy(text)
    button.textContent = '已复制'
    setTimeout(() => { button.textContent = label }, 1600)
  }
  return button
}
/** What the person does on a machine of a kind for it to become the device: one line in its terminal, or on Windows a package to unpack. */
function installBox(install, kind) {
  const box = el('div', 'install')
  if (kind === 'windows') {
    const line = `irm ${install}/install.ps1 | iex`, command = el('div', 'command', `<code>${escape(line)}</code>`)
    command.append(copier(line, '复制'))
    const acts = el('div', 'acts'), link = Object.assign(el('a', 'primary', '下载备用安装包 (.zip)'), { href: `${install}/windows.zip` })
    acts.append(link, copier(link.href, '复制下载链接'))
    box.append(el('p', '', '在那台 Windows 电脑上打开 PowerShell，粘贴下面这一行并回车：'), command,
      el('p', 'hint-text', '或者下载安装包，解压后双击里面的 install.cmd：'), acts,
      el('p', 'hint-text', '那台电脑要先装好 Git for Windows：命令通过它的 Git Bash 执行。'))
  } else {
    const line = `curl -fsSL ${install} | sh`, command = el('div', 'command', `<code>${escape(line)}</code>`)
    command.append(copier(line, '复制'))
    const hint = el('p', 'hint-text', kind === 'darwin' ? '不需要管理员密码。第一次运行时 macOS 会询问是否允许 superpi-device 访问本地网络，请点“允许”。' : '不需要 sudo：装在当前用户下，开机后自己启动。那台电脑没有 curl 的话，')
    // A Linux machine may come without curl: the same is taken with wget.
    if (kind === 'linux') hint.append(Object.assign(copier(`wget -qO- ${install} | sh`, '复制 wget 的写法'), { className: 'link' }))
    box.append(el('p', '', kind === 'darwin' ? '在那台 Mac 上打开“终端”（按 ⌘ 和空格，输入“终端”），粘贴下面这一行并回车：' : '在那台电脑上打开终端，粘贴下面这一行并回车：'), command, hint)
  }
  box.append(el('p', 'hint-text', `只能用在一台电脑上，24 小时内有效。装好后连接程序在后台运行，自己连到这里，不需要开放端口。`))
  return box
}
/** The second step of adding a device: what to do on the machine, while it is waited for. */
function renderInstall(device) {
  const box = $('device-install'), install = device && !device.bound ? sessionStorage.getItem(offerKey(device.name)) : undefined, note = machines.notes.get(device?.name)
  // What is shown stays as it is while nothing of it changed: the line can be selected while the device is waited for.
  const key = JSON.stringify([device?.name, device?.bound, machines.system, install, note])
  if (box.dataset.key === key) return
  box.dataset.key = key
  if (!device) return box.replaceChildren(el('p', '', '起好名字后，这里给出一行安装命令：在那台电脑上运行一次，它就装好并自己连上来。'))
  if (device.bound) {
    sessionStorage.removeItem(offerKey(device.name))
    return box.replaceChildren(el('p', '', `已经连上：${escape([device.host, SYSTEMS[device.system] ?? device.system].filter(Boolean).join(' · '))}`))
  }
  const seg = el('div', 'seg')
  seg.setAttribute('role', 'radiogroup')
  seg.setAttribute('aria-label', '那台电脑的系统')
  seg.append(...kinds(machines.system, setSystem))
  const again = el('div', 'acts')
  if (install) again.append(el('span', 'live', `正在等待 ${escape(device.name)} 连上来…`), Object.assign(el('button', 'link', '命令失效了？重新生成'), { type: 'button', onclick: () => attempt(device.name, () => offer(device.name, true)) }))
  else again.append(Object.assign(el('button', 'primary', '生成安装命令'), { type: 'button', onclick: () => attempt(device.name, () => offer(device.name)) }), el('span', 'hint-text', '安装命令只显示在生成它的页面里；重新生成后，之前的那一条失效。'))
  box.replaceChildren(seg, ...(install ? [installBox(install, machines.system)] : []), again, ...(note ? [el('div', `task-question ${note.bad ? 'bad' : ''}`, escape(note.text))] : []))
}
/** Shows what to do on a device's machine for it to be installed anew: with a new address, which ends the one before. */
async function reinstall(item) {
  const install = await offer(item.name, true)
  const over = el('div', 'peek'), box = el('div', 'peek-box ask')
  box.innerHTML = `<header><b>重新安装 ${escape(item.name)}</b><button type="button" aria-label="关闭">×</button></header><div class="ask-body"><p>在这台电脑上再装一次：换了系统、连接程序坏了、或者要把这个名字换给另一台电脑时用。工作目录和设置都保留。</p></div>`
  const close = () => { over.remove(); document.removeEventListener('keydown', key, true) }
  const key = (event) => { if (event.key === 'Escape') { event.stopPropagation(); close() } }
  let kind = item.system?.split('-')[0] ?? machines.system
  const seg = el('div', 'seg'), body = box.querySelector('.ask-body'), slot = el('div')
  const draw = () => { seg.replaceChildren(...kinds(kind, (next) => { kind = next; draw() })); slot.replaceChildren(installBox(install, kind)) }
  draw()
  body.append(seg, slot)
  box.querySelector('header button').onclick = close
  over.onclick = (event) => { if (event.target === over) close() }
  document.addEventListener('keydown', key, true)
  over.append(box)
  document.body.append(over)
}

/**
 * Lets the person choose a folder of a device among those the machine has: the machine is asked for each folder they open. They go up and
 * in, write a path, or make a folder where they are.
 * @returns the folder chosen, as the machine names it; nothing when they chose none.
 */
function pickFolder(item, { title, start }) {
  const { promise, resolve } = Promise.withResolvers()
  const windows = item.system?.startsWith('windows'), sep = windows ? '\\' : '/'
  const over = el('div', 'peek'), box = el('div', 'peek-box picker')
  box.innerHTML = `<header><b>${escape(title)}</b><em>${escape(item.name)}</em><button type="button" aria-label="关闭">×</button></header>`
    + `<div class="picker-bar"><button type="button" title="上一级" aria-label="上一级">${MARKS.up}</button><button type="button" title="主目录" aria-label="主目录">${MARKS.home}</button>`
    + `<input name="path" autocomplete="off" spellcheck="false" aria-label="路径" placeholder="这台电脑上的完整路径，回车打开"></div>`
    + `<div class="picker-list"></div><div class="machine-error" hidden></div>`
    + `<div class="ask-foot"><button type="button" class="link">${MARKS.plus}新建文件夹</button><button type="button">取消</button><button type="submit">选这个文件夹</button></div>`
  const field = box.querySelector('.picker-bar input'), [shut, up, home, make, cancel, pick] = box.querySelectorAll('button'), list = box.querySelector('.picker-list'), error = box.querySelector('.machine-error')
  // The folder that is open, as the machine told it; `asked` counts what was asked, for the answer to the last to be the one shown.
  let at, asked = 0
  const close = (chosen) => { over.remove(); document.removeEventListener('keydown', key, true); resolve(chosen) }
  const key = (event) => { if (event.key === 'Escape') { event.stopPropagation(); close() } }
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
  const open = async (path, run = () => machine(`/${item.name}/folders${path ? `?path=${encodeURIComponent(path)}` : ''}`, 'GET')) => {
    const mine = ++asked
    fail()
    box.classList.add('busy')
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
      if (mine === asked) box.classList.remove('busy')
    }
  }
  up.onclick = () => at?.parent && open(at.parent)
  home.onclick = () => open(at?.home)
  field.onkeydown = (event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void open(field.value.trim()) } }
  // A folder is made where the person is: its name is written in the list's first line, and the new folder is then the one open.
  make.onclick = () => {
    if (!at || list.querySelector('form')) return list.querySelector('input')?.focus()
    const form = el('form', 'picker-row new', `${MARKS.folder}<input name="name" placeholder="新文件夹的名字" maxlength="80" autocomplete="off" required><button type="submit">创建</button>`)
    form.onsubmit = (event) => { event.preventDefault(); void open(undefined, () => machine(`/${item.name}/folders`, 'POST', { within: at.path, name: form.elements.name.value.trim() })) }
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
  document.addEventListener('keydown', key, true)
  over.append(box)
  document.body.append(over)
  list.replaceChildren(el('div', 'none', '正在读取…'))
  // Where it starts is the folder there is now; one the machine does not have gives way to the home.
  void open(start).then((opened) => opened || !start || open())
  return promise
}

/**
 * What the person settles of a device: the folder work starts in, the other folders they point out there, each with what they say of it and
 * whether agents write in it without asking, and what they ask of whoever works there. `first` is the one of a device that just connected:
 * settling it ends its adding. What is written stays as it is while the machines are read again, and goes to the service as a whole.
 */
function settingsEditor(item, first) {
  const kept = machines.editor
  if (kept?.name === item.name && kept.first === first && (first || kept.dirty || kept.node.contains(document.activeElement))) return kept.refresh(item)
  const windows = item.system?.startsWith('windows'), sep = windows ? '\\' : '/'
  const draft = { folder: item.folder ?? '', folders: (item.folders ?? []).map(({ path, note, write }) => ({ path, note, write })), requirements: item.requirements ?? '' }
  const node = el('div', first ? 'settle' : 'settle about'), editor = { name: item.name, first, node, dirty: false, item }
  const plain = (path) => (windows ? path.toLowerCase().replaceAll('/', '\\') : path).replace(/(.)[\\/]+$/, '$1')
  const inside = (path, folder) => !!folder && (plain(path) === plain(folder) || plain(path).startsWith(plain(folder).endsWith(sep) ? plain(folder) : plain(folder) + sep))
  /** The folder a row lies in where agents write anyway: the one work starts in, the system's own for a while, or another row that is free. */
  const free = (row) => [draft.folder, ...(windows ? [] : ['/tmp']), ...draft.folders.filter((other) => other !== row && other.write).map((other) => other.path)].find((folder) => inside(row.path, folder))
  const error = el('div', 'machine-error'), foot = el('div', 'settle-foot'), parts = el('div', 'settle-parts')
  const fail = (text) => { error.textContent = text ?? ''; error.hidden = !text }
  const touch = (redraw = true) => { editor.dirty = true; fail(); if (redraw) draw(); else foot.hidden = false }
  const choosing = (text, run) => Object.assign(el('button', 'plain', text), { type: 'button', disabled: !editor.item.online, title: editor.item.online ? '' : '设备现在没有连接，连上后才能选它的文件夹', onclick: run })
  const draw = () => {
    const online = editor.item.online
    const work = el('div', 'folder-row', `${MARKS.folder}<code>${escape(draft.folder)}</code>`)
    work.append(choosing('更改', async () => {
      const picked = await pickFolder(editor.item, { title: '选择工作目录', start: draft.folder })
      if (!picked || picked === draft.folder) return
      draft.folder = picked
      draft.folders = draft.folders.filter((row) => plain(row.path) !== plain(picked))
      touch()
    }))
    const rows = draft.folders.map((row) => {
      const line = el('li'), head = el('div', 'folder-row', `${MARKS.folder}<code>${escape(row.path)}</code>`), within = free(row)
      const write = el('label', 'write', '<span>可直接写</span>')
      write.title = within ? `在 ${within} 里面，智能体本来就可以直接写` : row.write ? '智能体写这个目录不用问你' : '智能体要写这个目录时会先问你'
      write.append(toggle(!!within || row.write, `${row.path} 可直接写`, (on) => { row.write = on; touch() }, !!within))
      const note = Object.assign(el('input'), { value: row.note, maxLength: machines.limits.note, placeholder: '这里放着什么、要注意什么，例如：质谱原始数据，按日期分目录，只读不改', autocomplete: 'off' })
      note.setAttribute('aria-label', `${row.path} 的说明`)
      note.oninput = () => { row.note = note.value; touch(false) }
      head.append(write, Object.assign(el('button', 'link', '移除'), { type: 'button', onclick: () => { draft.folders = draft.folders.filter((other) => other !== row); touch() } }))
      line.append(head, note)
      return line
    })
    const add = choosing(`${MARKS.plus}添加目录`, async () => {
      const picked = await pickFolder(editor.item, { title: '添加一个目录', start: draft.folders.at(-1)?.path.replace(/[\\/][^\\/]+[\\/]?$/, '') || undefined })
      if (!picked) return
      if (plain(picked) === plain(draft.folder)) return fail('这就是工作目录，不用再指出')
      if (draft.folders.some((row) => plain(row.path) === plain(picked))) return fail('这个目录已经在列表里了')
      if (draft.folders.length >= machines.limits.folders) return fail(`一台设备最多指出 ${machines.limits.folders} 个目录`)
      draft.folders.push({ path: picked, note: '', write: false })
      touch()
      node.querySelector('.folder-list li:last-child input')?.focus()
    })
    add.classList.add('add')
    const asks = Object.assign(el('textarea'), { value: draft.requirements, maxLength: machines.limits.requirements, placeholder: '例如：\n不要启动采集软件\n原始数据只读不改\n计算用 conda 环境 ms' })
    asks.setAttribute('aria-label', '你的要求')
    asks.oninput = () => { draft.requirements = asks.value; touch(false) }
    const list = el('ul', 'folder-list')
    list.append(...rows)
    parts.replaceChildren(
      el('div', 'settle-label', '<b>工作目录</b><em>任务默认从这里开始，智能体在里面写文件不用问你</em>'), work,
      ...(draft.folder !== (editor.item.folder ?? '') ? [el('p', 'hint-text', '更改工作目录不会搬动原来那个目录里的文件。')] : []),
      el('div', 'settle-label', '<b>其他目录</b><em>这台电脑上还有哪些地方要让智能体知道。读取不受限制；要写，没打开“可直接写”的会先问你</em>'), list, add,
      ...(online ? [] : [el('p', 'hint-text warn', '设备现在没有连接：连上后才能选它的文件夹。')]),
      el('div', 'settle-label', '<b>你的要求</b><em>在这台电脑上工作的智能体都照这个做</em>'), asks)
    const save = Object.assign(el('button', 'primary', first ? '完成' : '保存'), { type: 'button' })
    save.onclick = async () => {
      save.disabled = true
      try {
        const settled = await machine(`/${item.name}/settings`, 'PUT', { ...(draft.folder !== (editor.item.folder ?? '') ? { folder: draft.folder } : {}),
          folders: draft.folders.map(({ path, note, write }) => ({ path, note: note.trim(), write })), requirements: draft.requirements })
        machines.editor = undefined
        machines.notes.delete(item.name)
        takeMachines(settled)
        renderMachines()
      } catch (problem) {
        fail(problem.message)
        save.disabled = false
      }
    }
    foot.replaceChildren(el('span', 'hint-text', first ? '完成后，智能体会到这台电脑上看一遍：什么配置、装了哪些软件、这些目录里各有什么。只看不改。' : '目录有变化时，智能体会到这台电脑上重新看一遍。'),
      ...(first ? [] : [Object.assign(el('button', 'plain', '放弃修改'), { type: 'button', onclick: () => { machines.editor = undefined; renderMachines() } })]), save)
    foot.hidden = !first && !editor.dirty
  }
  /** The machines were read again: what of the device changed meanwhile shows, unless the person is writing. */
  editor.refresh = (now) => {
    const changed = now.online !== editor.item.online
    editor.item = now
    if (changed && !node.contains(document.activeElement)) draw()
    return node
  }
  fail()
  if (!first) node.append(el('div', 'about-head', '<span>目录和要求</span>'))
  node.append(parts, error, foot)
  draw()
  machines.editor = editor
  return node
}
/** How the look at a machine by an agent stands, as the person reads it. */
function looked(item) {
  if (item.check?.working) return ['查看中…', 'run']
  if (!item.found) return ['尚未查看', '']
  return item.settledAt > item.foundAt ? ['目录改过，尚未重新查看', 'warn'] : ['已查看', 'ok']
}
/**
 * What an agent found when it looked at a machine of the person's: what it is, what is installed there, and what is in the folders they
 * pointed out. The lead of a project the machine is given to, and whoever works there, are told it. The person may have it looked at again.
 */
function foundCard(item) {
  const [label, tone] = looked(item), working = !!item.check?.working
  const card = el('div', 'about'), head = el('div', 'about-head', `<span>机器概况</span>${item.found ? `<em>${day(item.foundAt)} ${clock(item.foundAt)}</em>` : ''}<span class="chip ${tone}">${label}</span>`)
  if (item.check) head.append(Object.assign(el('button', '', '查看过程'), { type: 'button', onclick: () => { show(); go(item.check.ticket) } }))
  head.append(Object.assign(el('button', '', item.found ? '重新查看' : '查看'), { type: 'button', disabled: !item.online || working,
    title: item.online ? '让智能体到这台电脑上再看一遍' : '设备现在没有连接，连上后才能查看', onclick: (event) => { event.currentTarget.disabled = true; void attempt(item.name, async () => takeMachines(await machine(`/${item.name}/check`))) } }))
  card.append(head, item.found ? el('div', 'about-text md', markdown(item.found))
    : el('p', 'about-text none', working ? '智能体正在这台电脑上查看：什么配置、装了哪些软件、你指出的目录里各有什么。只看不改，结果出来后显示在这里。'
      : item.check ? '上一次查看没有得出结果，可以点“查看”再来一次。' : '还没有智能体看过这台电脑。设备连着的时候点“查看”。'))
  if (item.found && working) card.append(el('p', 'about-text none', '智能体正在重新查看，结果出来后替换上面的内容。'))
  return card
}
/** A switch: on or off, turned by `turn`. */
function toggle(on, label, turn, disabled = false) {
  const node = Object.assign(el('button', `switch${on ? ' on' : ''}`), { type: 'button', disabled, onclick: () => turn(!on) })
  node.setAttribute('role', 'switch')
  node.setAttribute('aria-checked', String(on))
  node.setAttribute('aria-label', label)
  return node
}
/**
 * Turns the switch that takes the question away before agents write on the person's devices: the one for all of them, or with a `name` that
 * device's own. What is refused is told on the device, or over the page.
 */
async function allow(name, on) {
  try {
    machines.access = (await machine(`${name ? `/${name}` : ''}/access`, 'PUT', { auto: on })).access
    machines.notes.delete(name)
  } catch (problem) {
    if (name) machines.notes.set(name, { text: problem.message, bad: true })
    else window.alert(problem.message)
  }
  renderMachines()
}
/** Turns a switch that takes the question away: turning it on is asked about first, for it lets agents do anything there unasked. */
const auto = (name) => (on) => (on ? ask({ title: name ? `打开 ${name} 的 Auto` : '打开所有设备的 Auto', label: '打开', danger: true,
  text: `打开后，智能体在${name ? `设备 ${name} ` : '你的所有设备'}上写任何位置、安装软件、改动系统，都不再停下来问你。读取本来就不受限制。可以随时关掉。`, run: () => allow(name, true) })
  : void allow(name, false))
/** When agents ask before they write on a device, and the device's own switch, which takes the question away for everything on it. */
function accessCard(item) {
  const own = machines.access.devices[item.name] ?? { auto: false }, all = machines.access.auto, free = all || own.auto
  const card = el('div', 'about access'), head = el('div', 'about-head', `<span>写入授权</span><span class="chip ${free ? 'warn' : 'ok'}">${free ? 'Auto：不再询问' : '超出范围先问你'}</span>`)
  const line = el('div', 'access-auto', `<span><b>Auto</b><em>${all ? '所有设备的 Auto 已打开，这台设备上的步骤不再询问' : '打开后，这台设备上写任何位置、改动系统都不再询问'}</em></span>`)
  line.append(toggle(free, `${item.name} 的 Auto`, auto(item.name), all))
  card.append(head, el('p', 'about-text', `智能体在这台设备上可以读取任何内容。写工作目录、${item.system?.startsWith('windows') ? '' : '系统临时目录 /tmp、'}和上面打开了“可直接写”的目录，不需要你同意；要写到别处，或者改动系统（安装软件、改服务、sudo 等），它会停下来等你选择：允许这一次、以后都允许这个目录，或者拒绝。`), line)
  return card
}
/** The machines a project works on, for the person to tick: the cloud's, which it always has, and their own. */
function placesPicker(project) {
  const own = everyMachine().filter((item) => item.kind !== 'cloud' && item.ready), given = new Set(project.machines)
  const cloud = el('div', 'place fixed', `<input type="checkbox" checked disabled><span><b>${ICONS.cloud}云端环境</b><em>项目文件夹在这里，负责人和成员默认在这里工作</em></span>`)
  const rows = own.map((item) => {
    const first = aboutLine(item), [label] = looked(item)
    const row = el('label', `place${given.has(item.name) ? ' on' : ''}`, `<input type="checkbox" ${given.has(item.name) ? 'checked' : ''}><span><b>${ICONS[item.kind]}${escape(item.name)}<i class="dot ${item.tone}" title="${item.state}"></i></b>`
      + `<em class="${first ? '' : 'warn'}" title="${escape(first ?? '')}">${first ? `${escape(first)} · ${label}` : item.set ? '还没有智能体看过这台电脑：负责人只知道你指出的目录和要求' : '这台设备还没有设置完：先到「设备」里选好目录'}</em></span>`)
    row.querySelector('input').onchange = async (event) => {
      try {
        const { projects, ...data } = await api(`/api/projects/${project.id}/machines`, 'PUT', { machines: event.target.checked ? [...given, item.name] : [...given].filter((name) => name !== item.name) })
        state.projects = new Map(projects.map((each) => [each.id, each]))
        if (team.id === project.id) team.data = data
      } catch (problem) {
        event.target.checked = !event.target.checked
        window.alert(problem.message)
      }
      render()
      renderProject()
    }
    return row
  })
  return [cloud, ...rows, el('p', 'hint-text', own.length
    ? '勾选的电脑，负责人可以让成员在上面工作：在那里读数据、就地计算，需要时把结果或数据拷回云端的项目文件夹。在免授权目录之外写入时会先问你。这一版不操控仪器。'
    : '还没有接入自己的电脑。在左侧「设备」里添加后，可以在这里勾选给这个项目用。')]
}
function renderMachines() {
  // With the cloud's machine, work has a place before any machine is added.
  $('machines-count').hidden = machines.cloud || machines.devices.some((item) => item.bound)
  const all = everyMachine()
  const chosen = all.find((item) => item.name === machines.chosen), set = all.filter((item) => item.set), coming = all.filter((item) => !item.set)
  const row = (item) => {
    const button = el('button', `side-row ${item === chosen ? 'on' : ''}`, `${ICONS[item.kind]}<span>${escape(item.title ?? item.name)}</span><i class="dot ${item.tone}" title="${item.state}"></i>`)
    button.onclick = () => choose(item.name)
    return button
  }
  $('device-add').classList.toggle('on', !chosen)
  $('device-groups').replaceChildren(el('div', 'side-title', '已接入'), ...(set.length ? set.map(row) : [el('p', 'side-none', '还没有设备')]),
    ...(coming.length ? [el('div', 'side-title', '待接入'), ...coming.map(row)] : []))
  // The one switch for all devices stands under them, once there is a device to work on.
  const every = el('div', 'access-auto', '<span><b>Auto</b><em>所有设备都不再询问授权</em></span>')
  every.append(toggle(machines.access.auto, '所有设备的 Auto', auto()))
  $('device-auto').hidden = !machines.devices.some((item) => item.bound)
  $('device-auto').replaceChildren(el('div', 'side-title', '写入授权'), every)
  // A device that is not settled is still on the steps of adding one: named, then installed, then settled.
  const adding = !chosen || !chosen.set
  $('device-flow').hidden = !adding
  $('device-info').hidden = adding
  if (adding) renderSteps(chosen)
  else renderInfo(chosen)
}
/** Puts a node in a place of the page, unless it is there: what the person is writing in it is not taken from under them. */
const seat = (slot, node) => { if (slot.firstChild !== node || slot.childNodes.length !== 1) slot.replaceChildren(node) }
/** The steps of adding a device: before it has a name, for the one named and not yet installed, and for the one installed and not yet settled. */
function renderSteps(device) {
  const at = !device ? 0 : !device.bound ? 1 : 2
  for (const [index, step] of [...$('device-steps').children].entries()) step.className = index < at ? 'done' : index > at ? 'todo' : ''
  $('device-form').hidden = !!device
  $('device-named').hidden = !device
  if (!device) $('device-system').replaceChildren(...kinds(machines.system, setSystem))
  else $('device-named').replaceChildren(el('b', '', escape(device.name)), action(device.name, device.bound ? '删除' : '取消', () => api(`/api/devices/${device.name}`, 'DELETE')))
  renderInstall(device)
  seat($('device-settle'), device?.bound ? settingsEditor(device, true) : el('p', '', '连上以后，在这里选工作目录、指出其他要让智能体知道的目录、写下你的要求。'))
}
/** What is known of a machine, and what can be done with it. */
function renderInfo(item) {
  const page = $('device-info'), note = machines.notes.get(item.name)
  // The page of a machine has three parts, of which the middle one is what the person settles of it: it stays while the others are made anew.
  if (page.dataset.name !== item.name || page.childNodes.length !== 3) {
    Object.assign(page.dataset, { name: item.name, shown: '' })
    page.replaceChildren(el('div'), el('div'), el('div'))
  }
  const [top, middle, bottom] = page.children, device = item.kind === 'device'
  if (device) seat(middle, settingsEditor(item, false))
  // What is shown of it stays as it is while nothing of it changed: what the person selected there stays selected.
  const shown = JSON.stringify([item, note, machines.access])
  if (page.dataset.shown === shown) return
  page.dataset.shown = shown
  const facts = device ? [['电脑', item.host], ['系统', SYSTEMS[item.system] ?? item.system], ['连接程序版本', item.version], ['上次在线', !item.online && item.seen && `${day(item.seen)} ${clock(item.seen)}`]] : []
  top.replaceChildren(el('h1', '', `${escape(item.title ?? item.name)}<span class="chip ${item.tone}">${item.state}</span>`),
    el('p', 'lead', device ? escape(aboutLine(item) ?? '装了连接程序的电脑，任务可以在它上面执行。') : '没有指定设备的任务在云端环境里执行：一台随时可用的 Linux 机器，只有你的任务能看到你在上面的文件。'),
    el('dl', 'facts', facts.filter(([, value]) => value).map(([name, value]) => `<dt>${name}</dt><dd>${escape(String(value))}</dd>`).join('')))
  if (!device) {
    middle.replaceChildren()
    bottom.replaceChildren()
    return
  }
  const acts = el('div', 'acts')
  acts.append(action(item.name, '测试连接', () => test(item.name)), Object.assign(el('button', '', '重新安装'), { type: 'button', onclick: () => attempt(item.name, () => reinstall(item)) }),
    Object.assign(el('button', 'danger', '删除'), { type: 'button', onclick: () => ask({ title: `删除设备 ${item.name}`, label: '删除', danger: true,
      text: '删除后，智能体不能再到这台电脑上工作，这里记下的目录、要求和机器概况也一起删掉。电脑上的文件和连接程序不会被动：连接程序可以在那台电脑上运行 superpi-device uninstall 卸载。',
      run: async () => { await api(`/api/devices/${item.name}`, 'DELETE'); machines.chosen = undefined; await loadMachines() } }) }))
  bottom.replaceChildren(foundCard(item), accessCard(item), acts, ...(note ? [el('div', `task-question ${note.bad ? 'bad' : ''}`, escape(note.text))] : []))
}
async function loadMachines() {
  takeMachines(await (await fetch('/api/machines')).json())
  renderMachines()
  renderMore()
  // The machines a project may be given show on its page.
  renderProject()
}

// What a message comes with, chosen from the menu at the box's left: each row opens what there is to choose of its kind.
// 设备 is where the message's work is done: Auto leaves it to the assistant, which works in the cloud unless the request
// is about a machine of the person's; a machine chosen is where all of the work is done. The choice stays for the
// messages after it, until it is changed, and shows in the menu's row alone: nothing of it is in the box. 添加 is what
// is given along with the next message: files of the computer the page is open on, picked one at a time and sent to the
// service as they are picked. Each shows after 添加 as a round mark, and in the box, above what is written, as a square
// one that opens the file to be looked at; either has a cross at its corner that takes the file back.
const more = { machine: undefined, level: undefined, files: [] }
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
  file: icon('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>'),
  folder: icon('<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'), plus: icon('<path d="M12 5v14M5 12h14"/>'),
  up: icon('<path d="M12 19V5M6 11l6-6 6 6"/>'), home: icon('<path d="M4 11.5 12 4l8 7.5"/><path d="M6 10v9h12v-9"/>'),
  clock: icon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>') }
function renderMore() {
  const ready = everyMachine().filter((item) => item.ready), chosen = ready.find((item) => item.name === more.machine)
  // A task works where it began: in its conversation the machine is told, and is not to choose. Nor in a project: its lead works on the cloud's machine, and each member where it was put.
  const member = whose(), place = view === NEW ? undefined : member ? face(member).machine ?? 'cloud' : view ? state.tickets.get(view)?.machine ?? '' : scope ? 'cloud' : undefined
  const row = (className, html, run, off = false) => { const button = el('button', `menu-row ${className}`, html); button.type = 'button'; button.disabled = off; button.onclick = run; return button }
  const level = (name) => () => { more.level = name; renderMore() }
  // What is picked shows at once, in the row the menu starts with; the menu goes as the person writes.
  const pick = (name) => () => { more.machine = name; level()(); input.focus() }
  const levels = {
    devices: () => [row('up', `${MARKS.back}<span>设备</span>`, level()),
      row('', `${MARKS.auto}<span>Auto</span>${more.machine ? '<em>由助手判断</em>' : MARKS.chosen}`, pick()),
      ...ready.map((item) => Object.assign(row('', `${ICONS[item.kind]}<span>${escape(item.title ?? item.name)}</span>${item.away ? '<em>离线</em>' : item === chosen ? MARKS.chosen : ''}`, pick(item.name), !!item.away), { title: aboutLine(item) ?? '' }))],
  }
  // 添加 opens the computer's own file picker. The files picked follow it in the row.
  const add = row('add', `${MARKS.files}<span>添加</span>`, () => (more.files.length < FILES ? $('file-pick').click() : problem(`一条消息最多带 ${FILES} 个文件`)))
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
  const given = !view && scope ? state.projects.get(scope)?.machines ?? [] : []
  $('more-menu').replaceChildren(...(place !== undefined ? [row('', `${ICONS.device}<span>设备</span><em>${escape([place && placeTitle(place), ...given].filter(Boolean).join(' + '))}</em>`, undefined, true), add] : levels[more.level]?.() ?? [
    row('', `${ICONS.device}<span>设备</span><em>${escape(more.machine ? placeTitle(more.machine) : 'Auto')}</em>${MARKS.next}`, level('devices')), add]))
}
/**
 * Shows a file over the page: an image as it is, text as it reads. One that goes with the next message is read here,
 * where it was picked; one the service keeps (`href`) is read from it, and can be saved. A click beside it, or Escape, closes it.
 */
function peek(item) {
  const href = item.href ?? item.url ?? URL.createObjectURL(item.file)
  const over = el('div', 'peek'), box = el('div', 'peek-box'), body = el('div', 'peek-body', '<div class="none">正在读取…</div>')
  const head = el('header', '', `<b>${escape(item.name)}</b><em>${sizeText(item.size)}</em><button type="button" aria-label="关闭">×</button>`)
  if (item.href) head.querySelector('button').before(Object.assign(el('a', '', '下载'), { href, download: item.name }))
  const close = () => {
    over.remove()
    document.removeEventListener('keydown', key, true)
    if (href.startsWith('blob:')) URL.revokeObjectURL(href)
  }
  const key = (event) => { if (event.key === 'Escape') { event.stopPropagation(); close() } }
  over.onclick = (event) => { if (event.target === over) close() }
  head.querySelector('button').onclick = close
  document.addEventListener('keydown', key, true)
  box.append(head, body)
  over.append(box)
  document.body.append(over)
  void fileNode(href, item.name, item.href ? IMAGE.test(item.name) : !!item.url).then((content) => body.replaceChildren(content), (error) => body.replaceChildren(el('div', 'none', escape(error.message))))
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
input.addEventListener('input', () => { if (!$('more-menu').hidden) openMore(false) })
$('to-router').onclick = () => go()
$('new-session').innerHTML = `${MARKS.plus}<span>新建会话</span>`
$('new-session').onclick = (event) => { event.currentTarget.closest('.nav').classList.add('shut'); go(NEW) }
// Back from the conversation of one of a project's team leads to the project, from a project to the projects, and from
// a task's conversation to the chat with the assistant.
$('back').onclick = () => {
  if (whose()) return go(undefined, scope)
  const project = !view && scope
  go()
  if (project) show('projects')
}
$('project-pill').onclick = () => show(panel === 'project' ? undefined : 'project')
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
$('device-add').onclick = () => choose()
// A device on its way in is waited for: while its steps are shown, the page asks every few seconds whether it has connected, and whether it still is.
// The devices that are in are asked about now and then: which of them answer changes without anything else happening.
let beat = 0
setInterval(() => {
  if (panel !== 'machines' || document.hidden) return
  if (machines.devices.some((item) => item.name === machines.chosen && !(item.bound && item.settledAt)) || ++beat % 5 === 0) void loadMachines()
}, 3000)
// A name is made of small letters, digits and hyphens as it is written: what else is typed becomes that.
$('device-form').elements.name.oninput = (event) => { event.target.value = event.target.value.toLowerCase().replace(/[\s_.]+/g, '-').replace(/[^a-z0-9-]/g, '').replace(/^-+/, '') }
// Naming a device adds it, and the one added is the one shown: on to what is run on its machine.
$('device-form').addEventListener('submit', async (event) => {
  event.preventDefault()
  const name = event.target.elements.name.value.replace(/-+$/, ''), error = $('device-error')
  try {
    await api('/api/devices', 'POST', { name })
    await offer(name, true)
    event.target.reset()
    error.hidden = true
    machines.chosen = name
  } catch (problem) {
    error.textContent = problem.message
    error.hidden = false
  }
  await loadMachines()
})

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

/** Whether what the worker was given is the card a later round of the ticket's work starts with: it says only that it does, or why, and is no message of the person's. */
function resumes(row) {
  try {
    const card = JSON.parse(row.text)
    return !row.person && !row.from && ((!!card?.ticket_id && typeof card.assignment === 'number') || (card?.kind === 'follow_up' && !card.message_id))
  } catch { return false }
}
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
        return { key: path, name, note: path.slice(0, -name.length), title: path, href: `/api/files/made?${new URLSearchParams({ project: scope, member, path })}` }
      })
      : made.flatMap((row) => row.result?.file ?? []).map(({ id, name, size }) => ({ key: id, name, note: sizeText(size), title: `${name} · ${sizeText(size)}`, href: `/api/uploads/${id}` }))
    if (files.length) out.push({ kind: 'files', key: `files:${made[0].key}`, files })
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
  node.append(el('div', 'bubble', escape(message.text)))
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
/** The files of a round of work: how many, and opened which; each, or all of them, to be looked at beside the conversation. */
function filesNode(block) {
  return drawn(block.key, block.files.map((file) => file.key).join('\n'), () => {
    const node = fold('made', `${block.files.length} 个文件`), look = el('button', '', '预览')
    look.type = 'button'
    look.onclick = (event) => { event.preventDefault(); preview(block.files) }
    node.firstChild.append(look)
    node.append(...block.files.map((item) => {
      const file = el('button', 'made-file', `${MARKS.file}<span>${escape(item.name)}</span><em>${escape(item.note)}</em>`)
      Object.assign(file, { type: 'button', title: item.title, onclick: () => preview(block.files, item.key) })
      return file
    }))
    return node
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
    const rows = page.items.flatMap((item) => item.rows.map((row, index) => ({ ...row, key: `${item.id}:${index}`, at: item.at })))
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
    $('jump').hidden = near(session)
  } catch (error) {
    if (ticket === transcript.ticket) $('transcript').replaceChildren(el('div', 'none', escape(error.message)))
  }
}
const OLDER = Object.assign(el('button', 'file-more', '更早的'), { type: 'button', onclick: () => loadTranscript('before') }), NOTHING = el('div', 'none', '还没有内容')
/** What a conversation that has not begun says. */
const BEGIN = el('div', 'empty', '<h1>新会话</h1><p>直接说要做什么。你的第一条消息会开始一个任务，由它的 Worker 在这个会话里和你对话。</p>')
/**
 * Draws the conversation shown, and what goes with it: the person's messages its agent has yet to take up, what the
 * agent does right now, the steps of it that wait for the person's word, and what the box says of where a message goes.
 */
function renderTalk() {
  const ticket = state.tickets.get(view), member = whose(), stick = near(session)
  // One of a project's team is at work while it has a request under way; what it does right now is told as it does it.
  const live = member ? !!team.data?.busy.includes(member) : !!(ticket?.working || state.activity.get(view)?.working)
  const doing = member ? (live ? state.activity.get(`project:${scope}/${member}`) : undefined) : state.activity.get(view)
  const nodes = blocksOf(transcript.rows, live, member).map((block) => (block.kind === 'work' ? workNode(block) : block.kind === 'files' ? filesNode(block)
    : drawn(block.row.key, block.kind, () => (block.kind === 'person' ? personNode(block.row.person) : block.kind === 'reply' ? replyNode(block.row) : block.kind === 'given' ? givenNode(block.row) : el('div', 'said md', markdown(block.row.text))))))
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
    const node = personNode(message, true)
    node.append(el('div', 'step-tag', member ? '等待处理' : '等待 Worker 处理'))
    return node
  })
  if (awaits(ticket)) tail.push(el('div', 'step-tag', `设备 ${escape(ticket.machine)} 现在没有连接：它连上后，这个会话自动开始。`))
  const asks = member ? teamPermits((team.data?.asks ?? []).filter((ask) => ask.agent === member)) : ticketPermits(ticket)
  tail.push(...asks)
  if ((member ? live : doing?.working) && !asks.length) tail.push(el('div', 'talk-doing', escape(doingText(doing))))
  const had = $('transcript-tail').children
  if (tail.length !== had.length || tail.some((node, at) => node !== had[at])) $('transcript-tail').replaceChildren(...tail)
  if (stick) session.scrollTop = session.scrollHeight
  $('jump').hidden = near(session)
  // In a project the box says whom it writes to as the page is laid out.
  if (!member) input.placeholder = view === NEW ? '说说要做什么，开始一个新会话' : ticket?.state === 'stopped' ? '任务已停止，发消息会让 Worker 接着做'
    : ENDED.includes(ticket?.state) ? '任务已结束，可以继续追问，或让 Worker 接着做' : '直接对这个任务的 Worker 说'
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
  Object.assign(made, { files, at })
  show('preview')
}
async function fileNode(href, name, image = IMAGE.test(name)) {
  if (image) {
    const image = Object.assign(el('img', 'file-image'), { src: href, alt: name })
    await image.decode().catch(() => { throw new Error('这个文件现在读不到') })
    return image
  }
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
  if (bytes.includes(0)) return el('div', 'none', '这个文件不能直接预览')
  const text = new TextDecoder().decode(bytes), node = el('div')
  if (/\.(md|markdown)$/i.test(name)) node.append(el('div', 'file-text md', markdown(text)))
  else node.append(el('div', 'file-code', `<pre>${text.replace(/\n$/, '').split('\n').map((_, line) => line + 1).join('\n')}</pre><pre>${escape(text)}</pre>`))
  if (Number(response.headers.get('content-length')) > SHOWN) node.append(el('div', 'hint-text file-cut', `文件较长，只显示了开头的 ${SHOWN / 1024} KB`))
  return node
}
function loadPreview() {
  const reads = []
  let named
  $('preview').replaceChildren(...made.files.map(({ key, name, note, href }) => {
    const node = fold('file-view', `<b>${escape(name)}</b><em>${escape(note)}</em>`), body = el('div', 'file-body', '<div class="none">正在读取…</div>')
    const save = Object.assign(el('a', '', '下载'), { href, download: name, onclick: (event) => event.stopPropagation() })
    node.open = true
    node.firstChild.append(save)
    node.append(body)
    reads.push(fileNode(href, name).then((content) => body.replaceChildren(content), (error) => body.replaceChildren(el('div', 'none', escape(error.message)))))
    if (key === made.at) named = node
    return node
  }))
  // The file that was asked for is where the reading starts, once those above it have their height.
  if (named) void Promise.all(reads).then(() => named.isConnected && named.scrollIntoView({ block: 'start' }))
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
  drafts.set(draftKey(), { text: input.value, files: more.files })
  if (!view) near(scroller) ? left.delete(scope ?? '') : left.set(scope ?? '', scroller.scrollTop)
  view = ticket
  scope = project
  // Another project is read from nothing.
  const fresh = !!scope && team.id !== scope
  if (team.id !== scope) Object.assign(team, { id: scope, data: undefined, lines: new Map(), whole: false, sending: [] })
  const draft = drafts.get(draftKey())
  more.files = draft?.files ?? []
  input.value = draft?.text ?? ''
  frame()
  // The box takes the size of what is in it, and the menu closes.
  input.dispatchEvent(new Event('input'))
  renderMore()
  scroller.hidden = !!view
  session.hidden = !view
  Object.assign(transcript, { ticket: view === NEW ? undefined : keyOf(view, scope), first: undefined, last: undefined, more: false, read: view === NEW, rows: [], drawn: new Map(), seen: new Set(), waiting: [], sending: [] })
  $('transcript').replaceChildren()
  $('transcript-tail').replaceChildren()
  render()
  if (view) void loadTranscript()
  else scroller.scrollTop = left.get(scope ?? '') ?? scroller.scrollHeight
  // A project is read as it is shown: what it is, and its chat from its end.
  if (scope) void loadTeam().then(() => { if (fresh && !view && team.id === scope) scroller.scrollTop = scroller.scrollHeight })
  $('jump').hidden = near(view ? session : scroller)
  input.focus()
}
/** Whether a project shows its research tree, with its chat beside it, or its chat alone: the person's choice, kept by the browser. */
let treeShown = localStorage.getItem('tree') === '1'
for (const [id, tree] of [['form-chat', false], ['form-tree', true]]) {
  $(id).onclick = () => {
    localStorage.setItem('tree', (treeShown = tree) ? '1' : '0')
    const stick = near(scroller)
    frame()
    renderTree()
    if (stick) scroller.scrollTop = scroller.scrollHeight
  }
}
/** Lays the page out for what is shown: a project as its chat, or as its research tree with the chat beside it; a conversation takes the place of either. */
function frame() {
  const project = state.projects.get(scope), page = !view && project, tree = !!page && treeShown, member = whose()
  input.placeholder = member ? (member === LEAD ? '直接对负责人说' : `直接对 ${member} 说`) : page ? '给负责人发消息，或用 @ 指定成员' : ROUTER
  $('project-pill').hidden = !project
  $('project-pill').lastElementChild.textContent = project ? `${project.name}${member ? ` · ${face(member).name}` : ''}` : ''
  $('forms').hidden = !page
  $('form-chat').classList.toggle('on', !tree)
  $('form-tree').classList.toggle('on', tree)
  $('team-stop').hidden = !page || !team.data?.working
  $('tree').hidden = !tree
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
function ask({ title, text, field, draft, label, danger, run }) {
  const box = el('form', 'peek-box ask')
  box.innerHTML = `<header><b>${escape(title)}</b><button type="button" aria-label="关闭">×</button></header><div class="ask-body">${text ? `<p>${escape(text)}</p>` : ''}`
    + `${draft !== undefined ? '<textarea name="answer" aria-label="待确认的记忆" rows="6" required></textarea>' : field ? `<input name="answer" placeholder="${escape(field)}" maxlength="60" autocomplete="off" required>` : ''}<div class="machine-error" hidden></div>`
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
const newProject = () => ask({ title: '创建项目', field: '项目名称，如：蛋白质无序区结构预测', label: '创建',
  text: '名称就是云端项目文件夹的名字，创建后不再改。建好后直接把研究任务告诉负责人：它会自己组建团队、分派任务并推进。',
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
const shownProject = { editing: false }
function loadProject() {
  if (!state.projects.has(scope)) return show()
  shownProject.editing = false
  renderProject()
  void loadTeam()
}
function renderProject() {
  const project = state.projects.get(scope)
  if (!project || panel !== 'project' || shownProject.editing) return
  $('project-name').textContent = project.name
  const text = team.data?.document ?? ''
  const about = el('div', 'task'), head = el('div', 'card-head', '<span class="card-title">项目文档</span>'), edit = el('button', 'link', '编辑')
  edit.type = 'button'
  edit.onclick = () => {
    shownProject.editing = true
    const form = el('form', 'machine-form', '<textarea name="text" maxlength="16000" placeholder="# 研究问题&#10;&#10;# 目标与完成标准&#10;&#10;# 方法与思路&#10;&#10;# 已经确定的结论"></textarea><div class="machine-error" hidden></div><div class="task-foot"><span>负责人和每个成员都会读到</span><button type="button" class="plain">取消</button><button type="submit">保存</button></div>')
    form.elements.text.value = text
    const done = () => { shownProject.editing = false; renderProject() }
    form.querySelector('.plain').onclick = done
    form.onsubmit = async (event) => {
      event.preventDefault()
      try {
        const data = await api(`/api/projects/${project.id}/document`, 'PUT', { text: form.elements.text.value })
        if (team.id === project.id) team.data = data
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
    : el('p', 'hint-text', '还没有内容。负责人会在研究过程中把研究的问题、做法和已经确定的结论写在这里；你也可以自己写，负责人和每个成员都会读到。'))
  // The machines the project works on: the person may give it more, or take one back, while the work goes on.
  const where = el('div', 'task', '<div class="card-head"><span class="card-title">设备</span></div>'), places = el('div', 'places')
  places.append(...placesPicker(project))
  where.append(places)
  const remove = el('button', 'link danger', '删除项目'), foot = el('div', 'task-foot', `<span title="${escape(project.folder)}">云端 ${escape(project.folder)}</span>`)
  remove.type = 'button'
  remove.onclick = () => removeProject(project)
  foot.append(remove)
  $('project').replaceChildren(about, where, foot)
}

// A project's research tree, in the chat's place when asked for, with the chat beside it: the requests its team made,
// each under the one it is a part of, so that the tree is read from what the person asked down to what was found
// out. A request says who gave it to whom. A dashed line leads to a request from the answer it was given upon: the
// work it builds on. Each request opens to what was asked and what was answered.
const NODE = { width: 240, height: 112, gapX: 28, gapY: 56, pad: 36 }
/** How a request stands, as a mark. */
const STANDS = { working: ['进行中', 'run'], answered: ['已回答', 'ok'], failed: ['没有完成', 'bad'], stopped: ['已停止', ''] }
function renderTree() {
  const data = !view && state.projects.has(scope) && treeShown ? team.data : undefined
  if (!data) return
  const ids = Object.keys(data.nodes).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
  const kids = new Map(), roots = []
  for (const id of ids) {
    const { under } = data.nodes[id]
    if (under && data.nodes[under]) kids.set(under, [...(kids.get(under) ?? []), id])
    else roots.push(id)
  }
  // A request without parts takes the next column; one with parts stands over the middle of them. What the person
  // asked first is at the top, and each thing they asked later starts a tree of its own under the last.
  const at = new Map(), step = NODE.width + NODE.gapX
  let column = 0, columns = 1, depth = -1
  const place = (id, level) => {
    const xs = (kids.get(id) ?? []).map((kid) => place(kid, level + 1)), x = xs.length ? (xs[0] + xs.at(-1)) / 2 : column++ * step
    at.set(id, { x: Math.round(x) + NODE.pad, y: NODE.pad + level * (NODE.height + NODE.gapY) })
    depth = Math.max(depth, level)
    return x
  }
  for (const id of roots) {
    column = 0
    place(id, depth + 1)
    columns = Math.max(columns, column)
  }
  const busy = new Set(data.busy)
  const shown = ids.map((id) => {
    const node = data.nodes[id], live = node.state === 'working', doing = live && busy.has(node.to) ? state.activity.get(`project:${team.id}/${node.to}`) : undefined
    const answer = team.lines.get(node.answer)
    return { id, ...at.get(id), under: node.under && data.nodes[node.under] ? node.under : undefined, after: node.after && data.nodes[node.after] ? node.after : undefined, title: flat(node.title), state: node.state,
      from: node.from, to: node.to, gone: face(node.to).gone, line: live ? (doing?.working ? doingText(doing) : '') : flat(answer?.text ?? answer?.reason ?? '').slice(0, 160) }
  })
  $('tree-none').hidden = ids.length > 0
  $('tree-legend').hidden = !ids.length
  // Drawn only when something changed: nothing is taken from under the pointer by what does not show.
  const now = JSON.stringify([team.id, shown])
  if (now === renderTree.shown) return
  renderTree.shown = now
  const width = columns * step - NODE.gapX + 2 * NODE.pad, height = (depth + 1) * (NODE.height + NODE.gapY) - NODE.gapY + 2 * NODE.pad
  const lines = shown.flatMap((node) => {
    const drawn = []
    if (node.under) {
      const from = at.get(node.under), x1 = from.x + NODE.width / 2, y1 = from.y + NODE.height, x2 = node.x + NODE.width / 2, bend = NODE.gapY / 2
      drawn.push(`<path d="M${x1} ${y1}C${x1} ${y1 + bend} ${x2} ${node.y - bend} ${x2} ${node.y}"/>`)
    }
    if (node.after) {
      // From the side of the answer it was given upon to its own side, bowed below the row where both stand in one.
      const from = at.get(node.after), right = node.x >= from.x, x1 = from.x + (right ? NODE.width : 0), y1 = from.y + NODE.height - 22, x2 = node.x + (right ? 0 : NODE.width), y2 = node.y + NODE.height - 22
      const bow = from.y === node.y ? 26 : 0
      drawn.push(`<path class="after" marker-end="url(#arrow)" d="M${x1} ${y1}C${x1 + (right ? 14 : -14)} ${y1 + bow} ${x2 - (right ? 14 : -14)} ${y2 + bow} ${x2} ${y2}"/>`)
    }
    return drawn
  })
  const boxes = shown.map((node) => {
    const [label, tone] = STANDS[node.state], to = face(node.to), from = node.from === PERSON ? '你' : face(node.from).name
    const box = el('button', `node${node.state === 'working' ? ' live' : ''}${node.from === PERSON ? ' mine' : ''}`,
      `<span class="node-head"><i class="node-id">${escape(node.id)}</i><b>${escape(node.title)}</b><span class="chip ${tone}">${label}</span></span>`
      + `<span class="node-role">${avatar(to, true)}${escape(to.name)}<em>← ${escape(from)}</em>${to.machine && to.machine !== 'cloud' ? `<i class="on-machine">${ICONS.device}${escape(to.machine)}</i>` : ''}</span>`
      + `<span class="node-line${node.state === 'working' ? ' live' : ''}">${escape(node.line)}</span>`)
    Object.assign(box.style, { left: `${node.x}px`, top: `${node.y}px`, width: `${NODE.width}px`, height: `${NODE.height}px` })
    return Object.assign(box, { type: 'button', title: node.title, onclick: () => showNode(node.id) })
  })
  const canvas = $('tree-canvas')
  Object.assign(canvas.style, { width: `${width}px`, height: `${height}px` })
  canvas.replaceChildren(el('div', '', `<svg width="${width}" height="${height}"><defs><marker id="arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 8 4 0 8z"/></marker></defs>${lines.join('')}</svg>`).firstChild, ...boxes)
}
/** A line of the project's chat by its id: one that was read, or read now. */
const lineOf = async (id) => team.lines.get(id) ?? (await api(`/api/projects/${team.id}/lines?after=${id - 1}`)).lines.find((line) => line.id === id)
/** A request of the project's team, over the page: what was asked and what was answered, and the way to what the one asked did. */
async function showNode(id) {
  const node = team.data?.nodes[id], project = team.id
  if (!node) return
  const [label, tone] = STANDS[node.state], to = face(node.to), from = node.from === PERSON ? '你' : face(node.from).name
  const box = el('div', 'peek-box role-box', `<header><b>${escape(id)}</b><span class="chip ${tone}">${label}</span><em>${escape(from)} → ${escape(to.name)}</em><button type="button" aria-label="关闭">×</button></header>`
    + '<div class="role-body"><div class="md"><div class="none">正在读取…</div></div></div><div class="ask-foot"><span class="hint-text"></span><button type="button"></button></div>')
  const [shut, process] = box.querySelectorAll('button'), body = box.querySelector('.md'), close = overlay(box)
  shut.onclick = close
  box.querySelector('.hint-text').textContent = [node.under ? `属于 ${node.under}` : '', node.after ? `接着 ${node.after} 的结果` : ''].filter(Boolean).join(' · ')
  Object.assign(process, { textContent: `查看${to.name}的工作过程`, hidden: !!to.gone, onclick: () => { close(); go(`@${node.to}`, project) } })
  try {
    const [asked, answer] = await Promise.all([lineOf(node.ask), node.answer ? lineOf(node.answer) : undefined])
    const rest = answer ? `<h4>${escape(to.name)}${answer.type === 'fail' ? '没有得出结果' : '的回答'}</h4>${answer.type === 'fail' ? `<p>${escape(answer.reason)}</p>` : markdown(answer.text, fileOf(node.to))}`
      : `<p class="quiet">${node.state === 'working' ? '还在进行中…' : node.state === 'stopped' ? '已被停止，没有回答。' : '这一轮结束了，没有留下回答。'}</p>`
    body.innerHTML = `<h4>${escape(from)}的请求</h4>${markdown(asked?.text ?? node.title, fileOf(node.from))}${rest}`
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
  const over = el('div', 'peek'), box = el('div', 'peek-box confirm-box'), phone = masked(account.person.phone)
  box.innerHTML = '<header><b>验证身份</b><button type="button" aria-label="关闭">×</button></header><form class="machine-form" novalidate>'
    + '<p class="hint-text"></p><input name="password" type="password" autocomplete="current-password" placeholder="密码" maxlength="128">'
    + '<div class="sign-code"><input name="code" inputmode="numeric" autocomplete="one-time-code" placeholder="短信验证码" maxlength="6"><button type="button">获取验证码</button></div>'
    + '<div class="machine-error" hidden></div><div class="ask-foot"><button type="button" class="link"></button><button type="button">取消</button><button type="submit">确认</button></div></form>'
  const form = box.querySelector('form'), [hint, password, codes, error] = form.children, [send, other, cancel, go] = form.querySelectorAll('button')
  let byCode = !account.person.password
  const close = (settle) => { over.remove(); document.removeEventListener('keydown', key, true); settle() }
  const refuse = () => close(() => reject(new Error('没有验证身份，这个操作没有进行')))
  const key = (event) => { if (event.key === 'Escape') { event.stopPropagation(); refuse() } }
  const fail = (text) => { error.textContent = text ?? ''; error.hidden = !text }
  const draw = () => {
    password.hidden = byCode
    codes.hidden = !byCode
    hint.textContent = `这个操作需要先确认是你本人：${byCode ? `用发到 ${phone} 的短信验证码` : '输入你的登录密码'}。验证后 10 分钟内不用再验证。`
    other.hidden = !account.person.password
    other.textContent = byCode ? '改用密码' : '改用短信验证码'
    fail();
    (byCode ? form.elements.code : password).focus()
  }
  send.onclick = async () => {
    send.disabled = true
    try {
      const response = await fetch('/api/auth/sms/send', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ purpose: 'confirm' }) })
      if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error ?? '验证码没有发出去')
      fail()
      form.elements.code.focus()
      for (let left = 60; left > 0 && over.isConnected; left--) {
        send.textContent = `${left} 秒后重新获取`
        await new Promise((next) => setTimeout(next, 1000))
      }
    } catch (problem) {
      fail(problem.message)
    }
    send.textContent = '获取验证码'
    send.disabled = false
  }
  other.onclick = () => { byCode = !byCode; draw() }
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
  document.addEventListener('keydown', key, true)
  draw()
  return promise
}
function showPerson(person) {
  account.person = person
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
  const bar = Object.assign(el('progress', over ? 'bad' : ''), { max: limit, value: Math.min(cost, limit) })
  $('usage').replaceChildren(
    el('div', 'card-head', `<span class="card-title">$${cost.toFixed(2)}${limited ? ` / $${limit.toFixed(2)}` : ''}</span>${over ? '<span class="chip bad">已到上限</span>' : ''}`),
    ...(limited ? [bar] : []),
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
        if (person.disabled || confirm(`停用 ${person.name}？对方会立刻退出登录，启用之前不能再登录。`)) renderPeople((await api(`/api/people/${person.id}/${person.disabled ? 'enable' : 'disable'}`, 'POST')).people)
      }),
      accountAct('删除', async () => {
        if (confirm(`删除 ${person.name}？对方会立刻退出登录。这个手机号再登录就是一个新成员，看不到现在的对话、项目和设备。`)) renderPeople((await api(`/api/people/${person.id}`, 'DELETE')).people)
      }),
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
