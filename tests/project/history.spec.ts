import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context'
import { CompactionTask, createRegistry, defineExtension, Harness, hook } from '@earendil-works/pi-durable'
import { MemoryStorage } from '@earendil-works/pi-durable/storage/memory'
import { expect, test } from 'vitest'
import { ftsQuery, HistorySearch } from '../../src/project/history-search.ts'
import { historyTools } from '../../src/project/history.ts'
import { type Step, words } from '../fixtures/brain.ts'
import { scripted } from '../fixtures/model.ts'

test('history uses the actual compaction boundary and only the caller’s immutable entries', async () => {
  const registry = createRegistry(), model = scripted(), index = new HistorySearch()
  const tools = historyTools(() => root.id, index)
  registry.install(defineExtension({ name: 'test-history', tools, hooks: [
    hook(CompactionTask, { beforeCompact: () => ({ kind: 'summary', summary: 'No identifiers retained.' }) }),
  ] }))
  const harness = await Harness.open(new MemoryStorage(), { registry, models: model.models }, ctx)
  const root = await harness.root(ctx, { agent: { model: model.model, tools, compaction: { keepRecentTokens: 1 } } })
  harness.resume()
  try {
    const submit = async (text: string, steps: Step[]) => {
      model.reply = () => steps.shift() ?? words('Done.')
      const s = await (await root.submit({ type: 'input', content: text }, ctx)).wait(ctx)
      expect(s.status).toBe('done')
      return s.type === 'input' && s.status === 'done' ? s.entry : undefined
    }
    const first = await submit('冻结版本山茶花 alpha_21', [words('source-391')])
    await submit('New period', [words('Ready.')])
    const other = await harness.createConversation({ ownership: { kind: 'ownerless' } }, ctx)
    const hidden = await other.submit({ type: 'write', entry: { kind: 'project.request',
      model: [{ role: 'user', content: '山茶花 PEER', timestamp: Date.now() }] } }, ctx)
    await hidden.wait(ctx)
    const peer = (await other.entries({}, 1, undefined, ctx)).items[0]!.id
    await harness.waitForTask(await root.compact(undefined, ctx), ctx)
    await root.waitForIdle(ctx)
    const active = await root.context(ctx)
    expect(active.head?.kind).toBe('pi.compaction')
    expect(JSON.stringify(active.messages)).not.toContain('source-391')
    const call = (name: string, args: object) => ({ calls: [{ name, args: { ...args } }] })
    await submit('新版山茶花 beta', [
      call('history_search', { query: '山茶花', all: true }),
      call('history_search', { query: '山茶花' }),
      call('history_read', { mode: 'tail', count: 20 }),
      call('history_read', { mode: 'items', entries: [first, peer], around: 0 }),
      call('history_read', { mode: 'range', from: first, limit: 1 }),
      call('history_read', { mode: 'items', entries: [first], around: 2 }),
      call('history_search', { query: '"冻结版本" alpha_2*' }),
    ])
    const replies = model.asked.at(-1)!.lines.filter(l => l.startsWith('tool: ')).map(l => JSON.parse(l.slice(6)))
    const [all, old, tail, exact, range, around, phrase] = replies
    expect(all.hits).toHaveLength(2)
    expect(old.hits).toMatchObject([{ entry: first }])
    expect(phrase.hits).toMatchObject([{ entry: first }])
    expect(tail.boundary).toBe(active.head?.head)
    expect(JSON.stringify(tail)).toContain('source-391')
    expect(exact.entries).toMatchObject([{ entry: first, text: '冻结版本山茶花 alpha_21' }])
    expect(exact.missing).toEqual([peer])
    expect(range.entries).toEqual(exact.entries)
    expect(range.next_from).toBeGreaterThan(first!)
    expect(JSON.stringify(around)).toContain('source-391')
    expect(JSON.stringify(replies)).not.toContain('PEER')
  } finally {
    await harness.close(ctx)
    index.close()
  }
})

test('search treats operator names as words and never runs raw FTS syntax', () => {
  expect(ftsQuery('tx.draft "last name" rev*')).toBe('"tx draft" AND "last name" AND "rev"*')
  expect(ftsQuery('red OR blue')).toBe('"red" AND "OR" AND "blue"')
  expect(ftsQuery('() : *')).toBeUndefined()
})
