import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context'
import type { Models } from '@earendil-works/pi-ai/models'
import { fitImage } from '@earendil-works/pi-durable/images/fit'
import { imageLimits, type ImageProcessor } from '@earendil-works/pi-durable/tools'
import { rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { KV } from '../kv.ts'
import { key, latestReport, liveTicket, type Policy, type Ticket } from '../core/index.ts'
import type { Minds } from '../llm.ts'
import { type Activity, Agents, type AgentsOptions, type Member } from './agents.ts'
import { removed, ticketState, type TicketState } from './cards.ts'
import { DeviceChecks } from './checks.ts'
import { isRooted, joinPath } from './locations.ts'
import { CLOUD, Machines, type MachinesOptions } from './machines.ts'
import { type Ask, DECISION, Decision, type Folder, Permits } from './permits.ts'
import { LocalExecutor } from './executor.ts'
import type { Assets } from '../memory/assets.ts'
import { Memory } from '../memory/memory.ts'
import { Skills } from '../skills.ts'
import { ReplyFeedback } from './feedback.ts'
import { Files, NoFile } from './files.ts'
import { projectOf, Projects, session as teamSession } from '../project/projects.ts'
import { type TranscriptPage, transcriptImage, transcriptPage, type TranscriptQuery } from './transcript.ts'
import type { Home } from './home.ts'
import { Router, ROUTER } from './router.ts'
import { Tenant } from './tenant.ts'
import { explorationOf, quotedPreview } from './quote.ts'
import { Terminal } from './terminal.ts'
import { Refused } from './tools.ts'
import { attached, Uploads } from './uploads.ts'
import { Usage } from './usage.ts'

/**
 * What whoever shows the tenant to its person is told: the chat or the tickets changed, a project's chat or tree did,
 * an agent did something, or the tenant is now at work on another pod, which is where to ask from now on.
 */
export type Notice =
  | { type: 'changed' }
  | { type: 'machines' }
  | { type: 'project'; project: string }
  | { type: 'moved' }
  | ({ type: 'activity'; session: string } & Partial<Activity>)

export type CellOptions = {
  /** The tenant's directory in the data directory the pods share. */
  home: Home
  /** Compatibility with the earlier Router that could deliver free-form replies. */
  routerDirect?: boolean
  localRecall?: boolean
  assets?: Assets
  /** How the models are reached, and which one thinks where. */
  models: Models
  minds: Minds
  notify: (notice: Notice) => void
  machines: MachinesOptions
  /** Workers that may be at work at once. */
  workers?: number
  /** Subagents one worker may have. */
  subagents?: number
  /** What bounds workers and their subagents, where the deployment's own do not: the seconds of a command, the steps of a run. */
  limits?: AgentsOptions['limits']
  /** What workers and their subagents have beyond the tools of their machine. */
  toolbox?: AgentsOptions['toolbox']
  /** The deployment's skills: a folder of folders, each with a `SKILL.md`. The person's own are in their directory. */
  skills?: string
  /** The dollars the person's use of the models may cost in a day: one who spent them starts no new work that day. Without it, any. */
  budget?: number
  /** The tenant's Policy, when it is not the one of a person alone with their assistant. */
  policy?: () => Policy
  report?: (error: unknown) => void
}

/**
 * What is known of a machine of the person's, as their page shows it: what they ask of whoever works there, its folders
 * in one list, and since when they are as they are (`settledAt`; none before the person settled the machine); what an
 * agent found when it looked at the machine, and the status of the last background inspection.
 */
export type MachineNotes = { requirements: string; folders: Folder[]; settledAt?: string; found?: string; foundAt?: string; check?: { working: boolean; failed?: true } }
/** What the person settles of a machine of theirs on their page: the folder work starts in, its other folders, and what they ask of whoever works there. */
export type MachineSettings = { folder?: string; folders?: { path: string; note: string; write: boolean }[]; requirements?: string }

/**
 * A ticket as the person sees it: `parents` are the earlier tickets it builds on, `team` holds its worker's
 * subagents, where each works, and which are at work. `away` is one whose machine is not
 * connected now, so that its work waits. `asks` are the steps
 * of its agents that wait for the person's word before they write on a machine of theirs.
 */
export type TicketView = { id: string; title: string; origin: string; current?: string; state: TicketState; summary: string; question?: string; createdAt: string; updatedAt: string; working: boolean;
  followUp?: { id: string; count: number; question: string; at: string; answer?: string };
  memoryProposal?: true; memoryIssue?: 'missing' | 'stale'; machine?: string; away?: true; parents?: string[]; team: Member[]; asks?: Ask[] }

/**
 * A tenant at work on this pod: its Engine, its agents (the Router, and for each ticket a worker with its subagents,
 * each in a durable harness of its own), its projects, each with a team in a harness of its own, its machines, its
 * memory, and the person's chat. It is what the prototype's Runtime wires together, for one tenant. The agents' loops run here; what they do to files and with commands happens on the
 * person's machines.
 */
export class Cell {
  readonly tenant: Tenant
  readonly terminal: Terminal
  readonly agents: Agents
  readonly executor: LocalExecutor
  readonly machines: Machines
  readonly checks: DeviceChecks
  readonly memory: Memory
  readonly skills: Skills
  /** The files of the person's machines, for the person. */
  readonly files: Files
  /** The files the person sends with their messages. */
  readonly uploads: Uploads
  readonly feedback: ReplyFeedback
  /** The person's projects, each with its team. */
  readonly projects: Projects
  /** What the models cost the person, day by day. */
  readonly usage: Usage
  /** The person's word on what agents write on their machines. */
  readonly permits: Permits
  #images: ImageProcessor | undefined
  readonly #home: Home
  readonly #deleteSummary: Assets['deleteSummary']
  /** What needs the tenant here beside its agents' work: a file on its way. */
  readonly #holds: { held: number }
  /** Keeps the tenant here, with its connections to the machines, until what is returned is called. */
  readonly hold: () => () => void
  /** When the tenant last had something under way, or was asked for. */
  #active = Date.now()

  /** Opens the tenant the pod just acquired, and goes on with the work it had under way. */
  static async open(options: CellOptions): Promise<Cell> {
    const report = options.report ?? (() => {})
    const machines = new Machines(options.home, options.machines)
    const skills = new Skills(options.home.skills, options.skills)
    // What is under way for the person themselves, or runs for a ticket beside its agents, and needs the tenant here.
    const holds = { held: 0 }
    const hold = () => {
      holds.held++
      let released = false
      return () => {
        if (released) return
        released = true
        holds.held--
        cell?.touch()
      }
    }
    let cell: Cell | undefined
    const changed = () => options.notify({ type: 'changed' })
    let terminal!: Terminal, router!: Router, executor!: LocalExecutor, memory!: Memory, uploads!: Uploads, projects!: Projects, usage!: Usage, permits!: Permits
    const state = (ticket: string) => options.home.ticket(ticket)
    // An image the person sent is shown to a worker whose model takes images, made to fit as the images it reads are.
    const { minds } = options, personal = minds.personalWorker ?? minds.worker, fit = options.toolbox?.images
    const imageFor = (mind: Minds['worker']) => {
      const model = options.models.getModel(mind.provider, mind.modelId)
      return fit && model?.input.includes('image') ? (bytes: Uint8Array, type: string) => fitImage(bytes, type, imageLimits(model), fit) : undefined
    }
    const agents = new Agents({
      state: (session) => (session === ROUTER ? options.home.router : state(session)), models: options.models, machines: machines, report,
      minds: { of: (session) => (session === ROUTER ? minds.router : personal), subagent: minds.subagent },
      ...(options.subagents ? { subagents: options.subagents } : {}), ...(options.limits ? { limits: options.limits } : {}), ...(options.toolbox ? { toolbox: options.toolbox } : {}), skills,
      // A ticket whose work rests is read into memory; the Router's conversation is not. None of its steps waits for the person any more.
      rested: (session) => {
        permits.clear(session)
        if (session !== ROUTER && !terminal.deviceChecks.has(session)) {
          tenant.effects.kick()
          memory.rested(session)
        }
      },
      spent: (answer) => usage.add(answer),
      kind: (session) => (session === ROUTER ? router.kind() : tenant.store.tickets.get(session) ? executor.kind(session) : undefined),
    })
    const tell = (session: string) => (activity: Activity) => options.notify({ type: 'activity', session, ...activity })
    const tenant = Tenant.open(options.home.engine, (tenant) => {
      uploads = new Uploads({ db: tenant.store.db, dir: options.home.uploads, machines,
        image: imageFor(personal) })
      terminal = new Terminal(tenant, changed, uploads)
      usage = new Usage(tenant.store, options.budget)
      // A step that waits is a ticket's agent's, or one of a project's team.
      permits = new Permits({ tenant, machines, changed, signal: (session, task, allow) => {
        const project = projectOf(session)
        return project ? projects.signal(project, task, allow) : agents.signal(session, task, Decision, DECISION, { allow })
      } })
      memory = new Memory({ ...(options.assets?.profile ? { authority: options.assets.profile } : {}), localRecall: !!options.localRecall, path: options.home.memory, tenant, models: options.models, mind: minds.memory, spent: (answer) => usage.add(answer), state,
        working: (ticketId) => agents.working(ticketId), changed, report })
      router = new Router({ tenant, terminal, direct: !!options.routerDirect, agents: () => agents, machines: () => machines.places().map((place) => place.machine), memory: () => memory, activity: tell(ROUTER), report })
      executor = new LocalExecutor({ tenant, agents: () => agents, machines, uploads, memory: () => memory, over: () => usage.over(), permit: (ticket) => permits.of(ticket),
        ...(options.limits?.commandDeadline ? { commandDeadline: options.limits.commandDeadline } : {}),
        ...(options.assets ? { assets: options.assets } : {}),
        activity: (ticketId, activity) => tell(ticketId)(activity), changed, report,
        ...(options.workers ? { workers: options.workers } : {}) })
      return {
        assessor: router,
        executor,
        send: terminal.send,
        prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome),
        emit: (event) => {
          terminal.emit(event)
          if (event.type !== 'ticket.ended' || !terminal.deviceChecks.has(event.data.ticketId)) memory.emit(event)
        },
      }
    }, { report, ...(options.policy ? { policy: options.policy } : {}) })
    try {
      projects = new Projects({ db: tenant.store.db, home: options.home, models: options.models, minds, machines, uploads, permits, skills, report,
        ...(options.toolbox ? { toolbox: options.toolbox } : {}), ...(options.limits ? { limits: options.limits } : {}),
        profile: memory.profile(), over: () => usage.over(), spent: (answer, source, charge) => usage.add(answer, source === 'compaction' ? answer.responseId : undefined, charge),
        send: (ids) => tenant.run(() => tenant.store.atomic(() => uploads.send(ids))),
        changed: (project) => { cell?.touch(); options.notify({ type: 'project', project }) },
        activity: (project, activity) => tell(teamSession(project))(activity) })
      const checks = new DeviceChecks({ ...options, machines, tenant, usage, changed: () => options.notify({ type: 'machines' }) })
      cell = new Cell(tenant, { terminal, agents, executor, machines, checks, memory, skills, uploads, projects, usage, permits }, options.home, holds, hold, options.assets?.deleteSummary)
      cell.#images = fit
      await memory.open()
      // Do not restart an old inspection as an ordinary worker after upgrading.
      for (const id of terminal.deviceChecks) {
        const ticket = tenant.store.tickets.get(id)
        if (ticket && liveTicket(ticket) && !ticket.inputs.some(input => input.kind === 'trigger' && input.human)) {
          tenant.engine.stopTicket(id, 'Device inspection moved to the background')
        }
      }
      tenant.start()
      await executor.resume()
      // A team that was at work goes on from its last stored step, as the workers do.
      await projects.resume()
      // What is kept too long goes as the tenant comes: the tenant stays while its machines are asked to remove their copies.
      void uploads.sweep().catch((error: unknown) => { if (tenant.store.db.isOpen) report(error) }).finally(hold())
      return cell
    } catch (error) {
      await projects?.close().catch(() => {})
      await agents.close().catch(() => {})
      machines.close()
      await tenant.close()
      memory.close()
      throw error
    }
  }

  private constructor(tenant: Tenant, parts: Pick<Cell, 'terminal' | 'agents' | 'executor' | 'machines' | 'checks' | 'memory' | 'skills' | 'uploads' | 'projects' | 'usage' | 'permits'>, home: Home,
    holds: { held: number }, hold: () => () => void, deleteSummary?: Assets['deleteSummary']) {
    this.#deleteSummary = deleteSummary
    this.tenant = tenant
    this.terminal = parts.terminal
    this.agents = parts.agents
    this.executor = parts.executor
    this.machines = parts.machines
    this.checks = parts.checks
    this.memory = parts.memory
    this.skills = parts.skills
    this.files = new Files(parts.machines)
    this.uploads = parts.uploads
    this.feedback = new ReplyFeedback(tenant.store.db)
    this.projects = parts.projects
    this.usage = parts.usage
    this.permits = parts.permits
    this.#home = home
    this.#holds = holds
    this.hold = hold
  }

  /** Recent tickets, newest first, plus any older ones still waiting for approval. */
  tickets(recent = 200): TicketView[] {
    const issues = this.memory.store.failures(), candidates = this.memory.store.candidates()
    return this.tenant.store.tickets.list().filter(ticket => !this.terminal.deviceChecks.has(ticket.id)).filter((ticket, i) => i < recent || this.permits.waiting(ticket.id)).map((ticket) => {
      const view = this.#view(ticket), issue = issues.get(ticket.id)
      if (issue && !view.working) view.memoryIssue = issue
      if (!view.working && ticket.ended?.outcome === 'completed' && (candidates.get(ticket.id) ?? '') >= ticket.ended.at) view.memoryProposal = true
      return view
    })
  }

  /**
   * What a ticket's worker did: a page of its conversation, the person's conversation with it. It comes with what
   * they wrote that the worker has not taken into a step: what the ticket began with until its work shows, what waits
   * for the worker to be brought up, and what its conversation was given while it is busy. Undefined when there is no such ticket.
   */
  async transcript(ticketId: string, query: TranscriptQuery): Promise<TranscriptPage | undefined> {
    const { tickets, triggers } = this.tenant.store
    const ticket = tickets.get(ticketId)
    if (!ticket || this.terminal.deviceChecks.has(ticketId)) return undefined
    const person = (id: string) => {
      const trigger = triggers.get(id), files = attached(trigger)
      return trigger?.human ? { text: trigger.text, ...quotedPreview(trigger), ...(files.length ? { files } : {}) } : undefined
    }
    // What waits is read first, the conversation after: a message that moves on meanwhile is then read twice, and told once.
    const held = new Set(ticket.undelivered)
    const page = await this.agents.read(ticketId, async (harness) => transcriptPage(harness, await harness.root(CONTEXT), query, CONTEXT, person))
    const { queued = [], ...rest } = page ?? { items: [], more: false }
    const shown = new Set(rest.items.flatMap((item) => item.rows.flatMap((row) => (row.kind === 'request' && row.person ? row.person.id : []))))
    // What the ticket began with waits as well, while its work is under way and its worker's conversation has nothing to show yet.
    const unbegun = !rest.items.length && query.before === undefined && query.after === undefined && this.#view(ticket).state.startsWith('working') ? ticket.origin.triggerIds : []
    // The message that resumed the ticket is given with the note that it did, under the note's id.
    const ids = new Set([...unbegun, ...ticket.inputs.flatMap((input) => ((held.has(input.id) || queued.includes(input.id)) && 'triggerId' in input ? input.triggerId : []))])
    const waiting = [...ids].flatMap((id) => { const wrote = shown.has(id) ? undefined : person(id); return wrote ? [{ ...wrote, id, at: triggers.get(id)!.at }] : [] })
    // A file the worker names from its folder is named whole: one file is then one name, however the worker wrote it.
    const folder = ticket.execution?.folder
    const whole = (path: string) => (folder && isRooted(folder) && !isRooted(path) && !path.startsWith('~') ? joinPath(folder, path) : path)
    const replies = shown.size ? this.feedback.replies(ticketId, [...shown]) : new Map<string, string>()
    const items = rest.items.map((item) => ({ ...item, rows: item.rows.map((row) => {
      if (row.kind === 'call' && row.path) return { ...row, path: whole(row.path) }
      if (row.kind === 'request' && row.person) {
        const replyId = replies.get(row.person.id)
        if (replyId) return { ...row, person: { ...row.person, replyId } }
      }
      return row
    }) }))
    return { ...rest, items, ...(waiting.length ? { waiting } : {}) }
  }

  /** A snapshot for a personal turn, from its own history even if the original file has since changed. */
  async processImage(ticketId: string, entry: number, message: number, index: number, thumbnail: boolean) {
    if (!this.tenant.store.tickets.get(ticketId) || this.terminal.deviceChecks.has(ticketId)) return
    const image = await this.agents.read(ticketId, async harness => transcriptImage(await harness.root(CONTEXT), entry, message, index, CONTEXT))
    if (!image) return
    const bytes = Buffer.from(image.data, 'base64')
    if (thumbnail && this.#images) {
      const small = await this.#images.prepare(bytes, image.mimeType, { maxWidth: 256, maxHeight: 192, maxBytes: 192 * 1024 })
      if (small) return { bytes: Buffer.from(small.data, 'base64'), type: small.mimeType }
    }
    return { bytes, type: image.mimeType }
  }

  /** What is known of each of the person's machines, one that is not connected yet too: what they settled of it, and how the look at it stands. */
  described(): Record<string, MachineNotes> {
    const { machines } = this
    return Object.fromEntries(machines.devices().map(({ name }) => {
      const settled = machines.settled(name), found = machines.found(name)
      const check = this.checks.status(name)
      return [name, { requirements: settled?.requirements ?? '', folders: this.permits.folders(name, settled?.folders ?? []), ...(settled ? { settledAt: settled.at } : {}),
        ...(found ? { found: found.text, foundAt: found.at } : {}),
        ...(check ? { check } : {}) }]
    }))
  }

  /**
   * Settles a machine of the person's as they say on their page: the folder work starts in, its other folders, each
   * with what they say of it and whether agents write there without asking, and what they ask of whoever works there.
   * What is not given stays as it was; the folder work starts in, given alone, settles nothing else. Once the
   * machine's folders are other than an agent last saw them, one looks at the machine again.
   * @throws Refused for what a machine does not take: a folder that is no full path, or one to start in while it is not connected.
   */
  async settle(name: string, settings: MachineSettings): Promise<void> {
    const { machines, permits } = this, device = machines.devices().find((one) => one.name === name)
    if (!device) throw new Refused(`没有叫 ${name} 的设备`)
    const { folders, requirements } = settings, moved = settings.folder !== undefined && settings.folder.trim() !== device.folder && await machines.move(name, settings.folder) !== device.folder
    if (folders) await permits.set(name, { folders: folders.filter((folder) => folder.write).map((folder) => folder.path) })
    if (folders || requirements !== undefined || (moved && machines.settled(name))) {
      machines.settle(name, { ...(folders ? { folders: folders.map(({ path, note }) => ({ path, note })) } : {}), ...(requirements === undefined ? {} : { requirements }) }, moved)
    }
    this.checks.verify()
  }

  /** Removes a machine of the person's, with what was written of it and what its check found. */
  async removeMachine(name: string): Promise<void> {
    this.machines.remove(name)
    this.checks.cancel(name)
    try {
      await this.projects.removeDevice(name)
    } finally {
      await this.tenant.run(() => this.tenant.store.atomic(() => { this.tenant.store.delete(KV.machine.check(name)); this.permits.forget(name) }))
    }
  }

  /**
   * Removes a conversation of the person's own for good: its ticket with its
   * conversations and what memory kept of it, the messages it began with and was given with their files, and its lines
   * of the chat. Its work is stopped first. The folder the service made for it on the cloud's machine goes with
   * everything in it; what it made on a machine of the person's own stays there, in a folder that is theirs.
   * @throws NoFile when there is no such ticket, or the cloud's machine does not remove the folder: the ticket then stays, with its work stopped.
   */
  async removeSession(id: string): Promise<void> {
    const { store, engine } = this.tenant, ticket = store.tickets.get(id)
    if (!ticket) throw new NoFile(404, '没有这个会话')
    const release = this.hold()
    try {
      // Resolve the remote copy before stopping the ticket or destroying local recovery data.
      if (this.#deleteSummary) {
        try { await this.#deleteSummary(id, this.memory.store.record(id)?.record ?? '') }
        catch { throw new NoFile(502, '无法确认远端摘要已删除，本地会话已保留。请检查授权、连接或摘要冲突。') }
      }
      if (liveTicket(ticket)) await this.tenant.run(() => engine.stopTicket(id, 'The person removed it'))
      // Its conversations are no longer written once this resolves.
      await this.agents.stop(id)
      const { machine, folder, name } = ticket.execution ?? {}, start = this.machines.places().find((place) => place.machine === CLOUD)
      if (start && machine === CLOUD && name && folder === joinPath(start.folder, `../sessions/${name}`)) {
        const problem = await this.machines.at(start).remove(folder, { recursive: true, force: true }, CONTEXT)
          .then((result) => (result.ok ? undefined : result.error.message), (error: unknown) => (error instanceof Error ? error.message : String(error)))
        if (problem !== undefined) throw new NoFile(502, `云端环境没有删掉会话的文件夹：${problem}`)
      }
      const messages = [...new Set([...ticket.origin.triggerIds, ...ticket.inputs.flatMap((input) => (input.kind === 'trigger' ? input.triggerId : []))])]
      const files = messages.flatMap((message) => attached(store.triggers.get(message)).map((file) => file.id))
      for (const file of explorationOf(store.triggers.get(ticket.origin.triggerId))?.files ?? []) files.push(file.id)
      await this.tenant.run(() => store.atomic(() => {
        store.forget([id], messages)
        this.terminal.drop(id, messages)
        this.feedback.forget('ticket:' + id)
        this.uploads.forget(files)
        this.uploads.dropped(id)
        // The Router's conversation still holds what was said of it: it is told that the ticket is no more.
        this.tenant.effects.enqueue('notice', key('removed', id), { text: removed(id) })
      }))
      this.memory.forget([id])
      rmSync(dirname(this.#home.ticket(id)), { recursive: true, force: true })
      this.terminal.touch()
      void this.uploads.sweep().catch(() => {}).finally(this.hold())
    } finally {
      release()
    }
  }

  /**
   * Removes a project for good, with its team and everything in its folder on the cloud's machine. Its work is stopped first.
   * @throws NoFile when there is no such project, or the cloud's machine does not remove the folder: the project then stays, with its work stopped.
   */
  async removeProject(id: string): Promise<void> {
    const release = this.hold()
    try {
      await this.projects.remove(id)
      this.feedback.forget('project:' + id)
      // The copies of the files that went leave the cloud's machine too.
      void this.uploads.sweep().catch(() => {}).finally(this.hold())
    } finally {
      release()
    }
  }

  /** Someone asked for the tenant just now: it stays for a moment, so that what they do next finds it. */
  touch(): void {
    this.#active = Date.now()
  }

  /** Milliseconds since the tenant last had something under way or was asked for. One that rests long enough is released. */
  idle(): number {
    if (this.busy) this.#active = Date.now()
    return Date.now() - this.#active
  }

  /** Whether the tenant has something under way: an agent or a subagent at work or waiting to try again, a project's team at work, an Eval, an effect that waits, memory's too, or something held for the person. */
  get busy(): boolean {
    const { store, effects } = this.tenant
    return this.#holds.held > 0 || this.checks.busy || this.agents.sessions.length > 0 || this.projects.working || store.threads.active().length > 0
      || (['assessment', 'notice', 'launch', 'delivery', 'reply', 'memorize', 'consolidate'] as const).some((kind) => effects.pending(kind))
  }

  /** Closes the tenant: what its agents had under way stays as it is stored, for the pod that opens it next. */
  async close(): Promise<void> {
    await this.checks.close()
    await this.projects.close()
    await this.agents.close()
    this.machines.close()
    await this.tenant.close()
    this.memory.close()
  }

  #view(ticket: Ticket): TicketView {
    const machine = ticket.execution?.machine, asks = this.permits.asks(ticket.id)
    const inputs = ticket.inputs.filter(input => input.kind === 'trigger').filter(input => input.human && !input.context)
    const current = inputs.at(-1)?.triggerId
    const followUp = this.terminal.followUp(ticket, inputs)
    return { id: ticket.id, title: ticket.title, origin: ticket.origin.triggerId, ...(current ? { current } : {}), ...(followUp ? { followUp } : {}),
      state: ticketState(ticket), summary: latestReport(ticket)?.summary ?? '',
      ...(ticket.attention ? { question: ticket.attention.question } : {}), createdAt: ticket.createdAt, updatedAt: ticket.updatedAt,
      working: this.agents.working(ticket.id), ...(machine ? { machine } : {}),
      ...(machine && machine !== CLOUD && liveTicket(ticket) && !this.machines.connected(machine) ? { away: true as const } : {}),
      ...(ticket.execution?.references?.length ? { parents: ticket.execution.references } : {}), team: this.executor.team(ticket.id), ...(asks.length ? { asks } : {}) }
  }
}
