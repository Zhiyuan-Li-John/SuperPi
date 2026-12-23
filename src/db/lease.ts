import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** Seconds a lease stays valid after it is taken or renewed. */
export const TTL = 30

export type Holding = { tenant: string; epoch: number }

export class LeaseLost extends Error {
  readonly tenant: string

  constructor(tenant: string) {
    super(`lease lost: ${tenant}`)
    this.name = 'LeaseLost'
    this.tenant = tenant
  }
}

/**
 * Which pod runs which tenant: one small SQLite file in the data directory all the pods share, which each of them
 * opens. The pods are on one machine, so they read one clock, and SQLite's own locking orders what they write.
 * pod NULL: released. expires_at in the past: the pod stopped renewing. epoch increases with every new holder.
 */
export type Leasing = DatabaseSync

export function open(path: string): Leasing {
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS lease (tenant TEXT PRIMARY KEY, pod TEXT, epoch INTEGER NOT NULL, expires_at INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS lease_orphaned ON lease (expires_at) WHERE pod IS NOT NULL;
    CREATE TABLE IF NOT EXISTS pod_heartbeat (pod TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT`)
  return db
}

const marks = (values: readonly unknown[]) => values.map(() => '?').join(', ')

/** Membership is short lived. Historical owners stay discoverable from the leases themselves. */
export function heartbeat(db: Leasing, pod: string, ttl = TTL): void {
  db.prepare(`INSERT INTO pod_heartbeat VALUES (?, ?)
    ON CONFLICT(pod) DO UPDATE SET expires_at = excluded.expires_at`).run(pod, Date.now() + ttl * 1000)
}

export function withdraw(db: Leasing, pod: string): void {
  db.prepare('DELETE FROM pod_heartbeat WHERE pod = ?').run(pod)
}

/** Only the numbered replicas of this StatefulSet, even if the volume also serves other deployments. */
export function members(db: Leasing, prefix: string, includeFormer = false): string[] {
  const sql = includeFormer ? 'SELECT DISTINCT pod FROM lease WHERE pod IS NOT NULL AND expires_at < ?'
    : 'SELECT pod FROM pod_heartbeat WHERE expires_at >= ?'
  return db.prepare(sql).all(Date.now()).map(row => String(row.pod))
    .filter(name => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
}

/** Takes the tenant if it is released or its holder stopped renewing. Returns the new epoch, or undefined if it is held. */
export function acquire(db: Leasing, tenant: string, pod: string, ttl = TTL): number | undefined {
  const now = Date.now()
  const row = db.prepare(`INSERT INTO lease (tenant, pod, epoch, expires_at) VALUES (?, ?, 1, ?)
    ON CONFLICT (tenant) DO UPDATE SET pod = excluded.pod, epoch = lease.epoch + 1, expires_at = excluded.expires_at
    WHERE lease.pod IS NULL OR lease.expires_at < ? RETURNING epoch`).get(tenant, pod, now + ttl * 1000, now)
  return row && Number(row.epoch)
}

/** Extends every lease that is still held, expired or not. Returns the holdings that were taken over or released. */
export function renew(db: Leasing, holdings: readonly Holding[], ttl = TTL): Holding[] {
  const extend = db.prepare('UPDATE lease SET expires_at = ? WHERE tenant = ? AND epoch = ? AND pod IS NOT NULL')
  return holdings.filter((holding) => extend.run(Date.now() + ttl * 1000, holding.tenant, holding.epoch).changes === 0)
}

/** Releases the tenant: the next acquire, by any pod, succeeds at once. */
export function release(db: Leasing, holding: Holding): void {
  db.prepare('UPDATE lease SET pod = NULL, expires_at = ? WHERE tenant = ? AND epoch = ?').run(Date.now(), holding.tenant, holding.epoch)
}

/** Gives the running tenant up while the pod goes down: it is left for another pod to take up. */
export function handOff(db: Leasing, holding: Holding): void {
  db.prepare('UPDATE lease SET expires_at = ? WHERE tenant = ? AND epoch = ?').run(Date.now() - 1, holding.tenant, holding.epoch)
}

/** Who holds the tenant, since which epoch, and whether that pod still renews: undefined for a tenant nobody holds. */
export function holder(db: Leasing, tenant: string): { pod: string; epoch: number; live: boolean } | undefined {
  const row = db.prepare('SELECT pod, epoch, expires_at FROM lease WHERE tenant = ? AND pod IS NOT NULL').get(tenant)
  return row && { pod: String(row.pod), epoch: Number(row.epoch), live: Number(row.expires_at) >= Date.now() }
}

/** How many tenants each pod holds and still renews. */
export function loads(db: Leasing): Map<string, number> {
  const rows = db.prepare('SELECT pod, count(*) AS held FROM lease WHERE pod IS NOT NULL AND expires_at >= ? GROUP BY pod').all(Date.now())
  return new Map(rows.map((row) => [String(row.pod), Number(row.held)]))
}

/** The epoch of each of the tenants: it changes whenever a pod takes the tenant, also one that released it again since. */
export function epochs(db: Leasing, tenants: readonly string[]): Map<string, number> {
  if (tenants.length === 0) return new Map()
  return new Map(db.prepare(`SELECT tenant, epoch FROM lease WHERE tenant IN (${marks(tenants)})`).all(...tenants).map((row) => [String(row.tenant), Number(row.epoch)]))
}

/** Running tenants whose pod, one of `pods`, stopped renewing, longest expired first. */
export function orphans(db: Leasing, pods: readonly string[], limit = 100): { tenant: string; pod: string }[] {
  if (pods.length === 0) return []
  return db.prepare(`SELECT tenant, pod FROM lease WHERE pod IN (${marks(pods)}) AND expires_at < ? ORDER BY expires_at LIMIT ?`)
    .all(...pods, Date.now(), limit).map((row) => ({ tenant: String(row.tenant), pod: String(row.pod) }))
}
