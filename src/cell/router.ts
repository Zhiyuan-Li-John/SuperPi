import type { Message } from '@earendil-works/pi-ai'
import { getCurrentSystemMessage } from '@earendil-works/pi-ai/utils/transcript'
import type { Assessor, Candidate } from '../core/index.ts'
import { type Activity, type Agents, type Kind, Last } from './agents.ts'
import { candidateCard, standing } from './cards.ts'
import type { Memory } from '../memory/memory.ts'
import { DIRECT_ROUTER_PROMPT, ROUTER_PROMPT } from '../prompts.ts'
import type { Tenant } from './tenant.ts'
import type { Terminal } from './terminal.ts'
import { routerTools, routerCall } from './tools.ts'

/**
 * Keep a suffix of complete exchanges. Pending cards and the current decision (including its tool
 * results) are mandatory. Older chat is read on demand. Replay system deltas even across the cut.
 */
export function routerWindow(messages: readonly Message[], pending: readonly string[]): readonly Message[] {
  const calls = new Set<string>(), waiting = new Set(pending)
  let from = 0, count = 0, bytes = 0, current = false, required = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role === 'system') continue
    if (message.role === 'toolResult') calls.add(message.toolCallId)
    if (message.role === 'assistant') for (const part of message.content) if (part.type === 'toolCall') calls.delete(part.id)
    if (current && count < 6) bytes += Buffer.byteLength(JSON.stringify(message))
    if (message.role !== 'user') continue
    count++
    const text = typeof message.content === 'string' ? message.content : message.content.find(part => part.type === 'text')?.text
    let card: { trigger_id: string } | undefined
    if (text?.startsWith('{')) {
      try {
        const parsed = JSON.parse(text)
        if (parsed.kind === 'candidate') card = parsed
      } catch { /* Plain text notices can start with a brace. */ }
    }
    required ||= !current || (count <= 6 && bytes <= 12 * 1024)
    if (card) {
      if (waiting.delete(card.trigger_id)) required = true
      current = true
    }
    // A notice can arrive between a tool call and its result.
    if (!required || calls.size) continue
    from = i
    required = false
    if (current && !waiting.size && (count >= 6 || bytes >= 12 * 1024)) break
  }
  if (!from || messages.slice(0, from).every(m => m.role === 'system')) return messages
  const system = getCurrentSystemMessage(messages)
  return [...(system ? [system] : []), ...messages.slice(from).filter(message => message.role !== 'system')]
}

/** The Session of a tenant's Router. */
export const ROUTER = 'router'

export type RouterOptions = {
  tenant: Tenant
  terminal: Terminal
  direct?: boolean
  /** The tenant's agents, once they are open. */
  agents: () => Agents
  /** The machines of the person that workers can work on, by name. */
  machines: () => string[]
  /** What is remembered across tickets: the Router is told the person's profile, reads and searches the rest, and notes what the person asks to have remembered. */
  memory?: () => Memory
  activity?: (activity: Activity) => void
  report?: (error: unknown) => void
}

/**
 * How long the Router's conversation grows before it is cut, in tokens of what the model is sent, about how much of
 * its end stays, and what stands in place of the rest. The conversation holds what was said and decided, and no state:
 * what is cut leaves the Router knowing as much of how things stand as before.
 */
const BOUND = { tokens: 30_000, keep: 6000,
  summary: 'Earlier messages of the person, what you decided for them and what their tasks told them are no longer shown here, to keep this conversation short. '
    + 'How the person\'s tasks stand is told with every message under `tasks`, and what they asked to have remembered is in `profile`. What a task found or told the person is in its record: '
    + 'when a message points at something you no longer see here, find the task with memory_search before you choose one.' }

/**
 * The tenant's Router: one Session that judges the candidates of Evals, and nothing else: what workers report reaches
 * the person from the workers. It is the Engine's Assessor. A candidate's card is stored first as an effect and given to its Session
 * afterwards; what it decides comes back as calls of its tools, and a call that decides all it was given ends its turn.
 *
 * What its model is sent has a part for each thing it knows, each with one source: its instructions, which do not
 * change; the person's profile, which memory keeps; its conversation, which holds what happened in the person's chat
 * as it happened (their messages, what it decided, and a line of what each ticket told them) and is cut when it grows
 * long; and how the work stands now (the machines and the tasks), which goes with each call and is never stored.
 * Whatever else it needs it reads or searches with its tools.
 */
export class Router implements Assessor {
  readonly #tenant: Tenant
  readonly #options: RouterOptions

  constructor(options: RouterOptions) {
    this.#options = options
    this.#tenant = options.tenant
    const { effects } = this.#tenant
    effects.handle('assessment', (payload, evalId) => this.#assess(payload.triggerId, evalId), { limit: () => 4 })
    // What the tickets told the person, in the order they did.
    effects.handle('notice', (payload, id) => options.agents().note(ROUTER, `told:${id}`, payload.text), { ordered: true })
  }

  /** The Engine's request to judge an Eval's candidate, inside its transaction. */
  request(candidate: Candidate): void {
    this.#tenant.effects.enqueue('assessment', candidate.evalId, { triggerId: candidate.triggers[0]!.id })
  }

  async #assess(triggerId: string, evalId: string): Promise<void> {
    const { engine, store } = this.#tenant
    const candidate = engine.candidate(triggerId)
    if (candidate?.evalId !== evalId) return
    const card = candidateCard(store, candidate)
    await this.#options.agents().send(ROUTER, card.id, card.text, 'steer')
    // The Eval's deadline counts from now.
    await this.#tenant.run(() => engine.candidateDelivered(evalId))
  }

  /** The messages the Router was given that are still to decide, by the ids their cards name them with: its turn goes on until there is none. */
  #undecided(): string[] {
    const { store } = this.#tenant
    return store.threads.active().flatMap((thread) => (thread.evaluating?.delivered ? thread.evaluating.triggerIds.at(-1) ?? [] : []))
  }

  /**
   * Sets right a route that names no message, or is one decision where a list of them is asked for, while one message
   * alone is to decide: what it decides can only be that one. Anything else is checked as it is, and refused with the reason.
   */
  #repair(args: Record<string, unknown>): Record<string, unknown> {
    const decisions = Array.isArray(args.decisions) ? args.decisions as unknown[] : typeof args.kind === 'string' ? [args] : undefined
    const [only, ...more] = this.#undecided()
    if (!decisions) return args
    return { decisions: decisions.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item
      const decision = { ...item } as Record<string, unknown>
      if (!decision.trigger_id && only !== undefined && !more.length) decision.trigger_id = only
      if (this.#options.direct) return decision
      // An old session may still emit the former protocol. Carry over the original request only.
      if (decision.kind === 'answer' || decision.kind === 'ignore') {
        const trigger = this.#tenant.store.triggers.get(String(decision.trigger_id))
        if (trigger && this.#tenant.engine.candidate(trigger.id)) {
          return { kind: 'accept', trigger_id: trigger.id, title: trigger.text.trim().replace(/\s+/g, ' ').slice(0, 80) || 'Task',
            ...(decision.kind === 'answer' && decision.memory_note ? { memory_note: decision.memory_note } : {}) }
        }
      }
      delete decision.text
      delete decision.acknowledgement
      return decision
    }) }
  }

  /** What the Router's agent is: it has the host's tools and no machine to work on. */
  kind(): Kind {
    const { store, engine, passes } = this.#tenant
    const memory = this.#options.memory?.()
    const recall = memory && { call: (tool: string, args: Record<string, unknown>) => memory.call(tool, args, true), record: (id: string) => memory.store.record(id, true)?.record }
    return {
      instructions: this.#options.direct ? DIRECT_ROUTER_PROMPT : ROUTER_PROMPT,
      ...(memory ? { sections: [memory.profile()] } : {}),
      current: () => standing(store.tickets.list().filter(ticket => !this.#options.terminal.deviceChecks.has(ticket.id)), this.#options.machines()),
      window: messages => {
        const archived = this.#options.terminal.deviceChecks
        const visible = archived.size ? messages.filter(message => {
          if (message.role !== 'user' || typeof message.content !== 'string') return true
          const id = /^\[ticket ([^ ]+) \| /.exec(message.content)?.[1]
          return !id || !archived.has(id)
        }) : messages
        return routerWindow(visible, this.#undecided())
      },
      bound: BOUND,
      tools: routerTools(!!memory, this.#options.direct)
        .map((tool) => (tool.name === 'orchestrator_route' ? { ...tool, repair: (args: Record<string, unknown>) => this.#repair(args) } : tool)),
      call: async (tool, args) => {
        try {
          const result = await this.#tenant.run(() => store.atomic(() => routerCall({
            engine, repo: store, pending: () => this.#undecided(), direct: !!this.#options.direct,
            history: this.#options.terminal, atomic: (run) => store.atomic(run), ...(recall ? {
              recall, remember: (id, text) => this.#tenant.effects.enqueue('remember', id, { text }),
            } : {}),
          }, tool, args)))
          // A route that decided everything is the last of the turn, unless a candidate that came meanwhile is still to decide.
          return result instanceof Last && this.#undecided().length ? result.result : result
        } finally {
          // What the call queued, such as a launch, starts with the next pass.
          passes.request()
        }
      },
      settled: () => {
        if (this.#options.direct || this.#options.agents().working(ROUTER)) return
        const [only, ...others] = this.#undecided()
        if (only && !others.length && engine.retryUndecided(only)) passes.request()
      },
      failed: (error) => this.#options.report?.(new Error(`The Router's turn failed: ${error}`)),
      ...(this.#options.activity ? { activity: this.#options.activity } : {}),
    }
  }
}
