import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { picture } from '../src/accounts/captcha.ts'
import { toolbox } from '../src/tools/index.ts'
import { Accounts } from '../src/accounts/accounts.ts'
import { Pod } from '../src/cell/pod.ts'
import { open } from '../src/db/lease.ts'
import { serveApp } from '../src/http.ts'
import { brain, obedient, type Script } from './fixtures/brain.ts'
import { fleet as stock, machine, here, scripted } from './fixtures/model.ts'

/** The phone number the deployment names as its administrator's. */
const ADMIN = '13800000001'

describe('what the person\'s browser talks to', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })

  /** Pods over one data directory with a scripted model behind their servers, and a page beside them. */
  const setup = async (script: Script = obedient, fleet: { dynamic?: boolean; routerDirect?: boolean; pods?: number; capacity?: number; hibernate?: number; sweep?: number; root?: string; cloud?: boolean; budget?: number; images?: boolean } = {}) => {
    const model = scripted()
    model.reply = brain(script)
    const root = fleet.root ?? mkdtempSync(join(tmpdir(), 'http-'))
    const web = join(root, 'web'), data = join(root, 'data')
    mkdirSync(web, { recursive: true })
    writeFileSync(join(web, 'index.html'), '<title>page</title>')
    writeFileSync(join(web, 'sign-in.html'), '<title>sign in</title>')
    writeFileSync(join(root, 'secret.html'), 'not for the browser')
    if (!fleet.root) closing.push(() => rmSync(root, { recursive: true, force: true }))
    // The service's own machine, where a test has one: a directory here, where work that names no machine starts in `workspace`.
    const cloud = { host: 'cloud.test', port: 22, user: 'user', key: join(root, 'cloud.key'), hostKey: 'ssh-ed25519 AAAA', folder: join(root, 'cloud', 'workspace') }
    if (fleet.cloud) mkdirSync(cloud.folder, { recursive: true })
    const run = randomUUID().slice(0, 8), gone = `pod-${run}-gone`
    const names = Array.from({ length: fleet.pods ?? 1 }, (_, i) => `pod-${run}-${i}`)
    const addresses = new Map<string, string>([[gone, 'http://127.0.0.1:9']])
    const pods: Pod[] = [], devices = stock(data)
    closing.push(() => devices.store.close())
    // The codes that were sent to phones, the newest last: no gateway is asked.
    const sent: { phone: string; code: string; purpose: string }[] = []
    for (const name of names) {
      const pod = new Pod({ name, routerDirect: !!fleet.routerDirect, root: data, models: model.models, minds: model.minds, connect: here, fleet: devices,
        ...(fleet.images ? { toolbox: await toolbox({}) } : {}),
        ...(fleet.dynamic ? { peerPrefix: `pod-${run}-` } : { peers: [...names, gone] }), hibernate: fleet.hibernate ?? 3_600_000,
        ...(fleet.capacity ? { capacity: fleet.capacity } : {}), ...(fleet.sweep ? { sweep: fleet.sweep } : {}), ...(fleet.cloud ? { cloud } : {}), ...(fleet.budget ? { budget: fleet.budget } : {}) })
      // Each pod opens the accounts for itself, as each opens the leases.
      const accounts = Accounts.open(join(data, 'accounts.sqlite'), { admins: [ADMIN] })
      const app = await serveApp(pod, { web, accounts, sms: async (phone, code, purpose) => void sent.push({ phone, code, purpose }), host: '127.0.0.1',
        peer: (to) => addresses.get(to) ?? 'http://127.0.0.1:9', beat: 100 })
      addresses.set(name, `http://127.0.0.1:${app.port}`)
      pods.push(pod)
      closing.push(() => pod.close(), () => app.close(), () => accounts.close())
    }
    // The accounts as whoever runs the deployment has them on a pod.
    const accounts = Accounts.open(join(data, 'accounts.sqlite'), { admins: [ADMIN] })
    closing.push(() => accounts.close())
    /** The cookie of a new sign-in of a person, as a browser keeps it. */
    const signIn = (person: string) => accounts.signIns.cookie(accounts.signIns.issue(person, 'node', 'browser').token, false).split(';')[0]!
    const leases = open(join(data, 'leases.sqlite'))
    closing.push(() => leases.close())
    /**
     * A browser: it keeps the cookie the server gave it. `at` is the pod its requests arrive at. One that has no cookie
     * is signed in before its first request, as a new person.
     */
    const browser = (at = 0, cookie = '', id = '') => {
      const base = addresses.get(names[at]!)!
      /** A request as it is, signed in or not. */
      const raw = async (path: string, init: RequestInit = {}) => {
        const response = await fetch(base + path, { ...init, headers: { ...init.headers, ...(cookie ? { cookie } : {}) } })
        const set = response.headers.get('set-cookie')
        if (set) cookie = /^[^=]+=;/.test(set) ? '' : set.split(';')[0]!
        return response
      }
      const send = (path: string, value: unknown) => raw(path, { method: 'POST', body: JSON.stringify(value) })
      /** Signs in as the person of a phone number, with a code sent to it, as the sign-in page does. */
      const enter = async (phone: string) => {
        const { id: captchaId, text: captcha } = accounts.captchas.make()
        await send('/api/auth/sms/send', { phone, purpose: 'sign-in', captchaId, captcha })
        const entered = await send('/api/auth/sms/verify', { phone, code: sent.findLast((each) => each.phone === phone)?.code })
        id = accounts.byPhone(phone)?.id ?? id
        return entered
      }
      const call = async (path: string, init: RequestInit = {}) => {
        if (!cookie) cookie = signIn((id = accounts.add(`186${String(accounts.people().length + 1).padStart(8, '0')}`).id))
        return raw(path, init)
      }
      const tenant = () => id
      /** The person has a machine, as if they had added one: a directory here. */
      const equip = async () => {
        if (!cookie) await call('/api/me')
        machine(data, tenant(), join(root, 'work', tenant()))
      }
      const post = async (path: string, value?: unknown, method = 'POST') => {
        await equip()
        return call(path, { method, ...(value === undefined ? {} : { body: typeof value === 'string' ? value : JSON.stringify(value) }) })
      }
      const get = async (path: string) => (await call(path)).json() as Promise<Record<string, any>>
      const lines = async () => ((await get('/api/timeline')).entries as Record<string, any>[]).map((entry) => `${entry.kind === 'user' ? 'person' : entry.purpose}: ${entry.text}`)
      const events = (query = '', headers: Record<string, string> = {}) => {
        const got: { event: string; data: any; id?: string }[] = []
        const state = { ended: false }
        const abort = new AbortController()
        void (async () => {
          const response = await fetch(`${base}/api/events${query}`, { headers: { cookie, ...headers }, signal: abort.signal })
          let text = ''
          for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
            text += chunk
            for (let end = text.indexOf('\n\n'); end >= 0; end = text.indexOf('\n\n')) {
              const block = text.slice(0, end)
              text = text.slice(end + 2)
              const field = (name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(block)?.[1]
              const event = field('event'), id = field('id')
              if (event) got.push({ event, data: JSON.parse(field('data')!), ...(id ? { id } : {}) })
            }
          }
          state.ended = true
        })().catch(() => {})
        closing.push(() => abort.abort())
        return { got, texts: () => got.filter((item) => item.event === 'entry').map((item) => item.data.text), ended: () => state.ended }
      }
      return { base, raw, send, enter, call, post, get, lines, events, via: (other: number) => browser(other, cookie, id), cookie: () => cookie, tenant }
    }
    const held = (tenant: string) => leases.prepare('SELECT pod, epoch FROM lease WHERE tenant = ?').get(tenant) as { pod: string | null; epoch: number } | undefined
    /** As if another pod held the tenant, until `ms` from now. */
    const lend = (tenant: string, pod: string, ms: number) => leases.prepare('UPDATE lease SET pod = ?, epoch = epoch + 1, expires_at = ? WHERE tenant = ?').run(pod, Date.now() + ms, tenant)
    return { browser, pods, gone, root, held, lend, accounts, sent, signIn, model }
  }
  const sleeps = { ...obedient, assignment: () => [{ calls: [{ name: 'bash', args: { command: 'sleep 60' } }] }] }

  test('a person is a tenant: their chat, and their directory, are theirs alone', async () => {
    const { browser, root } = await setup(obedient, { routerDirect: true })
    const [one, other] = [browser(), browser()]
    expect(await one.get('/api/timeline')).toEqual({ entries: [] })
    const posted = await one.post('/api/messages', { id: 'm1', text: '  hello there  ' })
    expect(posted.headers.get('set-cookie')).toBeNull()
    expect(await posted.json()).toEqual({ result: 'stored' })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toEqual(['person: hello there', 'reply: Hello! You said: hello there'])
    // The same message sent again, as after a lost response, is one line.
    expect(await (await one.post('/api/messages', { id: 'm1', text: 'hello there' })).json()).toEqual({ result: 'duplicate' })
    expect(await other.lines()).toEqual([])
    expect(other.tenant()).not.toBe(one.tenant())
    for (const it of [one, other]) expect(statSync(join(root, 'data', it.tenant())).mode & 0o777).toBe(0o700)
  })

  const refused = async (response: Promise<Response>) => { const it = await response; return [it.status, ((await it.json()) as { error: string }).error] }

  test('nothing is answered without a sign-in; a code sent to a phone signs a browser in, and a sign-in that is ended ends what it had open', async () => {
    const { browser, accounts, root, sent, signIn } = await setup(obedient, { pods: 2 })
    const visitor = browser(), wangs = '15000000002'
    // Without a sign-in: the page and its sign-in page are served, and that the pod answers is told; nothing else, and no tenant is made.
    expect(await refused(visitor.raw('/api/timeline'))).toEqual([401, '需要登录'])
    expect(await refused(visitor.raw('/api/messages', { method: 'POST', body: JSON.stringify({ text: 'hello' }) }))).toEqual([401, '需要登录'])
    expect(await refused(visitor.raw('/api/me'))).toEqual([401, '需要登录'])
    expect([(await visitor.raw('/api/health')).status, (await visitor.raw('/')).status, (await visitor.raw('/sign-in')).status]).toEqual([200, 200, 200])
    expect(await refused(visitor.send('/api/auth/sms/verify', { phone: ADMIN, code: '000000' }))).toEqual([400, '验证码不正确或已过期'])
    expect(await refused(visitor.send('/api/auth/sms/send', { phone: 'nobody', purpose: 'sign-in' }))).toEqual([400, '请输入 11 位手机号'])
    expect([readdirSync(join(root, 'data')).filter((name) => /^[0-9a-f-]{36}$/.test(name)), accounts.people(), sent]).toEqual([[], [], []])

    // A code sent to the phone signs one browser in, once, with a signed cookie that scripts of the page do not read. A number that is new is a new person.
    const entered = await visitor.enter(ADMIN)
    expect([entered.status, await entered.json()]).toEqual([200, { person: { id: visitor.tenant(), phone: ADMIN, name: '138****0001', admin: true, disabled: false, password: false, created: expect.any(Number), complete: false } }])
    expect(entered.headers.get('set-cookie')).toMatch(/^superpi-[\w-]+=[\w-]+\.[\w-]+\.[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=34560000$/)
    expect(await refused(browser(1).send('/api/auth/sms/verify', { phone: ADMIN, code: sent[0]!.code }))).toEqual([400, '验证码不正确或已过期'])
    // A code is for whoever read four characters off a picture, which any pod draws and any pod is answered.
    const drawn = await (await browser(1).raw('/api/auth/captcha')).json() as { id: string; image: string }
    expect(drawn).toEqual({ id: expect.stringMatching(/^[0-9a-f]{32}$/), image: expect.stringMatching(/^data:image\/png;base64,/) })
    expect(await refused(visitor.send('/api/auth/sms/send', { phone: ADMIN, purpose: 'sign-in', captchaId: drawn.id, captcha: '' }))).toEqual([400, '图形验证码不正确或已过期'])
    const read = accounts.captchas.make()
    expect(await refused(browser(1).send('/api/auth/sms/send', { phone: ADMIN, purpose: 'sign-in', captchaId: read.id, captcha: read.text }))).toEqual([429, '发送太频繁，请 60 秒后再试'])
    const me = await visitor.get('/api/me')
    expect(me).toMatchObject({ person: { id: visitor.tenant(), admin: true }, confirmed: true, signIns: [{ id: me.signIn, label: 'node', kind: 'browser' }] })
    expect(await (await visitor.raw('/api/me', { method: 'PATCH', body: JSON.stringify({ name: 'Li' }) })).json()).toMatchObject({ person: { name: 'Li' } })
    // A cookie whose token or signature is not this deployment's is nobody's; a token is taken as a bearer token too.
    const [name, value] = visitor.cookie().split('=') as [string, string]
    for (const forged of [`${name}=${value.slice(0, -2)}xx`, `${name}=${value.replace(/^[^.]+/, 'other')}`, `uid=${visitor.tenant()}`]) expect((await fetch(`${visitor.base}/api/me`, { headers: { cookie: forged } })).status).toBe(401)
    const program = accounts.signIns.issue(visitor.tenant(), 'a script', 'token')
    expect((await fetch(`${visitor.base}/api/me`, { headers: { authorization: `Bearer ${program.token}` } })).status).toBe(200)
    expect(readFileSync(join(root, 'data', 'accounts.sqlite')).includes(program.token.split('.')[1]!)).toBe(false)

    // Another person, at another pod: a tenant of their own, who sets a password and signs in with it, and manages nobody.
    const wang = browser(1)
    expect((await wang.enter(wangs)).status).toBe(200)
    expect(await refused(wang.raw('/api/people'))).toEqual([403, '只有管理员可以管理成员'])
    expect((await wang.send('/api/auth/password', { password: 'correct horse' })).status).toBe(200)
    const other = browser()
    expect(await refused(other.send('/api/auth/login', { account: wangs, password: 'wrong horse' }))).toEqual([400, '账号或密码不正确'])
    expect(await (await other.send('/api/auth/login', { account: wangs, password: 'correct horse' })).json()).toMatchObject({ person: { id: wang.tenant(), password: true } })
    expect((await visitor.get('/api/people')).people).toMatchObject([{ name: 'Li', admin: true, signIns: 2 }, { phone: wangs, admin: false, signIns: 2 }])

    // A sign-in is ended by its person, from any pod: its token is nobody's from then on, and the stream it had open ends, on the other pod too.
    const elsewhere = wang.events(), theirs = await wang.raw('/api/me').then((response) => response.json()) as { signIn: string; signIns: unknown[] }
    await expect.poll(() => elsewhere.got.length > 0).toBe(true)
    expect(await refused(visitor.raw(`/api/sign-ins/${theirs.signIn}`, { method: 'DELETE' }))).toEqual([404, '没有这个登录'])
    const ended = await other.raw(`/api/sign-ins/${theirs.signIn}`, { method: 'DELETE' })
    expect([theirs.signIns.length, ended.status, ((await ended.json()) as { signIns: unknown[] }).signIns.length]).toEqual([2, 200, 1])
    await expect.poll(() => elsewhere.ended(), { timeout: 5000 }).toBe(true)
    expect((await fetch(`${wang.base}/api/me`, { headers: { cookie: wang.cookie() } })).status).toBe(401)
    // Signing out ends this browser's sign-in and takes its cookie.
    const out = await other.raw('/api/sign-out', { method: 'POST' })
    expect([out.status, out.headers.get('set-cookie'), other.cookie()]).toEqual([200, expect.stringMatching(/^superpi-[\w-]+=; .*Max-Age=0$/), ''])
    // A person who is stopped is signed out at once, wherever their stream is open, and one who is removed is nobody; what they stored stays.
    const last = browser(1, signIn(wang.tenant()), wang.tenant())
    await last.raw('/api/timeline')
    const open = last.events()
    await expect.poll(() => open.got.length > 0).toBe(true)
    expect((await visitor.send(`/api/people/${wang.tenant()}/disable`, {})).status).toBe(200)
    await expect.poll(() => open.ended(), { timeout: 5000 }).toBe(true)
    expect([(await last.raw('/api/me')).status, await refused(browser().send('/api/auth/login', { account: wangs, password: 'correct horse' }))]).toEqual([401, [403, '这个账号已被停用，请联系管理员']])
    expect((await visitor.raw(`/api/people/${wang.tenant()}`, { method: 'DELETE' })).status).toBe(200)
    expect([existsSync(join(root, 'data', wang.tenant())), accounts.byPhone(wangs), await refused(visitor.raw(`/api/people/${visitor.tenant()}`, { method: 'DELETE' }))]).toEqual([true, undefined, [409, '不能停用或删除自己']])
  }, 60_000)

  test('what lets agents into a person\'s machines asks the person to have shown lately that it is them', async () => {
    const { browser, root, sent } = await setup(obedient, { cloud: true })
    const one = browser()
    const project = (await (await one.post('/api/projects', { name: 'a project' })).json() as { project: { id: string } }).project.id
    // As if the person had signed in long ago.
    const stale = () => { const db = new DatabaseSync(join(root, 'data', 'accounts.sqlite')); db.prepare('UPDATE sign_in SET confirmed = 0').run(); db.close() }
    stale()
    const asks = async (response: Promise<Response>) => { const it = await response; return [it.status, await it.json()] }
    const question = [403, { error: '这个操作需要先验证身份', confirm: true }]
    expect(await asks(one.post('/api/devices', { name: 'lab-pc' }))).toEqual(question)
    expect(await asks(one.post('/api/devices/lab-pc/offer'))).toEqual(question)
    expect(await asks(one.post(`/api/projects/${project}/machines`, { machines: ['local'] }, 'PUT'))).toEqual(question)
    // So does turning on what lets agents write anywhere on a device unasked; turning it off does not.
    expect(await asks(one.post('/api/machines/access', { auto: true }, 'PUT'))).toEqual(question)
    expect(await asks(one.post('/api/machines/lab-pc/access', { auto: true }, 'PUT'))).toEqual(question)
    expect((await one.post('/api/machines/access', { auto: false }, 'PUT')).status).toBe(200)
    // Taking machines away from a project lets nobody in anywhere, and reading asks nothing.
    expect([(await one.post(`/api/projects/${project}/machines`, { machines: [] }, 'PUT')).status, (await one.call('/api/machines')).status]).toEqual([200, 200])
    // A code sent to their phone, or their password, shows it; from then on, for a while, they are not asked.
    expect((await one.send('/api/auth/sms/send', { purpose: 'confirm' })).status).toBe(200)
    expect(await refused(one.send('/api/auth/reverify', { code: sent[0]!.code === '000000' ? '111111' : '000000' }))).toEqual([400, '验证码不正确或已过期'])
    expect((await one.send('/api/auth/reverify', { code: sent[0]!.code })).status).toBe(200)
    expect((await one.post('/api/devices', { name: 'lab-pc' })).status).toBe(200)
    expect((await one.post(`/api/projects/${project}/machines`, { machines: ['local'] }, 'PUT')).status).toBe(200)
    expect((await one.send('/api/auth/password', { password: 'correct horse' })).status).toBe(200)
    stale()
    expect(await asks(one.post('/api/devices', { name: 'other-pc' }))).toEqual(question)
    expect((await one.send('/api/auth/reverify', { password: 'correct horse' })).status).toBe(200)
    expect((await one.post('/api/devices', { name: 'other-pc' })).status).toBe(200)
  }, 60_000)

  test('only an owner can confirm a current proposal once and the edited words are used', async () => {
    const { browser, model } = await setup()
    const one = browser(), other = browser()
    model.remember = asked => asked.system.includes('into their global profile') ? { profile: '## User profile\n- corrected' }
      : { record: 'a record', line: 'a line', person: 'unverified account' }
    const { ticket } = await (await one.post('/api/messages', { id: 'candidate', text: 'check the system', session: true })).json() as { ticket: string }
    const path = `/api/tickets/${ticket}/memory/proposal`
    await expect.poll(async () => (await one.get('/api/tickets')).tickets).toMatchObject([{ id: ticket, memoryProposal: true }])
    expect(JSON.stringify(await one.get('/api/tickets'))).not.toContain('unverified account')
    const draft = await one.get(path)
    expect(draft.text).toBe('unverified account')
    expect((await other.call(path)).status).toBe(404)
    expect((await other.post(path, draft)).status).toBe(409)
    expect((await one.post(path, { ...draft, version: 'replaced' })).status).toBe(409)
    expect((await one.post(path, { ...draft, text: ' ' })).status).toBe(400)
    expect((await one.post(path, { ...draft, text: '字'.repeat(700) })).status).toBe(400)
    expect(model.memory).toHaveLength(1)
    expect((await one.post(path, { ...draft, text: 'corrected' })).status).toBe(200)
    expect((await one.post(path, draft)).status).toBe(409)
    expect((await one.call(path)).status).toBe(404)
    await expect.poll(() => model.memory.length).toBe(2)
    expect(model.memory[1]!.input).toContain('corrected')
    expect(model.memory[1]!.input).not.toContain('unverified account')
  }, 15_000)

  test('a failed personal summary can be repaired once by its owner without re-running the worker', async () => {
    const { browser, model } = await setup()
    const one = browser()
    model.remember = () => ({ record: 'incomplete' })
    const { ticket } = await (await one.post('/api/messages', { id: 'retry', text: 'write a label', session: true })).json() as { ticket: string }
    const path = `/api/tickets/${ticket}/memory/retry`
    await expect.poll(() => model.memory.length).toBe(2)
    expect((await one.get('/api/tickets')).tickets).toMatchObject([{ id: ticket, memoryIssue: 'missing' }])
    expect((await browser().post(path)).status).toBe(409)
    const workerCalls = model.asked.length
    model.remember = () => ({ record: 'summary', line: 'label', person: '' })
    expect((await one.post(path)).status).toBe(200)
    await expect.poll(async () => (await one.get('/api/tickets')).tickets).toEqual([expect.not.objectContaining({ memoryIssue: expect.anything() })])
    expect((await one.post(path)).status).toBe(409)
    expect(model.asked).toHaveLength(workerCalls)
    expect(model.memory).toHaveLength(3)
  }, 15_000)

  test('a conversation the person begins from the page starts its ticket, which the page is told; it begins outside of tickets and projects', async () => {
    const { browser } = await setup()
    const one = browser()
    const began = await (await one.post('/api/messages', { id: 'm1', text: 'count the files', session: true })).json() as { ticket: string }
    expect(began).toEqual({ result: 'stored', ticket: expect.stringMatching(/^[0-9a-f]{32}$/) })
    await expect.poll(async () => (await one.get('/api/tickets')).tickets, { timeout: 20_000 }).toMatchObject([{ id: began.ticket, title: 'count the files', state: 'completed' }])
    expect(await (await one.post('/api/messages', { id: 'm1', text: 'count the files', session: true })).json()).toEqual({ result: 'stored', ticket: began.ticket })
    expect((await one.post('/api/messages', { text: 'more', session: true, ticket: began.ticket })).status).toBe(400)
    expect((await one.get('/api/tickets')).tickets).toHaveLength(1)
    // Without a machine to work on, nothing begins, and the person is told what to do.
    const other = browser()
    const refused = await other.call('/api/messages', { method: 'POST', body: JSON.stringify({ text: 'count the files', session: true }) })
    expect([refused.status, await refused.json()]).toEqual([409, { error: '还没有可以执行任务的设备，请先在「设备」里添加一台' }])
    expect((await other.get('/api/tickets')).tickets).toEqual([])
    // The person removes a conversation of their own for good; nobody else's.
    expect((await other.call(`/api/tickets/${began.ticket}`, { method: 'DELETE' })).status).toBe(404)
    const removed = await one.call(`/api/tickets/${began.ticket}`, { method: 'DELETE' })
    expect([removed.status, await removed.json()]).toEqual([200, { tickets: [] }])
  })

  test('the person takes a line out of the chat: it is gone on every page of theirs, and the task it is of stays as it is', async () => {
    const { browser } = await setup()
    const one = browser()
    await one.post('/api/messages', { text: 'count the files' })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toEqual(['person: count the files', 'acknowledgement: 已开始处理。', 'reply: done: count the files'])
    const { entries } = await one.get('/api/timeline'), [, , reply] = entries as { id: string; seq: number; ticket: string }[]
    const open = one.events('', { 'last-event-id': String(reply!.seq) })
    // Nobody else's line, and nothing that is not a line.
    expect((await browser().call(`/api/timeline/${reply!.id}`, { method: 'DELETE' })).status).toBe(404)
    expect((await one.call('/api/timeline/nothing', { method: 'DELETE' })).status).toBe(404)
    expect((await one.call(`/api/timeline/${reply!.id}`, { method: 'DELETE' })).status).toBe(200)
    expect(await one.lines()).toEqual(['person: count the files', 'acknowledgement: 已开始处理。'])
    // A page that was open is told, and so is one that comes back later, having had the line.
    const told = (stream: ReturnType<typeof one.events>) => stream.got.filter((item) => item.event === 'entry').map((item) => item.data)
    await expect.poll(() => told(open)).toEqual([{ kind: 'gone', id: reply!.id, seq: reply!.seq + 1, at: expect.any(String) }])
    const back = one.events('', { 'last-event-id': String(reply!.seq) })
    await expect.poll(() => told(back)).toEqual(told(open))
    // What is gone is not taken out again; the task, its conversation and what is remembered of it are as they were.
    expect((await one.call(`/api/timeline/${reply!.id}`, { method: 'DELETE' })).status).toBe(404)
    expect((await one.get('/api/tickets')).tickets).toMatchObject([{ id: reply!.ticket, state: 'completed' }])
    expect((await one.get(`/api/tickets/${reply!.ticket}/transcript`)).items.length).toBeGreaterThan(0)
    // The task goes on, and what it says next is a line as any other: the one that is gone does not come back with it.
    await one.post('/api/messages', { text: 'and once more' })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toEqual(['person: count the files', 'acknowledgement: 已开始处理。',
      'person: and once more', 'acknowledgement: 已交给原任务继续处理。', 'reply: done too: and once more'])
  }, 60_000)

  test('reply feedback is private, idempotent and removable across pods and does not create chat activity', async () => {
    const { browser } = await setup(obedient, { pods: 2 })
    const one = browser(), other = browser()
    await one.post('/api/messages', { text: 'first question' })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toHaveLength(3)
    const { entries } = await one.get('/api/timeline')
    const [question, receipt, reply] = entries
    const target = 'message:' + reply.id, url = '/api/feedback?target=' + target
    const page = await one.get('/api/tickets/' + reply.ticket + '/transcript')
    expect(page.items[0].rows[0].person.replyId).toBe(reply.id)
    const up = { rating: 'up', tags: ['quality', 'quality'], comment: '  simple  ' }
    const down = { rating: 'down', tags: ['context'], comment: '' }
    expect((await other.raw(url)).status).toBe(401)
    expect((await other.post(url, up, 'PUT')).status).toBe(404)
    for (const id of [question.id, receipt.id, '0'.repeat(32)]) {
      expect((await one.post('/api/feedback?target=message:' + id, up, 'PUT')).status).toBe(404)
    }
    for (const invalid of [{ ...up, rating: 'other' }, { ...up, tags: ['scope'] }, { ...up, comment: 'x'.repeat(2001) }, { ...up, tags: [], comment: ' ' }]) {
      expect((await one.post(url, invalid, 'PUT')).status).toBe(400)
    }
    for (let i = 0; i < 2; i++) expect((await one.post(url, up, 'PUT')).status).toBe(200)
    expect(await one.via(1).get(url)).toEqual({ feedback: { rating: 'up', tags: ['quality'], comment: 'simple' } })
    expect(await other.get(url)).toEqual({ feedback: null })
    expect(await other.get('/api/feedback')).toEqual({ ratings: [] })
    expect((await one.via(1).post(url, down, 'PUT')).status).toBe(200)
    expect(await one.get('/api/feedback')).toEqual({ ratings: [{ target, rating: 'down' }] })
    expect(await one.get(url)).toEqual({ feedback: down })
    expect((await one.get('/api/timeline')).entries).toEqual(entries)
    expect((await one.get('/api/tickets')).tickets).toHaveLength(1)
    expect((await one.call(url, { method: 'DELETE' })).status).toBe(200)
    expect(await one.get(url)).toEqual({ feedback: null })
    expect((await one.post(url, { ...up, tags: [] }, 'PUT')).status).toBe(200)
    await one.call('/api/timeline/' + reply.id, { method: 'DELETE' })
    expect(await one.get('/api/feedback')).toEqual({ ratings: [] })
  }, 30_000)

  test('feedback stays with each answer across a main turn, a pinned follow-up and a private turn', async () => {
    const { browser } = await setup()
    const one = browser()
    await one.post('/api/messages', { text: 'first question' })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toHaveLength(3)
    const ticket = (await one.get('/api/tickets')).tickets[0].id
    await one.post('/api/messages', { ticket, text: 'pinned question', inChat: true })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toHaveLength(5)
    const { entries } = await one.get('/api/timeline')
    await one.post('/api/messages', { ticket, text: 'private question' })
    const at = '/api/tickets/' + ticket
    type Item = { id: number; rows: { kind: string; text: string; person?: { replyId?: string } }[] }
    const transcript = async (): Promise<Item[]> => (await one.get(at + '/transcript')).items
    await expect.poll(async () => (await transcript()).at(-1)?.rows.at(-1)?.text, { timeout: 20_000 }).toBe('done too: private question')
    const items = await transcript()
    expect(items.flatMap(item => item.rows.flatMap(row => row.person ? [row.person.replyId] : []))).toEqual([entries[2].id, entries[4].id, undefined])
    const last = items.at(-1)!
    const targets = ['message:' + entries[2].id, 'message:' + entries[4].id, `ticket:${ticket}:${last.id}:${last.rows.length - 1}`]
    for (const [i, target] of targets.entries()) {
      const vote = { rating: i === 1 ? 'down' : 'up', tags: ['other'], comment: '' }
      expect((await one.post('/api/feedback?target=' + target, vote, 'PUT')).status).toBe(200)
    }
    expect((await one.get('/api/feedback')).ratings).toHaveLength(3)
    expect((await one.get('/api/timeline')).entries).toEqual(entries)
    expect((await one.call(at, { method: 'DELETE' })).status).toBe(200)
    expect((await one.get('/api/feedback')).ratings).toEqual([])
  }, 60_000)

  test('project feedback is scoped to the actual project answer and removed with it', async () => {
    const { browser } = await setup({ ...obedient, lead: () => [{ text: 'answer' }] }, { cloud: true })
    const one = browser()
    const { project } = await (await one.post('/api/projects', { name: 'feedback' })).json() as Record<string, any>
    const at = '/api/projects/' + project.id
    await one.post(at + '/messages', { text: 'question' })
    await expect.poll(async () => (await one.get(at + '/lines')).lines).toHaveLength(2)
    const { lines } = await one.get(at + '/lines')
    const url = '/api/feedback?target=project:' + project.id + ':'
    const up = { rating: 'up', tags: ['solved'], comment: '' }
    expect((await one.post(url + lines[0].id, up, 'PUT')).status).toBe(404)
    expect((await one.post(url + lines[1].id, up, 'PUT')).status).toBe(200)
    expect((await browser().post(url + lines[1].id, up, 'PUT')).status).toBe(404)
    expect((await one.call(at, { method: 'DELETE' })).status).toBe(200)
    expect((await one.get('/api/feedback')).ratings).toEqual([])
  })

  test('exploration pins the public prefix, uses independent file versions and never resumes its source', async () => {
    const cards: Record<string, any>[] = []
    const { browser, model } = await setup({ ...obedient, assignment: card => {
      cards.push(card)
      return [{ text: card.exploration ? '新方案' : '从**东门**进入。' }]
    } }, { pods: 2 })
    const one = browser()
    const upload = async (name: string) => {
      const response = await one.call('/api/uploads?name=' + name, { method: 'POST', body: 'original' })
      return ((await response.json()) as { upload: { id: string } }).upload.id
    }
    await one.post('/api/messages', { text: '第一问', files: [await upload('first.txt')] })
    await expect.poll(() => one.lines()).toHaveLength(3)
    const [, , { ticket, id, replyTo }] = (await one.get('/api/timeline')).entries
    const firstPath = /"path":"([^"]+first.txt)"/.exec(model.asked.flatMap(a => a.lines).join(''))![1]!
    writeFileSync(firstPath, 'edited')
    await one.post('/api/messages', { text: '后来改动', ticket, inChat: true, files: [await upload('later.txt')] })
    await expect.poll(() => one.lines()).toHaveLength(5)
    const source = { ticket, id, excerpt: '从东门进入' }, request = { text: '试试其他路线', id: 'branch', source }
    const url = '/api/explorations'
    expect((await browser().post(url, request)).status).toBe(404)
    expect((await one.post(url, { ...request, ticket })).status).toBe(400)
    expect((await one.post(url, { ...request, source: { ...source, excerpt: '伪造' } })).status).toBe(409)
    expect((await one.post(url, { ...request, source: { ticket, id: '1:0' } })).status).toBe(404)
    expect((await one.post(url, { ...request, source: { ticket, id: replyTo } })).status).toBe(404)
    const result = await (await one.via(1).post(url, request)).json() as { ticket: string }
    expect(result).toMatchObject({ ticket: expect.any(String), result: 'stored' })
    expect(result.ticket).not.toBe(ticket)
    expect(await (await one.post(url, request)).json()).toEqual(result)
    await expect.poll(() => one.lines()).toHaveLength(7)
    const entries = (await one.get('/api/timeline')).entries
    expect(entries[5].quote).toMatchObject({ id, preview: source.excerpt, exploration: { ticket, question: replyTo } })
    expect(entries[6]).toMatchObject({ ticket: result.ticket, replyTo: entries[5].id, text: '新方案' })
    expect(cards).toHaveLength(2)
    expect(cards[1]!.exploration).toEqual({ selection: source.excerpt, history: [
      { role: 'user', text: '第一问' }, { role: 'assistant', text: '从**东门**进入。' }] })
    expect(cards[1]!.cwd).not.toEqual(cards[0]!.cwd)
    const input = model.asked.find(a => a.lines.some(l => l.includes('"exploration":')))!.lines.join('')
    expect(input).not.toContain('later.txt')
    const path = /"path":"([^"]+first.txt)"/.exec(input)![1]!
    expect(path).not.toBe(firstPath)
    expect(readFileSync(path, 'utf8')).toBe('original')
    expect((await one.get('/api/tickets')).tickets).toHaveLength(2)
    expect((await one.call('/api/timeline/' + id, { method: 'DELETE' })).status).toBe(200)
    expect((await one.post(url, { ...request, id: 'deleted' })).status).toBe(404)
  }, 30_000)

  test('exploration takes only published work through the chosen reply and cannot fetch the newer source report', async () => {
    let origin = ''
    const write = (content: string) => ({ calls: [{ name: 'write', args: { path: 'result.csv', content } }] })
    const deliver = { calls: [{ name: 'deliver', args: { path: 'result.csv' } }] }
    const { browser, model } = await setup({ ...obedient,
      assignment: card => card.exploration ? [{ calls: [{ name: 'read_ticket', args: { ticket_id: origin } }] }, { text: 'new' }]
        : [{ ...write('old file'), text: 'progress only' }, deliver, { text: 'first result' }],
      input: () => [write('later file'), deliver, { text: 'later report' }],
    })
    const one = browser()
    await one.post('/api/messages', { text: 'make file' })
    await expect.poll(() => one.lines()).toHaveLength(3)
    const { id, ticket } = (await one.get('/api/timeline')).entries[2]
    origin = ticket
    await one.post('/api/messages', { text: 'change file', ticket, inChat: true })
    await expect.poll(() => one.lines()).toHaveLength(5)
    const result = await one.post('/api/explorations', { text: 'inspect earlier file', source: { ticket, id } })
    expect(result.status).toBe(200)
    await expect.poll(() => one.lines()).toHaveLength(7)
    const lines = model.asked.findLast(a => a.lines.some(l => l.includes('"exploration":')))!.lines.join('\n')
    expect(lines).toContain('first result')
    expect(lines).not.toMatch(/later report|progress only|change file/)
    expect(lines).toContain(`Ticket ${ticket} not found.`)
    const paths = Array.from(lines.matchAll(/"path":"([^"]+result.csv)"/g), m => m[1]!)
    expect(paths).toHaveLength(1)
    expect(readFileSync(paths[0]!, 'utf8')).toBe('old file')
    expect((await one.call('/api/tickets/' + origin, { method: 'DELETE' })).status).toBe(200)
    expect(readFileSync(paths[0]!, 'utf8')).toBe('old file')
    expect(await one.lines()).toEqual(['person: inspect earlier file', 'reply: new'])
  }, 30_000)

  test('exploration from a private answer stays private and can itself be an exploration source', async () => {
    const cards: Record<string, any>[] = []
    const { browser } = await setup({ ...obedient, assignment: card => {
      cards.push(card)
      return [{ text: '回答 ' + card.user_message }]
    } })
    const one = browser()
    await one.post('/api/messages', { text: '起点' })
    await expect.poll(() => one.lines()).toHaveLength(3)
    const { ticket } = (await one.get('/api/timeline')).entries[2]
    await one.post('/api/messages', { ticket, text: '私聊' })
    const from = async (ticket: string, last: string, text: string) => {
      const rows = async () => (await one.get(`/api/tickets/${ticket}/transcript`)).items as { id: number; rows: { text: string }[] }[]
      await expect.poll(async () => (await rows()).at(-1)?.rows[0]?.text).toBe(last)
      const source = { ticket, id: (await rows()).at(-1)!.id + ':0' }
      const result = await one.post('/api/explorations', { source, text, session: true })
      expect(result.status).toBe(200)
      return ((await result.json()) as { ticket: string }).ticket
    }
    const second = await from(ticket, 'done too: 私聊', '方向二')
    const third = await from(second, '回答 方向二', '方向三')
    await expect.poll(async () => (await one.get('/api/tickets')).tickets.find((t: { id: string }) => t.id === third)?.state).toBe('completed')
    expect(cards[2]!.exploration.history.map((r: { text: string }) => r.text)).toEqual(['起点', '回答 起点', '私聊', 'done too: 私聊', '方向二', '回答 方向二'])
    expect(await one.lines()).toHaveLength(3)
  }, 30_000)

  test('a pinned follow-up quotes exactly the chosen older answer, even after other turns', async () => {
    const received: Record<string, any>[] = []
    const first = '从**东宫门**进，沿湖走到[十七孔桥](https://example.org/bridge)。\n\n午饭去西苑。'
    const { browser } = await setup({ ...obedient, assignment: () => [{ text: first }], input: message => {
      received.push(message)
      return [{ text: '新的回答' }]
    } }, { pods: 2 })
    const one = browser()
    await one.post('/api/messages', { text: '颐和园半日游' })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toHaveLength(3)
    const [, , answer] = (await one.get('/api/timeline')).entries
    const { ticket, id } = answer
    const excerpt = '从东宫门进，沿湖走到十七孔桥'
    for (const [i, quote] of [undefined, { id, excerpt }, { id }].entries()) {
      const result = await one.via(1).post('/api/messages', { id: 'u' + i, text: '问题' + i, ticket, inChat: true, quote })
      expect(result.status).toBe(200)
      await expect.poll(() => one.lines(), { timeout: 20_000 }).toHaveLength(5 + i * 2)
    }
    expect(received).toHaveLength(3)
    expect(received[0]).not.toHaveProperty('quoted_reply')
    expect(received[1]).toMatchObject({ text: '问题1', from: 'chat', quoted_reply: { scope: 'selection', message_id: id, text: excerpt } })
    expect(received[2]).toMatchObject({ text: '问题2', quoted_reply: { scope: 'message', message_id: id, text: first } })
    const { entries } = await one.get('/api/timeline')
    expect(entries[5]).toMatchObject({ ticket, text: '问题1', quote: { id, scope: 'selection', preview: excerpt } })
    expect(entries[6]).toMatchObject({ ticket, replyTo: entries[5].id })
    expect(entries[7].quote).toMatchObject({ id, scope: 'message' })
    expect((await one.get('/api/tickets')).tickets).toHaveLength(1)
    const { items } = await one.get('/api/tickets/' + ticket + '/transcript')
    const people = items.flatMap((item: { rows: Record<string, any>[] }) => item.rows.flatMap(row => row.person ? [row.person] : []))
    expect(people[2]).toMatchObject({ text: '问题1', quote: entries[5].quote })
    expect(people[3]).toMatchObject({ text: '问题2', quote: entries[7].quote })
  }, 60_000)

  test('unavailable, foreign and forged quotes fail without creating or rerouting a turn', async () => {
    const { browser } = await setup()
    const one = browser(), other = browser()
    for (const person of [one, other]) {
      await person.post('/api/messages', { text: 'question' })
      await expect.poll(() => person.lines(), { timeout: 20_000 }).toHaveLength(3)
    }
    const [question, receipt, answer] = (await one.get('/api/timeline')).entries
    const foreign = (await other.get('/api/timeline')).entries[2]
    const pin = { ticket: answer.ticket, text: 'follow up', inChat: true }
    for (const id of [question.id, receipt.id, foreign.id, '0'.repeat(32)]) {
      expect((await one.post('/api/messages', { ...pin, quote: { id } })).status).toBe(404)
    }
    const id = answer.id
    for (const quote of [null, {}, { id, excerpt: 0 }, { id, excerpt: ' ' }, { id, excerpt: 'x'.repeat(20001) }]) {
      expect((await one.post('/api/messages', { ...pin, quote })).status).toBe(400)
    }
    expect((await one.post('/api/messages', { text: 'bad', quote: { id } })).status).toBe(400)
    expect((await one.post('/api/messages', { ...pin, quote: { id, excerpt: 'not in answer' } })).status).toBe(409)
    expect(await one.lines()).toHaveLength(3)
    expect((await one.call('/api/timeline/' + id, { method: 'DELETE' })).status).toBe(200)
    expect((await one.post('/api/messages', { ...pin, quote: { id } })).status).toBe(404)
    expect(await one.lines()).toHaveLength(2)
  }, 60_000)

  test('pinned chat follow-ups stay on the same ticket and require its owner', async () => {
    const { browser } = await setup()
    const one = browser()
    await one.post('/api/messages', { text: 'first question' })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toHaveLength(3)
    const ticket = (await one.get('/api/tickets')).tickets[0].id
    const pin = { text: 'next question', inChat: true }
    expect((await one.post('/api/messages', pin)).status).toBe(400)
    expect((await browser().post('/api/messages', { ...pin, ticket })).status).toBe(404)
    expect((await one.post('/api/messages', { ...pin, ticket, machine: 'local' })).status).toBe(400)
    expect((await one.post('/api/messages', { ...pin, ticket })).status).toBe(200)
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toHaveLength(5)
    const { entries } = await one.get('/api/timeline')
    expect(entries[4]).toMatchObject({ ticket, replyTo: entries[3].id, text: 'done too: next question' })
    expect((await one.get('/api/tickets')).tickets).toHaveLength(1)
  }, 60_000)

  test('the stream sends the chat from where the page is, then what happens; a ticket is written to in its own conversation, which takes up again one that was stopped or failed', async () => {
    const { browser } = await setup({ ...obedient,
      // A model that fails leaves the work without an answer.
      assignment: (ticket) => (/long/.test(ticket.user_message) ? sleeps.assignment() : /fail/.test(ticket.user_message) ? [{ error: 'the provider is down' }] : obedient.assignment(ticket)) }, { routerDirect: true })
    const one = browser()
    await one.post('/api/messages', { text: 'hello there' })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toHaveLength(2)
    const all = one.events(), rest = one.events('', { 'last-event-id': '1' })
    await expect.poll(() => all.texts()).toEqual(['hello there', 'Hello! You said: hello there'])
    await expect.poll(() => rest.texts()).toEqual(['Hello! You said: hello there'])

    await one.post('/api/messages', { text: 'count the files' })
    await expect.poll(() => all.texts(), { timeout: 20_000 }).toEqual(['hello there', 'Hello! You said: hello there', 'count the files', 'On it: count the files', 'done: count the files'])
    await expect.poll(() => all.got.findLast((item) => item.event === 'tickets')!.data, { timeout: 20_000 }).toMatchObject([{ title: 'count the files', state: 'completed', working: false }])
    const done = (await one.get('/api/tickets')).tickets[0].id as string
    expect(all.got.filter((item) => item.event === 'activity').map((item) => item.data)).toEqual(expect.arrayContaining([
      { type: 'activity', session: 'router', working: true, tool: 'orchestrator_route' },
      { type: 'activity', session: done, working: false },
    ]))

    // What the ticket's worker did is read from the page, a part at a time; another person's ticket reads as nothing.
    const process = await one.get(`/api/tickets/${done}/transcript`)
    expect(process.items.flatMap((item: { rows: { kind: string }[] }) => item.rows.map((row) => row.kind))).toEqual(['request', 'said'])
    expect([process.more, (await one.get(`/api/tickets/${done}/transcript?after=${process.last}`)).items, (await one.get(`/api/tickets/${done}/transcript?before=${process.first}`)).items]).toEqual([false, [], []])
    expect(await browser().get(`/api/tickets/${done}/transcript`)).toEqual({ items: [], more: false })

    const tickets = async () => ((await one.get('/api/tickets')).tickets as Record<string, any>[]).map((ticket) => [ticket.title, ticket.state, ticket.working])
    await one.post('/api/messages', { text: 'run for a long time' })
    await expect.poll(tickets, { timeout: 20_000 }).toContainEqual(['run for a long time', 'working', true])
    const { id } = (await one.get('/api/tickets')).tickets[0]
    // The page has no request that stops a ticket or starts it again: the person asks the assistant, or writes to the ticket.
    expect([(await one.post(`/api/tickets/${id}/stop`)).status, (await one.post(`/api/tickets/${id}/retry`)).status]).toEqual([404, 404])
    await one.post('/api/messages', { text: 'stop that' })
    await expect.poll(tickets, { timeout: 20_000 }).toContainEqual(['run for a long time', 'stopped', false])

    // The person writes to the ticket they stopped, in its own conversation: its worker goes on and answers there, and the chat gets no line.
    const lines = all.texts().length
    expect(await (await one.post('/api/messages', { id: 'd1', text: 'go on, but quicker', ticket: id })).json()).toEqual({ result: 'stored' })
    await expect.poll(tickets, { timeout: 20_000 }).toContainEqual(['run for a long time', 'completed', false])
    const talk = (await one.get(`/api/tickets/${id}/transcript`)).items.flatMap((item: { rows: Record<string, any>[] }) => item.rows)
    expect(talk.filter((row: Record<string, any>) => row.person || row.kind === 'said').map((row: Record<string, any>) => row.person?.text ?? row.text))
      .toEqual(['run for a long time', 'go on, but quicker', 'done too: go on, but quicker'])
    expect(all.texts()).toHaveLength(lines)
    // A ticket there is not, or another person's, takes nothing.
    const unknown = async (response: Promise<Response>) => { const answer = await response; return [answer.status, ((await answer.json()) as { error: string }).error] }
    expect(await unknown(one.post('/api/messages', { text: 'anyone?', ticket: '0'.repeat(32) }))).toEqual([404, 'There is no such ticket'])
    expect(await unknown(browser().post('/api/messages', { text: 'mine now', ticket: id }))).toEqual([404, 'There is no such ticket'])
    // A message names the machine its work is for: one of the person's, and never beside a ticket, which works where it works.
    expect(await unknown(one.post('/api/messages', { text: 'count there', machine: 'elsewhere' }))).toEqual([400, '没有设备“elsewhere”'])
    expect(await unknown(one.post('/api/messages', { text: 'count there', machine: 'local', ticket: id }))).toEqual([400, 'A message to a ticket goes where the ticket works'])
    expect(await (await one.post('/api/messages', { text: 'count here', machine: 'local' })).json()).toEqual({ result: 'stored' })
    expect(((await one.get('/api/timeline')).entries as Record<string, any>[]).find((entry) => entry.text === 'count here')).toMatchObject({ kind: 'user', machine: 'local' })
    await expect.poll(tickets, { timeout: 20_000 }).toContainEqual(['count here', 'completed', false])

    await one.post('/api/messages', { text: 'fail at this' })
    await expect.poll(tickets, { timeout: 20_000 }).toContainEqual(['fail at this', 'person/failed', false])
    // A ticket that failed goes on when the person writes to it.
    const failed = ((await one.get('/api/tickets')).tickets as Record<string, any>[]).find((ticket) => ticket.state === 'person/failed')!
    await one.post('/api/messages', { text: 'try once more', ticket: failed.id })
    await expect.poll(tickets, { timeout: 20_000 }).toContainEqual(['fail at this', 'completed', false])
  }, 60_000)

  test('a request for a tenant another pod runs is passed on to that pod, and so is a stream', async () => {
    const { browser, pods, held } = await setup(obedient, { routerDirect: true, pods: 2 })
    const one = browser(0)
    await one.post('/api/messages', { text: 'hello there' })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toHaveLength(2)
    const tenant = one.tenant(), other = one.via(1)
    expect(await other.lines()).toEqual(['person: hello there', 'reply: Hello! You said: hello there'])
    const stream = other.events('?after=1')
    await expect.poll(() => stream.texts()).toEqual(['Hello! You said: hello there'])
    expect(await (await other.post('/api/messages', { text: 'count the files' })).json()).toEqual({ result: 'stored' })
    await expect.poll(() => stream.texts(), { timeout: 20_000 }).toEqual(['Hello! You said: hello there', 'count the files', 'On it: count the files', 'done: count the files'])
    expect([pods[0]!.loaded(tenant) !== undefined, pods[1]!.loaded(tenant) !== undefined, pods[1]!.tenants]).toEqual([true, false, 0])
    expect(held(tenant)).toEqual({ pod: pods[0]!.name, epoch: 1 })
    expect(await (await fetch(`${other.base}/api/health`)).json()).toEqual({ pod: pods[1]!.name, tenants: 0 })
  })

  test('a tenant nobody runs is taken where the request arrives, or by a pod with room; when none has, the person is told', async () => {
    const { browser, pods, held } = await setup(obedient, { routerDirect: true, pods: 2, capacity: 1 })
    const [first, second, third] = [browser(0), browser(0), browser(0)]
    expect(await first.lines()).toEqual([])
    await second.post('/api/messages', { text: 'hello there' })
    await expect.poll(() => second.lines(), { timeout: 20_000 }).toEqual(['person: hello there', 'reply: Hello! You said: hello there'])
    expect([held(first.tenant())?.pod, held(second.tenant())?.pod]).toEqual([pods[0]!.name, pods[1]!.name])
    const refused = await third.call('/api/timeline')
    expect([refused.status, await refused.json()]).toEqual([503, { error: expect.stringContaining('Every pod') }])
  })

  test('a stream stays while its tenant is released, goes on when the tenant is back, and ends once another pod runs it', async () => {
    const { browser, held } = await setup(obedient, { routerDirect: true, pods: 2, hibernate: 50, sweep: 100 })
    const one = browser(0)
    await one.post('/api/messages', { text: 'hello there' })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toHaveLength(2)
    const tenant = one.tenant(), stream = one.events()
    await expect.poll(() => stream.texts().length).toBe(2)
    await expect.poll(() => held(tenant)!.pod, { timeout: 10_000 }).toBeNull()
    expect(stream.ended()).toBe(false)
    await one.post('/api/messages', { text: 'hello again' })
    await expect.poll(() => stream.texts(), { timeout: 20_000 }).toEqual(['hello there', 'Hello! You said: hello there', 'hello again', 'Hello! You said: hello again'])
    await expect.poll(() => held(tenant)!.pod, { timeout: 10_000 }).toBeNull()

    await one.via(1).post('/api/messages', { text: 'count the files' })
    await expect.poll(() => stream.ended(), { timeout: 10_000 }).toBe(true)
    const again = one.events('', { 'last-event-id': stream.got.findLast((item) => item.id)!.id! })
    // Asked again with the last line the page has, it gets what the other pod did, from whichever pod has the tenant now.
    await expect.poll(() => again.texts(), { timeout: 20_000 }).toEqual(['count the files', 'On it: count the files', 'done: count the files'])
  }, 60_000)

  test('a tenant whose pod does not answer is taken where the request arrived once the lease ran out, or asked of the pod that took it meanwhile', async () => {
    const before = await setup(obedient, { routerDirect: true })
    const one = before.browser(0)
    await one.post('/api/messages', { text: 'hello there' })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toHaveLength(2)
    const tenant = one.tenant()
    await before.pods[0]!.close()
    // Two other pods over the same data directory. As if a pod that does not answer held the tenant for two more
    // seconds: the request waits that long, and no longer.
    const { browser, pods: [first, takes], gone, held, lend } = await setup(obedient, { routerDirect: true, pods: 2, root: before.root })
    lend(tenant, gone, 2000)
    const started = Date.now()
    expect(await browser(1, one.cookie()).lines()).toEqual(['person: hello there', 'reply: Hello! You said: hello there'])
    expect(Date.now() - started).toBeGreaterThan(1000)
    expect(held(tenant)).toMatchObject({ pod: takes!.name })
    // The other pod, asked now, passes the request on to the one that has it.
    expect(await browser(0, one.cookie()).lines()).toHaveLength(2)
    expect([first!.loaded(tenant) !== undefined, takes!.loaded(tenant) !== undefined]).toEqual([false, true])
  }, 60_000)

  test('a full replica discovers a third one, then stops offering it after withdrawal', async () => {
    const { browser, pods, held } = await setup(obedient, { dynamic: true, pods: 3, capacity: 1 })
    const users = [browser(0), browser(1), browser(0)]
    for (const user of users) expect(await user.lines()).toEqual([])
    expect(held(users[2]!.tenant())?.pod).toBe(pods[2]!.name)
    await pods[2]!.close()
    expect(await pods[0]!.spare()).toBeUndefined()
    expect((await browser(0).call('/api/timeline')).status).toBe(503)
  })

  test.each([true, false])('a pod that goes down hands off its work (dynamic=%s)', async (dynamic) => {
    const { browser, pods, held } = await setup(sleeps, { dynamic, pods: 2, sweep: 100 })
    const [working, resting] = [browser(0), browser(0)]
    await working.post('/api/messages', { text: 'run for a long time' })
    await expect.poll(async () => (await working.get('/api/tickets')).tickets[0]?.working, { timeout: 20_000 }).toBe(true)
    expect(await resting.lines()).toEqual([])
    const dying = pods[0]!.close(dynamic ? 250 : 0)
    if (dynamic) expect(await pods[1]!.spare()).toBeUndefined()
    await dying
    await expect.poll(() => pods[1]!.loaded(working.tenant()) !== undefined, { timeout: 20_000 }).toBe(true)
    expect(held(working.tenant())).toEqual({ pod: pods[1]!.name, epoch: 2 })
    expect(held(resting.tenant())).toEqual({ pod: null, epoch: 1 })
  }, 60_000)

  test('device settings and refresh report only through machines, never the chat stream or ticket list', async () => {
    let count = 0
    const { browser, model } = await setup({ ...obedient, input: () => [{ text: `device description ${++count}` }] })
    const one = browser()
    await one.get('/api/timeline')
    const stream = one.events()
    await expect.poll(() => stream.got.some(event => event.event === 'tickets')).toBe(true)
    const device = async () => (await one.get('/api/machines')).devices[0]
    const settings = await one.post('/api/machines/local/settings', { folders: [] }, 'PUT')
    expect(settings.status).toBe(200)
    expect((await settings.json() as any).devices[0].check).toEqual({ working: true })
    await expect.poll(device).toMatchObject({ found: 'device description 1', check: { working: false } })
    const refresh = await one.post('/api/machines/local/check')
    expect((await refresh.json() as any).devices[0].check).toEqual({ working: true })
    await expect.poll(device).toMatchObject({ found: 'device description 2', check: { working: false } })
    await expect.poll(() => stream.got.filter(event => event.event === 'machines')).toHaveLength(4)
    expect(stream.got.filter(event => event.event === 'activity' || event.event === 'entry')).toEqual([])
    expect(stream.got.filter(event => event.event === 'tickets').map(event => event.data)).toEqual([[]])
    expect(await one.lines()).toEqual([])
    expect(await one.get('/api/tickets')).toEqual({ tickets: [] })
    expect(model.asked).toHaveLength(2)
    expect((await browser().get('/api/machines')).devices).toEqual([])
  })

  test('a person names devices of their own and settles them, which nobody else sees; the service reaches no machine of a person\'s by itself', async () => {
    const { browser } = await setup()
    const one = browser(), other = browser()
    await one.call('/api/timeline')
    const add = async (value: unknown) => { const it = await one.call('/api/devices', { method: 'POST', body: JSON.stringify(value) }); return [it.status, ((await it.json()) as { error?: string }).error] }
    expect(await add({ name: 'Mac Book' })).toEqual([409, expect.stringContaining('名称')])
    expect(await add({ name: 'cloud' })).toEqual([409, expect.stringContaining('云端')])
    expect((await add({ name: 'mac' }))[0]).toBe(200)
    expect(await add({ name: 'mac' })).toEqual([409, expect.stringContaining('已经有')])
    expect((await one.get('/api/machines')).devices).toEqual([{ name: 'mac', bound: false, online: false, seen: 0, requirements: '', folders: [] }])
    // There is no adding a machine for the service to reach: a person's machine is one that connects.
    expect((await one.call('/api/machines', { method: 'POST', body: JSON.stringify({ name: 'box', host: '192.168.11.45', folder: '/work' }) })).status).toBe(404) // gitleaks:allow
    for (const what of ['scan', 'trust', 'description']) expect((await one.call(`/api/machines/mac/${what}`, { method: 'POST' })).status).toBe(404)
    // What the person settles of a device is kept with it, within its limits: the folders they point out, each with whether agents write there unasked, and what they ask.
    // One nothing is installed for has no folders to choose among, is not looked at, and does not answer.
    const settle = async (value: unknown) => { const it = await one.call('/api/machines/mac/settings', { method: 'PUT', body: JSON.stringify(value) }); return [it.status, await it.json()] as [number, any] }
    expect((await settle({ requirements: 'x'.repeat(4001) }))[0]).toBe(409)
    expect((await settle({ folders: [{ path: '/data' }] }))[0]).toBe(400)
    expect(await settle({ folders: [{ path: '~/notes', note: '', write: false }] })).toEqual([409, { error: expect.stringContaining('完整路径') }])
    expect(await settle({ folders: [{ path: '/', note: '', write: true }] })).toEqual([409, { error: expect.stringContaining('整块磁盘') }])
    expect(await settle({ folder: '/work' })).toEqual([409, { error: expect.stringContaining('还没有安装') }])
    const [status, settled] = await settle({ folders: [{ path: '/data/', note: 'the runs ', write: true }, { path: '/data/raw', note: '', write: true }, { path: '/srv/out', note: 'results', write: false }], requirements: 'The lab\'s Mac. Never reboot it.' })
    expect([status, settled.devices]).toEqual([200, [{ name: 'mac', bound: false, online: false, seen: 0, requirements: 'The lab\'s Mac. Never reboot it.', settledAt: expect.any(String),
      folders: [{ path: '/data/', note: 'the runs', write: true }, { path: '/data/raw', note: '', write: false, inside: '/data' }, { path: '/srv/out', note: 'results', write: false }] }]])
    expect(settled.access).toEqual({ auto: false, devices: { mac: { auto: false, folders: ['/data'] } } })
    expect([(await one.call('/api/machines/mac/check', { method: 'POST' })).status, (await one.call('/api/machines/mac/test', { method: 'POST' })).status, (await one.call('/api/machines/mac/folders')).status]).toEqual([404, 409, 409])
    // Whether agents ask at all before they write on a device is the person's to set: its switch, and the one switch for all devices.
    const access = async (path: string, value: unknown) => { const it = await one.call(path, { method: 'PUT', body: JSON.stringify(value) }); return [it.status, await it.json()] }
    expect(await access('/api/machines/mac/access', { auto: true })).toEqual([200, { access: { auto: false, devices: { mac: { auto: true, folders: ['/data'] } } } }])
    expect(await access('/api/machines/access', { auto: true })).toEqual([200, { access: { auto: true, devices: { mac: { auto: true, folders: ['/data'] } } } }])
    expect((await access('/api/machines/access', { auto: false }))[1]).toMatchObject({ access: { auto: false } })
    expect([(await access('/api/machines/access', { folders: [] }))[0], (await access('/api/machines/mac/access', { auto: 'yes' }))[0], (await access('/api/machines/other/access', { auto: false }))[0]]).toEqual([400, 400, 409])
    expect((await one.get('/api/machines')).access).toEqual({ auto: false, devices: { mac: { auto: true, folders: ['/data'] } } })
    // A step that waits for the person's word is answered once, in one of three ways; there is none here.
    const step = `/api/tickets/${'0'.repeat(32)}/asks/call-1`
    const word = (choice: string) => one.call(step, { method: 'POST', body: JSON.stringify({ choice }) })
    expect([(await word('maybe')).status, await refused(word('once'))]).toEqual([400, [409, '这个授权请求已经处理过了']])
    // Another person sees none of it.
    expect((await other.call('/api/machines/mac/access', { method: 'PUT', body: JSON.stringify({ auto: false }) })).status).toBe(409)
    expect((await other.call('/api/machines/mac/settings', { method: 'PUT', body: JSON.stringify({ requirements: 'x' }) })).status).toBe(409)
    expect(await other.get('/api/machines')).toEqual({ devices: [], systems: [], cloud: false, limits: { requirements: 4000, folders: 50, note: 200 }, access: { auto: false, devices: {} } })
    expect((await other.call('/api/devices/mac', { method: 'DELETE' })).status).toBe(404)
    expect(await (await one.call('/api/devices/mac', { method: 'DELETE' })).json()).toEqual({ devices: [] })
  })

  test('an explicit mention of the project lead survives reading the chat without changing the request', async () => {
    const { browser } = await setup({ ...obedient, lead: given => [{ text: given.text }] }, { cloud: true })
    const one = browser()
    const { project } = await (await one.post('/api/projects', { name: 'mentions' })).json() as Record<string, any>
    const at = `/api/projects/${project.id}`
    for (const message of [{ text: 'default' }, { to: 'lead', text: 'explicit' }]) {
      expect((await one.post(at + '/messages', message)).status).toBe(200)
      await expect.poll(async () => (await one.get(at)).working).toBe(false)
    }
    const { lines } = await one.get(at + '/lines')
    expect(lines).toMatchObject([
      { type: 'ask', to: 'lead', text: 'default' }, { type: 'answer', from: 'lead', text: 'default' },
      { type: 'ask', to: 'lead', text: 'explicit', mentioned: true }, { type: 'answer', from: 'lead', text: 'explicit' },
    ])
    expect(lines[0]).not.toHaveProperty('mentioned')
  })

  test('a project is made, described, written in and removed from the page, where its team\'s chat and its research tree are read', async () => {
    const call = (name: string, args: Record<string, unknown>) => ({ calls: [{ name, args }] })
    const { browser, root } = await setup({ ...obedient,
      lead: (given) => (given.head === 'from the person' ? [call('member', { name: 'reader', brief: 'You read what there is.' }), call('assign', { to: 'reader', task: given.text }), { text: 'On it.' }]
        : [{ text: `Concluded: ${given.text}` }]),
      member: (given) => [call('write', { path: 'found.txt', content: 'three files' }), { text: `done: ${given.text}` }],
    }, { cloud: true })
    const one = browser(), other = browser()
    expect(await one.get('/api/projects')).toEqual({ projects: [] })
    // A project has a name a folder can have, and no other project's.
    expect((await one.post('/api/projects', { name: 'a/b' })).status).toBe(400)
    const { project, projects } = await (await one.post('/api/projects', { name: 'paper' })).json() as Record<string, any>
    const listed = { ...project, machines: [] }
    expect(projects).toEqual([listed])
    expect(project).toMatchObject({ id: expect.stringMatching(/^[0-9a-f]{32}$/), name: 'paper', folder: join(root, 'cloud', 'projects', project.id), working: false })
    expect((await one.post('/api/projects', { name: 'paper' })).status).toBe(409)
    const stream = one.events()
    await expect.poll(() => stream.got.find((item) => item.event === 'projects')?.data).toEqual([listed])
    const at = `/api/projects/${project.id}`, put = (path: string, value: unknown) => one.post(`${at}/${path}`, value, 'PUT')

    // Its page: what defines it, and its team, which is nobody yet.
    expect(await one.get(at)).toEqual({ project, review: expect.objectContaining({ seen: 0, entries: [], stages: [] }), document: '', budget: { cost: 0, calls: 0, ceiling: null }, archived: [], evidence: [], revision: expect.objectContaining({ version: 0 }), places: [{ machine: 'cloud', folder: project.folder }], nodes: {}, members: [], busy: [], requests: 0, limit: 60, working: false })
    expect((await (await put('document', { text: 'Plain words.' })).json() as Record<string, any>).document).toBe('Plain words.')
    expect((await put('document', { text: 'stale', base: 0 })).status).toBe(409)
    expect(await one.get(at + '/document?version=1')).toMatchObject({ text: 'Plain words.', by: 'person' })
    expect(await one.get(at + '/export')).toMatchObject({ revisions: [{ version: 0 }, { version: 1 }], evidence: [] })
    expect((await put('budget', { ceiling: -1 })).status).toBe(400)
    expect((await put('budget', { ceiling: 0 })).status).toBe(200)
    expect((await one.post(at + '/messages', { text: 'pause' })).status).toBe(429)
    expect((await put('budget', { ceiling: null })).status).toBe(200)
    expect((await other.call(at + '/export')).status).toBe(404)
    expect((await one.call(at + '/results?id=unknown')).status).toBe(404)
    expect(readdirSync(project.folder)).toEqual([])
    expect((await put('document', { text: 'x'.repeat(16_001) })).status).toBe(400)
    // A project is given machines of the person's own, beside the cloud's: only ones they have, and none to begin with.
    expect([(await put('machines', { machines: ['nope'] })).status, (await put('machines', { machines: 'lab' })).status]).toEqual([400, 400])
    expect(((await (await put('machines', { machines: [] })).json()) as Record<string, any>).projects[0].machines).toEqual([])
    // Another person has no such project.
    expect([(await other.call(at)).status, (await other.post(`${at}/messages`, { text: 'count the files' })).status, (await other.call(`${at}/lines`)).status,
      (await other.post(`${at}/machines`, { machines: [] }, 'PUT')).status]).toEqual([404, 404, 404, 404])

    // The person writes a member themselves, by a name of their own.
    const named = encodeURIComponent('校对')
    expect([(await put('members/lead', { brief: 'x' })).status, (await put(`members/${named}`, {})).status, (await put(`members/${named}`, { brief: ' ' })).status]).toEqual([400, 400, 409])
    expect((await (await put(`members/${named}`, { brief: 'You check what was read.' })).json() as Record<string, any>).members).toMatchObject([{ name: '校对', by: 'person', machine: 'cloud', brief: 'You check what was read.' }])

    // What the person writes in its chat goes to its lead, or to the member named; once for each id.
    expect([(await one.post(`${at}/messages`, { text: ' ' })).status, (await one.post(`${at}/messages`, { text: 'hi', to: 'nobody' })).status]).toEqual([400, 404])
    expect(await (await one.post(`${at}/messages`, { id: 'p1', text: 'count the files' })).json()).toEqual({ request: 't1' })
    expect(await (await one.post(`${at}/messages`, { id: 'p1', text: 'count the files' })).json()).toEqual({ request: 't1' })
    const lines = async (query = '') => ((await one.get(`${at}/lines${query}`)).lines as Record<string, any>[]).map((line) => [line.type, line.node ?? line.name, line.from ?? line.by, line.text ?? line.change])
    await expect.poll(() => lines(), { timeout: 20_000 }).toEqual([
      ['member', '校对', 'person', 'joined'], ['ask', 't1', 'person', 'count the files'], ['member', 'reader', 'lead', 'joined'], ['ask', 't2', 'lead', 'count the files'],
      ['answer', 't1', 'lead', 'On it.'], ['answer', 't2', 'reader', 'done: count the files'], ['say', 't1', 'lead', 'Concluded: done: count the files']])
    // The page is told when the project's chat or tree changed, and reads them again: a page of the chat at a time.
    expect(stream.got.filter((item) => item.event === 'project').map((item) => item.data)).toContainEqual({ project: project.id })
    const whole = (await one.get(`${at}/lines`)).lines as { id: number }[]
    expect([(await lines(`?after=${whole[4]!.id}`)).length, (await lines(`?before=${whole[2]!.id}`)).length, (await one.get(`${at}/lines?after=${whole.at(-1)!.id}`)).lines]).toEqual([2, 2, []])
    await expect.poll(async () => (await one.get(at)).working).toBe(false)
    const view = await one.get(at)
    expect(view.nodes).toMatchObject({ t1: { from: 'person', to: 'lead', state: 'answered', title: 'count the files', answer: whole[4]!.id, reports: [{ line: whole[6]!.id }] }, t2: { from: 'lead', to: 'reader', origin: 't1', under: 't1', state: 'answered', answer: whole[5]!.id } })
    expect(view.members.map((member: { name: string }) => member.name)).toEqual(['校对', 'reader'])
    expect(view).toMatchObject({ requests: 1, busy: [], document: 'Plain words.' })
    await expect.poll(() => stream.got.findLast((item) => item.event === 'projects')?.data).toMatchObject([{ id: project.id, working: false }])
    // A review is scoped to one tenant, cannot imply an answer or trigger work, and can be read across browsers.
    const record = (args: Record<string, unknown>) => one.post(at + '/review', { base: view.review.base, ...args })
    expect((await other.post(at + '/review', { kind: 'seen', base: view.review.base })).status).toBe(404)
    expect((await record({ kind: 'claim', status: 'supported', title: 'no citation' })).status).toBe(400)
    expect((await record({ kind: 'claim', status: 'open', title: 'missing', task: 'constructor' })).status).toBe(400)
    expect((await record({ kind: 'claim', status: 'disputed', title: 'foreign', against: ['other'] })).status).toBe(400)
    expect((await record({ kind: 'seen' })).status).toBe(200)
    expect((await one.get(at)).review.seen).toBeGreaterThan(0)
    expect((await record({ kind: 'question', title: 'Replicate?', task: 't2', options: ['more data', 'review'] })).status).toBe(200)
    expect((await one.get('/api/projects')).projects[0].card).toMatchObject({ tasks: 2, pending: 'Replicate?' })
    const decision = { kind: 'decision', parent: 1, choice: 'review', note: 'Check sensitivity first' }
    expect((await record(decision)).status).toBe(409)
    const base = (await one.get(at)).review.base
    expect((await record({ ...decision, base, choice: 'other' })).status).toBe(400)
    expect((await record({ ...decision, base })).status).toBe(200)
    expect((await record({ ...decision, base: (await one.get(at)).review.base })).status).toBe(409)
    expect((await one.get(at + '/export')).reviews).toMatchObject([{ task: 't2' }, { ...decision, task: 't2' }])
    expect((await one.get('/api/projects')).projects[0].card.pending).toBeNull()
    expect((await one.get(at + '/lines')).lines).toEqual(whole)
    expect((await one.get(at)).working).toBe(false)
    // What the lead and each member did is read as a ticket's worker's is, and what a member made, by its path.
    const kinds = async (query: string) => ((await one.get(`${at}/transcript${query}`)).items as { rows: { kind: string }[] }[]).flatMap((item) => item.rows.map((row) => row.kind))
    expect(await kinds('?member=reader')).toEqual(['request', 'call', 'result', 'said'])
    expect(await kinds('')).toEqual(['request', 'call', 'result', 'call', 'result', 'said', 'request', 'said'])
    expect([(await one.call(`${at}/transcript?member=nobody`)).status, (await other.call(`${at}/transcript`)).status]).toEqual([404, 404])
    const made = await one.call(`/api/files/made?project=${project.id}&member=reader&path=found.txt`)
    expect([made.status, await made.text()]).toEqual([200, 'three files'])
    expect((await other.call(`/api/files/made?project=${project.id}&member=reader&path=found.txt`)).status).toBe(404)
    // The person stops the team, takes a member out of it, and answers a step that waits for their word: none does.
    expect((await one.post(`${at}/stop`, {})).status).toBe(200)
    expect((await (await one.call(`${at}/members/${named}`, { method: 'DELETE' })).json() as Record<string, any>).members.map((member: { name: string }) => member.name)).toEqual(['reader'])
    expect((await one.call(`${at}/members/${named}`, { method: 'DELETE' })).status).toBe(404)
    expect([(await one.post(`${at}/asks/1`, { choice: 'once' })).status, (await one.post(`${at}/asks/1`, { choice: 'maybe' })).status]).toEqual([409, 400])
    // The project's chat is its own: nothing of it is in the person's chat, or among their tickets.
    expect([await one.lines(), (await one.get('/api/tickets')).tickets]).toEqual([[], []])

    // Removed, it is gone with its folder and its team.
    expect(await (await one.call(at, { method: 'DELETE' })).json()).toEqual({ projects: [] })
    expect(existsSync(project.folder)).toBe(false)
    expect([(await one.call(at)).status, (await one.call(at, { method: 'DELETE' })).status]).toEqual([404, 404])
    await expect.poll(() => stream.got.findLast((item) => item.event === 'projects')?.data).toEqual([])
  }, 60_000)

  test('a process image is the original observation for its owner, with no image bytes in the timeline', async () => {
    const { browser, root } = await setup({ ...obedient, assignment: () => [
      { calls: [{ name: 'read', args: { path: 'sample.png' } }] }, { text: 'checked' }] }, { pods: 2, images: true })
    const one = browser()
    await one.get('/api/me')
    const work = join(root, 'work', one.tenant()), png = picture('1234')
    mkdirSync(work, { recursive: true })
    writeFileSync(join(work, 'sample.png'), png)
    await one.post('/api/messages', { text: 'check sample.png' })
    await expect.poll(async () => (await one.get('/api/tickets')).tickets[0]?.state, { timeout: 15_000 }).toBe('completed')
    const { id } = (await one.get('/api/tickets')).tickets[0]
    const page = await one.get(`/api/tickets/${id}/transcript`)
    const rows = page.items.flatMap((item: { rows: Record<string, any>[] }) => item.rows)
    const result = rows.find((row: Record<string, any>) => row.kind === 'result')
    expect(result.images).toEqual([expect.stringMatching(/^\d+\/\d+\/0$/)])
    expect(JSON.stringify(page)).not.toContain('iVBORw0KGgo')
    writeFileSync(join(work, 'sample.png'), 'replaced')
    const path = `/api/tickets/${id}/transcript/images/${result.images[0]}`
    const image = await one.via(1).call(path)
    expect([image.status, image.headers.get('content-type'), image.headers.get('x-content-type-options')]).toEqual([200, 'image/png', 'nosniff'])
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png)
    const thumb = await one.call(path + '?thumbnail')
    expect(thumb.status).toBe(200)
    expect(thumb.headers.get('cache-control')).toContain('no-store')
    expect((await browser().raw(path)).status).toBe(401)
    expect((await browser().call(path)).status).toBe(404)
    expect((await one.call(path.replace(id, '0'.repeat(32)))).status).toBe(404)
    expect((await one.call(path.replace(/0$/, '1'))).status).toBe(404)
    expect((await one.call(path.replace(result.images[0], page.first + '/0/0'))).status).toBe(404)
  }, 30_000)

  test('what a ticket\'s worker made is told with the step that made it, and read by the path the worker gave it or by one in its folder', async () => {
    const write = (path: string, content: string) => ({ calls: [{ name: 'write', args: { path, content } }] })
    const { browser, root } = await setup({ ...obedient, assignment: () => [write('out/报告.md', '# 报告\n\n一切正常。\n'), write('out/dot.png', 'png'),
      { calls: [{ name: 'bash', args: { command: 'echo a,b > out/data.csv' } }] },
      { text: 'written' }] }, { pods: 2 })
    const one = browser(), other = browser()
    await one.post('/api/messages', { text: 'write the report' })
    await other.post('/api/messages', { text: 'hello' })
    await expect.poll(async () => ((await one.get('/api/tickets')).tickets as Record<string, any>[]).map((ticket) => ticket.state), { timeout: 20_000 }).toEqual(['completed'])
    const { id } = (await one.get('/api/tickets')).tickets[0]
    // The step that made a file says which, named whole, from the worker's folder. Its result is its last words: it names no files apart.
    const rows = (await one.get(`/api/tickets/${id}/transcript`)).items.flatMap((item: { rows: Record<string, any>[] }) => item.rows)
    const work = join(root, 'work', one.tenant())
    expect(rows.filter((row: Record<string, any>) => row.kind === 'call').map((row: Record<string, any>) => [row.tool, row.path]))
      .toEqual([['write', join(work, 'out', '报告.md')], ['write', join(work, 'out', 'dot.png')], ['bash', undefined]])
    expect(rows.at(-1)).toEqual({ kind: 'said', text: 'written' })
    expect(readFileSync(join(root, 'work', one.tenant(), 'out', '报告.md'), 'utf8')).toBe('# 报告\n\n一切正常。\n')
    // It is read by that path, or as the worker wrote it, through whichever pod: an image to be shown in place, anything else as a file.
    const made = (path: string, at = 0, who = one) => who.via(at).call(`/api/files/made?${new URLSearchParams({ ticket: id, path })}`)
    expect(await (await made(join(work, 'out', 'data.csv'))).text()).toBe('a,b\n')
    const report = await made('out/报告.md', 1)
    expect([report.status, report.headers.get('content-type'), report.headers.get('content-disposition'), await report.text()])
      .toEqual([200, 'application/octet-stream', `attachment; filename*=UTF-8''${encodeURIComponent('报告.md')}`, '# 报告\n\n一切正常。\n'])
    const image = await made('out/dot.png')
    expect([image.status, image.headers.get('content-type'), image.headers.get('content-disposition'), image.headers.get('x-content-type-options')]).toEqual([200, 'image/png', `inline; filename*=UTF-8''dot.png`, 'nosniff'])
    // One that is no longer there, a ticket there is not, and another person's ticket give nothing.
    expect([(await made('out/gone.md')).status, (await one.call(`/api/files/made?ticket=${'0'.repeat(32)}&path=out`)).status, (await made('out/报告.md', 0, other)).status]).toEqual([404, 404, 404])
  }, 60_000)

  test('a person sends files with a message: each is sent first, taken back or sent with one message, and read back by its person alone', async () => {
    const { browser, root } = await setup(obedient, { pods: 2 })
    const one = browser(), other = browser()
    await one.post('/api/messages', { text: 'hello' })
    await other.post('/api/messages', { text: 'hello' })
    const refused = async (response: Promise<Response>) => { const it = await response; return [it.status, ((await it.json()) as { error: string }).error] }
    const sent = (name: string, body: NonNullable<RequestInit['body']>, at = 0, more: object = {}) => one.via(at).call(`/api/uploads?name=${encodeURIComponent(name)}`, { method: 'POST', body, ...more })
    const upload = async (name: string, body: NonNullable<RequestInit['body']>, at = 0) => ((await (await sent(name, body, at)).json()) as { upload: { id: string; name: string; size: number } }).upload

    // A file goes to where it is kept as it comes, through whichever pod; its name is made safe for any machine.
    const big = Buffer.alloc(2 * 1024 * 1024 + 5, 3)
    const report = await upload('../报告: v2?.pdf', big, 1), photo = await upload('photo.PNG', 'png'), draft = await upload('draft.txt', 'draft')
    expect(report).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: '.._报告_ v2_.pdf', size: big.length })
    const read = await one.via(1).call(`/api/uploads/${report.id}`)
    expect([read.status, read.headers.get('content-type'), read.headers.get('content-disposition'), Buffer.from(await read.arrayBuffer()).equals(big)])
      .toEqual([200, 'application/octet-stream', `attachment; filename*=UTF-8''${encodeURIComponent(report.name)}`, true])
    // Only an image is shown in place.
    const shown = await one.call(`/api/uploads/${photo.id}`)
    expect([shown.headers.get('content-type'), shown.headers.get('content-disposition'), shown.headers.get('x-content-type-options')]).toEqual(['image/png', `inline; filename*=UTF-8''photo.PNG`, 'nosniff'])
    // One taken back is gone; one that broke off or is too large leaves nothing; another person reads none of them.
    expect([(await one.call(`/api/uploads/${draft.id}`, { method: 'DELETE' })).status, (await one.call(`/api/uploads/${draft.id}`)).status, (await other.call(`/api/uploads/${report.id}`)).status]).toEqual([200, 404, 404])
    const broken = new ReadableStream({ start: (controller) => { controller.enqueue(new Uint8Array(10)); controller.error(new Error('gone')) } })
    await sent('broken.txt', broken, 0, { duplex: 'half' }).catch(() => {})
    expect(await refused(sent('huge.bin', Buffer.alloc(100 * 1024 * 1024 + 1)))).toEqual([413, '一个文件最大 100 MB'])
    await expect.poll(() => readdirSync(join(root, 'data', one.tenant(), 'uploads')).sort()).toEqual([report.id, photo.id].sort())

    // A message takes at most five along, each of the person's own and not yet another message's.
    expect(await refused(one.post('/api/messages', { text: 'read these', files: [report.id, draft.id] }))).toEqual([409, '有文件已经不在了，请重新添加'])
    expect(await refused(one.post('/api/messages', { text: 'read these', files: [report.id, report.id] }))).toEqual([400, '一条消息最多带 5 个文件'])
    expect(await refused(one.post('/api/messages', { text: 'read these', files: Array.from({ length: 6 }, (_, i) => `f${i}`) }))).toEqual([400, '一条消息最多带 5 个文件'])
    expect(await refused(other.post('/api/messages', { text: 'read these', files: [report.id] }))).toEqual([409, '有文件已经不在了，请重新添加'])
    expect(await (await one.post('/api/messages', { id: 'f1', text: 'read these', files: [report.id, photo.id] })).json()).toEqual({ result: 'stored' })
    expect(await (await one.post('/api/messages', { id: 'f1', text: 'read these', files: [report.id, photo.id] })).json()).toEqual({ result: 'duplicate' })
    expect(((await one.get('/api/timeline')).entries as Record<string, any>[]).filter((entry) => entry.text === 'read these')).toMatchObject([{ kind: 'user', files: [report, photo] }])
    expect(await refused(one.post('/api/messages', { text: 'once more', files: [report.id] }))).toEqual([409, '有文件已经不在了，请重新添加'])
    // What a message has stays with it, and reaches its worker where that works.
    expect([(await one.call(`/api/uploads/${report.id}`, { method: 'DELETE' })).status, (await one.call(`/api/uploads/${report.id}`)).status]).toEqual([200, 200])
    await expect.poll(async () => ((await one.get('/api/tickets')).tickets as Record<string, any>[]).map((ticket) => [ticket.title, ticket.state]), { timeout: 20_000 }).toContainEqual(['read these', 'completed'])
    expect(readFileSync(join(root, 'work', one.tenant(), '.home', '.superpi', 'uploads', report.id, report.name)).equals(big)).toBe(true)
  }, 60_000)

  test('a person sees what the models cost them today; one who spent what a day may cost is told so when they write, and the message is not taken', async () => {
    const { browser, pods } = await setup(obedient, { routerDirect: true, budget: 2 })
    const [one, other] = [browser(), browser()]
    await one.post('/api/messages', { text: 'hello there' })
    await expect.poll(() => one.lines(), { timeout: 20_000 }).toEqual(['person: hello there', 'reply: Hello! You said: hello there'])
    const today = new Date().toISOString().slice(0, 10)
    await expect.poll(() => one.get('/api/usage'), { timeout: 20_000 }).toMatchObject({ day: today, cost: 0, limit: 2, models: [{ model: 'faux/faux-1', cost: 0 }] })
    expect((await one.get('/api/usage')).models[0].calls).toBeGreaterThan(0)
    // The model of the tests costs nothing: a call that did is counted as one of a model's is.
    const cell = await pods[0]!.cell(one.tenant())
    cell.usage.add({ provider: 'faux', model: 'faux-1', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 2.5 } } })
    expect(await one.get('/api/usage')).toMatchObject({ cost: 2.5, limit: 2 })
    expect(await refused(one.post('/api/messages', { text: 'hello again' }))).toEqual([429, '模型用量已经到了每天的上限（已用 $2.50，上限 $2.00），北京时间早上 8 点起重新计算。'])
    expect(await one.lines()).toHaveLength(2)
    // What one person spent is nothing to another.
    expect(await other.get('/api/usage')).toEqual({ day: today, cost: 0, limit: 2, models: [] })
    expect(await (await other.post('/api/messages', { text: 'hello there' })).json()).toEqual({ result: 'stored' })
  })

  test('only a signed-in platform administrator can open the separate admin page, even by filename', async () => {
    const { browser, accounts, signIn, root } = await setup()
    const html = readFileSync(new URL('../web/admin.html', import.meta.url), 'utf8')
    writeFileSync(join(root, 'web', 'admin.html'), html)
    const visitor = browser(), member = browser(), id = accounts.add(ADMIN).id, admin = browser(0, signIn(id))
    const manual = { redirect: 'manual' } as const
    for (const client of [visitor, admin]) {
      const response = await client.raw('/admin', manual)
      expect([response.status, response.headers.get('location')]).toEqual([302, '/sign-in'])
    }
    await accounts.complete(id, { username: 'labowner', name: 'Li', password: 'correct horse', email: 'li@example.org', organization: 'Lab' })
    const page = await admin.raw('/admin')
    expect([page.status, page.headers.get('cache-control'), await page.text()]).toEqual([200, 'private, no-store', html])
    for (const path of ['/admin', '/admin/', '/admin.html', '/Admin.html']) {
      const refused = await member.call(path, { headers: { 'if-none-match': page.headers.get('etag')! } })
      expect(refused.status).toBe(403)
    }
    accounts.signIns.end(id)
    expect((await admin.raw('/admin.html', manual)).status).toBe(302)
  })

  test('a static file can change or disappear between browser refreshes', async () => {
    const { browser, root } = await setup()
    const file = join(root, 'web', 'edit.js'), url = browser().base + '/edit.js'
    writeFileSync(file, 'first')
    const first = await fetch(url)
    expect(await first.text()).toBe('first')
    const headers = { 'if-none-match': first.headers.get('etag')!, 'if-modified-since': first.headers.get('last-modified')! }
    expect((await fetch(url, { headers })).status).toBe(304)
    writeFileSync(file, 'second')
    expect(await (await fetch(url, { headers })).text()).toBe('second')
    rmSync(file)
    expect((await fetch(url, { headers })).status).toBe(404)
    mkdirSync(file)
    expect((await fetch(url)).status).toBe(404)
    expect((await fetch(browser().base + '/api/health')).status).toBe(200)
  })

  test('what is not a request of the page is refused, and only the page\'s own files are served', async () => {
    const { browser } = await setup()
    const one = browser()
    const refused = async (response: Promise<Response>) => { const it = await response; return [it.status, ((await it.json()) as { error: string }).error] }
    expect(await refused(one.post('/api/messages', { text: '   ' }))).toEqual([400, 'A message needs text'])
    expect(await refused(one.post('/api/messages', '{not json'))).toEqual([400, 'The request is not JSON'])
    expect(await refused(one.post('/api/messages', 'x'.repeat(1024 * 1024 + 1)))).toEqual([413, 'The request is too large'])
    expect(await refused(one.call('/api/nothing'))).toEqual([404, 'Not found'])
    const page = await fetch(`${one.base}/`)
    expect([page.status, page.headers.get('content-type'), await page.text(), page.headers.get('set-cookie')]).toEqual([200, 'text/html; charset=utf-8', '<title>page</title>', null])
    // A page comes compressed to whoever takes it so, and not again to whoever has it as it is.
    expect([page.headers.get('content-encoding'), (await fetch(`${one.base}/`, { headers: { 'if-modified-since': page.headers.get('last-modified')! } })).status]).toEqual(['gzip', 304])
    for (const path of ['/missing.js', '/../secret.html', '/%2e%2e/secret.html', '/web/../../secret.html']) {
      const response = await fetch(`${one.base}${path}`)
      expect([path, response.status, (await response.text()).includes('not for the browser')]).toEqual([path, 404, false])
    }
  })
})
