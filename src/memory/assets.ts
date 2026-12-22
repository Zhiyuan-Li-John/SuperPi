/** TencentDB-Agent-Memory v3. An ordinary worker can select a configured source, never a URL, credential, identity or tool. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { profileAuthority, type ProfileAuthority } from './profile.ts'
import { clip, redact } from './keeper.ts'

type Row = Record<string, unknown>
type Read = (query: string, limit: number, signal: AbortSignal) => Promise<unknown>
export type Assets = {
  /** Private to the host. No model can select a profile as a tool or write arbitrary versions. */
  profile?: ProfileAuthority
  /** Host-only, opt-in deletion of an imported L0 message when its personal ticket is removed. */
  deleteSummary?: (ticket: string, summary: string) => Promise<void>
  sources: string[]
  read: (args: Row, signal: AbortSignal) => Promise<object>
}
export type Equipped = Assets & {
  importSummary?: (ticket: string, summary: string) => Promise<'imported' | 'present' | 'conflict'>
}

function object(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected a memory object')
  return value as Row
}

function identifier(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.@-]{0,127}$/.test(value)) throw new Error('Invalid memory identifier')
  return value
}

/** Only the deployment supplies endpoints and keys. Disable redirects, bound response size and suppress upstream diagnostics. */
function service(address: unknown, key: string | undefined, identity: Record<string, string>) {
  if (typeof address !== 'string' || !key?.trim()) throw new Error('Missing TencentDB memory endpoint or key')
  const url = new URL(address)
  const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if ((!local && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash) throw new Error('Invalid memory endpoint')
  const headers = { ...identity, 'content-type': 'application/json', authorization: `Bearer ${key}` }
  return async (path: string, body: object, signal?: AbortSignal): Promise<Row> => {
    const timeout = AbortSignal.timeout(8000)
    try {
      const response = await fetch(`${url.href.replace(/\/$/, '')}/v3/${path}`, { headers, method: 'POST', redirect: 'error',
        body: JSON.stringify(body), signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
      if (!response.ok || !response.body) {
        await response.body?.cancel()
        throw new Error()
      }
      const bytes: Uint8Array[] = []
      let length = 0
      for await (const chunk of response.body) {
        length += chunk.byteLength
        if (length > 512 * 1024) throw new Error()
        bytes.push(chunk)
      }
      const result = object(JSON.parse(Buffer.concat(bytes).toString()))
      const data = object(result.data)
      if (result.code !== 0 || data.isError === true) throw new Error()
      return data
    } catch {
      signal?.throwIfAborted()
      throw new Error(`Memory service ${path} ${timeout.aborted ? 'timed out' : 'unavailable'}`)
    }
  }
}

/** Build a tenant's read-only catalog and, separately, an optional administrative importer. */
function equip(tenant: string, config: Row, binding: Row, env: NodeJS.ProcessEnv): Equipped {
  const team = identifier(binding.team), agent = identifier(binding.agent), user = identifier(binding.user)
  const headers = { 'x-tdai-service-id': identifier(binding.service), 'x-tdai-team-id': team, 'x-tdai-agent-id': agent, 'x-tdai-user-id': user }
  const readers = new Map<string, Read>()
  const core = service(config.coreUrl, env.TDAI_CORE_KEY, headers)
  if (typeof binding.userKeyFile !== 'string') throw new Error('Missing memory userKeyFile')
  const userKey = readFileSync(binding.userKeyFile, 'utf8').trim()
  if (!userKey) throw new Error('Empty memory user key')
  const meta = service(config.coreUrl, env.TDAI_CORE_KEY, { 'x-tdai-service-id': headers['x-tdai-service-id'], 'x-tdai-user-key': userKey })
  // The data endpoints accept a service credential. Enforce the user's identity, the agent's current
  // assignments and the resource permission separately, before transmitting the search terms.
  const authorize = async (signal: AbortSignal, resource?: { id: string; type: string }, action: 'read' | 'write' | 'delete' = 'read') => {
    const denied = new Error('Memory access denied')
    const auth = await meta('meta/auth/verify', { user_key: userKey }, signal)
    if (auth.valid !== true || object(auth.user).user_id !== user) throw denied
    let offset = 0
    for (;;) {
      const page = await meta('meta/agent-fixed-asset/list-with-detail',
        { agent_id: agent, apply_visibility_filter: true, touch_usage: false, limit: 100, offset }, signal)
      const owner = object(page.agent)
      if (owner.agent_id !== agent || owner.team_id !== team || owner.owner_user_id !== user || owner.status !== 'active') throw denied
      // Explicit offline imports may initialize the owner's first chat asset.
      if (!resource) return
      if (!Array.isArray(page.items) || !page.items.length) throw denied
      if (page.items.map(object).some((row) => row.asset_id === resource.id && row.asset_type === resource.type &&
        (row.status === 'active' || row.status === 'approved'))) break
      offset += page.items.length
      if (typeof page.total !== 'number' || offset >= page.total) throw denied
    }
    const permission = await meta('meta/acl/check', { asset_id: resource.id, user_id: user, agent_id: agent, action }, signal)
    if (permission.allowed !== true) throw denied
  }
  let profile: ProfileAuthority | undefined
  if (binding.profileAuthority !== undefined && (binding.profileAuthority !== 'tencent' || binding.chat !== true)) {
    throw new Error('profileAuthority requires tencent and a private chat binding')
  }
  let importSummary: Equipped['importSummary']
  let deleteSummary: Assets['deleteSummary']
  if (binding.syncDeletes === true && binding.chat !== true) throw new Error('Memory deletion requires chat')
  if (binding.chat === true) {
    const scoped = (items: unknown) => {
      if (!Array.isArray(items)) throw new Error('Invalid chat memory response')
      return items.map((item) => {
        const row = object(item)
        if ((row.team_id !== undefined && row.team_id !== team) || (row.agent_id !== undefined && row.agent_id !== agent)
          || (row.user_id !== undefined && row.user_id !== user) || typeof row.content !== 'string') throw new Error('Invalid chat memory scope')
        return { id: row.id, version: row.version, content: row.content, role: row.role, session_id: row.session_id }
      })
    }
    if (binding.profileAuthority === 'tencent') profile = profileAuthority(tenant, {
      call: core, scoped, authorize: (action, signal) => authorize(signal, { id: `chat_memory-${team}-${agent}`, type: 'chat_memory' }, action),
    })
    for (const [source, route, field] of [['chat', 'atomic', 'items'], ['history', 'conversation', 'messages']] as const) {
      readers.set(source, async (query, limit, signal) => {
        await authorize(signal, { id: `chat_memory-${team}-${agent}`, type: 'chat_memory' })
        return scoped((await core(`${route}/search`, { query, limit }, signal))[field])
          .filter(row => !String(row.session_id ?? '').startsWith('superpi-profile-')).slice(0, limit)
      })
    }
    // One deterministic migration session per tenant and ticket. Never remove a whole conversation.
    const snapshot = (ticket: string, summary: string) => {
      const content = redact(summary.trim())
      const session_id = 'superpi-' + createHash('sha256').update(JSON.stringify([tenant, ticket])).digest('hex')
      const check = async () => {
        const data = await core('conversation/query', { session_id, limit: 2, offset: 0 })
        const messages = scoped(data.messages), first = messages[0]
        if (data.total === 0 && !messages.length) return { state: 'empty' } as const
        return content && data.total === 1 && messages.length === 1 && first?.session_id === session_id &&
          first.role === 'assistant' && first.content === content ? { state: 'present', id: first.id } as const : { state: 'conflict' } as const
      }
      return { session_id, content, check }
    }
    if (binding.importSummaries === true) importSummary = async (ticket, summary) => {
      const { content, session_id, check } = snapshot(ticket, summary)
      if (!content || content.length > 8192) throw new Error('Invalid memory summary length')
      await authorize(AbortSignal.timeout(8000))
      const existing = await check()
      if (existing.state !== 'empty') return existing.state
      const added = await core('conversation/add', { session_id, messages: [{ role: 'assistant', content }] })
      if (!Array.isArray(added.accepted_ids) || added.accepted_ids.length !== 1 || (await check()).state !== 'present') throw new Error('Unverified memory write')
      return 'imported'
    }
    if (binding.syncDeletes === true) deleteSummary = async (ticket, summary) => {
      const { check } = snapshot(ticket, summary)
      await authorize(AbortSignal.timeout(8000), { id: `chat_memory-${team}-${agent}`, type: 'chat_memory' }, 'delete')
      const existing = await check()
      if (existing.state === 'empty') return
      if (existing.state !== 'present') throw new Error('Conflicting remote summary')
      await core('conversation/delete', { message_ids: [identifier(existing.id)] })
      if ((await check()).state !== 'empty') throw new Error('Unverified memory deletion')
    }
  }
  for (const [name, item] of Object.entries(object(binding.skills ?? {}))) {
    const skill = object(item), id = identifier(skill.id), version = skill.version
    if (!/^skl[-_]/.test(id) || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) throw new Error('Expected a pinned skill')
    readers.set(`skill:${identifier(name)}@${version}`, async (_, _limit, signal) => {
      await authorize(signal, { id, type: 'skill' })
      const result = await core('skill/get', { skill_id: id, version, team_id: team, agent_id: agent, user_id: user, include_manifest: false }, signal)
      if (result.skill_id !== id || result.version !== version || result.status !== 'active' || result.team_id !== team ||
        typeof result.content !== 'string') throw new Error('Skill unavailable at the configured version')
      return { version, content: result.content }
    })
  }
  for (const [name, value] of Object.entries(object(binding.knowledge ?? {}))) {
    const id = identifier(value), call = service(config.knowledgeUrl, env.TDAI_KNOWLEDGE_KEY, headers)
    if (!/^(wiki|cg)-[a-z0-9]{8}$/.test(id)) throw new Error('Invalid knowledge id')
    const wiki = id.startsWith('wiki-')
    readers.set(`${wiki ? 'wiki' : 'code-graph'}:${identifier(name)}`, async (query, limit, signal) => {
      await authorize(signal, { id, type: wiki ? 'llm_wiki' : 'code_graph' })
      const data = await call('tools/call', { knowledge_id: id, tool_name: 'search', params: { query, limit } }, signal)
      if (wiki && Array.isArray(data.results)) return data.results.slice(0, limit)
      if (!wiki && typeof data.text === 'string') return data.text
      throw new Error('Invalid knowledge response')
    })
  }
  if (!readers.size) throw new Error('No memory assets configured')
  return {
    ...(profile ? { profile } : {}), sources: [...readers.keys()], ...(importSummary ? { importSummary } : {}), ...(deleteSummary ? { deleteSummary } : {}),
    async read({ source, query, limit = 5 }, signal) {
      const read = typeof source === 'string' && readers.get(source)
      if (!read) throw new Error('Unknown memory source')
      if (typeof query !== 'string' || !query.trim() || query.length > 500 || typeof limit !== 'number' ||
        !Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('Invalid memory search')
      const result = await read(redact(query.trim()), limit, AbortSignal.any([signal, AbortSignal.timeout(8000)]))
      const text = redact(typeof result === 'string' ? result : JSON.stringify(result))
      const content = clip(text, 12_000)
      return { source, untrusted: true, content, truncated: content !== text }
    },
  }
}

export function loadAssets(env: NodeJS.ProcessEnv): ReadonlyMap<string, Equipped> {
  const bindings = new Map<string, Equipped>()
  if (!env.TDAI_CONFIG) return bindings
  const config = object(JSON.parse(readFileSync(env.TDAI_CONFIG, 'utf8')))
  const identities = new Set<string>()
  for (const [tenant, item] of Object.entries(object(config.tenants))) {
    const binding = object(item)
    const scope = JSON.stringify([binding.service, binding.team, binding.agent, binding.user])
    if (identities.has(scope)) throw new Error('Duplicate memory identity across tenants')
    identities.add(scope)
    bindings.set(identifier(tenant), equip(tenant, config, binding, env))
  }
  return bindings
}
