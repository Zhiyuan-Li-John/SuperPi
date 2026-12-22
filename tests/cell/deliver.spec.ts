import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { ownerPolicy } from '../../src/cell/policy.ts'
import { Devices } from '../../src/devices/store.ts'
import { type Asked, brain, obedient, type Step, words } from '../fixtures/brain.ts'
import { bash, type Cell, chat, quiet, say, stage, tell } from '../fixtures/stage.ts'

// What an agent makes stays on the machine it was made on. A file the person is to have is handed to them by the
// ticket's worker: the service keeps it as it is at that moment, and shows it with what the worker tells them next.
describe('a worker hands the person a file: it is kept on the service\'s side and goes with what the worker tells them next', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })

  const calls = (...list: [string, Record<string, unknown>][]): Step => ({ calls: list.map(([name, args]) => ({ name, args })) })
  const workerAsked = (model: { asked: Asked[] }) => model.asked.filter((asked) => asked.system.includes('You are a SuperPi Worker'))
  const subagentAsked = (model: { asked: Asked[] }) => model.asked.filter((asked) => asked.system.includes('You are a subagent working on'))
  const routerAsked = (model: { asked: Asked[] }) => model.asked.filter((asked) => asked.system.includes('You are the orchestrator'))
  /** What the worker read of its calls, without the line of what its run used. */
  const results = (asked: Asked) => asked.lines.filter((line) => line.startsWith('tool: ')).map((line) => /<harness>\n\[error\] ([^]*)\n<\/harness>$/.exec(line)?.[1] ?? line.slice('tool: '.length).split('\n\n[meter')[0]!)
  /** The lines of the chat that came with files: what kind of line, and the files' names and sizes. */
  const withFiles = (cell: Cell) => cell.terminal.after(0).flatMap((entry) => (entry.kind === 'agent' && entry.files ? [[entry.purpose, ...entry.files.map((file) => `${file.name} ${file.size}`)]] : []))
  const lines = (cell: Cell) => cell.terminal.after(0).flatMap((entry) => (entry.kind === 'agent' && entry.files ? [entry] : []))
  /** What is kept of a file. */
  const kept = (cell: Cell, id: string) => readFileSync(cell.uploads.file(id).path, 'utf8')

  test('a file of the ticket\'s machine and one a subagent made on another go with the result; they are read from the service once the files and the machine are gone, and told to a later task', async () => {
    const { model, pod, tenant, root } = stage(closing)
    model.reply = brain({ ...obedient,
      assignment: (ticket) => (/^read/.test(ticket.user_message) ? [calls(['read_ticket', { ticket_id: ticket.references?.[0]?.ticket_id ?? '' }]), words('read it')] : [
        bash('mkdir -p out && printf "a,b\\n1,2\\n" > out/table.csv'),
        calls(['subagent', { task: 'plot it', machine: 'second' }]),
        calls(['deliver', { path: 'out/table.csv' }], ['deliver', { path: 'plot.svg', machine: 'second' }]),
        words('Both are attached.'),
      ]),
      subagent: () => [bash('printf "<svg/>" > plot.svg'), words('made plot.svg')],
    })
    const a = pod('pod-a'), { id, dirs } = tenant('local', 'second')
    const cell = await a.cell(id)
    await say(cell, 'make the table and the plot')
    await quiet(cell)

    expect(chat(cell).at(-1)).toBe('reply: Both are attached.')
    expect(withFiles(cell)).toEqual([['reply', 'table.csv 8', 'plot.svg 6']])
    const [line] = lines(cell), ticket = cell.tickets()[0]!.id
    const [table, plot] = line!.files!
    expect([kept(cell, table!.id), kept(cell, plot!.id)]).toEqual(['a,b\n1,2\n', '<svg/>'])
    // The worker read what was kept, and under which id; only it has the tool.
    const worker = workerAsked(model)
    expect(results(worker.at(-1)!).slice(-2).map((text) => JSON.parse(text))).toEqual([{ delivered: 'table.csv', bytes: 8, id: table!.id }, { delivered: 'plot.svg', bytes: 6, id: plot!.id }])
    expect([worker[0]!.tools.includes('deliver'), subagentAsked(model)[0]!.tools.includes('deliver')]).toEqual([true, false])
    // The Router, which does not see what workers say, reads the files' names with how the result begins.
    await say(cell, 'hello')
    await quiet(cell)
    expect(routerAsked(model).at(-1)!.lines).toContain(`user: [ticket ${ticket} | result] told the person: Both are attached. | files: table.csv, plot.svg`)
    // In the ticket's conversation the files are those of the calls that handed them over.
    const rows = (await cell.transcript(ticket, {}))!.items.flatMap((item) => item.rows)
    expect(rows.flatMap((row) => (row.kind === 'result' && row.file ? [row.file] : []))).toEqual(expect.arrayContaining([table, plot]))

    // The file is changed and removed where it was made, and the other machine's connection ends: what the person was handed stays as it was.
    writeFileSync(join(dirs.local!, 'out', 'table.csv'), 'changed')
    rmSync(join(dirs.second!, 'plot.svg'))
    const devices = Devices.open(join(root, 'devices', 'devices.sqlite'), () => 0)
    devices.absent(devices.get(id, 'second')!.id, 'pod')
    devices.close()
    expect([kept(cell, table!.id), kept(cell, plot!.id)]).toEqual(['a,b\n1,2\n', '<svg/>'])
    expect(cell.uploads.delivered(ticket)).toEqual([
      { ...table, machine: 'local', path: join(realpathSync(dirs.local!), 'out', 'table.csv') }, { ...plot, machine: 'second', path: join(realpathSync(dirs.second!), 'plot.svg') }])

    // A task that builds on this one reads which files the person was handed, and where each was read.
    model.reply = brain({ ...obedient, assignment: () => [calls(['read_ticket', { ticket_id: ticket }]), words('read it')] })
    await say(cell, 'read the earlier task')
    await quiet(cell)
    expect(JSON.parse(results(workerAsked(model).at(-1)!).at(-1)!).files).toEqual([
      { name: 'table.csv', bytes: 8, machine: 'local', path: join(realpathSync(dirs.local!), 'out', 'table.csv') },
      { name: 'plot.svg', bytes: 6, machine: 'second', path: join(realpathSync(dirs.second!), 'plot.svg') }])
    expect(a.reported).toEqual([])
  }, 60_000)

  test('what is no file to hand over is refused in words, and nothing of it is kept: a folder, a file there is not, one too large, a machine that is not connected or not there, more than a message takes', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const many = Array.from({ length: 22 }, (_, index) => `many/${index}.txt`)
    model.reply = brain({ ...obedient, assignment: () => [
      bash('mkdir -p dir many && for i in $(seq 0 21); do echo $i > many/$i.txt; done'),
      calls(['deliver', { path: 'dir' }], ['deliver', { path: 'none.txt' }], ['deliver', { path: 'big.bin' }], ['deliver', { path: 'x.txt', machine: 'third' }],
        ['deliver', { path: 'x.txt', machine: 'nowhere' }], ['deliver', { path: '' }]),
      calls(...many.map((path): [string, Record<string, unknown>] => ['deliver', { path }])),
      words('That is all.'),
    ] })
    const a = pod('pod-a'), { id, dirs } = tenant('local', 'third')
    writeFileSync(join(dirs.local!, 'big.bin'), '')
    truncateSync(join(dirs.local!, 'big.bin'), 101 * 1024 * 1024)
    const devices = Devices.open(join(root, 'devices', 'devices.sqlite'), () => 0)
    devices.absent(devices.get(id, 'third')!.id, 'pod')
    devices.close()
    const cell = await a.cell(id)
    await say(cell, 'hand them over')
    await quiet(cell)

    const told = results(workerAsked(model).at(-1)!)
    expect(told.slice(1, 7)).toEqual([
      'dir on local is a folder: one file is handed over at a time.',
      'There is no file none.txt on local.',
      `${join(realpathSync(dirs.local!), 'big.bin')} is 101.0 MB: a file handed to the person has at most 100 MB. It stays on local.`,
      'Machine third is not connected now: the file cannot be read there. It stays at third:x.txt.',
      'There is no machine nowhere. The machines: local, third.',
      'path must be a non-empty string',
    ])
    // Twenty go with one message; the others are told so, and go with none.
    const taken = told.slice(7)
    expect([taken.filter((text) => text.startsWith('{')).length, taken.filter((text) => text === '20 files go with your next message to the person already: no more are taken before it.').length]).toEqual([20, 2])
    expect(withFiles(cell).map((line) => [line[0], line.length - 1])).toEqual([['reply', 20]])
    expect(cell.uploads.delivered(cell.tickets()[0]!.id)).toHaveLength(20)
    expect(a.reported).toEqual([])
  }, 60_000)

  test('files go with a question as with a result; a file handed over again before the worker says anything takes the earlier one\'s place, and afterwards is a new one', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient,
      assignment: () => [
        bash('echo first > draft.txt'), calls(['deliver', { path: 'draft.txt' }]),
        bash('echo second > draft.txt'), calls(['deliver', { path: 'draft.txt' }]),
        calls(['ask_human', { question: 'Is this draft right?' }]),
      ],
      input: () => [bash('echo third > draft.txt'), calls(['deliver', { path: 'draft.txt' }]), words('Here is the final one.')],
    })
    const a = pod('pod-a'), { id } = tenant('local')
    const cell = await a.cell(id)
    await say(cell, 'write a draft')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: Is this draft right?')
    expect(withFiles(cell)).toEqual([['reply', 'draft.txt 7']])
    const asked = lines(cell)[0]!.files![0]!
    expect(kept(cell, asked.id)).toBe('second\n')
    const first = JSON.parse(results(workerAsked(model).at(-1)!)[1]!).id as string
    expect(() => cell.uploads.file(first)).toThrow('这个文件已经不在了')

    await say(cell, 'and yes, go on')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: Here is the final one.')
    expect(withFiles(cell)).toEqual([['reply', 'draft.txt 7'], ['reply', 'draft.txt 6']])
    // What went with the question is still what it was then.
    expect([kept(cell, asked.id), kept(cell, lines(cell)[1]!.files![0]!.id)]).toEqual(['second\n', 'third\n'])
    expect(a.reported).toEqual([])
  }, 60_000)

  test('what a worker hands over while the person talks to it in the ticket\'s conversation is read there, with no line of the chat; removing the conversation removes its files', async () => {
    const { model, pod, tenant } = stage(closing)
    model.reply = brain({ ...obedient,
      assignment: () => [bash('echo one > one.txt'), calls(['deliver', { path: 'one.txt' }]), words('One.')],
      input: () => [bash('echo two > two.txt'), calls(['deliver', { path: 'two.txt' }]), words('Two.')],
    })
    const a = pod('pod-a'), { id } = tenant('local')
    const cell = await a.cell(id)
    await say(cell, 'make one')
    await quiet(cell)
    const ticket = cell.tickets()[0]!.id, before = chat(cell)
    await tell(cell, ticket, 'make two')
    await quiet(cell)
    expect(chat(cell)).toEqual(before)
    expect(withFiles(cell)).toEqual([['reply', 'one.txt 4']])
    const rows = (await cell.transcript(ticket, {}))!.items.flatMap((item) => item.rows)
    const files = rows.flatMap((row) => (row.kind === 'result' && row.file ? [row.file] : []))
    expect(files.map((file) => `${file.name} ${file.size}`)).toEqual(['one.txt 4', 'two.txt 4'])
    expect(files.map((file) => kept(cell, file.id))).toEqual(['one\n', 'two\n'])
    // The second went with what was said in the conversation: it does not wait for a line of the chat.
    expect(cell.uploads.waiting(ticket)).toBe(0)
    const paths = files.map((file) => cell.uploads.file(file.id).path)

    await cell.removeSession(ticket)
    expect(paths.map((path) => existsSync(path))).toEqual([false, false])
    expect(cell.uploads.delivered(ticket)).toEqual([])
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a file made on the cloud\'s machine is handed over the same way, by a path in the ticket\'s folder or a whole one', async () => {
    const { model, pod, tenant, root } = stage(closing)
    const cloud = join(root, 'cloud'), out = join(root, 'elsewhere')
    mkdirSync(join(cloud, 'workspace'), { recursive: true })
    mkdirSync(out)
    model.reply = brain({ ...obedient, assignment: () => [
      bash(`echo report > report.md; echo far > ${out}/far.txt`),
      calls(['deliver', { path: 'report.md' }], ['deliver', { path: `${out}/far.txt` }]),
      words('Written.'),
    ] })
    const a = pod('pod-a', ownerPolicy, { cloud: { host: 'cloud.test', port: 22, user: 'user', key: join(root, 'cloud.key'), hostKey: 'ssh-ed25519 AAAA', folder: join(cloud, 'workspace') } })
    const cell = await a.cell(tenant().id)
    await say(cell, 'write the report')
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: Written.')
    expect(withFiles(cell)).toEqual([['reply', 'report.md 7', 'far.txt 4']])
    expect(lines(cell)[0]!.files!.map((file) => kept(cell, file.id))).toEqual(['report\n', 'far\n'])
    expect(cell.uploads.delivered(cell.tickets()[0]!.id).map((file) => file.machine)).toEqual(['cloud', 'cloud'])
    expect(a.reported).toEqual([])
  }, 60_000)
})
