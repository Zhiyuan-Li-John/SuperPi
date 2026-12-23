import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, test } from 'vitest'
import { heartbeat, members, withdraw } from '../../src/db/lease.ts'
import { acquire, epochs, handOff, holder, loads, open, orphans, release, renew } from '../../src/db/lease.ts'

describe('lease', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lease-'))
  test('live replicas exclude other deployments and expired pods, but orphan discovery keeps former owners', () => {
    const name = 'fleet-17', tenant = randomUUID()
    for (const n of [name, 'fleet-other-2', 'another-2']) heartbeat(a, n)
    expect(members(b, 'fleet-')).toEqual([name])
    acquire(a, tenant, name, -1)
    heartbeat(a, name, -1)
    expect(members(b, 'fleet-')).toEqual([])
    withdraw(a, name)
    expect(members(b, 'fleet-', true)).toEqual([name])
    expect(members(b, 'another-', true)).toEqual([])
  })
  // Two pods, each with the file open, as in one data directory.
  const [a, b] = [open(join(dir, 'leases.sqlite')), open(join(dir, 'leases.sqlite'))]
  afterAll(() => {
    a.close()
    b.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const expire = (tenant: string) => a.prepare('UPDATE lease SET expires_at = ? WHERE tenant = ?').run(Date.now() - 1000, tenant)

  test('one pod holds a tenant at a time; a release or an expiry lets the next one take it, with a higher epoch', () => {
    const t = randomUUID()
    expect(acquire(a, t, 'pod-a')).toBe(1)
    expect(acquire(b, t, 'pod-b')).toBeUndefined()
    expect(acquire(a, t, 'pod-a')).toBeUndefined()
    expect(holder(b, t)).toEqual({ pod: 'pod-a', epoch: 1, live: true })
    release(a, { tenant: t, epoch: 1 })
    expect(holder(b, t)).toBeUndefined()
    expect(acquire(b, t, 'pod-b')).toBe(2)
    expire(t)
    expect(holder(a, t)).toEqual({ pod: 'pod-b', epoch: 2, live: false })
    expect(acquire(a, t, 'pod-a')).toBe(3)
  })

  test('renewing keeps a lease, and tells which were taken over or released meanwhile', () => {
    const [kept, taken, given] = [randomUUID(), randomUUID(), randomUUID()]
    for (const t of [kept, taken, given]) acquire(a, t, 'pod-a', 1)
    expire(taken)
    expect(acquire(b, taken, 'pod-b')).toBe(2)
    release(a, { tenant: given, epoch: 1 })
    expect(renew(a, [kept, taken, given].map((tenant) => ({ tenant, epoch: 1 })))).toEqual([{ tenant: taken, epoch: 1 }, { tenant: given, epoch: 1 }])
    expect(holder(a, kept)).toMatchObject({ pod: 'pod-a', live: true })
    // A stale holder's release does nothing to the new holder's lease.
    release(a, { tenant: taken, epoch: 1 })
    expect(holder(a, taken)).toMatchObject({ pod: 'pod-b', epoch: 2 })
  })

  test('a tenant handed off or left by a pod that stopped renewing is an orphan of that pod, for those who ask about it', () => {
    const [left, handed] = [randomUUID(), randomUUID()]
    const [x, y] = [`pod-${randomUUID()}`, `pod-${randomUUID()}`]
    acquire(a, left, x)
    acquire(a, handed, y)
    expect(orphans(b, [x, y])).toEqual([])
    expire(left)
    handOff(a, { tenant: handed, epoch: 1 })
    expect(orphans(b, [x, y]).map((it) => it.tenant).sort()).toEqual([left, handed].sort())
    expect(orphans(b, [y])).toEqual([{ tenant: handed, pod: y }])
    expect(orphans(b, [])).toEqual([])
    expect(acquire(b, handed, x)).toBe(2)
    expect(orphans(b, [x, y])).toEqual([{ tenant: left, pod: x }])
  })

  test('how many tenants each pod holds counts only leases that are renewed; a tenant\'s epoch tells that it was taken since', () => {
    const [x, y] = [`pod-${randomUUID()}`, `pod-${randomUUID()}`]
    const [one, two, three] = [randomUUID(), randomUUID(), randomUUID()]
    acquire(a, one, x)
    acquire(a, two, x)
    acquire(b, three, y)
    expect([loads(a).get(x), loads(a).get(y)]).toEqual([2, 1])
    expect([...epochs(a, [one, three, randomUUID()])]).toEqual(expect.arrayContaining([[one, 1], [three, 1]]))
    expire(three)
    expect(loads(a).get(y)).toBeUndefined()
    // Taken by another pod and released again: nobody holds it, and its epoch shows that somebody did.
    acquire(a, three, x)
    release(a, { tenant: three, epoch: 2 })
    expect([holder(a, three), epochs(b, [three]).get(three), epochs(b, []).size]).toEqual([undefined, 2, 0])
  })
})
