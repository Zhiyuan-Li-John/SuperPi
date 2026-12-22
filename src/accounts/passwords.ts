// A person's password, of which only a salted scrypt hash is kept: `scrypt$<log2 N>$<salt>$<hash>`. Hashing is done
// off the thread that serves requests.

import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto'

/** The fewest and the most characters a password has. */
export const PASSWORD = { min: 8, max: 128 }
/** What a hash costs: N = 2^15, r = 8, p = 1, which is 32 MB and about a tenth of a second. */
const COST = 15

const derive = (password: string, salt: Buffer, cost: number): Promise<Buffer> => new Promise((resolve, reject) =>
  scrypt(password.normalize('NFKC'), salt, 32, { N: 2 ** cost, r: 8, p: 1, maxmem: 256 * 2 ** cost * 8 }, (error, key) => (error ? reject(error) : resolve(key))))

/** What is kept of a password. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16)
  return `scrypt$${COST}$${salt.toString('base64url')}$${(await derive(password, salt, COST)).toString('base64url')}`
}

/** Whether `password` is the one `kept` was made of. Without one kept it is not, after as long as if there were. */
export async function matchesPassword(password: string, kept: string | undefined): Promise<boolean> {
  const [, cost, salt, hash] = (kept ?? '').split('$')
  if (!hash) return (await derive(password, Buffer.alloc(16), COST), false)
  const made = await derive(password, Buffer.from(salt!, 'base64url'), Number(cost)), was = Buffer.from(hash, 'base64url')
  return made.length === was.length && timingSafeEqual(made, was)
}
