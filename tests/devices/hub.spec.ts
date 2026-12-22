import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, type TLSSocket } from 'node:tls'
import { packagedDaemon } from '@earendil-works/pi-env'
import { afterEach, describe, expect, test } from 'vitest'
import { createWebSocketStream, WebSocket } from 'ws'
import { DEVICE_PATH, DeviceHub, PEER_PATH } from '../../src/devices/hub.ts'
import { identity, selfSigned } from '../../src/devices/identity.ts'
import { zip } from '../../src/devices/package.ts'
import { Devices } from '../../src/devices/store.ts'
import { waitUntil as until } from '../fixtures/async.ts'

const HELLO = 1, WELCOME = 2, REFUSED = 3, DAEMON = 4, OPEN = 5, DATA = 6, CLOSE = 7, PING = 8, PONG = 9
type Frame = { kind: number; stream: number; payload: Buffer }

const frame = (kind: number, stream: number, payload: Uint8Array | string = ''): Buffer => {
  const body = Buffer.from(payload), head = Buffer.alloc(9)
  head[0] = kind
  head.writeUInt32BE(stream, 1)
  head.writeUInt32BE(body.length, 5)
  return Buffer.concat([head, body])
}
/** A key and the certificate it signed for itself, as a machine makes them at its first start. */
const keys = () => {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  return { key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string, cert: selfSigned(pair, 'device', new Date(Date.now() - 1000), new Date(Date.now() + 3_600_000)) }
}
type Keys = ReturnType<typeof keys>

describe('where devices connect', () => {
  const closing: (() => Promise<unknown> | void)[] = []
  afterEach(async () => {
    for (const close of closing.splice(0).reverse()) await close()
  })

  /** Pods of one deployment, each taking devices on its page's port, over one data directory. */
  const setup = async (pods = 1) => {
    const root = mkdtempSync(join(tmpdir(), 'hub-'))
    closing.push(() => rmSync(root, { recursive: true, force: true }))
    const who = identity(root)
    const hubs: DeviceHub[] = [], stores: Devices[] = [], ports: number[] = []
    for (let i = 0; i < pods; i++) {
      const store = Devices.open(join(root, 'devices.sqlite'))
      const hub = new DeviceHub({ store, identity: who, pod: `pod-${i}` })
      const server = createServer((_, response) => response.writeHead(200).end('page'))
      server.on('upgrade', (request, socket, head) => hub.upgrade(request, socket, head) || socket.end('HTTP/1.1 404 Not Found\r\n\r\n'))
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      hubs.push(hub)
      stores.push(store)
      ports.push((server.address() as AddressInfo).port)
      closing.push(() => store.close(), () => new Promise((resolve) => server.close(resolve)), () => hub.close())
    }
    const store = stores[0]!
    /** Opens a WebSocket to a pod's path; resolves with it open, or with the status it was refused with. */
    const upgrade = (path: string, at = 0, headers: Record<string, string> = {}) => new Promise<WebSocket | number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${ports[at]}${path}`, { headers })
      ws.once('open', () => resolve(ws)).once('unexpected-response', (_, response) => resolve(response.statusCode ?? 0)).once('error', reject)
    })
    /**
     * A connection to a pod as whoever has the key: TLS inside a WebSocket to the path, the device's by default.
     * Resolves once TLS is done; what arrives is kept until it is read.
     */
    const dial = async (as: Keys, at = 0, path = DEVICE_PATH) => {
      const ws = await upgrade(path, at)
      if (typeof ws === 'number') throw new Error(`The upgrade was refused with ${ws}`)
      const stream = createWebSocketStream(ws)
      // TLS over the stream sees its end and no close, as on the pod's side.
      ws.once('close', () => stream.destroy())
      const socket: TLSSocket = connect({ socket: stream, key: as.key, cert: as.cert, rejectUnauthorized: false })
      closing.push(() => void socket.destroy())
      const got: Buffer[] = []
      let closed = false
      socket.on('data', (data: Buffer) => got.push(data))
      socket.on('close', () => { closed = true })
      socket.on('error', () => {})
      await new Promise<void>((resolve, reject) => socket.once('secureConnect', resolve).once('error', reject))
      // The service is known by its certificate's hash, which the package brought.
      expect(createHash('sha256').update(socket.getPeerCertificate().raw).digest('hex')).toBe(who.fingerprint)
      const all = () => Buffer.concat(got)
      /** The frames that arrived so far. */
      const frames = (): Frame[] => {
        const found: Frame[] = []
        for (let held = all(); held.length >= 9 && held.length >= 9 + held.readUInt32BE(5); held = held.subarray(9 + held.readUInt32BE(5))) {
          found.push({ kind: held[0]!, stream: held.readUInt32BE(1), payload: held.subarray(9, 9 + held.readUInt32BE(5)) })
        }
        return found
      }
      const next = async (kind: number, stream = 0, from = 0): Promise<Frame> => {
        await until(() => frames().filter((one) => one.kind === kind && one.stream === stream).length > from || closed)
        const found = frames().filter((one) => one.kind === kind && one.stream === stream)[from]
        if (!found) throw new Error(`The connection closed without frame ${kind}`)
        return found
      }
      return { socket, all, frames, next, closed: () => closed }
    }
    /** A machine with the device's program: it says who it is and takes the daemon; then it answers pings, and runs "daemons" that say back what they are told, in capitals. */
    const machine = async (as: Keys, hello: Record<string, unknown>, at = 0) => {
      const link = await dial(as, at)
      link.socket.write(frame(HELLO, 0, JSON.stringify({ os: 'linux', arch: 'x64', host: 'lab-pc', version: 'test', folder: '/home/me/superpi', ...hello })))
      link.socket.on('data', () => {
        for (const one of link.frames().slice(seen)) {
          seen++
          if (one.kind === OPEN) opened.push(JSON.parse(one.payload.toString()) as { args: string[] })
          if (one.kind === DATA) link.socket.write(frame(DATA, one.stream, one.payload.toString().toUpperCase()))
          if (one.kind === CLOSE) link.socket.write(frame(CLOSE, one.stream))
        }
      })
      let seen = 0
      const opened: { args: string[] }[] = []
      return { ...link, opened }
    }
    /** A pod asking another for a daemon on a device: with the service's own key. */
    const pod = async (device: string, at = 0, args = ['serve', '--token', 'abc']) => {
      const link = await dial({ key: who.pem, cert: who.pem }, at, PEER_PATH)
      link.socket.write(`${JSON.stringify({ device, args })}\n`)
      await until(() => link.all().includes(10) || link.closed())
      const text = link.all().toString()
      return { ...link, answer: JSON.parse(text.slice(0, text.indexOf('\n'))) as { error?: string }, said: () => link.all().toString().slice(text.indexOf('\n') + 1) }
    }
    return { root, who, hubs, store, stores, upgrade, dial, machine, pod }
  }

  test('devices and pods connect on two paths of the page\'s port, each with its own kind of certificate, and no page\'s script does', async () => {
    const { who, store, upgrade, dial } = await setup()
    expect(await upgrade('/api/events')).toBe(404)
    expect(await upgrade(DEVICE_PATH, 0, { origin: 'https://elsewhere.example' })).toBe(403)
    expect(await upgrade(PEER_PATH, 0, { origin: 'https://elsewhere.example' })).toBe(403)
    // What is not a TLS handshake ends the WebSocket it came over.
    const garbled = await upgrade(DEVICE_PATH) as WebSocket
    const ended = new Promise((resolve) => garbled.once('close', resolve))
    garbled.send(Buffer.from('GET / HTTP/1.1\r\n\r\n'))
    await ended
    // The service's key is a pod's, not a device's; a device's key is no pod's.
    const { id } = store.add('ann', 'lab')
    const posing = await dial({ key: who.pem, cert: who.pem })
    posing.socket.write(frame(HELLO, 0, JSON.stringify({ device: id, code: store.issue(id), os: 'linux', arch: 'x64', folder: '/home/me' })))
    await until(() => posing.closed())
    expect(posing.all().length).toBe(0)
    expect(store.find(id)?.bound).toBe(false)
  })

  test('the service is one key and a certificate it signed for itself, which every pod of the deployment reads', () => {
    const root = mkdtempSync(join(tmpdir(), 'identity-'))
    closing.push(() => rmSync(root, { recursive: true, force: true }))
    const first = identity(root), second = identity(root)
    expect(second).toEqual(first)
    expect(statSync(first.file).mode & 0o777).toBe(0o600)
    const certificate = new X509Certificate(first.pem)
    expect(certificate.subject).toBe('CN=super-pi')
    expect(certificate.verify(certificate.publicKey)).toBe(true)
    expect(createHash('sha256').update(certificate.raw).digest('hex')).toBe(first.fingerprint)
    expect(new Date(certificate.validTo).getFullYear()).toBeGreaterThan(new Date().getFullYear() + 25)
    expect(identity(mkdtempSync(join(root, 'other-'))).fingerprint).not.toBe(first.fingerprint)
    // Whatever its random serial number is, a certificate is one every reader takes.
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    for (let i = 0; i < 1000; i++) expect(new X509Certificate(selfSigned(pair, 'any', new Date(), new Date(Date.now() + 1000))).verify(pair.publicKey)).toBe(true)
  })

  test('a machine is let in as the device with its package\'s code, and is sent the daemon it is to run; later with its key alone', async () => {
    const { store, machine } = await setup()
    const { id } = store.add('ann', 'lab')
    const code = store.issue(id), mine = keys()
    const first = await machine(mine, { device: id, code, daemon: '' })
    const welcome = JSON.parse((await first.next(WELCOME)).payload.toString()) as { daemon: { hash: string; size: number } }
    const daemon = readFileSync(packagedDaemon({ platform: 'linux', arch: 'x64' }))
    expect(welcome.daemon).toEqual({ hash: createHash('sha256').update(daemon).digest('hex'), size: daemon.length })
    await until(() => first.frames().filter((one) => one.kind === DAEMON).reduce((size, one) => size + one.payload.length, 0) === daemon.length)
    expect(Buffer.concat(first.frames().filter((one) => one.kind === DAEMON).map((one) => one.payload)).equals(daemon)).toBe(true)
    expect(store.find(id)).toMatchObject({ bound: true, pod: 'pod-0', system: 'linux-x64', host: 'lab-pc', version: 'test', folder: '/home/me/superpi' })
    // A sign of life is answered for as long as the connection is the device's.
    first.socket.write(frame(PING, 0))
    await first.next(PONG)

    // The same machine again, with the daemon it has: nothing is sent. Its connection before is over.
    const again = await machine(mine, { device: id, daemon: welcome.daemon.hash })
    expect(JSON.parse((await again.next(WELCOME)).payload.toString())).toEqual({ daemon: null })
    await until(() => first.closed())
    expect(store.find(id)?.pod).toBe('pod-0')
    // Another machine with a copy of the package, or with nothing, is told why not, and the device stays the first one's.
    const copy = await machine(keys(), { device: id, code })
    expect(JSON.parse((await copy.next(REFUSED)).payload.toString())).toEqual({ error: expect.stringContaining('已经用过') })
    const stranger = await machine(keys(), { device: id })
    expect(JSON.parse((await stranger.next(REFUSED)).payload.toString())).toEqual({ error: expect.stringContaining('不是设备绑定的') })
    const unknown = await machine(mine, { device: 'none' })
    expect(JSON.parse((await unknown.next(REFUSED)).payload.toString())).toEqual({ error: expect.stringContaining('已经被删除') })
    const odd = await machine(keys(), { device: id, os: 'plan9' })
    expect(JSON.parse((await odd.next(REFUSED)).payload.toString())).toEqual({ error: expect.stringContaining('plan9') })
    await until(() => copy.closed() && stranger.closed() && unknown.closed() && odd.closed())
    again.socket.write(frame(PING, 0))
    await again.next(PONG)
  })

  test('a pod starts daemons on a device whose connection another pod holds: each a stream of its own, by the service\'s own key only', async () => {
    const { store, machine, pod, dial, hubs } = await setup(2)
    const { id } = store.add('ann', 'lab')
    const device = await machine(keys(), { device: id, code: store.issue(id) }, 1)
    await device.next(WELCOME)
    // Asked of the pod that does not hold the connection, there is none.
    expect((await pod(id, 0)).answer).toEqual({ error: expect.stringContaining('not connected') })
    const one = await pod(id, 1), two = await pod(id, 1, ['serve', '--token', 'def'])
    expect([one.answer, two.answer]).toEqual([{}, {}])
    await until(() => device.opened.length === 2)
    expect(device.opened).toEqual([{ args: ['serve', '--token', 'abc'] }, { args: ['serve', '--token', 'def'] }])
    one.socket.write('first ')
    two.socket.write('second')
    one.socket.write('again')
    await until(() => one.said() === 'FIRST AGAIN' && two.said() === 'SECOND')
    // More than a frame holds arrives whole, in its order.
    const much = 'abcdefgh'.repeat(40_000)
    two.socket.write(much)
    await until(() => two.said().length === 6 + much.length)
    expect(two.said().slice(6)).toBe(much.toUpperCase())
    // One daemon's end is not the other's.
    one.socket.end()
    await until(() => one.closed())
    expect(device.frames().filter((frame) => frame.kind === CLOSE).map((frame) => frame.stream)).toEqual([1])
    two.socket.write('!')
    await until(() => two.said().endsWith('!'))

    // Whoever has not the service's key is not let in where the pods ask.
    const outsider = await dial(keys(), 1, PEER_PATH)
    outsider.socket.write(`${JSON.stringify({ device: id, args: ['serve'] })}\n`)
    await until(() => outsider.closed())
    expect(outsider.all().length).toBe(0)
    expect(device.opened.length).toBe(2)
    // The device goes away: what was started over its connection ends, and no pod has it.
    device.socket.destroy()
    await until(() => two.closed())
    expect(store.find(id)?.pod).toBeUndefined()
    expect((await pod(id, 1)).answer).toEqual({ error: expect.stringContaining('not connected') })
    hubs[0]!.close()
  })

  test('a device that was removed is dropped at its next sign of life, and refused from then on', async () => {
    const { store, machine, pod } = await setup()
    const { id } = store.add('ann', 'lab'), mine = keys()
    const device = await machine(mine, { device: id, code: store.issue(id) })
    await device.next(WELCOME)
    const stream = await pod(id)
    expect(stream.answer).toEqual({})
    store.remove('ann', 'lab')
    device.socket.write(frame(PING, 0))
    await until(() => device.closed() && stream.closed())
    expect(device.frames().some((one) => one.kind === PONG)).toBe(false)
    expect(JSON.parse((await (await machine(mine, { device: id })).next(REFUSED)).payload.toString())).toEqual({ error: expect.stringContaining('已经被删除') })
  })

  test('the package for Windows unpacks as a zip, with what is a program marked as one', () => {
    const root = mkdtempSync(join(tmpdir(), 'package-'))
    closing.push(() => rmSync(root, { recursive: true, force: true }))
    const program = Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 251))
    writeFileSync(join(root, 'lab.zip'), zip([{ path: 'superpi-device-lab/superpi-device-x64.exe', bytes: program, program: true }, { path: 'superpi-device-lab/device.json', bytes: Buffer.from('{"name":"lab"}\n') }], Date.now()))
    execFileSync('unzip', ['-q', 'lab.zip'], { cwd: root })
    const at = join(root, 'superpi-device-lab')
    expect(readFileSync(join(at, 'superpi-device-x64.exe')).equals(program)).toBe(true)
    expect(readFileSync(join(at, 'device.json'), 'utf8')).toBe('{"name":"lab"}\n')
    expect(statSync(join(at, 'superpi-device-x64.exe')).mode & 0o111).toBe(0o111)
    expect(statSync(join(at, 'device.json')).mode & 0o111).toBe(0)
  })
})
