import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { exactEdit } from '../../src/tools/edit.ts'

describe('personal edit preserves text outside the requested regions', () => {
  let root: string, path: string, env: NodeExecutionEnv
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pi-exact-'))
    path = join(root, 'draft')
    env = new NodeExecutionEnv({ cwd: root })
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))
  const tool = exactEdit()
  const edit = (...edits: { oldText: string; newText: string }[]) =>
    tool.execute({ path: 'draft', edits }, { env } as never, BACKGROUND_CONTEXT)

  test('preserves BOM, untouched bytes, local line endings and no final newline, even for reordered edits', async () => {
    const before = '\uFEFF📗  \r\n中文\nA=1\r\nB=2\rC=3\n“draft”　'
    writeFileSync(path, before)
    const response = await edit({ oldText: 'C=3', newText: 'C=4' }, { oldText: '中文\nA=1\nB=2', newText: '中文\nA=5\nB=2' })
    expect(readFileSync(path)).toEqual(Buffer.from(before.replace('A=1', 'A=5').replace('C=3', 'C=4')))
    expect(response.details?.patch).toContain('+C=4')
  })
  test('new lines use the line ending of the edited line', async () => {
    writeFileSync(path, 'a\nb\r\nc')
    await edit({ oldText: 'b', newText: 'two\nthree' })
    expect(readFileSync(path, 'utf8')).toBe('a\ntwo\r\nthree\r\nc')
  })
  test('does not rewrite punctuation or trailing spaces through fuzzy matching', async () => {
    const before = '🔒　“old” note　—  ok   \n'
    writeFileSync(path, before)
    await expect(edit({ oldText: '"old"', newText: 'new' })).rejects.toThrow()
    expect(readFileSync(path, 'utf8')).toBe(before)
    await edit({ oldText: '“old”', newText: '“new”' })
    expect(readFileSync(path, 'utf8')).toBe(before.replace('old', 'new'))
  })
  test('rejects ambiguous, overlapping and missing text without partial writes', async () => {
    writeFileSync(path, 'aaaa tail')
    await expect(edit({ oldText: 'aaa', newText: 'x' })).rejects.toThrow()
    await expect(edit({ oldText: 'tail', newText: 'x' }, { oldText: 'ail', newText: 'y' })).rejects.toThrow()
    await expect(edit({ oldText: 'tail', newText: 'x' }, { oldText: 'absent', newText: 'y' })).rejects.toThrow()
    expect(readFileSync(path, 'utf8')).toBe('aaaa tail')
  })
  test.each([0, 0xff])('refuses binary or invalid UTF-8 (%i)', async byte => {
    const bytes = Buffer.from([byte, 65, 66])
    writeFileSync(path, bytes)
    await expect(edit({ oldText: 'AB', newText: 'CD' })).rejects.toThrow(/UTF-8/)
    expect(readFileSync(path)).toEqual(bytes)
  })
  test('a concurrent external change detected at the write boundary survives', async () => {
    writeFileSync(path, 'a=2\n')
    const read = env.readBinaryFile.bind(env)
    vi.spyOn(env, 'readBinaryFile').mockImplementationOnce(async (file, ctx) => {
      const result = await read(file, ctx)
      writeFileSync(path, 'a=2\nmy new note\n')
      return result
    })
    await expect(edit({ oldText: 'a=2', newText: 'a=4' })).rejects.toThrow(/changed during/)
    expect(readFileSync(path, 'utf8')).toBe('a=2\nmy new note\n')
  })
  test('two non-overlapping edits share the original file queue', async () => {
    writeFileSync(path, 'a=1\r\nb=2\n')
    await Promise.all([edit({ oldText: 'a=1', newText: 'a=3' }), edit({ oldText: 'b=2', newText: 'b=4' })])
    expect(readFileSync(path, 'utf8')).toBe('a=3\r\nb=4\n')
  })
})
