import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, test } from 'vitest'
import { ownerPolicy } from '../../src/cell/policy.ts'
import { Devices } from '../../src/devices/store.ts'
import type { PodOptions } from '../../src/cell/pod.ts'
import { LIMITS, type Line } from '../../src/project/board.ts'
import { session } from '../../src/project/projects.ts'
import { type Asked, brain, type Script, type Step, words } from '../fixtures/brain.ts'
import { bash, type Cell, quiet, stage } from '../fixtures/stage.ts'

describe('a project\'s team: a lead and the members it writes, at work on one question', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })

  const call = (name: string, args: Record<string, unknown>): Step => ({ calls: [{ name, args }] })
  const member = (name: string, brief = `You are the team's ${name}.`, machine?: string) => call('member', { name, brief, ...(machine ? { machine } : {}) })
  const assign = (to: string, task: string, under?: string) => call('assign', { to, task, ...(under ? { under } : {}) })
  /** What the tools answered a model, in the order of its calls. */
  const answers = (asked: Asked) => asked.lines.filter((line) => line.startsWith('tool: ')).map((line) => line.slice('tool: '.length))
  const lead = (model: { asked: Asked[] }) => model.asked.filter((asked) => asked.system.includes('You are the lead of a research project\'s team'))
  const of = (model: { asked: Asked[] }, name: string) => model.asked.filter((asked) => asked.system.includes(`You are ${name}, a member of this project's team`))

  /**
   * Pods whose service has a machine of its own, a tenant with the person's machines named, on a pod, and a project
   * `study` there that was given those machines. `ask` writes in the project's chat, as the person does.
   */
  async function study(script: Script, names: string[] = [], more: Partial<PodOptions> = {}) {
    const { model, pod, root, tenant } = stage(closing)
    model.reply = brain(script)
    const cloud = join(root, 'cloud')
    mkdirSync(join(cloud, 'workspace'), { recursive: true })
    const options = { cloud: { host: 'cloud.test', port: 22, user: 'user', key: join(root, 'cloud.key'), hostKey: 'ssh-ed25519 AAAA', folder: join(cloud, 'workspace') }, ...more }
    const { id, dirs } = tenant(...names), a = pod('pod-a', ownerPolicy, options), cell = await a.cell(id)
    const project = await cell.projects.create('study')
    if (names.length) cell.projects.give(project.id, names)
    return { model, a, cell, dirs, id, root, project, ask: asks(cell, project.id), pod: (name: string) => pod(name, ownerPolicy, options) }
  }
  const asks = (cell: Cell, project: string) => (text: string, to?: string, files?: string[]) =>
    cell.projects.say(project, { id: randomUUID(), text, ...(to ? { to } : {}), ...(files ? { files } : {}) })
  /** The chat as the person reads it: who said what to whom. */
  const chat = async (cell: Cell, project: string) => (await (await cell.projects.team(project)).lines()).lines.map(shown)
  const shown = (line: Line): string => (line.type === 'ask' ? `${line.node} ${line.from} -> ${line.to}: ${line.text}` : line.type === 'answer' ? `${line.node} ${line.from} => ${line.to}: ${line.text}`
    : line.type === 'say' ? `${line.from}: ${line.text}` : line.type === 'fail' ? `${line.node ?? ''} ${line.from} failed: ${line.reason}`
    : line.type === 'stop' ? `${line.by} stopped ${line.nodes.join(', ')}` : `${line.name} ${line.change} by ${line.by} on ${line.machine}`)
  /** The research tree: each request with who gave it to whom, what it is under, what it came after, and how it stands. */
  const tree = async (cell: Cell, project: string) => Object.entries((await cell.projects.team(project)).view().nodes)
    .map(([id, node]) => `${id} ${node.from} -> ${node.to}${node.under ? ` under ${node.under}` : ''}${node.after ? ` after ${node.after}` : ''}: ${node.state}`)

  test('history resolves an old assignment after another answer and reopening, without a new assignment', async () => {
    const { model, a, pod, cell, project, ask, id } = await study({
      lead: g => g.head !== 'from the person' ? [words('Done.')]
        : g.text === 'first' ? [member('reader'), assign('reader', '查阅旧码头交接单'), words('')]
        : g.text === 'second' ? [assign('reader', '查阅新码头交接单'), words('')]
        : [call('history_search', { query: '旧码头' }), call('history_read', { mode: 'task', task: 't2' }), words('Checked.')],
      member: g => g.id === 't2' ? [words('alpha-145')] : [
        call('history_search', { query: 'alpha-145' }), call('history_read', { task: 't2' }), words('beta-273')],
    })
    await ask('first')
    await quiet(cell)
    await ask('second')
    await quiet(cell)
    const memberReads = answers(of(model, 'reader').at(-1)!).map(s => JSON.parse(s))
    expect(memberReads[0].hits).toMatchObject([{ role: 'assistant', snippet: 'alpha-145' }])
    expect(memberReads[1].entries).toMatchObject([{ role: 'assistant', text: 'alpha-145' }])
    await a.close()
    const next = await pod('pod-b').cell(id)
    await asks(next, project.id)('recall')
    await quiet(next)
    const [search, read] = answers(lead(model).at(-1)!).slice(-2).map(s => JSON.parse(s))
    expect(search.hits).toMatchObject([{ task: 't2', snippet: expect.stringContaining('旧码头') }])
    expect(read.entries).toMatchObject([{ entry: search.hits[0].entry, task: 't2', text: expect.stringContaining('alpha-145') }])
    expect(JSON.stringify(read)).not.toContain('beta-273')
    expect(await tree(next, project.id)).toHaveLength(5)
  })

  test('history restricts direct messages, peer tasks, raw tool results and project boundaries', async () => {
    const check = [call('history_search', { query: 'privatekey' }), call('history_read', { mode: 'range', from: 1, limit: 50 })]
    const { model, cell, project, ask } = await study({
      lead: g => g.head !== 'from the person' ? [words('Done.')]
        : g.text === 'source' ? [member('one'), member('two'), assign('one', 'test'), words('')]
        : [...check, call('history_read', { task: 't3' }), call('history_read', { task: 't2' }), words('Done.')],
      member: (g, name) => name === 'two' ? [...check, call('history_read', { task: 't2' }), words('Done.')]
        : g.head === 'from the person' ? [words('privatekey direct answer')]
        : [bash('echo hiddenresult'), call('history_search', { query: 'hiddenresult' }), words('visible receipt')],
    })
    await ask('source')
    await quiet(cell)
    expect(JSON.parse(answers(of(model, 'one').at(-1)!).at(-1)!).hits).toEqual([])
    await ask('privatekey person', 'one')
    await quiet(cell)
    await ask('look up', 'two')
    await quiet(cell)
    const peer = answers(of(model, 'two').at(-1)!)
    expect(peer.join('')).not.toMatch(/privatekey|visible receipt|hiddenresult/)
    expect(peer.at(-1)).toContain('No completed assignment')
    await ask('inspect')
    await quiet(cell)
    const result = answers(lead(model).at(-1)!).slice(-4)
    expect(result.join('')).not.toContain('privatekey')
    expect(result[2]).toContain('No completed assignment')
    expect(result[3]).toContain('visible receipt')
    const other = await cell.projects.create('elsewhere')
    await asks(cell, other.id)('inspect')
    await quiet(cell)
    const elsewhere = answers(lead(model).at(-1)!)
    expect(elsewhere.join('')).not.toMatch(/privatekey|visible receipt/)
    expect(elsewhere.at(-1)).toContain('No completed assignment')
    expect((await cell.projects.team(project.id)).working).toBe(false)
  })

  test('same-named members on one computer keep separate project conversations and grants across restart', async () => {
    const { a, id, pod, cell, project, model, ask } = await study({
      member: g => g.text === 'seed' ? [words('albatross445')]
        : [call('history_search', { query: 'albatross445' }), words('checked')],
    }, ['lab'])
    const other = await cell.projects.create('second')
    await cell.projects.give(other.id, ['lab'])
    for (const p of [project, other]) await (await cell.projects.team(p.id)).enroll('reader', 'Researcher', 'lab')
    await ask('seed', 'reader')
    await quiet(cell)
    await a.close()
    const next = await pod('b').cell(id)
    const first = await next.projects.team(project.id), second = await next.projects.team(other.id)
    expect(first.where('reader')!.folder).not.toBe(second.where('reader')!.folder)
    await asks(next, other.id)('look', 'reader')
    await quiet(next)
    const peer = of(model, 'reader').at(-1)!
    expect(JSON.parse(answers(peer).at(-1)!).hits).toEqual([])
    expect(peer.lines).not.toContain('assistant: albatross445')
    await next.projects.give(other.id, [])
    await expect(asks(next, other.id)('again', 'reader')).rejects.toThrow('授权')
    await asks(next, project.id)('look', 'reader')
    await quiet(next)
    expect(JSON.parse(answers(of(model, 'reader').at(-1)!).at(-1)!).hits).toMatchObject([{ snippet: 'albatross445' }])
  }, 30_000)

  test('a lead can choose a station once, and cannot move its member or dispatch work to a revoked station', async () => {
    const { cell, model, project, ask, dirs } = await study({
      lead: g => g.text === 'start' ? [member('source', 'Reads local data.', 'lab'), member('source', 'Read elsewhere.', 'other'), words('ok')]
        : [assign('source', 'read again'), words('ok')],
      member: () => [call('ask', { to: 'source', question: 'read again?' }), words('ok')],
    }, ['lab', 'other'])
    await ask('start')
    await quiet(cell)
    const team = await cell.projects.team(project.id)
    expect(team.where('source')?.machine).toBe('lab')
    expect(answers(lead(model).at(-1)!).at(-1)).toContain('Only the person')
    expect(existsSync(join(dirs.other!, 'projects', 'study'))).toBe(false)
    await team.enroll('review', 'Check work.', 'other')
    await cell.projects.give(project.id, ['other'])
    expect(team.where('source')).toBeUndefined()
    expect(team.view().members.find(m => m.name === 'source')).toMatchObject({ unavailable: true })
    await expect(ask('read', 'source')).rejects.toThrow('授权')
    await ask('dispatch')
    await quiet(cell)
    await ask('ask again', 'review')
    await quiet(cell)
    for (const caller of [lead(model), of(model, 'review')]) expect(answers(caller.at(-1)!).at(-1)).toContain('no longer authorized')
    expect(of(model, 'source')).toHaveLength(0)
    await cell.projects.give(project.id, ['lab', 'other'])
    expect(team.where('source')).toBeUndefined()
    await team.enroll('source', 'Confirmed explicitly.', 'lab')
    expect(team.where('source')?.machine).toBe('lab')
    expect(team.where('review')?.machine).toBe('other')
  }, 30_000)

  test.each(['write', 'copy'])('revocation withdraws a waiting %s without transferring its approval to a later grant', async tool => {
    let target = ''
    const { cell, project, ask, dirs } = await study({
      member: () => [tool === 'copy' ? call('copy', { from: 'cloud', path: 'input.txt', to: 'lab', target })
        : call('write', { path: target, content: 'outside' }), words('finished')],
    }, ['lab'])
    target = join(dirs.lab!, '..', 'external.txt')
    writeFileSync(join(project.folder, 'input.txt'), 'input')
    const team = await cell.projects.team(project.id), key = session(project.id)
    await team.enroll('worker', 'Prepare evidence', tool === 'copy' ? 'cloud' : 'lab')
    await ask('work', 'worker')
    await expect.poll(() => cell.permits.asks(key)).toHaveLength(1)
    const request = cell.permits.asks(key)[0]!
    await cell.projects.give(project.id, [])
    await quiet(cell)
    expect(cell.permits.asks(key)).toEqual([])
    expect(team.view().nodes.t1?.state).toBe('stopped')
    await cell.projects.give(project.id, ['lab'])
    await expect(cell.permits.decide(key, request.id, 'always')).rejects.toThrow()
    expect(existsSync(target)).toBe(false)
    expect(cell.permits.access('lab').folders).toEqual([])
  }, 30_000)

  test('replacing the key or reusing the name of a device does not transfer a project grant', async () => {
    const { cell, project, id, root, dirs, ask } = await study({}, ['lab'])
    const team = await cell.projects.team(project.id)
    await team.enroll('worker', 'Check lab', 'lab')
    const db = Devices.open(join(root, 'devices', 'devices.sqlite'))
    try {
      const old = db.get(id, 'lab')!
      for (const replace of ['key', 'name']) {
        if (replace === 'name') db.remove(id, 'lab')
        const machine = replace === 'key' ? old : db.add(id, 'lab')
        db.admit(machine.id, `changed-${replace}`, db.issue(machine.id))
        db.present(machine.id, 'pod', { system: 'linux-x64', host: 'lab', version: 'test', folder: dirs.lab! })
        expect(cell.projects.places(project.id).map(p => p.machine)).toEqual(['cloud'])
        await expect(ask('hello', 'worker')).rejects.toThrow('授权')
        await cell.projects.give(project.id, ['lab'])
        expect(team.where('worker')).toBeUndefined()
        await team.enroll('worker', 'Check lab', 'lab')
        expect(team.where('worker')?.machine).toBe('lab')
      }
    } finally { db.close() }
  })

  test('a new installation cannot inherit a pending approval, even with the original device ID', async () => {
    let target = ''
    const { cell, project, id, root, dirs, ask } = await study({
      member: () => [call('write', { path: target, content: 'old work' }), words('done')],
    }, ['lab'])
    target = join(dirs.lab!, '..', 'previous.txt')
    const key = session(project.id)
    await (await cell.projects.team(project.id)).enroll('worker', 'Write on lab', 'lab')
    await ask('write', 'worker')
    await expect.poll(() => cell.permits.asks(key)).toHaveLength(1)
    const approval = cell.permits.asks(key)[0]!
    const db = Devices.open(join(root, 'devices', 'devices.sqlite'))
    try {
      const old = db.get(id, 'lab')!
      db.admit(old.id, 'replacement', db.issue(old.id))
      db.present(old.id, 'pod', { system: 'linux-x64', host: 'lab', version: 'test', folder: dirs.lab! })
      await expect(cell.permits.decide(key, approval.id, 'always')).rejects.toThrow()
      await quiet(cell)
      expect(existsSync(target)).toBe(false)
      expect(cell.permits.access('lab').folders).toEqual([])
      expect(cell.permits.asks(key)).toEqual([])
    } finally { db.close() }
  })

  test('an old name-only grant requires confirmation without losing the project or its chat', async () => {
    const { cell, a, project, id, pod, ask } = await study({ member: () => [words('history')] }, ['lab'])
    await (await cell.projects.team(project.id)).enroll('reader', 'Read', 'lab')
    await ask('before', 'reader')
    await quiet(cell)
    cell.tenant.store.db.exec('ALTER TABLE project_machine DROP COLUMN binding; ALTER TABLE project_machine DROP COLUMN grant_id')
    await a.close()
    const next = await pod('next').cell(id)
    const restored = await next.projects.team(project.id)
    expect(restored.where('reader')).toBeUndefined()
    expect(await chat(next, project.id)).toContain('t1 reader => person: history')
    await next.projects.give(project.id, ['lab'])
    expect(restored.where('reader')).toBeUndefined()
    await restored.enroll('reader', 'Read', 'lab')
    expect(restored.where('reader')?.machine).toBe('lab')
  })

  test('history continues a long assignment by entry ID, preserving Unicode and whitespace', async () => {
    // Longer than p2's entire read budget for one response.
    const original = '记'.repeat(3499) + '🧭e\u0301\n' + '字'.repeat(49_600) + '  末行'
    const { model, ask, cell } = await study({
      lead: g => g.head === 'from the person' ? [member('reader'), assign('reader', 'record'), words('')] : [words('Done.')],
      member: g => g.id === 't2' ? [words(original)] : [call('history_read', { task: 't2' }), words('Done.')],
    })
    await ask('first')
    await quiet(cell)
    await ask('read', 'reader')
    await quiet(cell)
    const first = JSON.parse(answers(of(model, 'reader').at(-1)!).at(-1)!).entries[0]
    expect(first.text.endsWith('🧭')).toBe(true)
    expect(first.next_offset).toBe(3500)
    const item = (offset: number) => call('history_read', { mode: 'items', entries: [first.entry], offset })
    const count = Math.ceil([...original].length / first.next_offset) - 1
    model.reply = brain({ member: () => [...Array.from({ length: count }, (_, i) => item((i + 1) * first.next_offset)), item(99999), words('Done.')] })
    await ask('next', 'reader')
    await quiet(cell)
    const pages = answers(of(model, 'reader').at(-1)!).slice(-count - 1)
    expect(pages.pop()).toContain('Offset outside')
    const results = [first, ...pages.map(p => JSON.parse(p).entries[0])]
    for (const [i, page] of results.entries()) expect(page.next_offset).toBe(i < count ? (i + 1) * 3500 : undefined)
    expect(results.map(p => p.text).join('')).toBe(original)
  })

  test('the person asks, the lead writes members and gives them tasks, and each answer starts the lead\'s next turn until it concludes', async () => {
    const script: Script = {
      lead: (given) => (given.head === 'from the person' ? [member('counter'), member('checker'), assign('counter', 'count the rows of data.csv'), words('The counter is on it.')]
        : given.head === 'counter answered' ? [assign('checker', `check this: ${given.text}`), words('')]
        : given.head === 'checker answered' ? [call('read', { path: 'rows.txt' }), words(`Concluded: ${given.text}`)] : []),
      member: (given, name) => (name === 'counter' ? [bash('printf "a\\n1\\n2\\n" > data.csv; wc -l < data.csv | tr -d " " > rows.txt; cat rows.txt'), words('3 rows, in rows.txt')]
        : [bash('cat rows.txt'), words(`confirmed: ${given.text.replace('check this: ', '')}`)]),
    }
    const { model, a, cell, project, ask } = await study(script)
    expect(await ask('how many rows has the data?')).toBe('t1')
    await quiet(cell)
    expect(await chat(cell, project.id)).toEqual([
      't1 person -> lead: how many rows has the data?',
      'counter joined by lead on cloud', 'checker joined by lead on cloud',
      't2 lead -> counter: count the rows of data.csv',
      't1 lead => person: The counter is on it.',
      't2 counter => lead: 3 rows, in rows.txt',
      't3 lead -> checker: check this: 3 rows, in rows.txt',
      't3 checker => lead: confirmed: 3 rows, in rows.txt',
      'lead: Concluded: confirmed: 3 rows, in rows.txt',
    ])
    // The tree: what the lead gave upon the person's request is under it, and what it gave upon an answer comes after that answer.
    expect(await tree(cell, project.id)).toEqual(['t1 person -> lead: answered', 't2 lead -> counter under t1: answered', 't3 lead -> checker under t1 after t2: answered'])
    // The members work in the project's folder on the cloud's machine, which the lead reads.
    expect(readFileSync(join(project.folder, 'rows.txt'), 'utf8')).toBe('3\n')
    expect(answers(lead(model).at(-1)!).at(-1)).toContain('3')
    // The lead is told who its members are and how its team stands; a member, who it is and who else there is.
    expect(lead(model).at(-1)!.system).toContain('## counter\nWorks on cloud. Its brief, written by you:\n\nYou are the team\'s counter.')
    expect(lead(model).at(-1)!.lines.findLast((line) => line.startsWith('user: '))).toMatch(/<team at="[^"]+">\nNo member has anything under way\.\nThe team made 2 of the 60 requests/)
    // What the lead was asked with stays as it was: each call of its model begins with all of the call before, which the provider then reads from its cache.
    const calls = lead(model).map((asked) => asked.lines)
    expect(calls.length).toBeGreaterThan(4)
    for (const [index, lines] of calls.entries()) if (index) expect(lines.slice(0, calls[index - 1]!.length)).toEqual(calls[index - 1])
    expect(lead(model)[0]!.tools.sort()).toEqual(['assign', 'document', 'history_read', 'history_search', 'list', 'member', 'read', 'stop'])
    expect(of(model, 'counter')[0]!.system).toContain('The other members:\n- checker (on cloud): You are the team\'s checker.')
    expect(of(model, 'counter')[0]!.tools).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash', 'ask', 'wait', 'copy', 'history_read', 'history_search']))
    expect(of(model, 'counter')[0]!.lines[0]).toBe('user: [t2 · task from the lead]\ncount the rows of data.csv')
    // The team rests, and the project says so.
    const view = (await cell.projects.team(project.id)).view()
    expect(view).toMatchObject({ working: false, busy: [], requests: 2, limit: LIMITS.requests, members: [{ name: 'counter', by: 'lead', machine: 'cloud' }, { name: 'checker', by: 'lead', machine: 'cloud' }] })
    expect(cell.projects.get(project.id)).toMatchObject({ working: false })
    expect(cell.permits.asks(session(project.id))).toEqual([])
    expect(existsSync(project.folder)).toBe(true)
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a member asks another member, or the lead, and goes on with the answer; a question that could never be answered is refused', async () => {
    const ask = (to: string, question: string) => call('ask', { to, question })
    const script: Script = {
      lead: (given) => (given.head === 'from the person' ? [member('surveyor'), member('archivist'), assign('surveyor', 'measure the field'), words('')]
        : given.head === 'question from archivist' ? [words('metres')]
        : given.head === 'surveyor answered' ? [words(`Result: ${given.text}`)] : []),
      member: (_given, name, asked) => (name === 'surveyor'
        ? [ask('archivist', 'which unit?'), ask('nobody', 'anyone?'), ask('surveyor', 'me?'), words(`40 ${answers(asked)[0]}`)]
        // The archivist cannot ask the one that waits for it, and asks the lead instead.
        : [ask('surveyor', 'how long is it?'), ask('lead', 'which unit does the person want?'), words(answers(asked)[1] ?? '')]),
    }
    const { model, a, cell, project, ask: write } = await study(script)
    await write('how large is the field?')
    await quiet(cell)
    expect(await chat(cell, project.id)).toEqual([
      't1 person -> lead: how large is the field?',
      'surveyor joined by lead on cloud', 'archivist joined by lead on cloud',
      't2 lead -> surveyor: measure the field',
      't3 surveyor -> archivist: which unit?',
      't4 archivist -> lead: which unit does the person want?',
      't4 lead => archivist: metres',
      't3 archivist => surveyor: metres',
      't2 surveyor => lead: 40 metres',
      'lead: Result: 40 metres',
    ])
    // A question is under the request its asker was at work on.
    expect(await tree(cell, project.id)).toEqual(['t1 person -> lead: answered', 't2 lead -> surveyor under t1: answered', 't3 surveyor -> archivist under t2: answered', 't4 archivist -> lead under t3: answered'])
    expect(answers(of(model, 'surveyor').at(-1)!)).toEqual(['metres', 'The team has no member nobody: it has surveyor, archivist, and the lead ("lead").', 'You cannot ask yourself'])
    expect(answers(of(model, 'archivist').at(-1)!)[0]).toContain('surveyor waits for an answer that depends on yours')
    expect(of(model, 'archivist')[0]!.lines[0]).toBe('user: [t3 · question from surveyor]\nwhich unit?')
    // While the surveyor waited, the lead was told so.
    expect(lead(model).find((asked) => asked.lines.at(-1)!.includes('question from archivist'))!.lines.at(-1)).toMatch(/Under way:\n- t2 surveyor, given by you \d+ min ago; waits for archivist \(t3\): measure the field\n- t3 archivist, given by surveyor/)
    expect(a.reported).toEqual([])
  }, 60_000)

  test('questions go two deep below a task, and no deeper; a task the lead gives upon a question is a task as any other', async () => {
    const ask = (to: string, question: string) => call('ask', { to, question })
    const script: Script = {
      lead: (given) => (given.head === 'from the person' ? [member('one'), member('two'), member('three'), member('four'), assign('one', 'find it out'), words('')]
        : given.head === 'question from two' ? [assign('four', 'look it up'), words('four looks')]
        : given.head === 'one answered' ? [words(`Done: ${given.text}`)] : [words('')]),
      member: (given, name, asked) => (name === 'one' ? [ask('two', 'q1'), words(`one: ${answers(asked)[0]}`)]
        : name === 'two' ? [ask('three', 'q2'), ask('lead', 'and you?'), words(`two: ${answers(asked).join(', ')}`)]
        : name === 'four' ? [ask('three', 'q4'), words(`four: ${answers(asked)[0]}`)]
        // Three answers a question asked to answer a question: it asks nobody for that. What four asks it, it answers.
        : given.head === 'question from two' ? [ask('four', 'q3'), words('three knows')] : [words('three again')]),
    }
    const { model, a, cell, project, ask: write } = await study(script)
    await write('what is it?')
    await quiet(cell)
    expect(await tree(cell, project.id)).toEqual(['t1 person -> lead: answered', 't2 lead -> one under t1: answered', 't3 one -> two under t2: answered', 't4 two -> three under t3: answered',
      't5 two -> lead under t3: answered', 't6 lead -> four under t1: answered', 't7 four -> three under t6: answered'])
    expect(answers(of(model, 'three').find((asked) => answers(asked).length === 1)!)[0]).toContain('questions go 2 deep, and this would be one more')
    expect((await chat(cell, project.id)).filter((line) => / => /.test(line)).sort()).toEqual(['t2 one => lead: one: two: three knows, four looks', 't3 two => one: two: three knows, four looks',
      't4 three => two: three knows', 't5 lead => two: four looks', 't6 four => lead: four: three again', 't7 three => four: three again'])
    expect(await chat(cell, project.id)).toContain('lead: Done: one: two: three knows, four looks')
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a member that is asked in the middle of its work answers there and goes on; one that waits for a computation is woken for it', async () => {
    const ask = (to: string, question: string) => call('ask', { to, question })
    const script: Script = {
      lead: (given) => (given.head === 'from the person' && given.text === 'go' ? [member('maker'), member('user'), assign('maker', 'make the data'), assign('user', 'use the data'), words('')]
        : [words(given.head.endsWith('answered') ? `Heard ${given.id}: ${given.text}` : 'yes')]),
      member: (given, name, asked) => (name === 'user' ? [bash('sleep 0.3'), ask('maker', 'which format?'), ask('lead', 'may I?'), words(`used ${answers(asked).slice(1).join(' and ')}`)]
        // The maker waits an hour for what it started; the question, and then the person's word, end the wait at once, and it answers each and waits on.
        : given.head === 'task from the lead' ? [bash('echo started'), call('wait', { seconds: 3600 }), words('never said: a request came first')]
        : given.head === 'question from user' ? [call('answer', { request: given.id, text: 'csv' }), call('answer', { request: given.id, text: 'again' }), call('answer', { request: 't2', text: 'no' }), call('answer', { request: 't9', text: 'no' }),
          call('wait', { seconds: 3600 }), words('never said either')]
        : [call('answer', { request: given.id, text: 'half done' }), bash('echo finished'), words('made data.csv')]),
    }
    const { model, a, cell, project, ask: write } = await study(script)
    await write('go')
    const team = await cell.projects.team(project.id)
    // The user has its answer, and is through, while the maker is still at its task.
    await expect.poll(async () => (await chat(cell, project.id)).includes('t3 user => lead: used csv and yes'), { timeout: 20_000, interval: 20 }).toBe(true)
    expect(team.view()).toMatchObject({ working: true, busy: ['maker'] })
    expect(team.view().nodes).toMatchObject({ t2: { state: 'working' }, t3: { state: 'answered' }, t4: { from: 'user', to: 'maker', under: 't3', state: 'answered' } })
    // The maker waits again, or is about to: the person's word reaches it either way.
    await expect.poll(() => of(model, 'maker').length, { timeout: 20_000, interval: 20 }).toBe(7)
    expect(await write('how far are you?', 'maker')).toBe('t6')
    await quiet(cell)
    expect(await chat(cell, project.id)).toEqual([
      't1 person -> lead: go',
      'maker joined by lead on cloud', 'user joined by lead on cloud',
      't2 lead -> maker: make the data',
      't3 lead -> user: use the data',
      't4 user -> maker: which format?',
      't4 maker => user: csv',
      't5 user -> lead: may I?',
      't5 lead => user: yes',
      't3 user => lead: used csv and yes',
      'lead: Heard t3: used csv and yes',
      't6 person -> maker: how far are you?',
      't6 maker => person: half done',
      't2 maker => lead: made data.csv',
      'lead: Heard t2: made data.csv',
    ])
    expect(await tree(cell, project.id)).toEqual(['t1 person -> lead: answered', 't2 lead -> maker under t1: answered', 't3 lead -> user under t1: answered',
      't4 user -> maker under t3: answered', 't5 user -> lead under t3: answered', 't6 person -> maker: answered'])
    // What the maker read: each wait ended by what came, each answer taken once, and none for what is not a question to it.
    expect(answers(of(model, 'maker').at(-1)!)).toEqual(['started\n', expect.stringMatching(/^A request reached you after \d+ of the 3600 seconds: it follows\.$/),
      'user has your answer to t4. Go on with what you were doing.', 't4 is closed: it was answered before', 't2 is a task from the lead: the final response of your run answers it', 't9 is not a request made to you',
      expect.stringMatching(/^A request reached you after \d+ of the 3600 seconds: it follows\.$/), 'The person has your answer to t6. Go on with what you were doing.', 'finished\n'])
    expect(of(model, 'maker').at(-1)!.lines.filter((line) => line.startsWith('user: '))).toEqual(['user: [t2 · task from the lead]\nmake the data', 'user: [t4 · question from user]\nwhich format?', 'user: [t6 · from the person]\nhow far are you?'])
    expect(of(model, 'maker')[0]!.tools).toContain('answer')
    // The lead reads of what the person asked the maker, and of its answer, with what it is given next.
    expect(lead(model).at(-1)!.lines.filter((line) => line.includes('the person asked maker directly'))).toEqual(['user: [t6 · the person asked maker directly]\nhow far are you?\n\n[t6 · maker answered]\nhalf done'])
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a member that is asked in the middle of its work and goes on to its end without an answer answers both with its last words, told once', async () => {
    const script: Script = {
      lead: (given) => (given.head === 'from the person' ? [member('deep'), member('asker'), assign('deep', 'dig'), assign('asker', 'find out how deep'), words('')] : [words('')]),
      member: (given, name, asked) => (name === 'asker' ? [call('ask', { to: 'deep', question: 'how deep?' }), words(`heard: ${answers(asked)[0]}`)]
        : given.head === 'task from the lead' ? [bash('sleep 1'), words('never said: the question came first')] : [words('two metres, and done')]),
    }
    const { model, a, cell, project, ask: write } = await study(script)
    await write('dig')
    await quiet(cell)
    expect(await tree(cell, project.id)).toEqual(['t1 person -> lead: answered', 't2 lead -> deep under t1: answered', 't3 lead -> asker under t1: answered', 't4 asker -> deep under t3: answered'])
    const lines = await chat(cell, project.id)
    expect(lines.filter((line) => line.includes('deep => '))).toHaveLength(1)
    expect(lines).toContain('t3 asker => lead: heard: two metres, and done')
    expect(lead(model).flatMap((asked) => asked.lines).filter((line) => line.startsWith('user: [t2 · deep answered]\ntwo metres, and done'))).not.toEqual([])
    expect(a.reported).toEqual([])
  }, 60_000)

  test('the person writes members themselves and writes to one directly: the lead reads what was said, and does not rewrite what is theirs', async () => {
    const script: Script = {
      lead: (given) => (given.head === 'from the person' ? [member('reader', 'I would rather read fast.'), member('writer', 'Writes it up.'), assign('reader', given.text), words('')]
        : [words(`Passed on: ${given.text}`)]),
      member: (given, name) => [words(`${name} read: ${given.text}`)],
    }
    const { model, a, cell, project, ask } = await study(script)
    const team = await cell.projects.team(project.id)
    await team.enroll('reader', 'You read slowly, and twice.')
    await expect(team.enroll('lead', 'x')).rejects.toThrow('成员名')
    await expect(team.enroll('a/b', 'x')).rejects.toThrow('成员名')
    await expect(team.enroll('writer', ' ')).rejects.toThrow('职责说明')
    await expect(team.enroll('writer', 'x', 'nowhere')).rejects.toThrow('没有叫“nowhere”的设备')
    await expect(ask('hello', 'nobody')).rejects.toThrow('没有叫“nobody”的成员')
    // Written to directly, the member answers the person; the lead is not asked, and reads of it with what it is given next.
    expect(await ask('what is in chapter one?', 'reader')).toBe('t1')
    await quiet(cell)
    expect(lead(model)).toEqual([])
    expect(of(model, 'reader')[0]!.system).toContain('Your brief, written by the person:\n\nYou read slowly, and twice.')
    await ask('and chapter two?')
    await quiet(cell)
    expect(await chat(cell, project.id)).toEqual([
      'reader joined by person on cloud',
      't1 person -> reader: what is in chapter one?',
      't1 reader => person: reader read: what is in chapter one?',
      't2 person -> lead: and chapter two?',
      'writer joined by lead on cloud',
      't3 lead -> reader: and chapter two?',
      't3 reader => lead: reader read: and chapter two?',
      'lead: Passed on: reader read: and chapter two?',
    ])
    expect(lead(model)[0]!.lines.slice(0, 2)).toEqual(['user: [t1 · the person asked reader directly]\nwhat is in chapter one?\n\n[t1 · reader answered]\nreader read: what is in chapter one?',
      expect.stringMatching(/^user: \[t2 · from the person\]\nand chapter two\?/)])
    expect(answers(lead(model).at(-1)!)[0]).toContain('The member reader is the person\'s')
    // The person changes a member, and takes one out of the team; one the lead wrote becomes theirs once they write it.
    await team.enroll('writer', 'Writes it up, briefly.')
    await team.dismiss('reader')
    await expect(team.dismiss('reader')).rejects.toThrow('没有叫“reader”的成员')
    expect(team.view().members).toMatchObject([{ name: 'writer', by: 'person', brief: 'Writes it up, briefly.' }])
    expect((await chat(cell, project.id)).slice(-2)).toEqual(['writer changed by person on cloud', 'reader left by person on cloud'])
    expect(await team.transcript('reader', {})).toBeUndefined()
    expect((await team.transcript('lead', {}))!.items.flatMap((item) => item.rows.map((row) => row.kind))).toContain('said')
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a team makes so many requests on its own, and then rests until the person writes again', async () => {
    const script: Script = {
      lead: (given, asked) => (given.head === 'from the person' ? [member('walker'), assign('walker', 'step'), words('')]
        : [assign('walker', 'step'), words(answers(asked).at(-1)?.includes('No more are taken until the person writes again') ? 'At the limit.' : '')]),
      member: () => [words('stepped')],
    }
    const { a, cell, project, ask } = await study(script)
    await ask('walk')
    await quiet(cell)
    const team = await cell.projects.team(project.id)
    expect(team.view()).toMatchObject({ requests: LIMITS.requests, working: false })
    expect(Object.keys(team.view().nodes)).toHaveLength(LIMITS.requests + 1)
    expect((await chat(cell, project.id)).at(-1)).toBe('lead: At the limit.')
    // The person's next word lets it go on, from nothing.
    await ask('walk on')
    await expect.poll(() => team.view().requests, { timeout: 20_000, interval: 5 }).toBeLessThan(LIMITS.requests)
    await quiet(cell)
    expect(Object.keys(team.view().nodes)).toHaveLength(2 * (LIMITS.requests + 1))
    expect(a.reported).toEqual([])
  }, 120_000)

  test('the person stops the team, or the lead a member: what was under way is stopped and nothing is told of it; the members stay, with what they know', async () => {
    const script: Script = {
      lead: (given) => (given.head === 'from the person' && given.text === 'start' ? [member('slow'), member('quick'), assign('slow', 'take long'), assign('quick', 'be quick'), words('')]
        : given.head === 'quick answered' ? [call('stop', { member: 'slow' }), call('stop', { member: 'slow' }), words('Stopped the slow one.')]
        : given.head === 'from the person' ? [assign('slow', 'take long'), words('')] : [words(`Heard: ${given.head}`)]),
      member: (_given, name) => (name === 'slow' ? [bash('sleep 30'), words('slept')] : [words('done')]),
    }
    const { model, a, cell, project, ask } = await study(script)
    await ask('start')
    await quiet(cell)
    expect(answers(lead(model).at(-1)!).slice(-2)).toEqual(['Stopped slow: t2.', 'slow had nothing under way.'])
    expect(await tree(cell, project.id)).toEqual(['t1 person -> lead: answered', 't2 lead -> slow under t1: stopped', 't3 lead -> quick under t1: answered'])
    expect((await chat(cell, project.id)).slice(-3)).toEqual(['t3 quick => lead: done', 'lead stopped t2', 'lead: Stopped the slow one.'])
    // The person stops everything: the member's command ends, and the lead hears nothing of it.
    await ask('again')
    const team = await cell.projects.team(project.id)
    await expect.poll(() => of(model, 'slow').length, { timeout: 20_000, interval: 20 }).toBe(2)
    expect(team.view()).toMatchObject({ working: true, busy: ['slow'] })
    expect(cell.projects.get(project.id)).toMatchObject({ working: true })
    const turns = lead(model).length
    await cell.projects.stop(project.id)
    await quiet(cell)
    expect(lead(model)).toHaveLength(turns)
    expect((await tree(cell, project.id)).slice(-2)).toEqual(['t4 person -> lead: answered', 't5 lead -> slow under t4: stopped'])
    expect((await chat(cell, project.id)).at(-1)).toBe('person stopped t5')
    expect(team.view()).toMatchObject({ working: false, busy: [] })
    // The member kept its conversation: it reads what it was given before.
    expect(of(model, 'slow').at(-1)!.lines.filter((line) => line.startsWith('user: '))).toEqual(['user: [t2 · task from the lead]\ntake long', 'user: [t5 · task from the lead]\ntake long'])
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a pod that takes the tenant over goes on with a team that was at work, and records each answer once', async () => {
    const script: Script = {
      lead: (given) => (given.head === 'from the person' ? [member('runner'), assign('runner', 'run'), words('')] : [words(`Concluded: ${given.text}`)]),
      member: () => [bash('sleep 30'), words('ran after all')],
    }
    const { model, a, cell, id, project, ask, pod } = await study(script)
    await ask('go')
    await expect.poll(() => of(model, 'runner').length, { timeout: 20_000, interval: 20 }).toBe(1)
    expect(cell.busy).toBe(true)
    await a.close()

    const next = await pod('pod-b').cell(id)
    await quiet(next)
    expect(await chat(next, project.id)).toEqual(['t1 person -> lead: go', 'runner joined by lead on cloud', 't2 lead -> runner: run', 't2 runner => lead: ran after all', 'lead: Concluded: ran after all'])
    expect(await tree(next, project.id)).toEqual(['t1 person -> lead: answered', 't2 lead -> runner under t1: answered'])
    expect(next.projects.get(project.id)).toMatchObject({ working: false })
  }, 60_000)

  test('a fresh team stores no legacy archive and personal memory survives a restart', async () => {
    const { cell, a, project, pod, id } = await study({ lead: () => [words('Ready.')] })
    const at = new Date().toISOString()
    cell.memory.store.save({ ticketId: 'personal', title: 'personal', state: 'completed', machine: 'cloud', folder: '', createdAt: at, at, through: '1', record: 'keep', line: '', person: '' })
    await a.close()
    const next = await pod('next').cell(id)
    expect(next.projects.get(project.id)?.name).toBe('study')
    expect(next.tenant.store.db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'project_history%'").all()).toEqual([])
    expect(next.memory.store.record('personal')?.record).toBe('keep')
  })

  test('an empty old project table can start a team without migrating a planner', async () => {
    const { cell, a, project, pod, id } = await study({ lead: () => [words('Ready.')] })
    await cell.projects.remove(project.id)
    cell.tenant.store.db.exec('ALTER TABLE project DROP COLUMN moved; ALTER TABLE project DROP COLUMN working')
    await a.close()
    const next = await pod('next').cell(id)
    expect(next.projects.list()).toEqual([])
    expect(await next.projects.create('new')).toMatchObject({ name: 'new', working: false })
    expect(next.tenant.store.db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'project_history%'").all()).toEqual([])
  })

  test('an incompatible project database is not silently imported, replayed or erased', async () => {
    const { cell, a, project, pod, root, id, model } = await study({ lead: () => [words('Never.')] })
    const db = cell.tenant.store.db
    const path = join(root, id, 'engine.sqlite')
    db.exec('ALTER TABLE project DROP COLUMN moved; ALTER TABLE project DROP COLUMN working')
    db.prepare('INSERT INTO ticket(id,value) VALUES (?,?)').run('old', JSON.stringify({ id: 'old', execution: { project: project.id } }))
    await a.close()
    await expect(pod('next').cell(id)).rejects.toThrow('incompatible project data')
    expect(model.asked).toHaveLength(0)
    const original = new DatabaseSync(path, { readOnly: true })
    try {
      expect(original.prepare('SELECT id FROM project').get()?.id).toBe(project.id)
      expect(original.prepare('SELECT id FROM ticket').get()?.id).toBe('old')
      expect(original.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'project_history%'").all()).toEqual([])
    } finally { original.close() }
  })

  test('project members share precise editing and runtime facts without acquiring personal tools or tickets', async () => {
    const { model, cell, project, ask } = await study({
      lead: given => given.head === 'from the person' ? [member('writer'), assign('writer', 'edit the public line'), words('')] : [words('Settled.')],
      member: () => [call('edit', { path: 'notes.txt', edits: [{ oldText: 'public=1', newText: 'public=2' }] }), words('Updated.')],
    })
    const original = '\uFEFFprivate=1\r\npublic=1\n“keep”  \r\n尾行'
    const target = join(project.folder, 'notes.txt')
    writeFileSync(target, original)
    await ask('Please update only the public line')
    await quiet(cell)
    expect(readFileSync(target)).toEqual(Buffer.from(original.replace('public=1', 'public=2')))
    const worker = of(model, 'writer')[0]!, head = lead(model)[0]!
    expect(worker.system).toContain('<runtime>')
    expect(head.system).not.toContain('<runtime>')
    expect(head.tools).not.toContain('bash')
    expect(head.tools).not.toContain('edit')
    expect(worker.tools).not.toContain('read_ticket')
    expect(worker.tools).not.toContain('memory_search')
    expect(cell.tickets()).toHaveLength(0)
    expect(cell.terminal.after(0)).toEqual([])
    expect(cell.memory.store.records()).toEqual([])
  })

  test.each(['once', 'deny'] as const)('a cloud member copying to a device checks the destination before writing (%s)', async choice => {
    let target = ''
    const send = (target: string) => call('copy', { from: 'cloud', path: 'proof.txt', to: 'lab', target })
    const { cell, dirs, project, ask } = await study({
      lead: given => given.head === 'from the person' ? [member('writer'), assign('writer', 'copy the proof'), words('')] : [words('Seen.')],
      member: () => [send('inside.txt'), send(target), words('Finished.')],
    }, ['lab'])
    target = join(dirs.lab!, '..', 'external-copy.txt')
    writeFileSync(join(project.folder, 'proof.txt'), 'evidence')
    const key = session(project.id)
    await ask('Copy the proof.')
    await expect.poll(() => cell.permits.asks(key).length > 0 || existsSync(target)).toBe(true)
    expect(readFileSync(join(dirs.lab!, 'projects', 'study', 'inside.txt'), 'utf8')).toBe('evidence')
    expect(existsSync(target)).toBe(false)
    const [request] = cell.permits.asks(key)
    expect(request).toMatchObject({ agent: 'writer', machine: 'lab', tool: 'copy', detail: target })
    await cell.permits.decide(key, request!.id, choice)
    await quiet(cell)
    expect(cell.permits.asks(key)).toEqual([])
    expect(existsSync(target)).toBe(choice === 'once')
    if (choice === 'once') expect(readFileSync(target, 'utf8')).toBe('evidence')
  }, 20_000)

  test('a pending member approval survives takeover with its original identity and cannot grant access twice', async () => {
    let target = ''
    const { a, pod, cell, id, dirs, project, ask } = await study({
      lead: given => given.head === 'from the person' ? [member('writer', 'Makes one entry.', 'lab'), assign('writer', 'record'), words('')] : [words('Seen.')],
      member: () => [bash(`echo once >> ${target}`), words('Finished.')],
    }, ['lab'])
    target = join(dirs.lab!, '..', 'external.log')
    const key = session(project.id)
    await ask('Write once.')
    await expect.poll(() => cell.permits.asks(key).length).toBe(1)
    const original = cell.permits.asks(key)[0]!
    expect(original.agent).toBe('writer')
    expect(existsSync(target)).toBe(false)
    await a.close()
    const next = await pod('pod-b').cell(id)
    await expect.poll(() => next.permits.asks(key)).toEqual([original])
    await next.permits.decide(key, original.id, 'once')
    await expect(next.permits.decide(key, original.id, 'always')).rejects.toThrow()
    await quiet(next)
    expect(readFileSync(target, 'utf8')).toBe('once\n')
    expect(next.permits.access('lab').folders).toEqual([])
    expect(next.permits.asks(key)).toEqual([])
    expect(await tree(next, project.id)).toEqual(['t1 person -> lead: answered', 't2 lead -> writer under t1: answered'])
  }, 30_000)

  test('a member works on a machine the person gave the project, asks before it writes outside of the project\'s folder there, and copies what the lead is to read', async () => {
    const script: Script = {
      lead: (given) => (given.head === 'from the person' ? [member('far', 'Works far away.', 'other'), member('analyst', 'Analyses the runs.', 'lab'), assign('analyst', 'count the runs'), words('')]
        : [call('list', {}), call('read', { path: 'results/count.txt' }), words(`Concluded: ${given.text}`)]),
      member: (_given, _name, asked) => [bash('ls ../../raw | wc -l | tr -d " " > count.txt'), bash(`echo note > ${asked.system.match(/You work on lab:(\S+)\./)![1]!.replace('/lab/projects/study', '')}/note.txt`),
        call('copy', { from: 'lab', path: 'count.txt', to: 'cloud', target: 'results/count.txt' }), call('copy', { from: 'lab', path: 'count.txt', to: 'other', target: 'x' }), words('one run; the count is in results/count.txt on cloud')],
    }
    const { model, a, cell, dirs, project, ask } = await study(script, ['lab', 'other'])
    cell.projects.give(project.id, ['lab'])
    expect(() => cell.projects.give(project.id, ['nope'])).toThrow('nope')
    expect(() => cell.projects.give(project.id, ['cloud'])).toThrow('cloud')
    const there = join(dirs.lab!, 'projects', 'study')
    expect(cell.projects.places(project.id)).toMatchObject([{ machine: 'cloud', folder: project.folder }, { machine: 'lab', folder: there }])
    mkdirSync(join(dirs.lab!, 'raw'))
    writeFileSync(join(dirs.lab!, 'raw', 'run1.csv'), 'a,b\n1,2\n')
    await ask('how many runs?')
    // The member's write outside of the project's folder waits for the person's word, which the project's page shows.
    const waits = () => cell.permits.asks(session(project.id))
    await expect.poll(() => waits().length, { timeout: 20_000, interval: 20 }).toBe(1)
    expect(waits()[0]).toMatchObject({ agent: 'analyst', machine: 'lab', tool: 'bash', detail: `echo note > ${join(dirs.lab!, '..')}/note.txt` })
    expect(cell.busy).toBe(true)
    await cell.permits.decide(session(project.id), waits()[0]!.id, 'once')
    await quiet(cell)
    expect(waits()).toEqual([])
    expect(readFileSync(join(dirs.lab!, '..', 'note.txt'), 'utf8')).toBe('note\n')
    expect(readFileSync(join(there, 'count.txt'), 'utf8')).toBe('1\n')
    expect(readFileSync(join(project.folder, 'results', 'count.txt'), 'utf8')).toBe('1\n')
    // A machine the project was not given is none of its: no member is placed there, and nothing copied.
    expect(answers(lead(model)[2]!)[0]).toBe('The project has no machine other: it has cloud, lab. The person gives a project its machines on the project\'s page.')
    expect(answers(of(model, 'analyst').at(-1)!).slice(-2)).toEqual([`Copied 1 file (2 B) to cloud:${join(project.folder, 'results', 'count.txt')}.`, 'copy is between two of the project\'s machines: cloud, lab'])
    expect(answers(lead(model).at(-1)!).slice(-2)).toEqual(['results/', '1\n'])
    expect(of(model, 'analyst')[0]!.system).toContain(`- cloud:${project.folder}`)
    expect(existsSync(join(dirs.other!, 'projects'))).toBe(false)
    expect((await chat(cell, project.id)).slice(1, 2)).toEqual(['analyst joined by lead on lab'])
    expect(a.reported).toEqual([])
  }, 60_000)

  test('the files the person sends in a project\'s chat are put where whoever it is for works; a project that is removed is gone with all of it', async () => {
    const script: Script = { lead: (given) => [call('document', { text: `# Goal\n${given.text.split('\n')[0]}` }), words('Read it.')] }
    const { model, a, cell, project, ask } = await study(script)
    async function* bytes(text: string) { yield Buffer.from(text) }
    const notes = await cell.uploads.add('notes.txt', bytes('some notes'))
    const message = { id: 'm1', text: 'read this', files: [notes.id] }
    expect([await cell.projects.say(project.id, message), await cell.projects.say(project.id, message)]).toEqual(['t1', 't1'])
    await quiet(cell)
    const [, path] = /- notes\.txt: (\S+)/.exec(lead(model)[0]!.lines[0]!)!
    expect(lead(model)[0]!.lines[0]).toContain('read this\n\nThe person sent a file with this, now on cloud:\n- notes.txt: ')
    expect(readFileSync(path!, 'utf8')).toBe('some notes')
    expect((await (await cell.projects.team(project.id)).lines()).lines[0]).toMatchObject({ type: 'ask', text: 'read this', files: [{ id: notes.id, name: 'notes.txt', size: 10 }] })
    // The lead wrote the project's document, which the team is told from then on.
    expect(cell.projects.document(project.id)).toBe('# Goal\nread this')
    expect(() => cell.projects.describe(project.id, 'x'.repeat(16_001))).toThrow('项目文档最多')
    await ask('and again')
    await quiet(cell)
    expect(lead(model)[2]!.system).toContain('The project\'s document:\n\n# Goal\nread this')
    expect(cell.projects.document(project.id)).toBe('# Goal\nand again')
    await expect(cell.projects.create('study')).rejects.toThrow('已经有一个叫“study”的项目')
    await expect(cell.projects.create('a/b')).rejects.toThrow('项目名')

    await cell.removeProject(project.id)
    expect([cell.projects.list(), existsSync(project.folder)]).toEqual([[], false])
    expect(() => cell.uploads.file(notes.id)).toThrow()
    await expect(cell.projects.team(project.id)).rejects.toThrow('没有这个项目')
    await expect(cell.removeProject(project.id)).rejects.toThrow('没有这个项目')
    await quiet(cell)
    expect(a.reported).toEqual([])
  }, 60_000)
})
