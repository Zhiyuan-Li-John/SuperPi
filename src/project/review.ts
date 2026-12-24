/** Per-tenant research annotations. Recording a decision never starts a job or grants access. */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { NoFile } from '../cell/files.ts'
import { outcomes, type Outcome, type Revision } from './notebook.ts'
import type { TeamView } from './project.ts'

type Entry = {
  id: number; at: number; version: number; protocol: number; task: string; title: string; note: string
  kind: 'claim' | 'question' | 'decision'; parent: number; status: Outcome
  basis: string[]; against: string[]; options: string[]; choice: string
}
function requireValue(ok: unknown, message: string): asserts ok {
  if (!ok) throw new NoFile(400, message)
}
function field(input: unknown, limit: number) {
  requireValue(typeof input === 'string' && input.length <= limit, '内容格式或长度不正确')
  return input.trim()
}

/** The base binds an edit to the facts shown to its author, including new answers and artifacts. */
function fingerprint(view: TeamView, ref: Revision, last: number) {
  const rows = Object.entries(view.nodes).map(([id, n]) => [id, n.state, n.answer, n.ended, ...(n.reports ?? [])])
  return createHash('sha256').update(JSON.stringify([ref.version, last, rows, view.evidence.map(e => [e.id, e.available])])).digest('hex')
}

export class Reviews {
  readonly #db: DatabaseSync
  readonly #changed: (id: string) => void
  constructor(db: DatabaseSync, changed: (id: string) => void) {
    this.#db = db
    this.#changed = changed
    db.exec(`CREATE TABLE IF NOT EXISTS project_read (
      project TEXT PRIMARY KEY, seen INTEGER NOT NULL DEFAULT 0, tasks INTEGER, title TEXT);
      CREATE TABLE IF NOT EXISTS project_review (
      project TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(project,seq))`)
  }

  /** Keep a small list projection. Listing projects must never wake sleeping teams. */
  index(id: string, count: number, title: string) {
    this.#db.prepare(`INSERT INTO project_read(project,tasks,title) VALUES (?,?,?)
      ON CONFLICT(project) DO UPDATE SET tasks=excluded.tasks,title=excluded.title
      WHERE project_read.tasks IS NOT excluded.tasks OR project_read.title IS NOT excluded.title`).run(id, count, title)
  }
  cards() {
    const rows = this.#db.prepare(`SELECT p.id,r.tasks,r.title,
      rev.body->>'$.at' AS edited, rev.body->>'$.status' AS outcome,
      substr(rev.body->>'$.text',1,160) AS intro,
      last.body->>'$.at' AS reviewed, last.body->>'$.title' AS subject,
      (SELECT q.body->>'$.title' FROM project_review q
        WHERE q.project=p.id AND q.body->>'$.kind'='question'
        AND NOT EXISTS(SELECT 1 FROM project_review d WHERE d.project=p.id AND d.body->>'$.kind'='decision' AND d.body->>'$.parent'=q.seq)
        ORDER BY q.seq DESC LIMIT 1) AS pending
      FROM project p LEFT JOIN project_read r ON p.id=r.project
      LEFT JOIN research_revision rev ON rev.project=p.id AND rev.version=(SELECT max(version) FROM research_revision WHERE project=p.id)
      LEFT JOIN project_review last ON last.project=p.id AND last.seq=(SELECT max(seq) FROM project_review WHERE project=p.id)
      WHERE r.project IS NOT NULL OR rev.project IS NOT NULL OR last.project IS NOT NULL`).all()
    return new Map(rows.map(({ id, ...card }) => [String(id), card]))
  }
  remove(id: string) {
    for (const table of ['project_read','project_review']) this.#db.prepare(`DELETE FROM ${table} WHERE project=?`).run(id)
  }
  #entries(id: string): Entry[] {
    return this.#db.prepare('SELECT body FROM project_review WHERE project=? ORDER BY seq').all(id).map(r => JSON.parse(String(r.body)))
  }
  read(id: string, view: TeamView, ref: Revision) {
    const entries = this.#entries(id)
    const seen = this.#db.prepare('SELECT seen FROM project_read WHERE project=?').get(id)?.seen ?? 0
    const stages = this.#db.prepare("SELECT version,body->>'$.at' AS at FROM research_revision WHERE project=? AND version>0 ORDER BY version").all(id)
    return { seen, stages, entries, now: Date.now(), base: fingerprint(view, ref, entries.length) }
  }
  record(id: string, view: TeamView, ref: Revision, body: Record<string, unknown>) {
    const { kind } = body, entries = this.#entries(id)
    if (body.base !== fingerprint(view, ref, entries.length)) throw new NoFile(409, '研究已有新进展，请重新核对后再保存。')
    if (kind === 'seen') {
      this.#db.prepare(`INSERT INTO project_read(project,seen) VALUES (?,?)
        ON CONFLICT(project) DO UPDATE SET seen=max(seen,excluded.seen)`).run(id, Date.now())
      this.#changed(id)
      return
    }
    requireValue(kind === 'claim' || kind === 'question' || kind === 'decision', '记录类型不正确')
    const parent = entries.find(e => e.id === body.parent)
    const task = parent?.task ?? field(body.task ?? '', 100)
    requireValue(!task || Object.hasOwn(view.nodes, task), '没有这个任务')
    if (kind === 'decision' || body.parent) {
      requireValue(parent && (kind === 'decision' ? parent.kind === 'question' : kind === 'claim' && parent.kind === 'claim'), '引用的记录不正确')
      if (entries.some(e => e.parent === parent.id)) throw new NoFile(409, '这条记录已更新')
    }
    const title = kind === 'decision' ? parent!.title : field(body.title, 160)
    const note = field(body.note ?? '', 4000)
    requireValue(title && (kind !== 'decision' || note), '请填写问题或决策理由')
    const known = new Set(view.evidence.map(e => e.id))
    const ids = (values: unknown = []) => {
      requireValue(Array.isArray(values) && values.length <= 100 && values.every(e => known.has(e)), '找不到引用的项目成果')
      return [...new Set<string>(values)]
    }
    const basis = kind === 'decision' ? parent!.basis : ids(body.basis)
    const against = kind === 'decision' ? parent!.against : ids(body.against)
    requireValue(!basis.some(e => against.includes(e)), '同一成果不能同时作为依据和反证')
    const status = kind === 'claim' ? body.status as Outcome : 'open'
    requireValue(outcomes.includes(status) && (status !== 'supported' || basis.length) && (status !== 'disputed' || against.length), '请关联支持或相冲突的证据')
    let options: string[] = []
    if (kind === 'question') {
      requireValue(Array.isArray(body.options) && body.options.length >= 2 && body.options.length <= 6, '请列出 2–6 个备选方案')
      options = body.options.map(v => field(v, 1000))
      requireValue(options.every(Boolean) && new Set(options).size === options.length, '请填写不同的方案')
    }
    const choice = kind === 'decision' ? field(body.choice, 1000) : ''
    if (kind === 'decision') requireValue(parent!.options.includes(choice), '请选择一个方案')
    const entry: Entry = { id: entries.length + 1, at: Date.now(), version: ref.version, protocol: ref.protocolVersion,
      task, title, note, kind, parent: parent?.id ?? 0, status, basis, against, options, choice }
    const result = this.#db.prepare('INSERT OR IGNORE INTO project_review(project,seq,body) VALUES (?,?,?)').run(id, entry.id, JSON.stringify(entry))
    if (!result.changes) throw new NoFile(409, '研究记录已经改变，请重新核对。')
    this.#changed(id)
  }
}
