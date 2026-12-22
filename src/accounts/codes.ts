// The codes sent to a phone, which show that whoever enters one has the phone: six digits, valid five minutes, used
// once, and void after five wrong tries. A phone has one code per purpose at a time; a fresh one voids the one before.
// Only a code's hash is kept.

import { createHash, randomInt } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

/** What a code is for: signing in (which registers a phone that is new), a new password, or confirming who is signed in. */
export type Purpose = 'sign-in' | 'reset' | 'confirm'
export const PURPOSES: readonly Purpose[] = ['sign-in', 'reset', 'confirm']
/** How long a code is valid: 5 minutes. */
export const CODE_MS = 5 * 60_000
/** How many wrong tries a code takes before it is void. */
export const TRIES = 5

const hashOf = (phone: string, purpose: Purpose, code: string): string => createHash('sha256').update(`${phone}:${purpose}:${code}`).digest('hex')

export class Codes {
  readonly #db: DatabaseSync
  readonly #now: () => number

  constructor(db: DatabaseSync, now: () => number) {
    this.#db = db
    this.#now = now
    db.exec(`CREATE TABLE IF NOT EXISTS code (phone TEXT NOT NULL, purpose TEXT NOT NULL, hash TEXT NOT NULL, expires INTEGER NOT NULL, tries INTEGER NOT NULL,
      PRIMARY KEY (phone, purpose)) STRICT`)
  }

  /** A fresh code for the phone, to be sent to it: the one before, for the same purpose, is void. */
  make(phone: string, purpose: Purpose): string {
    const code = String(randomInt(1_000_000)).padStart(6, '0'), now = this.#now()
    this.#db.prepare('DELETE FROM code WHERE expires <= ?').run(now)
    this.#db.prepare('INSERT INTO code (phone, purpose, hash, expires, tries) VALUES (?, ?, ?, ?, 0) ON CONFLICT (phone, purpose) DO UPDATE SET hash = excluded.hash, expires = excluded.expires, tries = 0')
      .run(phone, purpose, hashOf(phone, purpose, code), now + CODE_MS)
    return code
  }

  /** Whether `code` is the phone's current one for the purpose. It is used up when it is; a wrong one is a try, and the last try voids the code. */
  check(phone: string, purpose: Purpose, code: string): boolean {
    // Whoever deletes the row has the code: a second use, on this pod or another, finds none.
    if (this.#db.prepare('DELETE FROM code WHERE phone = ? AND purpose = ? AND hash = ? AND expires > ?').run(phone, purpose, hashOf(phone, purpose, code), this.#now()).changes === 1) return true
    this.#db.prepare('UPDATE code SET tries = tries + 1 WHERE phone = ? AND purpose = ?').run(phone, purpose)
    this.#db.prepare('DELETE FROM code WHERE phone = ? AND purpose = ? AND tries >= ?').run(phone, purpose, TRIES)
    return false
  }
}
