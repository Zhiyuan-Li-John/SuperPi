// SuperPi Web Control Panel — chat-first single-user SuperAgent UI modeled on super_pi
const $ = (id) => document.getElementById(id);
const timeline = $('timeline');
const scroller = $('scroll');
const session = $('session');
const input = $('input');

const NEW = 'new';
let view; // ticketId | NEW | undefined (main or project chat)
let scope; // projectId | undefined (outside of projects)
let panel; // 'projects' | 'machines' | 'memory' | 'files' | 'account' | 'project' | undefined
let sse;

const near = (box) => box.scrollHeight - box.scrollTop - box.clientHeight < 80;
const el = (tag, className, html) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (html !== undefined) node.innerHTML = html;
  return node;
};
const escape = (text) =>
  String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const icon = (shape) =>
  `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${shape}</svg>`;
const MARKS = {
  plus: icon('<path d="M12 5v14M5 12h14"/>'),
  folder: icon('<path d="M3 7a2 2 0 0 1 2-2h4l2 2.5h8a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  file: icon('<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>'),
  clock: icon('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  device: icon('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>'),
  cloud: icon('<path d="M7 18a4 4 0 0 1-.6-7.96A6 6 0 0 1 18 9.6a4.2 4.2 0 0 1-.5 8.4z"/>'),
  upload: icon('<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/>'),
};

// Interactive animated robot logos
function initRobots() {
  for (const logo of document.querySelectorAll('.logo')) {
    if (logo.querySelector('svg')) continue;
    logo.append($('bot').content.cloneNode(true));
    const [everyday, ...others] = logo.querySelectorAll('.bot-face > g');
    const wear = (face) => [everyday, ...others].forEach((each) => each.classList.toggle('on', each === face));
    let timer;
    const play = () => {
      timer = setTimeout(() => {
        if (others.length) wear(others[Math.floor(Math.random() * others.length)]);
        timer = setTimeout(() => {
          wear(everyday);
          play();
        }, 3800);
      }, 25000 + Math.random() * 25000);
    };
    const look = (event) => {
      const box = logo.getBoundingClientRect();
      const x = ((event.clientX - box.left) / box.width) * 2 - 1;
      const y = ((event.clientY - box.top) / box.height) * 2 - 1;
      const far = Math.max(1, Math.hypot(x, y));
      logo.style.setProperty('--x', String(x / far));
      logo.style.setProperty('--y', String(y / far));
    };
    logo.addEventListener('pointerenter', (e) => {
      clearTimeout(timer);
      wear(everyday);
      look(e);
      logo.classList.add('awake');
    });
    logo.addEventListener('pointermove', look);
    logo.addEventListener('pointerleave', () => {
      logo.classList.remove('awake');
      clearTimeout(timer);
      play();
    });
    play();
  }
}
initRobots();

// Markdown renderer (XSS-safe)
function inline(text) {
  return escape(text)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}
function markdown(source) {
  const out = [];
  const lines = String(source ?? '').replace(/\r/g, '').split('\n');
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const code = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) code.push(lines[i]);
      i++;
      out.push(`<pre><code>${escape(code.join('\n'))}</code></pre>`);
    } else if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [];
      for (; i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i]); i++) {
        const depth = Math.min(2, Math.floor(/^\s*/.exec(lines[i])[0].length / 2));
        items.push(`<li${depth ? ` class="in${depth}"` : ''}>${inline(lines[i].replace(/^\s*([-*]|\d+\.)\s+/, ''))}</li>`);
      }
      out.push(`<${ordered ? 'ol' : 'ul'}>${items.join('')}</${ordered ? 'ol' : 'ul'}>`);
    } else if (/^\|.*\|\s*$/.test(line) && /^\|[\s:|-]+\|\s*$/.test(lines[i + 1] ?? '')) {
      const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((c) => inline(c.trim()));
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && /^\|.*\|\s*$/.test(lines[i]); i++) rows.push(cells(lines[i]));
      out.push(`<table><tr>${head.map((c) => `<th>${c}</th>`).join('')}</tr>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`).join('')}</table>`);
    } else if (/^#{1,6}\s+/.test(line)) {
      const level = Math.min(4, /^#+/.exec(line)[0].length);
      out.push(`<h${level}>${inline(line.replace(/^#{1,6}\s+/, ''))}</h${level}>`);
      i++;
    } else if (!line.trim()) {
      i++;
    } else {
      const text = [];
      for (; i < lines.length && lines[i].trim() && !/^```|^#{1,6}\s|^\s*([-*]|\d+\.)\s+/.test(lines[i]); i++) text.push(inline(lines[i]));
      out.push(`<p>${text.join('<br>')}</p>`);
    }
  }
  return out.join('');
}

const day = (at) => new Date(at).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'short' });
const clock = (at) => new Date(at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
const moment = (at) => `${new Date(at).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })} ${clock(at)}`;
const ASSISTANT = 'SuperPi';
const PERSON = '你';
const ago = (at) => {
  const m = Math.max(0, (Date.now() - Date.parse(at)) / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return `${Math.floor(m)} 分钟前`;
  if (m < 1440) return `${Math.floor(m / 60)} 小时前`;
  return `${Math.floor(m / 1440)} 天前`;
};
const sizeText = (b) =>
  b < 1024 ? `${b} B` : b < 1024 ** 2 ? `${(b / 1024).toFixed(1)} KB` : b < 1024 ** 3 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${(b / 1024 ** 3).toFixed(2)} GB`;
const tookText = (ms) =>
  ms >= 3600000 ? `${Math.floor(ms / 3600000)} 小时 ${Math.round((ms % 3600000) / 60000)} 分钟` : ms >= 60000 ? `${Math.round(ms / 60000)} 分钟` : `${Math.max(1, Math.round(ms / 1000))} 秒`;

const STATES = {
  queued: ['排队中', 'run'],
  working: ['进行中', 'run'],
  waiting_human: ['等你回答', 'warn'],
  completed: ['已完成', 'ok'],
  failed: ['失败', 'bad'],
  stopped: ['已停止', ''],
};
const ENDED = new Set(['completed', 'failed', 'stopped']);
const TOOLS = {
  bash: '执行命令',
  read: '读取文件',
  write: '写入文件',
  edit: '修改文件',
  web_search: '搜索网页',
  web_fetch: '读取网页',
  ocr: '识别文档',
  browser_list_tools: '检查浏览器工具',
  browser_call: '浏览器操作',
  memory_search: '检索记忆',
  read_ticket: '查阅历史任务',
  ack_user: '确认回应',
  report_progress: '汇报进度',
  report_done: '完成汇报',
  report_failed: '汇报失败',
  ask_human: '向你提问',
};
const doingText = (doing) =>
  doing?.tool ? `${TOOLS[doing.tool] ?? doing.tool}${doing.detail ? `：${doing.detail}` : ''}` : '正在处理…';

// Application state
const state = {
  messagesByScope: new Map([['main', []]]),
  tickets: new Map(),
  projects: new Map(),
  memory: { profile: null, notes: [], records: [] },
  machine: null,
  usage: { day: '', costUsd: 0, inputTokens: 0, outputTokens: 0 },
  budgetUsd: 5,
  models: {},
  activity: new Map(),
  pending: [],
  requiresAuth: true,
  loaded: false,
};

const transcript = {
  ticket: undefined,
  rows: [],
  drawn: new Map(),
  sending: [],
  loaded: false,
};

const drafts = new Map();
const leftScroll = new Map();
const board = { query: '' };
const filesState = { path: '', entries: [], loading: false };
let machineTab = 'exec'; // 'exec' | 'control'
let machineTestNote = null;

function currentScope() {
  return scope ? `project:${scope}` : 'main';
}

function problem(text) {
  $('status').textContent = text ?? '';
  $('status').hidden = !text;
}

async function api(path, method = 'GET', body) {
  const res = await fetch(path, {
    method,
    ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  if (res.status === 401) {
    showSignIn();
    throw new Error('需要重新登录');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data;
}

function showSignIn() {
  $('sign-overlay').hidden = false;
  $('sign-token').focus();
}

const expanded = new Set();
const LONG_RESULT = 1200;

// Inline Ticket Card inside chat stream (`within` embeds inside an ack bubble)
function ticketCard(ticket, within = false) {
  const [label, tone] = STATES[ticket.status] ?? [ticket.status, ''];
  const doing = state.activity.get(ticket.id);
  const live = ticket.status === 'working' || ticket.status === 'queued' || !!doing?.working;
  const line = live
    ? doingText(doing)
    : ticket.humanQuestion
      ? `问题：${ticket.humanQuestion}`
      : ticket.error
        ? `错误：${ticket.error}`
        : (ticket.summary || '').replace(/[*`#]/g, '').replace(/\s+/g, ' ').slice(0, 180);

  const node = el(
    within ? 'div' : 'button',
    'card',
    `<div class="card-head"><span class="card-title">${escape(ticket.title)}</span><span class="chip ${live ? 'run' : tone}">${live ? (ticket.status === 'queued' ? '排队中' : '进行中') : label}</span></div>` +
      (line ? `<div class="card-line ${live ? 'live' : ''}">${escape(line)}</div>` : ''),
  );
  if (within) return node;
  node.type = 'button';
  node.onclick = () => go(ticket.id);
  return node;
}

function jumpToMessage(msgId) {
  const target = timeline.querySelector(`[data-msg-id="${CSS.escape(msgId)}"]`);
  if (!target) return;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.remove('flash');
  void target.offsetWidth;
  target.classList.add('flash');
}

// Track hovered message: show sender + timestamp only after pointer rests still on a bubble for 2s, retract immediately on leave
let pointed;
let hoverTargetId;
let hoverTimer = null;
let hoverX = 0;
let hoverY = 0;
const HOVER_DWELL_MS = 2000;
const HOVER_STILL_PX = 4;

function setPointed(id) {
  if (id === pointed) return;
  pointed = id;
  for (const said of timeline.querySelectorAll('.said')) {
    said.classList.toggle('shown', said.dataset.id === id);
  }
}

function clearHoverDwell(retract = false) {
  if (hoverTimer) {
    clearTimeout(hoverTimer);
    hoverTimer = null;
  }
  if (retract) {
    hoverTargetId = undefined;
    setPointed(undefined);
  }
}

timeline.addEventListener('pointermove', (event) => {
  if (event.pointerType !== 'mouse') return;
  if (document.querySelector('.msg-menu')) return;
  const said = event.target.closest('.said');
  const id = said?.dataset.id;
  if (!id) {
    clearHoverDwell(true);
    return;
  }
  if (id !== hoverTargetId) {
    clearHoverDwell(true);
    hoverTargetId = id;
    hoverX = event.clientX;
    hoverY = event.clientY;
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      if (!document.querySelector('.msg-menu') && hoverTargetId === id) {
        setPointed(id);
      }
    }, HOVER_DWELL_MS);
    return;
  }
  // Still waiting for 2s dwell: reset timer if pointer is still moving
  if (pointed !== id && Math.hypot(event.clientX - hoverX, event.clientY - hoverY) > HOVER_STILL_PX) {
    hoverX = event.clientX;
    hoverY = event.clientY;
    clearHoverDwell(false);
    hoverTimer = setTimeout(() => {
      hoverTimer = null;
      if (!document.querySelector('.msg-menu') && hoverTargetId === id) {
        setPointed(id);
      }
    }, HOVER_DWELL_MS);
  }
});
timeline.addEventListener('pointerleave', () => clearHoverDwell(true));
scroller.addEventListener('scroll', () => {
  if (!document.querySelector('.msg-menu')) clearHoverDwell(true);
});

// Render Main or Project chat timeline
function render() {
  const talk = $('talk');
  if (state.loaded) talk.classList.remove('waiting');

  // Update rail badges
  const openTickets = [...state.tickets.values()].filter((t) => ['queued', 'working', 'waiting_human'].includes(t.status));
  const standaloneOpen = openTickets.filter((t) => !t.projectId).length;
  const projectOpen = openTickets.filter((t) => !!t.projectId).length;
  Object.assign($('tasks-count'), { hidden: !standaloneOpen, textContent: String(standaloneOpen) });
  Object.assign($('projects-count'), { hidden: !projectOpen, textContent: String(projectOpen) });
  $('machines-count').hidden = !state.machine || state.machine.online;

  renderSessions();
  if (panel === 'projects') renderBoard();
  if (panel === 'machines') renderMachines();
  if (panel === 'account') renderAccount();
  if (panel === 'project') renderProjectDrawer();
  if (panel === 'memory') renderMemory();

  // Top header & view chrome
  updateHeader();

  if (view) {
    renderTalk();
    return;
  }

  const stick = near(scroller);
  const chatScope = currentScope();
  const messages = state.messagesByScope.get(chatScope) ?? [];
  const byId = new Map(messages.map((m) => [m.id, m]));
  const pending = state.pending.filter((m) => m.scope === chatScope);
  const nodes = [];
  const shownCards = new Set();
  let lastDay;

  for (const msg of messages) {
    const d = day(msg.createdAt);
    if (d !== lastDay) {
      nodes.push(el('div', 'day', (lastDay = d)));
    }
    if (msg.role === 'system' && msg.kind === 'problem') {
      const noteEl = el('div', 'note', escape(msg.text));
      noteEl.dataset.msgId = msg.id;
      nodes.push(noteEl);
      continue;
    }

    if (msg.role === 'user') {
      const row = el('div', 'row user');
      row.dataset.msgId = msg.id;
      const said = el('div', `said${msg.id === pointed ? ' shown' : ''}`);
      said.dataset.id = msg.id;
      said.append(
        el('div', 'meta', `<span><b>${escape(PERSON)}</b>${moment(msg.createdAt)}</span>`),
        el('div', 'bubble', escape(msg.text)),
      );
      row.append(said);
      nodes.push(row);
      continue;
    }

    const ticket = msg.ticketId ? state.tickets.get(msg.ticketId) : undefined;
    const isAckCard = msg.kind === 'ack' && ticket && !shownCards.has(ticket.id);

    // If a ticket wasn't shown via an ack card yet, insert its card just ahead of its first reply
    if (ticket && !shownCards.has(ticket.id) && !isAckCard) {
      shownCards.add(ticket.id);
      const cardRow = el('div', 'row agent');
      cardRow.append(ticketCard(ticket));
      nodes.push(cardRow);
    }

    const row = el('div', 'row agent');
    row.dataset.msgId = msg.id;
    const said = el('div', `said${isAckCard ? ' opens' : ''}${msg.id === pointed ? ' shown' : ''}`);
    said.dataset.id = msg.id;
    said.append(el('div', 'meta', `<span><b>${escape(ASSISTANT)}</b>${moment(msg.createdAt)}</span>`));
    const bubbleClass = `bubble${isAckCard ? '' : ' md'}${msg.kind === 'attention' ? ' attention' : ''}`;
    const bubble = el('div', bubbleClass);

    // Quote the original user message at the top of direct Worker replies
    if (!isAckCard && (msg.replyTo || ticket)) {
      const origin = msg.replyTo ? byId.get(msg.replyTo) : undefined;
      const quoteLabel = origin
        ? origin.text.replace(/\s+/g, ' ').trim().slice(0, 120)
        : ticket
          ? ticket.title
          : '';
      if (quoteLabel && (msg.kind === 'result' || msg.kind === 'attention')) {
        const qBtn = el('button', 'quote', escape(quoteLabel));
        qBtn.type = 'button';
        qBtn.title = origin ? '跳转到原消息' : '查看任务详情';
        qBtn.onclick = () => (origin ? jumpToMessage(origin.id) : ticket && go(ticket.id));
        bubble.append(qBtn);
      }
    }

    if (isAckCard) {
      shownCards.add(ticket.id);
      bubble.append(el('div', 'md', markdown(msg.text)), ticketCard(ticket, true));
      bubble.role = 'button';
      bubble.tabIndex = 0;
      bubble.onclick = () => go(ticket.id);
      bubble.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          go(ticket.id);
        }
      };
    } else {
      bubble.append(el('div', 'md', markdown(msg.text)));
    }

    said.append(bubble);

    // Long result folding + direct jump to Worker process steps
    if (!isAckCard) {
      const footItems = [];
      if (msg.text.length > LONG_RESULT) {
        const isOpen = expanded.has(msg.id);
        bubble.classList.toggle('clamp', !isOpen);
        const toggle = el('button', '', isOpen ? '收起' : '展开全文');
        toggle.type = 'button';
        toggle.onclick = () => {
          if (isOpen) expanded.delete(msg.id);
          else expanded.add(msg.id);
          render();
        };
        footItems.push(toggle);
      }
      if (ticket) {
        const viewBtn = el('button', '', `${escape(ticket.title)} ›`);
        viewBtn.type = 'button';
        viewBtn.title = '查看该任务的完整执行步骤';
        viewBtn.onclick = () => go(ticket.id);
        footItems.push(viewBtn);
      }
      if (footItems.length) {
        const foot = el('div', 'said-foot');
        foot.append(...footItems);
        said.append(foot);
      }
    }

    row.append(said);
    nodes.push(row);
  }

  // Also show any project tickets that weren't linked in messages (e.g. direct sessions)
  if (scope) {
    const projTickets = [...state.tickets.values()]
      .filter((t) => t.projectId === scope && !shownCards.has(t.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (const t of projTickets) {
      const cardRow = el('div', 'row agent');
      cardRow.append(ticketCard(t));
      nodes.push(cardRow);
    }
  }

  for (const p of pending) {
    const row = el('div', 'row user pending');
    row.append(el('div', 'bubble', escape(p.text)));
    nodes.push(row);
  }

  const empty = $('empty');
  const isEmpty = nodes.length === 0;
  empty.hidden = !isEmpty;
  const project = scope ? state.projects.get(scope) : undefined;
  empty.querySelector('h1').textContent = project ? project.name : '让我们从哪里开始？';
  const about = project ? project.description || '在这里发消息，助手会在该项目的专属上下文和工作目录里为你推进任务。' : '';
  Object.assign(empty.querySelector('p'), { textContent: about, hidden: !about });

  timeline.replaceChildren(empty, ...nodes);
  settle(!view && !scope && isEmpty);

  const routerBusy = !!state.activity.get(scope ? `project:${scope}` : 'router')?.working;
  $('typing').hidden = !routerBusy;
  if (stick) scroller.scrollTop = scroller.scrollHeight;
  $('jump').hidden = stick;
}

function settle(blank) {
  const talk = $('talk');
  const box = $('composer');
  const began = !blank && !view && !scope && talk.classList.contains('blank');
  const from = box.getBoundingClientRect().top;
  talk.classList.toggle('blank', blank);
  if (began) {
    box.animate([{ transform: `translateY(${from - box.getBoundingClientRect().top}px)` }, { transform: 'none' }], {
      duration: 280,
      easing: 'cubic-bezier(.2, .7, .2, 1)',
    });
  }
}

function updateHeader() {
  const project = !view && scope ? state.projects.get(scope) : undefined;
  const ticket = view && view !== NEW ? state.tickets.get(view) : undefined;

  $('back').hidden = !view && !scope;
  $('project-pill').hidden = !project;
  if (project) $('project-pill').lastElementChild.textContent = project.name;

  $('ticket-pill').hidden = !ticket;
  if (ticket) {
    const [label, tone] = STATES[ticket.status] ?? [ticket.status, ''];
    const live = ticket.status === 'working' || ticket.status === 'queued';
    $('ticket-pill-title').textContent = ticket.title;
    const chip = $('ticket-pill-chip');
    chip.className = `chip ${live ? 'run' : tone}`;
    chip.textContent = label;
  }

  $('ticket-stop').hidden = !(ticket && (ticket.status === 'working' || ticket.status === 'queued'));
  $('ticket-delete').hidden = !(ticket && ticket.status !== 'working');

  if (view === NEW) {
    input.placeholder = '说说要做什么，直接开始一个独立会话';
  } else if (ticket) {
    input.placeholder =
      ticket.status === 'stopped'
        ? '任务已停止，发消息会让 Worker 接着做'
        : ENDED.has(ticket.status)
          ? '任务已结束，可以继续追问或让 Worker 接着做'
          : '直接回复这个任务的 Worker';
  } else if (project) {
    input.placeholder = `在「${project.name}」里发消息`;
  } else {
    input.placeholder = '给 SuperPi 发消息';
  }
}

// Hover flyout recent sessions list
function renderSessions() {
  $('new-session').innerHTML = `${MARKS.plus}<span>新建会话</span>`;
  $('new-session').classList.toggle('on', view === NEW);

  const list = [...state.tickets.values()]
    .filter((t) => !t.projectId)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  const sig = JSON.stringify(list.map((t) => [t.id, t.title, t.status, t.id === view]));
  if (sig === renderSessions.shown) return;
  renderSessions.shown = sig;

  $('sessions').replaceChildren(
    ...(list.length
      ? list.map((t) => {
          const live = t.status === 'working' || t.status === 'queued';
          const dotClass = live ? 'dot warn' : t.status === 'waiting_human' ? 'dot warn' : t.status === 'completed' ? 'dot ok' : t.status === 'failed' ? 'dot bad' : 'dot';
          const btn = el('button', `side-row${t.id === view ? ' on' : ''}`, `<i class="${dotClass}"></i><span>${escape(t.title)}</span>`);
          btn.type = 'button';
          btn.title = t.title;
          btn.onclick = () => {
            btn.closest('.nav').classList.add('shut');
            go(t.id);
          };
          return btn;
        })
      : [el('p', '', '还没有会话')]),
  );
}
document.querySelector('.nav').addEventListener('pointerleave', (e) => e.currentTarget.classList.remove('shut'));

// Structured Ticket Worker Transcript rendering (faithful to super_pi)
function prettyJson(raw) {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}
function briefOf(args) {
  try {
    const v = JSON.parse(args);
    return String(v.command ?? v.path ?? v.query ?? v.url ?? v.tool ?? v.summary ?? Object.values(v)[0] ?? '')
      .replace(/\s+/g, ' ')
      .slice(0, 110);
  } catch {
    return '';
  }
}
function drawnNode(key, sig, make) {
  const had = transcript.drawn.get(key);
  if (had?.sig === sig) return had.node;
  const node = make();
  if (had?.node?.open) node.open = true;
  transcript.drawn.set(key, { sig, node });
  return node;
}
function fold(className, html) {
  const node = el('details', className);
  node.append(el('summary', '', `<span>${html}</span>`));
  return node;
}

function blocksOf(rows, live) {
  const copy = rows.map((r) => ({ ...r }));
  const callsById = new Map();
  const callsByTool = new Map();
  for (const r of copy) {
    if (r.kind === 'call') {
      if (r.callId) callsById.set(r.callId, r);
      callsByTool.set(r.tool, [...(callsByTool.get(r.tool) ?? []), r]);
    } else if (r.kind === 'result') {
      const call = (r.callId && callsById.get(r.callId)) || callsByTool.get(r.tool)?.shift();
      if (call) {
        call.result = r;
        r.paired = true;
      }
    }
  }

  const out = [];
  let run = [];
  let beforeAt;

  const closeWork = (toldAt, isLast = false) => {
    const tail = [];
    if (!toldAt) while (run.at(-1)?.kind === 'said') tail.unshift(run.pop());
    const steps = run.filter((r) => !r.paired);
    if (steps.length) {
      const from = beforeAt ?? steps[0].at;
      const to = toldAt ?? (tail[0] ?? steps.at(-1)).at;
      const going = isLast && live && !tail.length;
      out.push({
        kind: 'work',
        key: `work:${steps[0].id}`,
        steps,
        live: going,
        label: going ? '处理中' : from && to >= from ? `处理了 ${tookText(to - from)}` : '处理过程',
      });
    }
    if (tail.length && (steps.length || out.at(-1)?.kind !== 'reply')) {
      out.push(...tail.map((r) => ({ kind: 'said', row: r })));
    }
    run = [];
  };

  for (let i = 0; i < copy.length; i++) {
    const r = copy[i];
    if (r.kind === 'user') {
      closeWork();
      out.push({ kind: 'user', row: r });
    } else if (r.kind === 'reply') {
      closeWork(r.at);
      out.push({ kind: 'reply', row: r });
    } else {
      if (!run.length) beforeAt = copy[i - 1]?.at;
      run.push(r);
    }
  }
  closeWork(undefined, true);
  return out;
}

function stepNode(row) {
  return drawnNode(row.id, row.result ? 1 : 0, () => {
    if (row.kind === 'thinking') {
      const node = fold('step', '思考');
      node.append(el('div', 'step-body md', markdown(row.text)));
      return node;
    }
    if (row.kind === 'result') {
      const node = fold(`step${row.isError ? ' bad' : ''}`, `<b>${escape(TOOLS[row.tool] ?? row.tool)}</b> 的结果${row.isError ? '<em>出错</em>' : ''}`);
      node.append(el('pre', 'term', escape(row.text || '（无输出）')));
      return node;
    }
    const { result } = row;
    const node = fold(
      `step${result?.isError ? ' bad' : ''}`,
      `<b>${escape(TOOLS[row.tool] ?? row.tool)}</b> <code>${escape(briefOf(row.args))}</code>${result?.isError ? '<em>出错</em>' : ''}`,
    );
    let command;
    try {
      command = JSON.parse(row.args).command;
    } catch {}
    const output = result ? escape(result.text || '（无输出）') : '';
    if (typeof command === 'string') {
      node.append(el('pre', 'term', `<b>$ ${escape(command)}</b>${output ? `\n${output}` : ''}`));
    } else {
      node.append(el('pre', 'term', escape(prettyJson(row.args))), ...(result ? [el('pre', 'term', output)] : []));
    }
    return node;
  });
}

function workNode(block) {
  const doneCount = block.steps.filter((s) => s.result).length;
  return drawnNode(block.key, `${block.steps.length}:${doneCount}:${block.label}`, () => {
    const node = fold(`work${block.live ? ' live' : ''}`, escape(block.label));
    const body = el('div', 'work-body');
    let group = [];
    const flush = () => {
      const steps = group;
      group = [];
      if (steps.length === 1) body.append(stepNode(steps[0]));
      else if (steps.length > 1) {
        const names = [...new Set(steps.filter((s) => s.kind === 'call').map((s) => TOOLS[s.tool] ?? s.tool))];
        const title = `${names.length ? `${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}` : '思考'} · ${steps.length} 步`;
        const batch = drawnNode(`batch:${steps[0].id}`, `${steps.length}:${steps.filter((s) => s.result).length}`, () => {
          const g = fold('batch', escape(title));
          g.append(...steps.map(stepNode));
          return g;
        });
        body.append(batch);
      }
    };
    for (const s of block.steps) {
      if (s.kind !== 'said') {
        group.push(s);
        continue;
      }
      flush();
      body.append(el('div', 'said md', markdown(s.text)));
    }
    flush();
    node.append(body);
    return node;
  });
}

function renderTalk() {
  const stick = near(session);
  const ticket = view !== NEW ? state.tickets.get(view) : undefined;
  const doing = view !== NEW ? state.activity.get(view) : undefined;
  const live = !!ticket && (ticket.status === 'working' || ticket.status === 'queued' || !!doing?.working);

  if (view === NEW) {
    const emptyNew = el('div', 'empty', '<h1>新会话</h1><p>直接说要做什么。你的第一条消息会立即在执行节点启动一个独立 Worker，无需经过主助手分诊。</p>');
    $('transcript').replaceChildren(emptyNew);
    $('transcript-tail').replaceChildren(
      ...transcript.sending.map((m) => {
        const n = el('div', 'step person waiting');
        n.append(el('div', 'bubble', escape(m.text)), el('div', 'step-tag', '正在创建会话…'));
        return n;
      }),
    );
    return;
  }

  const blocks = blocksOf(transcript.rows, live);
  const nodes = blocks.map((b) => {
    if (b.kind === 'work') return workNode(b);
    if (b.kind === 'user') {
      return drawnNode(b.row.id, b.row.text, () => {
        const n = el('div', 'step person');
        n.append(el('div', 'bubble', escape(b.row.text)));
        return n;
      });
    }
    if (b.kind === 'reply') {
      return drawnNode(b.row.id, b.row.text + (b.row.question ?? ''), () => {
        const n = el('div', 'answer');
        if (b.row.text) n.append(el('div', 'md', markdown(b.row.text)));
        if (b.row.question) n.append(el('div', 'task-question', `需要你决定：${escape(b.row.question)}`));
        return n;
      });
    }
    return drawnNode(b.row.id, b.row.text, () => el('div', 'said md', markdown(b.row.text)));
  });

  if (!nodes.length && transcript.loaded && ticket) {
    // Fallback before harness writes first entry
    const u = el('div', 'step person');
    u.append(el('div', 'bubble', escape(ticket.prompt)));
    nodes.push(u);
    if (ticket.summary) nodes.push(el('div', 'answer md', markdown(ticket.summary)));
  }

  const shown = $('transcript').children;
  if (nodes.length !== shown.length || nodes.some((n, i) => n !== shown[i])) {
    $('transcript').replaceChildren(...nodes);
  }

  const tail = [];
  for (const m of transcript.sending) {
    const n = el('div', 'step person waiting');
    n.append(el('div', 'bubble', escape(m.text)), el('div', 'step-tag', '等待 Worker 处理'));
    tail.push(n);
  }
  if (ticket?.error) {
    tail.push(el('div', 'task-question bad', `错误：${escape(ticket.error)}`));
  }
  if (live) {
    tail.push(el('div', 'talk-doing', escape(doingText(doing))));
  }
  $('transcript-tail').replaceChildren(...tail);

  if (stick) session.scrollTop = session.scrollHeight;
  $('jump').hidden = near(session);
}

async function loadTranscript(ticketId) {
  if (!ticketId || ticketId === NEW) return;
  try {
    const data = await api(`/api/tickets/${ticketId}/transcript`);
    if (transcript.ticket !== ticketId) return;
    transcript.rows = data.entries ?? [];
    transcript.loaded = true;
    renderTalk();
  } catch (err) {
    if (transcript.ticket === ticketId) {
      $('transcript').replaceChildren(el('div', 'none', escape(err.message)));
    }
  }
}

// Routing: #/ | #/new | #/c/<ticketId> | #/p/<projectId>
const RE_SESSION = /^#\/c\/([a-zA-Z0-9_-]+)$/;
const RE_PROJECT = /^#\/p\/([a-zA-Z0-9_-]+)$/;
const draftKey = () => view ?? (scope ? `p:${scope}` : 'main');

function openView(nextTicket, nextProject) {
  if (nextTicket) nextProject = nextTicket === NEW ? undefined : state.tickets.get(nextTicket)?.projectId ?? scope;
  if (nextTicket === view && nextProject === scope && transcript.ticket === (nextTicket === NEW ? undefined : nextTicket)) {
    updateHeader();
    render();
    return;
  }

  drafts.set(draftKey(), input.value);
  if (!view) {
    if (near(scroller)) leftScroll.delete(currentScope());
    else leftScroll.set(currentScope(), scroller.scrollTop);
  }

  view = nextTicket;
  scope = nextProject || undefined;
  input.value = drafts.get(draftKey()) ?? '';
  input.dispatchEvent(new Event('input'));

  scroller.hidden = !!view;
  session.hidden = !view;

  Object.assign(transcript, {
    ticket: view && view !== NEW ? view : undefined,
    rows: [],
    drawn: new Map(),
    sending: [],
    loaded: view === NEW,
  });
  $('transcript').replaceChildren();
  $('transcript-tail').replaceChildren();

  render();

  if (view && view !== NEW) {
    void loadTranscript(view);
  } else if (!view && scope) {
    void loadProjectMessages(scope);
  } else if (!view) {
    scroller.scrollTop = leftScroll.get(currentScope()) ?? scroller.scrollHeight;
  }
  input.focus();
}

async function loadProjectMessages(projectId) {
  try {
    const data = await api(`/api/projects/${projectId}/messages`);
    state.messagesByScope.set(`project:${projectId}`, data.messages ?? []);
    if (!view && scope === projectId) {
      render();
      scroller.scrollTop = leftScroll.get(`project:${projectId}`) ?? scroller.scrollHeight;
    }
  } catch {}
}

function route() {
  const hash = location.hash;
  if (hash === '#/new') return openView(NEW, undefined);
  const mTicket = RE_SESSION.exec(hash);
  if (mTicket) return openView(mTicket[1], undefined);
  const mProj = RE_PROJECT.exec(hash);
  if (mProj) {
    if (state.loaded && !state.projects.has(mProj[1])) return go();
    return openView(undefined, mProj[1]);
  }
  openView(undefined, undefined);
}

function go(ticketId, projectId) {
  show();
  if (ticketId === NEW) location.hash = '/new';
  else if (ticketId) location.hash = `/c/${ticketId}`;
  else if (projectId) location.hash = `/p/${projectId}`;
  else if (location.hash) history.pushState(null, '', location.pathname + location.search);
  route();
}

addEventListener('hashchange', route);
addEventListener('popstate', route);

// Panels & Drawers
const PANELS = {
  projects: () => renderBoard(),
  machines: () => renderMachines(),
  memory: () => renderMemory(),
  files: () => void loadFiles(),
  account: () => renderAccount(),
  project: () => renderProjectDrawer(),
};
function show(name) {
  const box = view ? session : scroller;
  const end = near(box);
  panel = name;
  for (const key of Object.keys(PANELS)) {
    $(`panel-${key}`).hidden = key !== name;
    document.querySelector(`[data-panel="${key}"]`)?.classList.toggle('on', key === name);
  }
  if (end) box.scrollTop = box.scrollHeight;
  if (name && PANELS[name]) PANELS[name]();
}
for (const btn of document.querySelectorAll('[data-panel]')) {
  btn.onclick = () => show(panel === btn.dataset.panel ? undefined : btn.dataset.panel);
}
for (const btn of document.querySelectorAll('[data-close]')) {
  btn.onclick = () => show();
}

$('to-router').onclick = () => go();
$('new-session').onclick = (e) => {
  e.currentTarget.closest('.nav').classList.add('shut');
  go(NEW);
};
$('back').onclick = () => {
  if (view) {
    const t = view !== NEW ? state.tickets.get(view) : undefined;
    return go(undefined, t?.projectId ?? undefined);
  }
  go();
  show('projects');
};
$('project-pill').onclick = () => show(panel === 'project' ? undefined : 'project');

$('ticket-stop').onclick = async () => {
  if (!view || view === NEW) return;
  try {
    await api(`/api/tickets/${view}/stop`, 'POST');
  } catch (err) {
    problem(err.message);
  }
};
$('ticket-delete').onclick = () => {
  if (!view || view === NEW) return;
  const t = state.tickets.get(view);
  if (!t) return;
  askDialog({
    title: `删除会话「${t.title}」`,
    text: '将同步清除主对话中的相关消息、执行过程记录与任务记忆（不会删除 Mac mini 上的本地文件），删除后无法恢复。',
    label: '删除',
    danger: true,
    run: async () => {
      await api(`/api/tickets/${t.id}`, 'DELETE');
      go(undefined, t.projectId ?? undefined);
    },
  });
};

// Composer & More (+) Menu
function renderMoreMenu() {
  const m = state.machine;
  const nodeLabel = m ? `${m.name} (${m.online ? '在线' : '离线'})` : '未连接';
  const menu = $('more-menu');
  const row = (html, onClick, disabled = false) => {
    const b = el('button', 'menu-row', html);
    b.type = 'button';
    b.disabled = disabled;
    if (onClick) b.onclick = onClick;
    return b;
  };
  menu.replaceChildren(
    row(`${MARKS.device}<span>执行节点</span><em>${escape(nodeLabel)}</em>`, () => {
      openMore(false);
      show('machines');
    }),
    row(`${MARKS.upload}<span>上传文件到工作区</span>`, () => {
      openMore(false);
      $('file-pick').click();
    }),
    row(`${MARKS.folder}<span>浏览执行机文件</span>`, () => {
      openMore(false);
      show('files');
    }),
  );
}
function openMore(open) {
  $('more-menu').hidden = !open;
  $('more').setAttribute('aria-expanded', String(open));
  if (open) renderMoreMenu();
}
$('more').onclick = () => openMore($('more-menu').hidden);
document.addEventListener('pointerdown', (e) => {
  if (!$('more-menu').hidden && !e.target.closest('.more')) openMore(false);
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('more-menu').hidden) openMore(false);
});
$('file-pick').onchange = async (e) => {
  const file = e.target.files?.[0];
  e.target.value = '';
  if (!file || !state.machine) return;
  const targetDir = state.machine.workDir || '~/SuperPi-work';
  const dest = `${targetDir.replace(/\/$/, '')}/${file.name}`;
  problem(`正在上传 ${file.name} 到 ${state.machine.name}…`);
  try {
    const res = await fetch(`/api/files/upload?${new URLSearchParams({ path: dest })}`, { method: 'PUT', body: file });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
    problem();
    const prefix = input.value.trim() ? `${input.value.trim()}\n` : '';
    input.value = `${prefix}已上传文件到执行机：${dest}`;
    input.dispatchEvent(new Event('input'));
    input.focus();
  } catch (err) {
    problem(`上传失败：${err.message}`);
  }
};

// Send message (Router / Project / Direct New Session / Ticket Worker)
async function sendMessage(text) {
  problem();
  const hereView = view;
  const hereScope = scope;

  if (hereView === NEW) {
    const pending = { text };
    transcript.sending.push(pending);
    renderTalk();
    try {
      const { ticket } = await api('/api/sessions', 'POST', { text });
      state.tickets.set(ticket.id, ticket);
      transcript.sending = transcript.sending.filter((x) => x !== pending);
      go(ticket.id);
    } catch (err) {
      transcript.sending = transcript.sending.filter((x) => x !== pending);
      problem(`发送失败：${err.message}`);
      input.value = text;
      input.dispatchEvent(new Event('input'));
      renderTalk();
    }
    return;
  }

  if (hereView) {
    const pending = { text };
    transcript.sending.push(pending);
    renderTalk();
    try {
      await api(`/api/tickets/${hereView}/message`, 'POST', { text });
      setTimeout(() => {
        transcript.sending = transcript.sending.filter((x) => x !== pending);
        void loadTranscript(hereView);
      }, 600);
    } catch (err) {
      transcript.sending = transcript.sending.filter((x) => x !== pending);
      problem(`发送失败：${err.message}`);
      input.value = text;
      input.dispatchEvent(new Event('input'));
      renderTalk();
    }
    return;
  }

  // Main chat or Project chat -> Router
  const scopeKey = hereScope ? `project:${hereScope}` : 'main';
  const pending = { scope: scopeKey, text };
  state.pending.push(pending);
  render();
  scroller.scrollTop = scroller.scrollHeight;
  try {
    await api('/api/chat', 'POST', { text, ...(hereScope ? { projectId: hereScope } : {}) });
    if (!sse || sse.readyState !== EventSource.OPEN) {
      connectEvents();
      setTimeout(() => void syncAfterReconnect(), 2500);
    }
  } catch (err) {
    state.pending = state.pending.filter((x) => x !== pending);
    problem(`发送失败：${err.message}`);
    input.value = text;
    input.dispatchEvent(new Event('input'));
    render();
  }
}

input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.overflowY = input.scrollHeight > 180 ? 'auto' : 'hidden';
  input.style.height = `${Math.min(input.scrollHeight, 180)}px`;
  $('send').disabled = !input.value.trim();
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});
$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  input.dispatchEvent(new Event('input'));
  void sendMessage(text);
});

scroller.addEventListener('scroll', () => {
  $('jump').hidden = near(scroller);
});
session.addEventListener('scroll', () => {
  $('jump').hidden = near(session);
});
$('jump').onclick = () => {
  const box = view ? session : scroller;
  box.scrollTop = box.scrollHeight;
};

// Reusable Modal Dialog
function askDialog({ title, text, fields = [], label, danger = false, run }) {
  const over = el('div', 'peek');
  const box = el('form', 'peek-box machine-form');
  box.innerHTML =
    `<header><b>${escape(title)}</b><button type="button" aria-label="关闭">×</button></header>` +
    `<div class="ask-body">${text ? `<p>${escape(text)}</p>` : ''}` +
    fields
      .map((f) =>
        f.multiline
          ? `<textarea name="${f.name}" rows="4" placeholder="${escape(f.placeholder ?? '')}" ${f.required ? 'required' : ''}>${escape(f.value ?? '')}</textarea>`
          : `<input name="${f.name}" placeholder="${escape(f.placeholder ?? '')}" value="${escape(f.value ?? '')}" maxlength="60" autocomplete="off" ${f.required ? 'required' : ''}>`,
      )
      .join('') +
    `<div class="machine-error" hidden></div>` +
    `<div class="ask-foot"><button type="button">取消</button><button type="submit" class="${danger ? 'danger' : ''}">${escape(label)}</button></div></div>`;

  const close = () => {
    over.remove();
    document.removeEventListener('keydown', onKey, true);
  };
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      close();
    }
  };
  const [shut, cancel, submit] = box.querySelectorAll('button');
  const errorEl = box.querySelector('.machine-error');
  shut.onclick = cancel.onclick = close;
  over.onclick = (e) => {
    if (e.target === over) close();
  };
  box.onsubmit = async (e) => {
    e.preventDefault();
    submit.disabled = true;
    errorEl.hidden = true;
    try {
      const vals = Object.fromEntries(new FormData(box).entries());
      await run(vals);
      close();
    } catch (err) {
      errorEl.textContent = err.message;
      errorEl.hidden = false;
      submit.disabled = false;
    }
  };
  document.addEventListener('keydown', onKey, true);
  over.append(box);
  document.body.append(over);
  (box.querySelector('input, textarea') ?? cancel).focus();
}

// Projects Card Board
function renderBoard() {
  const q = board.query.trim().toLowerCase();
  const ticketCounts = new Map();
  for (const t of state.tickets.values()) {
    if (t.projectId) ticketCounts.set(t.projectId, (ticketCounts.get(t.projectId) ?? 0) + 1);
  }
  const rows = [...state.projects.values()]
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .filter((p) => !q || `${p.name}\n${p.description}`.toLowerCase().includes(q));

  const addCard = el(
    'button',
    'board-card add',
    `<span class="board-plus">${MARKS.plus}</span><b>创建项目</b><span>按工作目录与长期上下文独立推进任务</span>`,
  );
  addCard.type = 'button';
  addCard.onclick = () =>
    askDialog({
      title: '创建项目',
      fields: [
        { name: 'name', placeholder: '项目名称，例如：量化回测 / 个人博客', required: true },
        { name: 'description', placeholder: '项目目标、技术栈或约定（可选）', multiline: true },
      ],
      label: '创建',
      run: async ({ name, description }) => {
        const { project } = await api('/api/projects', 'POST', { name, description });
        state.projects.set(project.id, project);
        go(undefined, project.id);
      },
    });

  $('project-cards').replaceChildren(
    addCard,
    ...rows.map((p) => {
      const count = ticketCounts.get(p.id) ?? 0;
      const card = el(
        'button',
        'board-card',
        `<span class="board-name">${MARKS.folder}<b>${escape(p.name)}</b></span>` +
          `<span class="board-text">${escape(p.description || p.folder)}</span>` +
          `<span class="board-foot"><span>${MARKS.file}${count} 个会话</span><i></i><span>${MARKS.clock}${ago(p.updatedAt)}更新</span></span>`,
      );
      card.type = 'button';
      card.onclick = () => go(undefined, p.id);
      return card;
    }),
    ...(q && !rows.length ? [el('p', 'board-none', '没有找到匹配的项目')] : []),
  );
}
$('project-search').oninput = (e) => {
  board.query = e.target.value;
  renderBoard();
};

// Project Info Drawer
function renderProjectDrawer() {
  const project = scope ? state.projects.get(scope) : undefined;
  if (!project) return;
  $('project-name').textContent = project.name;
  const container = $('project');

  const about = el('div', 'task');
  const form = el(
    'form',
    'machine-form',
    `<div class="card-title">项目说明</div><textarea name="description" rows="7" placeholder="写下项目背景、目标和约定，助手与项目内每个会话都会自动读取。"></textarea><div class="task-foot"><span>自动注入项目上下文</span><button type="submit">保存</button></div><div class="machine-error" hidden></div>`,
  );
  form.elements.description.value = project.description || '';
  form.onsubmit = async (e) => {
    e.preventDefault();
    const errEl = form.querySelector('.machine-error');
    errEl.hidden = true;
    try {
      const { project: updated } = await api(`/api/projects/${project.id}`, 'PUT', {
        description: form.elements.description.value,
      });
      state.projects.set(updated.id, updated);
      render();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.hidden = false;
    }
  };
  about.append(form);

  const foot = el('div', 'task-foot', `<span title="${escape(project.folder)}">${escape(project.folder)}</span>`);
  const browseBtn = el('button', 'link', '查看文件');
  browseBtn.type = 'button';
  browseBtn.onclick = () => {
    filesState.path = project.folder;
    show('files');
  };
  const delBtn = el('button', 'link danger', '删除项目');
  delBtn.type = 'button';
  delBtn.onclick = () =>
    askDialog({
      title: `删除项目「${project.name}」`,
      text: '将移除此项目及其专属对话记录（不会删除执行机上的原始代码文件）。',
      label: '删除项目',
      danger: true,
      run: async () => {
        await api(`/api/projects/${project.id}`, 'DELETE');
        state.projects.delete(project.id);
        go();
        show('projects');
      },
    });
  foot.append(browseBtn, delBtn);

  container.replaceChildren(about, foot);
}

// Execution Node & Control Plane Page
function renderMachines() {
  const m = state.machine;
  const online = !!m?.online;
  const groups = $('device-groups');
  const row = (id, iconHtml, title, dotClass) => {
    const b = el('button', `side-row${machineTab === id ? ' on' : ''}`, `${iconHtml}<span>${escape(title)}</span><i class="dot ${dotClass}"></i>`);
    b.type = 'button';
    b.onclick = () => {
      machineTab = id;
      renderMachines();
    };
    return b;
  };
  groups.replaceChildren(
    el('div', 'side-title', '执行节点'),
    row('exec', MARKS.device, m?.name ?? 'superpi-mini', online ? 'ok' : 'bad'),
    el('div', 'side-title', '控制平面'),
    row('control', MARKS.cloud, '云端大脑 (Control Plane)', 'ok'),
  );

  const body = $('device-info');
  if (machineTab === 'exec') {
    const facts = [
      ['节点名称', m?.name ?? '-'],
      ['连接方式', m?.mode === 'ssh' ? 'Tailscale SSH (@earendil-works/pi-env)' : '本地节点 (local)'],
      ['主机地址', m?.host ?? '-'],
      ['系统架构', m?.platform ? `${m.platform} / ${m.arch}` : '未探测'],
      ['工作目录', m?.workDir ?? '-'],
      ['浏览器档案', m?.browserProfileDir ?? '-'],
      ['浏览器引擎', '@playwright/mcp (经 pi-mcp PipeTransport 按需拉起)'],
    ];
    const acts = el('div', 'acts');
    const testBtn = el('button', 'primary', '测试连接');
    testBtn.type = 'button';
    testBtn.onclick = async () => {
      testBtn.disabled = true;
      machineTestNote = { text: '正在通过 pi-env 探测执行节点…', bad: false };
      renderMachines();
      try {
        const res = await api('/api/machine/probe', 'POST');
        state.machine = res.machine;
        machineTestNote = res.machine.online
          ? { text: `连接正常：${res.machine.platform} ${res.machine.arch} · 工作目录 ${res.machine.workDir}`, bad: false }
          : { text: `连接失败：${res.machine.lastError ?? '节点离线'}`, bad: true };
      } catch (err) {
        machineTestNote = { text: `探测出错：${err.message}`, bad: true };
      }
      render();
    };
    const browseBtn = el('button', '', '浏览文件');
    browseBtn.type = 'button';
    browseBtn.onclick = () => {
      filesState.path = m?.workDir ?? '';
      show('files');
    };
    acts.append(testBtn, browseBtn);

    body.replaceChildren(
      el('h1', '', `${escape(m?.name ?? '执行节点')}<span class="chip ${online ? 'ok' : 'bad'}">${online ? '在线' : '离线'}</span>`),
      el('p', 'lead', '所有代码读写、终端 bash 命令及持久化浏览器操作均在此设备执行；云端 API 密钥零下发至本机。'),
      el('dl', 'facts', facts.map(([k, v]) => `<dt>${k}</dt><dd>${escape(v)}</dd>`).join('')),
      acts,
      ...(machineTestNote ? [el('div', `task-question${machineTestNote.bad ? ' bad' : ''}`, escape(machineTestNote.text))] : []),
    );
  } else {
    const models = state.models ?? {};
    const facts = [
      ['主助手模型 (Router)', models.router ? `${models.router.provider}:${models.router.modelId}` : '-'],
      ['执行专家模型 (Worker)', models.worker ? `${models.worker.provider}:${models.worker.modelId}` : '-'],
      ['记忆归并模型 (Memory)', models.memory ? `${models.memory.provider}:${models.memory.modelId}` : '-'],
      ['云端直连工具', 'DeepSeek web_search / web_fetch / ocr（API Key 仅驻留控制面内存）'],
      ['今日花费 / 限额', `$${(state.usage?.costUsd ?? 0).toFixed(4)} / $${state.budgetUsd.toFixed(2)} USD`],
      ['今日 Token', `输入 ${(state.usage?.inputTokens ?? 0).toLocaleString()} · 输出 ${(state.usage?.outputTokens ?? 0).toLocaleString()}`],
    ];
    body.replaceChildren(
      el('h1', '', `云端大脑<span class="chip ok">7×24 运行中</span>`),
      el('p', 'lead', '控制面运行对话路由、Pi Durable SQLite 任务状态机、长期记忆与安全预算熔断，不运行任何高危本地 bash。'),
      el('dl', 'facts', facts.map(([k, v]) => `<dt>${k}</dt><dd>${escape(v)}</dd>`).join('')),
    );
  }
}

// Memory Drawer
function renderMemory() {
  const mem = state.memory ?? { profile: null, notes: [], records: [] };
  const field = $('profile-text');
  const loaded = mem.profile?.text ?? '';
  if (field.value === (field.dataset.loaded ?? '')) field.value = loaded;
  field.dataset.loaded = loaded;
  $('profile-at').textContent = mem.profile?.updatedAt ? `更新于 ${day(mem.profile.updatedAt)} ${clock(mem.profile.updatedAt)}` : '';

  const unmerged = (mem.notes ?? []).filter((n) => !n.merged);
  $('memory-notes').replaceChildren(
    ...(unmerged.length
      ? [el('div', 'task', `<div class="card-title">待归并笔记</div><div class="task-body md">${markdown(unmerged.map((n) => `- ${n.text}`).join('\n'))}</div>`)]
      : []),
  );

  const records = mem.records ?? [];
  $('memory-tasks').replaceChildren(
    ...(records.length
      ? records.map((r) => {
          const [label, tone] = STATES[r.status] ?? [r.status, ''];
          const d = el('details', 'task');
          d.append(
            el('summary', '', `<div class="card-head"><span class="card-title">${escape(r.title)}</span><span class="chip ${tone}">${label}</span></div>${r.line ? `<div class="card-line">${escape(r.line)}</div>` : ''}`),
            el('div', 'task-body md', r.record ? markdown(r.record) : '<p>无详细记录</p>'),
            el('div', 'task-foot', `<span>${day(r.updatedAt)}</span>`),
          );
          return d;
        })
      : [el('div', 'none', '还没有任务记忆')]),
  );
}
$('profile-form').onsubmit = async (e) => {
  e.preventDefault();
  const errEl = $('profile-error');
  errEl.hidden = true;
  try {
    const res = await api('/api/memory/profile', 'PUT', { text: $('profile-text').value });
    state.memory.profile = res.profile;
    $('profile-text').dataset.loaded = $('profile-text').value;
    renderMemory();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  }
};

// Remote Mac mini Files Drawer
function filesNote(text, bad = false) {
  const n = $('files-note');
  n.textContent = text ?? '';
  n.hidden = !text;
  n.classList.toggle('machine-error', bad);
}
const parentPath = (p) => {
  const clean = p.replace(/\/+$/, '');
  const idx = clean.lastIndexOf('/');
  return idx <= 0 ? '/' : clean.slice(0, idx);
};
async function loadFiles(path = filesState.path) {
  filesNote('正在读取…');
  try {
    const q = path ? `?${new URLSearchParams({ path })}` : '';
    const data = await api(`/api/files${q}`);
    filesState.path = data.path;
    filesState.entries = data.entries ?? [];
    $('files-machine-badge').textContent = data.machine ?? state.machine?.name ?? 'exec';
    filesNote();
  } catch (err) {
    filesNote(err.message, true);
  }
  renderFiles();
}
function renderFiles() {
  $('files-path').textContent = filesState.path || '';
  $('files-parent').disabled = !filesState.path || filesState.path === '/';
  const list = $('files-list');
  if (!filesState.entries.length) {
    list.replaceChildren(el('div', 'none', '这个文件夹是空的'));
    return;
  }
  list.replaceChildren(
    ...filesState.entries.map((entry) => {
      const node = el('div', 'file');
      const isDir = entry.kind === 'directory';
      const link = isDir ? el('button', 'file-name folder', escape(entry.name)) : el('a', 'file-name', escape(entry.name));
      if (isDir) {
        link.type = 'button';
        link.onclick = () => void loadFiles(entry.path);
      } else {
        link.href = `/api/files/download?${new URLSearchParams({ path: entry.path })}`;
        link.download = entry.name;
      }
      node.append(link);
      node.append(el('span', 'file-meta', `${isDir ? '' : `${sizeText(entry.size)} · `}${day(entry.mtimeMs)} ${clock(entry.mtimeMs)}`));
      const acts = el('span', 'file-acts');
      const del = el('button', '', '删除');
      del.type = 'button';
      del.onclick = () =>
        askDialog({
          title: `删除 ${entry.name}`,
          text: `确定要永久删除 ${entry.path} 吗？`,
          label: '删除',
          danger: true,
          run: async () => {
            await api(`/api/files?${new URLSearchParams({ path: entry.path })}`, 'DELETE');
            await loadFiles();
          },
        });
      acts.append(del);
      node.append(acts);
      return node;
    }),
  );
}
$('files-parent').onclick = () => void loadFiles(parentPath(filesState.path));
$('files-refresh').onclick = () => void loadFiles();
$('files-input').onchange = async (e) => {
  const list = [...(e.target.files ?? [])];
  e.target.value = '';
  for (const f of list) {
    filesNote(`正在上传 ${f.name}…`);
    const dest = `${filesState.path.replace(/\/$/, '')}/${f.name}`;
    const res = await fetch(`/api/files/upload?${new URLSearchParams({ path: dest })}`, { method: 'PUT', body: f });
    if (!res.ok) {
      filesNote(`上传 ${f.name} 失败`, true);
      return;
    }
  }
  await loadFiles();
};

// Control Plane, Budget & Lock Drawer
function renderAccount() {
  const spent = state.usage?.costUsd ?? 0;
  const limit = state.budgetUsd || 5;
  const pct = Math.min(100, (spent / limit) * 100);
  const barTone = pct >= 90 ? 'bad' : pct >= 70 ? 'warn' : '';
  const models = state.models ?? {};

  const budgetCard = el(
    'div',
    'task',
    `<div class="card-head"><span class="card-title">今日 API 预算</span><span class="chip ${barTone || 'ok'}">$${spent.toFixed(4)} / $${limit.toFixed(2)}</span></div>` +
      `<div class="budget-bar"><div class="budget-fill ${barTone}" style="width:${pct.toFixed(1)}%"></div></div>` +
      `<div class="task-foot"><span>输入 ${(state.usage?.inputTokens ?? 0).toLocaleString()} · 输出 ${(state.usage?.outputTokens ?? 0).toLocaleString()} tokens</span></div>`,
  );

  const modelsCard = el(
    'div',
    'task',
    `<div class="card-title">模型路由</div><div class="task-body">` +
      `<div>Router：<code>${escape(models.router ? `${models.router.provider}:${models.router.modelId}` : '-')}</code></div>` +
      `<div>Worker：<code>${escape(models.worker ? `${models.worker.provider}:${models.worker.modelId}` : '-')}</code></div>` +
      `<div>Memory：<code>${escape(models.memory ? `${models.memory.provider}:${models.memory.modelId}` : '-')}</code></div>` +
      `</div>`,
  );

  const securityCard = el(
    'div',
    'task',
    `<div class="card-title">会话安全</div><div class="task-body">单用户私有部署，仅监听内网/回环，通过 Owner Token HttpOnly Cookie 鉴权。</div>`,
  );
  if (state.requiresAuth) {
    const foot = el('div', 'task-foot', '<span></span>');
    const logoutBtn = el('button', 'link danger', '锁定并退出');
    logoutBtn.type = 'button';
    logoutBtn.onclick = async () => {
      await fetch('/api/auth/logout', { method: 'POST' }).catch(() => {});
      sse?.close();
      show();
      showSignIn();
    };
    foot.append(logoutBtn);
    securityCard.append(foot);
  }

  $('account-body').replaceChildren(budgetCard, modelsCard, securityCard);
}

// SSE live synchronization with auto-resync on reconnect & tab resume
async function syncAfterReconnect() {
  try {
    await refreshState();
    if (!view && scope) await loadProjectMessages(scope);
    if (view && view !== NEW) await loadTranscript(view);
  } catch {}
}

let sseConnectedBefore = false;
function connectEvents() {
  sse?.close();
  sse = new EventSource('/api/events');
  sse.onopen = () => {
    problem();
    if (sseConnectedBefore) void syncAfterReconnect();
    sseConnectedBefore = true;
  };
  sse.onerror = () => {
    problem('连接中断，正在重连…');
  };
  sse.onmessage = (ev) => {
    let data;
    try {
      data = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (data.type === 'message') {
      const m = data.message;
      const arr = state.messagesByScope.get(m.scope) ?? [];
      if (!arr.some((x) => x.id === m.id)) {
        arr.push(m);
        state.messagesByScope.set(m.scope, arr);
      }
      if (m.role === 'user') {
        const idx = state.pending.findIndex((p) => p.scope === m.scope && p.text === m.text);
        if (idx >= 0) state.pending.splice(idx, 1);
      }
      if (view && m.scope === view) void loadTranscript(view);
      render();
    } else if (data.type === 'message_deleted') {
      const list = state.messagesByScope.get(data.scope);
      if (list) {
        const filtered = list.filter((m) => m.id !== data.id);
        if (filtered.length !== list.length) state.messagesByScope.set(data.scope, filtered);
      }
      render();
    } else if (data.type === 'ticket') {
      state.tickets.set(data.ticket.id, data.ticket);
      if (view === data.ticket.id) void loadTranscript(view);
      render();
    } else if (data.type === 'ticket_deleted') {
      state.tickets.delete(data.id);
      const removedIds = new Set(data.deletedMessageIds ?? []);
      for (const [scopeKey, list] of state.messagesByScope.entries()) {
        const filtered = list.filter((m) => m.ticketId !== data.id && !removedIds.has(m.id));
        if (filtered.length !== list.length) state.messagesByScope.set(scopeKey, filtered);
      }
      if (view === data.id) go();
      else render();
    } else if (data.type === 'project') {
      state.projects.set(data.project.id, data.project);
      render();
    } else if (data.type === 'project_deleted') {
      state.projects.delete(data.id);
      state.messagesByScope.delete(`project:${data.id}`);
      if (scope === data.id) go();
      else render();
    } else if (data.type === 'activity') {
      state.activity.set(data.activity.session, data.activity);
      if (view && data.activity.session === view) void loadTranscript(view);
      render();
    } else if (data.type === 'usage') {
      state.usage = data.usage;
      if (panel === 'account' || panel === 'machines') render();
    } else if (data.type === 'memory_updated') {
      void refreshState();
    }
  };
}

async function refreshState() {
  const s = await api('/api/state');
  state.messagesByScope.set('main', s.messages ?? []);
  state.tickets = new Map((s.tickets ?? []).map((t) => [t.id, t]));
  state.projects = new Map((s.projects ?? []).map((p) => [p.id, p]));
  state.memory = s.memory ?? { profile: null, notes: [], records: [] };
  state.machine = s.machine ?? null;
  state.usage = s.usage ?? state.usage;
  state.budgetUsd = s.budgetUsd ?? 5;
  state.models = s.models ?? {};
  state.loaded = true;
  render();
}

// Sign-in form handling
$('sign-form').onsubmit = async (e) => {
  e.preventDefault();
  const btn = $('sign-submit');
  const errEl = $('sign-error');
  btn.disabled = true;
  errEl.hidden = true;
  try {
    const res = await fetch('/api/auth', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: $('sign-token').value }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error ?? '验证失败');
    $('sign-token').value = '';
    $('sign-overlay').hidden = true;
    await boot();
  } catch (err) {
    errEl.textContent = err.message;
    errEl.hidden = false;
  } finally {
    btn.disabled = false;
  }
};

async function boot() {
  const auth = await (await fetch('/api/auth/status')).json();
  state.requiresAuth = !!auth.requiresAuth;
  if (!auth.authenticated) {
    showSignIn();
    return;
  }
  $('sign-overlay').hidden = true;
  await refreshState();
  connectEvents();
  route();
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && state.loaded) {
    if (!sse || sse.readyState === EventSource.CLOSED) connectEvents();
    void syncAfterReconnect();
  }
});

// Main/project chat 1-second left-click long-press action menu (display-only message delete)
(() => {
  const LONG_PRESS_MS = 500;
  const VISUAL_DELAY_MS = 120;
  const MOVE_CANCEL_PX = 8;

  let holdTimer = null;
  let visualTimer = null;
  let pressingEl = null;
  let selectedEl = null;
  let activeMenu = null;
  let startX = 0;
  let startY = 0;
  let menuOpenScrollTop = 0;
  let suppressNextClick = false;
  let suppressResetTimer = null;

  function clearHold() {
    if (holdTimer) {
      clearTimeout(holdTimer);
      holdTimer = null;
    }
    if (visualTimer) {
      clearTimeout(visualTimer);
      visualTimer = null;
    }
    if (pressingEl) {
      pressingEl.classList.remove('pressing');
      pressingEl = null;
    }
  }

  function closeMsgMenu() {
    if (activeMenu) {
      activeMenu.remove();
      activeMenu = null;
    }
    if (selectedEl) {
      selectedEl.classList.remove('msg-selected');
      selectedEl = null;
    }
  }

  function openMsgMenu(msg, targetEl, clientX, clientY) {
    closeMsgMenu();
    selectedEl = targetEl;
    selectedEl.classList.add('msg-selected');

    const menu = document.createElement('div');
    menu.className = 'msg-menu';
    menu.setAttribute('role', 'menu');

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.textContent = '复制消息内容';
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard?.writeText(msg.text ?? '');
      } catch {
        // Ignore clipboard denial on non-HTTPS origins
      }
      closeMsgMenu();
    };
    menu.append(copyBtn);

    if (msg.ticketId && state.tickets.has(msg.ticketId)) {
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.textContent = '进入对应会话 ›';
      openBtn.onclick = () => {
        closeMsgMenu();
        go(msg.ticketId);
      };
      menu.append(openBtn);
    }

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.textContent = '删除此消息';
    delBtn.onclick = async () => {
      delBtn.disabled = true;
      try {
        await api(`/api/messages/${encodeURIComponent(msg.id)}`, 'DELETE');
        const list = state.messagesByScope.get(msg.scope);
        if (list) {
          state.messagesByScope.set(
            msg.scope,
            list.filter((m) => m.id !== msg.id),
          );
        }
        closeMsgMenu();
        render();
      } catch (err) {
        delBtn.disabled = false;
        problem(err.message);
      }
    };
    menu.append(delBtn);

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.textContent = '取消';
    cancelBtn.onclick = () => closeMsgMenu();
    menu.append(cancelBtn);

    document.body.append(menu);
    activeMenu = menu;
    menuOpenScrollTop = scroller.scrollTop;

    const rect = menu.getBoundingClientRect();
    const pad = 12;
    const left = Math.min(Math.max(pad, clientX - rect.width / 2), window.innerWidth - rect.width - pad);
    const preferredTop = clientY - rect.height - 12;
    const top =
      preferredTop >= pad
        ? preferredTop
        : Math.min(clientY + 12, window.innerHeight - rect.height - pad);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(Math.max(pad, top))}px`;
  }

  timeline.addEventListener('pointerdown', (e) => {
    if (view) return; // Only in main or project chat, never inside single-ticket transcript view
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('a, .quote, .said-foot, input, textarea')) return;

    const row = e.target.closest('[data-msg-id]');
    if (!row) return;
    const msgId = row.dataset.msgId;
    const list = state.messagesByScope.get(currentScope()) ?? [];
    const msg = list.find((m) => m.id === msgId);
    if (!msg) return;

    const targetEl = row.querySelector('.bubble') ?? row;
    clearHold();
    startX = e.clientX;
    startY = e.clientY;
    pressingEl = targetEl;

    visualTimer = setTimeout(() => {
      if (pressingEl) pressingEl.classList.add('pressing');
    }, VISUAL_DELAY_MS);

    holdTimer = setTimeout(() => {
      const heldEl = pressingEl;
      clearHold();
      suppressNextClick = true;
      window.getSelection?.()?.removeAllRanges();
      if (heldEl && document.contains(heldEl)) {
        openMsgMenu(msg, heldEl, startX, startY);
      }
    }, LONG_PRESS_MS);
  });

  timeline.addEventListener('pointermove', (e) => {
    if (!holdTimer) return;
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > MOVE_CANCEL_PX) {
      clearHold();
    }
  });

  function onPointerRelease() {
    clearHold();
    if (suppressNextClick) {
      clearTimeout(suppressResetTimer);
      suppressResetTimer = setTimeout(() => {
        suppressNextClick = false;
      }, 400);
    }
  }

  timeline.addEventListener('pointerup', onPointerRelease);
  timeline.addEventListener('pointercancel', onPointerRelease);
  timeline.addEventListener('contextmenu', clearHold);

  // Prevent releasing left-click after 1s hold on an ack card from navigating into the ticket
  timeline.addEventListener(
    'click',
    (e) => {
      if (suppressNextClick) {
        suppressNextClick = false;
        clearTimeout(suppressResetTimer);
        e.preventDefault();
        e.stopPropagation();
      }
    },
    true,
  );

  scroller.addEventListener('scroll', () => {
    clearHold();
    if (activeMenu && Math.abs(scroller.scrollTop - menuOpenScrollTop) > 30) {
      closeMsgMenu();
    }
  });

  document.addEventListener('pointerdown', (e) => {
    if (activeMenu && !activeMenu.contains(e.target)) {
      closeMsgMenu();
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      clearHold();
      closeMsgMenu();
    }
  });
})();

void boot();
