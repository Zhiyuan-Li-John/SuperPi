import { createHash, generateKeyPairSync, type KeyObject, randomBytes, sign, X509Certificate } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Service TLS identity pinned by external devices via certificate SHA-256 fingerprint.
 * Created once under `<dataDir>/devices/identity.pem`.
 */
export type Identity = {
  file: string;
  pem: string;
  fingerprint: string;
};

/** SHA-256 fingerprint of a DER-encoded X.509 certificate, in lowercase hex. */
export const fingerprintOf = (certificate: Uint8Array): string =>
  createHash('sha256').update(certificate).digest('hex');

const der = (tag: number, ...parts: Uint8Array[]): Buffer => {
  const body = Buffer.concat(parts);
  const size = body.length;
  return Buffer.concat([
    Buffer.from(size < 128 ? [tag, size] : size < 256 ? [tag, 0x81, size] : [tag, 0x82, size >> 8, size & 255]),
    body,
  ]);
};
const sequence = (...parts: Uint8Array[]) => der(0x30, ...parts);
const time = (date: Date): Buffer => {
  const text = date.toISOString().replace(/[-:T]|\.\d+/g, '');
  return date.getUTCFullYear() < 2050 ? der(0x17, Buffer.from(text.slice(2))) : der(0x18, Buffer.from(text));
};
const ECDSA_SHA256 = sequence(der(0x06, Buffer.from('2a8648ce3d040302', 'hex')));
const COMMON_NAME = der(0x06, Buffer.from('550403', 'hex'));

export function selfSigned(
  keys: { publicKey: KeyObject; privateKey: KeyObject },
  name: string,
  from: Date,
  until: Date,
): string {
  const who = sequence(der(0x31, sequence(COMMON_NAME, der(0x0c, Buffer.from(name)))));
  const serial = randomBytes(16);
  serial[0] = (serial[0]! & 0x3f) | 0x40;
  const body = sequence(
    der(0x02, serial),
    ECDSA_SHA256,
    who,
    sequence(time(from), time(until)),
    who,
    keys.publicKey.export({ type: 'spki', format: 'der' }),
  );
  const certificate = sequence(body, ECDSA_SHA256, der(0x03, Buffer.from([0]), sign('sha256', body, keys.privateKey)));
  return `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').replace(/.{64}/g, '$&\n').trimEnd()}\n-----END CERTIFICATE-----\n`;
}

export function loadOrCreateIdentity(dir: string): Identity {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'identity.pem');
  if (!existsSync(file)) {
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const day = 24 * 60 * 60_000;
    const pem = `${keys.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string}${selfSigned(
      keys,
      'super-pi',
      new Date(Date.now() - day),
      new Date(Date.now() + 30 * 365 * day),
    )}`;
    const fresh = `${file}.${randomBytes(6).toString('hex')}`;
    writeFileSync(fresh, pem, { mode: 0o600 });
    try {
      linkSync(fresh, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    } finally {
      rmSync(fresh, { force: true });
    }
  }
  const pem = readFileSync(file, 'utf8');
  return { file, pem, fingerprint: fingerprintOf(new X509Certificate(pem).raw) };
}
