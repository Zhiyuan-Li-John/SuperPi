/** What the Router is told of triggers and tickets: short, bounded projections; full texts stay behind readable resources. From the prototype's `app/cards.ts`, `app/links.ts` and `app/notices.ts`. */
import { latestReport, reasonText, ticketStage, type Candidate, type Repositories, type Ticket, type WorkerReport } from '../core/index.ts'
import { chosenMachine } from './locations.ts'
import { written } from './messages.ts'
import { attached } from './uploads.ts'

/** Collapses whitespace and truncates text for display previews. */
export const preview = (text: string): string => text.replace(/\s+/g, ' ').slice(0, 160)

/** The states a ticket card shows: an open ticket's stage (the prototype's docs/003), and an ended ticket's outcome. */
export type TicketState = 'person/delivery' | 'person/answer' | 'person/review' | 'person/blocked' | 'person/failed' | 'working' | 'working/queued' | 'idle'
  | 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped'
export function ticketState(ticket: Ticket): TicketState {
  if (ticket.ended) return ticket.ended.outcome
  const stage = ticketStage(ticket)
  if (stage.stage === 'person') return `person/${stage.action}`
  return stage.stage === 'idle' ? 'idle' : stage.stage === 'working' && stage.action ? 'working/queued' : 'working'
}
export function ticketCard(ticket: Ticket) {
  const ended = ticket.ended && { at: ticket.ended.at, by: ticket.ended.by, reason: ticket.ended.reason ?? ticket.ended.outcome }
  const { attention } = ticket
  return { ticket_id: ticket.id, title: ticket.title, state: ticketState(ticket), ...(ended ? { ended } : {}),
    ...(attention ? { attention: { question: attention.question, ...attention.triggerId ? { trigger_id: attention.triggerId } : {} } } : {}),
    preview: preview(latestReport(ticket)?.summary ?? ''), read: `ticket/${ticket.id}` }
}
/** Tickets for a candidate card: open ones first, newest first. */
const latest = (tickets: readonly Ticket[]) =>
  [...tickets].sort((a, b) => Number(!a.ended) === Number(!b.ended) ? b.createdAt.localeCompare(a.createdAt) : a.ended ? 1 : -1).map(ticketCard)

/** A message for the Router's Session: `id` makes its delivery happen once. */
export interface Relay { id: string; text: string }

/**
 * The card of an Eval's candidate: the person's message and what came with it, and nothing of how their work stands,
 * which the Router is told with every call of its model (`standing`). A card stays in the Router's conversation as
 * what the person said then.
 */
export function candidateCard(repo: Pick<Repositories, 'triggers'>, candidate: Candidate): Relay {
  const primary = candidate.triggers.at(-1)!
  const delivered = repo.triggers.disposition(primary.id)?.fanout ?? []
  const handedBack = candidate.triggers.flatMap(trigger => (repo.triggers.disposition(trigger.id)?.handbacks ?? [])
    .map(item => ({ trigger_id: trigger.id, ticket_id: item.ticketId, reason: item.reason })))
  const others = candidate.triggers.filter(trigger => trigger.id !== primary.id)
  const files = candidate.triggers.flatMap(trigger => attached(trigger).map(({ name, size }) => ({ name, size })))
  return { id: `candidate:${candidate.evalId}`, text: JSON.stringify({ kind: 'candidate', ...written(primary),
    ...others.length ? { batch: others.map(trigger => ({ trigger_id: trigger.id, at: trigger.at, preview: preview(trigger.text) })) } : {},
    ...handedBack.length ? { handed_back: handedBack } : {}, ...(candidate.tickets.length ? { related_tickets: latest(candidate.tickets) } : {}),
    ...(delivered.length ? { delivered_to: delivered } : {}),
    // The machine the person chose for this message's work is where its ticket works.
    ...(chosenMachine(primary) === undefined ? {} : { chosen_machine: chosenMachine(primary) }),
    // What the messages came with. The Router has no way to a file: the worker of the ticket a message goes to is given it.
    ...(files.length ? { files, files_note: 'Files the person sent with the message. You cannot read them: the worker of the ticket the message goes to gets them on the machine it works on. So the message goes to a ticket, whatever it says: accept it, or attach it to the ticket it belongs to. A later request about these files goes on with that ticket, or names it under references.' } : {}) }) }
}

/** How long an ended ticket stays among the tasks the Router is told of after it was last worked on, in days, and how many tasks it is told of at most. */
export const LISTED = { days: 14, lines: 12 }

/**
 * How the person's work stands, as the Router is told with every call of its model: the machines work can be done on,
 * and the tasks a message may go on with, a line each, the one last worked on first: every one of `tickets` that has
 * not ended, and the ended ones that were worked on within `LISTED.days`, the most recent of them where there are more
 * than `LISTED.lines` in all. An older one is not gone: memory finds it, and a message attached to it resumes it.
 */
export function standing(tickets: readonly Ticket[], machines: readonly string[], now = Date.now()): string {
  const since = new Date(now - LISTED.days * 86_400_000).toISOString()
  const recent = [...tickets].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).filter(ticket => !ticket.ended || ticket.updatedAt >= since)
  // What has not ended is always told; the ended ones fill what room is left.
  let room = Math.max(0, LISTED.lines - recent.filter(ticket => !ticket.ended).length)
  const listed = recent.filter(ticket => !ticket.ended || room-- > 0), rest = tickets.length - listed.length
  const line = (ticket: Ticket) => `- ${ticket.id} | ${ticketState(ticket)} | ${ticket.updatedAt.slice(0, 10)} | ${ticket.title.replace(/\s+/g, ' ')}`
  return [`<machines>\n${machines.join(', ') || '(none)'}\n</machines>`,
    `<tasks>\n${[...listed.map(line), ...(listed.length ? [] : ['(no tasks yet)']), ...(rest ? [`(${rest} older tasks are not listed: find one with memory_search)`] : [])].join('\n')}\n</tasks>`].join('\n')
}

/** Characters of what a ticket told the person that the Router's conversation keeps. */
const TOLD = 200
/**
 * What the Router's conversation keeps of what a ticket's worker told the person, in its place among their messages:
 * which ticket, what kind of word it was (`result`, `question`, `answer`, `blocked`, `failed`), how it begins, and
 * the names of the files it came with: the person may name the task by one of them.
 */
export function told(ticketId: string, kind: string, text: string, files: readonly string[] = []): string {
  const said = text.replace(/\s+/g, ' ').trim()
  return `[ticket ${ticketId} | ${kind}] told the person: ${said.length > TOLD ? `${said.slice(0, TOLD)}…` : said}${files.length ? ` | files: ${files.join(', ')}` : ''}`
}
/** That the person removed a ticket for good, as a line of the Router's conversation: what it holds of the ticket is of no use any more. */
export const removed = (ticketId: string): string => `[ticket ${ticketId}] removed by the person: the task, what it said and what it made are gone.`

/**
 * Whether what a ticket's worker reports is read by the person in the ticket's own conversation, as it is, and so is
 * not sent to them anywhere else: the message the report names, or without one the latest of the person's the ticket has,
 * was written to the ticket. The worker answers where the person last spoke to it.
 */
export function direct(repo: Pick<Repositories, 'triggers'>, ticket: Ticket, report: Pick<WorkerReport, 'askedBy' | 'answers'> = {}): boolean {
  const latest = ticket.inputs.findLast(input => input.kind === 'trigger' && !!input.human && !input.context)
  const about = report.answers ?? report.askedBy ?? (latest?.kind === 'trigger' ? latest.triggerId : ticket.origin.triggerId)
  return repo.triggers.get(about)?.ticket === ticket.id
}

export { reasonText }
