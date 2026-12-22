import { createHash } from 'node:crypto'
import { LIMITS, redact } from './keeper.ts'

export type Snapshot = { revision: string; text: string; at: string; batch: string }
export type ProfileAuthority = {
  read(signal: AbortSignal): Promise<Snapshot | undefined>
  replace(previous: string | undefined, text: string, batch: string, signal: AbortSignal): Promise<Snapshot>
}

type Row = Record<string, unknown>
type Version = Snapshot & { id: string; previous: string | null }
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const format = 'superpi.profile.v1'
const hash = /^[0-9a-f]{64}$/
const conflict = () => new Error('Conflicting TencentDB profile. Check the remote session before retrying.')

/**
 * A dedicated Chat Memory L0 session owned by one tenant. The Cell lease serializes writers.
 * Append, verify, then retire exactly the previous message. A crash may leave the linked pair.
 * Never guess a winner from ordering or timestamps, or delete either branch of a fork.
 */
export function profileAuthority(tenant: string, service: {
  authorize(action: 'read' | 'write' | 'delete', signal: AbortSignal): Promise<void>
  call(path: string, body: Row, signal: AbortSignal): Promise<Row>
  scoped(rows: unknown): Row[]
}): ProfileAuthority {
  const session_id = `superpi-profile-${digest(tenant)}`
  const query = async (signal: AbortSignal): Promise<Version[]> => {
    await service.authorize('read', signal)
    const data = await service.call('conversation/query', { session_id, limit: 3, offset: 0 }, signal)
    const rows = service.scoped(data.messages)
    if (rows.length !== data.total || rows.length > 2) throw conflict()
    return rows.map(row => {
      if (row.role !== 'assistant' || row.session_id !== session_id || typeof row.content !== 'string' ||
        typeof row.id !== 'string' || !/^[A-Za-z0-9_.@-]{1,128}$/.test(row.id)) throw conflict()
      let item: Row
      try { item = JSON.parse(row.content) } catch { throw conflict() }
      if (!item || item.format !== format || typeof item.text !== 'string' || Buffer.byteLength(item.text) > LIMITS.profile ||
        typeof item.at !== 'string' || !Number.isFinite(Date.parse(item.at)) ||
        typeof item.batch !== 'string' || !hash.test(item.batch) ||
        !(item.previous === null || (typeof item.previous === 'string' && hash.test(item.previous)))) throw conflict()
      return { id: row.id, text: redact(item.text), at: item.at, previous: item.previous,
        revision: digest(JSON.stringify([row.id, row.content])), batch: item.batch }
    })
  }
  const read = async (signal: AbortSignal, expected?: string): Promise<Version | undefined> => {
    const rows = await query(signal)
    if (expected && !rows.some(row => row.revision === expected)) throw conflict()
    if (rows.length < 2) return rows[0]
    const [one, two] = rows as [Version, Version]
    const [parent, child] = two.previous === one.revision ? [one, two] : [two, one]
    if ((expected && child.revision !== expected) || child.previous !== parent.revision || parent.id === child.id) throw conflict()
    await service.authorize('delete', signal)
    await service.call('conversation/delete', { message_ids: [parent.id] }, signal)
    const remaining = await query(signal)
    if (remaining.length !== 1 || remaining[0]?.revision !== child.revision) throw conflict()
    return child
  }
  return {
    read,
    async replace(previous, text, batch, signal) {
      const current = await read(signal)
      if (current?.batch === batch && current.text === text) return current
      if (current?.revision !== previous) throw conflict()
      const content = JSON.stringify({ format, previous: previous ?? null, batch, at: new Date().toISOString(), text: redact(text) })
      if (!hash.test(batch) || Buffer.byteLength(text) > LIMITS.profile || content.length > 8192) throw new Error('Invalid profile')
      await service.authorize('write', signal)
      // An update must be able to retire its predecessor before any content is sent.
      if (current) await service.authorize('delete', signal)
      const added = await service.call('conversation/add', { session_id, messages: [{ role: 'assistant', content }] }, signal)
      const ids = added.accepted_ids
      if (!Array.isArray(ids) || ids.length !== 1) throw conflict()
      const result = await read(signal, digest(JSON.stringify([ids[0], content])))
      if (!result || result.id !== ids[0]) throw conflict()
      return result
    },
  }
}
