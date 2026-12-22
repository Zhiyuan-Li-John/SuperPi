/**
 * The tools a project's team works with: the lead's (`member`, `assign`, `stop`, `document`, `list`) and a member's
 * (`ask`, `answer`, `wait`, `copy`). Each makes its change in one commit of the project's harness, with the chat's line of it.
 *
 * The lead gives a task and goes on: the member's answer comes back to it as a message, which the project's host
 * sends when the member's run ends. A member that asks waits where it is: its call sleeps until the one it asked has
 * answered, so a member's run is never over while it waits, and what it says last is the answer to its own request.
 * What a member is asked while it is at work reaches it after the step it is at, and it answers with `answer` and goes on.
 * No answer is asked for twice, and no one answers by itself: the loops there are, the models make, and `LIMITS` end.
 */
import type { Context } from '@earendil-works/chord/context'
import { type AgentChange, type ConversationId, configure, defineTool, type EntryId, InboxDoc, LiveDoc, SubmissionSettled, type ToolRegistration, type Tx } from '@earendil-works/pi-durable'
import { int, obj, opt, str } from '@earendil-works/pi-schema'
import { type Location, type Place } from '../cell/locations.ts'
import { CLOUD } from '../cell/machines.ts'
import { COPY, type Copied, NoCopy, sized } from '../cell/transfer.ts'
import { Board, type BoardState, Came, current, depth, halt, LEAD, LIMITS, type Line, made, type Member, nameOf, noted, PERSON, Refused, request, rouse, said, type Station, taskOf, waitsFor, write } from './board.ts'

/** Seconds a member waits at most in one call of `wait`. */
const WAIT = 3600
/** Entries of a folder the lead is told at most. */
const LISTED = 200

/** What the tools need of the project they are a team's in. */
export type TeamHost = {
  /** The lead's conversation. */
  lead: () => ConversationId
  /** What a member is set up with, all but where it works: who thinks in it, its tools, its instructions, the steps one of its runs takes. */
  member: () => AgentChange
  /** The machines the project's members work on, the cloud's first, each with the project's folder there. */
  places: () => (Place & Station)[]
  /** Whether a machine answers now. */
  reachable: (machine: string) => Promise<boolean>
  /** Makes the project's folder on a machine, where it is not there. */
  prepare: (location: Location) => Promise<void>
  /** Why no work starts for the person now: they spent what a day may cost. */
  over: () => string | undefined
  /** Writes the project's document; refuses one that is too long. */
  describe: (text: string) => void
  /** The entries of a folder of the project's folder on the cloud's machine. */
  list: (path: string, context: Context) => Promise<{ name: string; kind: string; size: number }[]>
  /** Copies a file or a folder from one of the project's machines to another. */
  copy: (from: Location, path: string, to: Location, target: string, context: Context) => Promise<Copied>
}

const reply = (text: string, isError = false) => ({ output: [{ type: 'text' as const, text }], ...(isError ? { isError } : {}) })
/** Carries a call out; what it is refused with is what the model reads. */
const refusing = async <T>(work: () => Promise<T>): Promise<T | ReturnType<typeof reply>> => {
  try {
    return await work()
  } catch (error) {
    if (error instanceof Refused || error instanceof NoCopy) return reply(error.message, true)
    throw error
  }
}

const NAME = /^[^\s\\/:*?"<>|@\u0000-\u001f.][^\\/:*?"<>|@\u0000-\u001f]*$/
/**
 * A member's name as it is kept: what the person reads, and writes after an @.
 * @throws Refused for one that cannot be a name.
 */
export function memberName(given: string): string {
  const name = given.normalize('NFC').trim()
  if (!NAME.test(name) || [...name].length > LIMITS.name || name === LEAD || name === PERSON) {
    throw new Refused(`A member's name has at most ${LIMITS.name} characters, without @ / \\ : or a leading dot, and is not "${LEAD}" or "${PERSON}"`)
  }
  return name
}

/** Refuses one more request than a team makes on its own between two messages of the person, and any once the day's budget is spent. */
function room(host: TeamHost, board: Readonly<BoardState>): void {
  const over = host.over()
  if (over) throw new Refused(`No new work starts today: ${over} Say so in your final response.`)
  if (board.requests >= LIMITS.requests) {
    throw new Refused(`The team made ${board.requests} requests since the person last wrote, which is as many as it makes on its own. No more are taken until the person writes again: `
      + 'end with what there is, and say in your final response where the work stands and what would come next.')
  }
}

/** The members as whoever names one wrongly is told. */
const known = (board: Readonly<BoardState>): string => Object.keys(board.members).join(', ') || 'none yet'

/**
 * Where a member that is written works: on the machine named, or without one on the cloud's, in the project's folder
 * there, which is made first. Undefined for a member there is that stays where it is.
 * @throws Refused when the brief is none or too long, the project has no such machine, or the machine does not answer.
 */
export async function placed(host: TeamHost, before: Member | undefined, machine: string | undefined, brief: string): Promise<Station | undefined> {
  if (!brief.trim()) throw new Refused('A member needs a brief: what it is responsible for')
  if (Buffer.byteLength(brief) > LIMITS.brief) throw new Refused(`The brief has ${Buffer.byteLength(brief)} bytes and may have ${LIMITS.brief} at most: keep to what the member needs to know for all of its work`)
  if (before && (machine === undefined || (machine === before.machine && authorized(host, before)))) return undefined
  const places = host.places(), place = places.find((one) => one.machine === (machine ?? CLOUD))
  if (!place) throw new Refused(`The project has no machine ${machine ?? CLOUD}: it has ${places.map((one) => one.machine).join(', ') || 'none'}. The person gives a project its machines on the project's page.`)
  if (!(await host.reachable(place.machine))) throw new Refused(`The machine ${place.machine} is not connected now: a member works there once it is`)
  const location = { machine: place.machine, folder: place.folder, ...(place.grant ? { grant: place.grant } : {}) }
  if (!authorized(host, location)) throw new Refused('The project no longer has this device.')
  await host.prepare(location)
  return location
}

export function authorized(host: TeamHost, station: Station): boolean {
  return station.machine === CLOUD || (!!station.grant && host.places().some(place =>
    place.machine === station.machine && place.grant === station.grant && place.folder === station.folder))
}

function available(host: TeamHost, member: Member): void {
  if (!authorized(host, member)) throw new Refused(`The member's device ${member.machine} is no longer authorized for this project.`)
}

/**
 * Writes a member, inside a commit: a new one gets a conversation of its own, set up to work at `location`; one there
 * is gets its brief written anew, and another place only while it rests. The chat says who joined, or changed.
 * @throws Refused when the team is full, the member is at work where it is to move from, or it is the person's and the lead writes.
 */
export async function enroll(tx: Tx, host: TeamHost, member: { name: string; brief: string; location: Station | undefined; by: Member['by'] }): Promise<'joined' | 'changed'> {
  const board = await tx.doc(Board), { name, brief, location, by } = member, before = board.members[name]
  if (location && !authorized(host, location)) throw new Refused('The project no longer has this device.')
  if (before) {
    if (by === 'lead' && before.by === 'person') {
      throw new Refused(`The member ${name} is the person's: they wrote its brief, and they change it. Say in your final response what you would change in it and why, or write another member for the work it does not cover.`)
    }
    if (by === 'lead' && location) throw new Refused('Only the person can change a member’s machine.')
    if (location && ((await tx.doc(LiveDoc, before.conversation)).run || Object.values(board.nodes).some((node) => node.state === 'working' && node.to === name))) {
      throw new Refused(`${name} is at work on ${before.machine}: it moves to another machine once it rests`)
    }
    if (location) {
      await configure(tx, before.conversation, { cwd: location.folder })
      delete before.grant
    }
    Object.assign(before, { brief, by, ...location })
    await write(tx, board, { type: 'member', at: Date.now(), name, by, change: 'changed', machine: before.machine })
    return 'changed'
  }
  const count = Object.keys(board.members).length
  if (count >= LIMITS.members) throw new Refused(`The team has ${count} members, which is as many as it has: give the work to one of ${known(board)}.`)
  if (!location) throw new Error(`The member ${name} has no place to work`)
  const conversation = await tx.createConversation({ ownership: { kind: 'ownerless' } })
  await configure(tx, conversation.id, { ...host.member(), cwd: location.folder })
  board.members[name] = { conversation: conversation.id, brief, ...location, by, at: Date.now() }
  await write(tx, board, { type: 'member', at: Date.now(), name, by, change: 'joined', machine: location.machine })
  return 'joined'
}

/** The lead's tools. */
export function leadTools(host: TeamHost): ToolRegistration[] {
  return [
    defineTool({
      name: 'member',
      description: 'Write a member of the team: a new one, or the brief of one you wrote before, whole. A member is an agent of its own that stays: it keeps its conversation, and works on one machine in the project\'s folder there. '
        + `The team has at most ${LIMITS.members} members. A member the person wrote is theirs to change.`,
      parameters: obj({
        name: str({ description: `The member's name, at most ${LIMITS.name} characters, in the person's language: what the person reads in the chat, and writes after an @ to reach it.` }),
        brief: str({ description: 'What the member is responsible for, how its results are to be checked, and what is not its job: Markdown, in the person\'s language. It reads this with its instructions, in every run.' }),
        machine: opt(str({ description: 'Project machine for a new member. Defaults to cloud. An existing member stays on its machine.' })),
      }),
      replay: 'safe',
      execute: (args, api, context) => refusing(async () => {
        const name = memberName(args.name), brief = args.brief.trim()
        const before = (await api.snapshot(Board, context))?.members[name], machine = args.machine?.trim()
        if (before?.by === 'person') throw new Refused(`The member ${name} is the person's: they wrote its brief, and they change it.`)
        if (before && machine && machine !== before.machine) throw new Refused(`${name} works on ${before.machine}. Only the person can change its machine.`)
        const location = await placed(host, before, before ? undefined : machine || undefined, brief)
        const change = await api.commit((tx) => enroll(tx, host, { name, brief, location, by: 'lead' }), context)
        return reply(`${name} ${change}.`)
      }),
    }),
    defineTool({
      name: 'assign',
      description: 'Give a member a task. The call returns at once and the member works on its own: when its run ends, its final response reaches you as a message, which starts your next turn. '
        + 'Members you give tasks in one turn work side by side; a task for a member that is at work waits behind what it does.',
      parameters: obj({
        to: str({ description: 'The member, by its name.' }),
        task: str({ description: 'What it is to find out or make, complete enough to act on alone: what is known that bears on it, what the result must hold, and what is out of scope. It does not read your conversation.' }),
        under: opt(str({ description: 'The request (such as t3) whose question this task serves: the task it works out a part of, or whose result it checks. Without it, the task goes beside the one your turn is about.' })),
      }),
      replay: 'safe',
      execute: (args, api, context) => refusing(async () => {
        const to = args.to.trim(), target = (await api.snapshot(Board, context))?.members[to]
        const handle = target && await api.conversation(target.conversation, context)
        const id = await api.commit(async (tx) => {
          const board = await tx.doc(Board)
          if (!handle || board.members[to]?.conversation !== handle.id) throw new Refused(`The team has no member ${to}: it has ${known(board)}. Write one with member first.`)
          const before = await made(tx, board, handle.id, `ask:${api.taskId}`)
          if (before) return before
          available(host, board.members[to]!)
          const task = args.task.trim(), under = args.under?.trim()
          if (!task || task.length > LIMITS.text) throw new Refused(`task must be text of at most ${LIMITS.text} characters`)
          if (under && !board.nodes[under]) throw new Refused(`There is no request ${under}`)
          room(host, board)
          // A task given upon a member's report, or upon its question, goes beside that member's task; one given upon a report follows it.
          const now = await current(tx, board, api.conversationId), about = now.report ?? (now.node && board.nodes[now.node]?.from !== PERSON ? taskOf(board, now.node) : undefined)
          const parent = under ?? (about ? board.nodes[about]?.under ?? about : now.node)
          return request(tx, board, handle, { from: LEAD, to, ...(parent ? { under: parent } : {}), ...(now.report ? { after: now.report } : {}), text: task, requestId: `ask:${api.taskId}` })
        }, context)
        return reply(`${id} is with ${to}. Its answer reaches you as a message when its run ends.`)
      }),
    }),
    defineTool({
      name: 'stop',
      description: 'Stop a member\'s work: what it does now, and the tasks that wait for it. It stays in the team, with its conversation, and takes the next task. No report of what was stopped reaches you.',
      parameters: obj({ member: str({ description: 'The member, by its name.' }) }),
      // A stop that was cut off is not made again by itself: it would hit what the member was given since.
      replay: 'unsafe',
      execute: (args, api, context) => refusing(async () => {
        const name = args.member.trim(), target = (await api.snapshot(Board, context))?.members[name]
        const handle = target && await api.conversation(target.conversation, context)
        if (!handle) throw new Refused(`The team has no member ${name}`)
        const stopped = await api.commit(async (tx) => halt(tx, await tx.doc(Board), (node) => node.to === name, LEAD, name), context)
        await handle.abort(context)
        return reply(stopped.length ? `Stopped ${name}: ${stopped.join(', ')}.` : `${name} had nothing under way.`)
      }),
    }),
    defineTool({
      name: 'document',
      description: 'Write the project\'s document, whole: what the project is to find out, how, and what is established so far. It replaces what the document held. Every member reads it with its instructions, and the person beside the chat.',
      parameters: obj({ text: str({ description: 'The whole document, Markdown, in the person\'s language.' }) }),
      replay: 'safe',
      execute: (args) => refusing(async () => {
        host.describe(args.text)
        return reply('Written.')
      }),
    }),
    defineTool({
      name: 'list',
      description: 'The entries of a folder in the project\'s folder on the cloud machine: `path` relative to it, or without one the project\'s folder itself. Read a file there with read.',
      parameters: obj({ path: opt(str()) }),
      replay: 'safe',
      execute: (args, _api, context) => refusing(async () => {
        const entries = await host.list(args.path?.trim() || '.', context)
        return reply(entries.slice(0, LISTED).map((entry) => `${entry.name}${entry.kind === 'directory' ? '/' : `  ${sized(entry.size)}`}`).join('\n') + (entries.length > LISTED ? `\n… ${entries.length - LISTED} more` : '') || '(empty)')
      }),
    }),
  ] as ToolRegistration[]
}

/** A member's tools beside those of its machine. */
export function memberTools(host: TeamHost): ToolRegistration[] {
  return [
    defineTool({
      name: 'ask',
      description: 'Ask another member, or the lead, a question, and wait for the answer: the call returns with it. A member that is at work reads the question after the step it is at, and answers before it goes on. '
        + 'For what you need to know from someone else\'s work to do your own. What only the person can decide, ask the lead.',
      parameters: obj({
        to: str({ description: `A member's name, or "${LEAD}".` }),
        question: str({ description: 'The question, complete enough to answer alone: the one you ask does not read your conversation.' }),
      }),
      replay: 'safe',
      execute: (args, api, context) => refusing(async () => {
        const to = args.to.trim()
        // Woken by the one asked, which answered in the middle of its work: the answer is the request's line of the chat.
        if ((await api.readSignal(Came, 'told', context))?.kind === 'value') {
          return reply(await api.commit(async (tx) => {
            const line = Object.values((await tx.doc(Board)).nodes).find((node) => node.waits === api.taskId)?.answer
            return ((line === undefined ? undefined : await tx.entry(line as EntryId))?.data as Extract<Line, { type: 'answer' }> | undefined)?.text ?? ''
          }, context) || `${to} answered without a word.`)
        }
        const answered = await api.readSignal(SubmissionSettled, 'answered', context)
        if (answered?.kind === 'value') {
          const settled = answered.value
          if (settled.type === 'write' || settled.status !== 'done') {
            return reply(`${to} did not answer: its run ended without one (${settled.status === 'unanswered' ? settled.reason : settled.status}). Go on with what you know, and say in your final response what is missing.`, true)
          }
          return reply(said((await api.commit((tx) => tx.entry(settled.answer), context))?.model?.at(-1)?.content) || `${to} ended its run without a word.`)
        }
        const target = to === LEAD ? host.lead() : (await api.snapshot(Board, context))?.members[to]?.conversation
        const handle = target && await api.conversation(target, context)
        await api.commit(async (tx) => {
          const board = await tx.doc(Board), from = nameOf(board, api.conversationId)
          if (!handle || (to !== LEAD && board.members[to]?.conversation !== handle.id)) throw new Refused(`The team has no member ${to}: it has ${known(board)}, and the lead ("${LEAD}").`)
          if (await made(tx, board, handle.id, `ask:${api.taskId}`)) return
          if (to !== LEAD) available(host, board.members[to]!)
          const question = args.question.trim()
          if (!question || question.length > LIMITS.text) throw new Refused(`question must be text of at most ${LIMITS.text} characters`)
          if (to === from) throw new Refused('You cannot ask yourself')
          if (waitsFor(board, to, from)) throw new Refused(`${to} waits for an answer that depends on yours: it answers nothing until you have answered. Go on with what you know, and say in your final response what you assumed.`)
          const { node: under } = await current(tx, board, api.conversationId)
          if (depth(board, under) >= LIMITS.depth) throw new Refused(`You are answering a question that was itself asked to answer a question: questions go ${LIMITS.depth} deep, and this would be one more. Answer with what you know, and say what you could not find out.`)
          room(host, board)
          // The lead's turns are short, and it answers one thing in each; a member may be at work for long, and is asked in the middle of it.
          await request(tx, board, handle, { from, to, ...(under ? { under } : {}), text: question, requestId: `ask:${api.taskId}`, waits: api.taskId, steer: to !== LEAD })
        }, context)
        if (handle && to !== LEAD) await api.commit((tx) => rouse(tx, handle.id), context)
        return { kind: 'sleep' as const, signals: [SubmissionSettled.key('answered'), Came.key('told')] }
      }),
    }),
    defineTool({
      name: 'answer',
      description: 'Answer a request that reached you in the middle of a run: a question of another member, or a message of the person. Whoever asked gets `text` at once; '
        + 'you go on with what the run began with, whose answer stays your final response. A task from the lead is not answered this way.',
      parameters: obj({
        request: str({ description: 'The request, such as t7: it is named at the head of the message.' }),
        text: str({ description: 'The answer, complete: whoever asked sees only this text.' }),
      }),
      replay: 'safe',
      execute: (args, api, context) => refusing(async () => {
        const id = args.request.trim(), text = args.text.trim(), lead = await api.conversation(host.lead(), context)
        const to = await api.commit(async (tx) => {
          const board = await tx.doc(Board), me = nameOf(board, api.conversationId), node = board.nodes[id], at = Date.now()
          if (!node || node.to !== me) throw new Refused(`${id} is not a request made to you`)
          if (node.from === LEAD) throw new Refused(`${id} is a task from the lead: the final response of your run answers it`)
          if (node.state !== 'working') {
            // A call that is made again finds its own answer there.
            if (node.answer !== undefined && (await tx.entry(node.answer as EntryId))?.byTaskId === api.taskId) return node.from
            throw new Refused(`${id} is closed: it was ${node.state === 'answered' ? 'answered' : 'stopped'} before`)
          }
          if (!text || text.length > LIMITS.text) throw new Refused(`text must be text of at most ${LIMITS.text} characters`)
          if (!lead) throw new Error('The project has no lead')
          Object.assign(node, { state: 'answered', ended: at })
          delete board.open[node.submission]
          // The asker's call wakes; of what the person asked, the lead reads with what it is given next.
          if (node.waits) await tx.signal(node.waits, Came, 'told', {})
          else if (node.from === PERSON) await lead.admit(tx, noted(id, node, `[${id} · ${me} answered]\n${text}`, at))
          node.answer = await write(tx, board, { type: 'answer', at, node: id, from: me, to: node.from, text })
          return node.from
        }, context)
        return reply(`${to === PERSON ? 'The person' : to} has your answer to ${id}. Go on with what you were doing.`)
      }),
    }),
    defineTool({
      name: 'wait',
      description: `Wait for a computation that runs on its own, such as one you started detached: the call returns after \`seconds\` (at most ${WAIT}), or sooner when a request reaches you, and costs nothing meanwhile. Then look at how it stands.`,
      parameters: obj({ seconds: int({ minimum: 1, maximum: WAIT }) }),
      replay: 'safe',
      execute: async ({ seconds }, api, context) => {
        const until = await api.memo('until', api.now() + seconds * 1000, context)
        if (api.now() >= until) return reply(`Waited ${seconds} seconds.`)
        // A request ends the wait: one that woke it, or one that came while the model was about to wait.
        if (api.wake?.reason === 'signal' || await api.commit(async (tx) => (await tx.doc(InboxDoc, api.conversationId)).items.some((item) => item.mode === 'steer'), context)) {
          return reply(`A request reached you after ${Math.max(0, seconds - Math.ceil((until - api.now()) / 1000))} of the ${seconds} seconds: it follows.`)
        }
        return { kind: 'sleep' as const, until, signals: [Came.key('asked')] }
      },
    }),
    defineTool({
      name: 'copy',
      description: [
        'Copies a file or a folder from one of the project\'s machines to another, which do not reach each other: `path` on `from` becomes `target` on `to`, the path the copy itself is to have.',
        'A path is full, or relative to the project\'s folder on that machine. What is there under the same name is replaced, a folder merged into; links are left out.',
        `One copy carries at most ${COPY.files} files and ${sized(COPY.bytes)}: work on larger data where it is, and copy what the work elsewhere needs, or what it made.`,
      ].join(' '),
      parameters: obj({ from: str({ description: 'The machine the file is on.' }), path: str(), to: str({ description: 'The machine it is copied to.' }), target: str() }),
      // A copy cut short is made again: it replaces what it had landed.
      replay: 'safe',
      execute: (args, _api, context) => refusing(async () => {
        const places = host.places(), from = places.find((place) => place.machine === args.from), to = places.find((place) => place.machine === args.to)
        if (!from || !to) throw new Refused(`copy is between two of the project's machines: ${places.map((place) => place.machine).join(', ')}`)
        if (from.machine === to.machine) throw new Refused('copy is between two machines: on one machine, use its shell')
        const copied = await host.copy(from, args.path, to, args.target, context)
        return reply(`Copied ${copied.files} file${copied.files === 1 ? '' : 's'} (${sized(copied.bytes)}) to ${to.machine}:${copied.path}${copied.skipped ? `; ${copied.skipped} link${copied.skipped === 1 ? '' : 's'} left out` : ''}.`)
      }),
    }),
  ] as ToolRegistration[]
}
