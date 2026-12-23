/** The pod's process: it serves the tenants it runs to their people, and runs their agents' loops. */
import { hostname } from 'node:os'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { Accounts } from './accounts/accounts.ts'
import { gateway, logged } from './accounts/sms.ts'
import { Pod } from './cell/pod.ts'
import { Fleet } from './devices/fleet.ts'
import { PEER_PATH } from './devices/hub.ts'
import { serveApp } from './http.ts'
import { llm, minded } from './llm.ts'
import { loadAssets } from './memory/assets.ts'
import { toolbox } from './tools/index.ts'

const env = (name: string, fallback?: string): string => {
  const value = process.env[name] ?? fallback
  if (value === undefined) throw new Error(`${name} is not set`)
  return value
}
const list = (name: string) => (process.env[name] ?? '').split(',').map((item) => item.trim()).filter(Boolean)
const report = (error: unknown) => {
  const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : ''
  console.error(new Date().toISOString(), error instanceof Error ? `${error.message}${cause}` : error)
}

// The models are called from this process: which one thinks where is in the LLM_ variables (see `llm`). DEEPSEEK_API_KEY
// is also for DeepSeek's search, fetch and OCR, which workers and their subagents have as tools when it is set.
const { models, minds } = llm(process.env)
const key = process.env.DEEPSEEK_API_KEY

// The service's own machine for people's work: CLOUD_HOST is `host:port` of the execution pods' sshd, CLOUD_KEY the file
// with the service's private key for them, CLOUD_HOST_KEY their public host key. Without them, work goes to people's devices only.
const [cloudHost, cloudPort] = (process.env.CLOUD_HOST ?? '').split(':')
const cloud = cloudHost ? { host: cloudHost, port: Number(cloudPort ?? 22), user: env('CLOUD_USER', 'user'), key: env('CLOUD_KEY'), hostKey: env('CLOUD_HOST_KEY').trim(),
  folder: env('CLOUD_FOLDER', '/home/user/workspace'), ...(process.env.CLOUD_NOTE?.trim() ? { note: process.env.CLOUD_NOTE.trim() } : {}) } : undefined

// Kubernetes discovers numbered replicas on the shared volume. Other deployments may supply a static PEERS list.
const host = process.env.HOST?.trim() || undefined
const port = Number(env('PORT', '8080')), address = env('PEER_URL', `http://{pod}:${port}`)
const name = env('POD_NAME', hostname()), root = env('DATA_DIR', '/var/lib/superpi')
// People's devices connect to the service on the page's port, as WebSockets: DEVICE_URL is that from where the devices
// are, `wss://` through whatever terminates HTTPS; at the same address, as a page, a machine takes what makes it a
// device. Without it, work goes to the service's own machine only.
const fleet = process.env.DEVICE_URL ? new Fleet({ root, pod: name, url: env('DEVICE_URL'), report,
  peer: (other) => {
    const url = new URL(PEER_PATH, other === name ? `http://127.0.0.1:${port}` : address.replace('{pod}', other))
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    return url.href
  },
  programs: env('DEVICE_PROGRAMS', fileURLToPath(new URL('../device/bin', import.meta.url))) }) : undefined
// DAILY_USD is what one person's use of the models may cost in a day (of UTC), in dollars: one who spent it starts no
// new work that day. Without it nobody is limited.
const budget = process.env.DAILY_USD ? Number(process.env.DAILY_USD) : undefined
if (budget !== undefined && !(budget > 0)) throw new Error('DAILY_USD is a number of dollars above 0')
// Optional Playwright MCP browser bridge (runs on the cloud node via SSH when CLOUD_HOST is set, or locally via stdio).
const browserDir = (process.env.BROWSER_DIR ?? process.env.PI_ENV_BROWSER_DIR ?? '').trim()
const tools = await toolbox({
  ...(key ? { key } : {}),
  ...(browserDir ? { browser: { profileDir: browserDir, dataDir: root, ...(cloud ? { cloud } : {}) } } : {}),
})
// SKILLS_DIR=none or off disables built-in skill loading completely.
const rawSkills = process.env.SKILLS_DIR
const skills = rawSkills === undefined ? fileURLToPath(new URL('../skills', import.meta.url))
  : /^(none|off|false|0)?$/i.test(rawSkills.trim()) ? undefined : rawSkills.trim()
const pod = new Pod({ name, root, models, minds, report, peers: list('PEERS'),
  ...(process.env.PEER_PREFIX ? { peerPrefix: process.env.PEER_PREFIX } : {}),
  ...(cloud ? { cloud } : {}),
  ...(fleet ? { fleet } : {}),
  routerDirect: process.env.SUPERPI_ROUTER_DIRECT === '1',
  localRecall: process.env.SUPERPI_LOCAL_RECALL === '1',
  assets: loadAssets(process.env),
  toolbox: tools,
  ...(skills ? { skills } : {}),
  ...(process.env.CAPACITY ? { capacity: Number(process.env.CAPACITY) } : {}),
  ...(process.env.WORKERS ? { workers: Number(process.env.WORKERS) } : {}),
  ...(process.env.SUBAGENTS ? { subagents: Number(process.env.SUBAGENTS) } : {}),
  ...(budget ? { budget } : {}),
  ...(process.env.HIBERNATE_MS ? { hibernate: Number(process.env.HIBERNATE_MS) } : {}) })
// Single-user mode disables phone registration & login screens and binds directly to one local owner tenant UUID.
const singleUser = process.env.SINGLE_USER === '1'
  ? { id: env('OWNER_TENANT_ID', '00000000-0000-4000-8000-000000000001'), name: env('OWNER_NAME', '主人') }
  : undefined
// The people and their sign-ins: one file the pods share, beside the leases. ADMIN_PHONES are the phone numbers of the
// administrators. People sign in with a code sent to their phone through the gateway at SMS_URL, which SMS_SECRET lets
// this service use, SMS_DAILY times a day at most; without a gateway the codes go to this pod's log, for development.
// PROXIED says that requests come through a proxy that tells where each came from.
const accounts = Accounts.open(join(root, 'accounts.sqlite'), { admins: list('ADMIN_PHONES') })
if (!singleUser && !process.env.SMS_URL) console.warn('SMS_URL is not set: codes are written to this log, and reach nobody')
const app = await serveApp(pod, { web: fileURLToPath(new URL('../web', import.meta.url)), accounts, port,
  ...(host ? { host } : {}),
  ...(singleUser ? { singleUser } : {}),
  sms: process.env.SMS_URL ? gateway(env('SMS_URL'), env('SMS_SECRET'), report) : logged(),
  ...(process.env.SMS_DAILY ? { daily: Number(process.env.SMS_DAILY) } : {}), proxied: process.env.PROXIED === '1',
  peer: (name) => address.replace('{pod}', name), ...(fleet ? { upgrade: fleet.hub.upgrade.bind(fleet.hub), install: fleet.taken.bind(fleet) } : {}) })
console.log(`super-pi listens on ${host ?? '0.0.0.0'}:${app.port}${singleUser ? ' (single-user)' : ''}; ${minded(minds)}`)

// Dedicated in-cluster port. No tenant identifiers or management endpoints on either listener.
const metrics = process.env.METRICS_PORT ? createServer((request, response) => {
  if (request.url !== '/metrics') return void response.writeHead(404).end()
  response.setHeader('Content-Type', 'text/plain; version=0.0.4')
  response.end(`superpi_active_tenants ${pod.tenants}\n`)
}).listen(Number(process.env.METRICS_PORT)) : undefined

let stopping = false
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.on(signal, () => {
    if (stopping) return
    stopping = true
    // Every tenant is closed and given up, so that it goes on elsewhere from what is stored. The server stops taking
    // connections at once, and is closed once the devices' connections, which it counts too, were ended.
    void (async () => {
      const closed = app.close()
      metrics?.close()
      await pod.close(Number(process.env.DRAIN_MS ?? 0))
      await tools.close?.()
      fleet?.close()
      await closed
      accounts.close()
    })().catch(report).finally(() => process.exit(0))
  })
}
