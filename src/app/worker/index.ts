import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  AgentDoc,
  AssistantEntry,
  type Conversation,
  createRegistry,
  defineExtension,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  ROOT_CONVERSATION_ID,
  section,
  type TaskId,
  type ToolRegistration,
  ToolTask,
  type UsageState,
  type UserInput,
} from '@earendil-works/pi-durable';
import { fitImage } from '@earendil-works/pi-durable/images/fit';
import { createNodePiImages } from '@earendil-works/pi-durable/images/pi-images/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createEditTool, createReadTool, createWriteTool, imageLimits, type ImageProcessor } from '@earendil-works/pi-durable/tools';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import type { AppConfig, Mind } from '../../config/env.ts';
import type { FileAttachment, Ticket } from '../../core/domain.ts';
import type { SuperPiEngine } from '../../core/engine.ts';
import type { MemoryManager } from '../../core/memory/recall.ts';
import type { SafetyPolicy } from '../../core/policy.ts';
import { type MachineRegistry, notesOf } from '../../env/machines.ts';
import {
  PERMIT_DECISION_KEY,
  PERMIT_DENIED,
  PERMIT_UNANSWERED,
  PERMIT_WAIT_MS,
  PermitDecision,
  type Permits,
  WRITER_TOOLS,
} from '../../env/permits.ts';
import { MAX_FILE_BYTES, type Upload, type Uploads } from '../../env/uploads.ts';
import { createDeepSeekToolsClient } from '../llm/deepseek.ts';
import { DEVICE_CHECK_PROMPT, WORKER_PROMPT } from '../prompts.ts';
import { createBoundedBashTool } from '../tools/bash.ts';
import { PlaywrightMcpBridge } from '../tools/browser.ts';
import { createOcrTool } from '../tools/deepseek-ocr.ts';
import { createWebFetchTool } from '../tools/deepseek-fetch.ts';
import { createWebSearchTool } from '../tools/deepseek-search.ts';
import { waitUntilHarnessRests } from './activity.ts';
import { MeterTracker, unmetered, Waits } from './meter.ts';
import { createSubagentExtension } from './subagents.ts';

type OpenWorker = {
  harness: Harness;
  root: Conversation;
  meters: MeterTracker;
  waits: Waits;
};

type TurnContext = {
  replyToMessageId: string | null;
  direct: boolean;
  checkMachine?: string;
};

export type LaunchOptions = {
  followUp?: string;
  note?: string;
  files?: Upload[];
  replyToMessageId?: string | null;
  direct?: boolean;
  checkMachine?: string;
};

export type TranscriptRow =
  | { id: string; kind: 'user'; text: string; at: number }
  | { id: string; kind: 'thinking'; text: string; at: number }
  | { id: string; kind: 'said'; text: string; at: number }
  | { id: string; kind: 'call'; tool: string; args: string; callId?: string; at: number }
  | { id: string; kind: 'result'; tool: string; text: string; isError?: boolean; callId?: string; at: number }
  | { id: string; kind: 'reply'; text: string; question?: string; state?: string; at: number };

export type WorkerCallbacks = {
  onTicketNotice: (
    ticket: Ticket,
    kind: 'result' | 'question' | 'failed',
    text: string,
    files?: readonly FileAttachment[],
  ) => void;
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
  readonly #machines: MachineRegistry;
  readonly #uploads: Uploads;
  readonly #permits: Permits | undefined;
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
    machines: MachineRegistry;
    uploads: Uploads;
    permits?: Permits;
    memory: MemoryManager;
    policy: SafetyPolicy;
    callbacks: WorkerCallbacks;
  }) {
    this.#config = options.config;
    this.#engine = options.engine;
    this.#models = options.models;
    this.#workerMind = options.workerMind;
    this.#subagentMind = options.subagentMind;
    this.#machines = options.machines;
    this.#uploads = options.uploads;
    this.#permits = options.permits;
    this.#memory = options.memory;
    this.#policy = options.policy;
    this.#callbacks = options.callbacks;

    const dsTools: ToolRegistration[] = [];
    if (options.config.deepseekApiKey) {
      const ds = createDeepSeekToolsClient({ apiKey: options.config.deepseekApiKey });
      dsTools.push(createWebSearchTool(ds), createWebFetchTool(ds), createOcrTool(ds));
    }
    this.#cloudTools = dsTools;
    this.#browserBridge = options.config.exec.enableBrowserMcp
      ? new PlaywrightMcpBridge(options.machines.primaryHost)
      : undefined;
    mkdirSync(join(this.#config.dataDir, 'tickets'), { recursive: true, mode: 0o700 });
  }

  async init(): Promise<void> {
    this.#images = await createNodePiImages();
    const model = this.#models.getModel(this.#workerMind.provider, this.#workerMind.modelId);
    if (this.#images && model?.input?.includes('image')) {
      const limits = imageLimits(model);
      const proc = this.#images;
      this.#uploads.setImageFitter((bytes, mime) => fitImage(bytes, mime, limits, proc));
    }
  }

  /** Delivers a human write-approval signal to a suspended external-device tool call. */
  async signalPermit(ticketId: string, taskId: TaskId, allow: boolean): Promise<boolean> {
    const open = await this.#open.get(ticketId)?.catch(() => undefined);
    if (!open) return false;
    const res = await open.harness.signal(taskId, PermitDecision, PERMIT_DECISION_KEY, { allow }, CONTEXT);
    return res === 'delivered' || res === 'duplicate';
  }

  /** Starts a background read-only environment look on `machineName` and saves its report. */
  async launchMachineCheck(machineName: string): Promise<Ticket> {
    const place = this.#machines.places().find((p) => p.machine === machineName);
    if (!place) throw new Error(`Machine "${machineName}" not found.`);
    const ticket = this.#engine.createTicket({
      title: `环境体检：${machineName}`,
      prompt: `Look at machine ${machineName} and summarize its environment, tools, and configured folders.`,
      projectId: null,
      machine: place.machine,
      folder: place.folder,
    });
    void this.launch(ticket.id, { direct: true, checkMachine: machineName });
    return ticket;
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
    if (ctx?.checkMachine) {
      if (noticeKind === 'result' && text.trim()) {
        this.#machines.find(ctx.checkMachine, text);
        this.#engine.emit({ type: 'machines_updated' });
      }
      this.#engine.addMessage({
        scope: ticket.id,
        role: msgKind === 'problem' ? 'system' : 'assistant',
        kind: msgKind,
        ticketId: ticket.id,
        text,
      });
      return;
    }

    const replyTo = ctx?.replyToMessageId ?? ticket.originMessageId;
    const isDirect = ctx?.direct ?? (!ticket.originMessageId && !ticket.projectId);
    const deliveredFiles = this.#uploads.bindDelivered(ticket.id, `${ticket.id}:${Date.now()}`);

    this.#engine.addMessage({
      scope: ticket.id,
      role: msgKind === 'problem' ? 'system' : 'assistant',
      kind: msgKind,
      ticketId: ticket.id,
      text,
      ...(deliveredFiles.length ? { files: deliveredFiles } : {}),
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
        ...(deliveredFiles.length ? { files: deliveredFiles } : {}),
      });
    }
    this.#callbacks.onTicketNotice(ticket, noticeKind, text, deliveredFiles);
  }

  async #runLaunch(ticketId: string, opts: LaunchOptions): Promise<void> {
    if (this.#closed) return;
    const ticket = this.#engine.getTicket(ticketId);
    if (!ticket) return;

    const isDirect = opts.direct ?? (!ticket.originMessageId && !ticket.projectId);
    const replyToMessageId = opts.replyToMessageId !== undefined ? opts.replyToMessageId : ticket.originMessageId;
    this.#turnContext.set(ticketId, {
      replyToMessageId,
      direct: isDirect,
      ...(opts.checkMachine ? { checkMachine: opts.checkMachine } : {}),
    });

    const budget = this.#policy.checkBudget(this.#engine.getDailyUsage());
    if (!budget.allowed) {
      const failed = this.#engine.updateTicket(ticketId, { status: 'failed', error: budget.reason });
      if (failed) this.#deliverOutcome(failed, 'problem', 'failed', budget.reason!);
      this.#turnContext.delete(ticketId);
      return;
    }

    const isPrimary = this.#machines.isPrimary(ticket.machine);
    let workDir = ticket.folder;
    if (isPrimary) {
      const machine = await this.#machines.primaryHost.probe();
      if (!machine.online && this.#machines.primaryHost.mode === 'ssh') {
        this.#engine.updateTicket(ticketId, {
          status: 'queued',
          error: `Waiting for execution node "${ticket.machine}" to come online.`,
        });
        this.#turnContext.delete(ticketId);
        return;
      }
      workDir = ticket.folder.startsWith('~/')
        ? `${machine.workDir.replace(/\/SuperPi-work$/, '')}/${ticket.folder.slice(2)}`
        : ticket.folder || this.#machines.primaryWorkDir;
      if (!this.#ensuredDirs.has(`${ticket.machine}:${workDir}`)) {
        await this.#machines.primaryHost.ensureDir(workDir);
        this.#ensuredDirs.add(`${ticket.machine}:${workDir}`);
      }
    } else {
      const place = this.#machines.places().find((p) => p.machine === ticket.machine);
      if (!place) {
        const failed = this.#engine.updateTicket(ticketId, {
          status: 'failed',
          error: `设备 "${ticket.machine}" 不存在或已被删除。`,
        });
        if (failed) this.#deliverOutcome(failed, 'problem', 'failed', failed.error!);
        this.#turnContext.delete(ticketId);
        return;
      }
      if (!this.#machines.connected(ticket.machine)) {
        const failed = this.#engine.updateTicket(ticketId, {
          status: 'failed',
          error: `设备 "${ticket.machine}" 当前离线，请先开机并确认连接程序在线后重试。`,
        });
        if (failed) this.#deliverOutcome(failed, 'problem', 'failed', failed.error!);
        this.#turnContext.delete(ticketId);
        return;
      }
      workDir = ticket.folder || place.folder;
    }

    this.#engine.updateTicket(ticketId, { status: 'working', humanQuestion: null, error: null });
    this.#running.add(ticketId);
    this.#engine.emit({ type: 'activity', activity: { session: ticketId, working: true } });

    let openHarness: Harness | undefined;
    let usageBefore: { costUsd: number; inputTokens: number; outputTokens: number } | undefined;
    try {
      const { harness, root, meters } = await this.#openHarness(ticket, workDir, opts.checkMachine);
      openHarness = harness;
      meters.resetRootRun(root.id);
      usageBefore = sumUsageState(await harness.usage(CONTEXT));

      const references = ticket.parentIds
        .map((id) => this.#engine.getTicket(id))
        .filter((t): t is Ticket => Boolean(t))
        .map((ref) => this.#memory.formatReference(ref));

      const inputText = opts.followUp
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
            machine: ticket.machine,
            cwd: workDir,
            ...(ticket.projectId ? { project_id: ticket.projectId } : {}),
            ...(opts.note ? { note: opts.note } : {}),
            ...(references.length ? { references } : {}),
            user_message: ticket.prompt,
          });

      const fileBlocks = opts.files?.length
        ? await this.#uploads.buildWorkerContent(opts.files, ticket.machine, CONTEXT)
        : [];
      const content: UserInput = fileBlocks.length
        ? [{ type: 'text', text: inputText }, ...fileBlocks]
        : inputText;

      const submission = await root.submit(
        {
          type: 'input',
          content,
          requestId: `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          whenBusy: 'followUp',
        },
        CONTEXT,
      );
      const settled = await submission.wait(CONTEXT);

      // Wait until the full task graph (root Worker + any foreground subagent tool calls) settles.
      const failure = await waitUntilHarnessRests(harness, root, (waiting) => {
        this.#engine.emit({ type: 'activity', activity: { session: ticketId, working: true, waiting } });
      });

      const latest = this.#engine.getTicket(ticketId);
      if (latest && latest.status === 'working') {
        let lastText = '';
        if (settled.status === 'done' && settled.answer !== undefined) {
          const entry = await harness.commit((tx) => tx.entry(AssistantEntry, settled.answer!), CONTEXT);
          lastText = extractAssistantText(entry?.model?.at(-1)?.content);
        }
        if (!lastText) {
          const { items } = await root.entries({ order: 'descending' }, 20, undefined, CONTEXT);
          const lastAssistant = items.find((e) => e.kind === 'pi.assistant') as
            | { model?: readonly { content?: unknown }[] }
            | undefined;
          lastText = extractAssistantText(lastAssistant?.model?.at(-1)?.content);
        }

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
      if (!opts.checkMachine && finalTicket && (finalTicket.status === 'completed' || finalTicket.status === 'failed')) {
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
      this.#permits?.clear(ticketId);
      this.#turnContext.delete(ticketId);
      this.#running.delete(ticketId);
      this.#engine.emit({ type: 'activity', activity: { session: ticketId, working: false } });
      await this.#closeHarness(ticketId);
    }
  }

  async stop(ticketId: string): Promise<void> {
    this.#engine.updateTicket(ticketId, { status: 'stopped', humanQuestion: null });
    this.#permits?.clear(ticketId);
    const open = await this.#open.get(ticketId)?.catch(() => undefined);
    if (open) {
      await open.root.abort(CONTEXT, { background: true }).catch(() => {});
    }
    await this.#closeHarness(ticketId);
  }

  /** Stops the worker & its subagents, closes its SQLite harness, and deletes its persisted SQLite files and delivered snapshots. */
  async deleteTicket(ticketId: string): Promise<void> {
    await this.stop(ticketId);
    this.#uploads.dropTicket(ticketId);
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
        const hasToolCalls = blocks.some(
          (b) => Boolean(b && typeof b === 'object' && (b as Record<string, unknown>).type === 'toolCall'),
        );
        let part = 0;
        for (const block of blocks) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'thinking' && typeof b.thinking === 'string' && b.thinking.trim()) {
            out.push({ id: `${baseId}:t${part++}`, kind: 'thinking', text: b.thinking.trim(), at: msgAt });
          } else if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
            if (!hasToolCalls) {
              out.push({ id: `${baseId}:r${part++}`, kind: 'reply', text: b.text.trim(), state: 'completed', at: msgAt });
            } else {
              out.push({ id: `${baseId}:s${part++}`, kind: 'said', text: b.text.trim(), at: msgAt });
            }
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
        const text = unmetered(extractAssistantText(firstModel?.content ?? entry.content));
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

  async #openHarness(ticket: Ticket, workDir: string, checkMachine?: string): Promise<OpenWorker> {
    const existing = this.#open.get(ticket.id);
    if (existing) return existing;

    const promise = (async (): Promise<OpenWorker> => {
      const registry = createRegistry();
      const waits = new Waits();
      const ticketPermit = this.#permits?.of(ticket.id);
      const isPrimary = this.#machines.isPrimary(ticket.machine);

      // Bounded coding tools (read, write, edit + 120s default-timeout bash)
      const codingTools: ToolRegistration[] = [
        createReadTool(this.#images ? { images: this.#images } : {}),
        createWriteTool(),
        createEditTool(),
        createBoundedBashTool(this.#config.limits.bashTimeoutSeconds),
      ] as ToolRegistration[];
      registry.install(defineExtension({ name: 'coding-tools', tools: codingTools }));

      const browserTools = isPrimary && this.#browserBridge ? this.#browserBridge.tools() : [];
      const sharedTools: ToolRegistration[] = [
        ...codingTools,
        ...this.#cloudTools,
        ...browserTools,
      ];

      const hostWorkerTools: ToolRegistration[] = checkMachine
        ? []
        : [
            this.#memorySearchTool(ticket.projectId),
            this.#readTicketTool(),
            this.#machinesTool(ticket.machine),
            this.#deliverTool(ticket.id, ticket.machine),
            this.#askHumanTool(ticket.id),
          ];

      const subagentExt = createSubagentExtension({
        mind: this.#subagentMind,
        machineName: ticket.machine,
        homeFolder: workDir,
        machines: this.#machines,
        waits,
        tools: sharedTools,
        turns: this.#config.limits.subagentMaxTurns,
        timeoutSec: this.#config.limits.subagentTimeoutSeconds,
      });
      registry.install(subagentExt.extension);

      const meters = new MeterTracker({
        models: this.#models,
        workerMind: this.#workerMind,
        subagentMind: this.#subagentMind,
        workerMaxTurns: this.#config.limits.maxTurns,
        subagentMaxTurns: this.#config.limits.subagentMaxTurns,
        subagentTimeoutSec: this.#config.limits.subagentTimeoutSeconds,
        waits,
      });

      if (this.#cloudTools.length || browserTools.length) {
        registry.install(
          defineExtension({
            name: 'toolbox',
            tools: [...this.#cloudTools, ...browserTools],
          }),
        );
      }

      // Prompt-cache optimal section order (least-frequently-changing -> most-frequently-changing),
      // scoped strictly to the root Worker conversation (never leaked into Subagents).
      let ownConversationId: number | undefined;
      const ownOnly = (render: () => string | undefined) => (input: { conversationId: number }) =>
        input.conversationId === ownConversationId ? render() : undefined;

      const renderCheckSection = () => {
        if (!checkMachine) return undefined;
        const settled = this.#machines.settled(checkMachine);
        const place = this.#machines.places().find((p) => p.machine === checkMachine);
        return [
          DEVICE_CHECK_PROMPT,
          '',
          `## The folders of ${checkMachine} to look at`,
          '',
          ...(place?.folder ? [`- ${place.folder}: where work starts on this machine, your working directory`] : []),
          ...(settled?.folders ?? []).map(({ path, note }) => `- ${path}${note ? `: ${note}` : ''}`),
          '',
          '## What the person asks of whoever works there',
          '',
          settled?.requirements || '(nothing)',
        ].join('\n');
      };

      const sections = checkMachine
        ? [section('check', ownOnly(renderCheckSection))]
        : [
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
              ownOnly(() => {
                const place = this.#machines.places().find((p) => p.machine === ticket.machine);
                const notes = place ? notesOf(place) : undefined;
                return [
                  `## Execution Machine: ${ticket.machine}`,
                  `Primary: ${isPrimary ? 'yes (full access)' : 'no (external device)'}`,
                  `Workspace: ${workDir}`,
                  ...(notes ? ['', notes] : []),
                ].join('\n');
              }),
            ),
          ];

      const finishWait = (taskId: TaskId) => {
        waits.end(taskId);
        ticketPermit?.over(taskId);
      };

      registry.install(
        defineExtension({
          name: 'superpi-worker',
          tools: hostWorkerTools,
          sections,
          hooks: [
            hook(GenerationTask, {
              beforeRequest: (_request, api) => {
                meters.recordStart(api.conversationId);
                return undefined;
              },
              afterResponse: (message, api) => {
                meters.recordGeneration(api.conversationId, message);
              },
            }),
            hook(ToolTask, {
              beforeTool: async (call, api, context) => {
                const { name, arguments: args } = call as { name?: string; arguments?: Record<string, unknown> };
                if (name === 'bash' && typeof args?.command === 'string') {
                  const blocked = this.#policy.isDangerousCommand(args.command);
                  if (blocked) {
                    throw new Error(`SafetyPolicy blocked command: ${blocked}`);
                  }
                }
                const detail = [args?.command, args?.path, args?.query, args?.url, args?.tool, args?.task].find(
                  (v): v is string => typeof v === 'string',
                );
                const subAgent =
                  api.conversationId !== ROOT_CONVERSATION_ID ? `subagent-${api.conversationId}` : undefined;
                this.#engine.emit({
                  type: 'activity',
                  activity: {
                    session: ticket.id,
                    working: true,
                    ...(subAgent ? { agent: subAgent } : {}),
                    tool: name,
                    detail: detail?.replace(/\s+/g, ' ').slice(0, 120),
                  },
                });

                // Interactive write-approval guardrail for EXTERNAL devices only (primary Mac mini skips immediately).
                if (!ticketPermit || !name || !WRITER_TOOLS.has(name)) return undefined;
                const decided = await api.readSignal(PermitDecision, PERMIT_DECISION_KEY, context);
                if (decided) {
                  finishWait(api.taskId);
                  return decided.kind === 'value' && decided.value.allow
                    ? undefined
                    : { block: decided.kind === 'value' ? PERMIT_DENIED : PERMIT_UNANSWERED };
                }
                const cwd = (await api.snapshot(AgentDoc, api.conversationId, context))?.cwd;
                const place = await subagentExt.locate({ read: api, conversationId: api.conversationId, cwd }, context);
                if (
                  !(await ticketPermit.waits({
                    task: api.taskId,
                    ...(subAgent ? { agent: subAgent } : {}),
                    place,
                    tool: name,
                    args: args ?? {},
                  }))
                ) {
                  waits.end(api.taskId);
                  return undefined;
                }
                waits.begin(api.taskId, api.conversationId);
                return {
                  sleep: {
                    signals: [PermitDecision.key(PERMIT_DECISION_KEY)],
                    until: await api.memo('permit.until', api.now() + PERMIT_WAIT_MS, context),
                  },
                };
              },
              afterTool: (_call, result, api) => {
                finishWait(api.taskId);
                return meters.appendToToolResult(api.conversationId, result);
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
            const agentState = await target.read.snapshot(AgentDoc, target.conversationId, CONTEXT);
            const cwd = (agentState as { cwd?: string } | undefined)?.cwd;
            const place = await subagentExt.locate({ read: target.read, conversationId: target.conversationId, cwd }, CONTEXT);
            return this.#machines.at(place);
          },
        },
        CONTEXT,
      );

      const allWorkerTools = checkMachine
        ? [...codingTools]
        : [...sharedTools, ...hostWorkerTools, subagentExt.tool];
      const agent = {
        model: { provider: this.#workerMind.provider, modelId: this.#workerMind.modelId },
        thinkingLevel: this.#workerMind.thinking,
        cwd: workDir,
        maxTurns: checkMachine ? 30 : this.#config.limits.maxTurns,
        tools: allWorkerTools,
      };
      const root = await harness.root(CONTEXT, { agent });
      ownConversationId = root.id;
      meters.setRootConversation(root.id);
      await root.configure({ ...agent, instructions: null }, CONTEXT);
      harness.resume();
      return { harness, root, meters, waits };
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
        const files = this.#uploads
          .deliveredForTicket(ticket_id)
          .slice(-50)
          .map(({ name, size, machine, path }) => ({ name, bytes: size, machine, path }));
        return {
          output: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  ticket_id,
                  title: ref?.title ?? mem?.title,
                  status: ref?.status ?? mem?.status,
                  machine: ref?.machine ?? null,
                  folder: ref?.folder ?? null,
                  result: ref?.summary ?? null,
                  ...(files.length ? { files } : {}),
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

  #machinesTool(currentMachine: string): ToolRegistration {
    return defineTool({
      name: 'machines',
      description:
        'List all machines the person has (primary and external devices), their online status, system, working directory, noted folders, and one-line summary. Pass `name` for full details (requirements and environment look report) of one machine.',
      parameters: obj({ name: opt(str({ minLength: 1, maxLength: 64 })) }),
      replay: 'safe',
      execute: async ({ name }) => {
        try {
          const clean = name?.trim() || undefined;
          const result = { here: currentMachine, ...this.#machines.told(clean) };
          return { output: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
        } catch (err) {
          return { output: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true };
        }
      },
    }) as ToolRegistration;
  }

  #deliverTool(ticketId: string, defaultMachine: string): ToolRegistration {
    return defineTool({
      name: 'deliver',
      description: `Hand a file to the person: reads the file from this Ticket's machine (or \`machine\` if specified), saves a snapshot on the cloud, and attaches it under your next message so they can preview/download it even when the machine is offline. Max ${MAX_FILE_BYTES / 1024 / 1024} MB; files only (not folders).`,
      parameters: obj({
        path: str({ minLength: 1, maxLength: 4096, description: 'Absolute or working-directory-relative file path.' }),
        machine: opt(str({ minLength: 1, maxLength: 64, description: 'Optional machine name when delivering a file created on another device.' })),
      }),
      replay: 'safe',
      execute: async ({ path, machine }, _api, context) => {
        const targetMachine = machine?.trim() || defaultMachine;
        try {
          const uploaded = await this.#uploads.deliverFromMachine(ticketId, targetMachine, path.trim(), context);
          return {
            output: [
              {
                type: 'text',
                text: JSON.stringify({
                  delivered: true,
                  id: uploaded.id,
                  name: uploaded.name,
                  bytes: uploaded.size,
                  machine: targetMachine,
                }),
              },
            ],
          };
        } catch (err) {
          return {
            output: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
            isError: true,
          };
        }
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
