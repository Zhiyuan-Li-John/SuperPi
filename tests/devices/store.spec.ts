import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, test } from 'vitest'
import { ALIVE_MS, CODE_MS, Devices, NotAdmitted } from '../../src/devices/store.ts'

describe('the devices of a deployment', () => {
  const closing: (() => void)[] = []
  afterEach(() => {
    for (const close of closing.splice(0).reverse()) close()
  })
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), 'devices-'))
    const clock = { now: 1_000_000 }
    const open = () => {
      const store = Devices.open(join(root, 'devices.sqlite'), () => clock.now)
      closing.push(() => store.close())
      return store
    }
    closing.push(() => rmSync(root, { recursive: true, force: true }))
    return { store: open(), open, clock, root }
  }
  const said = { system: 'linux-x64', host: 'lab', version: '1', folder: '/home/me/superpi' }

  test('a device is a person\'s, by a name of their own; nothing of it is a machine before one connected', () => {
    const { store } = setup()
    const lab = store.add('ann', 'lab')
    expect(lab).toMatchObject({ tenant: 'ann', name: 'lab', bound: false, seen: 0 })
    expect([lab.pod, lab.folder, lab.system]).toEqual([undefined, undefined, undefined])
    expect(() => store.add('ann', 'lab')).toThrow()
    const other = store.add('bob', 'lab')
    expect(store.list('ann').map((device) => device.id)).toEqual([lab.id])
    expect(store.get('bob', 'lab')).toMatchObject({ id: other.id })
    expect(store.get('ann', 'other')).toBeUndefined()
  })

  test('work starts in the folder the machine named when it first connected, until the person chooses another; then in that one, whatever the machine names', () => {
    const { store } = setup()
    const { id } = store.add('ann', 'lab')
    store.admit(id, 'key-1', store.issue(id))
    store.present(id, 'pod-0', said)
    expect(store.find(id)?.folder).toBe(said.folder)
    store.move(id, '/data/work')
    store.present(id, 'pod-0', { ...said, host: 'lab-2' })
    expect(store.find(id)).toMatchObject({ folder: '/data/work', host: 'lab-2' })
  })

  test('a list from when the person named the folder before the machine connected is read as it is now', () => {
    const { root } = setup(), path = join(root, 'old.sqlite')
    const old = new DatabaseSync(path)
    old.exec(`CREATE TABLE device (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, name TEXT NOT NULL, wanted TEXT NOT NULL, code TEXT, expires INTEGER, key TEXT,
      pod TEXT, seen INTEGER NOT NULL DEFAULT 0, system TEXT, host TEXT, version TEXT, folder TEXT, created INTEGER NOT NULL, UNIQUE (tenant, name)) STRICT;
      INSERT INTO device (id, tenant, name, wanted, key, folder, created) VALUES ('d1', 'ann', 'old', '~/work', 'key-1', '/home/ann/work', 1)`)
    old.close()
    const now = Devices.open(path)
    closing.push(() => now.close())
    expect(now.get('ann', 'old')).toMatchObject({ id: 'd1', bound: true, folder: '/home/ann/work' })
    expect(now.add('ann', 'new')).toMatchObject({ name: 'new', bound: false })
  })

  test('a package\'s code binds the first machine that comes with it, and no second; from then on the device is whoever has that key', () => {
    const { store } = setup()
    const { id } = store.add('ann', 'lab')
    // Without a code nothing is let in, and a code that was never made is none.
    expect(() => store.admit(id, 'key-1')).toThrow(NotAdmitted)
    expect(() => store.admit(id, 'key-1', 'guess')).toThrow('重新获取')
    const code = store.issue(id)
    // The code tells which device it was made for, until it is used.
    expect([store.offered(code)?.id, store.offered('guess')]).toEqual([id, undefined])
    expect(store.admit(id, 'key-1', code)).toMatchObject({ id, bound: true })
    expect(store.offered(code)).toBeUndefined()
    // A copy of the package on another machine finds the code used.
    expect(() => store.admit(id, 'key-2', code)).toThrow('已经用过')
    // The machine that was bound comes back without the code, or with it still in its settings.
    expect(store.admit(id, 'key-1').bound).toBe(true)
    expect(store.admit(id, 'key-1', code).bound).toBe(true)
    expect(() => store.admit(id, 'key-2')).toThrow('不是设备绑定的')
    expect(() => store.admit('no-such-device', 'key-1', code)).toThrow('已经被删除')
    // The code is kept only hashed.
    expect(JSON.stringify(store.find(id))).not.toContain(code)
  })

  test('a code is good for a day, and a fresh one voids the one before; a fresh package binds another machine in place of the first', () => {
    const { store, clock } = setup()
    const { id } = store.add('ann', 'lab')
    const stale = store.issue(id)
    clock.now += CODE_MS
    expect(store.offered(stale)).toBeUndefined()
    expect(() => store.admit(id, 'key-1', stale)).toThrow('过期')
    const first = store.issue(id), second = store.issue(id)
    expect(() => store.admit(id, 'key-1', first)).toThrow(NotAdmitted)
    store.admit(id, 'key-1', second)
    // The bound machine stays the device until a new package is used, on it or on another.
    const again = store.issue(id)
    expect(store.admit(id, 'key-1').bound).toBe(true)
    store.admit(id, 'key-2', again)
    expect(() => store.admit(id, 'key-1')).toThrow(NotAdmitted)
    expect(store.admit(id, 'key-2').bound).toBe(true)
  })

  test('the pod a device reached holds its connection, for as long as the device shows life there with its key', () => {
    const { store, open, clock } = setup()
    const other = open()
    const { id } = store.add('ann', 'lab')
    store.admit(id, 'key-1', store.issue(id))
    store.present(id, 'pod-0', said)
    // Every pod reads where it is, and what the machine said of itself.
    expect(other.find(id)).toMatchObject({ pod: 'pod-0', ...said, seen: clock.now })
    clock.now += ALIVE_MS - 1
    expect(other.find(id)?.pod).toBe('pod-0')
    expect(store.beat(id, 'pod-0', 'key-1')).toBe(true)
    clock.now += ALIVE_MS
    // A pod that went down says nothing: the device counts as away, though what it said of itself stays.
    expect(other.find(id)).toMatchObject({ folder: said.folder })
    expect(other.find(id)?.pod).toBeUndefined()
    // It connects again, to another pod: the first one's connection is no longer the device's.
    other.present(id, 'pod-1', said)
    expect(store.beat(id, 'pod-0', 'key-1')).toBe(false)
    expect(other.beat(id, 'pod-1', 'key-1')).toBe(true)
    // What the first pod then gives up is not the second one's.
    store.absent(id, 'pod-0')
    expect(store.find(id)?.pod).toBe('pod-1')
    other.absent(id, 'pod-1')
    expect(store.find(id)?.pod).toBeUndefined()
  })

  test('only fresh contact from the watched device wakes its remaining listeners', () => {
    const { store, open, clock } = setup()
    const other = open()
    const { id } = store.add('ann', 'lab')
    store.admit(id, 'key-1', store.issue(id))
    const events: string[] = []
    const stopA = store.onContact(id, () => events.push('a'))
    const stopB = store.onContact(id, () => events.push('b'))
    store.present(store.add('bob', 'lab').id, 'pod-0', said)
    store.refreshContacts()
    expect(events).toEqual([])
    store.present(id, 'pod-0', said)
    stopA()
    clock.now++
    expect(store.beat(id, 'pod-0', 'wrong')).toBe(false)
    expect(events).toEqual(['a', 'b'])
    other.present(id, 'pod-1', said)
    expect(store.beat(id, 'pod-0', 'key-1')).toBe(false)
    store.refreshContacts()
    store.refreshContacts()
    expect(events).toEqual(['a', 'b', 'b'])
    clock.now++
    expect(store.beat(id, 'pod-1', 'key-1')).toBe(true)
    stopB()
    clock.now++
    other.present(id, 'pod-0', said)
    store.refreshContacts()
    expect(events).toEqual(['a', 'b', 'b', 'b'])
  })

  test('a device that is removed, or bound to another machine, is no longer the one connected', () => {
    const { store } = setup()
    const { id } = store.add('ann', 'lab')
    store.admit(id, 'key-1', store.issue(id))
    store.present(id, 'pod-0', said)
    store.admit(id, 'key-2', store.issue(id))
    expect(store.beat(id, 'pod-0', 'key-1')).toBe(false)
    store.present(id, 'pod-0', said)
    expect(store.beat(id, 'pod-0', 'key-2')).toBe(true)
    // Only its person removes it.
    expect(store.remove('bob', 'lab')).toBe(false)
    expect(store.remove('ann', 'lab')).toBe(true)
    expect(store.beat(id, 'pod-0', 'key-2')).toBe(false)
    expect(() => store.admit(id, 'key-2')).toThrow('已经被删除')
    expect(() => store.issue(id)).toThrow(NotAdmitted)
  })
})
