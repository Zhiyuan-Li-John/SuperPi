import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { openProcess } from '@earendil-works/pi-env';
import {
  limitMcpContent,
  McpClient,
  PipeTransport,
  StdioTransport,
  type Tool as McpTool,
  toLlmContent,
} from '@earendil-works/pi-mcp';
import { obj, opt, str } from '@earendil-works/pi-schema';
import type { ExecutionHost } from '../../env/protocol.ts';

const IDLE_CLOSE_MS = 5 * 60_000;

/**
 * Official Playwright MCP bridge powered by `@earendil-works/pi-mcp@1.8.0`:
 * - On GCP -> Mac mini (`ssh` mode): starts `npx -y @playwright/mcp@latest` on Mac mini via
 *   `@earendil-works/pi-env` `openProcess()` and talks over `PipeTransport` (zero open ports,
 *   automatic process-group cleanup on close/disconnect).
 * - On Dev Mac (`local` mode): runs locally via `StdioTransport`.
 * - Lazily connects on first browser tool call and closes after 5 minutes idle to save RAM.
 */
export class PlaywrightMcpBridge {
  readonly #host: ExecutionHost;
  #client: McpClient | undefined;
  #connecting: Promise<McpClient> | undefined;
  #toolsCache: McpTool[] | undefined;
  #idleTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(host: ExecutionHost) {
    this.#host = host;
  }

  async #ensureClient(): Promise<McpClient> {
    this.#touchIdle();
    if (this.#client) return this.#client;
    if (this.#connecting) return this.#connecting;

    this.#connecting = (async () => {
      const status = await this.#host.probe();
      if (!status.online) {
        throw new Error(`Execution node "${this.#host.machineName}" is offline: ${status.lastError ?? 'unreachable'}`);
      }
      await this.#host.ensureDir(status.workDir);
      await this.#host.ensureDir(status.browserProfileDir);

      const args = [
        '-y',
        '@playwright/mcp@latest',
        '--headless',
        '--user-data-dir',
        status.browserProfileDir,
      ];

      const client = new McpClient({
        name: 'superpi',
        version: '0.1.0',
        connectTimeoutMs: 60_000,
        requestTimeoutMs: 60_000,
      });

      const conn = this.#host.remoteConnection();
      const transport = conn
        ? new PipeTransport({
            open: async (handlers) => {
              const proc = await openProcess(conn, {
                cwd: status.workDir,
                argv: ['npx', ...args],
                env: {
                  PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
                },
                onStdout: handlers.onStdout,
                onStderr: handlers.onStderr,
              });
              return proc;
            },
          })
        : new StdioTransport({
            command: 'npx',
            args,
            cwd: status.workDir,
            env: {
              ...process.env,
              PATH: `/opt/homebrew/opt/node/bin:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? ''}`,
            },
          });

      client.onClose(() => {
        if (this.#client === client) {
          this.#client = undefined;
          this.#toolsCache = undefined;
        }
      });

      await client.connect(transport);
      this.#client = client;
      this.#toolsCache = await client.listTools();
      this.#touchIdle();
      return client;
    })().finally(() => {
      this.#connecting = undefined;
    });

    return this.#connecting;
  }

  #touchIdle(): void {
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#idleTimer = setTimeout(() => {
      void this.close();
    }, IDLE_CLOSE_MS);
    this.#idleTimer.unref();
  }

  async listTools(): Promise<McpTool[]> {
    await this.#ensureClient();
    return this.#toolsCache ?? [];
  }

  async callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
    const client = await this.#ensureClient();
    this.#touchIdle();
    const result = await client.callTool(name, args, signal ? { signal } : undefined);
    const llmBlocks = toLlmContent(result);
    const limited = await limitMcpContent(llmBlocks);
    return {
      output: limited.content,
      isError: result.isError === true,
    };
  }

  async close(): Promise<void> {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
    const client = this.#client;
    this.#client = undefined;
    this.#toolsCache = undefined;
    if (client) {
      await client.close().catch(() => {});
    }
  }

  /**
   * Exposes two lightweight Pi Durable tools that lazily start Playwright MCP on the execution node:
   * - `browser_list_tools`: discover exact Playwright MCP tool names & parameter schemas
   * - `browser_call`: invoke any Playwright MCP tool (browser_navigate, browser_snapshot, browser_click, etc.)
   */
  tools(): ToolRegistration[] {
    const listToolsTool = defineTool({
      name: 'browser_list_tools',
      description:
        'Connect to the official Playwright MCP server running on the execution node (Mac mini) and return all available browser automation tools and their parameter schemas.',
      parameters: obj({}),
      replay: 'safe',
      execute: async () => {
        try {
          const tools = await this.listTools();
          const summary = tools.map((t) => ({
            name: t.name,
            description: t.description ?? '',
            inputSchema: t.inputSchema,
          }));
          return { output: [{ type: 'text', text: JSON.stringify(summary, null, 2).slice(0, 32_000) }] };
        } catch (err) {
          return {
            output: [{ type: 'text', text: `Failed to connect to Playwright MCP: ${err instanceof Error ? err.message : String(err)}` }],
            isError: true,
          };
        }
      },
    }) as ToolRegistration;

    const callTool = defineTool({
      name: 'browser_call',
      description:
        'Execute a Playwright MCP browser tool on the execution node (persistent login profile preserved). Common tools: browser_navigate({url}), browser_snapshot({}), browser_click({element, ref}), browser_type({element, ref, text}), browser_take_screenshot({}), browser_close({}). Call browser_list_tools first if unsure about exact parameters.',
      parameters: obj({
        tool: str({ minLength: 1, maxLength: 120, description: 'Exact Playwright MCP tool name, e.g. browser_navigate or browser_snapshot.' }),
        arguments_json: opt(str({ description: 'JSON object string of arguments for the Playwright MCP tool (default "{}").' })),
      }),
      execute: async ({ tool, arguments_json }, _api, context) => {
        let parsedArgs: Record<string, unknown> = {};
        if (arguments_json?.trim()) {
          try {
            const parsed = JSON.parse(arguments_json);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              return { output: [{ type: 'text', text: 'arguments_json must be a JSON object.' }], isError: true };
            }
            parsedArgs = parsed as Record<string, unknown>;
          } catch (err) {
            return { output: [{ type: 'text', text: `Invalid arguments_json: ${String(err)}` }], isError: true };
          }
        }
        try {
          const res = await this.callTool(tool.trim(), parsedArgs, context.abortSignal);
          return {
            output: res.output.length ? res.output : [{ type: 'text', text: '(no output)' }],
            ...(res.isError ? { isError: true } : {}),
          };
        } catch (err) {
          if (context.abortSignal?.aborted) throw err;
          return {
            output: [{ type: 'text', text: `Playwright MCP call "${tool}" failed: ${err instanceof Error ? err.message : String(err)}` }],
            isError: true,
          };
        }
      },
    }) as ToolRegistration;

    return [listToolsTool, callTool];
  }
}
