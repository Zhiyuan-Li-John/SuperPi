import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect } from 'vitest'
import { ownerPolicy } from '../../src/cell/policy.ts'
import { Pod, type PodOptions } from '../../src/cell/pod.ts'
import { brain } from './brain.ts'
import { fleet, machines, here, scripted } from './model.ts'

/**
 * A model that plays the Router, the workers with their subagents and the projects' teams, and pods over one data directory, whose machines are
 * directories here. What it opens is closed by `closing`, which the test runs afterwards.
 */
export function stage(closing: (() => Promise<unknown> | void)[], more: Parameters<typeof scripted>[0] = []) {
  const model = scripted(more)
  model.reply = brain()
  const root = mkdtempSync(join(tmpdir(), 'cell-'))
  closing.push(() => rmSync(root, { recursive: true, force: true }))
  const devices = fleet(root)
  closing.push(() => devices.store.close())
  const pod = (name: string, policy = ownerPolicy, more: Partial<PodOptions> = {}) => {
    const reported: unknown[] = []
    const it = new Pod({ name, root, models: model.models, minds: model.minds, connect: here, fleet: devices, hibernate: 3_600_000, policy, report: (error) => reported.push(error), ...more })
    closing.push(() => it.close())
    return Object.assign(it, { reported })
  }
  /** A tenant with the devices named: the first is where its workers work. `work` is that one's directory, `dirs` all by name. */
  const tenant = (...names: string[]) => {
    const id = randomUUID()
    const dirs = Object.fromEntries(names.map((name) => [name, join(root, 'work', id, name)]))
    if (names.length) machines(root, id, dirs)
    return { id, work: dirs[names[0] ?? ''] ?? '', dirs }
  }
  return { model, pod, root, tenant }
}

export type Cell = Awaited<ReturnType<Pod['cell']>>

/** The chat as the person sees it: who said what. What was taken out of it is not there. */
export const chat = (cell: Cell) => cell.terminal.after(0).flatMap((entry) => (entry.kind === 'gone' ? [] : [entry])).map((entry) =>
  entry.kind === 'unhandled' ? `unhandled: ${entry.replyTo}` : `${entry.kind === 'user' ? 'person' : entry.purpose}: ${entry.text}`)

export const say = (cell: Cell, text: string) => cell.terminal.receive({ id: randomUUID(), text, user: 'u1' })
/** The person writes to a ticket, in the ticket's own conversation. */
export const tell = (cell: Cell, ticket: string, text: string) => cell.terminal.receive({ id: randomUUID(), text, user: 'u1', ticket })

/** Waits until the tenant has nothing under way: no agent at work, no Eval, no effect that waits. */
export const quiet = async (cell: Cell) => {
  await expect.poll(async () => {
    await cell.tenant.idle()
    return cell.idle() > 150
  }, { timeout: 20_000, interval: 50 }).toBe(true)
}

export const bash = (command: string) => ({ calls: [{ name: 'bash', args: { command } }] })
