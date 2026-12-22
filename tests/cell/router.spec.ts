import type { Message } from '@earendil-works/pi-ai'
import { getCurrentSystemMessage } from '@earendil-works/pi-ai/utils/transcript'
import { routerWindow } from '../../src/cell/router.ts'
import { routerCall, routerTools, type RouterHost } from '../../src/cell/tools.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { Agents, type Kind } from '../../src/cell/agents.ts'
import { LISTED, standing } from '../../src/cell/cards.ts'
import { brain, cardOf, obedient, stood } from '../fixtures/brain.ts'
import { scripted } from '../fixtures/model.ts'
import { chat, quiet, say, stage } from '../fixtures/stage.ts'

describe('what the Router\'s model is sent', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })
  const setup = () => {
    const { tenant, ...rest } = stage(closing)
    return { ...rest, tenant: () => tenant('local') }
  }
  const router = (model: ReturnType<typeof scripted>) => model.asked.filter((asked) => asked.system.includes('You are the orchestrator'))
  const route = (item: object) => ({ calls: [{ name: 'orchestrator_route', args: { decisions: [item] } }] })

  test('new Router has no answer or ignore channel, even on a stale tool replay', async () => {
    const { model, pod, tenant } = setup()
    const schema = routerTools(true).find(t => t.name === 'orchestrator_route')!.parameters
    expect(JSON.stringify(schema)).not.toMatch(/"answer"|"ignore"|"acknowledgement"|"text"/)
    const replies = ['2^16', 'Draft the conference notice']
    const seen: string[] = []
    model.reply = brain({ ...obedient,
      candidate: c => [route({ kind: c.text === replies[0] ? 'answer' : 'ignore', text: 'unsafe result', reason: 'ignored', acknowledgement: 'unsafe receipt' })],
      assignment: c => {
        seen.push(c.user_message)
        expect(JSON.stringify(c)).not.toContain('unsafe')
        return [{ text: c.user_message === replies[0] ? '65536' : 'Worker draft' }]
      },
    })
    const cell = await pod('ownership').cell(tenant().id)
    for (const text of replies) {
      await say(cell, text)
      await quiet(cell)
    }
    expect(seen).toEqual(replies)
    expect(chat(cell).filter(line => line.startsWith('reply:'))).toEqual(['reply: 65536', 'reply: Worker draft'])
    expect(chat(cell).join('\n')).not.toContain('unsafe')
    expect(cell.tickets()).toHaveLength(2)
    for (const ticket of cell.tickets()) expect(cell.memory.store.record(ticket.id)?.state).toBe('completed')
  })

  test('host enforcement leaves a bypassed answer or ignore pending for the worker', async () => {
    const { model, pod, tenant } = setup()
    const cell = await pod('host-check').cell(tenant().id), { store, engine } = cell.tenant
    const host: RouterHost = { repo: store, engine, atomic: run => store.atomic(run) }
    const attempts: unknown[] = []
    model.reply = brain({ ...obedient, candidate: c => {
      for (const kind of ['answer', 'ignore']) {
        attempts.push(routerCall(host, 'orchestrator_route', {
          decisions: [{ kind, trigger_id: c.trigger_id, text: 'injected reply', reason: 'skip' }],
        }))
      }
      return [route({ kind: 'accept', trigger_id: c.trigger_id, title: 'answer the question' })]
    } })
    await say(cell, 'What is the result?')
    await quiet(cell)
    expect(attempts).toEqual(['answer', 'ignore'].map(kind => ({
      results: [expect.objectContaining({ kind, refused: expect.stringContaining('Only a worker') })],
    })))
    expect(chat(cell).join('\n')).not.toContain('injected reply')
    expect(cell.tickets()).toHaveLength(1)
  })

  test('a mistyped message id stays refused and the Router can retry with the pending id', async () => {
    const { model, pod, tenant } = setup()
    let id = ''
    model.reply = brain({ ...obedient, candidate: c => {
      id = c.trigger_id
      return [
        route({ kind: 'accept', trigger_id: id.slice(0, -4), title: 'must not run' }),
        route({ kind: 'accept', trigger_id: id, title: 'confirmed' }),
      ]
    } })
    const cell = await pod('correct-id').cell(tenant().id)
    await say(cell, 'Please confirm.')
    await quiet(cell)
    const attempts = router(model)
    expect(attempts).toHaveLength(2)
    expect(attempts[1]!.lines.join('\n')).toContain(`The only pending trigger_id is ${id}.`)
    expect(attempts[1]!.lines.join('\n')).toContain('Unknown personal message')
    expect(cell.tickets().map(t => t.title)).toEqual(['confirmed'])
    const { store, engine } = cell.tenant
    const host: RouterHost = { repo: store, engine, atomic: run => store.atomic(run) }
    for (const pending of [[], ['a', 'b']]) {
      const response = routerCall({ ...host, pending: () => pending }, 'orchestrator_route', {
        decisions: [{ kind: 'accept', trigger_id: 'mistyped', title: 'refuse' }],
      })
      expect(response).toEqual({ results: [expect.objectContaining({ refused: 'Unknown personal message' })] })
    }
  })

  test('retrying an invalid id continues the selected waiting ticket, without forwarding notes or changing the other one', async () => {
    const { model, pod, tenant } = setup()
    const cell = await pod('waiting-pair').cell(tenant().id)
    const delivered: string[] = []
    let target = '', old = ''
    model.reply = brain({ ...obedient,
      candidate: c => {
        if (c.text.startsWith('ask')) {
          old = c.trigger_id
          return [route({ kind: 'accept', trigger_id: c.trigger_id, title: c.text })]
        }
        return [old, c.trigger_id.slice(5), c.trigger_id].map(trigger_id =>
          route({ kind: 'attach', ticket_id: target, trigger_id }))
      },
      input: c => {
        delivered.push(c.text)
        return [{ text: 'received' }]
      },
    })
    for (const name of ['ask east', 'ask west']) {
      await say(cell, name)
      await quiet(cell)
    }
    const ticket = (name: string) => cell.tickets().find(t => t.title === name)!
    target = ticket('ask east').id
    const other = ticket('ask west')
    await say(cell, 'continue east')
    await quiet(cell)
    const attempts = router(model)
    expect(attempts).toHaveLength(5)
    expect(attempts[3]!.lines.at(-1)).toContain('Message is no longer pending')
    expect(attempts[3]!.lines.at(-1)).not.toContain('only pending trigger_id')
    expect(attempts[4]!.lines.at(-1)).toContain('only pending trigger_id')
    expect(delivered).toEqual(['continue east'])
    expect(cell.tickets()).toHaveLength(2)
    expect(ticket('ask east')).toMatchObject({ id: target, state: 'completed' })
    expect(ticket('ask west')).toMatchObject({ id: other.id, state: 'person/answer', question: other.question })
  })

  test.each([1, 2])('recovers after %i undecided turns without waiting for the 120 second timer', async count => {
    const { model, pod, tenant } = setup()
    const cell = await pod('silent').cell(tenant().id)
    const seen: string[] = []
    model.reply = brain({ ...obedient, candidate: c => {
      seen.push(c.trigger_id)
      return seen.length <= count ? [{ text: 'unrouted draft' }]
        : [route({ kind: 'accept', trigger_id: c.trigger_id, title: 'answer' })]
    } })
    await say(cell, 'please check')
    await quiet(cell)
    expect(seen).toHaveLength(count + 1)
    expect(new Set(seen).size).toBe(1)
    expect(cell.tickets()).toHaveLength(1)
    expect(chat(cell)).toEqual(['person: please check', 'acknowledgement: 已开始处理。', 'reply: done: please check'])
    expect(cell.tenant.engine.retryUndecided(seen[0]!)).toBe(false)
  })

  test('a normal accept cannot deliver through the receipt and keeps its explicit note', async () => {
    const { model, pod, tenant } = setup()
    model.reply = brain({ ...obedient, candidate: c => [route({ kind: 'accept', title: 'task', trigger_id: c.trigger_id,
      memory_note: 'Remember my preferred language is Chinese', acknowledgement: 'invented result' })] })
    model.remember = q => q.system.includes('into their global profile') ? { profile: 'Chinese' } : { record: 'task', line: 'task', person: '' }
    const cell = await pod('notes').cell(tenant().id)
    await say(cell, 'Remember my preferred language is Chinese')
    await quiet(cell)
    expect(chat(cell).join('\n')).not.toContain('invented result')
    expect(cell.memory.store.profile()?.text).toBe('Chinese')
    expect(cell.tickets()).toHaveLength(1)
  })

  test('projecting a thousand messages preserves tools, the current profile, pending decisions and matching tool calls', () => {
    const note = (content: string): Message => ({ role: 'user', content, timestamp: 1 })
    const card = (trigger_id: string) => note(JSON.stringify({ kind: 'candidate', trigger_id, text: 'next' }))
    const old: Message[] = [
      { role: 'system', content: 'router', timestamp: 1, toolsAdded: [{ name: 'orchestrator_route', description: 'route', parameters: {} as never }] },
      ...Array.from({ length: 1000 }, (_, i) => note(`archive-${i}`)),
      { role: 'system', content: '', sections: { profile: 'revised' }, timestamp: 2 },
    ]
    const current = card('current'), keep = card('pending')
    const tail: Message[] = [keep, ...Array.from({ length: 12 }, () => note('notice')), current]
    const all = [...old, ...tail]
    const short = routerWindow(all, ['current'])
    expect(short.filter(r => r.role === 'user')).toHaveLength(6)
    expect(short.at(-1)).toBe(current)
    expect(getCurrentSystemMessage(short)).toEqual(getCurrentSystemMessage(all))
    expect(routerWindow(all, ['pending', 'current']).slice(1)).toEqual(tail)
    expect(routerWindow([...old, note('x'.repeat(14_000)), current], ['current'])).toEqual([short[0], current])
    const pair = [card('reading'), { role: 'assistant', content: [{ type: 'toolCall', id: 'p' }] }, note('notice'),
      { role: 'toolResult', toolCallId: 'p' }, ...Array.from({ length: 4 }, () => note('notice')), current] as Message[]
    expect(routerWindow([...old, ...pair], ['current']).slice(1)).toEqual(pair)
    expect(all).toHaveLength(1016)
  })

  test('the Router pages older chat, respecting removed rows and gaps from project chat', async () => {
    const { pod, tenant } = setup()
    const cell = await pod('history').cell(tenant().id), { store, engine } = cell.tenant
    const host: RouterHost = { repo: store, engine, history: cell.terminal, atomic: run => store.atomic(run) }
    const read = (resource: string, offset = 0) => routerCall(host, 'orchestrator_read', { resource, offset, limit: 3 })
    const line = store.db.prepare('INSERT INTO timeline (id, at, value) VALUES (?, ?, ?)')
    for (let n = 1; n <= 12; n++) {
      const id = `item${n}`
      line.run(id, new Date().toISOString(), JSON.stringify({ id, kind: 'user', text: `abc${n}`, ...(n === 6 ? { project: 'private' } : {}) }))
    }
    expect(cell.terminal.remove('item8')).toBe(true)
    expect(read('chat')).toMatchObject({ messages: Array.from([3, 4, 5, 7, 9, 10, 11, 12], seq => ({ seq })), next_offset: 3 })
    expect(read('chat', 3)).toMatchObject({ messages: [{ seq: 1 }, { seq: 2 }], next_offset: null })
    expect(read('chat/1')).toMatchObject({ text: 'abc', next_offset: 3 })
    expect(read('chat/1', 3)).toMatchObject({ text: '1', next_offset: null })
    for (const seq of [6, 8, 13, 99]) expect(() => read(`chat/${seq}`)).toThrow('No such chat message')
  })

  test('how the work stands goes with each call and is not kept: the conversation holds the messages, the decisions, and a line of what each task told the person', async () => {
    const { model, pod, tenant } = setup()
    const a = pod('pod-a'), cell = await a.cell(tenant().id)
    await say(cell, 'ask which one')
    await quiet(cell)
    const [ticket] = cell.tenant.store.tickets.list()
    expect(chat(cell)).toEqual(['person: ask which one', 'acknowledgement: 已开始处理。', 'reply: Which one?'])
    await say(cell, 'hello')
    await quiet(cell)

    // One call of the Router's model for each message of the person: none for what the task told them.
    const calls = router(model)
    expect(calls).toHaveLength(2)
    const lines = calls[1]!.lines
    // The first message is there as it was said, without the tasks and machines of then; the last comes with those of now.
    expect(lines[0]).not.toContain('<machines>')
    expect(cardOf(lines[0]!)).toEqual({ kind: 'candidate', trigger_id: expect.any(String), at: expect.any(String), text: 'ask which one' })
    expect(lines.filter((line) => line.includes('<tasks>'))).toEqual([lines.at(-1)])
    expect(stood(calls[1]!)).toEqual({ machines: ['local'], tasks: [{ id: ticket!.id, state: 'person/answer' }] })
    expect(lines.at(-1)).toContain(`\n- ${ticket!.id} | person/answer | ${ticket!.updatedAt.slice(0, 10)} | ask which one\n`)
    // What the task asked the person is a line between their two messages.
    expect(lines.slice(-2, -1)).toEqual([`user: [ticket ${ticket!.id} | question] told the person: Which one?`])
    // Its instructions hold the profile, and nothing of the tasks.
    expect(calls[1]!.system).toContain('<profile>')
    expect(calls[1]!.system).not.toMatch(/<tasks>|<memory>/)
    expect(a.reported).toEqual([])
  })

  test('legacy direct replies · a route that names no message while one alone is to decide is carried out for that one, in the one call', async () => {
    const { model, pod, tenant } = setup()
    model.reply = brain({ ...obedient, candidate: (card) => (/^hello/.test(card.text) ? [route({ kind: 'answer', text: 'Hello!' })]
      // One decision where a list is asked for.
      : [{ calls: [{ name: 'orchestrator_route', args: { kind: 'answer', text: 'You are welcome.' } }] }]) })
    const cell = await pod('pod-a', undefined, { routerDirect: true }).cell(tenant().id)
    await say(cell, 'hello there')
    await quiet(cell)
    await say(cell, 'thanks')
    await quiet(cell)
    expect(chat(cell)).toEqual(['person: hello there', 'reply: Hello!', 'person: thanks', 'reply: You are welcome.'])
    expect(router(model)).toHaveLength(2)
  })

  test('the tasks told are those that have not ended and those worked on lately, the latest first, up to a number', async () => {
    const { model, pod, tenant } = setup()
    model.reply = brain({ ...obedient, assignment: (ticket) => (/open/.test(ticket.user_message) ? [{ calls: [{ name: 'ask_human', args: { question: 'Which one?' } }] }] : obedient.assignment(ticket)) })
    const cell = await pod('pod-a').cell(tenant().id)
    for (const text of ['first thing', 'second  thing', 'keep this open']) {
      await say(cell, text)
      await quiet(cell)
    }
    const tickets = cell.tenant.store.tickets.list(), [open] = tickets.filter((ticket) => !ticket.ended), day = 86_400_000
    const ids = (text: string) => [...text.matchAll(/^- ([0-9a-f]{32}) \| (\S+) \| \d{4}-\d\d-\d\d \| (.*)$/gm)].map((match) => match.slice(1))
    expect(ids(standing(tickets, ['cloud', 'local']))).toEqual([[open!.id, 'person/answer', 'keep this open'], [expect.any(String), 'completed', 'second thing'], [expect.any(String), 'completed', 'first thing']])
    expect(standing(tickets, ['cloud', 'local'])).toMatch(/^<machines>\ncloud, local\n<\/machines>\n<tasks>\n/)
    // Once an ended task was not worked on for the days it stays, it is no longer told, and found by searching; one that has not ended is told however old.
    const later = standing(tickets, [], Date.now() + (LISTED.days + 1) * day)
    expect(ids(later)).toEqual([[open!.id, 'person/answer', 'keep this open']])
    expect(later).toBe(`<machines>\n(none)\n</machines>\n<tasks>\n- ${open!.id} | person/answer | ${open!.updatedAt.slice(0, 10)} | keep this open\n(2 older tasks are not listed: find one with memory_search)\n</tasks>`)
    // Of more than the number, the ended ones last worked on fill the room the open ones leave.
    const done = tickets.find((ticket) => ticket.ended)!
    const many = [open!, ...Array.from({ length: LISTED.lines + 20 }, (_, at) => ({ ...done, id: at.toString(16).padStart(32, '0'), updatedAt: new Date(Date.parse(open!.updatedAt) - (at + 1) * 1000).toISOString() }))]
    const active = Array.from({ length: 20 }, (_, at) => ({ ...open!, id: at.toString(16).padStart(32, '0') }))
    expect(ids(standing([...active, done], []))).toHaveLength(20)
    const told = ids(standing(many, []))
    expect(told).toHaveLength(LISTED.lines)
    expect(told.map(([id]) => id)).toEqual([open!.id, ...many.slice(1, LISTED.lines).map((ticket) => ticket.id)])
    expect(standing(many, [])).toContain('(21 older tasks are not listed: find one with memory_search)')
    expect(standing([], [])).toContain('<tasks>\n(no tasks yet)\n</tasks>')
  })

  test('a conversation that is kept short is cut once it grows past its bound, with the summary it was given: the model is not asked for one', async () => {
    const model = scripted(), root = mkdtempSync(join(tmpdir(), 'agents-'))
    closing.push(() => rmSync(root, { recursive: true, force: true }))
    model.reply = () => ({ text: 'Noted.' })
    const agents = new Agents({ state: () => join(root, 'state.sqlite'), models: model.models, minds: { of: () => model.minds.router, subagent: model.minds.subagent }, machines: undefined as never,
      kind: () => ({ instructions: 'You keep notes.', tools: [], call: async () => undefined, current: () => '<now>\nas it stands\n</now>',
        bound: { tokens: 1500, keep: 400, summary: 'What came before is not shown.' } }) })
    closing.push(() => agents.close())
    const settle = async () => { await expect.poll(() => agents.working('notes'), { timeout: 10_000, interval: 20 }).toBe(false) }
    for (let at = 0; at < 12; at++) {
      await agents.send('notes', `message-${at}`, `Message ${at}: ${'word '.repeat(120)}`, 'followUp')
      await settle()
    }
    // Every call answered a message: none wrote a summary.
    expect(model.asked).toHaveLength(12)
    const last = model.asked.at(-1)!.lines
    expect(last[0]).toBe('user: The conversation history before this point was compacted into the following summary:\n\n<summary>\nWhat came before is not shown.\n</summary>')
    expect(last.length).toBeLessThan(12)
    expect(last.at(-1)).toMatch(/^user: Message 11: .*\n<now>\nas it stands\n<\/now>$/s)
    // A line written into the conversation asks the model nothing, and is read with what comes next.
    await agents.note('notes', 'a-line', '[a line]')
    await agents.note('notes', 'a-line', '[a line]')
    expect(agents.working('notes')).toBe(false)
    expect(model.asked).toHaveLength(12)
    await agents.send('notes', 'message-12', 'Message 12', 'followUp')
    await settle()
    expect(model.asked.at(-1)!.lines.slice(-2)).toEqual(['user: [a line]', 'user: Message 12\n<now>\nas it stands\n</now>'])
  })

  test('a conversation from before is told what its kind is told now: also one that had instructions, of a kind that has none any more', async () => {
    const model = scripted(), root = mkdtempSync(join(tmpdir(), 'agents-'))
    closing.push(() => rmSync(root, { recursive: true, force: true }))
    model.reply = () => ({ text: 'Noted.' })
    const open = (kind: Pick<Kind, 'instructions' | 'sections'>) => new Agents({ state: () => join(root, 'state.sqlite'), models: model.models, minds: { of: () => model.minds.router, subagent: model.minds.subagent },
      machines: undefined as never, kind: () => ({ tools: [], call: async () => undefined, ...kind }) })
    const asked = async (agents: Agents, message: string) => {
      await agents.send('notes', message, message, 'followUp')
      await expect.poll(() => agents.working('notes'), { timeout: 10_000, interval: 20 }).toBe(false)
      return model.asked.at(-1)!
    }
    const before = open({ instructions: 'You keep notes.', sections: [{ key: 'person', render: () => 'They write short notes.' }] })
    expect((await asked(before, 'one')).system).toBe('<person>\nThey write short notes.\n</person>\n<instructions>\nYou keep notes.\n</instructions>')
    await before.close()
    const after = open({ sections: [{ key: 'notes', render: () => 'You keep notes.' }, 'skills', { key: 'person', render: () => 'They write short notes.' }] })
    closing.push(() => after.close())
    const now = await asked(after, 'two')
    // What it was told before stays where it was, what is new comes after it, and no instructions any more; an agent that works nowhere has no skills to be told of.
    expect(now.system).toBe('<person>\nThey write short notes.\n</person>\n<notes>\nYou keep notes.\n</notes>')
    expect(now.lines).toEqual(['user: one', 'assistant: Noted.', 'user: two'])
  })
})
