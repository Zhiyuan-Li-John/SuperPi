import type { UserInput } from '@earendil-works/pi-durable'
import { Later } from '../app/effects.ts'
import { KV } from '../kv.ts'
import { latestAssignment, liveTicket, runningAssignment, UserError, waitsForPerson } from '../core/index.ts'
import type { AssessmentOutcome, Assignment, Executor, ReplyRequest, Ticket, WorkerReport } from '../core/index.ts'
import type { Activity, Agents, Kind, Member } from './agents.ts'
import { direct, told } from './cards.ts'
import { CLOUD, type Machines, notesOf } from './machines.ts'
import { checkedMachine, chosenMachine, joinPath, type Location } from './locations.ts'
import { fromPerson } from './messages.ts'
import type { Assets } from '../memory/assets.ts'
import type { Memory } from '../memory/memory.ts'
import { CHECK_PROMPT, WORKER_PROMPT } from '../prompts.ts'
import { BACKGROUND_CONTEXT as CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { Section } from '../memory/view.ts'
import type { Permit } from './permits.ts'
import type { Tenant } from './tenant.ts'
import { subagent } from './subagent.ts'
import { Files, NoFile } from './files.ts'
import { messagesOf, Refused } from './tools.ts'
import { sized } from './transfer.ts'
import { BYTES, HANDED, type Uploads } from './uploads.ts'
import { DELIVER, inputMessage, readOutputs, ticketMessage, workerCall, workerTools } from './worker.ts'

/** Workers of a tenant that may be at work at once; a person's message may start one more. */
export const WORKERS = 6
/**
 * What the person is told when a ticket's work fails and no worker says so. These go to their chat as they are, as a
 * worker's report does, so they are written for the person, in the page's language.
 */
const FAILED = {
  noMachine: '还没有可以执行任务的设备。请先在页面的「设备」里添加一台，然后告诉我重试这个任务。',
  gone: (machine: string) => `这个任务所在的设备 ${machine} 现在不在你的设备列表里，任务没法继续。重新接入这台设备后告诉我重试；或者把这件事当作新任务再说一次，换一台设备来做。`,
  folder: (folder: string, why: string) => `任务的工作文件夹 ${folder} 没能建好（${why}），任务没有开始。你可以告诉我重试。`,
  start: (why: string) => `任务没能开始：${why}。你可以告诉我重试。`,
  over: (why: string) => `任务没有开始：${why}那之后可以告诉我重试。`,
  broken: (why: string) => `任务在执行中出错停下了，没有得到结果（${why}）。你可以告诉我重试。`,
}
/** What the person is told as the result of a ticket whose worker ended its work without a word. */
const WORDLESS = '任务已经结束，但没有留下文字结果。需要的话可以直接问我它做了什么。'
/** Characters of the last thing a worker said that the person is told when its run stopped at its steps. */
const SAID = 600
/** What the person is told when a worker's run took as many steps as a run may: nothing failed, and their next message has it go on. */
const PAUSED = (turns: number, said: string) => `这个任务已经连续做了 ${turns} 步，还没有做完，先停在这里。${said ? `它最后说的是：\n\n${said.length > SAID ? `${said.slice(0, SAID)}…` : said}\n\n` : ''}要它接着做，回复“继续”；也可以补充要求，或者让它停下。`
/** A failure whose message is written for the person already. */
class Told extends Error {}

export type ExecutorOptions = {
  tenant: Tenant
  /** The tenant's agents, once they are open. */
  agents: () => Agents
  /**
   * The person's machines. A ticket's worker works on the one the person chose for it, and so do its subagents; without
   * one, on the main one (the cloud's machine, where the service has one), and its subagents where the worker places them.
   */
  machines: Machines
  /** The files the person sent with their messages: a ticket's agents are given copies where they work. */
  uploads: Uploads
  /** The person's word on what a ticket's agents write on a machine of theirs. */
  permit?: (ticketId: string) => Permit
  workers?: number
  /** What is remembered across tickets: a worker is told of it, and reads and searches it. */
  memory?: () => Memory
  assets?: Assets
  commandDeadline?: (ticket: string) => number | undefined
  /** What a worker and its subagents do, for whoever shows them at work. */
  activity?: (ticketId: string, activity: Activity) => void
  /** What the person sees of a ticket changed. */
  changed?: () => void
  /** Why no work starts for the person now, in words for them: they spent what their use of the models may cost in a day. */
  over?: () => string | undefined
  report?: (error: unknown) => void
}

/** A worker whose last word was its result, a question for the person, or a blocked or failed report handed off to the person: the end of its turn then says nothing new. */
function handedOff(ticket: Ticket): boolean {
  const assignment = runningAssignment(ticket), report = assignment?.report
  const since = !!assignment?.deliveredAt && !!report && assignment.deliveredAt >= report.at
  return ((report?.state === 'ready' || !!ticket.attention) && !since) || waitsForPerson(ticket)
}

/**
 * The Engine's Executor: it runs each ticket's Assignments in a harness of the ticket's own, on the pod that holds the
 * tenant. The ticket's id names the worker's Session, so every Assignment of a ticket goes on in the same record, and
 * at the same place: the machine and directory the ticket was given when its work first started.
 *
 * A ticket's worker answers the person: the last words of its run are its result, and its subagents are called for
 * one task each and answer before it goes on.
 *
 * What the Engine asks is stored first and done afterwards, as effects: a launch opens the harness and gives the
 * worker its assignment, a delivery gives it the Inputs that wait, opening the harness again when it is closed.
 */
/**
 * Where a ticket works, of where work starts on its machine: on the cloud's machine in a folder of its
 * own by the ticket's name, beside the person's own files and the other tickets' folders, so that what one makes is
 * not among what another makes. On a machine of the person's it works in the folder they gave that machine.
 */
const own = (start: Location | undefined, name: string): Location | undefined =>
  (start?.machine === CLOUD && start.folder ? { machine: CLOUD, folder: joinPath(start.folder, `../sessions/${name}`) } : start)

export class LocalExecutor implements Executor {
  readonly #tenant: Tenant
  readonly #options: ExecutorOptions
  readonly #workers: number
  /** The files of the person's machines, read where they are: one a worker hands the person. */
  readonly #reads: Files

  constructor(options: ExecutorOptions) {
    this.#options = options
    this.#tenant = options.tenant
    this.#reads = new Files(options.machines)
    this.#workers = options.workers ?? WORKERS
    const retry = [5000, 300_000] as const
    // Effects subtracts launches already preparing a machine. Leave excess work due, so a free slot
    // can take it immediately without waiting for the offline-machine retry delay.
    this.#tenant.effects.handle('launch', (payload) => this.#launch(payload.ticketId, payload.assignmentId), {
      limit: () => this.#workers - this.#activeWorkers().length, retry,
    })
    // A delivery that fails shows on its ticket, not among the system's problems.
    this.#tenant.effects.handle('delivery', (payload) => this.#deliver(payload.ticketId), { limit: () => 4, quiet: true })
  }

  /** What the Executor chooses for a ticket an accept creates: its short name, where it works, and its assignment text. */
  prepare(ticket: Ticket, outcome: Extract<AssessmentOutcome, { kind: 'accept' }>): Ticket {
    const note = outcome.note ? `Routing note (not the source request): ${outcome.note}` : ''
    const { machines } = this.#options
    // The machine the person chose stays the ticket's even when it is gone by now: its work then fails, and goes nowhere else.
    const chosen = chosenMachine(this.#tenant.store.triggers.get(ticket.origin.triggerId))
    const name = `${outcome.name ?? 'task'}-${ticket.id.slice(0, 12)}`
    const place = own(chosen === undefined ? machines.main : machines.places().find((place) => place.machine === chosen) ?? { machine: chosen, folder: '' }, name)
    return { ...ticket, execution: { name, machine: place?.machine ?? '', folder: place?.folder ?? '', assignment: note,
      ...(chosen === undefined ? {} : { pinned: true }), ...(outcome.references?.length ? { references: outcome.references } : {}) } }
  }

  // What the Engine asks, inside its transactions.

  start(ticket: Ticket, assignment: Assignment): void {
    this.#tenant.effects.enqueue('launch', assignment.id, { ticketId: ticket.id, assignmentId: assignment.id })
  }

  deliver(ticket: Ticket): void {
    this.#tenant.effects.enqueue('delivery', ticket.id, { ticketId: ticket.id })
  }

  stop(ticket: Ticket, assignment: Assignment): void {
    // A worker whose last word was its result ends its own turn: only its subagents are stopped.
    const report = assignment.report
    const busy = !!assignment.deliveredAt && !!report && assignment.deliveredAt >= report.at
    const own = (report?.state === 'ready' || report?.state === 'dropped') && !busy
    this.#tenant.store.afterCommit(() => {
      void (own ? this.#agents.dismiss(ticket.id) : this.#agents.stop(ticket.id)).catch(this.#report)
    })
  }

  /**
   * After the tenant came to this pod, where none of its harnesses is open: an Assignment that was running goes on
   * from its last stored step, its subagents with it; one that was pending is launched.
   */
  async resume(): Promise<void> {
    const { store } = this.#tenant
    for (const ticket of store.tickets.open().sort((a, b) => a.createdAt.localeCompare(b.createdAt))) {
      const running = runningAssignment(ticket), latest = latestAssignment(ticket)
      // Work that broke, or stopped for the person, was told to them then, and nothing of it is under way until they say so.
      if (waitsForPerson(ticket)) continue
      // A worker that was at work goes on by itself from its last stored step: how that ends is told as ever.
      if (running) await this.#agents.attach(ticket.id).catch(this.#report)
      else if (latest?.state === 'pending') await this.#tenant.run(() => store.atomic(() => this.start(ticket, latest)))
    }
  }

  // The effects.

  async #launch(ticketId: string, assignmentId: string): Promise<void> {
    const { store, engine } = this.#tenant
    const pending = () => {
      const ticket = store.tickets.get(ticketId), assignment = ticket && latestAssignment(ticket)
      return ticket && liveTicket(ticket) && assignment?.id === assignmentId && assignment.state === 'pending' ? { ticket, assignment } : undefined
    }
    const current = pending()
    if (!current) return
    try {
      // One who spent what a day may cost starts no work: the ticket fails, and waits for them to have it tried again.
      const over = this.#options.over?.()
      if (over) throw new Told(FAILED.over(over))
      const place = await this.#place(ticketId)
      // A machine that is off or away comes back: the work starts when it does.
      const reachable = await this.#options.machines.reachable(place.machine)
      if (!pending()) return
      if (!reachable) throw new Later(`Machine ${place.machine} does not answer`)
      // A ticket's own folder on the cloud's machine is made as its work first starts.
      if (place.machine === CLOUD) {
        const made = await this.#options.machines.at(place).createDir(place.folder, { recursive: true }, CONTEXT)
        if (!made.ok) throw new Told(FAILED.folder(place.folder, made.error.message))
      }
      const refer = (other: string) => this.#options.memory?.().reference(other, current.ticket.execution?.references?.length)
      const { id, text, whole, bare } = ticketMessage(current.ticket, current.assignment, store.triggers.get, refer, query => this.#options.memory?.().suggestions(query, ticketId) ?? [])
      // An Assignment that Inputs wait for starts on those: told only that it has one, a worker may answer, and end the ticket again, before they reach it.
      if (!bare || !current.ticket.undelivered.length) {
        const message = await this.#with(text, whole ? current.ticket.origin.triggerIds : [], place.machine, whole ? this.#earlier(current.ticket) : [])
        // A stop, a replacement assignment or a resumed worker can race device and file I/O.
        if (!pending()) return
        this.#slot(ticketId, false)
        await this.#agents.send(ticketId, id, message, 'followUp')
        await this.#tenant.run(() => store.atomic(() => engine.inputsRead(ticketId, [id])))
      }
    } catch (error) {
      if (error instanceof Later) throw error
      // A tenant that is closing leaves the launch for where it goes next; work that cannot start fails the ticket, which then waits for the person.
      if (this.#tenant.lifetime.aborted) throw error
      if (pending()) await this.#tenant.run(() => this.#failed(ticketId, error instanceof Told ? error.message : FAILED.start(error instanceof Error ? error.message : String(error))))
      return
    }
    await this.#tenant.run(() => engine.assignmentStarted(ticketId, assignmentId))
  }

  /**
   * Gives the running Assignment the Inputs that wait, one by one, re-reading the ticket before each: it stops as soon
   * as the ticket ended or another Assignment took over.
   */
  async #deliver(ticketId: string): Promise<void> {
    const { store, engine } = this.#tenant
    for (;;) {
      const ticket = store.tickets.get(ticketId)
      const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
      const inputId = ticket?.undelivered[0]
      if (!ticket || !assignment || inputId === undefined) return
      const input = ticket.inputs.find((item) => item.id === inputId)
      // A person's message brings its worker up ahead of new launches, in the slot kept for it.
      const person = ticket.undelivered.some((id) => fromPerson(ticket.inputs.find((item) => item.id === id)))
      this.#slot(ticketId, person)
      // The message that resumed an ended ticket goes with the note that it did, as one.
      const resumer = input?.kind === 'resumed'
        ? ticket.inputs.find((item) => item.kind === 'trigger' && item.triggerId === input.triggerId && ticket.undelivered.includes(item.id)) : undefined
      const told = (item: typeof input) => item && inputMessage(ticket, item, store.triggers.get)
      const joined = resumer?.kind !== 'trigger' ? undefined : told(resumer)
      const ids = joined !== undefined && resumer ? [inputId, resumer.id] : [inputId]
      const text = joined ?? told(input)
      try {
        if (text !== undefined) {
          const messages = [input, resumer].flatMap((item) => (item?.kind === 'trigger' ? item.triggerId : []))
          const message = await this.#with(text, messages, ticket.execution?.machine ?? '')
          if (this.#running(ticketId, assignment.id)?.undelivered[0] !== inputId) return
          this.#slot(ticketId, person)
          await this.#agents.send(ticketId, inputId, message, 'steer')
          await this.#tenant.run(() => store.atomic(() => engine.inputsRead(ticketId, ids)))
        }
      } catch (error) {
        if (error instanceof Later) throw error
        if (!this.#tenant.lifetime.aborted && this.#running(ticketId, assignment.id)) {
          await this.#tenant.run(() => engine.deliveryFailed(ticketId, assignment.id, error instanceof Error ? error.message : String(error)))
        }
        throw error
      }
      await this.#tenant.run(() => engine.inputsDelivered(ticketId, assignment.id, ids))
    }
  }

  /**
   * What the worker is given for messages of the person's: `text`, and after it the files they came with, and those of
   * the `earlier` messages its work builds on, each copied to the worker's machine first. A copy that cannot be made
   * fails what the text was to start: the work never goes on without its files.
   */
  async #with(text: string, triggerIds: readonly string[], machine: string, earlier: readonly string[] = []): Promise<UserInput> {
    const { store } = this.#tenant, triggers = (ids: readonly string[]) => ids.flatMap((id) => store.triggers.get(id) ?? [])
    const files = await this.#options.uploads.told(triggers(triggerIds), machine, triggers(earlier))
    return files.length ? [{ type: 'text', text }, ...files] : text
  }

  /** The person's messages of the tickets a ticket builds on, and of those these build on. */
  #earlier(ticket: Ticket, seen = new Set([ticket.id])): string[] {
    return (ticket.execution?.references ?? []).flatMap((id) => {
      const other = seen.has(id) ? undefined : this.#tenant.store.tickets.get(id)
      if (!other) return []
      seen.add(id)
      return [...this.#earlier(other, seen), ...messagesOf(other)]
    })
  }

  /**
   * Where a ticket works: the place it was given, which stays. One accepted while the person had no machine is given the
   * main machine now, as its first work starts.
   */
  async #place(ticketId: string): Promise<Location> {
    const { store } = this.#tenant, { machines } = this.#options
    const ticket = store.tickets.get(ticketId), execution = ticket?.execution
    const missing = new Told(FAILED.noMachine)
    if (!ticket || !execution) throw missing
    if (execution.machine) {
      if (!machines.places().some((place) => place.machine === execution.machine)) throw new Told(FAILED.gone(execution.machine))
      return { machine: execution.machine, folder: execution.folder }
    }
    const main = own(machines.main, execution.name)
    if (!main) throw missing
    await this.#tenant.run(() => store.atomic(() => {
      const current = store.tickets.get(ticketId)
      if (current?.execution) store.tickets.save({ ...current, execution: { ...current.execution, machine: main.machine, folder: main.folder } })
    }))
    return { machine: main.machine, folder: main.folder }
  }

  /** What a worker on a machine of the person's own is told of it, read again before each of its steps: what the person asks of whoever works there, the folders they pointed out, and what a look at the machine found. */
  #machine(machine: string): Section[] {
    const told = () => { const place = this.#options.machines.places().find((other) => other.machine === machine); return place && notesOf(place) }
    return [{ key: 'machine', render: () => { const notes = told(); return notes && [`## The machine you work on: ${machine}`, '', notes].join('\n') } }]
  }

  /** What the worker that looks at a machine for the person is told: how to look, and what the person settled of the machine, as it is now. */
  #check(machine: string): Section[] {
    return [{ key: 'check', render: () => {
      const { machines } = this.#options, settled = machines.settled(machine), start = machines.places().find((place) => place.machine === machine)?.folder
      return [CHECK_PROMPT, '', `## The folders of ${machine} to look at`, '', ...(start ? [`- ${start}: where work starts on this machine, your working directory`] : []),
        ...(settled?.folders ?? []).map(({ path, note }) => `- ${path}${note ? `: ${note}` : ''}`), '', '## What the person asks of whoever works there', '', settled?.requirements || '(nothing)'].join('\n')
    } }]
  }

  /** A look at a machine reported what it found: that is kept with the machine, for whoever works there later. */
  #found(ticket: Ticket, report: { state: string; summary: string }): void {
    const machine = checkedMachine(this.#tenant.store.triggers.get(ticket.origin.triggerId))
    if (!machine || report.state !== 'ready' || !report.summary.trim()) return
    // Kept once the report is stored: a call that is undone found nothing.
    this.#tenant.store.afterCommit(() => { this.#options.machines.find(machine, report.summary); this.#options.changed?.() })
  }

  #activeWorkers(): string[] {
    return this.#agents.sessions.filter((session) => this.#tenant.store.tickets.get(session))
  }

  /** Check once more at submission, when a launch and a delivery can compete for the last slot. */
  #slot(ticketId: string, person: boolean): void {
    const up = this.#activeWorkers()
    if (!up.includes(ticketId) && up.length >= this.#workers + (person ? 1 : 0)) throw new Later('No worker slot is free')
  }

  // A worker's agent.

  /** A ticket's subagents as last heard of: none is at work once the ticket's work rests. */
  team(ticketId: string): Member[] {
    const working = this.#agents.working(ticketId)
    return (this.#tenant.store.get(KV.executor.team(ticketId)) ?? []).map((member) => ({ ...member, working: member.working && working }))
  }

  /** What a ticket's worker is. */
  kind(ticketId: string): Kind {
    return this.#worker(ticketId)
  }

  /**
   * A ticket's worker: of one the Router accepted, a conversation the person began with it themselves, or the check
   * of what they wrote of a machine. It works on the ticket's machine alone, with file and shell tools there and the
   * toolbox, and calls a subagent for one task at a time. It is told how its run stands with every result of a tool.
   * What it ends its run with is its result (`#answered`); what it must ask the person, it asks with `ask_human`.
   *
   * What it is told is in the order of how seldom it changes: who a worker is and what it works with, and how it uses
   * memory, which are the same for every worker; the skills there are; then what is known of the person and of the
   * machine it works on. A worker whose ticket has just begun so reads what the one before it read, as far as the
   * two are told the same.
   */
  #worker(ticketId: string): Kind {
    const { store, engine } = this.#tenant
    const execution = store.tickets.get(ticketId)?.execution
    const place = execution?.machine ? { machine: execution.machine, folder: execution.folder } : undefined
    const checks = checkedMachine(store.triggers.get(store.tickets.get(ticketId)?.origin.triggerId ?? ''))
    const memory = this.#options.memory?.()
    const recall = memory && { call: (tool: string, args: Record<string, unknown>) => memory.call(tool, args), record: (id: string) => memory.store.record(id, true)?.record }
    const assets = memory && this.#options.assets
    // Reuse the snapshot across tool calls. Reopening a worker obtains a fresh one.
    let runtime: Promise<string | undefined> | undefined
    return {
      sections: [{ key: 'worker', render: () => WORKER_PROMPT }, ...(memory ? [memory.usage()] : []), 'skills', ...(memory?.sections() ?? []),
        // A check is told what the person wrote as it is now, and not what an earlier check found of what they wrote then.
        ...(checks ? this.#check(checks) : place && place.machine !== CLOUD ? this.#machine(place.machine) : []),
        ...(!checks && place ? [{ key: 'runtime', render: () => runtime ??= this.#options.machines.runtimeNote(place, this.#tenant.lifetime) }] : [])],
      tools: workerTools(!!memory, assets?.sources),
      crew: subagent,
      ...(this.#options.commandDeadline ? { commandDeadline: () => this.#options.commandDeadline?.(ticketId) } : {}),
      meter: true,
      ...(this.#options.permit ? { permit: this.#options.permit(ticketId) } : {}),
      call: (tool, args, signal) => {
        if (tool === DELIVER) return this.#hand(ticketId, args)
        if (tool === 'read_ticket' && args.ticket_id === 'current') {
          const context = signal ? withAbortSignal(signal, CONTEXT) : CONTEXT
          return this.#agents.read(ticketId, harness => readOutputs(harness, args, context))
        }
        if (tool === 'memory_search' && assets && args.source !== undefined && args.source !== 'local') {
          const lifetime = this.#tenant.lifetime
          return assets.read(args, signal ? AbortSignal.any([signal, lifetime]) : lifetime)
        }
        return this.#tenant.run(() => store.atomic(() => workerCall({ engine, repo: store,
          told: (ticket, report) => void this.#told(ticket, report), ...(recall ? { recall } : {}),
          machines: (name) => this.#options.machines.told(name), delivered: (id) => this.#options.uploads.delivered(id) }, ticketId, tool, args)))
      },
      // The end of a ticket lets go of what its worker never read: that is decided anew with the next pass.
      settled: (text) => this.#record(() => this.#answered(ticketId, text), true),
      paused: (turns, said) => this.#record(() => this.#paused(ticketId, PAUSED(turns, said.trim()))),
      ...(place ? { location: place } : {}),
      failed: (error) => this.#record(() => { if (runningAssignmentOf(store.tickets.get(ticketId))) this.#failed(ticketId, FAILED.broken(error)) }),
      ...(this.#options.activity ? { activity: (activity: Activity) => this.#options.activity!(ticketId, activity) } : {}),
      team: (members) => void this.#tenant.run(() => store.atomic(() => store.set(KV.executor.team(ticketId), members))).then(() => this.#options.changed?.(), this.#report),
    }
  }

  /**
   * Hands the person a file for a ticket's worker: the file is read where it is, on the ticket's
   * machine or another of the person's that the worker names, and kept on the service's side as it is at that moment.
   * It goes with what the worker tells the person next (`#told`). Reading asks nobody: only what is written on a
   * machine of the person's waits for their word.
   * @returns what the worker reads of it: the file's name, its bytes, and the id it is kept under.
   * @throws Refused, in words for the worker, when there is no such file to hand over.
   */
  async #hand(ticketId: string, args: Record<string, unknown>): Promise<{ delivered: string; bytes: number; id: string }> {
    const { machines, uploads } = this.#options, home = this.#tenant.store.tickets.get(ticketId)?.execution
    const path = typeof args.path === 'string' ? args.path.trim() : ''
    if (!path) throw new Refused('path must be a non-empty string')
    const named = typeof args.machine === 'string' && args.machine.trim() ? args.machine.trim() : home?.machine ?? ''
    const place = named === home?.machine ? home : machines.places().find((other) => other.machine === named)
    if (!place?.machine) throw new Refused(`There is no machine ${named}. The machines: ${machines.places().map((other) => other.machine).join(', ') || 'none'}.`)
    const { machine } = place
    if (!machines.connected(machine)) throw new Refused(`Machine ${machine} is not connected now: the file cannot be read there. It stays at ${machine}:${path}.`)
    const asked = uploads.turn()
    try {
      const file = await this.#reads.made({ machine, folder: place.folder }, path, CONTEXT)
      try {
        if (file.size > BYTES) throw new Refused(`${file.path} is ${sized(file.size)}: a file handed to the person has at most ${BYTES / 1024 ** 2} MB. It stays on ${machine}.`)
        const pieces = async function* () {
          for (let offset = 0; offset < file.size;) {
            const bytes = await file.read(offset, file.size - offset)
            // A file that got shorter meanwhile is not kept short.
            if (!bytes.length) throw new Refused(`${file.path} changed while it was read. Hand it over again once it is written.`)
            offset += bytes.length
            yield bytes
          }
        }
        const kept = await uploads.deliver(ticketId, { machine, path: file.path }, file.name, pieces(), asked)
        if (!kept) throw new Refused(`${HANDED} files go with your next message to the person already: no more are taken before it.`)
        return { delivered: kept.name, bytes: kept.size, id: kept.id }
      } finally {
        await file.close().catch(() => {})
      }
    } catch (error) {
      if (!(error instanceof NoFile)) throw error
      throw new Refused(error.code === 'not_found' ? `There is no file ${path} on ${machine}.` : error.code === 'is_directory' ? `${path} on ${machine} is a folder: one file is handed over at a time.`
        : `Machine ${machine} did not give ${path} (${error.code ?? 'no file'}).`)
    }
  }

  /** Does `work` in a transaction of the tenant's, after the fact; with `pass`, what it queued for a fresh decision is decided at once. */
  #record(work: () => void, pass = false): void {
    void this.#tenant.run(() => this.#tenant.store.atomic(work)).catch(this.#report).finally(() => { if (pass) this.#tenant.passes.request() })
  }

  /**
   * Tells of a report on a ticket, inside the transaction that records it, and returns who reads it: the person, in
   * the ticket's own conversation when they talk to its worker there, else where the ticket was started; or no one.
   */
  #told(ticket: Ticket, report: Pick<WorkerReport, 'state' | 'summary' | 'question' | 'answers' | 'askedBy'>): 'person' | 'internal_only' {
    // The files the worker handed over for this are read with it in the ticket's conversation: they go with no line of the chat.
    if (direct(this.#tenant.store, ticket, report)) return (this.#options.uploads.handed(ticket.id), 'person')
    return this.#send(ticket, report) ? 'person' : 'internal_only'
  }

  /**
   * Sends the person what a report says, in the report's own words: the question it asks, its answer to a message of
   * theirs, the result, or what keeps the work from going on. Progress, and an end with nothing to do, are sent to
   * nobody; neither is what the Engine's rules refuse, as a problem the person wrote past meanwhile. The files the
   * worker handed over since it last told them something go with it, as files of that line of the chat. The Router,
   * which does not see what workers say, is left a line of it in its conversation, with the files' names: what the
   * person writes next may point at it.
   */
  #send(ticket: Ticket, report: Pick<WorkerReport, 'state' | 'summary' | 'question' | 'answers'>): boolean {
    const ticketId = ticket.id, asked = report.question ? ticket.attention : undefined
    const request: ReplyRequest | undefined = asked ? { purpose: 'attention', ticketId, question: asked.question, text: asked.question }
      : report.answers ? { purpose: 'answer', ticketId, triggerId: report.answers, text: report.summary }
      : report.state === 'ready' ? { purpose: 'result', ticketId, text: report.summary }
      : report.state === 'blocked' || report.state === 'failed' ? { purpose: 'problem', ticketId, text: report.summary }
      : undefined
    if (!request) return false
    try {
      const sent = this.#tenant.engine.reply(request)
      const kind = asked ? 'question' : report.answers ? 'answer' : report.state === 'ready' ? 'result' : report.state
      const files = this.#options.uploads.handed(ticketId, sent.id)
      if (!sent.reused) this.#tenant.effects.enqueue('notice', sent.id, { text: told(ticketId, kind, request.text, files.map((file) => file.name)) })
      return true
    } catch (error) {
      if (error instanceof UserError) return false
      throw error
    }
  }

  /**
   * A ticket's worker ended its run: what it last said is the ticket's result, as it stands, and
   * ends the ticket. The person reads it in the ticket's conversation, or is sent it; a check of a machine's
   * description keeps it with the machine. A run that ended on a question for the person says nothing more, and one
   * that ended without a word ends the ticket all the same, which the person is told.
   */
  #answered(ticketId: string, said: string): void {
    const { store, engine } = this.#tenant
    const ticket = store.tickets.get(ticketId)
    const assignment = ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined
    if (!ticket || !assignment) return
    engine.turnEnded(ticketId, assignment.id)
    if (handedOff(ticket)) return
    const report = { state: 'ready' as const, summary: said.trim() || WORDLESS }
    const ended = engine.report(ticketId, report)
    if (said.trim()) this.#found(ended, report)
    this.#told(ended, report)
  }

  /**
   * The run of a ticket's worker took as many steps as a run may: nothing failed, so the person is
   * asked whether it is to go on, as with a question of the worker's own. Their answer starts its next run.
   */
  #paused(ticketId: string, text: string): void {
    const { store, engine } = this.#tenant
    if (!runningAssignmentOf(store.tickets.get(ticketId))) return
    const report = { state: 'progress' as const, summary: text, question: text }
    this.#told(engine.report(ticketId, report), report)
  }

  /** Records a `failed` report on the ticket, which then waits for the person, and tells of it as of a worker's own. */
  #failed(ticketId: string, summary: string): void {
    const { store, engine } = this.#tenant, report = { state: 'failed' as const, summary }
    store.atomic(() => { this.#told(engine.report(ticketId, report), report) })
  }

  /** The ticket, while it is open and the Assignment runs it. */
  #running(ticketId: string, assignmentId: string): Ticket | undefined {
    const ticket = this.#tenant.store.tickets.get(ticketId)
    return ticket && liveTicket(ticket) && runningAssignment(ticket)?.id === assignmentId ? ticket : undefined
  }

  get #agents(): Agents {
    return this.#options.agents()
  }

  readonly #report = (error: unknown): void => {
    if (!(error instanceof UserError || error instanceof Refused)) this.#options.report?.(error)
  }
}

const runningAssignmentOf = (ticket: Ticket | undefined): Assignment | undefined => (ticket && liveTicket(ticket) ? runningAssignment(ticket) : undefined)
