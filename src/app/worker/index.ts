import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  type Conversation,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  hook,
  ROOT_CONVERSATION_ID,
  section,
  type ToolRegistration,
  ToolTask,
  type UsageState,
} from '@earendil-works/pi-durable';
import { createNodePiImages } from '@earendil-works/pi-durable/images/pi-images/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createCodingTools, type ImageProcessor } from '@earendil-works/pi-durable/tools';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import type { AppConfig, ModelChoice } from '../../config/env.ts';
import type { Ticket } from '../../core/domain.ts';
import type { SuperPiEngine } from '../../core/engine.ts';
import type { MemoryManager } from '../../core/memory/recall.ts';
import type { SafetyPolicy } from '../../core/policy.ts';
import type { ExecutionHost } from '../../env/protocol.ts';
import { createDeepSeekToolsClient } from '../llm/deepseek.ts';
import { PlaywrightMcpBridge } from '../tools/browser.ts';
import { createOcrTool } from '../tools/deepseek-ocr.ts';
import { createWebFetchTool } from '../tools/deepseek-fetch.ts';
import { createWebSearchTool } from '../tools/deepseek-search.ts';

type OpenWorker = {
  harness: Harness;
  root: Conversation;
};

export type TranscriptRow =
  | { id: string; kind: 'user'; text: string; at: number }
  | { id: string; kind: 'thinking'; text: string; at: number }
  | { id: string; kind: 'said'; text: string; at: number }
  | { id: string; kind: 'call'; tool: string; args: string; callId?: string; at: number }
  | { id: string; kind: 'result'; tool: string; text: string; isError?: boolean; callId?: string; at: number }
  | { id: string; kind: 'reply'; text: string; question?: string; state?: string; at: number };

export type WorkerCallbacks = {
  onTicketNotice: (ticket: Ticket, kind: 'result' | 'question' | 'failed', text: string) => void;
};

const WORKER_SYSTEM_PROMPT = `You are a durable background Worker of SuperPi, a personal SuperAgent.
You own one Ticket and execute it autonomously to completion using your tools:
- File & shell tools (read, write, edit, bash) run on the user's execution node (Mac mini / workspace).
- Cloud tools (web_search, web_fetch, ocr) run on the cloud control plane (never need local keys).
- Browser automation tools (browser_list_tools, browser_call) drive the official Playwright MCP server on the execution node with persistent login state.
- Memory tools (memory_search) look up prior tasks.

Rules:
1. Work thoroughly yet efficiently: verify outputs and resolve routine errors yourself without bothering the user.
2. Web research speed rule: web_search returns page content inline by default (content=true). Answer directly from the returned content whenever sufficient. Call web_fetch ONLY when the search content is empty, truncated, or missing crucial details — avoid serially fetching multiple slow web pages unnecessarily.
3. Skip report_progress on short or single-step tasks; only call it on genuinely long multi-minute tasks.
4. Call ask_human ONLY when you truly need a human decision, approval for an external/risky action, or manual login/2FA. Your question is sent directly to the user verbatim. Call ask_human alone so the turn ends immediately.
5. When done, call report_done ALONE with a clear, complete, self-contained answer in the user's language. Your summary is sent directly to the user verbatim as the final reply — lead with the answer, include produced file paths or key findings, and avoid internal tool/ticket jargon. Calling report_done terminates the turn automatically.`;

function extractAssistantText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((b: { type?: string; text?: string }) => (b.type === 'text' && b.text ? [b.text] : []))
    .join('\n')
    .trim();
}

function sumUsageState(state: UsageState): { costUsd: number; inputTokens: number; outputTokens: number } {
  let costUsd = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  for (const u of [...Object.values(state.models), ...Object.values(state.tools)]) {
    costUsd += u.cost?.total ?? 0;
    inputTokens += (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    outputTokens += u.output ?? 0;
  }
  return { costUsd, inputTokens, outputTokens };
}

export class WorkerManager {
  readonly #config: AppConfig;
  readonly #engine: SuperPiEngine;
  readonly #models: Models;
  readonly #model: ModelChoice;
  readonly #host: ExecutionHost;
  readonly #memory: MemoryManager;
  readonly #policy: SafetyPolicy;
  readonly #callbacks: WorkerCallbacks;
  readonly #cloudTools: ToolRegistration[];
  readonly #browserBridge: PlaywrightMcpBridge | undefined;
  readonly #open = new Map<string, Promise<OpenWorker>>();
  readonly #running = new Set<string>();
  readonly #ticketQueues = new Map<string, Promise<void>>();
  #images: ImageProcessor | undefined;
  #closed = false;

  constructor(options: {
    config: AppConfig;
    engine: SuperPiEngine;
    models: Models;
    model: ModelChoice;
    host: ExecutionHost;
    memory: MemoryManager;
    policy: SafetyPolicy;
    callbacks: WorkerCallbacks;
  }) {
    this.#config = options.config;
    this.#engine = options.engine;
    this.#models = options.models;
    this.#model = options.model;
    this.#host = options.host;
    this.#memory = options.memory;
    this.#policy = options.policy;
    this.#callbacks = options.callbacks;

    const dsTools: ToolRegistration[] = [];
    if (options.config.deepseekApiKey) {
      const ds = createDeepSeekToolsClient({ apiKey: options.config.deepseekApiKey });
      dsTools.push(createWebSearchTool(ds), createWebFetchTool(ds), createOcrTool(ds));
    }
    this.#cloudTools = dsTools;
    this.#browserBridge = options.config.exec.enableBrowserMcp ? new PlaywrightMcpBridge(options.host) : undefined;
    mkdirSync(join(this.#config.dataDir, 'tickets'), { recursive: true, mode: 0o700 });
  }

  async init(): Promise<void> {
    this.#images = await createNodePiImages();
  }

  #statePath(ticketId: string): string {
    return join(this.#config.dataDir, 'tickets', `${ticketId}.sqlite`);
  }

  isRunning(ticketId: string): boolean {
    return this.#running.has(ticketId);
  }

  async resumeAll(): Promise<void> {
    const active = this.#engine.listActiveTickets();
    for (const ticket of active) {
      if (ticket.status === 'queued') {
        void this.launch(ticket.id);
      } else if (ticket.status === 'working' && existsSync(this.#statePath(ticket.id))) {
        void this.launch(ticket.id, 'System restarted. Resume this ticket cleanly from your last checkpoint.');
      }
    }
  }

  /** Serializes concurrent launches for the same ticket while keeping different tickets fully parallel. */
  launch(ticketId: string, followUpMessage?: string): Promise<void> {
    const prev = this.#ticketQueues.get(ticketId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.#runLaunch(ticketId, followUpMessage))
      .finally(() => {
        if (this.#ticketQueues.get(ticketId) === next) {
          this.#ticketQueues.delete(ticketId);
        }
      });
    this.#ticketQueues.set(ticketId, next);
    return next;
  }

  #deliverOutcome(
    ticket: Ticket,
    msgKind: 'result' | 'attention' | 'problem',
    noticeKind: 'result' | 'question' | 'failed',
    text: string,
  ): void {
    this.#engine.addMessage({
      scope: ticket.id,
      role: msgKind === 'problem' ? 'system' : 'assistant',
      kind: msgKind,
      ticketId: ticket.id,
      text,
    });
    // Deliver directly into the user's main/project chat (skip if opened as a direct standalone session without origin)
    if (ticket.originMessageId || ticket.projectId) {
      const targetScope = ticket.projectId ? `project:${ticket.projectId}` : 'main';
      this.#engine.addMessage({
        scope: targetScope,
        role: msgKind === 'problem' ? 'system' : 'assistant',
        kind: msgKind,
        ticketId: ticket.id,
        replyTo: ticket.originMessageId,
        text,
      });
    }
    this.#callbacks.onTicketNotice(ticket, noticeKind, text);
  }

  async #runLaunch(ticketId: string, followUpMessage?: string): Promise<void> {
    if (this.#closed) return;
    const ticket = this.#engine.getTicket(ticketId);
    if (!ticket) return;

    const budget = this.#policy.checkBudget(this.#engine.getDailyUsage());
    if (!budget.allowed) {
      const failed = this.#engine.updateTicket(ticketId, { status: 'failed', error: budget.reason });
      if (failed) this.#deliverOutcome(failed, 'problem', 'failed', budget.reason!);
      return;
    }

    // Ensure execution node is reachable; if offline, leave ticket queued for Watchdog recovery
    const machine = await this.#host.probe();
    if (!machine.online && this.#host.mode === 'ssh') {
      this.#engine.updateTicket(ticketId, {
        status: 'queued',
        error: `Waiting for execution node "${this.#host.machineName}" to come online.`,
      });
      return;
    }

    const workDir = ticket.folder.startsWith('~/')
      ? `${machine.workDir.replace(/\/SuperPi-work$/, '')}/${ticket.folder.slice(2)}`
      : ticket.folder || machine.workDir;
    await this.#host.ensureDir(workDir);

    this.#engine.updateTicket(ticketId, { status: 'working', humanQuestion: null, error: null });
    this.#running.add(ticketId);
    this.#engine.emit({ type: 'activity', activity: { session: ticketId, working: true } });

    let openHarness: Harness | undefined;
    let usageBefore: { costUsd: number; inputTokens: number; outputTokens: number } | undefined;
    try {
      const { harness, root } = await this.#openHarness(ticket, workDir);
      openHarness = harness;
      usageBefore = sumUsageState(await harness.usage(CONTEXT));
      const input =
        followUpMessage ??
        [
          `Ticket ID: ${ticket.id}`,
          `Title: ${ticket.title}`,
          `Execution Node: ${machine.name} (${machine.mode}, cwd=${workDir})`,
          ...(ticket.projectId ? [`Project ID: ${ticket.projectId}`] : []),
          '',
          'User Request:',
          ticket.prompt,
        ].join('\n');

      const submission = await root.submit(
        {
          type: 'input',
          content: input,
          requestId: `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          whenBusy: 'followUp',
        },
        CONTEXT,
      );
      await submission.wait(CONTEXT);

      const latest = this.#engine.getTicket(ticketId);
      if (latest && latest.status === 'working') {
        // Worker ended turn without calling report_done or ask_human — use last assistant message
        const { items } = await root.entries({ order: 'descending' }, 10, undefined, CONTEXT);
        const lastAssistant = items.find((e) => e.kind === 'pi.assistant') as
          | { model?: readonly { content?: unknown }[] }
          | undefined;
        const text = extractAssistantText(lastAssistant?.model?.at(-1)?.content) || 'Task finished.';
        const done = this.#engine.updateTicket(ticketId, { status: 'completed', summary: text });
        if (done) {
          this.#deliverOutcome(done, 'result', 'result', text);
        }
      }

      const finalTicket = this.#engine.getTicket(ticketId);
      if (finalTicket && (finalTicket.status === 'completed' || finalTicket.status === 'failed')) {
        const excerpt = await this.readTranscriptText(harness);
        void this.#memory.memorizeTicket(finalTicket, excerpt).catch(() => {});
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const latest = this.#engine.getTicket(ticketId);
      if (latest && latest.status !== 'stopped') {
        const failed = this.#engine.updateTicket(ticketId, { status: 'failed', error: msg });
        if (failed) {
          this.#deliverOutcome(failed, 'problem', 'failed', `任务「${failed.title}」执行失败：${msg}`);
        }
      }
    } finally {
      if (openHarness && usageBefore) {
        const usageAfter = sumUsageState(await openHarness.usage(CONTEXT).catch(() => ({ models: {}, tools: {} })));
        const deltaCost = Math.max(0, usageAfter.costUsd - usageBefore.costUsd);
        const deltaIn = Math.max(0, usageAfter.inputTokens - usageBefore.inputTokens);
        const deltaOut = Math.max(0, usageAfter.outputTokens - usageBefore.outputTokens);
        if (deltaCost > 0 || deltaIn > 0 || deltaOut > 0) {
          this.#engine.recordUsage({ costUsd: deltaCost, inputTokens: deltaIn, outputTokens: deltaOut });
        }
      }
      this.#running.delete(ticketId);
      this.#engine.emit({ type: 'activity', activity: { session: ticketId, working: false } });
      await this.#closeHarness(ticketId);
    }
  }

  async stop(ticketId: string): Promise<void> {
    this.#engine.updateTicket(ticketId, { status: 'stopped', humanQuestion: null });
    const open = await this.#open.get(ticketId)?.catch(() => undefined);
    if (open) {
      await open.root.abort(CONTEXT, { background: true }).catch(() => {});
    }
    await this.#closeHarness(ticketId);
  }

  /** Stops the worker, closes its SQLite harness, and deletes its persisted SQLite files from GCP disk. */
  async deleteTicket(ticketId: string): Promise<void> {
    await this.stop(ticketId);
    const base = this.#statePath(ticketId);
    for (const suffix of ['', '-wal', '-shm']) {
      rmSync(`${base}${suffix}`, { force: true });
    }
  }

  async readTranscript(ticketId: string): Promise<TranscriptRow[]> {
    const path = this.#statePath(ticketId);
    if (!existsSync(path)) return [];
    const open = await this.#open.get(ticketId)?.catch(() => undefined);
    if (open) return this.#extractEntries(open.harness);
    const harness = await Harness.open(
      await openNodeSqliteStorage(path),
      { models: this.#models, registry: createRegistry(), readOnly: true },
      CONTEXT,
    );
    try {
      return await this.#extractEntries(harness);
    } finally {
      await harness.close(CONTEXT);
    }
  }

  async readTranscriptText(harness: Harness): Promise<string> {
    const rows = await this.#extractEntries(harness);
    return rows
      .map((r) => {
        if (r.kind === 'user') return `[user] ${r.text}`;
        if (r.kind === 'said' || r.kind === 'reply') return `[assistant] ${r.text}`;
        if (r.kind === 'call') return `[tool:${r.tool}] ${r.args.slice(0, 300)}`;
        if (r.kind === 'result') return `[tool_result:${r.tool}] ${r.text.slice(0, 600)}`;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }

  async #extractEntries(harness: Harness): Promise<TranscriptRow[]> {
    const root = await harness.conversation(ROOT_CONVERSATION_ID, CONTEXT);
    if (!root) return [];
    const { items } = await root.entries({ order: 'ascending' }, 400, undefined, CONTEXT);
    const out: TranscriptRow[] = [];
    let idx = 0;
    for (const item of items) {
      const entry = item as {
        id?: number | string;
        kind?: string;
        createdAt?: number | string;
        timestamp?: number;
        content?: unknown;
        model?: readonly {
          content?: unknown;
          timestamp?: number;
          toolName?: string;
          toolCallId?: string;
          isError?: boolean;
        }[];
        toolName?: string;
        toolCallId?: string;
        isError?: boolean;
      };
      const baseId = String(entry.id ?? idx++);
      const firstModel = entry.model?.[0];
      const at =
        typeof firstModel?.timestamp === 'number'
          ? firstModel.timestamp
          : typeof entry.timestamp === 'number'
            ? entry.timestamp
            : typeof entry.createdAt === 'number'
              ? entry.createdAt
              : typeof entry.createdAt === 'string'
                ? Date.parse(entry.createdAt) || Date.now()
                : Date.now();

      if (entry.kind === 'pi.user') {
        const raw = extractAssistantText(firstModel?.content ?? entry.content);
        if (!raw) continue;
        // Strip internal bootstrap header on the first Worker prompt so user sees their clean request
        const marker = '\n\nUser Request:\n';
        const markerIdx = raw.indexOf(marker);
        const clean = markerIdx >= 0 ? raw.slice(markerIdx + marker.length).trim() : raw;
        if (clean) out.push({ id: `${baseId}:u`, kind: 'user', text: clean, at });
      } else if (entry.kind === 'pi.assistant') {
        const lastModel = entry.model?.at(-1);
        const msgAt = typeof lastModel?.timestamp === 'number' ? lastModel.timestamp : at;
        const blocks = Array.isArray(lastModel?.content) ? lastModel.content : [];
        let part = 0;
        for (const block of blocks) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
            out.push({ id: `${baseId}:t${part++}`, kind: 'thinking', text: b.thinking.trim(), at: msgAt });
          } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            out.push({ id: `${baseId}:s${part++}`, kind: 'said', text: b.text.trim(), at: msgAt });
          } else if (b.type === 'toolCall' && typeof b.name === 'string') {
            const argsObj = (b.arguments && typeof b.arguments === 'object' ? b.arguments : {}) as Record<string, unknown>;
            if (b.name === 'report_done' && typeof argsObj.summary === 'string') {
              out.push({ id: `${baseId}:r${part++}`, kind: 'reply', text: argsObj.summary, state: 'completed', at: msgAt });
            } else if (b.name === 'ask_human' && typeof argsObj.question === 'string') {
              out.push({ id: `${baseId}:q${part++}`, kind: 'reply', text: '', question: argsObj.question, state: 'waiting_human', at: msgAt });
            } else {
              out.push({
                id: `${baseId}:c${part++}`,
                kind: 'call',
                tool: b.name,
                args: JSON.stringify(argsObj),
                ...(typeof b.id === 'string' ? { callId: b.id } : {}),
                at: msgAt,
              });
            }
          }
        }
      } else if (entry.kind === 'pi.tool-result') {
        const toolName = firstModel?.toolName ?? entry.toolName ?? 'tool';
        if (toolName === 'report_done' || toolName === 'ask_human') continue;
        const text = extractAssistantText(firstModel?.content ?? entry.content);
        const isError = firstModel?.isError ?? entry.isError;
        const callId = firstModel?.toolCallId ?? entry.toolCallId;
        out.push({
          id: `${baseId}:tr`,
          kind: 'result',
          tool: toolName,
          text: text.slice(0, 6000),
          ...(isError ? { isError: true } : {}),
          ...(typeof callId === 'string' ? { callId } : {}),
          at,
        });
      }
    }
    return out;
  }

  async #openHarness(ticket: Ticket, workDir: string): Promise<OpenWorker> {
    const existing = this.#open.get(ticket.id);
    if (existing) return existing;

    const promise = (async (): Promise<OpenWorker> => {
      const registry = createRegistry();
      const coding = createCodingTools(this.#images ? { images: this.#images } : {});
      registry.install(coding);

      const workerTools: ToolRegistration[] = [
        ...this.#cloudTools,
        ...(this.#browserBridge ? this.#browserBridge.tools() : []),
        this.#memorySearchTool(ticket.projectId),
        this.#reportProgressTool(ticket.id),
        this.#reportDoneTool(ticket.id),
        this.#askHumanTool(ticket.id),
      ];

      const sections = [
        section('profile', () => this.#memory.renderProfileSection()),
        section('tasks', () => this.#memory.renderTasksSection(ticket.projectId, ticket.id)),
        ...(ticket.projectId
          ? [
              section('project', () => {
                const p = this.#engine.getProject(ticket.projectId!);
                return p ? `## Project: ${p.name}\nFolder: ${p.folder}\n${p.description}\n${p.summary}` : undefined;
              }),
            ]
          : []),
        ...(ticket.parentIds.length
          ? [
              section('references', () => {
                const parts: string[] = [];
                for (const refId of ticket.parentIds) {
                  const refTicket = this.#engine.getTicket(refId);
                  const refMem = this.#memory.store.getRecord(refId);
                  if (!refTicket && !refMem) continue;
                  const title = refTicket?.title ?? refMem?.title ?? refId;
                  const body = refMem?.record || refTicket?.summary || '(no summary)';
                  parts.push(`### Referenced Task [${refId}] ${title}\nFolder: ${refTicket?.folder ?? workDir}\n${body.slice(0, 4000)}`);
                }
                return parts.length ? `## Referenced Prior Tasks\n${parts.join('\n\n')}` : undefined;
              }),
            ]
          : []),
      ];

      registry.install(
        defineExtension({
          name: 'superpi-worker',
          tools: workerTools,
          sections,
          hooks: [
            hook(ToolTask, {
              beforeTool: async (call) => {
                const { name, arguments: args } = call as { name?: string; arguments?: Record<string, unknown> };
                if (name === 'bash' && typeof args?.command === 'string') {
                  const blocked = this.#policy.isDangerousCommand(args.command);
                  if (blocked) {
                    throw new Error(`SafetyPolicy blocked command: ${blocked}`);
                  }
                }
                const detail = [args?.command, args?.path, args?.query, args?.url, args?.tool].find(
                  (v): v is string => typeof v === 'string',
                );
                this.#engine.emit({
                  type: 'activity',
                  activity: {
                    session: ticket.id,
                    working: true,
                    tool: name,
                    detail: detail?.replace(/\s+/g, ' ').slice(0, 120),
                  },
                });
                return undefined;
              },
            }),
          ],
        }),
      );

      const harness = await Harness.open(
        await openNodeSqliteStorage(this.#statePath(ticket.id)),
        {
          models: this.#models,
          registry,
          env: async () => this.#host.envAt(workDir),
        },
        CONTEXT,
      );

      const allTools = [...((coding.tools ?? []) as ToolRegistration[]), ...workerTools];
      const agent = {
        model: this.#model,
        instructions: WORKER_SYSTEM_PROMPT,
        cwd: workDir,
        tools: allTools,
      };
      const root = await harness.root(CONTEXT, { agent });
      await root.configure(agent, CONTEXT);
      harness.resume();
      return { harness, root };
    })();

    this.#open.set(ticket.id, promise);
    promise.catch(() => {
      if (this.#open.get(ticket.id) === promise) this.#open.delete(ticket.id);
    });
    return promise;
  }

  async #closeHarness(ticketId: string): Promise<void> {
    const pending = this.#open.get(ticketId);
    if (!pending) return;
    this.#open.delete(ticketId);
    const open = await pending.catch(() => undefined);
    if (open) await open.harness.close(CONTEXT).catch(() => {});
  }

  #memorySearchTool(projectId: string | null): ToolRegistration {
    return defineTool({
      name: 'memory_search',
      description: 'Search past task memory records by keywords (supports Chinese and English).',
      parameters: obj({
        query: str({ minLength: 1, maxLength: 200 }),
        limit: opt(int({ minimum: 1, maximum: 20 })),
      }),
      replay: 'safe',
      execute: async ({ query, limit }) => {
        const hits = this.#memory.store.search(query, limit ?? 5, projectId);
        if (!hits.length) return { output: [{ type: 'text', text: 'No matching memory records.' }] };
        const text = hits
          .map((h) => `[${h.record.ticketId}] ${h.record.title} (${h.record.status})\n${h.snippets.join('\n')}`)
          .join('\n\n');
        return { output: [{ type: 'text', text }] };
      },
    }) as ToolRegistration;
  }

  #reportProgressTool(ticketId: string): ToolRegistration {
    return defineTool({
      name: 'report_progress',
      description: 'Record a brief progress milestone visible in the Ticket detail panel.',
      parameters: obj({
        summary: str({ minLength: 1, maxLength: 1000 }),
      }),
      execute: async ({ summary }) => {
        this.#engine.updateTicket(ticketId, { summary });
        this.#engine.addMessage({ scope: ticketId, role: 'assistant', kind: 'progress', ticketId, text: summary });
        return { output: [{ type: 'text', text: 'Progress recorded.' }] };
      },
    }) as ToolRegistration;
  }

  #reportDoneTool(ticketId: string): ToolRegistration {
    return defineTool({
      name: 'report_done',
      description: 'Mark this Ticket completed and deliver the complete final answer/result to the Router and user.',
      parameters: obj({
        summary: str({ minLength: 1, maxLength: 20_000, description: 'Complete, self-contained final result.' }),
      }),
      execute: async ({ summary }) => {
        const updated = this.#engine.updateTicket(ticketId, { status: 'completed', summary, humanQuestion: null });
        if (updated) this.#deliverOutcome(updated, 'result', 'result', summary);
        return {
          output: [{ type: 'text', text: 'Ticket marked completed.' }],
          control: { terminate: true },
        };
      },
    }) as ToolRegistration;
  }

  #askHumanTool(ticketId: string): ToolRegistration {
    return defineTool({
      name: 'ask_human',
      description: 'Pause this Ticket and ask the user a concrete question or approval request.',
      parameters: obj({
        question: str({ minLength: 1, maxLength: 2000, description: 'Clear question or decision needed from the user.' }),
      }),
      execute: async ({ question }) => {
        const updated = this.#engine.updateTicket(ticketId, { status: 'waiting_human', humanQuestion: question });
        if (updated) this.#deliverOutcome(updated, 'attention', 'question', question);
        return {
          output: [{ type: 'text', text: 'Question sent to user.' }],
          control: { terminate: true },
        };
      },
    }) as ToolRegistration;
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#browserBridge?.close();
    const ids = [...this.#open.keys()];
    await Promise.allSettled(ids.map((id) => this.#closeHarness(id)));
  }
}
