import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { words } from '../fixtures/brain.ts'
import { bash, type Cell, quiet, stage, tell } from '../fixtures/stage.ts'

describe('personal tasks across interruptions', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })
  const begin = (cell: Cell, id: string) => cell.terminal.begin({ id, text: id, user: 'u1', machine: 'local' })
  const post = bash('echo posted >> journal; cat journal')
  const outage = { error: '503 Service Unavailable' }

  test('the Worker sees a refused inexact edit, then can change only the intended text', async () => {
    const { model, pod, tenant } = stage(closing)
    const { id, work } = tenant('local')
    const cell = await pod('exact').cell(id)
    const before = '\uFEFF“keep”\r\n🧾　“draft”　— note   \nEND'
    const file = join(work, 'day.txt')
    writeFileSync(file, before)
    const replace = (oldText: string) => ({ calls: [{ name: 'edit', args: { path: 'day.txt', oldText, newText: '“final”' } }] })
    const steps = [replace('"draft"'), replace('“draft”'), words('done')]
    model.reply = () => steps.shift() ?? words('unexpected')
    await begin(cell, 'revise the label')
    await quiet(cell)
    expect(model.asked[1]!.lines.at(-1)).toContain('exact match')
    expect(model.asked[2]!.lines.at(-1)).toContain('Successfully replaced')
    expect(readFileSync(file)).toEqual(Buffer.from(before.replace('draft', 'final')))
  })

  test('a transient model outage repeats the request with the same tool result, without repeating the command', async () => {
    const { model, pod, tenant } = stage(closing)
    const { id, work } = tenant('local')
    const cell = await pod('pod-a').cell(id)
    const steps = [post, outage, words('confirmed')]
    model.reply = () => steps.shift() ?? words('unexpected')
    const ticket = await begin(cell, 'post once')
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ id: ticket, state: 'completed', summary: 'confirmed' }])
    expect(model.asked).toHaveLength(3)
    for (const attempt of model.asked.slice(1)) expect(attempt.lines.at(-1)).toContain('posted')
    expect(readFileSync(join(work, 'journal'), 'utf8')).toBe('posted\n')
  }, 30_000)

  test.each([
    { error: outage.error, attempts: 4 },
    { error: '429 insufficient_quota', attempts: 1 },
  ])('a persistent $error ends visibly and stays ended on takeover', async ({ error, attempts }) => {
    const { model, pod, tenant } = stage(closing)
    const { id, work } = tenant('local')
    const a = pod('pod-a'), cell = await a.cell(id)
    model.reply = () => model.asked.length === 1 ? post : { error }
    const ticket = await begin(cell, 'post once')
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ id: ticket, state: 'person/failed', working: false, summary: expect.stringContaining(error) }])
    expect(model.asked).toHaveLength(1 + attempts)
    const count = cell.terminal.after(0).length
    await a.close()
    const next = await pod('pod-b').cell(id)
    await quiet(next)
    expect(next.tickets()).toMatchObject([{ id: ticket, state: 'person/failed', working: false }])
    expect(next.terminal.after(0)).toHaveLength(count)
    expect(model.asked).toHaveLength(1 + attempts)
    expect(readFileSync(join(work, 'journal'), 'utf8')).toBe('posted\n')
  }, 40_000)

  test.each(['device', 'initial files', 'follow-up files'])('a stop during preparation (%s) prevents the pending command from starting', async phase => {
    const { model, pod, tenant } = stage(closing)
    const { id, work } = tenant('local')
    const cell = await pod('pod-a').cell(id)
    let release!: () => void, checking = false
    const gate = new Promise<void>(resolve => { release = resolve })
    const follow = phase === 'follow-up files'
    const steps = [...(follow ? [words('ready')] : []), post, words('done')]
    model.reply = () => steps.shift() ?? words('unexpected')
    const existing = follow ? await begin(cell, 'prepare') : undefined
    if (existing) await quiet(cell)
    if (phase === 'device') cell.machines.reachable = async () => { checking = true; await gate; return true }
    else cell.uploads.told = async () => { checking = true; await gate; return [] }
    const ticket = existing ?? await begin(cell, 'withdraw before starting')
    try {
      if (existing) await tell(cell, ticket, 'withdraw before starting')
      await expect.poll(() => checking, { timeout: 5000 }).toBe(true)
      await cell.tenant.run(() => cell.tenant.engine.stopTicket(ticket, 'Stopped by the person'))
    } finally { release() }
    await quiet(cell)
    expect(cell.tenant.store.threads.active()).toHaveLength(0)
    expect(cell.tickets()).toMatchObject([{ id: ticket, state: 'stopped', working: false }])
    expect(existsSync(join(work, 'journal'))).toBe(false)
    expect(model.asked).toHaveLength(follow ? 1 : 0)
  }, 30_000)

  test('simultaneous launches share the worker limit even before the device answers', async () => {
    const { model, pod, tenant } = stage(closing)
    const { id, work } = tenant('local')
    const cell = await pod('pod-a', undefined, { workers: 1 }).cell(id)
    let checking = 0, peak = 0
    cell.machines.reachable = async () => {
      peak = Math.max(peak, ++checking)
      await new Promise(resolve => setTimeout(resolve, 100))
      checking--
      return true
    }
    model.reply = ({ lines }) => lines.at(-1)?.startsWith('tool:') ? words('done') : post
    await Promise.all([begin(cell, 'one'), begin(cell, 'two')])
    await quiet(cell)
    expect(peak).toBe(1)
    expect(readFileSync(join(work, 'journal'), 'utf8')).toBe('posted\nposted\n')
    expect(cell.tickets().map(t => t.state)).toEqual(['completed', 'completed'])
  }, 30_000)

  test('stopping a queued ticket on a busy machine prevents its launch when the slot opens', async () => {
    const { model, pod, tenant } = stage(closing)
    const { id, work } = tenant('local')
    const cell = await pod('pod-a', undefined, { workers: 1 }).cell(id)
    model.reply = ({ lines }) => {
      if (lines.at(-1)?.startsWith('tool:')) return words('done')
      if (lines[0]?.includes('first job')) return bash('echo first >> journal; while [ ! -f release ]; do sleep 0.1; done')
      return bash(lines[0]?.includes('cancel this') ? 'echo cancelled >> journal' : 'echo last >> journal')
    }
    const first = await begin(cell, 'first job')
    const file = join(work, 'journal')
    await expect.poll(() => existsSync(file), { timeout: 5000 }).toBe(true)
    const stopped = await begin(cell, 'cancel this')
    const last = await begin(cell, 'last job')
    await cell.tenant.run(() => cell.tenant.engine.stopTicket(stopped, 'Stopped by the person'))
    expect(cell.agents.sessions).toEqual([first])
    writeFileSync(join(work, 'release'), '')
    await expect.poll(() => readFileSync(file, 'utf8'), { timeout: 3000 }).toBe('first\nlast\n')
    await quiet(cell)
    const state = (ticket: string) => cell.tickets().find(t => t.id === ticket)?.state
    expect([first, stopped, last].map(state)).toEqual(['completed', 'stopped', 'completed'])
    expect(readFileSync(file, 'utf8')).toBe('first\nlast\n')
    expect(model.asked).toHaveLength(4)
  }, 30_000)
})
