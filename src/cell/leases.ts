import * as lease from '../db/lease.ts'
import type { Holding } from '../db/lease.ts'

/** Seconds between renewals: a lease outlives two failed renewals in a row. */
export const EVERY = 10

export type LeasesOptions = {
  /** The tenant now belongs to another pod: stop its Engine, its Router and its workers, and drop its state at once. */
  onLost: (tenant: string) => void
  ttl?: number
  every?: number
}

/**
 * The leases one pod holds. Renews them all in one statement, and reports each one taken over, once.
 * A failed renewal changes nothing: only the database saying a lease is gone counts as losing it.
 */
export class Leases {
  readonly #sql: lease.Leasing
  readonly #pod: string
  readonly #ttl: number
  readonly #onLost: (tenant: string) => void
  readonly #held = new Map<string, number>()
  readonly #timer: NodeJS.Timeout
  #renewing: Promise<void> | undefined

  constructor(sql: lease.Leasing, pod: string, options: LeasesOptions) {
    this.#sql = sql
    this.#pod = pod
    this.#ttl = options.ttl ?? lease.TTL
    this.#onLost = options.onLost
    this.#timer = setInterval(() => void this.renew(), (options.every ?? EVERY) * 1000)
  }

  holding(tenant: string): Holding | undefined {
    const epoch = this.#held.get(tenant)
    return epoch === undefined ? undefined : { tenant, epoch }
  }

  async acquire(tenant: string): Promise<Holding | undefined> {
    const epoch = await lease.acquire(this.#sql, tenant, this.#pod, this.#ttl)
    if (epoch === undefined) return undefined
    this.#held.set(tenant, epoch)
    return { tenant, epoch }
  }

  /** Renews every held lease now. Resolves when this or the renewal already running ends. */
  renew(): Promise<void> {
    this.#renewing ??= this.#renewOnce().finally(() => (this.#renewing = undefined))
    return this.#renewing
  }

  /** Hibernates the tenant. If this fails, the lease expires and the sweeper places the tenant again. */
  async release(tenant: string): Promise<void> {
    const holding = await this.#drop(tenant)
    if (holding) await lease.release(this.#sql, holding)
  }

  /** Gives the tenant to another pod while this one drains. */
  async handOff(tenant: string): Promise<void> {
    const holding = await this.#drop(tenant)
    if (holding) await lease.handOff(this.#sql, holding)
  }

  /** Stops renewing. The leases still held expire unless released or handed off first. */
  async close(): Promise<void> {
    clearInterval(this.#timer)
    await this.#renewing
  }

  async #renewOnce() {
    const holdings = [...this.#held].map(([tenant, epoch]) => ({ tenant, epoch }))
    let lost: Holding[] = []
    try { lost = lease.renew(this.#sql, holdings, this.#ttl) } catch { /* The file is busy: the next round renews. */ }
    for (const holding of lost) this.#lose(holding)
  }

  /** Stops renewing the tenant, and waits out a renewal that may still extend it. */
  async #drop(tenant: string): Promise<Holding | undefined> {
    const holding = this.holding(tenant)
    this.#held.delete(tenant)
    await this.#renewing
    return holding
  }

  #lose(holding: Holding) {
    if (this.#held.get(holding.tenant) !== holding.epoch) return
    this.#held.delete(holding.tenant)
    this.#onLost(holding.tenant)
  }
}
