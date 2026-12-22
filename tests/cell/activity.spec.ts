import { afterEach, describe, expect, test } from 'vitest'
import type { TaskGraph, TaskGraphNode } from '@earendil-works/pi-durable'
import { activityOf } from '../../src/cell/activity.ts'
import type { Notice } from '../../src/cell/cell.ts'
import { brain, obedient } from '../fixtures/brain.ts'
import { quiet, say, stage } from '../fixtures/stage.ts'

describe('what a Session\'s agent is doing, from its harness\'s stored state', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })

  const graph = (...states: (Partial<TaskGraphNode> & Pick<TaskGraphNode, 'state'>)[]): TaskGraph =>
    ({ tasks: Object.fromEntries(states.map((node, id) => [String(id), { id, kind: 'k', conversationId: 0, background: false, abortRequested: false, conversations: [], ...node }])) }) as unknown as TaskGraph
  const asleep = (signals: { signal: string; key: string }[] = [], until?: number) => ({ state: { status: 'sleeping' as const, phase: 'p', signals, ...(until ? { until } : {}) } })
  const running = { state: { status: 'running' as const, phase: 'p' } }

  test('working while a task is live, waiting when all that is live sleeps on signals, else settled or failed by how the last run ended', () => {
    expect(activityOf(graph(running), undefined)).toBe('working')
    // A subagent and what waits for its answer are background tasks, and the ticket's work all the same.
    expect(activityOf(graph({ ...running, background: true }), undefined)).toBe('working')
    expect(activityOf(graph(asleep([{ signal: 'answer', key: 'a' }]), running), undefined)).toBe('working')
    expect(activityOf(graph(asleep([{ signal: 'answer', key: 'a' }]), asleep([{ signal: 'answer', key: 'b' }])), undefined)).toBe('waiting')
    // Asleep until a time is not waiting for anyone.
    expect(activityOf(graph(asleep([], 5)), undefined)).toBe('working')
    // A task no definition here takes cannot go on: it holds nothing up.
    expect(activityOf(graph({ ...running, blocked: 'missing_task' } as never), undefined)).toBe('settled')
    expect(activityOf(graph(), {})).toBe('settled')
    expect(activityOf(graph(), { runFailure: { reason: 'model_error' } as never })).toBe('failed')
    expect(activityOf(graph(running), { runFailure: { reason: 'model_error' } as never })).toBe('working')
  })

  test('a worker whose model fails ends without an answer: the ticket fails with the reason, and waits for the person', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient, assignment: () => [{ error: 'the provider is down' }] })
    const a = pod('pod-a'), { id } = tenant('local')
    const notices: Notice[] = []
    a.subscribe(id, (notice) => notices.push(notice))
    const cell = await a.cell(id)
    await say(cell, 'do something')
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ state: 'person/failed', working: false, summary: expect.stringMatching(/^任务在执行中出错停下了，没有得到结果（The agent's work ended without an answer: .*the provider is down.* \(model_error\)）/) }])
    expect(notices.filter((notice) => notice.type === 'activity' && notice.session === cell.tickets()[0]!.id).at(-1)).toMatchObject({ working: false })
    expect(cell.agents.sessions).toEqual([])
    expect(a.reported).toEqual([])
  }, 60_000)
})
