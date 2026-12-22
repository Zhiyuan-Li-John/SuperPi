/**
 * Copies the data directory to a directory of its own under the backup directory, named by the time, and removes the
 * oldest copies beyond those to keep:
 *
 *   node src/backup.ts <data directory> <backup directory> [copies to keep]
 *
 * A database is copied by SQLite itself, as it is at one moment, also while a pod writes to it; the other files are
 * small and written whole. The copies hold people's private keys, so only this user reads them.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'

export function backup(data: string, backups: string, keep = 7, at = new Date()): string {
  const name = at.toISOString().replace(/[-:]/g, '').replace(/\..*/, 'Z')
  const to = join(backups, name)
  mkdirSync(to, { recursive: true, mode: 0o700 })
  const copy = (from: string, into: string) => {
    mkdirSync(into, { recursive: true, mode: 0o700 })
    for (const entry of readdirSync(from)) {
      const source = join(from, entry), target = join(into, entry)
      if (statSync(source).isDirectory()) copy(source, target)
      else if (entry.endsWith('.sqlite')) {
        const db = new DatabaseSync(source, { readOnly: true })
        try {
          db.exec('PRAGMA busy_timeout = 10000')
          db.prepare('VACUUM INTO ?').run(target)
        } finally {
          db.close()
        }
      // A database's log and index belong to the moment they were read at: the copy above has what they hold.
      } else if (!/\.sqlite-(wal|shm|journal)$/.test(entry)) cpSync(source, target, { preserveTimestamps: true })
    }
  }
  copy(data, to)
  const copies = readdirSync(backups).filter((entry) => /^\d{8}T\d{6}Z$/.test(entry)).sort()
  for (const old of copies.slice(0, Math.max(0, copies.length - keep))) rmSync(join(backups, old), { recursive: true, force: true })
  return to
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [data, backups, keep] = process.argv.slice(2)
  if (!data || !backups || !existsSync(data)) {
    console.error('usage: node src/backup.ts <data directory> <backup directory> [copies to keep]')
    process.exit(2)
  }
  console.log(`copied ${data} to ${backup(data, backups, keep ? Number(keep) : 7)}`)
}
