/**
 * What a project's team has under way, and what it did: the session's one document of its harness.
 *
 * A project has two layers, as p2 has: a lead (the harness's root conversation) and members, each a conversation of
 * its own that stays. Everything that happens between them is one thing: a request, made to one of them, that its run
 * answers with its last words. The person asks the lead or a member, the lead gives a member a task, a member asks
 * another member or the lead. A request is a node here, and a line of the chat; its answer is another line. The chat
 * and the tree are two readings of the same records.
 *
 * The chat's lines are the entries of a conversation that never runs (`log`), written in the commit that admits the
 * request or records its answer: what the chat says happened, and nothing else did.
 */
import { type ConversationId, defineDoc, defineSignal, LiveDoc, type SubmissionDraft, type SubmissionId, type TaskId, type Tx } from '@earendil-works/pi-durable'
import { obj } from '@earendil-works/pi-schema'
import type { Upload } from '../cell/uploads.ts'

/** Who a request is from or to beside the members, by their names. */
export const LEAD = 'lead', PERSON = 'person'

/**
 * What bounds a team, whatever its models do: how many members it has, how many requests it makes between two
 * messages of the person, how deep a question about a question goes, and how long what is written may be.
 */
export const LIMITS = { members: 12, requests: 60, depth: 2, brief: 4000, name: 30, text: 20_000, title: 160 }

/**
 * A request: who asked whom, under which request, upon whose answer, and how it stands. `ask` and `answer` are its
 * lines of the chat; `waits` is the call of a member's `ask` that sleeps until it is answered.
 */
export type Node = { from: string; to: string; under?: string; after?: string; title: string; state: 'working' | 'answered' | 'failed' | 'stopped';
  at: number; ended?: number; submission: SubmissionId; ask: number; answer?: number; waits?: TaskId }
/** A grant belongs to one project and one installation. The cloud needs no grant. */
export type Station = { machine: string; folder: string; grant?: string }
/** A member: its conversation, what it is for, where it works, and who wrote it. */
export type Member = Station & { conversation: ConversationId; brief: string; by: 'lead' | 'person'; at: number }
/** A submission that is followed until it settles: a request (`node`), or the report of one to the lead (`report`). */
export type Open = { node?: string; report?: string }
export type BoardState = {
  /** The conversation that holds the chat's lines; 0 before it is made. */
  log: ConversationId
  /** Requests so far: the next one is `t<count + 1>`. */
  count: number
  /** Requests the team made since the person last wrote. */
  requests: number
  nodes: Record<string, Node>
  members: Record<string, Member>
  open: Record<string, Open>
  /** The lines that tell an answer, by the answer's entry: one answer that settles two requests is told once. */
  voiced: Record<string, number>
}

export const Board = defineDoc<BoardState>({ kind: 'superpi.project.board', version: 1, scope: 'session',
  initial: () => ({ log: 0 as ConversationId, count: 0, requests: 0, nodes: {}, members: {}, open: {}, voiced: {} }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64 })

/**
 * What wakes a call of a member that sleeps, before what it sleeps for comes: under `told` one that asked, when the
 * one it asked answered in the middle of its own work; under `asked` one that waits for a computation, when a request
 * reaches the member.
 */
export const Came = defineSignal({ name: 'superpi.project.came', version: 1, schema: obj({}) })

/** The kind of the chat's entries. */
export const LINE = 'project.line'
/** A line of the chat. */
export type Line = { at: number } & (
  | { type: 'ask'; node: string; from: string; to: string; under?: string; text: string; files?: Upload[] }
  | { type: 'answer'; node: string; from: string; to: string; text: string }
  /** The lead's words after a member's report: to the person. */
  | { type: 'say'; from: string; text: string }
  /** A run that ended without an answer. */
  | { type: 'fail'; node?: string; from: string; reason: string }
  | { type: 'stop'; by: string; nodes: string[]; member?: string }
  | { type: 'member'; name: string; by: string; change: 'joined' | 'changed' | 'left'; machine: string })

export { Refused } from '../cell/tools.ts'

/** The member a conversation is, by name; the lead for any other. */
export const nameOf = (board: Readonly<BoardState>, conversation: ConversationId): string =>
  Object.entries(board.members).find(([, member]) => member.conversation === conversation)?.[0] ?? LEAD

/** What a conversation's run works on: the first of the run's inputs that is followed. */
export async function current(tx: Tx, board: Readonly<BoardState>, conversation: ConversationId): Promise<Open> {
  for (const id of (await tx.doc(LiveDoc, conversation)).run?.inputs ?? []) if (board.open[id]) return board.open[id]
  return {}
}

/** Whether `to` waits, directly or through others, for an answer of `from`: a question from `from` to `to` would then never be answered. */
export function waitsFor(board: Readonly<BoardState>, to: string, from: string): boolean {
  const seen = new Set<string>()
  const reach = (name: string): boolean => name === from || (!seen.has(name) && (seen.add(name),
    Object.values(board.nodes).some((node) => node.state === 'working' && node.from === name && node.from !== LEAD && node.from !== PERSON && reach(node.to))))
  return reach(to)
}

/**
 * How many questions deep a request is: 0 for what the person or the lead gave, 1 for a question a member asked to
 * do that, 2 for one asked to answer that question, and so on.
 */
export const depth = (board: Readonly<BoardState>, id: string | undefined): number => {
  let count = 0
  for (let node = id ? board.nodes[id] : undefined; node && node.from !== LEAD && node.from !== PERSON && count < 64; node = node.under ? board.nodes[node.under] : undefined) count++
  return count
}

/** The task a question was asked to do: the request above it that the lead or the person gave; a request that is one, itself. */
export const taskOf = (board: Readonly<BoardState>, id: string): string => {
  let at = id
  for (let node = board.nodes[at], steps = 0; node?.under && node.from !== LEAD && node.from !== PERSON && steps < 64; node = board.nodes[at], steps++) at = node.under
  return at
}

/** What whoever is asked reads first: the request's id, and who asks. */
export const heading = (id: string, from: string): string =>
  `[${id} · ${from === PERSON ? 'from the person' : from === LEAD ? 'task from the lead' : `question from ${from}`}]`

/** The text of what a model said last in an entry. */
export const said = (content: unknown): string => (typeof content === 'string' ? content : Array.isArray(content)
  ? content.flatMap((block: { type?: string; text?: string }) => (block.type === 'text' ? block.text ?? '' : [])).join('\n') : '').trim()

/** Appends a line to the chat, inside a commit; gives the line's id. */
export async function write(tx: Tx, board: Readonly<BoardState>, line: Line): Promise<number> {
  return Number((await tx.appendEntry(board.log, { kind: LINE, data: line })).id)
}

/**
 * How the team stands, as the lead reads it at the end of each message it is given: who is at what, who waits for
 * whom, and how many requests are left. It is written with the message, and stays as it was written: what the lead
 * was told is what its model is asked with from then on, and what was asked before is not asked anew.
 */
export function stands(board: Readonly<BoardState>): string {
  const working = Object.entries(board.nodes).filter(([, node]) => node.state === 'working'), minutes = (at: number) => Math.max(0, Math.round((Date.now() - at) / 60_000))
  const lines = working.filter(([, node]) => node.to !== LEAD).map(([id, node]) => {
    const asked = working.find(([, other]) => other.from === node.to)
    return `- ${id} ${node.to}, given by ${node.from === PERSON ? 'the person' : node.from === LEAD ? 'you' : node.from} ${minutes(node.at)} min ago${asked ? `; waits for ${asked[1].to} (${asked[0]})` : ''}: ${node.title}`
  })
  return [`<team at="${new Date().toISOString()}">`, ...(lines.length ? ['Under way:', ...lines] : ['No member has anything under way.']),
    `The team made ${board.requests} of the ${LIMITS.requests} requests it makes on its own before the person writes again.`, '</team>'].join('\n')
}

export type Asking = { from: string; to: string; under?: string; after?: string; text: string;
  /** What the one asked reads after the request itself: where the person's files are. */
  more?: string; files?: Upload[]; requestId: string;
  /** The call that sleeps until the request is answered: a member's `ask`. */
  waits?: TaskId
  /** Whether the request reaches one that is at work after the step it is at, and not after all it does. */
  steer?: boolean }
/** The conversation a request is made to: the lead's, or a member's. */
export type Asked = { id: ConversationId; admit: (tx: Tx, draft: SubmissionDraft) => Promise<SubmissionId> }

/** What the lead reads of what the person asked a member directly, and of its answer: a note in its conversation, which starts nothing. */
export const noted = (id: string, node: Readonly<Node>, heard: string, at: number): SubmissionDraft => ({ type: 'write', requestId: `told:${id}`,
  entry: { kind: 'project.note', model: [{ role: 'user', content: `[${id} · the person asked ${node.to} directly]\n${node.title}\n\n${heard}`, timestamp: at }] } })

/**
 * Makes a request, inside the commit that admits it: its node, its line of the chat, and the submission to follow.
 * What the lead is asked ends with how the team stands, this request among what is under way. One that steers reaches
 * a member that is at work after the step it is at.
 * The admission is the commit's first write to a table, so whoever calls this has read what it reads of tables before.
 */
export async function request(tx: Tx, board: BoardState, asked: Asked, asking: Asking): Promise<string> {
  const id = `t${board.count + 1}`, at = Date.now(), { from, to, under, after, text, waits } = asking
  board.count++
  if (from !== PERSON) board.requests++
  // The request stands among what is under way before it is admitted: the lead reads how the team stands with it.
  board.nodes[id] = { from, to, ...(under ? { under } : {}), ...(after ? { after } : {}), title: [...text.replace(/\s+/g, ' ')].slice(0, LIMITS.title).join(''), state: 'working', at, submission: 0 as SubmissionId, ask: 0,
    ...(waits ? { waits } : {}) }
  const node = board.nodes[id]!
  const content = [`${heading(id, from)}\n${text}`, ...(asking.more ? [asking.more] : []), ...(to === LEAD ? [stands(board)] : [])].join('\n\n')
  node.submission = await asked.admit(tx, { type: 'input', content, entry: { kind: 'project.request', data: { node: id } },
    requestId: asking.requestId, whenBusy: asking.steer ? 'steer' : 'followUp', ...(waits ? { notify: { taskId: waits, key: 'answered' } } : {}) })
  node.ask = await write(tx, board, { type: 'ask', at, node: id, from, to, ...(under ? { under } : {}), text, ...(asking.files?.length ? { files: asking.files } : {}) })
  board.open[node.submission] = { node: id }
  return id
}

/**
 * Wakes a member that waits for a computation, for what it was just asked. In a commit of its own, after the one that
 * asked: a signal is delivered before a commit writes anything else, and so is a request admitted. A member whose
 * model is only about to wait is not woken, and finds the request as its wait begins.
 */
export async function rouse(tx: Tx, conversation: ConversationId): Promise<void> {
  const waits = (await tx.doc(LiveDoc, conversation)).tools?.find((slot) => slot.name === 'wait' && slot.status !== 'done')?.taskId
  if (waits) await tx.signal(waits, Came, 'asked', {})
}

/** The request a submission of a conversation was made as, when it was: a call that is made again makes none. */
export async function made(tx: Tx, board: Readonly<BoardState>, conversation: ConversationId, requestId: string): Promise<string | undefined> {
  const before = await tx.submissionByRequest(conversation, requestId)
  return before && Object.entries(board.nodes).find(([, node]) => node.submission === before.id)?.[0]
}

/**
 * Ends the requests `which` picks without an answer, inside a commit: they are stopped, followed no longer, and the
 * chat says so. Gives their ids.
 */
export async function halt(tx: Tx, board: BoardState, which: (node: Node) => boolean, by: string, member?: string): Promise<string[]> {
  const stopped = Object.entries(board.nodes).filter(([, node]) => node.state === 'working' && which(node))
  for (const [, node] of stopped) {
    node.state = 'stopped'
    node.ended = Date.now()
    delete board.open[node.submission]
  }
  if (stopped.length) await write(tx, board, { type: 'stop', at: Date.now(), by, nodes: stopped.map(([id]) => id), ...(member ? { member } : {}) })
  return stopped.map(([id]) => id)
}
