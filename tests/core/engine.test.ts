import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildLlmRegistry } from '../../src/app/llm/registry.ts';
import { formatTicketNotice, formatTicketRemoved, ROUTER_BOUND, ROUTER_SYSTEM_PROMPT } from '../../src/app/router/index.ts';
import { createBoundedBashTool } from '../../src/app/tools/bash.ts';
import { WORKER_SYSTEM_PROMPT } from '../../src/app/worker/index.ts';
import { loadConfig } from '../../src/config/env.ts';
import { SuperPiEngine } from '../../src/core/engine.ts';
import { MemoryStore } from '../../src/core/memory/sqlite.ts';
import { SafetyPolicy } from '../../src/core/policy.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'superpi-test-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('SuperPiEngine', () => {
  it('manages projects, tickets, messages, and daily usage', () => {
    const dir = tempDir();
    const engine = new SuperPiEngine(join(dir, 'engine.sqlite'));
    try {
      const project = engine.createProject({ name: '个人博客', folder: '~/blog', description: 'Astro 静态站点' });
      expect(engine.listProjects()).toHaveLength(1);
      expect(engine.getProject(project.id)?.name).toBe('个人博客');

      const ticket = engine.createTicket({
        projectId: project.id,
        title: '检查仓库状态',
        prompt: '在 Mac mini 上执行 git status',
        machine: 'superpi-mini',
        folder: '~/blog',
      });
      expect(ticket.status).toBe('queued');

      engine.updateTicket(ticket.id, { status: 'completed', summary: '工作区干净' });
      const updated = engine.getTicket(ticket.id);
      expect(updated?.status).toBe('completed');
      expect(updated?.summary).toBe('工作区干净');

      engine.recordUsage({ costUsd: 0.012, inputTokens: 1200, outputTokens: 300 });
      engine.recordUsage({ costUsd: 0.008, inputTokens: 800, outputTokens: 200 });
      const usage = engine.getDailyUsage();
      expect(usage.costUsd).toBeCloseTo(0.02);
      expect(usage.inputTokens).toBe(2000);
      expect(usage.outputTokens).toBe(500);

      const userMsg = engine.addMessage({ scope: 'main', role: 'user', kind: 'chat', text: '你好' });
      const replyMsg = engine.addMessage({
        scope: 'main',
        role: 'assistant',
        kind: 'result',
        ticketId: ticket.id,
        replyTo: userMsg.id,
        text: '你好！有什么可以帮你？',
      });
      const msgs = engine.listMessages('main', 10);
      expect(msgs).toHaveLength(2);
      expect(msgs[1]?.replyTo).toBe(userMsg.id);
      expect(replyMsg.replyTo).toBe(userMsg.id);
    } finally {
      engine.close();
    }
  });

  it('deletes ticket alongside linked main/ticket messages and origin message while preserving unrelated or shared messages', () => {
    const dir = tempDir();
    const engine = new SuperPiEngine(join(dir, 'engine.sqlite'));
    try {
      const events: { type: string; id?: string; deletedMessageIds?: string[] }[] = [];
      engine.subscribe((ev) => {
        if (ev.type === 'ticket_deleted') events.push(ev);
      });

      const unrelated = engine.addMessage({ scope: 'main', role: 'user', kind: 'chat', text: '无关消息' });
      const originA = engine.addMessage({ scope: 'main', role: 'user', kind: 'chat', text: '任务A请求' });
      const ticketA = engine.createTicket({
        title: '任务A',
        prompt: '执行任务A',
        machine: 'superpi-mini',
        folder: '~/SuperPi-work',
        originMessageId: originA.id,
      });
      const ackA = engine.addMessage({
        scope: 'main',
        role: 'assistant',
        kind: 'ack',
        ticketId: ticketA.id,
        replyTo: originA.id,
        text: '已交给任务A处理',
      });
      const resA = engine.addMessage({
        scope: 'main',
        role: 'assistant',
        kind: 'result',
        ticketId: ticketA.id,
        replyTo: originA.id,
        text: '任务A完成',
      });
      const innerA = engine.addMessage({
        scope: ticketA.id,
        role: 'user',
        kind: 'chat',
        ticketId: ticketA.id,
        text: '补充指令',
      });
      // Follow-up user message in main attached to ticketA
      const followUpA = engine.addMessage({ scope: 'main', role: 'user', kind: 'chat', text: '继续查一下任务A的细节' });
      const innerFollowUpA = engine.addMessage({
        scope: ticketA.id,
        role: 'user',
        kind: 'chat',
        ticketId: ticketA.id,
        replyTo: followUpA.id,
        text: '继续查一下任务A的细节',
      });

      // Two tickets sharing one origin message
      const sharedOrigin = engine.addMessage({ scope: 'main', role: 'user', kind: 'chat', text: '同时做B和C' });
      const ticketB = engine.createTicket({
        title: '任务B',
        prompt: '执行任务B',
        machine: 'superpi-mini',
        folder: '~/SuperPi-work',
        originMessageId: sharedOrigin.id,
      });
      const ticketC = engine.createTicket({
        title: '任务C',
        prompt: '执行任务C',
        machine: 'superpi-mini',
        folder: '~/SuperPi-work',
        originMessageId: sharedOrigin.id,
      });
      const ackB = engine.addMessage({
        scope: 'main',
        role: 'assistant',
        kind: 'ack',
        ticketId: ticketB.id,
        replyTo: sharedOrigin.id,
        text: '已开启任务B',
      });

      expect(engine.deleteTicket(ticketA.id)).toBe(true);
      expect(engine.getTicket(ticketA.id)).toBeUndefined();
      expect(engine.listMessages(ticketA.id, 10)).toHaveLength(0);
      expect(engine.listMessages('main', 20).map((m) => m.id)).toEqual([unrelated.id, sharedOrigin.id, ackB.id]);
      expect(events[0]?.id).toBe(ticketA.id);
      expect(new Set(events[0]?.deletedMessageIds)).toEqual(
        new Set([originA.id, followUpA.id, ackA.id, resA.id, innerA.id, innerFollowUpA.id]),
      );

      // Deleting ticketB keeps sharedOrigin because ticketC still references it
      expect(engine.deleteTicket(ticketB.id)).toBe(true);
      expect(engine.listMessages('main', 20).map((m) => m.id)).toEqual([unrelated.id, sharedOrigin.id]);

      // Deleting ticketC now deletes sharedOrigin too
      expect(engine.deleteTicket(ticketC.id)).toBe(true);
      expect(engine.listMessages('main', 20).map((m) => m.id)).toEqual([unrelated.id]);
    } finally {
      engine.close();
    }
  });

  it('deleteMessage removes only that single main-chat message without touching the ticket or its internal messages', () => {
    const dir = tempDir();
    const engine = new SuperPiEngine(join(dir, 'engine.sqlite'));
    try {
      const deletedEvents: { id: string; scope: string }[] = [];
      engine.subscribe((ev) => {
        if (ev.type === 'message_deleted') deletedEvents.push({ id: ev.id, scope: ev.scope });
      });

      const userMsg = engine.addMessage({ scope: 'main', role: 'user', kind: 'chat', text: '帮我查一下日志' });
      const ticket = engine.createTicket({
        title: '查日志',
        prompt: '帮我查一下日志',
        machine: 'superpi-mini',
        folder: '~/SuperPi-work',
        originMessageId: userMsg.id,
      });
      const resultMsg = engine.addMessage({
        scope: 'main',
        role: 'assistant',
        kind: 'result',
        ticketId: ticket.id,
        replyTo: userMsg.id,
        text: '日志无异常',
      });
      const innerMsg = engine.addMessage({
        scope: ticket.id,
        role: 'user',
        kind: 'chat',
        ticketId: ticket.id,
        text: '帮我查一下日志',
      });

      const removed = engine.deleteMessage(resultMsg.id);
      expect(removed?.id).toBe(resultMsg.id);
      expect(deletedEvents).toEqual([{ id: resultMsg.id, scope: 'main' }]);
      // Only resultMsg is gone from main; userMsg, ticket, and inner ticket messages remain intact
      expect(engine.listMessages('main', 20).map((m) => m.id)).toEqual([userMsg.id]);
      expect(engine.getTicket(ticket.id)?.id).toBe(ticket.id);
      expect(engine.listMessages(ticket.id, 20).map((m) => m.id)).toEqual([innerMsg.id]);
    } finally {
      engine.close();
    }
  });
});

describe('3-provider LLM_* registry, bounded bash, and pure orchestrator notices', () => {
  it('registers openai, deepseek, and local providers simultaneously with per-role thinking levels', () => {
    const cfg = loadConfig({
      OPENAI_API_KEY: 'test-openai-key',
      DEEPSEEK_API_KEY: 'test-deepseek-key',
      LLM_LOCAL_URL: 'https://llm.example.com/v1/chat/completions',
      LLM_LOCAL_KEY: 'test-local-key',
      LLM_LOCAL_CONTEXT: '1000000',
      LLM_LOCAL_MAX_TOKENS: '32768',
      LLM_LOCAL_THINKING: '1',
      LLM_LOCAL_IMAGES: '1',
      LLM_ROUTER: 'local/qwen4-35b-a3b:low',
      LLM_WORKER: 'openai/gpt-6.2-astra:high',
      LLM_SUBAGENT: 'deepseek/deepseek-flash:high',
      LLM_MEMORY: 'local/qwen4-35b-a3b:off',
      BASH_TIMEOUT_SECONDS: '90',
      WORKER_MAX_TURNS: '150',
    });

    expect(cfg.minds.router).toEqual({ provider: 'local', modelId: 'qwen4-35b-a3b', thinking: 'low' });
    expect(cfg.minds.worker).toEqual({ provider: 'openai', modelId: 'gpt-6.2-astra', thinking: 'high' });
    expect(cfg.minds.subagent).toEqual({ provider: 'deepseek', modelId: 'deepseek-flash', thinking: 'high' });
    expect(cfg.minds.memory).toEqual({ provider: 'local', modelId: 'qwen4-35b-a3b', thinking: 'off' });
    expect(cfg.limits).toEqual({
      bashTimeoutSeconds: 90,
      maxTurns: 150,
      subagentMaxTurns: 50,
      subagentTimeoutSeconds: 300,
    });

    const localModel = cfg.models.getModel('local', 'qwen4-35b-a3b');
    expect(localModel?.contextWindow).toBe(1_000_000);
    expect(localModel?.reasoning).toBe(true);
    expect(localModel?.input).toEqual(['text', 'image']);
  });

  it('rejects invalid provider keys or unsupported thinking levels at startup', () => {
    expect(() =>
      buildLlmRegistry({
        DEEPSEEK_API_KEY: 'test-ds-key',
        LLM_WORKER: 'openai/gpt-6.2-astra:high',
      }),
    ).toThrow(/OPENAI_API_KEY/);

    expect(() =>
      buildLlmRegistry({
        OPENAI_API_KEY: 'test-key',
        LLM_DEFAULT: 'openai/gpt-5.4-mini',
        LLM_WORKER: 'openai/gpt-6.2-astra:off',
      }),
    ).toThrow(/supports:/);
  });

  it('wraps bash tool with default timeout guidance and aligns router/worker prompts', () => {
    const tool = createBoundedBashTool(120);
    expect(tool.name).toBe('bash');
    expect(tool.description).toContain('120 seconds');

    const notice = formatTicketNotice('abc123', 'result', 'A'.repeat(260));
    expect(notice.startsWith('[ticket abc123 | result] told the person: ')).toBe(true);
    expect(notice.endsWith('…')).toBe(true);
    expect(notice.length).toBeLessThan(260);

    expect(formatTicketRemoved('abc123')).toBe(
      '[ticket abc123] removed by the person: the task, what it said and what it made are gone.',
    );

    expect(ROUTER_BOUND.tokens).toBe(30_000);
    expect(ROUTER_BOUND.keep).toBe(6_000);
    expect(ROUTER_SYSTEM_PROMPT).toContain('NO tools to search the web');
    expect(ROUTER_SYSTEM_PROMPT).toContain('question of fact, a calculation, or a translation');
    expect(ROUTER_SYSTEM_PROMPT).toContain('removed by the person');
    expect(WORKER_SYSTEM_PROMPT).toContain('subagent');
  });
});

describe('SafetyPolicy', () => {
  it('blocks dangerous bash commands and enforces daily budget', () => {
    const dir = tempDir();
    const engine = new SuperPiEngine(join(dir, 'engine.sqlite'));
    try {
      const policy = new SafetyPolicy({ maxDailyCostUsd: 1.0, dryRun: false });

      expect(policy.isDangerousCommand('ls -la && git status')).toBeUndefined();
      expect(policy.isDangerousCommand('rm -rf /')).toBeDefined();
      expect(policy.isDangerousCommand('shutdown -h now')).toBeDefined();
      expect(policy.isDangerousCommand('mkfs.ext4 /dev/sda1')).toBeDefined();

      expect(policy.checkBudget(engine.getDailyUsage()).allowed).toBe(true);
      engine.recordUsage({ costUsd: 1.05, inputTokens: 10000, outputTokens: 5000 });
      expect(policy.checkBudget(engine.getDailyUsage()).allowed).toBe(false);
    } finally {
      engine.close();
    }
  });
});

describe('MemoryStore', () => {
  it('stores notes, task records, supports CJK search, and marks consolidation', () => {
    const dir = tempDir();
    const store = new MemoryStore(join(dir, 'memory.sqlite'));
    try {
      const note = store.addNote('回复尽量简洁，优先使用中文');
      expect(store.listNotes(true)).toHaveLength(1);

      store.saveRecord({
        ticketId: 'ticket-1',
        projectId: null,
        title: '配置 Mac mini 节点',
        status: 'done',
        line: '已通过 Tailscale 连接 M1 Mac mini 并启用 Playwright MCP',
        record: '使用 pi-env SSH 连接 superpi-mini，浏览器持久化目录 ~/.local/share/superpi/browser。',
        person: '主力执行节点为 M1 Mac mini (superpi-mini)',
        updatedAt: new Date().toISOString(),
      });

      const zhHits = store.search('Tailscale 浏览器', 5);
      expect(zhHits).toHaveLength(1);
      expect(zhHits[0]!.record.ticketId).toBe('ticket-1');

      const pending = store.pendingConsolidation();
      expect(pending.notes.map((n) => n.id)).toEqual([note.id]);
      expect(pending.observations.map((o) => o.ticketId)).toEqual(['ticket-1']);

      store.markConsolidated('- 语言：中文\n- 节点：superpi-mini', [note.id], ['ticket-1']);
      expect(store.getProfile()?.text).toContain('superpi-mini');
      expect(store.listNotes(true)).toHaveLength(0);
      expect(store.pendingConsolidation().observations).toHaveLength(0);

      expect(store.deleteRecord('ticket-1')).toBe(true);
      expect(store.deleteRecord('ticket-1')).toBe(false);
      expect(store.search('Tailscale 浏览器', 5)).toHaveLength(0);
      expect(store.getProfile()?.text).toContain('superpi-mini');
    } finally {
      store.close();
    }
  });
});
