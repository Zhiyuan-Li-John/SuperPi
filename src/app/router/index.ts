import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context';
import type { Models } from '@earendil-works/pi-ai/models';
import {
  type Conversation,
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  section,
  type ToolRegistration,
  type UsageState,
} from '@earendil-works/pi-durable';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { int, obj, opt, str } from '@earendil-works/pi-schema';
import type { AppConfig, ModelChoice } from '../../config/env.ts';
import type { Ticket } from '../../core/domain.ts';
import type { SuperPiEngine } from '../../core/engine.ts';
import type { MemoryManager } from '../../core/memory/recall.ts';
import type { SafetyPolicy } from '../../core/policy.ts';
import type { ExecutionHost } from '../../env/protocol.ts';
import { createDeepSeekToolsClient } from '../llm/deepseek.ts';
import { createWebFetchTool } from '../tools/deepseek-fetch.ts';
import { createWebSearchTool } from '../tools/deepseek-search.ts';
import type { WorkerManager } from '../worker/index.ts';

const ROUTER_SYSTEM_PROMPT = `You are SuperPi, the user's single always-on personal SuperAgent assistant (the Router).
You are the ONLY front-door interface the user talks to. You have fast cloud search/fetch tools for quick lookups, and you orchestrate background Workers that run on the user's execution node (Mac mini) for files, bash/code, browser automation, OCR, or deep multi-step tasks.

How to handle every message:
1. Greetings, general knowledge, quick questions, or checking status of tickets/projects: answer directly and concisely using reply_user ALONE. Do NOT create a ticket.
2. Quick live information lookups (weather, news, stock/price check, quick factual/documentation queries): use web_search directly yourself and reply concisely via reply_user ALONE. Do NOT create a ticket for simple lookups.
   - Speed rule: web_search returns page content inline by default (content=true). Answer directly from the returned content whenever sufficient; call web_fetch ONLY when search content is empty, truncated, or missing key details (at most 1-2 pages).
3. Anything requiring the execution node or heavy work (reading/writing files, running bash/Docker commands, coding, Playwright browser automation, OCR on local files, or deep multi-step research): call create_ticket first, then in the next step call reply_user ALONE with a 1-sentence acknowledgement (kind="ack", ticket_id=...).
4. Follow-ups, corrections, or answers to a waiting_human question on an existing ticket: call attach_ticket with that ticket_id, then reply_user ALONE briefly.
5. Stopping a running ticket: call stop_ticket, then reply_user ALONE.
6. Remembering a personal preference/fact ("remember that..."): call memory_note, then confirm briefly via reply_user ALONE.
7. Managing long-running projects: call create_project or pass project_id when creating a ticket.
8. When you receive a [WORKER_REPORT] system notification: present the final result clearly and concisely in the user's language via reply_user ALONE (kind="result" or "problem"). Do NOT dump internal worker steps.
9. When you receive a [WORKER_NEEDS_HUMAN] notification: relay the exact question clearly via reply_user ALONE (kind="attention").

Calling reply_user alone immediately finishes your turn. Always reply in the user's language (default Chinese when they write Chinese). Never fabricate tool output.`;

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

export class SuperPiRouter {
  readonly #config: AppConfig;
  readonly #engine: SuperPiEngine;
  readonly #models: Models;
  readonly #model: ModelChoice;
  readonly #host: ExecutionHost;
  readonly #memory: MemoryManager;
  readonly #policy: SafetyPolicy;
  readonly #workers: WorkerManager;

  #harness: Harness | undefined;
  #root: Conversation | undefined;
  #queue: Promise<void> = Promise.resolve();
  #repliedThisTurn = false;
  #activeScope = 'main';
  #activeProjectId: string | null = null;

  constructor(options: {
    config: AppConfig;
    engine: SuperPiEngine;
    models: Models;
    model: ModelChoice;
    host: ExecutionHost;
    memory: MemoryManager;
    policy: SafetyPolicy;
    workers: WorkerManager;
  }) {
    this.#config = options.config;
    this.#engine = options.engine;
    this.#models = options.models;
    this.#model = options.model;
    this.#host = options.host;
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
        sections: [
          section('profile', () => this.#memory.renderProfileSection()),
          section('tasks', () => this.#memory.renderTasksSection(undefined)),
          section('live_state', () => this.#renderLiveState()),
        ],
      }),
    );

    const dbPath = join(this.#config.dataDir, 'router', 'state.sqlite');
    this.#harness = await Harness.open(
      await openNodeSqliteStorage(dbPath),
      { models: this.#models, registry },
      CONTEXT,
    );
    const agent = {
      model: this.#model,
      instructions: ROUTER_SYSTEM_PROMPT,
      tools,
    };
    this.#root = await this.#harness.root(CONTEXT, { agent });
    await this.#root.configure(agent, CONTEXT);
    this.#harness.resume();
  }

  /** Serializes inbound Router turns so user messages and worker reports never race. */
  handleUserMessage(text: string, projectId?: string | null): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return Promise.resolve();
    const project = projectId ? this.#engine.getProject(projectId) : undefined;
    const scope = project ? `project:${project.id}` : 'main';
    this.#engine.addMessage({ scope, role: 'user', kind: 'chat', text: trimmed });
    const prompt = project
      ? `[ACTIVE_PROJECT: ${project.id} (${project.name}), folder=${project.folder}]\n${trimmed}`
      : trimmed;
    return this.#enqueue(prompt, scope, project?.id ?? null);
  }

  notifyWorkerFinished(ticket: Ticket): void {
    const scope = ticket.projectId ? `project:${ticket.projectId}` : 'main';
    const payload =
      ticket.status === 'completed'
        ? `[WORKER_REPORT]\nTicket: ${ticket.id} (${ticket.title})\nStatus: completed\nResult:\n${ticket.summary}`
        : `[WORKER_REPORT]\nTicket: ${ticket.id} (${ticket.title})\nStatus: ${ticket.status}\nError:\n${ticket.error || ticket.summary}`;
    void this.#enqueue(payload, scope, ticket.projectId);
  }

  notifyWorkerNeedsHuman(ticket: Ticket, question: string): void {
    const scope = ticket.projectId ? `project:${ticket.projectId}` : 'main';
    const payload = `[WORKER_NEEDS_HUMAN]\nTicket: ${ticket.id} (${ticket.title})\nQuestion:\n${question}`;
    void this.#enqueue(payload, scope, ticket.projectId);
  }

  #enqueue(prompt: string, scope = 'main', projectId: string | null = null): Promise<void> {
    const next = this.#queue.then(() => this.#runTurn(prompt, scope, projectId)).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      this.#engine.addMessage({ scope, role: 'system', kind: 'problem', text: `Router error: ${msg}` });
    });
    this.#queue = next;
    return next;
  }

  async #runTurn(prompt: string, scope = 'main', projectId: string | null = null): Promise<void> {
    if (!this.#root) throw new Error('Router not initialized.');
    const budget = this.#policy.checkBudget(this.#engine.getDailyUsage());
    if (!budget.allowed) {
      this.#engine.addMessage({ scope, role: 'system', kind: 'problem', text: budget.reason! });
      return;
    }

    this.#repliedThisTurn = false;
    this.#activeScope = scope;
    this.#activeProjectId = projectId;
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

      // Fallback: if the model replied with plain text instead of calling reply_user, surface it cleanly
      if (!this.#repliedThisTurn) {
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

  #renderLiveState(): string {
    const tickets = this.#engine.listTickets(15);
    const projects = this.#engine.listProjects();
    const lines = [
      '## Current System State',
      `Execution node: ${this.#host.machineName} (mode=${this.#host.mode}, defaultWorkDir=${this.#host.defaultWorkDir})`,
      '',
      '### Projects',
      ...(projects.length
        ? projects.map((p) => `- [${p.id}] ${p.name} (folder: ${p.folder})${p.description ? `: ${p.description.slice(0, 120)}` : ''}`)
        : ['(none)']),
      '',
      '### Recent Tickets',
      ...(tickets.length
        ? tickets.map(
            (t) =>
              `- [${t.id}] (${t.status}) ${t.title}${t.projectId ? ` [project:${t.projectId}]` : ''}${t.humanQuestion ? ` | WAITING_HUMAN: ${t.humanQuestion}` : ''}`,
          )
        : ['(none)']),
    ];
    return lines.join('\n');
  }

  #buildTools(): ToolRegistration[] {
    const replyUser = defineTool({
      name: 'reply_user',
      description: 'Send a visible message to the user in the main chat stream.',
      parameters: obj({
        text: str({ minLength: 1, maxLength: 20_000 }),
        kind: opt(str({ description: 'chat | ack | result | problem | attention (default chat)' })),
        ticket_id: opt(str()),
      }),
      execute: async ({ text, kind, ticket_id }) => {
        const validKinds = new Set(['chat', 'ack', 'result', 'problem', 'attention']);
        const msgKind = (kind && validKinds.has(kind) ? kind : 'chat') as 'chat' | 'ack' | 'result' | 'problem' | 'attention';
        this.#engine.addMessage({
          scope: this.#activeScope,
          role: 'assistant',
          kind: msgKind,
          ticketId: ticket_id ?? null,
          text,
        });
        this.#repliedThisTurn = true;
        return {
          output: [{ type: 'text', text: 'Sent to user.' }],
          control: { terminate: true },
        };
      },
    }) as ToolRegistration;

    const createTicket = defineTool({
      name: 'create_ticket',
      description: 'Create and launch a new background Worker Ticket on the execution node.',
      parameters: obj({
        title: str({ minLength: 1, maxLength: 120, description: 'Short task title.' }),
        prompt: str({ minLength: 1, maxLength: 20_000, description: 'Complete instructions / original user request for the Worker.' }),
        project_id: opt(str({ description: 'Optional Project ID or name if this task belongs to a project.' })),
      }),
      execute: async ({ title, prompt, project_id }) => {
        const effectiveProjectId = project_id || this.#activeProjectId || undefined;
        const project = effectiveProjectId ? this.#engine.getProject(effectiveProjectId) : undefined;
        const folder = project ? project.folder : this.#host.defaultWorkDir;
        const ticket = this.#engine.createTicket({
          title,
          prompt,
          projectId: project?.id ?? null,
          machine: this.#host.machineName,
          folder,
        });
        this.#engine.addMessage({ scope: ticket.id, role: 'user', kind: 'chat', ticketId: ticket.id, text: prompt });
        void this.#workers.launch(ticket.id);
        return { output: [{ type: 'text', text: JSON.stringify({ ticket_id: ticket.id, status: ticket.status, machine: ticket.machine }) }] };
      },
    }) as ToolRegistration;

    const attachTicket = defineTool({
      name: 'attach_ticket',
      description: 'Send a follow-up message or human answer to an existing Ticket (resumes it if waiting or completed).',
      parameters: obj({
        ticket_id: str({ minLength: 1, maxLength: 64 }),
        message: str({ minLength: 1, maxLength: 10_000 }),
      }),
      execute: async ({ ticket_id, message }) => {
        const ticket = this.#engine.getTicket(ticket_id);
        if (!ticket) return { output: [{ type: 'text', text: `Ticket ${ticket_id} not found.` }], isError: true };
        this.#engine.addMessage({ scope: ticket.id, role: 'user', kind: 'chat', ticketId: ticket.id, text: message });
        void this.#workers.launch(ticket.id, message);
        return { output: [{ type: 'text', text: `Delivered follow-up to ticket ${ticket.id}.` }] };
      },
    }) as ToolRegistration;

    const stopTicket = defineTool({
      name: 'stop_ticket',
      description: 'Stop a running or queued Ticket.',
      parameters: obj({ ticket_id: str({ minLength: 1, maxLength: 64 }) }),
      execute: async ({ ticket_id }) => {
        const ticket = this.#engine.getTicket(ticket_id);
        if (!ticket) return { output: [{ type: 'text', text: `Ticket ${ticket_id} not found.` }], isError: true };
        await this.#workers.stop(ticket.id);
        return { output: [{ type: 'text', text: `Stopped ticket ${ticket.id}.` }] };
      },
    }) as ToolRegistration;

    const readTicket = defineTool({
      name: 'read_ticket',
      description: 'Read full details, status, and summary/memory record of a specific Ticket.',
      parameters: obj({ ticket_id: str({ minLength: 1, maxLength: 64 }) }),
      replay: 'safe',
      execute: async ({ ticket_id }) => {
        const ticket = this.#engine.getTicket(ticket_id);
        if (!ticket) return { output: [{ type: 'text', text: `Ticket ${ticket_id} not found.` }], isError: true };
        const mem = this.#memory.store.getRecord(ticket.id);
        return { output: [{ type: 'text', text: JSON.stringify({ ticket, memoryRecord: mem?.record ?? null }, null, 2) }] };
      },
    }) as ToolRegistration;

    const createProject = defineTool({
      name: 'create_project',
      description: 'Create a long-running Project with a dedicated workspace folder on the execution node.',
      parameters: obj({
        name: str({ minLength: 1, maxLength: 60 }),
        description: opt(str({ maxLength: 4000 })),
      }),
      execute: async ({ name, description }) => {
        const safe = name.trim().replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '-');
        const folder = `${this.#host.defaultWorkDir.replace(/\/$/, '')}/projects/${safe}`;
        const project = this.#engine.createProject({ name, description, folder });
        return { output: [{ type: 'text', text: JSON.stringify(project) }] };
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
      description: 'Search past task memory records across all projects.',
      parameters: obj({ query: str({ minLength: 1, maxLength: 200 }), limit: opt(int({ minimum: 1, maximum: 20 })) }),
      replay: 'safe',
      execute: async ({ query, limit }) => {
        const hits = this.#memory.store.search(query, limit ?? 8);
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

    const cloudTools: ToolRegistration[] = [];
    if (this.#config.deepseekApiKey) {
      const dsClient = createDeepSeekToolsClient({ apiKey: this.#config.deepseekApiKey });
      cloudTools.push(createWebSearchTool(dsClient), createWebFetchTool(dsClient));
    }

    return [replyUser, ...cloudTools, createTicket, attachTicket, stopTicket, readTicket, createProject, memoryNote, memorySearch];
  }

  async close(): Promise<void> {
    if (this.#harness) {
      await this.#harness.close(CONTEXT).catch(() => {});
      this.#harness = undefined;
      this.#root = undefined;
    }
  }
}
