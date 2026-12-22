import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createNodePhotonImages } from '@earendil-works/pi-durable/images/node'
import { afterEach, describe, expect, test } from 'vitest'
import { type Asked, brain, cardOf, listed, obedient, type Step, words } from '../fixtures/brain.ts'
import { bash, chat, quiet, stage } from '../fixtures/stage.ts'

describe('the files a person sends with their messages', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })

  /** A picture of one pixel. */
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
  const subagent = (args: { task: string }): Step => ({ calls: [{ name: 'subagent', args }] })
  async function* bytes(...parts: (string | Uint8Array)[]) { for (const part of parts) yield Buffer.from(part) }
  /** What a worker was given after its messages' own cards: each time the files, and what followed them. */
  const filesGiven = (asked: Asked) => asked.lines.flatMap((line) => {
    const at = line.indexOf('{"kind":"files"')
    if (!line.startsWith('user: ') || at < 0) return []
    const rest = line.slice(at), end = rest.lastIndexOf('}')
    return [{ ...JSON.parse(rest.slice(0, end + 1)) as { files: Record<string, unknown>[] }, after: rest.slice(end + 1) }]
  })
  const workerAsked = (model: { asked: Asked[] }) => model.asked.filter((asked) => asked.system.includes('You are a SuperPi Worker'))

  test('a worker is given a message\'s files where it works and sees the images, and a subagent it calls reads them there', async () => {
    const { model, pod, tenant } = stage(closing)
    const a = pod('pod-a', undefined, { toolbox: { tools: [], images: await createNodePhotonImages() } }), { id, work } = tenant('local')
    const cell = await a.cell(id)
    const copies = join(work, '.home', '.superpi', 'uploads')
    const notes = await cell.uploads.add('notes.txt', bytes('the ', 'notes')), photo = await cell.uploads.add('photo.png', bytes(PNG))
    expect([notes, photo]).toEqual([{ id: notes.id, name: 'notes.txt', size: 9 }, { id: photo.id, name: 'photo.png', size: PNG.length }])
    // The worker writes its subagent where the file is: they work on one machine.
    model.reply = brain({ ...obedient,
      assignment: () => [subagent({ task: `copy ${join(copies, notes.id, 'notes.txt')} to desk.txt` }), words('on the desk')],
      subagent: (task) => [bash(`cp "${/^copy (\S+)/.exec(task)![1]}" desk.txt`), words('copied')],
    })

    await cell.terminal.receive({ id: 'm1', text: 'put the notes on the desk', user: 'u1', files: [notes.id, photo.id] })
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: on the desk')
    expect(cell.terminal.after(0)[0]).toMatchObject({ kind: 'user', text: 'put the notes on the desk', files: [notes, photo] })
    // The Router is told which files came, and that they are not its to read.
    const card = cardOf(model.asked[0]!.lines[0]!)
    expect([card.files, card.files_note]).toEqual([[{ name: 'notes.txt', size: 9 }, { name: 'photo.png', size: PNG.length }], expect.stringMatching(/^Files the person sent with the message\. You cannot read them/)])
    // The worker is told where each is on the machine it works on, where it was written first, and is shown the image.
    const [first] = filesGiven(workerAsked(model)[0]!)
    expect(first).toMatchObject({ after: '[image]', files: [
      { message_id: card.trigger_id, name: 'notes.txt', size: 9, path: join(copies, notes.id, 'notes.txt') },
      { message_id: card.trigger_id, name: 'photo.png', size: PNG.length, path: join(copies, photo.id, 'photo.png'), shown: true }] })
    expect([readFileSync(join(copies, notes.id, 'notes.txt'), 'utf8'), readFileSync(join(copies, photo.id, 'photo.png')).equals(PNG)]).toEqual(['the notes', true])
    expect(readFileSync(join(work, 'desk.txt'), 'utf8')).toBe('the notes')
    // What the person reads of the worker's conversation is the message, as before, with the files it came with.
    const [request] = (await cell.transcript(cell.tickets()[0]!.id, {}))!.items.flatMap((item) => item.rows)
    expect(request).toMatchObject({ kind: 'request', person: { id: card.trigger_id, text: 'put the notes on the desk', files: [notes, photo] } })

    // A later message's file reaches the worker with the message.
    const more = await cell.uploads.add('more.txt', bytes('more'))
    await cell.terminal.receive({ id: 'm2', text: 'also this one', user: 'u1', files: [more.id] })
    await quiet(cell)
    expect(chat(cell).at(-1)).toBe('reply: done too: also this one')
    expect(filesGiven(workerAsked(model).at(-1)!).at(-1)).toMatchObject({ after: '', files: [{ name: 'more.txt', size: 4, path: join(copies, more.id, 'more.txt') }] })
    expect(a.reported).toEqual([])
  }, 60_000)

  test('work whose files its machine does not take does not start, and is told to the person', async () => {
    const { model, pod, tenant } = stage(closing)
    const a = pod('pod-a'), { id, work } = tenant('local')
    const cell = await a.cell(id)
    // The machine's home is no folder: nothing can be written there.
    writeFileSync(join(work, '.home'), '')
    const notes = await cell.uploads.add('notes.txt', bytes('the notes'))
    await cell.terminal.receive({ id: 'm1', text: 'read the notes', user: 'u1', files: [notes.id] })
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ state: 'person/failed', summary: expect.stringMatching(/^任务没能开始：Machine local did not take a file the person sent: /) }])
    expect(workerAsked(model)).toEqual([])
    // Once the machine takes it, a message the person writes to the ticket starts the work, with the file.
    rmSync(join(work, '.home'))
    await cell.terminal.receive({ id: 'm2', text: 'try again', user: 'u1', ticket: cell.tickets()[0]!.id })
    await quiet(cell)
    expect(cell.tickets()).toMatchObject([{ state: 'completed' }])
    expect(filesGiven(workerAsked(model)[0]!)).toMatchObject([{ files: [{ name: 'notes.txt', path: join(work, '.home', '.superpi', 'uploads', notes.id, 'notes.txt') }] }])
  })

  test('legacy direct replies · a message that came with files always goes to a ticket, and work that builds on that ticket is given its files too', async () => {
    const { model, pod, tenant } = stage(closing)
    const route = (decision: Record<string, unknown>): Step => ({ calls: [{ name: 'orchestrator_route', args: { decisions: [decision] } }] })
    model.reply = brain({ ...obedient, candidate: (card, asked) => {
      const accept = { kind: 'accept', trigger_id: card.trigger_id, title: card.text, name: 'do-it', acknowledgement: `On it: ${card.text}` }
      return /^keep/.test(card.text) ? [route({ kind: 'ignore', trigger_id: card.trigger_id, reason: 'nothing to do' }), route(accept)]
        : [route({ ...accept, references: [listed(asked)[0]] })]
    } })
    const a = pod('pod-a', undefined, { routerDirect: true, toolbox: { tools: [], images: await createNodePhotonImages() } }), { id, work } = tenant('local')
    const cell = await a.cell(id)
    const copy = (file: { id: string; name: string }) => join(work, '.home', '.superpi', 'uploads', file.id, file.name)
    const photo = await cell.uploads.add('photo.png', bytes(PNG)), notes = await cell.uploads.add('notes.txt', bytes('notes'))

    // The Router, which reads no file, may not keep the message to itself: it is told so, and gives it to a worker.
    await cell.terminal.receive({ id: 'm1', text: 'keep this for later', user: 'u1', files: [photo.id] })
    await quiet(cell)
    expect(model.asked.flatMap((asked) => asked.lines).filter((line) => line.includes('only the worker of a ticket is given them'))).not.toEqual([])
    expect(cell.tickets()).toMatchObject([{ title: 'keep this for later', state: 'completed' }])
    expect(filesGiven(workerAsked(model).at(-1)!)).toMatchObject([{ after: '[image]', files: [{ name: 'photo.png', path: copy(photo), shown: true }] }])

    // Work that builds on it is told where that file is, ahead of its own, and reads the image there when it needs it.
    await cell.terminal.receive({ id: 'm2', text: 'now use it', user: 'u1', files: [notes.id] })
    await quiet(cell)
    const second = filesGiven(workerAsked(model).at(-1)!)
    expect(second).toEqual([{ kind: 'files', note: expect.stringContaining('marked earlier, with the work this builds on'), after: '', files: [
      { message_id: expect.any(String), name: 'photo.png', size: PNG.length, earlier: true, path: copy(photo) },
      { message_id: expect.any(String), name: 'notes.txt', size: 5, path: copy(notes) }] }])

    // Files kept no longer, whose copies went with them, are told as gone to the work that builds on theirs: it starts all the same.
    cell.tenant.store.db.prepare('UPDATE upload SET sent = ?').run(Date.now() - 181 * 86_400_000)
    await cell.uploads.sweep()
    expect([existsSync(copy(photo)), existsSync(copy(notes))]).toEqual([false, false])
    await cell.terminal.receive({ id: 'm3', text: 'use them once more', user: 'u1' })
    await quiet(cell)
    expect(filesGiven(workerAsked(model).at(-1)!)).toMatchObject([{ after: '', files: [
      { name: 'photo.png', earlier: true, gone: 'no longer kept: files are kept 180 days' }, { name: 'notes.txt', earlier: true, gone: 'no longer kept: files are kept 180 days' }] }])
    expect(cell.tickets().map((ticket) => ticket.state)).toEqual(['completed', 'completed', 'completed'])
    expect(a.reported).toEqual([])
  }, 60_000)

  test('a file goes with one message, is taken back only before, and is kept a day unsent and half a year once sent, its copies with it', async () => {
    const { pod, tenant, root } = stage(closing)
    const a = pod('pod-a'), { id, work } = tenant('local')
    const cell = await a.cell(id)
    const { db } = cell.tenant.store, kept = () => readdirSync(join(root, id, 'uploads')).sort()
    const gone = (file: string) => { try { cell.uploads.file(file); return false } catch { return true } }
    const [unsent, sent, fresh] = [await cell.uploads.add('a.txt', bytes('a')), await cell.uploads.add('b/c:d.txt', bytes('b')), await cell.uploads.add('c.txt', bytes('c'))]
    expect(sent.name).toBe('b_c_d.txt')
    // One that broke off, or is too long, leaves nothing.
    await expect(cell.uploads.add('broken.txt', (async function* () { yield Buffer.from('x'); throw new Error('gone') })())).rejects.toThrow('gone')
    expect(kept()).toEqual([unsent.id, sent.id, fresh.id].sort())

    await cell.terminal.receive({ id: 'm1', text: 'read it', user: 'u1', files: [sent.id] })
    await quiet(cell)
    const copy = join(work, '.home', '.superpi', 'uploads', sent.id)
    expect(readFileSync(join(copy, 'b_c_d.txt'), 'utf8')).toBe('b')
    // It is its message's now: no other message takes it, one that is not there neither, and it is not taken back.
    await expect(cell.terminal.receive({ id: 'm2', text: 'again', user: 'u1', files: [sent.id] })).rejects.toThrow('有文件已经不在了，请重新添加')
    await expect(cell.terminal.receive({ id: 'm3', text: 'none', user: 'u1', files: [fresh.id, 'nothing'] })).rejects.toThrow('有文件已经不在了，请重新添加')
    expect(await cell.terminal.receive({ id: 'm1', text: 'read it', user: 'u1', files: [sent.id] })).toBe('duplicate')
    cell.uploads.remove(sent.id)
    cell.uploads.remove(fresh.id)
    expect([gone(sent.id), gone(fresh.id), cell.terminal.after(0).filter((entry) => entry.kind === 'user').length]).toEqual([false, true, 1])

    // Nothing is old enough yet.
    await cell.uploads.sweep()
    expect([kept(), existsSync(copy)]).toEqual([[unsent.id, sent.id].sort(), true])
    db.prepare('UPDATE upload SET at = ? WHERE id = ?').run(Date.now() - 25 * 3600_000, unsent.id)
    await cell.uploads.sweep()
    expect([kept(), existsSync(copy)]).toEqual([[sent.id], true])
    db.prepare('UPDATE upload SET sent = ? WHERE id = ?').run(Date.now() - 181 * 86_400_000, sent.id)
    await cell.uploads.sweep()
    expect([kept(), existsSync(copy), db.prepare('SELECT count(*) AS n FROM upload_copy').get()!.n]).toEqual([[], false, 0])
    expect(a.reported).toEqual([])
  })
})
