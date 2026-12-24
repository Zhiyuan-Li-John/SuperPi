import type { DatabaseSync } from 'node:sqlite'
import { NoFile } from '../cell/files.ts'
import { type Home, written } from '../cell/home.ts'

export const DOCUMENT = { bytes: 16_000 }
export const outcomes = ['open', 'supported', 'disputed', 'inconclusive'] as const
export type Outcome = typeof outcomes[number]
export type Revision = {
  version: number; at: number; by: 'person' | 'lead' | 'legacy'
  text: string; protocol: string; localOnly: boolean; protocolVersion: number; status: Outcome
  finding?: string; basis: string[]; against: string[]
}
export type Update = {
  base: number; text: string; protocol?: string; localOnly?: boolean; status?: Outcome
  finding?: string; basis?: string[]; against?: string[]; operation?: string
}
type Match = { version: number; field: 'text' | 'protocol' | 'finding'; preview: string }
type Page = { scanned: { newest: number; oldest: number }; matches: Match[]; nextBefore?: number }
export type DocumentStore = {
  read(version?: number): Revision
  search(query: string, before?: number): Page
  write(update: Update): Revision
}

/** One immutable row per revision. PROJECT.md remains the fallback for pre-revision projects. */
export class Notebook {
  readonly #db: DatabaseSync
  readonly #home: Pick<Home, 'document'>
  readonly #changed: (id: string) => void
  constructor(db: DatabaseSync, home: Pick<Home, 'document'>, changed: (id: string) => void) {
    this.#db = db
    this.#home = home
    this.#changed = changed
    db.exec(`CREATE TABLE IF NOT EXISTS research_revision (
      project TEXT NOT NULL, version INTEGER NOT NULL, operation TEXT, body TEXT NOT NULL,
      PRIMARY KEY(project, version), UNIQUE(project, operation))`)
  }
  current(id: string, version?: number): Revision {
    const row = version === undefined
      ? this.#db.prepare('SELECT body FROM research_revision WHERE project=? ORDER BY version DESC LIMIT 1').get(id)
      : this.#db.prepare('SELECT body FROM research_revision WHERE project=? AND version=?').get(id, version)
    if (row) return { localOnly: false, ...JSON.parse(String(row.body)) }
    if (version !== undefined && version !== 0) throw new NoFile(404, '项目没有这个版本')
    return { version: 0, at: 0, by: 'legacy', text: written(this.#home.document(id)), protocol: '', localOnly: false, protocolVersion: 0, status: 'open', basis: [], against: [] }
  }

  /** A locator, with a bounded scan even for absent terms. Versions are contiguous down to frozen v0. */
  search(id: string, query: string, before = Number.MAX_SAFE_INTEGER): Page {
    const matches: Match[] = []
    const rows = this.#db.prepare('SELECT body FROM research_revision WHERE project=? AND version<? ORDER BY version DESC LIMIT 128')
    function inspect(revision: Revision) {
      for (const field of ['text', 'finding', 'protocol'] as const) {
        const value = revision[field] ?? '', at = value.indexOf(query)
        if (at < 0) continue
        const left = Array.from(value.slice(0, at)), right = Array.from(value.slice(at + query.length))
        const preview = (left.length > 40 ? '…' : '') + left.slice(-40).join('') + query +
          right.slice(0, 60).join('') + (right.length > 60 ? '…' : '')
        matches.push({ version: revision.version, field, preview })
        break
      }
    }
    let newest: number | undefined, oldest = 0
    for (const row of rows.iterate(id, before)) {
      const revision: Revision = JSON.parse(String(row.body))
      inspect(revision)
      newest ??= revision.version
      oldest = revision.version
      if (matches.length === 12) break
    }
    if (newest === undefined) inspect(this.current(id, 0))
    return { scanned: { newest: newest ?? 0, oldest }, matches, ...(oldest ? { nextBefore: oldest } : {}) }
  }

  save(id: string, update: Update, by: 'person' | 'lead'): Revision {
    const { text, base, operation } = update
    if (Buffer.byteLength(text) > DOCUMENT.bytes) throw new NoFile(400, `项目文档最多 ${DOCUMENT.bytes} 字节`)
    if (operation) {
      const prior = this.#db.prepare('SELECT body FROM research_revision WHERE project=? AND operation=?').get(id, operation)
      if (prior) return JSON.parse(String(prior.body))
    }
    const prev = this.current(id)
    if (base !== prev.version) throw new NoFile(409, `项目文档已更新到 v${prev.version}，请先核对最新版本，再合并更改。`)
    const protocol = by === 'person' ? update.protocol ?? prev.protocol : prev.protocol
    if (Buffer.byteLength(protocol) > 4000) throw new NoFile(400, '研究约束最多 4000 字节')
    const localOnly = by === 'person' ? update.localOnly ?? prev.localOnly : prev.localOnly
    const changed = protocol !== prev.protocol || localOnly !== prev.localOnly
    // The person's editor only submits the text and constraints. An unchanged save
    // keeps the exact finding. A replacement must not inherit its predecessor's citations.
    if (by === 'person' && base > 0 && !changed && text === prev.text) return prev
    const version = base + 1
    const finding = !changed && update.finding?.trim()
    const next: Revision = { version, at: Date.now(), by, text, protocol, localOnly, protocolVersion: changed ? version : prev.protocolVersion,
      ...(finding ? { finding } : {}),
      status: changed ? 'open' : update.status ?? 'open', basis: update.basis ?? [], against: update.against ?? [] }
    // Freeze the legacy file as v0 when the first revision supersedes it. Never rewrite the file.
    if (!base) this.#db.prepare(`INSERT OR IGNORE INTO research_revision (project,version,body)
      SELECT ?,0,? WHERE EXISTS (SELECT 1 FROM project WHERE id=?)`).run(id, JSON.stringify(prev), id)
    const result = this.#db.prepare(`INSERT INTO research_revision (project,version,operation,body)
      SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM project WHERE id=?)
      AND (SELECT coalesce(max(version),0) FROM research_revision WHERE project=?)=?`)
      .run(id, version, operation ?? null, JSON.stringify(next), id, id, base)
    if (!result.changes) throw new NoFile(409, '项目或文档已变更，请刷新后重试')
    this.#changed(id)
    return next
  }
}
