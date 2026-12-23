import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { ownerPolicy } from '../../src/cell/policy.ts'
import type { Row } from '../../src/cell/transcript.ts'
import { brain, listed, obedient, words } from '../fixtures/brain.ts'
import { bash, type Cell, chat, quiet, say, stage, tell } from '../fixtures/stage.ts'

describe('the person talks to a ticket\'s worker in the ticket\'s own conversation', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })
  /** The ticket's conversation as the person reads it: what they wrote, what the worker said, which is its result where it ended on it, what it asked them, and what it did. */
  const talk = async (cell: Cell, ticket: string) => {
    const page = (await cell.transcript(ticket, {}))!
    const brief = (row: Row) => (row.kind === 'request' ? (row.person ? `person: ${row.person.text}` : 'given') : row.kind === 'reply' ? `worker asks: ${row.question}`
      : row.kind === 'said' ? `worker: ${row.text}` : row.kind === 'call' ? `call ${row.tool}` : row.kind)
    return [...page.items.flatMap((item) => item.rows.map(brief)), ...(page.waiting ?? []).map((message) => `waiting: ${message.text}`)]
  }
  const routed = (model: { asked: { system: string }[] }) => model.asked.filter((asked) => asked.system.includes('You are the orchestrator')).length

  test('a message written to a ticket goes to its worker, whose answer is read there as it is: the Router hears nothing and the chat gets no line', async () => {
    const { model, pod, tenant } = stage(closing)
    const a = pod('pod-a')
    const cell = await a.cell(tenant('local').id)
    await say(cell, 'count the files')
    await quiet(cell)
    const before = chat(cell), turns = routed(model)
    expect(before).toEqual(['person: count the files', 'acknowledgement: 已开始处理。', 'reply: done: count the files'])
    const ticket = cell.tickets()[0]!.id

    // The ticket had ended: the message resumes it, in the same conversation, and is what its worker is given to go on: nothing before it to answer.
    expect(await tell(cell, ticket, 'which were the largest?')).toBe('stored')
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ id: ticket, state: 'completed', summary: 'done too: which were the largest?' }])
    expect(await talk(cell, ticket)).toEqual(['person: count the files', 'worker: done: count the files', 'person: which were the largest?', 'worker: done too: which were the largest?'])
    // It was told where the person wrote.
    expect(JSON.parse(model.asked.at(-1)!.lines.at(-1)!.slice('user: '.length))).toEqual({ kind: 'follow_up', from: 'ticket', message_id: expect.any(String), text: 'which were the largest?' })
    expect([chat(cell), routed(model)]).toEqual([before, turns])

    // A message from the chat that the Router attaches to the ticket is acknowledged by the Router, and answered in the chat again, as the worker wrote it.
    await say(cell, 'and check it once more')
    await quiet(cell)
    expect(JSON.parse(model.asked.at(-1)!.lines.at(-1)!.slice('user: '.length))).toMatchObject({ kind: 'follow_up', from: 'chat', text: 'and check it once more' })
    expect(chat(cell).slice(before.length)).toEqual(['person: and check it once more', 'acknowledgement: 已交给原任务继续处理。', 'reply: done too: and check it once more'])
    const lines = cell.terminal.after(0)
    expect(lines.at(-1)).toMatchObject({ replyTo: lines.at(-3)!.id })
    expect(cell.tickets()[0]).toMatchObject({ origin: lines[0]!.id, current: lines.at(-3)!.id,
      followUp: { count: 1, question: 'which were the largest?', answer: 'done too: which were the largest?' } })
    expect(cell.tickets()).toHaveLength(1)
    // A ticket there is not takes nothing.
    await expect(tell(cell, '0'.repeat(32), 'anyone?')).rejects.toThrow(/Unknown ticket/)
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a pinned chat turn returns to chat without displacing private follow-ups or creating another ticket', async () => {
    const { pod, tenant, model } = stage(closing)
    const cell = await pod('pod-a').cell(tenant('local').id)
    await say(cell, 'first')
    await quiet(cell)
    const ticket = cell.tickets()[0]!.id
    for (const text of ['one', 'two']) {
      await tell(cell, ticket, text)
      await quiet(cell)
    }
    const turns = routed(model)
    const pin = { ticket, user: 'u1', text: 'back in chat', id: 'turn', inChat: true }
    await cell.terminal.receive(pin)
    await cell.terminal.receive(pin)
    await quiet(cell)
    expect(routed(model)).toBe(turns)
    expect(chat(cell).slice(3)).toEqual(['person: back in chat', 'reply: done too: back in chat'])
    const [, , , question, reply] = cell.terminal.before(undefined)
    expect(question).toMatchObject({ kind: 'user', ticket })
    expect(reply).toMatchObject({ ticket, replyTo: question!.id })
    expect(cell.tickets()).toMatchObject([{ id: ticket, followUp: { count: 2, question: 'two', answer: 'done too: two' } }])
    expect(JSON.parse(model.asked.at(-1)!.lines.at(-1)!.slice('user: '.length))).toMatchObject({ from: 'chat' })
  }, 60_000)

  test('the person removes a conversation of their own for good: its ticket, its lines of the chat, what memory kept of it, and its folder on the cloud\'s machine', async () => {
    const { model, pod, root, tenant } = stage(closing)
    model.remember = (asked) => (asked.system.includes('Consolidate') ? { profile: '' } : { record: 'what was done', line: 'done', person: '' })
    const cloud = join(root, 'cloud')
    mkdirSync(join(cloud, 'workspace'), { recursive: true })
    const a = pod('pod-a', ownerPolicy, { cloud: { host: 'cloud.test', port: 22, user: 'user', key: join(root, 'cloud.key'), hostKey: 'ssh-ed25519 AAAA', folder: join(cloud, 'workspace') } })
    const cell = await a.cell(tenant().id)
    await say(cell, 'count the files')
    await quiet(cell)
    await say(cell, 'list the folders')
    await quiet(cell)
    const [second, first] = cell.tickets()
    const folder = (id: string) => cell.tenant.store.tickets.get(id)!.execution!.folder
    const gone = folder(first!.id), kept = folder(second!.id)
    expect(gone).toContain(join(cloud, 'sessions'))
    expect([existsSync(gone), existsSync(kept)]).toEqual([true, true])
    await expect.poll(() => cell.memory.store.record(first!.id)).toBeTruthy()

    await cell.removeSession(first!.id)
    expect(cell.tickets().map((ticket) => ticket.id)).toEqual([second!.id])
    expect(chat(cell)).toEqual(['person: list the folders', 'acknowledgement: 已开始处理。', 'reply: done: list the folders'])
    expect([existsSync(gone), existsSync(kept)]).toEqual([false, true])
    expect(cell.memory.store.record(first!.id)).toBeUndefined()
    expect(await cell.transcript(first!.id, {})).toBeUndefined()
    // A page that shows its lines is told that each is gone, as of a line that comes after all it has; the lines are not among those read anew.
    const lines = cell.terminal.after(0)
    expect(lines.filter((entry) => entry.kind === 'gone')).toHaveLength(3)
    expect(lines.findLastIndex((entry) => entry.kind !== 'gone')).toBe(2)
    expect(cell.terminal.before(undefined).map((entry) => entry.kind)).toEqual(['user', 'agent', 'agent'])
    // What is gone cannot be removed again; the other conversation goes on as before.
    await expect(cell.removeSession(first!.id)).rejects.toThrow('没有这个会话')
    expect(await tell(cell, second!.id, 'and the largest?')).toBe('stored')
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ id: second!.id, state: 'completed' }])
    // The Router reads that the task is gone, where its conversation still holds what was said of it, and no longer has it among the tasks.
    await say(cell, 'hello')
    await quiet(cell)
    const asked = model.asked.findLast((each) => each.system.includes('You are the orchestrator'))!
    expect(asked.lines.filter((line) => line.includes('removed by the person'))).toEqual([`user: [ticket ${first!.id}] removed by the person: the task, what it said and what it made are gone.`])
    expect(asked.lines.findIndex((line) => line.includes('removed by the person'))).toBeGreaterThan(asked.lines.findIndex((line) => line.includes(`[ticket ${first!.id} | result]`)))
    expect(listed(asked)).toEqual([second!.id])
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a message written while the worker is busy waits, shown as waiting, and reaches it after its current step', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient, assignment: () => [bash('sleep 2')], input: (message) => [words(`changed course: ${message.text}`)] })
    const cell = await pod('pod-a').cell(tenant('local').id)
    await say(cell, 'run for a while')
    await expect.poll(() => cell.tickets()[0]?.working, { timeout: 20_000 }).toBe(true)
    const ticket = cell.tickets()[0]!.id
    await tell(cell, ticket, 'use the other folder')
    // Stored, it is the person's to read at once: with what waits, or in the conversation.
    expect((await talk(cell, ticket)).filter((line) => line.endsWith('use the other folder'))).toHaveLength(1)
    await quiet(cell)
    expect((await talk(cell, ticket)).slice(-2)).toEqual(['person: use the other folder', 'worker: changed course: use the other folder'])
    expect(chat(cell)).toEqual(['person: run for a while', 'acknowledgement: 已开始处理。'])
    expect(cell.tickets()).toMatchObject([{ state: 'completed', summary: 'changed course: use the other folder' }])
  }, 60_000)

  test('a worker\'s question about a message written to the ticket is asked there, and answered there', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient, assignment: () => [words('Looked into it.')],
      input: (message) => (/^the /.test(message.text) ? [words(`went with ${message.text}`)] : [{ calls: [{ name: 'ask_human', args: { question: 'Which one?' } }] }]) })
    const cell = await pod('pod-a').cell(tenant('local').id)
    await say(cell, 'look into the build')
    await quiet(cell)
    const ticket = cell.tickets()[0]!.id, before = chat(cell), turns = routed(model)
    await tell(cell, ticket, 'fix it')
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ state: 'person/answer', question: 'Which one?' }])
    await tell(cell, ticket, 'the first')
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ state: 'completed', summary: 'went with the first' }])
    expect((await talk(cell, ticket)).slice(-4)).toEqual(['person: fix it', 'worker asks: Which one?', 'person: the first', 'worker: went with the first'])
    expect([chat(cell), routed(model)]).toEqual([before, turns])
  }, 60_000)

  test('a message written to a ticket the person stopped resumes it', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient, assignment: () => [bash('sleep 60')] })
    const cell = await pod('pod-a').cell(tenant('local').id)
    await say(cell, 'run for a long time')
    await expect.poll(() => cell.tickets()[0]?.working, { timeout: 20_000 }).toBe(true)
    const ticket = cell.tickets()[0]!.id
    await cell.tenant.run(() => cell.tenant.engine.stopTicket(ticket, 'Stopped by the person'))
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ state: 'stopped', working: false }])

    // Their own word to the ticket takes the stop back.
    await tell(cell, ticket, 'go on, but quicker')
    await quiet(cell)
    expect(cell.tickets().find((item) => item.id === ticket)).toMatchObject({ state: 'completed', summary: 'done too: go on, but quicker' })
    expect((await talk(cell, ticket)).slice(-2)).toEqual(['person: go on, but quicker', 'worker: done too: go on, but quicker'])
  }, 60_000)

  test('a stop of the ticket stops what the person wrote to it too: the Router is not asked to do it instead', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient, input: (message) => (message.message_id ? [bash('sleep 60')] : []) })
    const cell = await pod('pod-a').cell(tenant('local').id)
    await say(cell, 'count the files')
    await quiet(cell)
    const ticket = cell.tickets()[0]!.id, before = chat(cell), turns = routed(model)
    await tell(cell, ticket, 'now wait a minute')
    await expect.poll(async () => (await talk(cell, ticket)).at(-1), { timeout: 20_000 }).toBe('call bash')
    await cell.tenant.run(() => cell.tenant.engine.stopTicket(ticket, 'Stopped by the person'))
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ id: ticket, state: 'stopped', working: false }])
    expect([chat(cell), routed(model)]).toEqual([before, turns])
    expect((await talk(cell, ticket)).filter((line) => line.startsWith('person'))).toEqual(['person: count the files', 'person: now wait a minute'])
  }, 60_000)
})
