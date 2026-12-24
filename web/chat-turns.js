// Keep the journal in delivery order for paging and reconnects. Only the displayed
// turns are grouped, and only while their user message is actually loaded.
export function chatTurns(history, tickets) {
  const turns = [], questions = new Map(), attached = new Map()
  for (const line of [...history].sort((a, b) => a.seq - b.seq)) {
    if (line.kind === 'user') {
      const turn = { question: line, lines: [], ticket: line.ticket }
      questions.set(line.id, turn)
      turns.push(turn)
      continue
    }
    const ticket = tickets.get(line.ticket)
    let target = line.replyTo
    // Older workers addressed every result to the original request. Their attach
    // receipts already carry the exact follow-up id, even across other tickets.
    if (line.purpose === 'acknowledgement' && line.text === '已交给原任务继续处理。') {
      attached.set(line.ticket, target)
    } else if (line.purpose === 'reply' && line.ticket) {
      if (target === ticket?.origin && attached.has(line.ticket)) target = attached.get(line.ticket)
      attached.delete(line.ticket)
    }
    const turn = questions.get(target)
    if (turn) {
      turn.ticket ??= line.ticket
      turn.lines.push(line)
    } else if (!automatic(line)) turns.push({ lines: [line], ticket: line.ticket })
  }
  // Tickets and journal entries arrive separately. The live state may already
  // identify a question before its receipt arrives.
  for (const ticket of tickets.values()) {
    for (const id of [ticket.origin, ticket.current]) {
      const turn = questions.get(id)
      if (turn) turn.ticket ??= ticket.id
    }
  }
  const shown = new Set(), latest = new Map()
  let previous
  for (const turn of turns) {
    const { question, lines } = turn
    const ticket = tickets.get(turn.ticket)
    if (ticket && question) {
      const first = ticket.origin ? question.id === ticket.origin : !shown.has(ticket.id)
      turn.link = !first && (!!question.ticket || previous !== ticket.id)
      // Only the current main-chat question owns progress, including the first turn.
      // A private follow-up has a different id and never reopens a past answer.
      turn.waiting = (ticket.current ?? ticket.origin) === question.id && !ticket.asks?.length
        && (ticket.working || ticket.state.startsWith('working') || ticket.state.startsWith('person/') || ticket.state === 'stopped')
        && !lines.some(line => line.purpose === 'reply' || line.kind === 'unhandled')
      shown.add(ticket.id)
    }
    if (question) previous = turn.ticket
    turn.lines = lines.filter(line => !automatic(line))
    for (const line of turn.lines) {
      if (!line.ticket || line.purpose !== 'reply') continue
      if (line.seq > (latest.get(line.ticket)?.line.seq ?? -1)) {
        latest.set(line.ticket, { line, turn })
      }
    }
  }
  // One marker per conversation, even when late deliveries reorder visible turns.
  for (const [id, { line, turn }] of latest) {
    const ticket = tickets.get(id)
    if (ticket?.question && ticket.question === line.text && (!turn.question || !ticket.current || ticket.current === turn.question.id)) {
      turn.clarification = line.id
    }
    if (ticket?.followUp?.answer && ticket.followUp.at > line.at) turn.update = line.id
  }
  return turns
}

// Keep custom acknowledgements and anything carrying files.
function automatic(line) {
  return line.purpose === 'acknowledgement' && !line.files?.length
    && (line.text === '已开始处理。' || line.text === '已交给原任务继续处理。')
}
