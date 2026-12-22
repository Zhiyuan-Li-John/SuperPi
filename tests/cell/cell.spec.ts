import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import type { Notice } from '../../src/cell/cell.ts'
import { toolbox } from '../../src/tools/index.ts'
import { ownerPolicy } from '../../src/cell/policy.ts'
import { ROUTER } from '../../src/cell/router.ts'
import { brain, cardOf, obedient, stood, words } from '../fixtures/brain.ts'
import { bash, chat, quiet, say, stage, tell } from '../fixtures/stage.ts'

describe('a tenant at work on a pod', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })
  test('optional capabilities come from the tools registered by the deployment', async () => {
    const { model, pod, tenant } = stage(closing)
    const cell = await pod('tools', ownerPolicy, { toolbox: await toolbox({ key: 'fixture' }) }).cell(tenant('local').id)
    await say(cell, 'go')
    await quiet(cell)
    const worker = model.asked.find((asked) => asked.system.includes('You are a SuperPi Worker'))!
    expect(worker.tools).toEqual(expect.arrayContaining(['web_search', 'web_fetch', 'ocr']))
    expect(worker.system).not.toMatch(/web_search|web_fetch|`ocr`|120s/)
  })

  const setup = () => {
    const { tenant, ...rest } = stage(closing)
    /** A tenant with a machine: the directory its workers work in. */
    return { ...rest, tenant: (withMachine = true) => tenant(...(withMachine ? ['local'] : [])) }
  }

  test('legacy direct replies · a message that needs no work is answered by the Router, which has no tools for files or commands', async () => {
    const { model, pod, tenant } = setup()
    const a = pod('pod-a', undefined, { routerDirect: true }), { id } = tenant()
    const notices: Notice[] = []
    a.subscribe(id, (notice) => notices.push(notice))
    const cell = await a.cell(id)

    expect(await say(cell, 'hello there')).toBe('stored')
    await quiet(cell)
    expect(chat(cell)).toEqual(['person: hello there', 'reply: Hello! You said: hello there'])
    expect(cell.tickets()).toEqual([])
    expect(model.asked[0]!.tools.sort()).toEqual(['memory_search', 'orchestrator_read', 'orchestrator_route', 'orchestrator_ticket_note'])
    // The route that answered ended the Router's turn: its model was called once.
    expect(model.asked).toHaveLength(1)
    expect(model.asked[0]!.system).toContain('You are the orchestrator')
    // The card is the message alone; with it the Router is told the machines work can be done on, and the tasks there are.
    expect(cardOf(model.asked[0]!.lines[0]!)).toEqual({ kind: 'candidate', trigger_id: expect.any(String), at: expect.any(String), text: 'hello there' })
    expect(model.asked[0]!.lines[0]).toMatch(/\n<machines>\nlocal\n<\/machines>\n<tasks>\n\(no tasks yet\)\n<\/tasks>$/)
    expect(notices).toContainEqual({ type: 'activity', session: ROUTER, working: true, tool: 'orchestrator_route' })
    expect(notices).toContainEqual({ type: 'activity', session: ROUTER, working: false })
    expect(a.reported).toEqual([])
  })

  test('legacy direct replies · a route that is refused says what it lacks and leaves nothing behind, and the Router routes again', async () => {
    const { model, pod, tenant } = setup()
    const route = (item: object) => ({ calls: [{ name: 'orchestrator_route', args: { decisions: [item] } }] })
    model.reply = brain({ ...obedient, candidate: (card) => [
      route({ kind: 'answer', trigger_id: card.trigger_id }),
      // A message handed to a worker is the Router's to acknowledge: without the sentence no ticket starts.
      route({ kind: 'accept', trigger_id: card.trigger_id, title: 'Greet', name: 'greet' }),
      route({ kind: 'retry', trigger_id: card.trigger_id, ticket_id: 'none', acknowledgement: 'Trying again.' }),
      route({ kind: 'answer', trigger_id: card.trigger_id, text: 'Hello!' })] })
    const cell = await pod('pod-a', undefined, { routerDirect: true }).cell(tenant().id)

    await say(cell, 'hello there')
    await quiet(cell)
    expect(chat(cell)).toEqual(['person: hello there', 'reply: Hello!'])
    expect(model.asked[1]!.lines.at(-1)).toContain('text must be a non-empty string')
    expect(model.asked[2]!.lines.at(-1)).toContain('acknowledgement must be a non-empty string')
    expect(model.asked[3]!.lines.at(-1)).toContain('refused')
    expect(cell.tickets()).toEqual([])
    // Only the route that was carried out ended the turn.
    expect(model.asked).toHaveLength(4)
  })

  test('legacy direct replies · a route that leaves a message of the same turn undecided does not end the turn: the Router goes on to it', async () => {
    const { model, pod, tenant } = setup()
    // A Router that looks at the tickets first, and then routes one message with each call.
    model.reply = (asked) => {
      const ids = asked.lines.filter((line) => line.startsWith('user: ')).map((line) => cardOf(line).trigger_id as string)
      const routed = asked.lines.filter((line) => line === 'assistant: <orchestrator_route>').length
      if (!asked.lines.some((line) => line.startsWith('assistant: '))) return { calls: [{ name: 'orchestrator_read', args: { resource: 'tickets' } }] }
      return routed < ids.length ? { calls: [{ name: 'orchestrator_route', args: { decisions: [{ kind: 'answer', trigger_id: ids[routed], text: `Answer ${routed + 1}` }] } }] } : { text: '' }
    }
    const cell = await pod('pod-a', undefined, { routerDirect: true }).cell(tenant().id)
    await Promise.all([say(cell, 'hello'), say(cell, 'hello again')])
    await quiet(cell)
    expect(chat(cell).filter((line) => line.startsWith('reply: ')).sort()).toEqual(['reply: Answer 1', 'reply: Answer 2'])
    // One call to read and one for each message: none that found nothing left to do.
    expect(model.asked).toHaveLength(3)
  })

  test('a request is acknowledged, done by a worker whose tools work on the person\'s machine, and its result sent to the person as the worker wrote it', async () => {
    const { model, pod, tenant, root } = setup()
    model.reply = brain({ ...obedient, assignment: (ticket) => [bash('echo made-here > made.txt; pwd'), ...obedient.assignment(ticket)] })
    const a = pod('pod-a'), { id, work } = tenant()
    const cell = await a.cell(id)

    await say(cell, 'count the files')
    await quiet(cell)
    expect(chat(cell)).toEqual(['person: count the files', 'acknowledgement: 已开始处理。', 'reply: done: count the files'])
    expect(cell.tickets()).toMatchObject([{ title: 'count the files', state: 'completed', summary: 'done: count the files', working: false }])
    const [ticket] = cell.tenant.store.tickets.list()
    const worker = model.asked.find((asked) => asked.system.includes('You are a SuperPi Worker'))!
    // It works with the tools of its machine, a subagent for a task, memory, a file and a question for the person: it has none to report with, and none of a project's session.
    expect(worker.system).not.toMatch(/web_search|web_fetch|`ocr`|120s/)
    expect(worker.tools.sort()).toEqual(['ask_human', 'bash', 'deliver', 'edit', 'machines', 'memory_search', 'read', 'read_ticket', 'skills_read', 'subagent', 'write'])
    expect(JSON.parse(worker.lines[0]!.slice('user: '.length))).toEqual({ kind: 'ticket', ticket_id: ticket!.id, title: 'count the files', machine: 'local', cwd: work,
      message_id: ticket!.origin.triggerId, user_message: 'count the files' })
    // The Router's model was called once, to accept, and never heard of the result; the worker's twice, for its command and for the words it ended on.
    expect(model.asked.map((asked) => (asked.system.includes('You are the orchestrator') ? 'router' : 'worker'))).toEqual(['router', 'worker', 'worker'])
    // The command ran in the machine's directory, and the model read what it printed, and after it how its run stands.
    expect(readFileSync(join(work, 'made.txt'), 'utf8')).toBe('made-here\n')
    const result = model.asked.at(-1)!.lines.find((line) => line.startsWith('tool: '))!
    expect(result).toContain(work)
    expect(result).toMatch(/\n\n\[meter: turn 1\/200 \| ctx \S+ \| elapsed \d+s \| cost \$\d+\.\d{4}\]$/)
    // Everything of the tenant is in its own directory, which only its user reads.
    for (const file of ['engine.sqlite', 'router/state.sqlite', `tickets/${ticket!.id}/state.sqlite`]) expect(existsSync(join(root, id, file))).toBe(true)
    expect(statSync(join(root, id)).mode & 0o777).toBe(0o700)
    expect(cell.agents.sessions).toEqual([])
    expect(a.reported).toEqual([])
  })

  test('a conversation the person begins themselves starts its ticket at once, which no Router decides; its result is told in the chat after their message', async () => {
    const { model, pod, tenant } = setup()
    const cell = await pod('pod-a').cell(tenant().id)

    const ticket = await cell.terminal.begin({ id: 'm1', text: '  count the files\nof this folder', user: 'u1' })
    // The message is read in the ticket's conversation, and is no line of the chat yet.
    expect(chat(cell)).toEqual([])
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ id: ticket, title: 'count the files', state: 'completed', summary: 'done:   count the files\nof this folder' }])
    const worker = model.asked.find((asked) => asked.system.includes('You are a SuperPi Worker'))!
    expect(JSON.parse(worker.lines[0]!.slice('user: '.length))).toMatchObject({ kind: 'ticket', ticket_id: ticket, title: 'count the files', user_message: '  count the files\nof this folder' })
    // The Router was given nothing: neither the message to decide nor the worker's result.
    expect(model.asked.some((asked) => asked.system.includes('You are the orchestrator'))).toBe(false)
    const cards = model.asked.filter((asked) => asked.system.includes('You are the orchestrator')).flatMap((asked) => asked.lines)
      .flatMap((line) => { try { return [JSON.parse(line.slice('user: '.length)).kind as string] } catch { return [] } })
    expect(cards).not.toContain('candidate')
    expect(chat(cell)).toEqual(['person:   count the files\nof this folder', 'reply: done:   count the files\nof this folder'])
    // Sent again, it is the ticket it started.
    expect(await cell.terminal.begin({ id: 'm1', text: 'count the files', user: 'u1' })).toBe(ticket)
    expect(cell.tenant.store.tickets.list()).toHaveLength(1)
    // What the person writes there next goes to its worker.
    await tell(cell, ticket, 'and the folders')
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ id: ticket, summary: 'done too: and the folders' }])
  })

  test('without a machine the Router is told so, and work that is started all the same fails, which the person is told with what to do', async () => {
    const { model, pod, tenant } = setup()
    const cell = await pod('pod-a').cell(tenant(false).id)
    await say(cell, 'count the files')
    await quiet(cell)
    expect(stood(model.asked[0]!).machines).toEqual([])
    expect(cell.tickets()).toMatchObject([{ state: 'person/failed', summary: expect.stringContaining('还没有可以执行任务的设备') }])
    expect(chat(cell)).toEqual(['person: count the files', 'acknowledgement: 已开始处理。', expect.stringMatching(/^reply: 还没有可以执行任务的设备。.*「设备」/)])
    expect(model.asked.some((asked) => asked.system.includes('You are a SuperPi Worker'))).toBe(false)
  })

  test('work that broke is told to the person, and is tried again when they ask', async () => {
    const { model, pod, tenant } = setup()
    model.reply = brain({ ...obedient,
      candidate: (card, asked) => (/^try again/.test(card.text)
        ? [{ calls: [{ name: 'orchestrator_route', args: { decisions: [{ kind: 'retry', trigger_id: card.trigger_id, ticket_id: stood(asked).tasks[0]!.id, acknowledgement: 'Trying it again.' }] } }] }]
        : obedient.candidate(card, asked)),
      assignment: () => [{ error: 'the provider is down' }],
      // The worker is told that the ticket is tried again, in its own conversation.
      input: (message) => (/retry this Ticket/.test(message.note) ? [words('done after all')] : []) })
    const a = pod('pod-a'), { id } = tenant()
    const first = await a.cell(id)
    await say(first, 'count the files')
    await quiet(first)
    expect(chat(first)).toEqual(['person: count the files', 'acknowledgement: 已开始处理。', expect.stringMatching(/^reply: 任务在执行中出错停下了.*the provider is down/)])
    expect(first.tickets()).toMatchObject([{ state: 'person/failed' }])
    // The Router heard nothing of it.
    expect(model.asked.filter((asked) => asked.system.includes('You are the orchestrator'))).toHaveLength(1)

    // The pod that has the tenant next finds nothing of it under way: the person was told, and is not told again.
    await a.close()
    const cell = await pod('pod-b').cell(id)
    await quiet(cell)
    expect(chat(cell)).toHaveLength(3)
    expect(cell.agents.sessions).toEqual([])

    // One route starts the work again and tells the person so; what the new try finds follows from its worker.
    await say(cell, 'try again')
    await quiet(cell)
    expect(chat(cell).slice(3)).toEqual(['person: try again', 'reply: 已重新开始。', 'reply: done after all'])
    expect(cell.tickets()).toMatchObject([{ state: 'completed' }])
    expect(model.asked.filter((asked) => asked.system.includes('You are the orchestrator'))).toHaveLength(2)
  }, 60_000)

  test('what a worker ends its run on is its result, as it wrote it; one that ends without a word ends its ticket all the same, which the person is told', async () => {
    const { model, pod, tenant } = setup()
    model.reply = brain({ ...obedient, assignment: (ticket) => (/four/.test(ticket.user_message) ? [bash('echo 4'), words('It is **4**.\n\nChecked with the shell.')] : [words('')]) })
    const cell = await pod('pod-a').cell(tenant().id)
    await say(cell, 'add two and two, as four')
    await quiet(cell)
    expect(chat(cell)).toEqual(['person: add two and two, as four', 'acknowledgement: 已开始处理。', 'reply: It is **4**.\n\nChecked with the shell.'])
    expect(cell.tickets()).toMatchObject([{ state: 'completed', summary: 'It is **4**.\n\nChecked with the shell.' }])

    await say(cell, 'add three and three')
    await quiet(cell)
    expect(chat(cell).slice(3)).toEqual(['person: add three and three', 'acknowledgement: 已开始处理。', expect.stringMatching(/^reply: 任务已经结束，但没有留下文字结果/)])
    expect(cell.tickets()).toMatchObject([{ state: 'completed' }, { state: 'completed' }])
    // Nobody asked the worker anything more: its model was called once.
    const [wordless] = cell.tickets()
    expect(model.asked.filter((each) => each.lines[0]!.includes(wordless!.id))).toHaveLength(1)
    // The Router heard of neither.
    expect(model.asked.filter((each) => each.system.includes('You are the orchestrator'))).toHaveLength(2)
  })

  test('what the person writes while a worker is at work reaches it after its current step, and its result answers both', async () => {
    const { model, pod, tenant } = setup()
    model.reply = brain({ ...obedient, assignment: () => [bash('sleep 2')], input: (message) => [words(`All counted. As to "${message.text}": done as well.`)] })
    const cell = await pod('pod-a').cell(tenant().id)
    await say(cell, 'count the files')
    await expect.poll(() => cell.tickets()[0]?.working, { timeout: 20_000 }).toBe(true)
    await say(cell, 'also the folders')
    await quiet(cell)
    expect(chat(cell)).toEqual(['person: count the files', 'acknowledgement: 已开始处理。', 'person: also the folders', 'acknowledgement: 已交给原任务继续处理。', 'reply: All counted. As to "also the folders": done as well.'])
    expect(cell.tickets()).toMatchObject([{ state: 'completed', summary: 'All counted. As to "also the folders": done as well.' }])
    // The message came as a follow-up of the chat, in the worker's own conversation, after what its command printed.
    const lines = model.asked.at(-1)!.lines
    expect(lines.map((line) => line.split(': ')[0])).toEqual(['user', 'assistant', 'tool', 'user'])
    expect(JSON.parse(lines.at(-1)!.slice('user: '.length))).toEqual({ kind: 'follow_up', from: 'chat', message_id: expect.any(String), text: 'also the folders' })
    // The Router routed the two messages and heard nothing else.
    expect(model.asked.filter((asked) => asked.system.includes('You are the orchestrator'))).toHaveLength(2)
  })

  test('a worker\'s question reaches the person, and the ticket waits for the answer, which the worker goes on with', async () => {
    const { model, pod, tenant } = setup()
    const cell = await pod('pod-a').cell(tenant().id)
    await say(cell, 'ask me which one')
    await quiet(cell)
    expect(chat(cell)).toEqual(['person: ask me which one', 'acknowledgement: 已开始处理。', 'reply: Which one?'])
    expect(cell.tickets()).toMatchObject([{ state: 'person/answer', question: 'Which one?' }])
    // The question ended the worker's run: its model was called once, and read no result of the call.
    expect(model.asked.filter((asked) => asked.system.includes('You are a SuperPi Worker'))).toHaveLength(1)

    await say(cell, 'also the second one')
    await quiet(cell)
    expect(chat(cell).slice(3)).toEqual(['person: also the second one', 'acknowledgement: 已交给原任务继续处理。', 'reply: done too: also the second one'])
    expect(cell.tickets()).toMatchObject([{ state: 'completed', summary: 'done too: also the second one' }])
    expect(model.asked.at(-1)!.lines.slice(1, 3)).toEqual(['assistant: <ask_human>', expect.stringMatching(/^tool: Question sent to user\./)])
  })

  test('a later message that points at work that ended goes to that ticket\'s worker, which goes on with what it knows', async () => {
    const { model, pod, tenant } = setup()
    const cell = await pod('pod-a').cell(tenant().id)
    await say(cell, 'look into the build')
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ state: 'completed', summary: 'done: look into the build' }])

    await say(cell, 'also fix it')
    await quiet(cell)
    expect(chat(cell)).toEqual(['person: look into the build', 'acknowledgement: 已开始处理。', 'reply: done: look into the build',
      'person: also fix it', 'acknowledgement: 已交给原任务继续处理。', 'reply: done too: also fix it'])
    expect(cell.tickets()).toMatchObject([{ state: 'completed', summary: 'done too: also fix it' }])
    // The same conversation: the model saw its first turn again, and the message that resumed the ticket as a follow-up like any other.
    const last = model.asked.findLast((asked) => asked.system.includes('You are a SuperPi Worker'))!
    expect(last.lines.slice(0, 2)).toEqual([expect.stringContaining('look into the build'), 'assistant: done: look into the build'])
    expect(last.lines.slice(2).map((line) => JSON.parse(line.slice('user: '.length)))).toEqual([{ kind: 'follow_up', from: 'chat', message_id: expect.any(String), text: 'also fix it' }])

    await say(cell, 'and check it once more')
    await quiet(cell)
    expect(chat(cell).slice(-3)).toEqual(['person: and check it once more', 'acknowledgement: 已交给原任务继续处理。', 'reply: done too: and check it once more'])
    expect(cell.tickets()).toHaveLength(1)
  })

  test('several requests are worked on at the same time, each by a worker of its own', async () => {
    const { model, pod, tenant } = setup()
    model.reply = brain({ ...obedient, assignment: (ticket) => [bash('sleep 1'), ...obedient.assignment(ticket)] })
    const cell = await pod('pod-a').cell(tenant().id)
    for (const text of ['first thing', 'second thing', 'third thing']) await say(cell, text)
    await expect.poll(() => cell.agents.sessions.filter((session) => session !== ROUTER).length, { timeout: 20_000, interval: 20 }).toBe(3)
    await quiet(cell)
    expect(cell.tickets().map((ticket) => [ticket.title, ticket.state]).sort()).toEqual([['first thing', 'completed'], ['second thing', 'completed'], ['third thing', 'completed']])
  })

  test('a person stops a ticket at work: its worker stops, and they are told', async () => {
    const { model, pod, tenant } = setup()
    model.reply = brain({ ...obedient, assignment: () => [bash('sleep 60')] })
    const a = pod('pod-a')
    const cell = await a.cell(tenant().id)
    await say(cell, 'run for a long time')
    await expect.poll(() => cell.tickets()[0]?.working, { timeout: 20_000 }).toBe(true)

    await say(cell, 'stop that')
    await quiet(cell)
    expect(chat(cell)).toEqual(['person: run for a long time', 'acknowledgement: 已开始处理。', 'person: stop that', 'reply: 已停止。'])
    expect(cell.tickets()).toMatchObject([{ state: 'stopped', working: false }])
    expect(cell.agents.sessions).toEqual([])
    expect(a.reported).toEqual([])
  })

  test('a message the Router leaves undecided is asked again, and then the chat says that it was not handled', async () => {
    const { model, pod, tenant } = setup()
    model.reply = brain({ ...obedient, candidate: () => [] })
    const cell = await pod('pod-a', () => ({ ...ownerPolicy(), evalTimeoutMs: 100 })).cell(tenant().id)
    await say(cell, 'hello there')
    const [thread] = cell.tenant.store.threads.list()
    await expect.poll(() => chat(cell), { timeout: 25_000, interval: 100 }).toEqual(['person: hello there', `unhandled: ${thread!.ref.id}`])
    expect(cell.tenant.store.decisions.byThread(thread!.key)).toMatchObject([{ kind: 'unavailable' }])
  }, 30_000)

  test('a pod that takes a tenant over goes on from what is stored: the chat, the tickets, and a worker cut off in the middle of its work', async () => {
    const { model, pod, tenant } = setup()
    model.reply = brain({ ...obedient, assignment: (ticket) => [bash('sleep 30'), ...obedient.assignment(ticket)] })
    const a = pod('pod-a'), { id } = tenant()
    const first = await a.cell(id)
    await say(first, 'run for a long time')
    await expect.poll(() => model.asked.some((asked) => asked.system.includes('You are a SuperPi Worker')), { timeout: 20_000 }).toBe(true)
    await expect.poll(() => first.tickets()[0]?.working, { timeout: 20_000 }).toBe(true)
    await a.close()

    // Another pod over the same data directory. The command that was running is told to the model as cut off, and
    // the worker goes on from there: here, with its report.
    const next = await pod('pod-b').cell(id)
    expect(chat(next)).toEqual(['person: run for a long time', 'acknowledgement: 已开始处理。'])
    await quiet(next)
    expect(chat(next).at(-1)).toBe('reply: done: run for a long time')
    expect(next.tickets()).toMatchObject([{ state: 'completed' }])
    const last = model.asked.findLast((asked) => asked.system.includes('You are a SuperPi Worker'))!
    expect(last.lines.some((line) => line.startsWith('tool: ') && /interrupt/i.test(line))).toBe(true)
  }, 60_000)
})
