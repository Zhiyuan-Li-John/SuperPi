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
  subagent: '调度子代理',
};
const doingText = (doing) => {
  const prefix = doing?.agent ? `[子代理 ${doing.agent}] ` : '';
  if (doing?.waiting) return `${prefix}等待回应…`;
  return doing?.tool ? `${prefix}${TOOLS[doing.tool] ?? doing.tool}${doing.detail ? `：${doing.detail}` : ''}` : `${prefix}正在处理…`;
};
const formatMind = (m) => (m ? `${m.provider}/${m.modelId}${m.thinking ? `:${m.thinking}` : ''}` : '-');

// Application state
const state = {
  messagesByScope: new Map([['main', []]]),
  tickets: new Map(),
  projects: new Map(),
  memory: { profile: null, notes: [], records: [] },
  machine: null,
  machines: { primary: 'superpi-mini', systems: [], wsUrl: '', autoAll: false, items: [] },
  permits: { auto: false, devices: {}, asks: [] },
  attached: [],
  usage: { day: '', costUsd: 0, inputTokens: 0, outputTokens: 0 },
  budgetUsd: 5,
  models: {},
  activity: new Map(),
  pending: [],
  requiresAuth: true,
  loaded: false,
};

const deviceOffers = new Map();
const formatBytes = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);
const isImageFile = (name) => /\.(png|jpe?g|gif|webp)$/i.test(name || '');

function renderFilesBlock(files) {
  if (!files?.length) return null;
  const wrap = el('div', 'msg-files');
  for (const f of files) {
    const href = `/api/uploads/${encodeURIComponent(f.id)}`;
    if (isImageFile(f.name)) {
      const a = el('a', 'file-thumb-wrap');
      a.href = `${href}?inline=1`;
      a.target = '_blank';
      a.rel = 'noopener';
      a.innerHTML = `<img class="file-thumb" src="${href}?inline=1" alt="${escape(f.name)}" loading="lazy"><span class="fsize">${escape(f.name)} · ${formatBytes(f.size)}</span>`;
      wrap.append(a);
    } else {
      const a = el('a', 'file-pill');
      a.href = href;
      a.download = f.name;
      a.innerHTML = `<span class="fname">${escape(f.name)}</span><span class="fsize">${formatBytes(f.size)}</span>`;
      wrap.append(a);
    }
  }
  return wrap;
}

function renderAttached() {
  const box = $('attached');
  if (!box) return;
  box.hidden = !state.attached.length;
  box.replaceChildren(
    ...state.attached.map((f) => {
      const chip = el('span', 'attach-chip', `<span title="${escape(f.name)}">${escape(f.name)} (${formatBytes(f.size)})</span>`);
      const rm = el('button', '', '×');
      rm.type = 'button';
      rm.title = '移除附件';
      rm.onclick = async () => {
        state.attached = state.attached.filter((x) => x.id !== f.id);
        renderAttached();
        updateSendButton();
        await fetch(`/api/uploads/${encodeURIComponent(f.id)}`, { method: 'DELETE' }).catch(() => {});
      };
      chip.append(rm);
      return chip;
    }),
  );
  updateSendButton();
}

function updateSendButton() {
  $('send').disabled = !input.value.trim() && !state.attached.length;
}

async function uploadAttachmentFiles(fileList) {
  const incoming = [...fileList];
  if (!incoming.length) return;
  for (const file of incoming) {
    if (state.attached.length >= 5) {
      problem('每条消息最多附带 5 个文件');
      break;
    }
    problem(`正在上传附件 ${file.name}…`);
    try {
      const res = await fetch(`/api/uploads?${new URLSearchParams({ name: file.name })}`, { method: 'POST', body: file });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error ?? res.statusText);
      state.attached.push(data.upload);
      renderAttached();
      problem();
    } catch (err) {
      problem(`附件上传失败：${err.message}`);
    }
  }
}

function renderPermits() {
  const bar = $('permits-bar');
  if (!bar) return;
  const allAsks = state.permits?.asks ?? [];
  const asks = view && view !== NEW ? allAsks.filter((a) => a.ticketId === view) : allAsks;
  bar.hidden = !asks.length;
  if (!asks.length) {
    bar.replaceChildren();
    return;
  }
  bar.replaceChildren(
    ...asks.map((ask) => {
      const ticket = state.tickets.get(ask.ticketId);
      const card = el('div', 'permit-card');
      const reason = ask.system
        ? `系统改动：${ask.system}`
        : `写入工作目录之外：${(ask.paths ?? []).join('、')}`;
      card.innerHTML =
        `<div class="permit-head"><span>需要授权 · 设备 ${escape(ask.machine)} (${escape(ask.tool)})</span><span class="chip warn">${escape(ticket?.title ?? ask.ticketId)}</span></div>` +
        `<div class="permit-meta">${escape(reason)}</div>` +
        `<div class="permit-detail">${escape(ask.detail)}</div>`;
      const acts = el('div', 'permit-acts');
      const sendChoice = async (choice, btn) => {
        btn.disabled = true;
        try {
          const res = await api(`/api/tickets/${encodeURIComponent(ask.ticketId)}/permits/${encodeURIComponent(ask.id)}`, 'POST', { choice });
          state.permits = res.permits ?? state.permits;
          renderPermits();
        } catch (err) {
          problem(`审批失败：${err.message}`);
          btn.disabled = false;
        }
      };
      const onceBtn = el('button', 'primary', '允许本次');
      onceBtn.type = 'button';
      onceBtn.onclick = () => void sendChoice('once', onceBtn);
      acts.append(onceBtn);
      if (ask.folders?.length) {
        const alwaysBtn = el('button', '', `以后总是允许 ${ask.folders.length === 1 ? ask.folders[0] : `${ask.folders.length} 个目录`}`);
        alwaysBtn.type = 'button';
        alwaysBtn.onclick = () => void sendChoice('always', alwaysBtn);
        acts.append(alwaysBtn);
      }
      const denyBtn = el('button', 'danger', '拒绝');
      denyBtn.type = 'button';
      denyBtn.onclick = () => void sendChoice('deny', denyBtn);
      acts.append(denyBtn);
      card.append(acts);
      return card;
    }),
  );
}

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
  const pendingAsks = state.permits?.asks?.length ?? 0;
  $('machines-count').hidden = (!state.machine || state.machine.online) && pendingAsks === 0;
  $('machines-count').textContent = pendingAsks > 0 ? String(pendingAsks) : '!';

  renderPermits();
  renderSessions();
  if (panel === 'projects') renderBoard();
  if (panel === 'machines') renderMachines();
  if (panel === 'account') renderAccount();
  if (panel === 'project') renderProjectDrawer();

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
      const uBubble = el('div', 'bubble', escape(msg.text));
      const uFiles = renderFilesBlock(msg.files);
      if (uFiles) uBubble.append(uFiles);
      said.append(
        el('div', 'meta', `<span><b>${escape(PERSON)}</b>${moment(msg.createdAt)}</span>`),
        uBubble,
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
      const dFiles = renderFilesBlock(msg.files);
      if (dFiles) bubble.append(dFiles);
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
    row(`${MARKS.upload}<span>添加消息附件（图片/文档）</span>`, () => {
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
  const picked = e.target.files;
  e.target.value = '';
  if (!picked?.length) return;
  await uploadAttachmentFiles(picked);
};
input.addEventListener('paste', (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  if (!files.length) return;
  e.preventDefault();
  void uploadAttachmentFiles(files);
});

// Send message (Router / Project / Direct New Session / Ticket Worker)
async function sendMessage(text) {
  problem();
  const hereView = view;
  const hereScope = scope;
  const filesToSend = [...state.attached];
  const fileIds = filesToSend.map((f) => f.id);
  const displayText = text || `发送了 ${filesToSend.length} 个文件：${filesToSend.map((f) => f.name).join('、')}`;
  state.attached = [];
  renderAttached();

  if (hereView === NEW) {
    const pending = { text: displayText };
    transcript.sending.push(pending);
    renderTalk();
    try {
      const { ticket } = await api('/api/sessions', 'POST', { text, ...(fileIds.length ? { fileIds } : {}) });
      state.tickets.set(ticket.id, ticket);
      transcript.sending = transcript.sending.filter((x) => x !== pending);
      go(ticket.id);
    } catch (err) {
      transcript.sending = transcript.sending.filter((x) => x !== pending);
      state.attached = filesToSend;
      renderAttached();
      problem(`发送失败：${err.message}`);
      input.value = text;
      input.dispatchEvent(new Event('input'));
      renderTalk();
    }
    return;
  }

  if (hereView) {
    const pending = { text: displayText };
    transcript.sending.push(pending);
    renderTalk();
    try {
      await api(`/api/tickets/${hereView}/message`, 'POST', { text, ...(fileIds.length ? { fileIds } : {}) });
      setTimeout(() => {
        transcript.sending = transcript.sending.filter((x) => x !== pending);
        void loadTranscript(hereView);
      }, 600);
    } catch (err) {
      transcript.sending = transcript.sending.filter((x) => x !== pending);
      state.attached = filesToSend;
      renderAttached();
      problem(`发送失败：${err.message}`);
      input.value = text;
      input.dispatchEvent(new Event('input'));
      renderTalk();
    }
    return;
  }

  // Main chat or Project chat -> Router
  const scopeKey = hereScope ? `project:${hereScope}` : 'main';
  const pending = { scope: scopeKey, text: displayText };
  state.pending.push(pending);
  render();
  scroller.scrollTop = scroller.scrollHeight;
  try {
    await api('/api/chat', 'POST', {
      text,
      ...(hereScope ? { projectId: hereScope } : {}),
      ...(fileIds.length ? { fileIds } : {}),
    });
    if (!sse || sse.readyState !== EventSource.OPEN) {
      connectEvents();
      setTimeout(() => void syncAfterReconnect(), 2500);
    }
  } catch (err) {
    state.pending = state.pending.filter((x) => x !== pending);
    state.attached = filesToSend;
    renderAttached();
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
  updateSendButton();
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
  if (!text && !state.attached.length) return;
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
  foot.append(delBtn);

  container.replaceChildren(about, foot);
}

// Interactive remote folder browser modal for any online machine (primary or external device)
function openFolderBrowser(machineName, initialPath, title, onChoose) {
  const over = el('div', 'peek');
  const box = el('div', 'peek-box machine-form');
  const close = () => over.remove();
  let curPath = initialPath || '~';

  const load = async (p) => {
    box.innerHTML = `<header><b>${escape(title)}</b><button type="button" aria-label="关闭">×</button></header><div class="ask-body"><p>正在读取 ${escape(machineName)} 的目录…</p></div>`;
    box.querySelector('header button').onclick = close;
    try {
      const data = await api(`/api/machines/${encodeURIComponent(machineName)}/browse?${new URLSearchParams({ path: p || '~' })}`);
      curPath = data.path;
      const body = el('div', 'ask-body');
      body.append(el('div', 'permit-detail', escape(data.path)));
      const list = el('div', 'browse-list');
      if (data.parent) {
        const up = el('button', 'browse-row', '⬆ 返回上一级');
        up.type = 'button';
        up.onclick = () => void load(data.parent);
        list.append(up);
      }
      for (const name of data.folders ?? []) {
        const b = el('button', 'browse-row', `📁 ${escape(name)}`);
        b.type = 'button';
        const sep = data.path.includes('\\') ? '\\' : '/';
        const next = data.path.endsWith(sep) ? `${data.path}${name}` : `${data.path}${sep}${name}`;
        b.onclick = () => void load(next);
        list.append(b);
      }
      if (!data.folders?.length) list.append(el('p', 'fnote', '（此目录下没有子文件夹）'));
      body.append(list);

      const foot = el('div', 'permit-acts');
      const chooseBtn = el('button', 'primary', '选定此目录');
      chooseBtn.type = 'button';
      chooseBtn.onclick = async () => {
        chooseBtn.disabled = true;
        try {
          await onChoose(curPath);
          close();
        } catch (err) {
          problem(err.message);
          chooseBtn.disabled = false;
        }
      };
      const mkBtn = el('button', '', '新建文件夹');
      mkBtn.type = 'button';
      mkBtn.onclick = async () => {
        const nm = window.prompt('输入新文件夹名称：');
        if (!nm?.trim()) return;
        try {
          const created = await api(`/api/machines/${encodeURIComponent(machineName)}/mkdir`, 'POST', { within: curPath, name: nm.trim() });
          await load(created.path);
        } catch (err) {
          problem(err.message);
        }
      };
      foot.append(chooseBtn, mkBtn);
      body.append(foot);
      box.replaceChildren(box.querySelector('header'), body);
    } catch (err) {
      box.querySelector('.ask-body').innerHTML = `<div class="machine-error">${escape(err.message)}</div>`;
    }
  };

  over.onclick = (e) => { if (e.target === over) close(); };
  over.append(box);
  document.body.append(over);
  void load(curPath);
}

// Multi-Machine, External Device Setup, Structured Profile & Write Permits Page
function renderMachines() {
  const mp = state.machines ?? { primary: state.machine?.name ?? 'superpi-mini', items: [], autoAll: false };
  const items = mp.items?.length
    ? mp.items
    : [{ name: state.machine?.name ?? 'superpi-mini', primary: true, bound: true, online: !!state.machine?.online, host: state.machine?.host, folder: state.machine?.workDir, settled: { folders: [], requirements: '' }, found: null, folders: [], unrestricted: true }];
  const primaryItem = items.find((x) => x.primary) ?? items[0];
  const extraItems = items.filter((x) => !x.primary);
  if (machineTab === 'exec' || (machineTab !== 'control' && !items.some((x) => x.name === machineTab))) {
    machineTab = primaryItem.name;
  }

  const groups = $('device-groups');
  const row = (id, iconHtml, title, dotClass) => {
    const b = el('button', `side-row${machineTab === id ? ' on' : ''}`, `${iconHtml}<span>${escape(title)}</span><i class="dot ${dotClass}"></i>`);
    b.type = 'button';
    b.onclick = () => {
      machineTab = id;
      machineTestNote = null;
      renderMachines();
    };
    return b;
  };

  const addBtn = el('button', 'side-row', `${MARKS.plus}<span>添加外接设备</span>`);
  addBtn.type = 'button';
  addBtn.onclick = () =>
    askDialog({
      title: '添加外接设备',
      text: '给要接入的电脑起一个英文/数字短名称（如 macbook、win-lab），生成 24 小时一次性安装命令。外接设备默认开启写入审批保护，主执行端 Mac mini 不受限制。',
      fields: [{ name: 'name', label: '设备名称', placeholder: '例如：macbook 或 win-lab', required: true }],
      label: '创建并生成安装命令',
      run: async ({ name }) => {
        const res = await api('/api/machines', 'POST', { name: name.trim() });
        state.machines = res.machines;
        deviceOffers.set(res.device.name, res.offer);
        machineTab = res.device.name;
        renderMachines();
      },
    });

  const autoAllLabel = el('label', 'switch-inline', `<input type="checkbox" ${mp.autoAll ? 'checked' : ''}><span>全部外接设备 Auto</span>`);
  autoAllLabel.style.padding = '8px 10px';
  autoAllLabel.querySelector('input').onchange = async (e) => {
    try {
      const res = await api('/api/permits/auto', 'PUT', { auto: e.target.checked });
      state.permits = res;
      state.machines.autoAll = res.auto;
      renderMachines();
      renderPermits();
    } catch (err) {
      problem(err.message);
      e.target.checked = !e.target.checked;
    }
  };

  groups.replaceChildren(
    el('div', 'side-title', '主执行端（免审批）'),
    row(primaryItem.name, MARKS.device, primaryItem.name, primaryItem.online ? 'ok' : 'bad'),
    el('div', 'side-title', '外接设备'),
    ...extraItems.map((d) => row(d.name, MARKS.device, d.name, d.online ? 'ok' : d.bound ? 'bad' : 'warn')),
    addBtn,
    autoAllLabel,
    el('div', 'side-title', '控制平面'),
    row('control', MARKS.cloud, '云端大脑 (Control Plane)', 'ok'),
  );

  const body = $('device-info');
  if (machineTab === 'control') {
    const models = state.models ?? {};
    const facts = [
      ['路由调度 (Router)', formatMind(models.router)],
      ['主执行专家 (Worker)', formatMind(models.worker)],
      ['并发子代理 (Subagent)', formatMind(models.subagent)],
      ['长期记忆 (Memory)', formatMind(models.memory)],
      ['外接设备 WS 入口', mp.wsUrl || '-'],
      ['今日花费 / 限额', `$${(state.usage?.costUsd ?? 0).toFixed(4)} / $${state.budgetUsd.toFixed(2)} USD`],
    ];
    body.replaceChildren(
      el('h1', '', `云端大脑<span class="chip ok">7×24 运行中</span>`),
      el('p', 'lead', '控制面负责对话路由、多设备调度、云端文件快照、外部设备写入审批及长期记忆；所有云端 API Key 零下发。'),
      el('dl', 'facts', facts.map(([k, v]) => `<dt>${k}</dt><dd>${escape(v)}</dd>`).join('')),
    );
    return;
  }

  const item = items.find((x) => x.name === machineTab) ?? primaryItem;
  const nodes = [];
  const badgeText = item.online ? '在线' : item.bound ? '离线' : '待安装';
  const badgeClass = item.online ? 'ok' : item.bound ? 'bad' : 'warn';
  nodes.push(
    el(
      'h1',
      '',
      `${escape(item.name)}<span class="chip ${badgeClass}">${badgeText}</span>` +
        (item.primary ? '<span class="chip ok">主执行端 · 全权免审</span>' : '<span class="chip">外接设备 · 受写入保护</span>'),
    ),
    el(
      'p',
      'lead',
      item.primary
        ? '主执行端等价于云端主力机：Agent 在此享有完整权限（不弹写入审批），并托管 Playwright 浏览器与默认任务。'
        : '外接设备通过 WebSocket + 内层 TLS 1.3 反向连回控制面。Agent 可自由读取任意文件、在工作目录与白名单目录（macOS/Linux 含 /tmp）写入；越界写或改系统会暂停等待你审批。',
    ),
  );

  // Install command box for external devices (if unbound or freshly generated)
  const offer = deviceOffers.get(item.name);
  if (!item.primary && (!item.bound || offer)) {
    const card = el('div', 'section-card');
    card.append(el('h3', '', '<span>安装与绑定（24 小时一次性有效）</span>'));
    if (offer) {
      const copyLine = (label, cmd) => {
        const wrap = el('div', '');
        wrap.append(el('div', 'fnote', label));
        const rowEl = el('div', 'install-cmd', `<code>${escape(cmd)}</code>`);
        const btn = el('button', '', '复制');
        btn.type = 'button';
        btn.onclick = async () => {
          await navigator.clipboard?.writeText(cmd).catch(() => {});
          btn.textContent = '已复制';
          setTimeout(() => (btn.textContent = '复制'), 1500);
        };
        rowEl.append(btn);
        wrap.append(rowEl);
        return wrap;
      };
      card.append(
        copyLine('macOS / Linux 终端一行命令：', offer.unixCommand),
        copyLine('Windows PowerShell 一行命令：', offer.windowsCommand),
      );
      const zipLink = el('a', 'file-pill', `<span class="fname">下载 Windows 备用安装包 (windows.zip)</span>`);
      zipLink.href = offer.windowsZipUrl;
      zipLink.style.marginTop = '8px';
      card.append(zipLink);
    } else {
      const genBtn = el('button', 'primary', '生成安装命令');
      genBtn.type = 'button';
      genBtn.onclick = async () => {
        const res = await api(`/api/machines/${encodeURIComponent(item.name)}/offer`, 'POST');
        deviceOffers.set(item.name, res.offer);
        renderMachines();
      };
      card.append(genBtn);
    }
    nodes.push(card);
  }

  // Basic facts + top actions
  const facts = [
    ['连接方式', item.primary ? `Tailscale SSH (${item.mode ?? 'ssh'})` : 'WebSocket 反向隧道 + mTLS 1.3'],
    ['主机 / 系统', [item.host, item.system].filter(Boolean).join(' · ') || '待连线探测'],
    ['工作目录', item.folder || '（连线后自动初始化）'],
    ...(!item.primary ? [['审批模式', item.auto || mp.autoAll ? 'Auto 全放行' : '越界写/改系统需弹窗审批']] : []),
  ];
  nodes.push(el('dl', 'facts', facts.map(([k, v]) => `<dt>${k}</dt><dd>${escape(v)}</dd>`).join('')));

  const acts = el('div', 'acts');
  const probeBtn = el('button', 'primary', '测试连接');
  probeBtn.type = 'button';
  probeBtn.onclick = async () => {
    probeBtn.disabled = true;
    machineTestNote = { text: `正在探测 ${item.name}…`, bad: false };
    renderMachines();
    try {
      const res = await api(`/api/machines/${encodeURIComponent(item.name)}/probe`, 'POST');
      state.machines = res.machines;
      machineTestNote = res.result.online
        ? { text: `连接正常：${res.result.platform ?? ''} ${res.result.arch ?? ''}`, bad: false }
        : { text: '当前离线', bad: true };
    } catch (err) {
      machineTestNote = { text: err.message, bad: true };
    }
    renderMachines();
  };
  acts.append(probeBtn);

  if (item.online) {
    const checkBtn = el('button', '', '一键环境体检');
    checkBtn.type = 'button';
    checkBtn.onclick = async () => {
      checkBtn.disabled = true;
      try {
        await api(`/api/machines/${encodeURIComponent(item.name)}/check`, 'POST');
        machineTestNote = { text: '已启动后台只读环境体检，完成后会自动刷新体检报告。', bad: false };
      } catch (err) {
        machineTestNote = { text: err.message, bad: true };
      }
      renderMachines();
    };
    const moveBtn = el('button', '', '更换工作目录');
    moveBtn.type = 'button';
    moveBtn.onclick = () =>
      openFolderBrowser(item.name, item.folder || '~', `选择 ${item.name} 的工作目录`, async (chosen) => {
        const res = await api(`/api/machines/${encodeURIComponent(item.name)}/folder`, 'PUT', { folder: chosen });
        state.machines = res.machines;
        renderMachines();
      });
    acts.append(checkBtn, moveBtn);
  }

  if (!item.primary) {
    const reofferBtn = el('button', '', '重新获取安装命令');
    reofferBtn.type = 'button';
    reofferBtn.onclick = async () => {
      const res = await api(`/api/machines/${encodeURIComponent(item.name)}/offer`, 'POST');
      deviceOffers.set(item.name, res.offer);
      renderMachines();
    };
    const devAuto = el('label', 'switch-inline', `<input type="checkbox" ${item.auto ? 'checked' : ''}><span>此设备 Auto</span>`);
    devAuto.querySelector('input').onchange = async (e) => {
      try {
        const res = await api(`/api/permits/${encodeURIComponent(item.name)}`, 'PUT', { auto: e.target.checked });
        state.permits = res.permits;
        state.machines = res.machines;
        renderMachines();
        renderPermits();
      } catch (err) {
        problem(err.message);
        e.target.checked = !e.target.checked;
      }
    };
    const delBtn = el('button', 'danger', '删除设备');
    delBtn.type = 'button';
    delBtn.onclick = () =>
      askDialog({
        title: `删除设备「${item.name}」`,
        text: '删除后该设备立即断开且旧密钥永久作废。',
        label: '删除',
        danger: true,
        run: async () => {
          const res = await api(`/api/machines/${encodeURIComponent(item.name)}`, 'DELETE');
          state.machines = res.machines;
          deviceOffers.delete(item.name);
          machineTab = primaryItem.name;
          renderMachines();
        },
      });
    acts.append(reofferBtn, devAuto, delBtn);
  }
  nodes.push(acts);
  if (machineTestNote) {
    nodes.push(el('div', `task-question${machineTestNote.bad ? ' bad' : ''}`, escape(machineTestNote.text)));
  }

  // Unified Noted Folders & Write-Allowlist Section
  const folderCard = el('div', 'section-card');
  const folderHead = el('h3', '', `<span>${item.primary ? '重点目录与说明' : '重点目录与可写权限'}</span>`);
  const addFolderBtn = el('button', '', '+ 添加目录');
  addFolderBtn.type = 'button';
  addFolderBtn.onclick = () => {
    const commitFolder = async (folderPath) => {
      const note = window.prompt(`为 ${folderPath} 添加一句说明（可留空）：`, '') ?? '';
      const curNoted = [...(item.settled?.folders ?? [])];
      if (!curNoted.some((f) => f.path === folderPath)) curNoted.push({ path: folderPath, note: note.trim() });
      const res = await api(`/api/machines/${encodeURIComponent(item.name)}/settle`, 'PUT', { folders: curNoted });
      state.machines = res.machines;
      renderMachines();
    };
    if (item.online) openFolderBrowser(item.name, item.folder || '~', `在 ${item.name} 上选择重点目录`, commitFolder);
    else {
      const p = window.prompt('输入该设备上的绝对路径：');
      if (p?.trim()) void commitFolder(p.trim());
    }
  };
  folderHead.append(addFolderBtn);
  folderCard.append(folderHead);

  const flist = el('div', 'folder-list');
  const rows = item.folders ?? [];
  if (!rows.length) {
    flist.append(el('div', 'fnote', '暂无额外目录。添加后，体检 Agent 会自动扫描目录内容并告诉 Worker。'));
  } else {
    for (const f of rows) {
      const rEl = el('div', 'folder-row');
      const left = el(
        'div',
        '',
        `<div class="fpath">${escape(f.path)}</div>` +
          (f.note ? `<div class="fnote">${escape(f.note)}</div>` : '') +
          (f.inside ? `<div class="fnote">已位于免审批目录 ${escape(f.inside)} 内</div>` : ''),
      );
      const ctrl = el('div', 'fctrl');
      if (!item.primary && !f.inside) {
        const sw = el('label', 'switch-inline', `<input type="checkbox" ${f.write ? 'checked' : ''}><span>可直接写</span>`);
        sw.querySelector('input').onchange = async (e) => {
          const curAllowed = (item.folders ?? []).filter((x) => x.write).map((x) => x.path);
          const next = e.target.checked ? [...new Set([...curAllowed, f.path])] : curAllowed.filter((p) => p !== f.path);
          try {
            const res = await api(`/api/permits/${encodeURIComponent(item.name)}`, 'PUT', { folders: next });
            state.permits = res.permits;
            state.machines = res.machines;
            renderMachines();
          } catch (err) {
            problem(err.message);
            e.target.checked = !e.target.checked;
          }
        };
        ctrl.append(sw);
      }
      const rmBtn = el('button', 'link danger', '移除');
      rmBtn.type = 'button';
      rmBtn.onclick = async () => {
        const nextNoted = (item.settled?.folders ?? []).filter((x) => x.path !== f.path);
        const res = await api(`/api/machines/${encodeURIComponent(item.name)}/settle`, 'PUT', { folders: nextNoted });
        state.machines = res.machines;
        if (!item.primary && f.write) {
          const curAllowed = (item.folders ?? []).filter((x) => x.write && x.path !== f.path).map((x) => x.path);
          const pRes = await api(`/api/permits/${encodeURIComponent(item.name)}`, 'PUT', { folders: curAllowed });
          state.permits = pRes.permits;
          state.machines = pRes.machines;
        }
        renderMachines();
      };
      ctrl.append(rmBtn);
      rEl.append(left, ctrl);
      flist.append(rEl);
    }
  }
  folderCard.append(flist);
  nodes.push(folderCard);

  // Requirements editor
  const reqCard = el('div', 'section-card');
  reqCard.append(el('h3', '', '<span>给在这台机器上干活的 Agent 的约束与要求</span>'));
  const ta = el('textarea', 'req-textarea');
  ta.placeholder = '例如：不要修改 ~/Documents 下的原始财务表；Python 环境优先用 conda env ml。';
  ta.value = item.settled?.requirements ?? '';
  const saveReqBtn = el('button', '', '保存要求');
  saveReqBtn.type = 'button';
  saveReqBtn.style.marginTop = '8px';
  saveReqBtn.onclick = async () => {
    saveReqBtn.disabled = true;
    try {
      const res = await api(`/api/machines/${encodeURIComponent(item.name)}/settle`, 'PUT', { requirements: ta.value });
      state.machines = res.machines;
      saveReqBtn.textContent = '已保存';
      setTimeout(() => { saveReqBtn.textContent = '保存要求'; saveReqBtn.disabled = false; }, 1200);
    } catch (err) {
      problem(err.message);
      saveReqBtn.disabled = false;
    }
  };
  reqCard.append(ta, saveReqBtn);
  nodes.push(reqCard);

  // Read-only environment look report
  const foundCard = el('div', 'section-card');
  foundCard.append(
    el('h3', '', `<span>环境体检档案</span><span class="fnote">${item.found?.at ? `更新于 ${item.found.at.slice(0, 16).replace('T', ' ')}` : '尚未体检'}</span>`),
    el('pre', 'found-pre', escape(item.found?.text ?? '点击上方「一键环境体检」，Agent 会以只读方式摸清本机硬件、软件版本与重点目录内容，并自动注入后续任务上下文。')),
  );
  nodes.push(foundCard);

  body.replaceChildren(...nodes);
}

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
      `<div>Router：<code>${escape(formatMind(models.router))}</code></div>` +
      `<div>Worker：<code>${escape(formatMind(models.worker))}</code></div>` +
      `<div>Subagent：<code>${escape(formatMind(models.subagent))}</code></div>` +
      `<div>Memory：<code>${escape(formatMind(models.memory))}</code></div>` +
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
    } else if (data.type === 'memory_updated' || data.type === 'machines_updated' || data.type === 'permits_updated') {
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
  state.machines = s.machines ?? state.machines;
  state.permits = s.permits ?? state.permits;
  state.usage = s.usage ?? state.usage;
  state.budgetUsd = s.budgetUsd ?? 5;
  state.models = s.models ?? {};
  state.loaded = true;
  render();
  renderPermits();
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
