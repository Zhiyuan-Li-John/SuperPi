import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { type AddressInfo, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context'
import { afterEach, describe, expect, test } from 'vitest'
import { Accounts } from '../../src/accounts/accounts.ts'
import { session } from '../../src/project/projects.ts'
import { Pod } from '../../src/cell/pod.ts'
import { Fleet } from '../../src/devices/fleet.ts'
import { DEVICE_PATH, PEER_PATH } from '../../src/devices/hub.ts'
import { serveApp } from '../../src/http.ts'
import { here, scripted } from '../fixtures/model.ts'
import { bash, quiet, tell } from '../fixtures/stage.ts'
import { words } from '../fixtures/brain.ts'

/** The device's program as `npm run build:device` makes it for this system: without it, there is no machine to connect. */
const programs = fileURLToPath(new URL('../../device/bin', import.meta.url))
const system = `${process.platform}-${process.arch}`

/** A port nothing listens on now. */
const freePort = () => new Promise<number>((resolve) => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address() as AddressInfo
    server.close(() => resolve(port))
  })
})

describe.skipIf(!existsSync(join(programs, `superpi-device-${system}`)))('a machine with the device\'s program', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })

  /** Two pods over one data directory, each taking devices on its page's port; a person signed in at the first; and a place that stands for the person's machine. */
  const setup = async (withCloud = false) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'device-')))
    closing.push(() => rmSync(root, { recursive: true, force: true }))
    const data = join(root, 'data'), web = join(root, 'web'), there = join(root, 'there'), work = join(there, 'work')
    for (const dir of [web, there]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(web, 'index.html'), '<title>page</title>')
    const model = scripted()
    let disconnect: (() => void) | undefined
    const names = ['pod-0', 'pod-1'], apps = new Map<string, string>(), fleets: Fleet[] = [], pods: Pod[] = []
    // A package names the port before the page listens on it.
    const ports = await Promise.all(names.map(() => freePort()))
    const device = (at: number) => `ws://127.0.0.1:${ports[at]}${DEVICE_PATH}`
    for (const [at, name] of names.entries()) {
      const fleet = new Fleet({ root: data, pod: name, programs, url: device(at), peer: (other) => `ws://127.0.0.1:${ports[names.indexOf(other)]}${PEER_PATH}` })
      const pod = new Pod({ name, root: data, models: model.models, minds: model.minds, peers: names, hibernate: 3_600_000, fleet,
        ...(withCloud ? {
          cloud: { host: 'cloud.test', port: 22, user: 'user', key: join(root, 'cloud.key'), hostKey: 'ssh-ed25519 AAAA', folder: join(root, 'cloud', 'workspace') },
          connect: (machine, cwd) => machine.name === 'cloud' ? here(machine, cwd) : undefined,
        } : {}) })
      const accounts = Accounts.open(join(data, 'accounts.sqlite'))
      const app = await serveApp(pod, { web, accounts, sms: async () => {}, host: '127.0.0.1', port: ports[at]!, peer: (to) => apps.get(to)!,
        upgrade: (request, socket, head) => {
          if (request.url === DEVICE_PATH) disconnect = () => socket.destroy()
          return fleet.hub.upgrade(request, socket, head)
        }, install: fleet.taken.bind(fleet) })
      apps.set(name, `http://127.0.0.1:${app.port}`)
      fleets.push(fleet)
      pods.push(pod)
      // As the process ends: the devices' connections go before the server can close.
      closing.push(() => app.close(), () => fleet.close(), () => pod.close(), () => accounts.close())
    }
    const accounts = Accounts.open(join(data, 'accounts.sqlite'))
    closing.push(() => accounts.close())
    /** A person's browser, signed in. */
    const browser = async (at = 0) => {
      const person = accounts.add(`138${String(accounts.people().length + 1).padStart(8, '0')}`)
      const cookie = accounts.signIns.cookie(accounts.signIns.issue(person.id, 'a test', 'browser').token, false).split(';')[0]!
      const call = (path: string, method = 'GET', body?: unknown, pod = at) => fetch(`${apps.get(names[pod]!)}${path}`, { method, headers: { cookie },
        ...(body === undefined ? {} : { body: body instanceof Uint8Array ? body : JSON.stringify(body) }) })
      const json = async (path: string, method = 'GET', body?: unknown, pod = at) => {
        const response = await call(path, method, body, pod)
        return [response.status, await response.json() as Record<string, any>] as const
      }
      return { tenant: person.id, call, json, devices: async () => (await json('/api/machines'))[1].devices as Record<string, any>[] }
    }
    /** Runs the program of an unpacked package, as the installed service does, until the test is over or it is stopped. */
    const run = (dir: string, home = there) => {
      // Its home is the place that stands for the machine: where it makes the folder work starts in.
      const child: ChildProcess = spawn(join(dir, 'superpi-device'), ['run'], { stdio: 'ignore', env: { ...process.env, HOME: home } })
      const ended = new Promise<void>((resolve) => child.once('exit', () => resolve()))
      const stop = async () => {
        child.kill()
        await ended
      }
      closing.push(stop)
      return { stop, pause: () => child.kill('SIGSTOP'), resume: () => child.kill('SIGCONT'),
        log: () => (existsSync(join(dir, 'device.log')) ? readFileSync(join(dir, 'device.log'), 'utf8') : '') }
    }
    const client = async (ann: Awaited<ReturnType<typeof browser>>, name: string) => {
      await ann.json('/api/devices', 'POST', { name })
      const offer = (await ann.json(`/api/devices/${name}/offer`, 'POST'))[1].install
      const home = join(there, name), dir = join(home, 'device')
      mkdirSync(dir, { recursive: true })
      cpSync(join(programs, `superpi-device-${system}`), join(dir, 'superpi-device'))
      writeFileSync(join(dir, 'device.json'), await (await fetch(`${offer}/device.json`)).text(), { mode: 0o600 })
      return () => run(dir, home)
    }
    return { root, data, there, work, names, fleets, pods, device, browser, run, client, model, disconnect: () => disconnect!() }
  }

  test('a link lost after a write leaves the outcome uncertain and the same ticket can read the receipt on reconnect', async () => {
    const { there, pods, browser, run, model, disconnect } = await setup()
    const ann = await browser()
    await ann.json('/api/devices', 'POST', { name: 'lab' })
    const offer = (await ann.json('/api/devices/lab/offer', 'POST'))[1].install
    const dir = join(there, 'device')
    mkdirSync(dir)
    cpSync(join(programs, `superpi-device-${system}`), join(dir, 'superpi-device'))
    writeFileSync(join(dir, 'device.json'), await (await fetch(`${offer}/device.json`)).text(), { mode: 0o600 })
    run(dir)
    const online = () => expect.poll(async () => (await ann.devices())[0]?.online, { timeout: 25_000, interval: 50 })
    await online().toBe(true)
    const cell = pods[0]!.loaded(ann.tenant)!
    const receipt = join(there, 'sciencelab', 'receipt.txt')
    const actions = [
      bash('echo committed >> receipt.txt; sleep 20'),
      { calls: [{ name: 'ask_human', args: { question: 'Check the receipt?' } }] },
      bash('cat receipt.txt'), words('checked'),
    ]
    model.reply = () => actions.shift() ?? words('unexpected')
    const ticket = await cell.terminal.begin({ id: 'initial', user: 'u1', machine: 'lab', text: 'Record once' })
    await expect.poll(() => existsSync(receipt) && readFileSync(receipt, 'utf8'), { timeout: 15_000, interval: 30 }).toBe('committed\n')
    disconnect()
    await online().toBe(false)
    await quiet(cell)
    expect(cell.tickets()[0]?.question).toBe('Check the receipt?')
    await online().toBe(true)
    await tell(cell, ticket, 'Check it.')
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ id: ticket, state: 'completed', summary: 'checked' }])
    expect(readFileSync(receipt, 'utf8')).toBe('committed\n')
    const worker = model.asked.filter(a => a.system.includes('SuperPi Worker'))
    expect(worker.at(-1)?.lines.at(-1)).toContain('committed')
    expect(worker[1]?.lines.at(-1)).toContain('connection lost')
    expect(worker[1]?.lines.at(-1)).toContain('may have changed')
  }, 60_000)

  test('a project resumes an approval on its original device while personal work goes on elsewhere, then loses access on deselection', async () => {
    const { there, pods, browser, client, model } = await setup(true)
    const ann = await browser(), start = await client(ann, 'east'), other = await client(ann, 'west')
    const first = await pods[0]!.cell(ann.tenant), east = start()
    other()
    const wait = { timeout: 15_000, interval: 50 }
    for (const name of ['east', 'west']) await expect.poll(() => first.machines.reachable(name), wait).toBe(true)
    const project = await first.projects.create('study'), key = session(project.id)
    await first.projects.give(project.id, ['east', 'west'])
    const team = await first.projects.team(project.id)
    await team.enroll('collector', 'Record a count.', 'east')
    const target = join(there, 'east', 'receipt')
    const projectSteps = [bash(`echo sample >> ${target}`), words('recorded')]
    const personalSteps = [bash('echo independent > ticket.txt'), words('checked')]
    model.reply = a => (a.system.includes('You are collector,') ? projectSteps : personalSteps).shift() ?? words('done')
    const msg = { id: 'record', text: 'record', to: 'collector' }
    const original = await first.projects.say(project.id, msg)
    await expect.poll(() => first.permits.asks(key), wait).toHaveLength(1)
    const approval = first.permits.asks(key)[0]!
    await east.stop()
    await expect.poll(() => first.machines.reachable('east'), wait).toBe(false)
    await pods[0]!.close()
    const cell = await pods[1]!.cell(ann.tenant)
    await expect.poll(() => cell.permits.asks(key), wait).toEqual([approval])
    await expect(cell.permits.decide(key, approval.id, 'once')).rejects.toThrow('未连接')
    const ticket = await cell.terminal.begin({ id: 'west', user: 'u', machine: 'west', text: 'independent' })
    await expect.poll(() => cell.tickets().find(t => t.id === ticket)?.summary, wait).toBe('checked')
    expect(readFileSync(join(there, 'west', 'sciencelab', 'ticket.txt'), 'utf8')).toBe('independent\n')
    expect(existsSync(target)).toBe(false)
    start()
    await expect.poll(() => cell.machines.reachable('east'), wait).toBe(true)
    await cell.permits.decide(key, approval.id, 'once')
    await quiet(cell)
    expect(await cell.projects.say(project.id, msg)).toBe(original)
    await expect(cell.permits.decide(key, approval.id, 'once')).rejects.toThrow()
    expect(readFileSync(target, 'utf8')).toBe('sample\n')
    await cell.projects.give(project.id, ['west'])
    await expect(cell.projects.say(project.id, { ...msg, id: 'again' })).rejects.toThrow('授权')
    expect(cell.usage.today().models.reduce((n, m) => n + m.calls, 0)).toBe(model.thought.length)
  }, 60_000)

  test('a project member disconnected after a write can verify the receipt on its own station without repeating the command', async () => {
    const { pods, browser, client, model, disconnect } = await setup(true)
    const ann = await browser(), start = await client(ann, 'lab'), cell = await pods[0]!.cell(ann.tenant)
    start()
    const wait = { timeout: 25_000, interval: 50 }
    await expect.poll(() => cell.machines.reachable('lab'), wait).toBe(true)
    const project = await cell.projects.create('study')
    await cell.projects.give(project.id, ['lab'])
    const team = await cell.projects.team(project.id)
    await team.enroll('runner', 'Run experiments.', 'lab')
    const receipt = join(team.where('runner')!.folder, 'receipt.txt')
    const steps = [bash('echo committed >> receipt.txt; sleep 20'), words('uncertain'), bash('cat receipt.txt'), words('verified')]
    model.reply = () => steps.shift() ?? words('unexpected')
    const msg = { id: 'write', text: 'write', to: 'runner' }
    const original = await cell.projects.say(project.id, msg)
    await expect.poll(() => existsSync(receipt) && readFileSync(receipt, 'utf8'), wait).toBe('committed\n')
    disconnect()
    await expect.poll(() => cell.machines.reachable('lab'), wait).toBe(false)
    await quiet(cell)
    expect(model.asked.at(-1)?.lines.at(-1)).toContain('may have changed')
    await expect.poll(() => cell.machines.reachable('lab'), wait).toBe(true)
    expect(await cell.projects.say(project.id, msg)).toBe(original)
    await cell.projects.say(project.id, { ...msg, id: 'check', text: 'verify' })
    await quiet(cell)
    expect(model.asked.at(-1)?.lines.at(-1)).toContain('committed')
    expect(readFileSync(receipt, 'utf8')).toBe('committed\n')
  }, 60_000)

  test.each(process.platform === 'win32' ? ['disconnected'] : ['disconnected', 'silent'])('a scheduled check waits for its %s device, reads a late receipt and submits only once', async mode => {
    const { pods, browser, client, model } = await setup(true)
    const ann = await browser(), start = await client(ann, 'lab'), first = start()
    const cell = await pods[0]!.cell(ann.tenant)
    const link = (online: boolean) => expect.poll(() => cell.machines.reachable('lab'), { timeout: 15_000, interval: 50 }).toBe(online)
    await link(true)
    const project = await cell.projects.create('independent instrument')
    await cell.projects.give(project.id, ['lab'])
    const team = await cell.projects.team(project.id)
    await team.enroll('runner', 'Collect receipts.', 'lab')
    const folder = team.where('runner')!.folder
    const steps = [bash('echo submitted >> submits'),
      { calls: [{ name: 'wait', args: { seconds: 2, job: 'instrument-30' } }] },
      { calls: [{ name: 'read', args: { path: 'receipt' } }] }, words('checked')]
    model.reply = () => steps.shift() ?? words('unexpected')
    await cell.projects.say(project.id, { id: 'start', text: 'run', to: 'runner' })
    const current = () => team.view().nodes.t1?.checkpoint
    await expect.poll(() => current()?.job).toBe('instrument-30')
    const code = `receipt-${Date.now()}`
    try {
      if (mode === 'silent') expect(first.pause()).toBe(true)
      else {
        await first.stop()
        await link(false)
      }
      await expect.poll(() => current()?.reconnectUntil, { timeout: 9000 }).toBeDefined()
      // A sleeping laptop can still look connected until its heartbeat expires.
      expect(cell.machines.connected('lab')).toBe(mode === 'silent')
      expect(model.asked).toHaveLength(2)
      writeFileSync(join(folder, 'receipt'), code)
    } finally {
      if (mode === 'silent') first.resume()
    }
    if (mode === 'disconnected') start()
    await link(true)
    await quiet(cell)
    expect(model.asked.at(-1)?.lines.at(-1)).toContain(code)
    expect(current()?.reconnectUntil).toBeUndefined()
    expect(readFileSync(join(folder, 'submits'), 'utf8')).toBe('submitted\n')
  }, 60_000)

  test('an approval stays on the disconnected device through takeover while another device keeps working', async () => {
    const { there, pods, browser, client, model } = await setup()
    const ann = await browser()
    const start = await client(ann, 'east'), other = await client(ann, 'west')
    const first = await pods[0]!.cell(ann.tenant)
    const wait = { timeout: 15_000, interval: 50 }
    const east = start()
    other()
    await expect.poll(() => first.machines.reachable('east'), wait).toBe(true)
    await expect.poll(() => first.machines.reachable('west'), wait).toBe(true)
    const receipt = join(there, 'east', 'receipt')
    const eastActions = [
      bash(`pwd >> observed; echo east >> ${receipt}; sleep 20`),
      { calls: [{ name: 'ask_human', args: { question: 'Read the receipt?' } }] },
      bash(`cat ${receipt}`), words('east done'),
    ]
    const westActions = [bash('echo west >> receipt; cat receipt'), words('west done')]
    model.reply = ({ lines }) => (lines[0]?.includes('West receipt') ? westActions : eastActions).shift() ?? words('unexpected')
    const ticket = await first.terminal.begin({ id: 'east', user: 'u', machine: 'east', text: 'East receipt' })
    await expect.poll(() => first.permits.asks(ticket), wait).toHaveLength(1)
    const [ask] = first.permits.asks(ticket)
    expect(ask).toMatchObject({ machine: 'east', paths: [receipt] })
    await east.stop()
    await expect.poll(() => first.machines.reachable('east'), wait).toBe(false)
    await pods[0]!.close()
    const cell = await pods[1]!.cell(ann.tenant)
    const west = await cell.terminal.begin({ id: 'west', user: 'u', machine: 'west', text: 'West receipt' })
    const state = (id: string) => cell.tickets().find(t => t.id === id)
    await expect.poll(() => state(west)?.summary, wait).toBe('west done')
    expect(readFileSync(join(there, 'west', 'sciencelab', 'receipt'), 'utf8')).toBe('west\n')
    expect(cell.permits.asks(ticket)).toEqual([ask])
    await expect(cell.permits.decide(ticket, ask!.id, 'once')).rejects.toThrow('未连接')
    expect(cell.permits.asks(ticket)).toEqual([ask])
    expect(existsSync(receipt)).toBe(false)
    const again = start()
    await expect.poll(() => cell.machines.reachable('east'), wait).toBe(true)
    await expect.poll(() => cell.permits.asks(ticket), wait).toMatchObject([{ id: ask!.id, machine: 'east', paths: [receipt] }])
    expect(existsSync(receipt)).toBe(false)
    await cell.permits.decide(ticket, ask!.id, 'once')
    await expect.poll(() => existsSync(receipt) && readFileSync(receipt, 'utf8'), wait).toBe('east\n')
    await again.stop()
    await expect.poll(() => state(ticket)?.question, wait).toBe('Read the receipt?')
    await expect(cell.permits.decide(ticket, ask!.id, 'once')).rejects.toThrow('已经处理')
    start()
    await expect.poll(() => cell.machines.reachable('east'), wait).toBe(true)
    await tell(cell, ticket, 'Read it')
    await quiet(cell)
    expect(state(ticket)).toMatchObject({ state: 'completed', summary: 'east done' })
    expect(model.asked.at(-1)?.lines.at(-1)).toContain('east')
    expect(readFileSync(receipt, 'utf8')).toBe('east\n')
    const eastFolder = join(there, 'east', 'sciencelab')
    expect(readFileSync(join(eastFolder, 'observed'), 'utf8')).toBe(eastFolder + '\n')
    expect(existsSync(join(there, 'west', 'sciencelab', 'observed'))).toBe(false)
    expect(readFileSync(join(there, 'west', 'sciencelab', 'receipt'), 'utf8')).toBe('west\n')
    expect(cell.permits.access('east')).toEqual({ auto: false, folders: [] })
  }, 60_000)

  test('becomes the person\'s machine once its package is run there: agents work on it, through whichever pod it reached, until it is removed', async () => {
    const { root, there, work, names, fleets, pods, device, browser, run } = await setup()
    const ann = await browser(), bob = await browser()
    expect((await ann.json('/api/machines'))[1]).toEqual({ devices: [], systems: expect.arrayContaining([system]), cloud: false, limits: { requirements: 4000, folders: 50, note: 200 }, access: { auto: false, devices: {} } })

    // A device is a name, one of the person's own: where work starts there is settled once the machine connected.
    const add = (body: unknown) => ann.json('/api/devices', 'POST', body)
    expect(await add({ name: 'Lab PC' })).toEqual([409, { error: expect.stringContaining('名称') }])
    expect(await add({ name: 'cloud' })).toEqual([409, { error: expect.stringContaining('云端') }])
    expect(await add({ name: 'lab' })).toEqual([200, { devices: [{ name: 'lab', bound: false, online: false, seen: 0, requirements: '', folders: [] }] }])
    expect(await add({ name: 'lab' })).toEqual([409, { error: expect.stringContaining('已经有') }])
    // Nobody works there before a machine connected, and nobody else sees it.
    expect((await ann.json('/api/machines/lab/test', 'POST'))[1]).toEqual({ error: expect.stringContaining('还没有安装') })
    expect((await ann.json('/api/machines/lab/folders'))[1]).toEqual({ error: expect.stringContaining('还没有安装') })
    expect([await bob.devices(), (await bob.json('/api/devices/lab', 'DELETE'))[0], (await bob.json('/api/devices/lab/offer', 'POST'))[0]]).toEqual([[], 404, 409])

    // What a machine takes to become the device is at an address with a code in it, which whoever has the address is given without a sign-in:
    // a script for macOS and Linux, which takes the program for the machine's system and puts the settings beside it; the package for Windows.
    const id = fleets[0]!.store.get(ann.tenant, 'lab')!.id
    const before = (await ann.json('/api/devices/lab/offer', 'POST'))[1].install as string, install = (await ann.json('/api/devices/lab/offer', 'POST'))[1].install as string
    expect(install).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/device\/install\/[\w-]{32}$/)
    const take = async (what = '', from = install) => { const answer = await fetch(`${from}${what}`); return { status: answer.status, type: answer.headers.get('content-type'), bytes: Buffer.from(await answer.arrayBuffer()) } }
    const script = await take(), settings = JSON.parse((await take('/device.json')).bytes.toString()) as Record<string, string>
    expect(settings).toEqual({ server: device(0), pin: expect.stringMatching(/^[0-9a-f]{64}$/), device: id, code: install.split('/').pop(), name: 'lab' })
    expect([script.status, script.type]).toEqual([200, 'text/x-shellscript; charset=utf-8'])
    expect(script.bytes.toString()).toContain(`curl -fsSL "${install}/$os-$arch" -o "$dir/superpi-device"`)
    expect(script.bytes.toString()).toContain(`${JSON.stringify(settings, null, 2)}\nSETTINGS\n  "$dir/superpi-device" install\n}\nmain\n`)
    execFileSync('sh', ['-n'], { input: script.bytes })
    const binary = await take(`/${system}`)
    expect(binary.bytes.equals(readFileSync(join(programs, `superpi-device-${system}`)))).toBe(true)
    if (existsSync(join(programs, 'superpi-device-windows-x64.exe'))) {
      writeFileSync(join(there, 'windows.zip'), (await take('/windows.zip')).bytes)
      const listed = execFileSync('unzip', ['-Z1', 'windows.zip'], { cwd: there }).toString().trim().split('\n')
      expect(listed).toEqual(expect.arrayContaining(['superpi-device-lab/superpi-device-x64.exe', 'superpi-device-lab/device.json', 'superpi-device-lab/install.cmd']))
      expect(execFileSync('unzip', ['-p', 'windows.zip', 'superpi-device-lab/install.cmd'], { cwd: there }).toString()).toContain('copy /y "superpi-device-%arch%.exe" "superpi-device.exe"')
    }
    // Nothing else is there; a code that was never made, and the one a fresh one voided, give nothing but a script that says so.
    expect([(await take('/plan9-x64')).status, (await take('/windows-x64')).status, (await take('/../../api/health')).status]).toEqual([404, 404, 404])
    for (const none of [install.replace(/[\w-]{32}$/, 'A'.repeat(32)), before]) {
      expect((await take('', none)).bytes.toString()).toMatch(/已经失效[^]*exit 1/)
      expect([(await take('/device.json', none)).status, (await take(`/${system}`, none)).status]).toEqual([404, 404])
    }
    const dir = join(there, 'superpi-device-lab')
    mkdirSync(dir)
    writeFileSync(join(dir, 'superpi-device'), binary.bytes, { mode: 0o755 })
    writeFileSync(join(dir, 'device.json'), `${JSON.stringify(settings)}\n`, { mode: 0o600 })
    cpSync(dir, join(there, 'copy'), { recursive: true })

    // Run there, it connects: the code is used up, the key it made stays on the machine, and the daemon arrived. Work starts in the folder the program made.
    let program = run(dir)
    await expect.poll(async () => (await ann.devices())[0], { timeout: 20_000 }).toMatchObject({ name: 'lab', bound: true, online: true, system, folder: join(there, 'sciencelab'), host: expect.any(String) })
    expect(JSON.parse(readFileSync(join(dir, 'device.json'), 'utf8'))).toEqual({ ...settings, code: undefined })
    expect(statSync(join(dir, 'device.key')).mode & 0o777).toBe(0o600)
    expect(JSON.stringify(await ann.json('/api/machines'))).not.toContain(settings.code)
    expect((await take()).bytes.toString()).toContain('已经失效')
    expect(await ann.json('/api/machines/lab/test', 'POST')).toEqual([200, { info: { platform: process.platform, arch: process.arch, home: expect.any(String) } }])

    // The person chooses where work starts among the folders the machine has, or makes one there; what was in the first one stays.
    expect(await ann.json('/api/machines/lab/folders')).toEqual([200, { path: there, parent: root, folders: ['copy', 'sciencelab', 'superpi-device-lab'], more: false, home: there }])
    expect(await ann.json(`/api/machines/lab/folders?path=${encodeURIComponent('~/sciencelab')}`)).toEqual([200, { path: join(there, 'sciencelab'), parent: there, folders: [], more: false, home: there }])
    expect(await ann.json(`/api/machines/lab/folders?path=${encodeURIComponent(join(there, 'nope'))}`)).toEqual([409, { error: expect.stringContaining('打不开') }])
    expect(await ann.json('/api/machines/lab/folders', 'POST', { within: there, name: 'a/b' })).toEqual([409, { error: expect.stringContaining('斜杠') }])
    expect(await ann.json('/api/machines/lab/folders', 'POST', { within: there, name: 'work' })).toEqual([200, { path: work, parent: there, folders: [], more: false, home: there }])
    expect(await ann.json('/api/machines/lab/settings', 'PUT', { folder: 'work' })).toEqual([409, { error: expect.stringContaining('完整路径') }])
    expect(await ann.json('/api/machines/lab/settings', 'PUT', { folder: '/' })).toEqual([409, { error: expect.stringContaining('整块磁盘') }])
    expect((await ann.json('/api/machines/lab/settings', 'PUT', { folder: join(work, 'deep', 'er') }))[1].devices[0]).toMatchObject({ folder: join(work, 'deep', 'er') })
    expect(existsSync(join(work, 'deep', 'er'))).toBe(true)
    expect((await ann.json('/api/machines/lab/settings', 'PUT', { folder: work }))[1].devices[0]).toMatchObject({ folder: work, folders: [], requirements: '' })
    expect((await ann.devices())[0]).not.toHaveProperty('settledAt')
    expect((await bob.json('/api/machines/lab/folders'))[0]).toBe(409)

    // It is a machine like any other: files are written there, what was made there is read back whole, and commands run there.
    const { machines, files } = pods[0]!.loaded(ann.tenant)!, lab = { machine: 'lab', folder: work }
    expect(machines.places()).toEqual([{ ...lab, about: expect.stringContaining('connected now') }])
    const big = Buffer.alloc(2 * 1024 * 1024 + 5, 7)
    expect(await machines.at(lab).writeFile(join(work, 'data.bin'), big, CONTEXT)).toMatchObject({ ok: true })
    expect(readFileSync(join(work, 'data.bin')).equals(big)).toBe(true)
    const made = await files.made(lab, 'data.bin'), read: Uint8Array[] = []
    for (let offset = 0; offset < made.size; offset += read.at(-1)!.length) read.push(await made.read(offset, made.size - offset))
    await made.close()
    expect([made.name, Buffer.concat(read).equals(big)]).toEqual(['data.bin', true])
    expect(await machines.at(lab).exec('echo $((6 * 7)) > answer.txt; pwd >> answer.txt', undefined, CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } })
    expect(readFileSync(join(work, 'answer.txt'), 'utf8')).toBe(`42\n${work}\n`)
    expect(await machines.reachable('lab')).toBe(true)
    // Another person has no way to it.
    expect([await bob.devices(), (await bob.json('/api/machines/lab/test', 'POST'))[0]]).toEqual([[], 409])

    // The program talks to the service the package came from, and to nothing else that answers at its address.
    cpSync(join(there, 'copy'), join(there, 'astray'), { recursive: true })
    writeFileSync(join(there, 'astray', 'device.json'), JSON.stringify({ ...settings, pin: settings.pin!.replace(/./g, (digit) => (digit === '0' ? '1' : '0')) }))
    const astray = run(join(there, 'astray'))
    await expect.poll(() => astray.log(), { timeout: 10_000 }).toContain('this is not the server the package came from')
    await astray.stop()
    expect(JSON.parse(readFileSync(join(there, 'astray', 'device.json'), 'utf8')).code).toBe(settings.code)
    // A copy of the package on another machine is refused: the code was used.
    const copy = run(join(there, 'copy'))
    await expect.poll(() => copy.log(), { timeout: 10_000 }).toContain('refused: 这次安装已经用过')
    await copy.stop()
    expect((await ann.devices())[0]).toMatchObject({ online: true })

    // The machine goes off: the device is still the person's, and work for it waits.
    await program.stop()
    await expect.poll(async () => (await ann.devices())[0]?.online).toBe(false)
    expect(await machines.reachable('lab')).toBe(false)
    expect(await ann.json('/api/machines/lab/test', 'POST')).toEqual([409, { error: expect.stringContaining('没有连接') }])
    expect(await machines.at(lab).exec('true', undefined, CONTEXT).then((result) => (result.ok ? 'ran' : result.error.message), (error: Error) => error.message)).toContain('Device lab is not connected')
    // It comes back and reaches the other pod, with its key alone: the pod the person's work is on finds it there.
    writeFileSync(join(dir, 'device.json'), JSON.stringify({ ...settings, code: undefined, server: device(1) }))
    program = run(dir)
    await expect.poll(async () => (await ann.devices())[0]?.online, { timeout: 20_000 }).toBe(true)
    expect(fleets[0]!.store.find(id)?.pod).toBe(names[1])
    const listed = await machines.at(lab).listDir(work, CONTEXT)
    expect(listed.ok && listed.value.map((entry) => entry.name).sort()).toEqual(['answer.txt', 'data.bin', 'deep'])
    expect(await machines.at(lab).exec('rm data.bin', undefined, CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } })
    expect(existsSync(join(work, 'data.bin'))).toBe(false)

    // Removed, it is nobody's machine: nothing is asked of it, and what is installed there is refused.
    expect(await ann.json('/api/devices/lab', 'DELETE')).toEqual([200, { devices: [] }])
    expect(machines.places()).toEqual([])
    await program.stop()
    program = run(dir)
    await expect.poll(() => program.log(), { timeout: 10_000 }).toContain('refused: 服务器上没有这台设备')
  }, 60_000)
})
