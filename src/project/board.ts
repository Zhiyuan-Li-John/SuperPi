/**
 * What a project's team has under way, and what it did: the session's one document of its harness.
 *
 * One durable session hosts the lead, persistent station conversations and one-shot helpers.
 * They collaborate through requests, each admitted to a particular conversation, that its run
 * answers with its last words. The person asks the lead or a member, the lead gives a member a task, a member asks
 * another member or the lead. A request is a node here, and a line of the chat; its answer is another line. The chat
 * and the tree are two readings of the same records.
 *
 * The chat's lines are the entries of a conversation that never runs (`log`), written in the commit that admits the
 * request or records its answer: what the chat says happened, and nothing else did.
 */
import { type ConversationId, defineDoc, defineSignal, LiveDoc, type SubmissionDraft, type SubmissionId, type TaskId, type Tx } from '@earendil-works/pi-durable'
import { obj } from '@earendil-works/pi-schema'
import { Refused } from '../cell/tools.ts'
import type { Evidence } from './evidence.ts'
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
export type Node = { from: string; to: string; under?: string; after?: string; origin?: string; title: string;
  /** Later public replies from the lead, in addition to the original turn. */
  reports?: { at: number; line: number; reason?: string }[]
  state: 'working' | 'answered' | 'failed' | 'stopped';
  interrupted?: string; replyKind?: 'combined'; machine?: string; once?: boolean; protocol?: number; notesVersion?: number; inputs?: string[]; retryOf?: string; checkpoint?: { job: string; until: number; reconnectUntil?: number }; reason?: string
  at: number; ended?: number; submission: SubmissionId; ask: number; answer?: number; waits?: TaskId }
/** A grant belongs to one project and one installation. The cloud needs no grant. */
export type Station = { machine: string; folder: string; grant?: string }
/** A member: its conversation, what it is for, where it works, and who wrote it. */
export type Member = Station & { inputFolder?: string; conversation: ConversationId; brief: string; by: 'lead' | 'person'; at: number; once?: boolean }
/** A submission that is followed until it settles: a request (`node`), or the report of one to the lead (`report`). */
export type Open = { node?: string; report?: string }
export type BoardState = {
  evidence?: Record<string, Evidence>
  /** Grant that recorded an external job. Never copied to another member or exported. */
  jobGrants?: Record<string, string>
  archived?: Record<string, Member>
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
/** A hint to recheck the original device. It grants no access and says nothing about the job. */
export const Contact = defineSignal({ name: 'superpi.project.contact', version: 1, schema: obj({}) })

/** The kind of the chat's entries. */
export const LINE = 'project.line'
/** A line of the chat. */
export type Line = { at: number } & (
  | { type: 'ask'; node: string; from: string; to: string; under?: string; text: string; mentioned?: boolean; files?: Upload[] }
  | { type: 'answer'; node: string; from: string; to: string; text: string }
  /** The lead's words after a member's report: to the person. */
  | { type: 'say'; node?: string; from: string; text: string }
  /** A run that ended without an answer. */
  | { type: 'fail'; node?: string; from: string; reason: string }
  | { type: 'stop'; by: string; nodes: string[]; member?: string }
  | { type: 'member'; name: string; by: string; change: 'joined' | 'changed' | 'left' | 'archived' | 'restored'; machine: string })

export { Refused }

/** The member a conversation is, by name; the lead for any other. */
export const nameOf = (board: Readonly<BoardState>, conversation: ConversationId): string =>
  Object.entries(board.members).find(([, member]) => member.conversation === conversation)?.[0] ?? LEAD

/** What a conversation's run works on: the first of the run's inputs that is followed. */
export async function current(tx: Tx, board: Readonly<BoardState>, conversation: ConversationId): Promise<Open> {
  for (const id of (await tx.doc(LiveDoc, conversation)).run?.inputs ?? []) if (board.open[id]) return board.open[id]
  return {}
}

/** Only inputs actually placed in this run can own a result. Follow-ups in the queue cannot. */
export function activeRequests(board: Readonly<BoardState>, inputs: readonly SubmissionId[]): string[] {
  return inputs.flatMap(key => {
    const id = board.open[key]?.node
    return id && board.nodes[id]?.state === 'working' ? [id] : []
  })
}

export async function ownerOf(tx: Tx, board: Readonly<BoardState>, conversation: ConversationId, requested?: string): Promise<string> {
  const active = activeRequests(board, (await tx.doc(LiveDoc, conversation)).run?.inputs ?? [])
  const id = requested ?? (active.length === 1 ? active[0] : undefined)
  if (!id || !active.includes(id) || board.members[board.nodes[id]!.to]?.conversation !== conversation) {
    throw new Refused(`Specify request from this run: ${active.join(', ') || 'none'}.`)
  }
  return id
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

/** A logical parent may be an older branch. Attribute reports to the input that caused the assignment. */
export function questionOf(board: Readonly<BoardState>, id: string | undefined): string | undefined {
  if (!id) return
  const task = taskOf(board, id), node = board.nodes[task]
  if (node?.from === PERSON) return node.to === LEAD ? task : undefined
  return node?.origin
}

export type Asking = { origin?: string; from: string; to: string; under?: string; after?: string; text: string;
  /** Show an explicit @ for the default recipient in the shared chat. */
  mentioned?: boolean
  /** What the one asked reads after the request itself: where the person's files are. */
  more?: string; files?: Upload[]; requestId: string; inputs?: string[]; retryOf?: string; protocol?: number; notesVersion?: number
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
  board.nodes[id] = { from, to, ...(asking.origin ? { origin: asking.origin } : {}), ...(under ? { under } : {}), ...(after ? { after } : {}), title: [...text.replace(/\s+/g, ' ')].slice(0, LIMITS.title).join(''), state: 'working', at, submission: 0 as SubmissionId, ask: 0,
    ...(waits ? { waits } : {}) }
  const node = board.nodes[id]!
  if (asking.steer && to !== LEAD) {
    const interrupted = (await current(tx, board, asked.id)).node
    if (interrupted) node.interrupted = interrupted
  }
  const worker = board.members[to]
  if (worker) {
    node.machine = worker.machine
    if (worker.once) node.once = true
  }
  if (asking.inputs?.length) node.inputs = asking.inputs
  if (asking.retryOf) node.retryOf = asking.retryOf
  if (asking.notesVersion !== undefined) node.notesVersion = asking.notesVersion
  if (asking.protocol !== undefined) node.protocol = asking.protocol
  const content = [`${heading(id, from)}\n${text}`, ...(asking.more ? [asking.more] : []), ...(to === LEAD ? [stands(board)] : [])].join('\n\n')
  node.submission = await asked.admit(tx, { type: 'input', content, entry: { kind: 'project.request', data: { node: id } },
    requestId: asking.requestId, whenBusy: asking.steer ? 'steer' : 'followUp', ...(waits ? { notify: { taskId: waits, key: 'answered' } } : {}) })
  node.ask = await write(tx, board, { type: 'ask', at, node: id, from, to, ...(under ? { under } : {}), text,
    ...(asking.mentioned ? { mentioned: true } : {}), ...(asking.files?.length ? { files: asking.files } : {}) })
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
  if (waits) {
    const state = (await tx.task(waits))?.state
    // A timed-out pi signal key cannot wake the next sleep of the same tool.
    const signal = state?.status === 'sleeping' && state.signals?.find(s => s.signal === Came.name)
    await tx.signal(waits, Came, signal ? signal.key : 'asked', {})
  }
}

/** The request a submission of a conversation was made as, when it was: a call that is made again makes none. */
export async function made(tx: Tx, board: Readonly<BoardState>, conversation: ConversationId, requestId: string): Promise<string | undefined> {
  const before = await tx.submissionByRequest(conversation, requestId)
  return before && Object.entries(board.nodes).find(([, node]) => node.submission === before.id)?.[0]
}

/** A final report may settle both the assignment and a question that arrived mid-run. */
export async function combined(tx: Tx, board: Readonly<BoardState>, node: Node, answer: number): Promise<boolean> {
  const original = node.interrupted && board.nodes[node.interrupted]
  if (!original) return false
  const prior = await tx.submission(original.submission)
  return prior?.type === 'input' && prior.status === 'done' && prior.answer === answer
}

/** A one-shot enrolment can be corrected until its Lead turn ends. Never reap a working member. */
export async function releaseUnused(tx: Tx, board: BoardState): Promise<void> {
  if (Object.values(board.open).some(o => o.report || (o.node && board.nodes[o.node]?.to === LEAD))) return
  for (const [name, member] of Object.entries(board.members)) {
    if (!member.once || Object.values(board.nodes).some(n => n.to === name && n.state === 'working')) continue
    delete board.members[name]
    await write(tx, board, { type: 'member', at: Date.now(), name, by: LEAD, change: 'left', machine: member.machine })
  }
}

/** One-shot workers leave the roster; their original conversations remain addressable by task. */
export function retire(board: BoardState, id: string, node: Node) {
  if (!node.once) return
  const member = board.members[node.to]
  if (member?.once) {
    board.archived ??= {}
    board.archived[`@${id}`] = { ...member }
    delete board.members[node.to]
  }
}

/**
 * Ends the requests `which` picks without an answer, inside a commit: they are stopped, followed no longer, and the
 * chat says so. Gives their ids.
 */
export async function halt(tx: Tx, board: BoardState, which: (node: Node) => boolean, by: string, member?: string,
  reason?: string, beforeLog?: (ids: string[]) => Promise<void>): Promise<string[]> {
  const stopped = Object.entries(board.nodes).filter(([, node]) => node.state === 'working' && which(node))
  for (const [id, node] of stopped) {
    retire(board, id, node)
    node.state = 'stopped'
    node.reason = reason ?? (by === LEAD ? '负责人停止' : '用户停止')
    node.ended = Date.now()
    delete board.open[node.submission]
  }
  const ids = stopped.map(([id]) => id)
  if (ids.length) {
    // Durable requires admission before the first table write in this transaction.
    await beforeLog?.(ids)
    await write(tx, board, { type: 'stop', at: Date.now(), by, nodes: ids, ...(member ? { member } : {}) })
  }
  return ids
}
