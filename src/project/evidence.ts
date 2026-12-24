/** A project result is a version, not a mutable file name. Materialize a fresh input per assignment. */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { constants, copyFile, open, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { Result, FileError } from '@earendil-works/pi-durable/env'
import { Files, NoFile } from '../cell/files.ts'
import { joinPath } from '../cell/locations.ts'
import type { Machines } from '../cell/machines.ts'
import { plain, within } from '../cell/writes.ts'
import { BYTES, type Upload } from '../cell/uploads.ts'
import type { Station } from './board.ts'
import type { Revision } from './notebook.ts'

export type Evidence = {
  id: string; task: string; version: number; at: number; author: string; machine: string; grant?: string
  name: string; size: number; path: string; sha256?: string; method: string; used: string[]; protocol: number
  /** Member-reported project-relative input names and optional digests. Never opened by the service. */
  sources?: { path: string; sha256?: string }[]
}
export type ResultFile = Pick<Evidence, 'name' | 'path' | 'size' | 'sha256'>

/** A staged copy can be reported twice. Drop only a declared snapshot's exact copy, never a namesake. */
export function localSources(sources: Evidence['sources'], used: string[], records: Record<string, Evidence>) {
  return sources?.filter(source => {
    const path = source.path.replace(/^input-[a-f0-9-]{36}\//, '')
    return !used.some(id => {
      const input = records[id]
      return input?.sha256 && input.sha256 === source.sha256 && path === id + '/' + input.name
    })
  })
}

// A revision can cite a staged copy from an earlier task in sources. This is a
// member's report, never proof of use or permission to open the original file.
function reportsCopy(item: Evidence, root: Evidence) {
  if (!root.sha256 || item.at < root.at) return false
  return item.sources?.some(source =>
    source.sha256 === root.sha256 &&
    /^input-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\//.test(source.path) &&
    source.path.slice(source.path.indexOf('/') + 1) === root.id + '/' + root.name)
}

/** Only declared snapshot use propagates. Shared local inputs are comparisons, not dependency edges. */
export function impactOf(items: Evidence[], id: string, revision: Revision, offset = 0) {
  const root = items.find(item => item.id === id)
  if (!root) throw new NoFile(404, '成果不在这个项目或授权已收回')
  const consumers = new Map<string, string[]>()
  for (const item of items) for (const input of item.used) {
    const ids = consumers.get(input) ?? []
    ids.push(item.id)
    consumers.set(input, ids)
  }
  const downstream = new Set([id])
  for (const input of downstream) for (const child of consumers.get(input) ?? []) downstream.add(child)
  const cited = (key: string) => revision.basis.includes(key) ? 'basis' : revision.against.includes(key) ? 'against' : undefined
  const local = new Map(root.sources?.map(s => [s.path, s]))
  const results = []
  for (const item of items) {
    if (item.id === id) continue
    const entry = { id: item.id, name: item.name, version: item.version, task: item.task, cited: cited(item.id) }
    if (downstream.has(item.id)) results.push({ ...entry, relation: item.used.includes(id) ? 'direct' : 'indirect' })
    else if (reportsCopy(item, root)) results.push({ ...entry, relation: 'reported-copy' })
    if (!local.size || item.machine !== root.machine || item.grant !== root.grant) continue
    for (const s of item.sources ?? []) {
      const other = local.get(s.path)
      if (other) results.push({ ...entry, path: s.path, relation: !s.sha256 || !other.sha256 ? 'unknown-version'
        : s.sha256 === other.sha256 ? 'same-source' : 'different-version' })
    }
  }
  const page = results.slice(offset, offset + 12)
  return { id, revision: revision.version, cited: cited(id), page,
    ...(offset + page.length < results.length ? { next: offset + page.length } : {}) }
}

function value<T>(r: Result<T, FileError>): T {
  if (!r.ok) throw new NoFile(409, r.error.message)
  return r.value
}

function check(condition: boolean, message: string): void {
  if (!condition) throw new NoFile(409, message)
}

/** Checks a resolved remote path with the remote separator convention. No trust in lexical prefixes. */
function inside(folder: string, path: string) {
  const windows = folder.includes('\\') || /^[A-Za-z]:/.test(folder)
  check(within(plain(path, windows), plain(folder, windows), windows), 'Only files inside the current project folder can be delivered.')
}

async function digestOf(path: string) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(path)) hash.update(bytes)
  return hash.digest('hex')
}

export class EvidenceStore {
  readonly #dir: string
  readonly #machines: Machines
  readonly #files: Files
  constructor(state: string, machines: Machines) {
    this.#dir = join(dirname(state), 'evidence')
    this.#machines = machines
    this.#files = new Files(machines)
  }

  path(id: string) {
    if (!/^[0-9a-f]{32}$/.test(id)) throw new NoFile(404, '项目没有这份成果')
    return join(this.#dir, id)
  }

  /** Preserve the bytes the person sent, never a later edit on a machine. */
  async upload(file: Upload & { path: string }) {
    const { name, size } = file, id = file.id.replaceAll('-', '')
    const path = this.path(id)
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 })
    await copyFile(file.path, path, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
    return { id, name, size, path: 'upload/' + name, sha256: await digestOf(path) }
  }

  async capture(station: Station, file: string, id: string, local: boolean, valid: () => boolean, ctx: Context): Promise<ResultFile> {
    const env = this.#machines.at(station)
    const root = value(await env.canonicalPath(station.folder, ctx))
    const source = await this.#files.made(station, file, ctx)
    try {
      inside(root, source.path)
      check(valid(), 'Device access changed.')
      const { size, name, path } = source
      check(/^[^\\/:*?"<>|\u0000-\u001f]+$/.test(name) && !/[. ]$/.test(name), 'Choose a portable file name.')
      if (local) return { size, name, path }
      check(size <= BYTES, 'Snapshot limit is 100 MiB. Keep large data local and deliver the derived result.')
      mkdirSync(this.#dir, { recursive: true, mode: 0o700 })
      const final = this.path(id), part = final + '.' + randomUUID() + '.part'
      const digest = createHash('sha256')
      try {
        const handle = await open(part, 'wx', 0o600)
        try {
          for (let offset = 0; offset < size;) {
            check(valid(), 'Device access changed.')
            const bytes = await source.read(offset, size - offset)
            check(bytes.length > 0, 'Source truncated during transfer.')
            await handle.writeFile(bytes)
            digest.update(bytes)
            offset += bytes.length
          }
          check((await source.read(size, 1)).length === 0, 'Source grew during transfer.')
          await handle.sync()
        } finally { await handle.close() }
        check(valid() && !existsSync(final), 'Delivery invalidated or already present.')
        renameSync(part, final)
        return { name, size, path, sha256: digest.digest('hex') }
      } finally { rmSync(part, { force: true }) }
    } finally { await source.close() }
  }

  async verify(item: Evidence): Promise<string> {
    const path = this.path(item.id)
    if (!item.sha256 || !existsSync(path)) throw new NoFile(409, '没有可用的快照，请在来源设备核对')
    check(await digestOf(path) === item.sha256, 'Snapshot failed integrity check.')
    return path
  }

  async preview(item: Evidence, offset: number) {
    if (!item.sha256) return { local: true }
    if (item.size > 2 * 1024 ** 2) return { note: 'Too large for inline reading. Assign the snapshot for inspection.' }
    const bytes = await readFile(await this.verify(item))
    if (bytes.includes(0)) return { note: 'Binary file. Assign the snapshot for inspection.' }
    const chars = [...bytes.toString('utf8')], limit = 4500
    return { quoted: chars.slice(offset, offset + limit).join(''), ...(chars.length > offset + limit ? { next: offset + limit } : {}) }
  }

  /** Publish a group in one rename. A broken connection can strand a hidden staging directory, never a ready subset. */
  async place(station: Station, items: Evidence[], valid: () => boolean, ctx: Context): Promise<{ text: string; folder: string } | undefined> {
    if (!items.length) return
    const env = this.#machines.at(station)
    const root = value(await env.canonicalPath(station.folder, ctx))
    const key = randomUUID(), staged = joinPath(root, '.incoming-' + key), final = joinPath(root, 'input-' + key)
    const result = ['Input snapshots on your machine (IDs identify exact versions):']
    const checkRoute = () => check(valid() && !ctx.abortSignal?.aborted, 'Source or destination access changed.')
    checkRoute()
    value(await env.createDir(staged, { recursive: false }, ctx))
    try {
      inside(root, value(await env.canonicalPath(staged, ctx)))
      for (const item of items) {
        const stored = await this.verify(item)
        checkRoute()
        const folder = joinPath(staged, item.id)
        value(await env.createDir(folder, { recursive: false }, ctx))
        inside(root, value(await env.canonicalPath(folder, ctx)))
        const path = joinPath(folder, item.name)
        value(await env.writeFile(path, new Uint8Array(), ctx))
        for await (const piece of createReadStream(stored, { highWaterMark: 1024 * 1024 })) {
          checkRoute()
          value(await env.appendFile(path, piece, ctx))
        }
        const copy = await this.#files.made(station, path, ctx)
        try {
          inside(root, copy.path)
          const hash = createHash('sha256')
          check(copy.size === item.size, 'Incomplete input file.')
          for (let offset = 0; offset < copy.size;) {
            checkRoute()
            const bytes = await copy.read(offset, copy.size - offset)
            check(bytes.length > 0, 'Incomplete input file.')
            hash.update(bytes)
            offset += bytes.length
          }
          check(hash.digest('hex') === item.sha256, 'Input verification failed.')
        } finally { await copy.close() }
        const target = joinPath(joinPath(final, item.id), item.name)
        result.push(`- ${item.id} (${item.task}, v${item.version}, protocol ${item.protocol}): ${target}`)
      }
      checkRoute()
      value(await env.renameFile(staged, final, ctx))
      return { text: result.join('\n'), folder: final }
    } catch (error) {
      await env.remove(staged, { recursive: true, force: true }, BACKGROUND_CONTEXT).catch(() => {})
      throw error
    }
  }
}
