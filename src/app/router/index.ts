import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  CompactionTask,
  type Conversation,
  createRegistry,
  defineExtension,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  section,
  type ToolRegistration,
  type UsageState,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { arr, int, obj, opt, str } from '@earendil-works/pi-schema';
import type { AppConfig, Mind } from '../../config/env.ts';
import type { FileAttachment, Ticket } from '../../core/domain.ts';
import type { SuperPiEngine } from '../../core/engine.ts';
import type { MemoryManager } from '../../core/memory/recall.ts';
import type { SafetyPolicy } from '../../core/policy.ts';
import type { MachineRegistry } from '../../env/machines.ts';
import { ROUTER_PROMPT } from '../prompts.ts';
import type { WorkerManager } from '../worker/index.ts';

/**
 * Hard context bound for the 7x24 Router conversation (aligned with super_pi 1.8.0):
 * once outbound prompt tokens exceed 30,000, earlier history is deterministically cut
 * without calling the model, keeping the last ~6,000 tokens + this fixed summary.
 */
export const ROUTER_BOUND = {
  tokens: 30_000,
  keep: 6_000,
  summary:
    'Earlier messages of the person, what you decided for them, and what their tasks told them are no longer shown here to keep this conversation short. ' +
    'How the person\'s tasks stand is told with every message under <standing>/<tasks>, and what they asked to have remembered is in profile. ' +
    'What a task found or told the person is in its record: when a message points at something you no longer see here, find the task with memory_search before choosing one.',
};

const LISTED_DAYS = 14;
const LISTED_MAX = 100;
const NOTICE_PREVIEW_CHARS = 200;

/** Pure orchestrator prompt loaded from prompts/router.md (aligned with super_pi 2febce0). */
export const ROUTER_SYSTEM_PROMPT = ROUTER_PROMPT;

function extractText(content: unknown): string {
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

export function formatTicketNotice(
  ticketId: string,
  kind: 'result' | 'question' | 'failed',
  text: string,
  files?: readonly FileAttachment[],
): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const clipped = flat.length > NOTICE_PREVIEW_CHARS ? `${flat.slice(0, NOTICE_PREVIEW_CHARS)}…` : flat;
  const fileNote = files?.length ? ` [files: ${files.map((f) => f.name).join(', ')}]` : '';
  return `[ticket ${ticketId} | ${kind}] told the person: ${clipped}${fileNote}`;
}

export function formatTicketRemoved(ticketId: string): string {
  return `[ticket ${ticketId}] removed by the person: the task, what it said and what it made are gone.`;
}

export class SuperPiRouter {
  readonly #config: AppConfig;
  readonly #engine: SuperPiEngine;
  readonly #models: Models;
  readonly #mind: Mind;
  readonly #machines: MachineRegistry;
  readonly #memory: MemoryManager;
  readonly #policy: SafetyPolicy;
  readonly #workers: WorkerManager;

  #harness: Harness | undefined;
  #root: Conversation | undefined;
  #queue: Promise<void> = Promise.resolve();
  #routedThisTurn = false;
  #activeScope = 'main';
  #activeProjectId: string | null = null;
  #activeUserMessageId: string | null = null;
  #activeUserText = '';
  #activeUserFiles: FileAttachment[] = [];

  constructor(options: {
    config: AppConfig;
    engine: SuperPiEngine;
    models: Models;
    mind: Mind;
    machines: MachineRegistry;
    memory: MemoryManager;
    policy: SafetyPolicy;
    workers: WorkerManager;
  }) {
    this.#config = options.config;
    this.#engine = options.engine;
    this.#models = options.models;
    this.#mind = options.mind;
    this.#machines = options.machines;
    this.#memory = options.memory;
    this.#policy = options.policy;
    this.#workers = options.workers;
    mkdirSync(join(this.#config.dataDir, 'router'), { recursive: true, mode: 0o700 });
  }

  async init(): Promise<void> {
    const tools = this.#buildTools();
    const registry = createRegistry();
    registry.install(
      defineExtension({
        name: 'superpi-router',
        tools,
        // Layer 2: living user profile section, always fresh from Memory
        sections: [section('profile', () => this.#memory.renderProfileSection())],
        hooks: [
          // Layer 4: ephemeral live standing appended to the latest user message, never stored in SQLite
          hook(GenerationTask, {
            beforeRequest: (request) => {
              const standing = this.#renderStanding();
              const at = request.messages.findLastIndex((m) => m.role === 'user');
              if (!standing || at < 0) return undefined;
              return {
                messages: request.messages.map((message, index) => {
                  if (index !== at || message.role !== 'user') return message;
                  const existing =
                    typeof message.content === 'string'
                      ? [{ type: 'text' as const, text: message.content }]
                      : message.content;
                  return {
                    ...message,
                    content: [...existing, { type: 'text' as const, text: `\n\n${standing}` }],
                  };
                }),
              };
            },
          }),
          // Layer 3: deterministic zero-LLM compaction once Router conversation exceeds 30k tokens
          hook(CompactionTask, {
            beforeCompact: () => ({ kind: 'summary' as const, summary: ROUTER_BOUND.summary }),
          }),
        ],
      }),
    );

    const dbPath = join(this.#config.dataDir, 'router', 'state.sqlite');
    this.#harness = await Harness.open(
      await openNodeSqliteStorage(dbPath),
      { models: this.#models, registry },
      CONTEXT,
    );

    const contextWindow = this.#models.getModel(this.#mind.provider, this.#mind.modelId)?.contextWindow ?? 0;
    const compaction =
      contextWindow > ROUTER_BOUND.tokens
        ? {
            reserveTokens: contextWindow - ROUTER_BOUND.tokens,
            keepRecentTokens: ROUTER_BOUND.keep,
            backgroundTokens: 0,
          }
        : undefined;

    const agent = {
      model: { provider: this.#mind.provider, modelId: this.#mind.modelId },
      thinkingLevel: this.#mind.thinking,
      instructions: ROUTER_SYSTEM_PROMPT,
      tools,
      ...(compaction ? { compaction } : {}),
    };
    this.#root = await this.#harness.root(CONTEXT, { agent });
    await this.#root.configure(agent, CONTEXT);
    this.#harness.resume();
  }

  /** Serializes inbound user Router turns so decisions never race. */
  handleUserMessage(text: string, projectId?: string | null, files: FileAttachment[] = []): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed && !files.length) return Promise.resolve();
    const effectiveText = trimmed || `发送了 ${files.length} 个文件：${files.map((f) => f.name).join('、')}`;
    const project = projectId ? this.#engine.getProject(projectId) : undefined;
    const scope = project ? `project:${project.id}` : 'main';
    const userMsg = this.#engine.addMessage({
      scope,
      role: 'user',
      kind: 'chat',
      text: effectiveText,
      ...(files.length ? { files } : {}),
    });
    const card = JSON.stringify({
      kind: 'user_message',
      message_id: userMsg.id,
      text: effectiveText,
      ...(files.length ? { files: files.map((f) => ({ name: f.name, size: f.size })) } : {}),
      ...(project ? { project: { id: project.id, name: project.name, folder: project.folder } } : {}),
    });
    return this.#enqueue(card, effectiveText, scope, project?.id ?? null, userMsg.id, files);
  }

  /**
   * Records a compact 1-line note of what a Worker delivered directly to the user,
   * using Pi Durable's `type: 'write'` submission — ZERO LLM calls, ZERO latency.
   */
  recordTicketNotice(
    ticket: Ticket,
    kind: 'result' | 'question' | 'failed',
    text: string,
    files?: readonly FileAttachment[],
  ): void {
    const root = this.#root;
    if (!root) return;
    const note = formatTicketNotice(ticket.id, kind, text, files);
    const requestId = `told:${ticket.id}:${Date.now()}:${Math.random().toString(36).slice(2, 6)}`;
    void root
      .submit(
        {
          type: 'write',
          requestId,
          entry: {
            kind: 'app.note',
            model: [{ role: 'user', content: note, timestamp: Date.now() }],
          },
        },
        CONTEXT,
      )
      .catch(() => {});
  }

  /** Zero-LLM note telling Router that a ticket was permanently removed by the user. */
  recordTicketRemoved(ticketId: string): void {
    const root = this.#root;
    if (!root) return;
    const note = formatTicketRemoved(ticketId);
    const requestId = `removed:${ticketId}:${Date.now()}`;
    void root
      .submit(
        {
          type: 'write',
          requestId,
          entry: {
            kind: 'app.note',
            model: [{ role: 'user', content: note, timestamp: Date.now() }],
          },
        },
        CONTEXT,
      )
      .catch(() => {});
  }

  #enqueue(
    prompt: string,
    rawUserText: string,
    scope = 'main',
    projectId: string | null = null,
    userMessageId: string | null = null,
    files: FileAttachment[] = [],
  ): Promise<void> {
    const next = this.#queue
      .then(() => this.#runTurn(prompt, rawUserText, scope, projectId, userMessageId, files))
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.#engine.addMessage({ scope, role: 'system', kind: 'problem', text: `Router error: ${msg}` });
      });
    this.#queue = next;
    return next;
  }

  async #runTurn(
    prompt: string,
    rawUserText: string,
    scope = 'main',
    projectId: string | null = null,
    userMessageId: string | null = null,
    files: FileAttachment[] = [],
  ): Promise<void> {
    if (!this.#root) throw new Error('Router not initialized.');
    const budget = this.#policy.checkBudget(this.#engine.getDailyUsage());
    if (!budget.allowed) {
      this.#engine.addMessage({ scope, role: 'system', kind: 'problem', text: budget.reason! });
      return;
    }

    this.#routedThisTurn = false;
    this.#activeScope = scope;
    this.#activeProjectId = projectId;
    this.#activeUserMessageId = userMessageId;
    this.#activeUserText = rawUserText;
    this.#activeUserFiles = files;
    this.#engine.emit({ type: 'activity', activity: { session: scope === 'main' ? 'router' : scope, working: true } });
    const usageBefore = this.#harness ? sumUsageState(await this.#harness.usage(CONTEXT)) : undefined;
    try {
      const sub = await this.#root.submit(
        {
          type: 'input',
          content: prompt,
          requestId: `router-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          whenBusy: 'followUp',
        },
        CONTEXT,
      );
      await sub.wait(CONTEXT);

      // Fallback: if the model replied with plain text instead of calling orchestrator_route, surface it cleanly
      if (!this.#routedThisTurn) {
        const { items } = await this.#root.entries({ order: 'descending' }, 6, undefined, CONTEXT);
        const last = items.find((e) => e.kind === 'pi.assistant') as
          | { model?: readonly { content?: unknown }[] }
          | undefined;
        const text = extractText(last?.model?.at(-1)?.content);
        if (text) {
          this.#engine.addMessage({ scope, role: 'assistant', kind: 'chat', text });
        }
      }
    } finally {
      if (this.#harness && usageBefore) {
        const usageAfter = sumUsageState(await this.#harness.usage(CONTEXT).catch(() => ({ models: {}, tools: {} })));
        const deltaCost = Math.max(0, usageAfter.costUsd - usageBefore.costUsd);
        const deltaIn = Math.max(0, usageAfter.inputTokens - usageBefore.inputTokens);
        const deltaOut = Math.max(0, usageAfter.outputTokens - usageBefore.outputTokens);
        if (deltaCost > 0 || deltaIn > 0 || deltaOut > 0) {
          this.#engine.recordUsage({ costUsd: deltaCost, inputTokens: deltaIn, outputTokens: deltaOut });
        }
      }
      this.#engine.emit({ type: 'activity', activity: { session: scope === 'main' ? 'router' : scope, working: false } });
    }
  }

  /**
   * Compact ephemeral standing snapshot for main chat (machine status + non-project active tickets + last 14 days ended, capped at 100 lines).
   */
  #renderStanding(): string {
    const allTickets = this.#engine.listTickets(300).filter((t) => t.projectId === null);
    const cutoff = new Date(Date.now() - LISTED_DAYS * 86_400_000).toISOString();
    const activeSet = new Set(['queued', 'working', 'waiting_human']);
    const active = allTickets.filter((t) => activeSet.has(t.status));
    const endedRecent = allTickets.filter((t) => !activeSet.has(t.status) && t.updatedAt >= cutoff);
    const room = Math.max(0, LISTED_MAX - active.length);
    const listed = [...active, ...endedRecent.slice(0, room)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const omitted = allTickets.length - listed.length;

    const places = this.#machines.places();
    const machineLines = places.map((p) => {
      const firstLine = p.found?.split('\n').find((l) => l.trim())?.trim();
      const folderBrief = p.folders?.length
        ? ` | folders: ${p.folders.map((f) => `${f.path}${f.note ? `(${f.note.slice(0, 30)})` : ''}`).join(', ')}`
        : '';
      return `- ${p.machine} (${p.primary ? 'primary, ' : ''}${p.online ? 'online' : 'offline'}${p.system ? `, ${p.system}` : ''}, cwd=${p.folder})${firstLine ? ` — ${firstLine.slice(0, 120)}` : ''}${folderBrief}`;
    });

    const taskLines = listed.length
      ? listed.map(
          (t) =>
            `- ${t.id} | ${t.status} | ${t.updatedAt.slice(0, 10)} | ${t.title.replace(/\s+/g, ' ')}` +
            (t.humanQuestion ? ` [WAITING: ${t.humanQuestion.slice(0, 80)}]` : ''),
        )
      : ['(no tasks yet)'];
    if (omitted > 0) {
      taskLines.push(`(${omitted} older tasks are not listed: find one with memory_search)`);
    }

    return [
      '<standing>',
      '<machines>',
      ...machineLines,
      '</machines>',
      '<tasks>',
      ...taskLines,
      '</tasks>',
      '</standing>',
    ].join('\n');
  }

  /** Pure orchestration & memory tools only — zero execution tools on Router. */
  #buildTools(): ToolRegistration[] {
    const orchestratorRoute = defineTool({
      name: 'orchestrator_route',
      description:
        'Decide how to handle the current user message in one atomic call: ' +
        '`answer` (no tools needed), `accept` (create a new Worker ticket for any web/file/shell/browser/research task), ' +
        '`attach` (send follow-up or answer to an existing ticket, resuming even if ended), `stop` (stop a running ticket), or `retry` (retry a failed/stopped ticket). ' +
        'A valid call ends your turn immediately.',
      parameters: obj({
        kind: str({ description: 'One of: answer | accept | attach | stop | retry' }),
        text: opt(str({ minLength: 1, maxLength: 20_000, description: 'answer: visible reply sent directly to the person.' })),
        title: opt(str({ minLength: 1, maxLength: 120, description: 'accept: concise task label.' })),
        machine: opt(
          str({
            minLength: 1,
            maxLength: 64,
            description: 'accept: optional machine name from <machines> when the person explicitly targets a specific device.',
          }),
        ),
        acknowledgement: opt(
          str({
            minLength: 1,
            maxLength: 500,
            description: 'accept / attach / stop / retry: brief 1-sentence acknowledgement sent to the person immediately.',
          }),
        ),
        ticket_id: opt(str({ minLength: 1, maxLength: 64, description: 'attach / stop / retry: target ticket ID.' })),
        references: opt(
          arr(str({ minLength: 1, maxLength: 64 }), {
            description: 'accept: earlier ticket IDs whose findings/files this new task builds on.',
          }),
        ),
        note: opt(
          str({
            maxLength: 600,
            description: 'accept / attach / retry: optional short routing context or user constraint (never implementation plans).',
          }),
        ),
      }),
      execute: async ({ kind, text, title, machine, acknowledgement, ticket_id, references, note }) => {
        const routeKind = kind.trim();
        if (routeKind === 'answer') {
          const reply = text?.trim();
          if (!reply) {
            return { output: [{ type: 'text', text: 'Refused: kind="answer" requires non-empty text.' }], isError: true };
          }
          this.#engine.addMessage({
            scope: this.#activeScope,
            role: 'assistant',
            kind: 'chat',
            replyTo: this.#activeUserMessageId,
            text: reply,
          });
          this.#routedThisTurn = true;
          return { output: [{ type: 'text', text: 'Answered user.' }], control: { terminate: true } };
        }

        if (routeKind === 'accept') {
          const cleanTitle = title?.trim();
          const cleanAck = acknowledgement?.trim();
          if (!cleanTitle) {
            return { output: [{ type: 'text', text: 'Refused: kind="accept" requires title.' }], isError: true };
          }
          if (!cleanAck) {
            return {
              output: [{ type: 'text', text: 'Refused: kind="accept" requires a brief 1-sentence acknowledgement.' }],
              isError: true,
            };
          }
          const refIds = [...new Set((references ?? []).map((id) => id.trim()).filter(Boolean))];
          for (const refId of refIds) {
            if (!this.#engine.getTicket(refId)) {
              return { output: [{ type: 'text', text: `Refused: referenced ticket "${refId}" does not exist.` }], isError: true };
            }
          }
          const project = this.#activeProjectId ? this.#engine.getProject(this.#activeProjectId) : undefined;
          const requestedMachine = machine?.trim();
          const chosenPlace = requestedMachine
            ? this.#machines.places().find((p) => p.machine === requestedMachine)
            : this.#machines.main;
          if (requestedMachine && !chosenPlace) {
            return {
              output: [
                {
                  type: 'text',
                  text: `Refused: machine "${requestedMachine}" not found. Available: ${this.#machines.places().map((p) => p.machine).join(', ')}.`,
                },
              ],
              isError: true,
            };
          }
          const targetMachine = chosenPlace!.machine;
          const folder = project ? project.folder : chosenPlace!.folder;
          const ticket = this.#engine.createTicket({
            title: cleanTitle,
            prompt: this.#activeUserText,
            projectId: project?.id ?? null,
            parentIds: refIds,
            originMessageId: this.#activeUserMessageId,
            machine: targetMachine,
            folder,
          });
          this.#engine.addMessage({
            scope: ticket.id,
            role: 'user',
            kind: 'chat',
            ticketId: ticket.id,
            replyTo: this.#activeUserMessageId,
            text: this.#activeUserText,
            ...(this.#activeUserFiles.length ? { files: this.#activeUserFiles } : {}),
          });
          this.#engine.addMessage({
            scope: this.#activeScope,
            role: 'assistant',
            kind: 'ack',
            ticketId: ticket.id,
            replyTo: this.#activeUserMessageId,
            text: cleanAck,
          });
          void this.#workers.launch(ticket.id, {
            ...(note?.trim() ? { note: note.trim() } : {}),
            ...(this.#activeUserFiles.length ? { files: this.#activeUserFiles } : {}),
            replyToMessageId: this.#activeUserMessageId,
            direct: false,
          });
          this.#routedThisTurn = true;
          return {
            output: [{ type: 'text', text: JSON.stringify({ decision: 'accept', ticket_id: ticket.id, title: ticket.title }) }],
            control: { terminate: true },
          };
        }

        if (routeKind === 'attach') {
          const targetId = ticket_id?.trim();
          const ticket = targetId ? this.#engine.getTicket(targetId) : undefined;
          if (!ticket) {
            return { output: [{ type: 'text', text: `Refused: ticket "${targetId ?? ''}" not found.` }], isError: true };
          }
          const cleanAck = acknowledgement?.trim();
          if (!cleanAck) {
            return {
              output: [
                {
                  type: 'text',
                  text: 'Refused: kind="attach" requires a brief 1-sentence acknowledgement naming the task it attached to.',
                },
              ],
              isError: true,
            };
          }
          this.#engine.addMessage({
            scope: ticket.id,
            role: 'user',
            kind: 'chat',
            ticketId: ticket.id,
            replyTo: this.#activeUserMessageId,
            text: this.#activeUserText,
            ...(this.#activeUserFiles.length ? { files: this.#activeUserFiles } : {}),
          });
          this.#engine.addMessage({
            scope: this.#activeScope,
            role: 'assistant',
            kind: 'ack',
            ticketId: ticket.id,
            replyTo: this.#activeUserMessageId,
            text: cleanAck,
          });
          void this.#workers.launch(ticket.id, {
            followUp: this.#activeUserText,
            ...(note?.trim() ? { note: note.trim() } : {}),
            ...(this.#activeUserFiles.length ? { files: this.#activeUserFiles } : {}),
            replyToMessageId: this.#activeUserMessageId,
            direct: false,
          });
          this.#routedThisTurn = true;
          return {
            output: [{ type: 'text', text: JSON.stringify({ decision: 'attach', ticket_id: ticket.id }) }],
            control: { terminate: true },
          };
        }

        if (routeKind === 'stop') {
          const targetId = ticket_id?.trim();
          const ticket = targetId ? this.#engine.getTicket(targetId) : undefined;
          if (!ticket) {
            return { output: [{ type: 'text', text: `Refused: ticket "${targetId ?? ''}" not found.` }], isError: true };
          }
          await this.#workers.stop(ticket.id);
          const cleanAck = acknowledgement?.trim() || `已停止任务「${ticket.title}」。`;
          this.#engine.addMessage({
            scope: this.#activeScope,
            role: 'assistant',
            kind: 'ack',
            ticketId: ticket.id,
            replyTo: this.#activeUserMessageId,
            text: cleanAck,
          });
          this.#routedThisTurn = true;
          return {
            output: [{ type: 'text', text: JSON.stringify({ decision: 'stop', ticket_id: ticket.id }) }],
            control: { terminate: true },
          };
        }

        if (routeKind === 'retry') {
          const targetId = ticket_id?.trim();
          const ticket = targetId ? this.#engine.getTicket(targetId) : undefined;
          if (!ticket) {
            return { output: [{ type: 'text', text: `Refused: ticket "${targetId ?? ''}" not found.` }], isError: true };
          }
          const cleanAck = acknowledgement?.trim() || `正在重试任务「${ticket.title}」。`;
          this.#engine.addMessage({
            scope: this.#activeScope,
            role: 'assistant',
            kind: 'ack',
            ticketId: ticket.id,
            replyTo: this.#activeUserMessageId,
            text: cleanAck,
          });
          const retryMsg = this.#activeUserText || 'Please retry this task from where it stopped.';
          this.#engine.addMessage({
            scope: ticket.id,
            role: 'user',
            kind: 'chat',
            ticketId: ticket.id,
            replyTo: this.#activeUserMessageId,
            text: retryMsg,
          });
          void this.#workers.launch(ticket.id, {
            followUp: retryMsg,
            ...(note?.trim() ? { note: note.trim() } : {}),
            replyToMessageId: this.#activeUserMessageId,
            direct: false,
          });
          this.#routedThisTurn = true;
          return {
            output: [{ type: 'text', text: JSON.stringify({ decision: 'retry', ticket_id: ticket.id }) }],
            control: { terminate: true },
          };
        }

        return {
          output: [{ type: 'text', text: `Refused: unsupported kind "${routeKind}". Use answer, accept, attach, stop, or retry.` }],
          isError: true,
        };
      },
    }) as ToolRegistration;

    const readTicket = defineTool({
      name: 'read_ticket',
      description: 'Read full details, status, latest result, and memory record of a specific Ticket before routing.',
      parameters: obj({ ticket_id: str({ minLength: 1, maxLength: 64 }) }),
      replay: 'safe',
      execute: async ({ ticket_id }) => {
        const ticket = this.#engine.getTicket(ticket_id);
        if (!ticket || (this.#activeProjectId === null && ticket.projectId !== null)) {
          return { output: [{ type: 'text', text: `Ticket ${ticket_id} not found.` }], isError: true };
        }
        const mem = this.#memory.store.getRecord(ticket.id);
        const { projectId: _omitProject, ...cleanTicket } = ticket;
        return { output: [{ type: 'text', text: JSON.stringify({ ticket: cleanTicket, memoryRecord: mem?.record ?? null }, null, 2) }] };
      },
    }) as ToolRegistration;

    const memoryNote = defineTool({
      name: 'memory_note',
      description: 'Save an explicit fact, preference, or instruction the user asked you to remember long-term.',
      parameters: obj({ text: str({ minLength: 1, maxLength: 2000 }) }),
      execute: async ({ text }) => {
        const note = this.#memory.addNote(text);
        return { output: [{ type: 'text', text: `Saved memory note #${note.id}.` }] };
      },
    }) as ToolRegistration;

    const memorySearch = defineTool({
      name: 'memory_search',
      description: 'Search past main-chat task memory records (especially older tasks not listed in <tasks>).',
      parameters: obj({ query: str({ minLength: 1, maxLength: 200 }), limit: opt(int({ minimum: 1, maximum: 20 })) }),
      replay: 'safe',
      execute: async ({ query, limit }) => {
        const hits = this.#memory.store.search(query, limit ?? 8, this.#activeProjectId);
        if (!hits.length) return { output: [{ type: 'text', text: 'No matching memories found.' }] };
        return {
          output: [
            {
              type: 'text',
              text: hits.map((h) => `[${h.record.ticketId}] ${h.record.title}\n${h.snippets.join('\n')}`).join('\n\n'),
            },
          ],
        };
      },
    }) as ToolRegistration;

    return [orchestratorRoute, readTicket, memoryNote, memorySearch];
  }

  async close(): Promise<void> {
    if (this.#harness) {
      await this.#harness.close(CONTEXT);
      this.#harness = undefined;
      this.#root = undefined;
    }
  }
}
