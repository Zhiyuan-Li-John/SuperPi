import { isAbsolute, resolve } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  type ConversationId,
  configure,
  defineDoc,
  defineExtension,
  defineTool,
  type DocumentReader,
  type Extension,
  type ToolExecutionApi,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { obj, opt, str } from '@earendil-works/pi-schema';
import type { Location } from '../../env/locations.ts';
import { type MachineRegistry, notesOf } from '../../env/machines.ts';
import type { Mind } from '../llm/registry.ts';
import { unmetered, type Waits } from './meter.ts';

export const DEFAULT_SUBAGENT_MAX_TURNS = 50;
export const DEFAULT_SUBAGENT_TIMEOUT_SECONDS = 300;
const PARTIAL_REPORT_MAX_CHARS = 2_800;

/** Persists which machine a subagent conversation runs on (empty = root Worker's machine). */
const SubagentMachineDoc = defineDoc<{ machine: string }>({
  kind: 'superpi.subagent.machine',
  version: 1,
  scope: 'conversation',
  history: 'latest',
  fork: 'current',
  initial: () => ({ machine: '' }),
  checkpointWhen: () => true,
});

const EXTERNAL_PERMITS_NOTE =
  'On this external device you may read anything. Writing is free in your working directory, in /tmp (macOS/Linux only, not Windows), and in allowed folders; writing elsewhere or changing the system (sudo, package managers, services) pauses until the person approves, and wait time does not count against your budget. If refused, do not work around it: report what could not be done.';

function extractAnswerText(message: AssistantMessage | undefined): string {
  if (!message) return '';
  return message.content
    .flatMap((block) => (block.type === 'text' && block.text ? [block.text] : []))
    .join('\n')
    .trim();
}

const subagentInstructions = (
  machineName: string,
  folder: string,
  maxTurns: number,
  timeoutSec: number,
  isPrimary: boolean,
  machineNotes?: string,
): string =>
  [
    `You are a subagent working on the person's machine "${machineName}" in "${folder}".`,
    'Carry out the requested task with your tools and return a concise, factual answer to the caller. The person does not see your output directly.',
    'The caller sees only your answer, not this machine: for every file you created or modified that the task asked for, give its absolute path and a one-line summary of what it holds.',
    `Budget: at most ${maxTurns} turns and ${timeoutSec} seconds (tracked in the [meter: ...] line after each tool result). As you approach either limit, stop exploring and summarize your verified findings, modified files, and any remaining blockers so the caller can continue seamlessly.`,
    ...(isPrimary ? [] : [EXTERNAL_PERMITS_NOTE]),
  ].join(' ') + (machineNotes ? `\n\n${machineNotes}` : '');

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
        const clean = unmetered(content).replace(/\s+/g, ' ').trim();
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
 * Pi Durable 1.8.0 official foreground subagent pattern (`21-subagent-foreground`) with:
 * - Multi-machine dispatch (`machine` optional; defaults to the Worker's home machine; offline devices fail fast).
 * - Independent bounded turns & time (`50 turns / 300s`), automatically pausing the timeout clock while
 *   waiting on external-device human write approval (`Waits`).
 * - Graceful partial-progress handoff back to the parent Worker on limit hit.
 */
export function createSubagentExtension(options: {
  mind: Mind;
  machineName: string;
  homeFolder: string;
  machines?: MachineRegistry;
  waits?: Waits;
  tools: readonly ToolRegistration[];
  turns?: number;
  timeoutSec?: number;
}): {
  extension: Extension;
  tool: ToolRegistration;
  locate: (target: { read: DocumentReader; conversationId: ConversationId; cwd?: string }, context: Context) => Promise<Location>;
} {
  const {
    mind,
    machineName,
    homeFolder,
    machines,
    waits,
    turns = DEFAULT_SUBAGENT_MAX_TURNS,
    timeoutSec = DEFAULT_SUBAGENT_TIMEOUT_SECONDS,
  } = options;

  const home: Location = { machine: machineName, folder: homeFolder };

  const resolveLocalFolder = (cwd?: string): string => {
    if (!cwd?.trim()) return homeFolder;
    const raw = cwd.trim();
    return isAbsolute(raw) ? raw : resolve(homeFolder, raw);
  };

  const locate = async (
    target: { read: DocumentReader; conversationId: ConversationId; cwd?: string },
    context: Context,
  ): Promise<Location> => {
    const placed = await target.read.snapshot(SubagentMachineDoc, target.conversationId, context);
    const machine = placed?.machine || home.machine;
    const folder = target.cwd || (machine === home.machine ? home.folder : machines?.places().find((p) => p.machine === machine)?.folder || home.folder);
    return { machine, folder };
  };

  const tool = defineTool({
    name: 'subagent',
    description: machines
      ? `Delegate a self-contained task to a subagent (budget: ${turns} turns / ${timeoutSec}s) and get its answer back. Runs on your machine by default, or on another online device specified by \`machine\` (see \`machines\` tool); \`cwd\` is a folder on that machine.`
      : `Delegate a self-contained task to a subagent (budget: ${turns} turns / ${timeoutSec}s) and get its answer back.`,
    parameters: obj({
      task: str({ minLength: 1 }),
      ...(machines ? { machine: opt(str({ minLength: 1, maxLength: 64 })) } : {}),
      cwd: opt(str({ minLength: 1, maxLength: 4096 })),
    }),
    replay: 'safe',
    execute: async (rawArgs, api, context) => {
      const args = rawArgs as { task: string; machine?: string; cwd?: string };
      const failed = (text: string) => ({ output: [{ type: 'text' as const, text }], isError: true });

      let targetMachine = machineName;
      let targetFolder = resolveLocalFolder(args.cwd);
      let isPrimary = true;
      let machineNotes: string | undefined;

      if (machines) {
        const wantedMachine = args.machine?.trim() || machineName;
        const placeInfo = machines.places().find((p) => p.machine === wantedMachine);
        if (placeInfo && !machines.connected(wantedMachine)) {
          const seen = placeInfo.lastSeen ? ` (last seen ${new Date(placeInfo.lastSeen).toISOString()})` : '';
          return failed(
            `Machine "${wantedMachine}" is not connected now${seen}, so nothing can be done on it. Do the part of the work that does not need it and tell the person what waits for that machine to come online.`,
          );
        }
        const resolved = await machines.folder(
          { machine: wantedMachine, ...(args.cwd?.trim() ? { folder: args.cwd.trim() } : {}) },
          home,
        );
        if (typeof resolved === 'string') return failed(resolved);
        targetMachine = resolved.machine;
        targetFolder = resolved.folder;
        isPrimary = machines.isPrimary(targetMachine);
        const latestPlace = machines.places().find((p) => p.machine === targetMachine);
        machineNotes = latestPlace ? notesOf(latestPlace) : undefined;
      }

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
          cwd: targetFolder,
          instructions: subagentInstructions(targetMachine, targetFolder, turns, timeoutSec, isPrimary, machineNotes),
          maxTurns: turns,
        });
        (await tx.doc(SubagentMachineDoc, created.id)).machine = targetMachine;
        return created.id;
      }, context);

      await api.details({ conversationId: childId, machine: targetMachine, folder: targetFolder }, context);

      const child = await api.conversation(childId, context);
      if (!child) return failed('Subagent conversation could not be opened.');

      const submission = await child.submit(
        {
          type: 'input',
          content: args.task,
          requestId: `subagent:${api.taskId}`,
        },
        context,
      );

      // Timeout budget excludes time spent waiting for human write-approval on external devices.
      const began = Date.now();
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutSec > 0) {
        const check = () => {
          const waitedMs = waits?.of(childId) ?? 0;
          const remaining = timeoutSec * 1000 - (Date.now() - began - waitedMs);
          if (remaining > 0 || waits?.waiting(childId)) {
            timer = setTimeout(check, Math.max(remaining, 1000));
            return;
          }
          timedOut = true;
          void child.abort(context).catch(() => {});
        };
        timer = setTimeout(check, timeoutSec * 1000);
      }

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
        const why = timedOut ? `reached ${timeoutSec}s time budget` : `reached ${turns}-turn budget`;
        const handoff = await collectPartialProgress(api, childId, why, targetFolder, context);
        return {
          output: [{ type: 'text' as const, text: handoff }],
        };
      }

      const reason = settled.detail ? `${settled.detail} (${settled.reason})` : settled.reason;
      const handoff = await collectPartialProgress(api, childId, `stopped (${reason})`, targetFolder, context);
      return failed(handoff);
    },
  }) as ToolRegistration;

  return {
    extension: defineExtension({
      name: 'superpi-subagent',
      tools: [tool],
    }),
    tool,
    locate,
  };
}
