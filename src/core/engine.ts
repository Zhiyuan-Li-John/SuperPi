import { chmodSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ChatMessage, DailyUsage, FileAttachment, MessageKind, Project, RuntimeEvent, Ticket, TicketStatus } from './domain.ts';

type Listener = (event: RuntimeEvent) => void;

const todayUtc = () => new Date().toISOString().slice(0, 10);

/**
 * Minimalist single-user durable Engine backed by one SQLite database (`engine.sqlite`).
 * Owns all writes to Projects, Tickets, ChatMessages, and DailyUsage, and broadcasts
 * real-time events to SSE subscribers and background workers.
 */
export class SuperPiEngine {
  readonly #db: DatabaseSync;
  readonly #listeners = new Set<Listener>();

  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(dbPath);
    try {
      chmodSync(dbPath, 0o600);
    } catch {
      // Ignore on filesystems without POSIX chmod
    }
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        folder TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        prompt TEXT NOT NULL,
        status TEXT NOT NULL,
        project_id TEXT,
        parent_ids TEXT NOT NULL DEFAULT '[]',
        machine TEXT NOT NULL,
        folder TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        human_question TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tickets_updated ON tickets(updated_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        ticket_id TEXT,
        text TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_scope ON messages(scope, created_at ASC);

      CREATE TABLE IF NOT EXISTS usage_daily (
        day TEXT PRIMARY KEY,
        cost_usd REAL NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0
      );
    `);

    this.#ensureColumn('messages', 'reply_to', 'TEXT');
    this.#ensureColumn('messages', 'files_json', 'TEXT');
    this.#ensureColumn('tickets', 'origin_message_id', 'TEXT');
  }

  #ensureColumn(table: string, column: string, type: string): void {
    const cols = this.#db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === column)) {
      this.#db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }

  close(): void {
    this.#db.close();
  }

  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  emit(event: RuntimeEvent): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch {
        // Never let a broken UI subscriber stall the engine
      }
    }
  }

  // --- Projects ---

  createProject(input: { name: string; description?: string; folder: string }): Project {
    const name = input.name.trim();
    if (!name || name.length > 60) throw new Error('Project name must be 1-60 characters.');
    const now = new Date().toISOString();
    const project: Project = {
      id: randomUUID().replaceAll('-', '').slice(0, 12),
      name,
      description: (input.description ?? '').trim(),
      folder: input.folder,
      summary: '',
      createdAt: now,
      updatedAt: now,
    };
    this.#db
      .prepare(
        `INSERT INTO projects (id, name, description, folder, summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(project.id, project.name, project.description, project.folder, project.summary, project.createdAt, project.updatedAt);
    this.emit({ type: 'project', project });
    return project;
  }

  getProject(idOrName: string): Project | undefined {
    const row = this.#db
      .prepare('SELECT * FROM projects WHERE id = ? OR lower(name) = lower(?)')
      .get(idOrName, idOrName) as Record<string, unknown> | undefined;
    return row ? this.#mapProject(row) : undefined;
  }

  listProjects(): Project[] {
    const rows = this.#db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all() as Record<string, unknown>[];
    return rows.map((r) => this.#mapProject(r));
  }

  updateProject(id: string, patch: { description?: string; summary?: string }): Project | undefined {
    const existing = this.getProject(id);
    if (!existing) return undefined;
    const updated: Project = {
      ...existing,
      description: patch.description !== undefined ? patch.description : existing.description,
      summary: patch.summary !== undefined ? patch.summary : existing.summary,
      updatedAt: new Date().toISOString(),
    };
    this.#db
      .prepare('UPDATE projects SET description = ?, summary = ?, updated_at = ? WHERE id = ?')
      .run(updated.description, updated.summary, updated.updatedAt, updated.id);
    this.emit({ type: 'project', project: updated });
    return updated;
  }

  deleteProject(id: string): boolean {
    const existing = this.getProject(id);
    if (!existing) return false;
    this.#db.prepare('DELETE FROM messages WHERE scope = ?').run(`project:${existing.id}`);
    this.#db.prepare('UPDATE tickets SET project_id = NULL WHERE project_id = ?').run(existing.id);
    this.#db.prepare('DELETE FROM projects WHERE id = ?').run(existing.id);
    this.emit({ type: 'project_deleted', id: existing.id });
    return true;
  }

  // --- Tickets ---

  createTicket(input: {
    title: string;
    prompt: string;
    projectId?: string | null;
    parentIds?: string[];
    originMessageId?: string | null;
    machine: string;
    folder: string;
  }): Ticket {
    const now = new Date().toISOString();
    const ticket: Ticket = {
      id: randomUUID().replaceAll('-', '').slice(0, 12),
      title: input.title.trim().slice(0, 120) || 'Untitled Task',
      prompt: input.prompt.trim(),
      status: 'queued',
      projectId: input.projectId ?? null,
      parentIds: input.parentIds ?? [],
      originMessageId: input.originMessageId ?? null,
      machine: input.machine,
      folder: input.folder,
      summary: '',
      humanQuestion: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.#db
      .prepare(
        `INSERT INTO tickets
         (id, title, prompt, status, project_id, parent_ids, origin_message_id, machine, folder, summary, human_question, error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ticket.id,
        ticket.title,
        ticket.prompt,
        ticket.status,
        ticket.projectId,
        JSON.stringify(ticket.parentIds),
        ticket.originMessageId,
        ticket.machine,
        ticket.folder,
        ticket.summary,
        ticket.humanQuestion,
        ticket.error,
        ticket.createdAt,
        ticket.updatedAt,
      );
    this.emit({ type: 'ticket', ticket });
    return ticket;
  }

  getTicket(id: string): Ticket | undefined {
    const row = this.#db.prepare('SELECT * FROM tickets WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.#mapTicket(row) : undefined;
  }

  listTickets(limit = 100): Ticket[] {
    const rows = this.#db
      .prepare('SELECT * FROM tickets ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map((r) => this.#mapTicket(r));
  }

  listActiveTickets(): Ticket[] {
    const rows = this.#db
      .prepare("SELECT * FROM tickets WHERE status IN ('queued', 'working', 'waiting_human') ORDER BY created_at ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.#mapTicket(r));
  }

  updateTicket(
    id: string,
    patch: Partial<Pick<Ticket, 'status' | 'summary' | 'humanQuestion' | 'error' | 'title'>>,
  ): Ticket | undefined {
    const existing = this.getTicket(id);
    if (!existing) return undefined;
    const updated: Ticket = {
      ...existing,
      status: (patch.status ?? existing.status) as TicketStatus,
      title: patch.title ?? existing.title,
      summary: patch.summary !== undefined ? patch.summary : existing.summary,
      humanQuestion: patch.humanQuestion !== undefined ? patch.humanQuestion : existing.humanQuestion,
      error: patch.error !== undefined ? patch.error : existing.error,
      updatedAt: new Date().toISOString(),
    };
    this.#db
      .prepare(
        `UPDATE tickets
         SET title = ?, status = ?, summary = ?, human_question = ?, error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(updated.title, updated.status, updated.summary, updated.humanQuestion, updated.error, updated.updatedAt, updated.id);
    this.emit({ type: 'ticket', ticket: updated });
    return updated;
  }

  deleteTicket(id: string): boolean {
    const existing = this.getTicket(id);
    if (!existing) return false;
    const linked = this.#db
      .prepare('SELECT id, reply_to FROM messages WHERE scope = ? OR ticket_id = ?')
      .all(existing.id, existing.id) as { id: string; reply_to: string | null }[];
    const candidateOriginIds = [
      ...new Set([
        ...(existing.originMessageId ? [existing.originMessageId] : []),
        ...linked.map((r) => r.reply_to).filter((v): v is string => Boolean(v)),
      ]),
    ];
    const originIdsToDelete = candidateOriginIds.filter((msgId) => {
      const usedByOtherTicket = Boolean(
        this.#db
          .prepare('SELECT 1 FROM tickets WHERE origin_message_id = ? AND id != ? LIMIT 1')
          .get(msgId, existing.id),
      );
      if (usedByOtherTicket) return false;
      const usedByOtherMessage = Boolean(
        this.#db
          .prepare('SELECT 1 FROM messages WHERE reply_to = ? AND scope != ? AND (ticket_id IS NULL OR ticket_id != ?) LIMIT 1')
          .get(msgId, existing.id, existing.id),
      );
      return !usedByOtherMessage;
    });
    const deletedMessageIds = [...new Set([...linked.map((r) => r.id), ...originIdsToDelete])];

    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('DELETE FROM messages WHERE scope = ? OR ticket_id = ?').run(existing.id, existing.id);
      for (const msgId of originIdsToDelete) {
        this.#db.prepare('DELETE FROM messages WHERE id = ?').run(msgId);
      }
      this.#db.prepare('DELETE FROM tickets WHERE id = ?').run(existing.id);
      this.#db.exec('COMMIT');
    } catch (err) {
      this.#db.exec('ROLLBACK');
      throw err;
    }

    this.emit({ type: 'ticket_deleted', id: existing.id, deletedMessageIds });
    return true;
  }

  // --- Messages ---

  addMessage(input: {
    scope: string;
    role: 'user' | 'assistant' | 'system';
    kind: MessageKind;
    ticketId?: string | null;
    replyTo?: string | null;
    text: string;
    files?: FileAttachment[];
  }): ChatMessage {
    const files = input.files?.length ? input.files : undefined;
    const message: ChatMessage = {
      id: randomUUID().replaceAll('-', '').slice(0, 16),
      scope: input.scope,
      role: input.role,
      kind: input.kind,
      ticketId: input.ticketId ?? null,
      replyTo: input.replyTo ?? null,
      text: input.text,
      ...(files ? { files } : {}),
      createdAt: new Date().toISOString(),
    };
    this.#db
      .prepare(
        `INSERT INTO messages (id, scope, role, kind, ticket_id, reply_to, text, files_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.id,
        message.scope,
        message.role,
        message.kind,
        message.ticketId,
        message.replyTo,
        message.text,
        files ? JSON.stringify(files) : null,
        message.createdAt,
      );
    this.emit({ type: 'message', message });
    return message;
  }

  getMessage(id: string): ChatMessage | undefined {
    const row = this.#db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.#mapMessage(row) : undefined;
  }

  /**
   * Removes a single chat message from display without affecting any Ticket,
   * Worker SQLite transcript, Memory record, or execution-node files.
   */
  deleteMessage(id: string): ChatMessage | undefined {
    const existing = this.getMessage(id);
    if (!existing) return undefined;
    this.#db.prepare('DELETE FROM messages WHERE id = ?').run(existing.id);
    this.emit({ type: 'message_deleted', id: existing.id, scope: existing.scope });
    return existing;
  }

  listMessages(scope = 'main', limit = 200): ChatMessage[] {
    const rows = this.#db
      .prepare(
        `SELECT * FROM (
           SELECT rowid AS _rid, * FROM messages WHERE scope = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
         ) ORDER BY created_at ASC, _rid ASC`,
      )
      .all(scope, limit) as Record<string, unknown>[];
    return rows.map((r) => this.#mapMessage(r));
  }

  #mapMessage(r: Record<string, unknown>): ChatMessage {
    let files: FileAttachment[] | undefined;
    if (typeof r.files_json === 'string' && r.files_json) {
      try {
        const parsed = JSON.parse(r.files_json);
        if (Array.isArray(parsed) && parsed.length) files = parsed as FileAttachment[];
      } catch {
        files = undefined;
      }
    }
    return {
      id: String(r.id),
      scope: String(r.scope),
      role: String(r.role) as ChatMessage['role'],
      kind: String(r.kind) as MessageKind,
      ticketId: r.ticket_id == null ? null : String(r.ticket_id),
      replyTo: r.reply_to == null ? null : String(r.reply_to),
      text: String(r.text),
      ...(files ? { files } : {}),
      createdAt: String(r.created_at),
    };
  }

  // --- Daily Cost Usage ---

  getDailyUsage(day = todayUtc()): DailyUsage {
    const row = this.#db.prepare('SELECT * FROM usage_daily WHERE day = ?').get(day) as
      | { day: string; cost_usd: number; input_tokens: number; output_tokens: number }
      | undefined;
    return row
      ? { day: row.day, costUsd: row.cost_usd, inputTokens: row.input_tokens, outputTokens: row.output_tokens }
      : { day, costUsd: 0, inputTokens: 0, outputTokens: 0 };
  }

  recordUsage(delta: { costUsd?: number; inputTokens?: number; outputTokens?: number }, day = todayUtc()): DailyUsage {
    const c = delta.costUsd ?? 0;
    const i = delta.inputTokens ?? 0;
    const o = delta.outputTokens ?? 0;
    this.#db
      .prepare(
        `INSERT INTO usage_daily (day, cost_usd, input_tokens, output_tokens)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(day) DO UPDATE SET
           cost_usd = cost_usd + excluded.cost_usd,
           input_tokens = input_tokens + excluded.input_tokens,
           output_tokens = output_tokens + excluded.output_tokens`,
      )
      .run(day, c, i, o);
    const usage = this.getDailyUsage(day);
    this.emit({ type: 'usage', usage });
    return usage;
  }

  #mapProject(row: Record<string, unknown>): Project {
    return {
      id: String(row.id),
      name: String(row.name),
      description: String(row.description ?? ''),
      folder: String(row.folder),
      summary: String(row.summary ?? ''),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  #mapTicket(row: Record<string, unknown>): Ticket {
    let parentIds: string[] = [];
    try {
      const parsed = JSON.parse(String(row.parent_ids ?? '[]'));
      if (Array.isArray(parsed)) parentIds = parsed.map(String);
    } catch {
      parentIds = [];
    }
    return {
      id: String(row.id),
      title: String(row.title),
      prompt: String(row.prompt),
      status: String(row.status) as TicketStatus,
      projectId: row.project_id == null ? null : String(row.project_id),
      parentIds,
      originMessageId: row.origin_message_id == null ? null : String(row.origin_message_id),
      machine: String(row.machine),
      folder: String(row.folder),
      summary: String(row.summary ?? ''),
      humanQuestion: row.human_question == null ? null : String(row.human_question),
      error: row.error == null ? null : String(row.error),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }
}
