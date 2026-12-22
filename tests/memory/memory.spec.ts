import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, test } from 'vitest'
import { workerCall, type WorkerHost } from '../../src/cell/worker.ts'
import { unmetered } from '../../src/cell/meter.ts'
import { clip, redact } from '../../src/memory/keeper.ts'
import { MemoryStore, type TaskRecord } from '../../src/memory/store.ts'
import { render } from '../../src/memory/transcript.ts'
import { type Asked, brain, type Card, cardOf, listed, obedient, words } from '../fixtures/brain.ts'
import type { Remembering } from '../fixtures/model.ts'
import { chat, quiet, say, stage } from '../fixtures/stage.ts'

const closing: (() => Promise<unknown> | void)[] = []
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close()
})

const call = (name: string, args: Record<string, unknown>) => ({ calls: [{ name, args }] })
const merging = (asked: Remembering) => asked.system.includes('into their global profile')
/** The last thing the Router was told under `key`. */
const told = (asked: Asked, key: string) => asked.system.slice(asked.system.lastIndexOf(`<${key}>`)).split(`</${key}>`)[0]!
const router = (model: { asked: Asked[] }) => model.asked.filter((asked) => asked.system.includes('You are the orchestrator'))
const card = (asked: Asked): Card => cardOf(asked.lines.findLast((line) => line.startsWith('user: {"kind":"candidate"'))!)

describe('what memory keeps', () => {
  const store = () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-'))
    const memory = new MemoryStore(join(dir, 'memory', 'memory.sqlite'))
    closing.push(() => rmSync(dir, { recursive: true, force: true }), () => memory.close())
    return memory
  }
  const record = (ticketId: string, more: Partial<TaskRecord> = {}): TaskRecord => ({ ticketId, title: ticketId, state: 'completed', machine: 'local', folder: '/work',
    createdAt: `2026-01-0${ticketId.length}T00:00:00.000Z`, at: '2026-01-09T00:00:00.000Z', through: '9', record: '', line: '', person: '', ...more })

  test('personal and former project observations queued on an older version cannot re-enter the profile with a new note', () => {
    const memory = store()
    memory.save(record('p', { person: 'project fact' }))
    memory.save(record('a', { person: 'assumption' }))
    memory.holdObservations()
    memory.note('correction')
    expect(memory.pending().observations).toEqual([])
    expect(memory.record('p')?.person).toBe('project fact')
    expect(memory.pending().notes.map(row => row.text)).toEqual(['correction'])
    expect(memory.record('a')?.person).toBe('assumption')
  })

  test('earlier tasks are found by words, also in a language written without spaces; the title and the line count most', () => {
    const memory = store()
    memory.save(record('a', { title: '蛋白纯化方案', line: '整理了 His 标签蛋白的纯化步骤', record: '洗脱缓冲液含 250 mM 咪唑，pH 8.0。' }))
    memory.save(record('bb', { title: 'Count primes', line: 'The primes below 200 sum to 4227', record: 'Wrote primes.py; 质数之和为 4227。' }))
    memory.save(record('ccc', { title: 'Buffer notes', record: 'A note that mentions 纯化 once.' }))

    expect(memory.search('缓冲液', 8).found.map((found) => found.record.ticketId)).toEqual(['a'])
    expect(memory.search('缓冲液', 8).found[0]!.snippets[0]).toContain('250 mM 咪唑')
    // Two characters are a word too, and a longer run is found by its pairs where it is not there as written.
    expect(memory.search('质数', 8).found.map((found) => found.record.ticketId)).toEqual(['bb'])
    expect(memory.search('蛋白纯化的缓冲液', 8).found.map((found) => found.record.ticketId)).toEqual(['a'])
    // Tasks that hold as much: the newer one first.
    expect(memory.search('primes PROTEIN 纯化', 8).found.map((found) => found.record.ticketId)).toEqual(['bb', 'a', 'ccc'])
    expect(memory.search('nothing-like-it', 8)).toEqual({ found: [], total: 0 })
    expect(memory.search('纯化', 1)).toMatchObject({ total: 2, found: [{ record: { ticketId: 'a' } }] })
  })

  test('what a task shows about the person, and their notes, wait until they are merged into the profile', () => {
    const memory = store()
    memory.save(record('a', { person: 'works on proteins' }))
    memory.save(record('bb'))
    const note = memory.note('remember: answers in Chinese')
    const pending = memory.pending()
    expect(pending).toMatchObject({ notes: [{ id: note.id, text: 'remember: answers in Chinese' }], observations: [{ ticketId: 'a', person: 'works on proteins' }] })

    // A task that showed something else while the profile was written waits for the next merge.
    memory.save(record('a', { person: 'works on proteins and on yeast' }))
    memory.merge('## User profile\n- proteins', pending)
    expect(memory.profile()?.text).toBe('## User profile\n- proteins')
    expect(memory.pending()).toMatchObject({ notes: [], observations: [{ person: 'works on proteins and on yeast' }] })
    memory.merge('## User profile\n- proteins, yeast', memory.pending())
    // Written again with the same words, it does not wait again.
    memory.save(record('a', { person: 'works on proteins and on yeast', state: 'stopped' }))
    expect(memory.pending()).toEqual({ notes: [], observations: [] })
  })

  test('upgrading a notes database preserves older entries and deduplicates decisions across restarts', () => {
    const dir = mkdtempSync(join(tmpdir(), 'memory-')), path = join(dir, 'memory.sqlite')
    closing.push(() => rmSync(dir, { recursive: true, force: true }))
    const previous = new DatabaseSync(path)
    previous.exec(`CREATE TABLE note (id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, at TEXT NOT NULL, merged INTEGER NOT NULL DEFAULT 0);
      INSERT INTO note (text, at) VALUES ('one', '2026-01-01'), ('two', '2026-01-02');`)
    previous.close()
    const upgraded = new MemoryStore(path)
    upgraded.noteOnce('trigger-a', 'three')
    upgraded.close()
    const reopened = new MemoryStore(path)
    closing.push(() => reopened.close())
    reopened.noteOnce('trigger-a', 'replayed')
    reopened.noteOnce('trigger-b', 'four')
    expect(reopened.pending().notes.map((note) => note.text)).toEqual(['one', 'two', 'three', 'four'])
  })

  test('a conversation that does not fit keeps what was asked and concluded, the newest first, and marks what it leaves out', () => {
    const rows = [{ tier: 0, text: '[request] one' }, { tier: 3, text: `[tool result] ${'x'.repeat(50)}` }, { tier: 3, text: `[tool result] ${'y'.repeat(50)}` },
      { tier: 2, text: '[worker commentary] thinking' }, { tier: 3, text: '[tool result] short' }, { tier: 1, text: '[worker final] done' }]
    expect(render(rows, 10_000).split('\n\n')).toEqual(rows.map((row) => row.text))
    expect(render(rows, 90).split('\n\n')).toEqual(['[request] one', '[... omitted ...]', '[worker commentary] thinking', '[tool result] short', '[worker final] done'])
  })

  test('secrets are taken out of what is kept, and a text is cut between characters', () => {
    expect(redact('key sk-abcdefghijklmnopqrstuvwxyz012345 and password: hunter2-long, token=abcdef123456')).toBe('key [redacted] and password: [redacted], token=[redacted]') // gitleaks:allow
    expect(redact('the file is /Users/me/notes.md')).toBe('the file is /Users/me/notes.md')
    expect(clip('好'.repeat(10), 20)).toBe(`${'好'.repeat(5)}…`)
    expect(clip('short', 20)).toBe('short')
  })
})

describe('a tenant\'s memory at work', () => {
  const setup = () => {
    const { tenant, ...rest } = stage(closing)
    return { ...rest, tenant: () => tenant('local') }
  }

  test('legacy direct replies · a personal task is remembered once, while inferred observations stay with their source', async () => {
    const { model, pod, tenant } = setup()
    model.remember = (asked) => (merging(asked) ? { profile: '## User profile\n- works with files' }
      : { record: 'The person asked to count the files. There are 3.', line: 'Counted the files: 3', person: 'They keep their files on the machine local.' })
    const a = pod('pod-a', undefined, { routerDirect: true }), { id, work } = tenant()
    const cell = await a.cell(id)

    await say(cell, 'count the files')
    await quiet(cell)
    const [ticket] = cell.tenant.store.tickets.list()
    expect(cell.memory.store.record(ticket!.id)).toMatchObject({ title: 'count the files', state: 'completed', machine: 'local', folder: work,
      record: 'The person asked to count the files. There are 3.', line: 'Counted the files: 3' })
    // The conversation was read as it is stored: what was asked, and what the worker did.
    const reads = model.memory.filter((asked) => !merging(asked))
    expect(reads).toHaveLength(1)
    expect(reads[0]!.input).toContain(`- ticket_id: ${ticket!.id}`)
    expect(reads[0]!.input).toContain('- state: completed')
    expect(reads[0]!.input).toMatch(/\[request\]\n\{"kind":"ticket","ticket_id":"[0-9a-f]{32}","title":"count the files"/)
    expect(reads[0]!.input).toContain('[worker final]\ndone: count the files')
    // It is read as the task of a ticket's worker.
    expect(reads[0]!.system).toContain('carried out with tools on the person\'s machine.')
    expect(model.memory.filter(merging)).toHaveLength(0)
    expect(cell.memory.store.record(ticket!.id)?.person).toBe('They keep their files on the machine local.')
    expect(cell.memory.store.pending().observations).toEqual([])
    expect(cell.memory.view()).toMatchObject({ profile: null, notes: [], tasks: [{ ticketId: ticket!.id, line: 'Counted the files: 3' }] })

    await say(cell, 'hello again')
    await quiet(cell)
    const last = router(model).at(-1)!
    expect(told(last, 'profile')).not.toMatch(/works with files|keep their files/)
    expect(last.system).not.toMatch(/<tasks>|<memory>/)
    expect(last.lines.at(-1)).toContain(`\n<tasks>\n- ${ticket!.id} | completed | ${ticket!.updatedAt.slice(0, 10)} | count the files\n</tasks>`)
    expect(card(last)).toEqual({ kind: 'candidate', trigger_id: expect.any(String), at: expect.any(String), text: 'hello again' })
    // What the task told the person is a line of the Router's conversation, written without a call of its model.
    expect(last.lines.slice(-2, -1)).toEqual([`user: [ticket ${ticket!.id} | result] told the person: done: count the files`])
    // Nothing went on in the ticket: it is not read again.
    expect(model.memory.filter((asked) => !merging(asked))).toHaveLength(1)
    expect(a.reported).toEqual([])
  })

  test('a request that builds on earlier tasks is accepted with references: its worker is given their records, and reads and searches the rest', async () => {
    const { model, pod, tenant } = setup()
    model.remember = (asked) => ({ record: `What was found: ${/"title":"([^"]+)"/.exec(asked.input)?.[1]}.`, line: 'A finding', person: '' })
    const seen: Record<string, unknown>[] = []
    model.reply = brain({ ...obedient,
      candidate: (card, asked) => (/^combine/.test(card.text) ? [
        call('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id, title: 'combine', name: 'combine', references: ['no-such-ticket'] }] }),
        call('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id, title: 'combine', name: 'combine', acknowledgement: 'On it', references: listed(asked) }] }),
      ] : obedient.candidate(card, asked)),
      assignment: (ticket) => {
        if (!ticket.references) return obedient.assignment(ticket)
        if (!seen.length) seen.push(ticket)
        const other = ticket.references[0].ticket_id as string
        return [call('read_ticket', { ticket_id: other }), call('read_ticket', { ticket_id: 'no-such-ticket' }), call('memory_search', { query: 'thing' }),
          call('memory_note', { text: 'not mine to take' }), call('orchestrator_read', { resource: `ticket/${other}/record` }), words('combined')]
      } })
    const a = pod('pod-a'), { id, work } = tenant()
    const cell = await a.cell(id)
    await say(cell, 'first thing')
    await quiet(cell)
    await say(cell, 'second thing')
    await quiet(cell)
    const [second, first] = cell.tenant.store.tickets.list()

    await say(cell, 'combine both')
    await quiet(cell)
    expect(chat(cell).slice(-3)).toEqual(['person: combine both', 'acknowledgement: 已开始处理。', 'reply: combined'])
    // A ticket that is not the person's cannot be referred to: the Router read why, and decided again.
    expect(router(model).some((asked) => asked.lines.some((line) => line.includes('references: there is no ticket no-such-ticket')))).toBe(true)
    const combined = cell.tenant.store.tickets.list()[0]!
    expect(combined.execution?.references).toEqual([second!.id, first!.id])
    expect(seen).toHaveLength(1)
    expect(seen[0]!.references).toEqual([
      { ticket_id: second!.id, title: 'second thing', state: 'completed', machine: 'local', folder: work, record: 'What was found: second thing.' },
      { ticket_id: first!.id, title: 'first thing', state: 'completed', machine: 'local', folder: work, record: 'What was found: first thing.' }])
    // The worker is told how to use memory, and is given no list of earlier tasks: those it builds on are in its first
    // message. It reads another ticket's result and record by the ticket's id, searches, and takes no notes.
    const worker = model.asked.filter((asked) => asked.system.includes('You are a SuperPi Worker') && asked.lines[0]!.includes(combined.id))
    expect(told(worker[0]!, 'memory')).toContain('`references` (in your first message), `memory_search`, and `read_ticket`')
    expect(worker[0]!.system).not.toContain('<tasks>')
    expect(worker[0]!.tools).toContain('memory_search')
    expect(worker[0]!.tools).not.toContain('memory_note')
    expect(worker[0]!.tools).not.toContain('orchestrator_read')
    const results = worker.at(-1)!.lines.filter((line) => line.startsWith('tool: ')).map((line) => unmetered(line.slice(6)))
    expect(JSON.parse(results[0]!)).toEqual({ ticket_id: second!.id, title: 'second thing', status: 'completed', machine: 'local', folder: work, result: 'done: second thing', record: 'What was found: second thing.' })
    expect(results[1]).toContain('Ticket no-such-ticket not found.')
    // A task found names no resource: it is read by its id.
    const found = JSON.parse(results[2]!) as { total: number; results: Record<string, unknown>[] }
    expect(found).toMatchObject({ total: 2, results: [{ ticket_id: second!.id }, { ticket_id: first!.id }] })
    expect(found.results[0]).not.toHaveProperty('record')
    expect(results[3]).toContain('Tool memory_note is not available')
    expect(results[4]).toContain('Tool orchestrator_read is not available')
    expect(a.reported).toEqual([])
  })

  test('local suggestions are opt-in, short, scoped, current and revocable', async () => {
    const { model, pod, tenant } = setup()
    const { id } = tenant()
    const off = pod('off'), first = await off.cell(id)
    model.remember = () => ({ record: 'obsolete facts about the guest list', line: '紫杉年会', person: 'assumed preference' })
    await say(first, '紫杉年会 guest list')
    await quiet(first)
    const [source] = first.tenant.store.tickets.list()
    const stored = first.memory.store.record(source!.id)!
    model.remember = () => ({ record: 'other', line: 'other', person: '' })
    await say(first, 'second request')
    await quiet(first)
    const next = first.tenant.store.tickets.list().find(t => t.id !== source!.id)!.id
    expect(first.memory.suggestions('紫杉年会', next)).toEqual([])
    await off.close()
    const on = pod('on', undefined, { localRecall: true })
    const cell = await on.cell(id)
    const related = () => cell.memory.suggestions('请查紫杉年会安排', next)
    expect(related()).toEqual([{ ticket_id: stored.ticketId, title: stored.title, date: stored.at.slice(0, 10) }])
    expect(cell.memory.suggestions('another task', next)).toEqual([])
    expect(cell.memory.suggestions('紫杉年会', source!.id)).toEqual([])
    const other = await on.cell(tenant().id)
    await say(other, 'other task')
    await quiet(other)
    const otherId = other.tenant.store.tickets.list()[0]!.id
    expect(other.memory.suggestions('紫杉年会', otherId)).toEqual([])
    cell.memory.store.save({ ...stored, at: '2000-01-01T00:00:00.000Z' })
    expect(related()).toEqual([])
    cell.memory.store.save({ ...stored, at: new Date(Date.parse(source!.ended!.at) - 1).toISOString() })
    expect(related()).toEqual([])
    cell.memory.store.save(stored, true)
    expect(related()).toEqual([])
    expect(cell.memory.store.search('obsolete', 8).total).toBe(0)
    expect(cell.memory.store.search('guest', 8).found[0]?.record.record).toBe('')
    cell.memory.store.save(stored, false, 'candidate')
    await say(cell, '请查紫杉年会安排')
    await quiet(cell)
    const request = model.asked.flatMap(q => q.lines).find(line => line.includes('"related_tasks"'))
    expect(request).toContain(source!.id)
    expect(request).not.toMatch(/obsolete facts|assumed preference/)
    cell.memory.forget(cell.tenant.store.tickets.list().map(t => t.id))
    expect(related()).toEqual([])
  })

  test('legacy direct replies · what the person asks to have remembered holds at once, is merged into their profile, and the profile is theirs to correct', async () => {
    const { model, pod, tenant } = setup()
    model.remember = (asked) => (merging(asked) ? { profile: `## User preferences\n- ${/- \[\d{4}-\d\d-\d\d\] (.*)/.exec(asked.input)?.[1]}` } : {})
    model.reply = brain({ ...obedient, candidate: (card, asked) => (/^remember/.test(card.text) ? [
      call('orchestrator_route', { decisions: [{ kind: 'answer', trigger_id: card.trigger_id, memory_note: card.text, text: 'Noted.' }] }),
    ] : obedient.candidate(card, asked)) })
    const a = pod('pod-a', undefined, { routerDirect: true }), { id } = tenant()
    const cell = await a.cell(id)

    await say(cell, 'remember that I want answers in Chinese')
    await quiet(cell)
    expect(chat(cell)).toEqual(['person: remember that I want answers in Chinese', 'reply: Noted.'])
    expect(cell.memory.view()).toMatchObject({ profile: { text: '## User preferences\n- remember that I want answers in Chinese' }, notes: [], tasks: [] })
    expect(router(model)).toHaveLength(1)
    expect(router(model)[0]!.tools).not.toContain('memory_note')
    await say(cell, 'hello again')
    await quiet(cell)
    expect(told(router(model)[1]!, 'profile')).toContain('- remember that I want answers in Chinese')

    cell.memory.setProfile('  ## User preferences\n- answers in English  ')
    await say(cell, 'hello')
    await quiet(cell)
    expect(told(router(model).at(-1)!, 'profile')).toBe('<profile>\n## User preferences\n- answers in English\n')
    expect(a.reported).toEqual([])
  })

  test('only a successful dispatch commits its preference, once even when its effect replays', async () => {
    const { model, pod, tenant } = setup()
    model.remember = (asked) => merging(asked) ? { profile: '## User preferences\n- UTC' } : { record: 'done', line: '', person: '' }
    model.reply = brain({ ...obedient, candidate: (card) => {
      const decision = { kind: 'accept', trigger_id: card.trigger_id, title: 'report', name: 'report', acknowledgement: 'OK' }
      return [
        call('orchestrator_route', { decisions: [{ ...decision, references: ['no-such-ticket'], memory_note: 'invalid preference' }] }),
        call('orchestrator_route', { decisions: [{ ...decision, memory_note: 'remember UTC' }] }),
      ]
    } })
    const a = pod('pod-a'), { id } = tenant()
    const cell = await a.cell(id)
    await say(cell, 'remember UTC and make a report')
    await quiet(cell)
    expect(router(model)).toHaveLength(2)
    expect(cell.tickets()).toHaveLength(1)
    expect(model.memory.filter(merging)).toHaveLength(1)
    const input = model.memory.find(merging)!.input
    expect(input).toContain('remember UTC')
    expect(input).not.toContain('invalid preference')
    const trigger = cell.tenant.store.tickets.list()[0]!.origin.triggerId
    cell.tenant.store.atomic(() => cell.tenant.effects.enqueue('remember', trigger, { text: 'stale replay' }))
    await quiet(cell)
    expect(model.memory.filter(merging)).toHaveLength(1)
    expect(cell.memory.view().notes).toEqual([])
    expect(a.reported).toEqual([])
  })

  test('a preference on a follow-up stays with that decision and the work stays in the same ticket', async () => {
    const { model, pod, tenant } = setup()
    model.remember = (asked) => merging(asked) ? { profile: '## User preferences\n- metric' } : { record: 'done', line: '', person: '' }
    model.reply = brain({ ...obedient, candidate: (card, asked) => card.text.startsWith('revise') ? [
      call('orchestrator_route', { decisions: [{ kind: 'attach', trigger_id: card.trigger_id, ticket_id: listed(asked)[0],
        acknowledgement: 'OK', memory_note: 'always use metric' }] }),
    ] : obedient.candidate(card, asked) })
    const cell = await pod('pod-a').cell(tenant().id)
    await say(cell, 'write the report')
    await quiet(cell)
    const id = cell.tickets()[0]!.id
    await say(cell, 'revise it and remember to always use metric')
    await quiet(cell)
    expect(cell.tickets().map((ticket) => ticket.id)).toEqual([id])
    expect(chat(cell).at(-1)).toBe('reply: done too: revise it and remember to always use metric')
    expect(router(model)).toHaveLength(2)
    expect(model.memory.filter(merging)).toHaveLength(1)
    expect(cell.memory.view().profile?.text).toContain('metric')
  })

  test('personal references share the byte limit without breaking characters or relying on a stale record', async () => {
    const { model, pod, tenant } = setup()
    model.remember = () => ({ record: 'original', line: '', person: '' })
    model.reply = brain(obedient)
    const cell = await pod('pod-a').cell(tenant().id)
    await say(cell, 'first task')
    await quiet(cell)
    const id = cell.tickets()[0]!.id
    const old = cell.memory.store.record(id)!
    const record = '汉😀'.repeat(1200)
    cell.memory.store.save({ ...old, record })
    const ref = cell.memory.reference(id, 8) as { record: string }
    expect(ref).toMatchObject({ ticket_id: id, record_chars: record.length })
    expect(Buffer.byteLength(ref.record)).toBeLessThanOrEqual(1125)
    expect(ref.record).not.toContain('\uFFFD')
    expect(cell.memory.store.record(id)!.record).toBe(record)
    for (const failed of [true, false]) {
      cell.memory.store.save({ ...old, record: 'outdated', at: failed ? old.at : '2000-01-01T00:00:00Z' }, failed)
      expect(cell.memory.reference(id, 8)).toMatchObject({ source: 'latest_report', record: 'done: first task' })
    }
  })

  test('the first message of a worker carries all eight source IDs within one record budget', async () => {
    const { model, pod, tenant } = setup()
    const record = '汉字'.repeat(1500)
    model.remember = () => ({ record, line: '', person: '' })
    const seen: { ticket_id: string; record: string; record_chars: number }[] = []
    model.reply = brain({ ...obedient,
      candidate: (card, asked) => card.text === 'combine' ? [
        call('orchestrator_route', { decisions: [{ kind: 'accept', trigger_id: card.trigger_id, title: 'combine', acknowledgement: 'OK', references: listed(asked) }] }),
      ] : obedient.candidate(card, asked),
      assignment: (ticket) => {
        if (ticket.references && !seen.length) seen.push(...ticket.references)
        return obedient.assignment(ticket)
      },
    })
    const cell = await pod('pod-a').cell(tenant().id)
    for (let i = 0; i < 8; i++) {
      await say(cell, `part ${i}`)
      await quiet(cell)
    }
    const ids = cell.tickets().map((item) => item.id).sort()
    await say(cell, 'combine')
    await quiet(cell)
    expect(seen).toHaveLength(8)
    expect(seen.map((ref) => ref.ticket_id).sort()).toEqual(ids)
    expect(seen.every((ref) => ref.record_chars === record.length && ref.record.endsWith('…'))).toBe(true)
    expect(seen.reduce((bytes, ref) => bytes + Buffer.byteLength(ref.record), 0)).toBeLessThanOrEqual(9000)
  })

  test('a ticket that waits for the person is remembered as it rests, and read again once it went on', async () => {
    const { model, pod, tenant } = setup()
    model.remember = (asked) => ({ record: /- state: (\S+)/.exec(asked.input)![1] === 'completed' ? 'It is done.' : 'It waits for an answer.', line: '', person: '' })
    const a = pod('pod-a'), { id } = tenant()
    const cell = await a.cell(id)

    await say(cell, 'ask me which one')
    await quiet(cell)
    const [ticket] = cell.tenant.store.tickets.list()
    const waiting = cell.memory.store.record(ticket!.id)!
    expect(waiting).toMatchObject({ state: 'person/answer', record: 'It waits for an answer.' })

    // The ticket is open, so the card still lists it; the message goes on with it.
    await say(cell, 'also the blue one')
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ state: 'completed' }])
    const done = cell.memory.store.record(ticket!.id)!
    expect(done).toMatchObject({ state: 'completed', record: 'It is done.' })
    expect(Number(done.through)).toBeGreaterThan(Number(waiting.through))
    expect(model.memory).toHaveLength(2)

  })

  test('an invalid extraction is retried once and never consumes the last good record or cursor', async () => {
    const { model, pod, tenant } = setup()
    const a = pod('pod-a'), cell = await a.cell(tenant().id)
    model.remember = () => ({ record: 'Original', line: 'Waiting', person: '' })
    await say(cell, 'ask me which one')
    await quiet(cell)
    const id = cell.tickets()[0]!.id
    const before = cell.memory.store.record(id)!
    model.remember = () => ({ record: 'incomplete' })
    await say(cell, 'also the blue one')
    await quiet(cell)
    expect(model.memory).toHaveLength(3)
    expect(cell.memory.store.record(id)).toEqual({ ...before, state: 'completed' })
    model.remember = () => ({ record: 'Updated', line: 'Finished', person: '' })
    expect(cell.tickets()[0]?.memoryIssue).toBe('stale')
    expect(cell.memory.retry(id)).toBe(true)
    expect(cell.memory.retry(id)).toBe(false)
    await quiet(cell)
    expect(cell.tickets()[0]?.memoryIssue).toBeUndefined()
    expect(cell.memory.retry(id)).toBe(false)
    expect(cell.memory.store.record(id)?.record).toBe('Updated')
    expect(cell.memory.store.record(id)?.through).not.toBe(before.through)
  }, 15_000)

  test('on first failure the title stays searchable and the next rest can recover even without a new entry', async () => {
    const { model, pod, tenant } = setup()
    const a = pod('pod-a'), cell = await a.cell(tenant().id)
    model.remember = () => []
    await say(cell, 'another thing')
    await quiet(cell)
    const another = cell.tenant.store.tickets.list()[0]!
    expect(cell.memory.store.record(another.id)).toMatchObject({ title: 'another thing', state: 'completed', record: '', line: '' })
    expect(cell.memory.store.record(another.id)?.through).toBe('')
    expect(model.memory).toHaveLength(2)
    expect(a.reported.at(-1)).toMatchObject({ message: `The record of ticket ${another.id} could not be read from the model's answer` })
    model.remember = () => ({ record: '', line: '', person: '' })
    cell.memory.rested(another.id)
    await quiet(cell)
    expect(cell.memory.store.record(another.id)?.through).not.toBe('')
    expect(model.memory).toHaveLength(3)
  }, 15_000)

  test('a bad envelope recovers on the retry and a failed profile merge keeps the note pending', async () => {
    const { model, pod, tenant } = setup()
    const a = pod('pod-a'), cell = await a.cell(tenant().id)
    const valid = { record: 'recovered', line: '', person: '' }
    model.remember = () => model.memory.length === 1 ? [valid] : valid
    await say(cell, 'task')
    await quiet(cell)
    expect(model.memory).toHaveLength(2)
    expect(cell.memory.view().tasks[0]?.record).toBe('recovered')
    expect(a.reported).toEqual([])
    cell.memory.setProfile('existing')
    model.remember = () => ({ profile: 'bad', extra: true })
    cell.memory.call('memory_note', { text: 'do not lose' }, true)
    await quiet(cell)
    expect(model.memory).toHaveLength(4)
    expect(cell.memory.view()).toMatchObject({ profile: { text: 'existing' }, notes: [{ text: 'do not lose' }] })
    model.remember = () => ({ profile: 'existing + both notes' })
    cell.memory.call('memory_note', { text: 'second' }, true)
    await quiet(cell)
    expect(model.memory.at(-1)!.input).toContain('do not lose')
    expect(cell.memory.view()).toMatchObject({ profile: { text: 'existing + both notes' }, notes: [] })
  })

  test('deleting a task while the model is answering does not bring it back into memory', async () => {
    const { model, pod, tenant } = setup()
    const cell = await pod('pod-a').cell(tenant().id)
    model.remember = () => {
      const id = cell.tickets()[0]!.id
      cell.tenant.store.forget([id], [])
      cell.memory.forget([id])
      return { record: 'removed', line: '', person: 'removed' }
    }
    await say(cell, 'remove this')
    await quiet(cell)
    expect(model.memory).toHaveLength(1)
    expect(cell.memory.view()).toEqual({ profile: null, notes: [], tasks: [] })
  })

  test('a second worker can see the end of the stored answer through the actual tool', async () => {
    const { model, pod, tenant } = setup()
    const cell = await pod('pod-a').cell(tenant().id)
    const original = '字'.repeat(19_999) + '🐾末尾答案\n[meter: turn 1/3 | ctx 1k/128k | elapsed 1s | cost $0.0000]'
    model.reply = brain({ ...obedient, assignment: () => [words(original)] })
    await say(cell, 'long result')
    await quiet(cell)
    const ticket_id = cell.tickets()[0]!.id
    const route = brain(obedient)
    model.reply = (asked) => {
      if (!asked.system.includes('You are a SuperPi Worker')) return route(asked)
      const tool = asked.lines.findLast((line) => line.startsWith('tool: '))
      if (!tool) return call('read_ticket', { ticket_id })
      const { next_offset, result_version } = JSON.parse(unmetered(tool.slice(6)))
      return next_offset ? call('read_ticket', { ticket_id, offset: next_offset, result_version }) : words('ok')
    }
    await say(cell, 'read it')
    await quiet(cell)
    const pages = model.asked.at(-1)!.lines.filter((line) => line.startsWith('tool: ')).map((line) => JSON.parse(unmetered(line.slice(6))))
    expect(pages).toHaveLength(2)
    expect(pages[0].result_version).toEqual(pages[1].result_version)
    expect(pages[0].result + pages[1].result).toBe(original)
  })

  test('a manual profile edit during consolidation wins and pending notes are merged on top of it', async () => {
    const { model, pod, tenant } = setup()
    const cell = await pod('pod-a').cell(tenant().id)
    model.remember = (asked) => {
      if (asked.input.includes('edited manually')) return { profile: 'edited manually + note' }
      cell.memory.setProfile('edited manually')
      return { profile: 'obsolete merge' }
    }
    cell.memory.call('memory_note', { text: 'note' }, true)
    await quiet(cell)
    expect(cell.memory.view()).toMatchObject({ profile: { text: 'edited manually + note' }, notes: [] })
    expect(model.memory).toHaveLength(2)
  })
})

test('read_ticket pages reconstruct a result exactly, bound to its revision and personal scope', () => {
  const original = 'a'.repeat(19_999) + '🙂' + 'b'.repeat(19_998) + '🐳最后的答案'
  const report = { summary: original }, execution = { project: '' }
  const ticket = { id: 'old', title: 'task', ended: { outcome: 'completed' }, assignments: [{ report }], execution }
  const host = { repo: { tickets: { get: () => ticket } }, delivered: () => [], recall: { record: () => 'history' } } as unknown as WorkerHost
  const read = (offset?: unknown, version?: string) => workerCall(host, 'new', 'read_ticket',
    { ticket_id: 'old', offset, result_version: version }) as { result: string; result_version: string; next_offset?: number }
  const first = read()
  expect(first).toMatchObject({ record: 'history', next_offset: 19_999, result_chars: original.length })
  const second = read(first.next_offset, first.result_version)
  expect(second).not.toHaveProperty('record')
  const last = read(second.next_offset, first.result_version)
  expect(last.next_offset).toBeUndefined()
  expect(first.result + second.result + last.result).toBe(original)
  expect(last.result).toContain('最后的答案')
  for (const bad of [null, '1', -1, 0.5, 20_000, original.length + 1]) expect(() => read(bad)).toThrow('offset')
  report.summary = original + '!'
  expect(() => read(first.next_offset, first.result_version)).toThrow('changed')
  report.summary = 'short'
  expect(read()).toEqual({ ticket_id: 'old', title: 'task', status: 'completed', machine: null, folder: null, result: 'short', record: 'history' })
  execution.project = 'private'
  expect(() => read(1)).toThrow('not found')
})
