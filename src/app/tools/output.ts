import type { Context } from '@earendil-works/chord/context';
import type { ToolExecutionApi } from '@earendil-works/pi-durable';

/** Maximum bytes a cloud tool returns inline to the model at once. */
export const OUTPUT_LIMIT_BYTES = 256 * 1024;
/** Reserved bytes for the truncation footer note. */
const NOTE_RESERVE_BYTES = 1024;

/** Passed as `outputLimits` on cloud tools so Pi Durable does not double-truncate what `bounded()` returns. */
export const CLOUD_OUTPUT_LIMITS = {
  maxBytes: OUTPUT_LIMIT_BYTES,
  maxLines: Number.MAX_SAFE_INTEGER,
} as const;

const byteLength = (text: string): number => Buffer.byteLength(text);

/** Returns a UTF-8 safe prefix within `maxBytes`, preferring a clean line boundary when nearby. */
function utf8Prefix(text: string, maxBytes: number): string {
  const buf = Buffer.from(text);
  let end = Math.min(Math.max(0, maxBytes), buf.length);
  while (end > 0 && end < buf.length && (buf[end]! & 0xc0) === 0x80) end -= 1;
  const head = buf.subarray(0, end).toString('utf8');
  const nl = head.lastIndexOf('\n');
  return nl > head.length / 2 ? head.slice(0, nl) : head;
}

async function spillToTempFile(
  text: string,
  file: string,
  api: ToolExecutionApi | undefined,
  context: Context,
): Promise<{ path: string } | { failed: string }> {
  try {
    const env = api?.env;
    if (!env) return { failed: 'this conversation has no execution environment' };
    const dir = await env.createTempDir('superpi-', context);
    if (!dir.ok) return { failed: dir.error.message };
    const fullPath = await env.joinPath([dir.value, file], context);
    if (!fullPath.ok) return { failed: fullPath.error.message };
    const written = await env.writeFile(fullPath.value, text, context);
    return written.ok ? { path: fullPath.value } : { failed: written.error.message };
  } catch (err) {
    return { failed: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Bounds a cloud tool's output to `OUTPUT_LIMIT_BYTES` without silent loss:
 * - If within limit, returns the full joined text unchanged.
 * - If larger, spills the complete text to a temp file in the conversation's execution env and
 *   returns the leading parts (or UTF-8 prefix) plus an explicit cut notice with the file path.
 */
export async function bounded(
  parts: readonly string[],
  opts: { unit: string; file: string; head?: string },
  api: ToolExecutionApi | undefined,
  context: Context,
): Promise<string> {
  const top = opts.head ? `${opts.head}\n\n` : '';
  const whole = `${top}${parts.join('\n\n')}`;
  if (byteLength(whole) <= OUTPUT_LIMIT_BYTES) return whole;

  const kept: string[] = [];
  let size = byteLength(top);
  for (const part of parts) {
    size += byteLength(part) + 2;
    if (size > OUTPUT_LIMIT_BYTES - NOTE_RESERVE_BYTES) break;
    kept.push(part);
  }

  const shown = kept.length
    ? `${top}${kept.join('\n\n')}`
    : `${top}${utf8Prefix(parts[0] ?? '', OUTPUT_LIMIT_BYTES - NOTE_RESERVE_BYTES - byteLength(top))}`;
  const saved = await spillToTempFile(whole, opts.file, api, context);
  const cut =
    parts.length > 1 && kept.length
      ? `the first ${kept.length} of ${parts.length} ${opts.unit}s`
      : `the first ${byteLength(shown)} of ${byteLength(whole)} bytes${parts.length > 1 ? `, ending within the first ${opts.unit}` : ''}`;
  const where =
    'path' in saved
      ? `The full output is saved at ${saved.path}: read it with offset/limit or search it with grep.`
      : `The full output could not be saved (${saved.failed}).`;
  return `${shown}\n\n[Cut here. Above: ${cut}. ${where}]`;
}
