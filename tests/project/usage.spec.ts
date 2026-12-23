import type { AssistantMessage } from '@earendil-works/pi-ai'
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { ownerPolicy } from '../../src/cell/policy.ts'
import { quiet, stage } from '../fixtures/stage.ts'

const closing: (() => Promise<unknown> | void)[] = []
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close()
})

// pi keeps the most recent 20k tokens. The second request fills that tail and leaves the first to
// summarize. A 32k window blocks generation for it, while 60k lets the summary run in the background.
test.each([
  { role: 'lead', contextWindow: 32_000, attempts: 2 },
  { role: 'member', contextWindow: 60_000, attempts: 1 },
])('automatic compaction of a $role counts each answered attempt alongside ordinary calls, once across pods', async ({ role, contextWindow, attempts }) => {
  const { model, pod, tenant, root } = stage(closing, [{ id: 'short', contextWindow }])
  const cloud = join(root, 'cloud')
  mkdirSync(join(cloud, 'workspace'), { recursive: true })
  const open = (name: string) => pod(name, ownerPolicy, {
    minds: { ...model.minds, [role]: { ...model.minds.lead, modelId: 'short' } }, budget: attempts,
    cloud: { host: 'cloud.test', port: 22, user: 'user', key: join(root, 'cloud.key'), hostKey: 'ssh-ed25519 AAAA', folder: join(cloud, 'workspace') },
  })
  const answers: AssistantMessage[] = []
  const stream = model.models.streamSimple.bind(model.models)
  model.models.streamSimple = (...args) => {
    const events = stream(...args)
    void events.result().then((message) => answers.push(message))
    return events
  }
  let summaries = 0
  model.models.completeSimple = async (model) => {
    const retry = ++summaries < attempts
    const message = fauxAssistantMessage(retry ? '' : 'earlier work', {
      ...(retry ? { stopReason: 'error', errorMessage: '429 rate limit exceeded' } : {}),
      ...(role === 'lead' ? { responseId: `summary-${summaries}` } : {}),
    })
    const answer = { ...message, provider: model.provider, model: model.id,
      usage: { input: 17, cacheWrite: 5, cacheRead: 6, output: 3, totalTokens: 31, cost: { ...message.usage.cost, total: 1 } } }
    answers.push(answer)
    return answer
  }
  model.reply = () => ({ text: 'done' })
  const a = open('first'), { id } = tenant()
  let cell = await a.cell(id)
  const project = await cell.projects.create('study')
  const to = role === 'member' ? 'reader' : 'lead'
  if (role === 'member') await (await cell.projects.team(project.id)).enroll(to, 'Read the source.')
  await cell.projects.say(project.id, { id: 'first', text: 'earlier work', to })
  await quiet(cell)
  expect(summaries).toBe(0)
  // A second tenant opens a team over the very same model catalogue.
  const resume = open('resume'), other = await resume.cell(tenant().id)
  await other.projects.team((await other.projects.create('separate')).id)
  const next = { id: 'second', text: 'detail '.repeat(10_500), to }
  const ticket = await cell.projects.say(project.id, next)
  // Transfer the active project during pi's retry backoff. A replay of the first receipt
  // must not exhaust the budget before the second attempt actually answers.
  if (attempts > 1) {
    await expect.poll(() => cell.usage.today().cost).toBe(1)
    await a.close()
    cell = await resume.cell(id)
    const first = answers.find(m => m.responseId === 'summary-1')!
    cell.usage.add(first, first.responseId)
    expect(cell.usage.today().cost).toBe(1)
  }
  await quiet(cell)
  expect(summaries).toBe(attempts)
  expect(answers).toHaveLength(2 + attempts)
  const sum = (field: 'input' | 'cacheWrite' | 'cacheRead' | 'output') => answers.reduce((n, m) => n + m.usage[field], 0)
  const day = cell.usage.today()
  expect(day.models).toEqual([{ model: 'faux/short', calls: answers.length, input: sum('input') + sum('cacheWrite'),
    cached: sum('cacheRead'), output: sum('output'), cost: attempts }])
  expect(cell.projects.budget(project.id)).toMatchObject({ cost: day.cost, calls: answers.length })
  expect(other.usage.today().models).toEqual([])
  await a.close()
  await resume.close()
  const b = open('second'), reopened = await b.cell(id)
  expect(await reopened.projects.say(project.id, next)).toBe(ticket)
  await expect(reopened.projects.say(project.id, { id: 'third', text: 'more', to })).rejects.toThrow('上限')
  await quiet(reopened)
  expect(reopened.usage.today()).toEqual(day)
  expect(summaries).toBe(attempts)
  expect([...a.reported, ...resume.reported, ...b.reported]).toEqual([])
}, 30_000)
