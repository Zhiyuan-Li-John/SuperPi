// The files a person sends with their messages. After p2's attachments (plugins/files, 2026-11): what was uploaded is
// kept on the service's side, with the person's other data, and never changes; an agent works on a copy, written to the
// machine it works on before it is given the message, outside the folder it works in. A copy that cannot be written
// fails the message's delivery: work never goes on without its files, and never somewhere else.
// What p2 has and this has not: files placed inside a message's text, and storage by what a file holds.
//
// The other way goes through here too: a file a ticket's worker hands the person (`deliver`) is
// read on the machine it is on and kept the same way, as it was at that moment. It goes with the next thing the worker
// tells the person, and is read from here whether or not that machine is connected.

import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, linkSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { BACKGROUND_CONTEXT as CONTEXT, type Context } from '@earendil-works/chord/context'
import type { ImageContent, TextContent } from '@earendil-works/pi-ai'
import type { FileError, Result } from '@earendil-works/pi-durable/env'
import type { FittedImage } from '@earendil-works/pi-durable/images/fit'
import { NoFile } from './files.ts'
import { joinPath } from './locations.ts'
import type { Machines } from './machines.ts'

/** A file the person sent: its id, its name as their computer had it, made safe for any machine, and how many bytes it has. */
export type Upload = { id: string; name: string; size: number }
/** A file's copy on a machine. */
export type Copy = { name: string; path: string }

/** A file a ticket's worker handed the person: where it was read. */
export type Delivered = Upload & { machine: string; path: string }

/** Files one message comes with at most, and bytes one of them has at most. */
export const FILES = 5, BYTES = 100 * 1024 * 1024
/** Files a worker hands the person with one thing it tells them at most. */
export const HANDED = 20
/** Files a person may have uploaded and not sent at a time. */
const UNSENT = 20
/** Milliseconds a file is kept: one that was not sent, and one that was, from when it was sent. */
const KEEP = { unsent: 24 * 3600_000, sent: 180 * 24 * 3600_000 }
/** Where a machine has its copies: a folder for each file, so that the file keeps its name. */
const COPIES = '~/.superpi/uploads'
/** Bytes written to a machine at a time, and bytes of an image the model is shown at most: a larger one is not read into memory here. */
const PIECE = 1024 * 1024, SHOWN = 20 * 1024 * 1024
const IMAGES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }

/** The type of an image a model can be shown and a browser shows in place, by the file's name; undefined for any other file. */
export const imageType = (name: string): string | undefined => IMAGES[name.slice(name.lastIndexOf('.') + 1).toLowerCase()]

/** The files a message of the person's came with. */
export const attached = (trigger: { meta: Record<string, unknown> } | undefined): Upload[] => (Array.isArray(trigger?.meta.files) ? trigger.meta.files as Upload[] : [])

/** A name any machine takes: no folder, no character Windows refuses, and at most 200 bytes, its ending kept. */
function named(name: string): string {
  const clean = name.normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/[. ]+$/, '').trim() || 'file'
  const dot = clean.lastIndexOf('.'), ending = dot > 0 ? clean.slice(dot).slice(0, 20) : ''
  const stem = [...(dot > 0 ? clean.slice(0, dot) : clean)]
  while (Buffer.byteLength(stem.join('') + ending) > 200) stem.pop()
  return stem.join('') + ending
}

export type UploadsOptions = {
  /** The tenant's state, where the files are listed: one is sent in the transaction that takes its message in. */
  db: DatabaseSync
  /** The tenant's directory for the files themselves. */
  dir: string
  machines: Machines
  /** Fits an image to what the agents' model takes; without it, as when the model takes no images, none is shown. */
  image?: ((bytes: Uint8Array, type: string) => Promise<FittedImage>) | undefined
}

type Row = { id: string; name: string; size: number; sent: number | null }
/** A message, with what it came with. */
type Sent = { id: string; meta: Record<string, unknown> }
/** What a worker reads of a file that is kept no longer and has no copy where it works. */
const GONE = `no longer kept: files are kept ${KEEP.sent / 86_400_000} days`

export class Uploads {
  readonly #options: UploadsOptions
  /** The copies being written, by file and machine: two agents that need one are given the same. */
  readonly #placing = new Map<string, Promise<string | undefined>>()

  constructor(options: UploadsOptions) {
    this.#options = options
    options.db.exec(`CREATE TABLE IF NOT EXISTS upload (id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL, at INTEGER NOT NULL, sent INTEGER);
      CREATE TABLE IF NOT EXISTS upload_copy (id TEXT NOT NULL, machine TEXT NOT NULL, folder TEXT NOT NULL, PRIMARY KEY (id, machine));
      CREATE TABLE IF NOT EXISTS delivery (id TEXT PRIMARY KEY, ticket TEXT NOT NULL, machine TEXT NOT NULL, path TEXT NOT NULL, line TEXT)`)
  }

  /** The turn of the file a worker last asked to hand over, and how many each ticket's worker hands over right now. */
  #last = 0
  readonly #coming = new Map<string, number>()

  /** Keeps `body` as a file of the person's that no message has yet. A body that ends early, or is too long, leaves nothing. */
  async add(name: string, body: AsyncIterable<Uint8Array>): Promise<Upload> {
    this.#expire()
    const { db } = this.#options
    if (Number(db.prepare('SELECT count(*) AS n FROM upload WHERE sent IS NULL').get()!.n) >= UNSENT) throw new NoFile(409, '还没发出去的文件太多了：先把它们发出去，或者删掉几个')
    const upload = await this.#keep(name, body)
    db.prepare('INSERT INTO upload (id, name, size, at) VALUES (?, ?, ?, ?)').run(upload.id, upload.name, upload.size, Date.now())
    return upload
  }

  /**
   * Keeps `body` as a file the worker of `ticket` hands the person, read at `from`: it goes with what the worker tells
   * them next. One it handed over from the same place since it last told them something gives way to this one.
   * `asked` is its `turn` among those handed over side by side.
   * @returns the file as it is kept; undefined, with nothing read, when what the worker tells them next has as many as it takes.
   */
  async deliver(ticket: string, from: { machine: string; path: string }, name: string, body: AsyncIterable<Uint8Array>, asked = this.turn()): Promise<Upload | undefined> {
    this.#expire()
    // Files on their way count as well.
    const { db } = this.#options, coming = this.#coming.get(ticket) ?? 0
    if (this.waiting(ticket) + coming >= HANDED) return undefined
    this.#coming.set(ticket, coming + 1)
    let upload: Upload
    try {
      upload = await this.#keep(name, body)
    } finally {
      this.#coming.set(ticket, this.#coming.get(ticket)! - 1)
    }
    const before = db.prepare('SELECT id FROM delivery WHERE ticket = ? AND machine = ? AND path = ? AND line IS NULL').all(ticket, from.machine, from.path).map((row) => String(row.id))
    this.forget(before)
    db.prepare('INSERT INTO upload (id, name, size, at, sent) VALUES (?, ?, ?, ?, ?)').run(upload.id, upload.name, upload.size, asked, asked)
    db.prepare('INSERT INTO delivery (id, ticket, machine, path) VALUES (?, ?, ?, ?)').run(upload.id, ticket, from.machine, from.path)
    return upload
  }

  /** When a file is asked for, as its place among those handed over: they are kept in that order, whichever is read first. */
  turn(): number {
    return this.#last = Math.max(Date.now(), this.#last + 1)
  }

  /** How many files the worker of `ticket` handed over since it last told the person something. */
  waiting(ticket: string): number {
    return Number(this.#options.db.prepare('SELECT count(*) AS n FROM delivery WHERE ticket = ? AND line IS NULL').get(ticket)!.n)
  }

  /**
   * The worker of `ticket` tells the person something, inside the transaction that records it: the files it handed
   * over since it last did go with that, under `line` of the chat where it is one, and are returned.
   */
  handed(ticket: string, line = ''): Upload[] {
    const { db } = this.#options
    const files = (db.prepare('SELECT u.id, u.name, u.size FROM delivery d JOIN upload u ON u.id = d.id WHERE d.ticket = ? AND d.line IS NULL ORDER BY u.at').all(ticket) as Row[])
      .map(({ id, name, size }) => ({ id, name, size }))
    if (files.length) db.prepare('UPDATE delivery SET line = ? WHERE ticket = ? AND line IS NULL').run(line, ticket)
    return files
  }

  /** The files a line of the chat came with, in the order they were handed over. */
  with(line: string): Upload[] {
    return (this.#options.db.prepare('SELECT u.id, u.name, u.size FROM delivery d JOIN upload u ON u.id = d.id WHERE d.line = ? ORDER BY u.at').all(line) as Row[])
      .map(({ id, name, size }) => ({ id, name, size }))
  }

  /** The files the worker of `ticket` handed the person that are still kept, the oldest first, each with where it was read. */
  delivered(ticket: string): Delivered[] {
    return (this.#options.db.prepare('SELECT u.id, u.name, u.size, d.machine, d.path FROM delivery d JOIN upload u ON u.id = d.id WHERE d.ticket = ? ORDER BY u.at').all(ticket) as (Row & { machine: string; path: string })[])
      .map(({ id, name, size, machine, path }) => ({ id, name, size, machine, path }))
  }

  /** Removes for good the files the worker of `ticket` handed the person, as the ticket goes. */
  dropped(ticket: string): void {
    this.forget(this.#options.db.prepare('SELECT id FROM delivery WHERE ticket = ?').all(ticket).map((row) => String(row.id)))
  }

  /** Writes `body` to a file kept here, under a new id, with a name any machine takes. A body that ends early, or is too long, leaves nothing. */
  async #keep(name: string, body: AsyncIterable<Uint8Array>): Promise<Upload> {
    const id = randomUUID(), path = this.#path(id), staged = `${path}.part`
    let size = 0
    try {
      const file = await open(staged, 'wx', 0o600)
      try {
        for await (const piece of body) {
          if ((size += piece.length) > BYTES) throw new NoFile(413, `一个文件最大 ${BYTES / 1024 ** 2} MB`)
          await file.write(piece)
        }
      } finally {
        await file.close()
      }
      renameSync(staged, path)
    } catch (error) {
      rmSync(staged, { force: true })
      throw error
    }
    return { id, name: named(name), size }
  }

  /** Removes a file no message has: the person took it back. One that was sent stays with its message. */
  remove(id: string): void {
    if (this.#options.db.prepare('DELETE FROM upload WHERE id = ? AND sent IS NULL').run(id).changes) rmSync(this.#path(id), { force: true })
  }

  /** Removes files for good, as the messages that had them go: their copies leave the machines with the next sweep. */
  forget(ids: readonly string[]): void {
    const { db } = this.#options
    for (const id of ids) {
      db.prepare('DELETE FROM delivery WHERE id = ?').run(id)
      if (db.prepare('DELETE FROM upload WHERE id = ?').run(id).changes) rmSync(this.#path(id), { force: true })
    }
  }

  /** The file, and where its bytes are here. */
  file(id: string): Upload & { path: string } {
    const row = this.#row(id), path = this.#path(id)
    if (!row || !existsSync(path)) throw new NoFile(404, '这个文件已经不在了')
    return { id, name: row.name, size: row.size, path }
  }

  // The stored bytes are immutable. A separate identity gives an exploration
  // its own writable machine copy and keeps it alive if the source is removed.
  snapshot(files: readonly Upload[]): Upload[] {
    const now = Date.now()
    return files.flatMap(file => {
      const row = this.#row(file.id)
      if (!row?.sent || !existsSync(this.#path(file.id))) return []
      const id = randomUUID()
      linkSync(this.#path(file.id), this.#path(id))
      this.#options.db.prepare('INSERT INTO upload (id,name,size,at,sent) VALUES (?,?,?,?,?)').run(id, row.name, row.size, now, now)
      return [{ id, name: row.name, size: row.size }]
    })
  }

  /** Gives the files to a message, inside the transaction that takes the message in: each goes with one message. */
  send(ids: readonly string[]): Upload[] {
    return ids.map((id) => {
      const row = this.#row(id)
      if (!row || row.sent !== null) throw new NoFile(409, '有文件已经不在了，请重新添加')
      this.#options.db.prepare('UPDATE upload SET sent = ? WHERE id = ?').run(Date.now(), id)
      return { id, name: row.name, size: row.size }
    })
  }

  /**
   * The files' copies on `machine`, each written there first unless it is there: in a folder of its own beside the
   * others, so that it has its name. A copy an agent changed stays as the agent left it. A file kept no longer has no
   * copy to make: it is left out.
   * @throws When the machine does not take one.
   */
  async place(files: readonly Upload[], machine: string, context: Context = CONTEXT): Promise<Copy[]> {
    const paths = await this.#paths(files, machine, context)
    return files.flatMap((file, index) => (paths[index] === undefined ? [] : { name: file.name, path: paths[index] }))
  }

  /**
   * What a worker is given with messages that came with files, after the messages' own text: where each file is on the
   * machine the worker works on, written there first, and then the images among them, as its model takes them. The
   * files of `earlier` messages, those of the work this builds on, are told the same way and not shown. Each is told
   * with its message's id. Nothing when there is no file.
   */
  async told(triggers: readonly Sent[], machine: string, earlier: readonly Sent[] = [], context: Context = CONTEXT): Promise<(TextContent | ImageContent)[]> {
    const of = (from: readonly Sent[], before: boolean) => from.flatMap((trigger) => attached(trigger).map((file) => ({ trigger: trigger.id, file, before })))
    const sent = [...of(earlier, true), ...of(triggers, false)]
    if (!sent.length) return []
    const paths = await this.#paths(sent.map(({ file }) => file), machine, context)
    const images: ImageContent[] = []
    const files = []
    for (const [index, { trigger, file, before }] of sent.entries()) {
      const path = paths[index], image = path === undefined || before ? undefined : await this.#image(file)
      if (image?.kind === 'fitted') images.push(image.image)
      files.push({ message_id: trigger, name: file.name, size: file.size, ...(before ? { earlier: true } : {}), ...(path === undefined ? { gone: GONE } : { path }),
        ...(image?.kind === 'fitted' ? { shown: true, ...(image.notes.length ? { note: image.notes.join(' ') } : {}) } : image ? { not_shown: image.note } : {}) })
    }
    return [{ type: 'text', text: JSON.stringify({ kind: 'files', note: `Files the person sent: with the message, or, marked earlier, with the work this builds on. Each is copied to ${machine}, `
      + 'the machine you work on, outside your folder: the copies are yours to read, change, move or copy as the request asks. An image marked shown follows, in this order.', files }) },
    ...images]
  }

  /** Where each file's copy is on `machine`, written there first unless it is there; undefined for a file kept no longer that has none. */
  async #paths(files: readonly Upload[], machine: string, context: Context): Promise<(string | undefined)[]> {
    if (!files.length) return []
    const { machines, db } = this.#options
    const start = machines.places().find((place) => place.machine === machine)
    if (!start) throw new Error(`There is no machine ${machine} to copy the person's files to`)
    const env = machines.at(start)
    const must = <T>(result: Result<T, FileError>): T => {
      if (result.ok) return result.value
      throw new Error(`Machine ${machine} did not take a file the person sent: ${result.error.message}`)
    }
    const base = must(await env.absolutePath(COPIES, context))
    const copy = async (file: Upload): Promise<string | undefined> => {
      const folder = joinPath(base, file.id), path = joinPath(folder, file.name), staged = joinPath(folder, '.part')
      if (must(await env.exists(path, context))) return path
      const kept = this.#path(file.id)
      if (!this.#row(file.id) || !existsSync(kept)) return undefined
      must(await env.createDir(folder, { recursive: true }, context))
      must(await env.writeFile(staged, new Uint8Array(), context))
      for await (const piece of createReadStream(kept, { highWaterMark: PIECE })) must(await env.appendFile(staged, piece as Uint8Array, context))
      must(await env.renameFile(staged, path, context))
      db.prepare('INSERT OR REPLACE INTO upload_copy (id, machine, folder) VALUES (?, ?, ?)').run(file.id, machine, folder)
      return path
    }
    return Promise.all(files.map((file) => {
      const key = `${file.id}\n${machine}`
      let placing = this.#placing.get(key)
      if (!placing) this.#placing.set(key, placing = copy(file).finally(() => this.#placing.delete(key)))
      return placing
    }))
  }

  /**
   * Removes what is kept too long: a file no message took within a day, a file sent half a year ago, and what a
   * crash left of an upload. The copies of a file that went are removed from the machines that have them, each once
   * its machine answers; a machine the person removed has none to speak of.
   */
  async sweep(context: Context = CONTEXT): Promise<void> {
    const { db, dir, machines } = this.#options
    this.#expire()
    const listed = new Set(db.prepare('SELECT id FROM upload').all().map((row) => String(row.id)))
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry)
      if (!listed.has(entry) && Date.now() - statSync(path).mtimeMs > 3600_000) rmSync(path, { force: true })
    }
    const left = db.prepare('SELECT id, machine, folder FROM upload_copy WHERE id NOT IN (SELECT id FROM upload)').all() as { id: string; machine: string; folder: string }[]
    const answers = new Map<string, boolean>()
    for (const { id, machine, folder } of left) {
      const start = machines.places().find((place) => place.machine === machine)
      if (start) {
        if (!answers.has(machine)) answers.set(machine, await machines.reachable(machine))
        if (!answers.get(machine)) continue
        // A machine that cannot be asked now keeps the copy until it can.
        const removed = await Promise.resolve().then(() => machines.at(start).remove(folder, { recursive: true, force: true }, context)).catch(() => undefined)
        if (!removed?.ok) continue
      }
      // The tenant may have been closed while its machine was asked.
      if (!db.isOpen) return
      db.prepare('DELETE FROM upload_copy WHERE id = ? AND machine = ?').run(id, machine)
    }
  }

  /** Forgets the files kept too long, and removes them here. */
  #expire(): void {
    const now = Date.now()
    const old = this.#options.db.prepare('DELETE FROM upload WHERE (sent IS NULL AND at < ?) OR sent < ? RETURNING id').all(now - KEEP.unsent, now - KEEP.sent)
    for (const { id } of old) rmSync(this.#path(String(id)), { force: true })
    if (old.length) this.#options.db.prepare('DELETE FROM delivery WHERE id NOT IN (SELECT id FROM upload)').run()
  }

  /** The image a file is, as the model takes it, or why it is not shown; undefined for a file that is no image, and where none is shown. */
  async #image(file: Upload): Promise<FittedImage | undefined> {
    const type = imageType(file.name), image = this.#options.image
    if (!type || !image) return undefined
    if (file.size > SHOWN) return { kind: 'omitted', note: `larger than ${SHOWN / 1024 ** 2} MB` }
    try {
      return await image(await readFile(this.#path(file.id)), type)
    } catch (error) {
      return { kind: 'omitted', note: error instanceof Error ? error.message : String(error) }
    }
  }

  #row(id: string): Row | undefined {
    return this.#options.db.prepare('SELECT id, name, size, sent FROM upload WHERE id = ?').get(id) as Row | undefined
  }

  #path(id: string): string {
    return join(this.#options.dir, id)
  }
}
