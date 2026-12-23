/**
 * The person's word on what agents write on a machine of theirs. A device was added so that agents work on it, and
 * they read whatever is there; what they write without asking is the folder the person gave the device, the folders
 * they allowed since, and the system's own for what is kept a while (`TEMP`), where programs and agents alike put
 * what they need on the way. A step that writes anywhere else on the device, or that changes the machine itself,
 * waits until the person says whether it goes ahead: once, from now on for that folder, or not at all. On the cloud's
 * machine nothing waits: that is the service's own, and a person's work is shut in there.
 *
 * `Auto` takes the question away: for one device, or with the one switch for all of them.
 *
 * Which steps wait is told by rules (`writes.ts`) and by where the file tools' paths really lead, never by a model.
 */
import { BACKGROUND_CONTEXT as CONTEXT, type Context } from '@earendil-works/chord/context'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { defineSignal, type HookApi, type TaskId, type ToolHooks } from '@earendil-works/pi-durable'
import { bool, obj } from '@earendil-works/pi-schema'
import { KV } from '../kv.ts'
import { isRooted, type Location } from './locations.ts'
import { CLOUD, type Machines } from './machines.ts'
import type { Tenant } from './tenant.ts'
import { Refused } from './tools.ts'
import { parent, plain, within, written } from './writes.ts'

/** The person's word on a step that waits for it, as the step's call is told. */
export const Decision = defineSignal({ name: 'superpi.permit', version: 1, schema: obj({ allow: bool() }) })
/** The key a call waits for the person's word under. */
export const DECISION = 'decision'
/** Milliseconds a step waits for the person's word: one nobody answered by then does not go ahead. */
export const WAIT = 24 * 60 * 60 * 1000
/** What the model reads of a step that did not go ahead. */
export const DENIED = 'The person did not allow this step, and it was not carried out. Do not try to reach the same end another way: go on with what does not need it, or tell the person what could not be done and why it was needed.'
export const UNANSWERED = 'The person was asked to allow this step and did not answer within a day: it was not carried out. Go on with what does not need it, and tell the person what waits for their word.'
/** The folders every device's steps write without asking, beside its own: where a system keeps what is needed for a while. A Windows device has none by one name. */
export const TEMP = ['/tmp']
/** Tools that write. A copy runs its permission check on the destination machine. */
export const WRITERS = new Set(['bash', 'write', 'edit', 'copy'])
const destination = (tool: string, args: Record<string, unknown>) => tool === 'copy' ? args.target : args.path
/** Characters of a call that the person is shown, and paths of one that are looked at on the machine. */
const SHOWN = 2000, LOOKED = 8

/** What a device's steps write without asking, beyond the folder the person gave it and `TEMP`: every step with `auto`, else those in `folders`. */
export type Access = { auto: boolean; folders: string[] }
/** A folder of a device as the person's page lists it: what they say of it, and whether steps write in it without asking. */
export type Folder = { path: string; note: string; write: boolean; inside?: string }
/** How the person chose: this step alone, every step in the folders it writes from now on, or not this step. */
export type Choice = 'once' | 'always' | 'deny'
/**
 * A step that waits for the person's word: who asks, on which machine, with which tool and what (`detail`: the
 * command, or the file), and why: the `paths` it writes outside of what is allowed, or `system`, the words of what
 * changes the machine. `folders` are what "from now on" would allow; none where that is not offered.
 */
export type Ask = { id: string; agent?: string; machine: string; tool: string; detail: string; system?: string; paths: string[]; folders: string[]; at: string; until: number }
/** A call as it is asked about: its task, the conversation's agent, where it runs, and what it is. */
export type Call = { task: TaskId; agent?: string; place: Location; tool: string; args: Record<string, unknown> }
/** Saved with the tool task before it sleeps. This identifies a question, never a grant. */
export type Question = Pick<Ask, 'at' | 'paths' | 'folders' | 'system'> & { device: string }
/** What agents of a kind ask before a call that writes, and tell when it is over. */
export type Permit = {
  /** Resolve paths on the original device only when asking a new question. */
  question: (call: Call) => Promise<Question | undefined>
  original: (device: string, machine: string) => boolean
  /** Show the question saved with this step, including after takeover. */
  hold: (call: Call, question: Question, until: number) => void
  /** The call waits no longer: it was decided, went ahead, or ended. */
  over: (task: TaskId) => void
}

type Held = Ask & Pick<Call, 'task' | 'place' | 'args'> & { device: string }

/**
 * What a call that writes does before it runs, as its `beforeTool` hook answers: it goes ahead (nothing), is refused
 * (`block`), or waits where it is for the person's word (`sleep`), asked again from here whenever it wakes, with one
 * time to answer by. `call` tells what it is once that is needed; `waiting` is told when it starts and stops waiting.
 */
export async function gate(permit: Permit, call: () => Omit<Call, 'task'> | Promise<Omit<Call, 'task'>>, api: HookApi, context: Context,
  waiting?: (waits: boolean) => void): Promise<Awaited<ReturnType<ToolHooks['beforeTool']>>> {
  // The person's word on a call that waited for it: it goes ahead, or the model reads that it did not.
  const told = await api.readSignal(Decision, DECISION, context)
  const over = () => { waiting?.(false); permit.over(api.taskId) }
  if (told && (told.kind !== 'value' || !told.value.allow)) {
    over()
    return { block: told.kind === 'value' ? DENIED : UNANSWERED }
  }
  const step = { ...await call(), task: api.taskId }
  // Restore the original question without probing a disconnected machine. A name can be reused.
  const saved = await api.memo<Question>('permit.question', context)
  if (saved && !permit.original(saved.device, step.place.machine)) {
    over()
    return { block: 'The original device has been removed. This step did not run.' }
  }
  if (told) return void over()
  const question = saved ?? await permit.question(step)
  if (!question) return void over()
  const until = await api.memo('permit.until', api.now() + WAIT, context)
  if (api.now() >= until) {
    over()
    return { block: UNANSWERED }
  }
  permit.hold(step, saved ?? await api.memo('permit.question', question, context), until)
  waiting?.(true)
  return { sleep: { signals: [Decision.key(DECISION)], until } }
}

export type PermitsOptions = {
  tenant: Tenant
  machines: Machines
  /** Tells a call of a Session that waits the person's word; false when it no longer waits here. */
  signal: (session: string, task: TaskId, allow: boolean) => Promise<boolean>
  /** What the person sees of a ticket changed. */
  changed: () => void
}

export class Permits {
  readonly #options: PermitsOptions
  /** The steps that wait, by their Session and their call. */
  readonly #held = new Map<string, Map<string, Held>>()
  /** What each machine says of itself once: the home of who agents work as there, and where a folder really is. */
  readonly #homes = new Map<string, string>()
  readonly #real = new Map<string, string>()

  constructor(options: PermitsOptions) {
    this.#options = options
  }

  /** Whether no step on any device waits for the person's word. */
  get auto(): boolean {
    return this.#options.tenant.store.get(KV.permits.auto) === true
  }

  /** What a device's steps write without asking, beyond its own folder. */
  access(machine: string): Access {
    return this.#options.tenant.store.get(KV.permits.device(machine)) ?? { auto: false, folders: [] }
  }

  /** The switch for all devices, and each device's own with its folders, as the person reads them: named as the device names them. */
  all(): { auto: boolean; devices: Record<string, Access> } {
    return { auto: this.auto, devices: Object.fromEntries(this.#options.machines.devices().map(({ name }) => {
      const { auto, folders } = this.access(name), windows = this.#windows(name)
      return [name, { auto, folders: folders.map((folder) => native(folder, windows)) }]
    })) }
  }

  /**
   * A device's folders as the person reads them in one list: those they pointed out (`noted`), then those they allowed
   * without saying anything of them. `write` is whether they allowed the folder itself; `inside` names the folder a
   * step writes in freely anyway, where this one lies in it: the device's own, the system's for a while, or one they allowed.
   */
  folders(machine: string, noted: readonly { path: string; note: string }[]): Folder[] {
    const windows = this.#windows(machine), allowed = this.access(machine).folders, own = this.#options.machines.devices().find((one) => one.name === machine)?.folder
    const free = [...(own ? [plain(own, windows)] : []), ...(windows ? [] : TEMP), ...allowed]
    const one = (path: string, note: string): Folder => {
      const inside = free.find((folder) => folder !== path && within(path, folder, windows))
      return { path: native(path, windows), note, write: allowed.includes(path), ...(inside ? { inside: native(inside, windows) } : {}) }
    }
    const named = new Set(noted.map(({ path }) => plain(path, windows)))
    return [...noted.map(({ path, note }) => ({ ...one(plain(path, windows), note), path })), ...allowed.filter((path) => !named.has(path)).map((path) => one(path, ''))]
  }

  #windows(machine: string): boolean {
    return !!this.#options.machines.devices().find((one) => one.name === machine)?.system?.startsWith('windows')
  }

  /** Turns the switch for all devices; the steps that waited for what it allows go ahead. */
  async setAuto(auto: boolean): Promise<void> {
    const { tenant } = this.#options
    await tenant.run(() => tenant.store.atomic(() => tenant.store.set(KV.permits.auto, auto)))
    await this.#release()
  }

  /**
   * Sets what a device's steps write without asking: its switch, and its folders, each an absolute path there. The
   * steps that waited for what it allows now go ahead.
   * @throws Refused for a device there is none of, and a folder that is no absolute path or is the whole disk.
   */
  async set(machine: string, change: Partial<Access>): Promise<Access> {
    const { tenant, machines } = this.#options
    if (!machines.devices().some((one) => one.name === machine)) throw new Refused(`没有叫 ${machine} 的设备`)
    const windows = this.#windows(machine)
    const folders = change.folders?.map((folder) => {
      const path = folder.trim()
      if (!isRooted(path)) throw new Refused('可直接写的目录要用这台电脑上的完整路径')
      if (whole(plain(path, windows), windows)) throw new Refused('不能让整块磁盘可直接写；需要的话请打开这台设备的 Auto')
      return plain(path, windows)
    })
    const next = { ...this.access(machine), ...(change.auto === undefined ? {} : { auto: change.auto }), ...(folders ? { folders: distinct(folders, windows) } : {}) }
    await tenant.run(() => tenant.store.atomic(() => tenant.store.set(KV.permits.device(machine), next)))
    await this.#release()
    return next
  }

  /** A device is no more: nothing is kept of what its steps were allowed. */
  forget(machine: string): void {
    this.#options.tenant.store.delete(KV.permits.device(machine))
    this.#homes.delete(machine)
    for (const key of this.#real.keys()) if (key.startsWith(`${machine}\n`)) this.#real.delete(key)
  }

  /** What agents of a Session ask before their calls that write. */
  of(session: string): Permit {
    return {
      question: (call) => this.#needs(call.place, call.tool, call.args),
      original: (device, machine) => this.#options.machines.devices().some(one => one.id === device && one.name === machine),
      hold: (call, question, until) => {
        const held = this.#held.get(session), id = String(call.task)
        // Asked once: a call that is looked at again, as its Session is opened again, is the same question.
        if (!held?.has(id)) {
          const detail = String((call.tool === 'bash' ? call.args.command : destination(call.tool, call.args)) ?? '')
          this.#held.set(session, (held ?? new Map<string, Held>()).set(id, { id, ...(call.agent ? { agent: call.agent } : {}), machine: call.place.machine, tool: call.tool,
            detail: detail.length > SHOWN ? `${detail.slice(0, SHOWN)}…` : detail, ...question, until, task: call.task, place: call.place, args: call.args }))
          this.#options.changed()
        }
      },
      over: (task) => {
        if (this.#held.get(session)?.delete(String(task))) this.#options.changed()
      },
    }
  }

  /** Whether a ticket still needs an answer, even when it has left the recent history. */
  waiting(session: string): boolean {
    return !!this.#held.get(session)?.size
  }

  /** The steps of a Session that wait for the person's word, the one that asked first first. */
  asks(session: string): Ask[] {
    return [...this.#held.get(session)?.values() ?? []].map(({ task: _, place: __, args: ___, device: ____, ...ask }) => {
      const windows = this.#windows(ask.machine)
      return { ...ask, paths: ask.paths.map((path) => native(path, windows)), folders: ask.folders.map((folder) => native(folder, windows)) }
    })
  }

  /** A Session's work rests or was stopped: none of its steps waits any more. */
  clear(session: string): void {
    if (this.#held.delete(session)) this.#options.changed()
  }

  /**
   * The person's word on a step that waits. `always` allows the folders it writes from now on, for every step on that
   * device: the others that waited for the same go ahead with it.
   * @throws Refused when the step no longer waits, or `always` is not offered for it.
   */
  async decide(session: string, id: string, choice: Choice): Promise<void> {
    const held = this.#held.get(session)?.get(id)
    if (!held || this.#options.tenant.store.tickets.get(session)?.ended) throw new Refused('这个授权请求已经处理过了')
    // The scheduler may still be catching up after a pause. Its original deadline also bounds the UI decision.
    if (Date.now() >= held.until) throw new Refused('这个授权请求已经过期')
    if (choice !== 'deny') {
      const { machines } = this.#options
      if (!machines.devices().some(one => one.id === held.device && one.name === held.machine)) throw new Refused('原设备已移除，请拒绝这一步或停止任务')
      if (!machines.connected(held.machine)) throw new Refused('设备未连接，请在原设备恢复连接后再授权')
    }
    if (choice === 'always' && !held.folders.length) throw new Refused('这一步不能按目录长期授权')
    // Two pages can answer at once. The durable signal decides which answer won.
    const accepted = await this.#options.signal(session, held.task, choice !== 'deny')
    if (this.#held.get(session)?.delete(id)) this.#options.changed()
    if (!accepted) throw new Refused('这个授权请求已经处理过了')
    if (choice === 'always' && this.#options.machines.devices().some(one => one.id === held.device)) {
      await this.set(held.machine, { folders: [...this.access(held.machine).folders, ...held.folders] })
    }
  }

  /** The steps that waited for something that is allowed by now go ahead. */
  async #release(): Promise<void> {
    for (const [session, held] of this.#held) {
      for (const [id, ask] of held) {
        if (!this.#options.machines.devices().some(one => one.id === ask.device && one.pod)) continue
        if (await this.#needs(ask.place, ask.tool, ask.args).catch(() => true)) continue
        if (this.#held.get(session)?.get(id) !== ask || Date.now() >= ask.until) continue
        await this.#options.signal(session, ask.task, true)
        held.delete(id)
      }
    }
    this.#options.changed()
  }

  /** What a call needs the person's word for; nothing for one that goes ahead. */
  async #needs(place: Location, tool: string, args: Record<string, unknown>): Promise<Question | undefined> {
    const { machines } = this.#options
    if (place.machine === CLOUD || !WRITERS.has(tool)) return undefined
    const device = machines.devices().find((one) => one.name === place.machine)
    if (!device?.folder || this.auto || this.access(place.machine).auto) return undefined
    const question = (need: Pick<Ask, 'system' | 'paths' | 'folders'>): Question => ({ ...need, device: device.id, at: new Date().toISOString() })
    const windows = this.#windows(place.machine), env = machines.at(place)
    const free = (await Promise.all([device.folder, ...(windows ? [] : TEMP), ...this.access(place.machine).folders].map((folder) => this.#both(place.machine, env, folder, windows)))).flat()
    const outside = (path: string) => !free.some((folder) => within(path, folder, windows))
    if (tool !== 'bash') {
      const file = destination(tool, args)
      if (typeof file !== 'string' || !file.trim()) return undefined
      const path = await real(env, tool === 'copy' ? file : file.replace(/^@/, ''), windows)
      return outside(path) ? question({ paths: [path], folders: whole(parent(path), windows) ? [] : [parent(path)] }) : undefined
    }
    const { targets, system } = written(typeof args.command === 'string' ? args.command : '', {
      cwd: place.folder, home: await this.#home(place.machine, env), windows, linux: !!device.system?.startsWith('linux-'),
    })
    const out = targets.filter((target) => outside(target.path))
    if (system) return question({ system, paths: out.map((target) => target.path), folders: [] })
    if (!out.length) return undefined
    // What "from now on" allows is the folder written into: the path itself where it is one, else the one it is in.
    const folders = await Promise.all(out.slice(0, LOOKED).map(async (target) => {
      if (target.folder) return target.path
      const info = await env.fileInfo(native(target.path, windows), CONTEXT)
      return info.ok && info.value.kind === 'directory' ? target.path : parent(target.path)
    }))
    return question({ paths: out.map((target) => target.path), folders: out.length > LOOKED || folders.some((folder) => whole(folder, windows)) ? [] : distinct(folders, windows) })
  }

  /** The home of who agents work as on a machine, as the machine says. */
  async #home(machine: string, env: ExecutionEnv): Promise<string> {
    let home = this.#homes.get(machine)
    if (home === undefined) {
      const told = await env.absolutePath('~', CONTEXT)
      if (!told.ok) throw new Error(`Machine ${machine} did not say where its home is: ${told.error.message}`)
      this.#homes.set(machine, home = told.value)
    }
    return home
  }

  /** A folder as it is named, and as it really is where the machine has it under another path. */
  async #both(machine: string, env: ExecutionEnv, folder: string, windows: boolean): Promise<string[]> {
    const named = plain(folder, windows), key = `${machine}\n${named}`
    let actual = this.#real.get(key)
    if (actual === undefined) {
      const told = await env.canonicalPath(native(named, windows), CONTEXT)
      // One that is not there yet is asked again when it is.
      if (!told.ok) return [named]
      this.#real.set(key, actual = plain(told.value, windows))
    }
    return actual === named ? [named] : [named, actual]
  }
}

/** A plain path as the machine itself names it. */
const native = (path: string, windows: boolean): string => (windows ? path.replace(/^\/([A-Za-z])(\/|$)/, '$1:/') : path)

/** Whether a plain path is a whole disk: the root, or a drive. */
const whole = (path: string, windows: boolean): boolean => path === '/' || (windows && /^\/[A-Za-z]$/.test(path))

/** Folders without those that are inside another of them. */
const distinct = (folders: string[], windows: boolean): string[] => [...new Set(folders)].filter((folder, _, all) => !all.some((other) => other !== folder && within(folder, other, windows)))

/**
 * Where a path of a file tool really leads: through every link of the folders that are there, with what is not there
 * yet after them. The plain path as given where the machine tells nothing of it.
 */
async function real(env: ExecutionEnv, path: string, windows: boolean): Promise<string> {
  const absolute = await env.absolutePath(path, CONTEXT)
  if (!absolute.ok) throw new Error(`The path ${path} could not be resolved: ${absolute.error.message}`)
  const tail: string[] = []
  for (let head = absolute.value; ; ) {
    const told = await env.canonicalPath(head, CONTEXT)
    if (told.ok) return plain([told.value, ...tail].join('/'), windows)
    const cut = Math.max(head.lastIndexOf('/'), head.lastIndexOf('\\'))
    if (cut < 0 || head.length === 1 || /^[A-Za-z]:[\\/]?$/.test(head)) return plain(absolute.value, windows)
    tail.unshift(head.slice(cut + 1))
    head = head.slice(0, cut) || '/'
  }
}
