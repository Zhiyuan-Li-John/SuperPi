import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, test } from 'vitest'
import { ownerPolicy } from '../../src/cell/policy.ts'
import { DENIED } from '../../src/cell/permits.ts'
import { Devices } from '../../src/devices/store.ts'
import { machines } from '../fixtures/model.ts'
import { type Asked, brain, obedient, type Step, words } from '../fixtures/brain.ts'
import { bash, type Cell, chat, quiet, say, stage, tell } from '../fixtures/stage.ts'

// On a device of the person's, agents read anything and write the folder the person gave the device. A step that
// writes elsewhere there, or changes the machine, waits for the person's word. A ticket's work reaches a second machine
// through a subagent that is sent there.
describe('what a ticket\'s agents write on the person\'s machines, the person\'s word on it, and work on a second machine', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })

  const calls = (...list: [string, Record<string, unknown>][]): Step => ({ calls: list.map(([name, args]) => ({ name, args })) })
  const workerAsked = (model: { asked: Asked[] }) => model.asked.filter((asked) => asked.system.includes('You are a SuperPi Worker'))
  const subagentAsked = (model: { asked: Asked[] }) => model.asked.filter((asked) => asked.system.includes('You are a subagent working on'))
  const results = (asked: Asked) => asked.lines.filter((line) => line.startsWith('tool: ')).map((line) => line.slice('tool: '.length))
  /** The steps of the person's one ticket that wait for their word. */
  const asks = (cell: Cell) => cell.tickets()[0]?.asks ?? []
  const waits = async (cell: Cell, count = 1) => {
    await expect.poll(() => asks(cell).length, { timeout: 20_000, interval: 20 }).toBe(count)
    return asks(cell)
  }
  /** A folder beside the tenant's machines, which is none of theirs. */
  const elsewhere = (root: string, name = 'elsewhere') => {
    const path = join(root, name)
    mkdirSync(path)
    return path
  }

  test('a step that writes outside of the device\'s folder waits for the person: allowed once it goes ahead and the next one asks again, denied it is not carried out', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const out = elsewhere(root)
    model.reply = brain({ ...obedient, assignment: () => [
      // What is written in the folder, and what is only read anywhere, asks nothing.
      bash(`echo in > in.txt; mkdir -p sub && echo deep > sub/deep.txt; ls ${out}; cat ${out}/none 2>/dev/null; echo read`),
      bash(`echo one > ${out}/one.txt`),
      bash(`echo two > ${out}/two.txt`),
      words('all done'),
    ] })
    const a = pod('pod-a'), { id, work } = tenant('local')
    const cell = await a.cell(id)
    await say(cell, 'write things')

    const [first] = await waits(cell)
    const ticket = cell.tickets()[0]!
    expect(first).toMatchObject({ machine: 'local', tool: 'bash', detail: `echo one > ${out}/one.txt`, paths: [`${out}/one.txt`], folders: [out] })
    expect(first).not.toHaveProperty('agent')
    // What the page names the step by in an address.
    expect(first!.id).toMatch(/^[\w.-]{1,100}$/)
    // The step did not run, and the ticket's work is neither over nor failed: it waits.
    expect([readFileSync(join(work, 'in.txt'), 'utf8'), readFileSync(join(work, 'sub', 'deep.txt'), 'utf8'), existsSync(join(out, 'one.txt'))]).toEqual(['in\n', 'deep\n', false])
    expect(ticket).toMatchObject({ state: 'working', working: true })
    await sleep(300)
    expect(existsSync(join(out, 'one.txt'))).toBe(false)

    await cell.permits.decide(ticket.id, first!.id, 'once')
    await expect.poll(() => asks(cell)[0]?.detail, { timeout: 20_000, interval: 20 }).toBe(`echo two > ${out}/two.txt`)
    // Allowed once: it was carried out, and nothing is allowed from now on.
    expect(readFileSync(join(out, 'one.txt'), 'utf8')).toBe('one\n')
    expect(cell.permits.all()).toEqual({ auto: false, devices: { local: { auto: false, folders: [] } } })
    const second = asks(cell)[0]!
    expect(second.id).not.toBe(first!.id)
    // A step that waits no longer is decided once.
    await expect(cell.permits.decide(ticket.id, first!.id, 'once')).rejects.toThrow('已经处理过了')

    await cell.permits.decide(ticket.id, second.id, 'deny')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: all done')
    expect(existsSync(join(out, 'two.txt'))).toBe(false)
    const told = results(workerAsked(model).at(-1)!)
    expect(told[0]).toMatch(/^read\n/)
    expect(told[2]).toContain(DENIED)
    expect(cell.tickets()[0]).toMatchObject({ state: 'completed', working: false })
    expect(asks(cell)).toEqual([])
    expect(a.reported).toEqual([])
  })

  test('denying an install blocks the whole command and leaves local file delivery available', async () => {
    const { model, pod, tenant } = stage(closing)
    const { id, work } = tenant('local')
    model.reply = brain({ ...obedient, assignment: () => [
      bash('touch attempted && python -m pip install --no-index superpi-test-missing'),
      calls(['write', { path: 'report.csv', content: 'units\n17' }]),
      calls(['deliver', { path: 'report.csv' }]), words('ready'),
    ] })
    const cell = await pod('pod-a').cell(id)
    await say(cell, 'prepare a report')
    const [request] = await waits(cell)
    expect(request).toMatchObject({ system: 'pip install', machine: 'local' })
    const ticket = cell.tickets()[0]!.id
    await cell.permits.decide(ticket, request!.id, 'deny')
    await quiet(cell)
    expect(existsSync(join(work, 'attempted'))).toBe(false)
    expect(results(workerAsked(model)[1]!)[0]).toContain(DENIED)
    expect(cell.tickets()).toMatchObject([{ id: ticket, state: 'completed' }])
    const files = cell.uploads.delivered(ticket)
    expect(files).toMatchObject([{ name: 'report.csv' }])
    expect(readFileSync(cell.uploads.file(files[0]!.id)!.path, 'utf8')).toBe('units\n17')
    expect(asks(cell)).toEqual([])
  })

  test('a folder the person allows from now on is the device\'s to write: the steps that waited for it go ahead, and later ones do not ask; a file tool is asked about where its path really leads', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const out = elsewhere(root), other = elsewhere(root, 'other')
    model.reply = brain({ ...obedient, assignment: () => [
      calls(['bash', { command: `echo a > ${out}/a.txt` }], ['bash', { command: `echo b > ${out}/b.txt` }]),
      bash(`mkdir -p ${out}/sub && echo c > ${out}/sub/c.txt && rm ${out}/a.txt`),
      // Through a link in the folder, to a file outside of it; then to one in the folder.
      calls(['write', { path: 'link/w.txt', content: 'w' }], ['write', { path: 'notes/n.txt', content: 'n' }]),
      calls(['edit', { path: `${other}/e.txt`, edits: [{ oldText: 'old', newText: 'new' }] }]),
      words('all done'),
    ] })
    const a = pod('pod-a'), { id, work } = tenant('local')
    symlinkSync(other, join(work, 'link'))
    const cell = await a.cell(id)
    await say(cell, 'write things')

    // Both calls of the one step wait, each asked on its own.
    const both = await waits(cell, 2)
    const ticket = cell.tickets()[0]!.id
    expect(both.map((ask) => ask.detail).sort()).toEqual([`echo a > ${out}/a.txt`, `echo b > ${out}/b.txt`])
    await cell.permits.decide(ticket, both[0]!.id, 'always')

    // The other went ahead with it, the folder is the device's from now on, and what is written in it asks nothing.
    const [third] = await expect.poll(() => (asks(cell)[0]?.tool === 'write' ? asks(cell) : []), { timeout: 20_000, interval: 20 }).toHaveLength(1).then(() => asks(cell))
    expect([readFileSync(join(out, 'b.txt'), 'utf8'), readFileSync(join(out, 'sub', 'c.txt'), 'utf8'), existsSync(join(out, 'a.txt'))]).toEqual(['b\n', 'c\n', false])
    expect(cell.permits.all().devices).toEqual({ local: { auto: false, folders: [out] } })
    // The file tool's path is told as where it leads; the one in the folder was written without a word.
    expect(third).toMatchObject({ tool: 'write', detail: 'link/w.txt', paths: [join(realpathSync(other), 'w.txt')], folders: [realpathSync(other)] })
    await expect.poll(() => existsSync(join(work, 'notes', 'n.txt')), { timeout: 20_000, interval: 20 }).toBe(true)
    await cell.permits.decide(ticket, third!.id, 'once')

    const [fourth] = await expect.poll(() => (asks(cell)[0]?.tool === 'edit' ? asks(cell) : []), { timeout: 20_000, interval: 20 }).toHaveLength(1).then(() => asks(cell))
    expect(readFileSync(join(other, 'w.txt'), 'utf8')).toBe('w')
    expect(fourth).toMatchObject({ tool: 'edit', paths: [join(realpathSync(other), 'e.txt')] })
    // The person takes the folder back, and adds none that is no absolute path or a whole disk.
    await cell.permits.set('local', { folders: [] })
    await expect(cell.permits.set('local', { folders: ['data'] })).rejects.toThrow('完整路径')
    await expect(cell.permits.set('local', { folders: ['/'] })).rejects.toThrow('整块磁盘')
    await expect(cell.permits.set('nowhere', { auto: true })).rejects.toThrow('没有叫 nowhere 的设备')
    expect(cell.permits.all().devices).toEqual({ local: { auto: false, folders: [] } })
    await cell.permits.decide(ticket, fourth!.id, 'deny')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: all done')
    expect(a.reported).toEqual([])
  })

  test('a step that changes the machine itself waits whatever it writes, and is allowed this once or not: no folder allows it from now on', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient, assignment: () => [bash('sudo -n true'), bash('pip list >/dev/null 2>&1; echo listed'), words('all done')] })
    const a = pod('pod-a'), { id } = tenant('local')
    const cell = await a.cell(id)
    await say(cell, 'install things')
    const [ask] = await waits(cell)
    const ticket = cell.tickets()[0]!.id
    expect(ask).toMatchObject({ tool: 'bash', detail: 'sudo -n true', system: 'sudo', paths: [], folders: [] })
    await expect(cell.permits.decide(ticket, ask!.id, 'always')).rejects.toThrow('不能按目录长期授权')
    expect(asks(cell)).toHaveLength(1)
    await cell.permits.decide(ticket, ask!.id, 'deny')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: all done')
    const told = results(workerAsked(model).at(-1)!)
    expect(told[0]).toContain(DENIED)
    expect(told[1]).toMatch(/^listed\n/)
    expect(a.reported).toEqual([])
  })

  test('with Auto nothing waits: for one device with its own switch, for all with the one switch, and a step that waited goes ahead when it is turned on', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const out = elsewhere(root)
    const made = (machine: string) => `echo ${machine} > ${out}/${machine}.txt`
    model.reply = brain({ ...obedient,
      assignment: (ticket) => (ticket.machine === 'second' ? [bash(made('second')), words('second done')] : [bash(made('local')), bash(`echo again > ${out}/again.txt`), bash('sudo -n true 2>/dev/null; echo ran'), words('local done')]) })
    const a = pod('pod-a'), { id } = tenant('local', 'second')
    const cell = await a.cell(id)
    const told = (text: string, machine: string) => cell.terminal.receive({ id: text, text, user: 'u1', machine })

    // The step waits, and goes ahead once its device's switch is on; the next ones ask nothing, wherever they write and whatever they change.
    await told('write on the first', 'local')
    await waits(cell)
    await cell.permits.set('local', { auto: true })
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: local done')
    expect([readFileSync(join(out, 'local.txt'), 'utf8'), readFileSync(join(out, 'again.txt'), 'utf8')]).toEqual(['local\n', 'again\n'])
    // Nor does a step that changes the machine itself: with the switch on it went ahead unasked.
    expect(results(workerAsked(model).at(-1)!)[2]).toMatch(/^ran\n/)

    // The other device still asks: the switch was the first one's.
    await told('write on the second', 'second')
    const [ask] = await waits(cell)
    expect(ask).toMatchObject({ machine: 'second', paths: [`${out}/second.txt`] })
    expect(cell.permits.all()).toEqual({ auto: false, devices: { local: { auto: true, folders: [] }, second: { auto: false, folders: [] } } })
    await cell.permits.setAuto(true)
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: second done')
    expect(readFileSync(join(out, 'second.txt'), 'utf8')).toBe('second\n')
    expect(cell.permits.all()).toMatchObject({ auto: true })

    // What is allowed stays so for the pod that takes the tenant over; a device that is removed takes its own with it.
    await a.close()
    const next = await pod('pod-b').cell(id)
    expect(next.permits.all()).toEqual({ auto: true, devices: { local: { auto: true, folders: [] }, second: { auto: false, folders: [] } } })
    await next.removeMachine('local')
    expect(next.permits.access('local')).toEqual({ auto: false, folders: [] })
  }, 60_000)

  test('what is kept a while in /tmp is written without a word, by a command and by a file tool', async () => {
    const { model, pod, tenant } = stage(closing)
    const kept = `/tmp/sp-permits-${randomUUID()}`
    closing.push(() => rmSync(kept, { recursive: true, force: true }))
    model.reply = brain({ ...obedient, assignment: () => [bash(`mkdir -p ${kept} && echo a > ${kept}/a.txt`), calls(['write', { path: `${kept}/w.txt`, content: 'w' }]), words('kept a while')] })
    const a = pod('pod-a')
    const cell = await a.cell(tenant('local').id)
    await say(cell, 'write there')
    await quiet(cell)
    // Nothing waited: the ticket ended on its worker's words, with both files written, and no folder was allowed for it.
    expect([chat(cell).at(-1), asks(cell)]).toEqual(['reply: kept a while', []])
    expect([readFileSync(`${kept}/a.txt`, 'utf8'), readFileSync(`${kept}/w.txt`, 'utf8')]).toEqual(['a\n', 'w'])
    expect(cell.permits.all()).toEqual({ auto: false, devices: { local: { auto: false, folders: [] } } })
    expect(a.reported).toEqual([])
  })

  test('on the cloud\'s machine nothing waits', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const out = elsewhere(root), cloud = join(root, 'cloud')
    mkdirSync(cloud)
    model.reply = brain({ ...obedient, assignment: () => [bash(`echo cloud > ${out}/cloud.txt`), calls(['write', { path: `${out}/w.txt`, content: 'w' }]), words('made')] })
    const a = pod('pod-a', ownerPolicy, { cloud: { host: 'exec.test', port: 2222, user: 'user', key: '/nowhere', hostKey: 'ssh-ed25519 AAAATEST', folder: cloud } })
    const cell = await a.cell(tenant('local').id)
    await say(cell, 'write there')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: made')
    expect([readFileSync(join(out, 'cloud.txt'), 'utf8'), readFileSync(join(out, 'w.txt'), 'utf8')]).toEqual(['cloud\n', 'w'])
    expect(a.reported).toEqual([])
  })

  test('a worker looks the machines up and sends a subagent to another one: it works there and waits for the person as a worker does, a device that is not connected is refused at once', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const out = elsewhere(root)
    model.reply = brain({ ...obedient,
      assignment: () => [
        calls(['machines', {}], ['machines', { name: 'second' }], ['machines', { name: 'nowhere' }]),
        calls(['subagent', { task: 'work there', machine: 'second' }], ['subagent', { task: 'work gone', machine: 'third' }], ['subagent', { task: 'work nowhere', machine: 'nowhere' }],
          ['subagent', { task: 'work inside', machine: 'second', cwd: 'inner' }]),
        words('both machines done'),
      ],
      subagent: (task) => (task === 'work there' ? [bash(`pwd; echo s > s.txt; echo o > ${out}/o.txt`), words('second says hi')] : [bash('pwd'), words(`done: ${task}`)]),
    })
    // A subagent has two seconds: those it waits for the person are not among them.
    const a = pod('pod-a', ownerPolicy, { limits: { subagent: { seconds: 2 } } }), { id, dirs } = tenant('local', 'second', 'third')
    mkdirSync(join(dirs.second!, 'inner'))
    // The third device's connection ended.
    const devices = Devices.open(join(root, 'devices', 'devices.sqlite'), () => 0)
    devices.absent(devices.get(id, 'third')!.id, 'pod')
    devices.close()
    const cell = await a.cell(id)
    cell.machines.settle('second', { folders: [{ path: '/data', note: 'the lab\'s runs' }], requirements: 'Never restart a service here.' })
    cell.machines.find('second', 'Ubuntu 24.04, 16 cores, 64 GB.\n\n/data holds 3 runs.')
    await say(cell, 'use both machines')

    const [ask] = await waits(cell)
    const ticket = cell.tickets()[0]!
    // The subagent's step is asked as its own, on the machine it works on; the worker waits for it meanwhile.
    expect(ask).toMatchObject({ agent: expect.stringMatching(/^subagent-/), machine: 'second', tool: 'bash', paths: [`${out}/o.txt`], folders: [out] })
    expect(ticket).toMatchObject({ machine: 'local', working: true, team: expect.arrayContaining([{ name: ask!.agent, machine: 'second', folder: dirs.second, working: true }]) })
    await sleep(3000)
    await cell.permits.decide(ticket.id, ask!.id, 'once')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: both machines done')
    expect([readFileSync(join(dirs.second!, 's.txt'), 'utf8'), readFileSync(join(out, 'o.txt'), 'utf8'), existsSync(join(dirs.local!, 's.txt'))]).toEqual(['s\n', 'o\n', false])

    const worker = workerAsked(model)
    expect(worker[0]!.tools).toEqual(expect.arrayContaining(['machines', 'subagent']))
    // What the worker read of the machines: all of them in short, one whole, and that there is no other.
    const [all, one, none] = results(worker[1]!)
    expect(JSON.parse(all!.split('\n\n[meter')[0]!)).toEqual({ here: 'local', machines: [
      { name: 'local', online: true, system: 'linux-x64', host: 'local', folder: dirs.local, about: 'No agent has looked at this machine yet.' },
      { name: 'second', online: true, system: 'linux-x64', host: 'second', folder: dirs.second, folders: [{ path: '/data', note: 'the lab\'s runs' }], about: 'Ubuntu 24.04, 16 cores, 64 GB.', requirements: 'Never restart a service here.' },
      { name: 'third', online: false, system: 'linux-x64', host: 'third', folder: dirs.third, about: 'No agent has looked at this machine yet.' },
    ] })
    expect(JSON.parse(one!.split('\n\n[meter')[0]!)).toEqual({ here: 'local', name: 'second', online: true, system: 'linux-x64', host: 'second', folder: dirs.second, folders: [{ path: '/data', note: 'the lab\'s runs' }],
      requirements: 'Never restart a service here.', looked: { at: expect.any(String), found: 'Ubuntu 24.04, 16 cores, 64 GB.\n\n/data holds 3 runs.' } })
    expect(none).toContain('There is no machine nowhere. The machines: local, second, third.')
    // The subagents' answers: the one that waited for the person answered within its seconds, the others were told why they did not start.
    const [there, gone, nowhere, inside] = results(worker.at(-1)!).slice(3)
    expect(there).toMatch(/^\[Machine: second\]\nsecond says hi\n\n\[meter: /)
    expect(gone).toMatch(/^Machine third is not connected now, so nothing can be done on it\./)
    expect(nowhere).toMatch(/^There is no machine nowhere\. The machines: local, second, third\./)
    expect(inside).toMatch(/^\[Machine: second\]\ndone: work inside\n\n\[meter: /)
    expect(subagentAsked(model).filter((asked) => /work (gone|nowhere)/.test(asked.lines[0]!))).toEqual([])
    // The subagent is told where it works, what is known of that machine, and what it may write there; the time it waited is not its run's.
    const sent = subagentAsked(model).filter((asked) => asked.lines[0] === 'user: work there')
    expect(sent[0]!.system).toContain(`You are a subagent working on the person's machine "second" in "${dirs.second}".`)
    expect(sent[0]!.system).toContain('waits until the person allows it')
    expect(sent[0]!.system).toContain('What the person asks of whoever works on this machine. It holds as it stands.\n\nNever restart a service here.')
    expect(sent[0]!.system).toContain('- /data: the lab\'s runs')
    expect(sent[0]!.system).toContain('/data holds 3 runs.')
    expect(results(sent.at(-1)!)[0]).toMatch(new RegExp(`^${realpathSync(dirs.second!)}\\n+\\[meter: subagent turn 1/50 \\| ctx \\S+ \\| elapsed [01]s/2s \\|`))
    expect(subagentAsked(model).find((asked) => asked.lines[0] === 'user: work inside')!.system).toContain(`machine "second" in "${join(dirs.second!, 'inner')}"`)
    expect(a.reported).toEqual([])
  }, 60_000)

  test('takeover keeps a completed sibling result while the other subagent still needs approval to start', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const { id, work } = tenant('local'), outside = join(elsewhere(root), 'second.txt')
    model.reply = brain({ ...obedient,
      assignment: () => [calls(['subagent', { task: 'first' }], ['subagent', { task: 'second' }]), words('both finished')],
      subagent: (task) => task === 'first' ? [bash('echo one >> first.txt'), words('first answer')]
        : [bash(`echo two >> ${outside}`), words('second answer')],
    })
    const a = pod('pod-a'), first = await a.cell(id)
    await say(first, 'do both')
    const [approval] = await waits(first)
    await expect.poll(() => subagentAsked(model).length >= 3 && first.tickets()[0]?.team.length === 1,
      { timeout: 10_000, interval: 20 }).toBe(true)
    expect(existsSync(outside)).toBe(false)
    expect(readFileSync(join(work, 'first.txt'), 'utf8')).toBe('one\n')
    await a.close()
    const next = await pod('pod-b').cell(id)
    const [again] = await waits(next)
    expect(again!.id).toBe(approval!.id)
    expect(existsSync(outside)).toBe(false)
    await next.permits.decide(next.tickets()[0]!.id, again!.id, 'once')
    await quiet(next)
    expect(readFileSync(join(work, 'first.txt'), 'utf8')).toBe('one\n')
    expect(readFileSync(outside, 'utf8')).toBe('two\n')
    expect(results(workerAsked(model).at(-1)!).map((result) => result.split('\n')[0]).sort()).toEqual(['first answer', 'second answer'])
    expect(next.tickets()).toMatchObject([{ state: 'completed', working: false, team: [] }])
    expect(asks(next)).toEqual([])
    expect(chat(next).filter((line) => line.startsWith('reply: '))).toEqual(['reply: both finished'])
  }, 60_000)

  test.each(['stop', 'revise'])('%s while one branch is waiting for permission keeps the other branch’s effect exactly once', async mode => {
    const { model, pod, tenant, root } = stage(closing)
    const { id, work } = tenant('local', 'second')
    const blocked = join(elsewhere(root), 'unapproved.txt'), saved = join(work, 'saved.txt')
    model.reply = brain({ ...obedient,
      assignment: () => [calls(['subagent', { task: 'save' }], ['subagent', { task: 'export', machine: 'second' }]), words('old plan')],
      subagent: task => task === 'save' ? [bash('echo kept >> saved.txt'), words('local saved')]
        : [bash(`echo outside > ${blocked}`), words('export declined')],
    })
    const a = pod('a'), cell = await a.cell(id)
    await say(cell, 'prepare both')
    const [ask] = await waits(cell)
    expect(ask).toMatchObject({ machine: 'second', agent: expect.stringMatching(/^subagent-/) })
    const ticket = cell.tickets()[0]!.id
    await expect.poll(() => existsSync(saved) && cell.tickets()[0]?.team.length, { timeout: 15_000 }).toBe(1)
    if (mode === 'stop') {
      await say(cell, 'stop that')
    } else {
      await tell(cell, ticket, 'Keep only the local copy.')
      await cell.permits.decide(ticket, ask!.id, 'deny')
    }
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ id: ticket, state: mode === 'stop' ? 'stopped' : 'completed', team: [] }])
    if (mode === 'stop') expect(chat(cell).at(-1)).toBe('reply: 已停止。')
    else expect(cell.tickets()[0]?.summary).toBe('done too: Keep only the local copy.')
    expect(chat(cell)).not.toContain('reply: old plan')
    expect(asks(cell)).toHaveLength(0)
    await expect(cell.permits.decide(ticket, ask!.id, 'once')).rejects.toThrow('已经处理')
    expect(readFileSync(saved, 'utf8')).toBe('kept\n')
    expect(existsSync(blocked)).toBe(false)
    expect(a.reported).toEqual([])
  }, 45_000)

  test('a pending approval remains visible beyond the recent ticket window until answered', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const file = join(elsewhere(root), 'journal')
    const actions = [bash(`echo entry >> ${file}`), words('second'), words('first')]
    model.reply = () => actions.shift() ?? words('unexpected')
    const cell = await pod('pod-a').cell(tenant('local').id)
    const older = await cell.terminal.begin({ id: 'first', machine: 'local', user: 'u', text: 'write' })
    const [ask] = await waits(cell)
    const recent = await cell.terminal.begin({ id: 'second', machine: 'local', user: 'u', text: 'other work' })
    await expect.poll(() => cell.tickets(1)[0]?.state).toBe('completed')
    expect(cell.tickets(1)).toMatchObject([{ id: recent }, { id: older, asks: [ask] }])
    await cell.permits.decide(older, ask!.id, 'deny')
    await quiet(cell)
    expect(cell.tickets(1)).toMatchObject([{ id: recent }])
    expect(existsSync(file)).toBe(false)
  })

  test('a competing response cannot turn a denial into lasting access', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const file = join(elsewhere(root), 'journal')
    const actions = [bash(`echo entry >> ${file}`), words('done')]
    model.reply = () => actions.shift() ?? words('unexpected')
    const cell = await pod('pod-a').cell(tenant('local').id)
    const ticket = await cell.terminal.begin({ id: 'first', machine: 'local', user: 'u', text: 'write' })
    const [ask] = await waits(cell)
    const results = await Promise.allSettled([cell.permits.decide(ticket, ask!.id, 'deny'), cell.permits.decide(ticket, ask!.id, 'always')])
    await quiet(cell)
    expect(existsSync(file)).toBe(false)
    expect(cell.permits.access('local')).toEqual({ auto: false, folders: [] })
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected'])
    expect(model.asked.at(-1)?.lines.at(-1)).toContain(DENIED)
  })

  test.each(['deny', 'stop', 'replace'])('%s while offline leaves no write or grant on a device with the same name', async action => {
    const { model, pod, tenant, root } = stage(closing)
    const file = join(elsewhere(root), 'journal')
    const actions = [bash(`echo entry >> ${file}`), words('done')]
    model.reply = () => actions.shift() ?? words('unexpected')
    const { id } = tenant('local')
    const podA = pod('pod-a'), cell = await podA.cell(id)
    const ticket = await cell.terminal.begin({ id: 'first', machine: 'local', user: 'u', text: 'write' })
    const [ask] = await waits(cell)
    const store = Devices.open(join(root, 'devices', 'devices.sqlite'), () => 0)
    store.absent(store.get(id, 'local')!.id, 'pod')
    store.close()
    await podA.close()
    const podB = pod('pod-b'), next = await podB.cell(id)
    expect(await waits(next)).toEqual([ask])
    await expect(next.permits.decide(ticket, ask!.id, 'always')).rejects.toThrow('未连接')
    if (action === 'replace') {
      await next.removeMachine('local')
      machines(root, id, { local: join(root, 'replacement') })
      await expect(next.permits.decide(ticket, ask!.id, 'once')).rejects.toThrow('原设备')
      await expect(next.permits.decide(ticket, ask!.id, 'always')).rejects.toThrow('原设备')
    }
    if (action === 'stop') await next.tenant.run(() => next.tenant.engine.stopTicket(ticket))
    else await next.permits.decide(ticket, ask!.id, 'deny')
    await quiet(next)
    expect(asks(next)).toEqual([])
    expect(next.permits.access('local')).toEqual({ auto: false, folders: [] })
    await podB.close()
    const final = await pod('pod-c').cell(id)
    await quiet(final)
    expect(final.tickets()).toMatchObject([{ id: ticket, state: action === 'stop' ? 'stopped' : 'completed' }])
    expect(asks(final)).toEqual([])
    expect(existsSync(file)).toBe(false)
  }, 30_000)

  test('a step that waits is asked again by the pod that takes the tenant over, and no longer once its ticket is stopped', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const out = elsewhere(root)
    model.reply = brain({ ...obedient, assignment: () => [bash(`echo kept > ${out}/kept.txt`), bash(`echo never > ${out}/never.txt`), words('went on')] })
    const a = pod('pod-a'), { id } = tenant('local')
    const first = await a.cell(id)
    await say(first, 'write there')
    const [ask] = await waits(first)
    await a.close()

    const b = pod('pod-b'), next = await b.cell(id)
    const [again] = await waits(next)
    expect(again).toMatchObject({ id: ask!.id, detail: ask!.detail, paths: [`${out}/kept.txt`] })
    await next.permits.decide(next.tickets()[0]!.id, again!.id, 'once')
    await expect.poll(() => asks(next)[0]?.detail, { timeout: 20_000, interval: 20 }).toBe(`echo never > ${out}/never.txt`)
    expect(readFileSync(join(out, 'kept.txt'), 'utf8')).toBe('kept\n')

    await say(next, 'stop that')
    await quiet(next)
    expect(chat(next).at(-1)).toBe('reply: 已停止。')
    expect(next.tickets()).toMatchObject([{ state: 'stopped', working: false }])
    expect(asks(next)).toEqual([])
    expect(existsSync(join(out, 'never.txt'))).toBe(false)
    expect(b.reported).toEqual([])
  }, 60_000)
})
