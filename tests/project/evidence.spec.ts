import { expect, test } from 'vitest'
import { impactOf, localSources, type Evidence } from '../../src/project/evidence.ts'
import type { Revision } from '../../src/project/notebook.ts'

const revision: Revision = { version: 4, text: '', protocol: '', protocolVersion: 1, status: 'disputed',
  at: 1, by: 'lead', localOnly: false, basis: ['b'], against: ['a', 'd'] }
const file = (id: string, ...used: string[]): Evidence => ({
  id, used, name: 'out', machine: 'lab', grant: 'first', task: 't1', protocol: 1, size: 1,
  version: 1, path: '/out', method: 'computed', at: 1, author: 'reader',
})

test('an indirect citation survives unordered branching and joins without double counting or crossing a missing link', () => {
  const items = [file('d', 'b', 'c'), file('e', 'missing'), file('c', 'a'), file('b', 'a'), file('a')]
  const impact = impactOf(items, 'a', revision)
  expect(impact).toMatchObject({ revision: 4, cited: 'against', page: [
    { id: 'd', relation: 'indirect', cited: 'against' }, { id: 'c', relation: 'direct' }, { id: 'b', relation: 'direct', cited: 'basis' },
  ] })
  expect(impactOf(items.filter(e => e.id !== 'd'), 'a', revision).page).toHaveLength(2)
})

test('a shared source does not assert dependence or silently follow a changed grant', () => {
  const source = { sources: [{ path: 'raw' }] }
  const items = [{ ...file('a'), ...source }, { ...file('b'), ...source }, { ...file('c'), ...source, grant: 'other' }, file('d', 'b')]
  expect(impactOf(items, 'a', revision).page).toMatchObject([{ id: 'b', relation: 'unknown-version' }])
})

test('impact pages retain all references', () => {
  const items = [file('a'), ...Array.from({ length: 25 }, (_, i) => file(String(i), 'a'))]
  const first = impactOf(items, 'a', revision), second = impactOf(items, 'a', revision, first.next)
  const last = impactOf(items, 'a', revision, second.next)
  expect(last.next).toBeUndefined()
  expect([...first.page, ...second.page, ...last.page].map(e => e.id)).toEqual(items.slice(1).map(e => e.id))
})

test('only a matching staged snapshot ID, name, digest and declared use remove a duplicate local source', () => {
  const id = 'a'.repeat(32), sha256 = 'b'.repeat(64), records = { [id]: { ...file(id), sha256 } }
  const copy = { path: id + '/out', sha256 }
  const keep = [
    { path: 'out', sha256 }, { path: 'other/' + copy.path, sha256 }, { path: id + '/changed', sha256 },
    { path: copy.path }, { path: copy.path, sha256: 'd'.repeat(64) },
  ]
  expect(localSources([copy], [], records)).toEqual([copy])
  expect(localSources([copy, { path: 'input-33de5871-2eda-49b4-a12e-9e7905fa20b8/' + copy.path, sha256 }, ...keep],
    [id], records)).toEqual(keep)
})

test('an exact earlier input reported by a revision stays visible without asserting a verified dependency', () => {
  const id = 'a'.repeat(32), sha256 = 'b'.repeat(64)
  const raw = { ...file(id), sha256, machine: 'cloud', at: 2 }
  const path = 'input-33de5871-2eda-49b4-a12e-9e7905fa20b8/' + id + '/out'
  const report = { ...file('report'), at: 3, sources: [{ path, sha256 }] }
  const inputs = [raw, report, file('later', 'report'), { ...report, id: 'declared', used: [id] }]
  expect(impactOf(inputs, id, revision).page).toMatchObject([
    { id: 'report', relation: 'reported-copy' }, { id: 'declared', relation: 'direct' },
  ])
  expect(report.used).toEqual([])
  expect(() => impactOf(inputs.slice(1), id, revision)).toThrow()
  for (const source of [{ path }, { path, sha256: 'c'.repeat(64) }, { path: 'out', sha256 },
    { path: path.replace(id, 'f'.repeat(32)), sha256 }, { path: path + '.bak', sha256 },
    { path: 'other/' + path, sha256 }, { path: path.replace('input-', 'backup-'), sha256 }]) {
    expect(impactOf([raw, { ...report, sources: [source] }], id, revision).page).toEqual([])
  }
  expect(impactOf([raw, { ...report, at: 1 }], id, revision).page).toEqual([])
})
