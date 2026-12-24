/**
 * The person's projects: each a team that works on one research question until it is answered, however long that
 * takes. A project has a folder on the cloud's machine, and a separate directory on each machine of the person's own that
 * they gave it; a document that says what it is to find out; and its team's harness, in a file of its own
 * (`project.ts`). What defines a project is a row of the tenant's state; what its team said and did is in its file.
 *
 * A team's harness is opened when someone asks for the project, and stays open while the tenant is here: a team that
 * has work under way is opened again by the pod that takes the tenant over, and goes on from its last stored step.
 */
import { Reviews } from './review.ts'
import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context'
import type { TaskId } from '@earendil-works/pi-durable'
import type { ExecutionEnv, FileError, Result } from '@earendil-works/pi-durable/env'
import type { Activity } from '../cell/agents.ts'
import { NoFile } from '../cell/files.ts'
import { type Home } from '../cell/home.ts'
import { joinPath, type Place } from '../cell/locations.ts'
import { CLOUD } from '../cell/machines.ts'
import type { Permits } from '../cell/permits.ts'
import type { Upload, Uploads } from '../cell/uploads.ts'
import { Notebook } from './notebook.ts'
import { Team, type TeamOptions } from './project.ts'
import type { Station } from './board.ts'

/** A project: `folder` is its folder on the cloud's machine, `movedAt` when its team last started or ended work, `working` whether it has work under way. */
export type Project = { id: string; name: string; folder: string; createdAt: string; movedAt: string; working: boolean }

export { DOCUMENT } from './notebook.ts'

/** Display names stay compatible with existing named folders. New projects use their immutable ID. */
const NAME = /^[^\\/:*?"<>|\u0000-\u001f.][^\\/:*?"<>|\u0000-\u001f]{0,49}$/

/** The name a project's team goes by where a ticket's id would stand: for the person's word on what it writes, and for who is shown at work. */
export const session = (project: string): string => `project:${project}`
/** The project a session of that kind is; undefined for a ticket's, or the Router's. */
export const projectOf = (name: string): string | undefined => (name.startsWith('project:') ? name.slice('project:'.length) : undefined)

export type ProjectsOptions = Pick<TeamOptions, 'models' | 'minds' | 'machines' | 'profile' | 'over' | 'toolbox' | 'skills' | 'limits' | 'report'> & {
  spent: (...args: [...Parameters<NonNullable<TeamOptions['spent']>>, (usd: number) => void]) => void
  /** The tenant's state. */
  db: DatabaseSync
  home: Pick<Home, 'project' | 'document' | 'team'>
  uploads: Uploads
  permits: Permits
  /** Takes `ids` of uploads as the files of one message, in a transaction of the tenant's. */
  send: (ids: readonly string[]) => Promise<Upload[]>
  /** A project's chat or tree changed, or how the projects stand. */
  changed: (project: string) => void
  activity: (project: string, activity: Activity) => void
}

export class Projects {
  readonly #options: ProjectsOptions
  readonly #db: DatabaseSync
  readonly notebook: Notebook
  readonly reviews: Reviews
  /** The teams whose harness is open here. */
  readonly #teams = new Map<string, Promise<Team>>()
  #closed = false

  constructor(options: ProjectsOptions) {
    this.#options = options
    this.#db = options.db
    this.notebook = new Notebook(options.db, options.home, options.changed)
    this.#db.exec(`CREATE TABLE IF NOT EXISTS project (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, folder TEXT NOT NULL, at TEXT NOT NULL, moved TEXT NOT NULL, working INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS project_meter (project TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, ceiling REAL);
      CREATE TABLE IF NOT EXISTS project_machine (project TEXT NOT NULL, machine TEXT NOT NULL, PRIMARY KEY (project, machine))`)
    this.reviews = new Reviews(options.db, options.changed)
    // A legacy name alone cannot identify the original computer. Keep its history, require a fresh grant.
    if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('project_machine') WHERE name = 'binding'").get()) {
      this.#db.exec('BEGIN; ALTER TABLE project_machine ADD COLUMN binding TEXT; ALTER TABLE project_machine ADD COLUMN grant_id TEXT; COMMIT')
    }
    // Personal-only databases may have an empty table from before teams. Do not import
    // or run a planner's state, and never erase a tenant's data on server startup.
    if (!this.#db.prepare("SELECT 1 FROM pragma_table_info('project') WHERE name = 'moved'").get()) {
      const occupied = this.#db.prepare(`SELECT 1 FROM project
        UNION ALL SELECT 1 FROM ticket WHERE NULLIF(value ->> '$.execution.project', '') IS NOT NULL
        UNION ALL SELECT 1 FROM effect WHERE kind IN ('plan','summarize') LIMIT 1`).get()
      if (occupied) throw new Error('Cannot open incompatible project data. Use a fresh data directory for research teams.')
      this.#db.exec(`BEGIN;
        ALTER TABLE project ADD COLUMN working INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE project ADD COLUMN moved TEXT NOT NULL DEFAULT '';
        COMMIT`)
    }
  }

  /** The projects, the one that last moved first. */
  list(): Project[] {
    return this.#db.prepare('SELECT * FROM project ORDER BY moved DESC, id').all().map(project)
  }

  get(id: string): Project | undefined {
    const row = this.#db.prepare('SELECT * FROM project WHERE id = ?').get(id)
    return row && project(row)
  }

  /** Whether a team has work under way: the tenant stays here while one does. */
  get working(): boolean {
    return !!this.#db.prepare('SELECT 1 FROM project WHERE working = 1').get()
  }

  /**
   * Makes a project, with its folder beside the one work without a project starts in.
   * @throws NoFile when the name is taken or cannot name a folder, or the cloud's machine does not take the folder.
   */
  async create(name: string): Promise<Project> {
    const given = name.normalize('NFC').trim()
    if (!NAME.test(given) || given.endsWith('.')) throw new NoFile(400, '项目名最多 50 个字，不能以 . 开头或结尾，也不能含有 / \\ : * ? " < > |')
    if (this.#db.prepare('SELECT 1 FROM project WHERE name = ?').get(given)) throw new NoFile(409, `已经有一个叫“${given}”的项目`)
    const { env, start } = this.#cloud(), at = new Date().toISOString()
    const id = randomUUID().replaceAll('-', '')
    const made: Project = { id, name: given, folder: joinPath(start, `../projects/${id}`), createdAt: at, movedAt: at, working: false }
    await done('云端环境没有建成项目文件夹', () => env.createDir(made.folder, { recursive: true }, CONTEXT))
    this.#db.prepare('INSERT INTO project (id, name, folder, at, moved) VALUES (?, ?, ?, ?, ?)').run(made.id, made.name, made.folder, at, at)
    this.#options.changed(made.id)
    return made
  }

  /**
   * Removes a project for good: its team with what it said and did, its document, the files the person sent in its
   * chat, and its folder on the cloud's machine with everything in it. What it made on a machine of the person's own
   * stays there, in a folder that is theirs. Its work is stopped first.
   * @throws NoFile when there is no such project, or the cloud's machine does not remove the folder: the project then stays, with its work stopped.
   */
  async remove(id: string): Promise<void> {
    const found = this.#need(id), team = await this.team(id)
    await team.stop()
    this.#options.permits.clear(session(id))
    const files = await team.files()
    await done('云端环境没有删掉项目文件夹', () => this.#cloud().env.remove(found.folder, { recursive: true, force: true }, CONTEXT))
    this.#teams.delete(id)
    await team.close()
    this.#options.uploads.forget(files.map((file) => file.id))
    this.reviews.remove(id)
    this.#db.prepare('DELETE FROM project_meter WHERE project = ?').run(id)
    this.#db.prepare('DELETE FROM research_revision WHERE project = ?').run(id)
    this.#db.prepare('DELETE FROM project WHERE id = ?').run(id)
    this.#db.prepare('DELETE FROM project_machine WHERE project = ?').run(id)
    rmSync(this.#options.home.project(id), { recursive: true, force: true })
    this.#options.changed(id)
  }

  /**
   * The machines a project's team works on: the cloud's first, then those of the person's own that they gave it,
   * each with the project's folder there. One that was removed since is no longer among them.
   */
  places(id: string): (Place & Station)[] {
    const found = this.get(id), machines = this.#options.machines
    if (!found) return []
    const given = new Map(this.#db.prepare('SELECT * FROM project_machine WHERE project = ?').all(id).map(row => [String(row.machine), row]))
    return machines.places().flatMap<Place & Station>(place => {
      if (place.machine === CLOUD) return [{ ...place, folder: found.folder }]
      const row = given.get(place.machine)
      if (!row?.grant_id || row.binding !== machines.binding(place.machine)) return []
      return [{ ...place, folder: joinPath(place.folder, `projects/${found.folder.split(/[\\/]/).at(-1)}`), grant: String(row.grant_id) }]
    })
  }

  /**
   * Gives a project the machines named, of the person's own, in place of those it had.
   * @throws NoFile when one of them is no machine of the person's that work can be done on.
   */
  give(id: string, machines: readonly string[]): Promise<void> {
    this.#need(id)
    const own = this.#options.machines, next = new Map<string, string>()
    for (const machine of machines) {
      const binding = own.binding(machine)
      if (!binding || machine === CLOUD) throw new NoFile(400, `没有叫 ${machine} 的已接入设备`)
      next.set(machine, binding)
    }
    const removed = new Set<string>()
    this.#db.exec('SAVEPOINT project_devices')
    try {
      for (const row of this.#db.prepare('SELECT * FROM project_machine WHERE project = ?').all(id)) {
        const machine = String(row.machine)
        if (row.binding && row.binding === next.get(machine)) next.delete(machine)
        else {
          this.#db.prepare('DELETE FROM project_machine WHERE project = ? AND machine = ?').run(id, machine)
          removed.add(machine)
        }
      }
      for (const [machine, binding] of next) this.#db.prepare('INSERT INTO project_machine (project, machine, binding, grant_id) VALUES (?, ?, ?, ?)').run(id, machine, binding, randomUUID())
      this.#db.exec('RELEASE project_devices')
    } catch (error) {
      this.#db.exec('ROLLBACK TO project_devices; RELEASE project_devices')
      throw error
    }
    this.#options.changed(id)
    const team = this.#teams.get(id)
    return team && removed.size ? team.then(it => it.revoke(removed)) : Promise.resolve()
  }

  async removeDevice(name: string): Promise<void> {
    const rows = this.#db.prepare('SELECT project FROM project_machine WHERE machine = ?').all(name)
    this.#db.prepare('DELETE FROM project_machine WHERE machine = ?').run(name)
    await Promise.all(rows.map(async row => {
      const id = String(row.project)
      this.#options.changed(id)
      await (await this.#teams.get(id))?.revoke(new Set([name]))
    }))
  }

  /** Model estimates across the lifetime of this project, beginning with the metered release. */
  budget(id: string) {
    const row = this.#db.prepare('SELECT * FROM project_meter WHERE project=?').get(id)
    return { calls: Number(row?.calls ?? 0), cost: Number(row?.cost ?? 0), ceiling: row?.ceiling == null ? null : Number(row.ceiling) }
  }

  limit(id: string, ceiling: number | null) {
    this.#need(id)
    if (ceiling !== null && (!Number.isFinite(ceiling) || ceiling < 0)) throw new NoFile(400, '请输入非负金额')
    this.#db.prepare('INSERT INTO project_meter(project,ceiling) VALUES (?,?) ON CONFLICT(project) DO UPDATE SET ceiling=excluded.ceiling').run(id, ceiling)
    this.#options.changed(id)
  }

  /** A project's document as it is now; empty before it was written. */
  document(id: string): string {
    return this.notebook.current(id).text
  }

  /**
   * Writes a project's document.
   * @throws NoFile when it is too long.
   */
  describe(id: string, text: string, base = 0, protocol?: string, localOnly?: boolean): Promise<void> {
    this.#need(id)
    const revision = this.notebook.save(id, { text, base, ...(protocol !== undefined ? { protocol } : {}), ...(localOnly !== undefined ? { localOnly } : {}) }, 'person')
    const open = this.#teams.get(id)
    return open && revision.protocolVersion > base ? open.then(team => team.reconsiderQueue()) : Promise.resolve()
  }

  /**
   * A project's team, its harness open here.
   * @throws NoFile when there is no such project.
   */
  async team(id: string): Promise<Team> {
    if (this.#closed) throw new Error('the tenant is closing')
    this.#need(id)
    let team = this.#teams.get(id)
    if (!team) {
      const { db: _, home, uploads, permits, send: __, changed, activity, spent, over, ...shared } = this.#options
      const opening = team = Team.open({ ...shared, state: home.team(id),
        spent: (message, source) => spent(message, source, usd => {
          this.#db.prepare(`INSERT INTO project_meter(project,calls,cost) VALUES (?,1,?)
            ON CONFLICT(project) DO UPDATE SET calls=calls+1,cost=cost+excluded.cost`).run(id, usd)
        }),
        over: () => {
          const { cost, ceiling } = this.budget(id)
          return ceiling !== null && cost >= ceiling ? '已达到项目模型预算，请调整「团队与资源」中的预算后再继续。' : over()
        },
        project: () => { const { name, folder } = this.get(id) ?? { name: '', folder: '' }; return { id, name, folder } },
        places: () => this.places(id),
        document: {
          read: version => this.notebook.current(id, version),
          search: (query, before) => this.notebook.search(id, query, before),
          write: update => this.notebook.save(id, update, 'lead'),
        },
        upload: key => uploads.file(key),
        place: (files, machine) => uploads.place(files, machine),
        permit: permits.of(session(id)),
        changed: (board) => {
          if (this.#db.isOpen) this.reviews.index(id, board.count, board.nodes['t' + board.count]?.title ?? '')
          changed(id)
        },
        working: (working) => {
          if (!this.#db.isOpen) return
          this.#db.prepare('UPDATE project SET working = ?, moved = ? WHERE id = ?').run(working ? 1 : 0, new Date().toISOString(), id)
          // A team that rests has no step that waits for the person's word.
          if (!working) permits.clear(session(id))
          changed(id)
        },
        activity: (told) => activity(id, told) })
      this.#teams.set(id, opening)
      opening.catch(() => { if (this.#teams.get(id) === opening) this.#teams.delete(id) })
    }
    return team
  }

  /**
   * The person writes in a project's chat: to its lead, or to the member named, with the uploads `files` names.
   * @returns the request it is.
   * @throws NoFile when there is no such project or member, a file is gone or went with another message, or the person spent what a day may cost.
   */
  async say(id: string, message: { id: string; text: string; to?: string; files?: readonly string[] }): Promise<string> {
    const team = await this.team(id), before = await team.asked(message.id, message.to)
    if (before) return before
    if (message.to) team.checkRecipient(message.to)
    const files = message.files?.length ? await this.#options.send(message.files) : []
    return team.say({ id: message.id, text: message.text, ...(message.to ? { to: message.to } : {}), files })
  }

  /** The person stops a project's team: everything it had under way, and nothing more is told of it. */
  async stop(id: string): Promise<void> {
    await (await this.team(id)).stop()
    this.#options.permits.clear(session(id))
  }

  /**
   * Tells a call of a project's team that waits for the person's word that word.
   * @returns false when the team is not open here, or the call no longer waits.
   */
  async signal(id: string, task: TaskId, allow: boolean): Promise<boolean> {
    const team = await this.#teams.get(id)?.catch(() => undefined)
    return team ? team.signal(task, allow) : false
  }

  /** After the tenant came to this pod: the teams that had work under way go on from their last stored step. */
  async resume(): Promise<void> {
    for (const { id, working } of this.list()) if (working) await this.team(id).catch(this.#options.report ?? (() => {}))
  }

  /** Closes the teams' harnesses: what they had under way stays as it is stored, for the pod that opens them next. */
  async close(): Promise<void> {
    this.#closed = true
    await Promise.allSettled([...this.#teams.values()].map(async (team) => (await team).close()))
    this.#teams.clear()
  }

  #need(id: string): Project {
    const found = this.get(id)
    if (!found) throw new NoFile(404, '没有这个项目')
    return found
  }

  /** The cloud's machine, from the folder work without a project starts in: a project's folder may not be there yet, or no longer. */
  #cloud(): { env: ExecutionEnv; start: string } {
    const start = this.#options.machines.places().find((place) => place.machine === CLOUD)
    if (!start) throw new NoFile(409, '项目放在云端环境里，这里还没有云端环境')
    return { env: this.#options.machines.at(start), start: start.folder }
  }
}

/** Does something on the cloud's machine; what it refuses, or that it does not answer, is told as `failed`. */
async function done(failed: string, work: () => Promise<Result<unknown, FileError>>): Promise<void> {
  const problem = await work().then((result) => (result.ok ? undefined : result.error.message), (error: unknown) => (error instanceof Error ? error.message : String(error)))
  if (problem !== undefined) throw new NoFile(502, `${failed}：${problem}`)
}

const project = (row: Record<string, unknown>): Project => ({ id: String(row.id), name: String(row.name), folder: String(row.folder), createdAt: String(row.at), movedAt: String(row.moved), working: !!row.working })
