/**
 * What memory has a model write, each in one call without tools: a ticket's record from its conversation, the person's
 * profile from what the records and their notes say: the two phases of OpenAI Codex's memory.
 */
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { Models } from '@earendil-works/pi-ai/models'
import type { Mind } from '../llm.ts'
import { fill, MEMORY_PROMPTS } from '../prompts.ts'
import type { Note, TaskRecord } from './store.ts'

export type Extracted = Pick<TaskRecord, 'record' | 'line' | 'person'>

/** UTF-8 bytes of a record, of what it shows about the person, and of the profile; characters of a record's line. */
export const LIMITS = { record: 9000, person: 2000, profile: 3000, line: 240 }

/** `text` within `bytes` of UTF-8, cut between characters. */
export function clip(text: string, bytes: number): string {
  if (Buffer.byteLength(text) <= bytes) return text
  return `${Buffer.from(text).subarray(0, bytes - 3).toString().replace(/\uFFFD+$/, '').trimEnd()}…`
}

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{20,}=*/g,
  /\b((?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*)["']?[^\s"',;]{6,}["']?/gi,
]
/** `text` without what looks like a secret: keys, tokens, and values given as passwords. */
export const redact = (text: string): string => SECRETS.reduce((clean, secret) => clean.replace(secret, (_whole, name?: unknown) => `${typeof name === 'string' ? name : ''}[redacted]`), text)

/** Memory writes must be one complete object, optionally fenced. */
function object(answer: string, keys: readonly string[]): Record<string, unknown> | undefined {
  const body = answer.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
  try {
    const value: unknown = JSON.parse(body)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    const row = value as Record<string, unknown>
    if (Object.keys(row).length !== keys.length || keys.some((key) => typeof row[key] !== 'string')) return undefined
    return row
  } catch {
    return undefined
  }
}
const field = (value: unknown): string => (typeof value === 'string' ? redact(value.trim()) : '')

/** Who writes for memory: the model that does, how it is reached, and who is told what each call of it used. */
export type Writer = { models: Models; mind: Mind; spent?: (answer: AssistantMessage) => void }

const RECORD_FIELDS = ['record', 'line', 'person'] as const
// Constrain generation at the local chat-completions endpoint. Still validate every answer here.
const recordFormat = (payload: unknown) => ({ ...payload as object, response_format: {
  type: 'json_schema', json_schema: { name: 'task_record', strict: true, schema: {
    type: 'object', required: RECORD_FIELDS, additionalProperties: false,
    properties: Object.fromEntries(RECORD_FIELDS.map(key => [key, { type: 'string' }])),
  } },
} })

/** One call of the model: what it is told, what it is given, and the text it answers. */
async function ask({ models, mind: model, spent }: Writer, system: string, input: string, signal?: AbortSignal, structured = false): Promise<string> {
  const chosen = models.getModel(model.provider, model.modelId)
  if (!chosen) throw new Error(`There is no model ${model.provider}/${model.modelId}`)
  const schema = structured && model.provider === 'local' && chosen.api === 'openai-completions'
  const answer = await models.completeSimple(chosen, { systemPrompt: system, messages: [{ role: 'user', content: input, timestamp: Date.now() }] },
    { ...(signal ? { signal } : {}), ...(schema ? { onPayload: recordFormat } : {}), ...(model.thinking === 'off' ? {} : { reasoning: model.thinking }) })
  spent?.(answer)
  // A local server may reject constrained decoding. Use the single transcript-bound retry in plain mode.
  if (schema && answer.stopReason === 'error' && /response[_ ]format|json[_ ]schema|structured outputs?|\b(400|422)\b/i.test(answer.errorMessage ?? '')) return ''
  if (answer.stopReason === 'error' || answer.stopReason === 'aborted') throw new Error(answer.errorMessage || 'The model gave no answer')
  return answer.content.flatMap((block) => (block.type === 'text' ? block.text : [])).join('')
}

/** An invalid answer is distinct from three deliberately empty strings. */
export async function extract(writer: Writer, task: Pick<TaskRecord, 'ticketId' | 'title' | 'state' | 'machine' | 'folder' | 'createdAt'> & { updatedAt: string },
  conversation: string, signal?: AbortSignal, retry = false): Promise<Extracted | undefined> {
  const prompts = MEMORY_PROMPTS
  const answer = object(await ask(writer, prompts.extract, fill(prompts.extractInput, { ticket_id: task.ticketId, title: task.title,
    state: task.state, machine: task.machine || '(none)', folder: task.folder || '(none)', created: task.createdAt, updated: task.updatedAt, conversation }),
    signal, !retry), RECORD_FIELDS)
  if (!answer) return undefined
  return { record: clip(field(answer.record), LIMITS.record), line: field(answer.line).replace(/\s+/g, ' ').slice(0, LIMITS.line), person: clip(field(answer.person), LIMITS.person) }
}

/** Writes the person's profile from the one there is, their new notes, and what tickets newly showed. Undefined when the model's answer cannot be read. */
export async function merge(writer: Writer, profile: string, notes: readonly Note[],
  observations: readonly Pick<TaskRecord, 'ticketId' | 'title' | 'createdAt' | 'person'>[], signal?: AbortSignal): Promise<string | undefined> {
  const list = (lines: string[]) => (lines.length ? lines.join('\n') : '(none)')
  const answer = object(await ask(writer, fill(MEMORY_PROMPTS.merge, { limit: String(LIMITS.profile) }), fill(MEMORY_PROMPTS.mergeInput, {
    profile: profile.trim() || '(empty)',
    notes: list(notes.map((note) => `- [${note.at.slice(0, 10)}] ${note.text.replace(/\s+/g, ' ')}`)),
    observations: list(observations.map((seen) => `- [${seen.createdAt.slice(0, 10)}, task "${seen.title}", ${seen.ticketId}]\n${seen.person.replace(/^/gm, '  ')}`)),
  }), signal), ['profile'])
  const written = answer && field(answer.profile)
  return written ? clip(written, LIMITS.profile) : undefined
}
