// Adapted from pi v1.10.0 apps/p2/plugins/search/{query,db}.ts. See NOTICE.
import { DatabaseSync } from 'node:sqlite'
import type { ConversationId, EntryId } from '@earendil-works/pi-durable'

// unicode61 treats an unspaced Han sentence as one word. Separate its characters for both
// indexing and phrase construction. Synthetic separators never appear in reads from Durable.
const separate = (text: string) => text.replace(/\p{Script=Han}/gu, '\u200b$&\u200b')

/** p2's keyword / phrase / prefix syntax. No raw MATCH expression from the caller. */
export function ftsQuery(query: string): string | undefined {
  const terms: string[] = []
  for (const [, quoted, bare] of query.matchAll(/"([^"]*)"|(\S+)/g)) {
    const parts = separate(quoted ?? bare ?? '').match(/[\p{L}\p{N}\p{M}_]+/gu)
    if (!parts?.some(word => /[\p{L}\p{N}]/u.test(word))) continue
    terms.push(`"${parts.join(' ')}"${bare?.endsWith('*') ? '*' : ''}`)
  }
  return terms.length ? terms.join(' AND ') : undefined
}

export type HistoryText = { entry: number; role: 'user' | 'assistant' | 'report' | 'request'; text: string; task?: string }
type Page = { last: number; messages: HistoryText[] }

/**
 * One throwaway FTS index per conversation that has actually searched. No cross-conversation
 * ranking and no second durable copy. The high-water mark includes skipped entries.
 */
export class HistorySearch {
  readonly #indexes = new Map<ConversationId, { db: DatabaseSync; through: number }>()

  close(): void {
    for (const { db } of this.#indexes.values()) db.close()
    this.#indexes.clear()
  }

  async find(conversation: ConversationId, before: number, match: string, limit: number, page: (from: EntryId) => Promise<Page>) {
    let index = this.#indexes.get(conversation)
    if (!index) {
      const db = new DatabaseSync(':memory:')
      db.exec('CREATE VIRTUAL TABLE messages USING fts5(body, role UNINDEXED, task UNINDEXED)')
      index = { db, through: 0 }
      this.#indexes.set(conversation, index)
    }
    const { db } = index
    const add = db.prepare('INSERT INTO messages(rowid,body,role,task) VALUES (?,?,?,?)')
    // Each page is a separate short Durable read. Concurrent calls can have covered it while we waited.
    while (index.through < before - 1) {
      const { last, messages } = await page((index.through + 1) as EntryId)
      if (!last) break
      for (const m of messages) {
        if (m.entry <= index.through) continue
        add.run(m.entry, separate(m.text), m.role, m.task ?? null)
        index.through = m.entry
      }
      index.through = Math.max(index.through, last)
    }
    const rows = db.prepare(`SELECT rowid AS entry,role,task,snippet(messages,0,'','','…',32) AS snippet
      FROM messages WHERE messages MATCH ? AND rowid < ? ORDER BY rank, rowid DESC LIMIT ?`).all(match, before, limit + 1)
    const hits = rows.slice(0, limit).map(({ entry, role, task, snippet }) => ({
      entry, role, ...(task ? { task } : {}), snippet: [...String(snippet).replaceAll('\u200b', '')].slice(0, 300).join(''),
    }))
    return { hits, more: rows.length > limit }
  }
}
