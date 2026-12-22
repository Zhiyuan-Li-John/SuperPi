import { Effects, Later } from '../app/effects.ts'
import { Outbox, type OutboxHost } from '../app/outbox.ts'
import { Passes } from '../app/passes.ts'
import { Store } from '../app/store.ts'
import { Engine, type Assessor, type EngineOptions, type Executor, type Policy, type ReceiveResult, type SourceScope, type Trigger } from '../core/index.ts'
import { type Health, HealthBoard } from '../infra/health.ts'
import { everySource, ownerPolicy } from './policy.ts'

/** The effect queue as the tenant's parts get it. */
export type Queue = Pick<Effects, 'enqueue' | 'cancel' | 'handle' | 'pending' | 'idle' | 'kick'>

/**
 * What the kernel leaves to others: who judges an Eval's candidate, who runs Assignments, and where messages go.
 * They are made from the tenant, whose queue they register their effects with and whose Engine they call back.
 */
export type Parts = {
  assessor: Assessor
  executor: Executor
  send: OutboxHost['send']
  prepareTicket?: NonNullable<EngineOptions['prepareTicket']>
  emit?: NonNullable<EngineOptions['emit']>
}

/** `report` also receives the errors thrown by Store afterCommit callbacks. */
export type TenantOptions = { policy?: () => Policy; scope?: SourceScope; report?: (error: unknown) => void }

/**
 * One tenant's Engine on this pod, as the prototype's Runtime is one deployment: it opens the tenant's state, makes the
 * Engine, the effect queue, the Outbox and the passes, and starts and stops them.
 *
 * The state is a SQLite file in the tenant's directory, which only the pod that holds the tenant has open: what a
 * transaction wrote is stored when it ends, so nothing waits to be made durable elsewhere.
 */
export class Tenant {
  readonly store: Store
  readonly effects: Queue
  readonly outbox: Outbox
  readonly engine: Engine
  readonly passes: Passes
  readonly #queue: Effects
  readonly #board = new HealthBoard()
  readonly #runtime = this.#board.claim('runtime', { state: 'starting', detail: '' })
  readonly #stopped = new AbortController()
  readonly #report: (error: unknown) => void
  #closing = false
  #closed: Promise<void> | undefined

  /** Opens the tenant's state file and makes its parts. Nothing runs until start(). */
  static open(path: string, parts: (tenant: Tenant) => Parts, options: TenantOptions = {}): Tenant {
    return new Tenant(new Store(path, options.report), parts, options)
  }

  private constructor(store: Store, parts: (tenant: Tenant) => Parts, options: TenantOptions) {
    this.store = store
    this.#report = options.report ?? (() => {})
    const queue = this.#queue = new Effects(store, this.#board)
    this.effects = {
      enqueue: (kind, key, payload) => queue.enqueue(kind, key, payload),
      cancel: (kind, key) => queue.cancel(kind, key),
      pending: (kind, key) => queue.pending(kind, key),
      idle: (kind) => queue.idle(kind),
      kick: () => queue.kick(),
      handle: (kind, run, options) => queue.handle(kind, async (payload, key) => {
        try {
          await run(payload, key)
        } catch (error) {
          // The queue keeps the effect and tries it again; whoever watches the pod hears why it failed.
          if (!(error instanceof Later)) this.#report(new Error(`The ${kind} effect ${key} failed`, { cause: error }))
          throw error
        }
      }, options),
    }
    const policy = options.policy ?? ownerPolicy
    const { assessor, executor, send, prepareTicket, emit } = parts(this)
    this.outbox = new Outbox({ store, effects: this.effects, send, paused: () => policy().paused })
    this.engine = new Engine({ repo: store, policy, scope: options.scope ?? everySource, assessor, executor, outbox: this.outbox,
      ...(prepareTicket ? { prepareTicket } : {}), ...(emit ? { emit } : {}) })
    this.passes = new Passes({ engine: { receive: (trigger) => this.engine.receive(trigger), evaluateDue: () => this.engine.evaluateDue() }, effects: queue, health: this.#runtime,
      lifetime: this.#stopped.signal, configured: () => true, closing: () => this.#closing })
  }

  get health(): Readonly<Record<string, Health>> { return this.#board.all }
  /** Aborted when the tenant closes on this pod. */
  get lifetime(): AbortSignal { return this.#stopped.signal }

  /** Starts the passes and the effects. */
  start(): void {
    this.passes.start()
    this.#queue.start()
    this.#runtime.set({ state: 'ready', detail: 'Orchestrator is ready', at: new Date().toISOString() })
  }

  /** Takes in a Source's Trigger and starts a pass for it, which starts its Eval. */
  async receive(trigger: Trigger): Promise<ReceiveResult> {
    return this.passes.receive(trigger)
  }

  /** Runs a synchronous Engine command. */
  async run<T>(work: () => T): Promise<T> {
    return work()
  }

  /** Resolves once no pass runs and no effect that can start now is running. */
  idle(): Promise<void> { return this.passes.idle() }

  /** Stops the passes and the effects, and closes the state. */
  close(): Promise<void> {
    return this.#closed ??= this.#close()
  }

  async #close(): Promise<void> {
    this.#closing = true
    const passes = this.passes.stop()
    this.#stopped.abort()
    await Promise.allSettled([passes, this.#queue.drain()])
    this.store.close()
  }
}
