// How often something may happen: counted per key in a window that begins with the first of them, in the file the
// pods share, so that it holds whichever pod is asked.

import type { DatabaseSync } from 'node:sqlite'

/** The longest window there is: a count older than this is nobody's any more. */
const DAY = 24 * 60 * 60_000

export class Limits {
  readonly #db: DatabaseSync
  readonly #now: () => number
  #swept = 0

  constructor(db: DatabaseSync, now: () => number) {
    this.#db = db
    this.#now = now
    db.exec('CREATE TABLE IF NOT EXISTS tally (key TEXT PRIMARY KEY, start INTEGER NOT NULL, count INTEGER NOT NULL) STRICT')
  }

  /** Counts one more of `key` in its window of `ms`, and tells whether that is still within `max`. */
  take(key: string, max: number, ms: number): boolean {
    const now = this.#now()
    // Counts nobody asks about any more are taken away once an hour.
    if (now - this.#swept > DAY / 24) this.#db.prepare('DELETE FROM tally WHERE start < ?').run((this.#swept = now) - DAY)
    // One statement begins a new window or counts in the one there is, also when two pods count at once.
    const row = this.#db.prepare(`INSERT INTO tally (key, start, count) VALUES (?1, ?2, 1) ON CONFLICT (key) DO UPDATE SET
      count = CASE WHEN start + ?3 <= ?2 THEN 1 ELSE count + 1 END, start = CASE WHEN start + ?3 <= ?2 THEN ?2 ELSE start END RETURNING count`).get(key, now, ms)!
    return Number(row.count) <= max
  }

  /** Whether `key` was counted `max` times in its window of `ms`: nothing is counted. */
  full(key: string, max: number, ms: number): boolean {
    const row = this.#db.prepare('SELECT start, count FROM tally WHERE key = ?').get(key)
    return !!row && Number(row.start) + ms > this.#now() && Number(row.count) >= max
  }

  /** Forgets what was counted of `key`. */
  clear(key: string): void {
    this.#db.prepare('DELETE FROM tally WHERE key = ?').run(key)
  }
}
