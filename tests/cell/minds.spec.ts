import { afterEach, describe, expect, test } from 'vitest'
import { ownerPolicy } from '../../src/cell/policy.ts'
import type { Mind } from '../../src/llm.ts'
import { brain, obedient, type Step, words } from '../fixtures/brain.ts'
import { chat, quiet, say, stage } from '../fixtures/stage.ts'

describe('which model thinks where: the Router, a ticket\'s worker, its subagents, and memory', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })
  const call = (name: string, args: Record<string, unknown>): Step => ({ calls: [{ name, args }] })
  /** Models that think, beside the one of every other test. */
  const MODELS = ['small', 'large', 'mid', 'notes'].map((id) => ({ id, reasoning: true }))
  const mind = (modelId: string, thinking: Mind['thinking']): Mind => ({ provider: 'faux', modelId, thinking })
  const PLACES = [['router', 'You are the orchestrator'], ['worker', 'You are a SuperPi Worker'], ['subagent', 'You are a subagent working on'], ['memory', 'agent memory system']] as const
  /** Which models each place asked, and how hard they were to think. */
  const thought = (model: { thought: { system: string; model: string; thinking: string }[] }) => Object.fromEntries(PLACES.map(([place, told]) =>
    [place, [...new Set(model.thought.filter((one) => one.system.includes(told)).map((one) => `${one.model}:${one.thinking}`))]]))
  const script = () => brain({ ...obedient,
    assignment: () => [call('subagent', { task: 'look' }), words('it looked')],
    input: () => [call('subagent', { task: 'look again' }), words('it looked again')],
    subagent: (task) => [{ text: task.includes('again') ? 'seen again' : 'seen' }],
  })

  test('each is asked of the model the deployment has for it, thinking as hard as it says', async () => {
    const { model, pod, tenant } = stage(closing, MODELS)
    model.reply = script()
    const minds = { ...model.minds, router: mind('small', 'off'), worker: mind('large', 'high'), subagent: mind('mid', 'low'), memory: mind('notes', 'medium') }
    const a = pod('pod-a', ownerPolicy, { minds })
    const cell = await a.cell(tenant('local').id)
    await say(cell, 'have it looked at')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: it looked')
    await expect.poll(() => thought(model).memory, { timeout: 20_000, interval: 50 }).toEqual(['notes:medium'])
    expect(thought(model)).toEqual({ router: ['small:off'], worker: ['large:high'], subagent: ['mid:low'], memory: ['notes:medium'] })
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a deployment that has another model for a place goes on with it in the conversation there is, a worker\'s, and in the subagents it calls from then on', async () => {
    const { model, pod, tenant } = stage(closing, MODELS)
    model.reply = script()
    const a = pod('pod-a', ownerPolicy, { minds: { ...model.minds, worker: mind('large', 'high'), subagent: mind('mid', 'low') } }), { id } = tenant('local')
    const first = await a.cell(id)
    await say(first, 'have it looked at')
    await quiet(first)
    expect(thought(model)).toMatchObject({ worker: ['large:high'], subagent: ['mid:low'] })
    await a.close()

    model.thought.length = 0
    const b = pod('pod-b', ownerPolicy, { minds: { ...model.minds, worker: mind('mid', 'off'), subagent: mind('large', 'max') } })
    const next = await b.cell(id)
    await say(next, 'and look again')
    await quiet(next)
    expect(chat(next).at(-1)).toBe('reply: it looked again')
    expect(thought(model)).toMatchObject({ worker: ['mid:off'], subagent: ['large:max'] })
    expect(b.reported).toEqual([])
  }, 60_000)
})
