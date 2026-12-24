import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT as CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { type Connection, nodePlatform, RemoteError, RemoteExecutionEnv, sshConnection } from '@earendil-works/pi-env'
import type { Fleet } from '../devices/fleet.ts'
import type { Device } from '../devices/store.ts'
import { Refused as Refusal } from './tools.ts'
import { type Home, write, written, writtenAt } from './home.ts'
import { isRooted, joinPath, type Location, type Place } from './locations.ts'

/** A machine agents work on, as what stands in for the way to it in tests is told of it: its name, and the directory work starts in there. */
export type Machine = { name: string; folder: string }

/**
 * The service's own machine for people's work: execution pods, which the service's pods reach by ssh inside the
 * deployment, with the service's key. A session there is shut into the sandbox of the person it works for, whose
 * directory it sees as its home.
 */
export type Cloud = {
  host: string
  port: number
  user: string
  /** The file that holds the service's private key for the execution pods. */
  key: string
  /** The execution pods' public host key, as `ssh-ed25519 AAAA…`: ssh connects to nothing else. */
  hostKey: string
  /** The directory work starts in, inside a person's sandbox. */
  folder: string
  /** Optional description of the cloud execution node's environment (overrides the default Linux container note). */
  note?: string
}

/** The name of the cloud's machine among a person's machines, which none of their own can have. */
export const CLOUD = 'cloud'

/** Characters of what is known of a machine that an agent is told when it looks all the machines up. */
const ABOUT = 200
/** Folders of a folder that the person is shown at once when they choose one on a device. */
const SHOWN = 500

/**
 * What is kept of a machine of the person's, at most: the bytes of what they ask of whoever works there, and of what a
 * look at the machine found, both of which agents are told whole; the folders they point out, and the characters of
 * what they say of one.
 */
export const LIMITS = { requirements: 4000, found: 6000, folders: 50, note: 200 }

/** A folder of a machine that the person pointed out, with what they say is in it. */
export type Noted = { path: string; note: string }
/**
 * What the person settled of a machine of theirs once it connected: the folders they pointed out there beside the one
 * work starts in, and what they ask of whoever works there.
 */
export type Settled = { folders: Noted[]; requirements: string }
/** A folder of a device as the person chooses one: where it really is, the folder it is in, its folders by name, and the home of who agents work as there. */
export type Browsed = { path: string; parent?: string; folders: string[]; more: boolean; home: string }

/**
 * What agents are told of a machine of the person's beyond where it is: what the person asks of whoever works there,
 * the folders they pointed out, and what an agent found when it looked at the machine. Nothing for a machine of which
 * nothing is known yet.
 */
export function notesOf(place: Place): string | undefined {
  const lines = [...(place.requirements?.trim() ? ['What the person asks of whoever works on this machine. It holds as it stands.', '', place.requirements.trim(), ''] : []),
    ...(place.folders?.length ? ['Folders the person pointed out on this machine, with what they say of each:', '', ...place.folders.map(({ path, note }) => `- ${path}${note ? `: ${note}` : ''}`), ''] : []),
    ...(place.found?.trim() ? [`What an agent found when it looked at the machine${place.foundAt ? `, on ${place.foundAt.slice(0, 10)}` : ''}: what it is, and what is in those folders.`, '', place.found.trim()] : [])]
  return lines.length ? lines.join('\n').trim() : undefined
}

export type MachinesOptions = {
  /** The tenant, which names its environments apart from every other tenant's. */
  tenant: string
  /** The service's own machine, where work goes that names no machine of the person's. */
  cloud?: Cloud
  /** The deployment's devices, where it takes them: the person's own machines, which connect to the service. */
  fleet?: Pick<Fleet, 'store' | 'systems' | 'offer' | 'connection'>
  /** In place of the way to a machine, for tests: the environment of a directory on it. */
  connect?: (machine: Machine, folder: string) => ExecutionEnv | undefined
}

const NAME = /^[a-z0-9][a-z0-9-]{0,30}$/
/** A machine agents work on: the cloud's, or a device of the person's. */
type Reach = { device: Device } | { device?: undefined }

/**
 * The machines a tenant's agents work on. As p2's `Execution` does for a session: one connection for each machine,
 * made at the first use and shared by every agent that works there, and one environment for each directory.
 *
 * Where the service has a machine of its own, every person has it as `cloud`, which is there without being added: as
 * "this device" is in p3, it is where work goes that names no other.
 *
 * A machine of the person's own is a device: the service never reaches it, it connects to the service, with the
 * program the person installed on it, and the service holds nothing that lets it in there. Nothing of a device is kept
 * here but what is written of it: the deployment's pods share the devices, since a device connects to whichever pod it
 * reaches. Agents work on it as on the cloud's machine, through the same daemon.
 *
 * What is written of a device comes after it connected, when the machine itself tells what is there: the person chooses
 * the folder work starts in and points out others, among the folders the machine really has, and says what they ask of
 * whoever works there; what the machine is, an agent finds out by looking.
 */
export class Machines {
  readonly #home: Home
  readonly #options: MachinesOptions
  readonly #connections = new Map<string, Connection>()
  /** The environments by machine and directory. */
  readonly #envs = new Map<string, ExecutionEnv>()
  /** The cloud's machine, where the service has one for this person. */
  readonly #cloud: Cloud | undefined

  constructor(home: Home, options: MachinesOptions) {
    this.#home = home
    this.#options = options
    // The execution pods take the person a session works for from what ssh sends them, and that person's directory is named by it.
    const cloud = this.#cloud = /^[0-9a-f-]{36}$/.test(options.tenant) ? options.cloud : undefined
    if (!cloud) return
    // ssh reads these and nothing the pod's user has: whom the session is for, and the one key the execution pods are known by, which the deployment made for them.
    writeFileSync(home.sshConfig, `Host ${cloud.host}\n  SetEnv SUPERPI_TENANT=${options.tenant}\n`, { mode: 0o600 })
    writeFileSync(home.knownHosts, `super-pi-${CLOUD} ${cloud.hostKey}\n`, { mode: 0o600 })
  }

  /** Where work goes that names no machine: the cloud's machine, or without one the first device that connected. */
  get main(): Location | undefined {
    return this.places()[0]
  }

  /** The person's devices: the machines of theirs that connect to the service. */
  devices(): Device[] {
    return this.#options.fleet?.store.list(this.#options.tenant) ?? []
  }

  binding(name: string): string | undefined {
    return this.#options.fleet?.store.binding(this.#options.tenant, name)
  }

  /** The systems a machine can be made a device on. */
  systems(): string[] {
    return this.#options.fleet?.systems() ?? []
  }

  /** Adds a device: a name for a machine that is to connect. What makes it a machine is its program, installed there. */
  addDevice(name: string): Device {
    const fleet = this.#fleet()
    this.#free(name)
    const device = fleet.store.add(this.#options.tenant, name)
    // A name that was a device's before starts with nothing written of it.
    this.#unwrite(name)
    return device
  }

  /** What the person settled of a machine of theirs, and when its folders were last other than before; nothing before they settled it. */
  settled(name: string): (Settled & { at: string }) | undefined {
    const kept = written(this.#note(name))
    return kept ? JSON.parse(kept) as Settled & { at: string } : undefined
  }

  /**
   * Keeps what the person settles of a machine of theirs: the folders they point out there, each by its full path with
   * what they say of it, and what they ask of whoever works there. What is not given stays as it was. `anew` says that
   * the folder work starts in changed with it.
   * @throws Refused for the cloud's machine, a machine there is none of, a folder that is no full path, and more than is kept.
   */
  settle(name: string, change: Partial<Settled>, anew = false): void {
    if (name === CLOUD) throw new Refusal('云端环境没有可设置的')
    this.#device(name)
    const before = this.settled(name), requirements = change.requirements?.trim() ?? before?.requirements ?? ''
    if (Buffer.byteLength(requirements) > LIMITS.requirements) throw new Refusal(`要求最多 ${LIMITS.requirements} 字节（大约 ${Math.floor(LIMITS.requirements / 3000)} 千个汉字）`)
    const folders = change.folders?.map(({ path, note }) => ({ path: path.trim(), note: note.trim() })) ?? before?.folders ?? []
    if (folders.length > LIMITS.folders) throw new Refusal(`一台设备最多指出 ${LIMITS.folders} 个目录`)
    if (folders.some(({ path }) => !isRooted(path))) throw new Refusal('目录要用这台电脑上的完整路径')
    if (folders.some(({ note }) => note.length > LIMITS.note)) throw new Refusal(`目录的说明最多 ${LIMITS.note} 个字`)
    if (new Set(folders.map(({ path }) => path)).size < folders.length) throw new Refusal('同一个目录只能指出一次')
    // The same folders are as old as they were, and as looked at: what the person says of one is theirs to say, and nothing to look at again for.
    const paths = (listed: readonly Noted[]) => JSON.stringify(listed.map(({ path }) => path))
    const same = !anew && before && paths(before.folders) === paths(folders)
    // Background inspections use this revision to discard stale results, even for two saves in one millisecond.
    const at = same ? before.at : new Date(Math.max(Date.now(), before ? Date.parse(before.at) + 1 : 0)).toISOString()
    write(this.#note(name), JSON.stringify({ folders, requirements, at }))
  }

  /**
   * Has work on a device start in another folder from now on: one of that machine, by its full path or from `~`, which
   * is made when it is not there. What is in the folder it started in stays there.
   * @returns the folder as the machine names it.
   * @throws Refused for a device that is not connected, a path that is none or is a whole disk, and a folder the machine does not make.
   */
  async move(name: string, folder: string): Promise<string> {
    const device = this.#device(name), env = this.#there(name), path = folder.trim()
    if (!isRooted(path) && path !== '~' && !/^~[\\/]/.test(path)) throw new Refusal('工作目录要用这台电脑上的完整路径')
    const real = await this.#asked(name, async () => {
      const absolute = await env.absolutePath(path, CONTEXT)
      if (!absolute.ok) throw new Refusal(`这台电脑上没有这个路径：${absolute.error.message}`)
      const made = await env.createDir(absolute.value, { recursive: true }, CONTEXT)
      if (!made.ok) throw new Refusal(`这台电脑没有建出这个文件夹：${made.error.message}`)
      const told = await env.canonicalPath(absolute.value, CONTEXT)
      return told.ok ? told.value : absolute.value
    })
    if (real === '/' || /^[A-Za-z]:[\\/]?$/.test(real)) throw new Refusal('不能把整块磁盘当作工作目录')
    this.#fleet().store.move(device.id, real)
    return real
  }

  /**
   * A folder of a device, for the person to choose one there: its folders by name, without the hidden ones. Without a
   * path, the home of who agents work as there.
   * @throws Refused for a device that is not connected, and a path that is no folder there.
   */
  async browse(name: string, path?: string): Promise<Browsed> {
    const env = this.#there(name)
    return this.#asked(name, async () => {
      const home = await env.absolutePath('~', CONTEXT), absolute = await env.absolutePath(path?.trim() || '~', CONTEXT)
      const at = absolute.ok ? await env.canonicalPath(absolute.value, CONTEXT) : absolute
      const listed = at.ok ? await env.listDir(at.value, CONTEXT) : at
      if (!at.ok || !listed.ok) throw new Refusal(`这台电脑上打不开这个文件夹：${path ?? '~'}`)
      const folders = listed.value.filter((entry) => entry.kind === 'directory' && !entry.name.startsWith('.')).map((entry) => entry.name).sort((a, b) => a.localeCompare(b))
      const parent = joinPath(at.value, '..')
      return { path: at.value, ...(parent === at.value || at.value.startsWith('\\\\') ? {} : { parent }), folders: folders.slice(0, SHOWN), more: folders.length > SHOWN, home: home.ok ? home.value : at.value }
    })
  }

  /**
   * Makes a folder on a device, as the person asks where they choose one: `named` in the folder `within`.
   * @returns the folder as the machine names it.
   */
  async make(name: string, within: string, named: string): Promise<string> {
    const env = this.#there(name)
    if (!isRooted(within) || !named.trim() || /[\\/\u0000-\u001f]/.test(named) || named.trim() === '.' || named.trim() === '..') throw new Refusal('文件夹的名字里不能有斜杠')
    return this.#asked(name, async () => {
      const path = joinPath(within, named.trim()), made = await env.createDir(path, { recursive: false }, CONTEXT)
      if (!made.ok) throw new Refusal(`这台电脑没有建出这个文件夹：${made.error.message}`)
      const told = await env.canonicalPath(path, CONTEXT)
      return told.ok ? told.value : path
    })
  }

  /** What an agent found when it looked at the machine, and when; nothing before one did. */
  found(name: string): { text: string; at: string } | undefined {
    const text = written(this.#note(name, true))
    return text ? { text, at: writtenAt(this.#note(name, true)) } : undefined
  }

  /** Keeps what a look at the machine found, in place of what the one before found. */
  find(name: string, text: string): void {
    const kept = Buffer.from(text.trim()).subarray(0, LIMITS.found).toString()
    write(this.#note(name, true), kept.endsWith('\ufffd') ? kept.slice(0, -1) : kept)
  }

  /** Whether the machine is there to work on right now, as far as is known without asking it: the cloud's always, a device while it holds its connection. */
  connected(name: string): boolean {
    if (name === CLOUD) return !!this.#cloud
    const device = this.#options.fleet?.store.get(this.#options.tenant, name)
    return !!device?.bound && !!device.pod
  }

  onContact(name: string, notify: () => void): () => void {
    const store = this.#options.fleet?.store
    const device = store?.get(this.#options.tenant, name)
    return store && device ? store.onContact(device.id, notify) : () => {}
  }

  /** A laptop can sleep between beats. A cached daemon handshake cannot confirm it will answer now. */
  async responding(place: Location, lifetime?: AbortSignal): Promise<boolean> {
    if (!this.connected(place.machine) || lifetime?.aborted) return false
    const env = this.at(place)
    if (!(env instanceof RemoteExecutionEnv)) return true
    const timeout = AbortSignal.timeout(2000)
    const signal = lifetime ? AbortSignal.any([lifetime, timeout]) : timeout
    try {
      await env.connection.request('lstat', { path: place.folder }, { signal })
      return true
    } catch (error) {
      // A filesystem error is also a live reply. Let the member inspect the missing or inaccessible folder.
      return !signal.aborted && error instanceof RemoteError && ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code)
    }
  }

  /** Where a machine takes what makes it the device, with a fresh code in it: whichever machine connects with it first is the device from then on. */
  offer(name: string): string {
    return this.#fleet().offer(this.#device(name))
  }

  /** Asks the device's daemon what the machine is, which puts the daemon there when it is not. */
  async test(name: string): Promise<{ platform: string; arch: string; home: string }> {
    const device = this.#device(name)
    if (!device.bound) throw new Refusal(`设备 ${name} 还没有安装：请在那台电脑上运行页面给出的安装命令`)
    if (!device.pod) throw new Refusal(`设备 ${name} 现在没有连接：请确认那台电脑开着、能访问服务器，并且连接程序在运行`)
    const info = await this.#connection({ device }).info(AbortSignal.timeout(20_000))
    return { ...nodePlatform(info), home: info.home }
  }

  /** Removes a device, with what was written of it. Its key is nobody's from then on: what is installed there is refused when it connects. */
  remove(name: string): void {
    if (!this.#options.fleet?.store.remove(this.#options.tenant, name)) throw new Refusal(`没有叫 ${name} 的设备`)
    this.#unwrite(name)
    this.#forget(name)
  }

  /**
   * The machines agents can work on, each with the directory work starts in: the cloud's machine first, then the
   * devices that connected at least once, which says where work starts there.
   */
  places(): Place[] {
    return [
      ...(this.#cloud ? [{ machine: CLOUD, folder: this.#cloud.folder, about: 'the person\'s workspace on the service\'s side: a Linux machine that is always there, with python3, node and git; files stay on it, programs do not keep running once the person\'s tasks are done' }] : []),
      ...this.devices().flatMap((device) => (device.bound && device.folder ? [{ machine: device.name, folder: device.folder,
        about: `a computer of the person's (${[device.host, device.system].filter(Boolean).join(', ')}) that connects to the service itself; ${device.pod ? 'connected now' : 'not connected now'}`,
        ...this.#notes(device.name) }] : [])),
    ]
  }

  /**
   * The machines as an agent that looks them up is told of them: each with whether it is connected now and when it was
   * last, its system, the folder work starts in there, the folders the person pointed out, and how what an agent found
   * there and what the person asks begin. With `name`, that one alone, with both whole.
   * @throws Refused when there is no machine of that name.
   */
  told(name?: string): object {
    const devices = new Map(this.devices().map((device) => [device.name, device]))
    const begins = (text: string) => (text.length > ABOUT ? `${text.slice(0, ABOUT)}…` : text)
    const one = (place: Place, whole: boolean) => {
      const device = devices.get(place.machine), requirements = place.requirements?.trim() ?? ''
      if (!device) return { name: place.machine, online: true, system: 'linux', folder: place.folder, about: place.about }
      return { name: place.machine, online: !!device.pod, ...(device.pod || !device.seen ? {} : { last_seen: new Date(device.seen).toISOString() }), system: device.system, host: device.host, folder: place.folder,
        ...(place.folders?.length ? { folders: place.folders } : {}),
        ...(whole ? { requirements: requirements || null, looked: place.found ? { at: place.foundAt, found: place.found } : null }
          // What a look found begins with what the machine is, in a line.
          : { about: begins(place.found?.split('\n').find((line) => line.trim())?.trim() ?? 'No agent has looked at this machine yet.'), ...(requirements ? { requirements: begins(requirements) } : {}) }) }
    }
    if (name === undefined) return { machines: this.places().map((place) => one(place, false)) }
    const place = this.places().find((other) => other.machine === name)
    if (!place) throw new Refusal(`There is no machine ${name}. The machines: ${this.places().map((other) => other.machine).join(', ') || 'none'}.`)
    return one(place, true)
  }

  /** What is written of a machine, as a place carries it. */
  #notes(name: string): Pick<Place, 'requirements' | 'folders' | 'found' | 'foundAt'> {
    const settled = this.settled(name), found = this.found(name)
    return { ...(settled?.requirements ? { requirements: settled.requirements } : {}), ...(settled?.folders.length ? { folders: settled.folders } : {}), ...(found ? { found: found.text, foundAt: found.at } : {}) }
  }

  /** The file of what the person settled of a machine, or of what a look at it found. */
  #note(name: string, found = false): string {
    return join(this.#home.devices, `${name}${found ? '.checked.md' : '.json'}`)
  }

  #unwrite(name: string): void {
    rmSync(this.#note(name), { force: true })
    rmSync(this.#note(name, true), { force: true })
  }

  /** A device's own folder, to ask the machine about its folders: of one that is installed and connected now. */
  #there(name: string): ExecutionEnv {
    const device = this.#device(name)
    if (!device.bound || !device.folder) throw new Refusal(`设备 ${name} 还没有安装`)
    if (!device.pod) throw new Refusal(`设备 ${name} 现在没有连接：连上后才能看它的文件夹`)
    return this.at({ machine: name, folder: device.folder })
  }

  /** What a device was asked; that it did not answer is for the person to read. */
  async #asked<T>(name: string, ask: () => Promise<T>): Promise<T> {
    try {
      return await ask()
    } catch (error) {
      throw error instanceof Refusal ? error : new Refusal(`设备 ${name} 没有应答：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Where agents work at a location: a directory of a machine, through the machine's one connection, which is made at
   * the first use and again after it broke. Equal machines give equal ids, so that two agents do not write one file at
   * the same time. A machine that is gone, or a device nothing was installed for, is refused: its work never goes to
   * another machine.
   */
  at(location: Location): ExecutionEnv {
    const reach = this.#accepted(location.machine), name = location.machine
    const key = `${name}\n${location.folder}`
    let env = this.#envs.get(key)
    if (!env) {
      env = this.#options.connect?.(this.#machine(reach), location.folder)
        ?? new RemoteExecutionEnv({ connection: this.#connection(reach), id: `machine:${this.#options.tenant}:${name}`, cwd: location.folder })
      this.#envs.set(key, env)
    }
    return env
  }

  /** Facts about where commands run. A reachable daemon need not have access to external services.
   * No shell, outbound test, interface names or addresses are needed in the prompt. */
  async runtimeNote(place: Location, lifetime?: AbortSignal): Promise<string | undefined> {
    if (lifetime?.aborted) return
    // The standard image is defined in deploy/exec/Dockerfile. Its sandbox has no sysfs.
    if (place.machine === CLOUD) return this.#cloud?.note ?? 'The standard Linux cloud image includes Python 3 with venv, Node.js, Git, curl, jq, ripgrep, sqlite3, zip, unzip and build-essential.'
    try {
      const device = this.#options.fleet?.store.get(this.#options.tenant, place.machine)
      if (!device?.pod || !device.system?.startsWith('linux-')) return
      const timeout = AbortSignal.timeout(1800), signal = lifetime ? AbortSignal.any([lifetime, timeout]) : timeout
      const interfaces = await Promise.race([
        this.at(place).listDir('/sys/class/net', withAbortSignal(signal, CONTEXT)),
        new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true })),
      ])
      if (!interfaces?.ok || signal.aborted || interfaces.value.length !== 1) return
      const [link] = interfaces.value
      if (link?.kind !== 'symlink' || link.name !== 'lo') return
      return 'Linux execution environment: only loopback was visible at startup. Commands have no external network for downloads or package registries. Service-side tools use a separate connection.'
    } catch {
      // Metadata is optional. An unavailable probe must not prevent work.
      return
    }
  }
  async folder(target: { machine?: string; folder?: string }, from: Location): Promise<Location | string> {
    const name = target.machine ?? from.machine
    const start = this.places().find((place) => place.machine === name)
    if (!start) return `There is no machine ${name}. The machines: ${this.places().map((place) => place.machine).join(', ') || 'none'}.`
    const base = name === from.machine ? from.folder : start.folder
    const folder = !target.folder ? base : isRooted(target.folder) ? target.folder : joinPath(base, target.folder)
    try {
      const env = this.at({ machine: name, folder: base })
      const real = await env.canonicalPath(folder, CONTEXT)
      const info = real.ok ? await env.fileInfo(real.value, CONTEXT) : real
      // The machine says which paths are no directory; any other failure is of the way to it.
      if (!info.ok && info.error.code === 'unknown') return `Machine ${name} cannot be reached: ${info.error.message}`
      if (!info.ok || info.value.kind !== 'directory') return `${name}:${folder} is not an existing directory.`
      return { machine: name, folder }
    } catch (error) {
      return `Machine ${name} cannot be reached: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  async folders(location: Location, limit: number): Promise<{ path: string; folders: string[]; more: boolean } | string> {
    try {
      const listed = await this.at(location).listDir(location.folder, CONTEXT)
      if (!listed.ok) return `${location.machine}:${location.folder} cannot be listed: ${listed.error.message}`
      const folders = listed.value.filter((entry) => entry.kind === 'directory').map((entry) => entry.name).sort()
      return { path: location.folder, folders: folders.slice(0, limit), more: folders.length > limit }
    } catch (error) {
      return `Machine ${location.machine} cannot be reached: ${error instanceof Error ? error.message : String(error)}`
    }
  }

  /** Whether the machine answers now. */
  async reachable(name: string): Promise<boolean> {
    try {
      const reach = this.#reach(name)
      // A device that is not connected is asked nothing: there is no way to it.
      if (reach.device && !(reach.device.bound && reach.device.pod)) return false
      if (this.#options.connect) return true
      await this.#connection(reach).info(AbortSignal.timeout(15_000))
      return true
    } catch {
      return false
    }
  }

  close(): void {
    for (const connection of this.#connections.values()) connection.close()
    this.#connections.clear()
    this.#envs.clear()
  }

  /** A machine as what stands in for the way to it is told of it. */
  #machine(reach: Reach): Machine {
    return reach.device ? { name: reach.device.name, folder: reach.device.folder ?? '' } : { name: CLOUD, folder: this.#cloud!.folder }
  }

  #connection(reach: Reach): Connection {
    const name = reach.device?.name ?? CLOUD
    let connection = this.#connections.get(name)
    if (!connection) this.#connections.set(name, connection = (reach.device ? this.#fleet().connection(reach.device.id) : this.#ssh()))
    return connection
  }

  #fleet(): NonNullable<MachinesOptions['fleet']> {
    if (!this.#options.fleet) throw new Refusal('这个部署没有开启设备连接')
    return this.#options.fleet
  }

  /** Refuses a name no new device can have. */
  #free(name: string): void {
    if (!NAME.test(name)) throw new Refusal('名称只能用小写字母、数字和连字符，最多 31 个字符')
    if (name === CLOUD) throw new Refusal(`${CLOUD} 是云端环境的名字，请换一个名称`)
    if (this.devices().some((device) => device.name === name)) throw new Refusal(`已经有一台叫 ${name} 的设备了`)
  }

  /** Closes what is open to a machine, and forgets its environments. */
  #forget(name: string): void {
    this.#connections.get(name)?.close()
    this.#connections.delete(name)
    for (const key of this.#envs.keys()) if (key.startsWith(`${name}\n`)) this.#envs.delete(key)
  }

  /** A device of the person's. */
  #device(name: string): Device {
    const device = this.#options.fleet?.store.get(this.#options.tenant, name)
    if (!device) throw new Refusal(`没有叫 ${name} 的设备`)
    return device
  }

  /** A machine agents work on: the cloud's machine, or a device of the person's. */
  #reach(name: string): Reach {
    if (name === CLOUD && this.#cloud) return {}
    const device = this.#options.fleet?.store.get(this.#options.tenant, name)
    if (!device) throw new Refusal(`没有叫 ${name} 的机器`)
    return { device }
  }

  /** The machine, when agents may work on it: the cloud's, or a device a machine was bound to. */
  #accepted(name: string): Reach {
    const reach = this.#reach(name)
    if (reach.device && !reach.device.bound) throw new Refusal(`设备 ${name} 还没有安装`)
    return reach
  }

  /** The way to the cloud's machine: with the service's key, to the execution pods' own key and no other, as this person. */
  #ssh(): Connection {
    const cloud = this.#cloud!
    return sshConnection({ host: cloud.host, port: cloud.port, user: cloud.user, identityFile: cloud.key, knownHostsFile: this.#home.knownHosts,
      hostKeyAlias: `super-pi-${CLOUD}`, configFile: this.#home.sshConfig }).connection
  }
}
