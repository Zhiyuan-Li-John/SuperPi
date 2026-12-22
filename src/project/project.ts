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
import { type AgentChange, type Conversation, type ConversationId, createRegistry, defineExtension, GenerationTask, Harness, hook, type PromptSection, section, type SettledSubmissionRecord,
  type SubmissionId, type TaskId, type ToolRegistration, ToolTask } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { exactEdit } from '../tools/edit.ts'
import { createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools'
import { activityOf } from '../cell/activity.ts'
import type { Activity } from '../cell/agents.ts'
import { NoFile } from '../cell/files.ts'
import { type Location, locationText, type Place } from '../cell/locations.ts'
import { CLOUD, type Machines, notesOf } from '../cell/machines.ts'
import { DECISION, Decision, gate, type Permit, WRITERS } from '../cell/permits.ts'
import { copy } from '../cell/transfer.ts'
import { type TranscriptPage, transcriptPage, type TranscriptQuery } from '../cell/transcript.ts'
import type { Copy, Upload } from '../cell/uploads.ts'
import type { Mind } from '../llm.ts'
import { LEAD_PROMPT, MEMBER_PROMPT } from '../prompts.ts'
import type { Skills } from '../skills.ts'
import { bash } from '../tools/bash.ts'
import type { Toolbox } from '../tools/index.ts'
import { Board, type BoardState, halt, LEAD, LIMITS, LINE, type Line, made, type Member, type Node, noted, PERSON, Refused, request, rouse, said, stands, type Station, write } from './board.ts'
import { authorized, enroll, leadTools, memberName, memberTools, placed, type TeamHost } from './team.ts'
import { historyTools } from './history.ts'
import { HistorySearch } from './history-search.ts'

/** Steps one run of the lead or of a member takes: a run that takes as many ends without an answer, and its conversation keeps what it did. */
export const TURNS = 200
/** Answers whose lines are remembered, so that one answer is told once. */
const VOICED = 32
/** Characters of a member's brief the other members are told. */
const ABOUT = 300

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
  document: { read: () => string; write: (text: string) => void }
  /** What is told of the person, as the Router is told it. */
  profile?: { key: string; render: () => string | undefined }
  /** Why no work starts for the person now: they spent what a day may cost. */
  over: () => string | undefined
  /** Puts files the person sent on a machine; answers where each is there. */
  place: (files: readonly Upload[], machine: string) => Promise<Copy[]>
  /** The person's word on what members write on a machine of the person's own. */
  permit?: Permit
  toolbox?: Toolbox
  skills?: Skills
  /** The seconds a command has that the model gives no time, and the steps one run takes, where they are not the deployment's own. */
  limits?: { seconds?: number; turns?: number }
  spent?: (answer: AssistantMessage, source: 'generation' | 'compaction') => void
  /** The chat or the tree changed. */
  changed: () => void
  /** The team has work under way, or rests. */
  working: (working: boolean) => void
  activity?: (activity: Activity) => void
  report?: (error: unknown) => void
}

/** A line of the chat with its id: the lines of a project are in the order of their ids. */
export type Shown = Line & { id: number }
/** A team as the person sees it: its requests, its members, who of them has something under way, and how many requests it made on its own of how many it may. */
export type TeamView = { nodes: Record<string, Node>; members: (Omit<Member, 'conversation' | 'grant'> & { name: string; unavailable?: boolean })[]; busy: string[]; requests: number; limit: number; working: boolean }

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
  #working = false
  #closed = false
  /** What the team's tools ask of this host: the person's own writes of a member ask the same. */
  readonly #host: TeamHost
  readonly #history: HistorySearch
  readonly #uses = new Map<TaskId, { agent: string; stations: Station[] }>()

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
      if (member && authorized(host, member)) return { machine: member.machine, folder: member.folder, ...(member.grant ? { grant: member.grant } : {}) }
    }
    const model = (mind: Mind) => ({ model: { provider: mind.provider, modelId: mind.modelId }, thinkingLevel: mind.thinking, maxTurns: turns })
    const read = createReadTool(toolbox?.images ? { images: toolbox.images } : {}) as ToolRegistration
    const host: TeamHost = {
      lead: () => team!.#root.id,
      member: () => ({ ...model(minds.member), tools: working, instructions: MEMBER_PROMPT }),
      places: options.places,
      reachable: (machine) => machines.reachable(machine),
      prepare: async (location) => {
        const made = await machines.at(location).createDir(location.folder, { recursive: true }, CONTEXT)
        if (!made.ok) throw new Refused(`The project's folder could not be made on ${location.machine}: ${made.error.message}`)
      },
      over: options.over,
      describe: (text) => {
        try {
          options.document.write(text)
        } catch (error) {
          throw error instanceof NoFile ? new Refused(`The document is too long: ${Buffer.byteLength(text)} bytes. Keep what the team needs to know, and leave the rest in files of the project's folder.`) : error
        }
        options.changed()
      },
      list: async (path, context) => {
        const listed = await machines.at({ machine: CLOUD, folder: options.project().folder }).listDir(path, context)
        if (!listed.ok) throw new Refused(`${path}: ${listed.error.message}`)
        return listed.value.map(({ name, kind, size }) => ({ name, kind, size })).sort((a, b) => (a.name < b.name ? -1 : 1))
      },
      copy: (from, path, to, target, context) => copy(machines.at(from), path, machines.at(to), target, context),
    }
    // What a member works with: the files and the shell of its machine, the toolbox, the skills, and the team's.
    const history = new HistorySearch()
    const shared = [read, ...historyTools(host.lead, history)]
    const working = [...shared, createWriteTool(), exactEdit(), bash(options.limits?.seconds), ...(toolbox?.tools ?? []), ...(skills ? [skills.tool()] : []), ...memberTools(host)] as ToolRegistration[]
    // The lead reads what the work made, and does none of it.
    const management = leadTools(host), leading = [...shared, ...management]
    const shown = (args: Record<string, unknown>) => [args.command, args.path, args.query, args.url, args.to, args.name, args.member].find((value) => typeof value === 'string') as string | undefined
    const registry = createRegistry()
    const told = (key: string, render: (name: string) => string | undefined): PromptSection => section(key, (input) => (input.conversationId === board()?.log ? undefined : render(who(input.conversationId))))
    const skilled = skills?.section()
    // One bounded probe per machine per open team. No host/network details go to the lead or peers.
    const runtime = new Map<string, Promise<string | undefined>>()
    registry.install(defineExtension({ name: 'project', tools: [...working, ...management],
      // In the order of how seldom each changes.
      sections: [
        ...(options.profile ? [told(options.profile.key, () => options.profile!.render())] : []),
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
        told('project', () => {
          const { name } = options.project(), document = options.document.read().trim()
          return [`The project: ${name}. Its folder on each of its machines:`, ...options.places().flatMap((place) => {
            const notes = notesOf(place)
            return [`- ${locationText(place)}${place.about ? ` (${place.about})` : ''}`, ...(notes ? ['', notes, ''] : [])]
          }), '', ...(document ? ['The project\'s document:', '', document] : ['The project\'s document is not written yet.'])].join('\n')
        }),
        told('team', (name) => {
          const members = Object.entries(board()?.members ?? {})
          if (name === LEAD) {
            return members.length ? ['The team\'s members:', ...members.flatMap(([member, entry]) => ['', `## ${member}`, `Works on ${entry.machine}${authorized(host, entry) ? '' : ' (access withdrawn)'}. Its brief, written by ${entry.by === 'lead' ? 'you' : 'the person'}:`, '', entry.brief])].join('\n')
              : 'The team has no members yet.'
          }
          const own = board()?.members[name], others = members.filter(([member]) => member !== name)
          if (!own) return undefined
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
        if (!WRITERS.has(name)) return
        let place = own
        const stations = [own]
        if (name === 'copy') {
          const places = options.places(), to = places.find(one => one.machine === args.to), from = places.find(one => one.machine === args.from)
          // The tool refuses invalid routes. Never ask to authorize one on the calling member's machine.
          if (!to || args.from === args.to || !from) {
            if (await api.memo('project.copy.route', context) !== undefined) return denied()
            return
          }
          const route = JSON.stringify([from.grant, to.grant])
          if (await api.memo('project.copy.route', route, context) !== route) return denied()
          stations.push(from, to)
          if (!stations.every(s => authorized(host, s))) return denied()
          place = to
        }
        if (!permit || stations.every(s => s.machine === CLOUD)) return
        team!.#uses.set(api.taskId, { agent, stations })
        const decision = await gate(permit, () => ({ agent, place, tool: name, args }), api, context)
        if (!stations.every(s => authorized(host, s))) return denied()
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
      for (const member of Object.values(watch.value.members)) await (await harness.conversation(member.conversation, CONTEXT))?.configure(host.member(), CONTEXT)
      const graph = await harness.watchTaskGraph(CONTEXT)
      team.#watches.push(watch, graph)
      team.#attend(watch.value)
      team.#rests(activityOf(graph.value, undefined) !== 'settled')
      watch.start(async (call) => { if (call.kind === 'value') team!.#attend(call.value) })
      graph.start(async (call) => { if (call.kind === 'value') team!.#rests(activityOf(call.value, undefined) !== 'settled') })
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
      return { name, ...member, ...(authorized(this.#host, entry) ? {} : { unavailable: true }) }
    })
    return { nodes: board.nodes, members, busy: [...busy], requests: board.requests, limit: LIMITS.requests, working: this.working }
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
    const member = this.#board.members[of]
    const conversation = of === LEAD ? this.#root : member && await this.#harness.conversation(member.conversation, CONTEXT)
    return conversation && transcriptPage(this.#harness, conversation, query, CONTEXT)
  }

  /** Where the lead, or a member, works; undefined when there is no such member. */
  where(of: string): Location | undefined {
    const member = this.#board.members[of]
    return of === LEAD ? { machine: CLOUD, folder: this.#options.project().folder }
      : member && authorized(this.#host, member) ? { machine: member.machine, folder: member.folder } : undefined
  }

  checkRecipient(to: string): void {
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
    const more = copies.length ? [`The person sent ${copies.length === 1 ? 'a file' : 'files'} with this, now on ${machine}:`, ...copies.map((one) => `- ${one.name}: ${one.path}`)].join('\n') : undefined
    const id = await this.#harness.commit(async (tx) => {
      const board = await tx.doc(Board), requestId = `say:${message.id}`
      const current = board.members[to]
      if (member && (current?.conversation !== member.conversation || current.machine !== member.machine || current.grant !== member.grant ||
        !authorized(this.#host, current))) throw new NoFile(409, '成员的设备授权已失效')
      const before = await made(tx, board, target.id, requestId)
      if (before) return before
      // What the team does from here on is upon this word of the person's.
      board.requests = 0
      return request(tx, board, target, { from: PERSON, to, text: message.text, requestId, steer: true, ...(more ? { more } : {}), ...(files ? { files: [...files] } : {}) })
    }, CONTEXT)
    if (member) await this.#harness.commit((tx) => rouse(tx, target.id), CONTEXT)
    return id
  }

  /** Stops the team, whatever it is doing: every request that was under way is stopped, and nothing more is told of them. */
  async stop(): Promise<void> {
    await this.#harness.commit(async (tx) => {
      const board = await tx.doc(Board)
      await halt(tx, board, () => true, PERSON)
      board.open = {}
    }, CONTEXT)
    await Promise.all([this.#root, ...await this.#members()].map((conversation) => conversation.abort(CONTEXT, { background: true })))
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
      await halt(tx, board, (node) => node.to === name, PERSON, name)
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
    const valid = !allow || this.#uses.get(task)?.stations.every(s => authorized(this.#host, s)) === true
    const result = await this.#harness.signal(task, Decision, DECISION, { allow: valid && allow }, CONTEXT)
    return valid && (result === 'delivered' || result === 'duplicate')
  }

  /** Withdraw only the affected conversations, including copies initiated on another machine. */
  async revoke(machines: Set<string>): Promise<void> {
    const affected = new Set(Object.entries(this.#board.members).filter(([, member]) => machines.has(member.machine)).map(([name]) => name))
    for (const step of this.#uses.values()) {
      if (step.stations.some(s => machines.has(s.machine))) affected.add(step.agent)
    }
    for (const [id, step] of this.#uses) if (affected.has(step.agent)) {
      this.#options.permit?.over(id)
      this.#uses.delete(id)
    }
    if (!affected.size) return
    await this.#harness.commit(async tx => {
      await halt(tx, await tx.doc(Board), node => affected.has(node.to), PERSON)
    }, CONTEXT)
    for (const name of affected) {
      const member = this.#board.members[name]
      if (member) await (await this.#harness.conversation(member.conversation, CONTEXT))?.abort(CONTEXT, { background: true })
    }
  }

  /** Closes the harness: what the team had under way stays as it is stored, for whoever opens it next. */
  async close(): Promise<void> {
    this.#closed = true
    await Promise.allSettled(this.#watches.map((watch) => watch.stop()))
    try { await this.#harness.close(CONTEXT) } finally { this.#history.close() }
  }

  async #members(): Promise<Conversation[]> {
    const found = await Promise.all(Object.values(this.#board.members).map((member) => this.#harness.conversation(member.conversation, CONTEXT)))
    return found.filter((conversation) => conversation !== undefined)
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
    this.#options.changed()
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
      if (node) Object.assign(node, { state: stopped ? 'stopped' : done ? 'answered' : 'failed', ended: at })
      if (id && node && !stopped) {
        const heard = done ? `[${id} · ${node.to} answered]\n${text || '(It ended its run without a word.)'}`
          : `[${id} · ${node.to} did not answer]\n${node.to} did not answer ${id}: ${failure(settled, turns)}. Its conversation holds what it did: a task you give it next goes on from there.`
        if (node.from === LEAD) {
          board.open[await this.#root.admit(tx, { type: 'input', content: `${heard}\n\n${stands(board)}`, entry: { kind: 'project.report', data: { node: id } }, requestId: `report:${id}`, whenBusy: 'followUp' })] = { report: id }
        } else if (node.from === PERSON && node.to !== LEAD) {
          await this.#root.admit(tx, noted(id, node, heard, at))
        }
      }
      if (stopped) return
      const shared = done ? board.voiced[done] : undefined
      // An answer is a line of the chat once, whatever it answers; a run that ended without a word says nothing there.
      if (shared !== undefined || (done && !text)) return void (node && shared !== undefined && (node.answer = shared))
      const from = node?.to ?? LEAD
      const line = await write(tx, board, !done ? { type: 'fail', at, ...(id ? { node: id } : {}), from, reason: failure(settled, turns) }
        : id && node ? { type: 'answer', at, node: id, from, to: node.from, text } : { type: 'say', at, from, text })
      if (node) node.answer = line
      if (done) {
        board.voiced[done] = line
        for (const old of Object.keys(board.voiced).slice(0, -VOICED)) delete board.voiced[old]
      }
    }, CONTEXT)
  }
}

const by = (who: Member['by']): string => (who === 'lead' ? 'lead' : 'person')
