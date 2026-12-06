import { contentText } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import type { ModelChoice } from '../../config/env.ts';
import type { Ticket } from '../domain.ts';
import { MemoryStore } from './sqlite.ts';

/**
 * Two-phase Codex-style memory recall & consolidation manager:
 * - Renders concise prompt sections (profile + recent task index) for prompt caching.
 * - Extracts structured task records when a Ticket rests and merges observations into profile.
 */
export class MemoryManager {
  readonly store: MemoryStore;
  readonly #models: Models;
  readonly #model: ModelChoice;
  readonly #onChanged?: () => void;
  #consolidating = false;

  constructor(options: { path: string; models: Models; model: ModelChoice; onChanged?: () => void }) {
    this.store = new MemoryStore(options.path);
    this.#models = options.models;
    this.#model = options.model;
    this.#onChanged = options.onChanged;
  }

  close(): void {
    this.store.close();
  }

  renderProfileSection(): string | undefined {
    const profile = this.store.getProfile();
    const unmergedNotes = this.store.listNotes(true);
    if (!profile && !unmergedNotes.length) return undefined;
    const parts: string[] = ['## User Profile & Preferences'];
    if (profile?.text) parts.push(profile.text);
    if (unmergedNotes.length) {
      parts.push('', '### Recent Unmerged Notes', ...unmergedNotes.map((n) => `- ${n.text}`));
    }
    return parts.join('\n');
  }

  renderTasksSection(projectId?: string | null, excludeTicketId?: string): string | undefined {
    const records = this.store
      .listRecords(projectId, 25)
      .filter((r) => r.ticketId !== excludeTicketId);
    if (!records.length) return undefined;
    const lines = records.map(
      (r) => `- [${r.ticketId.slice(0, 8)}] (${r.status}) ${r.title}: ${r.line}`,
    );
    return ['## Recent Task Memory (use memory_search or read_ticket for details)', ...lines].join('\n');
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

  /** Fast local/model-backed extraction when a ticket finishes or rests. */
  async memorizeTicket(ticket: Ticket, transcriptExcerpt: string): Promise<void> {
    const fallbackLine = (ticket.summary || ticket.prompt).replace(/\s+/g, ' ').slice(0, 140);
    const model = this.#models.getModel(this.#model.provider, this.#model.modelId);
    if (!model || !transcriptExcerpt.trim()) {
      this.store.saveRecord({
        ticketId: ticket.id,
        projectId: ticket.projectId,
        title: ticket.title,
        status: ticket.status,
        line: fallbackLine,
        record: ticket.summary || ticket.prompt,
        person: '',
        updatedAt: new Date().toISOString(),
      });
      this.#onChanged?.();
      return;
    }

    try {
      const res = await this.#models.completeSimple(model, {
        systemPrompt:
          'Extract concise long-term memory from a finished personal-assistant task. Return strict JSON: {"line":"one concise sentence summary","record":"structured markdown takeaways, files/artifacts, key findings","person":"only durable facts/preferences about the user, or empty string"}.',
        messages: [
          {
            role: 'user',
            content: `Task: ${ticket.title} (status: ${ticket.status})\nRequest: ${ticket.prompt}\nFinal Summary: ${ticket.summary}\n\nTranscript excerpt:\n${transcriptExcerpt.slice(-6000)}`,
            timestamp: Date.now(),
          },
        ],
      });
      const raw = contentText(res.content);
      const match = raw.match(/\{[\s\S]*\}/);
      const parsed = match ? (JSON.parse(match[0]) as { line?: string; record?: string; person?: string }) : {};
      this.store.saveRecord({
        ticketId: ticket.id,
        projectId: ticket.projectId,
        title: ticket.title,
        status: ticket.status,
        line: parsed.line?.trim() || fallbackLine,
        record: parsed.record?.trim() || ticket.summary || ticket.prompt,
        person: parsed.person?.trim() || '',
        updatedAt: new Date().toISOString(),
      });
      this.#onChanged?.();
      if (parsed.person?.trim()) void this.consolidate().catch(() => {});
    } catch {
      this.store.saveRecord({
        ticketId: ticket.id,
        projectId: ticket.projectId,
        title: ticket.title,
        status: ticket.status,
        line: fallbackLine,
        record: ticket.summary || ticket.prompt,
        person: '',
        updatedAt: new Date().toISOString(),
      });
      this.#onChanged?.();
    }
  }

  async consolidate(): Promise<void> {
    if (this.#consolidating) return;
    const pending = this.store.pendingConsolidation();
    if (!pending.notes.length && !pending.observations.length) return;
    const model = this.#models.getModel(this.#model.provider, this.#model.modelId);
    if (!model) return;
    this.#consolidating = true;
    try {
      const current = this.store.getProfile()?.text ?? '(empty)';
      const notesText = pending.notes.map((n) => `- [note] ${n.text}`).join('\n');
      const obsText = pending.observations.map((o) => `- [task ${o.title}] ${o.person}`).join('\n');
      const res = await this.#models.completeSimple(model, {
        systemPrompt:
          'Merge the user notes and new task observations into a concise, well-organized Markdown user profile (under 2500 characters). Preserve existing accurate facts, apply corrections/deletions requested by notes, and output ONLY the updated profile Markdown.',
        messages: [
          {
            role: 'user',
            content: `Current profile:\n${current}\n\nNew notes:\n${notesText || '(none)'}\n\nNew observations:\n${obsText || '(none)'}`,
            timestamp: Date.now(),
          },
        ],
      });
      const text = contentText(res.content).trim();
      if (text) {
        this.store.markConsolidated(
          text.slice(0, 4000),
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
