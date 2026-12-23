/**
 * The Router's tools, and what a worker's share with them: as the model is told of them and as the host carries them out.
 * From the prototype's `app/tools/` and `app/resources.ts`, without what belongs to GitHub, Feishu and the panel.
 */
import { Last, type ToolSpec } from './agents.ts'
import { MEMORY_SEARCH } from '../memory/tools.ts'
import { key, latestReport, reached, reasonText, threadKey, type Decision, type Engine, type Repositories, type Ticket } from '../core/index.ts'
import { ticketCard, preview } from './cards.ts'
import { chosenMachine } from './locations.ts'
import { inputMessage, triggerMessage } from './messages.ts'
import { attached } from './uploads.ts'
import type { Terminal } from './terminal.ts'

/** A tool call that is not carried out; the model reads why. */
export class Refused extends Error {}

type Args = Record<string, unknown>
function text(args: Args, name: string, max = 20_000): string {
  const value = args[name]
  if (typeof value !== 'string' || !value.trim()) throw new Refused(`${name} must be a non-empty string`)
  if (value.length > max) throw new Refused(`${name} must not exceed ${max} characters`)
  return value.trim()
}
const optional = (args: Args, name: string, max?: number): string | undefined => (args[name] == null || args[name] === '' ? undefined : text(args, name, max))
const string = (description?: string) => ({ type: 'string', ...(description ? { description } : {}) })
const object = (properties: Record<string, unknown>, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false })

// Reading.

const PAGE = 6000
/** One page of a text, by UTF-16 code units, so that the pages put together are the text. */
function page(resource: string, whole: string, offset: number, limit: number) {
  const end = Math.min(whole.length, offset + limit)
  return { resource, offset, total_chars: whole.length, next_offset: end < whole.length ? end : null, text: whole.slice(offset, end) }
}
/** The tool that reads a resource; `all` names the list of the tickets its reader is told of, which only the Router reads. */
const reading = (all: boolean): ToolSpec => ({
  name: 'orchestrator_read',
  description: `Read one page of a resource: ${all ? '`chat` (recent personal messages, follow next_offset backwards), `chat/<seq>` (one message), `tickets`, ' : ''}\`ticket/<id>\`, \`ticket/<id>/result\`, \`ticket/<id>/record\` (what memory keeps of a task), `
    + '`ticket/<id>/assignment`, `ticket/<id>/input/<key>` or `trigger/<id>`. Messages name the resource to read where they cut a text. Follow next_offset for the rest.',
  parameters: object({ resource: string(), offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 20000 } }, ['resource']),
})
/** What the tools have of memory: its own tools, and what it keeps of a ticket. A host without it has neither. */
export type Recall = { call: (tool: string, args: Args) => unknown; record: (ticketId: string) => string | undefined }
/**
 * Reads a resource. `own` is the ticket of the worker that reads: of another ticket it reads the card, the result and
 * the record, which is what the person's earlier work left; of its own also the assignment, the inputs and the
 * triggers that reached it. Without it, everything is read of the tickets that are `among` those its reader is told
 * of: to it there is no other.
 */
export function read(repo: Repositories, args: Args, own?: string, recall?: Pick<Recall, 'record'>, among: (ticket: Ticket) => boolean = () => true): unknown {
  const resource = text(args, 'resource', 500)
  const offset = typeof args.offset === 'number' ? args.offset : 0
  const limit = typeof args.limit === 'number' ? args.limit : PAGE
  const [kind, id, part, ...rest] = resource.split('/')
  if (kind === 'tickets' && !own) {
    const all = repo.tickets.list().filter(among)
    return { tickets: all.slice(offset, offset + 20).map(ticketCard), total: all.length, next_offset: offset + 20 < all.length ? offset + 20 : null }
  }
  if (kind === 'trigger' && id) {
    const trigger = repo.triggers.get(id)
    const mine = (ticket: Ticket | undefined) => !!ticket && !!trigger && reached(ticket, trigger, repo.threads.get)
    if (!trigger || (own && !mine(repo.tickets.get(own)))) throw new Refused(`There is no trigger ${id}`)
    return { trigger_id: trigger.id, from: trigger.actor.id, thread: threadKey(trigger.threads[0]!), at: trigger.at, human: trigger.human,
      ...page(resource, trigger.text, offset, limit) }
  }
  if (kind === 'ticket' && id) {
    const ticket = repo.tickets.get(id), mine = !own || own === id
    if (!ticket || !among(ticket)) throw new Refused(`There is no ticket ${id}`)
    if (!part) {
      return { ...ticketCard(ticket), trigger_id: ticket.origin.triggerId, scope: ticket.mandate.scope, requested_by: ticket.mandate.actor.id,
        assignments: ticket.assignments.slice(-3).map(item => ({ id: item.id, state: item.state, at: item.createdAt,
          ...(item.report ? { report: { state: item.report.state, at: item.report.at, preview: preview(item.report.summary) } } : {}) })),
        inputs: ticket.inputs.slice(-10).map(input => ({ kind: input.kind, at: input.at, ...('triggerId' in input ? { trigger_id: input.triggerId } : {}),
          ...(ticket.undelivered.includes(input.id) ? { undelivered: true } : {}) })),
        result: `ticket/${id}/result`, assignment: `ticket/${id}/assignment` }
    }
    if (part === 'result') return page(resource, latestReport(ticket)?.summary ?? '', offset, limit)
    if (part === 'record') {
      const record = recall?.record(id) ?? ''
      return { ...page(resource, record, offset, limit), ...(record ? {} : { note: `Memory holds no record of this task yet; its result is ticket/${id}/result` }) }
    }
    if (part === 'assignment' && mine) return page(resource, ticket.execution?.assignment ?? '', offset, limit)
    if (part === 'input' && rest[0] && mine) {
      const input = ticket.inputs.find(item => key(item.id) === rest[0])
      const trigger = input?.kind === 'trigger' ? repo.triggers.get(input.triggerId) : undefined
      const whole = input && inputMessage(input, trigger && triggerMessage(trigger, {}))
      if (whole !== undefined) return page(resource, whole, offset, limit)
    }
  }
  throw new Refused(`There is no resource ${resource}`)
}

// The Router's tools.

const ROUTES = ['accept', 'attach', 'stop', 'retry'] as const
const KINDS = ['answer', ...ROUTES, 'ignore'] as const
export const routerTools = (memory: boolean, direct = false): readonly ToolSpec[] => [
  reading(true),
  { name: 'orchestrator_route',
    description: !direct ? 'Route every candidate to a new or existing personal ticket by trigger_id. The host sends receipts and workers deliver replies.' : 'Decide the person\'s messages, one item each by the card\'s trigger_id, in one call: answer social, status, profile or routing questions, accept new work including questions for a worker, '
      + 'attach changes and follow-ups even to completed tickets, stop a ticket the person asks to stop, retry a ticket that failed or is blocked, or ignore a message that needs nothing at all. '
      + 'Items run in order and each is answered on its own.',
    parameters: object({ decisions: { type: 'array', minItems: 1, maxItems: 20, items: object({
      kind: { type: 'string', enum: direct ? [...KINDS] : [...ROUTES] },
      trigger_id: string('The candidate card\'s trigger_id.'),
      ...(direct ? { text: string('answer: the message that is sent to the person, in their language; Markdown is shown as such.') } : {}),
      ticket_id: string('attach, stop and retry: the ticket.'),
      title: string('accept: a short label of the request, at most 200 characters; no added requirements.'),
      name: string('accept: a short name for the ticket\'s working directory: lowercase English words joined by hyphens, such as fix-login-timeout.'),
      ...(direct ? { acknowledgement: string('accept, attach, stop and retry: one short sentence, in the person\'s language, that is sent to the person at once. accept: it names what will be done. '
        + 'attach: it names the task their message went on to. stop: it says the work is stopped. retry: it says it is being tried again.') } : {}),
      note: string('accept and attach: routing background or an explicit constraint of the person, at most 300 characters; never implementation instructions.'),
      ...(memory ? { memory_note: string('Only an explicit request to remember, correct or forget a preference or personal fact. Use the person’s words, up to 1000 characters.') } : {}),
      references: { type: 'array', maxItems: 8, items: { type: 'string' },
        description: 'accept only: earlier records used as inputs to a separate task. Use attach to revise an earlier result.' },
      reason: string(direct ? 'ignore and stop: why, at most 500 characters; an ignore needs it.' : 'Reason for stop.'),
    }, ['kind', 'trigger_id']) } }, ['decisions']) },
  { name: 'orchestrator_ticket_note',
    description: 'Tell a ticket\'s worker a fact from other work; it grants no authority.',
    parameters: object({ ticket_id: string(), text: string('At most 1000 characters.') }, ['ticket_id', 'text']) },
  ...(memory ? [MEMORY_SEARCH] : []),
]

export type RouterHost = {
  pending?: () => readonly string[]
  direct?: boolean
  history?: Pick<Terminal, 'before' | 'deviceChecks'>
  engine: Pick<Engine, 'decide' | 'attach' | 'reply' | 'note' | 'retryTicket' | 'candidate'>
  remember?: (triggerId: string, text: string) => void
  repo: Repositories
  /** Runs what one item of a route asks as a whole: of an item that is refused nothing stays. */
  atomic: <T>(run: () => T) => T
  recall?: Recall
}

const NAME = /^[a-z0-9]+(?:-[a-z0-9]+){0,7}$/
/** The earlier tickets an accept names to build on: each must be one of the person's tasks. */
function references(host: RouterHost, item: Args): string[] {
  const named = item.references ?? []
  if (!Array.isArray(named) || named.length > 8 || named.some((id) => typeof id !== 'string')) throw new Refused('references must be a list of at most 8 ticket ids')
  const ids = [...new Set(named as string[])]
  const unknown = ids.find((id) => host.history?.deviceChecks.has(id) || !host.repo.tickets.get(id))
  if (unknown !== undefined) throw new Refused(`references: there is no ticket ${unknown}`)
  return ids
}
const decided = (decision: Decision) => ({ decision: decision.kind, reason: reasonText(decision.reason), ...(decision.ticketId ? { ticket_id: decision.ticketId } : {}) })
/** The sentence the person is told at once of a message that starts, goes on with, stops or retries work: the Router's to write, as workers only do the work. */
const acknowledgement = (item: Args): string => text(item, 'acknowledgement', 300)
function route(host: RouterHost, item: Args): unknown {
  const kind = KINDS.find((value) => value === item.kind)
  if (!kind) throw new Refused(`kind must be one of ${KINDS.join(', ')}`)
  const triggerId = text(item, 'trigger_id')
  const trigger = host.repo.triggers.get(triggerId)
  if (!trigger) {
    // Help the Router correct a transcription error. Never substitute a different message.
    const pending = host.direct ? [] : host.pending?.() ?? []
    if (pending.length === 1) throw new Refused(`Unknown personal message: check trigger_id against the candidate card. The only pending trigger_id is ${pending[0]}.`)
    throw new Refused('Unknown personal message')
  }
  if (kind !== 'accept' && !host.engine.candidate(triggerId)) throw new Refused('Message is no longer pending')
  if (!host.direct) {
    if (kind === 'answer' || kind === 'ignore') throw new Refused('Only a worker can reply. Route this message to a ticket.')
    const receipt = { accept: '已开始处理。', attach: '已交给原任务继续处理。', stop: '已停止。', retry: '已重新开始。' }
    item = { ...item, acknowledgement: receipt[kind] }
  }
  if ((kind === 'attach' || kind === 'retry' || kind === 'stop') && host.history?.deviceChecks.has(text(item, 'ticket_id'))) {
    throw new Refused('That device inspection is not a personal ticket. Route the message independently.')
  }
  const note = optional(item, 'note', 300)
  switch (kind) {
    case 'accept': {
      const title = text(item, 'title', 200)
      const name = optional(item, 'name', 60) ?? 'task'
      if (!NAME.test(name)) throw new Refused('name must be lowercase English words joined by hyphens')
      const builds = references(host, item)
      const before = host.repo.triggers.disposition(triggerId)?.decisionId
      const decision = host.engine.decide(triggerId, { kind: 'accept', title, scope: title, reason: { code: 'explicitRouted' }, name,
        acknowledgement: acknowledgement(item), ...(note ? { note } : {}), ...(builds.length ? { references: builds } : {}) })
      // A Decision that created no ticket is the item's refusal; one that existed before keeps what it was accepted with.
      if (decision.kind !== 'accept' || !decision.ticketId) throw new Refused(`No ticket was created: ${reasonText(decision.reason)}`)
      if (decision.id === before) return { decision: 'accept', reason: `Already accepted as ${decision.ticketId}`, ticket_id: decision.ticketId }
      return decided(decision)
    }
    case 'attach': {
      // The machine the person chose for the message holds: a ticket that works elsewhere, or where its worker pleases, does not take it.
      const source = host.repo.triggers.get(triggerId), chosen = chosenMachine(source), target = host.repo.tickets.get(text(item, 'ticket_id'))?.execution
      if (chosen !== undefined && target && !(target.pinned && target.machine === chosen)) {
        throw new Refused(`The person chose the machine ${chosen} for this message, and that ticket's work is not bound to it: accept the message as a new request, with the ticket under references when it builds on it.`)
      }
      // The person hears at once which task their message went on to: what its worker makes of it follows from the worker.
      const ticket = host.engine.attach(text(item, 'ticket_id'), triggerId, note, acknowledgement(item))
      return { reason: 'Attached: the ticket\'s worker receives the message', ticket_id: ticket.id }
    }
    // Through `decide`, so only a person's message the gate admits with explicit strength stops a ticket.
    case 'stop': {
      const told = acknowledgement(item)
      const decision = host.engine.decide(triggerId, { kind: 'stop', ticketId: text(item, 'ticket_id'), reason: optional(item, 'reason', 500) ?? { code: 'humanStop' } })
      // The person who asked hears that it stopped, as the one whose request is accepted hears that it started.
      if (decision.kind === 'stop') host.engine.reply({ purpose: 'answer', triggerId, text: told })
      return decided(decision)
    }
    // The person who asked to try again hears that it is, as the one whose request is accepted hears that it started.
    case 'retry': {
      const told = acknowledgement(item), ticket = host.engine.retryTicket(text(item, 'ticket_id'))
      host.engine.decide(triggerId, { kind: 'ignore', reason: 'retried' })
      host.engine.reply({ purpose: 'answer', triggerId, text: told })
      return { reason: 'Started the work again', ticket_id: ticket.id }
    }
    case 'answer':
    case 'ignore': {
      // Only a worker is given what a message came with: files that reach no ticket reach nobody.
      if (attached(host.repo.triggers.get(triggerId)).length) {
        throw new Refused('The person sent files with this message, and only the worker of a ticket is given them: accept it as a request, or attach it to the ticket it belongs to.')
      }
      if (kind === 'ignore') return decided(host.engine.decide(triggerId, { kind: 'ignore', reason: text(item, 'reason', 500) }))
      const answer = text(item, 'text')
      host.engine.decide(triggerId, { kind: 'ignore', reason: 'answered' })
      host.engine.reply({ purpose: 'answer', triggerId, text: answer })
      return { reason: 'Answered: the text is sent to the person' }
    }
  }
}

/**
 * Carries out the Router's call of `tool`, and returns what its model reads as the result: as a `Last` for a route
 * none of whose items was refused, which leaves the Router nothing to do.
 * @throws Refused, or the Engine's UserError, when the call is not carried out.
 */
export function routerCall(host: RouterHost, tool: string, args: Args): unknown {
  switch (tool) {
    case 'orchestrator_read':
      if (host.history && typeof args.resource === 'string' && /^chat(\/\d+)?$/.test(args.resource)) {
        const offset = Number(args.offset ?? 0)
        if (!Number.isSafeInteger(offset) || offset < 0) throw new Refused('Invalid chat offset')
        if (args.resource === 'chat') {
          const rows = host.history.before(offset || undefined, 9)
          const recent = rows.slice(-8)
          return { messages: recent.flatMap(row => row.kind === 'user' || row.kind === 'agent'
            ? [{ seq: row.seq, at: row.at, kind: row.kind, ticket_id: row.kind === 'agent' ? row.ticket : undefined, preview: preview(row.text) }] : []),
            next_offset: rows.length > recent.length ? recent[0]!.seq : null }
        }
        const seq = Number(args.resource.slice(5))
        const row = Number.isSafeInteger(seq + 1) ? host.history.before(seq + 1, 1)[0] : undefined
        if (!row || row.seq !== seq || (row.kind !== 'user' && row.kind !== 'agent')) throw new Refused('No such chat message')
        const limit = Number(args.limit ?? PAGE)
        if (!Number.isSafeInteger(limit) || limit <= 0 || offset > row.text.length) throw new Refused('Invalid chat range')
        return { kind: row.kind, ticket_id: row.kind === 'agent' ? row.ticket : undefined, ...page(args.resource, row.text, offset, Math.min(PAGE, limit)) }
      }
      return read(host.repo, args, undefined, host.recall, ticket => !host.history?.deviceChecks.has(ticket.id))
    case 'memory_search':
      if (!host.recall) throw new Refused(`There is no tool ${tool}`)
      return host.recall.call(tool, args)
    case 'orchestrator_route': {
      if (!Array.isArray(args.decisions) || !args.decisions.length) throw new Refused('decisions must be a list of at least one item')
      let refused = false
      // Each item is a command of its own: one that is refused is answered so and leaves nothing behind, and the others still run.
      const results = (args.decisions as Args[]).map((item) => {
        const head = { trigger_id: item?.trigger_id, kind: item?.kind }
        try {
          return host.atomic(() => {
            const note = optional(item ?? {}, 'memory_note', 1000)
            if (!note) return { ...head, ...(route(host, item ?? {}) as object) }
            const id = text(item, 'trigger_id')
            const trigger = host.repo.triggers.get(id)
            if (!host.remember || !trigger?.human || !host.engine.candidate(id) ||
              !['answer', 'accept', 'attach'].includes(String(item.kind))) {
              throw new Refused('Only a pending personal message can carry a memory note with answer, accept or attach.')
            }
            const decision = route(host, item) as object
            host.remember(id, note)
            return { ...head, ...decision }
          })
        } catch (error) {
          refused = true
          return { ...head, refused: error instanceof Error ? error.message : String(error) }
        }
      })
      return refused ? { results } : new Last({ results })
    }
    case 'orchestrator_ticket_note': {
      const ticketId = text(args, 'ticket_id')
      if (host.history?.deviceChecks.has(ticketId)) throw new Refused(`There is no ticket ${ticketId}`)
      host.engine.note(ticketId, text(args, 'text', 1000))
      const ticket = host.repo.tickets.get(ticketId)
      return { reason: 'Noted for the worker', ...(ticket ? { ticket: ticketCard(ticket) } : {}) }
    }
    default:
      throw new Refused(`There is no tool ${tool}`)
  }
}

/** The person's messages a ticket has, by their Triggers' ids: those it began with, and those it was given since. */
export const messagesOf = (ticket: Ticket): string[] =>
  [...new Set([...ticket.origin.triggerIds, ...ticket.inputs.flatMap((input) => (input.kind === 'trigger' ? input.triggerId : []))])]
