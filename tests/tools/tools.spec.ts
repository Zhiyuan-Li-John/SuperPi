import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context'
import type { ToolRegistration } from '@earendil-works/pi-durable'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { afterEach, describe, expect, test } from 'vitest'
import type { Notice } from '../../src/cell/cell.ts'
import { unmetered } from '../../src/cell/meter.ts'
import { toolbox } from '../../src/tools/index.ts'
import { LIMIT } from '../../src/tools/output.ts'
import { PAGE_CHARS } from '../../src/tools/web.ts'
import { type Asked, brain, obedient, type Step, words } from '../fixtures/brain.ts'
import { quiet, say, stage } from '../fixtures/stage.ts'

type Sent = { url: string; key: string; type: string; body: Buffer }
type Answer = { status?: number; json?: unknown; text?: string; hang?: boolean }

/** DeepSeek in a test: answers each request with the next of `answers` (the last one again after that), and keeps what it was sent. */
function service(...answers: Answer[]) {
  const sent: Sent[] = []
  const fetch = (async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>
    sent.push({ url, key: headers.authorization ?? '', type: headers['content-type'] ?? '', body: Buffer.from(init.body as string | Uint8Array) })
    const answer = answers[Math.min(sent.length, answers.length) - 1]!
    if (answer.hang) await new Promise((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true }))
    return new Response(answer.text ?? JSON.stringify(answer.json ?? {}), { status: answer.status ?? 200 })
  }) as typeof globalThis.fetch
  return { sent, fetch, asked: (at = 0) => JSON.parse(sent[at]!.body.toString()) as Record<string, unknown> }
}

/** A BMP image of one colour, which a model takes only converted, and when wide only scaled down. */
function bmp(width: number, height: number): Buffer {
  const row = Math.ceil(width * 3 / 4) * 4, image = Buffer.alloc(54 + row * height, 0xff)
  image.write('BM', 0)
  image.writeUInt32LE(image.length, 2); image.writeUInt32LE(0, 6); image.writeUInt32LE(54, 10); image.writeUInt32LE(40, 14)
  image.writeInt32LE(width, 18); image.writeInt32LE(height, 22); image.writeUInt16LE(1, 26); image.writeUInt16LE(24, 28)
  for (const at of [30, 34, 38, 42, 46, 50]) image.writeUInt32LE(0, at)
  return image
}

describe('the toolbox: web_search, web_fetch and ocr', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })

  /** The tools over a DeepSeek of the test, called as the harness calls them by a conversation that works in `dir`. */
  async function tools(...answers: Answer[]) {
    const dir = mkdtempSync(join(tmpdir(), 'tools-'))
    closing.push(() => rmSync(dir, { recursive: true, force: true }))
    const deepseek = service(...answers)
    const box = await toolbox({ key: 'the-key', fetch: deepseek.fetch })
    const api = { env: new NodeExecutionEnv({ cwd: dir }) }
    const run = async (name: string, args: Record<string, unknown>, context = BACKGROUND_CONTEXT, place: object = api) => {
      const tool = box.tools.find((each) => each.name === name) as ToolRegistration
      const result = await tool.execute(args as never, place as never, context) as { output: { type: string; text: string }[]; isError?: boolean; details?: unknown }
      return { text: result.output.map((part) => part.text).join(''), failed: result.isError === true, details: result.details }
    }
    return { dir, deepseek, run, box }
  }
  /** The path a cut result says its whole text is in. */
  const whole = (text: string) => / The whole text is in (\S+): /.exec(text)?.[1] ?? ''

  test('a search asks what the model asked, with a time range as a date, and shows each result whole', async () => {
    const { deepseek, run } = await tools({ json: { results: [
      { title: ' First ', url: 'https://a.example/1', site_name: 'A', site_icon: 'https://a.example/icon', date: '2026-11-20', rerank_score: 2.456, authority: 3, snippet: 'a snippet', summary: 'a summary', content: 'line one\nline two' },
      { url: 'https://b.example/2', rerank_score: 0.5, authority: -1, snippet: '  ', summary: 'only this' },
    ] } }, { json: { results: [] } })
    const found = await run('web_search', { query: 'durable agents', count: 7, content: true, time_range: 'week' })
    expect(deepseek.sent[0]).toMatchObject({ url: 'https://api.deepseek.com/v1/tools/search', key: 'Bearer the-key', type: 'application/json' })
    expect(deepseek.asked()).toEqual({ query: `durable agents after:${new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10)}`, count: 7, need_content: true })
    expect(found).toEqual({ failed: false, details: { requests: 1, results: 2 }, text: [
      '[1] First', 'https://a.example/1', 'A · 2026-11-20 · score 2.46 · authority 3', 'snippet: a snippet', 'summary: a summary', 'content:\nline one\nline two', '',
      '[2] (no title)', 'https://b.example/2', 'score 0.50', 'summary: only this'].join('\n') })

    // The suffix for the date must not silently displace search terms.
    expect(await run('web_search', { query: '字'.repeat(128), time_range: 'day' })).toMatchObject({ failed: true, text: expect.stringContaining('111') })
    expect(deepseek.sent).toHaveLength(1)
    expect(await run('web_search', { query: '字'.repeat(111), time_range: 'day' })).toMatchObject({ failed: false, text: 'No results. Try other words, or a wider time range.' })
    expect(deepseek.asked(1)).toMatchObject({ count: 5, need_content: true })
    expect([...(deepseek.asked(1).query as string)]).toHaveLength(128)
    expect(deepseek.asked(1).query).toMatch(/^字+ after:\d{4}-\d\d-\d\d$/)
  })

  test('search excerpts end between code points and a missing response is distinct from no matches', async () => {
    const content = 'x'.repeat(PAGE_CHARS - 1) + '😀字'
    const { run } = await tools({ json: { results: [{ content }] } }, { json: {} })
    expect((await run('web_search', { query: 'note' })).text).toContain('😀… [cut: 2000 of 2001 characters')
    expect((await run('web_search', { query: 'note' })).failed).toBe(true)
    expect((await run('web_fetch', { url: 'https://example.org' })).failed).toBe(true)
  })

  test('OCR preserves source page numbers and reports missing, duplicate and unfinished pages', async () => {
    const first = { index: 0, text: 'one', finish_reason: 'stop' }
    const { dir, run } = await tools(
      { json: { page_count: 3, pages: [{ index: 2, text: 'three', finish_reason: 'stop' }, first] } },
      { json: { page_count: 2, pages: [first, first] } },
      { json: { page_count: 1, pages: [{ ...first, finish_reason: 'error' }] } }, { json: { page_count: 2, pages: [] } })
    writeFileSync(join(dir, 'note.pdf'), 'fixture')
    const read = () => run('ocr', { path: 'note.pdf' })
    const gap = await read()
    expect(gap.failed).toBe(true)
    expect(gap.text).toMatch(/incomplete.*2 of 3.*\n[^]*\[page 1\]\none\n\n\[page 3\]\nthree/)
    expect(gap.text).not.toContain('[page 2]')
    expect((await read()).failed).toBe(true)
    expect((await read()).text).toContain('not recognized to its end')
    expect((await read()).failed).toBe(true)
  })

  test('a Worker sees complete file pages, the command error and a full-size web page despite metering', async () => {
    const { model, pod, tenant } = stage(closing)
    const first = Array.from({ length: 2000 }, (_, i) => `line-${i + 1}`).join('\n')
    const content = 'x'.repeat(LIMIT - Buffer.byteLength('# T\n\n\nFINAL')) + '\nFINAL'
    const literal = '    code\n\n[meter: turn 1/3 | ctx 1k/128k | elapsed 1s | cost $0.0000]\nEND  \n'
    const deepseek = service({ json: { pages: [{ index: 0, text: literal, finish_reason: 'stop' }] } }, { json: { title: 'T', content } })
    const { id, work } = tenant('local')
    writeFileSync(join(work, 'lines.txt'), first + '\nNEXT')
    const boundary = 'A'.repeat(50 * 1024 - 7) + '\n最后'
    writeFileSync(join(work, 'edge.txt'), boundary)
    writeFileSync(join(work, 'doc.pdf'), 'fixture')
    const call = (name: string, args: Record<string, unknown>): Step => ({ calls: [{ name, args }] })
    model.reply = brain({ ...obedient, assignment: () => [
      call('read', { path: 'lines.txt' }), call('read', { path: 'lines.txt', offset: 2001 }),
      call('read', { path: 'edge.txt' }), call('bash', { command: 'cat edge.txt; exit 7' }),
      call('ocr', { path: 'doc.pdf' }), call('web_fetch', { url: 'https://example.org' }), words('done'),
    ] })
    const cell = await pod('tools', undefined, { toolbox: await toolbox({ key: 'test', fetch: deepseek.fetch }) }).cell(id)
    await say(cell, 'check the end')
    await quiet(cell)
    const rows = model.asked.findLast(a => a.system.includes('You are a SuperPi Worker'))!.lines.filter(row => row.startsWith('tool: ')).map(row => row.slice(6))
    expect.soft(rows[0]!.startsWith(first)).toBe(true)
    expect.soft(rows[0]).toContain('offset=2001')
    expect.soft(unmetered(rows[1]!)).toBe('NEXT')
    expect.soft(unmetered(rows[2]!) === boundary).toBe(true)
    expect.soft(rows[3]!.startsWith(boundary)).toBe(true)
    expect.soft(rows[3]).toContain('Command exited with code 7')
    expect.soft(unmetered(rows[4]!)).toBe(`doc.pdf: 1 page.\n\n${literal}`)
    expect.soft(unmetered(rows[5]!) === `# T\n\n${content}`).toBe(true)
    expect(rows.every(row => row.includes('[meter:'))).toBe(true)
  })

  test('a search comes with the pages\' text unless the model says otherwise, and a long page is cut, with a note of it', async () => {
    const { deepseek, run } = await tools({ json: { results: [{ title: 'Long', url: 'https://a.example/long', content: `  ${'长'.repeat(PAGE_CHARS + 500)}\n` },
      { title: 'Short', url: 'https://a.example/short', content: 'all of it' }] } }, { json: { results: [] } })
    expect((await run('web_search', { query: 'pages' })).text).toBe(['[1] Long', 'https://a.example/long',
      `content:\n${'长'.repeat(PAGE_CHARS)}… [cut: ${PAGE_CHARS} of ${PAGE_CHARS + 500} characters shown; web_fetch this URL for the rest]`, '', '[2] Short', 'https://a.example/short', 'content:\nall of it'].join('\n'))
    expect(deepseek.asked()).toMatchObject({ need_content: true })
    await run('web_search', { query: 'titles', content: false })
    expect(deepseek.asked(1)).toMatchObject({ need_content: false })
  })

  test('results beyond the limit are saved whole where the conversation works, and the model gets the first that fit', async () => {
    // A page's text is cut for each result; what a result says of its page otherwise is as long as the service made it.
    const page = (mark: string) => `${mark} ${'语'.repeat(40_000)}`
    const { run, dir } = await tools({ json: { results: [1, 2, 3].map((n) => ({ title: `T${n}`, url: `https://x.example/${n}`, summary: page(`page-${n}`) })) } })
    const found = await run('web_search', { query: 'long pages' })
    expect(Buffer.byteLength(found.text)).toBeLessThanOrEqual(LIMIT)
    expect(found.text).toContain('page-2')
    expect(found.text).not.toContain('page-3')
    expect(found.text).toMatch(/\n\n\[Cut here\. Above: the first 2 of 3 results\. The whole text is in \S+search\.md: read it with offset and limit, or search it with a command such as grep\.\]$/)
    const saved = readFileSync(whole(found.text), 'utf8')
    expect(saved).toContain('page-3')
    expect(saved.startsWith(found.text.slice(0, 1000))).toBe(true)
    closing.push(() => rmSync(join(whole(found.text), '..'), { recursive: true, force: true }))

    // One page larger than the limit is cut at the end of a line, within whole characters.
    const lines = Array.from({ length: 4000 }, (_unused, at) => `第 ${at} 行 ${'文'.repeat(30)}`).join('\n')
    const single = await tools({ json: { title: 'Long', content: lines } })
    const fetched = await single.run('web_fetch', { url: 'https://x.example/long' })
    expect(Buffer.byteLength(fetched.text)).toBeLessThanOrEqual(LIMIT)
    const [shown, note] = fetched.text.split('\n\n[Cut here. Above: ') as [string, string]
    expect(lines.startsWith(shown.slice('# Long\n\n'.length))).toBe(true)
    expect(shown.endsWith('文'.repeat(30))).toBe(true)
    expect(note).toMatch(/^the first \d+ of \d+ bytes\. The whole text is in \S+page\.md: /)
    expect(readFileSync(whole(fetched.text), 'utf8')).toBe(`# Long\n\n${lines}`)
    closing.push(() => rmSync(join(whole(fetched.text), '..'), { recursive: true, force: true }))

    // Where the whole cannot be saved the model keeps what fits, and is told why.
    const nowhere = await single.run('web_fetch', { url: 'https://x.example/long' }, BACKGROUND_CONTEXT, { env: undefined })
    expect(nowhere).toMatchObject({ failed: false })
    expect(nowhere.text).toMatch(/\[Cut here\. Above: the first \d+ of \d+ bytes\. The whole text could not be saved where you work \(this conversation has no place to work\)\.\]$/)
    expect(existsSync(dir)).toBe(true)
  })

  test('a fetch gives the page as Markdown, and a page that cannot be fetched says what to do instead', async () => {
    const { deepseek, run } = await tools({ json: { title: 'Example', content: 'Some *text*.' } },
      { status: 404, json: { error: { message: 'failed to fetch URL', type: 'not_found_error' } } },
      { status: 403, json: { error: { message: 'URL access denied' } } },
      { status: 401, json: { error: { message: 'Authentication Fails' } } },
      { status: 418, text: '<html>teapot</html>' })
    expect(await run('web_fetch', { url: ' https://example.com/a ' })).toEqual({ failed: false, details: { requests: 1 }, text: '# Example\n\nSome *text*.' })
    expect(deepseek.sent[0]!.url).toBe('https://api.deepseek.com/v1/tools/fetch')
    expect(deepseek.asked()).toEqual({ url: 'https://example.com/a' })
    const missing = await run('web_fetch', { url: 'https://example.com/paper.pdf' })
    expect(missing.failed).toBe(true)
    expect(missing.text).toMatch(/could not be fetched.*Do not try this address again: try another source, or download it where you work.*a PDF or an Office document with ocr\./)
    expect((await run('web_fetch', { url: 'http://192.168.1.1/' })).text).toMatch(/may not be fetched from the assistant's side.*with a command where you work/) // gitleaks:allow
    expect((await run('web_fetch', { url: 'https://example.com/' })).text).toMatch(/key for this service was refused.*say so in your report/)
    expect(await run('web_fetch', { url: 'https://example.com/' })).toMatchObject({ failed: true, text: 'The service answered 418: <html>teapot</html>' })
    expect(deepseek.sent).toHaveLength(5)
  })

  test('a busy service is asked once more; a site that does not answer is not, and a stop ends the request at once', async () => {
    const busy = await tools({ status: 503, json: { error: { message: 'busy' } } }, { json: { title: 'T', content: 'ok' } })
    expect(await busy.run('web_fetch', { url: 'https://example.com/' })).toMatchObject({ failed: false, text: '# T\n\nok' })
    expect(busy.deepseek.sent).toHaveLength(2)

    const twice = await tools({ status: 429, json: { error: { message: 'slow down' } } })
    expect((await twice.run('web_search', { query: 'x' })).text).toBe('The service has too many requests at once. Try again in a moment.')
    expect(twice.deepseek.sent).toHaveLength(2)

    const slow = await tools({ status: 504, json: { error: { message: 'fetch timeout' } } })
    expect((await slow.run('web_fetch', { url: 'https://example.com/' })).text).toMatch(/^The site did not answer in time\. Do not try this address again: /)
    expect(slow.deepseek.sent).toHaveLength(1)

    // Stopped while it waits, and stopped before it starts: the call rejects as the harness expects of a stopped tool.
    const hanging = await tools({ hang: true })
    const stop = new AbortController()
    const waiting = hanging.run('web_search', { query: 'x' }, withAbortSignal(stop.signal, BACKGROUND_CONTEXT))
    await expect.poll(() => hanging.deepseek.sent.length).toBe(1)
    stop.abort(new Error('stopped'))
    await expect(waiting).rejects.toThrow('stopped')
    writeFileSync(join(hanging.dir, 'a.pdf'), 'pdf')
    await expect(hanging.run('ocr', { path: 'a.pdf' }, withAbortSignal(AbortSignal.abort(new Error('stopped before')), BACKGROUND_CONTEXT))).rejects.toThrow()
    expect(hanging.deepseek.sent).toHaveLength(1)
  })

  test('ocr reads the file where the conversation works, sends it from here, and gives the text page by page', async () => {
    const runaway = `${'表 | 格\n'.repeat(40)}${'-'.repeat(500_000)}`
    const { deepseek, run, dir } = await tools({ text: `\n\n\n${JSON.stringify({ id: 'ocr-1', page_count: 3, pages: [
      { index: 0, text: '# Title\n\nFirst page.', finish_reason: 'stop' }, { index: 1, text: '', finish_reason: 'stop' }, { index: 2, text: runaway, finish_reason: 'length' }] })}` },
      { json: { pages: [{ index: 0, text: '会议纪要', finish_reason: 'stop' }] } },
      { json: { error: { message: 'The file is password-protected and cannot be processed. Remove the password and upload it again.', type: 'invalid_request_error' } } },
      { json: { error: { message: 'OCR did not finish in time', type: 'gateway_timeout_error' } } })
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0x0d, 0x0a, 0x2d, 0x2d])
    mkdirSync(join(dir, 'docs'))
    writeFileSync(join(dir, 'docs', '季度 报告.pdf'), bytes)
    const read = await run('ocr', { path: 'docs/季度 报告.pdf' })

    const { url, key, type, body } = deepseek.sent[0]!
    expect({ url, key }).toEqual({ url: 'https://api.deepseek.com/v1/tools/ocr', key: 'Bearer the-key' })
    const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(type)![1]!
    const head = `--${boundary}\r\ncontent-disposition: form-data; name="purpose"\r\n\r\ntext_recognition\r\n--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="_____.pdf"\r\ncontent-type: application/octet-stream\r\n\r\n`
    expect(body.equals(Buffer.concat([Buffer.from(head), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]))).toBe(true)

    expect(read).toMatchObject({ failed: false, details: { requests: 1, pages: 3, bytes: 10 } })
    const [first, ...pages] = read.text.split('\n\n[page ')
    expect(first).toBe('季度 报告.pdf: 3 pages, 1 of them not recognized to the end.')
    expect(pages.slice(0, 2)).toEqual(['1]\n# Title\n\nFirst page.', '2]\n(no text on this page)'])
    // A page that ran to its limit keeps its start, not the half megabyte it ends in.
    expect(pages[2]).toMatch(/^3\]\n表 \| 格\n/)
    expect(pages[2]!.endsWith('-\n[This page was not recognized to its end: the text above may stop early or end in repeated characters.]')).toBe(true)
    expect(Buffer.byteLength(pages[2]!)).toBeLessThan(8 * 1024 + 200)

    // One page has no page marks. A refusal told in an answer with status 200 is a refusal.
    writeFileSync(join(dir, 'note.png'), 'png')
    expect((await run('ocr', { path: join(dir, 'note.png') })).text).toBe('note.png: 1 page.\n\n会议纪要')
    expect(await run('ocr', { path: 'note.png' })).toMatchObject({ failed: true, text: expect.stringMatching(/^note\.png was refused: The file is password-protected.*convert other kinds with a command\.$/) })
    expect((await run('ocr', { path: 'note.png' })).text).toMatch(/^note\.png was not recognized in time \(0\.0 MB\)\. Split it into smaller files/)

    // A long document: the pages that fit, counted as pages, and the whole in a file named after the document.
    const long = await tools({ json: { pages: Array.from({ length: 40 }, (_unused, index) => ({ index, text: `第 ${index + 1} 页 ${'字'.repeat(3000)}`, finish_reason: 'stop' })) } })
    writeFileSync(join(long.dir, '年报 2026.pdf'), 'pdf')
    const book = await long.run('ocr', { path: '年报 2026.pdf' })
    expect(Buffer.byteLength(book.text)).toBeLessThanOrEqual(LIMIT)
    expect(book.text.startsWith('年报 2026.pdf: 40 pages.\n\n[page 1]\n第 1 页 ')).toBe(true)
    expect(book.text).toMatch(/\n\n\[Cut here\. Above: the first 28 of 40 pages\. The whole text is in \S+___2026\.pdf\.md: /)
    expect(book.text).toContain('[page 28]')
    expect(book.text).not.toContain('[page 29]')
    expect(readFileSync(whole(book.text), 'utf8')).toMatch(/^年报 2026\.pdf: 40 pages\.\n\n\[page 1\][^]*\[page 40\]\n第 40 页 字+$/)
    closing.push(() => rmSync(join(whole(book.text), '..'), { recursive: true, force: true }))

    // What is not there, is no file, or is too large never leaves the machine.
    expect(await run('ocr', { path: 'missing.pdf' })).toMatchObject({ failed: true, text: expect.stringContaining('missing.pdf') })
    expect(await run('ocr', { path: 'docs' })).toMatchObject({ failed: true, text: 'docs is a directory.' })
    writeFileSync(join(dir, 'empty.pdf'), '')
    expect(await run('ocr', { path: 'empty.pdf' })).toMatchObject({ failed: true, text: 'empty.pdf is empty.' })
    const huge = { env: { fileInfo: async () => ({ ok: true, value: { kind: 'file', size: 101 * 1024 * 1024 } }) } }
    expect(await run('ocr', { path: 'huge.pdf' }, BACKGROUND_CONTEXT, huge)).toMatchObject({ failed: true, text: 'huge.pdf has 101.0 MB: ocr takes at most 100 MB. Split or shrink it with a command first.' })
    expect(deepseek.sent).toHaveLength(4)
  })

  test('a worker and its subagents have the toolbox, the Router has not; what they look for shows as they work', async () => {
    const { model, pod, tenant } = stage(closing)
    const deepseek = service({ json: { results: [{ title: 'Found', url: 'https://a.example/1', summary: 'it is so' }], title: 'Page', content: 'the page', pages: [{ index: 0, text: 'scanned words', finish_reason: 'stop' }] } })
    const call = (name: string, args: Record<string, unknown>): Step => ({ calls: [{ name, args }] })
    // What a tool gave a model, without the line of how its run stood.
    const got = (asked: Asked) => unmetered(asked.lines.at(-1)!)
    model.reply = brain({ ...obedient,
      assignment: () => [call('web_search', { query: 'what is so' }), call('ocr', { path: 'scan.pdf' }), call('read', { path: 'wide.bmp' }), call('subagent', { task: 'read the page' }), words('it is so')],
      subagent: () => [call('web_fetch', { url: 'https://a.example/1' }), words('fetched it')],
    })
    const a = pod('pod-a', undefined, { toolbox: await toolbox({ key: 'the-key', fetch: deepseek.fetch }) }), { id, dirs } = tenant('local')
    writeFileSync(join(dirs.local!, 'scan.pdf'), '%PDF-1.4')
    writeFileSync(join(dirs.local!, 'wide.bmp'), bmp(2600, 40))
    const notices: Notice[] = []
    a.subscribe(id, (notice) => notices.push(notice))
    const cell = await a.cell(id)
    await say(cell, 'find out what is so')
    await quiet(cell)

    const worker = model.asked.filter((asked) => asked.system.includes('You are a SuperPi Worker'))
    const sub = model.asked.filter((asked) => asked.system.includes('You are a subagent working on'))
    const router = model.asked.filter((asked) => asked.system.includes('You are the orchestrator'))
    expect(worker[0]!.tools).toEqual(expect.arrayContaining(['read', 'bash', 'web_search', 'web_fetch', 'ocr', 'subagent', 'ask_human']))
    expect(sub[0]!.tools.sort()).toEqual(['bash', 'edit', 'ocr', 'read', 'skills_read', 'web_fetch', 'web_search', 'write'])
    expect(router[0]!.tools.filter((name) => /web|ocr/.test(name))).toEqual([])
    expect(got(worker[1]!)).toBe('tool: [1] Found\nhttps://a.example/1\nsummary: it is so')
    expect(got(worker[2]!)).toBe('tool: scan.pdf: 1 page.\n\nscanned words')
    // A BMP wider than a model takes is read all the same: converted and scaled down on this pod.
    expect(worker[3]!.lines.at(-1)).toContain('Read image file [image/png]. Converted from image/bmp to image/png. Resized from 2600x40 to 2000x31.')
    expect(got(sub[1]!)).toBe('tool: # Page\n\nthe page')
    expect(got(worker[4]!)).toBe('tool: fetched it')
    expect(deepseek.sent.map((sent) => sent.url.split('/').at(-1))).toEqual(['search', 'ocr', 'fetch'])
    expect(notices).toContainEqual({ type: 'activity', session: cell.tickets()[0]!.id, working: true, tool: 'web_search', detail: 'what is so' })
    expect(notices).toContainEqual({ type: 'activity', session: cell.tickets()[0]!.id, working: true, agent: expect.stringMatching(/^subagent-/), tool: 'web_fetch', detail: 'https://a.example/1' })
    expect(cell.tickets()).toMatchObject([{ state: 'completed', summary: 'it is so' }])
    expect(a.reported).toEqual([])
  })
})
