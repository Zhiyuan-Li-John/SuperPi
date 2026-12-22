// The files a person's agents made on their machines, read where they are: for the person to look at, or to be kept
// on the service's side as one a worker hands them. One is opened where the agent that made it works, by the path the
// agent gave, as one reader opened once, without following the path's last component, so that a file saved meanwhile
// never gives parts of two versions.

import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context'
import type { FileError, Result } from '@earendil-works/pi-durable/env'
import type { Location } from './locations.ts'
import type { Machines } from './machines.ts'

/** Bytes read from a machine at a time. */
const PIECE = 1024 * 1024

/** A file open for a download: its name and size, where it really is, and its bytes, read as they are asked for. */
export type Download = { name: string; path: string; size: number; read(offset: number, length: number): Promise<Uint8Array>; close(): Promise<void> }

/** What is refused, in words for the person, with the status the page gets; `code` is the machine's own for it, where a machine refused. */
export class NoFile extends Error {
  readonly status: number
  readonly code: FileError['code'] | undefined
  constructor(status: number, message: string, code?: FileError['code']) {
    super(message)
    this.status = status
    this.code = code
  }
}

/** `result`'s value, or its error as the person sees it. */
function must<T>(result: Result<T, FileError>): T {
  if (result.ok) return result.value
  const { code, message } = result.error
  if (code === 'not_found') throw new NoFile(404, '这个文件或文件夹不存在', code)
  if (code === 'not_directory') throw new NoFile(409, '这不是一个文件夹', code)
  if (code === 'is_directory') throw new NoFile(409, '这是一个文件夹', code)
  throw new NoFile(code === 'permission_denied' ? 403 : 409, `机器拒绝了：${message}`, code)
}

const nameOf = (path: string): string => path.slice(Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\')) + 1)

export class Files {
  readonly #machines: Machines

  constructor(machines: Machines) {
    this.#machines = machines
  }

  /**
   * Opens a file an agent that works at `place` made, by the path the agent gave its tool: placed as the tool placed
   * it, from the agent's folder. The caller closes it.
   */
  async made(place: Location, path: string, context: Context = BACKGROUND_CONTEXT): Promise<Download> {
    const env = this.#machines.at(place)
    const given = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ').replace(/^@/, '')
    const real = must(await env.canonicalPath(must(await env.absolutePath(given, context)), context))
    const reader = must(await env.openBinaryReader(real, { noFollow: true }, context))
    try {
      const { size } = must(await reader.info(context))
      return { name: nameOf(real), path: real, size, read: async (offset, length) => must(await reader.read(offset, Math.min(length, PIECE), context)), close: () => reader.close(BACKGROUND_CONTEXT) }
    } catch (error) {
      await reader.close(BACKGROUND_CONTEXT)
      throw error
    }
  }
}
