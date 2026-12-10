import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { Models } from '@earendil-works/pi-ai/models';
import { describe, expect, it } from 'vitest';
import { MeterTracker, stripMeterSuffix, unmetered } from '../../src/app/worker/meter.ts';

describe('MeterTracker & unmetered', () => {
  it('strips the last meter line even when Pi Durable appends a trailing exit-code footer', () => {
    const raw = [
      'command stdout line 1',
      '',
      '[meter: turn 3/120 | ctx 18k/400k | elapsed 14s | cost $0.0421]',
      '',
      '[exit code: 1]',
    ].join('\n');
    expect(unmetered(raw)).toBe('command stdout line 1\n\n[exit code: 1]');
    expect(stripMeterSuffix(raw)).toBe('command stdout line 1\n\n[exit code: 1]');
  });

  it('tracks worker and subagent budgets independently and starts elapsed clock via recordStart', () => {
    const fakeModels = {
      getModel: () => ({ contextWindow: 400_000 }),
    } as unknown as Models;
    const tracker = new MeterTracker({
      models: fakeModels,
      workerMind: { provider: 'openai', modelId: 'gpt-6.2-astra', thinking: 'high' },
      subagentMind: { provider: 'deepseek', modelId: 'deepseek-flash', thinking: 'high' },
      workerMaxTurns: 120,
      subagentMaxTurns: 50,
      subagentTimeoutSec: 300,
    });
    tracker.setRootConversation(1);
    tracker.recordStart(1);
    tracker.recordStart(2);

    tracker.recordGeneration(1, {
      usage: { input: 1000, cacheRead: 9000, cacheWrite: 0, output: 200, cost: { total: 0.015 } },
    } as unknown as AssistantMessage);
    tracker.recordGeneration(2, {
      usage: { input: 500, cacheRead: 1500, cacheWrite: 0, output: 100, cost: { total: 0.0012 } },
    } as unknown as AssistantMessage);

    const workerRes = tracker.appendToToolResult(1, { output: [{ type: 'text', text: 'ok' }] });
    const subRes = tracker.appendToToolResult(2, { output: [{ type: 'text', text: 'sub ok' }] });

    const workerText = (workerRes.output[0] as { text: string }).text;
    const subText = (subRes.output[0] as { text: string }).text;
    expect(workerText).toMatch(/\[meter: turn 1\/120 \| ctx 10k\/400k \| elapsed \d+s \| cost \$0\.0150\]$/);
    expect(subText).toMatch(/\[meter: subagent turn 1\/50 \| ctx 2k\/400k \| elapsed \d+s\/300s \| cost \$0\.0012\]$/);
  });
});
