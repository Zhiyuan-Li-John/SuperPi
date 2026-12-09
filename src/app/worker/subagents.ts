import { isAbsolute, resolve } from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  type ConversationId,
  configure,
  defineExtension,
  defineTool,
  type DocumentReader,
  type Extension,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type ToolExecutionApi,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { bool, obj, oneOf, opt, type Static, str } from '@earendil-works/pi-schema';
import type { Mind } from '../llm/registry.ts';
import { REPORTER, type ReporterInput, type ReporterState, reporter, textOf } from './reporter.ts';
import { Anchor, Stopper, type Subagent, Subagents, subagentOf } from './roster.ts';

export const DEFAULT_SUBAGENTS_LIMIT = 4;

export type SubagentMember = {
  name: string;
  folder: string;
  working: boolean;
};

const NAME = /^[a-z][a-z0-9-]{0,30}$/;

class Refused extends Error {}

const subagentInstructions = (name: string, machineName: string, folder: string): string =>
  `You are the subagent "${name}" of a SuperPi Worker. You work on the person's machine "${machineName}" in "${folder}": your file/shell tools run there, what you find there is theirs, and what you change stays. Cloud tools (web_search, web_fetch, ocr) and Playwright browser tools are also available. Carry out the requested work thoroughly and answer concisely: your final answer is reported back to the parent Worker automatically. The person never sees what you write.`;

const thinks = (mind: Mind) => ({
  model: { provider: mind.provider, modelId: mind.modelId },
  thinkingLevel: mind.thinking,
});

const subagentsOf = async (
  read: Pick<DocumentReader, 'snapshot'>,
  context: Context,
): Promise<Readonly<Record<string, Subagent>>> => (await read.snapshot(Subagents, context))?.agents ?? {};

export async function locateFolder(
  read: DocumentReader,
  conversationId: ConversationId,
  homeFolder: string,
  context: Context,
): Promise<string> {
  if (conversationId === ROOT_CONVERSATION_ID) return homeFolder;
  return Object.values(await subagentsOf(read, context)).find((a) => a.conversationId === conversationId)?.folder ?? homeFolder;
}

export async function memberName(
  read: DocumentReader,
  conversationId: ConversationId,
  context: Context,
): Promise<string | undefined> {
  if (conversationId === ROOT_CONVERSATION_ID) return undefined;
  return Object.entries(await subagentsOf(read, context)).find(([, a]) => a.conversationId === conversationId)?.[0];
}

export async function listTeam(
  harness: Pick<Harness, 'snapshot' | 'inspect'>,
  context: Context,
): Promise<SubagentMember[]> {
  const agents = await subagentsOf(harness, context);
  const { tasks } = await harness.inspect(context);
  const awaited = new Set(
    tasks.flatMap(({ record }) => {
      if (record.kind !== REPORTER || (record.state.checkpoint as ReporterState | undefined)?.phase === 'report') {
        return [];
      }
      const { name, generation } = record.input as ReporterInput;
      return subagentOf(agents, name)?.generation === generation ? [name] : [];
    }),
  );
  return Object.entries(agents).flatMap(([name, agent]) =>
    agent.archived ? [] : [{ name, folder: agent.folder, working: awaited.has(name) }],
  );
}

export async function dismissSubagents(
  harness: Pick<Harness, 'commit' | 'inspect' | 'abortTask' | 'conversation'>,
  context: Context,
): Promise<void> {
  const agents = await harness.commit(async (tx) => {
    const roster = await tx.doc(Subagents);
    for (const agent of Object.values(roster.agents)) agent.generation += 1;
    return Object.values(roster.agents).map((agent) => agent.conversationId);
  }, context);
  const { tasks } = await harness.inspect(context);
  await Promise.all(
    tasks.filter(({ record }) => record.kind === REPORTER).map(({ record }) => harness.abortTask(record.id, context)),
  );
  for (const conversationId of agents) {
    await (await harness.conversation(conversationId, context))?.abort(context);
  }
}

export async function rethinkSubagents(
  harness: Pick<Harness, 'snapshot' | 'commit'>,
  mind: Mind,
  context: Context,
): Promise<void> {
  if (!Object.keys(await subagentsOf(harness, context)).length) return;
  await harness.commit(async (tx) => {
    for (const agent of Object.values((await tx.doc(Subagents)).agents)) {
      await configure(tx, agent.conversationId, thinks(mind));
    }
  }, context);
}

const Args = obj(
  {
    action: oneOf(['spawn', 'send', 'stop', 'archive', 'restore', 'answer', 'status']),
    name: opt(str({ minLength: 1, maxLength: 100 })),
    message: opt(str({ minLength: 1 })),
    followUp: opt(bool()),
    folder: opt(str({ minLength: 1, maxLength: 4096 })),
  },
  { open: true },
);
type Call = Static<typeof Args>;

const BACKGROUND = { ownership: { kind: 'conversation' }, background: true } as const;

function nameOf(call: Call): string {
  if (!call.name?.trim()) throw new Refused(`subagent: ${call.action} requires \`name\``);
  return call.name.trim();
}

function messageOf(call: Call): string {
  if (!call.message?.trim()) throw new Refused(`subagent: ${call.action} requires \`message\``);
  return call.message.trim();
}

function subagentNamed<T extends Subagent>(agents: Readonly<Record<string, T>>, name: string): T {
  const agent = subagentOf(agents, name);
  if (agent === undefined) throw new Refused(`subagent: no subagent named "${name}" (check status)`);
  return agent;
}

const isWorking = async (
  conversationId: ConversationId,
  read: DocumentReader,
  context: Context,
): Promise<boolean> => (await read.snapshot(LiveDoc, conversationId, context))?.run !== undefined;

export function createSubagentsExtension(options: {
  mind: Mind;
  machineName: string;
  homeFolder: string;
  tools: readonly ToolRegistration[];
  changed: () => void;
  limit?: number;
  turns?: number;
}): { extension: Extension; tool: ToolRegistration } {
  const { mind, machineName, homeFolder, changed, limit = DEFAULT_SUBAGENTS_LIMIT, turns } = options;
  const Reporter = reporter({ tools: options.tools, changed });

  const ensureRoom = (agents: Readonly<Record<string, Subagent>>): void => {
    const active = Object.entries(agents)
      .filter(([, a]) => !a.archived)
      .map(([n]) => n);
    if (active.length >= limit) {
      throw new Refused(
        `subagent: at most ${limit} active subagents per ticket (${active.join(', ')}). Reuse one via send or archive one you no longer need.`,
      );
    }
  };

  const resolveSubFolder = (folder?: string): string => {
    if (!folder?.trim()) return homeFolder;
    const f = folder.trim();
    return isAbsolute(f) ? f : resolve(homeFolder, f);
  };

  async function spawn(call: Call, api: ToolExecutionApi, context: Context) {
    const name = nameOf(call);
    if (!NAME.test(name)) {
      throw new Refused('subagent: name must be lowercase letters, digits, and dashes starting with a letter (e.g. "web-research")');
    }
    if (subagentOf(await subagentsOf(api, context), name)) {
      throw new Refused(`subagent: "${name}" already exists (use send to talk to it)`);
    }
    const folder = resolveSubFolder(call.folder);
    const message = messageOf(call);
    await api.commit(async (tx) => {
      const roster = await tx.doc(Subagents);
      if (subagentOf(roster.agents, name)) {
        throw new Refused(`subagent: "${name}" already exists`);
      }
      ensureRoom(roster.agents);
      const anchor = await tx.createTask(Anchor, null, BACKGROUND);
      const child = await tx.createConversation({ ownership: { kind: 'task', taskId: anchor } });
      roster.agents[name] = { conversationId: child.id, folder, reported: [], generation: 0, followUps: [] };
      await configure(tx, child.id, {
        ...thinks(mind),
        tools: [...options.tools],
        cwd: folder,
        instructions: subagentInstructions(name, machineName, folder),
        ...(turns ? { maxTurns: turns } : {}),
      });
      await tx.createTask(Reporter, { name, conversationId: child.id, generation: 0, message, followUp: false }, BACKGROUND);
    }, context);
    return { name, done: 'started', folder };
  }

  async function send(call: Call, api: ToolExecutionApi, context: Context) {
    const name = nameOf(call);
    const message = messageOf(call);
    await api.commit(async (tx) => {
      const roster = await tx.doc(Subagents);
      const agent = subagentNamed(roster.agents, name);
      if (agent.archived) ensureRoom(roster.agents);
      delete agent.archived;
      const followUp = call.followUp === true;
      const rep = await tx.createTask(
        Reporter,
        { name, conversationId: agent.conversationId, generation: agent.generation, message, followUp },
        BACKGROUND,
      );
      if (followUp) agent.followUps.push(rep);
    }, context);
    return { name, done: 'sent' };
  }

  async function halt(call: Call, api: ToolExecutionApi, context: Context, also?: (a: Subagent) => void): Promise<string> {
    const name = nameOf(call);
    const stopper = await api.commit(async (tx) => {
      const agent = subagentNamed((await tx.doc(Subagents)).agents, name);
      agent.generation += 1;
      also?.(agent);
      if (agent.stopping !== undefined) return agent.stopping;
      return (agent.stopping = await tx.createTask(Stopper, { name, conversationId: agent.conversationId }, BACKGROUND));
    }, context);
    await api.waitForTask(stopper, context);
    return name;
  }

  async function restore(call: Call, api: ToolExecutionApi, context: Context) {
    const name = nameOf(call);
    await api.commit(async (tx) => {
      const roster = await tx.doc(Subagents);
      const agent = subagentNamed(roster.agents, name);
      if (agent.archived) ensureRoom(roster.agents);
      delete agent.archived;
    }, context);
    return { name, done: 'restored' };
  }

  async function answerOf(call: Call, api: ToolExecutionApi, context: Context) {
    const name = nameOf(call);
    const agent = subagentNamed(await subagentsOf(api, context), name);
    const latest = agent.reported.at(-1);
    const entry = latest === undefined ? undefined : await api.commit((tx) => tx.entry(AssistantEntry, latest), context);
    return {
      name,
      working: await isWorking(agent.conversationId, api, context),
      answer: entry === undefined ? null : textOf(entry.model?.[0] as AssistantMessage | undefined),
    };
  }

  async function status(call: Call, api: ToolExecutionApi, context: Context) {
    const agents = await subagentsOf(api, context);
    const listed =
      call.name === undefined
        ? Object.entries(agents).filter(([, a]) => !a.archived)
        : ([[call.name, subagentNamed(agents, call.name)]] as const);
    const shown = [];
    for (const [name, agent] of listed) {
      shown.push({
        name,
        working: await isWorking(agent.conversationId, api, context),
        folder: agent.folder,
        ...(agent.archived ? { archived: true } : {}),
      });
    }
    const archived = call.name === undefined ? Object.keys(agents).length - listed.length : 0;
    return archived === 0 ? { subagents: shown } : { subagents: shown, archived };
  }

  const ACTIONS: Record<Call['action'], (call: Call, api: ToolExecutionApi, context: Context) => Promise<object>> = {
    spawn,
    send,
    stop: async (call, api, context) => ({ name: await halt(call, api, context), done: 'stopped' }),
    archive: async (call, api, context) => ({
      name: await halt(call, api, context, (a) => {
        a.archived = true;
      }),
      done: 'archived',
    }),
    restore,
    answer: answerOf,
    status,
  };

  const tool = defineTool({
    name: 'subagent',
    description: [
      `Manages persistent background subagents (model: ${mind.provider}/${mind.modelId}:${mind.thinking}) with tools: ${options.tools.map((t) => t.name).join(', ')}.`,
      `Up to ${limit} active subagents per ticket. Subagents cannot spawn subagents. Actions:`,
      '- spawn (`name`, `message`, optional `folder`): start a new subagent and send its first task.',
      '- send (`name`, `message`, optional `followUp: true`): send another message to an existing subagent.',
      '- stop (`name`): abort current work while keeping the subagent reusable.',
      '- archive (`name`): stop and free its slot; restore (`name`) or send brings it back.',
      '- answer (`name`): fetch its latest reported answer and working state.',
      '- status (optional `name`): list subagents and whether each is working.',
      'Each answer arrives back automatically as JSON `{kind: "subagent_message", from, intent, text}` — end your turn without reporting to wait for it; never sleep or poll.',
    ].join('\n'),
    parameters: Args,
    replay: 'unsafe',
    execute: async (call, api, context) => {
      try {
        const res = await ACTIONS[call.action](call, api, context);
        if (call.action !== 'answer' && call.action !== 'status') changed();
        return { output: [{ type: 'text' as const, text: JSON.stringify(res) }] };
      } catch (error) {
        if (error instanceof Refused) {
          return { output: [{ type: 'text' as const, text: error.message }], isError: true };
        }
        throw error;
      }
    },
  }) as ToolRegistration;

  return {
    extension: defineExtension({
      name: 'superpi-subagents',
      tasks: [Anchor, Reporter, Stopper],
      tools: [tool],
    }),
    tool,
  };
}
