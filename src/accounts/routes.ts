// What a browser asks of the accounts: a picture to read off, a code to a phone, signing in with one or with a password,
// a new password, the profile of whoever is new, who is signed in and where, and for an administrator the people. Any pod answers these: no tenant need be at work.
// A request is told here by its route, its body and where it came from, and answered with a value; the sign-in a
// browser is to carry from then on, or to lose; and the sign-ins that ended, whose open streams end with them.

import { type Accounts, NoAccount, type Person, PHONE } from './accounts.ts'
import { type Purpose, PURPOSES } from './codes.ts'
import { picture } from './captcha.ts'
import type { Sms } from './sms.ts'

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR
/** How many codes are sent: to one phone one a minute and ten a day, from one address twenty an hour, and to everybody a day as many as the deployment sets. */
export const SENT = { each: MINUTE, daily: 10, hourly: 20, all: 1000 }
/** How many pictures to read off one address is drawn a minute. */
export const DRAWN = 60
/** How many wrong passwords a phone number takes before its password is locked, and for how long. */
export const WRONG = { max: 5, ms: 15 * MINUTE }

export type Asked = { route: string; body: Record<string, unknown>; address: string; label: string; signedIn?: { signIn: string; person: Person } | undefined }
export type Answer = { value: unknown; token?: string | null; ended?: string[] }

/** Whether a path is answered here. */
export const isAccount = (path: string): boolean => /^\/api\/(auth\/|me$|sign-out$|sign-ins\/|people(\/|$))/.test(path)

const WRONG_CODE = '验证码不正确或已过期', WRONG_PASSWORD = '账号或密码不正确'
const text = (value: unknown): string => (typeof value === 'string' ? value : '')

export function accountRoutes(accounts: Accounts, options: { sms: Sms; daily?: number }): (asked: Asked) => Promise<Answer> {
  const { signIns, codes, limits } = accounts
  const phoneOf = (value: unknown): string => {
    const phone = text(value).trim()
    if (!PHONE.test(phone)) throw new NoAccount('请输入 11 位手机号', 400)
    return phone
  }
  /** Sends the phone a code, unless too many were sent. */
  const send = async (phone: string, purpose: Purpose, address: string): Promise<void> => {
    if (!limits.take(`sms:phone:${phone}`, 1, SENT.each)) throw new NoAccount('发送太频繁，请 60 秒后再试', 429)
    if (!limits.take(`sms:day:${phone}`, SENT.daily, DAY)) throw new NoAccount('这个手机号今天收到的验证码太多了，请明天再试', 429)
    if (!limits.take(`sms:from:${address}`, SENT.hourly, HOUR)) throw new NoAccount('发送太频繁，请稍后再试', 429)
    if (!limits.take('sms:all', options.daily ?? SENT.all, DAY)) throw new NoAccount('今天的短信已经发完了，请明天再试', 429)
    // A new password is for a person there is. Whoever asks is not told whether the number is one's: nothing is sent to nobody's.
    if (purpose === 'reset' && !accounts.byPhone(phone)) return
    await options.sms(phone, codes.make(phone, purpose), purpose)
  }
  /** Whether this is the password of whoever signs in as this: with their number, or with their username. Too many wrong ones lock the password for a while; the codes sent to the phone still work. */
  const matches = async (account: string, password: string): Promise<boolean> => {
    const key = `password:${accounts.byAccount(account)?.phone ?? account.toLowerCase()}`
    if (limits.full(key, WRONG.max, WRONG.ms)) throw new NoAccount('密码输错次数过多，请 15 分钟后再试，或者用短信验证码', 429)
    if (await accounts.matches(account, password)) return (limits.clear(key), true)
    limits.take(key, WRONG.max, WRONG.ms)
    return false
  }
  /** The person signs in, in this browser. */
  const enter = (person: Person, label: string, more: Record<string, unknown> = {}, ended: string[] = []): Answer => {
    if (person.disabled) throw new NoAccount('这个账号已被停用，请联系管理员', 403)
    return { value: { person, ...more }, token: signIns.issue(person.id, label, 'browser').token, ended }
  }

  return async ({ route, body, address, label, signedIn }) => {
    // Four characters in a picture, which whoever asks for a code to a phone they are not signed in with reads off first.
    if (route === 'GET /api/auth/captcha') {
      if (!limits.take(`captcha:from:${address}`, DRAWN, MINUTE)) throw new NoAccount('操作太频繁，请稍后再试', 429)
      const { id, text } = accounts.captchas.make()
      return { value: { id, image: `data:image/png;base64,${picture(text).toString('base64')}`, ...(options.sms.logOnly ? { logOnly: true } : {}) } }
    }
    // A code to a phone: to sign in, for a new password, or, to the phone of whoever is signed in, to confirm that it is them.
    if (route === 'POST /api/auth/sms/send') {
      const purpose = PURPOSES.find((each) => each === body.purpose)
      if (!purpose) throw new NoAccount('A code is for signing in, for a new password, or for confirming', 400)
      if (purpose === 'confirm' && !signedIn) throw new NoAccount('需要登录', 401)
      const phone = purpose === 'confirm' ? signedIn!.person.phone : phoneOf(body.phone)
      if (purpose !== 'confirm' && !accounts.captchas.check(text(body.captchaId), text(body.captcha))) throw new NoAccount('图形验证码不正确或已过期', 400, { captcha: true })
      await send(phone, purpose, address)
      // Describe the delivery channel, never whether a password-reset account exists.
      return { value: { delivery: options.sms.logOnly ? 'log' : 'sms' } }
    }
    // Signing in with the code: a phone number that is new is a new person, whose profile their page asks for next.
    if (route === 'POST /api/auth/sms/verify') {
      const phone = phoneOf(body.phone)
      if (!codes.check(phone, 'sign-in', text(body.code))) throw new NoAccount(WRONG_CODE, 400)
      return enter(accounts.byPhone(phone) ?? accounts.add(phone), label)
    }
    // Signing in with the password, as the phone number or as the username. Which of the two was wrong is not told.
    if (route === 'POST /api/auth/login') {
      const account = text(body.account).trim()
      if (!account) throw new NoAccount('请输入手机号或用户名', 400)
      if (!(await matches(account, text(body.password)))) throw new NoAccount(WRONG_PASSWORD, 400)
      return enter(accounts.byAccount(account)!, label)
    }
    // A new password, with a code sent to the phone: the person is signed out everywhere else, and in here.
    if (route === 'POST /api/auth/password/reset') {
      const phone = phoneOf(body.phone), person = accounts.byPhone(phone)
      if (!codes.check(phone, 'reset', text(body.code)) || !person) throw new NoAccount(WRONG_CODE, 400)
      await accounts.setPassword(person.id, text(body.password))
      limits.clear(`password:${phone}`)
      return enter(accounts.person(person.id)!, label, {}, signIns.end(person.id))
    }

    if (!signedIn) throw new NoAccount('需要登录', 401)
    const { person, signIn } = signedIn
    // Who they are, their sign-ins, and whether they showed lately that it is them.
    if (route === 'GET /api/me') return { value: { person, signIn, signIns: signIns.of(person.id), confirmed: signIns.confirmed(signIn) } }
    if (route === 'PATCH /api/me') return { value: { person: accounts.rename(person.id, text(body.name)) } }
    // Whether a username is free, for whoever is choosing one.
    if (route === 'POST /api/auth/username') {
      const refused = accounts.taken(text(body.username).trim())
      return { value: refused ? { free: false, why: refused } : { free: true } }
    }
    // The profile of whoever is new, filled in once by whoever showed lately that it is them, which signing in does:
    // it sets their password, so every other sign-in of theirs ends.
    if (route === 'POST /api/auth/profile') {
      signIns.need(signIn)
      const completed = await accounts.complete(person.id, { username: text(body.username), name: text(body.name), password: text(body.password), email: text(body.email),
        organization: text(body.organization), referral: text(body.referral) })
      limits.clear(`password:${person.phone}`)
      return { value: { person: completed }, ended: signIns.end(person.id, signIn) }
    }
    // Showing that it is them: with a code sent to their phone, or with their password.
    if (route === 'POST /api/auth/reverify') {
      const byCode = typeof body.code === 'string'
      if (!(byCode ? codes.check(person.phone, 'confirm', text(body.code)) : await matches(person.phone, text(body.password)))) throw new NoAccount(byCode ? WRONG_CODE : '密码不正确', 400)
      signIns.confirm(signIn)
      return { value: {} }
    }
    // Their password, set or changed by whoever showed lately that it is them: every other sign-in of theirs ends.
    if (route === 'POST /api/auth/password') {
      signIns.need(signIn)
      await accounts.setPassword(person.id, text(body.password))
      limits.clear(`password:${person.phone}`)
      return { value: { person: accounts.person(person.id) }, ended: signIns.end(person.id, signIn) }
    }
    // A sign-in is ended by its person: this one, which takes the browser's cookie, or another of theirs.
    const ending = route === 'POST /api/sign-out' ? signIn : /^DELETE \/api\/sign-ins\/([\w-]{1,40})$/.exec(route)?.[1]
    if (ending) {
      if (!signIns.revoke(ending, person.id)) throw new NoAccount('没有这个登录', 404)
      return { value: { signIns: signIns.of(person.id) }, ended: [ending], ...(ending === signIn ? { token: null } : {}) }
    }
    // The people, for an administrator: who there is, stopping one or letting them in again, and removing one.
    if (!/ \/api\/people(\/|$)/.test(route)) throw new NoAccount('Not found', 404)
    if (!person.admin) throw new NoAccount('只有管理员可以管理成员', 403)
    const people = () => ({ people: accounts.people().map((each) => { const theirs = signIns.of(each.id); return { ...each, signIns: theirs.length, lastUsed: Math.max(0, ...theirs.map((one) => one.lastUsed)) } }) })
    if (route === 'GET /api/people') return { value: people() }
    const [, method, id, act] = /^(POST|DELETE) \/api\/people\/([0-9a-f-]{36})(?:\/(disable|enable))?$/.exec(route) ?? []
    if (!id || (method === 'POST') !== !!act) throw new NoAccount('Not found', 404)
    if (id === person.id) throw new NoAccount('不能停用或删除自己')
    const ended = act ? accounts.disable(id, act === 'disable') : accounts.remove(id)
    return { value: people(), ended }
  }
}
