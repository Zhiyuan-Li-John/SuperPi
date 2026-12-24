// A display projection of the visible board. A question owns the work it
// triggered, even when that work was filed under a much older task.
export function researchRounds(model) {
  const rounds = model.asks.toReversed().map((question, i) => ({ question, number: i + 1, tasks: [] }))
  const owner = new Map(rounds.map(r => [r.question.id, r]))
  const loose = { question: model.root, number: 0, tasks: [] }
  const tasks = [...model.nodes.values()].filter(n => n.id && n.from !== 'person')
    .sort((a, b) => a.at - b.at || a.ask - b.ask)
  for (const n of tasks) {
    const round = owner.get(n.origin ?? n.under) ?? loose
    owner.set(n.id, round)
    round.tasks.push(n)
  }
  if (loose.tasks.length || !rounds.length) {
    owner.set('', loose)
    rounds.unshift(loose)
  }
  const files = new Map(model.evidence.map(e => [e.id, e]))
  const outputs = new Map()
  for (const file of model.evidence) {
    if (!file.task || !file.name) continue
    if (!outputs.has(file.task)) outputs.set(file.task, [])
    outputs.get(file.task).push(file)
  }
  const inputs = new Map()
  for (const n of tasks) {
    const ids = new Set()
    for (const key of n.inputs ?? []) {
      const file = files.get(key)
      if (file?.task && file.at <= n.at && file.task !== n.id && owner.has(file.task)) ids.add(file.task)
    }
    if (ids.size) inputs.set(n.id, ids)
  }
  return { rounds, owner, inputs, outputs }
}

const answered = n => n.state === 'answered' && !!n.answer

// The chronological spine is separate from the graph of actual requests.
// A collapsed round is a navigable waypoint, not a new task or a verdict.
export function researchFlow(study, current, overview = false, neighbours = 2) {
  const { rounds, owner, inputs } = study
  const focus = owner.get(current) ?? rounds.at(-1)
  const index = rounds.indexOf(focus)
  const start = Math.max(0, Math.min(index - Math.ceil(neighbours / 2), rounds.length - neighbours - 1))
  const window = overview ? rounds : rounds.slice(start, start + neighbours + 1)
  const points = [], edges = []
  let previous, end = -1
  function add(round, task, kind, parents, lane, relation) {
    const col = parents.length ? Math.max(...parents.map(p => p.col)) + 1 : end + 1
    const point = { key: kind + ':' + task.id, round, task, kind, col, lane, parents }
    for (const p of parents) edges.push({ from: p, to: point, relation })
    points.push(point)
    end = Math.max(end, col)
    return point
  }
  for (const round of window) {
    const q = round.question, expanded = round === focus && !overview
    const first = add(round, q, expanded ? 'question' : 'stage', [], 0)
    if (previous && previous.round.number && (previous.kind !== 'reply' || previous.task.ended <= q.at)) {
      // Order alone does not imply the previous result was an input.
      edges.push({ from: previous, to: first, relation: 'time' })
    }
    previous = first
    if (!expanded) continue
    const children = new Map(), results = new Map()
    for (const task of round.tasks) {
      // Questions a member asks while working return to that member. A lead
      // assignment made after a report instead continues the reported work.
      const parent = task.from !== 'lead' && owner.get(task.under) === round ? task.under : q.id
      if (!children.has(parent)) children.set(parent, [])
      children.get(parent).push(task)
    }
    let next = 0
    function branch(point) {
      const task = point.task, nested = children.get(task.id) ?? []
      const tips = new Set(), starts = []
      for (const n of nested) {
        const refs = [...(inputs.get(n.id) ?? [])].map(id => results.get(id)).filter(Boolean)
        const prior = results.get(n.retryOf) ?? results.get(n.after) ?? results.get(n.under)
        const parents = [...new Set([...refs, prior].filter(Boolean))]
        const chained = parents.length > 0
        // Never route a join over an unrelated lane between its inputs.
        const lanes = parents.map(p => p.lane)
        const reuse = chained && parents.every(p => tips.has(p)) && ![...tips].some(p =>
          !parents.includes(p) && p.lane > Math.min(...lanes) && p.lane < Math.max(...lanes))
        const lane = reuse ? parents.reduce((sum, p) => sum + p.lane, 0) / parents.length :
          point !== first && !starts.length ? point.lane : next++
        const link = !chained ? 'assign' : n.retryOf ? 'retry' : refs.length ? 'input' : 'follow'
        const child = add(round, n, 'task', chained ? parents : [point], lane, link)
        const result = branch(child)
        if (!chained) starts.push(child)
        results.set(n.id, result)
        for (const p of parents) tips.delete(p)
        tips.add(result)
      }
      if (starts.length) {
        const lanes = starts.map(t => t.lane)
        point.lane = (Math.min(...lanes) + Math.max(...lanes)) / 2
      }
      if (!answered(task)) return point
      const finished = [...tips].filter(t => answered(t.task) && t.task.ended <= task.ended)
      // A failed, stopped or still-running task is not an input to a join.
      // A direct reply exists even when there were no successful assignments.
      if (point === first || finished.length) {
        const last = end
        const result = add(round, task, 'reply', finished.length ? finished : [point], point.lane, 'return')
        if (point === first) {
          result.col = end = last + 1
          if (!finished.length && nested.length) result.lane = point.lane = -1
        }
        return result
      }
      return point
    }
    previous = branch(first)
    const center = first.lane
    for (const p of points) if (p.round === round) p.lane -= center
  }
  return { points, edges, focus, index, end }
}
