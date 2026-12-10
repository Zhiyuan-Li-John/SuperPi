import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { DeepSeekToolError, type DeepSeekToolsClient } from '../llm/deepseek.ts';
import { bounded, CLOUD_OUTPUT_LIMITS } from './output.ts';

export function createWebFetchTool(call: DeepSeekToolsClient): ToolRegistration {
  return defineTool({
    name: 'web_fetch',
    description:
      'Fetch a specific public web page as clean Markdown via DeepSeek Fetch API (runs on cloud control plane). Use ONLY when web_search content is empty, cut, or missing key details — avoid serially fetching multiple slow pages when web_search content is already sufficient. For login-gated or interactive JS sites, use Playwright browser tools instead.',
    parameters: obj({
      url: str({ minLength: 1, maxLength: 8192, description: 'Full http:// or https:// URL to fetch.' }),
    }),
    replay: 'safe',
    outputLimits: CLOUD_OUTPUT_LIMITS,
    execute: async ({ url }, api, context) => {
      try {
        const page = await call<{ title?: string; content?: string }>(
          'fetch',
          { url: url.trim() },
          { timeoutMs: 40_000, retryStatuses: [408, 429, 500, 502, 503], signal: context.abortSignal },
        );
        const body = `# ${page.title?.trim() || url.trim()}\n\n${page.content?.trim() || '(empty page)'}`;
        const text = await bounded([body], { unit: 'page', file: 'page.md' }, api, context);
        return { output: [{ type: 'text', text }] };
      } catch (err) {
        if (context.abortSignal?.aborted) throw err;
        const msg =
          err instanceof DeepSeekToolError
            ? `Fetch failed (HTTP ${err.status}): ${err.message}. Try Playwright browser tools if the site requires JS/login.`
            : String(err);
        return { output: [{ type: 'text', text: msg }], isError: true };
      }
    },
  }) as ToolRegistration;
}
