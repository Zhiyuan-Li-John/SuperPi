// How a code gets to a phone: through the SMS gateway ScienceClaw uses (`POST <url>/send` with `{ phone, code, scene }`,
// let in by a five-minute HS256 token `{ service: 'sms' }` signed with the secret the gateway shares). Where no gateway
// is set, as on a developer's machine, the code is written to the log instead, and reaches nobody.

import { createHmac } from 'node:crypto'
import { NoAccount } from './accounts.ts'
import type { Purpose } from './codes.ts'

/** Sends `code` to `phone`; throws what the person is told when it was not sent. */
export type Sms = ((phone: string, code: string, purpose: Purpose) => Promise<void>) & { readonly logOnly?: boolean }

/** The gateway's name for what a code is for. It has none for confirming, which reads like signing in. */
const SCENES: Record<Purpose, string> = { 'sign-in': 'login', reset: 'reset_password', confirm: 'login' }
const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')

export function gateway(url: string, secret: string, report: (error: unknown) => void = () => {}): Sms {
  return async (phone, code, purpose) => {
    const now = Math.floor(Date.now() / 1000), signed = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ service: 'sms', iat: now, exp: now + 300 })}`
    const token = `${signed}.${createHmac('sha256', secret).update(signed).digest('base64url')}`
    // Why the gateway did not send is for whoever runs the deployment, not for the person.
    try {
      const response = await fetch(`${url.replace(/\/$/, '')}/send`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ phone, code, scene: SCENES[purpose] }), signal: AbortSignal.timeout(15_000) })
      const text = await response.text()
      let accepted = false
      try { accepted = JSON.parse(text)?.ok === true } catch { /* A non-JSON response does not confirm acceptance. */ }
      if (response.ok && accepted) return
      const detail = text.replaceAll(phone, '[phone]').replaceAll(code, '[code]').slice(0, 200)
      report(new Error(`The SMS gateway answered ${response.status}: ${detail}`))
    } catch (error) {
      report(error)
    }
    throw new NoAccount('短信没有发出去，请稍后再试', 502)
  }
}

/** In place of a gateway: the code goes to the log, for whoever develops here to read. */
export const logged = (log: (line: string) => void = console.log): Sms => Object.assign(
  async (phone: string, code: string, purpose: Purpose) => log(`[sms] ${purpose} code for ${phone}: ${code}`),
  { logOnly: true },
)
