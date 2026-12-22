import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable'
import { type Connection, openProcess, RemoteExecutionEnv, sshConnection } from '@earendil-works/pi-env'
import { limitMcpContent, McpClient, PipeTransport, StdioTransport, type Tool as McpTool, toLlmContent } from '@earendil-works/pi-mcp'
import { obj, opt, str } from '@earendil-works/pi-schema'
import type { Cloud } from '../cell/machines.ts'

const IDLE_CLOSE_MS = 5 * 60_000

export type BrowserOptions = {
  /** Directory on the execution node where Playwright keeps its persistent browser profile. */
  profileDir: string
  /** Optional cloud SSH host where Playwright MCP runs; when omitted, runs locally via stdio. */
  cloud?: Cloud
  /** Local data directory for storing temporary known_hosts for the browser SSH connection. */
  dataDir?: string
}

/**
 * Playwright MCP bridge powered by `@earendil-works/pi-mcp@1.10.0`:
 * - When `cloud` is configured (e.g. GCP -> Mac mini over SSH): spawns `npx -y @playwright/mcp@latest`
 *   on the cloud execution node via `@earendil-works/pi-env` `openProcess()` and talks over `PipeTransport`.
 * - Otherwise: runs locally via `StdioTransport`.
 * - Connects lazily on first browser tool call and closes after 5 minutes idle to save RAM.
 */
export class PlaywrightMcpBridge {
  readonly #options: BrowserOptions
  #ssh: Connection | undefined
  #client: McpClient | undefined
  #connecting: Promise<McpClient> | undefined
  #toolsCache: McpTool[] | undefined
  #idleTimer: ReturnType<typeof setTimeout> | undefined

  constructor(options: BrowserOptions) {
    this.#options = options
  }

  #remoteConnection(cloud: Cloud): Connection {
    if (this.#ssh) return this.#ssh
    const dir = join(this.#options.dataDir ?? tmpdir(), 'browser-ssh')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const knownHosts = join(dir, 'known_hosts')
    writeFileSync(knownHosts, `super-pi-browser ${cloud.hostKey}\n`, { mode: 0o600 })
    this.#ssh = sshConnection({
      host: cloud.host,
      port: cloud.port,
      user: cloud.user,
      identityFile: cloud.key,
      knownHostsFile: knownHosts,
      hostKeyAlias: 'super-pi-browser',
    }).connection
    return this.#ssh
  }

  async #ensureClient(): Promise<McpClient> {
    this.#touchIdle()
    if (this.#client) return this.#client
    if (this.#connecting) return this.#connecting

    this.#connecting = (async () => {
      const { cloud, profileDir } = this.#options
      let resolvedProfile = profileDir
      let workDir = cloud?.folder ?? process.cwd()

      let transport: PipeTransport | StdioTransport
      if (cloud) {
        const conn = this.#remoteConnection(cloud)
        const info = await conn.info(AbortSignal.timeout(15_000))
        const home = info.home
        if (resolvedProfile.startsWith('~/')) resolvedProfile = `${home}/${resolvedProfile.slice(2)}`
        if (workDir.startsWith('~/')) workDir = `${home}/${workDir.slice(2)}`
        const env = new RemoteExecutionEnv({ connection: conn, id: 'browser-cloud', cwd: workDir })
        await env.createDir(workDir, { recursive: true }, BACKGROUND_CONTEXT)
        await env.createDir(resolvedProfile, { recursive: true }, BACKGROUND_CONTEXT)

        const args = ['-y', '@playwright/mcp@latest', '--headless', '--user-data-dir', resolvedProfile]
        transport = new PipeTransport({
          open: async (handlers) => openProcess(conn, {
            cwd: workDir,
            argv: ['npx', ...args],
            env: { PATH: '/opt/homebrew/opt/node/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' },
            onStdout: handlers.onStdout,
            onStderr: handlers.onStderr,
          }),
        })
      } else {
        if (resolvedProfile.startsWith('~/') && process.env.HOME) {
          resolvedProfile = join(process.env.HOME, resolvedProfile.slice(2))
        }
        mkdirSync(resolvedProfile, { recursive: true })
        const args = ['-y', '@playwright/mcp@latest', '--headless', '--user-data-dir', resolvedProfile]
        transport = new StdioTransport({
          command: 'npx',
          args,
          cwd: workDir,
          env: {
            ...process.env,
            PATH: `/opt/homebrew/opt/node/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`,
          },
        })
      }

      const client = new McpClient({
        name: 'superpi',
        version: '0.1.0',
        connectTimeoutMs: 60_000,
        requestTimeoutMs: 60_000,
      })

      client.onClose(() => {
        if (this.#client === client) {
          this.#client = undefined
          this.#toolsCache = undefined
        }
      })

      await client.connect(transport)
      this.#client = client
      this.#toolsCache = await client.listTools()
      this.#touchIdle()
      return client
    })().finally(() => {
      this.#connecting = undefined
    })

    return this.#connecting
  }

  #touchIdle(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer)
    this.#idleTimer = setTimeout(() => {
      void this.close()
    }, IDLE_CLOSE_MS)
    this.#idleTimer.unref()
  }

  async listTools(): Promise<McpTool[]> {
    await this.#ensureClient()
    return this.#toolsCache ?? []
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const client = await this.#ensureClient()
    this.#touchIdle()
    const result = await client.callTool(name, args, signal ? { signal } : undefined)
    const llmBlocks = toLlmContent(result)
    const limited = await limitMcpContent(llmBlocks)
    return {
      output: limited.content,
      isError: result.isError === true,
    }
  }

  async close(): Promise<void> {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = undefined
    }
    const client = this.#client
    this.#client = undefined
    this.#toolsCache = undefined
    if (client) await client.close().catch(() => {})
    const ssh = this.#ssh
    this.#ssh = undefined
    ssh?.close()
  }

  /**
   * Exposes two lightweight Pi Durable tools that lazily start Playwright MCP on the cloud execution node:
   * - `browser_list_tools`: discover exact Playwright MCP tool names & parameter schemas
   * - `browser_call`: invoke any Playwright MCP tool (browser_navigate, browser_snapshot, browser_click, etc.)
   */
  tools(): ToolRegistration[] {
    const listToolsTool = defineTool({
      name: 'browser_list_tools',
      description:
        'Connect to the Playwright MCP server running on the cloud execution node and return all available browser automation tools and their parameter schemas.',
      parameters: obj({}),
      replay: 'safe',
      execute: async () => {
        try {
          const tools = await this.listTools()
          const summary = tools.map((t) => ({
            name: t.name,
            description: t.description ?? '',
            inputSchema: t.inputSchema,
          }))
          return { output: [{ type: 'text', text: JSON.stringify(summary, null, 2).slice(0, 32_000) }] }
        } catch (err) {
          return {
            output: [{ type: 'text', text: `Failed to connect to Playwright MCP: ${err instanceof Error ? err.message : String(err)}` }],
            isError: true,
          }
        }
      },
    }) as ToolRegistration

    const callTool = defineTool({
      name: 'browser_call',
      description:
        'Execute a Playwright MCP browser tool on the cloud execution node (persistent login profile preserved). Common tools: browser_navigate({url}), browser_snapshot({}), browser_click({element, ref}), browser_type({element, ref, text}), browser_take_screenshot({}), browser_close({}). Call browser_list_tools first if unsure about exact parameters.',
      parameters: obj({
        tool: str({ minLength: 1, maxLength: 120, description: 'Exact Playwright MCP tool name, e.g. browser_navigate or browser_snapshot.' }),
        arguments_json: opt(str({ description: 'JSON object string of arguments for the Playwright MCP tool (default "{}").' })),
      }),
      execute: async ({ tool, arguments_json }, _api, context) => {
        let parsedArgs: Record<string, unknown> = {}
        if (arguments_json?.trim()) {
          try {
            const parsed = JSON.parse(arguments_json) as unknown
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              return { output: [{ type: 'text', text: 'arguments_json must be a JSON object.' }], isError: true }
            }
            parsedArgs = parsed as Record<string, unknown>
          } catch (err) {
            return { output: [{ type: 'text', text: `Invalid arguments_json: ${String(err)}` }], isError: true }
          }
        }
        try {
          const res = await this.callTool(tool.trim(), parsedArgs, context.abortSignal)
          return {
            output: res.output.length ? res.output : [{ type: 'text', text: '(no output)' }],
            ...(res.isError ? { isError: true } : {}),
          }
        } catch (err) {
          if (context.abortSignal?.aborted) throw err
          return {
            output: [{ type: 'text', text: `Playwright MCP call "${tool}" failed: ${err instanceof Error ? err.message : String(err)}` }],
            isError: true,
          }
        }
      },
    }) as ToolRegistration

    return [listToolsTool, callTool]
  }
}
