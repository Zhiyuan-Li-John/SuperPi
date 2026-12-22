/** The memory tools of the Router and the workers, as the model is told of them and as the host carries them out. */
import type { MemoryStore } from './store.ts'

type Spec = { name: string; description: string; parameters: Record<string, unknown> }

export const MEMORY_SEARCH = {
  name: 'memory_search',
  description: 'Find earlier tasks of the person by words: their titles, their lines and their records are searched. Give the words that name what you look for, '
    + 'separated by spaces; a task that holds any of them is found, the best match first. Read a task found with orchestrator_read and its `record`.',
  parameters: { type: 'object', additionalProperties: false, required: ['query'], properties: {
    query: { type: 'string', description: 'Words to look for, in the language the tasks were written in.' },
    limit: { type: 'integer', minimum: 1, maximum: 20 },
  } },
} satisfies Spec
/** A memory tool call that is not carried out; the model reads why. */
export class Unremembered extends Error {}

/**
 * Carries out a call of a memory tool. `noted` is told of a note, so that it is merged into the profile; a host without
 * it takes no notes.
 */
export function memoryCall(memory: MemoryStore, tool: string, args: Record<string, unknown>, noted?: () => void): unknown {
  const text = (name: string, max: number): string => {
    const value = args[name]
    if (typeof value !== 'string' || !value.trim()) throw new Unremembered(`${name} must be a non-empty string`)
    if (value.length > max) throw new Unremembered(`${name} must not exceed ${max} characters`)
    return value.trim()
  }
  if (tool === 'memory_search') {
    const { found, total } = memory.search(text('query', 500), typeof args.limit === 'number' ? Math.min(20, Math.max(1, Math.trunc(args.limit))) : 8)
    return { total, results: found.map(({ record, snippets }) => ({ ticket_id: record.ticketId, title: record.title, state: record.state, date: record.createdAt.slice(0, 10),
      ...(record.machine ? { machine: record.machine } : {}), line: record.line, ...(snippets.length ? { snippets } : {}), record: `ticket/${record.ticketId}/record` })) }
  }
  if (tool === 'memory_note' && noted) {
    memory.note(text('text', 1000))
    noted()
    return { noted: true, reason: 'It holds from now on' }
  }
  throw new Unremembered(`There is no tool ${tool}`)
}
