/**
 * A project's team at work on this pod: one durable harness over the project's file. Its root conversation is the
 * lead; each member is a conversation of its own that stays; one more never runs and holds the chat. As a session of
 * p2 has its agent and the agent's subagents, without anything above: the person talks to the lead, or to a member.
 *
 * What the team does goes through `request` (board.ts): one of them is asked, and its run's last words are the
 * answer. This host follows every request until its run ends, and then records the answer in one commit: the line of
 * the chat, how the request stands, and for a task the lead gave, the report that starts the lead's next turn. A
 * request that settles is recorded once, whichever pod sees it: the commit looks at whether it is still followed.
 */
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context'
import { type AssistantMessage, withClientIdentity } from '@earendil-works/pi-ai'
import type { Models } from '@earendil-works/pi-ai/models'
import { type AgentChange, type Conversation, type ConversationId, createRegistry, defineExtension, GenerationTask, Harness, hook, LiveDoc, type PromptInput, type PromptSection, section, type SettledSubmissionRecord,
  type SubmissionId, type TaskGraph, type TaskId, type ToolRegistration, ToolTask, type Tx } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { exactEdit } from '../tools/edit.ts'
import { createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools'
import { activityOf } from '../cell/activity.ts'
import type { Activity } from '../cell/agents.ts'
import { NoFile } from '../cell/files.ts'
import { type Location, locationText, type Place } from '../cell/locations.ts'
import { CLOUD, type Machines, notesOf } from '../cell/machines.ts'
import { DECISION, Decision, gate, type Permit, WRITERS } from '../cell/permits.ts'
import { EvidenceStore, type Evidence } from './evidence.ts'
import type { DocumentStore } from './notebook.ts'
import { type TranscriptPage, transcriptPage, type TranscriptQuery } from '../cell/transcript.ts'
import type { Copy, Upload } from '../cell/uploads.ts'
import type { Mind } from '../llm.ts'
import { LEAD_PROMPT, MEMBER_PROMPT } from '../prompts.ts'
import type { Skills } from '../skills.ts'
import { bash } from '../tools/bash.ts'
import type { Toolbox } from '../tools/index.ts'
import { activeRequests, Board, type BoardState, combined, Contact, halt, LEAD, LIMITS, LINE, type Line, made, type Member, nameOf, type Node, noted, PERSON, questionOf, Refused, releaseUnused, request, retire, rouse, said, stands, type Station, write } from './board.ts'
import { authorized, enroll, evidenceImpact, leadTools, memberName, memberTools, placed, sourceAccess, unavailableSnapshots, validSource, type TeamHost } from './team.ts'
import { historyTools } from './history.ts'
import { HistorySearch } from './history-search.ts'

/** Steps one run of the lead or of a member takes: a run that takes as many ends without an answer, and its conversation keeps what it did. */
export const TURNS = 200
/** Answers whose lines are remembered, so that one answer is told once. */
const VOICED = 32
/** Characters of a member's brief the other members are told. */
const ABOUT = 180
const excerpt = (text: string) => [...text].length > ABOUT ? [...text].slice(0, ABOUT).join('') + '…' : text

/** A project as its team needs it: what it is called, and its folder on the cloud's machine. */
export type About = { id: string; name: string; folder: string }

export type TeamOptions = {
  project: () => About
  /** The file that holds the team's conversations. */
  state: string
  models: Models
  minds: { lead: Mind; member: Mind }
  machines: Machines
  /** The machines the project's members work on, the cloud's first, each with the project's folder there. */
  places: () => (Place & Station)[]
  /** The project's document. */
  document: DocumentStore
  /** What is told of the person, as the Router is told it. */
  profile?: { key: string; render: () => string | undefined }
  /** Why no work starts for the person now: they spent what a day may cost. */
  over: () => string | undefined
  /** Puts files the person sent on a machine; answers where each is there. */
  upload: (id: string) => Upload & { path: string }
  place: (files: readonly Upload[], machine: string) => Promise<Copy[]>
  /** The person's word on what members write on a machine of the person's own. */
  permit?: Permit
  toolbox?: Toolbox
  skills?: Skills
  /** The seconds a command has that the model gives no time, and the steps one run takes, where they are not the deployment's own. */
  limits?: { seconds?: number; turns?: number }
  spent?: (answer: AssistantMessage, source: 'generation' | 'compaction') => void
  /** The chat or the tree changed. */
  changed: (board: Readonly<BoardState>) => void
  /** The team has work under way, or rests. */
  working: (working: boolean) => void
  activity?: (activity: Activity) => void
  report?: (error: unknown) => void
}

/** A line of the chat with its id: the lines of a project are in the order of their ids. */
export type Shown = Line & { id: number }
/** A team as the person sees it: its requests, its members, who of them has something under way, and how many requests it made on its own of how many it may. */
export type TeamView = { evidence: (Omit<Evidence, 'grant'> & { available: boolean })[]; archived: string[]; nodes: Record<string, Node>; members: (Omit<Member, 'conversation' | 'grant'> & { name: string; unavailable?: boolean })[]; busy: string[]; reporting?: string[]; requests: number; limit: number; working: boolean }

const failure = (settled: SettledSubmissionRecord, turns: number): string => {
  if (settled.status !== 'unanswered') return settled.status
  if (settled.reason === 'turn_limit') return `its run took ${turns} steps, as many as one run takes, without coming to an answer`
  const detail = settled.detail == null ? '' : typeof settled.detail === 'string' ? settled.detail : JSON.stringify(settled.detail)
  return `its run ended without an answer (${settled.reason}${detail ? `: ${detail.slice(0, 500)}` : ''})`
}

export class Team {
  readonly #options: TeamOptions
  readonly #harness: Harness
  readonly #root: Conversation
  #board: Readonly<BoardState>
  /** The submissions that are followed here. */
  readonly #following = new Set<string>()
  readonly #watches: { stop: () => Promise<unknown> }[] = []
  readonly #contacts = new Map<string, () => void>()
  #working = false
  #closed = false
  /** What the team's tools ask of this host: the person's own writes of a member ask the same. */
  readonly #host: TeamHost
  readonly #history: HistorySearch
  readonly #uses = new Map<TaskId, { agent: string; station: Station }>()

  private constructor(options: TeamOptions, harness: Harness, root: Conversation, board: Readonly<BoardState>, host: TeamHost, history: HistorySearch) {
    this.#history = history
    this.#options = options
    this.#harness = harness
    this.#root = root
    this.#board = board
    this.#host = host
  }

  /** Opens the project's harness, sets the team up as the deployment is now, and goes on with what a pod before this one left under way. */
  static async open(options: TeamOptions): Promise<Team> {
    const { models, minds, machines, toolbox, skills, permit, spent } = options, report = options.report ?? (() => {}), turns = options.limits?.turns ?? TURNS
    const account = (message: AssistantMessage, source: 'generation' | 'compaction') => {
      try { spent?.(message, source) } catch (error) { report(error) }
    }
    // pi 1.10 streams generations, but its compactor calls completeSimple outside GenerationTask.
    // Use pi's forwarding view so installing this meter never changes the catalogue shared by tenants.
    const scoped = withClientIdentity(models, {})
    scoped.completeSimple = async (model, context, options) => {
      const message = await models.completeSimple(model, context, options)
      if (!options?.signal?.aborted) account(message, 'compaction')
      return message
    }
    let team: Team | undefined
    const board = (): Readonly<BoardState> | undefined => (team ? team.#board : undefined)
    /** Who a conversation is: a member by its name, the lead otherwise. */
    const who = (conversation: ConversationId): string => Object.entries(board()?.members ?? {}).find(([, member]) => member.conversation === conversation)?.[0] ?? LEAD
    const where = (conversation: ConversationId): Station | undefined => {
      if (team && conversation === team.#root.id) return { machine: CLOUD, folder: options.project().folder }
      const member = board()?.members[who(conversation)]
      if (member && authorized(host, member)) return { machine: member.machine, folder: member.inputFolder ?? member.folder, ...(member.grant ? { grant: member.grant } : {}) }
    }
    const model = (mind: Mind) => ({ model: { provider: mind.provider, modelId: mind.modelId }, thinkingLevel: mind.thinking, maxTurns: turns })
    const read = createReadTool(toolbox?.images ? { images: toolbox.images } : {}) as ToolRegistration
    const host: TeamHost = {
      lead: () => team!.#root.id,
      member: once => ({ ...model(minds.member), tools: once ? independent : working, instructions: MEMBER_PROMPT }),
      places: options.places,
      responding: async (conversation, signal) => {
        const location = where(conversation)
        return !!location && (location.machine === CLOUD || machines.responding(location, signal))
      },
      reachable: (machine) => machines.reachable(machine),
      prepare: async (location) => {
        const made = await machines.at(location).createDir(location.folder, { recursive: true }, CONTEXT)
        if (!made.ok) throw new Refused(`The project's folder could not be made on ${location.machine}: ${made.error.message}`)
      },
      over: options.over,
      document: options.document,
      evidence: new EvidenceStore(options.state, machines),
      list: async (path, context) => {
        const listed = await machines.at({ machine: CLOUD, folder: options.project().folder }).listDir(path, context)
        if (!listed.ok) throw new Refused(`${path}: ${listed.error.message}`)
        return listed.value.map(({ name, kind, size }) => ({ name, kind, size })).sort((a, b) => (a.name < b.name ? -1 : 1))
      },
    }
    // What a member works with: the files and the shell of its machine, the toolbox, the skills, and the team's.
    const history = new HistorySearch()
    const shared = [read, ...historyTools(host.lead, history)]
    const working = [...shared, createWriteTool(), exactEdit(), bash(options.limits?.seconds), ...(toolbox?.tools ?? []), ...(skills ? [skills.tool()] : []), ...memberTools(host)] as ToolRegistration[]
    const independent = working.filter(tool => !['history_read', 'history_search', 'ask', 'answer'].includes(tool.name))
    // The lead reads what the work made, and does none of it.
    const management = leadTools(host), leading = [...shared, ...management]
    const shown = (args: Record<string, unknown>) => [args.command, args.path, args.query, args.url, args.to, args.name, args.member].find((value) => typeof value === 'string') as string | undefined
    const registry = createRegistry()
    const told = (key: string, render: (name: string) => string | undefined): PromptSection => section(key, (input) => (input.conversationId === board()?.log ? undefined : render(who(input.conversationId))))
    const skilled = skills?.section()
    // One bounded probe per machine per open team. No host/network details go to the lead or peers.
    const runtime = new Map<string, Promise<string | undefined>>()
    // pi renders sections in order for one PromptInput. Share that exact revision, never a
    // conversation-wide cache. A protocol or access change need not repeat unchanged notes.
    const notes = new WeakMap<PromptInput, string>()
    registry.install(defineExtension({ name: 'project', tools: [...working, ...management],
      // In the order of how seldom each changes.
      sections: [
        ...(options.profile ? [told(options.profile.key, name => board()?.members[name]?.once ? undefined : options.profile!.render())] : []),
        ...(skilled ? [section('skills', (input, context) => (who(input.conversationId) === LEAD ? undefined : skilled.render(input, context)))] : []),
        section('runtime', (input, context) => {
          if (who(input.conversationId) === LEAD) return undefined
          const place = where(input.conversationId)
          if (!place) return undefined
          const key = place.grant ?? place.machine
          let note = runtime.get(key)
          if (!note) {
            note = machines.runtimeNote(place, context.abortSignal)
            runtime.set(key, note)
          }
          return note
        }),
        section('project', async (input, context) => {
          const agent = who(input.conversationId)
          const { name } = options.project(), latest = options.document.read()
          const helper = board()?.members[agent]
          const scopes: string[] = []
          let revision = latest
          if (helper) {
            const live = await input.read.snapshot(LiveDoc, input.conversationId, context)
            const state = await input.read.snapshot(Board, context)
            if (!state) throw new Error('Missing project task records')
            const ids = activeRequests(state, live?.run?.inputs ?? [])
            // Freeze the scientific rule, never the user's current permissions.
            const primary = ids[0] ? state.nodes[ids[0]] : undefined, version = primary?.protocol
            if (typeof version === 'number' && version !== latest.protocolVersion) {
              revision = options.document.read(primary?.notesVersion ?? version)
              scopes.push(`Historical assignment ${ids[0]}. Current protocol v${latest.protocolVersion} applies to new work.`)
            }
            if (ids.length > 1) for (const id of ids) {
              const v = state.nodes[id]?.protocol ?? 0
              scopes.push(`Request ${id}: protocol v${v}` + (v === revision.protocolVersion ? ' (below)' : ' — ' + (options.document.read(v).protocol || '(none)')))
            }
          }
          const document = helper?.once ? '' : revision.text.trim()
          const missing = helper?.once ? 0 : unavailableSnapshots(host, revision, board()).length
          if (document) notes.set(input, "The project's document:\n\n" + document)
          return [`The project: ${name}. Its folder on each of its machines:`, ...options.places().flatMap((place) => {
            if (helper?.once && place.machine !== helper.machine) return []
            if (helper?.inputFolder) return [`- ${place.machine}:${helper.inputFolder} (assignment directory)`, ...(place.requirements ? [place.requirements] : [])]
            const notes = notesOf(place)
            return [`- ${locationText(place)}${place.about ? ` (${place.about})` : ''}`, ...(notes ? ['', notes, ''] : [])]
          }), '', `Study notes v${revision.version}. Protocol revision ${revision.protocolVersion}.`,
          ...scopes, ...(helper?.once ? [] : [`Finding status: ${revision.status}${revision.finding ? ` — ${revision.finding}` : ''}. Evidence for: ${revision.basis.length}, against: ${revision.against.length}.`]),
          ...(missing ? [`Recorded finding. Cited snapshots unavailable for review: ${missing}.`] : []),
          ...(latest.localOnly ? ['Device results are local references only. Do not send any files from personal devices.'] : []),
          ...(revision.protocol ? ['Constraints set by the person:', revision.protocol] : []),
          ...(!document && !helper?.once ? ["The project's document is not written yet."] : [])].join('\n')
        }),
        section('study_notes', input => notes.get(input)),
        told('team', (name) => {
          const members = Object.entries(board()?.members ?? {})
          if (name === LEAD) {
            return members.length ? ['The team\'s members:', ...members.flatMap(([member, entry]) => ['', `## ${member}`, `Works on ${entry.machine}${authorized(host, entry) ? '' : ' (access withdrawn)'}. Its brief, written by ${entry.by === 'lead' ? 'you' : 'the person'}:`, '', excerpt(entry.brief)])].join('\n')
              : 'The team has no members yet.'
          }
          const own = board()?.members[name], others = members.filter(([member]) => member !== name)
          if (!own) return undefined
          if (own.once) return `You are ${name}, a member of this project's team. You work on ${own.machine}:${own.inputFolder ?? own.folder}. This is a fresh one-shot conversation.\n${own.brief}`
          return [`You are ${name}, a member of this project's team. You work on ${locationText(own)}.`, '', `Your brief, written by the ${by(own.by)}:`, '', own.brief, '',
            ...(others.length ? ['The other members:', ...others.map(([member, { machine, brief }]) => `- ${member} (on ${machine}): ${[...brief.replace(/\s+/g, ' ')].slice(0, ABOUT).join('')}`)] : ['The team has no other member yet.'])].join('\n')
        }),
      ],
      hooks: [hook(ToolTask, { beforeTool: async (call, api, context) => {
        const { name } = call, args = (call.arguments ?? {}) as Record<string, unknown>, agent = who(api.conversationId), detail = shown(args)
        options.activity?.({ working: true, agent, ...(name ? { tool: name } : {}), ...(detail ? { detail: detail.replace(/\s+/g, ' ').slice(0, 160) } : {}) })
        const denied = () => {
          permit?.over(api.taskId)
          team!.#uses.delete(api.taskId)
          return { block: 'Project device access changed. This step did not run.' }
        }
        const own = where(api.conversationId)
        if (!own) return denied()
        if (['history_read', 'history_search', 'ask', 'answer'].includes(name) && board()?.members[agent]?.once) return { block: 'An independent one-shot helper works only with its own inputs.' }
        if (!WRITERS.has(name)) return
        if (!permit || own.machine === CLOUD) return
        // File policy uses the assignment cwd. A device grant covers the original project station.
        const member = board()?.members[agent]
        if (member?.conversation !== api.conversationId) return denied()
        const station = { ...own, folder: member.folder }
        team!.#uses.set(api.taskId, { agent, station })
        const decision = await gate(permit, () => ({ agent, place: own, tool: name, args }), api, context)
        if (!authorized(host, station)) return denied()
        if (decision && 'block' in decision) team!.#uses.delete(api.taskId)
        return decision
      }, afterTool: (_call, result, api) => {
        team!.#uses.delete(api.taskId)
        permit?.over(api.taskId)
        return result
      } }),
      // Every answer of a model is counted for the person, whichever of the team asked.
      ...(spent ? [hook(GenerationTask, { afterResponse: (message) => account(message, 'generation') })] : [])] }))
    const harness = await Harness.open(await openNodeSqliteStorage(options.state), {
      models: scoped, registry,
      // A request that waits behind a run that failed is taken up all the same: whoever asked waits for it.
      settings: { afterFailedRun: 'continue' },
      env: async (target) => {
        const place = where(target.conversationId)
        return place && machines.at(place)
      },
      onReport: (it) => report(new Error(`The harness of project ${options.project().id} reports ${it.kind}`, { cause: it.error })),
    }, CONTEXT)
    try {
      const lead: AgentChange = { ...model(minds.lead), tools: leading, instructions: LEAD_PROMPT, cwd: options.project().folder }
      const root = await harness.root(CONTEXT, { agent: lead })
      await root.configure(lead, CONTEXT)
      if (!(await harness.snapshot(Board, CONTEXT))?.log) {
        const log = await harness.createConversation({ ownership: { kind: 'ownerless' } }, CONTEXT)
        await harness.commit(async (tx) => { (await tx.doc(Board)).log ||= log.id }, CONTEXT)
      }
      const watch = (await harness.watchDoc(Board, CONTEXT))!
      team = new Team(options, harness, root, watch.value, host, history)
      // Reopened members inherit the current model and tools.
      for (const member of Object.values(watch.value.members)) await (await harness.conversation(member.conversation, CONTEXT))?.configure(host.member(member.once), CONTEXT)
      const graph = await harness.watchTaskGraph(CONTEXT)
      team.#watches.push(watch, graph)
      team.#attend(watch.value)
      team.#tasks(graph.value, true)
      watch.start(async (call) => { if (call.kind === 'value') team!.#attend(call.value) })
      graph.start(async (call) => { if (call.kind === 'value') team!.#tasks(call.value) })
      if (Object.values(watch.value.members).some(m => m.once)) {
        await harness.commit(async tx => releaseUnused(tx, await tx.doc(Board)), CONTEXT)
      }
      await team.reconsiderQueue()
      harness.resume()
      return team
    } catch (error) {
      await harness.close(CONTEXT).catch(() => {})
      history.close()
      throw error
    }
  }

  /** Whether the team has something under way: a run, a request that waits for one, or an answer still to be recorded. */
  get working(): boolean {
    return this.#working || Object.keys(this.#board.open).length > 0
  }

  /** The team as the person sees it now. */
  view(): TeamView {
    const board = this.#board
    const busy = new Set(Object.values(board.open).map((open) => (open.node ? board.nodes[open.node]?.to ?? LEAD : LEAD)))
    const members = Object.entries(board.members).map(([name, entry]) => {
      const { conversation: _, grant: __, ...member } = entry
      return { name, ...member, folder: member.inputFolder ?? member.folder, ...(authorized(this.#host, entry) ? {} : { unavailable: true }) }
    })
    const allowed = sourceAccess(this.#host)
    const evidence = Object.values(board.evidence ?? {}).map(item => {
      const { grant: _, sources, ...publicItem } = item
      const visible = allowed(item)
      return { ...publicItem, ...(visible && sources ? { sources } : {}), available: visible && !!item.sha256 }
    })
    const reporting = new Set<string>()
    for (const open of Object.values(board.open)) {
      const origin = questionOf(board, open.report)
      if (origin) reporting.add(origin)
    }
    return { nodes: board.nodes, evidence, ...(reporting.size ? { reporting: [...reporting] } : {}), archived: Object.keys(board.archived ?? {}).filter(name => !name.startsWith('@')), members, busy: [...busy], requests: board.requests, limit: LIMITS.requests, working: this.working }
  }

  /**
   * A page of the chat, oldest first: the lines after `after`, or the newest before `before`. `more` says whether
   * there are further lines in the direction asked.
   */
  async lines(query: { before?: number; after?: number } = {}, limit = 100): Promise<{ lines: Shown[]; more: boolean }> {
    const log = (await this.#harness.conversation(this.#board.log, CONTEXT))!
    type Id = NonNullable<Parameters<typeof log.entries>[0]['minEntryId']>
    const page = await log.entries(query.after !== undefined ? { minEntryId: (query.after + 1) as Id, order: 'ascending' }
      : { ...(query.before !== undefined ? { maxEntryId: (query.before - 1) as Id } : {}), order: 'descending' }, limit, undefined, CONTEXT)
    const lines = page.items.flatMap((entry) => (entry.kind === LINE ? [{ ...entry.data as Line, id: Number(entry.id) }] : []))
    return { lines: query.after !== undefined ? lines : lines.reverse(), more: page.next !== undefined }
  }

  /** The files the person sent in the chat. */
  async files(): Promise<Upload[]> {
    const log = (await this.#harness.conversation(this.#board.log, CONTEXT))!, files: Upload[] = []
    for (let cursor: Parameters<typeof log.entries>[2]; ;) {
      const page = await log.entries({ order: 'ascending' }, 500, cursor, CONTEXT)
      for (const entry of page.items) if (entry.kind === LINE && (entry.data as Line).type === 'ask') files.push(...((entry.data as { files?: Upload[] }).files ?? []))
      if (!(cursor = page.next)) return files
    }
  }

  /** What the lead, or a member, did: a page of its conversation. Undefined when there is no such member. */
  async transcript(of: string, query: TranscriptQuery): Promise<TranscriptPage | undefined> {
    // Historical routes resolve the actual submission, even if its member was removed and replaced.
    if (/^@t[1-9]\d*$/.test(of)) {
      const node = this.#board.nodes[of.slice(1)]
      if (!node) return
      const original = await this.#harness.commit(tx => tx.submission(node.submission), CONTEXT)
      const handle = original && await this.#harness.conversation(original.conversationId, CONTEXT)
      return handle && transcriptPage(this.#harness, handle, query, CONTEXT)
    }
    const member = Object.hasOwn(this.#board.members, of) ? this.#board.members[of] : this.#board.archived?.[of]
    const conversation = of === LEAD ? this.#root : member && await this.#harness.conversation(member.conversation, CONTEXT)
    return conversation && transcriptPage(this.#harness, conversation, query, CONTEXT)
  }

  /** Where the lead, or a member, works; undefined when there is no such member. */
  where(of: string): Location | undefined {
    const member = this.#board.members[of]
    return of === LEAD ? { machine: CLOUD, folder: this.#options.project().folder }
      : member && authorized(this.#host, member) ? { machine: member.machine, folder: member.inputFolder ?? member.folder } : undefined
  }

  checkRecipient(to: string): void {
    if (this.#board.members[to]?.once) throw new NoFile(409, '一次性成员仅接受负责人的一项派工')
    if (to !== LEAD && !this.#board.members[to]) throw new NoFile(404, `这个项目没有叫“${to}”的成员`)
    if (!this.where(to)) throw new NoFile(409, '成员的设备授权已失效，请在项目中授权设备并编辑成员确认工作位置')
  }

  /** The request a message of the person's became, when it was taken before: what it came with is then not taken again. */
  async asked(id: string, to: string = LEAD): Promise<string | undefined> {
    const member = this.#board.members[to]
    return to !== LEAD && !member ? undefined : this.#harness.commit(async (tx) => made(tx, await tx.doc(Board), member ? member.conversation : this.#root.id, `say:${id}`), CONTEXT)
  }

  /**
   * The person writes in the chat: to the lead, or to the member named. It reaches whoever it is for after the step
   * they are at, and starts their work when they rest. Once per `id`.
   * @returns the request it is.
   * @throws NoFile when there is no such member, or the person spent what a day may cost.
   */
  async say(message: { id: string; text: string; to?: string; files?: readonly Upload[] }): Promise<string> {
    const over = this.#options.over(), to = message.to ?? LEAD, member = this.#board.members[to]
    if (over) throw new NoFile(429, over)
    this.checkRecipient(to)
    const target = member ? (await this.#harness.conversation(member.conversation, CONTEXT))! : this.#root
    const files = message.files?.length ? message.files : undefined, machine = member?.machine ?? CLOUD
    const copies = files ? await this.#options.place(files, machine) : []
    // A direct message to a member stays direct. Only materials shared with the lead enter the evidence index.
    const sources = !member && files ? await Promise.all(files.map(f => this.#host.evidence.upload(this.#options.upload(f.id)))) : []
    const more = copies.length ? [`The person sent ${copies.length === 1 ? 'a file' : 'files'} with this, now on ${machine}:`, ...copies.map((one) => `- ${one.name}: ${one.path}`),
      ...sources.map(f => `Evidence ID ${f.id} (original upload): ${f.name}`)].join('\n') : undefined
    const id = await this.#harness.commit(async (tx) => {
      const board = await tx.doc(Board), requestId = `say:${message.id}`
      const current = board.members[to]
      if (member && (current?.conversation !== member.conversation || current.machine !== member.machine || current.grant !== member.grant ||
        !authorized(this.#host, current))) throw new NoFile(409, '成员的设备授权已失效')
      const before = await made(tx, board, target.id, requestId)
      if (before) return before
      // What the team does from here on is upon this word of the person's.
      board.requests = 0
      const { protocolVersion: protocol, version: notesVersion } = this.#options.document.read()
      const task = await request(tx, board, target, { from: PERSON, to, protocol, notesVersion, text: message.text, requestId, steer: true,
        mentioned: message.to === LEAD, ...(more ? { more } : {}), ...(files ? { files: [...files] } : {}) })
      for (const source of sources) {
        board.evidence ??= {}
        const version = 1 + Object.values(board.evidence).filter(e => e.machine === CLOUD && e.name === source.name).length
        board.evidence[source.id] = { ...source, version, author: PERSON, machine: CLOUD, task, used: [], at: Date.now(), protocol, method: '用户提供的原始附件' }
      }
      return task
    }, CONTEXT)
    if (member) await this.#harness.commit((tx) => rouse(tx, target.id), CONTEXT)
    return id
  }

  /** The archive stores conversation identity, never a new device grant. */
  async archive(name: string, restore: boolean): Promise<void> {
    if (name.startsWith('@') || Object.hasOwn(Object.prototype, name)) throw new NoFile(400, '一次性会话仅供回读')
    await this.#harness.commit(async tx => {
      const board = await tx.doc(Board)
      const from = restore ? board.archived : board.members, member = from?.[name]
      if (!member || !from || member.once) throw new NoFile(404, '没有这个常驻成员')
      if (restore && (board.members[name] || Object.keys(board.members).length >= LIMITS.members)) throw new NoFile(409, '成员重名或名额已满')
      if (Object.values(board.nodes).some(n => n.to === name && n.state === 'working')) throw new NoFile(409, '请先等成员完成或停止任务')
      board.archived ??= {}
      const target = restore ? board.members : board.archived
      target[name] = { ...member }
      delete from[name]
      await write(tx, board, { type: 'member', name, at: Date.now(), machine: member.machine, by: PERSON, change: restore ? 'restored' : 'archived' })
    }, CONTEXT)
    if (restore) {
      const member = (await this.#harness.snapshot(Board, CONTEXT))?.members[name]
      if (member) await (await this.#harness.conversation(member.conversation, CONTEXT))?.configure(this.#host.member(), CONTEXT)
    }
  }

  impact(id: string, offset = 0) {
    return evidenceImpact(this.#host, this.#board.evidence ?? {}, id, offset)
  }

  async result(id: string) {
    const item = this.#board.evidence?.[id]
    if (!item?.sha256 || !validSource(this.#host, item)) throw new NoFile(404, '成果不在这个项目、仅存于原机或授权已收回')
    const path = await this.#host.evidence.verify(item)
    if (!validSource(this.#host, item)) throw new NoFile(409, '设备授权已变更')
    return { name: item.name, path, size: item.size }
  }

  /** Durable withdraws queued inputs only. An already placed run finishes under its original protocol. */
  async reconsiderQueue(): Promise<void> {
    const state = await this.#harness.snapshot(Board, CONTEXT)
    if (!state) return
    const protocol = this.#host.document.read().protocolVersion
    for (const node of Object.values(state.nodes)) {
      if (node.state === 'working' && node.from === LEAD && node.protocol !== undefined && node.protocol !== protocol) {
        await this.#harness.abortSubmission(node.submission, CONTEXT)
      }
    }
  }

  /** Stop one worker's active and queued assignments. Detached external jobs need independent reconciliation. */
  async stopMember(name: string): Promise<void> {
    const target = this.#board.members[name]
    if (!target || !Object.hasOwn(this.#board.members, name)) throw new NoFile(404, '没有这个成员')
    await this.#harness.commit(async tx => {
      const board = await tx.doc(Board)
      if (board.members[name]?.conversation !== target.conversation) throw new NoFile(409, '成员已变化')
      await halt(tx, board, n => n.to === name, PERSON, name)
    }, CONTEXT)
    for (const [id, step] of this.#uses) if (step.agent === name) {
      this.#options.permit?.over(id)
      this.#uses.delete(id)
    }
    await (await this.#harness.conversation(target.conversation, CONTEXT))?.abort(CONTEXT, { background: true })
  }

  /** Stops the team, whatever it is doing: every request that was under way is stopped, and nothing more is told of them. */
  async stop(): Promise<void> {
    const members = await this.#members()
    await this.#harness.commit(async (tx) => {
      const board = await tx.doc(Board)
      await halt(tx, board, () => true, PERSON)
      board.open = {}
      await releaseUnused(tx, board)
    }, CONTEXT)
    await Promise.all([this.#root, ...members].map((conversation) => conversation.abort(CONTEXT, { background: true })))
  }

  /**
   * The person writes a member: a new one, or the brief of one there is, and where it works. It is theirs from then on.
   * @throws NoFile, in words for the person, for what a team does not take.
   */
  async enroll(given: string, brief: string, machine?: string): Promise<void> {
    const host = this.#host, board = this.#board, text = brief.trim()
    let name: string
    try {
      name = memberName(given)
    } catch {
      throw new NoFile(400, `成员名最多 ${LIMITS.name} 个字，不能以空格或 . 开头，不能含有 @ / \\ : * ? " < > |，也不能叫 ${LEAD} 或 ${PERSON}`)
    }
    const before = board.members[name], moves = machine !== undefined && machine !== before?.machine
    // What a team does not take, as the person reads it: the tools' own words are left for what changed meanwhile.
    const refused = !text ? '成员需要一份职责说明' : Buffer.byteLength(text) > LIMITS.brief ? `职责说明最多 ${LIMITS.brief} 字节（大约 ${Math.floor(LIMITS.brief / 3000)} 千个汉字）`
      : !before && Object.keys(board.members).length >= LIMITS.members ? `一个团队最多 ${LIMITS.members} 名成员`
      : moves && !host.places().some((place) => place.machine === machine) ? `这个项目没有叫“${machine}”的设备`
      : moves && !(await host.reachable(machine)) ? `设备“${machine}”现在没有连接，连上后再让成员在那里工作`
      : moves && before && Object.values(board.nodes).some((node) => node.state === 'working' && node.to === name) ? `“${name}”正在工作，停下来之后才能换设备` : undefined
    if (refused) throw new NoFile(409, refused)
    try {
      const location = await placed(host, before, machine, text)
      await this.#harness.commit((tx) => enroll(tx, host, { name, brief: text, location, by: 'person' }), CONTEXT)
    } catch (error) {
      throw error instanceof Refused ? new NoFile(409, error.message) : error
    }
  }

  /** The person takes a member out of the team: what it had under way is stopped. Its conversation stays in the project's file, and is read no more. */
  async dismiss(name: string): Promise<void> {
    const member = this.#board.members[name]
    if (!member) throw new NoFile(404, `这个项目没有叫“${name}”的成员`)
    await this.#harness.commit(async (tx) => {
      const board = await tx.doc(Board), left = board.members[name]
      if (!left) return
      await this.#interruptAssignments(tx, board, node => node.to === name, '成员已移出项目', name)
      delete board.members[name]
      await write(tx, board, { type: 'member', at: Date.now(), name, by: 'person', change: 'left', machine: left.machine })
    }, CONTEXT)
    await (await this.#harness.conversation(member.conversation, CONTEXT))?.abort(CONTEXT, { background: true })
  }

  /**
   * Tells a call of the team that waits for the person's word that word.
   * @returns false when the call no longer waits.
   */
  async signal(task: TaskId, allow: boolean): Promise<boolean> {
    // A stale approval must also wake the waiting step so it can finish as refused.
    const step = this.#uses.get(task)
    const valid = !allow || (!!step && authorized(this.#host, step.station))
    const result = await this.#harness.signal(task, Decision, DECISION, { allow: valid && allow }, CONTEXT)
    return valid && (result === 'delivered' || result === 'duplicate')
  }

  async #interrupted(tx: Tx, board: BoardState, id: string, reason: string): Promise<void> {
    const node = board.nodes[id]!
    const content = [`[${id} · ${node.to} did not answer]\n${reason} ${node.title}`,
      ...(node.checkpoint ? [`External job status unknown: ${JSON.stringify(node.checkpoint.job)}. Check before retry.`] : []), stands(board)].join('\n\n')
    board.open[await this.#root.admit(tx, { type: 'input', content, entry: { kind: 'project.report', data: { node: id } },
      requestId: `report:${id}`, whenBusy: 'followUp' })] = { report: id }
  }

  /** Report a partial loss of execution capacity once, without restarting any external operation. */
  async #interruptAssignments(tx: Tx, board: BoardState, affected: (node: Node) => boolean, reason: string, member?: string): Promise<void> {
    await halt(tx, board, affected, PERSON, member, reason, async stopped => {
      const jobs = stopped.filter(id => board.nodes[id]!.from === LEAD), first = jobs[0]
      if (!first) return
      const summary = jobs.map(id => {
        const node = board.nodes[id]!
        return `${id} on ${node.machine} stopped` + (id !== first && node.checkpoint ? `, external status unknown: ${JSON.stringify(node.checkpoint.job)}` : '')
      })
      await this.#interrupted(tx, board, first, reason + '. ' + summary.join(', ') + '.')
    })
  }

  /** Withdraw the affected conversations and their pending approvals. */
  async revoke(machines: Set<string>): Promise<void> {
    const affected = new Set(Object.entries(this.#board.members).filter(([, member]) => machines.has(member.machine)).map(([name]) => name))
    for (const step of this.#uses.values()) {
      if (machines.has(step.station.machine)) affected.add(step.agent)
    }
    for (const [id, step] of this.#uses) if (affected.has(step.agent)) {
      this.#options.permit?.over(id)
      this.#uses.delete(id)
    }
    if (!affected.size) return
    const currentMembers = this.#board.members
    await this.#harness.commit(async tx => {
      const board = await tx.doc(Board)
      await this.#interruptAssignments(tx, board, node => affected.has(node.to), '执行设备授权已撤销')
    }, CONTEXT)
    for (const name of affected) {
      const member = currentMembers[name]
      if (member) await (await this.#harness.conversation(member.conversation, CONTEXT))?.abort(CONTEXT, { background: true })
    }
  }

  /** Closes the harness: what the team had under way stays as it is stored, for whoever opens it next. */
  async close(): Promise<void> {
    this.#closed = true
    for (const stop of this.#contacts.values()) stop()
    this.#contacts.clear()
    await Promise.allSettled(this.#watches.map((watch) => watch.stop()))
    try { await this.#harness.close(CONTEXT) } finally { this.#history.close() }
  }

  async #members(): Promise<Conversation[]> {
    const found = await Promise.all(Object.values(this.#board.members).map((member) => this.#harness.conversation(member.conversation, CONTEXT)))
    return found.filter((conversation) => conversation !== undefined)
  }

  /** Rebuild subscriptions from pi's committed sleeps, including when this service takes over. */
  #tasks(graph: TaskGraph, opening = false): void {
    if (this.#closed) return
    this.#rests(activityOf(graph, undefined) !== 'settled')
    const stale = new Set(this.#contacts.keys())
    for (const task of Object.values(graph.tasks)) {
      if (task.state.status !== 'sleeping' || task.abortRequested) continue
      const contact = task.state.signals?.find(s => s.signal === Contact.name)
      if (!contact || stale.delete(contact.key)) continue
      const member = this.#board.members[nameOf(this.#board, task.conversationId)]
      if (!member) continue
      const wake = () => {
        if (this.#closed) return
        void this.#harness.signal(task.id, Contact, contact.key, {}, CONTEXT)
          .catch(error => { if (!this.#closed) this.#options.report?.(error) })
      }
      const machines = this.#options.machines
      this.#contacts.set(contact.key, machines.onContact(member.machine, wake))
      // It may have reconnected while the old service was down; do not wait for another handshake.
      if (opening && (!authorized(this.#host, member) || machines.connected(member.machine))) wake()
    }
    for (const key of stale) {
      this.#contacts.get(key)!()
      this.#contacts.delete(key)
    }
  }

  #rests(working: boolean): void {
    if (this.#closed || working === this.#working) return
    const before = this.working
    this.#working = working
    if (!working) {
      this.#uses.clear()
      this.#options.activity?.({ working: false })
    }
    if (this.working !== before) this.#options.working(this.working)
  }

  /** The board changed: every submission that is open is followed until it settles, and what it came to recorded. */
  #attend(board: Readonly<BoardState>): void {
    if (this.#closed) return
    const before = this.working
    this.#board = board
    for (const id of Object.keys(board.open)) {
      if (this.#following.has(id)) continue
      this.#following.add(id)
      void (async () => {
        const submission = await this.#harness.submission(Number(id) as SubmissionId, CONTEXT)
        if (submission) await this.#settle(await submission.wait(CONTEXT))
      })().catch((error: unknown) => { if (!this.#closed) this.#options.report?.(error) }).finally(() => this.#following.delete(id))
    }
    if (this.working !== before) this.#options.working(this.working)
    this.#options.changed(board)
  }

  /**
   * A request's run ended, or the lead's turn upon a report: records what it came to, once. The answer is a line of
   * the chat; a task the lead gave is reported to the lead, which starts its next turn; what the person asked a
   * member is written into the lead's conversation, which starts nothing.
   */
  async #settle(settled: SettledSubmissionRecord): Promise<void> {
    const turns = this.#options.limits?.turns ?? TURNS
    await this.#harness.commit(async (tx) => {
      const board = await tx.doc(Board), open = board.open[settled.id]
      if (!open) return
      const id = open.node, node = id ? board.nodes[id] : undefined, at = Date.now()
      const done = settled.type !== 'write' && settled.status === 'done' ? settled.answer : undefined
      const text = done ? said((await tx.entry(done))?.model?.at(-1)?.content) : ''
      // One that was taken back as its conversation was stopped is stopped, and nothing is told of it.
      const stopped = settled.status === 'unanswered' && settled.reason === 'aborted'
      delete board.open[settled.id]
      if (settled.conversationId === this.#root.id) await releaseUnused(tx, board)
      if (node && done && await combined(tx, board, node, done)) node.replyKind = 'combined'
      if (node) Object.assign(node, { state: stopped ? 'stopped' : done ? 'answered' : 'failed', ended: at })
      if (id && node) {
        if (!done && !stopped) node.reason = failure(settled, turns)
        retire(board, id, node)
      }
      if (stopped && id && node?.from === LEAD && settled.type === 'input' && settled.entry === undefined &&
          node.protocol !== undefined && node.protocol !== this.#host.document.read().protocolVersion) {
        node.reason = '研究口径已变更，排队任务未开始'
        await this.#interrupted(tx, board, id, `Protocol changed. Reconsider ${id} before assigning again.`)
      }
      if (id && node && !stopped) {
        const outputs = Object.values(board.evidence ?? {}).filter(e => e.task === id)
        const notice = outputs.map(e => `${e.id} · ${e.name} v${e.version} · ${e.sha256 ? 'snapshot' : 'local only'}`)
        if (node.protocol !== undefined && node.protocol !== this.#options.document.read().protocolVersion) notice.push('Older protocol: check before use.')
        if (node.checkpoint) notice.push(`External job (check before retry): ${node.checkpoint.job}`)
        const heard = done ? `[${id} · ${node.to} answered]\n${text || '(It ended its run without a word.)'}`
          : `[${id} · ${node.to} did not answer]\n${node.to} did not answer ${id}: ${failure(settled, turns)}. ${node.once ? 'This one-shot member has retired.' : 'Its next task continues the same conversation.'}`
        if (node.from === LEAD) {
          board.open[await this.#root.admit(tx, { type: 'input', content: [heard, ...notice, stands(board)].join('\n\n'), entry: { kind: 'project.report', data: { node: id } }, requestId: `report:${id}`, whenBusy: 'followUp' })] = { report: id }
        } else if (node.from === PERSON && node.to !== LEAD) {
          await this.#root.admit(tx, noted(id, node, heard, at))
        }
      }
      if (stopped) return
      const shared = done ? board.voiced[done] : undefined
      // An answer is a line of the chat once, whatever it answers; a run that ended without a word says nothing there.
      if (done && !text) return
      const origin = questionOf(board, open.report)
      const owner = origin && board.nodes[origin]
      const from = node?.to ?? LEAD
      const target = id ?? origin
      const line = shared ?? await write(tx, board, !done ? { type: 'fail', at, ...(target ? { node: target } : {}), from, reason: failure(settled, turns) }
        : id && node ? { type: 'answer', at, node: id, from, to: node.from, text } : { type: 'say', at, ...(origin ? { node: origin } : {}), from, text })
      if (owner && owner.answer !== line && !owner.reports?.some(r => r.line === line)) {
        owner.reports ??= []
        owner.reports.push({ at, line, ...(!done ? { reason: failure(settled, turns) } : {}) })
      }
      if (node) node.answer = line
      if (done && shared === undefined) {
        board.voiced[done] = line
        for (const old of Object.keys(board.voiced).slice(0, -VOICED)) delete board.voiced[old]
      }
    }, CONTEXT)
  }
}

const by = (who: Member['by']): string => (who === 'lead' ? 'lead' : 'person')
