import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BACKGROUND_CONTEXT as CONTEXT, type Context } from '@earendil-works/chord/context';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import type { FileError, Result } from '@earendil-works/pi-durable/env';
import type { FittedImage } from '@earendil-works/pi-durable/images/fit';
import { joinPath } from './locations.ts';
import type { MachineRegistry } from './machines.ts';

export class UploadError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type Upload = { id: string; name: string; size: number };
export type Delivered = Upload & { machine: string; path: string };

/** Max attachments per user message (5), max bytes per file (100 MB), max delivered files per worker reply (20). */
export const MAX_MESSAGE_FILES = 5;
export const MAX_FILE_BYTES = 100 * 1024 * 1024;
export const MAX_DELIVERED_PER_REPLY = 20;

const MAX_UNSENT_FILES = 20;
const KEEP_UNSENT_MS = 24 * 3600_000;
const KEEP_SENT_MS = 180 * 24 * 3600_000;
const REMOTE_COPIES_DIR = '~/.superpi/uploads';
const COPY_CHUNK_BYTES = 1024 * 1024;
const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;

const IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};

export const imageType = (name: string): string | undefined =>
  IMAGE_MIME[name.slice(name.lastIndexOf('.') + 1).toLowerCase()];

function sanitizeFilename(name: string): string {
  const clean =
    name
      .normalize('NFC')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/[. ]+$/, '')
      .trim() || 'file';
  const dot = clean.lastIndexOf('.');
  const ext = dot > 0 ? clean.slice(dot).slice(0, 20) : '';
  const stem = [...(dot > 0 ? clean.slice(0, dot) : clean)];
  while (Buffer.byteLength(stem.join('') + ext) > 200) stem.pop();
  return stem.join('') + ext;
}

type UploadRow = { id: string; name: string; size: number; sent: number | null };

/**
 * Control-plane bidirectional file store:
 * - Inbound: user message attachments stored on GCP, copied onto whichever execution machine runs
 *   the ticket (`~/.superpi/uploads/<id>/<name>`), with images auto-fitted into `ImageContent`.
 * - Outbound: Worker `deliver(path, machine?)` snapshots pulled from any machine onto GCP, attached
 *   to the Worker's next reply bubble so they stay downloadable even when that machine goes offline.
 */
export class Uploads {
  readonly #db: DatabaseSync;
  readonly #dir: string;
  readonly #machines: MachineRegistry;
  #fitImage: ((bytes: Uint8Array, mime: string) => Promise<FittedImage>) | undefined;
  readonly #placing = new Map<string, Promise<string | undefined>>();
  readonly #inFlightDeliveries = new Map<string, number>();
  #lastTurn = 0;

  constructor(options: {
    dataDir: string;
    machines: MachineRegistry;
    fitImage?: (bytes: Uint8Array, mime: string) => Promise<FittedImage>;
  }) {
    this.#dir = join(options.dataDir, 'uploads');
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    this.#machines = options.machines;
    this.#fitImage = options.fitImage;
    this.#db = new DatabaseSync(join(this.#dir, 'uploads.sqlite'));
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS upload (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        at INTEGER NOT NULL,
        sent INTEGER
      );
      CREATE TABLE IF NOT EXISTS upload_copy (
        id TEXT NOT NULL,
        machine TEXT NOT NULL,
        folder TEXT NOT NULL,
        PRIMARY KEY (id, machine)
      );
      CREATE TABLE IF NOT EXISTS delivery (
        id TEXT PRIMARY KEY,
        ticket TEXT NOT NULL,
        machine TEXT NOT NULL,
        path TEXT NOT NULL,
        message_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_delivery_ticket ON delivery(ticket);
      CREATE INDEX IF NOT EXISTS idx_delivery_msg ON delivery(message_id);
    `);
  }

  setImageFitter(fitImage: (bytes: Uint8Array, mime: string) => Promise<FittedImage>): void {
    this.#fitImage = fitImage;
  }

  close(): void {
    this.#db.close();
  }

  /** Stores an unsent user attachment on GCP before the chat message is submitted. */
  async add(name: string, body: AsyncIterable<Uint8Array>): Promise<Upload> {
    this.#expire();
    const unsent = Number(this.#db.prepare('SELECT count(*) AS n FROM upload WHERE sent IS NULL').get()!.n);
    if (unsent >= MAX_UNSENT_FILES) {
      throw new UploadError(409, '暂存的未发送文件过多，请先发送或移除几个');
    }
    const upload = await this.#keep(name, body);
    this.#db
      .prepare('INSERT INTO upload (id, name, size, at) VALUES (?, ?, ?, ?)')
      .run(upload.id, upload.name, upload.size, Date.now());
    return upload;
  }

  /** Marks uploaded file IDs as attached to a sent user message. */
  claim(ids: readonly string[]): Upload[] {
    if (ids.length > MAX_MESSAGE_FILES) {
      throw new UploadError(400, `一条消息最多附带 ${MAX_MESSAGE_FILES} 个文件`);
    }
    const out: Upload[] = [];
    const now = Date.now();
    for (const id of ids) {
      const row = this.#row(id);
      if (!row || row.sent !== null) {
        throw new UploadError(409, '有附件已失效或已发送，请重新上传');
      }
      this.#db.prepare('UPDATE upload SET sent = ? WHERE id = ?').run(now, id);
      out.push({ id: row.id, name: row.name, size: row.size });
    }
    return out;
  }

  /** Deletes an unsent upload removed by the user in the composer. */
  removeUnsent(id: string): void {
    if (this.#db.prepare('DELETE FROM upload WHERE id = ? AND sent IS NULL').run(id).changes) {
      rmSync(this.#filePath(id), { force: true });
    }
  }

  /** Permanently deletes uploads (e.g. when a ticket is deleted). */
  forget(ids: readonly string[]): void {
    for (const id of ids) {
      this.#db.prepare('DELETE FROM delivery WHERE id = ?').run(id);
      if (this.#db.prepare('DELETE FROM upload WHERE id = ?').run(id).changes) {
        rmSync(this.#filePath(id), { force: true });
      }
    }
  }

  /** Looks up stored file bytes path for HTTP download/preview. */
  file(id: string): Upload & { path: string } {
    const row = this.#row(id);
    const path = this.#filePath(id);
    if (!row || !existsSync(path)) throw new UploadError(404, '这个文件已经不在了');
    return { id: row.id, name: row.name, size: row.size, path };
  }

  // --- Worker `deliver` (outbound snapshots) ---

  turn(): number {
    this.#lastTurn = Math.max(Date.now(), this.#lastTurn + 1);
    return this.#lastTurn;
  }

  pendingCount(ticketId: string): number {
    return Number(
      this.#db.prepare('SELECT count(*) AS n FROM delivery WHERE ticket = ? AND message_id IS NULL').get(ticketId)!.n,
    );
  }

  /**
   * Reads a file from `machine` at `remotePath`, stores an immutable snapshot on GCP,
   * and queues it to be attached to the Worker's next reply message.
   */
  async deliverFromMachine(
    ticketId: string,
    machine: string,
    remotePath: string,
    context: Context = CONTEXT,
  ): Promise<Upload> {
    this.#expire();
    const inFlight = this.#inFlightDeliveries.get(ticketId) ?? 0;
    if (this.pendingCount(ticketId) + inFlight >= MAX_DELIVERED_PER_REPLY) {
      throw new UploadError(400, `Cannot deliver more than ${MAX_DELIVERED_PER_REPLY} files with one reply.`);
    }
    const place = this.#machines.places().find((p) => p.machine === machine);
    if (!place) {
      throw new UploadError(404, `Machine "${machine}" does not exist.`);
    }
    if (!this.#machines.connected(machine)) {
      throw new UploadError(503, `Machine "${machine}" is currently offline.`);
    }
    const env = this.#machines.at({ machine, folder: place.folder });
    const abs = await env.absolutePath(remotePath, context);
    if (!abs.ok) throw new UploadError(400, `Cannot resolve ${remotePath}: ${abs.error.message}`);
    const info = await env.fileInfo(abs.value, context);
    if (!info.ok) throw new UploadError(404, `Cannot access ${remotePath}: ${info.error.message}`);
    if (info.value.kind === 'directory') {
      throw new UploadError(400, `${remotePath} is a directory; deliver accepts files only (archive it first if needed).`);
    }
    if (info.value.size > MAX_FILE_BYTES) {
      throw new UploadError(413, `${remotePath} exceeds the ${MAX_FILE_BYTES / 1024 / 1024} MB limit.`);
    }

    const asked = this.turn();
    this.#inFlightDeliveries.set(ticketId, inFlight + 1);
    try {
      const read = await env.readBinaryFile(abs.value, context);
      if (!read.ok) throw new UploadError(400, `Failed to read ${remotePath}: ${read.error.message}`);
      const name = abs.value.split(/[\\/]/).at(-1) || 'file';
      const upload = await this.#keep(name, (async function* () { yield read.value; })());

      // Deduplicate if the same path was already queued since the worker's last message
      const prev = this.#db
        .prepare('SELECT id FROM delivery WHERE ticket = ? AND machine = ? AND path = ? AND message_id IS NULL')
        .all(ticketId, machine, abs.value)
        .map((r) => String(r.id));
      if (prev.length) this.forget(prev);

      this.#db
        .prepare('INSERT INTO upload (id, name, size, at, sent) VALUES (?, ?, ?, ?, ?)')
        .run(upload.id, upload.name, upload.size, asked, asked);
      this.#db
        .prepare('INSERT INTO delivery (id, ticket, machine, path) VALUES (?, ?, ?, ?)')
        .run(upload.id, ticketId, machine, abs.value);
      return upload;
    } finally {
      this.#inFlightDeliveries.set(ticketId, Math.max(0, (this.#inFlightDeliveries.get(ticketId) ?? 1) - 1));
    }
  }

  /** Binds all pending delivered snapshots for `ticketId` to `messageId` and returns them. */
  bindDelivered(ticketId: string, messageId: string): Upload[] {
    const rows = this.#db
      .prepare(
        'SELECT u.id, u.name, u.size FROM delivery d JOIN upload u ON u.id = d.id WHERE d.ticket = ? AND d.message_id IS NULL ORDER BY u.at ASC',
      )
      .all(ticketId) as UploadRow[];
    if (rows.length) {
      this.#db
        .prepare('UPDATE delivery SET message_id = ? WHERE ticket = ? AND message_id IS NULL')
        .run(messageId, ticketId);
    }
    return rows.map(({ id, name, size }) => ({ id, name, size }));
  }

  /** Lists all delivered files for a ticket (used by `read_ticket`). */
  deliveredForTicket(ticketId: string): Delivered[] {
    const rows = this.#db
      .prepare(
        'SELECT u.id, u.name, u.size, d.machine, d.path FROM delivery d JOIN upload u ON u.id = d.id WHERE d.ticket = ? ORDER BY u.at ASC',
      )
      .all(ticketId) as (UploadRow & { machine: string; path: string })[];
    return rows.map(({ id, name, size, machine, path }) => ({ id, name, size, machine, path }));
  }

  /** Removes all delivered snapshots belonging to a deleted ticket. */
  dropTicket(ticketId: string): void {
    const ids = this.#db
      .prepare('SELECT id FROM delivery WHERE ticket = ?')
      .all(ticketId)
      .map((r) => String(r.id));
    if (ids.length) this.forget(ids);
  }

  // --- Inbound staging onto execution machine + multimodal image content ---

  /**
   * Copies user-attached files onto `machine` under `~/.superpi/uploads/<id>/<name>`,
   * and returns the structured JSON metadata block + fitted `ImageContent` blocks for images.
   */
  async buildWorkerContent(
    files: readonly Upload[],
    machine: string,
    context: Context = CONTEXT,
  ): Promise<(TextContent | ImageContent)[]> {
    if (!files.length) return [];
    const paths = await this.#stageOnMachine(files, machine, context);
    const images: ImageContent[] = [];
    const manifest: Record<string, unknown>[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      const stagedPath = paths[i];
      const fitted = stagedPath ? await this.#fitFileImage(file) : undefined;
      if (fitted?.kind === 'fitted') images.push(fitted.image);
      manifest.push({
        name: file.name,
        size: file.size,
        ...(stagedPath ? { path: stagedPath } : { gone: 'file is no longer stored' }),
        ...(fitted?.kind === 'fitted'
          ? { shown: true, ...(fitted.notes.length ? { note: fitted.notes.join(' ') } : {}) }
          : fitted
            ? { not_shown: fitted.note }
            : {}),
      });
    }
    return [
      {
        type: 'text',
        text: JSON.stringify({
          kind: 'files',
          note: `Files attached by the person. Each is copied onto ${machine} outside your working directory; you may read, move, or copy them as needed. Images marked shown follow in order.`,
          files: manifest,
        }),
      },
      ...images,
    ];
  }

  async #stageOnMachine(
    files: readonly Upload[],
    machine: string,
    context: Context,
  ): Promise<(string | undefined)[]> {
    const start = this.#machines.places().find((p) => p.machine === machine);
    if (!start) throw new Error(`Machine "${machine}" not found for staging uploaded files.`);
    const env = this.#machines.at({ machine, folder: start.folder });
    const must = <T>(r: Result<T, FileError>): T => {
      if (r.ok) return r.value;
      throw new Error(`Failed to stage file on ${machine}: ${r.error.message}`);
    };
    const base = must(await env.absolutePath(REMOTE_COPIES_DIR, context));
    const stageOne = async (file: Upload): Promise<string | undefined> => {
      const folder = joinPath(base, file.id);
      const dest = joinPath(folder, file.name);
      const part = joinPath(folder, '.part');
      if (must(await env.exists(dest, context))) return dest;
      const localPath = this.#filePath(file.id);
      if (!this.#row(file.id) || !existsSync(localPath)) return undefined;
      must(await env.createDir(folder, { recursive: true }, context));
      must(await env.writeFile(part, new Uint8Array(), context));
      for await (const chunk of createReadStream(localPath, { highWaterMark: COPY_CHUNK_BYTES })) {
        must(await env.appendFile(part, chunk as Uint8Array, context));
      }
      must(await env.renameFile(part, dest, context));
      this.#db
        .prepare('INSERT OR REPLACE INTO upload_copy (id, machine, folder) VALUES (?, ?, ?)')
        .run(file.id, machine, folder);
      return dest;
    };
    return Promise.all(
      files.map((file) => {
        const key = `${file.id}\n${machine}`;
        let p = this.#placing.get(key);
        if (!p) {
          p = stageOne(file).finally(() => this.#placing.delete(key));
          this.#placing.set(key, p);
        }
        return p;
      }),
    );
  }

  async #fitFileImage(file: Upload): Promise<FittedImage | undefined> {
    const mime = imageType(file.name);
    if (!mime || !this.#fitImage) return undefined;
    if (file.size > MAX_INLINE_IMAGE_BYTES) {
      return { kind: 'omitted', note: `larger than ${MAX_INLINE_IMAGE_BYTES / 1024 / 1024} MB` };
    }
    try {
      const bytes = await readFile(this.#filePath(file.id));
      return await this.#fitImage(new Uint8Array(bytes), mime);
    } catch (err) {
      return { kind: 'omitted', note: err instanceof Error ? err.message : String(err) };
    }
  }

  async #keep(name: string, body: AsyncIterable<Uint8Array>): Promise<Upload> {
    const id = randomUUID();
    const target = this.#filePath(id);
    const staged = `${target}.part`;
    let size = 0;
    try {
      const fh = await open(staged, 'wx', 0o600);
      try {
        for await (const piece of body) {
          size += piece.length;
          if (size > MAX_FILE_BYTES) {
            throw new UploadError(413, `单个文件不能超过 ${MAX_FILE_BYTES / 1024 / 1024} MB`);
          }
          await fh.write(piece);
        }
      } finally {
        await fh.close();
      }
      renameSync(staged, target);
    } catch (err) {
      rmSync(staged, { force: true });
      throw err;
    }
    return { id, name: sanitizeFilename(name), size };
  }

  #expire(): void {
    const now = Date.now();
    const expired = this.#db
      .prepare('DELETE FROM upload WHERE (sent IS NULL AND at < ?) OR sent < ? RETURNING id')
      .all(now - KEEP_UNSENT_MS, now - KEEP_SENT_MS);
    for (const row of expired) {
      rmSync(this.#filePath(String(row.id)), { force: true });
    }
    if (expired.length) {
      this.#db.prepare('DELETE FROM delivery WHERE id NOT IN (SELECT id FROM upload)').run();
    }
    // Remove orphaned .part files older than 1 hour
    try {
      for (const entry of readdirSync(this.#dir)) {
        if (!entry.endsWith('.part')) continue;
        const p = join(this.#dir, entry);
        if (Date.now() - statSync(p).mtimeMs > 3600_000) rmSync(p, { force: true });
      }
    } catch {
      // ignore
    }
  }

  #row(id: string): UploadRow | undefined {
    return this.#db.prepare('SELECT id, name, size, sent FROM upload WHERE id = ?').get(id) as UploadRow | undefined;
  }

  #filePath(id: string): string {
    return join(this.#dir, id);
  }
}
