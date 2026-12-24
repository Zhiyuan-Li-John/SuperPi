import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@earendil-works/chord/context'
import { createModels } from '@earendil-works/pi-ai/models'
import { fauxAssistantMessage, type FauxModelDefinition, fauxProvider, type FauxResponseFactory, fauxText, fauxToolCall } from '@earendil-works/pi-ai/providers/faux'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import type { Machine, MachinesOptions } from '../../src/cell/machines.ts'
import { Devices } from '../../src/devices/store.ts'
import { everywhere } from '../../src/llm.ts'
import type { Asked, Step } from './brain.ts'

const said = (content: unknown): string => (typeof content === 'string' ? content
  : Array.isArray(content) ? content.map((block: { type?: string; text?: string; name?: string }) => (block.type === 'text' ? block.text ?? '' : block.type === 'toolCall' ? `<${block.name}>` : block.type === 'image' ? '[image]' : '')).join('') : '')

/** What memory asks the model in a call of its own: what it is told, and what it is given. */
export type Remembering = { system: string; input: string }

/**
 * A model that answers what `reply` says, without a network: what it was asked each time is kept in `asked`. What
 * memory asks, to write a ticket's record or the person's profile, is kept in `memory` and answered by `remember`:
 * with nothing worth keeping, unless a test says otherwise. It is one model that thinks everywhere (`minds`), and with
 * `more` these others too, for a test to have think somewhere: `thought` keeps which model each call asked, and how hard
 * it was to think.
 */
export function scripted(more: FauxModelDefinition[] = []) {
  const faux = fauxProvider(more.length ? { models: [{ id: 'faux-1' }, ...more] } : undefined)
  const models = createModels()
  models.setProvider(faux.provider)
  const model = { provider: faux.provider.id, modelId: faux.getModel().id }
  const it = { models, model, minds: everywhere(model), thought: [] as { system: string; model: string; thinking: string }[], asked: [] as Asked[], lastSections: [] as Record<string, string | null>[], reply: (_asked: Asked): Step => ({ text: '' }),
    memory: [] as Remembering[], remember: (_asked: Remembering): object => ({ record: '', line: '', person: '' }) }
  const answer: FauxResponseFactory = (context, options, _state, model) => {
    faux.appendResponses([answer])
    // The harness tells the model its instructions and tools in system messages, each with what changed since the last.
    const messages = context.messages as unknown as { role: string; content?: unknown; sections?: Record<string, string | null>; toolsAdded?: { name: string }[]; toolsRemoved?: string[] }[]
    // A call of memory's own: its instructions are the prompt, in one piece.
    const told = said(messages[0]?.role === 'system' ? messages[0].content : '')
    const thought = (system: string) => it.thought.push({ system, model: model.id, thinking: options?.reasoning ?? 'off' })
    if (told.includes('agent memory system')) {
      thought(told)
      const asked = { system: told, input: said(messages.at(-1)?.content) }
      it.memory.push(asked)
      return fauxAssistantMessage(JSON.stringify(it.remember(asked)))
    }
    const tools = new Set<string>()
    for (const message of messages) {
      for (const tool of message.toolsAdded ?? []) tools.add(tool.name)
      for (const name of message.toolsRemoved ?? []) tools.delete(name)
    }
    // The parts of its instructions as they stand after every change: one that changed stays in its place, one that was taken out and told again is the last.
    const parts = new Map<string, string>()
    for (const message of messages) if (message.role === 'system') for (const [key, value] of Object.entries(message.sections ?? {})) { if (value === null) parts.delete(key); else parts.set(key, value) }
    const asked: Asked = { system: [...parts.values()].join('\n'),
      tools: [...tools],
      lines: messages.filter((message) => message.role !== 'system').map((message) => `${message.role === 'toolResult' ? 'tool' : message.role}: ${said(message.content)}`) }
    it.lastSections = messages.flatMap(m => m.role === 'system' && m.sections ? [m.sections] : [])
    it.asked.push(asked)
    thought(asked.system)
    const step = it.reply(asked)
    if (step.error) return fauxAssistantMessage('', { stopReason: 'error', errorMessage: step.error })
    return step.calls ? fauxAssistantMessage([...(step.text ? [fauxText(step.text)] : []), ...step.calls.map((call) => fauxToolCall(call.name, call.args as never))], { stopReason: 'toolUse' }) : fauxAssistantMessage(step.text ?? '')
  }
  faux.setResponses([answer])
  return it
}

/** A directory of this machine as a machine: its home (`~`) is the folder `.home` in the folder its work starts in, not the home of whoever runs the tests. */
class Here extends NodeExecutionEnv {
  readonly #home: string
  constructor(cwd: string, home: string) {
    super({ cwd })
    this.#home = home
  }
  override absolutePath(path: string, context: Context) {
    return super.absolutePath(path === '~' || path.startsWith('~/') ? join(this.#home, path.slice(2)) : path, context)
  }
}

/** In place of the way to a machine: a machine is a directory of this machine, and a directory on it one inside. */
export const here = (machine: Machine, cwd: string) => new Here(cwd, join(machine.folder, '.home'))

/** The devices of the pods over a data directory. Their clock stands still: a device that connected stays connected. */
const devices = (root: string) => Devices.open(join(root, 'devices', 'devices.sqlite'), () => 0)

/** The deployment's devices as a test's pods have them: the list, with no port, nothing to install and no connections, in whose place `here` stands. */
export function fleet(root: string): NonNullable<MachinesOptions['fleet']> {
  return { store: devices(root), systems: () => [], offer: () => { throw new Error('a test has nothing to install') }, connection: () => { throw new Error('a test has no connections') } }
}

/** Gives the tenant devices that are installed and connected, as if its person had added them: each a directory of this machine, by its name. */
export function machines(root: string, tenant: string, dirs: Record<string, string>): void {
  const store = devices(root)
  for (const [name, folder] of Object.entries(dirs)) {
    mkdirSync(folder, { recursive: true })
    if (store.get(tenant, name)) continue
    const { id } = store.add(tenant, name)
    store.admit(id, `key of ${name}`, store.issue(id))
    store.present(id, 'pod', { system: 'linux-x64', host: name, version: 'test', folder })
  }
  store.close()
}

/** What agents are told a device of `machines` is, after its place. */
export const device = (name: string): string => ` · a computer of the person's (${name}, linux-x64) that connects to the service itself; connected now`

/** Gives the tenant one device, `local`. */
export const machine = (root: string, tenant: string, cwd: string): void => machines(root, tenant, { local: cwd })
