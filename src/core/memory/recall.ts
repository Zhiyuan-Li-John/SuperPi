import { contentText } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import type { Mind } from '../../app/llm/registry.ts';
import { fill, MEMORY_PROMPTS } from '../../app/prompts.ts';
import type { Ticket } from '../domain.ts';
import { MemoryStore } from './sqlite.ts';

/** UTF-8 byte caps matching super_pi's memory keeper limits. */
const LIMITS = {
  record: 16_000,
  person: 2_000,
  profile: 4_000,
  lineChars: 200,
  referenceChars: 6_000,
} as const;

function redact(text: string): string {
  return text
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._-]{16,})\b/g, '[REDACTED]')
    .replace(/([?&](?:token|key|api_key|secret|password|sig)=)[^&\s]+/gi, '$1[REDACTED]');
}

function parseJsonObject(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenced ? fenced[1]!.trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    const match = candidate.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        const parsed = JSON.parse(match[0]);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function trimUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  let end = text.length;
  while (end > 0 && Buffer.byteLength(text.slice(0, end), 'utf8') > maxBytes) {
    end = Math.floor(end * 0.9);
  }
  return text.slice(0, end).trimEnd();
}

/**
 * Two-phase Codex v2 memory recall & consolidation manager (aligned with super_pi 2febce0):
 * - Renders stable, prompt-cache-friendly sections (`memory/read` + `profile`).
 * - Never dumps a churning full task list into Worker system prompts; Workers use
 *   first-message `references` + `memory_search` + `read_ticket` on demand.
 * - Uses strict Codex v2 extraction and 3-section conservative profile consolidation.
 */
export class MemoryManager {
  readonly store: MemoryStore;
  readonly #models: Models;
  readonly #mind: Mind;
  readonly #onChanged?: () => void;
  #consolidating = false;

  constructor(options: { path: string; models: Models; mind: Mind; onChanged?: () => void }) {
    this.store = new MemoryStore(options.path);
    this.#models = options.models;
    this.#mind = options.mind;
    this.#onChanged = options.onChanged;
  }

  close(): void {
    this.store.close();
  }

  /** Static memory usage guide (shared identically across every Worker for KV cache hits). */
  renderUsageSection(): string {
    return MEMORY_PROMPTS.read;
  }

  /** Living user profile plus unmerged user notes (changes rarely). */
  renderProfileSection(): string {
    const profile = this.store.getProfile()?.text.trim();
    const unmergedNotes = this.store.listNotes(true);
    return [
      profile || '(nothing is known about the person yet)',
      ...(unmergedNotes.length
        ? [
            '',
            'Notes of the person that are not merged into the profile yet, which hold as well:',
            ...unmergedNotes.map((n) => `- ${n.text.replace(/\s+/g, ' ')}`),
          ]
        : []),
    ].join('\n');
  }

  /** Formats a referenced earlier ticket for inclusion in a new Worker's first message. */
  formatReference(ticket: Ticket) {
    const rec = this.store.getRecord(ticket.id);
    const body = rec?.record ?? '';
    return {
      ticket_id: ticket.id,
      title: ticket.title,
      status: ticket.status,
      machine: ticket.machine,
      folder: ticket.folder,
      ...(body
        ? {
            record: body.length > LIMITS.referenceChars ? `${body.slice(0, LIMITS.referenceChars)}…` : body,
            ...(body.length > LIMITS.referenceChars ? { record_chars: body.length } : {}),
          }
        : {
            record: null,
            note: 'Memory holds no record of this task yet; call read_ticket for its final summary.',
          }),
    };
  }

  addNote(text: string): { id: number; text: string } {
    const note = this.store.addNote(text);
    this.#onChanged?.();
    void this.consolidate().catch(() => {});
    return { id: note.id, text: note.text };
  }

  forgetTicket(ticketId: string): void {
    if (this.store.deleteRecord(ticketId)) {
      this.#onChanged?.();
    }
  }

  async #ask(system: string, input: string): Promise<string> {
    const model = this.#models.getModel(this.#mind.provider, this.#mind.modelId);
    if (!model) throw new Error(`Memory model ${this.#mind.provider}/${this.#mind.modelId} not found`);
    const res = await this.#models.completeSimple(
      model,
      {
        systemPrompt: system,
        messages: [{ role: 'user', content: input, timestamp: Date.now() }],
      },
      this.#mind.thinking === 'off' ? {} : { reasoning: this.#mind.thinking },
    );
    if (res.stopReason === 'error' || res.stopReason === 'aborted') {
      throw new Error(res.errorMessage || 'Memory model returned no answer');
    }
    return contentText(res.content);
  }

  /** Phase 1: Extract structured task record + line + strict person observations when a ticket rests. */
  async memorizeTicket(ticket: Ticket, transcriptExcerpt: string): Promise<void> {
    const fallbackLine = (ticket.summary || ticket.prompt).replace(/\s+/g, ' ').slice(0, LIMITS.lineChars);
    if (!transcriptExcerpt.trim()) {
      this.store.saveRecord({
        ticketId: ticket.id,
        projectId: ticket.projectId,
        title: ticket.title,
        status: ticket.status,
        line: fallbackLine,
        record: redact(ticket.summary || ticket.prompt),
        person: '',
        updatedAt: new Date().toISOString(),
      });
      this.#onChanged?.();
      return;
    }

    try {
      const promptInput = fill(MEMORY_PROMPTS.extractInput, {
        ticket_id: ticket.id,
        title: ticket.title,
        state: ticket.status,
        machine: ticket.machine || '(none)',
        folder: ticket.folder || '(none)',
        created: ticket.createdAt,
        updated: ticket.updatedAt,
        conversation: transcriptExcerpt.slice(-16_000),
      });
      const raw = await this.#ask(MEMORY_PROMPTS.extract, promptInput);
      const parsed = parseJsonObject(raw) ?? {};
      const field = (key: string) => (typeof parsed[key] === 'string' ? redact((parsed[key] as string).trim()) : '');
      const line = field('line').replace(/\s+/g, ' ').slice(0, LIMITS.lineChars) || fallbackLine;
      const record = trimUtf8(field('record') || redact(ticket.summary || ticket.prompt), LIMITS.record);
      const person = trimUtf8(field('person'), LIMITS.person);

      this.store.saveRecord({
        ticketId: ticket.id,
        projectId: ticket.projectId,
        title: ticket.title,
        status: ticket.status,
        line,
        record,
        person,
        updatedAt: new Date().toISOString(),
      });
      this.#onChanged?.();
      if (person) void this.consolidate().catch(() => {});
    } catch {
      this.store.saveRecord({
        ticketId: ticket.id,
        projectId: ticket.projectId,
        title: ticket.title,
        status: ticket.status,
        line: fallbackLine,
        record: redact(ticket.summary || ticket.prompt),
        person: '',
        updatedAt: new Date().toISOString(),
      });
      this.#onChanged?.();
    }
  }

  /** Phase 2: Conservatively merge unmerged notes and task person-observations into the 3-section profile. */
  async consolidate(): Promise<void> {
    if (this.#consolidating) return;
    const pending = this.store.pendingConsolidation();
    if (!pending.notes.length && !pending.observations.length) return;
    this.#consolidating = true;
    try {
      const current = this.store.getProfile()?.text.trim() || '(empty)';
      const notesText = pending.notes.map((n) => `- ${n.text.replace(/\s+/g, ' ')}`).join('\n') || '(none)';
      const obsText =
        pending.observations
          .map((o) => `### ${o.title} (${o.updatedAt.slice(0, 10)}, ticket ${o.ticketId})\n${o.person}`)
          .join('\n\n') || '(none)';

      const system = fill(MEMORY_PROMPTS.merge, { limit: String(LIMITS.profile) });
      const input = fill(MEMORY_PROMPTS.mergeInput, {
        profile: current,
        notes: notesText,
        observations: obsText,
      });
      const raw = await this.#ask(system, input);
      const parsed = parseJsonObject(raw);
      const profile =
        typeof parsed?.profile === 'string' ? trimUtf8(redact(parsed.profile.trim()), LIMITS.profile) : '';
      if (profile) {
        this.store.markConsolidated(
          profile,
          pending.notes.map((n) => n.id),
          pending.observations.map((o) => o.ticketId),
        );
        this.#onChanged?.();
      }
    } finally {
      this.#consolidating = false;
    }
  }
}
