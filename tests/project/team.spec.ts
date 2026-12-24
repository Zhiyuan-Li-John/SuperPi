import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { copy } from '../../src/cell/transfer.ts'
import { afterEach, describe, expect, test, vi } from 'vitest'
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

  test('a finding states exactly what the evidence supports and stays with its revision', async () => {
    let source = ''
    const { cell, project, ask, a, id, pod, model } = await study({
      member: () => [call('write', { path: 'sample', content: '1' }), call('deliver', { path: 'sample', method: 'measure' }), words('Done.')],
      lead: () => [call('document', { base: 0, text: 'Two analyses', finding: 'Not all stations passed.', status: 'supported', basis: [source] }), words('OK')],
    })
    const team = await cell.projects.team(project.id)
    await team.enroll('station', 'Measure.')
    await ask('first', 'station')
    await quiet(cell)
    source = team.view().evidence[0]!.id
    await ask('interpret')
    await quiet(cell)
    expect(answers(lead(model).at(-1)!)).toContain('Written v1.')
    expect(team.impact(source)).toMatchObject({ cited: 'basis', revision: 1 })
    const book = cell.projects.notebook
    expect(book.current(project.id)).toMatchObject({ finding: 'Not all stations passed.', status: 'supported', basis: [source] })
    await cell.projects.describe(project.id, 'new question', 1)
    expect(book.current(project.id).finding).toBeUndefined()
    expect(book.current(project.id).status).toBe('open')
    expect(book.current(project.id).basis).toEqual([])
    expect(team.impact(source).cited).toBeUndefined()
    await a.close()
    const reopened = await pod('next').cell(id)
    expect(reopened.projects.notebook.current(project.id, 1)).toMatchObject({ finding: 'Not all stations passed.', basis: [source] })
  })

  test('a dispute needs counterevidence, and saving unchanged notes retains both sides', async () => {
    let basis: string[] = [], against: string[] = []
    const { cell, project, ask, model } = await study({
      lead: () => [call('document', { base: 0, text: 'first', finding: 'All passed.', status: 'disputed', basis }),
        call('document', { base: 0, text: 'second', finding: 'All passed.', status: 'disputed', basis, against }), words('OK')],
      member: () => ['yes', 'no'].flatMap(path => [call('write', { path, content: path }), call('deliver', { path, method: 'measure' })]).concat(words('done')),
    })
    const team = await cell.projects.team(project.id)
    await team.enroll('station', 'Observe.')
    await ask('measure', 'station')
    await quiet(cell)
    const ids = team.view().evidence.map(e => e.id)
    basis = [ids[0]!]
    against = [ids[1]!]
    await ask('compare')
    await quiet(cell)
    expect(answers(lead(model).at(-1)!)).toEqual([expect.stringContaining('counterevidence'), 'Written v1.'])
    const before = cell.projects.notebook.current(project.id)
    await cell.projects.describe(project.id, before.text, before.version)
    expect(cell.projects.notebook.current(project.id)).toEqual(before)
    await cell.projects.describe(project.id, 'a different claim', before.version)
    expect(cell.projects.notebook.current(project.id)).toMatchObject({ status: 'open', basis: [], against: [] })
    expect(cell.projects.notebook.current(project.id, 1)).toMatchObject({ status: 'disputed', basis, against })
  })

  test('availability of cited snapshots follows the grant, without rewriting a finding on withdrawal', async () => {
    let basis: string[] = []
    const { cell, project, ask, model } = await study({
      member: () => [call('write', { path: 'reading', content: '2' }), call('deliver', { path: 'reading', method: 'sample' }), words('done')],
      lead: g => g.text === 'record' ? [call('document', { base: 0, text: 'reading', finding: 'Sample was 2.', status: 'supported', basis }), words('Recorded.')]
        : [call('document', { version: 1 }), words('Read.')],
    }, ['lab'])
    const team = await cell.projects.team(project.id)
    await team.enroll('station', 'Measure.', 'lab')
    await ask('submit', 'station')
    await quiet(cell)
    basis = [team.view().evidence[0]!.id]
    await ask('record')
    await quiet(cell)
    const ref = cell.projects.notebook.current(project.id)
    expect(ref.status).toBe('supported')
    await ask('check')
    await quiet(cell)
    expect(lead(model).at(-1)!.system).not.toContain('unavailable for review')
    await cell.projects.give(project.id, [])
    await cell.projects.give(project.id, ['lab'])
    await ask('check again')
    await quiet(cell)
    const last = lead(model).at(-1)!
    expect(last.system).toContain('unavailable for review')
    expect(JSON.parse(answers(last).at(-1)!)).toMatchObject({ unavailableSnapshots: basis })
    expect(cell.projects.notebook.current(project.id)).toEqual(ref)
    await expect(team.result(basis[0]!)).rejects.toThrow()
  })

  test('the lead can locate old notes in this project and read the full revision behind a preview', async () => {
    const query = '塔%_🧪'
    const { cell, project, ask, model } = await study({
      lead: () => [call('document', { query }), call('document', { version: 1 }), words('OK')],
    })
    const book = cell.projects.notebook
    const other = await cell.projects.create('other')
    await cell.projects.describe(other.id, query + ' unrelated', 0)
    const text = '🌱'.repeat(3000) + query + '🔬'.repeat(80) + ' end'
    await cell.projects.describe(project.id, text)
    await cell.projects.describe(project.id, '塔AB🧪', 1, query)
    await cell.projects.describe(project.id, 'new scope', 2, '')
    book.save(project.id, { text: 'latest', base: 3, finding: query + ' inconclusive' }, 'lead')
    const before = book.current(project.id)
    await ask('look up')
    await quiet(cell)
    const [page, full] = answers(lead(model).at(-1)!).map(item => JSON.parse(item))
    expect(page).toEqual({ scanned: { newest: 4, oldest: 0 }, matches: [
      { version: 4, field: 'finding', preview: query + ' inconclusive' },
      { version: 2, field: 'protocol', preview: query },
      { version: 1, field: 'text', preview: '…' + '🌱'.repeat(40) + query + '🔬'.repeat(60) + '…' },
    ] })
    expect(full).toMatchObject({ version: 1, text })
    expect(book.current(project.id)).toEqual(before)
  })

  test('searches cannot be combined with writes or exact-version reads', async () => {
    const { cell, project, ask, model } = await study({
      lead: () => [{ query: 'x', text: 'oops', base: 0 }, { query: 'x', version: 0 }, { before: 2, text: 'oops' }, { query: ' ' }]
        .map(args => call('document', args)).concat(words('OK')),
    })
    await ask('mixed modes')
    await quiet(cell)
    const results = answers(lead(model).at(-1)!)
    expect(results).toHaveLength(4)
    for (const result of results) expect(result).toContain('nonblank query')
    expect(cell.projects.notebook.current(project.id).version).toBe(0)
  })

  test('a revision cursor skips new saves and can continue past an empty scan', async () => {
    const { cell, project } = await study({})
    const book = cell.projects.notebook
    for (let base = 0; base < 130; base++) book.save(project.id, { base, text: (base ? 'item ' : 'first item ') + base }, 'person')
    const page = book.search(project.id, 'item')
    expect(page.matches).toHaveLength(12)
    expect(page.nextBefore).toBe(119)
    expect(book.search(project.id, 'first')).toEqual({ scanned: { newest: 130, oldest: 3 }, matches: [], nextBefore: 3 })
    book.save(project.id, { base: 130, text: 'first item again' }, 'person')
    expect(book.search(project.id, 'item', page.nextBefore).matches[0]!.version).toBe(118)
    expect(book.search(project.id, 'first', 3)).toEqual({ scanned: { newest: 2, oldest: 0 }, matches: [{ version: 1, field: 'text', preview: 'first item 0' }] })
  })

  test('unchanged study notes appear once across protocol changes and clear on replacement', async () => {
    const { cell, project, ask, model } = await study({ lead: () => [words('OK')], member: () => [words('OK')] })
    const team = await cell.projects.team(project.id)
    await team.enroll('station', 'Observe.')
    const body = 'Parameter log\n' + '样本记录🧪\n'.repeat(700) + 'full-end-marker'
    for (const [base, text] of [body, body, 'replacement', ''].entries()) {
      await cell.projects.describe(project.id, text, base, 'rule-' + base)
      await ask('update')
      await quiet(cell)
      expect(JSON.stringify(model.lastSections).split('full-end-marker')).toHaveLength(2)
      await ask('check', 'station')
      await quiet(cell)
      const resident = of(model, 'station').at(-1)!
      expect(resident.tools).not.toContain('document')
      for (const asked of [lead(model).at(-1)!, resident]) {
        expect(asked.system).toContain('rule-' + base)
        expect(asked.system).toContain(text || 'not written yet')
        expect(asked.system.includes('full-end-marker')).toBe(base < 2)
        if (base === 3) expect(asked.system).not.toContain('replacement')
      }
    }
    // These are the provider's actual accumulated system messages, not the rendered projection.
    const transcript = JSON.stringify(model.lastSections)
    expect(transcript.split('full-end-marker')).toHaveLength(2)
    expect(transcript).toContain('rule-3')
  }, 10_000)

  test('declared local sources remain separate from snapshots and grants after restart', async () => {
    const hash = 'a'.repeat(64)
    let target = ''
    const { cell, project, ask, a, id, pod, model } = await study({
      member: g => [call('write', { path: 'report', content: g.text }),
        call('deliver', { path: 'report', method: 'in place', sources: [{ path: 'data/source.csv', ...(g.text === 'unknown' ? {} : { sha256: g.text === 'new' ? 'b'.repeat(64) : hash }) }] }), words('Done.')],
      lead: () => [call('evidence', { impact: target }), words('Read.')],
    }, ['lab'])
    const team = await cell.projects.team(project.id)
    await team.enroll('station', 'Measure.', 'lab')
    await team.enroll('other', 'Measure.')
    for (const msg of ['first', 'again', 'new', 'unknown', 'other']) {
      await ask(msg, msg === 'other' ? 'other' : 'station')
      await quiet(cell)
    }
    const items = team.view().evidence
    expect(items).toHaveLength(5)
    target = items[0]!.id
    expect(items[0]).toMatchObject({ sources: [{ path: 'data/source.csv', sha256: hash }], used: [] })
    await ask('impact')
    await quiet(cell)
    const result = JSON.parse(answers(lead(model).at(-1)!).at(-1)!)
    expect(result.page.map((r: { relation: string }) => r.relation)).toEqual(['same-source', 'different-version', 'unknown-version'])
    expect(JSON.stringify(result)).not.toContain(items[4]!.id)
    await a.close()
    const next = await pod('next').cell(id), reopened = await next.projects.team(project.id)
    expect(reopened.impact(target).page).toEqual(result.page)
    await next.projects.give(project.id, [])
    expect(() => reopened.impact(target)).toThrow()
    expect(reopened.view().evidence[0]!.sources).toBeUndefined()
    await next.projects.give(project.id, ['lab'])
    expect(() => reopened.impact(target)).toThrow()
  })

  test('a one-shot on a granted device can run and deliver within its assignment, but cannot reuse revoked approval', async () => {
    let file = '', outside = ''
    const { cell, project, ask, model, dirs } = await study({
      lead: g => g.head === 'from the person' ? [
        call('member', { name: 'fresh', machine: 'lab', brief: 'recompute', once: true }),
        call('assign', { to: 'fresh', files: [file], task: 'reproduce' }), words('')] : [words('seen')],
      member: (_g, name) => name === 'fresh' ? [
        bash('echo 17 > measured.txt'), call('write', { path: 'report', content: 'done' }),
        call('deliver', { path: 'measured.txt', used: [file], method: 'in assignment' }),
        call('deliver', { path: 'report', used: [file], method: 'in assignment' }),
        call('write', { path: outside, content: 'blocked' }), words('finished')]
        : [call('write', { path: 'source.txt', content: '17' }), call('deliver', { path: 'source.txt', method: 'raw' }), words('input')],
    }, ['lab'])
    const team = await cell.projects.team(project.id), key = session(project.id)
    outside = join(dirs.lab!, '..', 'outside.txt')
    await team.enroll('source', 'raw data')
    await ask('prepare', 'source')
    await quiet(cell)
    file = team.view().evidence[0]!.id
    await ask('recompute')
    await expect.poll(() => cell.permits.asks(key)).toHaveLength(1)
    const approval = cell.permits.asks(key)[0]!
    expect(answers(of(model, 'fresh').at(-1)!).join(' ')).not.toContain('Project device access changed')
    const reports = team.view().evidence.slice(1)
    expect(reports.map(e => e.name)).toEqual(['measured.txt', 'report'])
    for (const e of reports) expect(e.path).toContain('/input-')
    expect(readFileSync((await team.result(reports[0]!.id)).path, 'utf8').trim()).toBe('17')
    await cell.projects.give(project.id, [])
    await quiet(cell)
    await cell.projects.give(project.id, ['lab'])
    await expect(cell.permits.decide(key, approval.id, 'always')).rejects.toThrow()
    expect(existsSync(outside)).toBe(false)
    expect(team.impact(file).page).toHaveLength(0)
    expect(cell.permits.access('lab').folders).toEqual([])
  }, 15_000)

  test('impact follows declared uses across tasks, never mere handoff, a same-name upload or a different project', async () => {
    let files: string[] = [], copies: { path: string; sha256: string }[] = []
    const { cell, project, ask, model } = await study({
      lead: g => g.head === 'from the person' && g.text === 'derive'
        ? [call('assign', { to: 'reader', task: 'use only the first', files }), words('')]
        : [words('noted')],
      member: () => [call('write', { path: 'report.txt', content: 'result' }),
        call('deliver', { path: 'report.txt', method: 'first only', used: [files[0]], sources: copies }), words('done')],
    })
    const team = await cell.projects.team(project.id)
    await team.enroll('reader', 'Analyze.')
    async function* bytes(text: string) { yield Buffer.from(text) }
    for (const version of ['before', 'after']) {
      const upload = await cell.uploads.add('series.csv', bytes(version))
      await ask('original', undefined, [upload.id])
      await quiet(cell)
    }
    const [first, second] = team.view().evidence
    files = [first!.id, second!.id]
    copies = [{ path: first!.id + '/' + first!.name, sha256: first!.sha256! }]
    await ask('derive')
    await quiet(cell)
    const derived = team.view().evidence[2]!
    expect(derived.used, JSON.stringify(answers(lead(model).at(-1)!))).toEqual([first!.id])
    expect(derived.sources).toBeUndefined()
    copies = []
    files = [derived.id]
    await ask('derive')
    await quiet(cell)
    const last = team.view().evidence[3]!
    expect(team.impact(first!.id).page).toMatchObject([
      { id: derived.id, relation: 'direct' }, { id: last.id, relation: 'indirect' },
    ])
    expect(team.impact(second!.id).page).toEqual([])
    const another = await cell.projects.create('another')
    const other = await cell.projects.team(another.id)
    expect(() => other.impact(first!.id)).toThrow()
  }, 15_000)

  test('existing folder mapping and immutable legacy notes survive a revision and a new pod', async () => {
    const { a, cell, root, pod, id, project, dirs } = await study({}, ['lab'])
    const legacyFolder = join(root, 'cloud', 'projects', 'study')
    mkdirSync(legacyFolder, { recursive: true })
    cell.tenant.store.db.prepare('UPDATE project SET folder=? WHERE id=?').run(legacyFolder, project.id)
    const path = join(root, id, 'projects', project.id)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'PROJECT.md'), 'Legacy hypothesis')
    expect(cell.projects.places(project.id)[1]?.folder).toBe(join(dirs.lab!, 'projects', 'study'))
    expect(cell.projects.document(project.id)).toBe('Legacy hypothesis')
    const legacy = [{ version: 0, field: 'text', preview: 'Legacy hypothesis' }]
    expect(cell.projects.notebook.search(project.id, 'Legacy').matches).toEqual(legacy)
    cell.projects.describe(project.id, 'Revised', 0)
    writeFileSync(join(path, 'PROJECT.md'), 'edit outside project')
    await a.close()
    const next = await pod('next').cell(id)
    expect(next.projects.notebook.current(project.id, 0).text).toBe('Legacy hypothesis')
    expect(next.projects.notebook.search(project.id, 'Legacy').matches).toEqual(legacy)
    expect(next.projects.notebook.search(project.id, 'edit outside project').matches).toEqual([])
    expect(next.projects.document(project.id)).toBe('Revised')
  })

  test('handoff controls: neither an overwritten path nor limiting who copied it preserves both versions', async () => {
    const { cell, project, ask } = await study({
      member: () => [call('deliver', { path: 'batch.csv', method: 'per-window peak' }), words('recorded')],
    }, ['lab', 'third'])
    const team = await cell.projects.team(project.id)
    await team.enroll('station', 'Observe', 'lab')
    const source = team.where('station')!, from = cell.machines.at(source), to = cell.machines.at(team.where('lead')!)
    const data = ['H17,1.7', 'H17,2.1']
    for (const sample of data) {
      writeFileSync(join(source.folder, 'batch.csv'), sample)
      // Both former strategies use the same transfer primitive. The caller role changes, the path contract does not.
      for (const name of ['raw-path', 'station-only']) await copy(from, 'batch.csv', to, name, BACKGROUND_CONTEXT)
      await ask('publish', 'station')
      await quiet(cell)
    }
    for (const name of ['raw-path', 'station-only']) expect(readFileSync(join(project.folder, name), 'utf8')).toBe(data[1])
    const versions = await Promise.all(team.view().evidence.map(file => team.result(file.id)))
    expect(versions.map(v => readFileSync(v.path, 'utf8'))).toEqual(data)
  })

  test('a simulated week and a new pod preserve original sources, partial results, scope and spending limits', async () => {
    const { cell, project, pod, id, a, ask, model } = await study({
      lead: () => [call('document', { version: 1 }), call('evidence', {}), words('Partial.')],
      member: () => [call('write', { path: 'measure.txt', content: '2.0' }),
        call('deliver', { path: 'measure.txt', method: 'Plate A, 0–5 min' }),
        call('deliver', { path: 'measure.txt', method: 'Station record', local: true }), words('A only.')],
    }, ['lab'])
    cell.projects.describe(project.id, 'Awaiting B', 0, 'All paired measurements')
    const team = await cell.projects.team(project.id)
    await team.enroll('reader', 'Review measurements.', 'lab')
    await ask('capture', 'reader')
    await quiet(cell)
    const original = team.view().evidence[0]!
    expect(original.available).toBe(true)
    cell.projects.describe(project.id, 'B missing', 1, 'All paired measurements', true)
    await expect(team.result(original.id)).rejects.toThrow()
    await ask('capture again', 'reader')
    await quiet(cell)
    expect(team.view().evidence).toHaveLength(3)
    expect(answers(of(model, 'reader').at(-1)!).join(' ')).toContain('only local:true')
    cell.projects.limit(project.id, 0)
    await a.close()
    const realtime = Date.now
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => realtime() + 7 * 86_400_000)
    try {
      const next = await pod('next').cell(id), later = await next.projects.team(project.id)
      expect(next.projects.budget(project.id).ceiling).toBe(0)
      await expect(asks(next, project.id)('continue')).rejects.toThrow('预算')
      expect(next.projects.notebook.current(project.id)).toMatchObject({ status: 'open', localOnly: true, protocolVersion: 2 })
      await expect(later.result(original.id)).rejects.toThrow()
      next.projects.limit(project.id, null)
      await asks(next, project.id)('what remains unresolved?')
      await quiet(next)
      expect(answers(lead(model).at(-1)!).join(' ')).toContain('Awaiting B')
      expect(later.view().nodes.t3!.at - original.at).toBeGreaterThanOrEqual(7 * 86_400_000)
      expect(later.view().nodes.t3?.state).toBe('answered')
      expect(next.projects.notebook.current(project.id).text).toBe('B missing')
    } finally { clock.mockRestore() }
  }, 25_000)

  test('frozen versions travel to a clean one-shot reviewer, survive reopening, and stay with the original project', async () => {
    let original = ''
    const { a, cell, id, pod, model, project, ask, dirs } = await study({
      lead: g => g.head === 'from the person' ? [
        call('member', { name: 'peer', brief: 'Verify independently.', once: true }),
        call('assign', { to: 'peer', task: 'Check the supplied input.', files: [original] }), words('')] : [words('Seen.')],
      member: (g, name) => name === 'peer' ? [
        call('read', { path: g.text.split(': ').at(-1)!.trim() }),
        bash('pwd; if test -f previous-result.txt; then echo stale; fi'),
        call('write', { path: 'review.txt', content: 'Checked' }),
        call('deliver', { path: 'review.txt', method: 'Compare averages', used: [original] }), words('Reviewed.')]
        : [call('write', { path: 'same.txt', content: g.text }), call('deliver', { path: 'same.txt', method: 'Take sample' }), words('Sampled.')],
    }, ['lab'])
    const team = await cell.projects.team(project.id)
    writeFileSync(join(project.folder, 'previous-result.txt'), 'old conclusion')
    writeFileSync(join(project.folder, 'review.txt'), 'previous review')
    cell.projects.describe(project.id, 'withhold-this-outcome', 0, 'Check full interval.')
    await team.enroll('writer', 'private-brief', 'lab')
    for (const value of ['first-487', 'new-833']) { await ask(value, 'writer'); await quiet(cell) }
    const [first, last] = team.view().evidence
    original = first!.id
    expect(last).toMatchObject({ version: 2, protocol: 1 })
    expect(last!.sha256).not.toBe(first!.sha256)
    const source = join(dirs.lab!, 'projects', project.id, 'same.txt')
    expect(readFileSync(source, 'utf8')).toBe('new-833')
    for (let attempt = 0; attempt < 2; attempt++) {
      await ask('check')
      await quiet(cell)
      const reviewer = of(model, 'peer').at(-1)!
      expect(reviewer.system).toContain('Check full interval.')
      expect(reviewer.system).not.toMatch(/withhold-this-outcome|private-brief/)
      expect(reviewer.tools).not.toContain('history_read')
      expect(reviewer.tools).not.toContain('document')
      expect(reviewer.tools).not.toContain('ask')
      expect(answers(reviewer)[0]).toContain('first-487')
      const copy = team.view().evidence.at(-1)!
      expect(answers(reviewer)[1]).toContain('input-')
      expect(answers(reviewer)[1]).not.toContain('stale')
      expect(copy.path).toMatch(/input-[0-9a-f-]+[\\/]review.txt$/)
      expect(readFileSync(join(project.folder, 'review.txt'), 'utf8')).toBe('previous review')
      expect(copy).toMatchObject({ author: 'peer', version: attempt + 1, used: [original] })
      expect(team.view().nodes[copy.task]).toMatchObject({ once: true, inputs: [original], machine: 'cloud' })
      expect(team.where('peer')).toBeUndefined()
      expect(await team.transcript('@' + copy.task, {})).toBeDefined()
    }
    await team.archive('writer', false)
    expect(team.view().archived).toEqual(['writer'])
    const manifest = team.view().evidence
    await a.close()
    const next = await pod('pod-b').cell(id), reloaded = await next.projects.team(project.id)
    expect(reloaded.view().evidence).toEqual(manifest)
    await reloaded.archive('writer', true)
    expect(reloaded.where('writer')?.machine).toBe('lab')
    expect(readFileSync((await reloaded.result(original)).path, 'utf8')).toBe('first-487')
    const other = await next.projects.create('neighbour')
    await expect((await next.projects.team(other.id)).result(original)).rejects.toThrow()
    await next.projects.give(project.id, [])
    await expect(reloaded.result(original)).rejects.toThrow()
    await next.projects.give(project.id, ['lab'])
    await expect(reloaded.result(original)).rejects.toThrow()
    const path = (await reloaded.result(reloaded.view().evidence.at(-1)!.id)).path
    writeFileSync(path, 'altered')
    await expect(reloaded.result(reloaded.view().evidence.at(-1)!.id)).rejects.toThrow('integrity')
    await next.removeProject(project.id)
    expect(existsSync(path)).toBe(false)
    const reborn = await next.projects.create('study')
    await next.projects.give(reborn.id, ['lab'])
    const fresh = await next.projects.team(reborn.id)
    await fresh.enroll('writer', 'Check', 'lab')
    expect(fresh.view().evidence).toEqual([])
    expect(next.projects.document(reborn.id)).toBe('')
    expect(existsSync(join(fresh.where('writer')!.folder, 'same.txt'))).toBe(false)
    expect(readFileSync(source, 'utf8')).toBe('new-833')
  }, 30_000)

  test('no handoff for a local-only reference, a symlink escape or withdrawn access', async () => {
    let key = ''
    const { model, cell, ask, project } = await study({
      lead: () => [call('assign', { to: 'reader', task: 'try', files: [key] }), words('Blocked.')],
      member: () => [call('deliver', { path: 'link', method: 'no escape' }),
        call('deliver', { path: 'valid', method: 'local computed', local: true }),
        call('deliver', { path: 'valid', method: 'forged', used: ['other'] }), words('Done.')],
    }, ['lab'])
    const team = await cell.projects.team(project.id)
    await team.enroll('reader', 'Read here.')
    await team.enroll('writer', 'Write there.', 'lab')
    const folder = team.where('writer')!.folder
    writeFileSync(join(folder, 'valid'), 'hot')
    writeFileSync(join(folder, '..', 'secret'), 'private')
    symlinkSync(join(folder, '..', 'secret'), join(folder, 'link'))
    await ask('check', 'writer')
    await quiet(cell)
    const files = team.view().evidence
    expect(files).toHaveLength(1)
    expect(files[0]).toMatchObject({ available: false, name: 'valid' })
    expect(files[0]!.sha256).toBeUndefined()
    key = files[0]!.id
    await expect(team.result(key)).rejects.toThrow()
    await ask('hand off')
    await quiet(cell)
    expect(answers(lead(model).at(-1)!).at(-1)).toContain('snapshots')
    expect(of(model, 'reader')).toHaveLength(0)
  })

  test('a late answer retains its original protocol, conflicts and earlier negative results survive correction', async () => {
    let keys: string[] = []
    const { cell, model, project, ask } = await study({
      lead: g => g.head !== 'from the person' ? [words('Seen.')] : g.text === 'start'
        ? [member('counter'), assign('counter', 'collect'), words('')]
        : [call('document', { base: 1, text: 'stale' }),
          call('document', { base: 2, text: 'missing', status: 'supported' }),
          call('document', { base: 2, text: 'obsolete', status: 'supported', basis: keys }),
          call('document', { base: 2, text: 'recheck', status: 'disputed', basis: [keys[0]], against: [keys[1]] }), words('Ok.')],
      member: () => [call('wait', { seconds: 1, job: 'job-1' }), ...['a', 'b'].flatMap(path => [
        call('write', { path, content: path }), call('deliver', { path, method: 'Test ' + path })]), words('Negative.')],
    })
    const team = await cell.projects.team(project.id)
    cell.projects.describe(project.id, 'initial', 0, 'all')
    await ask('start')
    await expect.poll(() => team.view().nodes.t2?.checkpoint?.job).toBe('job-1')
    cell.projects.describe(project.id, 'changed', 1, 'exclude 0')
    await quiet(cell)
    expect(lead(model).at(-1)!.lines.join(' ')).toContain('Older protocol')
    expect(team.view().evidence.map(e => e.protocol)).toEqual([1, 1])
    keys = team.view().evidence.map(item => item.id)
    await ask('finish')
    await quiet(cell)
    expect(answers(lead(model).at(-1)!).slice(-4)).toEqual([expect.stringContaining('v2'), expect.stringContaining('needs its evidence'), expect.stringContaining('Recheck'), 'Written v3.'])
    expect(cell.projects.notebook.current(project.id)).toMatchObject({ status: 'disputed', basis: [keys[0]], against: [keys[1]], protocol: 'exclude 0' })
    expect(cell.projects.notebook.current(project.id, 1)).toMatchObject({ protocol: 'all', text: 'initial' })
  }, 15_000)

  test.each(['steer', 'stop', 'revoke', 'expire'])('a disconnected job check respects %s without another submission', async action => {
    const { a, pod, root, id, cell, project, ask, model } = await study({
      lead: g => g.head === 'from the person' ? [assign('meter', 'start'), words('')] : [words('noted')],
      member: g => g.head === 'task from the lead' ? [call('wait', { seconds: 1, job: 'remote-2' }), words('unknown')]
        : [call('answer', { request: g.id, text: 'interrupted' }), words('done')],
    }, ['lab'])
    const team = await cell.projects.team(project.id)
    await team.enroll('meter', 'Measure', 'lab')
    await ask('start')
    const check = () => team.view().nodes.t2?.checkpoint
    await expect.poll(() => check()?.job).toBe('remote-2')
    const db = Devices.open(join(root, 'devices', 'devices.sqlite'))
    try { db.absent(db.get(id, 'lab')!.id, 'pod') } finally { db.close() }
    await expect.poll(() => check()?.reconnectUntil, { timeout: 4000 }).toBeDefined()
    expect(of(model, 'meter')).toHaveLength(1)
    if (action === 'expire') {
      const deadline = check()!.reconnectUntil!
      expect(deadline - check()!.until).toBe(24 * 3600_000)
      await a.close()
      const now = Date.now, advance = deadline - now() + 100
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + advance)
      try {
        const resumed = await pod('second').cell(id)
        await quiet(resumed)
        expect(answers(of(model, 'meter').at(-1)!).join(' ')).toContain('Device offline. External job status unknown')
        expect((await resumed.projects.team(project.id)).view().nodes.t2?.checkpoint?.reconnectUntil).toBeUndefined()
      } finally { clock.mockRestore() }
    } else if (action === 'steer') {
      await ask('status?', 'meter')
      await expect.poll(() => team.view().nodes.t3?.state, { timeout: 2000 }).toBe('answered')
      await quiet(cell)
      expect(await chat(cell, project.id)).toContain('t3 meter => person: interrupted')
      expect(check()?.reconnectUntil).toBeUndefined()
    } else {
      if (action === 'stop') await team.stopMember('meter')
      else await cell.projects.give(project.id, [])
      await quiet(cell)
      expect(team.view().nodes.t2?.state).toBe('stopped')
      expect(of(model, 'meter')).toHaveLength(1)
    }
  }, 15_000)

  test.each(['same owner', 'new owner'])('a twenty-minute absence resumes both checks on a device event (%s)', async mode => {
    const receipt = randomUUID()
    const { cell, a, pod, root, id, dirs, project, ask, model } = await study({
      lead: g => g.head === 'from the person' ? [assign('early', 'collect'), assign('late', 'collect'), words('')] : [words('noted')],
      member: (_, name, asked) => [bash(`echo submitted >> ${name}.log`),
        call('wait', { seconds: name === 'early' ? 60 : 1080, job: name }),
        ...(answers(asked).some(s => s.includes('status unknown')) ? [words('unknown')]
          : [call('read', { path: 'receipt' }), words(answers(asked).some(s => s.includes(receipt)) ? 'verified' : 'missing')])],
    }, ['lab'], { sweep: 80 })
    const team = await cell.projects.team(project.id)
    for (const name of ['early', 'late']) await team.enroll(name, 'Measure', 'lab')
    const folder = team.where('late')!.folder
    await ask('start')
    await expect.poll(() => Object.values(team.view().nodes).filter(n => n.checkpoint)).toHaveLength(2)
    const db = Devices.open(join(root, 'devices', 'devices.sqlite'), () => 0)
    const device = db.get(id, 'lab')!.id
    const now = Date.now
    let minutes = 0
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + minutes * 60_000)
    try {
      db.absent(device, 'pod')
      await a.close()
      // Both checks are overdue, one by more than the former five minute limit.
      minutes = 19
      const waiting = pod('pod-a')
      await expect.poll(() => waiting.loaded(id)?.busy, { timeout: 4000 }).toBe(true)
      const mid = await waiting.loaded(id)!.projects.team(project.id)
      await expect.poll(() => Object.values(mid.view().nodes).filter(n => n.checkpoint?.reconnectUntil)).toHaveLength(2)
      for (const { checkpoint } of Object.values(mid.view().nodes)) {
        if (checkpoint) expect(checkpoint.reconnectUntil).toBe(checkpoint.until + 24 * 3600_000)
      }
      expect(of(model, 'early')).toHaveLength(2)
      expect(of(model, 'late')).toHaveLength(2)
      if (mode === 'new owner') await waiting.close()
      writeFileSync(join(folder, 'receipt'), receipt)
      minutes = 20
      db.present(device, 'other-pod', { system: 'linux-x64', host: 'lab', folder: dirs.lab!, version: 'test' })
      const recovered = mode === 'new owner' ? pod('pod-a') : waiting
      await expect.poll(() => recovered.loaded(id)?.busy, { timeout: 4000 }).toBe(false)
      const lines = await chat(recovered.loaded(id)!, project.id)
      expect(lines).toContain('t2 early => lead: verified')
      expect(lines).toContain('t3 late => lead: verified')
      for (const name of ['early', 'late']) expect(readFileSync(join(folder, name + '.log'), 'utf8')).toBe('submitted\n')
      await recovered.close()
    } finally { clock.mockRestore(); db.close() }
  }, 15_000)

  test('a standalone service resumes unattended work after its deadline with no page or new message', async () => {
    const receipt = randomUUID()
    const { cell, project, ask, a, id, pod } = await study({
      lead: (g) => g.head === 'from the person' ? [member('station'), assign('station', 'submit'), words('')] : [words(g.text.includes(receipt) ? 'verified' : 'missing')],
      member: (_, _name, asked) => [bash('echo once >> submits'), call('wait', { job: 'run-9', seconds: 1 }),
        call('read', { path: 'receipt' }), words(answers(asked).find(s => s.includes(receipt)) ?? 'unknown')],
    }, [], { sweep: 100, peers: [] })
    const team = await cell.projects.team(project.id)
    await ask('start')
    await expect.poll(() => team.view().nodes.t2?.checkpoint?.job).toBe('run-9')
    await a.close()
    writeFileSync(join(project.folder, 'receipt'), receipt)
    await new Promise(resolve => setTimeout(resolve, 1100))
    const outside = pod('unrelated')
    const restarted = pod('pod-a')
    await expect.poll(() => restarted.loaded(id)?.busy, { timeout: 3500 }).toBe(false)
    expect(outside.loaded(id)).toBeUndefined()
    const resumed = restarted.loaded(id)!
    expect((await chat(resumed, project.id)).at(-1)).toBe('lead: verified')
    expect(readFileSync(join(project.folder, 'submits'), 'utf8')).toBe('once\n')
    expect((await tree(resumed, project.id))).toHaveLength(2)
  }, 12_000)

  test('only an explicit retry follows the last recorded job across an interrupted check and concurrent claim', async () => {
    const { cell, project, ask, model } = await study({
      lead: g => g.head !== 'from the person' ? [words('ok')] : g.text === 'start' ? [assign('station', 'submit'), words('')]
        : g.text === 'check' ? [call('assign', { to: 'checker', task: 'check', retryOf: 't2' }),
          call('assign', { to: 'other', task: 'also check', retryOf: 't2' }), words('')]
        : [call('assign', { to: 'backup', task: 'recover', retryOf: 't4' }), assign('peer', 'separate', 't2'), words('')],
      member: (_, name) => name === 'station' ? [call('wait', { job: 'queue-17', seconds: 600 }), words('unexpected')]
        : name === 'checker' ? [call('wait', { seconds: 600 }), words('unexpected')] : [words('done')],
    })
    const team = await cell.projects.team(project.id)
    for (const name of ['station', 'checker', 'other', 'backup', 'peer']) await team.enroll(name, 'Worker')
    await ask('start')
    await expect.poll(() => team.view().nodes.t2?.checkpoint?.job).toBe('queue-17')
    await team.stopMember('station')
    await quiet(cell)
    await ask('check')
    await expect.poll(() => team.view().nodes.t3?.state).toBe('answered')
    await team.stopMember('checker')
    await quiet(cell)
    await ask('recover')
    await quiet(cell)
    expect(of(model, 'backup')[0]!.lines.join(' ')).toContain('queue-17')
    expect(of(model, 'peer')[0]!.lines.join(' ')).not.toContain('queue-17')
    expect(of(model, 'other')).toHaveLength(0)
    expect(Object.values(team.view().nodes).filter(n => n.retryOf === 't2')).toHaveLength(1)
  })

  test('takeover recovers an external job reference, selective stop and retry leave a sibling intact', async () => {
    const { a, pod, cell, project, ask, id } = await study({
      lead: g => g.head !== 'from the person' ? [words('Seen.')] : g.text === 'start'
        ? [member('long'), member('short'), assign('long', 'submit'), assign('short', 'other'), words('')]
        : [call('assign', { to: 'long', task: 'check status only', retryOf: 't2' }), words('')],
      member: g => g.text === 'submit' ? [bash('echo submitted >> job.log'), call('wait', { seconds: 120, job: 'q-400' }), words('pending')]
        : g.text === 'other' ? [call('wait', { seconds: 2, job: 'q-401' }), words('other succeeded')] : [words('verified job q-400')],
    })
    const first = await cell.projects.team(project.id)
    await ask('start')
    await expect.poll(() => first.view().nodes.t2?.checkpoint?.job).toBe('q-400')
    await expect.poll(() => first.view().nodes.t3?.checkpoint?.job).toBe('q-401')
    await a.close()
    const next = await pod('pod-b').cell(id), team = await next.projects.team(project.id)
    expect(team.view().nodes.t2?.checkpoint?.job).toBe('q-400')
    await team.stopMember('long')
    await quiet(next)
    expect(team.view().nodes.t2?.state).toBe('stopped')
    expect(team.view().nodes.t3?.state).toBe('answered')
    await asks(next, project.id)('verify')
    await quiet(next)
    expect(Object.values(team.view().nodes).find(n => n.retryOf === 't2')).toMatchObject({ state: 'answered', to: 'long' })
    expect(readFileSync(join(project.folder, 'job.log'), 'utf8')).toBe('submitted\n')
  }, 25_000)

  test('a second question can revisit an earlier branch without giving it the new answer', async () => {
    const { cell, project, ask } = await study({
      lead: g => g.head !== 'from the person' ? [words('Summary ' + g.text)]
        : g.text === 'first' ? [member('reader'), assign('reader', 'first'), words('')]
        : [assign('reader', 'again', 't2'), words('')],
      member: g => [words('checked ' + g.text)],
    })
    await ask('first')
    await quiet(cell)
    await ask('next')
    await quiet(cell)
    const team = await cell.projects.team(project.id)
    const summaries = (await team.lines()).lines.filter(l => l.type === 'say')
    expect(summaries).toMatchObject([{ node: 't1', text: 'Summary checked first' }, { node: 't3', text: 'Summary checked again' }])
    expect(team.view().nodes).toMatchObject({
      t1: { reports: [{ line: summaries[0]!.id }] }, t3: { reports: [{ line: summaries[1]!.id }] },
      t4: { origin: 't3', under: 't2' },
    })
  })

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
    expect(existsSync(join(dirs.other!, 'projects', project.id))).toBe(false)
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

  test.each(['write', 'bash'])('revocation withdraws a waiting %s without transferring its approval to a later grant', async tool => {
    let target = ''
    const { cell, project, ask, dirs } = await study({
      member: () => [tool === 'bash' ? bash(`echo outside > ${target}`)
        : call('write', { path: target, content: 'outside' }), words('finished')],
    }, ['lab'])
    target = join(dirs.lab!, '..', 'external.txt')
    writeFileSync(join(project.folder, 'input.txt'), 'input')
    const team = await cell.projects.team(project.id), key = session(project.id)
    await team.enroll('worker', 'Prepare evidence', 'lab')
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
    const team = await cell.projects.team(project.id)
    const reply = (await team.lines()).lines.at(-1)!
    expect(reply).toMatchObject({ type: 'say', node: 't1' })
    expect(team.view().nodes).toMatchObject({ t1: { reports: [{ at: reply.at, line: reply.id }] }, t2: { origin: 't1' }, t3: { origin: 't1' } })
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
    expect(lead(model)[0]!.tools.sort()).toEqual(['assign', 'document', 'evidence', 'history_read', 'history_search', 'list', 'member', 'read', 'stop'])
    expect(of(model, 'counter')[0]!.system).toContain('The other members:\n- checker (on cloud): You are the team\'s checker.')
    expect(of(model, 'counter')[0]!.tools).toEqual(expect.arrayContaining(['read', 'write', 'edit', 'bash', 'ask', 'wait', 'deliver', 'history_read', 'history_search']))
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
    expect(lines).toContain('t3 asker => lead: heard: No separate reply. Shared final report (the question may be unresolved):\ntwo metres, and done')
    expect((await cell.projects.team(project.id)).view().nodes.t4?.replyKind).toBe('combined')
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

  test.each(['once', 'deny'] as const)('only the resident member writes, with permission outside the project (%s)', async choice => {
    let target = ''
    const send = (target: string) => call('write', { path: target, content: 'evidence' })
    const { cell, dirs, project, ask, model } = await study({
      lead: given => given.head === 'from the person' ? [member('writer', 'Prepare proof.', 'lab'), assign('writer', 'prepare the proof'), words('')] : [words('Seen.')],
      member: () => [send('inside.txt'), send(target), words('Finished.')],
    }, ['lab'])
    target = join(dirs.lab!, '..', 'external-copy.txt')
    writeFileSync(join(project.folder, 'proof.txt'), 'evidence')
    const key = session(project.id)
    await ask('Copy the proof.')
    await expect.poll(() => cell.permits.asks(key).length > 0 || existsSync(target)).toBe(true)
    expect(readFileSync(join(dirs.lab!, 'projects', project.id, 'inside.txt'), 'utf8')).toBe('evidence')
    expect(existsSync(target)).toBe(false)
    const [request] = cell.permits.asks(key)
    expect(of(model, 'writer')[0]!.tools).not.toContain('copy')
    expect(request).toMatchObject({ agent: 'writer', machine: 'lab', tool: 'write', detail: target })
    await cell.permits.decide(key, request!.id, choice)
    await quiet(cell)
    expect(cell.permits.asks(key)).toEqual([])
    expect(existsSync(target)).toBe(choice === 'once')
    if (choice === 'once') expect(readFileSync(target, 'utf8')).toBe('evidence')
  }, 20_000)

  test('a late always decision cannot execute the write or grant its folder before timeout dispatch', async () => {
    let target = ''
    const { a, pod, id, cell, dirs, project, ask, model } = await study({
      lead: g => g.head === 'from the person' ? [member('writer', 'Measure', 'lab'), assign('writer', 'record'), words('')] : [words('Seen.')],
      member: () => [bash(`echo late >> ${target}`), words('reported')],
    }, ['lab'])
    target = join(dirs.lab!, '..', 'expired.log')
    const key = session(project.id)
    await ask('start')
    await expect.poll(() => cell.permits.asks(key)).toHaveLength(1)
    const approval = cell.permits.asks(key)[0]!
    const now = Date.now
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 25 * 3600_000)
    try {
      await expect(cell.permits.decide(key, approval.id, 'always')).rejects.toThrow(/过期/)
      await a.close()
      const next = await pod('late').cell(id)
      await quiet(next)
      expect(next.permits.asks(key)).toHaveLength(0)
      expect(next.permits.access('lab').folders).toEqual([])
      expect(answers(of(model, 'writer').at(-1)!).join(' ')).toContain('did not answer within a day')
      expect(existsSync(target)).toBe(false)
    } finally { clock.mockRestore() }
  })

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

  test('a member works on a machine the person gave the project, asks before it writes outside of the project\'s folder there, and delivers the result for the lead', async () => {
    const script: Script = {
      lead: (given) => (given.head === 'from the person' ? [member('far', 'Works far away.', 'other'), member('analyst', 'Analyses the runs.', 'lab'), assign('analyst', 'count the runs'), words('')]
        : [call('evidence', {}), words(`Concluded: ${given.text}`)]),
      member: (_given, _name, asked) => [bash('ls ../../raw | wc -l | tr -d " " > count.txt'), bash(`echo note > ${asked.system.match(/You work on lab:(\S+)\./)![1]!.replace(/\/lab\/projects\/[^/]+$/, '')}/note.txt`),
        call('deliver', { path: 'count.txt', method: 'Count input files' }), words('one run')],
    }
    const { model, a, cell, dirs, project, ask } = await study(script, ['lab', 'other'])
    cell.projects.give(project.id, ['lab'])
    expect(() => cell.projects.give(project.id, ['nope'])).toThrow('nope')
    expect(() => cell.projects.give(project.id, ['cloud'])).toThrow('cloud')
    const there = join(dirs.lab!, 'projects', project.id)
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
    const team = await cell.projects.team(project.id)
    expect(team.view().evidence, JSON.stringify(answers(of(model, 'analyst').at(-1)!))).toHaveLength(1)
    const file = team.view().evidence[0]!
    expect(readFileSync((await team.result(file.id)).path, 'utf8')).toBe('1\n')
    // A machine the project was not given is none of its: no member is placed there, and nothing copied.
    expect(answers(lead(model)[2]!)[0]).toBe('The project has no machine other: it has cloud, lab. The person gives a project its machines on the project\'s page.')
    expect(answers(lead(model).at(-1)!).at(-1)).toContain(file.id)
    expect(of(model, 'analyst')[0]!.system).toContain(`- cloud:${project.folder}`)
    expect(existsSync(join(dirs.other!, 'projects'))).toBe(false)
    expect((await chat(cell, project.id)).slice(1, 2)).toEqual(['analyst joined by lead on lab'])
    expect(a.reported).toEqual([])
  }, 60_000)

  test('the files the person sends in a project\'s chat are put where whoever it is for works; a project that is removed is gone with all of it', async () => {
    const script: Script = { lead: (given) => [call('document', { base: given.text.startsWith('read this') ? 0 : 1, text: `# Goal\n${given.text.split('\n')[0]}` }), words('Read it.')] }
    const { model, a, cell, project, ask } = await study(script)
    async function* bytes(text: string) { yield Buffer.from(text) }
    const notes = await cell.uploads.add('notes.txt', bytes('some notes'))
    const message = { id: 'm1', text: 'read this', files: [notes.id] }
    expect([await cell.projects.say(project.id, message), await cell.projects.say(project.id, message)]).toEqual(['t1', 't1'])
    await quiet(cell)
    const [, path] = /- notes\.txt: (\S+)/.exec(lead(model)[0]!.lines[0]!)!
    expect(lead(model)[0]!.lines[0]).toContain('read this\n\nThe person sent a file with this, now on cloud:\n- notes.txt: ')
    expect(readFileSync(path!, 'utf8')).toBe('some notes')
    const team = await cell.projects.team(project.id)
    const [evidence] = team.view().evidence
    expect(evidence).toMatchObject({ name: 'notes.txt', version: 1, author: 'person', task: 't1' })
    writeFileSync(path!, 'edited')
    expect(readFileSync((await team.result(evidence!.id)).path, 'utf8')).toBe('some notes')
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

  test('a running task keeps its protocol, queued work returns to the lead on revision, and current restrictions apply', async () => {
    const { cell, model, project, ask } = await study({
      lead: g => g.head === 'from the person'
        ? [member('station'), assign('station', 'in progress'), assign('station', 'in queue'), words('')]
        : [words('seen')],
      member: g => g.text === 'in progress'
        ? [call('wait', { seconds: 2, job: 'q1' }), call('write', { path: 'result', content: 'sample' }),
          call('deliver', { path: 'result', method: 'observed' }), words('done')]
        : [words('should not start')],
    })
    const team = await cell.projects.team(project.id)
    cell.projects.describe(project.id, 'original', 0, 'OLD_RULE')
    await ask('start')
    await expect.poll(() => team.view().nodes.t3?.state).toBe('working')
    await expect.poll(() => team.view().nodes.t2?.checkpoint?.job).toBe('q1')
    await cell.projects.describe(project.id, 'RETAINED_CLAIM', 1, 'NEW_RULE', true)
    await quiet(cell)
    const last = of(model, 'station').at(-1)!
    expect(last.system).toContain('OLD_RULE')
    expect(last.system).not.toMatch(/NEW_RULE|RETAINED_CLAIM/)
    expect(last.system).toContain('local references only')
    expect(team.view().evidence[0]).toMatchObject({ task: 't2', protocol: 1 })
    expect(team.view().nodes.t3).toMatchObject({ state: 'stopped', reason: expect.stringContaining('口径') })
    expect(lead(model).at(-1)!.system).toMatch(/status: open/)
    expect(lead(model).at(-1)!.system).toContain('NEW_RULE')
    expect(lead(model).flatMap(it => it.lines).join(' ')).toContain('Reconsider t3')
  }, 15_000)

  test.each([false, true])('an interruption keeps its own outputs and checkpoints (revised protocol %s)', async changed => {
    const { cell, project, ask, model, a, pod, id } = await study({
      lead: g => g.head === 'from the person' ? [assign('lab1', 'A'), words('')] : [words('seen')],
      member: g => g.head === 'task from the lead' ? [call('wait', { seconds: 3600, job: 'job-A' }), words('not reached')]
        : [call('write', { path: 'data', content: 'B' }),
          call('deliver', { path: 'data', method: 'ambiguous' }),
          call('wait', { seconds: 1, job: 'ambiguous' }),
          call('deliver', { path: 'data', method: 'wrong', request: 't1' }),
          call('wait', { seconds: 1, job: 'job-B', request: g.id }),
          call('deliver', { path: 'data', method: 'B', request: g.id }),
          call('answer', { request: g.id, text: 'B ready' }),
          call('write', { path: 'data', content: 'A' }),
          call('deliver', { path: 'data', method: 'A' }), words('finished A')],
    })
    const team = await cell.projects.team(project.id)
    await team.enroll('lab1', 'Analyze')
    cell.projects.describe(project.id, '', 0, 'old-scope')
    await ask('go')
    await expect.poll(() => team.view().nodes.t2?.checkpoint?.job).toBe('job-A')
    if (changed) await cell.projects.describe(project.id, '', 1, 'new-scope')
    await ask('B', 'lab1')
    await quiet(cell)
    const trace = of(model, 'lab1')
    expect(answers(trace.at(-1)!).slice(2, 5).every(it => it.includes('request'))).toBe(true)
    if (changed) expect(trace.find(m => m.lines.at(-1)?.includes('from the person'))!.system).toContain('new-scope')
    await a.close()
    const reopened = await (await pod('second').cell(id)).projects.team(project.id)
    expect(reopened.view().nodes.t2?.checkpoint?.job).toBe('job-A')
    expect(reopened.view().nodes.t3?.checkpoint?.job).toBe('job-B')
    const results = reopened.view().evidence
    expect(results).toMatchObject([{ task: 't3', method: 'B', protocol: changed ? 2 : 1 }, { task: 't2', method: 'A', protocol: 1 }])
    for (const e of results) expect(readFileSync((await reopened.result(e.id)).path, 'utf8')).toBe(e.method)
  }, 15_000)

  test('the historic task resolves its actual conversation even after replacement by name', async () => {
    const { cell, project, ask, a, pod, id } = await study({ member: g => [words('response to ' + g.text)] }, ['lab'])
    const team = await cell.projects.team(project.id)
    await team.enroll('reader', 'old job', 'lab')
    await ask('MATERIAL_ALPHA', 'reader')
    await quiet(cell)
    await team.enroll('reader', 'new location', 'cloud')
    expect(team.view().nodes.t1?.machine).toBe('lab')
    await team.dismiss('reader')
    await team.enroll('reader', 'replacement', 'cloud')
    await ask('MATERIAL_BETA', 'reader')
    await quiet(cell)
    await a.close()
    const reopened = await (await pod('second').cell(id)).projects.team(project.id)
    const old = JSON.stringify(await reopened.transcript('@t1', {}))
    expect(old).toContain('MATERIAL_ALPHA')
    expect(old).not.toContain('MATERIAL_BETA')
    expect(await reopened.transcript('@t89', {})).toBeUndefined()
  })

  test('withdrawal interrupts the last station and reports its outcome to the lead just once', async () => {
    const { cell, project, model, ask } = await study({
      lead: g => g.head === 'from the person' ? [assign('station', 'measure'), words('')] : [words('partial')],
      member: () => [call('wait', { seconds: 3600, job: 'job-25' }), words('done')],
    }, ['lab'])
    const team = await cell.projects.team(project.id)
    await team.enroll('station', 'Measurements', 'lab')
    await ask('go')
    await expect.poll(() => team.view().nodes.t2?.checkpoint?.job).toBe('job-25')
    await expect.poll(() => team.view().nodes.t1?.state).toBe('answered')
    const calls = lead(model).length
    await cell.projects.give(project.id, [])
    await quiet(cell)
    expect(lead(model).length).toBe(calls + 1)
    expect(lead(model).at(-1)!.lines.at(-1)).toContain('t2')
    expect(lead(model).at(-1)!.lines.at(-1)).toContain('job-25')
    expect(team.view().nodes.t2).toMatchObject({ state: 'stopped', reason: expect.stringContaining('授权') })
    expect((await chat(cell, project.id)).at(-1)).toBe('lead: partial')
  })

  test('a stopped task is inspectable by its lead and an explicit retry carries the job across restart', async () => {
    const { cell, project, ask, model, a, id, pod } = await study({
      lead: g => g.head !== 'from the person' ? [words('ok')] : g.text === 'start' ? [assign('station', 'work'), words('')]
        : [call('history_read', { task: 't2' }), call('assign', { to: 'backup', task: 'Check prior job', retryOf: 't2' }), words('')],
      member: (_, name) => name === 'station' ? [call('wait', { seconds: 3600, job: 'job-7801' }), words('not reached')] : [words('checking')],
    })
    const team = await cell.projects.team(project.id)
    await team.enroll('station', 'Worker')
    await team.enroll('backup', 'Worker')
    await ask('start')
    await expect.poll(() => team.view().nodes.t2?.checkpoint?.job).toBe('job-7801')
    await expect.poll(() => team.view().nodes.t1?.state).toBe('answered')
    await team.stopMember('station')
    await quiet(cell)
    await a.close()
    const next = await pod('restart').cell(id)
    await asks(next, project.id)('verify t2')
    await quiet(next)
    expect((await next.projects.team(project.id)).view().nodes.t4?.retryOf).toBe('t2')
    expect(answers(lead(model).at(-1)!).join(' ')).toContain('job-7801')
    expect(of(model, 'backup')[0]!.lines.join(' ')).toContain('job-7801')
  })

  test('unused helpers retire at the end of the lead turn, including after refused inputs', async () => {
    const helper = call('member', { name: 'peer', brief: 'Verify.', once: true })
    const { cell, project, a, id, pod, ask } = await study({
      lead: g => g.head !== 'from the person' ? [words('ok')] : [helper,
        call('assign', { to: 'peer', task: 'Check', files: ['unknown'] }),
        ...(g.text === 'fix' ? [assign('peer', 'repaired')] : []), words('')],
      member: () => [words('checked')],
    })
    await ask('fail')
    await quiet(cell)
    await a.close()
    const reopened = await pod('b').cell(id), team = await reopened.projects.team(project.id)
    expect(team.view().members).toEqual([])
    await asks(reopened, project.id)('fix')
    await quiet(reopened)
    expect(team.view().nodes.t3?.state).toBe('answered')
    expect(team.view().members).toEqual([])
    expect(await team.transcript('@t3', {})).toBeDefined()
  })

  test('reversed deliveries, peer questions and same-name files use the selected request', async () => {
    const { cell, project, ask, model } = await study({
      lead: g => g.head === 'from the person' ? [assign('analyst', 'first'), words('')] : [words('ok')],
      member: (g, name) => name === 'peer' ? [words('degrees')]
        : g.head === 'task from the lead' ? [call('wait', { seconds: 600, job: 'x' }), words('not reached')]
        : [call('ask', { to: 'peer', question: 'unit?' }), call('ask', { request: g.id, to: 'peer', question: 'unit?' }),
          call('write', { path: 'same', content: 'A' }), call('deliver', { request: 't2', path: 'same', method: 'first' }),
          call('write', { path: 'same', content: 'B' }), call('deliver', { request: g.id, path: 'same', method: 'second' }),
          call('answer', { request: g.id, text: 'second ready' }), words('done')],
    })
    const team = await cell.projects.team(project.id)
    await team.enroll('analyst', 'Analyze')
    await team.enroll('peer', 'Know units')
    await ask('start')
    await expect.poll(() => team.view().nodes.t2?.checkpoint?.job).toBe('x')
    await cell.projects.describe(project.id, '', 0, 'new conditions')
    await ask('second', 'analyst')
    await quiet(cell)
    expect(answers(of(model, 'analyst').at(-1)!)[1]).toContain('Specify request')
    expect(team.view().nodes.t4).toMatchObject({ under: 't3', protocol: 1 })
    expect(team.view().evidence).toMatchObject([{ task: 't2', protocol: 0 }, { task: 't3', protocol: 1 }])
    expect(await Promise.all(team.view().evidence.map(async e => readFileSync((await team.result(e.id)).path, 'utf8')))).toEqual(['A', 'B'])
  })

  test('withdrawal batches stopped jobs, keeps a sibling running and withholds the old checkpoint after reauthorization', async () => {
    const { cell, project, ask, model } = await study({
      lead: g => g.head !== 'from the person' ? [words('noted')] : g.text === 'go'
        ? [assign('lab1', 'first'), assign('lab1', 'queued'), assign('lab2', 'other'), words('')]
        : g.text === 'retry' ? [call('assign', { to: 'new', task: 'check', retryOf: 't2' }), words('')]
        : [call('assign', { to: 'backup', task: 'recover', retryOf: 't6' }), words('')],
      member: (_, name) => name === 'lab1' ? [call('wait', { seconds: 3600, job: 'private-job-id' })]
        : name === 'lab2' ? [call('wait', { seconds: 1, job: 'other' }), words('other done')] : [words('unknown')],
    }, ['lab'])
    const team = await cell.projects.team(project.id)
    await team.enroll('lab1', 'Observe', 'lab')
    await team.enroll('lab2', 'Observe')
    await ask('go')
    await expect.poll(() => team.view().nodes.t2?.checkpoint?.job).toBe('private-job-id')
    await expect.poll(() => team.view().nodes.t4?.checkpoint?.job).toBe('other')
    await cell.projects.give(project.id, [])
    await quiet(cell)
    expect(team.view().nodes).toMatchObject({ t2: { state: 'stopped' }, t3: { state: 'stopped' }, t4: { state: 'answered' } })
    const noticed = lead(model).at(-1)!.lines.filter(it => it.includes('执行设备授权已撤销'))
    expect(noticed).toHaveLength(1)
    expect(noticed[0]).toContain('t3')
    await cell.projects.give(project.id, ['lab'])
    await team.enroll('new', 'Check', 'lab')
    await ask('retry')
    await quiet(cell)
    expect(of(model, 'new')[0]!.lines[0]).toContain('unavailable under current access')
    expect(of(model, 'new')[0]!.lines.join(' ')).not.toContain('private-job-id')
    await team.enroll('backup', 'Independent check')
    await ask('recover')
    await quiet(cell)
    expect(of(model, 'backup')[0]!.lines.join(' ')).toContain('unavailable under current access')
    expect(of(model, 'backup')[0]!.lines.join(' ')).not.toContain('private-job-id')
  }, 12_000)
})
