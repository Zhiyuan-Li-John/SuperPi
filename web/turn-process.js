// A ticket can span many questions. Only a human message starts a visible turn.
// The same projection is used in the timeline and the focused conversation.
export const transcriptRows = items => items.flatMap(item => item.rows.map((row, index) =>
  ({ ...row, key: `${item.id}:${index}`, at: item.at })))

export function elapsedLabel(start, end) {
  const time = value => typeof value === 'number' ? value : Date.parse(value)
  const ms = time(end) - time(start)
  if (!Number.isFinite(ms) || ms < 0) return '查看过程'
  if (ms < 1000) return '用时不到 1 秒'
  const seconds = Math.round(ms / 1000)
  const units = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
  return '用时 ' + units.flatMap((n, i) => n ? [`${n} ${['小时', '分钟', '秒'][i]}`] : []).join(' ')
}

export function resumes(row) {
  try {
    const card = JSON.parse(row.text)
    return !row.person && !row.from && ((!!card?.ticket_id && typeof card.assignment === 'number') || (card?.kind === 'follow_up' && !card.message_id))
  } catch { return false }
}

export function taskRounds(rows, live = false, current) {
  const rounds = []
  let round
  // A resumed worker can perform work before it receives the next user message.
  // A page beginning mid-turn must never be attributed to the next question.
  function begin(row, resumed = false) {
    round = { key: row.key, start: row.at, steps: [], answers: [], files: [], resumed }
    rounds.push(round)
  }
  for (const row of rows) {
    if (row.kind === 'request') {
      if (row.person) {
        if (!round?.resumed || round.answers.length) begin(row)
        round.resumed = false
        round.person = row.person
        round.key = row.key
        round.start = row.at
      } else if (resumes(row)) begin(row, true)
      continue
    }
    // The reader sees public narration and tool activity, never private model notes.
    if (row.kind === 'thinking') continue
    if (!round) begin(row)
    round.end = row.at
    if (row.kind === 'reply') {
      round.answers.push(row)
      if (row.files) round.files.push(...row.files)
    } else round.steps.push(row)
  }
  for (const part of rounds) {
    part.live = live && part === round && !part.answers.length && (!current || !part.person || current === part.person.id)
    const steps = part.steps
    // A direct answer with no tools still has timing and a turn of its own.
    if (!part.live) {
      const tail = []
      while (steps.at(-1)?.kind === 'said') tail.unshift(steps.pop())
      if (!part.answers.length) part.answers.push(...tail)
    }
    const pending = new Map()
    part.steps = []
    for (const step of steps) {
      if (step.kind === 'call') {
        const call = { ...step }
        const id = step.callId ? 'id:' + step.callId : 'tool:' + step.tool
        if (!pending.has(id)) pending.set(id, [])
        pending.get(id).push(call)
        part.steps.push(call)
      } else if (step.kind === 'result') {
        const call = pending.get(step.callId ? 'id:' + step.callId : 'tool:' + step.tool)?.shift()
        if (call) call.result = step
        else part.steps.push(step)
        if (step.file) part.files.push(step.file)
      } else if (step.kind === 'said') part.steps.push(step)
    }
  }
  return rounds.filter(r => r.person || r.steps.length || r.answers.length || r.files.length)
}

// A public update, a different activity or a new question ends the current batch.
function batchKind(step) {
  const result = step.kind === 'result' ? step : step.result
  if (result?.images?.length) return 'images'
  return ['edit', 'write', 'bash'].includes(step.tool) ? 'work' : step.tool
}
export function activityGroups(steps) {
  const groups = []
  for (const step of steps) {
    const last = groups.at(-1)
    if (step.kind === 'said') groups.push({ key: step.key, text: step.text })
    else {
      const kind = batchKind(step)
      if (last?.calls && last.kind === kind) last.calls.push(step)
      else groups.push({ key: step.key, kind, tool: step.tool, calls: [step] })
    }
  }
  return groups
}

// Older questions can be beyond the newest page. Stop at the requested id or the
// beginning, never fall back to another round (even if its text is identical).
export async function readTurn(id, readPage, current = () => true, live = false, cursor) {
  // A still-open live turn only needs entries newer than its last page.
  const project = rows => taskRounds(rows, live, id).find(round => round.person?.id === id)
  if (live && cursor?.id === id) {
    while (current()) {
      const page = await readPage(undefined, cursor.last)
      if (!current()) return
      if (page.last == null || page.last <= cursor.last) break
      cursor.rows.push(...transcriptRows(page.items))
      cursor.last = page.last
      if (!page.more) break
    }
    return current() ? project(cursor.rows) : undefined
  }
  const pages = []
  let before, last
  while (current()) {
    const page = await readPage(before)
    if (!current()) return
    if (before == null) last = page.last
    const rows = transcriptRows(page.items)
    if (rows.some(row => row.person?.id === id)) {
      const history = rows.concat(...pages)
      const round = project(history)
      if (cursor && round?.live && last != null) Object.assign(cursor, { id, last, rows: history })
      return round
    }
    // Once we cross another question, only this page's leading fragment
    // can still belong to the requested turn. Release unrelated outputs.
    const next = rows.findIndex(row => row.person)
    if (next >= 0) pages.length = 0
    pages.unshift(next < 0 ? rows : rows.slice(0, next))
    if (!page.more || page.first == null || (before != null && page.first >= before)) return
    before = page.first
  }
}

function batchLabel(calls, live, action, completed = '已') {
  const failed = calls.filter(c => c.error || c.result?.error).length
  const pending = calls.some(c => c.kind === 'call' && !c.result)
  if (pending) return (live ? '正在' : '未返回结果：') + action + (failed ? `（${failed} 次失败）` : '')
  if (failed) return (failed === calls.length ? '失败：' : '部分失败：') + action
  return completed + action
}

// Summaries describe actual calls. Arguments and results belong in the disclosure.
export function actionLabel({ tool, calls, kind }, live, name) {
  if (kind === 'images') {
    const count = calls.reduce((sum, call) => sum + (call.result ?? call).images.length, 0)
    return `已查看 ${count} 张图像`
  }
  if (kind === 'work') {
    const edits = calls.filter(call => call.tool !== 'bash')
    const commands = calls.filter(call => call.tool === 'bash')
    const labels = []
    if (edits.length) {
      // Only count distinct files when every path is known. Old or truncated
      // records can still be described honestly by the number of operations.
      const paths = new Set(edits.map(call => call.path))
      const count = paths.has(undefined) ? `${edits.length} 次文件操作` : `${paths.size} 个文件`
      const action = paths.has(undefined) ? '执行' : '编辑'
      labels.push(batchLabel(edits, live, action + ' ' + count))
    }
    if (commands.length) labels.push(batchLabel(commands, live, `运行 ${commands.length} 条命令`))
    return labels.join(' · ')
  }
  const count = calls.length
  let action = name
  if (tool === 'bash') action = `运行 ${count} 条命令`
  else if (count > 1) action = `${name} · ${count} 次`
  else {
    let args
    try { args = JSON.parse(calls[0].args) } catch { /* Truncated arguments stay in the details. */ }
    if (tool === 'web_search' && typeof args?.query === 'string') {
      const query = args.query.trim().replace(/\s+/g, ' ')
      if (query && query.length <= 40 && !/\b(?:site|filetype|after|before):/i.test(query)) action = '查询' + query
    } else if (['read', 'write', 'edit'].includes(tool) && typeof args?.path === 'string') {
      const file = args.path.split(/[\\/]/).at(-1)
      if (file) action = name + ' ' + file
    }
  }
  return batchLabel(calls, live, action, tool === 'bash' ? '已' : '已完成：')
}

// Only a source footer written by the assistant is reformatted. Inline links,
// downloads, search hits and ordinary prose are never promoted to citations.
export function answerSources(text) {
  const start = /^(?:\*\*)?(来源|参考来源|信息来源|参考资料|sources?)(?:\*\*)?\s*[:：](?:\*\*)?[ \t]*/gim
  const marker = [...text.matchAll(start)].at(-1) ?? /^(?=\[(?:[^\]\n]{0,32}来源|来源[：:][^\]\n]+|source)\]\(https?:\/\/[^\n]+\)\s*$)/im.exec(text)
  if (!marker) return
  const body = text.slice(0, marker.index).trimEnd()
  if ((body.match(/^```/gm)?.length ?? 0) % 2) return
  const links = new Map()
  const rest = text.slice(marker.index + marker[0].length).replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/gi, (_, title, href) => {
    try {
      const url = new URL(href)
      title = title.replace(/^来源[：:]\s*/, '')
      if (!title.trim() || url.username || url.password) return _
      if (!links.has(url.href)) links.set(url.href, title.trim())
      return ''
    } catch { return _ }
  })
  if (!links.size || /[^\s·•,，、|；;。*-]/.test(rest)) return
  return { body, label: /^source/i.test(marker[1] ?? '') ? 'Sources: ' : '来源：', links }
}
