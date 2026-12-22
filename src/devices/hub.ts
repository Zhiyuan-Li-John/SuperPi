import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { STATUS_CODES, type IncomingMessage } from 'node:http'
import { Duplex } from 'node:stream'
import { createServer, type Server, type TLSSocket } from 'node:tls'
import { packagedDaemon } from '@earendil-works/pi-env'
import { createWebSocketStream, WebSocketServer } from 'ws'
import { fingerprintOf, type Identity } from './identity.ts'
import { type Devices, NotAdmitted } from './store.ts'

/**
 * What goes over a device's connection: frames of `kind (1 byte) | stream (4 bytes) | length (4 bytes) | payload`,
 * numbers big-endian. A stream is one daemon the service started on the device: its DATA is the daemon's stdin one way
 * and its stdout the other. The device's program (device/link.go) has the same list.
 */
const HELLO = 1, WELCOME = 2, REFUSED = 3, DAEMON = 4, OPEN = 5, DATA = 6, CLOSE = 7, PING = 8, PONG = 9
const HEAD = 9, MAX_FRAME = 1 << 20, CHUNK = 64 << 10
/** Milliseconds a connection may say nothing: a device beats every 15 seconds. */
const SILENCE = 45_000
/** Milliseconds a connection has to say who it is. */
const GREETING = 15_000
/** Connections that came within the last GREETING and are still there: each has either said who it is, or is about to be dropped. */
const MAX_GREETING = 512
/** Where on the page's port devices connect, and where a pod asks the pod that holds a device's connection for a daemon on it. */
export const DEVICE_PATH = '/device/connect', PEER_PATH = '/device/peer'
/** The systems a device's program and pi-env's daemon are both made for. */
export const SYSTEMS = ['linux-x64', 'linux-arm64', 'darwin-arm64', 'darwin-x64', 'windows-x64', 'windows-arm64'] as const

const frame = (kind: number, stream: number, payload: Uint8Array = Buffer.alloc(0)): Buffer => {
  const head = Buffer.alloc(HEAD)
  head[0] = kind
  head.writeUInt32BE(stream, 1)
  head.writeUInt32BE(payload.length, 5)
  return Buffer.concat([head, payload])
}

/** Calls `take` with each frame that arrives; a frame that cannot be one, or that `take` fails on, ends the connection. */
function frames(socket: TLSSocket, take: (kind: number, stream: number, payload: Buffer) => void, report?: (error: unknown) => void): void {
  let held: Buffer = Buffer.alloc(0)
  socket.on('data', (data: Buffer) => {
    held = held.length ? Buffer.concat([held, data]) : data
    while (held.length >= HEAD && !socket.destroyed) {
      const size = held.readUInt32BE(5)
      if (size > MAX_FRAME) return void socket.destroy()
      if (held.length < HEAD + size) return
      const kind = held[0]!, stream = held.readUInt32BE(1), payload = held.subarray(HEAD, HEAD + size)
      held = held.subarray(HEAD + size)
      try {
        take(kind, stream, payload)
      } catch (error) {
        report?.(error)
        socket.destroy()
      }
    }
  })
}

/** A device's connection, with the daemons started over it. */
class Link {
  readonly socket: TLSSocket
  readonly #streams = new Map<number, Duplex>()
  #next = 1

  constructor(socket: TLSSocket) {
    this.socket = socket
  }

  /** Starts a daemon on the device: what is written is its stdin, what is read its stdout; ended or destroyed, the daemon is stopped. */
  open(args: readonly string[]): Duplex {
    const id = this.#next++, { socket } = this
    let stopped = false
    /** Has the device stop the daemon, which answers with the daemon's end. */
    const stop = () => {
      if (!stopped && !socket.destroyed) socket.write(frame(CLOSE, id))
      stopped = true
    }
    const stream = new Duplex({
      write: (data: Buffer, _encoding, done) => {
        for (let at = 0; at < data.length; at += CHUNK) socket.write(frame(DATA, id, data.subarray(at, at + CHUNK)), at + CHUNK >= data.length ? done : undefined)
        if (!data.length) done()
      },
      // Its stdin ended: the daemon stops, and what it still says is read until its end comes.
      final: (done) => (stop(), done()),
      // What the device sends is taken as fast as its slowest reader takes it.
      read: () => void socket.resume(),
      destroy: (error, done) => {
        stop()
        this.#streams.delete(id)
        socket.resume()
        done(error)
      },
    })
    this.#streams.set(id, stream)
    socket.write(frame(OPEN, id, Buffer.from(JSON.stringify({ args }))))
    return stream
  }

  /** What the device sent for a stream. */
  take(kind: number, id: number, payload: Buffer): void {
    const stream = this.#streams.get(id)
    if (!stream) return
    if (kind === DATA && !stream.push(Buffer.from(payload))) this.socket.pause()
    // The daemon ended there: this is the last of it.
    if (kind === CLOSE) {
      this.#streams.delete(id)
      stream.push(null)
    }
  }

  /** The connection ended, and every daemon with it. */
  end(): void {
    for (const stream of [...this.#streams.values()]) stream.destroy(new Error('The device disconnected'))
    this.socket.destroy()
  }
}

/** Answers a request to upgrade with a status, and no upgrade. */
const decline = (socket: Duplex, status: number) => void socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)

/**
 * Where devices connect: two WebSocket paths on the page's port, over which TLS goes from end to end, whatever
 * terminates the outer HTTPS on the way. On DEVICE_PATH a device shows the certificate it made for itself, and is the
 * device whose key that is; on PEER_PATH a client shows the service's own certificate and is the service: a pod asking
 * for a daemon on a device whose connection this pod holds, which it then gets as the rest of that connection.
 */
export class DeviceHub {
  readonly #devices: Server
  readonly #peers: Server
  readonly #upgrades = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME, perMessageDeflate: false })
  readonly #store: Devices
  readonly #pod: string
  readonly #report: ((error: unknown) => void) | undefined
  readonly #links = new Map<string, Link>()
  readonly #streams = new Set<Duplex>()
  readonly #daemons = new Map<string, { hash: string; bytes: Buffer }>()
  #greeting = 0

  constructor(options: { store: Devices; identity: Identity; pod: string; report?: (error: unknown) => void }) {
    const { identity } = options
    this.#store = options.store
    this.#pod = options.pod
    this.#report = options.report
    // Any certificate is taken: who it is, is decided by its hash. That its key is the client's, TLS has made sure of.
    const tls = { key: identity.pem, cert: identity.pem, requestCert: true, rejectUnauthorized: false, minVersion: 'TLSv1.3', handshakeTimeout: GREETING } as const
    const accept = (peer: boolean) => (socket: TLSSocket) => {
      socket.on('error', () => socket.destroy())
      const certificate = socket.getPeerCertificate().raw as Buffer | undefined
      if (!certificate) return void socket.destroy()
      const key = fingerprintOf(certificate)
      if ((key === identity.fingerprint) !== peer) return void socket.destroy()
      try {
        if (peer) this.#peer(socket)
        else this.#device(socket, key)
      } catch (error) {
        options.report?.(error)
        socket.destroy()
      }
    }
    // A handshake that failed or took too long is not ended by TLS once anyone listens for it.
    const failed = (_: Error, socket: TLSSocket) => void socket.destroy()
    this.#devices = createServer(tls, accept(false)).on('tlsClientError', failed)
    this.#peers = createServer(tls, accept(true)).on('tlsClientError', failed)
  }

  /** Takes a request to upgrade that is for a device's connection or a pod's; false for one to any other path. */
  upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    const server = path === DEVICE_PATH ? this.#devices : path === PEER_PATH ? this.#peers : undefined
    if (!server) return false
    socket.on('error', () => socket.destroy())
    // A browser always says which page it is on: no page's script gets to connect as a device.
    if (request.headers.origin !== undefined) return decline(socket, 403), true
    if (this.#greeting >= MAX_GREETING) return decline(socket, 503), true
    this.#upgrades.handleUpgrade(request, socket, head, (ws) => {
      const stream = createWebSocketStream(ws)
      this.#greeting++
      let counted = true
      const uncount = () => void (counted && (counted = false, this.#greeting--))
      const timer = setTimeout(uncount, GREETING)
      this.#streams.add(stream)
      stream.on('error', () => stream.destroy())
      stream.on('close', () => (clearTimeout(timer), uncount(), this.#streams.delete(stream)))
      // TLS over the stream sees its end and no close: the WebSocket's close ends it all.
      ws.once('close', () => stream.destroy())
      server.emit('connection', stream)
    })
    return true
  }

  /** Ends every connection: the devices find another pod, or this one again. */
  close(): void {
    for (const id of this.#links.keys()) this.#store.absent(id, this.#pod)
    this.#links.clear()
    for (const stream of this.#streams) stream.destroy()
  }

  /** The daemon pi-env ships for a system, and its hash. */
  #daemon(system: string): { hash: string; bytes: Buffer } {
    let daemon = this.#daemons.get(system)
    if (!daemon) {
      const [platform, arch] = system.split('-') as [string, string]
      const bytes = readFileSync(packagedDaemon({ platform, arch } as Parameters<typeof packagedDaemon>[0]))
      this.#daemons.set(system, daemon = { hash: createHash('sha256').update(bytes).digest('hex'), bytes })
    }
    return daemon
  }

  #device(socket: TLSSocket, key: string): void {
    const store = this.#store, pod = this.#pod
    let link: Link | undefined, id = ''
    const refuse = (error: string) => socket.end(frame(REFUSED, 0, Buffer.from(JSON.stringify({ error }))))
    socket.setTimeout(GREETING, () => socket.destroy())
    socket.on('close', () => {
      if (!link) return
      link.end()
      if (this.#links.get(id) !== link) return
      this.#links.delete(id)
      store.absent(id, pod)
    })
    frames(socket, (kind, stream, payload) => {
      if (link) {
        if (kind !== PING) return link.take(kind, stream, payload)
        // The connection is the device's for as long as the device is there, with this key, and connected here.
        return void (store.beat(id, pod, key) ? socket.write(frame(PONG, 0)) : socket.destroy())
      }
      if (kind !== HELLO) return void socket.destroy()
      const text = (value: unknown, most: number): string => (typeof value === 'string' ? value.slice(0, most) : '')
      let hello: Record<string, unknown>
      try {
        hello = JSON.parse(payload.toString('utf8')) as Record<string, unknown>
      } catch {
        return void socket.destroy()
      }
      // What a machine says of itself is shown to its person and told to their agents: a name's characters, and a path's.
      const system = `${text(hello.os, 20)}-${text(hello.arch, 20)}`, folder = text(hello.folder, 500), host = text(hello.host, 64).replace(/[^\w.-]/g, '')
      if (!(SYSTEMS as readonly string[]).includes(system)) return void refuse(`这个系统（${system.replace(/[^\w-]/g, '')}）还不支持`)
      if (!folder || /[\u0000-\u001f]/.test(folder)) return void refuse('设备没有报告工作目录')
      try {
        id = store.admit(text(hello.device, 64), key, text(hello.code, 200) || undefined).id
      } catch (error) {
        if (error instanceof NotAdmitted) return void refuse(error.message)
        throw error
      }
      const daemon = this.#daemon(system), has = hello.daemon === daemon.hash
      socket.write(frame(WELCOME, 0, Buffer.from(JSON.stringify({ daemon: has ? null : { hash: daemon.hash, size: daemon.bytes.length } }))))
      if (!has) for (let at = 0; at < daemon.bytes.length; at += CHUNK) socket.write(frame(DAEMON, 0, daemon.bytes.subarray(at, at + CHUNK)))
      // The device's one connection is this one: one it had before, here, is over.
      this.#links.get(id)?.end()
      this.#links.set(id, link = new Link(socket))
      store.present(id, pod, { system, host, version: text(hello.version, 40).replace(/[^\w.-]/g, ''), folder })
      socket.setTimeout(SILENCE, () => socket.destroy())
    }, this.#report)
  }

  /** A pod's request, one line: `{ device, args }`. Its answer is one line, `{}` or `{ error }`; what follows either way is the daemon's. */
  #peer(socket: TLSSocket): void {
    let held: Buffer = Buffer.alloc(0)
    const timer = setTimeout(() => socket.destroy(), GREETING)
    const read = (data: Buffer) => {
      held = Buffer.concat([held, data])
      const end = held.indexOf(10)
      if (end < 0) return void (held.length > 4096 && socket.destroy())
      clearTimeout(timer)
      socket.off('data', read)
      socket.pause()
      let request: { device?: unknown; args?: unknown } | null
      try {
        request = JSON.parse(held.subarray(0, end).toString('utf8')) as typeof request
      } catch {
        return void socket.destroy()
      }
      const link = typeof request?.device === 'string' ? this.#links.get(request.device) : undefined
      const args = Array.isArray(request?.args) && request.args.every((arg) => typeof arg === 'string') ? request.args as string[] : undefined
      if (!link || !args) return void socket.end(`${JSON.stringify({ error: link ? 'The request names no arguments' : 'The device is not connected to this pod' })}\n`)
      socket.write('{}\n')
      const stream = link.open(args)
      const rest = held.subarray(end + 1)
      if (rest.length) stream.write(rest)
      socket.pipe(stream).pipe(socket)
      socket.on('close', () => stream.destroy())
      // The device went away in the middle: so does the daemon's side of this.
      stream.on('error', () => socket.destroy())
    }
    socket.on('data', read)
    socket.on('close', () => clearTimeout(timer))
  }
}
