import { defineTool, type ToolRegistration } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { DeepSeekToolError, type DeepSeekToolsClient } from '../llm/deepseek.ts';

export function createWebFetchTool(call: DeepSeekToolsClient): ToolRegistration {
  return defineTool({
    name: 'web_fetch',
    description:
      'Fetch a public web page as clean Markdown via DeepSeek Fetch API (runs on cloud control plane). For login-gated or heavily interactive JS sites, use the Playwright browser tools on the execution node instead.',
    parameters: obj({
      url: str({ minLength: 1, maxLength: 4096, description: 'Full http:// or https:// URL to fetch.' }),
    }),
    replay: 'safe',
    execute: async ({ url }, _api, context) => {
      try {
        const page = await call<{ title?: string; content?: string }>(
          'fetch',
          { url: url.trim() },
          { timeoutMs: 40_000, retryStatuses: [408, 429, 500, 502, 503], signal: context.abortSignal },
        );
        const body = `# ${page.title?.trim() || url.trim()}\n\n${page.content?.trim() || '(empty page)'}`;
        return { output: [{ type: 'text', text: body.slice(0, 40_000) }] };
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
