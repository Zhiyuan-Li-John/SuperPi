/**
 * Lightweight DeepSeek Cloud Tools HTTP client (`https://api.deepseek.com/v1/tools/*`).
 * Runs exclusively on the GCP Control Plane (or Dev Mac) so DEEPSEEK_API_KEY never leaves the brain.
 */

export class DeepSeekToolError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export type DeepSeekUpload = {
  fields: Record<string, string>;
  file: { name: string; bytes: Uint8Array };
};

export type DeepSeekCallOptions = {
  timeoutMs: number;
  retryStatuses: readonly number[];
  signal?: AbortSignal;
};

export type DeepSeekToolsClient = <T>(
  endpoint: 'search' | 'fetch' | 'ocr',
  payload: Record<string, unknown> | DeepSeekUpload,
  options: DeepSeekCallOptions,
) => Promise<T>;

function isUpload(payload: Record<string, unknown> | DeepSeekUpload): payload is DeepSeekUpload {
  return 'file' in payload && 'fields' in payload;
}

function buildMultipart(upload: DeepSeekUpload): { body: Uint8Array; contentType: string } {
  const boundary = `----superpi${crypto.randomUUID()}`;
  const chunks: Buffer[] = [];
  for (const [key, val] of Object.entries(upload.fields)) {
    chunks.push(Buffer.from(`--${boundary}\r\ncontent-disposition: form-data; name="${key}"\r\n\r\n${val}\r\n`));
  }
  const safeName = upload.file.name.replace(/[^\w.-]/g, '_') || 'file';
  chunks.push(
    Buffer.from(
      `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="${safeName}"\r\ncontent-type: application/octet-stream\r\n\r\n`,
    ),
  );
  chunks.push(Buffer.from(upload.file.bytes));
  chunks.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` };
}

export function createDeepSeekToolsClient(options: {
  apiKey: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): DeepSeekToolsClient {
  const baseUrl = (options.baseUrl ?? 'https://api.deepseek.com/v1/tools').replace(/\/$/, '');
  const fetchFn = options.fetchImpl ?? fetch;

  return async <T>(
    endpoint: 'search' | 'fetch' | 'ocr',
    payload: Record<string, unknown> | DeepSeekUpload,
    callOpts: DeepSeekCallOptions,
  ): Promise<T> => {
    const req = isUpload(payload)
      ? buildMultipart(payload)
      : { body: JSON.stringify(payload), contentType: 'application/json' };

    for (let attempt = 1; ; attempt++) {
      callOpts.signal?.throwIfAborted();
      let err: DeepSeekToolError;
      try {
        const timeout = AbortSignal.timeout(callOpts.timeoutMs);
        const signal = callOpts.signal ? AbortSignal.any([timeout, callOpts.signal]) : timeout;
        const res = await fetchFn(`${baseUrl}/${endpoint}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            'content-type': req.contentType,
          },
          body: req.body as BodyInit,
          signal,
        });
        const text = await res.text();
        let json: { error?: { message?: string; type?: string } } | undefined;
        try {
          json = JSON.parse(text) as typeof json;
        } catch {
          // Non-JSON proxy error
        }
        if (res.ok && json && typeof json === 'object' && !json.error) {
          return json as T;
        }
        const status = res.ok
          ? json?.error?.type === 'invalid_request_error'
            ? 400
            : json?.error?.type === 'gateway_timeout_error'
              ? 504
              : 500
          : res.status;
        const msg = json?.error?.message || text.trim().slice(0, 300) || res.statusText;
        err = new DeepSeekToolError(status, msg);
      } catch (caught) {
        if (callOpts.signal?.aborted) throw caught;
        const name = caught instanceof Error ? caught.name : '';
        const message = caught instanceof Error ? caught.message : String(caught);
        err =
          name === 'TimeoutError'
            ? new DeepSeekToolError(504, `Timed out after ${Math.round(callOpts.timeoutMs / 1000)}s`)
            : new DeepSeekToolError(0, `Network error: ${message}`);
      }

      if (attempt > 1 || (err.status !== 0 && !callOpts.retryStatuses.includes(err.status))) {
        throw err;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  };
}
