import { isAbsolute, resolve } from 'node:path';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  configure,
  defineExtension,
  defineTool,
  type Extension,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import type { Mind } from '../llm/registry.ts';

function extractAnswerText(message: AssistantMessage | undefined): string {
  if (!message) return '';
  return message.content
    .flatMap((block) => (block.type === 'text' && block.text ? [block.text] : []))
    .join('\n')
    .trim();
}

const subagentInstructions = (machineName: string, folder: string): string =>
  `You are a subagent working on the person's machine "${machineName}" in "${folder}". Carry out the requested task with your tools and return a concise, factual answer to the caller. The person does not see your output directly.`;

/**
 * Pi Durable 1.8.0 official foreground subagent pattern (`21-subagent-foreground`):
 * - One neutral, replay-safe `subagent` tool (`task`, optional `cwd`).
 * - Each call owns its child conversation (`ownership: { kind: "task", taskId }`), so aborting or
 *   stopping the parent automatically cascades to all in-flight subagents, and crash replays reuse
 *   the exact same child conversation via `scanConversations({ ownerTaskId })`.
 * - Multiple calls in a single Worker turn execute in parallel via Pi Durable's default parallel tool mode.
 * - Subagents receive only the shared toolset (never `subagent` or user-report tools), preventing recursion.
 */
export function createSubagentExtension(options: {
  mind: Mind;
  machineName: string;
  homeFolder: string;
  tools: readonly ToolRegistration[];
  turns?: number;
}): { extension: Extension; tool: ToolRegistration } {
  const { mind, machineName, homeFolder, turns } = options;

  const resolveFolder = (cwd?: string): string => {
    if (!cwd?.trim()) return homeFolder;
    const raw = cwd.trim();
    return isAbsolute(raw) ? raw : resolve(homeFolder, raw);
  };

  const tool = defineTool({
    name: 'subagent',
    description: 'Delegate a self-contained task to a subagent and get its answer back.',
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
          instructions: subagentInstructions(machineName, folder),
          ...(turns ? { maxTurns: turns } : {}),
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
      const settled = await submission.wait(context);

      if (settled.status === 'done') {
        const answerId = settled.answer;
        const entry =
          answerId === undefined ? undefined : await api.commit((tx) => tx.entry(AssistantEntry, answerId), context);
        const answer = extractAnswerText(entry?.model?.[0] as AssistantMessage | undefined);
        return {
          output: [{ type: 'text' as const, text: answer || '(subagent returned no text)' }],
        };
      }

      const reason = settled.detail ? `${settled.detail} (${settled.reason})` : settled.reason;
      return {
        output: [{ type: 'text' as const, text: `Subagent stopped without an answer: ${reason}` }],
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
