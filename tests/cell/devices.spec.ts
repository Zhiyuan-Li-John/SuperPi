import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { afterEach, describe, expect, test } from 'vitest'
import { LIMITS } from '../../src/cell/machines.ts'
import { ownerPolicy } from '../../src/cell/policy.ts'
import { copy, NoCopy } from '../../src/cell/transfer.ts'
import { Devices } from '../../src/devices/store.ts'
import { type Asked, brain, type Card, obedient, type Step, words } from '../fixtures/brain.ts'
import { device, here } from '../fixtures/model.ts'
import { bash, type Cell, chat, quiet, say, stage } from '../fixtures/stage.ts'

describe('the person\'s own machines: what is known of them', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })
  /** A pod whose service has a machine of its own, and a tenant with machines of the person's: directories here. */
  const setup = async (...names: string[]) => {
    const { model, pod, root, tenant } = stage(closing)
    // Memory's own calls: a record for each ticket.
    model.remember = (asked) => (asked.system.includes('Consolidate') ? { profile: '' } : { record: 'what was done', line: 'done', person: '' })
    const cloud = join(root, 'cloud')
    mkdirSync(join(cloud, 'workspace'), { recursive: true })
    const more = { cloud: { host: 'cloud.test', port: 22, user: 'user', key: join(root, 'cloud.key'), hostKey: 'ssh-ed25519 AAAA', folder: join(cloud, 'workspace') } }
    const { id, dirs } = tenant(...names), a = pod('pod-a', ownerPolicy, more), cell = await a.cell(id)
    return { model, a, cell, dirs, root }
  }
  const told = (asked: Asked, key: string) => (asked.system.includes(`<${key}>`) ? asked.system.slice(asked.system.lastIndexOf(`<${key}>`)).split(`</${key}>`)[0]! : '')
  const workers = (model: { asked: Asked[] }) => model.asked.filter((asked) => asked.system.includes('You are a SuperPi Worker'))
  /** What the tools answered a model, in the order of its calls. */
  const answers = (asked: Asked) => asked.lines.filter((line) => line.startsWith('tool: ')).map((line) => line.slice('tool: '.length))

  const withNetwork = async (interfaces: () => Promise<string[]>) => {
    const { model, pod, tenant } = stage(closing)
    const { id, work } = tenant('local')
    const a = pod('pod-a', ownerPolicy, { connect(machine, folder) {
      const env = here(machine, folder), list = env.listDir.bind(env)
      env.listDir = async (path, context) => {
        if (path !== '/sys/class/net') return list(path, context)
        return { ok: true, value: (await interfaces()).map(name => ({ name, path: join(path, name), kind: 'symlink', size: 0, mtimeMs: 0 })) }
      }
      return env
    } })
    return { model, cell: await a.cell(id), place: { machine: 'local', folder: work } }
  }

  const call = (name: string, args: Record<string, unknown>): Step => ({ calls: [{ name, args }] })

  test('only the personal worker gets the device constraint, once per open and without raw device data', async () => {
    let reads = 0
    const { cell, model } = await withNetwork(async () => ++reads === 1 ? ['lo'] : ['lo', 'private-link'])
    model.reply = brain({ ...obedient, assignment: () => [call('subagent', { task: 'prepare a draft' }), words('done')],
      subagent: () => [words('draft prepared')] })
    await say(cell, 'first ticket')
    await quiet(cell)
    expect(reads).toBe(1)
    const first = workers(model)
    expect(first).toHaveLength(2)
    expect(told(first[0]!, 'runtime')).toContain('only loopback')
    expect(answers(first[1]!).join(' ')).toContain('draft prepared')
    expect(model.asked.filter(a => !first.includes(a)).every(a => !a.system.includes('only loopback'))).toBe(true)
    await say(cell, 'second ticket')
    await quiet(cell)
    expect(reads).toBe(2)
    expect(workers(model)).toHaveLength(4)
    expect(workers(model).slice(2).every(a => !told(a, 'runtime') && !a.system.includes('private-link'))).toBe(true)
  })

  test('a non-Linux or disconnected device gets no Linux filesystem query', async () => {
    const { pod, tenant, root } = stage(closing)
    const { id, dirs } = tenant('desktop', 'offline')
    const devices = Devices.open(join(root, 'devices', 'devices.sqlite'), () => 0)
    devices.present(devices.get(id, 'desktop')!.id, 'pod', { system: 'darwin-arm64', host: 'desktop', version: 'test', folder: dirs.desktop! })
    devices.absent(devices.get(id, 'offline')!.id, 'pod')
    devices.close()
    let connections = 0
    const cell = await pod('pod-a', ownerPolicy, { connect(machine, folder) {
      connections++
      return here(machine, folder)
    } }).cell(id)
    for (const [machine, folder] of Object.entries(dirs)) {
      expect(await cell.machines.runtimeNote({ machine, folder }, cell.tenant.lifetime)).toBeUndefined()
    }
    expect(connections).toBe(0)
  })

  test('an empty, unavailable or cancelled network observation adds no assertion about connectivity', async () => {
    const lifetime = new AbortController()
    let reads = 0
    const { cell, place } = await withNetwork(async () => {
      if (++reads === 1) return []
      if (reads === 2) throw new Error('Unavailable')
      return new Promise<string[]>(() => {})
    })
    const probe = () => cell.machines.runtimeNote(place, lifetime.signal)
    expect(await probe()).toBeUndefined()
    expect(await probe()).toBeUndefined()
    const pending = probe()
    lifetime.abort()
    expect(await pending).toBeUndefined()
    expect(await probe()).toBeUndefined()
    expect(reads).toBe(3)
  })

  test('a device ignoring cancellation cannot block a worker waiting for optional metadata', async () => {
    const { cell, model } = await withNetwork(() => new Promise<string[]>(() => {}))
    await say(cell, 'carry on')
    await quiet(cell)
    expect(workers(model)).toHaveLength(1)
    expect(told(workers(model)[0]!, 'runtime')).toBe('')
    expect(cell.tickets()[0]?.state).toBe('completed')
  }, 10_000)

  test('a machine the person settled is looked at by an agent once, and again when its folders change or they ask; what is known of it is told to whoever works there', async () => {
    const { model, a, cell, dirs } = await setup('lab')
    const { machines } = cell
    const raw = join(dirs.lab!, 'raw'), runs = join(dirs.lab!, 'runs'), out = join(dirs.lab!, '..', 'out')
    // Nothing is known of a machine until the person settles it, and nobody looks at it; of the cloud's machine nothing is settled.
    expect(cell.described()).toEqual({ lab: { requirements: '', folders: [] } })
    await cell.verify('u1')
    expect(cell.tickets()).toEqual([])
    expect(() => machines.settle('cloud', { requirements: 'x' })).toThrow('云端')
    expect(() => machines.settle('nope', { requirements: 'x' })).toThrow()
    expect(() => machines.settle('lab', { requirements: 'x'.repeat(LIMITS.requirements + 1) })).toThrow('4000')
    expect(() => machines.settle('lab', { folders: [{ path: 'raw', note: '' }] })).toThrow('完整路径')
    expect(() => machines.settle('lab', { folders: [{ path: raw, note: 'x'.repeat(LIMITS.note + 1) }] })).toThrow('200')
    expect(() => machines.settle('lab', { folders: [{ path: raw, note: '' }, { path: raw, note: 'again' }] })).toThrow('一次')
    await expect(cell.settle('lab', { folders: [{ path: '/', note: '', write: true }] }, 'u1')).rejects.toThrow('整块磁盘')
    await expect(cell.settle('nope', { requirements: 'x' }, 'u1')).rejects.toThrow('nope')
    expect(cell.described()).toEqual({ lab: { requirements: '', folders: [] } })

    // The person settles it: folders they point out, one of which agents write in unasked, and what they ask. An agent looks at the machine at once:
    // a conversation of the person's own on that machine, begun for them, whose worker is told how to look, and what they settled.
    model.reply = brain({ ...obedient, assignment: () => [bash('ls raw 2>&1 | head -3; pwd'), words('A Linux box, 8 cores.\n\nraw/ is not there.')] })
    await cell.settle('lab', { folders: [{ path: raw, note: 'the runs', write: false }, { path: out, note: '', write: true }], requirements: 'Never start acquire.exe.' }, 'u1')
    await quiet(cell)
    const [check] = cell.tickets()
    expect(check).toMatchObject({ title: expect.stringContaining('查看设备 lab'), state: 'completed', machine: 'lab', checks: 'lab' })
    const worker = workers(model)[0]!
    expect(told(worker, 'check')).toContain('Looking at this machine for the person')
    expect(told(worker, 'runtime')).toBe('')
    // What it ends its work on is what the look found: it has no tool to report with.
    expect(told(worker, 'check')).toContain('Your final response is what you found.')
    expect(worker.tools).not.toContain('orchestrator_report')
    expect(told(worker, 'check')).toContain(`- ${dirs.lab}: where work starts on this machine, your working directory\n- ${raw}: the runs\n- ${out}\n`)
    expect(told(worker, 'check')).toContain('## What the person asks of whoever works there\n\nNever start acquire.exe.')
    expect(answers(workers(model).at(-1)!)[0]).toContain(dirs.lab!)
    // The chat tells what the look found, under its card: what began it is not the person's own message.
    expect(chat(cell)).toEqual(['reply: A Linux box, 8 cores.\n\nraw/ is not there.'])
    // It works on that machine alone.
    expect(cell.tenant.store.tickets.get(check!.id)!.execution).toMatchObject({ machine: 'lab', folder: dirs.lab, pinned: true })
    // What it found is kept with the machine, and shown beside what the person settled: the folders in one list, each with whether agents write there unasked.
    expect(cell.described().lab).toEqual({ requirements: 'Never start acquire.exe.', settledAt: expect.any(String), found: 'A Linux box, 8 cores.\n\nraw/ is not there.', foundAt: expect.any(String),
      folders: [{ path: raw, note: 'the runs', write: false, inside: dirs.lab }, { path: out, note: '', write: true }], check: { ticket: check!.id, working: false } })
    expect(cell.permits.access('lab')).toEqual({ auto: false, folders: [out] })
    expect(machines.places().find((place) => place.machine === 'lab')).toMatchObject({ requirements: 'Never start acquire.exe.', folders: [{ path: raw, note: 'the runs' }, { path: out, note: '' }], found: expect.stringContaining('raw/ is not there') })
    // Looked at once: looking again begins nothing, and neither does what they ask written anew, nor what they say of a folder, nor another folder to write in, nor one they allowed while a step waited.
    await cell.verify('u1')
    await cell.settle('lab', { requirements: 'Never start acquire.exe. Use the conda environment ms.' }, 'u1')
    await cell.settle('lab', { folders: [{ path: raw, note: 'the runs, by date', write: true }, { path: out, note: '', write: false }] }, 'u1')
    await cell.settle('lab', { folders: [{ path: raw, note: 'the runs', write: true }, { path: out, note: '', write: false }] }, 'u1')
    await cell.permits.set('lab', { folders: [raw, '/srv/scratch'] })
    expect(cell.described().lab!.folders).toEqual([{ path: raw, note: 'the runs', write: true, inside: dirs.lab }, { path: out, note: '', write: false }, { path: '/srv/scratch', note: '', write: true }])
    expect(cell.tickets()).toHaveLength(1)
    // Its folders are other than they were: an agent looks again, and is told what is settled now, not what the first look found.
    model.reply = brain({ ...obedient, assignment: () => [words('A Linux box, 8 cores.\n\nruns/ is there.')] })
    await cell.settle('lab', { folders: [{ path: runs, note: 'the runs', write: false }] }, 'u1')
    await quiet(cell)
    expect(cell.tickets()).toHaveLength(2)
    const again = cell.tickets()[0]!.id
    expect(again).not.toBe(check!.id)
    expect(told(workers(model).at(-1)!, 'check')).toContain(`- ${runs}: the runs\n`)
    expect(told(workers(model).at(-1)!, 'check')).not.toContain(raw)
    expect(told(workers(model).at(-1)!, 'machine')).toBe('')
    expect(cell.described().lab).toMatchObject({ requirements: 'Never start acquire.exe. Use the conda environment ms.', folders: [{ path: runs, note: 'the runs', write: false, inside: dirs.lab }],
      found: 'A Linux box, 8 cores.\n\nruns/ is there.', check: { ticket: again, working: false } })
    // And once more when the person asks.
    model.reply = brain({ ...obedient, assignment: () => [words('A Linux box, 8 cores, as before.')] })
    const third = await cell.check('lab', 'u1')
    await quiet(cell)
    expect([third === again, cell.described().lab!.found]).toEqual([false, 'A Linux box, 8 cores, as before.'])

    // A worker that is given the machine later is told all of it, with its instructions; one on the cloud's machine is not.
    model.reply = brain(obedient)
    const later = await cell.terminal.begin({ id: 'm1', text: 'count the runs', user: 'u1', machine: 'lab' })
    const cloudTicket = await cell.terminal.begin({ id: 'm2', text: 'something else', user: 'u1' })
    await quiet(cell)
    const on = (ticket: string) => workers(model).findLast((asked) => asked.lines[0]!.includes(ticket))!
    expect(told(on(later), 'machine')).toContain('## The machine you work on: lab')
    expect(told(on(later), 'machine')).toContain('What the person asks of whoever works on this machine. It holds as it stands.\n\nNever start acquire.exe. Use the conda environment ms.')
    expect(told(on(later), 'machine')).toContain(`Folders the person pointed out on this machine, with what they say of each:\n\n- ${runs}: the runs\n`)
    expect(told(on(later), 'machine')).toMatch(/What an agent found when it looked at the machine, on \d{4}-\d\d-\d\d: what it is, and what is in those folders\.\n\nA Linux box, 8 cores, as before\./)
    expect(told(on(later), 'check')).toBe('')
    expect(told(on(cloudTicket), 'machine')).toBe('')
    expect(told(on(cloudTicket), 'runtime')).toContain('Python 3 with venv')
    expect(told(on(later), 'runtime')).not.toContain('cloud image')

    // Removed, the machine takes what was known of it along: one of the same name starts with nothing.
    await cell.removeMachine('lab')
    expect(cell.described()).toEqual({})
    expect(machines.settled('lab')).toBeUndefined()
    expect(machines.found('lab')).toBeUndefined()
    expect(a.reported).toEqual([])
  })

  test('a copy between machines carries a file or a folder whole, within its limit, and changes nothing when it is refused', async () => {
    const root = mkdtempSync(join(tmpdir(), 'copy-'))
    closing.push(() => rmSync(root, { recursive: true, force: true }))
    const from = new NodeExecutionEnv({ cwd: join(root, 'from') }), to = new NodeExecutionEnv({ cwd: join(root, 'to') })
    mkdirSync(join(root, 'from', 'run', 'deep'), { recursive: true })
    mkdirSync(join(root, 'to'))
    const big = Buffer.alloc(2 * 1024 * 1024 + 7, 5)
    writeFileSync(join(root, 'from', 'run', 'a.bin'), big)
    writeFileSync(join(root, 'from', 'run', 'deep', 'b.txt'), 'b')
    symlinkSync(join(root, 'from', 'run', 'a.bin'), join(root, 'from', 'run', 'link'))

    // A folder, by a path relative to where work starts: its files land whole, links are left out.
    expect(await copy(from, 'run', to, 'kept/run', CONTEXT)).toEqual({ path: join(root, 'to', 'kept', 'run'), files: 2, bytes: big.length + 1, skipped: 1 })
    expect(readFileSync(join(root, 'to', 'kept', 'run', 'a.bin')).equals(big)).toBe(true)
    expect(readFileSync(join(root, 'to', 'kept', 'run', 'deep', 'b.txt'), 'utf8')).toBe('b')
    expect(readdirSync(join(root, 'to', 'kept', 'run')).sort()).toEqual(['a.bin', 'deep'])
    // A file, to the path it is to have; what was there is replaced.
    writeFileSync(join(root, 'from', 'run', 'deep', 'b.txt'), 'bb')
    expect(await copy(from, join(root, 'from', 'run', 'deep', 'b.txt'), to, 'kept/run/deep/b.txt', CONTEXT)).toMatchObject({ files: 1, bytes: 2, skipped: 0 })
    expect(readFileSync(join(root, 'to', 'kept', 'run', 'deep', 'b.txt'), 'utf8')).toBe('bb')
    // More than a copy carries, or a path that does not fit, is refused before anything is written.
    await expect(copy(from, 'run', to, 'second', CONTEXT, { bytes: 1024, files: 10 })).rejects.toThrow(/more than one copy carries.*at least 1 files/)
    await expect(copy(from, 'run', to, 'third', CONTEXT, { bytes: 1024 ** 3, files: 1 })).rejects.toThrow(NoCopy)
    await expect(copy(from, 'run/deep/b.txt', to, 'kept/run', CONTEXT)).rejects.toThrow('is a directory there already')
    await expect(copy(from, 'missing', to, 'x', CONTEXT)).rejects.toThrow(NoCopy)
    expect(readdirSync(join(root, 'to'))).toEqual(['kept'])
    expect(readdirSync(join(root, 'to', 'kept', 'run', 'deep'))).toEqual(['b.txt'])
    // An existing subdirectory link must not redirect a merge outside the chosen destination.
    mkdirSync(join(root, 'outside'))
    mkdirSync(join(root, 'to', 'merge'))
    symlinkSync(join(root, 'outside'), join(root, 'to', 'merge', 'deep'), 'dir')
    await expect(copy(from, 'run', to, 'merge', CONTEXT)).rejects.toThrow(NoCopy)
    expect(readdirSync(join(root, 'outside'))).toEqual([])
    expect(readdirSync(join(root, 'to', 'merge'))).toEqual(['deep'])
  })
})
