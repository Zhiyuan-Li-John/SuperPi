import { randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { once } from 'node:events'
import { createServer, request as call, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { extname, join, normalize, sep } from 'node:path'
import { createGzip } from 'node:zlib'
import type { Duplex } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { LIMITS as MEMORY_LIMITS } from './memory/keeper.ts'
import { type Accounts, NoAccount, type Person } from './accounts/accounts.ts'
import { accountRoutes, isAccount } from './accounts/routes.ts'
import type { Sms } from './accounts/sms.ts'
import type { Cell } from './cell/cell.ts'
import { explorationAt } from './cell/exploration.ts'
import { feedbackOwner, readFeedback } from './cell/feedback.ts'
import { NoFile } from './cell/files.ts'
import { CLOUD, LIMITS } from './cell/machines.ts'
import { Elsewhere, Full, type Pod } from './cell/pod.ts'
import { Refused } from './cell/tools.ts'
import { LEAD } from './project/board.ts'
import { type Project, session as teamSession } from './project/projects.ts'
import { INSTALL_PATH, type Taken } from './devices/fleet.ts'
import { BYTES, FILES, imageType } from './cell/uploads.ts'
import { UserError } from './core/index.ts'

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2' }
/** Characters a message of the person may have. */
const MESSAGE = 20_000
/** The header that counts how many pods passed a request on, and how many may. */
const HOPS = 'x-superpi-hops', MAX_HOPS = 3
/** Milliseconds between two signs of life on a stream. */
const BEAT = 15_000
/** Milliseconds another pod has to accept a connection before it counts as not answering. */
const CONNECT = 3000

class Refusal extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** The person's projects as their page lists them: each with the machines of their own they gave it. */
const projectList = (cell: Cell): Array<Project & { machines: string[] }> => {
  const cards = cell.projects.reviews.cards()
  return cell.projects.list().map((project) => ({ ...project, card: cards.get(project.id), machines: cell.projects.places(project.id).flatMap((place) => (place.machine === CLOUD ? [] : place.machine)) }))
}

/**
 * A project as its page shows it: what defines it, its team with the requests it made (the research tree), and the
 * steps of its members that wait for the person's word.
 */
async function projectView(cell: Cell, id: string) {
  const team = await cell.projects.team(id), asks = cell.permits.asks(teamSession(id))
  const view = team.view(), revision = cell.projects.notebook.current(id)
  return { review: cell.projects.reviews.read(id, view, revision), project: cell.projects.get(id), budget: cell.projects.budget(id), document: cell.projects.document(id), revision, places: cell.projects.places(id).map(({ machine, folder }) => ({ machine, folder })), ...view,
    ...(asks.length ? { asks } : {}) }
}

/**
 * What the person's browser talks to: the page, and the chat of the tenant that is theirs.
 *
 * Who the person is comes from their sign-in: a token in a signed cookie, or sent as a bearer token. A person is a
 * tenant. A request without a sign-in is refused; a browser gets one with a code sent to the person's phone, or with
 * their password. `sms` sends the codes, `daily` is how many of them a day; `proxied` says that the requests come
 * through a proxy, which tells where each came from.
 *
 * Any pod takes any request. A tenant is at work on one pod at a time, so a request for a tenant another pod runs is
 * passed on to that pod as it is, and its answer passed back; one for a tenant nobody runs is taken here, or passed
 * to a pod with room when this one has none. `peer` gives the address of a pod by its name.
 */
export async function serveApp(pod: Pod, options: { web: string; accounts: Accounts; sms: Sms; daily?: number; proxied?: boolean; port?: number; host?: string; peer?: (pod: string) => string; beat?: number;
  singleUser?: { id: string; name: string };
  upgrade?: (request: IncomingMessage, socket: Duplex, head: Buffer) => boolean; install?: (path: string) => Taken | undefined }): Promise<{ port: number; close(): Promise<void> }> {
  const { accounts, singleUser } = options, { signIns } = accounts
  const singleSignIn = 'single-user'
  const singlePerson: Person | undefined = singleUser ? { id: singleUser.id, phone: '', name: singleUser.name, admin: true, disabled: false, password: false, created: 0, complete: true, username: 'owner' } : undefined
  const needConfirm = (signIn: string) => { if (!singlePerson) signIns.need(signIn) }
  const account = accountRoutes(accounts, { sms: options.sms, ...(options.daily ? { daily: options.daily } : {}) })
  /** Where a request came from, for counting what one address asks: as the proxy in front tells it, where there is one. */
  const addressOf = (request: IncomingMessage): string =>
    (options.proxied ? String(request.headers['x-forwarded-for'] ?? '').split(',').pop()?.trim() : '') || request.socket.remoteAddress || ''
  /** The streams that are open, each with the sign-in it was let in by. */
  const streams = new Map<ServerResponse, string>()
  /** Ends the streams of a sign-in that ended, on this pod at once; those on another pod end at their next beat. */
  const endStreams = (signIn: string) => {
    for (const [stream, by] of streams) if (by === signIn) stream.end()
  }
  /** The browser and system a sign-in was made in, as its person recognizes it among their sign-ins. */
  const labelOf = (request: IncomingMessage): string => {
    const agent = request.headers['user-agent'] ?? ''
    const browser = /Edg\//.test(agent) ? 'Edge' : /Chrome\//.test(agent) ? 'Chrome' : /Firefox\//.test(agent) ? 'Firefox' : /Safari\//.test(agent) ? 'Safari' : agent.split(/[\s/]/)[0] || '浏览器'
    const system = /Windows/.test(agent) ? 'Windows' : /iPhone|iPad/.test(agent) ? 'iOS' : /Android/.test(agent) ? 'Android' : /Mac OS X/.test(agent) ? 'macOS' : /Linux/.test(agent) ? 'Linux' : ''
    return system ? `${browser} · ${system}` : browser
  }
  const read = async (request: IncomingMessage): Promise<Buffer> => {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request as AsyncIterable<Buffer>) {
      if ((size += chunk.length) > 1024 * 1024) throw new Refusal(413, 'The request is too large')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  }
  const parse = (body: Buffer): Record<string, unknown> => {
    try {
      return JSON.parse(body.toString('utf8') || '{}') as Record<string, unknown>
    } catch {
      throw new Refusal(400, 'The request is not JSON')
    }
  }

  /**
   * Passes the request on to another pod, and that pod's answer back as it comes, which may be a stream. Resolves
   * with false, having answered nothing, when the pod does not take the connection. Without `body` the request's own
   * is passed on as it comes, once the pod took the connection: until then another pod can still be asked.
   */
  const forward = (to: string, request: IncomingMessage, response: ServerResponse, body?: Buffer): Promise<boolean> => new Promise((resolve) => {
    const hops = Number(request.headers[HOPS] ?? 0)
    if (!options.peer || hops >= MAX_HOPS) return resolve(false)
    const target = new URL(request.url ?? '/', options.peer(to))
    const upstream = call(target, { method: request.method, agent: false, headers: { ...request.headers, host: target.host, [HOPS]: String(hops + 1) } }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers)
      answer.pipe(response)
      // A pod that goes down in the middle of a stream ends it: the page asks again, and is told where the tenant went.
      answer.on('error', () => response.end())
      resolve(true)
    })
    const slow = setTimeout(() => upstream.destroy(new Error('The pod does not answer')), CONNECT)
    let passing = false
    upstream.on('socket', (socket) => socket.once('connect', () => {
      clearTimeout(slow)
      if (body) return
      passing = true
      request.pipe(upstream)
    }))
    upstream.on('error', () => {
      clearTimeout(slow)
      if (response.headersSent) return void response.end()
      // A body that is partly passed on cannot be sent to another pod: the person sends it again.
      if (passing) json(response, { error: 'The pod that has your work stopped answering; try again' }, 502)
      resolve(passing)
    })
    response.on('close', () => upstream.destroy())
    if (body) upstream.end(body)
  })

  /**
   * The tenant at work here; or undefined, when the request was passed to the pod that runs it, or to one with room.
   * A pod that holds the tenant and does not answer has gone down: its lease runs out, and the tenant is taken here.
   */
  const here = async (tenant: string, request: IncomingMessage, response: ServerResponse, body?: Buffer): Promise<Cell | undefined> => {
    for (let wait = false, round = 0; ; round++) {
      try {
        return await pod.cell(tenant, wait)
      } catch (error) {
        if (error instanceof Elsewhere && round < 4) {
          if (await forward(error.pod, request, response, body)) return undefined
          // While this pod waits, another may take the tenant: then that one is asked.
          wait = true
          continue
        }
        if (!(error instanceof Full)) throw error
        const tried: string[] = []
        for (let to = await pod.spare(tried); to; to = await pod.spare(tried)) {
          if (await forward(to, request, response, body)) return undefined
          tried.push(to)
        }
        throw new Refusal(503, 'Every pod has as many tenants at work as it may; try again in a moment')
      }
    }
  }
  const json = (response: ServerResponse, value: unknown, status = 200) =>
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(value))

  /**
   * The chat and the tickets as they change, for as long as the page is open. The stream stays while the tenant has
   * nothing under way and is released, and goes on when it is at work here again. Once another pod runs the tenant
   * the stream ends: the page asks again, with the last line it has, and is passed on to that pod.
   */
  function events(tenant: string, signIn: string, request: IncomingMessage, response: ServerResponse, after: number) {
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' })
    response.write('retry: 1000\n\n')
    const send = (event: string, data: unknown, id?: number) => response.write(`${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    let cursor = after
    let tickets = '', projects = ''
    /** Sends what is new since the last time. */
    const show = () => {
      const cell = pod.loaded(tenant)
      if (!cell) return
      for (const entry of cell.terminal.after(cursor)) {
        send('entry', entry, entry.seq)
        cursor = entry.seq
      }
      const now = JSON.stringify(cell.tickets())
      if (now !== tickets) response.write(`event: tickets\ndata: ${(tickets = now)}\n\n`)
      const listed = JSON.stringify(projectList(cell))
      if (listed !== projects) response.write(`event: projects\ndata: ${(projects = listed)}\n\n`)
    }
    const unsubscribe = pod.subscribe(tenant, (notice) => {
      if (notice.type === 'moved') return void response.end()
      if (notice.type === 'activity') return void send('activity', notice)
      if (notice.type === 'machines') return void send('machines', {})
      // A project's page reads its chat and its tree again; the list of projects tells which of them are at work.
      if (notice.type === 'project') send('project', { project: notice.project })
      show()
    })
    // A stream outlives the request that let it in: a sign-in that ended meanwhile, on whichever pod, ends it.
    const beat = setInterval(() => (singlePerson || signIns.live(signIn) ? response.write(': keep-alive\n\n') : response.end()), options.beat ?? BEAT)
    streams.set(response, signIn)
    request.on('close', () => {
      unsubscribe()
      clearInterval(beat)
      streams.delete(response)
    })
    show()
  }

  async function api(request: IncomingMessage, response: ServerResponse, url: URL): Promise<void> {
    const route = `${request.method} ${url.pathname}`
    // For whoever keeps the pods running: that this one answers, and how much it has to do.
    if (route === 'GET /api/health') return void json(response, { pod: pod.name, tenants: pod.tenants })
    // Single-user mode: bypass phone registration/SMS login and bind every request directly to the local owner tenant.
    if (singlePerson && isAccount(url.pathname)) {
      if (route === 'GET /api/me') return void json(response, { person: singlePerson, signIn: singleSignIn, signIns: [], singleUser: true })
      if (route === 'PATCH /api/me') {
        const { name } = parse(await read(request))
        if (typeof name !== 'string' || !name.trim() || name.trim().length > 60) throw new Refusal(400, '名字长度应为 1 到 60 个字符')
        singlePerson.name = name.trim()
        return void json(response, { person: singlePerson })
      }
      throw new Refusal(404, '单用户模式未开启登录与注册')
    }
    const signedIn = singlePerson ? { person: singlePerson, signIn: singleSignIn } : signIns.authenticate(request.headers)
    // The accounts: signing in, which anyone may ask for, who is signed in and where, and the people. Any pod answers these.
    if (isAccount(url.pathname)) {
      const answer = await account({ route, body: request.method === 'GET' ? {} : parse(await read(request)), address: addressOf(request), label: labelOf(request), signedIn })
      const secure = request.headers['x-forwarded-proto'] === 'https' || 'encrypted' in request.socket
      if (answer.token !== undefined) response.setHeader('set-cookie', answer.token ? signIns.cookie(answer.token, secure) : signIns.noCookie())
      answer.ended?.forEach(endStreams)
      return void json(response, answer.value)
    }
    if (!signedIn) throw new Refusal(401, '需要登录')
    const { person, signIn } = signedIn, tenant = person.id
    // An uploaded file is not read here: it goes as it comes, to where it is kept, or to the pod that runs the tenant.
    const streamed = route === 'POST /api/uploads'
    const sent = request.method === 'GET' || streamed ? Buffer.alloc(0) : await read(request)
    const body = () => parse(sent)
    const cell = await here(tenant, request, response, streamed ? undefined : sent)
    if (!cell) return
    if (route === 'GET /api/events') {
      const after = Number(request.headers['last-event-id'] ?? url.searchParams.get('after') ?? 0)
      return events(tenant, signIn, request, response, Number.isFinite(after) ? after : 0)
    }
    if (url.pathname === '/api/feedback') {
      const target = url.searchParams.get('target')
      if (request.method === 'GET') return void json(response, target ? { feedback: cell.feedback.get(target) } : { ratings: cell.feedback.ratings() })
      if (!target || target.length > 400) throw new Refusal(400, '请指定一条回答')
      if (request.method === 'DELETE') {
        cell.feedback.remove(target)
        return void json(response, {})
      }
      if (request.method !== 'PUT') throw new Refusal(405, '不支持此操作')
      const feedback = readFeedback(body())
      if (!feedback) throw new Refusal(400, '请选择反馈原因或填写有效的详情')
      const release = cell.hold()
      try {
        const owner = await feedbackOwner(cell, target)
        if (!owner) throw new Refusal(404, '这条回答已不可用')
        cell.feedback.save(target, owner, feedback)
        return void json(response, { feedback })
      } finally { release() }
    }
    // The chat, a page at a time from its end.
    if (route === 'GET /api/timeline') {
      const before = url.searchParams.get('before')
      return void json(response, { entries: cell.terminal.before(before ? Number(before) : undefined, 50) })
    }
    // The person takes a line out of the chat: of what was said there, and of nothing else.
    const line = /^DELETE \/api\/timeline\/([^/]{1,300})$/.exec(route)
    if (line) {
      const id = decodeURIComponent(line[1]!)
      if (!(await cell.tenant.run(() => cell.tenant.store.atomic(() => cell.terminal.remove(id))))) throw new Refusal(404, '没有这条消息')
      cell.terminal.touch()
      return void json(response, {})
    }
    // The person's projects: each a team that works on one question, in a folder of its own on the cloud's machine and on the machines the person gave it.
    if (route === 'GET /api/projects') return void json(response, { projects: projectList(cell) })
    if (route === 'POST /api/projects') {
      const { name } = body()
      const project = await cell.projects.create(typeof name === 'string' ? name : '')
      return void json(response, { project, projects: projectList(cell) })
    }
    const project = /^(GET|DELETE|PUT|POST) \/api\/projects\/([0-9a-f]{32})(?:\/(document|machines|messages|stop|lines|transcript|archive|results|export|budget|review)|\/(members|asks)\/([^/]{1,300}))?$/.exec(route)
    if (project) {
      const [, method, id, part, kind, named] = project as unknown as [string, string, string, string | undefined, string | undefined, string | undefined]
      const what = `${method} ${part ?? kind ?? ''}`
      if (!cell.projects.get(id)) throw new Refusal(404, '没有这个项目')
      // What is asked of a project keeps the tenant here until it is answered.
      const release = cell.hold()
      try {
        const page = (name: string) => { const value = Number(url.searchParams.get(name) ?? NaN); return Number.isSafeInteger(value) && value >= 0 ? { [name]: value } : {} }
        switch (what) {
          case 'GET ': return void json(response, await projectView(cell, id))
          case 'DELETE ': return void json(response, (await cell.removeProject(id), { projects: projectList(cell) }))
          case 'POST review': {
            const team = await cell.projects.team(id)
            cell.projects.reviews.record(id, team.view(), cell.projects.notebook.current(id), body())
            return void json(response, await projectView(cell, id))
          }
          case 'GET document': {
            const version = page('version').version
            if (version === undefined) throw new Refusal(400, '需要文档版本号')
            return void json(response, cell.projects.notebook.current(id, version))
          }
          case 'GET results': {
            const team = await cell.projects.team(id)
            const impact = url.searchParams.get('impact')
            if (impact !== null) return void json(response, team.impact(impact, page('offset').offset))
            const result = await team.result(url.searchParams.get('id') ?? '')
            response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': result.size,
              'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
              'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(result.name)}` })
            return void createReadStream(result.path).on('error', () => response.destroy()).pipe(response)
          }
          case 'GET export': {
            const view = await projectView(cell, id)
            const revisions = Array.from({ length: view.revision.version + 1 }, (_, v) => cell.projects.notebook.current(id, v))
            response.setHeader('content-disposition', `attachment; filename="research-${id}.json"`)
            const team = await cell.projects.team(id), lines = []
            for (let after = 0; ;) {
              const page = await team.lines({ after }, 500)
              lines.push(...page.lines)
              if (!page.more || !page.lines.length) break
              after = page.lines.at(-1)!.id
            }
            return void json(response, { schema: 1, project: view.project, budget: view.budget, revisions, reviews: view.review.entries, nodes: view.nodes, evidence: view.evidence, lines })
          }
          case 'PUT budget': {
            const { ceiling } = body()
            if (ceiling !== null && typeof ceiling !== 'number') throw new Refusal(400, '请输入金额或清除上限')
            cell.projects.limit(id, ceiling)
            return void json(response, await projectView(cell, id))
          }
          case 'POST archive': {
            const { member, restore } = body()
            if (typeof member !== 'string' || typeof restore !== 'boolean') throw new Refusal(400, '需要成员和归档操作')
            await (await cell.projects.team(id)).archive(member, restore)
            return void json(response, await projectView(cell, id))
          }
          case 'PUT document': {
            const { text, base, protocol, localOnly } = body()
            if (localOnly !== undefined && typeof localOnly !== 'boolean') throw new Refusal(400, '无效交付范围')
            if ((base !== undefined && !Number.isSafeInteger(base)) || (protocol !== undefined && typeof protocol !== 'string')) throw new Refusal(400, '无效版本或研究约束')
            if (typeof text !== 'string') throw new Refusal(400, 'A document needs text')
            await cell.projects.describe(id, text, base as number | undefined, protocol as string | undefined, localOnly as boolean | undefined)
            return void json(response, await projectView(cell, id))
          }
          // The machines of their own the person gives a project, beside the cloud's: its members work on these and on no other.
          case 'PUT machines': {
            const { machines } = body()
            if (!Array.isArray(machines) || machines.some((name) => typeof name !== 'string')) throw new Refusal(400, 'A project is given a list of machines')
            // A machine the project did not have lets its team into that machine: the person shows that it is them who gives it.
            const had = new Set(cell.projects.places(id).map((place) => place.machine))
            if ((machines as string[]).some((name) => !had.has(name))) needConfirm(signIn)
            await cell.projects.give(id, machines as string[])
            return void json(response, { ...await projectView(cell, id), projects: projectList(cell) })
          }
          // The person writes in the project's chat: to its lead, or with `to` to that member. `files` are the uploads it comes with.
          case 'POST messages': {
            const { id: given, text, to, files } = body()
            if (typeof text !== 'string' || !text.trim()) throw new Refusal(400, 'A message needs text')
            if (text.length > MESSAGE) throw new Refusal(400, `A message has at most ${MESSAGE} characters`)
            if (to !== undefined && typeof to !== 'string') throw new Refusal(400, 'A message is for the lead, or for a member by its name')
            if (files !== undefined && (!Array.isArray(files) || files.length > FILES || files.some((file) => typeof file !== 'string') || new Set(files).size !== files.length)) {
              throw new Refusal(400, `一条消息最多带 ${FILES} 个文件`)
            }
            const request = await cell.projects.say(id, { id: typeof given === 'string' && given ? given.slice(0, 100) : randomUUID(), text: text.trim(),
              ...(to ? { to: to.normalize('NFC') } : {}), ...(files?.length ? { files: files as string[] } : {}) })
            return void json(response, { request })
          }
          // The person stops the team: everything it has under way.
          case 'POST stop': {
            const member = url.searchParams.get('member')
            if (member !== null) await (await cell.projects.team(id)).stopMember(member)
            else await cell.projects.stop(id)
            return void json(response, await projectView(cell, id))
          }
          // A page of the chat: the newest lines, those before a line, or those after one.
          case 'GET lines': return void json(response, await (await cell.projects.team(id)).lines({ ...page('before'), ...page('after') }))
          // What the lead or a member did, a page at a time.
          case 'GET transcript': {
            const shown = await (await cell.projects.team(id)).transcript(url.searchParams.get('member') || LEAD, { ...page('before'), ...page('after') })
            if (!shown) throw new Refusal(404, '这个项目没有这个成员')
            return void json(response, shown)
          }
          // The person writes a member themselves, a new one or one there is: it is theirs from then on. Or takes one out of the team.
          case 'PUT members': {
            const { brief, machine } = body()
            if (typeof brief !== 'string' || (machine !== undefined && typeof machine !== 'string')) throw new Refusal(400, 'A member has a brief, and may have a machine')
            await (await cell.projects.team(id)).enroll(decodeURIComponent(named!), brief, machine)
            return void json(response, await projectView(cell, id))
          }
          case 'DELETE members': return void json(response, (await (await cell.projects.team(id)).dismiss(decodeURIComponent(named!).normalize('NFC')), await projectView(cell, id)))
          // The person's word on a step of a member that waits for it before it writes on a machine of theirs.
          case 'POST asks': {
            const { choice } = body()
            if (choice !== 'once' && choice !== 'always' && choice !== 'deny') throw new Refusal(400, 'A step is allowed once, always, or denied')
            await cell.permits.decide(teamSession(id), named!, choice)
            return void json(response, await projectView(cell, id))
          }
          default: throw new Refusal(404, 'Not found')
        }
      } finally {
        release()
      }
    }
    if (route === 'GET /api/tickets') return void json(response, { tickets: cell.tickets() })
    const review = /^(GET|POST) \/api\/tickets\/([0-9a-f]{32})\/memory\/proposal$/.exec(route)
    if (review) {
      const id = review[2]!
      if (review[1] === 'GET') {
        const proposal = cell.memory.proposal(id)
        if (!proposal) throw new Refusal(404, '没有可确认的记忆')
        return void json(response, proposal)
      }
      const { version, text } = body()
      if (typeof version !== 'string' || typeof text !== 'string' || !text.trim() || Buffer.byteLength(text) > MEMORY_LIMITS.person) {
        throw new Refusal(400, `请输入需要记住的内容，最多 ${MEMORY_LIMITS.person} 字节`)
      }
      if (!cell.memory.confirm(id, version, text)) throw new Refusal(409, '候选记忆已更新或已处理，请重新查看')
      return void json(response, { confirmed: true })
    }
    const retryMemory = /^POST \/api\/tickets\/([0-9a-f]{32})\/memory\/retry$/.exec(route)
    if (retryMemory) {
      if (!cell.memory.retry(retryMemory[1]!)) throw new Refusal(409, '此任务当前不需要补写，或正在处理中')
      return void json(response, { queued: true })
    }
    // What the models cost the person today, and how much a day may cost.
    if (route === 'GET /api/usage') return void json(response, cell.usage.today())
    // The person removes a conversation of their own for good, with what it said and what it made on the cloud's machine.
    const removed = /^DELETE \/api\/tickets\/([0-9a-f]{32})$/.exec(route)
    if (removed) return void json(response, (await cell.removeSession(removed[1]!), { tickets: cell.tickets() }))
    // The files a message comes with: each is sent here first, as it comes, and taken back while no message has it. One
    // that a message has is read by whoever reads the message.
    if (route === 'POST /api/uploads') {
      // A file on its way keeps the tenant here.
      const release = cell.hold()
      try {
        if (Number(request.headers['content-length'] ?? 0) > BYTES) throw new NoFile(413, `一个文件最大 ${BYTES / 1024 ** 2} MB`)
        return void json(response, { upload: await cell.uploads.add(url.searchParams.get('name') ?? '', request) })
      } catch (error) {
        // What is left of a refused upload is not read into memory, and not waited for.
        request.resume()
        throw error
      } finally {
        release()
      }
    }
    const upload = /^(GET|DELETE) \/api\/uploads\/([0-9a-f-]{36})$/.exec(route)
    if (upload) {
      if (upload[1] === 'DELETE') return void json(response, (cell.uploads.remove(upload[2]!), {}))
      const file = cell.uploads.file(upload[2]!), type = imageType(file.name)
      // Only an image is shown in place, as the type its name says and nothing else; any other file is saved.
      response.writeHead(200, { 'content-type': type ?? 'application/octet-stream', 'content-length': file.size, 'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff', 'content-disposition': `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}` })
      return void createReadStream(file.path).on('error', () => response.destroy()).pipe(response)
    }
    // A message of the person: for the Router, or with `ticket` for that ticket's worker, in the ticket's own conversation.
    // `machine` is the one the person chose for the work it asks for: one that does not answer now is refused at once.
    // `files` are the uploads it comes with.
    if (route === 'POST /api/messages' || route === 'POST /api/explorations') {
      const { id, text, ticket, machine, files, session, inChat, quote, source } = body()
      const exploring = route === 'POST /api/explorations'
      if (exploring ? ticket !== undefined || inChat !== undefined || quote !== undefined || (session !== undefined && session !== true)
        : source !== undefined) throw new Refusal(400, '独立探索不能同时指定已有会话')
      if (typeof text !== 'string' || !text.trim()) throw new Refusal(400, 'A message needs text')
      if (text.length > MESSAGE) throw new Refusal(400, `A message has at most ${MESSAGE} characters`)
      // One who spent what their use of the models may cost in a day is told so, and the message is not taken: every message has a model called.
      const over = cell.usage.over()
      if (over) throw new Refusal(429, over)
      if (quote !== undefined && (!ticket || inChat !== true)) throw new Refusal(400, '请在原会话中引用回答')
      if (inChat !== undefined && (inChat !== true || !ticket)) throw new Refusal(400, 'A chat follow-up needs a ticket')
      if (session === true && ticket !== undefined) throw new Refusal(400, 'A conversation of the person\'s own begins outside of tickets')
      if (ticket !== undefined && (typeof ticket !== 'string' || cell.terminal.deviceChecks.has(ticket) || !cell.tenant.store.tickets.get(ticket))) throw new Refusal(404, 'There is no such ticket')
      if (machine !== undefined) {
        const shown = machine === CLOUD ? '云端环境' : `设备“${String(machine).slice(0, 60)}”`
        if (ticket !== undefined) throw new Refusal(400, 'A message to a ticket goes where the ticket works')
        if (typeof machine !== 'string' || !cell.machines.places().some((place) => place.machine === machine)) throw new Refusal(400, `没有${shown}`)
        if (!(await cell.machines.reachable(machine))) throw new Refusal(409, `${shown}现在没有连接`)
      }
      if (files !== undefined && (!Array.isArray(files) || files.length > FILES || files.some((file) => typeof file !== 'string') || new Set(files).size !== files.length)) {
        throw new Refusal(400, `一条消息最多带 ${FILES} 个文件`)
      }
      const message = { id: typeof id === 'string' && id ? id.slice(0, 100) : randomUUID(), text: text.trim(), user: tenant, ...(machine ? { machine } : {}),
        ...(files?.length ? { files: files as string[] } : {}) }
      // A conversation the person begins themselves: the message starts its ticket, which is told back, and no Router decides it.
      if (exploring || session === true) {
        if (!cell.machines.places().length) throw new Refusal(409, '还没有可以执行任务的设备，请先在「设备」里添加一台')
        return void json(response, { result: 'stored', ticket: await cell.terminal.begin(message, exploring ? await explorationAt(cell, source) : undefined, session === true) })
      }
      const result = await cell.terminal.receive({ ...message, ...(ticket ? { ticket, inChat: inChat === true, quote } : {}) })
      return void json(response, { result })
    }
    // The person's word on a step of a ticket's agents that waits for it before it writes on a machine of theirs: this once, from now on for the folders it writes, or not.
    const asked = /^POST \/api\/tickets\/([0-9a-f]{32})\/asks\/([\w:.-]{1,100})$/.exec(route)
    if (asked) {
      const { choice } = body()
      if (choice !== 'once' && choice !== 'always' && choice !== 'deny') throw new Refusal(400, 'A step is allowed once, always, or denied')
      await cell.permits.decide(asked[1]!, asked[2]!, choice)
      return void json(response, { tickets: cell.tickets() })
    }
    const picture = /^GET \/api\/tickets\/([0-9a-f]{32})\/transcript\/images\/(\d{1,15})\/(\d{1,6})\/(\d{1,6})$/.exec(route)
    if (picture) {
      const image = await cell.processImage(picture[1]!, Number(picture[2]), Number(picture[3]), Number(picture[4]), url.searchParams.has('thumbnail'))
      if (!image) throw new Refusal(404, '这张过程图片不可用')
      response.writeHead(200, { 'content-type': image.type, 'content-length': image.bytes.length,
        'x-content-type-options': 'nosniff', 'cache-control': 'private, no-store', 'cross-origin-resource-policy': 'same-origin' })
      return void response.end(image.bytes)
    }
    // What a ticket's worker did, a page at a time: the newest, those before an entry, or those after one.
    const process = /^GET \/api\/tickets\/([0-9a-f]{32})\/transcript$/.exec(route)
    if (process) {
      const entry = (name: string) => { const value = Number(url.searchParams.get(name) ?? NaN); return Number.isSafeInteger(value) && value >= 0 ? { [name]: value } : {} }
      return void json(response, await cell.transcript(process[1]!, { ...entry('before'), ...entry('after') }) ?? { items: [], more: false })
    }
    // A file a ticket's worker made, or a member of a project's team, as it is now.
    if (route === 'GET /api/files/made') return made(cell, response, url)
    // The machines the person's agents work on: the service's own, and their devices.
    const { machines } = cell
    // A device as the page shows it: what the person named, what the machine said of itself once it connected, and what is known of it since:
    // what the person settled of it, and how the look at it stands.
    const devices = () => {
      const described = cell.described()
      return machines.devices().map(({ name, bound, pod, system, host, version, folder, seen }) => ({ name, bound, online: pod !== undefined, system, host, version, folder, seen, ...described[name] }))
    }
    // `cloud` tells whether work has a place without any of them: the service's own machine. `systems` are those a machine can be made a device on.
    // `access` is what agents write on the devices without asking; `limits` is how much the person may write of a device.
    const all = () => ({ devices: devices(), systems: machines.systems(), cloud: machines.main?.machine === CLOUD, limits: { requirements: LIMITS.requirements, folders: LIMITS.folders, note: LIMITS.note }, access: cell.permits.all() })
    // A machine the person settled and no agent has looked at yet is looked at from here, as the person looks.
    if (route === 'GET /api/machines') {
      cell.checks.verify()
      return void json(response, all())
    }
    // Whether agents ask before they write on the person's devices beyond the folders that are free: the one switch for all of them, and each device's own.
    // A switch that is turned on lets agents do anything there unasked: the person shows that it is them who turns it.
    const access = /^PUT \/api\/machines(?:\/([a-z0-9][a-z0-9-]{0,30}))?\/access$/.exec(route)
    if (access) {
      const { auto } = body()
      if (typeof auto !== 'boolean') throw new Refusal(400, 'Auto is on or off')
      if (auto) needConfirm(signIn)
      if (access[1] === undefined) await cell.permits.setAuto(auto)
      else await cell.permits.set(access[1], { auto })
      return void json(response, { access: cell.permits.all() })
    }
    // A folder of a device, for the person to choose one among those the machine has; and one they have made there.
    const folders = /^(GET|POST) \/api\/machines\/([a-z0-9][a-z0-9-]{0,30})\/folders$/.exec(route)
    if (folders) {
      const [, method, name] = folders as unknown as [string, string, string]
      if (method === 'GET') return void json(response, await machines.browse(name, url.searchParams.get('path') ?? undefined))
      const { within, name: named } = body()
      if (typeof within !== 'string' || typeof named !== 'string') throw new Refusal(400, 'A folder is made in a folder, by a name')
      return void json(response, await machines.browse(name, await machines.make(name, within, named)))
    }
    // What the person settles of a device of theirs, the look at it by an agent when they ask for one, and whether the device answers now.
    const written = /^(PUT|POST) \/api\/machines\/([a-z0-9][a-z0-9-]{0,30})\/(settings|check|test)$/.exec(route)
    if (written) {
      const [, method, name, what] = written as unknown as [string, string, string, string]
      if (method === 'PUT' && what === 'settings') {
        const { folder, folders: listed, requirements } = body()
        const row = (one: unknown): one is { path: string; note: string; write: boolean } => !!one && typeof one === 'object'
          && typeof (one as { path?: unknown }).path === 'string' && typeof (one as { note?: unknown }).note === 'string' && typeof (one as { write?: unknown }).write === 'boolean'
        if ((folder !== undefined && typeof folder !== 'string') || (requirements !== undefined && typeof requirements !== 'string')
          || (listed !== undefined && (!Array.isArray(listed) || !listed.every(row)))) throw new Refusal(400, 'A device is settled with a folder, folders and requirements')
        await cell.settle(name, { ...(folder === undefined ? {} : { folder }), ...(listed === undefined ? {} : { folders: listed as { path: string; note: string; write: boolean }[] }),
          ...(requirements === undefined ? {} : { requirements }) })
      } else if (method === 'POST' && what === 'check') cell.checks.start(name)
      else if (method === 'POST' && what === 'test') {
        // Why the device did not answer is for the person to read.
        const info = await machines.test(name).catch((error: unknown) => { throw error instanceof Refused ? error : new Refusal(502, error instanceof Error ? error.message : String(error)) })
        return void json(response, { info })
      } else throw new Refusal(404, 'Not found')
      return void json(response, all())
    }
    // The person's devices: one is added by its name, becomes a machine once its program is installed there, and is removed with its key.
    // Adding one, and what binds a machine to it, are for the person who showed lately that it is them.
    if (route === 'POST /api/devices') {
      needConfirm(signIn)
      const { name } = body()
      machines.addDevice(typeof name === 'string' ? name.trim() : '')
      return void json(response, { devices: devices() })
    }
    const device = /^(POST|DELETE) \/api\/devices\/([a-z0-9][a-z0-9-]{0,30})(\/offer)?$/.exec(route)
    if (device) {
      const [, method, name, offer] = device as unknown as [string, string, string, string | undefined]
      // Where a machine takes what makes it the device: the address carries the code that binds it, is made for this asking, and is kept nowhere.
      if (method === 'POST' && offer) {
        needConfirm(signIn)
        return void json(response, { install: machines.offer(name) })
      }
      if (method !== 'DELETE' || offer || !machines.devices().some((other) => other.name === name)) throw new Refusal(404, '没有这台设备')
      await cell.removeMachine(name)
      return void json(response, { devices: devices() })
    }
    throw new Refusal(404, 'Not found')
  }

  /**
   * A file a ticket's worker made, asked for by the path the worker gave it: it is where the ticket works. Or, with
   * `project`, one of that project: where its `member` works, or in its folder on the cloud's machine. An image is shown in place.
   */
  async function made(cell: Cell, response: ServerResponse, url: URL): Promise<void> {
    const need = (name: string): string => {
      const value = url.searchParams.get(name)
      if (!value) throw new Refusal(400, `The request names no ${name}`)
      return value
    }
    // What is asked of a machine ends when the page goes away: a download nobody reads.
    const gone = new AbortController()
    response.on('close', () => gone.abort())
    const context = withAbortSignal(gone.signal, BACKGROUND_CONTEXT)
    // A file on its way keeps the tenant here, with its connection to the machine.
    const release = cell.hold()
    try {
      const project = url.searchParams.get('project')
      const place = project ? cell.projects.get(project) && (await cell.projects.team(project)).where(url.searchParams.get('member') || LEAD) : cell.tenant.store.tickets.get(need('ticket'))?.execution
      if (!place) throw new Refusal(404, 'Not found')
      const file = await cell.files.made(place, need('path'), context)
      const image = imageType(file.name)
      try {
        response.writeHead(200, { 'content-type': image || 'application/octet-stream', 'content-length': file.size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
          'content-disposition': `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(file.name)}` })
        for (let offset = 0; offset < file.size;) {
          const bytes = await file.read(offset, file.size - offset)
          // A file that got shorter meanwhile, or a machine that stopped answering, ends the download broken, not short.
          if (!bytes.length) throw new Error('The file ended before its size')
          offset += bytes.length
          if (!response.write(bytes)) await once(response, 'drain', { signal: gone.signal })
        }
        response.end()
      } catch {
        response.destroy()
      } finally {
        await file.close().catch(() => {})
      }
    } catch (error) {
      if (error instanceof Refusal || error instanceof Refused) throw error
      if (error instanceof NoFile) throw new Refusal(error.status, error.message)
      // Why the machine did not answer, as when it is off, is for the person to read.
      throw new Refusal(502, error instanceof Error ? error.message : String(error))
    } finally {
      release()
    }
  }

  /** A file of the page. The browser asks again each time and is sent it only when it changed; text is sent compressed to a browser that takes it so. */
  async function page(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    const name = normalize(path)
    if (singlePerson && (name === '/sign-in' || name === '/sign-in.html')) {
      return void response.writeHead(302, { location: '/' }).end()
    }
    // Protect the file itself as well as its short URL, including on case-insensitive filesystems.
    const admin = name === '/admin' || name === '/admin/' || name.toLowerCase() === '/admin.html'
    const immutable = !admin && (name.startsWith('/vendor/') || /\.(?:png|woff2|ico)$/i.test(name))
    response.setHeader('cache-control', admin ? 'private, no-store' : immutable ? 'public, max-age=86400' : 'no-cache')
    if (admin) {
      const person = singlePerson ?? signIns.authenticate(request.headers)?.person
      if (person && !person.admin) return void response.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }).end('只有平台管理员可以访问后台')
      if (!person?.complete) return void response.writeHead(302, { location: '/sign-in' }).end()
    }
    const file = join(options.web, admin ? '/admin.html' : name === '/' ? '/index.html' : name === '/sign-in' ? '/sign-in.html' : name), type = TYPES[extname(file)]
    if (!file.startsWith(join(options.web, sep)) || !type) return void response.writeHead(404).end('Not found')
    // An editor can replace a file at any moment. Read the metadata and bytes from the same open file.
    const handle = await open(file, 'r')
    try {
      const info = await handle.stat()
      if (!info.isFile()) return void response.writeHead(404).end('Not found')
      const changed = info.mtime.toUTCString(), etag = `W/"${info.ino}-${info.size}-${info.mtimeMs}"`
      const match = request.headers['if-none-match']
      const headers = { 'last-modified': changed, etag, vary: 'accept-encoding' }
      if (match ? match === etag || match === '*' : request.headers['if-modified-since'] === changed) return void response.writeHead(304, headers).end()
      const packed = !/^image\/p|^font/.test(type) && /\bgzip\b/.test(String(request.headers['accept-encoding']))
      response.writeHead(200, { ...headers, 'content-type': type, ...(packed ? { 'content-encoding': 'gzip' } : {}) })
      if (packed) await pipeline(handle.createReadStream(), createGzip(), response)
      else await pipeline(handle.createReadStream(), response)
    } finally {
      await handle.close()
    }
  }

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    // What a machine takes to become a device, which it asks for without a sign-in: the code in the path is what lets it.
    if (url.pathname.startsWith(`${INSTALL_PATH}/`)) {
      const taken = request.method === 'GET' ? options.install?.(url.pathname) : undefined
      if (!taken) return void response.writeHead(404).end('Not found')
      return void response.writeHead(200, { 'content-type': taken.type, 'content-length': taken.bytes.length, 'cache-control': 'no-store',
        ...(taken.name ? { 'content-disposition': `attachment; filename="${taken.name}"` } : {}) }).end(taken.bytes)
    }
    if (!url.pathname.startsWith('/api/')) return void page(request, response, url.pathname).catch((error: NodeJS.ErrnoException) => {
      if (response.headersSent || response.destroyed) return response.destroy()
      if (['ENOENT', 'ENOTDIR', 'EACCES', 'EISDIR'].includes(error.code ?? '')) return response.writeHead(404).end('Not found')
      response.writeHead(500).end('Could not read page')
    })
    api(request, response, url).catch((error: unknown) => {
      if (response.headersSent) return void response.end()
      const status = error instanceof Refusal || error instanceof NoFile || error instanceof NoAccount ? error.status : error instanceof UserError || error instanceof Refused ? 409 : 500
      json(response, { error: error instanceof Error ? error.message : String(error), ...(error instanceof NoAccount ? error.more : {}) }, status)
    })
  })
  // The page's port is also where devices connect, as WebSockets; a connection that was upgraded is the taker's to end,
  // and the server is closed once it ended.
  server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!options.upgrade?.(request, socket, head)) socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  })
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(options.port ?? 0, options.host ?? '0.0.0.0', resolve))
  return {
    port: (server.address() as AddressInfo).port,
    close: () => new Promise((resolve) => {
      for (const stream of streams.keys()) stream.end()
      server.close(() => resolve())
      server.closeAllConnections()
    }),
  }
}
