import { createHash } from 'node:crypto'
import type { Models } from '@earendil-works/pi-ai/models'
import { Later } from '../app/effects.ts'
import { ticketState } from '../cell/cards.ts'
import type { Tenant } from '../cell/tenant.ts'
import { latestReport, type DomainEvent } from '../core/index.ts'
import type { Mind } from '../llm.ts'
import { clip, extract, LIMITS, merge, redact, type Writer } from './keeper.ts'
import type { ProfileAuthority, Snapshot } from './profile.ts'
import { MemoryStore, type Note, type TaskRecord } from './store.ts'
import { memoryCall } from './tools.ts'
import { transcript } from './transcript.ts'
import { profileSection, reference, type Section, usageSection } from './view.ts'

export type MemoryOptions = {
  /** The file that holds the tenant's memory. */
  path: string
  localRecall?: boolean
  authority?: ProfileAuthority
  tenant: Tenant
  models: Models
  /** The model that writes what is remembered, and how hard it thinks. */
  mind: Mind
  /** That model answered a call: what that used is counted for the person. */
  spent?: NonNullable<Writer['spent']>
  /** The file that holds a ticket's conversations. */
  state: (ticketId: string) => string
  /** Whether a ticket has work under way: its conversation is read once it rests. */
  working: (ticketId: string) => boolean
  /** What the person sees of memory changed. */
  changed?: () => void
  report?: (error: unknown) => void
}

/** Memory as the person sees it: their profile, their notes that wait to be merged into it, and what is kept of each task. */
export type MemoryView = {
  profile: { text: string; at: string } | null
  notes: Note[]
  tasks: Pick<TaskRecord, 'ticketId' | 'title' | 'state' | 'machine' | 'createdAt' | 'at' | 'line' | 'record'>[]
}

const batchId = (pending: ReturnType<MemoryStore['pending']>) => createHash('sha256').update(JSON.stringify(pending)).digest('hex')

/**
 * A tenant's memory, after the two phases of OpenAI Codex's: what the person and their tickets leave behind for the
 * work that comes later. It is no agent and has no conversation: two kinds of effects, each one call of the model.
 *
 * `memorize` writes a ticket's record from its conversation whenever the ticket's work rests: it ended, it waits for
 * the person, or it failed. As in Codex a conversation is read once it is idle, whether or not it is finished, and
 * read again when it went on since. `consolidate` merges project observations and what the person
 * asked to have remembered, into their profile.
 *
 * The Router and the workers are given the profile in their instructions, read records on demand, and search them;
 * only the Router takes the person's notes. Nothing here changes a ticket or its conversation.
 */
export class Memory {
  readonly store: MemoryStore
  readonly #options: MemoryOptions
  #verified: Snapshot | undefined
  #expires = 0

  constructor(options: MemoryOptions) {
    this.#options = options
    this.store = new MemoryStore(options.path, options.authority ? () => this.#current() : undefined)
    this.store.holdObservations()
    const { effects } = options.tenant, retry = [3000, 600_000] as const
    effects.handle('remember', async ({ text }, triggerId) => {
      this.store.noteOnce(triggerId, text)
      this.#consolidateSoon()
      this.#options.changed?.()
    }, { ordered: true, retry })
    effects.handle('memorize', (payload) => this.#memorize(payload.ticketId, payload.retryThrough), { limit: () => 2, retry, quiet: true })
    effects.handle('consolidate', (payload) => this.#consolidate(payload.retry), { retry, quiet: true })
  }

  /** Hydrate before agents resume. An unavailable authority must not turn an old local copy into truth. */
  async open(): Promise<void> {
    if (this.store.missingAuthority) {
      this.#options.report?.(new Error('Missing TencentDB binding. Restore it or explicitly roll back the profile.'))
      return
    }
    if (!this.#options.authority) return
    try {
      await this.#refresh()
    } catch (error) {
      this.#options.report?.(error)
    }
    const { notes, observations } = this.store.pending(1)
    if (!this.#verified || notes.length || observations.length) this.#consolidateSoon()
  }

  #current(): { text: string; at: string } | undefined {
    if (!this.#verified) return
    if (Date.now() >= this.#expires) {
      this.#verified = undefined
      const { tenant } = this.#options
      if (!tenant.lifetime.aborted && !tenant.effects.pending('consolidate', 'profile')) this.#consolidateSoon()
      return
    }
    return { text: this.#verified.text, at: this.#verified.at }
  }

  async #refresh(): Promise<Snapshot> {
    const { authority, tenant } = this.#options
    try {
      const snapshot = await authority!.read(AbortSignal.any([tenant.lifetime, AbortSignal.timeout(8000)]))
      if (!snapshot) throw new Error('Missing TencentDB profile. Initialize it with migrate-memory --profile.')
      this.#verified = snapshot
      this.#expires = Date.now() + 60_000
      this.store.setProfile(snapshot.text, snapshot.at)
      return snapshot
    } catch (error) {
      this.#verified = undefined
      throw error
    }
  }

  close(): void {
    this.store.close()
  }

  /** What the Engine reports, inside its transaction: a ticket that ended is read, also one whose worker never started. */
  emit(event: DomainEvent): void {
    if (event.type === 'ticket.ended') this.#options.tenant.effects.enqueue('memorize', event.data.ticketId, { ticketId: event.data.ticketId })
  }

  /** A ticket's work rests: its worker and the worker's subagents have nothing left to do for now. */
  rested(ticketId: string): void {
    const { tenant } = this.#options
    if (tenant.lifetime.aborted || !tenant.store.tickets.get(ticketId)) return
    tenant.store.atomic(() => tenant.effects.enqueue('memorize', ticketId, { ticketId }))
  }

  /** Only re-run extraction for a failed personal record. No new ticket or worker turn. */
  retry(ticketId: string): boolean {
    const { tenant, working } = this.#options
    const ticket = tenant.store.tickets.get(ticketId)
    if (!ticket || tenant.lifetime.aborted || working(ticketId) ||
      tenant.effects.pending('memorize', ticketId) || !this.store.failures().has(ticketId)) return false
    this.rested(ticketId)
    return true
  }

  /** What the Router's instructions hold of memory: the person's profile. How their work stands it is told with every call, and the rest it asks for. */
  profile(): Section {
    return profileSection(this.store)
  }

  /** How a worker uses memory: the part of its instructions that is the same for every worker. */
  usage(): Section {
    return usageSection()
  }

  /** What a worker's instructions hold of what memory knows: the profile. Of earlier tasks it is told those its ticket refers to, in its first message, and finds the others itself. */
  sections(): Section[] {
    return [profileSection(this.store)]
  }

  /** Carries out a call of a memory tool; only one who takes `notes` may record what the person asked to have remembered. */
  call(tool: string, args: Record<string, unknown>, notes = false): unknown {
    return memoryCall(this.store, tool, args, notes ? () => {
      this.#consolidateSoon()
      this.#options.changed?.()
    } : undefined)
  }

  /** Removes what is kept of tickets. */
  forget(tickets: readonly string[]): void {
    this.store.forget(tickets)
    this.#options.changed?.()
  }

  /** Only local leads for a new personal ticket. No model, network, record text or inferred preference. */
  suggestions(query: string, ticketId: string): { ticket_id: string; title: string; date: string }[] {
    const { tenant, localRecall } = this.#options
    if (!localRecall) return []
    const target = tenant.store.tickets.get(ticketId)
    if (!target) return []
    const text = query.slice(0, 1024).normalize('NFKC').toLowerCase()
    const keys = new Set(text.match(/[a-z][a-z0-9_-]{4,}/g))
    for (const run of text.match(/\p{Script=Han}{4,}/gu) ?? []) {
      for (let i = 4; i <= run.length; i++) keys.add(run.slice(i - 4, i))
    }
    if (!keys.size) return []
    const since = new Date(Date.now() - 30 * 86_400_000).toISOString()
    const terms = [...keys]
    const hits = this.store.recent(since).flatMap(row => {
      const head = `${row.title}\n${row.line}`.normalize('NFKC').toLowerCase()
      const score = terms.filter(term => head.includes(term)).length
      if (!score || row.ticketId === ticketId) return []
      const source = tenant.store.tickets.get(row.ticketId)
      if (!source || source.ended?.outcome !== 'completed' || source.ended.at < since || row.at < source.ended.at) return []
      return [{ score, ticket_id: row.ticketId, title: clip(redact(row.title), 96), date: row.at.slice(0, 10) }]
    })
    return hits.sort((a, b) => b.score - a.score).slice(0, 2).map(({ ticket_id, title, date }) => ({ ticket_id, title, date }))
  }

  /** An earlier task as a ticket that refers to it is told of it; undefined when there is no such ticket. */
  reference(ticketId: string, sources = 1): object | undefined {
    const ticket = this.#options.tenant.store.tickets.get(ticketId)
    if (!ticket) return
    const info = { id: ticket.id, title: ticket.title, state: ticketState(ticket),
      ...(ticket.execution?.machine ? { machine: ticket.execution.machine, folder: ticket.execution.folder } : {}) }
    const stored = this.store.record(ticketId, true)
    // Personal references share the size of one record. Keep all source IDs even when the text is clipped.
    const budget = Math.floor(LIMITS.record / Math.max(1, sources))
    const current = stored && (!ticket.ended || stored.at >= ticket.ended.at) ? stored.record : undefined
    const record = current || redact(latestReport(ticket)?.summary ?? '')
    if (!record) return reference(info, undefined)
    const excerpt = clip(record, budget)
    const { id, ...source } = info
    return { ticket_id: id, ...source, record: excerpt, ...(!current ? { source: 'latest_report' } : {}),
      ...(excerpt !== record ? { record_chars: record.length } : {}) }
  }

  view(): MemoryView {
    return { profile: this.store.profile() ?? null, notes: this.store.pending().notes,
      tasks: this.store.records().map(({ ticketId, title, state, machine, createdAt, at, line, record }) => ({ ticketId, title, state, machine, createdAt, at, line, record })) }
  }

  /** A private proposal for its owner's review. Never added to a model prompt by this path. */
  proposal(id: string): { version: string; text: string; at: string } | undefined {
    const { tenant, working } = this.#options
    const ticket = tenant.store.tickets.get(id)
    if (!ticket || ticket.ended?.outcome !== 'completed' || working(id) || tenant.effects.pending('memorize', id)) return
    const at = this.store.candidates().get(id)
    if (!at || at < ticket.ended.at) return
    const record = this.store.record(id, true)
    if (!record?.person.trim()) return
    const version = createHash('sha256').update(JSON.stringify([id, at, record.through, record.person])).digest('hex')
    return { version, text: redact(record.person), at }
  }

  confirm(id: string, version: string, text: string): boolean {
    const proposal = this.proposal(id)
    if (!proposal || version !== proposal.version || !text.trim() || Buffer.byteLength(text) > LIMITS.person) return false
    if (!this.store.confirm(id, proposal.at, version, redact(text.trim()))) return false
    this.#consolidateSoon()
    this.#options.changed?.()
    return true
  }

  /** The person's own edit of their profile: it holds as written, and later merges start from it. */
  setProfile(text: string): void {
    if (this.#options.authority) throw new Error('Use an explicit correction for a TencentDB-managed profile')
    this.store.setProfile(clip(text.trim(), LIMITS.profile))
    this.#options.changed?.()
  }

  async #memorize(ticketId: string, retryThrough?: string): Promise<void> {
    const { tenant, models } = this.#options
    const ticket = tenant.store.tickets.get(ticketId)
    if (!ticket) return
    if (this.#options.working(ticketId)) throw new Later('The ticket is at work')
    const seen = await transcript(this.#options.state(ticketId), models)
    if (tenant.lifetime.aborted) throw new Later('Closing')
    if (!tenant.store.tickets.get(ticketId)) return
    const before = this.store.record(ticketId), through = seen?.through ?? '', state = ticketState(ticket)
    if (before && before.through === through && before.state === state) return
    const task = { ticketId, title: ticket.title, state, machine: ticket.execution?.machine ?? '', folder: ticket.execution?.folder ?? '', createdAt: ticket.createdAt }
    // A conversation that did not go on since is not read again: only how the ticket rests changed.
    const written = before && before.through === through ? before
      : seen ? await extract(this.#options, { ...task, updatedAt: ticket.updatedAt }, seen.text, tenant.lifetime, retryThrough === through) : undefined
    // Work can resume, or a ticket can be deleted, during either await.
    if (tenant.lifetime.aborted) throw new Later('Closing')
    const current = tenant.store.tickets.get(ticketId)
    if (!current) return
    if (this.#options.working(ticketId) || current.updatedAt !== ticket.updatedAt || ticketState(current) !== state) throw new Later('The ticket changed')
    if (seen && !written) {
      const error = new Error(`The record of ticket ${ticketId} could not be read from the model's answer`)
      // Keep the last successful cursor. Even a title-only row can be retried on the next rest.
      this.store.save({ ...task, at: before?.at ?? new Date().toISOString(), through: before?.through ?? '',
        record: before?.record ?? '', line: before?.line ?? '', person: before?.person ?? '' }, true, 'candidate')
      this.#options.changed?.()
      // Ending and resting may enqueue the same work concurrently. Bind the retry to the transcript.
      if (retryThrough !== through) {
        tenant.store.atomic(() => tenant.effects.enqueue('memorize', ticketId, { ticketId, retryThrough: through }))
        return
      }
      return this.#options.report?.(error)
    }
    if (!seen && before?.through) return
    this.store.save({ ...task, at: new Date().toISOString(), through, record: written?.record ?? '', line: written?.line ?? '', person: written?.person ?? '' }, false, 'candidate')
    this.#options.changed?.()
  }

  async #consolidate(retry = false): Promise<void> {
    const { tenant } = this.#options
    if (this.store.missingAuthority) throw new Error('Missing TencentDB binding for managed profile')
    const authority = this.#options.authority
    const remote = authority ? await this.#refresh() : undefined
    const pending = this.store.pending()
    if (!pending.notes.length && !pending.observations.length) return
    const batch = remote && batchId(pending)
    // More notes may have arrived since a successful write whose acknowledgement was lost.
    // A managed batch contains only notes, ordered by immutable local ID (at most 30).
    if (remote) {
      for (let count = pending.notes.length; count > 0; --count) {
        const prefix = { notes: pending.notes.slice(0, count), observations: [] }
        if (remote.batch === batchId(prefix)) return this.#consume(remote.text, prefix)
      }
    }
    const base = remote ?? this.store.profile()
    const profile = await merge(this.#options, base?.text ?? '', pending.notes, pending.observations, tenant.lifetime)
    if (tenant.lifetime.aborted) throw new Later('Closing')
    if (!profile) {
      if (!retry) return tenant.store.atomic(() => tenant.effects.enqueue('consolidate', 'profile', { retry: true }))
      return this.#options.report?.(new Error("The profile could not be read from the model's answer"))
    }
    // A manual edit, replacement or deletion takes precedence over a stale merge.
    const now = remote ?? this.store.profile()
    if (base?.at !== now?.at || base?.text !== now?.text ||
      pending.observations.some(({ ticketId, person }) => this.store.record(ticketId)?.person !== person)) return this.#consolidateSoon()
    if (authority && remote && batch) {
      try {
        this.#verified = await authority.replace(remote.revision, profile, batch, AbortSignal.any([tenant.lifetime, AbortSignal.timeout(12_000)]))
        this.#expires = Date.now() + 60_000
      } catch (error) {
        this.#verified = undefined
        throw error
      }
    }
    this.#consume(this.#verified?.text ?? profile, pending)
  }

  #consume(profile: string, pending: ReturnType<MemoryStore['pending']>): void {
    this.store.merge(profile, pending, this.#verified?.at)
    const more = this.store.pending(1)
    if (more.notes.length || more.observations.length) this.#consolidateSoon()
    this.#options.changed?.()
  }

  #consolidateSoon(): void {
    const { tenant } = this.#options
    if (!tenant.lifetime.aborted) tenant.store.atomic(() => tenant.effects.enqueue('consolidate', 'profile', {}))
  }
}
