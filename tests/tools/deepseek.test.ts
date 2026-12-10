import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { describe, expect, it } from 'vitest';
import { createDeepSeekToolsClient } from '../../src/app/llm/deepseek.ts';
import { createWebFetchTool } from '../../src/app/tools/deepseek-fetch.ts';
import { createOcrTool } from '../../src/app/tools/deepseek-ocr.ts';
import { createWebSearchTool } from '../../src/app/tools/deepseek-search.ts';

function mockFetch(routes: Record<string, { status?: number; body: unknown }>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) {
      return new Response(JSON.stringify({ error: { message: `unexpected url ${url}` } }), { status: 404 });
    }
    const route = routes[key]!;
    const headers = init?.headers as Record<string, string> | undefined;
    expect(headers?.authorization).toBe('Bearer ds-test-key');
    return new Response(JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as typeof fetch;
}

describe('DeepSeek cloud tools', () => {
  it('runs web_search (defaulting need_content=true) and web_fetch through DeepSeek tools API', async () => {
    const searchBodies: Record<string, unknown>[] = [];
    const client = createDeepSeekToolsClient({
      apiKey: 'ds-test-key',
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/tools/search')) {
          searchBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          return new Response(
            JSON.stringify({
              results: [
                {
                  title: 'Pi Durable',
                  url: 'https://example.com/pi',
                  snippet: 'Durable harness',
                  content: 'Full inline page content from DeepSeek Search',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return mockFetch({
          '/tools/fetch': {
            body: {
              title: 'Pi Durable',
              content: '# Pi Durable\nHello world',
            },
          },
        })(input, init);
      }) as typeof fetch,
    });

    const searchTool = createWebSearchTool(client);
    const searchRes = await searchTool.execute(
      { query: 'pi-durable', count: 3 },
      {} as never,
      { abortSignal: new AbortController().signal } as never,
    );
    expect(searchRes.isError).toBeUndefined();
    expect(searchBodies[0]?.need_content).toBe(true);
    const searchText = searchRes.output?.[0]?.type === 'text' ? searchRes.output[0].text : '';
    expect(searchText).toContain('Pi Durable');
    expect(searchText).toContain('Full inline page content');

    await searchTool.execute(
      { query: 'pi-durable', content: false },
      {} as never,
      { abortSignal: new AbortController().signal } as never,
    );
    expect(searchBodies[1]?.need_content).toBe(false);

    const fetchTool = createWebFetchTool(client);
    const fetchRes = await fetchTool.execute(
      { url: 'https://example.com/pi' },
      {} as never,
      { abortSignal: new AbortController().signal } as never,
    );
    expect(fetchRes.isError).toBeUndefined();
    expect(fetchRes.output?.[0]?.type === 'text' ? fetchRes.output[0].text : '').toContain('# Pi Durable');
  });

  it('runs ocr by reading binary bytes from api.env and uploading multipart to DeepSeek', async () => {
    let seenContentType = '';
    let seenBody = '';
    const client = createDeepSeekToolsClient({
      apiKey: 'ds-test-key',
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const headers = init?.headers as Record<string, string> | undefined;
        seenContentType = headers?.['content-type'] ?? '';
        seenBody = Buffer.from(init?.body as Uint8Array).toString('latin1');
        return new Response(JSON.stringify({ page_count: 1, pages: [{ index: 0, text: 'Invoice #42 Total: $19.99' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const fakeEnv = {
      fileInfo: async (path: string) => {
        expect(path).toBe('receipt.png');
        return { ok: true, value: { kind: 'file', size: 4 } };
      },
      readBinaryFile: async (path: string) => {
        expect(path).toBe('receipt.png');
        return { ok: true, value: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) };
      },
    } as unknown as ExecutionEnv;

    const ocrTool = createOcrTool(client);
    const ocrRes = await ocrTool.execute(
      { path: 'receipt.png' },
      { env: fakeEnv } as never,
      { abortSignal: new AbortController().signal } as never,
    );
    expect(ocrRes.isError).toBeUndefined();
    expect(seenContentType).toContain('multipart/form-data');
    expect(seenBody).toContain('name="purpose"');
    expect(seenBody).toContain('filename="receipt.png"');
    expect(ocrRes.output?.[0]?.type === 'text' ? ocrRes.output[0].text : '').toContain('Invoice #42');
  });

  it('adds an explicit cut notice when web_search content exceeds PAGE_CHARS and spills >256KB output to temp file', async () => {
    const longPage = 'A'.repeat(2500);
    const hugeFetch = 'B'.repeat(270 * 1024);
    const savedFiles = new Map<string, string>();
    const fakeEnv = {
      createTempDir: async () => ({ ok: true, value: '/tmp/superpi-test' }),
      joinPath: async (parts: string[]) => ({ ok: true, value: parts.join('/') }),
      writeFile: async (path: string, content: string) => {
        savedFiles.set(path, content);
        return { ok: true, value: undefined };
      },
    } as unknown as ExecutionEnv;

    const client = createDeepSeekToolsClient({
      apiKey: 'ds-test-key',
      fetchImpl: (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('/tools/search')) {
          return new Response(
            JSON.stringify({
              results: [{ title: 'Long Doc', url: 'https://example.com/long', content: longPage }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ title: 'Huge Page', content: hugeFetch }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch,
    });

    const searchTool = createWebSearchTool(client);
    const searchRes = await searchTool.execute(
      { query: 'long' },
      { env: fakeEnv } as never,
      { abortSignal: new AbortController().signal } as never,
    );
    const searchText = searchRes.output?.[0]?.type === 'text' ? searchRes.output[0].text : '';
    expect(searchText).toContain('[cut: 2000 of 2500 characters shown; web_fetch this URL for the rest]');

    const fetchTool = createWebFetchTool(client);
    const fetchRes = await fetchTool.execute(
      { url: 'https://example.com/huge' },
      { env: fakeEnv } as never,
      { abortSignal: new AbortController().signal } as never,
    );
    const fetchText = fetchRes.output?.[0]?.type === 'text' ? fetchRes.output[0].text : '';
    expect(fetchText).toContain('[Cut here.');
    expect(fetchText).toContain('/tmp/superpi-test/page.md');
    expect(savedFiles.get('/tmp/superpi-test/page.md')).toContain(hugeFetch);
  });
});
