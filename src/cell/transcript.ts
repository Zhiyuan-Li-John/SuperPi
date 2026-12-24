// What an agent did, for the person to read: a conversation of a harness as rows. A ticket's worker's is also the
// person's conversation with it: what they wrote to the ticket, and what the worker told them. A project's lead and
// each of its members have one each.
// After p3's plugins/transcript (2026-11-27): a conversation's entries a page at a time (at most 100), newest last,
// and whether more lie before; what came since is asked for with the last entry the page holds. What p3 has and this
// has not: `stop` on a transcript (here the person asks the Router to stop a ticket), and a view the server pushes: the
// page asks again whenever the ticket's agents do something. The person writes to a ticket as they write to the Router.

import type { Context } from '@earendil-works/chord/context'
import type { ImageContent } from '@earendil-works/pi-ai'
import type { Conversation, Harness } from '@earendil-works/pi-durable'
import type { QuotePreview } from './quote.ts'
import { unmetered } from './meter.ts'
import type { Upload } from './uploads.ts'
import { DELIVER } from './worker.ts'

/** How many entries one page holds at most. */
export const PAGE = 100
/** Display limits for inputs, intermediate steps, tool output, arguments and file paths. */
const LIMITS = { text: 20_000, result: 8000, call: 4000, path: 1000 }

/**
 * A row of an entry: what the agent was given, thought, wrote, called, or got back from a tool. What it was given holds
 * a message of the person's as `person`, whole; a question a worker asks the person with a tool is a `reply`. What an
 * agent ends its run with is `said`, as it wrote it. A call that makes a file holds the `path` the agent gave it. What
 * a worker handed the person with `deliver` is the `file` of that call's result, as it is kept.
 */
export type Row =
  | { kind: 'request'; text: string; person?: Said }
  | { kind: 'thinking' | 'said'; text: string }
  | { kind: 'reply'; text: string; question: string }
  | { kind: 'call'; tool: string; args: string; path?: string; callId?: string }
  | { kind: 'result'; tool: string; text: string; error?: true; file?: Upload; callId?: string; images?: string[] }
/** A message of the person's: its Trigger's id, its text, and the files it came with. */
export type Said = { id: string; text: string; files?: Upload[]; replyId?: string; quote?: QuotePreview }
/** An entry that has something to read: its id, when it was made (ms), and its rows. */
export type Item = { id: number; at?: number; rows: Row[] }
/**
 * A page of a conversation: the items oldest first, the ids of the first and the last entry the page was read from,
 * and whether there are more entries in the direction asked. `queued` names, by the ids they were given under, the
 * messages the conversation was given that wait for its agent's next step: no entry yet. `waiting` holds what the
 * person wrote to a ticket that its worker has not taken into a step.
 */
export type TranscriptPage = { items: Item[]; first?: number; last?: number; more: boolean; queued?: string[]; waiting?: (Said & { at: string })[] }
/** Which part of a conversation: before an entry, after one, or without either the newest. */
export type TranscriptQuery = { before?: number; after?: number }

const cut = (text: string, limit: number): string => (text.length <= limit ? text : `${text.slice(0, limit)}\n[... 还有 ${text.length - limit} 个字符没有显示 ...]`)
type Block = { id?: string; type?: string; text?: string; thinking?: string; name?: string; arguments?: unknown }
const said = (content: unknown): string => (typeof content === 'string' ? content : Array.isArray(content)
  ? (content as Block[]).flatMap((block) => (block.type === 'text' ? block.text ?? '' : block.type === 'image' ? '[图片]' : [])).join('\n') : '')

/** A person's message, by its Trigger's id: its text and the files it came with; undefined for what no person wrote. */
export type Person = (triggerId: string) => Omit<Said, 'id'> | undefined

/** What an agent was given. A message of the person's to a ticket arrives as a card that names it by `message_id`: it is shown whole. */
function request(text: string, person?: Person): Row {
  try {
    const { message_id: id } = JSON.parse(text) as { message_id?: unknown }
    const wrote = typeof id === 'string' ? person?.(id) : undefined
    if (typeof id === 'string' && wrote) {
      // History is worker context. The transcript needs only the source preview.
      const card = wrote.quote?.exploration ? JSON.stringify({ message_id: id, user_message: wrote.text }) : text
      return { kind: 'request', text: cut(card, LIMITS.text), person: { ...wrote, id, text: cut(wrote.text, LIMITS.text) } }
    }
  } catch { /* Not a card: a message as it is. */ }
  return { kind: 'request', text: cut(text, LIMITS.text) }
}

/** The tools a worker tells the person with, and what each call says: a question. */
const TOLD: Record<string, (args: Record<string, unknown>) => Row> = {
  ask_human: (args) => ({ kind: 'reply', text: '', question: cut(String(args.question ?? ''), LIMITS.call) }),
}

/** The tools that make a file, or change one: what the person may want to look at afterwards. */
const MAKES = ['write', 'edit']

/** The file a call of `deliver` kept, as its result tells it; undefined for a result that tells none. */
function kept(result: string): Upload | undefined {
  try {
    const { id, delivered, bytes } = JSON.parse(result) as { id?: unknown; delivered?: unknown; bytes?: unknown }
    return typeof id === 'string' && typeof delivered === 'string' && typeof bytes === 'number' ? { id, name: delivered, size: bytes } : undefined
  } catch {
    return undefined
  }
}

type Message = { role?: string; content?: unknown; toolName?: string; toolCallId?: string; isError?: boolean; timestamp?: number }
type Id = NonNullable<Parameters<Conversation['entries']>[0]['minEntryId']>

// Only expose raster images actually returned to the worker. A file name, a URL in
// text, an attachment in a request or a private assistant block is never a preview.
function imagesOf(message: Message): ImageContent[] {
  if (message.role !== 'toolResult' || message.isError || TOLD[message.toolName ?? ''] || !Array.isArray(message.content)) return []
  return message.content.filter((block): block is ImageContent => block?.type === 'image' &&
    /^image\/(png|jpeg|gif|webp)$/.test(block.mimeType) && typeof block.data === 'string' && block.data.length > 0)
}

/** Look up just one recorded observation. The caller supplies the signed-in person's ticket conversation. */
export async function transcriptImage(conversation: Conversation, entryId: number, messageId: number, index: number, context: Context) {
  const id = entryId as Id
  const { items } = await conversation.entries({ minEntryId: id, maxEntryId: id }, 1, undefined, context)
  const entry = items[0]
  if (!entry || entry.id !== id || entry.kind === 'pi.system') return
  const message = (entry.model as Message[] | undefined)?.[messageId]
  return message && imagesOf(message)[index]
}

/** One stored message. Image references are local to its entry, never filesystem paths. */
function rows(message: Message, ref: string, person?: Person): Row[] {
  const source = said(message.content), text = source.trim()
  // A message that came with files is its card, and after it the files' own, with the images shown: the card is what is read here.
  if (message.role === 'user') {
    const [card] = Array.isArray(message.content) ? message.content as Block[] : []
    const given = card?.type === 'text' ? (card.text ?? '').trim() : text
    return given ? [request(given, person)] : []
  }
  if (message.role === 'toolResult') {
    const tool = message.toolName ?? ''
    // Trim display rows here, leaving whitespace in the model's tool output intact.
    const read = unmetered(text).trimEnd().replace(/\n\n<harness>\n/, '\n<harness>\n')
    const file = tool === DELIVER && !message.isError ? kept(read) : undefined
    const images = person ? imagesOf(message).map((_, i) => `${ref}/${i}`) : []
    return TOLD[tool] && !message.isError ? [] : [{ kind: 'result', tool, text: cut(read, LIMITS.result),
      ...(message.toolCallId ? { callId: message.toolCallId } : {}), ...(message.isError ? { error: true as const } : {}), ...(file ? { file } : {}), ...(images.length ? { images } : {}) }]
  }
  if (message.role !== 'assistant') return []
  const blocks = Array.isArray(message.content) ? message.content as Block[] : []
  // Personal transcripts only carry public assistant text. The project's
  // separate member transcript does not use a personal message resolver.
  const thinking = !person && blocks.flatMap((block) => (block.type === 'thinking' && block.thinking ? block.thinking : [])).join('\n').trim()
  return [
    ...(thinking ? [{ kind: 'thinking' as const, text: cut(thinking, LIMITS.text) }] : []),
    // A standalone answer is also the source for copying the entire message.
    ...(text ? [{ kind: 'said' as const, text: blocks.some((block) => block.type === 'toolCall') ? cut(text, LIMITS.text) : source }] : []),
    ...blocks.flatMap((block): Row[] => {
      if (block.type !== 'toolCall') return []
      const tool = block.name ?? '', args = block.arguments, given = args && typeof args === 'object' ? args as Record<string, unknown> : {}
      return [TOLD[tool]?.(given) ?? { kind: 'call', tool, args: cut(JSON.stringify(args ?? {}), LIMITS.call),
        ...(block.id ? { callId: block.id } : {}),
        ...(MAKES.includes(tool) && typeof given.path === 'string' && given.path && given.path.length <= LIMITS.path ? { path: given.path } : {}) }]
    }),
  ]
}

/** Reads a page of a conversation. `person` tells which of what its agent was given the person wrote. */
export async function transcriptPage(harness: Harness, conversation: Conversation, query: TranscriptQuery, context: Context, person?: Person): Promise<TranscriptPage> {
  // Read ahead of the entries: a message that is taken into a step meanwhile is then in both, and never in neither.
  const queued = (await harness.inspect(context)).submissions.flatMap((submission) =>
    (submission.conversationId === conversation.id && submission.type === 'input' && submission.status === 'queued' && submission.requestId ? [submission.requestId] : []))
  const page = await conversation.entries(query.after !== undefined ? { minEntryId: (query.after + 1) as Id, order: 'ascending' }
    : { ...(query.before !== undefined ? { maxEntryId: (query.before - 1) as Id } : {}), order: 'descending' }, PAGE, undefined, context)
  const entries = query.after !== undefined ? page.items : [...page.items].reverse()
  const items = entries.flatMap((entry): Item[] => {
    const messages = entry.kind === 'pi.system' ? [] : (entry.model ?? []) as Message[]
    const found = messages.flatMap((message, i) => rows(message, `${entry.id}/${i}`, person)), at = messages.find((message) => message.timestamp)?.timestamp
    return found.length ? [{ id: Number(entry.id), ...(at ? { at } : {}), rows: found }] : []
  })
  return { items, ...(entries.length ? { first: Number(entries[0]!.id), last: Number(entries.at(-1)!.id) } : {}), more: page.next !== undefined, ...(queued.length ? { queued } : {}) }
}
