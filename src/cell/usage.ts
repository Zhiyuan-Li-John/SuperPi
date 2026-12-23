/**
 * What the models cost a person, day by day: for each model the calls the person's agents and their memory made of it,
 * the tokens it was sent anew and from the provider's cache, those it wrote, and the dollars that came to. A call is
 * counted when it is answered, whoever asked: the Router, a worker, a subagent, a project's lead or one of its members, or memory.
 *
 * A deployment says how many dollars a person may spend in a day. One who has spent them starts no new work that day:
 * no message of theirs is taken, and no ticket's work begins. What is under way goes on to its end. Adapted from
 * SuperPi's daily usage and its limit, which are one person's there; here they are a table of each tenant's state file.
 *
 * A day is a day of UTC, as in SuperPi: it begins at 8 in the morning in China.
 */
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { Store } from '../app/store.ts'

/** What one model was asked and answered in a day: `input` is what it was sent anew, `cached` what it read from the provider's cache. */
export type Spent = { model: string; calls: number; input: number; cached: number; output: number; cost: number }

/** A day as the person sees it: what it cost so far, of how much it may, and what each model had of it, the dearest first. */
export type Day = { day: string; cost: number; limit?: number; models: Spent[] }

const today = (): string => new Date().toISOString().slice(0, 10)

export class Usage {
  readonly #store: Store
  readonly #limit: number | undefined

  /** `limit` is the dollars the person may spend in a day; without one they may spend any. */
  constructor(store: Store, limit?: number) {
    this.#store = store
    this.#limit = limit
    store.db.exec(`CREATE TABLE IF NOT EXISTS usage (day TEXT NOT NULL, model TEXT NOT NULL, calls INTEGER NOT NULL, input INTEGER NOT NULL, cached INTEGER NOT NULL,
      output INTEGER NOT NULL, cost REAL NOT NULL, PRIMARY KEY (day, model))`)
    store.db.exec(`CREATE TABLE IF NOT EXISTS usage_compaction (model TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY (model, response)) WITHOUT ROWID`)
  }

  /** A model answered a call: what that used is today's. An answer that comes as the tenant closes is not counted. */
  add(message: Pick<AssistantMessage, 'provider' | 'model' | 'usage'>, compactionResponseId?: string, onCharge?: (usd: number) => void): void {
    const { db } = this.#store, { usage } = message, model = `${message.provider}/${message.model}`
    if (!db.isOpen) return
    const record = () => {
      db.prepare(`INSERT INTO usage VALUES (?, ?, 1, ?, ?, ?, ?) ON CONFLICT (day, model) DO UPDATE SET calls = calls + 1, input = input + excluded.input,
      cached = cached + excluded.cached, output = output + excluded.output, cost = cost + excluded.cost`)
        .run(today(), model, usage.input + usage.cacheWrite, usage.cacheRead, usage.output, usage.cost.total)
      onCharge?.(usage.cost.total)
    }
    // A retry can produce a new billable answer. Deduplicate only a repeated provider receipt, even
    // across a restart or midnight. Commit the receipt and its charge together.
    if (compactionResponseId) this.#store.atomic(() => {
      if (db.prepare('INSERT INTO usage_compaction VALUES (?, ?) ON CONFLICT DO NOTHING').run(model, compactionResponseId).changes) record()
    })
    else if (onCharge) this.#store.atomic(record)
    else record()
  }

  /** Today so far. */
  today(): Day {
    const day = today()
    const models = this.#store.db.prepare('SELECT model, calls, input, cached, output, cost FROM usage WHERE day = ? ORDER BY cost DESC, model').all(day)
      .map((row) => ({ model: String(row.model), calls: Number(row.calls), input: Number(row.input), cached: Number(row.cached), output: Number(row.output), cost: Number(row.cost) }))
    return { day, cost: models.reduce((sum, model) => sum + model.cost, 0), ...(this.#limit === undefined ? {} : { limit: this.#limit }), models }
  }

  /** Why no new work starts for the person now, in words for them: they spent what a day may cost. Undefined while they have not. */
  over(): string | undefined {
    if (this.#limit === undefined) return undefined
    const { cost } = this.today()
    return cost >= this.#limit ? `模型用量已经到了每天的上限（已用 $${cost.toFixed(2)}，上限 $${this.#limit.toFixed(2)}），北京时间早上 8 点起重新计算。` : undefined
  }
}
