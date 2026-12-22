/**
 * DeepSeek's application APIs (`https://api.deepseek.com/v1/tools/*`: search, fetch, ocr), called from this pod with
 * the deployment's key. Nothing of them runs where an agent works, and the key never leaves the pod.
 */

/** What came instead of a result: the HTTP status (0 when the service was not reached) and what it said. */
export class Refusal extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** A file to send, with the fields that go before it. */
export type Upload = { fields: Record<string, string>; file: { name: string; bytes: Uint8Array } }

export type Asking = {
  /** Milliseconds one try may take. */
  within: number
  /** The statuses after which the request is sent once more; it is also sent once more when the service was not reached. */
  again: readonly number[]
  /** Stops the request with whoever asked for it. */
  signal?: AbortSignal | undefined
}

/** Sends one request to `/v1/tools/<path>`, JSON or a file, and resolves with the JSON it answers; rejects with a `Refusal`. */
export type DeepSeek = <T>(path: string, body: Record<string, unknown> | Upload, asking: Asking) => Promise<T>

const isUpload = (body: Record<string, unknown> | Upload): body is Upload => 'file' in body && 'fields' in body

/**
 * A multipart body in one piece. Node's `FormData` body is a stream, and a request stopped before it starts leaves that
 * stream to fail outside any handler, which ends the process (Node 24).
 */
function multipart({ fields, file }: Upload): { body: Uint8Array; type: string } {
  const boundary = `----superpi${crypto.randomUUID()}`
  const part = (name: string, more = '') => `--${boundary}\r\ncontent-disposition: form-data; name="${name}"${more}\r\n\r\n`
  const head = `${Object.entries(fields).map(([name, value]) => `${part(name)}${value}\r\n`).join('')}${part('file', `; filename="${file.name.replace(/[^\w.-]/g, '_') || 'file'}"\r\ncontent-type: application/octet-stream`)}`
  return { body: Buffer.concat([Buffer.from(head), file.bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]), type: `multipart/form-data; boundary=${boundary}` }
}

/** A failure that is told in the body of an answer with status 200, as OCR tells one once recognition began. */
const told = (type: unknown): number => (type === 'invalid_request_error' ? 400 : type === 'gateway_timeout_error' ? 504 : 500)

export function deepseek(options: { key: string; fetch?: typeof fetch; base?: string }): DeepSeek {
  const { key, base = 'https://api.deepseek.com/v1/tools' } = options
  return async <T>(path: string, body: Record<string, unknown> | Upload, { within, again, signal }: Asking): Promise<T> => {
    const sent = isUpload(body) ? multipart(body) : { body: JSON.stringify(body), type: 'application/json' }
    for (let tries = 1; ; tries++) {
      signal?.throwIfAborted()
      let refusal: Refusal
      try {
        const response = await (options.fetch ?? fetch)(`${base}/${path}`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': sent.type }, body: sent.body,
          signal: AbortSignal.any([AbortSignal.timeout(within), ...(signal ? [signal] : [])]) })
        const text = await response.text()
        let answer: { error?: { message?: unknown; type?: unknown } } | undefined
        try { answer = JSON.parse(text) as typeof answer } catch { /* Not JSON: an error page of something in between. */ }
        if (response.ok && answer && typeof answer === 'object' && !answer.error) return answer as T
        refusal = new Refusal(response.ok ? told(answer?.error?.type) : response.status, typeof answer?.error?.message === 'string' ? answer.error.message : text.trim().slice(0, 300) || response.statusText)
      } catch (error) {
        if (signal?.aborted) throw error
        refusal = (error as Error).name === 'TimeoutError' ? new Refusal(504, `no answer within ${Math.round(within / 1000)} seconds`)
          : new Refusal(0, `the service was not reached: ${(error as Error).cause instanceof Error ? ((error as Error).cause as Error).message : (error as Error).message}`)
      }
      if (tries > 1 || !(refusal.status === 0 || again.includes(refusal.status))) throw refusal
      await new Promise((resolve) => setTimeout(resolve, 1000))
    }
  }
}

/**
 * A refusal in words for the model: `said` holds what a status means for one tool and what to do next; the rest is
 * common to all of them.
 */
export function explain(error: unknown, said: Record<number, string>): string {
  if (!(error instanceof Refusal)) throw error
  const common: Record<number, string> = {
    0: `${error.message}. Try again in a moment.`,
    401: 'The assistant\'s key for this service was refused. Nothing you can do changes that: go on without this tool, and say so in your report.',
    402: 'The assistant\'s account for this service is out of funds. Nothing you can do changes that: go on without this tool, and say so in your report.',
    429: 'The service has too many requests at once. Try again in a moment.',
  }
  return said[error.status] ?? common[error.status] ?? `The service answered ${error.status}: ${error.message}`
}
