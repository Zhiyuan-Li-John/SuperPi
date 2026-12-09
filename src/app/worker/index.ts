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
import { createEditTool, createReadTool, createWriteTool, type ImageProcessor } from '@earendil-works/pi-durable/tools';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import type { AppConfig, Mind } from '../../config/env.ts';
import type { Ticket } from '../../core/domain.ts';
import type { SuperPiEngine } from '../../core/engine.ts';
import type { MemoryManager } from '../../core/memory/recall.ts';
import type { SafetyPolicy } from '../../core/policy.ts';
import type { ExecutionHost } from '../../env/protocol.ts';
import { createDeepSeekToolsClient } from '../llm/deepseek.ts';
import { WORKER_PROMPT } from '../prompts.ts';
import { createBoundedBashTool } from '../tools/bash.ts';
import { PlaywrightMcpBridge } from '../tools/browser.ts';
import { createOcrTool } from '../tools/deepseek-ocr.ts';
import { createWebFetchTool } from '../tools/deepseek-fetch.ts';
import { createWebSearchTool } from '../tools/deepseek-search.ts';
import { waitUntilHarnessRests } from './activity.ts';
import {
  createSubagentsExtension,
  dismissSubagents,
  locateFolder,
  memberName,
  rethinkSubagents,
} from './subagents.ts';

type OpenWorker = {
  harness: Harness;
  root: Conversation;
};

type TurnContext = {
  replyToMessageId: string | null;
  direct: boolean;
};

export type LaunchOptions = {
  followUp?: string;
  note?: string;
  replyToMessageId?: string | null;
  direct?: boolean;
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

export const WORKER_SYSTEM_PROMPT = WORKER_PROMPT;

const PAUSED_SAID_CHARS = 600;
const formatPausedNotice = (turns: number, said: string): string =>
  `这个任务已经连续做了 ${turns} 步，还没有做完，先停在这里。${
    said ? `它最后说的是：\n\n${said.length > PAUSED_SAID_CHARS ? `${said.slice(0, PAUSED_SAID_CHARS)}…` : said}\n\n` : ''
  }要它接着做，回复“继续”；也可以补充要求，或者让它停下。`;

function extractAssistantText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((b: { type?: string; text?: string }) => (b.type === 'text' && b.text ? [b.text] : []))
    .join('\n')
    .trim();
}

function extractUserInputText(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        kind?: string;
        user_message?: string;
        text?: string;
        from?: string;
        intent?: string;
      };
      if (parsed.kind === 'ticket' && typeof parsed.user_message === 'string') return parsed.user_message.trim();
      if (parsed.kind === 'follow_up' && typeof parsed.text === 'string') return parsed.text.trim();
      if (parsed.kind === 'subagent_message' && typeof parsed.from === 'string') {
        const prefix = parsed.intent === 'failed' ? `[子代理 ${parsed.from} 失败]` : `[子代理 ${parsed.from} 回报]`;
        return `${prefix}\n${(parsed.text ?? '').trim()}`;
      }
    } catch {
      // Fall through to legacy plain-text extraction
    }
  }
  const marker = '\n\nUser Request:\n';
  const markerIdx = trimmed.indexOf(marker);
  return markerIdx >= 0 ? trimmed.slice(markerIdx + marker.length).trim() : trimmed;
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
  readonly #workerMind: Mind;
  readonly #subagentMind: Mind;
  readonly #host: ExecutionHost;
  readonly #memory: MemoryManager;
  readonly #policy: SafetyPolicy;
  readonly #callbacks: WorkerCallbacks;
  readonly #cloudTools: ToolRegistration[];
  readonly #browserBridge: PlaywrightMcpBridge | undefined;
  readonly #open = new Map<string, Promise<OpenWorker>>();
  readonly #running = new Set<string>();
  readonly #ticketQueues = new Map<string, Promise<void>>();
  readonly #turnContext = new Map<string, TurnContext>();
  readonly #ensuredDirs = new Set<string>();
  #images: ImageProcessor | undefined;
  #closed = false;

  constructor(options: {
    config: AppConfig;
    engine: SuperPiEngine;
    models: Models;
    workerMind: Mind;
    subagentMind: Mind;
    host: ExecutionHost;
    memory: MemoryManager;
    policy: SafetyPolicy;
    callbacks: WorkerCallbacks;
  }) {
    this.#config = options.config;
    this.#engine = options.engine;
    this.#models = options.models;
    this.#workerMind = options.workerMind;
    this.#subagentMind = options.subagentMind;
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
        void this.launch(ticket.id, {
          followUp: 'System restarted. Resume this ticket cleanly from your last checkpoint.',
          replyToMessageId: ticket.originMessageId,
          direct: !ticket.originMessageId && !ticket.projectId,
        });
      }
    }
  }

  /** Serializes concurrent launches for the same ticket while keeping different tickets fully parallel. */
  launch(ticketId: string, input?: string | LaunchOptions): Promise<void> {
    const opts: LaunchOptions = typeof input === 'string' ? { followUp: input } : (input ?? {});
    const prev = this.#ticketQueues.get(ticketId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() => this.#runLaunch(ticketId, opts))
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
    const ctx = this.#turnContext.get(ticket.id);
    const replyTo = ctx?.replyToMessageId ?? ticket.originMessageId;
    const isDirect = ctx?.direct ?? (!ticket.originMessageId && !ticket.projectId);

    this.#engine.addMessage({
      scope: ticket.id,
      role: msgKind === 'problem' ? 'system' : 'assistant',
      kind: msgKind,
      ticketId: ticket.id,
      text,
    });
    if (!isDirect && (replyTo || ticket.originMessageId || ticket.projectId)) {
      const targetScope = ticket.projectId ? `project:${ticket.projectId}` : 'main';
      this.#engine.addMessage({
        scope: targetScope,
        role: msgKind === 'problem' ? 'system' : 'assistant',
        kind: msgKind,
        ticketId: ticket.id,
        replyTo,
        text,
      });
    }
    this.#callbacks.onTicketNotice(ticket, noticeKind, text);
  }

  async #dismissTicketSubagents(ticketId: string): Promise<void> {
    const open = await this.#open.get(ticketId)?.catch(() => undefined);
    if (open) {
      await dismissSubagents(open.harness, CONTEXT).catch(() => {});
    }
  }

  async #runLaunch(ticketId: string, opts: LaunchOptions): Promise<void> {
    if (this.#closed) return;
    const ticket = this.#engine.getTicket(ticketId);
    if (!ticket) return;

    const isDirect = opts.direct ?? (!ticket.originMessageId && !ticket.projectId);
    const replyToMessageId = opts.replyToMessageId !== undefined ? opts.replyToMessageId : ticket.originMessageId;
    this.#turnContext.set(ticketId, { replyToMessageId, direct: isDirect });

    const budget = this.#policy.checkBudget(this.#engine.getDailyUsage());
    if (!budget.allowed) {
      const failed = this.#engine.updateTicket(ticketId, { status: 'failed', error: budget.reason });
      if (failed) this.#deliverOutcome(failed, 'problem', 'failed', budget.reason!);
      this.#turnContext.delete(ticketId);
      return;
    }

    const machine = await this.#host.probe();
    if (!machine.online && this.#host.mode === 'ssh') {
      this.#engine.updateTicket(ticketId, {
        status: 'queued',
        error: `Waiting for execution node "${this.#host.machineName}" to come online.`,
      });
      this.#turnContext.delete(ticketId);
      return;
    }

    const workDir = ticket.folder.startsWith('~/')
      ? `${machine.workDir.replace(/\/SuperPi-work$/, '')}/${ticket.folder.slice(2)}`
      : ticket.folder || machine.workDir;
    if (!this.#ensuredDirs.has(workDir)) {
      await this.#host.ensureDir(workDir);
      this.#ensuredDirs.add(workDir);
    }

    this.#engine.updateTicket(ticketId, { status: 'working', humanQuestion: null, error: null });
    this.#running.add(ticketId);
    this.#engine.emit({ type: 'activity', activity: { session: ticketId, working: true } });

    let openHarness: Harness | undefined;
    let usageBefore: { costUsd: number; inputTokens: number; outputTokens: number } | undefined;
    try {
      const { harness, root } = await this.#openHarness(ticket, workDir);
      openHarness = harness;
      usageBefore = sumUsageState(await harness.usage(CONTEXT));

      const references = ticket.parentIds
        .map((id) => this.#engine.getTicket(id))
        .filter((t): t is Ticket => Boolean(t))
        .map((ref) => this.#memory.formatReference(ref));

      const input = opts.followUp
        ? JSON.stringify({
            kind: 'follow_up',
            from: isDirect ? 'ticket' : 'chat',
            text: opts.followUp,
            ...(opts.note ? { note: opts.note } : {}),
          })
        : JSON.stringify({
            kind: 'ticket',
            ticket_id: ticket.id,
            title: ticket.title,
            machine: machine.name,
            cwd: workDir,
            ...(ticket.projectId ? { project_id: ticket.projectId } : {}),
            ...(opts.note ? { note: opts.note } : {}),
            ...(references.length ? { references } : {}),
            user_message: ticket.prompt,
          });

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

      // Keep harness alive until all spawned subagents & reporter tasks settle too!
      const failure = await waitUntilHarnessRests(harness, root, (waiting) => {
        this.#engine.emit({ type: 'activity', activity: { session: ticketId, working: true, waiting } });
      });

      const latest = this.#engine.getTicket(ticketId);
      if (latest && latest.status === 'working') {
        const { items } = await root.entries({ order: 'descending' }, 20, undefined, CONTEXT);
        const lastAssistant = items.find((e) => e.kind === 'pi.assistant') as
          | { model?: readonly { content?: unknown }[] }
          | undefined;
        const lastText = extractAssistantText(lastAssistant?.model?.at(-1)?.content);

        if (failure?.reason === 'turn_limit') {
          const pausedText = formatPausedNotice(this.#config.limits.maxTurns, lastText);
          const paused = this.#engine.updateTicket(ticketId, {
            status: 'waiting_human',
            humanQuestion: pausedText,
            summary: lastText || latest.summary,
          });
          if (paused) this.#deliverOutcome(paused, 'attention', 'question', pausedText);
        } else if (failure) {
          const errText = `任务在执行中停下了（${failure.detail ? `${failure.detail} (${failure.reason})` : failure.reason}）。你可以回复重试。`;
          const failed = this.#engine.updateTicket(ticketId, { status: 'failed', error: errText });
          if (failed) this.#deliverOutcome(failed, 'problem', 'failed', errText);
        } else {
          const text = lastText || 'Task finished.';
          const done = this.#engine.updateTicket(ticketId, { status: 'completed', summary: text });
          if (done) this.#deliverOutcome(done, 'result', 'result', text);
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
      this.#turnContext.delete(ticketId);
      this.#running.delete(ticketId);
      this.#engine.emit({ type: 'activity', activity: { session: ticketId, working: false } });
      await this.#closeHarness(ticketId);
    }
  }

  async stop(ticketId: string): Promise<void> {
    this.#engine.updateTicket(ticketId, { status: 'stopped', humanQuestion: null });
    const open = await this.#open.get(ticketId)?.catch(() => undefined);
    if (open) {
      await dismissSubagents(open.harness, CONTEXT).catch(() => {});
      await open.root.abort(CONTEXT, { background: true }).catch(() => {});
    }
    await this.#closeHarness(ticketId);
  }

  /** Stops the worker & its subagents, closes its SQLite harness, and deletes its persisted SQLite files from disk. */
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
        const clean = extractUserInputText(raw);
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
            } else if (b.name === 'report_failed' && typeof argsObj.reason === 'string') {
              out.push({ id: `${baseId}:f${part++}`, kind: 'reply', text: argsObj.reason, state: 'failed', at: msgAt });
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
        if (toolName === 'report_done' || toolName === 'ask_human' || toolName === 'report_failed' || toolName === 'ack_user') {
          continue;
        }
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

      // Bounded coding tools (read, write, edit + 120s default-timeout bash)
      const codingTools: ToolRegistration[] = [
        createReadTool(this.#images ? { images: this.#images } : {}),
        createWriteTool(),
        createEditTool(),
        createBoundedBashTool(this.#config.limits.bashTimeoutSeconds),
      ] as ToolRegistration[];
      registry.install(defineExtension({ name: 'coding-tools', tools: codingTools }));

      const sharedTools: ToolRegistration[] = [
        ...codingTools,
        ...this.#cloudTools,
        ...(this.#browserBridge ? this.#browserBridge.tools() : []),
      ];

      const hostWorkerTools: ToolRegistration[] = [
        this.#memorySearchTool(ticket.projectId),
        this.#readTicketTool(),
        this.#ackUserTool(ticket.id),
        this.#reportProgressTool(ticket.id),
        this.#reportDoneTool(ticket.id),
        this.#askHumanTool(ticket.id),
        this.#reportFailedTool(ticket.id),
      ];

      const crew = createSubagentsExtension({
        mind: this.#subagentMind,
        machineName: this.#host.machineName,
        homeFolder: workDir,
        tools: sharedTools,
        limit: this.#config.limits.maxSubagents,
        turns: this.#config.limits.maxTurns,
        changed: () => {
          this.#engine.emit({ type: 'activity', activity: { session: ticket.id, working: true } });
        },
      });
      registry.install(crew.extension);

      if (this.#cloudTools.length || this.#browserBridge) {
        registry.install(
          defineExtension({
            name: 'toolbox',
            tools: [...this.#cloudTools, ...(this.#browserBridge ? this.#browserBridge.tools() : [])],
          }),
        );
      }

      // Prompt-cache optimal section order (least-frequently-changing -> most-frequently-changing),
      // scoped strictly to the root Worker conversation (never leaked into Subagents).
      let ownConversationId: number | undefined;
      const ownOnly = (render: () => string | undefined) => (input: { conversationId: number }) =>
        input.conversationId === ownConversationId ? render() : undefined;

      const sections = [
        section('worker', ownOnly(() => WORKER_PROMPT)),
        section('memory', ownOnly(() => this.#memory.renderUsageSection())),
        section('profile', ownOnly(() => this.#memory.renderProfileSection())),
        ...(ticket.projectId
          ? [
              section(
                'project',
                ownOnly(() => {
                  const p = this.#engine.getProject(ticket.projectId!);
                  return p ? `## Project: ${p.name}\nFolder: ${p.folder}\n${p.description}\n${p.summary}` : undefined;
                }),
              ),
            ]
          : []),
        section(
          'machine',
          ownOnly(() => `## Execution Machine: ${this.#host.machineName}\nMode: ${this.#host.mode}\nWorkspace: ${workDir}`),
        ),
      ];

      registry.install(
        defineExtension({
          name: 'superpi-worker',
          tools: hostWorkerTools,
          sections,
          hooks: [
            hook(ToolTask, {
              beforeTool: async (call, api) => {
                const { name, arguments: args } = call as { name?: string; arguments?: Record<string, unknown> };
                if (name === 'bash' && typeof args?.command === 'string') {
                  const blocked = this.#policy.isDangerousCommand(args.command);
                  if (blocked) {
                    throw new Error(`SafetyPolicy blocked command: ${blocked}`);
                  }
                }
                const detail = [args?.command, args?.path, args?.query, args?.url, args?.tool, args?.name].find(
                  (v): v is string => typeof v === 'string',
                );
                const subName = await memberName(api, api.conversationId, CONTEXT);
                this.#engine.emit({
                  type: 'activity',
                  activity: {
                    session: ticket.id,
                    working: true,
                    ...(subName ? { agent: subName } : {}),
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
          env: async (target) => {
            const folder = await locateFolder(target.read, target.conversationId, workDir, CONTEXT);
            return this.#host.envAt(folder);
          },
        },
        CONTEXT,
      );

      const allWorkerTools = [...sharedTools, ...hostWorkerTools, crew.tool];
      const agent = {
        model: { provider: this.#workerMind.provider, modelId: this.#workerMind.modelId },
        thinkingLevel: this.#workerMind.thinking,
        cwd: workDir,
        maxTurns: this.#config.limits.maxTurns,
        tools: allWorkerTools,
      };
      const root = await harness.root(CONTEXT, { agent });
      ownConversationId = root.id;
      // Worker instructions live in section('worker') for KV cache prefix ordering; clear any legacy instructions.
      await root.configure({ ...agent, instructions: null }, CONTEXT);
      await rethinkSubagents(harness, this.#subagentMind, CONTEXT);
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

  #readTicketTool(): ToolRegistration {
    return defineTool({
      name: 'read_ticket',
      description: 'Read full result, folder path, and memory record of an earlier referenced Ticket.',
      parameters: obj({ ticket_id: str({ minLength: 1, maxLength: 64 }) }),
      replay: 'safe',
      execute: async ({ ticket_id }) => {
        const ref = this.#engine.getTicket(ticket_id);
        const mem = this.#memory.store.getRecord(ticket_id);
        if (!ref && !mem) return { output: [{ type: 'text', text: `Ticket ${ticket_id} not found.` }], isError: true };
        return {
          output: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ticket_id,
                  title: ref?.title ?? mem?.title,
                  status: ref?.status ?? mem?.status,
                  folder: ref?.folder ?? null,
                  result: ref?.summary ?? null,
                  record: mem?.record ?? null,
                },
                null,
                2,
              ),
            },
          ],
        };
      },
    }) as ToolRegistration;
  }

  #ackUserTool(ticketId: string): ToolRegistration {
    return defineTool({
      name: 'ack_user',
      description:
        'Send one brief sentence to the user acknowledging a substantial follow-up request before starting heavy work.',
      parameters: obj({
        text: str({ minLength: 1, maxLength: 300 }),
      }),
      execute: async ({ text }) => {
        const ticket = this.#engine.getTicket(ticketId);
        if (!ticket) return { output: [{ type: 'text', text: 'Ticket not found.' }], isError: true };
        const ctx = this.#turnContext.get(ticketId);
        if (!ctx?.direct && (ctx?.replyToMessageId || ticket.originMessageId || ticket.projectId)) {
          const targetScope = ticket.projectId ? `project:${ticket.projectId}` : 'main';
          this.#engine.addMessage({
            scope: targetScope,
            role: 'assistant',
            kind: 'ack',
            ticketId: ticket.id,
            replyTo: ctx?.replyToMessageId ?? ticket.originMessageId,
            text,
          });
        }
        return { output: [{ type: 'text', text: 'Acknowledgement sent.' }] };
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
      description: 'Mark this Ticket completed and deliver the complete final answer/result directly to the user.',
      parameters: obj({
        summary: str({ minLength: 1, maxLength: 20_000, description: 'Complete, self-contained final result.' }),
      }),
      execute: async ({ summary }) => {
        await this.#dismissTicketSubagents(ticketId);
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

  #reportFailedTool(ticketId: string): ToolRegistration {
    return defineTool({
      name: 'report_failed',
      description: 'Mark this Ticket failed when work cannot proceed, explaining clearly to the user why and what they can do.',
      parameters: obj({
        reason: str({ minLength: 1, maxLength: 4000, description: 'Clear user-facing explanation of the blocker/failure.' }),
      }),
      execute: async ({ reason }) => {
        await this.#dismissTicketSubagents(ticketId);
        const updated = this.#engine.updateTicket(ticketId, { status: 'failed', error: reason, humanQuestion: null });
        if (updated) this.#deliverOutcome(updated, 'problem', 'failed', reason);
        return {
          output: [{ type: 'text', text: 'Ticket marked failed.' }],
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
