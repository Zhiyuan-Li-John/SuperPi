import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable'
import { obj, str } from '@earendil-works/pi-schema'
import { type DeepSeek, explain } from './deepseek.ts'
import { bounded, OUTPUT_LIMITS } from './output.ts'

/** One try: DeepSeek gives a file 180 seconds from the start of its upload to the result. */
const WITHIN = 200_000
/** Sent once more only when the service was busy: after anything else the file would be sent in vain again. */
const AGAIN = [429, 503] as const
/** The largest file DeepSeek takes. */
const FILE = 100 * 1024 * 1024
/**
 * What is kept of a page whose recognition ran to its limit: such a page ends in one thing repeated, up to half a
 * megabyte of it, where a page recognized to its end has at most some 6 KB (measured on 500 pages).
 */
const UNFINISHED = 8 * 1024

type Recognized = { page_count?: number; pages?: { index: number; text?: string; finish_reason?: string }[] }

const megabytes = (size: number): string => `${(size / 1024 / 1024).toFixed(1)} MB`

/**
 * The text of documents and images for agents that work somewhere, by DeepSeek's OCR. The file is read from the machine
 * the calling conversation works on, through its environment, and sent from this pod: the machine needs no way out, and
 * the key stays here. Only text is asked for (`text_recognition`): the layout mode adds coordinates of blocks, not the pictures.
 */
export function ocrTool(call: DeepSeek): ToolRegistration {
  const failed = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true })
  return defineTool({
    name: 'ocr',
    description: [
      'Read the text of a document or an image that is a file where you work: PDF, Word (doc, docx), PowerPoint (ppt, pptx), and images (png, jpeg, webp, gif, bmp, tiff), up to 100 MB and 1000 pages.',
      'It comes back page by page as Markdown, tables as HTML and formulas as LaTeX; the pictures of a document are left out.',
      'A model recognizes the pages and may misread a character: check figures that matter. To look at a picture itself, use read.',
      'Other kinds (xlsx, csv, heic, plain text, a PDF with a password) are refused: read or convert those with a command.',
    ].join(' '),
    parameters: obj({ path: str({ minLength: 1, maxLength: 4096, description: 'The file, absolute or relative to your directory.' }) }),
    replay: 'safe',
    outputLimits: OUTPUT_LIMITS,
    execute: async ({ path }, api, context) => {
      const env = api.env
      if (!env) return failed('This conversation has no place to work, so it has no files.')
      // A stop comes back from the environment as an error of its own: it is the harness's to tell, not the model's.
      const info = await env.fileInfo(path, context)
      if (!info.ok && info.error.code === 'aborted') throw info.error
      if (!info.ok) return failed(info.error.message)
      if (info.value.kind === 'directory') return failed(`${path} is a directory.`)
      const large = (size: number) => failed(`${path} has ${megabytes(size)}: ocr takes at most 100 MB. Split or shrink it with a command first.`)
      if (info.value.kind === 'file' && info.value.size > FILE) return large(info.value.size)
      const read = await env.readBinaryFile(path, context)
      if (!read.ok && read.error.code === 'aborted') throw read.error
      if (!read.ok) return failed(read.error.message)
      if (read.value.byteLength > FILE) return large(read.value.byteLength)
      if (!read.value.byteLength) return failed(`${path} is empty.`)
      const name = path.split(/[\\/]/).at(-1) || 'file'
      try {
        const { pages, page_count: total } = await call<Recognized>('ocr', { fields: { purpose: 'text_recognition' }, file: { name, bytes: read.value } }, { within: WITHIN, again: AGAIN, signal: context.abortSignal })
        if (!Array.isArray(pages) || !pages.length) return failed(`${name}: no pages were recognized.`)
        // Indices are zero-based in the service response. A missing page must not renumber later citations.
        pages.sort((a, b) => a.index - b.index)
        const incomplete = (total !== undefined && total !== pages.length) || pages.some((page, at) => page.index !== at)
        let unfinished = 0
        const texts = pages.map(page => {
          const text = page.text ?? ''
          const whole = !page.finish_reason || page.finish_reason === 'stop'
          if (!whole) unfinished++
          const body = whole ? (text.trim() ? text : '(no text on this page)')
            : `${Buffer.from(text).subarray(0, UNFINISHED).toString().replace(/\uFFFD$/, '')}\n[This page was not recognized to its end: the text above may stop early or end in repeated characters.]`
          const number = Number.isInteger(page.index) && page.index >= 0 ? page.index + 1 : 'unknown'
          return incomplete || pages.length > 1 ? `[page ${number}]\n${body}` : body
        })
        const count = incomplete ? `incomplete or inconsistent page list (${pages.length} of ${total ?? 'unknown'} returned)`
          : `${pages.length} page${pages.length === 1 ? '' : 's'}`
        const head = `${name}: ${count}${unfinished ? `, ${unfinished} of them not recognized to the end` : ''}.`
        const text = await bounded(texts, { unit: 'page', file: `${name.replace(/[^\w.-]/g, '_').slice(0, 200)}.md`, head }, api, context)
        return { output: [{ type: 'text', text }], isError: incomplete, details: { requests: 1, pages: pages.length, bytes: read.value.byteLength } }
      } catch (error) {
        if (context.abortSignal?.aborted) throw error
        return failed(explain(error, {
          400: `${name} was refused: ${(error as Error).message}. ocr reads PDF, Word, PowerPoint and images; read or convert other kinds with a command.`,
          408: `${name} could not be sent in time (${megabytes(read.value.byteLength)}). Split or shrink it with a command, then try the parts.`,
          413: `${name} is too large for the service. Split or shrink it with a command first.`,
          500: `The service could not take ${name}: ${(error as Error).message}. Try once more; if it fails again, convert or split the file with a command.`,
          503: 'The service is busy. Try again in a moment.',
          504: `${name} was not recognized in time (${megabytes(read.value.byteLength)}). Split it into smaller files with a command, then try those.`,
        }))
      }
    },
  }) as ToolRegistration
}
