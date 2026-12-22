import { existsSync } from 'node:fs'
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context'
import type { Models } from '@earendil-works/pi-ai/models'
import { createRegistry, Harness } from '@earendil-works/pi-durable'
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node'
import { unmetered } from '../cell/meter.ts'

/** A ticket's conversation as memory reads it: rendered rows, and the last entry they were rendered from. */
export type Transcript = { through: string; text: string }

/** What a row is, in the order rows are kept when not all fit: the requests first, the tools' rows last. */
const REQUEST = 0, FINAL = 1, COMMENTARY = 2, TOOL = 3
type Row = { tier: number; text: string }

/** Characters of the whole rendering, of one row, of a tool's result, and of a tool call's arguments. */
export const LIMITS = { all: 300_000, row: 10_000, result: 4000, call: 1000 }
const OMITTED = '[... omitted ...]'

const cut = (text: string, limit: number): string => (text.length <= limit ? text : `${text.slice(0, limit)} [... ${text.length - limit} more characters omitted ...]`)
type Block = { type?: string; text?: string; name?: string; arguments?: unknown }
const said = (content: unknown): string => (typeof content === 'string' ? content : Array.isArray(content)
  ? (content as Block[]).flatMap((block) => (block.type === 'text' ? block.text ?? '' : block.type === 'image' ? '[image omitted]' : [])).join('\n') : '')

/** The rows of one stored message: what was asked, what the worker wrote, what it called and what came back. Its thinking is left out. */
function rows(message: { role?: string; content?: unknown; toolName?: string; isError?: boolean }): Row[] {
  if (message.role === 'user') {
    const text = said(message.content).trim()
    return text ? [{ tier: REQUEST, text: `[request]\n${cut(text, LIMITS.row)}` }] : []
  }
  if (message.role === 'toolResult') {
    // The line of what the run had used by then says nothing of the task.
    return [{ tier: TOOL, text: `[tool result] ${message.toolName ?? ''}${message.isError ? ' (error)' : ''}\n${cut(unmetered(said(message.content)).trim(), LIMITS.result)}` }]
  }
  if (message.role !== 'assistant') return []
  const blocks = Array.isArray(message.content) ? message.content as Block[] : []
  const calls = blocks.filter((block) => block.type === 'toolCall')
  const text = said(blocks).trim()
  return [
    ...(text ? [{ tier: calls.length ? COMMENTARY : FINAL, text: `[worker ${calls.length ? 'commentary' : 'final'}]\n${cut(text, LIMITS.row)}` }] : []),
    ...calls.map((call) => ({ tier: TOOL, text: `[tool call] ${call.name ?? ''} ${cut(JSON.stringify(call.arguments ?? {}), LIMITS.call)}` })),
  ]
}

/**
 * Renders rows in their order, within `limit` characters: kept are the newest of each kind that fit, the kinds in
 * their order, so that what the person asked and what the worker concluded stay when the tools' rows do not all fit.
 */
export function render(all: readonly Row[], limit = LIMITS.all): string {
  const kept = new Set<number>()
  let room = limit
  for (const tier of [REQUEST, FINAL, COMMENTARY, TOOL]) {
    for (let at = all.length - 1; at >= 0; at--) {
      const row = all[at]!
      if (row.tier !== tier) continue
      if (row.text.length > room) break
      kept.add(at)
      room -= row.text.length
    }
  }
  const lines: string[] = []
  all.forEach((row, at) => {
    if (kept.has(at)) lines.push(row.text)
    else if (lines.at(-1) !== OMITTED) lines.push(OMITTED)
  })
  return lines.join('\n\n')
}

/**
 * Reads a ticket's conversation from its file, which stays as it is: the worker's own conversation, where its
 * subagents' answers arrive, as results of its calls. Undefined for a ticket
 * whose work never started.
 */
export async function transcript(path: string, models: Models): Promise<Transcript | undefined> {
  if (!existsSync(path)) return undefined
  const harness = await Harness.open(await openNodeSqliteStorage(path), { models, registry: createRegistry(), readOnly: true }, CONTEXT)
  try {
    const root = await harness.root(CONTEXT)
    const all: Row[] = []
    let through = '', cursor: Parameters<typeof root.entries>[2]
    do {
      const page = await root.entries({ order: 'ascending' }, 500, cursor, CONTEXT)
      for (const entry of page.items) {
        through = String(entry.id)
        if (entry.kind !== 'pi.system') for (const message of entry.model ?? []) all.push(...rows(message as Parameters<typeof rows>[0]))
      }
      cursor = page.next
    } while (cursor !== undefined)
    return all.length ? { through, text: render(all) } : undefined
  } finally {
    await harness.close(CONTEXT)
  }
}
