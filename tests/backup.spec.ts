import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, test } from 'vitest'
import { backup } from '../src/backup.ts'

describe('backup', () => {
  const dirs: string[] = []
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

  test('a copy holds every database as it is at that moment, also one that is open and written to, and the other files; old copies go', () => {
    const root = mkdtempSync(join(tmpdir(), 'backup-'))
    dirs.push(root)
    const data = join(root, 'data'), backups = join(root, 'backups'), user = join(data, 'user-1')
    mkdirSync(join(user, 'devices'), { recursive: true })
    mkdirSync(join(user, 'tickets', 't1'), { recursive: true })
    writeFileSync(join(user, 'devices', 'mac.md'), 'The lab\'s Mac.', { mode: 0o600 })
    // A database a pod has open, in WAL mode, with rows that are only in its log so far: a ticket's conversations.
    const live = new DatabaseSync(join(user, 'tickets', 't1', 'state.sqlite'))
    live.exec('PRAGMA journal_mode = WAL; CREATE TABLE note (body TEXT); INSERT INTO note VALUES (\'one\'), (\'two\')')
    const first = backup(data, backups, 2, new Date('2026-11-15T03:00:00Z'))
    live.exec('INSERT INTO note VALUES (\'three\')')

    expect(first).toBe(join(backups, '20261115T030000Z'))
    expect(readdirSync(join(first, 'user-1')).sort()).toEqual(['devices', 'tickets'])
    expect(readdirSync(join(first, 'user-1', 'tickets', 't1'))).toEqual(['state.sqlite'])
    expect(readFileSync(join(first, 'user-1', 'devices', 'mac.md'), 'utf8')).toBe('The lab\'s Mac.')
    const copy = new DatabaseSync(join(first, 'user-1', 'tickets', 't1', 'state.sqlite'), { readOnly: true })
    expect(copy.prepare('SELECT body FROM note').all().map((row) => row.body)).toEqual(['one', 'two'])
    expect(copy.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' })
    copy.close()
    expect(statSync(first).mode & 0o777).toBe(0o700)

    // Only the newest copies are kept; what is not a copy is left alone.
    writeFileSync(join(backups, 'README'), 'not a copy')
    backup(data, backups, 2, new Date('2026-11-16T03:00:00Z'))
    backup(data, backups, 2, new Date('2026-11-17T03:00:00Z'))
    expect(readdirSync(backups).sort()).toEqual(['20261116T030000Z', '20261117T030000Z', 'README'])
    live.close()
  })
})
