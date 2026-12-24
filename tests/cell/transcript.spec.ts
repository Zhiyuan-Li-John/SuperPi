import { afterEach, describe, expect, test } from 'vitest'
import type { Notice } from '../../src/cell/cell.ts'
import type { Row } from '../../src/cell/transcript.ts'
import { brain, obedient, words } from '../fixtures/brain.ts'
import { bash, quiet, say, stage, tell } from '../fixtures/stage.ts'

describe('what a ticket\'s agents did, for the person to read', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })
  const brief = (row: Row): string => (row.kind === 'call' ? `call ${row.tool} ${row.args}` : row.kind === 'result' ? `result ${row.tool}${row.error ? ' (error)' : ''}: ${row.text}`
    : row.kind === 'request' && row.person ? `person: ${row.person.text}` : `${row.kind}: ${row.text}`)

  test('a public note accompanies only its own action, never the next command or the final delivery', async () => {
    const { model, pod, tenant } = stage(closing)
    const note = '我先核对两组样本量。'
    const follow = '我再检查缺失值。'
    model.reply = brain({ ...obedient,
      assignment: () => [{ ...bash('echo first'), text: note }, bash('echo second'), words('核对完成。')],
      input: () => [{ ...bash('echo third'), text: follow }, words('检查完成。')],
    })
    const a = pod('pod-a'), { id } = tenant('local')
    const notices: Notice[] = []
    a.subscribe(id, notice => notices.push(notice))
    const cell = await a.cell(id)
    await say(cell, '核对数据')
    await quiet(cell)
    const ticket = cell.tickets()[0]!
    const tools = notices.flatMap(n => n.type === 'activity' && n.session === ticket.id && n.tool === 'bash' ? [n] : [])
    expect(tools.map(n => n.progress)).toEqual([{ id: ticket.origin, text: note }, undefined])
    const page = await cell.transcript(ticket.id, {})
    expect(page?.items.flatMap(item => item.rows.map(brief))).toEqual([
      'person: 核对数据', 'said: ' + note, 'call bash {"command":"echo first"}', 'result bash: first',
      'call bash {"command":"echo second"}', 'result bash: second', 'said: 核对完成。'])
    await tell(cell, ticket.id, '缺失值呢？')
    await quiet(cell)
    const current = cell.tickets()[0]!.current
    expect(current).toBeTruthy()
    expect(current).not.toEqual(ticket.origin)
    expect(notices.flatMap(n => n.type === 'activity' && n.progress ? [n.progress] : [])).toEqual([
      { id: ticket.origin, text: note }, { id: current, text: follow },
    ])
  })

  test('the complete Markdown answer survives the transcript display limit for copying', async () => {
    const answer = '    first line\n\n# Findings\n\n' + 'A result. '.repeat(2100) + '\n\n```py\nprint("end")\n```\n'
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient, assignment: () => [words(answer)] })
    const cell = await pod('pod-a').cell(tenant('local').id)
    await say(cell, 'write a detailed report')
    await quiet(cell)
    const page = await cell.transcript(cell.tickets()[0]!.id, {})
    expect(page?.items.flatMap((item) => item.rows)).toContainEqual({ kind: 'said', text: answer })
  })

  test('the worker\'s conversation is read as rows, a page at a time, also while the ticket is at work', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient,
      assignment: () => [bash('echo one; sleep 1'), { calls: [{ name: 'subagent', args: { task: 'look around' } }] }, bash('cat nothing'), words('all done')],
      subagent: () => [bash('echo from sub'), words('looked')],
    })
    const a = pod('pod-a'), { id } = tenant('local')
    const cell = await a.cell(id)
    await say(cell, 'do the work')
    // While the worker's first command runs, what it did so far is read from its file.
    await expect.poll(async () => (cell.tickets()[0] ? (await cell.transcript(cell.tickets()[0]!.id, {}))?.items.flatMap((item) => item.rows.map(brief)) : []), { timeout: 10_000, interval: 50 })
      .toEqual(['person: do the work', 'call bash {"command":"echo one; sleep 1"}'])
    expect(cell.tickets()[0]!.working).toBe(true)
    await quiet(cell)
    const ticket = cell.tickets()[0]!.id
    const whole = (await cell.transcript(ticket, {}))!
    expect(whole.items.flatMap((item) => item.rows.map(brief))).toEqual([
      'person: do the work', 'call bash {"command":"echo one; sleep 1"}', 'result bash: one',
      // A subagent's work is its call and what it answered: how the worker's run stood, which the worker read after each result, is not shown.
      'call subagent {"task":"look around"}', 'result subagent: looked',
      'call bash {"command":"cat nothing"}', expect.stringMatching(/^result bash \(error\): cat: nothing: No such file or directory\n<harness>[^[]*\[error\][^[]*$/),
      // What the worker ended on is its result, as it wrote it.
      'said: all done'])
    const steps = whole.items.flatMap(item => item.rows)
    const calls = steps.filter(row => row.kind === 'call')
    expect(calls.every(call => !!call.callId)).toBe(true)
    expect(steps.filter(row => row.kind === 'result').map(row => row.callId)).toEqual(calls.map(call => call.callId))
    expect(whole.items.every((item) => typeof item.at === 'number')).toBe(true)
    expect(whole.more).toBe(false)
    // What came after an entry, and what lies before one: the page's ends are the ids of the entries it was read from.
    // The person's first message is in the ticket the worker was given: the row keeps the card it came in.
    expect(whole.items[0]!.rows[0]).toMatchObject({ kind: 'request', text: expect.stringMatching(/^\{"kind":"ticket"/), person: { id: expect.any(String), text: 'do the work' } })
    const third = whole.items[2]!.id
    const after = (await cell.transcript(ticket, { after: third }))!, before = (await cell.transcript(ticket, { before: third }))!
    expect([after.items.map((item) => item.id), before.items.map((item) => item.id)]).toEqual([whole.items.slice(3).map((item) => item.id), whole.items.slice(0, 2).map((item) => item.id)])
    expect([after.last, before.last! < third, (await cell.transcript(ticket, { after: whole.last! }))!.items]).toEqual([whole.last, true, []])
    // A ticket there is not.
    expect(await cell.transcript('0'.repeat(32), {})).toBeUndefined()
    expect(a.reported).toEqual([])
  }, 60_000)
})
