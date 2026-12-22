import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * What memory keeps of one ticket: an account of its work for agents that later work on something related, a line for
 * the list every agent is given, and what the ticket showed about the person. Written from the ticket's conversation,
 * as of the entry `through`; `state` is how the ticket rested then.
 */
export type TaskRecord = {
  ticketId: string
  title: string
  state: string
  machine: string
  folder: string
  createdAt: string
  /** When the record was last written. */
  at: string
  /** The last entry of the ticket's conversation the record was written from; empty when it had none. */
  through: string
  record: string
  line: string
  person: string
}

/** Something the person asked to have remembered, forgotten or corrected, in their words. */
export type Note = { id: number; text: string; at: string }

/** An earlier task a search found: its record's line, and the places in the record that hold the words. */
export type Found = { record: TaskRecord; snippets: string[] }

const CJK = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/
/** The words of a query: runs of letters and digits, and for a run in a script written without spaces, its pairs of characters too. */
function words(query: string): { exact: string; pairs: string[] }[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_.-]+/gu) ?? [])].filter((word) => word.length > 1 || CJK.test(word)).map((exact) => ({ exact,
    pairs: CJK.test(exact) && exact.length > 2 ? Array.from({ length: exact.length - 1 }, (_, at) => exact.slice(at, at + 2)) : [] }))
}
/** How much of a word a text holds: 1 when it is there as written; for a word without spaces, less than that by the share of its pairs that are there. */
function holds(text: string, word: { exact: string; pairs: string[] }): number {
  if (text.includes(word.exact)) return 1
  return word.pairs.length ? 0.6 * word.pairs.filter((pair) => text.includes(pair)).length / word.pairs.length : 0
}
/** A word counts for a task that holds it, or at least half of its pairs: more where the title or the line holds it. */
const HELD = 0.3

// Keep the cutover flag and the last confirmed copy together, including on older tenant databases.
export function ensureProfileColumn(db: DatabaseSync): void {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('profile') WHERE name='managed'").get()) {
    db.exec('ALTER TABLE profile ADD COLUMN managed INTEGER NOT NULL DEFAULT 0')
  }
}

export function saveProfile(db: DatabaseSync, text: string, at: string, managed: boolean): void {
  db.prepare(`INSERT INTO profile (id, text, at, managed) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET text = excluded.text, at = excluded.at, managed = excluded.managed`)
    .run(text, at, Number(managed))
}

/**
 * A tenant's memory, in a file of its own in the tenant's directory: the records of its tickets, the person's profile,
 * and their notes. All but the notes and the person's own edits of the profile is derived from the tickets'
 * conversations, and can be written again from them.
 */
export class MemoryStore {
  readonly #db: DatabaseSync

  readonly missingAuthority: boolean
  readonly #current?: () => { text: string; at: string } | undefined

  constructor(path: string, current?: () => { text: string; at: string } | undefined) {
    if (current) this.#current = current
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.#db = new DatabaseSync(path)
    chmodSync(path, 0o600)
    this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS record (ticket TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL, machine TEXT NOT NULL, folder TEXT NOT NULL,
        created TEXT NOT NULL, at TEXT NOT NULL, through TEXT NOT NULL, record TEXT NOT NULL, line TEXT NOT NULL, person TEXT NOT NULL,
        merged INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS record_created ON record(created);
      CREATE INDEX IF NOT EXISTS record_recent ON record(at DESC, ticket);
      CREATE INDEX IF NOT EXISTS record_unmerged ON record(merged, ticket) WHERE merged <= 0;
      CREATE TABLE IF NOT EXISTS note (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, at TEXT NOT NULL, merged INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS profile (id INTEGER PRIMARY KEY CHECK (id = 1), text TEXT NOT NULL, at TEXT NOT NULL);`)
    ensureProfileColumn(this.#db)
    this.missingAuthority = !current && !!this.#db.prepare('SELECT 1 FROM profile WHERE managed = 1').get()
    if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('note') WHERE name='source'").get()) {
      this.#db.exec('ALTER TABLE note ADD COLUMN source TEXT')
    }
    this.#db.exec('CREATE UNIQUE INDEX IF NOT EXISTS note_source ON note(source)')
    if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('record') WHERE name='failed'").get()) {
      this.#db.exec('ALTER TABLE record ADD COLUMN failed INTEGER NOT NULL DEFAULT 0')
    }
  }

  close(): void {
    this.#db.close()
  }

  // Records.

  record(ticketId: string, currentOnly = false): TaskRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM record WHERE ticket = ? AND (? = 0 OR failed = 0)').get(ticketId, Number(currentOnly))
    return row && this.#record(row)
  }

  /** Every record, the newest ticket first. */
  records(): TaskRecord[] {
    return this.#db.prepare('SELECT * FROM record ORDER BY created DESC, ticket').all().map((row) => this.#record(row))
  }

  /** Bounded local suggestions. Never load the body or personal observations. */
  recent(since: string): { ticketId: string; at: string; title: string; line: string }[] {
    return this.#db.prepare(`SELECT ticket, at, title, line FROM record
      WHERE state = 'completed' AND failed = 0 AND through != '' AND record != '' AND at >= ?
      ORDER BY at DESC, ticket LIMIT 64`).all(since)
      .map(row => ({ ticketId: String(row.ticket), at: String(row.at), title: String(row.title), line: String(row.line) }))
  }

  /** Writes a ticket's record. Unreviewed personal observations stay out of the profile. */
  save(record: TaskRecord, failed = false, observation: 'merge' | 'candidate' = 'merge'): void {
    // -1 keeps unverified observations out of the merge queue across restarts.
    const merged = !record.person.trim() ? 1 : this.record(record.ticketId)?.person === record.person
      ? this.#merged(record.ticketId) : observation === 'candidate' ? -1 : 0
    this.#db.prepare(`INSERT INTO record (ticket, title, state, machine, folder, created, at, through, record, line, person, merged, failed)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(ticket) DO UPDATE SET title = excluded.title, state = excluded.state, machine = excluded.machine,
      folder = excluded.folder, created = excluded.created, at = excluded.at, through = excluded.through, record = excluded.record, line = excluded.line,
      person = excluded.person, merged = excluded.merged, failed = excluded.failed`)
      .run(record.ticketId, record.title, record.state, record.machine, record.folder, record.createdAt, record.at, record.through, record.record, record.line,
        record.person, merged, Number(failed))
  }

  /** Failure and a valid empty result are distinct. Keep the successful cursor when an update fails. */
  failures(): Map<string, 'missing' | 'stale'> {
    return new Map(this.#db.prepare('SELECT ticket, through FROM record WHERE failed = 1').all()
      .map((row) => [String(row.ticket), row.through ? 'stale' : 'missing']))
  }

  /**
   * The earlier tasks that hold words of `query`, the best first: a word counts more in a task's title and line than in
   * its record, and a newer task goes before an older one that holds as much. The records are few and short, so they
   * are read through: no index, whose words would have to be cut the same way for every language.
   */
  search(query: string, limit: number): { found: Found[]; total: number } {
    const asked = words(query)
    if (!asked.length) return { found: [], total: 0 }
    // Failed extractions keep the last good body for recovery. Only the title is reliable for search.
    const failed = this.failures()
    const scored = this.records().flatMap((stored) => {
      const record = failed.has(stored.ticketId) ? { ...stored, line: '', record: '', person: '' } : stored
      const head = `${record.title}\n${record.line}`.toLowerCase(), all = `${head}\n${record.record}\n${record.person}`.toLowerCase()
      const score = asked.reduce((sum, word) => sum + (holds(all, word) >= HELD ? holds(all, word) + 2 * holds(head, word) : 0), 0)
      return score > 0 ? [{ record, score }] : []
    }).sort((a, b) => b.score - a.score || b.record.createdAt.localeCompare(a.record.createdAt))
    return { total: scored.length, found: scored.slice(0, limit).map(({ record }) => ({ record, snippets: snippets(record.record, asked) })) }
  }

  /** Removes what is kept of tickets. What they showed about the person stays in the profile. */
  forget(tickets: readonly string[]): void {
    for (const id of tickets) this.#db.prepare('DELETE FROM record WHERE ticket = ?').run(id)
  }

  // The profile and the notes.

  profile(): { text: string; at: string } | undefined {
    if (this.missingAuthority) return
    if (this.#current) return this.#current()
    const row = this.#db.prepare('SELECT text, at FROM profile WHERE id = 1').get()
    return row && { text: String(row.text), at: String(row.at) }
  }

  setProfile(text: string, at = new Date().toISOString()): void {
    if (this.missingAuthority) throw new Error('Missing TencentDB binding for managed profile')
    saveProfile(this.#db, text, at, !!this.#current)
  }

  note(text: string, at = new Date().toISOString()): Note {
    return { id: Number(this.#db.prepare('INSERT INTO note (text, at) VALUES (?, ?)').run(text, at).lastInsertRowid), text, at }
  }

  /** A replay after copying a committed decision to this database must not reapply an old preference. */
  noteOnce(source: string, text: string): void {
    this.#db.prepare('INSERT INTO note (source, text, at) VALUES (?, ?, ?) ON CONFLICT(source) DO NOTHING')
      .run(source, text, new Date().toISOString())
  }

  /** List only identifiers and timestamps. The proposed text is fetched when its owner opens it. */
  candidates(): Map<string, string> {
    return new Map(this.#db.prepare(`SELECT ticket, at FROM record WHERE merged = -1 AND failed = 0
      AND state = 'completed' AND through != '' AND person != ''`).all().map(row => [String(row.ticket), String(row.at)]))
  }

  /** Commit the reviewed text as an explicit note and consume this proposal together. */
  confirm(ticket: string, at: string, version: string, text: string): boolean {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const changed = this.#db.prepare('UPDATE record SET merged = 1 WHERE ticket = ? AND at = ? AND merged = -1 AND failed = 0').run(ticket, at).changes
      if (changed) this.noteOnce(`confirmed:${ticket}:${version}`, text)
      this.#db.exec('COMMIT')
      return !!changed
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  /** Older versions queued observations from personal tasks for inclusion in the global profile. */
  holdObservations(): void {
    this.#db.exec('UPDATE record SET merged = -1 WHERE merged = 0')
  }

  /** What waits to be merged into the profile, oldest first: the person's notes, and what tickets showed about them. */
  pending(limit = 30): { notes: Note[]; observations: Pick<TaskRecord, 'ticketId' | 'title' | 'createdAt' | 'person'>[] } {
    return {
      notes: this.#db.prepare('SELECT id, text, at FROM note WHERE merged = 0 ORDER BY id LIMIT ?').all(limit)
        .map((row) => ({ id: Number(row.id), text: String(row.text), at: String(row.at) })),
      // Managed profiles only merge explicit notes and reviewed proposals.
      observations: this.#current || this.missingAuthority ? [] : this.#db.prepare('SELECT ticket, title, created, person FROM record WHERE merged = 0 ORDER BY at, ticket LIMIT ?').all(limit)
        .map((row) => ({ ticketId: String(row.ticket), title: String(row.title), createdAt: String(row.created), person: String(row.person) })),
    }
  }

  /** Writes the profile merged from `pending`, and marks what went into it: unless a ticket showed something else meanwhile. */
  merge(profile: string, merged: ReturnType<MemoryStore['pending']>, at?: string): void {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      this.setProfile(profile, at)
      for (const note of merged.notes) this.#db.prepare('UPDATE note SET merged = 1 WHERE id = ?').run(note.id)
      for (const seen of merged.observations) this.#db.prepare('UPDATE record SET merged = 1 WHERE ticket = ? AND person = ?').run(seen.ticketId, seen.person)
      this.#db.exec('COMMIT')
    } catch (error) {
      this.#db.exec('ROLLBACK')
      throw error
    }
  }

  #merged(ticketId: string): number {
    return Number(this.#db.prepare('SELECT merged FROM record WHERE ticket = ?').get(ticketId)?.merged ?? 0)
  }

  #record(row: Record<string, unknown>): TaskRecord {
    return { ticketId: String(row.ticket), title: String(row.title), state: String(row.state), machine: String(row.machine), folder: String(row.folder),
      createdAt: String(row.created), at: String(row.at), through: String(row.through), record: String(row.record), line: String(row.line), person: String(row.person) }
  }
}

/** Up to three places of a text that hold one of the words, each with what stands around it. */
function snippets(text: string, asked: { exact: string; pairs: string[] }[]): string[] {
  const lower = text.toLowerCase(), found: number[] = []
  for (const word of asked) {
    const at = [word.exact, ...word.pairs].map((part) => lower.indexOf(part)).find((index) => index >= 0)
    if (at !== undefined && !found.some((other) => Math.abs(other - at) < 160)) found.push(at)
  }
  return found.sort((a, b) => a - b).slice(0, 3).map((at) => {
    const from = Math.max(0, at - 80), to = Math.min(text.length, at + 160)
    return `${from > 0 ? '…' : ''}${text.slice(from, to).replace(/\s+/g, ' ').trim()}${to < text.length ? '…' : ''}`
  })
}
