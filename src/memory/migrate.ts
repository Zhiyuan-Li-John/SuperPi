/** Offline profile cutover and snapshots of completed personal task summaries. */
import { createHash } from 'node:crypto'
import { closeSync, openSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as lease from '../db/lease.ts'
import { ensureProfileColumn, saveProfile } from './store.ts'
import { loadAssets } from './assets.ts'
import { LIMITS, redact } from './keeper.ts'

function directory(env: NodeJS.ProcessEnv, tenant: string): string {
  if (!env.DATA_DIR || !/^[A-Za-z0-9_-][A-Za-z0-9_.@-]{0,127}$/.test(tenant)) throw new Error('Set DATA_DIR and specify a tenant')
  return join(env.DATA_DIR, encodeURIComponent(tenant))
}

/** Explicit offline cutover. Summary imports and profile initialization are independent authorizations. */
export async function migrateProfile(env: NodeJS.ProcessEnv, tenant: string, apply = false, restore = false) {
  const dir = directory(env, tenant), lock = join(dir, '.memory-import.lock')
  const authority = apply ? loadAssets(env).get(tenant)?.profile : undefined
  if (apply && !authority) throw new Error('No TencentDB profile binding for this tenant')
  const file = join(dir, 'memory', 'memory.sqlite')
  const fd = apply ? openSync(lock, 'wx', 0o600) : undefined
  let db: DatabaseSync | undefined, leases: lease.Leasing | undefined, epoch: number | undefined
  try {
    if (apply) {
      leases = lease.open(join(dir, '..', 'leases.sqlite'))
      epoch = lease.acquire(leases, tenant, 'profile-migration')
      if (epoch === undefined) throw new Error('Stop the active tenant before migrating its profile')
    }
    db = new DatabaseSync(file, { readOnly: !apply })
    const row = db.prepare('SELECT text FROM profile WHERE id = 1').get()
    const text = redact(String(row?.text ?? ''))
    const bytes = Buffer.byteLength(text)
    if (bytes > LIMITS.profile && !restore) throw new Error('Profile exceeds the byte budget')
    const direction = restore ? 'local' : 'tencent'
    if (!authority) return { direction, state: 'dry-run', localBytes: bytes }
    // Shorter than the tenant lease. Also verify the epoch before committing the local cutover.
    const signal = AbortSignal.timeout(20_000)
    const commit = (snapshot: { text: string; at: string }, managed: boolean) => {
      signal.throwIfAborted()
      const holder = lease.holder(leases!, tenant)
      if (!holder?.live || holder.epoch !== epoch) throw new lease.LeaseLost(tenant)
      saveProfile(db!, snapshot.text, snapshot.at, managed)
    }
    ensureProfileColumn(db)
    const current = await authority.read(signal)
    if (restore) {
      if (!current) throw new Error('Remote profile is missing')
      commit(current, false)
      return { direction, state: 'restored', revision: current.revision }
    }
    if (!current && db.prepare('SELECT 1 FROM profile WHERE managed = 1').get()) {
      throw new Error('Missing managed profile. Recover the remote session before retrying.')
    }
    if (current && current.text !== text) throw new Error('Remote profile exists with different content')
    const batch = createHash('sha256').update(JSON.stringify(['bootstrap', tenant, text])).digest('hex')
    const snapshot = current ?? await authority.replace(undefined, text, batch, signal)
    commit(snapshot, true)
    return { direction, state: current ? 'present' : 'imported', revision: snapshot.revision }
  } finally {
    db?.close()
    if (leases && epoch !== undefined) lease.release(leases, { tenant, epoch })
    leases?.close()
    if (fd !== undefined) {
      closeSync(fd)
      unlinkSync(lock)
    }
  }
}

export async function migrate(env: NodeJS.ProcessEnv, tenant: string, apply = false, ticket?: string) {
  const dir = directory(env, tenant)
  const write = apply ? loadAssets(env).get(tenant)?.importSummary : undefined
  if (apply && !write) throw new Error('Summary import is disabled for this tenant')
  const lock = join(dir, '.memory-import.lock')
  const result = { eligible: 0, skipped: 0, oversized: 0, imported: 0, present: 0, conflict: 0 }
  // Serialize importers over the same tenant directory. A crash leaves an explicit lock for the operator to inspect.
  const fd = apply ? openSync(lock, 'wx', 0o600) : undefined
  let engine: DatabaseSync | undefined, memory: DatabaseSync | undefined
  try {
    engine = new DatabaseSync(join(dir, 'engine.sqlite'), { readOnly: true })
    memory = new DatabaseSync(join(dir, 'memory', 'memory.sqlite'), { readOnly: true })
    const personal = engine.prepare(`SELECT value ->> '$.ended.at' AS ended FROM ticket WHERE id = ?
      AND value ->> '$.execution.project' IS NULL AND value ->> '$.ended.outcome' = 'completed'`)
    const failure = memory.prepare("SELECT 1 FROM pragma_table_info('record') WHERE name='failed'").get() ? 'failed' : '0'
    const rows = memory.prepare(`SELECT ticket, record, at, state, through, ${failure} AS failed FROM record WHERE (? IS NULL OR ticket = ?) ORDER BY ticket`)
    for (const row of rows.iterate(ticket ?? null, ticket ?? null)) {
      const id = String(row.ticket), ended = personal.get(id)?.ended
      const text = redact(String(row.record).trim())
      if (row.failed || !ended || String(row.at) < String(ended) || row.state !== 'completed' || !row.through || !text) {
        result.skipped++
        continue
      }
      if (text.length > 8192) {
        result.oversized++
        continue
      }
      result.eligible++
      if (write) result[await write(id, text)]++
    }
    return result
  } finally {
    memory?.close()
    engine?.close()
    if (fd !== undefined) {
      closeSync(fd)
      unlinkSync(lock)
    }
  }
}
