import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** How long a code can bind a machine: a day. */
export const CODE_MS = 24 * 60 * 60_000
/** How long after its last sign of life a device counts as connected: three of its beats. */
export const ALIVE_MS = 45_000

/**
 * A device: a machine of a person's that connects to the service itself. The person names it, and installs its program
 * on the machine; what is installed there makes a key of its own, which a one-time code binds to the device at the
 * first connection. From then on the device is whoever has that key.
 */
export type Device = {
  id: string
  tenant: string
  name: string
  /** Whether a machine's key is bound to it. */
  bound: boolean
  /** Whether its connection is held by a pod now, and by which. */
  pod?: string
  /** What the machine said of itself when it last connected: its system as `linux-x64`, its name, and its program. */
  system?: string
  host?: string
  version?: string
  /** The directory work starts in there: the one the machine made and named when it first connected, until the person chooses another. */
  folder?: string
  created: number
  seen: number
}

/** Why a machine is not let in, in words for whoever installs it. */
export class NotAdmitted extends Error {}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex')
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined)

/**
 * The devices of a deployment, in one SQLite file its pods share, as the accounts are: any pod adds one and makes its
 * package, the pod a device happens to reach lets it in and holds its connection, and every pod reads there which one
 * that is.
 */
export class Devices {
  readonly #db: DatabaseSync
  readonly #now: () => number
  /** Only devices with pending checks are watched. Other pods share the table, not these callbacks. */
  readonly #contacts = new Map<string, { seen: number | undefined; listeners: Set<() => void> }>()

  static open(path: string, now: () => number = Date.now): Devices {
    mkdirSync(dirname(path), { recursive: true })
    return new Devices(new DatabaseSync(path), now)
  }

  private constructor(db: DatabaseSync, now: () => number) {
    this.#db = db
    this.#now = now
    db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS device (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, name TEXT NOT NULL, code TEXT, expires INTEGER, key TEXT,
        pod TEXT, seen INTEGER NOT NULL DEFAULT 0, system TEXT, host TEXT, version TEXT, folder TEXT, created INTEGER NOT NULL, UNIQUE (tenant, name)) STRICT`)
    // A list from when the person named the folder before the machine connected.
    if (db.prepare('SELECT 1 FROM pragma_table_info(\'device\') WHERE name = \'wanted\'').get()) db.exec('ALTER TABLE device DROP COLUMN wanted')
  }

  close(): void {
    this.#contacts.clear()
    this.#db.close()
  }

  /** Subscribe to a fresh handshake or heartbeat, including a reconnect on another pod. */
  onContact(id: string, notify: () => void): () => void {
    let link = this.#contacts.get(id)
    if (!link) {
      const current = this.find(id)
      link = { seen: current?.pod ? current.seen : undefined, listeners: new Set() }
      this.#contacts.set(id, link)
    }
    link.listeners.add(notify)
    return () => {
      link.listeners.delete(notify)
      if (!link.listeners.size) this.#contacts.delete(id)
    }
  }

  /** Pick up contacts written through another SQLite connection during the pod's normal sweep. */
  refreshContacts(): void {
    for (const [id, link] of this.#contacts) {
      const device = this.find(id)
      if (!device?.pod) link.seen = undefined
      else if (device.seen !== link.seen) this.#contact(id, device.seen)
    }
  }

  #contact(id: string, seen: number): void {
    const link = this.#contacts.get(id)
    if (!link) return
    link.seen = seen
    for (const notify of link.listeners) notify()
  }

  #device(row: Record<string, unknown>): Device {
    const seen = Number(row.seen), pod = this.#now() - seen < ALIVE_MS ? text(row.pod) : undefined
    const said = Object.fromEntries((['system', 'host', 'version', 'folder'] as const).flatMap((name) => (text(row[name]) ? [[name, text(row[name])]] : [])))
    return { id: String(row.id), tenant: String(row.tenant), name: String(row.name), bound: text(row.key) !== undefined, ...(pod ? { pod } : {}), ...said,
      created: Number(row.created), seen }
  }

  /** A person's devices, in the order they were added. */
  list(tenant: string): Device[] {
    return this.#db.prepare('SELECT * FROM device WHERE tenant = ? ORDER BY created, rowid').all(tenant).map((row) => this.#device(row))
  }

  get(tenant: string, name: string): Device | undefined {
    const row = this.#db.prepare('SELECT * FROM device WHERE tenant = ? AND name = ?').get(tenant, name)
    return row && this.#device(row)
  }

  /** Stable across reconnects, different after reinstalling a key or recreating a device with the same name. */
  binding(tenant: string, name: string): string | undefined {
    const row = this.#db.prepare('SELECT id, key FROM device WHERE tenant = ? AND name = ?').get(tenant, name)
    return row?.key ? hash(`${row.id}/${row.key}`) : undefined
  }

  /** A device by its id, as it is now. */
  find(id: string): Device | undefined {
    const row = this.#db.prepare('SELECT * FROM device WHERE id = ?').get(id)
    return row && this.#device(row)
  }

  add(tenant: string, name: string): Device {
    const id = randomUUID()
    this.#db.prepare('INSERT INTO device (id, tenant, name, created) VALUES (?, ?, ?, ?)').run(id, tenant, name, this.#now())
    return this.find(id)!
  }

  /** Removes the device: its key is nobody's from now on, and the pod that holds its connection ends it at the next beat. */
  remove(tenant: string, name: string): boolean {
    return this.#db.prepare('DELETE FROM device WHERE tenant = ? AND name = ?').run(tenant, name).changes === 1
  }

  /** A fresh code for a machine to become the device with, kept only hashed; the one before is void. The key bound to the device stays until the code is used. */
  issue(id: string): string {
    const code = randomBytes(24).toString('base64url')
    if (this.#db.prepare('UPDATE device SET code = ?, expires = ? WHERE id = ?').run(hash(code), this.#now() + CODE_MS, id).changes !== 1) throw new NotAdmitted('没有这台设备')
    return code
  }

  /** The device a code was made for, while the code is still to be used. */
  offered(code: string): Device | undefined {
    const row = this.#db.prepare('SELECT * FROM device WHERE code = ? AND expires > ?').get(hash(code), this.#now())
    return row && this.#device(row)
  }

  /**
   * Lets a machine in as the device, by the certificate it proved the key of: the one bound to the device; or any, with
   * the device's unused code, which binds this one in place of whatever was bound and is used up by it.
   */
  admit(id: string, key: string, code?: string): Device {
    const row = this.#db.prepare('SELECT key, code, expires FROM device WHERE id = ?').get(id)
    if (!row) throw new NotAdmitted('服务器上没有这台设备：它已经被删除，请在页面上重新添加')
    if (text(row.key) === undefined || !same(String(row.key), key)) {
      const fresh = code !== undefined && text(row.code) !== undefined && same(hash(code), String(row.code)) && this.#now() < Number(row.expires)
      // Whoever clears the code has it: a second machine with a copy of the package finds none.
      if (!fresh || this.#db.prepare('UPDATE device SET key = ?, code = NULL, expires = NULL, pod = NULL WHERE id = ? AND code = ?').run(key, id, String(row.code)).changes !== 1) {
        throw new NotAdmitted(text(row.key) === undefined || code ? '这次安装已经用过或者过期了，请在页面上重新获取安装命令' : '这台机器的密钥不是设备绑定的那一个，请在页面上重新获取安装命令')
      }
    }
    return this.find(id)!
  }

  /** The pod holds the device's connection from now on, and this is what the machine said of itself. The folder it names is where work starts until the person chose one. */
  present(id: string, pod: string, said: { system: string; host: string; version: string; folder: string }): void {
    const seen = this.#now()
    if (this.#db.prepare('UPDATE device SET pod = ?, seen = ?, system = ?, host = ?, version = ?, folder = COALESCE(folder, ?) WHERE id = ?').run(pod, seen, said.system, said.host, said.version, said.folder, id).changes !== 1) return
    this.#contact(id, seen)
  }

  /** Work starts in this directory of the device from now on: the person chose it. */
  move(id: string, folder: string): void {
    this.#db.prepare('UPDATE device SET folder = ? WHERE id = ?').run(folder, id)
  }

  /** A sign of life from the device on the pod's connection. False when the connection is no longer the device's: it was removed, bound to another key, or connected elsewhere since. */
  beat(id: string, pod: string, key: string): boolean {
    const seen = this.#now()
    if (this.#db.prepare('UPDATE device SET seen = ? WHERE id = ? AND pod = ? AND key = ?').run(seen, id, pod, key).changes !== 1) return false
    this.#contact(id, seen)
    return true
  }

  /** The pod's connection to the device ended. */
  absent(id: string, pod: string): void {
    this.#db.prepare('UPDATE device SET pod = NULL WHERE id = ? AND pod = ?').run(id, pod)
  }
}
