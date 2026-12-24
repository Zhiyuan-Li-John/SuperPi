import { expect, test } from 'vitest'
import { researchFlow, researchRounds } from '../../web/research-flow.js'
import { branchModel, branchFiles, phaseEvents, readingModel, stageOptions, evidenceParts, sectionKind, orderedFiles, readingFiles, answerForReading, findingLabel, jobNotice } from '../../web/research.js'

test('a challenged claim distinguishes opposing evidence from an unresolved split', () => {
  const opposed = { status: 'disputed', against: ['b'] }
  expect(findingLabel({ ...opposed, basis: ['a'] })).toBe('有正反证据')
  expect(findingLabel(opposed)).toBe('有反证')
  expect(findingLabel({ status: 'disputed' })).toBe('受到质疑')
  expect(findingLabel({ status: 'supported', basis: ['a'], against: ['b'] })).toBe('有证据支持')
})

test('the tree and task list share the device deadline without leaking it into earlier views', () => {
  const job = { from: 'lead', to: 'observer', machine: 'station', state: 'working', at: 10,
    checkpoint: { job: 'sim-3', until: 100000, reconnectUntil: 300000 } }
  const data = { project: { name: 'Study' }, nodes: { t1: job }, revision: {}, evidence: [] }
  const live = branchModel(data).nodes.get('t1')
  expect(jobNotice(live)).toContain('等待 station 重连')
  expect(jobNotice(live)).toContain(new Date(300000).toLocaleString())
  expect(jobNotice({ ...live, state: 'stopped' })).not.toContain('等待')
  expect(branchModel(data, 11).nodes.get('t1').checkpoint).toBeUndefined()
})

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

test('a project assessment stays separate from the selected task and its answers', () => {
  const ref = { ...board.revision, at: 37, by: 'lead', status: 'supported', text: 'Initial result', basis: ['e1'], against: [] }
  const model = branchModel(board)
  expect(readingModel(model, ref)).toMatchObject({ kind: 'record', focus: ref, issues: [] })
  expect(readingModel(model, ref, 't1')).toMatchObject({ kind: 'task', focus: undefined, task: { answer: 2 } })
  expect(readingModel(model, ref, 't2').task.reason).toBe('no data')
  expect(readingModel(model, ref, 't3').task.state).toBe('working')
  expect(readingModel(model, { ...ref, by: 'person', status: 'open' }).kind).toBe('task')
})

test('a newer judgment supersedes only its own predecessor and unresolved decisions stay scoped', () => {
  const review = { entries: [...board.review.entries,
    { id: 4, kind: 'claim', task: 't1', parent: 1, at: 37, status: 'disputed', against: ['e1'], protocol: 3 },
    { id: 5, kind: 'claim', task: '', at: 39, status: 'open', protocol: 3 },
  ] }
  const current = branchModel({ ...board, review }, 40)
  const global = readingModel(current, board.revision)
  expect(global.focus.id).toBe(5)
  expect(global.issues.map(c => c.id)).toEqual([4])
  const assessed = readingModel(current, { ...board.revision, text: 'Study result', status: 'supported', at: 38 })
  expect(assessed.kind).toBe('record')
  expect(assessed.issues.map(c => c.id)).toEqual([5, 4])
  expect(readingModel(current, board.revision, 't1').focus.against).toEqual(['e1'])
  expect(readingModel(current, board.revision, 't1').pending).toHaveLength(1)
  expect(readingModel(current, board.revision, 't2').pending).toEqual([])
  expect(readingModel(branchModel({ ...board, review }, 34), board.revision, 't1')).toMatchObject({
    kind: 'task', focus: undefined, task: { state: 'working', answer: undefined }, pending: [], issues: [],
  })
})

test('stage selection keeps all simultaneous labels and the last read position', () => {
  const choices = stageOptions(phaseEvents({ ...board, review: { ...board.review, stages: [{ at: 31, version: 4 }] } }), 3, 31, 32)
  expect(choices.find(([at]) => at === 31)[1]).toHaveLength(3)
  expect(choices.map(([at]) => at)).toEqual([45,38,36,35,32,31,15,12,10,3])
})

const rounds = {
  project: board.project, evidence: [], revision: { by: 'lead', at: 15, text: 'First study' },
  nodes: {
    t1: { title: 'Initial', from: 'person', at: 10, ask: 1, ended: 12, state: 'answered', answer: 3, reports: [{ at: 40, line: 12 }] },
    t2: { from: 'lead', origin: 't1', under: 't1', at: 11, ended: 39, state: 'answered', answer: 11 },
    t3: { title: 'Follow-up', from: 'person', at: 20, ask: 4, ended: 22, state: 'answered', reports: [{ at: 31, line: 8 }, { at: 35, line: 10 }] },
    t4: { from: 'lead', origin: 't3', under: 't1', at: 21, ended: 30, state: 'answered', answer: 7 },
  },
}

const projectFlow = (nodes, evidence = [], at, selected) =>
  researchFlow(researchRounds(branchModel({ ...rounds, nodes, evidence }, at)), selected)

const fork = {
  t1: { from: 'person', to: 'lead', at: 1, state: 'answered', answer: 11, ended: 2, reports: [{ line: 88, at: 9 }] },
  t2: { from: 'lead', to: 'one', at: 2, under: 't1', state: 'answered', answer: 22, ended: 5 },
  t3: { from: 'lead', to: 'two', at: 3, under: 't1', state: 'answered', answer: 33, ended: 6 },
}

test('two branches converge only at a delivered answer, not an acknowledgement or last task completion', () => {
  for (const at of [2, 4, 6, 8]) expect(projectFlow(fork, [], at).points.some(p => p.kind === 'reply')).toBe(false)
  const { points, edges } = projectFlow(fork)
  expect(points.map(p => p.key)).toEqual(['question:t1', 'task:t2', 'task:t3', 'reply:t1'])
  expect(edges.filter(e => e.relation === 'return').map(e => e.from.key)).toEqual(['task:t2', 'task:t3'])
  expect(points.at(-1).task).toMatchObject({ answer: 88, tone: 'answered' })
  expect(points.map(p => p.lane)).toEqual([0, -.5, .5, 0])
  expect(points.every(p => p.parents.every(parent => parent.col < p.col))).toBe(true)
})

test('a real subquestion returns to its requester before the round joins', () => {
  const { points } = projectFlow({ ...fork,
    t4: { from: 'one', to: 'peer', under: 't2', at: 3, ended: 4, answer: 44, state: 'answered' },
  })
  expect(points.find(p => p.key === 'reply:t2').parents.map(p => p.key)).toEqual(['task:t4'])
  expect(points.at(-1).parents.map(p => p.key)).toEqual(['reply:t2', 'task:t3'])
  expect(points.every(p => p.parents.every(parent => parent.col < p.col))).toBe(true)
})

test('an explicit multi-input assignment joins the producers, then reports to the person', () => {
  const nodes = { ...fork, t4: { ...fork.t2, at: 7, ended: 8, answer: 48, after: 't3', inputs: ['a', 'b', 'c'] } }
  const files = ['t2', 't3', 't2'].map((task,i) => ({ id: 'abc'[i], task, at: 5 }))
  const flow = projectFlow(nodes, files)
  const join = flow.points.find(p => p.key === 'task:t4')
  expect(join.parents.map(p => p.key)).toEqual(['task:t2', 'task:t3'])
  expect(join.lane).toBe(0)
  expect(flow.points.at(-1).parents).toEqual([join])
  expect(flow.edges.filter(e => e.relation === 'input')).toHaveLength(2)
  expect(projectFlow(nodes,files,6).points.map(p => p.task.id)).toEqual(['t1','t2','t3'])
})

test('failed and stopped branches cannot become successful inputs, a retry retains its predecessor', () => {
  const nodes = { ...fork, t2: { ...fork.t2, state: 'failed' }, t3: { ...fork.t3, state: 'stopped' } }
  const partial = projectFlow(nodes)
  expect(partial.points.at(-1).parents.map(p => p.key)).toEqual(['question:t1'])
  expect(partial.points.at(-1).lane).not.toEqual(partial.points[1].lane)
  const retried = projectFlow({ ...nodes, t4: { ...fork.t2, retryOf: 't2', at: 7, ended: 8 } })
  expect(retried.edges.filter(e => e.relation === 'retry').map(e => e.from.key)).toEqual(['task:t2'])
  expect(retried.points.at(-1).parents.map(p => p.key)).toEqual(['task:t4'])
  for (const state of ['failed','stopped']) {
    expect(projectFlow({ ...fork, t1: { ...fork.t1, reports: [], ended: 10, state } }).points.some(p => p.kind === 'reply')).toBe(false)
  }
})

test('follow-up owns its work across old parents; chronology never becomes an evidence edge', () => {
  const study = researchRounds(branchModel(rounds))
  expect(study.owner.get('t4').question.id).toBe('t3')
  const second = researchFlow(study)
  expect(second.points.map(p => p.key)).toEqual(['stage:t1','question:t3','task:t4','reply:t3'])
  expect(second.points[1].parents).toEqual([])
  expect(second.edges[0].relation).toBe('time')
  expect(researchFlow(study,'t2').points.map(p => p.key)).toEqual(['question:t1','task:t2','reply:t1','stage:t3'])
  expect(researchFlow(study, undefined, true).points.map(p => p.key)).toEqual(['stage:t1','stage:t3'])
})

test('a later round can cite earlier outputs without reopening the old branch or importing future files', () => {
  const nodes = { ...rounds.nodes, t4: { ...rounds.nodes.t4, inputs: ['file', 'later'] } }
  const evidence = [{ id: 'file', name: 'observations.csv', task: 't2', at: 18 },
    { id: 'later', name: 'future.csv', task: 't2', at: 31 }]
  const study = researchRounds(branchModel({ ...rounds, nodes, evidence }, 24))
  expect(study.outputs.get('t2')).toEqual([evidence[0]])
  expect([...study.inputs.get('t4')]).toEqual(['t2'])
  expect(study.owner.get('t2').number).toBe(1)
  expect(researchFlow(study).points.find(p => p.key === 'task:t4').parents.map(p => p.key)).toEqual(['question:t3'])
})

test('direct member questions, ambiguous work and combined replies have independent lifecycles', () => {
  const nodes = { t1: { ...fork.t1, to: 'one', reports: [] }, t2: { ...fork.t2, under: undefined } }
  const flow = projectFlow(nodes)
  expect(flow.focus.tasks).toEqual([])
  expect(flow.points.map(p => p.key)).toEqual(['stage:', 'question:t1', 'reply:t1'])
  expect(flow.edges.map(e => e.relation)).toEqual(['return'])
  const combined = projectFlow({ t1: { ...nodes.t1, replyKind: 'combined' } })
  expect(combined.points.map(p => p.key)).toEqual(['question:t1'])
})

test('a long project opens at the most recent round with bounded detail and a complete spine', () => {
  const nodes = Object.fromEntries(Array.from({ length: 250 }, (_, i) => ['q'+i, {
    from: 'person', to: 'lead', at: i*2, ask: i, state: 'answered', ended: i*2+1, answer: i+1,
  }]))
  const study = researchRounds(branchModel({ ...rounds, nodes }))
  expect(researchFlow(study).points.map(p => p.key)).toEqual(['stage:q247','stage:q248','question:q249','reply:q249'])
  expect(researchFlow(study, 'q20', false, 0).points.map(p => p.key)).toEqual(['question:q20','reply:q20'])
  expect(researchFlow(study, 'q20', true).points).toHaveLength(250)
})

test('a delayed first reply does not displace a later question or relabel an old study', () => {
  const result = branchModel(rounds)
  const view = readingModel(result, rounds.revision)
  expect(view.kind).toBe('task')
  expect(view.subject).toMatchObject({ id: 't3', answer: 10, state: 'answered' })
  expect(view.questions.map(q => q.id)).toEqual(['t3', 't1'])
  expect(result.nodes.get('t1').answer).toBe(12)
  expect(phaseEvents(rounds).filter(e => e.question && e.text === '提出问题').map(e => e.task)).toEqual(['t1', 't3'])
  expect(phaseEvents(rounds).find(e => e.at === 22).text).not.toBe('已答复')
})

test('a checkpoint shows only replies already made and distinguishes assignment, summary and no reply', () => {
  expect(branchModel(rounds, 23).nodes.get('t3')).toMatchObject({ state: 'assigned', answer: undefined, reports: [] })
  expect(branchModel(rounds, 30).nodes.get('t3')).toMatchObject({ state: 'unanswered', answer: undefined })
  expect(branchModel(rounds, 31).nodes.get('t3')).toMatchObject({ state: 'answered', answer: 8 })
  expect(branchModel(rounds, 31).nodes.get('t1').answer).toBe(3)
  expect(branchModel(rounds, 39).nodes.get('t1').state).toBe('unanswered')
  expect(phaseEvents(rounds).find(e => e.at === 12).text).toBe('已分派')
  expect(branchModel({ ...rounds, reporting: ['t3'] }).nodes.get('t3').state).toBe('reporting')
})

test('failed summaries preserve branch snapshots and do not leak future failure details into review', () => {
  const nodes = { ...rounds.nodes, t1: { ...rounds.nodes.t1, reports: [{ at: 41, line: 13, reason: 'limit' }] } }
  const data = { ...rounds, nodes, evidence: [{ at: 39, task: 't2', id: 'result', sha256: 'saved' }] }
  const model = branchModel(data)
  expect(model.nodes.get('t1')).toMatchObject({ state: 'failed', reason: 'limit' })
  expect(branchFiles(model, model.nodes.get('t1')).map(e => e.id)).toEqual(['result'])
  expect(branchModel(data, 40).nodes.get('t1')).toMatchObject({ answer: 3, reason: undefined, reports: [] })
})

test('an assignment placed under an older branch belongs to the follow-up that requested it', () => {
  const model = branchModel({ ...rounds, evidence: [{ id: 'later', task: 't4', at: 30 }] })
  expect(branchFiles(model, model.nodes.get('t1'))).toEqual([])
  expect(branchFiles(model, model.nodes.get('t3')).map(e => e.id)).toEqual(['later'])
})

test('record markers use the time of the answer, even when viewing an old node in the live project', () => {
  const review = { stages: [{ version: 1, at: 25 }, { version: 2, at: 33 }, { version: 3, at: 50 }] }
  const data = { ...rounds, review }
  expect(branchModel(data, 23).nodes.get('t3').answerVersion).toBeUndefined()
  expect(branchModel(data, 32).nodes.get('t3').answerVersion).toBe(1)
  expect(branchModel(data).nodes.get('t3').answerVersion).toBe(2)
})

test('interrupted work is scoped to the question and does not make an empty delegation an answer', () => {
  const nodes = { ...rounds.nodes, t3: { ...rounds.nodes.t3, reports: [] }, t4: { ...rounds.nodes.t4, state: 'failed' } }
  const data = { ...rounds, nodes }
  expect(branchModel(data, 29).nodes.get('t3').interruptedTasks).toBeUndefined()
  const model = branchModel(data)
  expect(model.nodes.get('t1').interruptedTasks).toBeUndefined()
  expect(model.nodes.get('t3')).toMatchObject({ state: 'unanswered', interruptedTasks: ['t4'] })
})

test('record milestones show the saved assessment even if the question has no reply yet', () => {
  const revision = { ...rounds.revision, version: 2, at: 27, status: 'disputed', basis: ['old'], against: ['counter'] }
  const view = branchModel({ ...rounds, revision, evidence: [{ id: 'old', at: 22 }, { id: 'counter', at: 26 }, { id: 'later', at: 28 }] }, 27)
  const record = readingModel(view, revision, undefined, 27)
  expect(record).toMatchObject({ kind: 'record', focus: revision, task: undefined, subject: undefined })
  expect(record.questions[0]).toMatchObject({ id: 't3', answer: undefined })
  expect(view.evidence.map(f => f.id)).toEqual(['old', 'counter'])
  expect(readingModel(view, revision, 't3', 27).kind).toBe('task')
  expect(readingModel(view, revision, undefined, 28).kind).toBe('task')
  expect(readingModel(branchModel({ ...rounds, revision }), revision).task.id).toBe('t3')
})

test('snapshot citations require a whole id and resolve the exact version known at that time', () => {
  const a = { id: 'a'.repeat(32), at: 20, name: 'data.csv', version: 1 }
  const b = { ...a, id: 'b'.repeat(32), at: 32, version: 2 }
  const files = new Map([[a.id, a], [b.id, b]])
  expect(evidenceParts('依据（' + a.id + '）和 (' + b.id + ')。', files)).toEqual(['依据', a, '和 ', b, '。'])
  expect(evidenceParts(a.id + ' / ' + b.id, files, 25)).toEqual(['', a, ' / ' + b.id])
  for (const text of ['data.csv', a.id.slice(0, 12), a.id + b.id, 'prefix' + b.id, 'https://site/' + a.id, a.id + '.csv', 'd'.repeat(32)]) {
    expect(evidenceParts(text, files)).toEqual([])
  }
})

test('distinguishes explicit findings, changes and limitations without inventing a verdict', () => {
  expect(sectionKind('1. 当前结论')).toBe('finding')
  expect(sectionKind('相对上轮的变化')).toBe('change')
  expect(sectionKind('仍未知的部分')).toBe('limit')
  expect(sectionKind('未验证')).toBe('limit')
  expect(sectionKind('计算过程')).toBeUndefined()
  expect(sectionKind('材料列表')).toBeUndefined()
})

test('the cited version outranks other same-name deliveries without discarding earlier ones', () => {
  const files = [1, 2, 3].map(version => ({ name: 'same.csv', id: 'v' + version, version, at: version }))
  expect(orderedFiles(files, { basis: ['v2'], against: [] }).map(e => e.version)).toEqual([2, 3, 1])
  expect(orderedFiles(files, { basis: [], against: ['v1'] }).map(e => e.version)).toEqual([1, 3, 2])
  expect(files.map(e => e.version)).toEqual([1, 2, 3])
})

test('an explicit conclusion and all its later corrections remain together within the selected version', async () => {
  const lines = [
    { id: 10, at: 20, node: 't1', text: '# 当前结论\n原文' },
    { id: 11, at: 22, node: 't1', text: '补充结果' },
    { id: 12, at: 24, node: 't1', text: '更正，不再成立。' },
  ]
  const task = { from: 'person', id: 't1', at: 12, answer: 12, answerVersion: 2, reports: lines.map(l => ({ at: l.at, line: l.id })) }
  const read = id => lines.find(l => l.id === id)
  expect(await answerForReading(task, read, [{ at: 18, version: 2 }])).toEqual({ line: lines[0], updates: lines.slice(1) })
  expect(await answerForReading(task, read, [{ at: 21, version: 2 }])).toEqual({ line: lines[2], updates: [] })
  expect(await answerForReading(task, id => id === 10 ? { ...lines[0], node: 't2' } : read(id))).toEqual({ line: lines[2], updates: [] })
  await expect(answerForReading(task, read, [], 23)).rejects.toThrow()
  expect(await answerForReading({ ...task, answer: 11 }, read, [], 22)).toEqual({ line: lines[0], updates: [lines[1]] })
})

test('reading a follow-up includes old versions it names, without unrelated or future snapshots', () => {
  const files = [1, 2, 3, 4, 5, 6].map(version => ({
    id: 'v' + version, version, name: 'same.csv', at: version, task: version < 4 ? 't1' : 't2',
  }))
  const model = branchModel({ ...board, evidence: files.map(f => ({ ...f, at: f.at + 12 })) }, 17)
  const branch = branchFiles(model, model.nodes.get('t2'))
  const links = { basis: ['v4'], against: [] }
  const mentioned = new Set(['v2', 'v4', 'v6', 'absent'])
  expect(readingFiles(model, branch, links, mentioned).map(e => e.version)).toEqual([4, 2, 5])
  expect(links.basis).toEqual(['v4'])
  expect(links.against).toEqual([])
  expect(branch.map(e => e.version)).toEqual([4, 5])
})

test('an inline reference in a record does not turn a mention into evidence', () => {
  const [note, input, unrelated] = ['note', 'input', 'other'].map((id, i) => ({ id, at: i }))
  const model = { evidence: [input, unrelated, note] }
  const links = { basis: [], against: ['note'] }
  expect(readingFiles(model, [note], links, new Set(['input', 'note']))).toEqual([note, input])
  expect(readingFiles(model, [], links, new Set(['input']))).toEqual([input])
  expect(links).toEqual({ basis: [], against: ['note'] })
})
