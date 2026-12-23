import { expect, test } from 'vitest'
import { branchModel, branchFiles, phaseEvents } from '../../web/research.js'

const board = {
  project: { name: '研究问题' }, revision: { protocolVersion: 3 },
  nodes: {
    t1: { title: '原始分析', at: 10, ended: 35, state: 'answered', answer: 2 },
    t2: { title: '复算', under: 't1', at: 12, ended: 15, state: 'failed', reason: 'no data' },
    t3: { title: '重试', after: 't1', retryOf: 't2', at: 36, state: 'working' },
  },
  evidence: [{ id: 'e1', task: 't1', at: 31 }],
  review: { entries: [
    { id: 1, kind: 'claim', task: 't1', at: 35, status: 'supported', protocol: 2 },
    { id: 2, kind: 'question', task: 't1', at: 38 },
    { id: 3, kind: 'decision', task: 't1', at: 45, parent: 2 },
  ] },
}

test('phase rewind omits future answers, failures, artifacts and decisions', () => {
  const prior = branchModel(board, 14)
  expect(prior.root.count).toBe(2)
  expect(prior.nodes.get('t2')).toMatchObject({ state: 'working', reason: undefined })
  expect(prior.nodes.get('t1').answer).toBeUndefined()
  expect([prior.entries, prior.evidence]).toEqual([[], []])
  expect(branchModel(board, 40).pending).toHaveLength(1)
  expect(branchModel(board).pending).toHaveLength(0)
})

test('an answer or an obsolete claim cannot count as support, retries preserve ownership', () => {
  const result = branchModel(board)
  expect(result.nodes.get('t1').tone).toBe('answered')
  expect(result.nodes.get('t1').kids.map(n => n.id)).toEqual(['t2'])
  expect(result.root.kids.map(n => n.id)).toEqual(['t1', 't3'])
  expect(branchModel({ ...board, revision: { protocolVersion: 2 } }).nodes.get('t1').tone).toBe('supported')
})

test('a branch shows its children, input and cited counterevidence but never a future or unrelated file', () => {
  const data = {
    ...board,
    nodes: { ...board.nodes, t1: { ...board.nodes.t1, inputs: ['input'] } },
    evidence: [
      ...board.evidence, { id: 'child', task: 't2', at: 14 },
      ...['input', 'counter', 'unrelated', 'future'].map(id => ({ id, task: 't3', at: id === 'future' ? 90 : 39 })),
    ],
    review: { entries: [{ at: 40, task: 't1', kind: 'claim', basis: ['future'], against: ['counter'] }] },
  }
  const at40 = branchModel(data, 40)
  expect(branchFiles(at40, at40.nodes.get('t1')).map(e => e.id)).toEqual(['e1', 'child', 'input', 'counter'])
  expect(branchFiles(at40, at40.nodes.get('t2')).map(e => e.id)).toEqual(['child'])
  expect(branchFiles(at40)).toEqual(at40.evidence)
})

test('a phase keeps simultaneous deliveries, decisions, and document versions in the event log', () => {
  const events = phaseEvents({ ...board, review: { ...board.review, stages: [{ at: 31, version: 4 }] } })
  expect(events.map(e => e.at)).toEqual([10,12,15,31,31,35,35,36,38,45])
  expect(events.filter(e => e.at === 31).map(e => e.version || e.file.id)).toEqual(['e1',4])
  expect(events.at(-1).entry.kind).toBe('decision')
})
