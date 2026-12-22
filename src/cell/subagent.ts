/**
 * The subagents of a ticket's worker: one for one task. A call of `subagent` starts a conversation
 * of its own, gives it the task, and comes back with its answer; several calls of one step run side by side, and the
 * worker goes on when all have answered. A subagent has its own steps and seconds: one that uses them up is stopped,
 * and the worker gets what it last said and did in place of an answer.
 *
 * A subagent works on the worker's machine, or on another of the person's machines the worker names: that is how a
 * ticket's work reaches a second machine, as the worker's own tools stay where the ticket works. What one machine's
 * work is to give another's goes through the worker, as what the subagent answers: no file is carried between them.
 * A device that is not connected is refused at once.
 *
 * The conversation belongs to the call's task, so stopping the worker stops it too. Adapted from SuperPi's foreground
 * subagent, which is pi-durable's own pattern for it.
 */
import type { Context } from '@earendil-works/chord/context'
import type { AssistantMessage } from '@earendil-works/pi-ai'
import { AgentDoc, AssistantEntry, type ConversationId, configure, defineDoc, defineExtension, defineTool, type EntryId, type Harness, ROOT_CONVERSATION_ID, type ToolExecutionApi, type ToolRegistration, ToolResultEntry } from '@earendil-works/pi-durable'
import { obj, opt, str } from '@earendil-works/pi-schema'
import type { Crew, CrewOptions } from './agents.ts'
import type { Location } from './locations.ts'
import { CLOUD, notesOf } from './machines.ts'
import { unmetered } from './meter.ts'

/** The steps and seconds a subagent has, where the deployment does not say. */
export const BUDGET = { turns: 50, seconds: 300 }
/** Characters of what the worker is given of a subagent that was stopped. */
const HANDOFF = 2800

const textOf = (message: AssistantMessage | undefined): string => (message?.content ?? []).flatMap((block) => (block.type === 'text' && block.text ? [block.text] : [])).join('\n').trim()

/** What a subagent on a device of the person's is told of what it may write there. */
const PERMITS = 'On this machine you may read anything. What you write belongs in your working directory, or in /tmp (not on Windows) when it is only needed on the way: a step that writes elsewhere on it, or changes the system (installing software, services, sudo), waits until the person allows it, which can take long and does not count against your budget. If they refuse a step, do not reach the same end another way: report what could not be done.'

const instructionsOf = (machine: string, folder: string, turns: number, seconds: number, notes?: string): string => [
  `You are a subagent working on the person's machine "${machine}" in "${folder}".`,
  'Carry out the requested task with your tools and return a concise, factual answer to the caller. The person does not see your output directly.',
  'The caller sees only your answer, not this machine: for every file you made or changed that the task asked for, give its absolute path and one line on what it holds.',
  `Budget: at most ${turns} turns and ${seconds} seconds (tracked in the [meter: ...] line after each tool result). As you approach either limit, stop exploring and summarize your verified findings, modified files, and any remaining blockers so the caller can continue seamlessly.`,
  ...(machine === CLOUD ? [] : [PERMITS]),
].join(' ') + (notes ? `\n\n${notes}` : '')

/** The machine a subagent's conversation works on; the folder is the conversation's own. One without it works on the worker's machine. */
const Placed = defineDoc<{ machine: string }>({ kind: 'superpi.subagent.machine', version: 1, scope: 'conversation', history: 'latest', fork: 'current',
  initial: () => ({ machine: '' }), checkpointWhen: () => true })

/** Follow a returned subagent call in this Worker's own history. The caller never supplies a conversation or task id. */
export async function subagentSource(harness: Harness, entry: EntryId, context: Context) {
  const child = await harness.commit(async tx => {
    const result = await tx.entry(ToolResultEntry, entry)
    const message = result?.model?.[0]
    if (result?.conversationId !== ROOT_CONVERSATION_ID || !result.byTaskId || message?.role !== 'toolResult' || message.toolName !== 'subagent') return
    const { items } = await tx.scanConversations({ ownerTaskId: result.byTaskId }, 2)
    if (items.length === 1 && items[0]?.owner?.conversationId === ROOT_CONVERSATION_ID && !items[0].parent) return items[0].id
  }, context)
  if (child === undefined) return
  const machine = (await harness.snapshot(Placed, child, context))?.machine
  const conversation = await harness.conversation(child, context)
  if (conversation && machine) return { conversation, machine }
}

/** What a worker reads when it sends a subagent to a device that is not connected. */
const away = (machine: string, seen: number | undefined): string => `Machine ${machine} is not connected now${seen ? ` (last seen ${new Date(seen).toISOString()})` : ''}, so nothing can be done on it. `
  + 'Do the part of the work that does not need it, and tell the person what waits for that machine to be back online.'

/** The name a subagent's conversation goes by, where its work is shown. */
const nameOf = (conversationId: ConversationId): string => `subagent-${conversationId}`

type Stored = { kind?: string; model?: readonly { content?: unknown; toolName?: string; isError?: boolean }[]; toolName?: string }

/** What a subagent that was stopped leaves its worker: why it stopped, where it worked, what it last said, and its last calls with what came back. */
async function handoff(api: ToolExecutionApi, conversationId: ConversationId, why: string, place: Location, context: Context): Promise<string> {
  const status = `[Subagent paused: ${why.slice(0, 300)} — returning partial progress]`
  const where = `Machine: ${place.machine}\nWorkspace: ${place.folder.length > 600 ? '…' + place.folder.slice(-599) : place.folder}`
  try {
    const { items } = await api.commit((tx) => tx.scanEntries({ conversationId, order: 'descending' }, 14), context)
    let said = ''
    const actions: string[] = []
    for (const entry of [...items].reverse() as Stored[]) {
      if (entry.kind === 'pi.assistant') {
        const content = entry.model?.at(-1)?.content
        for (const block of (Array.isArray(content) ? content : []) as { type?: string; text?: unknown; name?: unknown; arguments?: unknown }[]) {
          if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) said = block.text.trim()
          else if (block.type === 'toolCall' && typeof block.name === 'string') actions.push(`- call ${block.name}: ${JSON.stringify(block.arguments ?? {}).slice(0, 140)}`)
        }
      } else if (entry.kind === 'pi.tool-result') {
        const message = entry.model?.[0], content = message?.content
        const text = unmetered((Array.isArray(content) ? content as { type?: string; text?: string }[] : []).flatMap((block) => (block.type === 'text' && block.text ? [block.text] : [])).join(' ')).replace(/\s+/g, ' ').trim()
        if (text) actions.push(`- result ${message?.toolName ?? entry.toolName ?? 'tool'}${message?.isError ? ' (error)' : ''}: ${text.slice(0, 160)}`)
      }
    }
    const text = [
      status, where,
      ...(said ? ['', 'Latest subagent notes:', said.slice(-1200)] : []),
    ].join('\n')
    // Preserve the newest tool result when earlier notes and commands fill the handoff.
    const recent = actions.slice(-8)
    while (recent.length && text.length + recent.join('\n').length + 30 > HANDOFF) recent.shift()
    return recent.length ? `${text}\n\nRecent subagent actions:\n${recent.join('\n')}` : text
  } catch {
    return `${status}\n${where}`
  }
}

export function subagent(options: CrewOptions): Crew {
  const { mind, machines, home, changed, waits } = options
  const turns = options.budget?.turns ?? BUDGET.turns, seconds = options.budget?.seconds ?? BUDGET.seconds
  /** Those at work now, each by its conversation with where it works. */
  const working = new Map<ConversationId, Location>()
  const failed = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true })

  const tool = defineTool({
    name: 'subagent',
    description: `Delegate a self-contained task to a subagent (budget: ${turns} turns / ${seconds}s) and get its answer back. It works on your machine, or on the one \`machine\` names (see the \`machines\` tool); \`cwd\` is a folder on that machine, by default where work starts there. Its answer is text; files it made stay on its machine, at the paths its answer gives.`,
    parameters: obj({ task: str({ minLength: 1 }), machine: opt(str({ minLength: 1, maxLength: 64 })), cwd: opt(str({ minLength: 1, maxLength: 4096 })) }),
    replay: 'safe',
    execute: async (args, api, context) => {
      const machine = args.machine?.trim() || home.machine, here = machines.places().find((other) => other.machine === machine)
      // Never contact an offline device. A fresh call has no work to report, but a replay may already have written there.
      const place = here && !machines.connected(machine)
        ? away(machine, machines.devices().find((device) => device.name === machine)?.seen)
        : await machines.folder({ machine, ...(args.cwd?.trim() ? { folder: args.cwd.trim() } : {}) }, home)
      // A call that runs again, after the pod under it was replaced, goes on with the conversation it made.
      const id = await api.commit(async (tx) => {
        const made = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0]
        if (made || typeof place === 'string') return made?.id
        const { id } = await tx.createConversation({ ownership: { kind: 'task', taskId: api.taskId } })
        await configure(tx, id, { model: { provider: mind.provider, modelId: mind.modelId }, thinkingLevel: mind.thinking, tools: [...options.tools], cwd: place.folder,
          instructions: instructionsOf(place.machine, place.folder, turns, seconds, here && notesOf(here)), maxTurns: turns })
        ;(await tx.doc(Placed, id)).machine = place.machine
        return id
      }, context)
      const conversation = id === undefined ? undefined : await api.conversation(id, context)
      if (!conversation) return failed(typeof place === 'string' ? place : 'Subagent conversation could not be opened.')
      const conversationId = conversation.id
      if (typeof place === 'string') {
        await conversation.abort(context)
        const folder = (await api.snapshot(AgentDoc, conversationId, context))?.cwd
        return failed(await handoff(api, conversationId, place, { machine, folder: folder ?? 'unknown' }, context))
      }
      await api.details({ conversationId, machine: place.machine, folder: place.folder }, context)
      working.set(conversationId, place)
      changed()
      // Its seconds are those it works: the time one of its steps waits for the person's word is not among them.
      const began = Date.now()
      let late = false, timer: ReturnType<typeof setTimeout>
      const check = () => {
        const left = seconds * 1000 - (Date.now() - began - waits.of(conversationId))
        if (left > 0 || waits.waiting(conversationId)) return void (timer = setTimeout(check, Math.max(left, 1000)))
        late = true
        void conversation.abort(context).catch(() => {})
      }
      timer = setTimeout(check, seconds * 1000)
      try {
        const settled = await (await conversation.submit({ type: 'input', content: args.task, requestId: `subagent:${api.taskId}` }, context)).wait(context)
        if (settled.status === 'done') {
          const answer = settled.answer === undefined ? undefined : await api.commit((tx) => tx.entry(AssistantEntry, settled.answer!), context)
          const text = textOf(answer?.model?.[0] as AssistantMessage | undefined)
          if (!text) return failed(await handoff(api, conversationId, 'no answer returned', place, context))
          return { output: [{ type: 'text' as const, text: place.machine === home.machine ? text : `[Machine: ${place.machine}]\n${text}` }] }
        }
        if (late || settled.reason === 'turn_limit') return { output: [{ type: 'text' as const, text: await handoff(api, conversationId, late ? `reached ${seconds}s time budget` : `reached ${turns}-turn budget`, place, context) }] }
        return failed(await handoff(api, conversationId, `stopped (${settled.detail ? `${settled.detail} (${settled.reason})` : settled.reason})`, place, context))
      } finally {
        clearTimeout(timer!)
        working.delete(conversationId)
        changed()
      }
    },
  }) as ToolRegistration

  return {
    extension: defineExtension({ name: 'subagent', tools: [tool] }),
    tools: [tool],
    // A subagent works in the folder its conversation was set up with, on the machine it was placed on.
    locate: async (target, context) => ({ folder: target.cwd ?? home.folder,
      machine: (target.conversationId === ROOT_CONVERSATION_ID ? undefined : (await target.read.snapshot(Placed, target.conversationId, context))?.machine) || home.machine }),
    name: async (_read, conversationId) => (conversationId === ROOT_CONVERSATION_ID ? undefined : nameOf(conversationId)),
    team: async () => [...working].map(([conversationId, place]) => ({ name: nameOf(conversationId), ...place, working: true })),
    budget: { turns, seconds },
  }
}
