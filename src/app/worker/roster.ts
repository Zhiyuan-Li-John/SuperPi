import {
  type ConversationId,
  defineDoc,
  defineTask,
  type EntryId,
  LiveDoc,
  type TaskId,
} from '@earendil-works/pi-durable';

export type Subagent = {
  readonly conversationId: ConversationId;
  folder: string;
  reported: EntryId[];
  generation: number;
  stopping?: TaskId;
  followUps: TaskId[];
  archived?: true;
};

export const Subagents = defineDoc<{ agents: Record<string, Subagent> }>({
  kind: 'superpi.subagents',
  version: 2,
  scope: 'session',
  initial: () => ({ agents: {} }),
  checkpointWhen: (_value, _ops, { deltasSinceBase }) => deltasSinceBase >= 64,
});

export function subagentOf<T extends Subagent>(agents: Readonly<Record<string, T>>, name: string): T | undefined {
  return Object.hasOwn(agents, name) ? agents[name] : undefined;
}

export function sentTo<T extends Subagent>(
  agents: Readonly<Record<string, T>>,
  input: { readonly name: string; readonly conversationId: ConversationId },
): T | undefined {
  const named = subagentOf(agents, input.name);
  return named?.conversationId === input.conversationId ? named : undefined;
}

export const Anchor = defineTask<null, { phase: 'done' }, null>({
  name: 'superpi.subagent-anchor',
  version: 1,
  initial: () => ({ phase: 'done' }),
  phases: {
    done: (_anchor, runtime, context) =>
      runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context),
  },
  abort: (_anchor, runtime, context) =>
    runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context),
});

export const REQUEST = 'subagent:';

export const requestOf = (reporterId: string | number, generation: number): string =>
  `${REQUEST}${reporterId}:${generation}`;

function generationOf(requestId: string | undefined): number | undefined {
  if (requestId?.startsWith(REQUEST) !== true) return undefined;
  const generation = Number(requestId.slice(REQUEST.length).split(':')[1]);
  return Number.isSafeInteger(generation) ? generation : undefined;
}

type StopperInput = { name: string; conversationId: ConversationId };
type StopperState = { phase: 'decide' } | { phase: 'abort' } | { phase: 'clear' };

export const Stopper = defineTask<StopperInput, StopperState, null>({
  name: 'superpi.subagent-stopper',
  version: 1,
  initial: () => ({ phase: 'decide' }),
  phases: {
    decide: async (stopper, runtime, context) => {
      const { name, conversationId } = stopper.input;
      await runtime.commit(async (tx) => {
        const generation = subagentOf((await tx.doc(Subagents)).agents, name)?.generation ?? 0;
        for (const input of (await tx.doc(LiveDoc, conversationId)).run?.inputs ?? []) {
          const sent = generationOf((await tx.submission(input))?.requestId);
          if (sent === undefined || sent < generation) {
            return { status: 'running', checkpoint: { phase: 'abort' } };
          }
        }
        return { status: 'running', checkpoint: { phase: 'clear' } };
      }, context);
    },
    abort: async (stopper, runtime, context) => {
      await (await runtime.conversation(stopper.input.conversationId, context))?.abort(context);
      await runtime.commit(() => ({ status: 'running', checkpoint: { phase: 'clear' } }), context);
    },
    clear: (stopper, runtime, context) =>
      runtime.commit(async (tx) => {
        clearMark(stopper.input.name, stopper.id, (await tx.doc(Subagents)).agents);
        return { status: 'terminal', outcome: { status: 'completed', result: null } };
      }, context),
  },
  abort: (stopper, runtime, context) =>
    runtime.commit(async (tx) => {
      clearMark(stopper.input.name, stopper.id, (await tx.doc(Subagents)).agents);
      return { status: 'terminal', outcome: { status: 'aborted' } };
    }, context),
});

function clearMark(name: string, stopper: TaskId, agents: Record<string, Subagent>): void {
  const agent = subagentOf(agents, name);
  if (agent?.stopping === stopper) delete agent.stopping;
}
