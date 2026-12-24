import type { OutboxHost } from '../app/outbox.ts'
import { key, UserError, type DomainEvent, type OutboundMessage, type ReceiveResult, type Ticket, type TicketInput, type Trigger } from '../core/index.ts'
import { beganSession, checkedMachine } from './locations.ts'
import { explorationOf, quotedPreview, resolveQuote, type Exploration, type QuotePreview } from './quote.ts'
import { NoFile } from './files.ts'
import type { Tenant } from './tenant.ts'
import { attached, type Upload, type Uploads } from './uploads.ts'

/** The Source of the person's own chat with the assistant. */
export const TERMINAL = 'terminal'

/**
 * One line of the chat: what the person wrote, what the assistant told them, or that a message of theirs was left
 * undecided. A line has `files`: those the person sent with it, or those a ticket's worker handed them with what it says.
 *
 * A line that was taken out of the chat leaves `gone` in its place, at the chat's end: whoever has the line is told so
 * as of any other line, and it is not written again.
 */
export type Entry = { seq: number; at: string } & (
  | { kind: 'user'; id: string; text: string; ticket?: string; machine?: string; files?: Upload[]; quote?: QuotePreview }
  | { kind: 'agent'; id: string; text: string; purpose: OutboundMessage['kind']; ticket?: string; replyTo?: string; files?: Upload[] }
  | { kind: 'unhandled'; id: string; replyTo: string }
  | { kind: 'gone'; id: string }
)
/** The lines that are something said, which the person may take out of the chat one by one. */
const SAID: readonly Entry['kind'][] = ['user', 'agent']

/** A message of the person: `id` is the sender's own for it, `machine` the one they chose for the work, `files` the uploads it comes with. */
type Message = { id: string; text: string; user: string; machine?: string; files?: readonly string[] }
/** The title of a ticket the person began themselves: what their message begins with, on one line. */
function titleOf(text: string): string {
  const line = [...(text.trim().split('\n')[0] ?? '').replace(/\s+/g, ' ').trim()]
  return line.length > 60 ? `${line.slice(0, 59).join('')}…` : line.join('')
}

/**
 * The person's chat as a Source and its Channel. A message of the person becomes a Trigger, and every message is a
 * thread of its own, so each goes to the Router first. What the assistant tells the person is a line of the chat.
 *
 * A message the person writes to a ticket goes to that ticket's worker and to no one else. The ticket's conversation
 * is its worker's Session, where the message and what the worker says to it are read: neither is a line of the chat.
 * Only once the Router answers such a message, as when the worker handed it back, does it get its line, ahead of the answer.
 *
 * A message the person begins a conversation of their own with starts a ticket at once, which no Router decides: it is
 * read in that ticket's conversation as well, and gets its line the same way, once the chat says something about it.
 *
 * The chat is a table of the tenant's state file: a line is written in the transaction that takes the message in, or
 * that sends it, and is shown to the person only once it is in the journal.
 */
export class Terminal {
  readonly #tenant: Tenant
  readonly #changed: () => void
  readonly #uploads: Uploads
  readonly #focused
  /** Tickets created for device checks before inspections moved out of chat. */
  readonly deviceChecks: ReadonlySet<string>

  /** @param changed Called when the chat has lines to show that are in the journal. */
  constructor(tenant: Tenant, changed: () => void, uploads: Uploads) {
    this.#tenant = tenant
    this.#changed = changed
    this.#uploads = uploads
    tenant.store.db.exec(`CREATE TABLE IF NOT EXISTS timeline (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, at TEXT NOT NULL,
      value TEXT NOT NULL)`)
    const { db } = tenant.store
    this.#focused = db.prepare(`SELECT id, at, value ->> '$.text' AS question, count(*) OVER () AS total
      FROM trigger WHERE id IN (SELECT value FROM json_each(?)) AND value ->> '$.channel.address.ticket' = ?
      ORDER BY rowid DESC LIMIT 1`)
    // Keep the old data intact. Only replies from the first genuine follow-up onward belong in
    // chat, without the obsolete ticket link. Filter before LIMIT so pagination stays correct.
    db.exec(`CREATE TEMP TABLE old_device_check (id TEXT PRIMARY KEY, origin TEXT UNIQUE, personal TEXT);
      INSERT INTO old_device_check
        SELECT t.id, m.id, (SELECT min(i.value ->> '$.at') FROM json_each(t.value, '$.inputs') i
          WHERE i.value ->> '$.kind' = 'trigger' AND i.value ->> '$.human' = 1)
        FROM ticket t JOIN trigger m ON m.id = t.value ->> '$.origin.triggerId'
        WHERE m.value ->> '$.meta.check' IS NOT NULL;
      CREATE TEMP VIEW chat_history AS
        SELECT l.seq, l.at, CASE WHEN c.id IS NULL THEN l.value ELSE json_remove(l.value, '$.ticket') END AS value
        FROM timeline l LEFT JOIN old_device_check c ON c.id = l.value ->> '$.ticket'
        WHERE l.value ->> '$.project' IS NULL AND l.id NOT IN (SELECT origin FROM old_device_check) AND (c.id IS NULL OR
          (l.at >= c.personal AND l.value ->> '$.purpose' != 'acknowledgement'))`)
    this.deviceChecks = new Set(db.prepare('SELECT id FROM old_device_check').all().map(row => String(row.id)))
  }

  /**
   * Takes in a message of the person: for the Router, or with `ticket` for that ticket's worker. `machine` is the one the
   * person chose for the work it asks for, `files` the uploads it comes with, which are its own from then on. `id` is the sender's own for it, so that a message sent again is taken once.
   * Resolves once it is in the journal: only then may the sender be told that it is stored.
   * @throws UserError when there is no such ticket, NoFile when one of the files is gone or went with another message.
   */
  async receive(message: Message & { ticket?: string; inChat?: boolean; quote?: unknown }): Promise<ReceiveResult> {
    return (await this.#stored(() => this.#take(message))).result
  }

  /**
   * Begins a conversation of the person's own: their message starts a ticket at once, which no
   * Router decides, titled with what it begins with. The message is read in that ticket's conversation, as what the
   * person writes there later is. Sent again, it gives the ticket it started.
   * @returns the ticket.
   * @throws UserError when the message may start no ticket, NoFile as `receive`.
   */
  async begin(message: Message, exploration?: Exploration, privateSession = true): Promise<string> {
    return (await this.#stored(() => this.#take(message, { title: titleOf(message.text), privateSession, exploration }))).ticket!
  }

  /** Takes something in, in a transaction of its own, and tells that the chat changed once that is stored. */
  async #stored<T>(take: () => T): Promise<T> {
    const taken = await this.#tenant.run(() => this.#tenant.store.atomic(take))
    this.#changed()
    return taken
  }

  /** Takes a message in, inside a transaction. One that `begins` a ticket starts it there, ahead of the Eval it would else be judged in. */
  #take(message: Message & { ticket?: string; inChat?: boolean; quote?: unknown }, begins?: { title: string; privateSession: boolean; exploration: Exploration | undefined }): { result: ReceiveResult; ticket?: string } {
    const source = begins?.exploration
    const id = key(source ? 'exploration' : TERMINAL, message.id)
    const at = new Date().toISOString()
    const { ticket, machine } = message
    // The selected worker and the surface to answer on are independent. A pinned main-chat
    // follow-up goes straight to that worker but keeps the normal chat return address.
    const focused = ticket && !message.inChat
    const { store, passes, engine } = this.#tenant
    if (ticket && (this.deviceChecks.has(ticket) || !store.tickets.get(ticket))) throw new UserError('unknownTicket')
    const quotedReply = ticket && message.quote !== undefined ? resolveQuote(store.db, ticket, message.quote) : undefined
    // A message taken before has its files already.
    const existing = store.triggers.get(id)
    const files = existing ? [] : this.#uploads.send(message.files ?? [])
    if (source) {
      const prior = explorationOf(existing)
      if (existing && (prior?.id !== source.id || prior.source.ticket !== source.source.ticket || prior.excerpt !== source.excerpt
        || existing.text !== message.text || beganSession(existing) !== begins!.privateSession)) throw new NoFile(409, '这条探索请求已使用')
      if (!store.tickets.get(source.source.ticket)) throw new NoFile(404, '原会话已不可用')
      if (/^[0-9a-f]{32}$/.test(source.id)) resolveQuote(store.db, source.source.ticket, { id: source.id })
      if (!existing) source.files = this.#uploads.snapshot(source.files)
    }
    const trigger: Trigger = { id, source: TERMINAL, threads: [{ source: TERMINAL, id }], actor: { source: TERMINAL, id: message.user }, human: true,
      addressed: 'direct', ...(ticket ? { ticket } : {}), at, text: message.text,
      channel: { source: TERMINAL, thread: `${TERMINAL}:${id}`, address: { message: id, ...(focused ? { ticket } : {}) } },
      meta: { ...(quotedReply ? { quotedReply } : {}), ...(machine ? { machine } : {}), ...(files.length ? { files } : {}), ...(begins?.privateSession ? { session: true } : {}), ...(source ? { exploration: source } : {}) } }
    const result = passes.receive(trigger)
    if (result === 'stored' && !begins?.privateSession && !focused) this.#write(id, at, { kind: 'user', id, text: message.text, ...quotedPreview(trigger), ...(ticket ? { ticket } : {}), ...(machine ? { machine } : {}), ...(files.length ? { files } : {}) })
    if (!begins || result === 'filtered') return { result }
    // Its ticket starts in the transaction that takes it in, ahead of the Eval it would else be judged in.
    const began = engine.decide(id, { kind: 'accept', title: begins.title, scope: begins.title, reason: { code: 'personBegan' } }).ticketId
    if (!began) throw new UserError('notAdmissible', { reason: 'the message started no ticket' })
    return { result, ticket: began }
  }

  /**
   * The Channel: what the Outbox sends becomes a line of the chat. A message sent again, as after a pod died, is one line.
   * A worker's acknowledgement of a message written to its ticket is none: it is read in the ticket's conversation.
   */
  readonly send: OutboxHost['send'] = async (message) => {
    if (message.channel.source !== TERMINAL) return 'ignored'
    const { ticket } = message.channel.address
    const replyTo = message.replyTo ?? message.channel.address.message
    const about = message.ticketId ? this.#tenant.store.tickets.get(message.ticketId) : undefined
    // A ticket that was removed meanwhile has nothing left to say.
    if (message.ticketId && !about) return 'sent'
    if (message.kind === 'acknowledgement' && about?.id === ticket) return 'sent'
    if (replyTo) this.#quote(replyTo)
    // What a worker handed the person for this goes with it, as files of the line.
    const files = this.#uploads.with(message.id)
    this.#write(message.id, new Date().toISOString(), { kind: 'agent', id: message.id, text: message.text, purpose: message.kind,
      ...(message.ticketId ? { ticket: message.ticketId } : {}), ...(replyTo ? { replyTo } : {}), ...(files.length ? { files } : {}) })
    this.touch()
    return 'sent'
  }

  /**
   * What the Engine reports, inside its transaction. A message that got no Decision, because the Router did not decide
   * it in time however often it was asked, as when its model cannot be reached, would stay without an answer for
   * ever: the chat says so. Whatever else is reported may change what the person sees of their tickets.
   */
  emit(event: DomainEvent): void {
    const { type, data } = event
    if (type === 'decision.recorded' && data.kind === 'unavailable' && data.threadKey.startsWith(`${TERMINAL}:`)) {
      const id = key('unhandled', data.decisionId), replyTo = data.threadKey.slice(TERMINAL.length + 1)
      this.#quote(replyTo)
      this.#write(id, event.at, { kind: 'unhandled', id, replyTo })
    }
    this.touch()
  }

  /** Tells, once what was written so far is in the journal, that there is something new to show. */
  touch(): void {
    // After the transaction that calls this has ended, and what it wrote is stored.
    setImmediate(this.#changed)
  }

  /** Only messages written in the separate conversation count. The assignment that read
   * the last one owns its preview, even after a later chat turn has changed the ticket summary. */
  followUp(ticket: Ticket, inputs: Extract<TicketInput, { kind: 'trigger' }>[]) {
    if (!inputs.length) return
    const row = this.#focused.get(JSON.stringify(inputs.map(input => input.triggerId)), ticket.id)
    if (!row) return
    const index = inputs.findLastIndex(input => input.triggerId === row.id)
    const input = inputs[index]!, next = inputs[index + 1]
    const report = ticket.assignments.findLast(item => item.id === input.deliveredTo)?.report
    const matched = report && report.at >= input.at && (!next || report.at < next.at)
    return { id: input.triggerId, count: Number(row.total), question: String(row.question).slice(0, 240),
      at: matched ? report.at : String(row.at), ...(matched ? { answer: report.summary.slice(0, 800) } : {}) }
  }

  /** The lines after `seq`, oldest first. */
  after(seq: number, limit = 200): Entry[] {
    return this.#rows("SELECT seq, at, value FROM chat_history WHERE seq > ? ORDER BY seq LIMIT ?", seq, limit)
  }

  /** The lines before `seq`, or the latest ones, oldest first. What is gone is not among them. */
  before(seq: number | undefined, limit = 50): Entry[] {
    return this.#rows("SELECT seq, at, value FROM chat_history WHERE seq < ? AND value ->> '$.kind' != 'gone' ORDER BY seq DESC LIMIT ?", seq ?? Number.MAX_SAFE_INTEGER, limit).reverse()
  }

  /**
   * Takes one line out of the chat for good, inside a transaction: something that was said in it. Only the chat
   * changes: the ticket the line is of, its conversation and memory keep what they hold.
   * @returns whether there was such a line.
   */
  remove(id: string): boolean {
    const row = this.#tenant.store.db.prepare("SELECT value ->> '$.kind' AS kind FROM timeline WHERE id = ?").get(id)
    if (!row || !SAID.some((kind) => kind === row.kind)) return false
    this.#gone([id])
    return true
  }

  /** Removes for good the lines of a ticket: what the chat said of it, and the messages it began with and was given. */
  drop(ticket: string, messages: readonly string[]): void {
    const { db } = this.#tenant.store, ids = (sql: string, ...values: string[]) => db.prepare(sql).all(...values).map((row) => String(row.id))
    this.#gone([...new Set([...ids("SELECT id FROM timeline WHERE value ->> '$.ticket' = ?", ticket),
      ...messages.flatMap((id) => ids("SELECT id FROM timeline WHERE id = ? OR value ->> '$.replyTo' = ?", id, id))])])
  }

  /** Puts `gone` in the place of each of the lines, at the chat's end: a page that shows one is told with what comes next. */
  #gone(ids: readonly string[]): void {
    const { db } = this.#tenant.store, at = new Date().toISOString()
    for (const id of ids) {
      if (!db.prepare("DELETE FROM timeline WHERE id = ? AND value ->> '$.kind' != 'gone'").run(id).changes) continue
      this.#write(id, at, { kind: 'gone', id })
    }
  }

  /**
   * Gives a message the person wrote to a ticket, or began one with, its line of the chat, now that the chat says
   * something about it. A service-generated device check in an older database was never a message from the person.
   */
  #quote(id: string): void {
    const trigger = this.#tenant.store.triggers.get(id)
    if (trigger && !checkedMachine(trigger) && (trigger.channel?.address.ticket || beganSession(trigger))) this.#write(id, trigger.at, { kind: 'user', id, text: trigger.text, ...quotedPreview(trigger), ...(attached(trigger).length ? { files: attached(trigger) } : {}) })
  }

  #write(id: string, at: string, value: object): void {
    this.#tenant.store.db.prepare('INSERT OR IGNORE INTO timeline (id, at, value) VALUES (?, ?, ?)').run(id, at, JSON.stringify(value))
  }

  #rows(sql: string, ...values: (string | number)[]): Entry[] {
    return this.#tenant.store.db.prepare(sql).all(...values)
      .map((row) => ({ seq: Number(row.seq), at: String(row.at), ...JSON.parse(String(row.value)) }) as Entry)
  }
}
