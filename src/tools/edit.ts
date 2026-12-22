import { isUtf8 } from 'node:buffer'
import type { ExecutionEnv } from '@earendil-works/pi-durable/env'
import { createEditTool, type EditToolInput } from '@earendil-works/pi-durable/tools'

const lf = (s: string) => s.replace(/\r\n?/g, '\n')

/** pi matches against a normalized file. Map exact matches back to the original byte-preserving text. */
function replace(original: string, edits: EditToolInput['edits']): string {
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : ''
  const text = original.slice(bom.length), normalized = lf(text)
  const spans = edits.map(({ oldText, newText }, i) => {
    const old = lf(oldText), at = normalized.indexOf(old)
    if (at < 0 || !old || normalized.indexOf(old, at + 1) >= 0) {
      throw new Error(`edits[${i}].oldText needs one exact match, including spaces and punctuation. The file was not changed.`)
    }
    return { at, end: at + old.length, value: lf(newText) }
  }).sort((a, b) => a.at - b.at)
  // Each CRLF occupies one extra code unit in the original. Spans arrive in order, so scan once.
  let crlf = text.indexOf('\r\n'), extra = 0
  const offset = (n: number) => {
    while (crlf >= 0 && crlf < n + extra) {
      extra++
      crlf = text.indexOf('\r\n', crlf + 2)
    }
    return n + extra
  }
  let result = bom, from = 0
  for (const span of spans) {
    const start = offset(span.at), end = offset(span.end)
    if (start < from) throw new Error('Overlapping edits. The file was not changed.')
    const endings = text.slice(start, end).match(/\r\n?|\n/g) ?? []
    let line = 0
    const fallback = endings.at(-1) ?? text.slice(end).match(/\r\n?|\n/)?.[0] ?? text.match(/\r\n?|\n/)?.[0] ?? '\n'
    result += text.slice(from, start) + span.value.replace(/\n/g, () => endings[line++] ?? fallback)
    from = end
  }
  return result + text.slice(from)
}

/** Use pi's own path resolution, mutation queue (shared with write), validation and diff. */
export function exactEdit() {
  const tool = createEditTool()
  const execute: typeof tool.execute = async (args, api, context) => {
    const env = api.env
    if (!env) return tool.execute(args, api, context)
    let original: string | undefined
    const readTextFile: ExecutionEnv['readTextFile'] = async (path, ctx) => {
      const read = await env.readBinaryFile(path, ctx)
      if (!read.ok) return read
      if (!isUtf8(read.value) || read.value.includes(0)) throw new Error('edit requires UTF-8 text without NUL bytes. The file was not changed.')
      original = Buffer.from(read.value).toString('utf8')
      return { ok: true, value: original }
    }
    const writeFile: ExecutionEnv['writeFile'] = async (path, proposed, ctx) => {
      if (original === undefined || typeof proposed !== 'string') throw new Error('Cannot verify this edit.')
      const updated = replace(original, args.edits)
      if (lf(updated) !== lf(proposed)) throw new Error('The proposed edit changes unrelated text. The file was not changed.')
      // Detect changes during this edit. An external process can still race the final write.
      const current = await env.readBinaryFile(path, ctx)
      if (!current.ok) return current
      if (!Buffer.from(original).equals(current.value)) throw new Error('The file changed during this edit. No replacement was written.')
      return env.writeFile(path, updated, ctx)
    }
    const guarded = new Proxy(env, { get(target, key) {
      if (key === 'readTextFile') return readTextFile
      if (key === 'writeFile') return writeFile
      const value = Reflect.get(target, key)
      return typeof value === 'function' ? value.bind(target) : value
    } })
    return tool.execute(args, { ...api, env: guarded }, context)
  }
  return { ...tool, execute }
}
