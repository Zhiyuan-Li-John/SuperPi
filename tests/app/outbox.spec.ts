/** The Outbox: receipts, delivery through the effect queue, order within a ticket's conversation, and what becomes of a message that cannot go out. */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Effects } from '../../src/app/effects.ts'
import { Outbox, type OutboxHost } from '../../src/app/outbox.ts'
import { Store } from '../../src/app/store.ts'
import type { OutboundMessage } from '../../src/core/index.ts'
import { HealthBoard } from '../../src/infra/health.ts'

type Sent = Awaited<ReturnType<OutboxHost['send']>>

let directory: string
let store: Store
let clock: number
let effects: Effects
let outbox: Outbox
let paused: boolean
/** The ids of the messages handed to the Channel, in order, and what the Channel answers for each id; `sent` unless set. */
let handed: string[]
let answers: Record<string, Sent | Error>
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'outbox-'))
  store = new Store(join(directory, 'db.sqlite'))
  clock = Date.parse('2026-09-09T00:00:00Z')
  effects = new Effects(store, new HealthBoard(), () => clock)
  paused = false
  handed = []
  answers = {}
  outbox = new Outbox({ store, effects, paused: () => paused, send: async (message) => {
    handed.push(message.id)
    const answer = answers[message.id] ?? 'sent'
    if (answer instanceof Error) throw answer
    return answer
  } })
  effects.start()
})
afterEach(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })

const message = (id: string, ticketId?: string, thread = 'terminal:t1'): OutboundMessage =>
  ({ id, channel: { source: 'terminal', thread, address: {} }, text: `text of ${id}`, kind: 'reply', ...ticketId ? { ticketId } : {} })
/** Lets the time pass after which a message that waited or failed is tried again, and tries what is due. */
const later = async (ms = 5000) => { clock += ms; effects.kick(); await effects.idle() }

it('keeps a receipt of a message, sends it once, and does not queue the same id again', async () => {
  outbox.send(message('m1'))
  expect(outbox.status('m1')).toBe('pending')
  outbox.send({ ...message('m1'), text: 'another text' })
  await outbox.sent()

  expect(handed).toEqual(['m1'])
  expect(store.receipts.get('m1')).toMatchObject({ status: 'sent', text: 'text of m1' })
  outbox.send(message('m1'))
  await outbox.sent()
  expect(handed).toEqual(['m1'])
  expect(effects.pending('reply')).toBe(false)
})

it('queues nothing for a transaction that rolled back', async () => {
  expect(() => store.atomic(() => { outbox.send(message('m1')); throw new Error('rolled back') })).toThrow('rolled back')
  await outbox.sent()
  expect([outbox.status('m1'), handed]).toEqual([undefined, []])
})

it('sends a ticket\'s messages to one conversation in the order they were queued, and others without waiting for them', async () => {
  answers.first = 'waiting'
  outbox.send(message('first', 'T'))
  outbox.send(message('second', 'T'))
  outbox.send(message('elsewhere', 'T', 'terminal:t2'))
  outbox.send(message('other ticket', 'U'))
  outbox.send(message('no ticket'))
  await outbox.sent()
  await later()
  expect(handed.filter(id => id !== 'first')).toEqual(['elsewhere', 'other ticket', 'no ticket'])
  expect(outbox.status('second')).toBe('pending')

  delete answers.first
  await later()
  await later()
  expect(handed.slice(-2)).toEqual(['first', 'second'])
  expect([outbox.status('first'), outbox.status('second')]).toEqual(['sent', 'sent'])
})

it('lets a later message go once the earlier one failed three times in a row', async () => {
  answers.first = new Error('the terminal is unreachable')
  outbox.send(message('first', 'T'))
  outbox.send(message('second', 'T'))
  await outbox.sent()
  for (let i = 0; i < 2; i++) await later(300_000)
  expect(handed.filter(id => id === 'first')).toHaveLength(3)
  await later(300_000)
  expect(handed).toContain('second')
  expect([outbox.status('first'), outbox.status('second')]).toEqual(['pending', 'sent'])
})

it('drops a message whose conversation is gone or no longer listened to, and keeps why', async () => {
  answers.gone = 'gone'
  answers.ignored = 'ignored'
  outbox.send(message('gone'))
  outbox.send(message('ignored'))
  await outbox.sent()

  expect(store.receipts.get('gone')).toMatchObject({ status: 'dropped', dropped: { reason: 'channelGone' } })
  expect(store.receipts.get('ignored')).toMatchObject({ status: 'dropped', dropped: { reason: 'channelIgnored' } })
  // A dropped message is never queued again.
  outbox.send(message('gone'))
  await outbox.sent()
  expect(handed).toEqual(['gone', 'ignored'])
})

it('keeps a message that cannot be sent yet, or whose sending failed, and tries it again later', async () => {
  answers.m1 = 'waiting'
  answers.m2 = new Error('the terminal is unreachable')
  outbox.send(message('m1'))
  outbox.send(message('m2'))
  await outbox.sent()
  expect([outbox.status('m1'), outbox.status('m2'), handed]).toEqual(['pending', 'pending', ['m1', 'm2']])
  // Neither is tried again before its time, also when it is queued once more.
  outbox.send(message('m2'))
  await later(4000)
  expect(handed).toEqual(['m1', 'm2'])
  await later(1000)
  expect(handed).toEqual(['m1', 'm2', 'm1', 'm2'])

  answers = {}
  await later(10_000)
  expect(handed).toEqual(['m1', 'm2', 'm1', 'm2', 'm1', 'm2'])
  expect([outbox.status('m1'), outbox.status('m2')]).toEqual(['sent', 'sent'])
})

it('does not send a message again whose receipt says it went out, though its effect is still queued', async () => {
  // As after a pod died between settling the receipt and deleting the effect.
  store.receipts.add(message('m1'))
  store.receipts.settle(message('m1'), 'sent')
  effects.enqueue('reply', 'm1', {})
  effects.enqueue('reply', 'withdrawn', {})
  await outbox.sent()
  expect([handed, effects.pending('reply')]).toEqual([[], false])
})

it('sends nothing while processing is paused', async () => {
  paused = true
  outbox.send(message('m1'))
  await outbox.sent()
  expect(handed).toEqual([])
  paused = false
  effects.kick()
  await outbox.sent()
  expect(handed).toEqual(['m1'])
})

it('withdraws a message that has not gone out, and leaves one that has', async () => {
  paused = true
  outbox.send(message('m1'))
  outbox.withdraw('m1')
  expect(effects.pending('reply', 'm1')).toBe(false)
  paused = false
  outbox.send(message('m2'))
  await outbox.sent()
  expect([outbox.status('m1'), handed]).toEqual([undefined, ['m2']])

  outbox.withdraw('m2')
  expect(outbox.status('m2')).toBe('sent')
})
