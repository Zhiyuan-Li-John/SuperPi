import { readFileSync } from 'node:fs';

const load = (name: string): string =>
  readFileSync(new URL(`../../prompts/${name}.md`, import.meta.url), 'utf8').trim();

export const ROUTER_PROMPT = load('router');
export const WORKER_PROMPT = load('worker');
export const DEVICE_CHECK_PROMPT = load('device-check');

export const MEMORY_PROMPTS = {
  read: load('memory/read'),
  extract: load('memory/extract'),
  extractInput: load('memory/extract-input'),
  merge: load('memory/merge'),
  mergeInput: load('memory/merge-input'),
};

export const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (whole, name: string) => values[name] ?? whole);
