import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { STATUS_CODES, type IncomingMessage } from 'node:http';
import { Duplex } from 'node:stream';
import { createServer, type Server, type TLSSocket } from 'node:tls';
import { packagedDaemon } from '@earendil-works/pi-env';
import { createWebSocketStream, WebSocketServer } from 'ws';
import { fingerprintOf, type Identity } from './identity.ts';
import { type Devices, NotAdmitted } from './store.ts';

const HELLO = 1;
const WELCOME = 2;
const REFUSED = 3;
const DAEMON = 4;
const OPEN = 5;
const DATA = 6;
const CLOSE = 7;
const PING = 8;
const PONG = 9;

const HEAD = 9;
const MAX_FRAME = 1 << 20;
const CHUNK = 64 << 10;
const SILENCE = 45_000;
const GREETING = 15_000;
const MAX_GREETING = 512;

export const DEVICE_PATH = '/device/connect';
export const PEER_PATH = '/device/peer';
export const SYSTEMS = ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64', 'windows-x64', 'windows-arm64'] as const;

const frame = (kind: number, stream: number, payload: Uint8Array = Buffer.alloc(0)): Buffer => {
  const head = Buffer.alloc(HEAD);
  head[0] = kind;
  head.writeUInt32BE(stream, 1);
  head.writeUInt32BE(payload.length, 5);
  return Buffer.concat([head, payload]);
};

function frames(
  socket: TLSSocket,
  take: (kind: number, stream: number, payload: Buffer) => void,
  report?: (error: unknown) => void,
): void {
  let held: Buffer = Buffer.alloc(0);
  socket.on('data', (data: Buffer) => {
    held = held.length ? Buffer.concat([held, data]) : data;
    while (held.length >= HEAD && !socket.destroyed) {
      const size = held.readUInt32BE(5);
      if (size > MAX_FRAME) return void socket.destroy();
      if (held.length < HEAD + size) return;
      const kind = held[0]!;
      const stream = held.readUInt32BE(1);
      const payload = held.subarray(HEAD, HEAD + size);
      held = held.subarray(HEAD + size);
      try {
        take(kind, stream, payload);
      } catch (error) {
        report?.(error);
        socket.destroy();
      }
    }
  });
}

class Link {
  readonly socket: TLSSocket;
  readonly #streams = new Map<number, Duplex>();
  #next = 1;

  constructor(socket: TLSSocket) {
    this.socket = socket;
  }

  open(args: readonly string[]): Duplex {
    const id = this.#next++;
    const { socket } = this;
    let stopped = false;
    const stop = () => {
      if (!stopped && !socket.destroyed) socket.write(frame(CLOSE, id));
      stopped = true;
    };
    const stream = new Duplex({
      write: (data: Buffer, _encoding, done) => {
        for (let at = 0; at < data.length; at += CHUNK) {
          socket.write(frame(DATA, id, data.subarray(at, at + CHUNK)), at + CHUNK >= data.length ? done : undefined);
        }
        if (!data.length) done();
      },
      final: (done) => {
        stop();
        done();
      },
      read: () => void socket.resume(),
      destroy: (error, done) => {
        stop();
        this.#streams.delete(id);
        socket.resume();
        done(error);
      },
    });
    this.#streams.set(id, stream);
    socket.write(frame(OPEN, id, Buffer.from(JSON.stringify({ args }))));
    return stream;
  }

  take(kind: number, id: number, payload: Buffer): void {
    const stream = this.#streams.get(id);
    if (!stream) return;
    if (kind === DATA && !stream.push(Buffer.from(payload))) this.socket.pause();
    if (kind === CLOSE) {
      this.#streams.delete(id);
      stream.push(null);
    }
  }

  end(): void {
    for (const stream of [...this.#streams.values()]) stream.destroy(new Error('The device disconnected'));
    this.socket.destroy();
  }
}

const decline = (socket: Duplex, status: number) =>
  void socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);

/**
 * WebSocket + inner mTLS 1.3 hub for outbound-connecting external devices (`superpi-device`).
 * Runs directly on the control plane's existing HTTP port via `server.on('upgrade', ...)`.
 */
export class DeviceHub {
  readonly #devices: Server;
  readonly #peers: Server;
  readonly #upgrades = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false });
  readonly #store: Devices;
  readonly #pod: string;
  readonly #report: ((error: unknown) => void) | undefined;
  readonly #onStatus: ((event: { id: string; name: string; online: boolean; firstConnect: boolean }) => void) | undefined;
  readonly #links = new Map<string, Link>();
  readonly #streams = new Set<Duplex>();
  readonly #daemons = new Map<string, { hash: string; bytes: Buffer }>();
  #greeting = 0;

  constructor(options: {
    store: Devices;
    identity: Identity;
    pod: string;
    report?: (error: unknown) => void;
    onStatus?: (event: { id: string; name: string; online: boolean; firstConnect: boolean }) => void;
  }) {
    const { identity } = options;
    this.#store = options.store;
    this.#pod = options.pod;
    this.#report = options.report;
    this.#onStatus = options.onStatus;

    const tlsOpts = {
      key: identity.pem,
      cert: identity.pem,
      requestCert: true,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.3' as const,
      handshakeTimeout: GREETING,
    };
    const accept = (peer: boolean) => (socket: TLSSocket) => {
      socket.on('error', () => socket.destroy());
      const certificate = socket.getPeerCertificate().raw as Buffer | undefined;
      if (!certificate) return void socket.destroy();
      const key = fingerprintOf(certificate);
      if ((key === identity.fingerprint) !== peer) return void socket.destroy();
      try {
        if (peer) this.#peer(socket);
        else this.#device(socket, key);
      } catch (error) {
        options.report?.(error);
        socket.destroy();
      }
    };
    const failed = (_: Error, socket: TLSSocket) => void socket.destroy();
    this.#devices = createServer(tlsOpts, accept(false)).on('tlsClientError', failed);
    this.#peers = createServer(tlsOpts, accept(true)).on('tlsClientError', failed);
  }

  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname;
    const server = path === DEVICE_PATH ? this.#devices : path === PEER_PATH ? this.#peers : undefined;
    if (!server) return false;
    socket.on('error', () => socket.destroy());
    if (request.headers.origin !== undefined) {
      decline(socket, 403);
      return true;
    }
    if (this.#greeting >= MAX_GREETING) {
      decline(socket, 503);
      return true;
    }
    this.#upgrades.handleUpgrade(request, socket, head, (ws) => {
      const stream = createWebSocketStream(ws);
      this.#greeting += 1;
      let counted = true;
      const uncount = () => {
        if (counted) {
          counted = false;
          this.#greeting -= 1;
        }
      };
      const timer = setTimeout(uncount, GREETING);
      this.#streams.add(stream);
      stream.on('error', () => stream.destroy());
      stream.on('close', () => {
        clearTimeout(timer);
        uncount();
        this.#streams.delete(stream);
      });
      ws.once('close', () => stream.destroy());
      server.emit('connection', stream);
    });
    return true;
  }

  disconnect(id: string): void {
    const existing = this.#links.get(id);
    if (existing) {
      this.#links.delete(id);
      existing.end();
    }
    this.#store.absent(id, this.#pod);
  }

  close(): void {
    for (const id of this.#links.keys()) this.#store.absent(id, this.#pod);
    this.#links.clear();
    for (const stream of this.#streams) stream.destroy();
  }

  #daemon(system: string): { hash: string; bytes: Buffer } {
    let daemon = this.#daemons.get(system);
    if (!daemon) {
      const [platform, arch] = system.split('-') as [string, string];
      const bytes = readFileSync(packagedDaemon({ platform, arch } as Parameters<typeof packagedDaemon>[0]));
      daemon = { hash: createHash('sha256').update(bytes).digest('hex'), bytes };
      this.#daemons.set(system, daemon);
    }
    return daemon;
  }

  #device(socket: TLSSocket, key: string): void {
    const store = this.#store;
    const pod = this.#pod;
    let link: Link | undefined;
    let id = '';
    let deviceName = '';
    const refuse = (error: string) => socket.end(frame(REFUSED, 0, Buffer.from(JSON.stringify({ error }))));
    socket.setTimeout(GREETING, () => socket.destroy());
    socket.on('close', () => {
      if (!link) return;
      link.end();
      if (this.#links.get(id) !== link) return;
      this.#links.delete(id);
      store.absent(id, pod);
      this.#onStatus?.({ id, name: deviceName, online: false, firstConnect: false });
    });
    frames(
      socket,
      (kind, stream, payload) => {
        if (link) {
          if (kind !== PING) return link.take(kind, stream, payload);
          if (store.beat(id, pod, key)) socket.write(frame(PONG, 0));
          else socket.destroy();
          return;
        }
        if (kind !== HELLO) return void socket.destroy();
        const text = (value: unknown, most: number): string => (typeof value === 'string' ? value.slice(0, most) : '');
        let hello: Record<string, unknown>;
        try {
          hello = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
        } catch {
          return void socket.destroy();
        }
        const system = `${text(hello.os, 20)}-${text(hello.arch, 20)}`;
        const folder = text(hello.folder, 500);
        const host = text(hello.host, 64).replace(/[^\w.-]/g, '');
        if (!(SYSTEMS as readonly string[]).includes(system)) {
          return void refuse(`这个系统（${system.replace(/[^\w-]/g, '')}）还不支持`);
        }
        if (!folder || /[\u0000-\u001f]/.test(folder)) return void refuse('设备没有报告工作目录');
        const before = store.find(text(hello.device, 64));
        const firstConnect = Boolean(before && !before.folder);
        try {
          const admitted = store.admit(text(hello.device, 64), key, text(hello.code, 200) || undefined);
          id = admitted.id;
          deviceName = admitted.name;
        } catch (error) {
          if (error instanceof NotAdmitted) return void refuse(error.message);
          throw error;
        }
        const daemon = this.#daemon(system);
        const has = hello.daemon === daemon.hash;
        socket.write(
          frame(WELCOME, 0, Buffer.from(JSON.stringify({ daemon: has ? null : { hash: daemon.hash, size: daemon.bytes.length } }))),
        );
        if (!has) {
          for (let at = 0; at < daemon.bytes.length; at += CHUNK) {
            socket.write(frame(DAEMON, 0, daemon.bytes.subarray(at, at + CHUNK)));
          }
        }
        this.#links.get(id)?.end();
        this.#links.set(id, (link = new Link(socket)));
        store.present(id, pod, {
          system,
          host,
          version: text(hello.version, 40).replace(/[^\w.-]/g, ''),
          folder,
        });
        socket.setTimeout(SILENCE, () => socket.destroy());
        this.#onStatus?.({ id, name: deviceName, online: true, firstConnect });
      },
      this.#report,
    );
  }

  #peer(socket: TLSSocket): void {
    let held: Buffer = Buffer.alloc(0);
    const timer = setTimeout(() => socket.destroy(), GREETING);
    const read = (data: Buffer) => {
      held = Buffer.concat([held, data]);
      const end = held.indexOf(10);
      if (end < 0) return void (held.length > 4096 && socket.destroy());
      clearTimeout(timer);
      socket.off('data', read);
      socket.pause();
      let request: { device?: unknown; args?: unknown } | null;
      try {
        request = JSON.parse(held.subarray(0, end).toString('utf8')) as typeof request;
      } catch {
        return void socket.destroy();
      }
      const link = typeof request?.device === 'string' ? this.#links.get(request.device) : undefined;
      const args =
        Array.isArray(request?.args) && request.args.every((arg) => typeof arg === 'string')
          ? (request.args as string[])
          : undefined;
      if (!link || !args) {
        return void socket.end(
          `${JSON.stringify({ error: link ? 'The request names no arguments' : 'The device is not connected' })}\n`,
        );
      }
      socket.write('{}\n');
      const stream = link.open(args);
      const rest = held.subarray(end + 1);
      if (rest.length) stream.write(rest);
      socket.pipe(stream).pipe(socket);
      socket.on('close', () => stream.destroy());
      stream.on('error', () => socket.destroy());
    };
    socket.on('data', read);
    socket.on('close', () => clearTimeout(timer));
  }
}
