import type { Context } from '@earendil-works/chord/context'
import type { ToolExecutionApi } from '@earendil-works/pi-durable'

/** The most a tool here gives the model at once, in bytes. */
export const LIMIT = 256 * 1024
/** Kept of the limit for the lines that say what was cut and where the whole is. */
const NOTE = 1024

/** The limits the harness is told, so that it cuts nothing more of what `bounded` returns. */
export const OUTPUT_LIMITS = { maxBytes: LIMIT, maxLines: Number.MAX_SAFE_INTEGER } as const

const bytes = (text: string): number => Buffer.byteLength(text)

/** The start of a text within `size` bytes: whole characters, up to the end of a line where one is near. */
function start(text: string, size: number): string {
  const buffer = Buffer.from(text)
  let end = Math.min(size, buffer.length)
  while (end > 0 && end < buffer.length && (buffer[end]! & 0xc0) === 0x80) end--
  const head = buffer.subarray(0, end).toString()
  const line = head.lastIndexOf('\n')
  return line > head.length / 2 ? head.slice(0, line) : head
}

/**
 * Saves a text in a new temporary directory where the calling conversation works, as p2 saves what an MCP tool returns
 * beyond its limit: there the model's own tools read it. Resolves with the path, or with why it could not be saved.
 */
async function save(text: string, file: string, api: ToolExecutionApi, context: Context): Promise<{ path: string } | { failed: string }> {
  try {
    const env = api.env
    if (!env) return { failed: 'this conversation has no place to work' }
    const directory = await env.createTempDir('superpi-', context)
    if (!directory.ok) return { failed: directory.error.message }
    const path = await env.joinPath([directory.value, file], context)
    if (!path.ok) return { failed: path.error.message }
    const written = await env.writeFile(path.value, text, context)
    return written.ok ? { path: path.value } : { failed: written.error.message }
  } catch (error) {
    return { failed: error instanceof Error ? error.message : String(error) }
  }
}

/**
 * What a tool gives the model: its parts (`unit` names one: a result, a page) joined, under `head` when there is one,
 * when that is within the limit. Otherwise the whole is saved in `file` where the conversation works and the model gets
 * the leading parts that fit, or the start of the first, with where the whole is. When it cannot be saved the model
 * gets the same start, and why.
 */
export async function bounded(parts: readonly string[], { unit, file, head }: { unit: string; file: string; head?: string }, api: ToolExecutionApi, context: Context): Promise<string> {
  const top = head ? `${head}\n\n` : ''
  const whole = `${top}${parts.join('\n\n')}`
  if (bytes(whole) <= LIMIT) return whole
  const kept: string[] = []
  let size = bytes(top)
  for (const part of parts) {
    size += bytes(part) + 2
    if (size > LIMIT - NOTE) break
    kept.push(part)
  }
  const shown = `${top}${kept.length ? kept.join('\n\n') : start(parts[0]!, LIMIT - NOTE - bytes(top))}`
  const saved = await save(whole, file, api, context)
  const cut = parts.length > 1 && kept.length ? `the first ${kept.length} of ${parts.length} ${unit}s` : `the first ${bytes(shown)} of ${bytes(whole)} bytes${parts.length > 1 ? `, which end within the first ${unit}` : ''}`
  const where = 'path' in saved ? `The whole text is in ${saved.path}: read it with offset and limit, or search it with a command such as grep.`
    : `The whole text could not be saved where you work (${saved.failed}).`
  return `${shown}\n\n[Cut here. Above: ${cut}. ${where}]`
}
