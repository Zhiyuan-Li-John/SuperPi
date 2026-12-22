import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import type { Notice } from '../../src/cell/cell.ts'
import { ownerPolicy } from '../../src/cell/policy.ts'
import { Devices } from '../../src/devices/store.ts'
import { type Asked, brain, type Card, cardOf, obedient, type Step, stood, words } from '../fixtures/brain.ts'
import { bash, chat, quiet, say, stage } from '../fixtures/stage.ts'

// A personal worker calls a subagent for one task and goes on with its answer.
describe('a ticket\'s worker and the subagents it hands tasks to, on the machine it works on', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })

  const subagent = (...calls: { task: string; cwd?: string; machine?: string }[]): Step => ({ calls: calls.map((args) => ({ name: 'subagent', args })) })
  const workerAsked = (model: { asked: Asked[] }) => model.asked.filter((asked) => asked.system.includes('You are a SuperPi Worker'))
  const subagentAsked = (model: { asked: Asked[] }) => model.asked.filter((asked) => asked.system.includes('You are a subagent working on'))
  const results = (asked: Asked) => asked.lines.filter((line) => line.startsWith('tool: ')).map((line) => line.slice('tool: '.length))
  const meter = String.raw`\n\n\[meter: turn \d+/\d+ \| ctx \S+ \| elapsed \d+s \| cost \$\d+\.\d{4}\]$`

  test('a worker hands tasks to subagents and goes on with their answers: those of one step work side by side, each in the folder it was given', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient,
      assignment: () => [subagent({ task: 'make your file' }, { task: 'make yours inside', cwd: 'inner' }, { task: 'make yours nowhere', cwd: 'missing' }), words('both made')],
      subagent: (task) => [bash(`sleep 1; echo '${task}' > made.txt; pwd`), words(`made: ${task}`)],
    })
    const a = pod('pod-a'), { id, work } = tenant('local')
    mkdirSync(join(work, 'inner'))
    const cell = await a.cell(id)
    const notices: Notice[] = []
    a.subscribe(id, (notice) => notices.push(notice))

    await say(cell, 'make two files')
    // Both are at work at the same time, on the worker's machine, while the worker waits for them.
    await expect.poll(() => cell.tickets()[0]?.team.map((member) => member.folder).sort(), { timeout: 20_000, interval: 20 }).toEqual([work, join(work, 'inner')])
    expect(cell.tickets()[0]).toMatchObject({ working: true, team: [{ name: expect.stringMatching(/^subagent-/), machine: 'local', working: true }, { machine: 'local', working: true }] })
    await quiet(cell)

    expect(chat(cell).at(-1)).toBe('reply: both made')
    expect(readFileSync(join(work, 'made.txt'), 'utf8')).toBe('make your file\n')
    expect(readFileSync(join(work, 'inner', 'made.txt'), 'utf8')).toBe('make yours inside\n')
    // A subagent is there for its task: once it answered, the ticket has none.
    expect(cell.tickets()).toMatchObject([{ state: 'completed', working: false, team: [] }])

    // Each call came back with the subagent's answer; a folder that is not there started nothing.
    const worker = workerAsked(model)
    expect(worker[0]!.tools).toContain('subagent')
    expect(results(worker.at(-1)!)).toEqual([
      expect.stringMatching(new RegExp(`^made: make your file${meter}`)), expect.stringMatching(new RegExp(`^made: make yours inside${meter}`)),
      expect.stringMatching(new RegExp(`^local:${join(work, 'missing')} is not an existing directory\\.${meter}`)),
    ])
    // A subagent knows what it was written and where it works: it has the tools of its place, none to hand work on or to reach the person with, and is told how much it may use.
    const inner = subagentAsked(model).filter((asked) => asked.lines[0] === 'user: make yours inside')
    expect(subagentAsked(model).filter((asked) => asked.lines[0] === 'user: make yours nowhere')).toEqual([])
    expect(inner[0]!.tools.sort()).toEqual(['bash', 'edit', 'read', 'skills_read', 'write'])
    expect(inner[0]!.system).toContain(`You are a subagent working on the person's machine "local" in "${join(work, 'inner')}".`)
    expect(inner[0]!.system).toContain('Budget: at most 50 turns and 300 seconds')
    expect(inner[0]!.system).not.toMatch(/<worker>|<profile>|<memory>/)
    expect(results(inner.at(-1)!)).toEqual([expect.stringMatching(new RegExp(`${join(work, 'inner')}\\n+\\[meter: subagent turn 1/50 \\| ctx \\S+ \\| elapsed \\d+s/300s \\| cost \\$\\d+\\.\\d{4}\\]$`))])
    // What a subagent does shows with its name.
    expect(notices).toContainEqual(expect.objectContaining({ type: 'activity', session: cell.tickets()[0]!.id, working: true, agent: expect.stringMatching(/^subagent-/), tool: 'bash' }))
    expect(cell.agents.sessions).toEqual([])
    expect(a.reported).toEqual([])
  })

  test('a remote result and a partial handoff both identify the device where the work happened', async () => {
    const { model, pod, tenant } = stage(closing)
    const { id, dirs } = tenant('local', 'second')
    model.reply = brain({ ...obedient,
      assignment: () => [{ calls: ['verify', 'partial'].map((task) => ({ name: 'subagent', args: { task, machine: 'second' } })) }, words('combined')],
      subagent: (task) => task === 'partial' ? [bash('echo latest'), words('never')] : [words('verified')],
    })
    const cell = await pod('pod-a', ownerPolicy, { limits: { subagent: { turns: 1, seconds: 20 } } }).cell(id)
    await cell.terminal.receive({ id: 'one', text: 'run', user: 'u1', machine: 'local' })
    await quiet(cell)
    const [done, paused] = results(workerAsked(model).at(-1)!)
    expect(done).toContain('[Machine: second]\nverified')
    expect(paused).toContain('returning partial progress')
    expect(paused).toContain(`Machine: second\nWorkspace: ${dirs.second}`)
    expect(paused).toContain('result bash: latest')
    expect(chat(cell).at(-1)).toBe('reply: combined')
    expect(cell.tickets()[0]!.team).toEqual([])
  })

  test('on takeover an offline branch retains its checkpoint alongside the completed branch', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const { id, dirs } = tenant('local', 'second')
    writeFileSync(join(dirs.second!, 'receipt.txt'), 'receipt-Q91')
    model.reply = brain({ ...obedient,
      assignment: () => [subagent({ task: 'local' }, { task: 'remote', machine: 'second' }), words('combined')],
      subagent: task => task === 'local' ? [bash('echo local >> count.txt'), words('local complete')]
        : [bash('cat receipt.txt'), bash('echo started >> count.txt; sleep 30'), words('remote complete')],
    })
    const a = pod('a'), first = await a.cell(id)
    await first.terminal.begin({ id: 'initial', user: 'u1', text: 'Check both devices.', machine: 'local' })
    const count = (dir: string) => readFileSync(join(dir, 'count.txt'), 'utf8')
    await expect.poll(() => Object.values(dirs).every(dir => existsSync(join(dir, 'count.txt'))) &&
      first.tickets()[0]?.team.map(m => m.machine), { timeout: 15_000, interval: 20 }).toEqual(['second'])
    await a.close()
    const devices = Devices.open(join(root, 'devices', 'devices.sqlite'), () => 0)
    devices.absent(devices.get(id, 'second')!.id, 'pod')
    devices.close()
    const b = pod('b'), next = await b.cell(id)
    await quiet(next)
    const replies = results(workerAsked(model).at(-1)!)
    expect(replies).toHaveLength(2)
    expect(replies[0]).toContain('local complete')
    expect(replies[1]).toContain('not connected')
    expect(replies[1]).toContain(`Machine: second\nWorkspace: ${dirs.second}`)
    expect(replies[1]).toContain('receipt-Q91')
    expect(replies[1]).not.toContain('remote complete')
    expect(count(dirs.local!)).toBe('local\n')
    expect(count(dirs.second!)).toBe('started\n')
    expect(next.tickets()).toMatchObject([{ state: 'completed', team: [] }])
    expect(b.reported).toEqual([])
  }, 45_000)

  test('a person stops a ticket whose subagent is at work: it stops with its worker', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient,
      assignment: () => [subagent({ task: 'take your time' }), words('never said')],
      subagent: () => [bash('sleep 60'), words('done')],
    })
    const a = pod('pod-a')
    const cell = await a.cell(tenant('local').id)
    await say(cell, 'run for a long time')
    await expect.poll(() => cell.tickets()[0]?.team[0]?.working, { timeout: 20_000, interval: 20 }).toBe(true)
    await expect.poll(() => subagentAsked(model).length, { timeout: 20_000, interval: 20 }).toBe(1)

    await say(cell, 'stop that')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: 已停止。')
    expect(cell.tickets()).toMatchObject([{ state: 'stopped', working: false, team: [] }])
    expect(cell.agents.sessions).toEqual([])
    // Neither went on: the subagent's command was the last thing either of them was asked for.
    expect(subagentAsked(model)).toHaveLength(1)
    expect(workerAsked(model)).toHaveLength(1)
    expect(a.reported).toEqual([])
  })

  test('where the service has a machine of its own, work starts there without any machine, and the worker\'s subagents work there with it', async () => {
    const { model, pod, tenant, root } = stage(closing)
    model.reply = brain({ ...obedient,
      assignment: () => [bash('echo cloud-made > here.txt'), subagent({ task: 'make your file' }), words('made here')],
      subagent: () => [bash('echo by-subagent > there.txt'), words('made')],
    })
    const cloud = join(root, 'cloud')
    mkdirSync(cloud)
    const a = pod('pod-a', ownerPolicy, { cloud: { host: 'exec.test', port: 2222, user: 'user', key: '/nowhere', hostKey: 'ssh-ed25519 AAAATEST', folder: cloud } })
    const { id, dirs } = tenant('local')
    const cell = await a.cell(id)
    await say(cell, 'make two files')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: made here')
    expect(cell.tickets()).toMatchObject([{ state: 'completed', machine: 'cloud' }])
    // On the service's machine the ticket works in a folder of its own, beside the one the person's own files are in.
    const { execution } = cell.tenant.store.tickets.list()[0]!
    expect(execution).toMatchObject({ machine: 'cloud', folder: join(root, 'sessions', execution!.name) })
    expect(readFileSync(join(execution!.folder, 'here.txt'), 'utf8')).toBe('cloud-made\n')
    expect(readFileSync(join(execution!.folder, 'there.txt'), 'utf8')).toBe('by-subagent\n')
    expect(readdirSync(cloud)).toEqual([])
    expect(readdirSync(dirs.local!)).toEqual([])
    // The Router is told of it as one more machine, the first; the worker of where it works.
    expect(stood(model.asked[0]!).machines).toEqual(['cloud', 'local'])
    expect(cardOf(workerAsked(model)[0]!.lines[0]!)).toMatchObject({ kind: 'ticket', machine: 'cloud', cwd: execution!.folder })
    expect(subagentAsked(model)[0]!.system).toContain(`machine "cloud" in "${execution!.folder}"`)
    // ssh names the person to the execution pods, and knows them by the deployment's key; no device of the person's has the name.
    expect(readFileSync(join(root, id, 'ssh', 'config'), 'utf8')).toBe(`Host exec.test\n  SetEnv SUPERPI_TENANT=${id}\n`)
    expect(readFileSync(join(root, id, 'ssh', 'known_hosts'), 'utf8')).toBe('super-pi-cloud ssh-ed25519 AAAATEST\n')
    expect(() => cell.machines.addDevice('cloud')).toThrow(/云端/)
    expect(cell.machines.devices().map((device) => device.name)).toEqual(['local'])

    // A person without any machine has work done all the same.
    const other = await a.cell(tenant().id)
    await say(other, 'make a file here')
    await quiet(other)
    expect(other.tickets()).toMatchObject([{ state: 'completed', machine: 'cloud' }])
    expect(a.reported).toEqual([])
  })

  test('a ticket whose machine the person chose works there, with its subagents, and takes no later message they chose another place for', async () => {
    const { model, pod, tenant } = stage(closing)
    const route = (kind: string, card: Card, more: Record<string, unknown> = {}): Step => ({ calls: [{ name: 'orchestrator_route', args: { decisions: [{ kind, trigger_id: card.trigger_id, ...more }] } }] })
    model.reply = brain({ ...obedient,
      // The Router first tries to give a later message to the ticket there is, and accepts it when that is refused.
      candidate: (card, asked) => (/^also /.test(card.text)
        ? [route('attach', card, { ticket_id: cell.tickets().at(-1)!.id, acknowledgement: `Passed on: ${card.text}` }), route('accept', card, { title: card.text, name: 'more', acknowledgement: `On it: ${card.text}` })]
        : obedient.candidate(card, asked)),
      assignment: (ticket) => (/^also /.test(ticket.user_message) ? [bash('echo more > more.txt'), words('more done')]
        : [bash('echo chosen > made.txt'), subagent({ task: 'make your file' }), words('made there')]),
      subagent: () => [bash('echo by-subagent > by.txt'), words('made')],
    })
    const a = pod('pod-a'), { id, dirs } = tenant('local', 'second')
    const cell = await a.cell(id)
    const told = (message: string, machine?: string) => cell.terminal.receive({ id: message, text: message, user: 'u1', ...(machine ? { machine } : {}) })

    await told('make a file', 'second')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: made there')
    // The worker's tools and its subagent's worked on the machine chosen, not on the main one.
    expect(cell.tickets()).toMatchObject([{ state: 'completed', machine: 'second' }])
    expect([readFileSync(join(dirs.second!, 'made.txt'), 'utf8'), readFileSync(join(dirs.second!, 'by.txt'), 'utf8'), existsSync(join(dirs.local!, 'by.txt'))]).toEqual(['chosen\n', 'by-subagent\n', false])
    // The chat's line and the Router's card name the machine chosen, and the worker is told where it works.
    expect(cell.terminal.after(0)[0]).toMatchObject({ kind: 'user', text: 'make a file', machine: 'second' })
    expect(cardOf(model.asked[0]!.lines[0]!)).toMatchObject({ chosen_machine: 'second' })
    expect(stood(model.asked[0]!).machines).toEqual(['local', 'second'])
    expect(cardOf(workerAsked(model)[0]!.lines[0]!)).toMatchObject({ machine: 'second', cwd: dirs.second })

    // A message without a machine may go on with the ticket, which stays where it is. One for another machine starts a ticket of its own there.
    const [first] = cell.tickets()
    const refusals = () => new Set(model.asked.filter((asked) => asked.system.includes('You are the orchestrator')).flatMap((asked) => asked.lines)
      .filter((line) => line.startsWith('tool: ') && line.includes('"refused":"The person chose the machine'))).size
    await told('also one more')
    await quiet(cell)
    expect([cell.tickets().length, refusals()]).toEqual([1, 0])
    await told('also on the first', 'local')
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ title: 'also on the first', state: 'completed', machine: 'local' }, { id: first!.id, machine: 'second' }])
    expect([readFileSync(join(dirs.local!, 'more.txt'), 'utf8'), refusals()]).toEqual(['more\n', 1])
    await told('also there again', 'second')
    await quiet(cell)
    expect([cell.tickets().length, refusals()]).toEqual([2, 1])
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a pod that takes a tenant over goes on with a ticket whose subagent was cut off in the middle of its task: the worker gets its answer once', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient,
      assignment: () => [subagent({ task: 'take your time' }), words('it came back')],
      subagent: () => [bash('echo started >> starts.txt; sleep 30'), words('back again')],
    })
    const a = pod('pod-a'), { id, work } = tenant('local')
    const first = await a.cell(id)
    await say(first, 'run for a long time')
    // The subagent can be working before its command starts. Interrupt after a real side effect.
    const starts = join(work, 'starts.txt')
    await expect.poll(() => existsSync(starts) && readFileSync(starts, 'utf8'), { timeout: 20_000, interval: 20 }).toBe('started\n')
    expect(first.tickets()[0]?.team[0]?.working).toBe(true)
    await a.close()

    // Another pod over the same data directory: the worker's call goes on with the conversation it made; the
    // subagent's command is told to its model as cut off, and it answers.
    const next = await pod('pod-b').cell(id)
    await quiet(next)
    expect(readFileSync(starts, 'utf8')).toBe('started\n')
    expect(chat(next)).toEqual(['person: run for a long time', 'acknowledgement: 已开始处理。', 'reply: it came back'])
    expect(next.tickets()).toMatchObject([{ state: 'completed', team: [] }])
    expect(subagentAsked(model).at(-1)!.lines.filter((line) => line.startsWith('user: '))).toEqual(['user: take your time'])
    expect(subagentAsked(model).at(-1)!.lines.some((line) => line.startsWith('tool: ') && /interrupt/i.test(line))).toBe(true)
    expect(results(workerAsked(model).at(-1)!)).toEqual([expect.stringMatching(/^back again\n\n\[meter: /)])
  }, 60_000)
})
