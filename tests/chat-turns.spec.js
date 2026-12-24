import { expect, it } from 'vitest'
import { chatTurns } from '../web/chat-turns.js'

const ask = (seq, ticket) => ({ seq, id: 'q' + seq, kind: 'user', ticket })
const answer = (seq, ticket, question) => ({ seq, id: 'r' + seq, kind: 'agent', purpose: 'reply', ticket, replyTo: 'q' + question })
const ack = (seq, ticket, question, text = '已开始处理。') => ({ ...answer(seq, ticket, question), purpose: 'acknowledgement', text })
const attach = (seq, question) => ack(seq, 'A', question, '已交给原任务继续处理。')
const tickets = new Map([['A', { id: 'A', origin: 'q1', state: 'completed', current: 'q6' }], ['B', { id: 'B', origin: 'q4', state: 'completed' }]])
const start = [ask(1), ack(2, 'A', 1), answer(3, 'A', 1)]

it('groups replies under their questions across interleaved tasks and old result addresses', () => {
  const entries = [...start, ask(4), ack(5, 'B', 4), ask(6), attach(7, 6), answer(8, 'A', 1), answer(9, 'B', 4)]
  const turns = chatTurns(entries.reverse(), tickets)
  expect(turns.map(t => [t.question.id, !!t.link, t.lines.map(l => l.id)])).toEqual([
    ['q1', false, ['r3']], ['q4', false, ['r9']], ['q6', true, ['r8']],
  ])
  expect(entries[1].replyTo).toBe('q1')
})

it('skips default receipts and clears the inline wait on reply', () => {
  const entries = [...start, ask(6), attach(7, 6)]
  const running = new Map([['A', { ...tickets.get('A'), state: 'working' }]])
  expect(chatTurns(entries, running).at(-1)).toMatchObject({ link: false, waiting: true, lines: [] })
  expect(chatTurns([...entries, answer(8, 'A', 6)], running).at(-1)).toMatchObject({ waiting: false, lines: [{ id: 'r8' }] })
})

it('shows the selected conversation even before any acknowledgement and after paging', () => {
  const turn = chatTurns([ask(6, 'A')], tickets)[0]
  expect(turn.waiting).toBe(false)
  expect(turn.link).toBeTruthy()
  expect(chatTurns([attach(7, 6), answer(8, 'A', 6)], tickets)).toMatchObject([{ lines: [{ id: 'r8' }] }])
})

it('uses live associations for a missing receipt and never associates by repeated text', () => {
  const running = new Map([['A', { ...tickets.get('A'), state: 'working/queued' }]])
  const turns = chatTurns([ask(1), ask(5), ask(6)], running)
  expect(turns[0]).toMatchObject({ ticket: 'A', waiting: false })
  expect(turns[1].ticket).toBeUndefined()
  expect(turns[2]).toMatchObject({ ticket: 'A', waiting: true, link: true })
})

it('replaces first-turn progress with the answer even if live state lags delivery', () => {
  const active = { id: 'A', origin: 'q1', state: 'working', working: true }
  const initial = ticket => chatTurns(start.slice(0, 2), new Map([['A', ticket]]))[0]
  expect(initial(active)).toMatchObject({ waiting: true, lines: [] })
  expect(initial({ ...active, asks: [{ id: 'permit' }] }).waiting).toBe(false)
  expect(initial({ ...active, current: 'private' }).waiting).toBe(false)
  expect(initial({ ...active, working: false, state: 'person/failed' }).waiting).toBe(true)
  expect(chatTurns(start, new Map([['A', active]]))[0].waiting).toBe(false)
})

it('marks only the latest reply for a newer private answer and keeps private text out of the chat', () => {
  const entries = [...start, ask(6, 'A'), { ...answer(7, 'A', 6), at: '2026-01-01', text: '继续吗？' }]
  const turns = followUp => chatTurns(entries, new Map([['A', { ...tickets.get('A'), question: '继续吗？', followUp }]]))
  expect(turns({ at: '2026-01-02', answer: 'private' }).map(t => t.update)).toEqual([undefined, 'r7'])
  expect(turns({ at: '2026-01-02' })[1].update).toBeUndefined()
  expect(turns({ at: '2025-12-31', answer: 'private' })[1].update).toBeUndefined()
  expect(turns()[1].clarification).toBe('r7')
  const privateQuestion = new Map([['A', { ...tickets.get('A'), current: 'private', question: '继续吗？' }]])
  expect(chatTurns(entries, privateQuestion)[1].clarification).toBeUndefined()
  expect(JSON.stringify(turns({ at: '2026-01-02', answer: 'private' }))).not.toContain('private')
})

it('preserves custom replies, files, errors and answers to removed questions', () => {
  const files = { ...attach(7, 6), files: [{ name: 'report.pdf' }] }
  const turns = chatTurns([ask(1), ack(2, 'A', 1, '已保存草稿'), files, answer(8, 'A', 6),
    ask(9), { kind: 'unhandled', seq: 10, replyTo: 'q9', id: 'problem' }], tickets)
  expect(turns.flatMap(t => t.lines.map(l => l.id))).toEqual(['r2', 'r7', 'r8', 'problem'])
})
