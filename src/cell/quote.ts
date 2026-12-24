import type { DatabaseSync } from 'node:sqlite'
import type { Trigger } from '../core/index.ts'
import type { Upload } from './uploads.ts'
import { NoFile } from './files.ts'

type Quote = { message_id: string; scope: 'selection' | 'message'; text: string }
type Source = { ticket: string; question: string; title: string }
export type Exploration = {
  source: Source; id: string; ancestors: string[]; files: Upload[]
  history: { role: 'user' | 'assistant'; text: string; selection?: string }[]
  excerpt?: string
}
export const explorationOf = (trigger?: Trigger) => trigger?.meta.exploration as Exploration | undefined
export type QuotePreview = { id: string; scope: Quote['scope']; preview: string; exploration?: Source }

// Browser selections contain rendered text. Account for Markdown delimiters,
// paragraph boundaries, list markers and table cells without trusting HTML.
const spaces = (text: string) => text.replace(/\s+/g, ' ').trim()
function readable(text: string) {
  return spaces(text.replace(/^```.*$/gm, '')
    .replace(/^\s*(?:#{1,6}|[-*]|\d+\.)\s+/gm, '')
    .replace(/^\|[ :|\t-]+\|\s*$/gm, '')
    .replace(/\[([^[\]\n]+)\]\(https?:\/\/[^\s)]+\)/g, '$1')
    .replace(/\\([*|])/g, '$1').replace(/[`*]/g, '').replace(/\|/g, ' '))
}

// Resolve the source inside the same tenant transaction that accepts the
// follow-up. A missing reply must never silently turn into a new generic task.
export function resolveQuote(db: DatabaseSync, ticket: string, request: unknown): Quote {
  const { id, excerpt } = (request ?? {}) as Record<string, unknown>
  if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) throw new NoFile(400, '请选择要引用的回答')
  const row = db.prepare(`SELECT value ->> '$.text' AS text FROM chat_history
    WHERE seq = (SELECT seq FROM timeline WHERE id = ?) AND value ->> '$.kind' = 'agent'
    AND value ->> '$.purpose' = 'reply' AND value ->> '$.ticket' = ?`).get(id, ticket)
  if (typeof row?.text !== 'string') throw new NoFile(404, '原回答已不可用，请取消引用或重新选择')
  return checkedQuote(id, row.text, excerpt)
}

export function checkedQuote(id: string, answer: string, excerpt: unknown): Quote {
  if (excerpt === undefined) return { message_id: id, scope: 'message', text: answer }
  if (typeof excerpt !== 'string' || !excerpt.trim() || excerpt.length > 20_000) throw new NoFile(400, '请选择 1 至 20000 个字符的原文')
  const text = excerpt.trim()
  if (!spaces(answer).includes(spaces(text)) && !readable(answer).includes(spaces(text))) {
    throw new NoFile(409, '选段与原回答不符，请重新选取文字或引用整条回答')
  }
  return { message_id: id, scope: 'selection', text }
}

// Keep the timeline, pending turns and transcript compact. Only the worker
// receives the complete, validated quote alongside the new question.
export function quotedPreview(trigger: Trigger): { quote?: QuotePreview } {
  const exploration = explorationOf(trigger)
  const source = exploration ? checkedQuote(exploration.id, exploration.history.at(-1)!.text, exploration.excerpt) : trigger.meta.quotedReply as Quote | undefined
  if (!source) return {}
  const words = Array.from(spaces(source.scope === 'message' ? readable(source.text) : source.text).slice(0, 260))
  const preview = words.length <= 120 ? words.join('') : words.slice(0, 120).join('') + '…'
  return { quote: { id: source.message_id, scope: source.scope, preview, ...(exploration ? { exploration: exploration.source } : {}) } }
}
