import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { DeepSeekToolError, type DeepSeekToolsClient } from '../llm/deepseek.ts';
import { bounded, CLOUD_OUTPUT_LIMITS } from './output.ts';

const MAX_BYTES = 100 * 1024 * 1024;
/** Cap for a single OCR page whose recognition hit length limit (often ending in repeated tokens). */
const UNFINISHED_PAGE_BYTES = 8 * 1024;

type OcrResponse = {
  page_count?: number;
  pages?: { index: number; text?: string; finish_reason?: string }[];
};

/**
 * Cloud-side DeepSeek OCR tool:
 * Reads file bytes from the execution node via `api.env.readBinaryFile()`,
 * then uploads directly from the GCP Control Plane so DEEPSEEK_API_KEY never leaves GCP.
 */
export function createOcrTool(call: DeepSeekToolsClient): ToolRegistration {
  return defineTool({
    name: 'ocr',
    description:
      'Extract Markdown/LaTeX/HTML text from a PDF, Word, PowerPoint, or image file located on the execution machine (up to 100 MB) using DeepSeek OCR. OCR may occasionally misread characters or layout cues — to inspect an image directly, use read.',
    parameters: obj({
      path: str({ minLength: 1, maxLength: 4096, description: 'Absolute or workspace-relative file path on the execution machine.' }),
    }),
    replay: 'safe',
    outputLimits: CLOUD_OUTPUT_LIMITS,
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

        let unfinished = 0;
        const pageTexts = pages.map((p, idx) => {
          const raw = p.text?.trim() ?? '';
          const complete = p.finish_reason !== 'length';
          if (!complete) unfinished += 1;
          const body = complete
            ? raw || '(no text on this page)'
            : `${Buffer.from(raw).subarray(0, UNFINISHED_PAGE_BYTES).toString('utf8').replace(/\uFFFD$/, '')}\n[This page was not recognized to its end: text above may stop early or repeat.]`;
          return pages.length > 1 ? `[page ${idx + 1}]\n${body}` : body;
        });
        const head = `${filename}: ${pages.length} page${pages.length === 1 ? '' : 's'}${unfinished ? `, ${unfinished} not recognized to the end` : ''}.`;
        const text = await bounded(
          pageTexts,
          { unit: 'page', file: `${filename.replace(/[^\w.-]/g, '_')}.md`, head },
          api,
          context,
        );
        return { output: [{ type: 'text', text }] };
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        const msg = err instanceof DeepSeekToolError ? `OCR failed (HTTP ${err.status}): ${err.message}` : String(err);
        return fail(msg);
      }
    },
  }) as ToolRegistration;
}
