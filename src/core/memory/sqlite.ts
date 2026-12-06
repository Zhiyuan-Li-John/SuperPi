import { chmodSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type TaskMemoryRecord = {
  ticketId: string;
  projectId: string | null;
  title: string;
  status: string;
  line: string;
  record: string;
  person: string;
  updatedAt: string;
};

export type MemoryNote = {
  id: number;
  text: string;
  createdAt: string;
  merged: boolean;
};

export type MemorySearchHit = {
  record: TaskMemoryRecord;
  score: number;
  snippets: string[];
};

const CJK_RE = /[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;

function tokenize(query: string): { exact: string; bigrams: string[] }[] {
  const unique = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_.-]+/gu) ?? [])];
  return unique
    .filter((w) => w.length > 1 || CJK_RE.test(w))
    .map((exact) => ({
      exact,
      bigrams:
        CJK_RE.test(exact) && exact.length > 2
          ? Array.from({ length: exact.length - 1 }, (_, i) => exact.slice(i, i + 2))
          : [],
    }));
}

function matchScore(text: string, token: { exact: string; bigrams: string[] }): number {
  if (text.includes(token.exact)) return 1;
  if (!token.bigrams.length) return 0;
  const hits = token.bigrams.filter((bg) => text.includes(bg)).length;
  return (0.6 * hits) / token.bigrams.length;
}

/**
 * Zero-dependency SQLite long-term memory store (Codex two-phase pattern):
 * - Per-ticket structured records + one-line index
 * - Explicit user notes ("remember that ...")
 * - Consolidated personal profile (editable by the user)
 */
export class MemoryStore {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(path);
    try {
      chmodSync(path, 0o600);
    } catch {
      // Ignore if filesystem does not support chmod
    }
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS profile (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        text TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL,
        merged INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS records (
        ticket_id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        line TEXT NOT NULL,
        record TEXT NOT NULL,
        person TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        merged INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_records_updated ON records(updated_at DESC);
    `);
  }

  close(): void {
    this.#db.close();
  }

  getProfile(): { text: string; updatedAt: string } | null {
    const row = this.#db.prepare('SELECT text, updated_at FROM profile WHERE id = 1').get() as
      | { text: string; updated_at: string }
      | undefined;
    return row ? { text: row.text, updatedAt: row.updated_at } : null;
  }

  setProfile(text: string, updatedAt = new Date().toISOString()): void {
    this.#db
      .prepare(
        `INSERT INTO profile (id, text, updated_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`,
      )
      .run(text.trim(), updatedAt);
  }

  addNote(text: string, createdAt = new Date().toISOString()): MemoryNote {
    const res = this.#db.prepare('INSERT INTO notes (text, created_at, merged) VALUES (?, ?, 0)').run(text.trim(), createdAt);
    return { id: Number(res.lastInsertRowid), text: text.trim(), createdAt, merged: false };
  }

  listNotes(onlyUnmerged = false): MemoryNote[] {
    const sql = onlyUnmerged
      ? 'SELECT id, text, created_at, merged FROM notes WHERE merged = 0 ORDER BY id ASC'
      : 'SELECT id, text, created_at, merged FROM notes ORDER BY id DESC LIMIT 100';
    const rows = this.#db.prepare(sql).all() as { id: number; text: string; created_at: string; merged: number }[];
    return rows.map((r) => ({ id: r.id, text: r.text, createdAt: r.created_at, merged: r.merged === 1 }));
  }

  saveRecord(rec: TaskMemoryRecord): void {
    const merged = rec.person.trim() ? 0 : 1;
    this.#db
      .prepare(
        `INSERT INTO records (ticket_id, project_id, title, status, line, record, person, updated_at, merged)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(ticket_id) DO UPDATE SET
           project_id = excluded.project_id,
           title = excluded.title,
           status = excluded.status,
           line = excluded.line,
           record = excluded.record,
           person = excluded.person,
           updated_at = excluded.updated_at,
           merged = excluded.merged`,
      )
      .run(rec.ticketId, rec.projectId, rec.title, rec.status, rec.line, rec.record, rec.person, rec.updatedAt, merged);
  }

  getRecord(ticketId: string): TaskMemoryRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM records WHERE ticket_id = ?').get(ticketId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.#mapRecord(row) : undefined;
  }

  deleteRecord(ticketId: string): boolean {
    const res = this.#db.prepare('DELETE FROM records WHERE ticket_id = ?').run(ticketId);
    return Number(res.changes) > 0;
  }

  listRecords(projectId?: string | null, limit = 50): TaskMemoryRecord[] {
    const rows = (
      projectId === undefined
        ? this.#db.prepare('SELECT * FROM records ORDER BY updated_at DESC LIMIT ?').all(limit)
        : projectId === null
          ? this.#db.prepare('SELECT * FROM records WHERE project_id IS NULL ORDER BY updated_at DESC LIMIT ?').all(limit)
          : this.#db.prepare('SELECT * FROM records WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?').all(projectId, limit)
    ) as Record<string, unknown>[];
    return rows.map((r) => this.#mapRecord(r));
  }

  pendingConsolidation(): { notes: MemoryNote[]; observations: TaskMemoryRecord[] } {
    const notes = this.listNotes(true);
    const obsRows = this.#db
      .prepare("SELECT * FROM records WHERE merged = 0 AND trim(person) != '' ORDER BY updated_at ASC LIMIT 20")
      .all() as Record<string, unknown>[];
    return { notes, observations: obsRows.map((r) => this.#mapRecord(r)) };
  }

  markConsolidated(profileText: string, noteIds: number[], ticketIds: string[]): void {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.setProfile(profileText);
      const updNote = this.#db.prepare('UPDATE notes SET merged = 1 WHERE id = ?');
      for (const id of noteIds) updNote.run(id);
      const updRec = this.#db.prepare('UPDATE records SET merged = 1 WHERE ticket_id = ?');
      for (const tid of ticketIds) updRec.run(tid);
      this.#db.exec('COMMIT');
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }
  }

  search(query: string, limit = 8, projectId?: string | null): MemorySearchHit[] {
    const tokens = tokenize(query);
    if (!tokens.length) return [];
    const records = this.listRecords(projectId, 200);
    const hits: MemorySearchHit[] = [];
    for (const rec of records) {
      const head = `${rec.title}\n${rec.line}`.toLowerCase();
      const body = `${head}\n${rec.record}\n${rec.person}`.toLowerCase();
      let score = 0;
      for (const t of tokens) {
        const s = matchScore(body, t);
        if (s >= 0.3) score += s + 2 * matchScore(head, t);
      }
      if (score > 0) {
        const lines = rec.record.split('\n').filter((l) => l.trim());
        const snippets = lines
          .filter((l) => tokens.some((t) => matchScore(l.toLowerCase(), t) >= 0.3))
          .slice(0, 3);
        hits.push({ record: rec, score, snippets: snippets.length ? snippets : [rec.line] });
      }
    }
    return hits.sort((a, b) => b.score - a.score || b.record.updatedAt.localeCompare(a.record.updatedAt)).slice(0, limit);
  }

  #mapRecord(row: Record<string, unknown>): TaskMemoryRecord {
    return {
      ticketId: String(row.ticket_id),
      projectId: row.project_id == null ? null : String(row.project_id),
      title: String(row.title),
      status: String(row.status),
      line: String(row.line),
      record: String(row.record),
      person: String(row.person),
      updatedAt: String(row.updated_at),
    };
  }
}
