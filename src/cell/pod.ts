import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import * as lease from '../db/lease.ts'
import { Cell, type CellOptions, type Notice } from './cell.ts'
import { home } from './home.ts'
import { Leases } from './leases.ts'

/**
 * Milliseconds a tenant must have nothing under way, and nobody asking for it, before it is released. Bringing one
 * back takes a few milliseconds here and some tens on a pod that never had it, so a tenant stays only while it works.
 */
export const HIBERNATE = 5000
/** Tenants a pod has at work at a time. */
export const CAPACITY = 8
const SWEEP = 5000, WATCH = 1000

/** The tenant is at work on another pod, which still renews its lease. */
export class Elsewhere extends Error {
  readonly pod: string
  constructor(tenant: string, pod: string) {
    super(`tenant ${tenant} is at work on ${pod}`)
    this.pod = pod
  }
}
/** The pod has as many tenants as it may: this one belongs on a pod with room. */
export class Full extends Error {
  constructor() {
    super('the pod has as many tenants as it may')
  }
}

export type PodOptions = {
  /** This pod's name in the leases it holds, by which the other pods reach it. */
  name: string
  /** The data directory all the pods share: a directory for each tenant, and the file that says which pod runs which. */
  root: string
  models: CellOptions['models']
  minds: CellOptions['minds']
  /** Compatibility with the earlier Router that could deliver free-form replies. */
  routerDirect?: boolean
  localRecall?: boolean
  assets?: ReadonlyMap<string, NonNullable<CellOptions['assets']>>
  /** In place of the way to a machine, for tests: its environment. */
  connect?: CellOptions['machines']['connect']
  /** The service's own machine for people's work, where it has one. */
  cloud?: CellOptions['machines']['cloud']
  /** The deployment's devices, where it takes them. */
  fleet?: CellOptions['machines']['fleet']
  hibernate?: number
  /** Workers of one tenant that may be at work at once. */
  workers?: number
  /** Subagents one worker may have. */
  subagents?: number
  /** What bounds workers and their subagents, where the deployment's own do not: the seconds of a command, the steps of a run. */
  limits?: CellOptions['limits']
  /** What workers and their subagents have beyond the tools of their machine: the same for every tenant. */
  toolbox?: CellOptions['toolbox']
  /** The deployment's skills, for every tenant's agents that work somewhere. */
  skills?: string
  /** The dollars a person's use of the models may cost in a day. Without it, any. */
  budget?: number
  /** Milliseconds between two looks at which tenants to release and which to take up. */
  sweep?: number
  capacity?: number
  /** The names of all the pods, this one among them. */
  peers?: readonly string[]
  /** On the shared single-node volume, discover the numbered replicas of this StatefulSet. */
  peerPrefix?: string
  policy?: CellOptions['policy']
  report?: (error: unknown) => void
}

/**
 * The tenants this pod runs. A tenant is activated when someone needs it: the pod takes its lease, opens it, and
 * takes up its work. One with nothing under way is released: it is closed and its lease given up, so that any pod
 * may take it next. A tenant another pod runs is not this pod's to open: whoever asks is told where it is.
 */
export class Pod {
  readonly name: string
  readonly #options: PodOptions
  readonly #leases: Leases
  readonly #sql: lease.Leasing
  readonly #cells = new Map<string, Promise<Cell>>()
  readonly #open = new Map<string, Cell>()
  /** The tenants being closed, which are not opened again before that is done. */
  readonly #closing = new Map<string, Promise<unknown>>()
  readonly #listeners = new Map<string, Set<(notice: Notice) => void>>()
  /** The epoch at which this pod last had each tenant it is asked about. */
  readonly #seen = new Map<string, number>()
  readonly #timers: NodeJS.Timeout[]
  #closed = false

  constructor(options: PodOptions) {
    this.#options = options
    this.name = options.name
    // A tenant another pod took is closed here at once: nothing of it may go on.
    this.#sql = lease.open(join(options.root, 'leases.sqlite'))
    if (options.peerPrefix) lease.heartbeat(this.#sql, this.name)
    this.#leases = new Leases(this.#sql, options.name, { onLost: (tenant) => void this.#drop(tenant) })
    const report = options.report ?? (() => {})
    this.#timers = [setInterval(() => void this.#sweep().catch(report), options.sweep ?? SWEEP), setInterval(() => void this.#watch().catch(report), WATCH)]
    if (options.peerPrefix) this.#timers.push(setInterval(() => {
      try { lease.heartbeat(this.#sql, this.name) } catch (error) { report(error) }
    }, SWEEP))
    for (const timer of this.#timers) timer.unref()
  }

  /** How many tenants are at work here. */
  get tenants(): number {
    return this.#open.size
  }

  /** The tenant, if it is at work here. */
  loaded(tenant: string): Cell | undefined {
    return this.#open.get(tenant)
  }

  /**
   * The tenant at work on this pod, activated if nobody has it. Rejects with Elsewhere when another pod runs it, and
   * with Full when nobody does and this pod has no room. With `wait`, a tenant another pod holds is waited for until
   * that pod's lease runs out, as when the pod does not answer; if a pod takes it meanwhile, that is where it is.
   */
  cell(tenant: string, wait = false): Promise<Cell> {
    if (this.#closed) return Promise.reject(new Error('the pod is closing'))
    let cell = this.#cells.get(tenant)
    if (!cell) {
      cell = this.#activate(tenant, wait)
      this.#cells.set(tenant, cell)
      cell.then((it) => { if (this.#cells.get(tenant) === cell) this.#open.set(tenant, it) },
        () => { if (this.#cells.get(tenant) === cell) this.#cells.delete(tenant) })
    }
    return cell.then((it) => (it.touch(), it))
  }

  /** A pod other than this one, and than those of `except`, that has room for a tenant: any of them, or none. */
  async spare(except: readonly string[] = []): Promise<string | undefined> {
    const held = lease.loads(this.#sql)
    const capacity = this.#options.capacity ?? CAPACITY
    const peers = this.#options.peerPrefix ? lease.members(this.#sql, this.#options.peerPrefix) : this.#options.peers ?? []
    const free = peers.filter((pod) => pod !== this.name && !except.includes(pod) && (held.get(pod) ?? 0) < capacity)
    return free[Math.floor(Math.random() * free.length)]
  }

  /** Hears what changes for a tenant's person, whether the tenant is at work here or not. */
  subscribe(tenant: string, listener: (notice: Notice) => void): () => void {
    const listeners = this.#listeners.get(tenant) ?? new Set()
    this.#listeners.set(tenant, listeners.add(listener))
    return () => {
      listeners.delete(listener)
      if (!listeners.size) this.#listeners.delete(tenant)
    }
  }

  /**
   * Closes every tenant and gives it up. One with work under way is left for the deployment's other pods to take up,
   * so that the work goes on without anybody asking; one without is released.
   */
  async close(drainMs = 0): Promise<void> {
    if (this.#closed) return
    this.#closed = true
    for (const timer of this.#timers) clearInterval(timer)
    if (this.#options.peerPrefix) {
      try { lease.withdraw(this.#sql, this.name) } catch (error) { this.#options.report?.(error) }
    }
    // Keep renewing ownership until local work finishes or the bounded handoff starts.
    const deadline = Date.now() + drainMs
    while (Date.now() < deadline && [...this.#open.values()].some(cell => this.#needsHandoff(cell))) await sleep(250)
    await Promise.all([...this.#cells.keys()].map((tenant) => this.#release(tenant, true)))
    await Promise.all(this.#closing.values())
    await this.#leases.close()
    if (this.#sql.isOpen) this.#sql.close()
  }

  async #activate(tenant: string, wait: boolean): Promise<Cell> {
    await this.#closing.get(tenant)
    const sql = this.#sql
    let holding: Awaited<ReturnType<Leases['acquire']>>
    let awaited: number | undefined
    for (let waited = 0; ; waited++) {
      const at = await lease.holder(sql, tenant)
      // A lease in this pod's name that it does not have is one it held before it restarted: free once it runs out.
      // The one waited for is the holder found first: a later one took the tenant since, and answers.
      if (at?.live && at.pod !== this.name && (!wait || (awaited ?? at.epoch) !== at.epoch)) throw new Elsewhere(tenant, at.pod)
      awaited ??= at?.epoch
      // Tenants that are being opened at this moment are not counted: a few more than it may is no harm, what the
      // sandboxes hold together is limited apart.
      if (!at?.live && this.#open.size >= (this.#options.capacity ?? CAPACITY)) throw new Full()
      holding = await this.#leases.acquire(tenant)
      if (holding) this.#seen.set(tenant, holding.epoch)
      if (holding) break
      if (waited >= 40) throw new Error(`tenant ${tenant} is held by another pod`)
      if (at?.live) await sleep(1000)
    }
    try {
      const { models, minds, policy, report, connect, cloud, fleet, workers, subagents, limits, toolbox, skills, budget } = this.#options
      const assets = this.#options.assets?.get(tenant)
      return await Cell.open({ routerDirect: !!this.#options.routerDirect, localRecall: !!this.#options.localRecall, ...(assets ? { assets } : {}), home: home(this.#options.root, tenant), models, minds, notify: (notice) => this.#tell(tenant, notice),
        machines: { tenant, ...(connect ? { connect } : {}), ...(cloud ? { cloud } : {}), ...(fleet ? { fleet } : {}) },
        ...(workers ? { workers } : {}), ...(subagents ? { subagents } : {}), ...(limits ? { limits } : {}), ...(toolbox ? { toolbox } : {}), ...(skills ? { skills } : {}), ...(budget ? { budget } : {}), ...(policy ? { policy } : {}), ...(report ? { report } : {}) })
    } catch (error) {
      await this.#leases.release(tenant).catch(() => {})
      throw error
    }
  }

  #tell(tenant: string, notice: Notice): void {
    for (const listener of this.#listeners.get(tenant) ?? []) listener(notice)
  }

  /**
   * Releases the tenants with nothing under way, and takes up those whose pod stopped renewing: their work, which
   * nobody may be asking about, goes on here.
   */
  async #sweep(): Promise<void> {
    this.#options.fleet?.store.refreshContacts()
    for (const [tenant, opening] of this.#cells) {
      const cell = await opening.catch(() => undefined)
      if (cell && cell.idle() >= (this.#options.hibernate ?? HIBERNATE)) await this.#release(tenant).catch(this.#options.report ?? (() => {}))
    }
    if (this.#closed) return
    // Only what one of this deployment's pods left: the database may serve others.
    const peers = this.#options.peerPrefix ? lease.members(this.#sql, this.#options.peerPrefix, true) : this.#options.peers ?? []
    // Standalone instances also need to recover their own work after a restart without a new request.
    const owners = peers.includes(this.name) ? peers : [...peers, this.name]
    for (const orphan of lease.orphans(this.#sql, owners, 20)) {
      if (this.#closed || this.#open.size >= (this.#options.capacity ?? CAPACITY)) return
      // Another pod may take it first, or the tenant may not open: either way it is not this pod's.
      await this.cell(orphan.tenant).catch(() => {})
    }
  }

  /**
   * Tells those who watch a tenant here that another pod ran it since this one did: what happened there they have
   * not seen, also when that pod released the tenant again meanwhile.
   */
  async #watch(): Promise<void> {
    const away = [...this.#listeners.keys()].filter((tenant) => !this.#cells.has(tenant))
    for (const [tenant, epoch] of lease.epochs(this.#sql, away)) {
      if (epoch === this.#seen.get(tenant)) continue
      this.#seen.set(tenant, epoch)
      this.#tell(tenant, { type: 'moved' })
    }
  }

  /** Broken state must not prevent shutdown. Preserve the lease for recovery and report the read error. */
  #needsHandoff(cell: Cell | undefined): boolean {
    try { return cell?.busy ?? true }
    catch (error) {
      this.#options.report?.(error)
      return true
    }
  }

  #release(tenant: string, leave = false): Promise<void> {
    const done = (async () => {
      const busy = leave && this.#needsHandoff(this.#open.get(tenant))
      const cell = await this.#drop(tenant)
      if (cell) await (busy ? this.#leases.handOff(tenant) : this.#leases.release(tenant))
    })()
    const settled = done.catch(() => {})
    this.#closing.set(tenant, settled)
    void settled.then(() => { if (this.#closing.get(tenant) === settled) this.#closing.delete(tenant) })
    return done
  }

  async #drop(tenant: string): Promise<Cell | undefined> {
    const opening = this.#cells.get(tenant)
    this.#cells.delete(tenant)
    this.#open.delete(tenant)
    const cell = await opening?.catch(() => undefined)
    await cell?.close()
    return cell
  }
}
