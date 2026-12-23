import { BACKGROUND_CONTEXT as CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import { createRegistry, defineExtension, GenerationTask, Harness, hook, MemoryStorage, section, type ToolRegistration, ToolTask } from '@earendil-works/pi-durable'
import { createReadTool } from '@earendil-works/pi-durable/tools'
import { KV } from '../kv.ts'
import { CHECK_PROMPT } from '../prompts.ts'
import { bash } from '../tools/bash.ts'
import { answerText } from './agents.ts'
import type { CellOptions } from './cell.ts'
import { NoFile } from './files.ts'
import { type Machines, type Settled } from './machines.ts'
import { BUDGET } from './subagent.ts'
import type { Tenant } from './tenant.ts'
import type { Usage } from './usage.ts'
import { written } from './writes.ts'

type Target = { name: string; id: string; folder: string; system?: string; settings?: Settled & { at: string } }
type Job = { target: Target; stop: AbortController }
type Options = Pick<CellOptions, 'models' | 'minds' | 'limits' | 'report'> & {
  machines: Machines; tenant: Tenant; usage: Usage; changed: () => void
}

/** One background queue per tenant. Only the device description and the last attempted configuration survive. */
export class DeviceChecks {
  readonly #options: Options
  readonly #jobs = new Map<string, Job>()
  #tail = Promise.resolve()
  #closed = false

  constructor(options: Options) { this.#options = options }

  get busy(): boolean { return this.#jobs.size > 0 }

  #last(name: string) {
    const { store } = this.#options.tenant
    const last = store.get(KV.machine.check(name))
    // Older deployments kept a ticket id here. Never reopen it.
    if (typeof last !== 'string') return last
    const ticket = store.tickets.get(last)
    if (ticket?.ended?.outcome === 'completed' && this.#options.machines.found(name)) return { at: ticket.createdAt, failed: false }
    return undefined
  }

  status(name: string): { working: boolean; failed?: true } | undefined {
    if (this.#jobs.has(name)) return { working: true }
    const last = this.#last(name)
    return last && { working: false, ...(last.failed ? { failed: true as const } : {}) }
  }

  /** Called when settings change or a connected device becomes visible again. */
  verify(): void {
    const { machines, usage } = this.#options
    if (this.#closed || usage.over()) return
    for (const device of machines.devices()) {
      if (!device.pod || !device.bound || !device.folder) continue
      const settings = machines.settled(device.name)
      if (settings && (this.#last(device.name)?.at ?? '') < settings.at) this.start(device.name)
    }
  }

  start(name: string): void {
    const { machines, usage, changed, report } = this.#options
    const device = machines.devices().find((item) => item.name === name)
    if (!device?.bound || !device.folder) throw new NoFile(404, `没有叫 ${name} 的已接入设备`)
    if (!device.pod || this.#closed) throw new NoFile(409, `设备“${name}”现在没有连接，连上后再查看`)
    const settings = machines.settled(name), current = this.#jobs.get(name)?.target
    if (current?.id === device.id && current.folder === device.folder && current.settings?.at === settings?.at) return
    const over = usage.over()
    if (over) throw new NoFile(429, over)
    this.cancel(name)
    const target = { name, id: device.id, folder: device.folder, ...(device.system ? { system: device.system } : {}), ...(settings ? { settings } : {}) }
    const job = { target, stop: new AbortController() }
    this.#jobs.set(name, job)
    this.#tail = this.#tail.then(() => this.#run(job)).catch((error) => report?.(error)).finally(() => {
      if (this.#jobs.get(name) === job) {
        this.#jobs.delete(name)
        changed()
      }
    })
    changed()
  }

  cancel(name: string): void {
    this.#jobs.get(name)?.stop.abort()
    this.#jobs.delete(name)
  }

  async close(): Promise<void> {
    this.#closed = true
    for (const name of this.#jobs.keys()) this.cancel(name)
    await this.#tail
  }

  async #run({ target, stop }: Job): Promise<void> {
    const { machines, tenant, usage, report } = this.#options
    const { name, id, folder, settings } = target
    const current = () => !stop.signal.aborted && machines.devices().some(d => d.id === id && d.folder === folder)
      && machines.settled(name)?.at === settings?.at
    if (!current() || !machines.connected(name) || usage.over()) return
    let result = ''
    try {
      result = await inspect(this.#options, target, stop.signal)
      if (!current()) return
      if (!machines.connected(name)) result = ''
      if (result) machines.find(name, result)
    } catch (error) {
      if (!current()) return
      report?.(error)
      result = ''
    }
    // Failed refreshes keep the last good description. A poll does not automatically retry them.
    tenant.store.atomic(() => tenant.store.set(KV.machine.check(name), { at: settings?.at ?? '', failed: !result }))
  }
}

/** One bounded inspection with local tools and ephemeral state. No inbox, ticket, memory, or user interaction. */
async function inspect(options: Options, target: Target, signal: AbortSignal): Promise<string> {
  const { models, machines, minds, usage, limits } = options
  const { name, folder, settings, system } = target
  const mind = minds.personalWorker ?? minds.worker
  const seconds = limits?.subagent?.seconds ?? BUDGET.seconds
  const context = withAbortSignal(AbortSignal.any([signal, AbortSignal.timeout(seconds * 1000)]), CONTEXT)
  const env = machines.at({ machine: name, folder })
  const instructions = [CHECK_PROMPT, '', `## The folders of ${name} to look at`, '', `- ${folder}: where work starts on this machine, your working directory`,
    ...(settings?.folders ?? []).map(({ path, note }) => `- ${path}${note ? `: ${note}` : ''}`), '', '## What the person asks of whoever works there', '', settings?.requirements || '(nothing)'].join('\n')
  const tools = [createReadTool(), bash(limits?.seconds)] as ToolRegistration[]
  const registry = createRegistry()
  registry.install(defineExtension({ name: 'device-check', tools, sections: [section('check', () => instructions)], hooks: [
    hook(GenerationTask, { afterResponse: (message) => { usage.add(message) } }),
    hook(ToolTask, { beforeTool: (call) => {
      if (call.name !== 'bash') return
      const { command } = call.arguments as { command: string }
      const effects = written(command, { cwd: folder, home: folder, inspection: true, windows: !!system?.startsWith('windows-'), linux: !!system?.startsWith('linux-') })
      if (effects.system || effects.targets.length) return { block: 'This background check cannot run a command that may write or change the system.' }
    } }),
  ] }))
  const harness = await Harness.open(new MemoryStorage(), { models, registry, env: async () => env }, context)
  try {
    const root = await harness.root(context, { agent: { model: { provider: mind.provider, modelId: mind.modelId }, thinkingLevel: mind.thinking, cwd: folder,
      tools, maxTurns: Math.min(limits?.turns ?? Infinity, limits?.subagent?.turns ?? BUDGET.turns) } })
    harness.resume()
    const done = await (await root.submit({ type: 'input', content: `请更新设备 ${name} 的机器概况。` }, context)).wait(context)
    if (done.status !== 'done' || done.answer === undefined) return ''
    const entry = await harness.commit((tx) => tx.entry(done.answer!), context)
    return answerText(entry?.model?.at(-1)?.content).trim()
  } finally {
    await harness.close(CONTEXT)
  }
}
