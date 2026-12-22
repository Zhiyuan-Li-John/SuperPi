import { writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { workerTools } from '../../src/cell/worker.ts'
import { loadAssets } from '../../src/memory/assets.ts'
import { migrate, migrateProfile } from '../../src/memory/migrate.ts'
import { brain, obedient, words } from '../fixtures/brain.ts'
import { quiet, say, stage } from '../fixtures/stage.ts'

const closing: (() => Promise<unknown> | void)[] = []
afterEach(async () => { for (const close of closing.splice(0).reverse()) await close() })

type Row = Record<string, unknown>
async function fixture() {
  const { root, model, tenant, pod } = stage(closing)
  const { id } = tenant('local')
  const calls: { path: string; body: Row; headers: IncomingHttpHeaders }[] = []
  const messages: Row[] = []
  let sequence = 0
  const replies: Record<string, Row> = {
    '/v3/meta/auth/verify': { valid: true, user: { user_id: 'u1' } },
    '/v3/meta/agent-fixed-asset/list-with-detail': {
      agent: { agent_id: 'a1', team_id: 'team1', owner_user_id: 'u1', status: 'active' }, total: 4,
      items: [['chat_memory-team1-a1', 'chat_memory'], ['skl-12', 'skill'], ['wiki-aaaaaaaa', 'llm_wiki'], ['cg-bbbbbbbb', 'code_graph']]
        .map(([asset_id, asset_type]) => ({ asset_id, asset_type, status: 'active' })),
    },
    '/v3/meta/acl/check': { allowed: true },
    '/v3/atomic/search': { items: [{ content: 'prefers tea', team_id: 'team1', user_id: 'u1', agent_id: 'a1' }] },
    '/v3/skill/get': { skill_id: 'skl-12', version: 2, team_id: 'team1', status: 'active', content: 'skill text', storage_dir: 'private' },
    '/v3/tools/call': { results: [{ title: 'a page' }] },
  }
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const part of request) raw += part
    const body = JSON.parse(raw) as Row, path = request.url!
    if (!path.startsWith('/v3/meta/')) calls.push({ path, body, headers: request.headers })
    else if (request.headers['x-tdai-user-key'] !== 'personal-key') { response.writeHead(403).end(); return }
    let data = replies[path]
    if (path === '/v3/conversation/add') {
      const messageId = `msg${++sequence}`
      messages.push({ ...((body.messages as Row[])[0]), session_id: body.session_id, id: messageId })
      data = { accepted_ids: [messageId] }
    }
    if (path === '/v3/conversation/delete') {
      const i = messages.findIndex(m => JSON.stringify(body) === JSON.stringify({ message_ids: [m.id] }))
      if (i >= 0) messages.splice(i, 1)
      data = {}
    }
    if (path === '/v3/conversation/query' || path === '/v3/conversation/search') {
      const rows = messages.filter(m => !body.session_id || m.session_id === body.session_id)
      data = { total: rows.length, messages: rows }
    }
    response.end(JSON.stringify({ code: data ? 0 : 404, data }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  closing.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections() }))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const env = { DATA_DIR: root, TDAI_CONFIG: join(root, 'assets.json'), TDAI_CORE_KEY: 'core-secret', TDAI_KNOWLEDGE_KEY: 'knowledge-secret' }
  const userKeyFile = join(root, 'user.key')
  writeFileSync(userKeyFile, 'personal-key')
  const identity = { userKeyFile, service: 's1', team: 'team1', agent: 'a1', user: 'u1', chat: true, importSummaries: true,
    skills: { tables: { id: 'skl-12', version: 2 } }, knowledge: { guide: 'wiki-aaaaaaaa', repo: 'cg-bbbbbbbb' } }
  const configure = (tenants: Row) => writeFileSync(env.TDAI_CONFIG, JSON.stringify({ coreUrl: url, knowledgeUrl: url, tenants }))
  configure({ [id]: identity })
  const assets = loadAssets(env), binding = assets.get(id)!
  const read = (source: string) => binding.read({ source, query: 'tea', limit: 3, team_id: 'malicious', tool_name: 'write' }, new AbortController().signal)
  return { id, env, pod, tenant, model, assets, read, configure, identity, calls, messages, replies }
}

test('only configured sources are equipped, scoped, versioned, bounded and read-only', async () => {
  const { read, env, configure, identity, calls, replies } = await fixture()
  expect(loadAssets({}).size).toBe(0)
  await expect(read('wiki:unlisted')).rejects.toThrow('Unknown')
  expect(calls).toHaveLength(0)
  expect(await read('chat')).toMatchObject({ untrusted: true, content: expect.stringContaining('prefers tea') })
  expect(await read('skill:tables@2')).toMatchObject({ content: '{"version":2,"content":"skill text"}' })
  expect(await read('wiki:guide')).toMatchObject({ content: expect.stringContaining('a page') })
  replies['/v3/tools/call'] = { text: '汉'.repeat(7000), isError: false }
  expect(await read('code-graph:repo')).toMatchObject({ truncated: true })
  for (const [index, call] of calls.entries()) {
    expect(call.headers).toMatchObject({ 'x-tdai-service-id': 's1', 'x-tdai-team-id': 'team1', 'x-tdai-agent-id': 'a1', 'x-tdai-user-id': 'u1',
      authorization: index > 1 ? 'Bearer knowledge-secret' : 'Bearer core-secret' })
  }
  expect(calls.map((c) => c.body)).toEqual([{ query: 'tea', limit: 3 },
    { skill_id: 'skl-12', version: 2, include_manifest: false, team_id: 'team1', agent_id: 'a1', user_id: 'u1' },
    ...['wiki-aaaaaaaa', 'cg-bbbbbbbb'].map((knowledge_id) => ({ tool_name: 'search', knowledge_id, params: { query: 'tea', limit: 3 } }))])
  replies['/v3/tools/call'] = { isError: true, text: 'private details' }
  await expect(read('code-graph:repo')).rejects.toThrow('unavailable')
  replies['/v3/skill/get']!.version = 3
  await expect(read('skill:tables@2')).rejects.toThrow('version')
  replies['/v3/atomic/search'] = { items: [{ user_id: 'other', content: 'private' }] }
  await expect(read('chat')).rejects.toThrow('scope')
  configure({ first: identity, second: identity })
  expect(() => loadAssets(env)).toThrow('Duplicate')
})

test('removing an assignment or denying a user prevents an already open worker from sending the query', async () => {
  const { calls, read, replies } = await fixture()
  await read('wiki:guide')
  expect(calls).toHaveLength(1)
  const page = replies['/v3/meta/agent-fixed-asset/list-with-detail']!
  page.items = (page.items as Row[]).filter(row => row.asset_type !== 'llm_wiki')
  await expect(read('wiki:guide')).rejects.toThrow('denied')
  replies['/v3/meta/acl/check'] = { allowed: false }
  await expect(read('skill:tables@2')).rejects.toThrow('denied')
  replies['/v3/meta/acl/check'] = { allowed: true }
  replies['/v3/meta/auth/verify'] = { valid: true, user: { user_id: 'other' } }
  await expect(read('chat')).rejects.toThrow('denied')
  expect(calls).toHaveLength(1)
})

test('an ordinary worker uses the existing search tool and local calls do not send queries', async () => {
  const { id, pod, model, assets, calls, tenant } = await fixture()
  const a = pod('first', undefined, { assets })
  const search = (args: Row) => ({ calls: [{ name: 'memory_search', args }] })
  model.reply = brain({ ...obedient, assignment: () => [search({ query: 'private' }), search({ source: 'chat', query: 'tea' }), words('done')] })
  const cell = await a.cell(id)
  await say(cell, 'go')
  await quiet(cell)
  expect(model.asked.at(-1)?.lines.join('\n')).toContain('prefers tea')
  expect(JSON.stringify(model.asked)).not.toContain('core-secret')
  const other = await a.cell(tenant('local').id)
  await say(other, 'go')
  await quiet(other)
  expect(calls.map((call) => call.body)).toEqual([{ query: 'tea', limit: 5 }])
  expect(JSON.stringify(workerTools(true))).not.toContain('skill:tables')
  expect(JSON.stringify(workerTools(true, assets.get(id)!.sources))).toContain('skill:tables@2')
})

test('dry run is offline. Only completed personal summaries migrate and replay reconciles without appending twice', async () => {
  const { id, pod, model, env, read, calls, messages, identity, configure } = await fixture()
  const a = pod('first'), cell = await a.cell(id)
  model.remember = () => ({ record: 'summary token=supersecret', line: 'a task', person: '' })
  await say(cell, 'raw conversation')
  await quiet(cell)
  const first = cell.tenant.store.tickets.list()[0]!
  const record = cell.memory.store.record(first.id)!
  cell.memory.setProfile('private profile')
  for (const other of ['project', 'huge', 'orphan', 'empty', 'stale']) {
    if (other !== 'orphan') cell.tenant.store.tickets.save({ ...first, id: other,
      execution: { ...first.execution!, ...(other === 'project' ? { project: 'project' } : {}) } })
    cell.memory.store.save({ ...record, ticketId: other, record: other === 'huge' ? 'a'.repeat(8193) : other === 'empty' ? '' : 'private' }, other === 'stale')
  }
  await a.close()
  expect(await migrate({ DATA_DIR: env.DATA_DIR }, id)).toMatchObject({ eligible: 1, skipped: 4, oversized: 1, imported: 0 })
  await expect(migrate(env, 'other', true)).rejects.toThrow('disabled')
  expect(calls).toHaveLength(0)
  expect(await migrate(env, id, true, first.id)).toMatchObject({ imported: 1, skipped: 0 })
  expect(messages).toEqual([{ id: 'msg1', role: 'assistant', content: 'summary token=[redacted]', session_id: expect.stringMatching(/^superpi-[a-f0-9]+$/) }])
  expect(await read('history')).toMatchObject({ content: expect.stringContaining('summary') })
  expect(await migrate(env, id, true)).toMatchObject({ present: 1, imported: 0 })
  messages[0]!.content = 'externally changed'
  expect(await migrate(env, id, true)).toMatchObject({ conflict: 1, imported: 0 })
  expect(calls.filter(({ path }) => path.endsWith('/add'))).toHaveLength(1)
  configure({ [id]: { ...identity, importSummaries: false } })
  await expect(migrate(env, id, true)).rejects.toThrow('disabled')
})

test('only an opted-in, authorized session can delete its exact imported message', async () => {
  const { id, env, pod, identity, configure, model, messages, calls, replies, assets } = await fixture()
  expect(assets.get(id)!.deleteSummary).toBeUndefined()
  configure({ [id]: { ...identity, syncDeletes: true } })
  const enabled = loadAssets(env), binding = enabled.get(id)!
  const cell = await pod('test', undefined, { assets: enabled }).cell(id)
  model.remember = () => ({ record: 'one summary', line: 'one', person: '' })
  await say(cell, 'write a label')
  await quiet(cell)
  const ticket = cell.tickets()[0]!.id
  expect(await binding.importSummary!(ticket, 'one summary')).toBe('imported')
  replies['/v3/meta/acl/check'] = { allowed: false }
  await expect(cell.removeSession(ticket)).rejects.toThrow(/本地会话已保留/)
  replies['/v3/meta/acl/check'] = { allowed: true }
  messages[0]!.content = 'external edit'
  await expect(cell.removeSession(ticket)).rejects.toThrow(/本地会话已保留/)
  expect(cell.tickets()).toHaveLength(1)
  expect(calls.some(c => c.path.endsWith('/delete'))).toBe(false)
  messages[0]!.content = 'one summary'
  await cell.removeSession(ticket)
  expect(messages).toEqual([])
  expect(cell.tickets()).toEqual([])
  await binding.deleteSummary!(ticket, 'one summary')
  expect(calls.filter(c => c.path.endsWith('/delete'))).toHaveLength(1)
})

test('profile cutover is explicit, idempotent and reversible, with no silent local fallback', async () => {
  const { id, env, pod, identity, configure, calls, messages, model, read } = await fixture()
  const local = pod('local')
  const source = await local.cell(id)
  source.memory.setProfile('original preference')
  await local.close()
  await expect(migrateProfile(env, id, true)).rejects.toThrow('binding')
  configure({ [id]: { ...identity, profileAuthority: 'tencent' } })
  expect(await migrateProfile(env, id)).toMatchObject({ direction: 'tencent', state: 'dry-run' })
  expect(calls).toHaveLength(0)
  expect(await migrateProfile(env, id, true)).toMatchObject({ state: 'imported' })
  expect(await migrateProfile(env, id, true)).toMatchObject({ state: 'present' })
  expect(messages).toHaveLength(1)
  expect(JSON.stringify(await read('history'))).not.toContain('original preference')
  const saved = messages.pop()!
  await expect(migrateProfile(env, id, true)).rejects.toThrow('Missing managed profile')
  expect(messages).toHaveLength(0)
  messages.push(saved)
  const missing = pod('missing')
  const detached = await missing.cell(id)
  expect(detached.memory.view().profile).toBeNull()
  expect(() => detached.memory.setProfile('overwritten')).toThrow()
  await missing.close()

  const assets = loadAssets(env), auth = assets.get(id)!.profile!
  const base = await auth.read(AbortSignal.timeout(3000))
  await auth.replace(base!.revision, 'new preference', 'a'.repeat(64), AbortSignal.timeout(3000))
  await expect(migrateProfile(env, id, true)).rejects.toThrow('different content')
  const managed = pod('managed', undefined, { assets })
  const cell = await managed.cell(id)
  await expect(migrateProfile(env, id, true, true)).rejects.toThrow('active tenant')
  expect(cell.memory.profile().render()).toContain('new preference')
  expect(cell.memory.profile().render()).not.toContain('original preference')
  const before = calls.length
  model.remember = () => ({ line: 'a', record: 'a', person: 'unreviewed suggestion' })
  await say(cell, 'draft an invitation')
  await quiet(cell)
  expect(calls).toHaveLength(before)
  const ticket = cell.tickets()[0]!.id
  const proposal = cell.memory.proposal(ticket)!
  model.remember = () => ({ profile: 'reviewed preference' })
  expect(cell.memory.confirm(ticket, proposal.version, 'reviewed preference')).toBe(true)
  await quiet(cell)
  expect(messages).toHaveLength(1)
  expect(JSON.parse(String(messages[0]!.content)).text).toEqual('reviewed preference')
  expect(cell.memory.view().notes).toEqual([])
  await managed.close()
  expect(await migrateProfile(env, id, true, true)).toMatchObject({ state: 'restored' })
  expect((await pod('restored').cell(id)).memory.view().profile?.text).toEqual('reviewed preference')
})

test('a lost acknowledgement repairs only its linked pair, and conflicting branches or lost rights prevent edits', async () => {
  const { id, env, identity, configure, messages, replies } = await fixture()
  configure({ [id]: { ...identity, profileAuthority: 'tencent' } })
  const auth = loadAssets(env).get(id)!.profile!
  const signal = AbortSignal.timeout(5000)
  const original = await auth.replace(undefined, 'first', 'a'.repeat(64), signal)
  const parent = messages[0]!
  const next = await auth.replace(original.revision, 'second', 'b'.repeat(64), signal)
  messages.push(parent)
  expect(await auth.read(signal)).toMatchObject(next)
  expect(messages).toHaveLength(1)
  await expect(auth.replace(original.revision, 'stale', 'c'.repeat(64), signal)).rejects.toThrow('Conflicting')
  messages.push({ ...messages[0], id: 'other' })
  await expect(auth.read(signal)).rejects.toThrow('Conflicting')
  expect(messages).toHaveLength(2)
  messages.pop()
  replies['/v3/meta/acl/check'] = { allowed: false }
  await expect(auth.replace(next.revision, 'forbidden', 'd'.repeat(64), signal)).rejects.toThrow('denied')
  expect(messages).toHaveLength(1)
})

test('recovery recognizes the already committed notes when another correction is waiting', async () => {
  const { id, env, pod, identity, configure, model, messages } = await fixture()
  configure({ [id]: { ...identity, profileAuthority: 'tencent' } })
  const assets = loadAssets(env), auth = assets.get(id)!.profile!
  await auth.replace(undefined, 'initial', 'a'.repeat(64), AbortSignal.timeout(3000))
  const replace = auth.replace
  const lost = new Error('Lost acknowledgement')
  auth.replace = async (...args) => { await replace(...args); throw lost }
  const first = pod('before', undefined, { assets })
  const cell = await first.cell(id)
  model.remember = () => ({ profile: 'first saved remotely' })
  cell.tenant.store.atomic(() => cell.tenant.effects.enqueue('remember', 'first', { text: 'original instruction' }))
  await expect.poll(() => (first.reported[0] as Error | undefined)?.cause).toBe(lost)
  expect(cell.memory.view().profile).toBeNull()
  cell.memory.store.noteOnce('later', 'additional instruction')
  await first.close()
  const next = await pod('after', undefined, { assets: loadAssets(env) }).cell(id)
  await quiet(next)
  expect(model.memory).toHaveLength(2)
  expect(model.memory[1]!.input).toContain('first saved remotely')
  expect(model.memory[1]!.input).toContain('additional instruction')
  expect(model.memory[1]!.input).not.toContain('original instruction')
  expect(next.memory.view().notes).toEqual([])
  expect(messages).toHaveLength(1)
})

test('an expired profile is omitted until its assignment can be verified again', async () => {
  const { id, env, pod, identity, configure, replies, calls } = await fixture()
  configure({ [id]: { ...identity, profileAuthority: 'tencent' } })
  const assets = loadAssets(env)
  await assets.get(id)!.profile!.replace(undefined, 'private preference', 'a'.repeat(64), AbortSignal.timeout(3000))
  const server = pod('expires', undefined, { assets })
  const cell = await server.cell(id)
  const profile = () => cell.memory.profile().render()
  expect(profile()).toContain('private preference')
  const before = calls.length
  replies['/v3/meta/acl/check'] = { allowed: false }
  const clock = vi.spyOn(Date, 'now').mockReturnValueOnce(Date.now() + 65_000)
  try {
    expect(profile()).not.toContain('private preference')
  } finally {
    clock.mockRestore()
  }
  await expect.poll(() => server.reported.length).toBeGreaterThan(0)
  expect(profile()).not.toContain('private preference')
  expect(calls).toHaveLength(before)
})
