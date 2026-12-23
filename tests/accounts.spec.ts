import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { inflateSync } from 'node:zlib'
import { Accounts, masked, NoAccount } from '../src/accounts/accounts.ts'
import { CAPTCHA_MS, picture, SIZE } from '../src/accounts/captcha.ts'
import { CODE_MS, TRIES } from '../src/accounts/codes.ts'
import { accountRoutes, type Asked, DRAWN, SENT, WRONG } from '../src/accounts/routes.ts'
import { CONFIRM_MS, IDLE_MS } from '../src/accounts/sign-ins.ts'
import { gateway, logged } from '../src/accounts/sms.ts'

describe('the people of a deployment: their phones, their passwords, and their sign-ins', () => {
  const closing: (() => void)[] = []
  afterEach(() => {
    for (const close of closing.splice(0).reverse()) close()
  })
  const admin = '13800000001', li = '13900000002', wang = '15000000003'
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), 'accounts-'))
    closing.push(() => rmSync(root, { recursive: true, force: true }))
    const clock = { now: 1_800_000_000_000 }
    const open = () => {
      const accounts = Accounts.open(join(root, 'accounts.sqlite'), { admins: [admin], now: () => clock.now })
      closing.push(() => accounts.close())
      return accounts
    }
    return { root, clock, open }
  }
  const minute = 60_000, day = 24 * 60 * minute
  const status = async (run: () => unknown) => { try { await run() } catch (error) { if (error instanceof NoAccount) return [error.status, error.message]; throw error } return undefined }

  test('a person is a phone number, and a tenant; an administrator is whoever\'s number the deployment names', () => {
    const { clock, open } = setup()
    const a = open(), b = open()
    const tenant = '34ab6d1c-86bf-4b32-8bb5-8fc561d9b5c9'
    // The person of a tenant that is there already; and one who goes by their number until they say their name.
    const first = a.add(admin, ' Li ', tenant), second = b.add(li)
    expect(first).toEqual({ id: tenant, phone: admin, name: 'Li', admin: true, disabled: false, password: false, created: clock.now, complete: false })
    expect([second.name, second.admin, masked(li), a.byPhone(li), b.people().map((person) => person.name)]).toEqual(['139****0002', false, '139****0002', second, ['Li', '139****0002']])
    for (const refused of [() => a.add('12345678901'), () => a.add('1380000000'), () => a.add(wang, ''), () => a.add(wang, 'x'.repeat(61)), () => a.add(wang, 'Wang', 'not-a-uuid'),
      () => a.add(li, 'again'), () => a.add(wang, 'again', tenant), () => a.rename(second.id, ' '), () => a.rename('nobody', 'x'), () => a.remove('nobody')]) expect(refused).toThrow(NoAccount)
    expect([b.rename(second.id, ' 王 ').name, a.person(second.id)!.name]).toEqual(['王', '王'])
  })

  test('a code sent to a phone is used once, within five minutes, and is void after five wrong tries; only its hash is kept', () => {
    const { root, clock, open } = setup()
    const a = open(), b = open()
    const code = a.codes.make(li, 'sign-in')
    expect(code).toMatch(/^\d{6}$/)
    expect(readFileSync(join(root, 'accounts.sqlite')).includes(code)).toBe(false)
    // It is the phone's, for its purpose; it is used up on whichever pod, there and here.
    expect([b.codes.check(wang, 'sign-in', code), b.codes.check(li, 'reset', code), b.codes.check(li, 'sign-in', code), a.codes.check(li, 'sign-in', code)]).toEqual([false, false, true, false])
    // A fresh one voids the one before; one that ran out is nobody's.
    const old = a.codes.make(li, 'sign-in'), fresh = b.codes.make(li, 'sign-in')
    if (old !== fresh) expect(a.codes.check(li, 'sign-in', old)).toBe(false)
    expect(a.codes.check(li, 'sign-in', fresh)).toBe(true)
    const late = a.codes.make(li, 'reset')
    clock.now += CODE_MS
    expect(b.codes.check(li, 'reset', late)).toBe(false)
    // The last of the wrong tries voids it: the right one is wrong from then on.
    const guessed = a.codes.make(li, 'confirm')
    const wrong = guessed === '000000' ? '111111' : '000000'
    for (let tried = 0; tried < TRIES; tried++) expect(b.codes.check(li, 'confirm', wrong)).toBe(false)
    expect(a.codes.check(li, 'confirm', guessed)).toBe(false)
  })

  test('what is counted against a limit is counted in a window, on whichever pod', () => {
    const { clock, open } = setup()
    const a = open(), b = open()
    expect([a.limits.take('k', 2, minute), a.limits.full('k', 2, minute), b.limits.take('k', 2, minute), a.limits.full('k', 2, minute), b.limits.take('k', 2, minute), a.limits.take('other', 2, minute)])
      .toEqual([true, false, true, true, false, true])
    // The window began with the first of them, and a new one begins after it.
    clock.now += minute - 1
    expect([a.limits.take('k', 2, minute), b.limits.full('k', 2, minute)]).toEqual([false, true])
    clock.now += 1
    expect([b.limits.full('k', 2, minute), b.limits.take('k', 2, minute), a.limits.take('k', 2, minute), a.limits.take('k', 2, minute)]).toEqual([false, true, true, false])
    a.limits.clear('k')
    expect([b.limits.full('k', 2, minute), b.limits.take('k', 2, minute)]).toEqual([false, true])
  })

  test('a password is kept as a salted hash; it is the person\'s own, of eight characters at least', async () => {
    const { root, open } = setup()
    const a = open(), b = open()
    const person = a.add(li)
    expect(await status(() => a.setPassword(person.id, 'short'))).toEqual([400, '密码要有 8 到 128 个字符'])
    expect(await status(() => a.setPassword('nobody', 'long enough'))).toEqual([404, '没有这个成员'])
    await a.setPassword(person.id, 'correct horse')
    expect(b.person(person.id)!.password).toBe(true)
    expect(readFileSync(join(root, 'accounts.sqlite')).includes('correct horse')).toBe(false)
    expect([await b.matches(li, 'correct horse'), await b.matches(li, 'Correct horse'), await b.matches(li, ''), await b.matches(wang, 'correct horse'), await b.matches(admin, '')]).toEqual([true, false, false, false, false])
    // The same password of two people is kept differently.
    const other = a.add(wang)
    await a.setPassword(other.id, 'correct horse')
    const kept = readFileSync(join(root, 'accounts.sqlite'), 'latin1').match(/scrypt\$15\$[\w-]{22}\$[\w-]{43}/g)
    expect([kept?.length, new Set(kept).size]).toEqual([2, 2])
  })

  test('a sign-in is a token of which only a hash is kept; it ends when it is revoked, unused for 30 days, or its person is stopped or removed', () => {
    const { root, clock, open } = setup()
    const a = open(), b = open()
    const owner = a.add(admin, 'Li'), person = a.add(wang, 'Wang')
    const one = a.signIns.issue(person.id, 'Chrome · macOS', 'browser'), two = a.signIns.issue(person.id, 'a script', 'token'), mine = a.signIns.issue(owner.id, 'Safari', 'browser')
    expect(one.token).toMatch(new RegExp(`^${one.id}\\.[\\w-]{43}$`))
    expect([b.signIns.verify(one.token), b.signIns.verify(`${one.id}.${two.token.split('.')[1]}`), b.signIns.verify(one.id), b.signIns.verify('')]).toEqual([{ signIn: one.id, person }, undefined, undefined, undefined])
    const stored = readFileSync(join(root, 'accounts.sqlite'))
    for (const secret of [one, two, mine].map((issued) => issued.token.split('.')[1]!)) expect(stored.includes(secret)).toBe(false)
    expect(() => a.signIns.issue('nobody', 'x', 'browser')).toThrow(NoAccount)

    // A browser's cookie carries the token signed; a program sends it as a bearer token, which goes first.
    const cookie = a.signIns.cookie(one.token, true)
    expect(cookie).toMatch(/^superpi-[\w-]+=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=34560000; Secure$/)
    const pair = cookie.split(';')[0]!
    expect(b.signIns.authenticate({ cookie: `other=1; ${pair}; more=2` })).toEqual({ signIn: one.id, person })
    expect(b.signIns.authenticate({ cookie: pair, authorization: `Bearer ${mine.token}` })).toEqual({ signIn: mine.id, person: owner })
    expect([b.signIns.authenticate({}), b.signIns.authenticate({ cookie: `${pair}x` }), b.signIns.authenticate({ cookie: pair.replace(one.id, two.id) }), b.signIns.authenticate({ authorization: `Basic ${one.token}` })])
      .toEqual([undefined, undefined, undefined, undefined])

    // Its last use is written at most once a minute.
    clock.now += 30_000
    b.signIns.verify(one.token)
    expect(a.signIns.of(person.id).find((signIn) => signIn.id === one.id)!.lastUsed).toBe(clock.now - 30_000)
    clock.now += 31_000
    b.signIns.verify(one.token)
    expect(a.signIns.of(person.id).find((signIn) => signIn.id === one.id)).toEqual({ id: one.id, person: person.id, label: 'Chrome · macOS', kind: 'browser', created: clock.now - 61_000, lastUsed: clock.now })

    // Whoever signs in has just shown that it is them, which counts for ten minutes, and again from when they show it again.
    clock.now += CONFIRM_MS - 61_000
    expect([a.signIns.confirmed(one.id), a.signIns.need(one.id)]).toEqual([true, undefined])
    clock.now += 1
    expect([b.signIns.confirmed(one.id), b.signIns.confirmed('nothing')]).toEqual([false, false])
    expect(() => b.signIns.need(one.id)).toThrow(expect.objectContaining({ status: 403, message: '这个操作需要先验证身份', more: { confirm: true } }))
    b.signIns.confirm(one.id)
    expect(a.signIns.confirmed(one.id)).toBe(true)

    // Revoked by its person only; unused too long, it ends when it is next shown.
    expect([a.signIns.revoke(two.id, owner.id), a.signIns.live(two.id), a.signIns.revoke(two.id, person.id), b.signIns.live(two.id), b.signIns.verify(two.token)]).toEqual([false, true, true, false, undefined])
    clock.now += IDLE_MS + 1
    expect([b.signIns.verify(one.token), a.signIns.of(person.id)]).toEqual([undefined, []])
    // All of a person's sign-ins end but the one they are in; a person who is stopped has none, and gets none until they are let in again.
    const [here, there, more] = ['Firefox', 'Edge', 'Chrome'].map((label) => a.signIns.issue(person.id, label, 'browser')) as [typeof one, typeof one, typeof one]
    expect([a.signIns.end(person.id, here.id).sort(), b.signIns.of(person.id).map((each) => each.id)]).toEqual([[there.id, more.id].sort(), [here.id]])
    expect([a.disable(person.id, true), b.person(person.id)!.disabled, b.signIns.verify(here.token), b.disable(person.id, false), a.person(person.id)!.disabled]).toEqual([[here.id], true, undefined, [], false])
    // A person who is removed has no sign-in left, and their number is nobody's.
    const again = a.signIns.issue(person.id, 'Firefox', 'browser')
    expect([a.remove(person.id), b.signIns.verify(again.token), b.byPhone(wang), b.people().map((each) => each.name)]).toEqual([[again.id], undefined, undefined, ['Li']])
  })

  /** The routes, asked as a browser at an address asks them; the codes that were sent are kept, the newest last. */
  const served = (accounts: Accounts, daily?: number) => {
    const sent: { phone: string; code: string; purpose: string }[] = []
    const routes = accountRoutes(accounts, { sms: async (phone, code, purpose) => void sent.push({ phone, code, purpose }), ...(daily ? { daily } : {}) })
    const ask = (route: string, body: Record<string, unknown> = {}, more: Partial<Asked> = {}) => routes({ route, body, address: '10.0.0.1', label: 'Chrome · macOS', ...more })
    const refused = (route: string, body: Record<string, unknown> = {}, more: Partial<Asked> = {}) => status(() => ask(route, body, more))
    /** A picture as whoever read it off answers it. */
    const seen = () => { const { id, text } = accounts.captchas.make(); return { captchaId: id, captcha: text } }
    /** Signs the phone in with a code, as a browser does; who that is, for the requests after it. */
    const enter = async (phone: string) => {
      await ask('POST /api/auth/sms/send', { phone, purpose: 'sign-in', ...seen() })
      const answer = await ask('POST /api/auth/sms/verify', { phone, code: sent.at(-1)!.code })
      return { answer, signedIn: accounts.signIns.verify(answer.token!)! }
    }
    return { sent, ask, refused, enter, seen }
  }

  test('a phone signs in with a code sent to it, which makes a new number a new person; too many codes are not sent', async () => {
    const { clock, open } = setup()
    const accounts = open(), { sent, ask, refused, enter, seen } = served(accounts, 30)
    expect(await refused('POST /api/auth/sms/send', { phone: '110', purpose: 'sign-in' })).toEqual([400, '请输入 11 位手机号'])
    expect(await refused('POST /api/auth/sms/send', { phone: li, purpose: 'anything' })).toEqual([400, expect.any(String)])
    expect(await refused('POST /api/auth/sms/send', { purpose: 'confirm' })).toEqual([401, '需要登录'])
    expect(await refused('POST /api/auth/sms/verify', { phone: li, code: '000000' })).toEqual([400, '验证码不正确或已过期'])
    expect([sent, accounts.people()]).toEqual([[], []])

    // The first time is a new person, who goes by their number; the time after it is them again. The code is used up.
    const first = await enter(li)
    expect(first.answer).toEqual({ value: { person: expect.objectContaining({ phone: li, name: '139****0002', admin: false, complete: false }) }, token: expect.stringMatching(/^[\w-]+\.[\w-]+$/), ended: [] })
    expect(sent).toEqual([{ phone: li, code: expect.stringMatching(/^\d{6}$/), purpose: 'sign-in' }])
    expect(await refused('POST /api/auth/sms/verify', { phone: li, code: sent[0]!.code })).toEqual([400, '验证码不正确或已过期'])
    // One code a minute to a phone.
    expect(await refused('POST /api/auth/sms/send', { phone: li, purpose: 'sign-in', ...seen() })).toEqual([429, '发送太频繁，请 60 秒后再试'])
    clock.now += SENT.each
    const second = await enter(li)
    expect([second.signedIn.person.id, accounts.signIns.of(first.signedIn.person.id).length, accounts.people().length]).toEqual([first.signedIn.person.id, 2, 1])
    // Whoever's number the deployment names is an administrator from their first sign-in.
    expect((await enter(admin)).signedIn.person.admin).toBe(true)

    // Ten a day to one phone; twenty an hour from one address; and as many a day as the deployment sets, to everybody.
    for (let more = sent.filter((each) => each.phone === li).length; more < SENT.daily; more++) {
      clock.now += SENT.each
      await ask('POST /api/auth/sms/send', { phone: li, purpose: 'sign-in', ...seen() }, { address: `10.0.1.${more}` })
    }
    clock.now += SENT.each
    expect(await refused('POST /api/auth/sms/send', { phone: li, purpose: 'sign-in', ...seen() }, { address: '10.0.2.1' })).toEqual([429, '这个手机号今天收到的验证码太多了，请明天再试'])
    const phone = (n: number) => `186${String(n).padStart(8, '0')}`
    for (let from = 0; from < SENT.hourly; from++) await ask('POST /api/auth/sms/send', { phone: phone(from), purpose: 'sign-in', ...seen() }, { address: '10.9.9.9' }).catch(() => {})
    expect(await refused('POST /api/auth/sms/send', { phone: phone(99), purpose: 'sign-in', ...seen() }, { address: '10.9.9.9' })).toEqual([429, '发送太频繁，请稍后再试'])
    expect(sent.length).toBeLessThanOrEqual(30)
    for (let all = 0; all < 30; all++) await ask('POST /api/auth/sms/send', { phone: phone(100 + all), purpose: 'sign-in', ...seen() }, { address: `10.1.${all}.1` }).catch(() => {})
    expect([sent.length, await refused('POST /api/auth/sms/send', { phone: phone(200), purpose: 'sign-in', ...seen() }, { address: '10.2.0.1' })]).toEqual([30, [429, '今天的短信已经发完了，请明天再试']])
    // The day after there are codes again.
    clock.now += day
    expect((await enter(wang)).signedIn.person.phone).toBe(wang)
  })

  test('a picture of four characters is answered once, within five minutes; a code goes to whoever read one off', async () => {
    const { clock, open } = setup()
    const a = open(), b = open(), { sent, ask, refused, seen } = served(a)
    const { id, text } = a.captchas.make()
    expect([id, text]).toEqual([expect.stringMatching(/^[0-9a-f]{32}$/), expect.stringMatching(/^[2-9A-HJ-NP-Z]{4}$/)])
    // Small letters will do. Any answer uses it up, on whichever pod; one that ran out is no good.
    expect([b.captchas.check(id, ` ${text.toLowerCase()} `), a.captchas.check(id, text)]).toEqual([true, false])
    const missed = a.captchas.make()
    expect([b.captchas.check(missed.id, missed.text === 'AAAA' ? 'BBBB' : 'AAAA'), a.captchas.check(missed.id, missed.text), a.captchas.check('nothing', '')]).toEqual([false, false, false])
    const late = a.captchas.make()
    clock.now += CAPTCHA_MS
    expect(b.captchas.check(late.id, late.text)).toBe(false)
    // The picture is a PNG of its size, another each time.
    const drawn = picture('A2BQ')
    expect([drawn.subarray(0, 8).toString('latin1'), drawn.readUInt32BE(16), drawn.readUInt32BE(20), inflateSync(drawn.subarray(41, 41 + drawn.readUInt32BE(33))).length])
      .toEqual(['\x89PNG\r\n\x1a\n', SIZE.width, SIZE.height, (SIZE.width * 3 + 1) * SIZE.height])
    expect(picture('A2BQ').equals(drawn)).toBe(false)

    // A code to a phone, to sign in or for a new password, is for whoever answers a picture: each picture once.
    const asked = (await ask('GET /api/auth/captcha')).value as { id: string; image: string }
    expect(asked).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), image: expect.stringMatching(/^data:image\/png;base64,iVBOR/) })
    for (const purpose of ['sign-in', 'reset']) expect(await refused('POST /api/auth/sms/send', { phone: li, purpose })).toEqual([400, '图形验证码不正确或已过期'])
    expect(await refused('POST /api/auth/sms/send', { phone: li, purpose: 'sign-in', captchaId: asked.id, captcha: '' })).toEqual([400, '图形验证码不正确或已过期'])
    const answer = seen()
    await ask('POST /api/auth/sms/send', { phone: li, purpose: 'sign-in', ...answer })
    clock.now += SENT.each
    expect([await refused('POST /api/auth/sms/send', { phone: li, purpose: 'sign-in', ...answer }), sent.length]).toEqual([[400, '图形验证码不正确或已过期'], 1])
    // One address is drawn so many a minute.
    for (let more = 0; more < DRAWN; more++) await ask('GET /api/auth/captcha')
    expect(await refused('GET /api/auth/captcha')).toEqual([429, '操作太频繁，请稍后再试'])
    expect((await ask('GET /api/auth/captcha', {}, { address: '10.0.0.2' })).value).toBeDefined()
    clock.now += minute
    expect((await ask('GET /api/auth/captcha')).value).toBeDefined()
  })

  test('whoever is new fills in their profile once, and signs in with their username from then on', async () => {
    const { clock, open } = setup()
    const accounts = open(), { ask, refused, enter } = served(accounts)
    const { signedIn } = await enter(li), other = accounts.signIns.issue(signedIn.person.id, 'Safari', 'browser')
    const profile = { username: 'Li_四', name: ' 李四 ', password: 'correct horse', email: ' li@example.com ', organization: ' 实验室 ', referral: 'paper' }
    expect([await refused('POST /api/auth/profile', profile), await refused('POST /api/auth/username', { username: 'someone' })]).toEqual([[401, '需要登录'], [401, '需要登录']])
    // Whether a username will do, and is free.
    const free = async (username: string) => (await ask('POST /api/auth/username', { username }, { signedIn })).value
    expect(await Promise.all(['li', 'x'.repeat(33), li, 'li si', 'Admin', ' Li_四 '].map(free))).toEqual([{ free: false, why: '用户名至少 3 个字符' }, { free: false, why: '用户名最多 32 个字符' },
      { free: false, why: '用户名不能全是数字' }, { free: false, why: '仅支持字母、数字、下划线和中文' }, { free: false, why: '该用户名为系统保留名称' }, { free: true }])
    // What is wrong in a profile is told, and nothing of it is kept.
    for (const [wrong, why] of [[{ username: 'li' }, '用户名至少 3 个字符'], [{ name: ' ' }, '名字不能为空，最多 60 个字符'], [{ password: 'short' }, '密码要有 8 到 128 个字符'], [{ email: 'li@example' }, '请输入有效的邮箱地址'],
      [{ organization: ' ' }, '请填写工作单位，最多 128 个字符'], [{ referral: 'tv' }, 'Unknown referral']] as const) expect(await refused('POST /api/auth/profile', { ...profile, ...wrong }, { signedIn })).toEqual([400, why])
    expect(accounts.person(signedIn.person.id)).toEqual(signedIn.person)
    // Filled in, they have a username and a password, and their other sign-ins end. It is filled in once.
    expect(await ask('POST /api/auth/profile', profile, { signedIn })).toEqual({ ended: [other.id],
      value: { person: { ...signedIn.person, complete: true, password: true, username: 'Li_四', name: '李四', email: 'li@example.com', organization: '实验室', referral: 'paper' } } })
    expect(await refused('POST /api/auth/profile', { ...profile, username: 'another' }, { signedIn })).toEqual([409, '资料已经完善过了'])
    // A username is one person's, in large and small letters alike. How they heard of this need not be said.
    clock.now += SENT.each
    const wangs = (await enter(wang)).signedIn
    expect([await free('li_四'), await refused('POST /api/auth/profile', { ...profile, username: 'LI_四' }, { signedIn: wangs })]).toEqual([{ free: false, why: '该用户名已被占用' }, [400, '该用户名已被占用']])
    await ask('POST /api/auth/profile', { ...profile, username: 'wang', referral: '' }, { signedIn: wangs })
    expect(accounts.person(wangs.person.id)).toEqual({ ...wangs.person, complete: true, password: true, username: 'wang', name: '李四', email: 'li@example.com', organization: '实验室' })

    // With the password they sign in as their username or as their number; wrong ones count against the person, whichever they sign in as.
    for (const account of ['li_四', li]) expect((await ask('POST /api/auth/login', { account, password: 'correct horse' })).value).toMatchObject({ person: { phone: li, username: 'Li_四' } })
    expect([await refused('POST /api/auth/login', { account: 'nobody', password: 'correct horse' }), await refused('POST /api/auth/login', { account: ' ', password: 'correct horse' })])
      .toEqual([[400, '账号或密码不正确'], [400, '请输入手机号或用户名']])
    for (let tried = 0; tried < WRONG.max; tried++) expect(await refused('POST /api/auth/login', { account: 'LI_四', password: 'wrong horse' })).toEqual([400, '账号或密码不正确'])
    expect([await refused('POST /api/auth/login', { account: li, password: 'correct horse' }), (await ask('POST /api/auth/login', { account: 'wang', password: 'correct horse' })).token]).toEqual([[429, expect.any(String)], expect.any(String)])
    // A profile sets a password, which is for whoever showed lately that it is them: signing in does.
    clock.now += SENT.each
    const late = (await enter(admin)).signedIn
    clock.now += CONFIRM_MS + 1
    expect(await refused('POST /api/auth/profile', { ...profile, username: 'boss' }, { signedIn: late })).toEqual([403, '这个操作需要先验证身份'])
  })

  test('a person sets a password once they showed that it is them, signs in with it, and gets a new one with a code; wrong ones lock it for a while', async () => {
    const { clock, open } = setup()
    const accounts = open(), { sent, ask, refused, enter, seen } = served(accounts)
    const { signedIn } = await enter(li), other = accounts.signIns.issue(signedIn.person.id, 'Safari', 'browser')
    // Nobody has a password before they set one; which of number and password is wrong is not told.
    expect(await refused('POST /api/auth/login', { account: li, password: '' })).toEqual([400, '账号或密码不正确'])
    expect(await refused('POST /api/auth/login', { account: wang, password: 'correct horse' })).toEqual([400, '账号或密码不正确'])
    expect(await refused('POST /api/auth/password', { password: 'correct horse' })).toEqual([401, '需要登录'])
    expect(await refused('POST /api/auth/password', { password: 'short' }, { signedIn })).toEqual([400, '密码要有 8 到 128 个字符'])
    // Setting it ends their other sign-ins, and needs them to have shown lately that it is them.
    expect(await ask('POST /api/auth/password', { password: 'correct horse' }, { signedIn })).toEqual({ value: { person: expect.objectContaining({ password: true }) }, ended: [other.id] })
    clock.now += CONFIRM_MS + 1
    expect(await refused('POST /api/auth/password', { password: 'another horse' }, { signedIn })).toEqual([403, '这个操作需要先验证身份'])
    expect((await ask('GET /api/me', {}, { signedIn })).value).toMatchObject({ confirmed: false, signIn: signedIn.signIn, signIns: [{ id: signedIn.signIn }] })
    // They show it with their password, or with a code sent to their phone, whose number they do not say.
    expect(await refused('POST /api/auth/reverify', { password: 'wrong horse' }, { signedIn })).toEqual([400, '密码不正确'])
    expect(await ask('POST /api/auth/reverify', { password: 'correct horse' }, { signedIn })).toEqual({ value: {} })
    expect((await ask('GET /api/me', {}, { signedIn })).value).toMatchObject({ confirmed: true })
    clock.now += CONFIRM_MS + 1
    await ask('POST /api/auth/sms/send', { phone: wang, purpose: 'confirm' }, { signedIn })
    expect(sent.at(-1)).toMatchObject({ phone: li, purpose: 'confirm' })
    expect(await refused('POST /api/auth/reverify', { code: '' }, { signedIn })).toEqual([400, '验证码不正确或已过期'])
    await ask('POST /api/auth/reverify', { code: sent.at(-1)!.code }, { signedIn })
    expect(await ask('POST /api/auth/password', { password: 'another horse' }, { signedIn })).toMatchObject({ ended: [] })

    // With the password: another sign-in of theirs.
    const entered = await ask('POST /api/auth/login', { account: li, password: 'another horse' }, { label: 'Edge · Windows' })
    expect([entered.value, accounts.signIns.verify(entered.token!)!.person.id, accounts.signIns.of(signedIn.person.id).map((each) => each.label)]).toEqual([{ person: expect.objectContaining({ phone: li }) }, signedIn.person.id, ['Edge · Windows', 'Chrome · macOS']])
    // Five wrong ones lock the password, also for the right one; a code still signs in, and after a quarter of an hour so does the password.
    for (let tried = 0; tried < WRONG.max; tried++) expect(await refused('POST /api/auth/login', { account: li, password: 'wrong horse' })).toEqual([400, '账号或密码不正确'])
    expect(await refused('POST /api/auth/login', { account: li, password: 'another horse' })).toEqual([429, '密码输错次数过多，请 15 分钟后再试，或者用短信验证码'])
    expect(await refused('POST /api/auth/reverify', { password: 'another horse' }, { signedIn })).toEqual([429, expect.any(String)])
    clock.now += SENT.each
    expect((await enter(li)).signedIn.person.id).toBe(signedIn.person.id)
    clock.now += WRONG.ms
    expect((await ask('POST /api/auth/login', { account: li, password: 'another horse' })).token).toBeDefined()

    // A new password with a code: for a person there is, which whoever asks is not told. They are signed out everywhere else.
    await ask('POST /api/auth/sms/send', { phone: wang, purpose: 'reset', ...seen() })
    expect(sent.at(-1)!.phone).toBe(li)
    expect(await refused('POST /api/auth/password/reset', { phone: wang, code: '000000', password: 'whatever it is' })).toEqual([400, '验证码不正确或已过期'])
    clock.now += SENT.each
    const before = accounts.signIns.of(signedIn.person.id).map((each) => each.id)
    await ask('POST /api/auth/sms/send', { phone: li, purpose: 'reset', ...seen() })
    expect(await refused('POST /api/auth/password/reset', { phone: li, code: sent.at(-1)!.code, password: 'short' })).toEqual([400, '密码要有 8 到 128 个字符'])
    clock.now += SENT.each
    await ask('POST /api/auth/sms/send', { phone: li, purpose: 'reset', ...seen() })
    const reset = await ask('POST /api/auth/password/reset', { phone: li, code: sent.at(-1)!.code, password: 'a third horse' })
    expect([reset.ended!.sort(), accounts.signIns.of(signedIn.person.id).length, accounts.signIns.verify(reset.token!)!.person.id]).toEqual([before.sort(), 1, signedIn.person.id])
    expect([await accounts.matches(li, 'another horse'), await accounts.matches(li, 'a third horse')]).toEqual([false, true])
  })

  test('a person names themselves and ends their sign-ins; an administrator sees the people, stops one, and removes one', async () => {
    const { clock, open } = setup()
    const accounts = open(), { ask, refused, enter } = served(accounts)
    const boss = (await enter(admin)).signedIn, { signedIn } = await enter(li), elsewhere = accounts.signIns.issue(signedIn.person.id, 'Safari', 'browser')
    expect(await refused('GET /api/me')).toEqual([401, '需要登录'])
    expect((await ask('PATCH /api/me', { name: ' 李 ' }, { signedIn })).value).toEqual({ person: expect.objectContaining({ name: '李', phone: li }) })
    expect(await refused('PATCH /api/me', { name: '' }, { signedIn })).toEqual([400, '名字不能为空，最多 60 个字符'])
    // Their own sign-ins only; the one they are in takes the browser's cookie with it.
    expect(await refused(`DELETE /api/sign-ins/${boss.signIn}`, {}, { signedIn })).toEqual([404, '没有这个登录'])
    expect(await ask(`DELETE /api/sign-ins/${elsewhere.id}`, {}, { signedIn })).toEqual({ value: { signIns: [expect.objectContaining({ id: signedIn.signIn })] }, ended: [elsewhere.id] })
    expect(await ask('POST /api/sign-out', {}, { signedIn })).toEqual({ value: { signIns: [] }, ended: [signedIn.signIn], token: null })

    clock.now += SENT.each
    const again = (await enter(wang)).signedIn, theirs = (await enter(li)).signedIn
    expect(await refused('GET /api/people', {}, { signedIn: theirs })).toEqual([403, '只有管理员可以管理成员'])
    expect(await refused('GET /api/auth/nothing', {}, { signedIn: theirs })).toEqual([404, 'Not found'])
    expect((await ask('GET /api/people', {}, { signedIn: boss })).value).toMatchObject({ people: [{ phone: admin, admin: true, signIns: 1 }, { name: '李', phone: li, signIns: 1, lastUsed: expect.any(Number) }, { phone: wang, signIns: 1 }] })
    // One who is stopped is signed out and cannot sign in, with a code or with a password, until they are let in again.
    expect(await refused(`POST /api/people/${boss.person.id}/disable`, {}, { signedIn: boss })).toEqual([409, '不能停用或删除自己'])
    expect(await ask(`POST /api/people/${theirs.person.id}/disable`, {}, { signedIn: boss })).toMatchObject({ value: { people: [{}, { phone: li, disabled: true, signIns: 0 }, {}] }, ended: [theirs.signIn] })
    clock.now += SENT.each
    expect(await status(() => enter(li))).toEqual([403, '这个账号已被停用，请联系管理员'])
    expect(await ask(`POST /api/people/${theirs.person.id}/enable`, {}, { signedIn: boss })).toMatchObject({ value: { people: [{}, { disabled: false }, {}] }, ended: [] })
    // One who is removed is nobody; whoever signs in with their number afterwards is a new person.
    expect(await refused(`DELETE /api/people/${boss.person.id}`, {}, { signedIn: boss })).toEqual([409, '不能停用或删除自己'])
    expect(await refused('DELETE /api/people/00000000-0000-4000-8000-000000000000', {}, { signedIn: boss })).toEqual([404, '没有这个成员'])
    expect(await refused(`POST /api/people/${again.person.id}`, {}, { signedIn: boss })).toEqual([404, 'Not found'])
    expect(await ask(`DELETE /api/people/${again.person.id}`, {}, { signedIn: boss })).toMatchObject({ value: { people: [{ phone: admin }, { phone: li }] }, ended: [again.signIn] })
    expect(accounts.signIns.verify(accounts.signIns.issue(theirs.person.id, 'x', 'browser').token)).toBeDefined()
  })

  test('the browser can distinguish log-only delivery without receiving the code or learning who has an account', async () => {
    const accounts = setup().open(), lines: string[] = []
    accounts.add(li)
    const route = accountRoutes(accounts, { sms: logged((line) => lines.push(line)) })
    const ask = (name: string, body: Record<string, unknown> = {}) => route({ route: name, body, address: '127.0.0.1', label: 'test' })
    expect((await ask('GET /api/auth/captcha')).value).toMatchObject({ logOnly: true })
    for (const [phone, purpose] of [[li, 'reset'], [wang, 'reset'], [admin, 'sign-in']]) {
      const { id, text } = accounts.captchas.make()
      const { value } = await ask('POST /api/auth/sms/send', { phone, purpose, captchaId: id, captcha: text })
      expect(value).toEqual({ delivery: 'log' })
    }
    expect(lines).toHaveLength(2)
  })

  test('a code goes to the phone through the gateway, which is told what it is for and let in by a token signed with the shared secret', async () => {
    const got: { path: string; token: string; body: unknown }[] = []
    let answer: [number, string] = [200, '{"ok": true, "message": "sent"}']
    const server = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk: Buffer) => (body += chunk)).on('end', () => {
        got.push({ path: request.url!, token: request.headers.authorization!.replace('Bearer ', ''), body: JSON.parse(body) })
        response.writeHead(answer[0]).end(answer[1])
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closing.push(() => void server.close())
    const reported: unknown[] = [], send = gateway(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, 'the secret', (error) => reported.push(error))
    await send(li, '123456', 'sign-in')
    await send(li, '654321', 'reset')
    expect(got.map(({ path, body }) => [path, body])).toEqual([['/send', { phone: li, code: '123456', scene: 'login' }], ['/send', { phone: li, code: '654321', scene: 'reset_password' }]])
    // The token is what ScienceClaw's backend signs: HS256 over `{ service: 'sms' }`, valid five minutes.
    const [head, claims, signature] = got[0]!.token.split('.') as [string, string, string]
    const { createHmac } = await import('node:crypto')
    expect(signature).toBe(createHmac('sha256', 'the secret').update(`${head}.${claims}`).digest('base64url'))
    const read = JSON.parse(Buffer.from(claims, 'base64url').toString()) as { service: string; iat: number; exp: number }
    expect([JSON.parse(Buffer.from(head, 'base64url').toString()), read.service, read.exp - read.iat]).toEqual([{ alg: 'HS256', typ: 'JWT' }, 'sms', 300])
    // What the gateway refuses is reported to whoever runs the deployment; the person is told that nothing was sent.
    for (answer of [[200, '{"ok": false, "message": "template rejected"}'], [401, '{"detail":"Invalid or expired token"}']] as [number, string][]) {
      expect(await status(() => send(li, '111111', 'confirm'))).toEqual([502, '短信没有发出去，请稍后再试'])
    }
    expect(reported.map((error) => (error as Error).message)).toEqual([expect.stringContaining('template rejected'), expect.stringContaining('401')])
    answer = [200, `invalid "ok":true ${li} 111111`]
    expect(await status(() => send(li, '111111', 'confirm'))).toEqual([502, '短信没有发出去，请稍后再试'])
    expect((reported.at(-1) as Error).message).toContain('[phone] [code]')
    const accounts = setup().open()
    const routes = accountRoutes(accounts, { sms: send })
    const request = (phone: string) => {
      const { id, text } = accounts.captchas.make()
      return routes({ route: 'POST /api/auth/sms/send', address: '127.0.0.1', label: 'test', body: { purpose: 'sign-in', phone, captchaId: id, captcha: text } })
    }
    answer = [200, '{"ok":false,"other":{"ok":true}}']
    expect(await status(() => request(li))).toEqual([502, '短信没有发出去，请稍后再试'])
    answer = [200, '{"ok":true}']
    expect((await request(wang)).value).toEqual({ delivery: 'sms' })
    const sent = got.at(-1)!.body as { code: string }
    expect(accounts.codes.check(wang, 'sign-in', sent.code)).toBe(true)
  })

  test('whoever runs the deployment adds a person for a tenant there is, lists the people, and makes a token for a program', () => {
    const { root } = setup()
    const run = (...args: string[]) => execFileSync(process.execPath, ['--no-warnings', 'src/people.ts', ...args], { env: { ...process.env, DATA_DIR: root, ADMIN_PHONES: ` ${admin} , ${wang}` }, encoding: 'utf8' }).trim()
    const tenant = 'ab87cb24-0000-4000-8000-000000000000'
    expect(run('add', '--phone', admin, '--name', 'Li', '--id', tenant)).toBe(tenant)
    const added = run('add', '--phone', li)
    const accounts = Accounts.open(join(root, 'accounts.sqlite'), { admins: [admin] })
    closing.push(() => accounts.close())
    expect(accounts.signIns.verify(run('token', '--person', added, '--label', 'ci'))).toMatchObject({ person: { id: added, phone: li, admin: false } })
    expect(accounts.signIns.of(added)).toMatchObject([{ label: 'ci', kind: 'token' }])
    expect(run('list').split('\n')).toEqual([`${tenant}  ${admin}  admin           0 sign-ins  Li`, `${added}  ${li}                  1 sign-ins  139****0002`])
    expect(() => run('add', '--phone', li)).toThrow(/这个手机号或者这个成员已经存在/)
  })
})
