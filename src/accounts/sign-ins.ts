// Who a request is. After p3's plugins/sign-in (2026-11-27): a sign-in is one browser or program signed in as a person,
// behind a token `<id>.<secret>` of which only the secret's SHA-256 hash is kept, compared in constant time; a browser
// carries it in a signed cookie that scripts of the page do not read, anything else as a bearer token; a sign-in unused
// for 30 days ends, and one that is revoked ends at once.
// What is ours: a sign-in knows when its person last showed that it is them, with a code sent to their phone or their
// password, which signing in does too. What reaches into a person's machines asks for that to be recent.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { NoAccount, type Person } from './accounts.ts'

/** How long a sign-in lives unused: 30 days. */
export const IDLE_MS = 30 * 24 * 60 * 60_000
/** How long the cookie lives in the browser: 400 days, the most a browser keeps one. The sign-in behind it ends sooner. */
const COOKIE_S = 400 * 24 * 60 * 60
/** How often a sign-in's last use is written at most: once a minute. */
const TOUCH_MS = 60_000
/** How long a person's showing that it is them counts: 10 minutes. */
export const CONFIRM_MS = 10 * 60_000

/** A sign-in as it is shown: never a token or a hash. A `token` is a program's, made by whoever runs the deployment. */
export type SignIn = { id: string; person: string; label: string; kind: 'browser' | 'token'; created: number; lastUsed: number }

const newToken = (bytes = 32): string => randomBytes(bytes).toString('base64url')
const hashToken = (token: string): string => createHash('sha256').update(token).digest('hex')
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

export class SignIns {
  readonly #db: DatabaseSync
  readonly #now: () => number
  readonly #person: (id: string) => Person | undefined
  /** The cookie's key, made once per deployment: its id names the cookie, its secret signs it. */
  readonly #key: { name: string; secret: string }

  constructor(db: DatabaseSync, now: () => number, person: (id: string) => Person | undefined) {
    this.#db = db
    this.#now = now
    this.#person = person
    db.exec(`CREATE TABLE IF NOT EXISTS cookie_key (one INTEGER PRIMARY KEY CHECK (one = 1), id TEXT NOT NULL, secret TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS sign_in (id TEXT PRIMARY KEY, hash TEXT NOT NULL, person TEXT NOT NULL REFERENCES person (id) ON DELETE CASCADE, label TEXT NOT NULL,
        kind TEXT NOT NULL, created INTEGER NOT NULL, last_used INTEGER NOT NULL, confirmed INTEGER NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS sign_in_person ON sign_in (person)`)
    // Whichever pod opens the file first makes the key; the others read it.
    db.prepare('INSERT INTO cookie_key (one, id, secret) VALUES (1, ?, ?) ON CONFLICT DO NOTHING').run(newToken(8), newToken(32))
    const key = db.prepare('SELECT id, secret FROM cookie_key').get()!
    this.#key = { name: `superpi-${String(key.id)}`, secret: String(key.secret) }
  }

  /** A new sign-in of the person, who has just shown that it is them: its id and its token, which is shown once and kept only hashed. */
  issue(person: string, label: string, kind: SignIn['kind']): { id: string; token: string } {
    if (!this.#person(person)) throw new NoAccount('没有这个成员')
    const id = newToken(12), secret = newToken(32), now = this.#now()
    this.#db.prepare('INSERT INTO sign_in (id, hash, person, label, kind, created, last_used, confirmed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, hashToken(secret), person, label.slice(0, 120), kind, now, now, now)
    return { id, token: `${id}.${secret}` }
  }

  /** The sign-in `token` authenticates as and its person, or undefined: unknown, revoked, expired, malformed, or of a person who may not sign in. Its last use is written at most once a minute. */
  verify(token: string): { signIn: string; person: Person } | undefined {
    const dot = token.indexOf('.')
    if (dot <= 0) return undefined
    const id = token.slice(0, dot)
    const row = this.#db.prepare('SELECT hash, person, last_used FROM sign_in WHERE id = ?').get(id)
    if (!row || !same(hashToken(token.slice(dot + 1)), String(row.hash))) return undefined
    const now = this.#now(), used = Number(row.last_used)
    if (now - used > IDLE_MS) return void this.revoke(id)
    if (now - used > TOUCH_MS) this.#db.prepare('UPDATE sign_in SET last_used = ? WHERE id = ?').run(now, id)
    const person = this.#person(String(row.person))
    return person && !person.disabled ? { signIn: id, person } : undefined
  }

  /** Whether the sign-in is still there: for what stays open after its request was let in. */
  live(id: string): boolean {
    return this.#db.prepare('SELECT 1 FROM sign_in WHERE id = ?').get(id) !== undefined
  }

  /** A person's sign-ins, the newest first. */
  of(person: string): SignIn[] {
    return this.#db.prepare('SELECT id, person, label, kind, created, last_used FROM sign_in WHERE person = ? ORDER BY created DESC, rowid DESC').all(person)
      .map((row) => ({ id: String(row.id), person: String(row.person), label: String(row.label), kind: row.kind as SignIn['kind'], created: Number(row.created), lastUsed: Number(row.last_used) }))
  }

  /** Ends the sign-in at once: its token authenticates nothing more. With `of`, only when it is that person's. */
  revoke(id: string, of?: string): boolean {
    return (of === undefined ? this.#db.prepare('DELETE FROM sign_in WHERE id = ?').run(id)
      : this.#db.prepare('DELETE FROM sign_in WHERE id = ? AND person = ?').run(id, of)).changes === 1
  }

  /** Ends the person's sign-ins at once, all but `keep`: those that ended. */
  end(person: string, keep?: string): string[] {
    const ended = this.of(person).map((each) => each.id).filter((id) => id !== keep)
    for (const id of ended) this.revoke(id)
    return ended
  }

  /** The person of the sign-in has just shown that it is them. */
  confirm(id: string): void {
    this.#db.prepare('UPDATE sign_in SET confirmed = ? WHERE id = ?').run(this.#now(), id)
  }

  /** Whether the person of the sign-in showed that it is them within the last 10 minutes. */
  confirmed(id: string): boolean {
    const row = this.#db.prepare('SELECT confirmed FROM sign_in WHERE id = ?').get(id)
    return !!row && this.#now() - Number(row.confirmed) <= CONFIRM_MS
  }

  /** Refuses what needs the person to have shown lately that it is them, in a way their page takes as the question to do so. */
  need(id: string): void {
    if (!this.confirmed(id)) throw new NoAccount('这个操作需要先验证身份', 403, { confirm: true })
  }

  // What a request carries.

  /** The `Set-Cookie` that carries the token for a browser, signed; `secure` for one that came over https. */
  cookie(token: string, secure: boolean): string {
    return `${this.#key.name}=${token}.${this.#sign(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_S}${secure ? '; Secure' : ''}`
  }

  /** The `Set-Cookie` that takes the cookie away. */
  noCookie(): string {
    return `${this.#key.name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
  }

  /** Who the request is: by its bearer token first, else by its signed cookie. */
  authenticate(headers: { authorization?: string | undefined; cookie?: string | undefined }): { signIn: string; person: Person } | undefined {
    const bearer = /^Bearer\s+(\S+)$/i.exec(headers.authorization ?? '')?.[1]
    const token = bearer ?? this.#cookieToken(headers.cookie ?? '')
    return token === undefined ? undefined : this.verify(token)
  }

  #sign(token: string): string {
    return createHmac('sha256', this.#key.secret).update(token).digest('base64url')
  }

  /** The token of the sign-in cookie, when its signature is this deployment's. */
  #cookieToken(header: string): string | undefined {
    for (const part of header.split(';')) {
      const at = part.indexOf('=')
      if (at < 0 || part.slice(0, at).trim() !== this.#key.name) continue
      const value = part.slice(at + 1).trim(), dot = value.lastIndexOf('.')
      if (dot > 0 && same(value.slice(dot + 1), this.#sign(value.slice(0, dot)))) return value.slice(0, dot)
    }
    return undefined
  }
}
