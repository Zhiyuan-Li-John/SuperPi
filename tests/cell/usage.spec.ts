import { afterEach, describe, expect, test } from 'vitest'
import { ownerPolicy } from '../../src/cell/policy.ts'
import type { Usage } from '../../src/cell/usage.ts'
import type { Mind } from '../../src/llm.ts'
import { brain, obedient, type Step, words } from '../fixtures/brain.ts'
import { chat, quiet, say, stage } from '../fixtures/stage.ts'

describe('what the models cost a person in a day, and how much a day may cost', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })
  const call = (name: string, args: Record<string, unknown>): Step => ({ calls: [{ name, args }] })
  /** A call of a model that cost `dollars`: the model of the tests costs nothing. */
  const spent = (dollars: number): Parameters<Usage['add']>[0] => ({ provider: 'faux', model: 'faux-1',
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: dollars } } })
  const OVER = (cost: string) => `模型用量已经到了每天的上限（已用 $${cost}，上限 $2.00），北京时间早上 8 点起重新计算。`

  test('a summary receipt survives a restart and day change, scoped to the tenant and model', async () => {
    const { pod, tenant } = stage(closing)
    const { id } = tenant(), a = pod('a'), first = await a.cell(id)
    first.usage.add(spent(1), 'r1')
    await a.close()
    const b = pod('b'), second = await b.cell(id)
    second.usage.add(spent(1), 'r1')
    expect(second.usage.today().models).toMatchObject([{ calls: 1, cost: 1 }])
    second.tenant.store.db.prepare('UPDATE usage SET day = ?').run('2000-01-01')
    second.usage.add(spent(1), 'r1')
    expect(second.usage.today().models).toEqual([])
    second.usage.add({ ...spent(2), model: 'another' }, 'r1')
    second.usage.add(spent(1), 'r2')
    expect(second.usage.today().cost).toBe(3)
    const other = await b.cell(tenant().id)
    other.usage.add(spent(1), 'r1')
    expect(other.usage.today().cost).toBe(1)
  })

  test('a failed daily write leaves the summary receipt available for replay', async () => {
    const { pod, tenant } = stage(closing)
    const cell = await pod('a').cell(tenant().id)
    const db = cell.tenant.store.db
    db.exec("CREATE TEMP TRIGGER reject_charge BEFORE INSERT ON usage BEGIN SELECT RAISE(ABORT, 'write failed'); END")
    expect(() => cell.usage.add(spent(1), 'r1')).toThrow('write failed')
    db.exec('DROP TRIGGER reject_charge')
    cell.usage.add(spent(1), 'r1')
    cell.usage.add(spent(1), 'r1')
    expect(cell.usage.today().models).toMatchObject([{ calls: 1, cost: 1 }])
  })

  test('every call of a model is counted for the person\'s day by the model that was asked: the Router\'s, the worker\'s, its subagent\'s and memory\'s', async () => {
    const { model, pod, tenant } = stage(closing, ['small', 'large', 'mid', 'notes'].map((id) => ({ id })))
    model.reply = brain({ ...obedient, assignment: () => [call('subagent', { task: 'look' }), words('it looked')], subagent: () => [{ text: 'seen' }] })
    const mind = (modelId: string): Mind => ({ provider: 'faux', modelId, thinking: 'off' })
    const a = pod('pod-a', ownerPolicy, { minds: { ...model.minds, router: mind('small'), worker: mind('large'), subagent: mind('mid'), memory: mind('notes') } })
    const { id } = tenant('local'), cell = await a.cell(id)
    await say(cell, 'have it looked at')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: it looked')
    /** How often each model was asked, as the model itself counted. */
    const asked = () => Object.fromEntries(['large', 'mid', 'notes', 'small'].map((name) => [`faux/${name}`, model.thought.filter((one) => one.model === name).length]))
    const counted = (usage: Usage) => Object.fromEntries(usage.today().models.map((one) => [one.model, one.calls]).sort())
    await expect.poll(() => counted(cell.usage)['faux/notes'], { timeout: 20_000, interval: 50 }).toBeGreaterThan(0)
    await quiet(cell)
    expect(counted(cell.usage)).toEqual(asked())
    expect(Object.values(asked()).every((calls) => calls > 0)).toBe(true)
    const day = cell.usage.today()
    expect(day).toMatchObject({ day: new Date().toISOString().slice(0, 10), cost: 0 })
    // A deployment that says nothing of what a day may cost limits nobody.
    expect(day).not.toHaveProperty('limit')
    expect(cell.usage.over()).toBeUndefined()
    for (const one of day.models) {
      expect(one.input + one.cached).toBeGreaterThan(0)
      expect(one.output).toBeGreaterThan(0)
    }
    // Another person's day is their own.
    expect((await a.cell(tenant('local').id)).usage.today().models).toEqual([])
    // The day is kept with the person: the pod that has them next goes on counting from it.
    await a.close()
    const b = pod('pod-b'), next = await b.cell(id)
    expect(counted(next.usage)).toEqual(asked())
    expect([...a.reported, ...b.reported]).toEqual([])
  }, 60_000)

  test('one who spent what a day may cost starts no work that day: a ticket that was to start fails with words for them, and the next day\'s work starts as ever', async () => {
    const { model, pod, tenant } = stage(closing)
    const a = pod('pod-a', ownerPolicy, { budget: 2 }), cell = await a.cell(tenant('local').id)
    await say(cell, 'first job')
    await quiet(cell)
    expect(chat(cell)).toEqual(['person: first job', 'acknowledgement: 已开始处理。', 'reply: done: first job'])
    expect(cell.usage.today()).toMatchObject({ cost: 0, limit: 2 })
    expect(cell.usage.over()).toBeUndefined()

    // Short of it, work starts; at it, none does.
    cell.usage.add(spent(1.5))
    expect(cell.usage.over()).toBeUndefined()
    cell.usage.add(spent(0.5))
    expect(cell.usage.today()).toMatchObject({ cost: 2, limit: 2 })
    expect(cell.usage.over()).toBe(OVER('2.00'))
    const before = model.asked.length
    await say(cell, 'second job')
    await quiet(cell)
    expect(chat(cell).slice(3)).toEqual(['person: second job', 'acknowledgement: 已开始处理。', `reply: 任务没有开始：${OVER('2.00')}那之后可以告诉我重试。`])
    expect(cell.tickets()[0]).toMatchObject({ title: 'second job', state: 'person/failed', working: false })
    // No worker was asked: only the Router, which took the message.
    expect(model.asked.slice(before).every((asked) => asked.system.includes('You are the orchestrator'))).toBe(true)

    // What was spent is yesterday's.
    cell.tenant.store.db.prepare('UPDATE usage SET day = ?').run('2000-01-01')
    expect(cell.usage.today()).toMatchObject({ cost: 0, limit: 2, models: [] })
    expect(cell.usage.over()).toBeUndefined()
    await say(cell, 'third job')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: done: third job')
    expect(a.reported).toEqual([])
  }, 60_000)
})
