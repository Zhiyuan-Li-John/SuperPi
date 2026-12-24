import { existsSync } from 'node:fs'
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context'
import type { AssistantMessage, Message } from '@earendil-works/pi-ai'
import type { Models } from '@earendil-works/pi-ai/models'
import type { Context } from '@earendil-works/chord/context'
import { AgentDoc, CompactionTask, type Conversation, type ConversationId, createRegistry, defineExtension, defineTool, type DocumentReader, type Extension, GenerationTask, Harness, hook, section, type SignalToken, type TaskId, type ToolRegistration, ToolTask, type UserInput } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { exactEdit } from '../tools/edit.ts'
import { createReadTool, createWriteTool } from '@earendil-works/pi-durable/tools'
import type { Skills } from '../skills.ts'
import type { Mind } from '../llm.ts'
import { bash } from '../tools/bash.ts'
import type { Toolbox } from '../tools/index.ts'
import { rests } from './activity.ts'
import type { Location } from './locations.ts'
import type { Machines } from './machines.ts'
import { Meter, Waits } from './meter.ts'
import { gate, type Permit, WRITERS } from './permits.ts'

/**
 * A tool the host offers the model: its name, what the model reads about it, and the JSON Schema of its arguments.
 * `repair` sets right the arguments of a call before they are checked against the schema, where what is missing can
 * only be one thing.
 */
export type ToolSpec = { name: string; description: string; parameters: Record<string, unknown>; repair?: (args: Record<string, unknown>) => Record<string, unknown> }

/**
 * What a call of one of the host's tools resolves with when the agent's turn ends with it: the model reads `result` when
 * it is next called, and is not called again for now, unless the same round called a tool that does not end the turn.
 */
export class Last {
  readonly result: unknown
  constructor(result: unknown) { this.result = result }
}

/**
 * Steps an agent that works somewhere takes in one run, from what it was given until its answer: a step is a call of the
 * model and the tools that call asks for. A run that takes as many stops there, and the person says whether it goes on.
 */
export const TURNS = 200

/** What an agent does right now, for whoever shows it at work; `agent` names the subagent that does it, `waiting` says that all of it waits for an answer from outside. */
export type Activity = { working: boolean; waiting?: boolean; agent?: string; tool?: string; detail?: string; progress?: { id: string; text: string } }

/** A subagent as the person sees it: where it works, and whether it is at work. */
export type Member = { name: string; machine: string; folder: string; working: boolean }

/** What an agent's kind makes its subagents from: who thinks in them, where the agent works, and the tools one works with at its place. */
export type CrewOptions = {
  mind: Mind
  machines: Machines
  home: Location
  tools: readonly ToolRegistration[]
  /** The subagents changed: one came, started on something, or ended it. */
  changed: () => void
  /** Steps one run of the agent takes. */
  turns: number
  /** The time each conversation spent waiting for the person's word on a call: none of it counts against what a subagent has. */
  waits: Waits
  /** What the deployment says of how many there may be, and of the steps and seconds one has. */
  limit?: number
  budget?: { turns?: number; seconds?: number }
}

/**
 * An agent's subagents, as its kind has them: what the harness needs for them, the tools the agent itself calls them
 * with, and what is asked of them from outside. The two kinds of worker have a crew each of its own making.
 */
export type Crew = {
  extension: Extension
  tools: readonly ToolRegistration[]
  /** Where a conversation works: a subagent at its place, the agent at its own. `cwd` is the folder the conversation was set up with. */
  locate: (target: { read: DocumentReader; conversationId: ConversationId; cwd?: string | undefined }, context: Context) => Promise<Location>
  /** The name of the subagent a conversation is; none for the agent's own. */
  name: (read: DocumentReader, conversationId: ConversationId, context: Context) => Promise<string | undefined>
  /** Who there is now, for the person. */
  team?: (harness: Harness, context: Context) => Promise<Member[]>
  /** Stops those that work on after the agent's last word. */
  dismiss?: (harness: Harness, context: Context) => Promise<void>
  /** The harness is open again: those there are think with `mind` from here on. */
  opened?: (harness: Harness, mind: Mind, context: Context) => Promise<void>
  /** The steps and seconds one subagent has, where it has such a bound: its usage line tells it. */
  budget?: { turns: number; seconds: number }
}

/** What an agent is: what it is told, the tools it has, where they work, and who carries out the host's. */
export type Kind = {
  /** What it is told last, which does not change; an agent that is told all in its sections has none. */
  instructions?: string
  /**
   * What it is told ahead of its instructions, in this order, each under its key: read again before every call of the
   * model, and sent again only where it changed. Its subagents are not told any of it. `skills` is where the skills
   * there are go among them, which its subagents are told as well: first, where it is not there.
   */
  sections?: readonly ({ key: string; render: () => string | undefined | Promise<string | undefined> } | 'skills')[]
  /**
   * How things stand right now, told with every call of the model after the last thing the agent was given, and never
   * stored: its conversation holds what happened, and no state that has passed since.
   */
  current?: () => string | undefined
  /** For an agent with live state, restrict the model request alone, leaving the session unchanged. */
  window?: (messages: readonly Message[]) => readonly Message[]
  /**
   * Keeps its conversation short: once what the model is sent exceeds `tokens`, all but about the last `keep` tokens of
   * the conversation give way to `summary`, which the model is not asked for.
   */
  bound?: { tokens: number; keep: number; summary: string }
  /** The host's tools. */
  tools: readonly ToolSpec[]
  /**
   * Where its file and shell tools work: a directory on a machine of the person's. With one it can also have subagents
   * work on the person's machines. Without one it has none of this. Nothing of the kind ever runs on this pod.
   */
  location?: Location
  /** Last instant at which commands may run for this session, in Unix milliseconds, when set by the host. */
  commandDeadline?: () => number | undefined
  /** Its subagents, where it works somewhere and has any. */
  crew?: (options: CrewOptions) => Crew
  /** Every result of a tool ends with a line of what the run used so far: its steps, the size of what the model was last sent, its time and its cost. */
  meter?: true
  /**
   * The person's word on what it and its subagents write on a machine of the person's: a call of a tool that writes
   * is asked about before it runs, and one that needs their word waits for it, however long, before it goes ahead or is refused.
   */
  permit?: Permit
  /** Carries out a call of one of `tools`. What it resolves with is the result the model reads, as a `Last` the last of its turn; what it rejects with, the error. */
  call: (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>
  /**
   * The agent and its subagents have nothing left to do for now; `text` is the last thing the agent said, `entry` what
   * names that answer in its conversation. A Session that is opened again rests again, with the same answer.
   */
  settled?: (text: string, entry: string) => void
  /** Its work ended without an answer: the model kept failing, or the work was cut off. */
  failed?: (error: string) => void
  /**
   * Its run took as many steps as a run may, `turns`, and stopped there: nothing failed, and it goes on from where it
   * stopped with the next thing it is given. `said` is the last thing it said. Without this, such an end is told to `failed`.
   */
  paused?: (turns: number, said: string) => void
  /** Identify the request to which a public update in this generation belongs. */
  progressFor?: (input: string) => string | undefined
  activity?: (activity: Activity) => void
  /** Its subagents changed: who there is, where each works, and which the agent waits for. */
  team?: (members: Member[]) => void
}

export type AgentsOptions = {
  /** The file that holds a Session's conversations. */
  state: (session: string) => string
  models: Models
  /** Who thinks: the model of a Session's agent, and the one of the subagents a ticket's worker has. */
  minds: { of: (session: string) => Mind; subagent: Mind }
  /** The person's machines. */
  machines: Machines
  /** What the agent of a Session is: `router`, or a ticket's id. */
  kind: (session: string) => Kind | undefined
  /** Subagents a worker may have at a time. */
  subagents?: number
  /**
   * What bounds agents that work somewhere, a ticket's worker and its subagents, where the deployment's own do not:
   * the seconds a command has that the model gives no time, the steps one run takes, and the steps and seconds a
   * subagent has that is called for one task.
   */
  limits?: { seconds?: number; commandDeadline?: (ticket: string) => number | undefined; turns?: number; subagent?: { turns?: number; seconds?: number } }
  /** What agents that work somewhere have beyond the files and the shell of their machine: the worker of a ticket and its subagents. */
  toolbox?: Toolbox
  /** The skills agents that work somewhere read about in their prompt, and read when a task matches one. */
  skills?: Skills
  /** A Session's work rests and its harness is closed: its conversations can be read. */
  rested?: (session: string) => void
  /** A model answered a call of one of the agents: what that used is counted for the person. */
  spent?: (answer: AssistantMessage) => void
  report?: (error: unknown) => void
}

/** A Session's harness while it is open on this pod, the agent's own conversation in it, and its subagents. */
type Open = { harness: Harness; root: Conversation; kind: Kind; crew?: Crew; meter?: Meter }

export const answerText = (content: unknown): string => (Array.isArray(content)
  ? content.flatMap((block: { type?: string; text?: string }) => (block.type === 'text' ? block.text ?? '' : [])).join('\n') : typeof content === 'string' ? content : '')

/**
 * A tenant's agents. Each Session has a durable harness over a file of its own, as a session of p2 has: the Router's
 * holds the one conversation the person's messages go through, a ticket's holds its worker (the harness's root
 * conversation) and the worker's subagents. A harness is open while its Session has work, and closed when that rests.
 *
 * The loops run in this process and call the model from here; every step is stored before it shows, so a pod that
 * takes the tenant over goes on from the last one. What an agent does to files and with commands happens on the
 * person's machines, at the location of the conversation that asks.
 */
export class Agents {
  readonly #options: AgentsOptions
  /** The Sessions with work under way, and the round each is in: one more for everything it was given since. */
  readonly #busy = new Map<string, number>()
  readonly #open = new Map<string, Promise<Open>>()
  /** Harnesses on their way to closed: a Session's file is opened again only after. */
  readonly #closing = new Map<string, Promise<void>>()
  /** Sessions being stopped: whoever else stops one meanwhile waits for the same end. */
  readonly #stopping = new Map<string, Promise<void>>()
  /** The Sessions whose subagents are being stopped after their agent's last word. */
  readonly #dismissing = new Map<string, Promise<void>>()
  #rounds = 0
  #closed = false

  constructor(options: AgentsOptions) {
    this.#options = options
  }

  /** Steps one run of an agent that works somewhere takes. */
  get #turns(): number {
    return this.#options.limits?.turns ?? TURNS
  }

  /** The Sessions with work under way: the agent's, or its subagents'. */
  get sessions(): string[] {
    return [...this.#busy.keys()]
  }

  /** Whether the Session has work under way: a run goes on, messages wait for one, or subagents are at work. */
  working(session: string): boolean {
    return this.#busy.has(session)
  }

  /**
   * Gives the Session's agent a message, once per id. `steer` reaches the model after its current tool calls,
   * `followUp` once it has nothing left to do; an agent that rests starts on it either way. Resolves once the message
   * is stored with the conversation. A message is its text, or its text and after it what it comes with: more text, and images.
   */
  async send(session: string, id: string, message: UserInput, mode: 'steer' | 'followUp'): Promise<void> {
    if (this.#closed) throw new Error('the tenant is closing')
    // An agent that rests starts a run with this message: what the run uses is counted from here.
    const rests = !this.#busy.has(session)
    const sent = this.#opened(session).then(({ root, meter }) => {
      if (rests) meter?.begin()
      return root.submit({ type: 'input', content: message, requestId: id, whenBusy: mode }, CONTEXT)
    })
    this.#watch(session, sent.then((submission) => submission.wait(CONTEXT)).catch(() => undefined))
    await sent
  }

  /**
   * Writes a line into the Session's conversation, once per id: its agent reads it with what it is given next, in its
   * place among what happened, and is not asked anything for it. A Session that rests goes on resting.
   */
  async note(session: string, id: string, text: string): Promise<void> {
    if (this.#closed) throw new Error('the tenant is closing')
    try {
      const { root } = await this.#opened(session)
      await root.submit({ type: 'write', requestId: id, entry: { kind: 'app.note', model: [{ role: 'user', content: text, timestamp: Date.now() }] } }, CONTEXT)
    } finally {
      if (!this.#busy.has(session)) await this.#rest(session)
    }
  }

  /** Follows work a pod before this one left under way in the Session, and tells how it ends. */
  async attach(session: string): Promise<void> {
    this.#watch(session, Promise.resolve(undefined))
    await this.#opened(session)
  }

  /**
   * Stops the Session's agent and its subagents, whatever they are doing; nothing more is told of them. Resolves once
   * its harness is closed: its file is then no longer written.
   */
  stop(session: string): Promise<void> {
    let stopping = this.#stopping.get(session)
    if (!stopping) {
      stopping = this.#stop(session).finally(() => this.#stopping.delete(session))
      this.#stopping.set(session, stopping)
    }
    return stopping
  }

  async #stop(session: string): Promise<void> {
    this.#busy.delete(session)
    const open = await this.#open.get(session)?.catch(() => undefined)
    if (!open) return this.#closing.get(session)
    await open.root.abort(CONTEXT, { background: true })
    open.kind.activity?.({ working: false })
    await this.#rest(session)
    this.#rested(session)
  }

  /** Stops the subagents of a Session whose agent said its last word, and ends its own turn by itself. The Session's harness stays open until they are stopped. */
  dismiss(session: string): Promise<void> {
    const dismissing = (async () => {
      const open = await this.#open.get(session)?.catch(() => undefined)
      if (open) await open.crew?.dismiss?.(open.harness, CONTEXT)
    })().finally(() => {
      if (this.#dismissing.get(session) === dismissing) this.#dismissing.delete(session)
    })
    this.#dismissing.set(session, dismissing)
    return dismissing
  }

  /**
   * Reads the Session's stored conversations: through its harness while that is open here, so what its agents stored
   * so far, else from its file, which stays as it is. Undefined for a Session whose work never started.
   */
  async read<T>(session: string, read: (harness: Harness) => Promise<T>): Promise<T | undefined> {
    for (;;) {
      const opening = this.#open.get(session)
      const open = await opening?.catch(() => undefined)
      if (open) {
        try {
          return await read(open.harness)
        } catch (error) {
          // Closed while it was read, as its work rested: its file has all of it.
          if (this.#open.get(session) === opening) throw error
          continue
        }
      }
      await this.#closing.get(session)
      if (this.#open.has(session)) continue
      const path = this.#options.state(session)
      if (!existsSync(path)) return undefined
      const harness = await Harness.open(await openNodeSqliteStorage(path), { models: this.#options.models, registry: createRegistry(), readOnly: true }, CONTEXT)
      try {
        return await read(harness)
      } finally {
        await harness.close(CONTEXT)
      }
    }
  }

  /**
   * Tells a call of the Session that waits for a word from outside that word, under the key it waits for.
   * Only the caller whose value was recorded may apply any further effects of its decision.
   */
  async signal<T>(session: string, task: TaskId, token: SignalToken<T>, key: string, value: T): Promise<boolean> {
    const open = await this.#open.get(session)?.catch(() => undefined)
    if (!open) return false
    const result = await open.harness.signal(task, token, key, value, CONTEXT)
    return result === 'delivered'
  }

  /** Closes the harnesses: work under way stays as it is stored, for the pod that opens them next. */
  async close(): Promise<void> {
    this.#closed = true
    this.#busy.clear()
    await Promise.allSettled([...this.#open.values()].map(async (open) => (await open).harness.close(CONTEXT)))
    this.#open.clear()
    await Promise.allSettled(this.#closing.values())
  }

  /**
   * Waits until what the Session was given has its end and the Session rests, then tells its kind how its work ended, as
   * the harness's stored state says: unless it was given more meanwhile, or stopped.
   */
  #watch(session: string, unanswered: Promise<unknown>): void {
    const round = ++this.#rounds
    this.#busy.set(session, round)
    this.#options.kind(session)?.activity?.({ working: true })
    let opened = false
    void (async () => {
      await unanswered
      const open = await this.#opened(session)
      opened = true
      const { harness, root, kind } = open
      const failure = await rests(harness, root, (waiting) => {
        if (this.#busy.get(session) === round) kind.activity?.({ working: true, ...(waiting ? { waiting } : {}) })
      })
      if (this.#closed || this.#busy.get(session) !== round) return
      this.#busy.delete(session)
      kind.activity?.({ working: false })
      const { items } = await root.entries({ order: 'descending' }, 20, undefined, CONTEXT)
      const said = (items.filter((entry) => entry.kind === 'pi.assistant') as { id?: unknown; model?: readonly { content?: unknown }[] }[]).map((entry) => ({ id: String(entry.id ?? ''), text: answerText(entry.model?.at(-1)?.content) }))
      // A run that took all its steps stopped, and did not fail: its agent goes on with what it is given next.
      if (failure?.reason === 'turn_limit' && kind.paused) kind.paused(this.#turns, said.find((entry) => entry.text.trim())?.text ?? '')
      else if (failure) kind.failed?.(`The agent's work ended without an answer: ${failure.detail ? `${failure.detail} (${failure.reason})` : failure.reason}`)
      else kind.settled?.(said[0]?.text ?? '', said[0]?.id ?? '')
      await this.#rest(session)
      this.#rested(session)
    })().catch((error) => {
      // Stopped, given more, or closed meanwhile: whoever did that goes on from here.
      if (this.#closed || this.#busy.get(session) !== round) return
      this.#busy.delete(session)
      // A Session that cannot be opened is told to whoever gave it the message.
      if (opened) this.#options.report?.(error)
    })
  }

  /** Closes the Session's harness, unless it has work again: once its subagents are stopped, where they are being stopped. */
  async #rest(session: string): Promise<void> {
    await this.#dismissing.get(session)?.catch(() => {})
    const open = this.#open.get(session)
    if (!open || this.#busy.has(session)) return
    this.#open.delete(session)
    const closing = open.then(({ harness }) => harness.close(CONTEXT), () => {}).finally(() => {
      if (this.#closing.get(session) === closing) this.#closing.delete(session)
    })
    this.#closing.set(session, closing)
    await closing
  }

  /** Tells that the Session rests, unless it was given more meanwhile. */
  #rested(session: string): void {
    if (this.#closed || this.#busy.has(session) || this.#open.has(session)) return
    try { this.#options.rested?.(session) } catch (error) { this.#options.report?.(error) }
  }

  #opened(session: string): Promise<Open> {
    let open = this.#open.get(session)
    if (!open) {
      const opening = open = this.#start(session)
      this.#open.set(session, opening)
      opening.catch(() => {
        if (this.#open.get(session) === opening) this.#open.delete(session)
      })
    }
    return open
  }

  /**
   * Opens the Session's harness, makes its agent's conversation when it has none, sets it up as its kind says, and goes
   * on with what a pod before this one left under way.
   */
  async #start(session: string): Promise<Open> {
    await this.#closing.get(session)
    const { models, minds, machines } = this.#options, report = this.#options.report ?? (() => {})
    const mind = minds.of(session), model = { provider: mind.provider, modelId: mind.modelId }
    const kind = this.#options.kind(session)
    if (!kind) throw new Error(`Session ${session} has no agent`)
    const home = kind.location
    let harness: Harness | undefined
    const host = kind.tools.map((spec) => defineTool({
      name: spec.name, description: spec.description, parameters: spec.parameters as never,
      ...(spec.repair ? { prepareArguments: (args: unknown) => spec.repair!((args ?? {}) as Record<string, unknown>) as never } : {}),
      execute: async (args, _api, context) => {
        const called = await kind.call(spec.name, args as Record<string, unknown>, context.abortSignal), last = called instanceof Last, result = last ? called.result : called
        // A round whose calls all end the turn is not followed by a call of the model: the harness ends the run there.
        return { output: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result ?? null) }], ...(last ? { control: { terminate: true } } : {}) }
      },
    }) as ToolRegistration)
    const { toolbox, skills, spent } = this.#options
    // pi's coding tools, with a `bash` whose commands have a time.
    const coding = home ? defineExtension({ name: 'coding-tools',
      tools: [createReadTool(toolbox?.images ? { images: toolbox.images } : {}), createWriteTool(), exactEdit(), bash(this.#options.limits?.seconds, kind.commandDeadline)] as ToolRegistration[] }) : undefined
    // The agent's subagents, as its kind has them: made below, from the tools one works with.
    let crew: Crew | undefined
    const where = (target: Parameters<Crew['locate']>[0]): Promise<Location> => (crew ? crew.locate(target, CONTEXT) : Promise.resolve(home!))
    // What every agent that works somewhere has beyond the tools of its place: the toolbox and the skills.
    const more = home ? [...(toolbox?.tools ?? []), ...(skills ? [skills.tool()] : [])] : []
    // The file and shell tools of the place, and those: the same for the worker and for each subagent.
    const working = home ? [...(coding!.tools ?? []) as ToolRegistration[], ...more] : []
    // Told after the fact, and of no use once the harness closed under it.
    const changed = () => void (harness && crew?.team && kind.team ? crew.team(harness, CONTEXT).then(kind.team, () => {}) : undefined)
    const waits = new Waits(), permit = home ? kind.permit : undefined
    crew = home ? kind.crew?.({ mind: minds.subagent, machines, home, tools: working, changed, turns: this.#turns, waits,
      ...(this.#options.subagents ? { limit: this.#options.subagents } : {}), ...(this.#options.limits?.subagent ? { budget: this.#options.limits.subagent } : {}) }) : undefined
    const meter = home && kind.meter ? new Meter({ models, worker: { mind, turns: this.#turns }, subagent: { mind: minds.subagent, ...crew?.budget }, waits }) : undefined
    /** A call waits no longer for the person's word: it was decided, went ahead, or ended. */
    const over = (task: TaskId) => { waits.end(task); permit?.over(task) }
    const shown = (args: Record<string, unknown>) => [args.command, args.path, args.query, args.url, args.resource, args.summary, args.message, args.input, args.task, args.question].find((value) => typeof value === 'string') as string | undefined
    const registry = createRegistry()
    if (coding) registry.install(coding)
    if (crew) registry.install(crew.extension)
    if (more.length) registry.install(defineExtension({ name: 'toolbox', tools: more }))
    // The agent's own conversation is told its sections; those of its subagents are not. Which skills there are, an
    // agent that works somewhere and its subagents alike are told, where the agent's sections have it.
    let own: number | undefined
    // The same model response can start several tools. Carry only its public text
    // to their existing activity events. A later generation replaces the map.
    let question: string | undefined
    const updates = new Map<string, NonNullable<Activity['progress']>>()
    const told = home && skills ? (kind.sections?.includes('skills') ? kind.sections : ['skills' as const, ...(kind.sections ?? [])]) : (kind.sections ?? []).filter((one) => one !== 'skills')
    registry.install(defineExtension({ name: 'host', tools: host,
      sections: told.map((one) => (one === 'skills' ? skills!.section() : section(one.key, (input) => (input.conversationId === own ? one.render() : undefined)))),
      hooks: [hook(ToolTask, { beforeTool: async (call, api, context) => {
        const { name } = call, args = (call.arguments ?? {}) as Record<string, unknown>
        const detail = shown(args)
        const agent = await crew?.name(api, api.conversationId, CONTEXT)
        const progress = api.conversationId === own && !call.parent ? updates.get(call.id) : undefined
        kind.activity?.({ working: true, ...(agent ? { agent } : {}), ...(name ? { tool: name } : {}), ...(progress ? { progress } : {}), ...(detail ? { detail: detail.replace(/\s+/g, ' ').slice(0, 160) } : {}) })
        if (!permit || !WRITERS.has(name)) return undefined
        return gate(permit, async () => ({ ...(agent ? { agent } : {}), tool: name, args,
          place: await where({ read: api, conversationId: api.conversationId, cwd: (await api.snapshot(AgentDoc, api.conversationId, context))?.cwd }) }), api, context,
        (waiting) => (waiting ? waits.begin(api.taskId, api.conversationId) : waits.end(api.taskId)))
      },
      // What the run used so far is told with each result, after it: what the conversation held before stays as it was, and as it is cached.
      afterTool: (_call, result, api) => {
        over(api.taskId)
        return meter ? meter.told(api.conversationId, result) : result
      } }),
      ...(meter ? [hook(GenerationTask, { beforeRequest: (_request, api) => { meter.asked(api.conversationId); return undefined }, afterResponse: (message, api) => { meter.answered(api.conversationId, message) } })] : []),
      ...(kind.progressFor ? [hook(GenerationTask, {
        beforeRequest: (request, api) => {
          if (api.conversationId !== own) return undefined
          updates.clear()
          const input = request.messages.findLast(message => message.role === 'user')
          const content = input?.content
          question = kind.progressFor?.(answerText(Array.isArray(content) ? content.slice(0, 1) : content))
          return undefined
        },
        afterResponse: (message, api) => {
          if (api.conversationId !== own || !question) return
          const calls = message.content.filter(block => block.type === 'toolCall')
          if (!calls.length) return
          const text = answerText(message.content).trim()
          if (text && text.length <= 320) for (const call of calls) updates.set(call.id, { id: question, text })
        },
      })] : []),
      // Every answer of a model is counted for the person, whichever agent asked: what goes wrong with the count is not the agent's to hear of.
      ...(spent ? [hook(GenerationTask, { afterResponse: (message) => { try { spent(message) } catch (error) { report(error) } } })] : []),
      // How things stand goes with the request alone, after the last thing the agent was given: what is stored, and cached, stays as it was.
      hook(GenerationTask, { beforeRequest: (request, api) => {
        const current = api.conversationId === own ? kind.current?.() : undefined
        if (!current) return undefined
        const messages = kind.window?.(request.messages) ?? request.messages
        const at = messages.findLastIndex((message) => message.role === 'user')
        if (at < 0) return undefined
        return { messages: messages.map((message, index) => (index !== at || message.role !== 'user' ? message
          : { ...message, content: [...(typeof message.content === 'string' ? [{ type: 'text' as const, text: message.content }] : message.content), { type: 'text' as const, text: `\n${current}` }] })) }
      } }),
      // A conversation that is kept short is cut with the summary it was given: the model is not asked for one.
      hook(CompactionTask, { beforeCompact: (_compaction, api) => (kind.bound && api.conversationId === own ? { kind: 'summary' as const, summary: kind.bound.summary } : undefined) })] }))
    harness = await Harness.open(await openNodeSqliteStorage(this.#options.state(session)), {
      models, registry,
      // Never this pod: a conversation without a place has no environment, and its file and shell tools fail.
      env: async (target) => (home ? machines.at(await where(target)) : undefined),
      onReport: (it) => report(new Error(`The harness of ${session} reports ${it.kind}`, { cause: it.error })),
    }, CONTEXT)
    try {
      // The threshold is counted from the model's window: above it, the next request waits for the cut.
      const window = models.getModel(model.provider, model.modelId)?.contextWindow ?? 0
      const compaction = kind.bound && window > kind.bound.tokens ? { reserveTokens: window - kind.bound.tokens, keepRecentTokens: kind.bound.keep, backgroundTokens: 0 } : undefined
      const agent = { model, thinkingLevel: mind.thinking, ...(kind.instructions === undefined ? {} : { instructions: kind.instructions }), ...(home ? { cwd: home.folder, maxTurns: this.#turns } : {}),
        tools: [...working, ...host, ...(crew?.tools ?? [])], ...(compaction ? { compaction } : {}) }
      const root = await harness.root(CONTEXT, { agent })
      own = root.id
      meter?.own(root.id)
      // A conversation from before is set up as its kind is now: also one that had instructions, of a kind that has none any more.
      await root.configure({ ...agent, instructions: kind.instructions ?? null }, CONTEXT)
      // Subagents there are think with the model the deployment has for them now, as the agent does.
      await crew?.opened?.(harness, minds.subagent, CONTEXT)
      harness.resume()
      return { harness, root, kind, ...(crew ? { crew } : {}), ...(meter ? { meter } : {}) }
    } catch (error) {
      await harness.close(CONTEXT).catch(() => {})
      throw error
    }
  }
}
