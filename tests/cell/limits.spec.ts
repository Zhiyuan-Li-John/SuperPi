import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, describe, expect, test } from 'vitest'
import { ownerPolicy } from '../../src/cell/policy.ts'
import { type Asked, brain, type Card, obedient, type Step, words } from '../fixtures/brain.ts'
import { bash, chat, quiet, say, stage } from '../fixtures/stage.ts'

describe('what bounds a worker and its subagents: the seconds a command has, the steps one run takes, and the steps and seconds a subagent has', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })
  const results = (asked: Asked) => asked.lines.filter((line) => line.startsWith('tool: '))

  test('a host deadline limits even an explicit wait, preserves output and prevents a late command starting', async () => {
    const { model, pod, tenant } = stage(closing)
    const { id, work } = tenant('local')
    model.reply = brain({ ...obedient, assignment: () => [
      { calls: [{ name: 'bash', args: { command: 'echo starting; sleep 10; touch late', timeout: 600 } }] },
      bash('touch never'), words('summarized'),
    ] })
    let deadline = 0
    const a = pod('pod-a', ownerPolicy, { limits: { commandDeadline: () => deadline ||= Date.now() + 1500 } })
    const cell = await a.cell(id)
    await say(cell, 'do what fits')
    await quiet(cell)
    const [timed, skipped] = results(model.asked.at(-1)!)
    expect(timed).toContain('starting')
    expect(timed).toContain('host command deadline (requested 600s)')
    expect(timed).toContain('may have changed')
    expect(skipped).toContain('Command did not start')
    expect(skipped).not.toContain('may have changed')
    expect(chat(cell).at(-1)).toBe('reply: summarized')
    expect(existsSync(join(work, 'late')) || existsSync(join(work, 'never'))).toBe(false)
  }, 15_000)

  test('timeouts preserve partial output and expose uncertain side effects without prescribing a replay', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient, assignment: () => [
      bash('echo started; echo committed >> journal; sleep 4; touch late.txt'),
      { calls: [{ name: 'bash', args: { command: 'sleep 2; echo in-time', timeout: 20 } }] },
      { calls: [{ name: 'bash', args: { command: 'echo begun; sleep 20', timeout: 1 } }] },
      words('done'),
    ] })
    const a = pod('pod-a', ownerPolicy, { limits: { seconds: 1 } }), { id, work } = tenant('local')
    const cell = await a.cell(id)
    const began = Date.now()
    await say(cell, 'run them')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: done')
    const [stopped, timed, own] = results(model.asked.at(-1)!)    // Stopped after a second, with what it had printed, and told that the second was not its own choice.
    expect(stopped).toContain('started')
    expect(readFileSync(join(work, 'journal'), 'utf8')).toBe('committed\n')
    expect(stopped).toContain('Command stopped after 1 seconds, the default.')
    expect(stopped).toContain('may have changed')
    expect(stopped).not.toContain('run it again')
    // A command the model gave longer runs that long; one that outruns the time the model gave it is told so as pi tells it.
    expect(timed).toContain('in-time')
    expect(own).toContain('begun')
    expect(own).toContain('Command timed out after 1 seconds')
    expect(own).toContain('may have changed')
    expect(own).not.toContain('the default')
    // What was stopped does not go on behind the model's back.
    await sleep(Math.max(0, 5500 - (Date.now() - began)))
    expect(existsSync(join(work, 'late.txt'))).toBe(false)
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a run that took as many steps as a run may stops there: the person is asked whether it is to go on, not told that it failed, and their next message has the worker go on from where it stopped', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient,
      assignment: () => [bash('echo 1 >> steps.txt'), bash('echo 2 >> steps.txt'), bash('echo 3 >> steps.txt'), bash('echo never >> steps.txt')],
      input: (message: Card) => (message.message_id ? [bash('echo 4 >> steps.txt'), words('four steps')] : []),
    })
    const a = pod('pod-a', ownerPolicy, { limits: { turns: 3 } }), { id } = tenant('local')
    const cell = await a.cell(id)
    await say(cell, 'take four steps')
    await quiet(cell)
    const paused = '这个任务已经连续做了 3 步，还没有做完，先停在这里。要它接着做，回复“继续”；也可以补充要求，或者让它停下。'
    expect(chat(cell)).toEqual(['person: take four steps', 'acknowledgement: 已开始处理。', `reply: ${paused}`])
    expect(cell.tickets()).toMatchObject([{ state: 'person/answer', question: paused, working: false }])
    // The worker read with each result how far its run was.
    expect(results(model.asked.at(-1)!).map((line) => /\[meter: turn (\d\/3) /.exec(line)?.[1])).toEqual(['1/3', '2/3'])

    await say(cell, 'and go on')
    await quiet(cell)
    expect(chat(cell).slice(3)).toEqual(['person: and go on', 'acknowledgement: 已交给原任务继续处理。', 'reply: four steps'])
    expect(cell.tickets()).toMatchObject([{ state: 'completed', working: false }])
    // The worker went on in the same conversation: it read what its three steps had printed, and the person's message after them. Its steps are counted anew.
    const last = model.asked.at(-1)!
    expect(results(last)).toHaveLength(4)
    expect(results(last).at(-1)).toMatch(/\[meter: turn 1\/3 /)
    expect(last.lines.filter((line) => line.startsWith('user: '))).toHaveLength(2)
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a subagent has steps and seconds of its own: one that uses them up is stopped, and its worker reads what it last said and did in place of an answer', async () => {
    const { model, pod, tenant } = stage(closing)
    const calls = (...tasks: string[]): Step => ({ calls: tasks.map((task) => ({ name: 'subagent', args: { task } })) })
    model.reply = brain({ ...obedient,
      assignment: () => [calls('take your steps', 'take your time'), words('handed over')],
      subagent: (task) => (task === 'take your steps' ? [{ text: 'Starting on it.', calls: [{ name: 'bash', args: { command: 'echo one' } }] }, bash('echo two'), bash('echo three'), bash('echo never'), words('never said')]
        : [bash('echo begun; sleep 30'), words('never said')]),
    })
    const a = pod('pod-a', ownerPolicy, { limits: { subagent: { turns: 3, seconds: 2 } } }), { id, work } = tenant('local')
    const cell = await a.cell(id)
    await say(cell, 'have it done')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: handed over')
    const worker = model.asked.at(-1)!
    expect(worker.tools).toContain('subagent')
    const [steps, time] = results(worker)
    expect(steps).toContain(`[Subagent paused: reached 3-turn budget — returning partial progress]\nMachine: local\nWorkspace: ${work}\n`)
    expect(steps).toContain('Recent subagent actions:\n- call bash: {"command":"echo one"}\n- result bash: one\n- call bash: {"command":"echo two"}\n- result bash: two\n- call bash: {"command":"echo three"}\n- result bash: three')
    expect(steps).toContain('Latest subagent notes:\nStarting on it.')
    expect(time).toContain(`Machine: local\nWorkspace: ${work}`)
    expect(time).toContain('[Subagent paused: reached 2s time budget — returning partial progress]')
    expect(time).toContain('- call bash: {"command":"echo begun; sleep 30"}')
    // Neither is an error to the worker, and the subagent was told what it had: its steps and its seconds, with every result.
    const subagent = model.asked.filter((asked) => asked.system.includes('You are a subagent working on'))
    expect(subagent[0]!.system).toContain('Budget: at most 3 turns and 2 seconds')
    expect(results(subagent.find((asked) => asked.lines[0] === 'user: take your steps' && results(asked).length === 2)!).at(-1)).toMatch(/\[meter: subagent turn 2\/3 \| ctx \S+ \| elapsed \d+s\/2s \| cost \$\d+\.\d{4}\]$/)
    expect(a.reported).toEqual([])
  }, 60_000)
})
