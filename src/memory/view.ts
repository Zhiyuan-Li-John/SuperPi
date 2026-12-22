/** Memory as the agents are given it: the person's profile in their instructions, for a worker also how to use memory, and a task's record where a ticket refers to it. */
import { MEMORY_PROMPTS } from '../prompts.ts'
import type { MemoryStore, TaskRecord } from './store.ts'

/** Characters of a record copied into a ticket's first message. */
export const REFERENCE_CHARS = 6000

/** A part of an agent's instructions that is read again before each of its model calls, and sent again only when it changed. */
export type Section = { key: string; render: () => string | undefined }

/** The person's profile, and their notes that are not merged into it yet. */
export function profileText(memory: MemoryStore): string {
  const profile = memory.profile()?.text.trim(), { notes } = memory.pending()
  return [profile || '(nothing is known about the person yet)',
    ...(notes.length ? ['Notes of the person that are not merged into the profile yet, which hold as well:', ...notes.map((note) => `- ${note.text.replace(/\s+/g, ' ')}`)] : [])].join('\n')
}

/** The person's profile as a part of an agent's instructions: all the Router is told of memory without asking for it. */
export const profileSection = (memory: MemoryStore): Section => ({ key: 'profile', render: () => profileText(memory) })

/** How a worker uses memory, as a part of its instructions: the same for every worker. */
export const usageSection = (): Section => ({ key: 'memory', render: () => MEMORY_PROMPTS.read })

/**
 * An earlier task as the first message of a ticket that refers to it holds it: where it worked, and its record, cut
 * when it is long. Its reader has `read_ticket` for the whole record and the task's result.
 */
export function reference(ticket: { id: string; title: string; state: string; machine?: string; folder?: string }, record: TaskRecord | undefined) {
  const text = record?.record ?? '', long = text.length > REFERENCE_CHARS
  return { ticket_id: ticket.id, title: ticket.title, state: ticket.state, ...(ticket.machine ? { machine: ticket.machine, folder: ticket.folder } : {}),
    ...(text ? { record: long ? `${text.slice(0, REFERENCE_CHARS)}…` : text, ...(long ? { record_chars: text.length } : {}) }
      : { record: null, note: 'Memory holds no record of this task yet.' }) }
}
