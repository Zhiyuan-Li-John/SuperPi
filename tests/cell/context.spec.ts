import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { unmetered } from '../../src/cell/meter.ts'
import { type Asked, brain, obedient, type Step, words } from '../fixtures/brain.ts'
import { quiet, stage, tell } from '../fixtures/stage.ts'

const call = (name: string, args: Record<string, unknown>): Step => ({ calls: [{ name, args }] })
const history = (args: Record<string, unknown>) => call('read_ticket', { ticket_id: 'current', ...args })
const reply = (asked: Asked) => unmetered(asked.lines.at(-1)!.slice('tool: '.length))

// Exercise the personal Worker's normal compaction policy. Only model answers are scripted.
test('after repeated compaction and handover a worker can distinguish three versions without replaying a write', async () => {
  const closing: (() => Promise<unknown> | void)[] = []
  try {
    const { model, pod, tenant } = stage(closing)
    const { id, work } = tenant('local')
    const padding = ('a'.repeat(95) + '\n').repeat(225)
    const files = Array.from({ length: 14 }, (_, i) => `batch-${i}.txt`)
    for (const file of files) writeFileSync(join(work, file), padding.repeat(2))
    const actions = [call('bash', { command: 'echo started >> runs.txt' })]
    const revision = (value: number, batches: string[]) => {
      writeFileSync(join(work, 'rates.txt'), `rates\n${padding}PRICE-17\n${padding}TAX-${value}`)
      actions.push(...['rates.txt', ...batches].map(path => call('read', { path })), call('ask_human', { question: 'Which revision?' }))
    }
    let summaries = 0, resumed = '', reread = '', searching = true
    const hits: { entry_id: number; excerpt: string }[] = []
    model.reply = asked => {
      const input = asked.lines.join('\n')
      // Preserve facts actually supplied to the summarizer. The model has no access to the test files.
      if (input.startsWith('user: <conversation>')) {
        summaries++
        const facts = ['RULE-K7', 'PRICE-17', 'TAX-3', 'TAX-8', 'TAX-5'].filter(fact => input.includes(fact))
        return words(`Recorded facts: ${facts.join(' ')}`)
      }
      const action = actions.shift()
      if (action) return action
      if (!resumed) {
        resumed = input
        return history({ query: 'TAX-' })
      }
      if (searching) {
        const page = JSON.parse(reply(asked))
        hits.push(...page.results)
        if (page.next_before) return history({ query: 'TAX-', before: page.next_before })
        searching = false
        return call('read', { path: 'rates.txt', offset: 227 })
      }
      reread = reply(asked)
      return words('done')
    }
    const a = pod('pod-a'), first = await a.cell(id)
    revision(3, files.slice(0, 4))
    const ticket = await first.terminal.begin({ id: 'first', user: 'u1', text: 'Keep RULE-K7 and check the batches. Ask me for the revision.' })
    await quiet(first)
    expect(first.tickets()[0]?.question).toBeTruthy()
    for (const [rate, batches] of [[8, files.slice(4, 8)], [5, files.slice(8)]] as const) {
      revision(rate, batches)
      await tell(first, ticket, 'Check the replacement rates and the next batches.')
      await quiet(first)
      expect(first.tickets()[0]?.question).toBeTruthy()
    }
    expect(summaries).toBeGreaterThanOrEqual(2)
    await a.close()

    const b = pod('pod-b'), second = await b.cell(id)
    await tell(second, ticket, 'Use revision Y8.')
    await quiet(second)
    expect(second.tickets()).toMatchObject([{ id: ticket, state: 'completed' }])
    expect(resumed).toContain('RULE-K7')
    expect(resumed).toContain('revision Y8')
    expect(resumed).toContain('<summary>')
    expect(resumed).not.toContain('TAX-3')
    expect(hits.map(hit => hit.excerpt.match(/TAX-\d+/)?.[0])).toEqual(['TAX-5', 'TAX-8', 'TAX-3'])
    expect(new Set(hits.map(hit => hit.entry_id)).size).toBe(3)
    expect(reread).toContain('PRICE-17')
    expect(reread).toContain('TAX-5')
    expect(readFileSync(join(work, 'runs.txt'), 'utf8')).toBe('started\n')
    expect([...a.reported, ...b.reported]).toEqual([])
  } finally {
    for (const close of closing.reverse()) await close()
  }
}, 20_000)

test('read_ticket pages the recorded text after replacement, without following a different ticket or its own results', async () => {
  const closing: (() => Promise<unknown> | void)[] = []
  try {
    const { model, pod, tenant } = stage(closing)
    const { id, work } = tenant('local')
    const source = join(work, 'batch.txt')
    const text = 'a'.repeat(19_999) + '😀' + '收'.repeat(8000) + ' old-end'
    writeFileSync(source, text)
    const cell = await pod('a').cell(id)
    let index = 0, entry = 0, page: { result_version?: string; next_offset?: number } = {}
    const answers: string[] = []
    model.reply = asked => {
      const response = reply(asked)
      answers.push(response)
      switch (index++) {
        case 0: return call('read', { path: 'batch.txt' })
        case 1:
          writeFileSync(source, 'replacement')
          return history({ query: 'old-end' })
        case 2:
          entry = JSON.parse(response).results[0].entry_id
          return history({ entry_id: entry })
        case 3:
          page = JSON.parse(response)
          return history({ entry_id: entry, offset: page.next_offset, result_version: page.result_version })
        case 4: return history({ entry_id: entry, offset: 20_000 })
        case 5: return history({ entry_id: entry, result_version: 'stale' })
        case 6: return history({ query: 'old-end' })
        case 7: return history({ query: 'private-request' })
        case 8: return history({ entry_id: entry - 1 })
        default: return words('ready')
      }
    }
    const other = await cell.terminal.begin({ id: 'one', user: 'u1', text: 'private-request' })
    await quiet(cell)
    expect(JSON.parse(answers[2]!).results).toMatchObject([{ tool: 'read', error: false, chars: text.length }])
    expect(page.next_offset).toBe(19_999)
    expect(JSON.parse(answers[3]!).result + JSON.parse(answers[4]!).result).toBe(text)
    expect(answers[5]).toContain('Invalid result offset')
    expect(answers[6]).toContain('changed')
    expect(JSON.parse(answers[7]!).results).toHaveLength(1)
    expect(JSON.parse(answers[8]!).results).toEqual([])
    expect(answers[9]).toContain('No such tool output')
    const attempts = [history({ ticket_id: other, entry_id: entry }), history({ query: 'old-end' })]
    const checks: string[] = []
    model.reply = asked => {
      checks.push(reply(asked))
      return attempts.shift() ?? words('finished')
    }
    await cell.terminal.begin({ id: 'two', user: 'u1', text: 'another ticket' })
    await quiet(cell)
    expect(checks[1]).toContain('only available')
    expect(JSON.parse(checks[2]!).results).toEqual([])
    expect(readFileSync(source, 'utf8')).toBe('replacement')
  } finally {
    for (const close of closing.reverse()) await close()
  }
}, 15_000)

test('only a returned delegation selects its own tool outputs across restart, with the original device', async () => {
  const closing: (() => Promise<unknown> | void)[] = []
  try {
    const { model, pod, tenant } = stage(closing)
    const { id, dirs } = tenant('local', 'second')
    const note = join(dirs.second!, 'note.txt')
    const original = 'internal-row-17\n' + 'a'.repeat(20_000) + 'old-end'
    writeFileSync(note, original)
    writeFileSync(join(dirs.local!, 'note.txt'), 'sibling-row')
    model.reply = brain({ ...obedient,
      assignment: () => [
        { calls: ['local', 'second'].map(machine => ({ name: 'subagent', args: { machine, task: 'Check ' + machine } })) },
        history({ query: 'internal-row-17' }), history({ query: 'verified-' }), call('ask_human', { question: 'Which row?' }),
      ],
      subagent: task => [call('read', { path: 'note.txt' }), words(task === 'Check second' ? 'verified-73' : 'verified-21')],
    })
    const a = pod('a'), cell = await a.cell(id)
    const ticket = await cell.terminal.begin({ id: 'check', user: 'u1', machine: 'local', text: 'Verify' })
    await quiet(cell)
    const worker = model.asked.filter(a => a.system.includes('You are a SuperPi Worker'))
    expect(JSON.parse(reply(worker.at(-2)!)).results).toEqual([])
    const results: { tool: string; entry_id: number; excerpt: string }[] = JSON.parse(reply(worker.at(-1)!)).results
    expect(results).toHaveLength(2)
    const source = results.find(r => r.excerpt === '[Machine: second]\nverified-73')!.entry_id
    const sibling = results.find(r => r.excerpt === 'verified-21')!.entry_id
    await a.close()
    writeFileSync(note, 'overwritten')
    const answers: string[] = []
    let entry = 0
    model.reply = asked => {
      const response = reply(asked)
      answers.push(response)
      switch (answers.length) {
        case 1: return history({ subagent_entry: source, query: 'internal-row-17' })
        case 2:
          entry = JSON.parse(response).results[0].entry_id
          return history({ subagent_entry: source, entry_id: entry })
        case 3: {
          const page = JSON.parse(response)
          return history({ subagent_entry: source, entry_id: entry, offset: page.next_offset, result_version: page.result_version })
        }
        case 4: return history({ subagent_entry: sibling, entry_id: entry })
        case 5: return history({ subagent_entry: entry })
        case 6: return history({ entry_id: entry })
        case 7: return history({ subagent_entry: source, query: 'Check second' })
        case 8: return history({ ticket_id: ticket, subagent_entry: source })
        default: return words('finished')
      }
    }
    const next = await pod('b').cell(id)
    await tell(next, ticket, 'Recover the earlier value.')
    await quiet(next)
    expect(JSON.parse(answers[1]!)).toMatchObject({ machine: 'second', subagent_entry: source, results: [{ tool: 'read' }] })
    expect(JSON.parse(answers[2]!).result + JSON.parse(answers[3]!).result).toBe(original)
    expect(answers[4]).toContain('No such tool output')
    expect(answers[5]).toContain('entry_id of a subagent result')
    expect(answers[6]).toContain('No such tool output')
    expect(JSON.parse(answers[7]!).results).toEqual([])
    expect(answers[8]).toContain('only available')
    expect(readFileSync(note, 'utf8')).toBe('overwritten')
  } finally {
    for (const close of closing.reverse()) await close()
  }
})

test('a search can page past unrelated results and recover a failed command without executing it again', async () => {
  const closing: (() => Promise<unknown> | void)[] = []
  try {
    const { model, pod, tenant } = stage(closing)
    const { id, work } = tenant('local')
    const cell = await pod('a').cell(id)
    writeFileSync(join(work, 'notice.txt'), 'normal')
    const actions = [
      call('bash', { command: 'echo once >> runs.txt; echo error-X41; exit 1' }),
      ...Array.from({ length: 21 }, () => call('read', { path: 'notice.txt' })),
      history({ query: 'error-X41' }),
    ]
    const pages: { next_before?: number; results: { tool: string; error: boolean; excerpt: string }[] }[] = []
    model.reply = asked => {
      const step = actions.shift()
      if (step) return step
      const page = JSON.parse(reply(asked))
      pages.push(page)
      if (page.next_before && pages.length < 3) return history({ query: 'error-X41', before: page.next_before })
      return words('done')
    }
    await cell.terminal.begin({ id: 'incident', user: 'u1', text: 'check the failed run' })
    await quiet(cell)
    expect(pages[0]).toMatchObject({ results: [], next_before: expect.any(Number) })
    expect(pages.flatMap(page => page.results)).toEqual([
      expect.objectContaining({ tool: 'bash', error: true, excerpt: expect.stringContaining('error-X41') }),
    ])
    expect(readFileSync(join(work, 'runs.txt'), 'utf8')).toBe('once\n')
  } finally {
    for (const close of closing.reverse()) await close()
  }
}, 15_000)
