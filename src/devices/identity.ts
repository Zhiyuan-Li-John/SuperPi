import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign, X509Certificate } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Who the service is to a device: one key and its certificate, made once for a deployment and kept in the data
 * directory its pods share. A device is given the certificate's SHA-256 with its package and talks to nothing else, so
 * no authority, name or date has a say; the pods show the same certificate to each other, which only they have the key
 * of.
 */
export type Identity = {
  /** The file with the key and the certificate, as PEM. */
  file: string
  pem: string
  /** The SHA-256 of the certificate, in hex: what a device pins. */
  fingerprint: string
}

/** The SHA-256 of a certificate as it goes over the wire, in hex. */
export const fingerprintOf = (certificate: Uint8Array): string => createHash('sha256').update(certificate).digest('hex')

const der = (tag: number, ...parts: Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts), size = body.length
  return Buffer.concat([Buffer.from(size < 128 ? [tag, size] : size < 256 ? [tag, 0x81, size] : [tag, 0x82, size >> 8, size & 255]), body])
}
const sequence = (...parts: Uint8Array[]) => der(0x30, ...parts)
/** A time as X.509 writes it: two digits of the year until 2049, four from then on. */
const time = (date: Date): Buffer => {
  const text = date.toISOString().replace(/[-:T]|\.\d+/g, '')
  return date.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(text.slice(2))) : der(0x18, Buffer.from(text))
}
/** ecdsa-with-SHA256, and the common name. */
const ECDSA_SHA256 = sequence(der(0x06, Buffer.from('2a8648ce3d040302', 'hex'))), COMMON_NAME = der(0x06, Buffer.from('550403', 'hex'))

/** A certificate a key signs for itself: the least X.509 has, since whoever reads it compares its hash and nothing in it. */
export function selfSigned(keys: { publicKey: KeyObject; privateKey: KeyObject }, name: string, from: Date, until: Date): string {
  const who = sequence(der(0x31, sequence(COMMON_NAME, der(0x0c, Buffer.from(name)))))
  // A serial number is a positive integer in as few bytes as it has: its first bit is clear, and its first byte is not zero.
  const serial = randomBytes(16)
  serial[0] = (serial[0]! & 0x3f) | 0x40
  const body = sequence(der(0x02, serial), ECDSA_SHA256, who, sequence(time(from), time(until)), who, keys.publicKey.export({ type: 'spki', format: 'der' }))
  const certificate = sequence(body, ECDSA_SHA256, der(0x03, Buffer.from([0]), sign('sha256', body, keys.privateKey)))
  return `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').replace(/.{64}/g, '$&\n').trimEnd()}\n-----END CERTIFICATE-----\n`
}

/** The deployment's identity in `dir`, made when there is none. Of pods that start together one makes it, and the others read that one. */
export function identity(dir: string): Identity {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = join(dir, 'identity.pem')
  if (!existsSync(file)) {
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const day = 24 * 60 * 60_000
    const pem = `${keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string}${selfSigned(keys, 'super-pi', new Date(Date.now() - day), new Date(Date.now() + 30 * 365 * day))}`
    const fresh = `${file}.${randomBytes(6).toString('hex')}`
    writeFileSync(fresh, pem, { mode: 0o600 })
    try {
      // A link is made or it is not: whoever is second finds the file there, and takes that.
      linkSync(fresh, file)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    } finally {
      rmSync(fresh, { force: true })
    }
  }
  const pem = readFileSync(file, 'utf8')
  return { file, pem, fingerprint: fingerprintOf(new X509Certificate(pem).raw) }
}
