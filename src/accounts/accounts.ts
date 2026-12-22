// The people of a deployment. After ScienceClaw's accounts (leadagent, backend/server/users): a person is their phone
// number, which a code sent to it shows they have; whoever signs in with a number that is new is a new person; a person
// may set a password, to sign in with when no code reaches them; and an administrator is whoever's number the
// deployment's settings name. Whoever is new completes their profile before they go on: a username, which they may sign
// in with beside their number, what they go by, a password, their email, where they work, and how they heard of this.
// What is ours: a person is a tenant, by its id. The pods of a deployment share the people, their sign-ins, the codes
// that are out and what is counted against too many tries in one SQLite file beside the leases.

import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Captchas } from './captcha.ts'
import { Codes } from './codes.ts'
import { Limits } from './limits.ts'
import { hashPassword, matchesPassword, PASSWORD } from './passwords.ts'
import { SignIns } from './sign-ins.ts'

/** A phone number a person may have: a mobile number of mainland China. */
export const PHONE = /^1[3-9]\d{9}$/

/** A username: letters, digits, underscores and Chinese characters, 3 to 32 of them, and not digits alone, which a phone number is. */
export const USERNAME = /^(?!\d+$)[a-zA-Z0-9_\u4e00-\u9fff]{3,32}$/
/** The usernames nobody has, for what they would be taken for. */
const RESERVED = new Set(['admin', 'administrator', 'root', 'system', 'superadmin', 'super_admin', 'support', 'test', 'null', 'undefined', 'api', 'www', 'mail', 'ftp', 'help', 'info',
  'webmaster', 'postmaster', 'noreply', 'service', 'bot', 'robot', 'official', 'staff', 'moderator', 'anonymous', 'guest', 'unknown', 'delete', 'deleted'])
/** How a person may have heard of this. */
export const REFERRALS = ['search', 'social', 'friend', 'conference', 'paper', 'other'] as const

/**
 * A person: a tenant, by its id. `password` tells whether they set one. An administrator sees the people, and stops or
 * removes one. `username`, `email`, `organization` and `referral` are their profile, which `complete` tells they filled in.
 */
export type Person = { id: string; phone: string; name: string; admin: boolean; disabled: boolean; password: boolean; created: number
  complete: boolean; username?: string; email?: string; organization?: string; referral?: string }
/** What a new person says of themselves. */
export type Profile = { username: string; name: string; password: string; email: string; organization: string; referral?: string }

/** What is refused, in words for the person, with the status that says how and what else their page is told. */
export class NoAccount extends Error {
  readonly status: number
  readonly more: Record<string, unknown>
  constructor(message: string, status = 409, more: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.more = more
  }
}

/** A phone number as others may see it. */
export const masked = (phone: string): string => `${phone.slice(0, 3)}****${phone.slice(-4)}`

export class Accounts {
  readonly #db: DatabaseSync
  readonly #now: () => number
  readonly #admins: ReadonlySet<string>
  readonly signIns: SignIns
  readonly codes: Codes
  readonly captchas: Captchas
  readonly limits: Limits

  /** Opens the deployment's accounts, in a file all its pods open. `admins` are the phone numbers of its administrators; `now` is the clock, for tests. */
  static open(path: string, options: { admins?: Iterable<string>; now?: () => number } = {}): Accounts {
    mkdirSync(dirname(path), { recursive: true })
    return new Accounts(new DatabaseSync(path), new Set(options.admins), options.now ?? Date.now)
  }

  private constructor(db: DatabaseSync, admins: ReadonlySet<string>, now: () => number) {
    this.#db = db
    this.#now = now
    this.#admins = admins
    db.exec(`PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS person (id TEXT PRIMARY KEY, phone TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password TEXT, disabled INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL,
        username TEXT UNIQUE COLLATE NOCASE, email TEXT, organization TEXT, referral TEXT) STRICT`)
    this.signIns = new SignIns(db, now, (id) => this.person(id))
    this.codes = new Codes(db, now)
    this.captchas = new Captchas(db, now)
    this.limits = new Limits(db, now)
  }

  close(): void {
    this.#db.close()
  }

  #shown(row: Record<string, unknown> | undefined): Person | undefined {
    return row && { id: String(row.id), phone: String(row.phone), name: String(row.name), admin: this.#admins.has(String(row.phone)), disabled: row.disabled === 1,
      password: row.password !== null, created: Number(row.created), complete: row.username !== null,
      ...Object.fromEntries(['username', 'email', 'organization', 'referral'].flatMap((key) => (row[key] === null ? [] : [[key, String(row[key])]]))) }
  }

  /** The people, the earliest first. */
  people(): Person[] {
    return this.#db.prepare('SELECT * FROM person ORDER BY created, rowid').all().map((row) => this.#shown(row)!)
  }

  person(id: string): Person | undefined {
    return this.#shown(this.#db.prepare('SELECT * FROM person WHERE id = ?').get(id))
  }

  /** The person whose phone number this is. */
  byPhone(phone: string): Person | undefined {
    return this.#shown(this.#db.prepare('SELECT * FROM person WHERE phone = ?').get(phone))
  }

  /** The person who signs in as this: with their phone number, or with their username. */
  byAccount(account: string): Person | undefined {
    return PHONE.test(account) ? this.byPhone(account) : this.#shown(this.#db.prepare('SELECT * FROM person WHERE username = ?').get(account))
  }

  /** Why a person cannot have this username, in words for them; nothing when they can. */
  taken(username: string): string | undefined {
    if (username.length < 3) return '用户名至少 3 个字符'
    if (username.length > 32) return '用户名最多 32 个字符'
    if (/^\d+$/.test(username)) return '用户名不能全是数字'
    if (!USERNAME.test(username)) return '仅支持字母、数字、下划线和中文'
    if (RESERVED.has(username.toLowerCase())) return '该用户名为系统保留名称'
    return this.#db.prepare('SELECT 1 FROM person WHERE username = ?').get(username) ? '该用户名已被占用' : undefined
  }

  /** A new person, of the phone number. Without a name they go by their number, masked. `id` names a tenant that is there already, whose person this then is. */
  add(phone: string, name: string = masked(phone), id: string = randomUUID()): Person {
    if (!PHONE.test(phone)) throw new NoAccount('请输入 11 位手机号', 400)
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) throw new NoAccount('A person\'s id is a UUID', 400)
    const shown = this.#name(name)
    // Two pods that add the same number at once make one person: whoever was second is told so.
    const added = this.#db.prepare('INSERT INTO person (id, phone, name, created) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').run(id, phone, shown, this.#now()).changes === 1
    if (!added) throw new NoAccount('这个手机号或者这个成员已经存在')
    return this.person(id)!
  }

  /** The person goes by another name. */
  rename(id: string, name: string): Person {
    this.#db.prepare('UPDATE person SET name = ? WHERE id = ?').run(this.#name(name), id)
    return this.#found(id)
  }

  /** The person's profile, which they fill in once: from then on they have a username and a password to sign in with. */
  async complete(id: string, profile: Profile): Promise<Person> {
    if (this.#found(id).complete) throw new NoAccount('资料已经完善过了')
    const username = profile.username.trim(), name = this.#name(profile.name), email = profile.email.trim(), organization = profile.organization.trim()
    const refused = this.taken(username)
    if (refused) throw new NoAccount(refused, 400)
    if (email.length > 255 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new NoAccount('请输入有效的邮箱地址', 400)
    if (!organization || organization.length > 128) throw new NoAccount('请填写工作单位，最多 128 个字符', 400)
    if (profile.referral && !REFERRALS.some((each) => each === profile.referral)) throw new NoAccount('Unknown referral', 400)
    const password = await this.#hashed(profile.password)
    // Two people who ask for one username at once: whoever was second is told that it is taken.
    const filled = this.#db.prepare('UPDATE OR IGNORE person SET username = ?, name = ?, password = ?, email = ?, organization = ?, referral = ? WHERE id = ? AND username IS NULL')
      .run(username, name, password, email, organization, profile.referral || null, id).changes === 1
    if (!filled) throw new NoAccount('该用户名已被占用', 400)
    return this.person(id)!
  }

  /** The person signs in with this password from now on, beside the codes sent to their phone. */
  async setPassword(id: string, password: string): Promise<void> {
    this.#found(id)
    this.#db.prepare('UPDATE person SET password = ? WHERE id = ?').run(await this.#hashed(password), id)
  }

  /** Whether this is the password of the person who signs in as this. Of nobody's account, or of a person without a password, it is not. */
  matches(account: string, password: string): Promise<boolean> {
    const row = this.#db.prepare(`SELECT password FROM person WHERE ${PHONE.test(account) ? 'phone' : 'username'} = ?`).get(account)
    return matchesPassword(password, typeof row?.password === 'string' ? row.password : undefined)
  }

  /** Stops a person, or lets them in again. One who is stopped is signed out everywhere at once and cannot sign in; what is theirs stays. Those of their sign-ins that ended. */
  disable(id: string, disabled: boolean): string[] {
    this.#found(id)
    this.#db.prepare('UPDATE person SET disabled = ? WHERE id = ?').run(disabled ? 1 : 0, id)
    return disabled ? this.signIns.end(id) : []
  }

  /** Removes a person: their sign-ins end at once, and their number is nobody's. What the tenant stored stays, for whoever runs the deployment. Those of their sign-ins that ended. */
  remove(id: string): string[] {
    this.#found(id)
    const ended = this.signIns.end(id)
    this.#db.prepare('DELETE FROM person WHERE id = ?').run(id)
    return ended
  }

  #found(id: string): Person {
    const found = this.person(id)
    if (!found) throw new NoAccount('没有这个成员', 404)
    return found
  }

  #hashed(password: string): Promise<string> {
    if (password.length < PASSWORD.min || password.length > PASSWORD.max) throw new NoAccount(`密码要有 ${PASSWORD.min} 到 ${PASSWORD.max} 个字符`, 400)
    return hashPassword(password)
  }

  #name(name: string): string {
    const shown = name.trim()
    if (!shown || shown.length > 60) throw new NoAccount('名字不能为空，最多 60 个字符', 400)
    return shown
  }
}
