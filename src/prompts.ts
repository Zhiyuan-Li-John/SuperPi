/**
 * What the agents are told: the texts under `prompts/`, read once as the process starts. The roles and their rules are
 * the prototype's (its `prompts/`), in the words of one person talking to an assistant in one chat. The texts under
 * `prompts/memory/` are adapted from the memory prompts of OpenAI Codex (Apache-2.0, see `NOTICE`): its
 * `stage_one_system_v2.md`, `stage_one_input_v2.md`, `consolidation_v2.md` and `read_path_v2.md`.
 *
 * A ticket's worker is told `worker` and `memory/read`; a project's team, `lead` and `member`.
 *
 * Tool descriptions, cards and notices stay in code, next to what carries them out.
 */
import { readFileSync } from 'node:fs'

const text = (name: string): string => readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), 'utf8').trim()

/** The Router's instructions, which replace pi's own: it has no tools of a coding agent. */
export const ROUTER_PROMPT = text('router')
export const DIRECT_ROUTER_PROMPT = text('router-direct')
/** What the worker of a ticket of no project is told first: whom its answer goes to, what it works with, and what it is given. */
export const WORKER_PROMPT = text('worker')
/** The instructions of a project's lead, and of a member of its team. */
export const LEAD_PROMPT = text('lead')
export const MEMBER_PROMPT = text('member')
/** What the worker that looks at a machine of the person's for them is told beside its instructions. */
export const CHECK_PROMPT = text('device-check')

/** What the agents are told about memory, and what the memory's own model calls are told. */
export const MEMORY_PROMPTS = {
  /** How a worker uses memory: what it is given of it, and what it looks up. */
  read: text('memory/read'),
  /** Writing a ticket's record from its conversation: the instructions, and the message that holds the conversation. */
  extract: text('memory/extract'),
  extractInput: text('memory/extract-input'),
  /** Writing the person's profile from what the records and their notes say: the instructions, and the message that holds them. */
  merge: text('memory/merge'),
  mergeInput: text('memory/merge-input'),
}

/** A template with each `{name}` replaced by its value; a name without one stays as written. */
export const fill = (template: string, values: Record<string, string>): string => template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole)
