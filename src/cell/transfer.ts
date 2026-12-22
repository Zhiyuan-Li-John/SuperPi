// A copy from one of the person's machines to another. The machines do not reach each other: the service reads the
// bytes on one and writes them on the other, a piece at a time, so data that is on a computer of the lab gets to the
// cloud's machine, or a result back, without the person carrying it.

import { randomBytes } from 'node:crypto'
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { ExecutionEnv, FileError, Result } from '@earendil-works/pi-durable/env'

/** What one copy carries at most: more than this is worked on where it is, or copied in parts. */
export const COPY = { bytes: 10 * 1024 ** 3, files: 10_000 }
/** Bytes read from one machine and written to the other at a time. */
const PIECE = 1024 * 1024

/** A copy that is not made, in words for the agent that asked for it. */
export class NoCopy extends Error {}

/** What a copy carried: where it is now, how many files, and their bytes; and the links it left out, which are not followed. */
export type Copied = { path: string; files: number; bytes: number; skipped: number }

function must<T>(result: Result<T, FileError>, what: string): T {
  if (result.ok) return result.value
  throw new NoCopy(`${what}: ${result.error.message}`)
}

/** Bytes as an agent reads them. */
export const sized = (bytes: number): string => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`)

/** `name` in `folder`, in the way `folder` is written. */
const inFolder = (folder: string, name: string): string => {
  const separator = folder.includes('\\') && !folder.startsWith('/') ? '\\' : '/'
  return folder.endsWith(separator) ? `${folder}${name}` : `${folder}${separator}${name}`
}
const parentOf = (path: string): string => {
  const cut = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return cut <= 0 ? path.slice(0, cut + 1) : /^[A-Za-z]:$/.test(path.slice(0, cut)) ? path.slice(0, cut + 1) : path.slice(0, cut)
}
const nameOf = (path: string): string => path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)

/**
 * Copies the file or folder `source` of one machine to `target` on another: `target` is the copy itself, the file's
 * path or the folder's, and the folders above it are made. What is there under the same name is replaced, a folder
 * merged into. Everything is measured before the first byte goes, so a copy that is too large changes nothing. Each
 * file lands whole: it is written beside its place and moved there once all of it came. The links in a folder are left out.
 * @throws NoCopy when the source is not there, the copy is over `limit`, or a machine refuses.
 */
export async function copy(from: ExecutionEnv, source: string, to: ExecutionEnv, target: string, context: Context, limit: { bytes: number; files: number } = COPY): Promise<Copied> {
  const root = must(await from.canonicalPath(must(await from.absolutePath(source, context), source), context), source)
  const info = must(await from.fileInfo(root, context), source)
  const goal = must(await to.absolutePath(target, context), target)
  if (!nameOf(goal)) throw new NoCopy(`${target} names no file or folder: give the path the copy is to have`)
  // What goes, measured first: folders to make, and files with where each lands.
  const folders: string[] = [], files: { from: string; to: string; size: number }[] = []
  let bytes = 0, skipped = 0
  const over = () => new NoCopy(`This is more than one copy carries (${limit.files} files, ${sized(limit.bytes)}): ${source} has at least ${files.length} files and ${sized(bytes)}. Work on it where it is, or copy only the part that is needed.`)
  const add = (path: string, size: number, lands: string): void => {
    files.push({ from: path, to: lands, size })
    if ((bytes += size) > limit.bytes || files.length > limit.files) throw over()
  }
  if (info.kind === 'file') add(root, info.size, goal)
  else if (info.kind === 'directory') {
    const queue = [{ from: root, to: goal }]
    for (let next = 0; next < queue.length; next++) {
      const folder = queue[next]!
      folders.push(folder.to)
      for (const entry of must(await from.listDir(folder.from, context), folder.from)) {
        if (entry.kind === 'directory') queue.push({ from: entry.path, to: inFolder(folder.to, entry.name) })
        else if (entry.kind === 'file') add(entry.path, entry.size, inFolder(folder.to, entry.name))
        else skipped++
      }
    }
  } else throw new NoCopy(`${source} is neither a file nor a folder`)
  const there = await to.fileInfo(goal, context)
  if (there.ok && (there.value.kind === 'directory') !== (info.kind === 'directory')) throw new NoCopy(`${target} is a ${there.value.kind} there already, and ${source} is a ${info.kind}: give another path`)
  // Permission covers the destination tree. Merging into an existing tree must not follow
  // a link below its root to an unrelated directory. Check before creating anything.
  if (!there.ok && there.error.code !== 'not_found') throw new NoCopy(`${target}: ${there.error.message}`)
  if (there.ok) for (const folder of folders.slice(1)) {
    const entry = await to.fileInfo(folder, context)
    if (entry.ok && entry.value.kind !== 'directory') throw new NoCopy(`${folder} is a ${entry.value.kind}: give another path`)
    if (!entry.ok && entry.error.code !== 'not_found') throw new NoCopy(`${folder}: ${entry.error.message}`)
  }
  for (const folder of info.kind === 'file' ? [parentOf(goal)] : folders) must(await to.createDir(folder, { recursive: true }, context), folder)
  let carried = 0
  for (const file of files) {
    const staged = inFolder(parentOf(file.to), `.${nameOf(file.to)}.copy-${randomBytes(6).toString('hex')}`)
    const reader = must(await from.openBinaryReader(file.from, { noFollow: true }, context), file.from)
    try {
      must(await to.writeFile(staged, new Uint8Array(), context), file.to)
      for (let offset = 0; ;) {
        const piece = must(await reader.read(offset, PIECE, context), file.from)
        if (!piece.length) break
        // A file that grew since it was measured still counts.
        if ((carried += piece.length) > limit.bytes) throw over()
        must(await to.appendFile(staged, piece, context), file.to)
        offset += piece.length
      }
      must(await to.renameFile(staged, file.to, context), file.to)
    } catch (error) {
      // The staged file goes whatever ended the copy, a stop too.
      await to.remove(staged, { force: true }, BACKGROUND_CONTEXT).catch(() => {})
      throw error
    } finally {
      await reader.close(BACKGROUND_CONTEXT)
    }
  }
  return { path: goal, files: files.length, bytes: carried, skipped }
}
