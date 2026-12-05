import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { DeepSeekToolError, type DeepSeekToolsClient } from '../llm/deepseek.ts';

const MAX_BYTES = 100 * 1024 * 1024;

type OcrResponse = {
  page_count?: number;
  pages?: { index: number; text?: string; finish_reason?: string }[];
};

/**
 * Cloud-side DeepSeek OCR tool:
 * Reads file bytes from the execution node (Mac mini) via `api.env.readBinaryFile()`,
 * then uploads directly from the GCP Control Plane so DEEPSEEK_API_KEY never touches Mac mini.
 */
export function createOcrTool(call: DeepSeekToolsClient): ToolRegistration {
  return defineTool({
    name: 'ocr',
    description:
      'Extract Markdown/LaTeX/HTML text from a PDF, Word, PowerPoint, or image file located on the execution machine (up to 100 MB) using DeepSeek OCR.',
    parameters: obj({
      path: str({ minLength: 1, maxLength: 4096, description: 'Absolute or workspace-relative file path on the execution machine.' }),
    }),
    replay: 'safe',
    execute: async ({ path }, api, context) => {
      const fail = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });
      const env = api.env;
      if (!env) return fail('No execution environment attached; cannot read file.');

      const info = await env.fileInfo(path, context);
      if (!info.ok && info.error.code === 'aborted') throw info.error;
      if (!info.ok) return fail(`Cannot stat ${path}: ${info.error.message}`);
      if (info.value.kind === 'directory') return fail(`${path} is a directory.`);
      if (info.value.size > MAX_BYTES) return fail(`${path} exceeds 100 MB limit.`);

      const read = await env.readBinaryFile(path, context);
      if (!read.ok && read.error.code === 'aborted') throw read.error;
      if (!read.ok) return fail(`Cannot read ${path}: ${read.error.message}`);
      if (!read.value.byteLength) return fail(`${path} is empty.`);

      const filename = path.split(/[\\/]/).at(-1) || 'document';
      try {
        const res = await call<OcrResponse>(
          'ocr',
          { fields: { purpose: 'text_recognition' }, file: { name: filename, bytes: read.value } },
          { timeoutMs: 200_000, retryStatuses: [429, 503], signal: context.abortSignal },
        );
        const pages = res.pages ?? [];
        if (!pages.length) return { output: [{ type: 'text', text: `${filename}: no text recognized.` }] };
        const text = pages
          .map((p, idx) => (pages.length > 1 ? `[page ${idx + 1}]\n${p.text?.trim() ?? ''}` : p.text?.trim() ?? ''))
          .join('\n\n');
        return { output: [{ type: 'text', text: `${filename} (${pages.length} pages):\n\n${text}`.slice(0, 48_000) }] };
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        const msg = err instanceof DeepSeekToolError ? `OCR failed (HTTP ${err.status}): ${err.message}` : String(err);
        return fail(msg);
      }
    },
  }) as ToolRegistration;
}
