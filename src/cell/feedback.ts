import type { DatabaseSync } from 'node:sqlite'
import type { Cell } from './cell.ts'

// Stored codes stay stable when the labels in the interface change.
const reasons = {
  up: ['solved', 'instructions', 'quality', 'speed', 'initiative', 'other'],
  down: ['incorrect', 'instructions', 'scope', 'context', 'performance', 'safety', 'other'],
}
export function readFeedback(body: Record<string, unknown>) {
  if (!body) return
  const { rating, tags, comment } = body
  if ((rating !== 'up' && rating !== 'down') || !Array.isArray(tags) || typeof comment !== 'string') return
  const allowed = reasons[rating]
  if (comment.length > 2000 || tags.length > allowed.length || tags.some(t => !allowed.includes(t))) return
  const unique = allowed.filter(t => tags.includes(t))
  if (!unique.length && !comment.trim()) return
  return { rating, tags: unique, comment: comment.trim() }
}

// Resolve a real reply within the authenticated tenant. Never accept an owner,
// reply text, file path or arbitrary context supplied by the browser.
export async function feedbackOwner(cell: Cell, target: string): Promise<string | undefined> {
  const message = /^message:([a-f0-9]{32})$/.exec(target)
  if (message) {
    const row = cell.tenant.store.db.prepare(`SELECT 1 FROM chat_history WHERE seq = (SELECT seq FROM timeline WHERE id = ?)
      AND value ->> '$.kind' = 'agent' AND value ->> '$.purpose' != 'acknowledgement'`).get(message[1]!)
    return row ? target : undefined
  }
  const line = /^project:([a-f0-9]{32}):([1-9]\d{0,14})$/.exec(target)
  if (line) {
    const id = line[1]!, seq = Number(line[2])
    if (!cell.projects.get(id)) return
    const [item] = (await (await cell.projects.team(id)).lines({ after: seq - 1 }, 1)).lines
    if (item?.id === seq && (item.type === 'say' || item.type === 'answer') && cell.projects.get(id)) return 'project:' + id
    return
  }
  const step = /^(ticket|member):([a-f0-9]{32}):([1-9]\d{0,14}):(0|[1-9]\d{0,5})(?::(.{1,300}))?$/.exec(target)
  if (!step) return
  const id = step[2]!, entry = Number(step[3]), member = step[5]
  if ((step[1] === 'member') !== !!member || (member && !cell.projects.get(id))) return
  const query = { after: entry - 1 }
  const page = member ? await (await cell.projects.team(id)).transcript(member, query) : await cell.transcript(id, query)
  const row = page?.items.find(item => item.id === entry)?.rows[Number(step[4])]
  if (row?.kind !== 'said' && row?.kind !== 'reply') return
  if (member) return cell.projects.get(id) ? 'project:' + id : undefined
  return cell.tenant.store.tickets.get(id) ? 'ticket:' + id : undefined
}

/** One current rating per reply in this person's own SQLite file. No timeline or agent events. */
export class ReplyFeedback {
  readonly #db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.#db = db
    db.exec(`CREATE TABLE IF NOT EXISTS reply_feedback (
      target TEXT PRIMARY KEY, owner TEXT NOT NULL, rating TEXT NOT NULL CHECK(rating IN ('up','down')),
      tags TEXT NOT NULL, comment TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS reply_feedback_owner ON reply_feedback(owner);
    CREATE INDEX IF NOT EXISTS timeline_reply ON timeline(value ->> '$.ticket', value ->> '$.replyTo') WHERE value ->> '$.purpose' = 'reply';
    CREATE TEMP TRIGGER feedback_removed AFTER DELETE ON timeline BEGIN
      DELETE FROM reply_feedback WHERE owner = 'message:' || OLD.id;
    END;`)
  }

  // The same answer can be viewed in a ticket even if the main chat hasn't paged back to it.
  replies(ticket: string, questions: string[]) {
    const rows = this.#db.prepare(`SELECT id, value ->> '$.replyTo' AS question FROM timeline
      WHERE value ->> '$.purpose' = 'reply' AND value ->> '$.ticket' = ?
      AND value ->> '$.replyTo' IN (SELECT value FROM json_each(?)) GROUP BY question HAVING count(*) = 1`)
      .all(ticket, JSON.stringify(questions))
    return new Map(rows.map(row => [String(row.question), String(row.id)]))
  }

  ratings() {
    return this.#db.prepare('SELECT target, rating FROM reply_feedback').all()
  }
  get(target: string) {
    const row = this.#db.prepare('SELECT rating, tags, comment FROM reply_feedback WHERE target = ?').get(target)
    return row ? { rating: row.rating, tags: JSON.parse(String(row.tags)), comment: row.comment } : null
  }
  save(target: string, owner: string, input: NonNullable<ReturnType<typeof readFeedback>>) {
    const now = Date.now()
    this.#db.prepare(`INSERT INTO reply_feedback (target,owner,rating,tags,comment,created_at,updated_at) VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(target) DO UPDATE SET rating=excluded.rating, tags=excluded.tags, comment=excluded.comment,
      updated_at=excluded.updated_at WHERE rating<>excluded.rating OR tags<>excluded.tags OR comment<>excluded.comment`)
      .run(target, owner, input.rating, JSON.stringify(input.tags), input.comment, now, now)
  }
  remove(target: string) {
    this.#db.prepare('DELETE FROM reply_feedback WHERE target = ?').run(target)
  }
  forget(owner: string) {
    this.#db.prepare('DELETE FROM reply_feedback WHERE owner = ?').run(owner)
  }
}
