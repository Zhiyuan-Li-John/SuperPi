import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** One-time install code validity window: 24 hours. */
export const CODE_MS = 24 * 60 * 60_000;
/** Device liveness window: 3 heartbeats (45s). */
export const ALIVE_MS = 45_000;

export type Device = {
  id: string;
  name: string;
  bound: boolean;
  pod?: string;
  system?: string;
  host?: string;
  version?: string;
  folder?: string;
  created: number;
  seen: number;
};

export class NotAdmitted extends Error {}

const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
const same = (a: string, b: string): boolean => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);

/** SQLite-backed store of bound external devices for single-owner SuperPi. */
export class Devices {
  readonly #db: DatabaseSync;
  readonly #now: () => number;

  static open(path: string, now: () => number = Date.now): Devices {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    return new Devices(new DatabaseSync(path), now);
  }

  private constructor(db: DatabaseSync, now: () => number) {
    this.#db = db;
    this.#now = now;
    db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS device (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        code TEXT,
        expires INTEGER,
        key TEXT,
        pod TEXT,
        seen INTEGER NOT NULL DEFAULT 0,
        system TEXT,
        host TEXT,
        version TEXT,
        folder TEXT,
        created INTEGER NOT NULL
      ) STRICT`);
  }

  close(): void {
    this.#db.close();
  }

  #device(row: Record<string, unknown>): Device {
    const seen = Number(row.seen);
    const pod = this.#now() - seen < ALIVE_MS ? text(row.pod) : undefined;
    const said = Object.fromEntries(
      (['system', 'host', 'version', 'folder'] as const).flatMap((k) => (text(row[k]) ? [[k, text(row[k])]] : [])),
    );
    return {
      id: String(row.id),
      name: String(row.name),
      bound: text(row.key) !== undefined,
      ...(pod ? { pod } : {}),
      ...said,
      created: Number(row.created),
      seen,
    };
  }

  list(): Device[] {
    return this.#db
      .prepare('SELECT * FROM device ORDER BY created, rowid')
      .all()
      .map((row) => this.#device(row));
  }

  get(name: string): Device | undefined {
    const row = this.#db.prepare('SELECT * FROM device WHERE name = ?').get(name);
    return row ? this.#device(row) : undefined;
  }

  find(id: string): Device | undefined {
    const row = this.#db.prepare('SELECT * FROM device WHERE id = ?').get(id);
    return row ? this.#device(row) : undefined;
  }

  add(name: string): Device {
    const id = randomUUID();
    this.#db.prepare('INSERT INTO device (id, name, created) VALUES (?, ?, ?)').run(id, name, this.#now());
    return this.find(id)!;
  }

  remove(name: string): boolean {
    return this.#db.prepare('DELETE FROM device WHERE name = ?').run(name).changes === 1;
  }

  /** Issues a fresh 24h one-time bind code (stored only as SHA-256 hash), invalidating any prior unused code. */
  issue(id: string): string {
    const code = randomBytes(24).toString('base64url');
    if (
      this.#db.prepare('UPDATE device SET code = ?, expires = ? WHERE id = ?').run(hash(code), this.#now() + CODE_MS, id)
        .changes !== 1
    ) {
      throw new NotAdmitted('没有这台设备');
    }
    return code;
  }

  offered(code: string): Device | undefined {
    const row = this.#db
      .prepare('SELECT * FROM device WHERE code = ? AND expires > ?')
      .get(hash(code), this.#now());
    return row ? this.#device(row) : undefined;
  }

  admit(id: string, key: string, code?: string): Device {
    const row = this.#db.prepare('SELECT key, code, expires FROM device WHERE id = ?').get(id);
    if (!row) throw new NotAdmitted('服务器上没有这台设备：它已经被删除，请在页面上重新添加');
    if (text(row.key) === undefined || !same(String(row.key), key)) {
      const fresh =
        code !== undefined &&
        text(row.code) !== undefined &&
        same(hash(code), String(row.code)) &&
        this.#now() < Number(row.expires);
      if (
        !fresh ||
        this.#db
          .prepare('UPDATE device SET key = ?, code = NULL, expires = NULL, pod = NULL WHERE id = ? AND code = ?')
          .run(key, id, String(row.code)).changes !== 1
      ) {
        throw new NotAdmitted(
          text(row.key) === undefined || code
            ? '这次安装命令已经用过或者过期了，请在页面上重新生成'
            : '这台机器的密钥不是设备绑定的那一个，请在页面上重新生成安装命令',
        );
      }
    }
    return this.find(id)!;
  }

  present(id: string, pod: string, said: { system: string; host: string; version: string; folder: string }): void {
    this.#db
      .prepare(
        'UPDATE device SET pod = ?, seen = ?, system = ?, host = ?, version = ?, folder = COALESCE(folder, ?) WHERE id = ?',
      )
      .run(pod, this.#now(), said.system, said.host, said.version, said.folder, id);
  }

  move(id: string, folder: string): void {
    this.#db.prepare('UPDATE device SET folder = ? WHERE id = ?').run(folder, id);
  }

  beat(id: string, pod: string, key: string): boolean {
    return (
      this.#db
        .prepare('UPDATE device SET seen = ? WHERE id = ? AND pod = ? AND key = ?')
        .run(this.#now(), id, pod, key).changes === 1
    );
  }

  absent(id: string, pod: string): void {
    this.#db.prepare('UPDATE device SET pod = NULL WHERE id = ? AND pod = ?').run(id, pod);
  }
}
