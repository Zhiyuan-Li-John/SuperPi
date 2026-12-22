/**
 * What a run used so far, told to its model with every result of a tool: the steps it took of those it has, the size
 * of what the model was last sent beside its window, the time since the run began, and what it cost. The line is put
 * after the result as that is stored, and nothing stored before is touched: what the provider cached of the
 * conversation stays valid. Adapted from SuperPi's meter.
 *
 * It counts in memory, for the conversations of one open harness: a run that a pod took over counts on from there.
 */
import type { AssistantMessage } from '@earendil-works/pi-ai'
import type { Models } from '@earendil-works/pi-ai/models'
import type { ConversationId, TaskId, ToolExecutionResult } from '@earendil-works/pi-durable'
import type { Mind } from '../llm.ts'

/** One run's count: the worker's, from the message that started it, or the one run of a subagent. */
type Run = { subagent: boolean; since: number; steps: number; of: number; seconds?: number; sent: number; cost: number; window?: number }

/** Whose count it is, as the meter needs to know them: who thinks, the steps one run has, and for a subagent its seconds. */
export type Metered = { mind: Mind; turns?: number; seconds?: number }

const LINE = /(?:^|\n\n|\[info\] )\[meter: (?:subagent )?turn \d+\/\d+ \| ctx [^\]\n]+ \| cost \$\d+\.\d{4}\]/g

// pi-durable bounds the joined text once more after the hook. Its default limits are
// the smallest used here. Reserve the two newlines preceding an inline meter.
const MAX_BYTES = 50 * 1024, CONTENT_LINES = 2000 - 2
function fits(text: string, line: string): boolean {
  return Buffer.byteLength(text) + line.length + 2 <= MAX_BYTES && text.split('\n', CONTENT_LINES + 1).length <= CONTENT_LINES
}

/**
 * A result of a tool without the line of what the run used: for whoever reads the conversation and is not the model.
 * The line is the last of its kind in the text, and not always the text's end: the harness writes after it how a command ended.
 */
export const unmetered = (text: string): string => {
  const line = [...text.matchAll(LINE)].at(-1)
  if (!line) return text
  const before = text.slice(0, line.index), after = text.slice(line.index + line[0].length)
  if (!line[0].startsWith('[info] ')) return before + after
  if (before.endsWith('<harness>\n') && after === '\n</harness>') return before.slice(0, -'<harness>\n'.length)
  return before + after.replace(/^\n/, '')
}

/**
 * The time the conversations of one open harness spent waiting for the person's word on a call: none of it is a run's
 * own, so it counts neither as the run's time nor against the seconds a subagent has.
 */
export class Waits {
  readonly #since = new Map<string, { conversationId: ConversationId; at: number }>()
  readonly #spent = new Map<ConversationId, number>()

  /** A call of the conversation waits from now; one that waits already goes on waiting. */
  begin(task: TaskId, conversationId: ConversationId): void {
    if (!this.#since.has(String(task))) this.#since.set(String(task), { conversationId, at: Date.now() })
  }

  /** The call waits no longer. */
  end(task: TaskId): void {
    const waited = this.#since.get(String(task))
    if (!waited) return
    this.#since.delete(String(task))
    this.#spent.set(waited.conversationId, (this.#spent.get(waited.conversationId) ?? 0) + Date.now() - waited.at)
  }

  /** Whether a call of the conversation waits now. */
  waiting(conversationId: ConversationId): boolean {
    return [...this.#since.values()].some((waited) => waited.conversationId === conversationId)
  }

  /** Milliseconds the conversation's calls waited so far, those that still wait among them. */
  of(conversationId: ConversationId): number {
    const now = Date.now()
    return [...this.#since.values()].reduce((sum, waited) => sum + (waited.conversationId === conversationId ? now - waited.at : 0), this.#spent.get(conversationId) ?? 0)
  }
}

/** Tokens as one reads them at a glance: 950, 12k, 1.0M. */
const tokens = (count: number): string => (count >= 1_000_000 ? `${(count / 1_000_000).toFixed(1)}M` : count >= 1_000 ? `${Math.round(count / 1_000)}k` : String(count))

export class Meter {
  readonly #runs = new Map<ConversationId, Run>()
  readonly #models: Models
  readonly #worker: Required<Pick<Metered, 'mind' | 'turns'>>
  readonly #subagent: Metered
  readonly #waits: Waits | undefined
  #own: ConversationId | undefined

  constructor(options: { models: Models; worker: Required<Pick<Metered, 'mind' | 'turns'>>; subagent: Metered; waits?: Waits }) {
    this.#models = options.models
    this.#waits = options.waits
    this.#worker = options.worker
    this.#subagent = options.subagent
  }

  /** The worker's own conversation: every other one is a subagent's. */
  own(conversationId: ConversationId): void {
    this.#own = conversationId
  }

  /** The worker starts on a message after it rested: its count begins again. */
  begin(): void {
    if (this.#own !== undefined) this.#runs.delete(this.#own)
  }

  /** The model of a conversation is asked: its count begins here, where it has none. */
  asked(conversationId: ConversationId): void {
    this.#run(conversationId)
  }

  /** The model answered: one step more, with what it was sent and what that cost. */
  answered(conversationId: ConversationId, message: AssistantMessage): void {
    const run = this.#run(conversationId), usage = message.usage
    run.steps += 1
    if (!usage) return
    const sent = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
    if (sent > 0) run.sent = sent
    run.cost += usage.cost?.total ?? 0
  }

  /** Keep near-limit and spilled output untouched so pi also retains its truncation diagnostics. */
  told(conversationId: ConversationId, result: ToolExecutionResult): ToolExecutionResult {
    const line = this.#line(conversationId), output = [...(result.output ?? [])]
    const content = output.map(block => block.type === 'text' ? block.text : '').join('')
    if (!fits(content, line) || result.diagnostics?.some(d => d.code === 'full_output')) {
      return { ...result, diagnostics: [...(result.diagnostics ?? []), { severity: 'info', message: line }] }
    }
    const at = output.findLastIndex((block) => block.type === 'text')
    const block = output[at]
    if (block?.type !== 'text') output.push({ type: 'text', text: line })
    else output[at] = { ...block, text: block.text ? `${block.text}\n\n${line}` : line }
    return { ...result, output }
  }

  #run(conversationId: ConversationId): Run {
    let run = this.#runs.get(conversationId)
    if (!run) {
      const subagent = conversationId !== this.#own, { mind, turns, seconds } = subagent ? this.#subagent : { ...this.#worker, seconds: undefined }
      const window = this.#models.getModel(mind.provider, mind.modelId)?.contextWindow
      run = { subagent, since: Date.now(), steps: 0, of: turns ?? this.#worker.turns, sent: 0, cost: 0, ...(seconds ? { seconds } : {}), ...(window ? { window } : {}) }
      this.#runs.set(conversationId, run)
    }
    return run
  }

  #line(conversationId: ConversationId): string {
    // The time a run waited for the person's word is not its own.
    const run = this.#run(conversationId), elapsed = Math.max(0, Math.round((Date.now() - run.since - (this.#waits?.of(conversationId) ?? 0)) / 1000))
    return `[meter: ${run.subagent ? 'subagent ' : ''}turn ${run.steps}/${run.of} | ctx ${tokens(run.sent)}${run.window ? `/${tokens(run.window)}` : ''} | elapsed ${elapsed}s${run.seconds ? `/${run.seconds}s` : ''} | cost $${run.cost.toFixed(4)}]`
  }
}
