import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import type { TaskId } from '@earendil-works/pi-durable';
import type { Mind } from '../llm/registry.ts';

/**
 * Tracks time spent waiting for external-device human write-approval signals so approval wait
 * time is excluded from both `Meter` elapsed time and Subagent timeout budgets.
 */
export class Waits {
  readonly #since = new Map<string, { conversationId: number; at: number }>();
  readonly #spent = new Map<number, number>();

  begin(task: TaskId, conversationId: number): void {
    const key = String(task);
    if (!this.#since.has(key)) this.#since.set(key, { conversationId, at: Date.now() });
  }

  end(task: TaskId): void {
    const key = String(task);
    const waited = this.#since.get(key);
    if (!waited) return;
    this.#since.delete(key);
    this.#spent.set(waited.conversationId, (this.#spent.get(waited.conversationId) ?? 0) + Date.now() - waited.at);
  }

  waiting(conversationId: number): boolean {
    for (const w of this.#since.values()) {
      if (w.conversationId === conversationId) return true;
    }
    return false;
  }

  of(conversationId: number): number {
    const now = Date.now();
    let total = this.#spent.get(conversationId) ?? 0;
    for (const w of this.#since.values()) {
      if (w.conversationId === conversationId) total += now - w.at;
    }
    return total;
  }
}

export type ConversationMeter = {
  kind: 'worker' | 'subagent';
  startedAt: number;
  turn: number;
  maxTurns: number;
  timeoutSec?: number;
  lastInputTokens: number;
  runCostUsd: number;
  contextWindow?: number;
};

const METER_LINE_RE = /\n*\[meter: (?:subagent )?turn \d+\/\d+ \| ctx [^\]\n]+ \| cost \$\d+\.\d{4}\]/g;

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

/**
 * Removes the last `[meter: ...]` line anywhere in a tool result (not strictly at end-of-string,
 * because Pi Durable may append exit-code or truncation footers after `afterTool`).
 */
export function unmetered(text: string): string {
  const match = [...text.matchAll(METER_LINE_RE)].at(-1);
  if (!match || match.index === undefined) return text;
  return (text.slice(0, match.index) + text.slice(match.index + match[0].length)).trimEnd();
}

/** Backwards-compatible alias for `unmetered()`. */
export const stripMeterSuffix = unmetered;

/**
 * Append-only per-conversation Meter tracker (shared by production Worker and eval Runner).
 *
 * Unlike ephemeral `beforeRequest` mutation (which invalidates OpenAI incremental prompt cache on
 * every turn by removing the prior turn's meter), this tracker appends a single immutable `[meter: ...]`
 * line inside `ToolTask.afterTool` right before each tool result is committed. Historical messages
 * remain 100% byte-identical across turns, preserving 85%+ incremental KV prompt caching for both
 * the root Worker and every Subagent independently.
 */
export class MeterTracker {
  readonly #meters = new Map<number, ConversationMeter>();
  readonly #models: Models;
  readonly #workerMind: Mind;
  readonly #subagentMind: Mind;
  readonly #workerMaxTurns: number;
  readonly #subagentMaxTurns: number;
  readonly #subagentTimeoutSec: number;
  readonly #waits: Waits | undefined;
  #rootConversationId: number | undefined;

  constructor(options: {
    models: Models;
    workerMind: Mind;
    subagentMind: Mind;
    workerMaxTurns: number;
    subagentMaxTurns: number;
    subagentTimeoutSec: number;
    waits?: Waits;
  }) {
    this.#models = options.models;
    this.#workerMind = options.workerMind;
    this.#subagentMind = options.subagentMind;
    this.#workerMaxTurns = options.workerMaxTurns;
    this.#subagentMaxTurns = options.subagentMaxTurns;
    this.#subagentTimeoutSec = options.subagentTimeoutSec;
    this.#waits = options.waits;
  }

  setRootConversation(conversationId: number): void {
    this.#rootConversationId = conversationId;
  }

  /** Resets the root Worker's per-run counters at the start of a new user turn / ticket launch. */
  resetRootRun(conversationId?: number): void {
    const id = conversationId ?? this.#rootConversationId;
    if (id === undefined) return;
    this.#rootConversationId = id;
    const ctxWindow = this.#models.getModel(this.#workerMind.provider, this.#workerMind.modelId)?.contextWindow;
    this.#meters.set(id, {
      kind: 'worker',
      startedAt: Date.now(),
      turn: 0,
      maxTurns: this.#workerMaxTurns,
      lastInputTokens: 0,
      runCostUsd: 0,
      contextWindow: ctxWindow,
    });
  }

  ensure(conversationId: number): ConversationMeter {
    let meter = this.#meters.get(conversationId);
    if (!meter) {
      const isRoot = this.#rootConversationId !== undefined && conversationId === this.#rootConversationId;
      const mind = isRoot ? this.#workerMind : this.#subagentMind;
      const ctxWindow = this.#models.getModel(mind.provider, mind.modelId)?.contextWindow;
      meter = {
        kind: isRoot ? 'worker' : 'subagent',
        startedAt: Date.now(),
        turn: 0,
        maxTurns: isRoot ? this.#workerMaxTurns : this.#subagentMaxTurns,
        ...(isRoot ? {} : { timeoutSec: this.#subagentTimeoutSec }),
        lastInputTokens: 0,
        runCostUsd: 0,
        contextWindow: ctxWindow,
      };
      this.#meters.set(conversationId, meter);
    }
    return meter;
  }

  get(conversationId: number): ConversationMeter | undefined {
    return this.#meters.get(conversationId);
  }

  /**
   * Call from `GenerationTask.beforeRequest` so Turn 1 elapsed time includes the initial LLM
   * latency. Does NOT mutate any request or message (preserves 100% prompt cache prefix).
   */
  recordStart(conversationId: number): void {
    this.ensure(conversationId);
  }

  /** Call from `GenerationTask.afterResponse` to update turn count, exact input tokens, and cost. */
  recordGeneration(conversationId: number, message: AssistantMessage): ConversationMeter {
    const meter = this.ensure(conversationId);
    meter.turn += 1;
    const u = message.usage;
    if (u) {
      const inp = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
      if (inp > 0) meter.lastInputTokens = inp;
      meter.runCostUsd += u.cost?.total ?? 0;
    }
    return meter;
  }

  /** Formats the immutable 1-line meter suffix for `conversationId`. */
  formatLine(conversationId: number): string {
    const meter = this.ensure(conversationId);
    const waitedMs = this.#waits?.of(conversationId) ?? 0;
    const elapsedSec = Math.max(0, Math.round((Date.now() - meter.startedAt - waitedMs) / 1000));
    const ctxLabel =
      meter.lastInputTokens > 0
        ? `${formatCompactTokens(meter.lastInputTokens)}${meter.contextWindow ? `/${formatCompactTokens(meter.contextWindow)}` : ''}`
        : meter.contextWindow
          ? `0/${formatCompactTokens(meter.contextWindow)}`
          : '0';
    const prefix = meter.kind === 'subagent' ? 'subagent ' : '';
    const elapsedPart = meter.timeoutSec ? `${elapsedSec}s/${meter.timeoutSec}s` : `${elapsedSec}s`;
    return `[meter: ${prefix}turn ${meter.turn}/${meter.maxTurns} | ctx ${ctxLabel} | elapsed ${elapsedPart} | cost $${meter.runCostUsd.toFixed(4)}]`;
  }

  /**
   * Returns a replacement ToolResult with the immutable `[meter: ...]` suffix appended to its text output.
   * Safe for parallel tool calls and never modifies any prior message in the conversation.
   */
  appendToToolResult<T extends { readonly output?: readonly unknown[] }>(conversationId: number, result: T): T {
    const line = this.formatLine(conversationId);
    const output = Array.isArray(result.output) ? [...result.output] : [];
    const lastTextIdx = output.findLastIndex(
      (b) => Boolean(b && typeof b === 'object' && (b as { type?: string }).type === 'text'),
    );
    if (lastTextIdx >= 0) {
      const prev = output[lastTextIdx] as { type: 'text'; text?: string };
      const existing = unmetered(prev.text ?? '').trimEnd();
      output[lastTextIdx] = {
        ...prev,
        text: existing ? `${existing}\n\n${line}` : line,
      };
    } else {
      output.push({ type: 'text' as const, text: line });
    }
    return { ...result, output };
  }
}
