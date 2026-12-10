import { isAbsolute, resolve } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  type ConversationId,
  configure,
  defineExtension,
  defineTool,
  type Extension,
  type ToolExecutionApi,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import type { Mind } from '../llm/registry.ts';
import { stripMeterSuffix } from './meter.ts';

export const DEFAULT_SUBAGENT_MAX_TURNS = 50;
export const DEFAULT_SUBAGENT_TIMEOUT_SECONDS = 300;
const PARTIAL_REPORT_MAX_CHARS = 2_800;

function extractAnswerText(message: AssistantMessage | undefined): string {
  if (!message) return '';
  return message.content
    .flatMap((block) => (block.type === 'text' && block.text ? [block.text] : []))
    .join('\n')
    .trim();
}

const subagentInstructions = (machineName: string, folder: string, maxTurns: number, timeoutSec: number): string =>
  [
    `You are a subagent working on the person's machine "${machineName}" in "${folder}".`,
    `Carry out the requested task with your tools and return a concise, factual answer to the caller. The person does not see your output directly.`,
    `Budget: at most ${maxTurns} turns and ${timeoutSec} seconds (tracked in the [meter: ...] line after each tool result). As you approach either limit, stop exploring and summarize your verified findings, modified files, and any remaining blockers so the caller can continue seamlessly.`,
  ].join(' ');

/** Collects a compact partial progress digest from a subagent that paused at its turn or time budget. */
async function collectPartialProgress(
  api: ToolExecutionApi,
  childId: ConversationId,
  reasonLabel: string,
  folder: string,
  context: Context,
): Promise<string> {
  try {
    const { items } = await api.commit(
      (tx) => tx.scanEntries({ conversationId: childId, order: 'descending' }, 14),
      context,
    );
    const ordered = [...items].reverse();
    let lastSaid = '';
    const recentActions: string[] = [];

    for (const raw of ordered) {
      const entry = raw as {
        kind?: string;
        model?: readonly {
          content?: unknown;
          toolName?: string;
          isError?: boolean;
        }[];
        toolName?: string;
      };
      if (entry.kind === 'pi.assistant') {
        const msg = entry.model?.at(-1);
        const blocks = Array.isArray(msg?.content) ? msg.content : [];
        for (const b of blocks) {
          if (!b || typeof b !== 'object') continue;
          const rec = b as Record<string, unknown>;
          if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
            lastSaid = rec.text.trim();
          } else if (rec.type === 'toolCall' && typeof rec.name === 'string') {
            const preview = JSON.stringify(rec.arguments ?? {}).slice(0, 140);
            recentActions.push(`- call ${rec.name}: ${preview}`);
          }
        }
      } else if (entry.kind === 'pi.tool-result') {
        const msg = entry.model?.[0];
        const toolName = msg?.toolName ?? entry.toolName ?? 'tool';
        const content = Array.isArray(msg?.content)
          ? msg.content
              .flatMap((b: { type?: string; text?: string }) => (b.type === 'text' && b.text ? [b.text] : []))
              .join(' ')
          : '';
        const clean = stripMeterSuffix(content).replace(/\s+/g, ' ').trim();
        if (clean) {
          recentActions.push(`- result ${toolName}${msg?.isError ? ' (error)' : ''}: ${clean.slice(0, 160)}`);
        }
      }
    }

    const sections = [
      `[Subagent paused: ${reasonLabel} — returning partial progress]`,
      `Workspace: ${folder} (all files created or modified by the subagent remain on disk).`,
      ...(lastSaid ? ['', 'Latest subagent notes:', lastSaid.slice(-1200)] : []),
      ...(recentActions.length ? ['', 'Recent subagent actions:', ...recentActions.slice(-8)] : []),
      '',
      'You can inspect the current workspace state and finish directly, or delegate a narrower follow-up task.',
    ];
    const joined = sections.join('\n');
    return joined.length > PARTIAL_REPORT_MAX_CHARS
      ? `${joined.slice(0, PARTIAL_REPORT_MAX_CHARS)}…`
      : joined;
  } catch {
    return `[Subagent paused: ${reasonLabel}] Workspace files in ${folder} remain on disk; inspect and continue directly.`;
  }
}

/**
 * Pi Durable 1.8.0 official foreground subagent pattern (`21-subagent-foreground`) with bounded
 * independent turns/time and graceful partial-progress handoff back to the parent Worker:
 * - One neutral, replay-safe `subagent` tool (`task`, optional `cwd`).
 * - Each call owns its child conversation (`ownership: { kind: "task", taskId }`), so aborting or
 *   stopping the parent automatically cascades to all in-flight subagents.
 * - Independent caps (`maxTurns = 50`, `timeoutSec = 300`) prevent a runaway subagent from blocking
 *   the parent Worker until ticket timeout; hitting either limit returns a structured partial handoff.
 * - Multiple calls in a single Worker turn execute in parallel via Pi Durable's default parallel tool mode.
 */
export function createSubagentExtension(options: {
  mind: Mind;
  machineName: string;
  homeFolder: string;
  tools: readonly ToolRegistration[];
  turns?: number;
  timeoutSec?: number;
}): { extension: Extension; tool: ToolRegistration } {
  const {
    mind,
    machineName,
    homeFolder,
    turns = DEFAULT_SUBAGENT_MAX_TURNS,
    timeoutSec = DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
  } = options;

  const resolveFolder = (cwd?: string): string => {
    if (!cwd?.trim()) return homeFolder;
    const raw = cwd.trim();
    return isAbsolute(raw) ? raw : resolve(homeFolder, raw);
  };

  const tool = defineTool({
    name: 'subagent',
    description: `Delegate a self-contained task to a subagent (budget: ${turns} turns / ${timeoutSec}s) and get its answer back.`,
    parameters: obj({
      task: str({ minLength: 1 }),
      cwd: opt(str({ minLength: 1, maxLength: 4096 })),
    }),
    replay: 'safe',
    execute: async (args, api, context) => {
      const folder = resolveFolder(args.cwd);
      const childId = await api.commit(async (tx) => {
        const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
        if (existing !== undefined) return existing.id;
        const created = await tx.createConversation({
          ownership: { kind: 'task', taskId: api.taskId },
        });
        await configure(tx, created.id, {
          model: { provider: mind.provider, modelId: mind.modelId },
          thinkingLevel: mind.thinking,
          tools: [...options.tools],
          cwd: folder,
          instructions: subagentInstructions(machineName, folder, turns, timeoutSec),
          maxTurns: turns,
        });
        return created.id;
      }, context);

      await api.details({ conversationId: childId, folder }, context);

      const child = await api.conversation(childId, context);
      if (!child) {
        return {
          output: [{ type: 'text' as const, text: 'Subagent conversation could not be opened.' }],
          isError: true,
        };
      }

      const submission = await child.submit(
        {
          type: 'input',
          content: args.task,
          requestId: `subagent:${api.taskId}`,
        },
        context,
      );

      let timedOut = false;
      const timer =
        timeoutSec > 0
          ? setTimeout(() => {
              timedOut = true;
              void child.abort(context).catch(() => {});
            }, timeoutSec * 1000)
          : undefined;

      let settled: Awaited<ReturnType<typeof submission.wait>>;
      try {
        settled = await submission.wait(context);
      } finally {
        if (timer) clearTimeout(timer);
      }

      if (settled.status === 'done') {
        const answerId = settled.answer;
        const entry =
          answerId === undefined ? undefined : await api.commit((tx) => tx.entry(AssistantEntry, answerId), context);
        const answer = extractAnswerText(entry?.model?.[0] as AssistantMessage | undefined);
        return {
          output: [{ type: 'text' as const, text: answer || '(subagent returned no text)' }],
        };
      }

      if (timedOut || settled.reason === 'turn_limit') {
        const why = timedOut
          ? `reached ${timeoutSec}s time budget`
          : `reached ${turns}-turn budget`;
        const handoff = await collectPartialProgress(api, childId, why, folder, context);
        return {
          output: [{ type: 'text' as const, text: handoff }],
        };
      }

      const reason = settled.detail ? `${settled.detail} (${settled.reason})` : settled.reason;
      const handoff = await collectPartialProgress(api, childId, `stopped (${reason})`, folder, context);
      return {
        output: [{ type: 'text' as const, text: handoff }],
        isError: true,
      };
    },
  }) as ToolRegistration;

  return {
    extension: defineExtension({
      name: 'superpi-subagent',
      tools: [tool],
    }),
    tool,
  };
}
