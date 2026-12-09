import type { Context } from '@earendil-works/chord/context';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import {
  AssistantEntry,
  type ConversationHandle,
  type ConversationId,
  configure,
  defineTask,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type SettledSubmissionRecord,
  type Submission,
  type TaskId,
  type TaskRuntime,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import { requestOf, sentTo, Subagents } from './roster.ts';

export type ReporterInput = {
  name: string;
  conversationId: ConversationId;
  generation: number;
  message: string;
  followUp: boolean;
};

export type ReporterState =
  | { phase: 'deliver' }
  | { phase: 'withdraw' }
  | { phase: 'report'; report?: Report };

type Report = { intent: 'answered' | 'failed'; text: string };

export const REPORTER = 'superpi.subagent-reporter';

const STRANDED = 'its run failed before it took the message; send it again';
const WITHDRAWN = 'the message was withdrawn before it ran';
const STOPPED =
  'it took as many steps as one run may and stopped without an answer; what it did so far stays where it worked. Send it a message for it to go on from there.';

type ReporterRuntime = TaskRuntime<ReporterInput, ReporterState, null, object>;
type Reporting = { readonly id: TaskId; readonly input: ReporterInput };

export const textOf = (message: AssistantMessage | undefined): string =>
  (message?.content ?? []).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');

export const card = (from: string, report: Report): string =>
  JSON.stringify({ kind: 'subagent_message', from, ...report });

export type ReporterOptions = {
  tools: readonly ToolRegistration[];
  changed: () => void;
};

export function reporter({ tools, changed }: ReporterOptions) {
  return defineTask<ReporterInput, ReporterState, null>({
    name: REPORTER,
    version: 2,
    initial: () => ({ phase: 'deliver' }),
    phases: {
      deliver: async (rep, runtime, context) => {
        const subagent = await runtime.conversation(rep.input.conversationId, context);
        if (subagent === undefined) return finish(runtime, context);
        const admitted = await admit(rep, subagent, tools, runtime, context);
        changed();
        if (!admitted) return;
        const submission = await subagent.submit(draftOf(rep), context);
        const settled = await settle(subagent, submission, context);
        if (settled === 'stranded') {
          await runtime.commit(() => ({ status: 'running', checkpoint: { phase: 'withdraw' } }), context);
          return;
        }
        await decide(rep.input, settled, undefined, runtime, context);
        changed();
      },
      withdraw: async (rep, runtime, context) => {
        const subagent = await runtime.conversation(rep.input.conversationId, context);
        if (subagent === undefined) return finish(runtime, context);
        const submission = await subagent.submit(draftOf(rep), context);
        const outcome = await submission.abort(context);
        const settled = await submission.wait(context);
        const ours = outcome !== 'already_placed' && settled.status === 'unanswered' && settled.reason === 'aborted';
        await decide(rep.input, settled, ours ? STRANDED : undefined, runtime, context);
        changed();
      },
      report: async (rep, runtime, context) => {
        const { report } = rep.state.checkpoint;
        if (report !== undefined) {
          const worker = await runtime.conversation(ROOT_CONVERSATION_ID, context);
          await worker?.submit(
            {
              type: 'input',
              content: card(rep.input.name, report),
              whenBusy: 'followUp',
              onAbort: 'keep',
              requestId: `subagent-report:${rep.id}`,
            },
            context,
          );
        }
        await finish(runtime, context);
      },
    },
    abort: async (_rep, runtime, context) => {
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), context);
      changed();
    },
  });
}

function draftOf({ id, input }: Reporting) {
  return {
    type: 'input',
    content: input.message,
    whenBusy: input.followUp ? 'followUp' : 'steer',
    requestId: requestOf(id, input.generation),
  } as const;
}

type Admission = 'admitted' | 'refused' | 'parked' | 'busy';

async function admit(
  rep: Reporting,
  subagent: ConversationHandle,
  tools: readonly ToolRegistration[],
  runtime: ReporterRuntime,
  context: Context,
): Promise<boolean> {
  for (;;) {
    const admission = await admitOnce(rep, subagent, tools, runtime, context);
    if (admission !== 'busy') return admission === 'admitted';
    await subagent.waitForIdle(context);
  }
}

async function admitOnce(
  rep: Reporting,
  subagent: ConversationHandle,
  tools: readonly ToolRegistration[],
  runtime: ReporterRuntime,
  context: Context,
): Promise<Admission> {
  const draft = draftOf(rep);
  let admission: Admission = 'admitted';
  await runtime.commit(async (tx) => {
    if ((await tx.submissionByRequest(subagent.id, draft.requestId)) !== undefined) return undefined;
    const sent = sentTo((await tx.doc(Subagents)).agents, rep.input);
    const current = sent?.generation === rep.input.generation ? sent : undefined;
    if (current === undefined) {
      admission = 'refused';
      if (sent !== undefined) sent.followUps = sent.followUps.filter((id) => id !== rep.id);
      return reportOf();
    }
    if (current.stopping !== undefined) {
      admission = 'parked';
      return parkedOn(current.stopping);
    }
    if (rep.input.followUp) {
      const earlier = current.followUps[0];
      if (earlier !== undefined && earlier !== rep.id) {
        if ((await tx.task(earlier))?.state.status === 'terminal') {
          current.followUps.shift();
          admission = 'busy';
          return undefined;
        }
        admission = 'parked';
        return parkedOn(earlier);
      }
      if ((await tx.doc(LiveDoc, subagent.id)).run !== undefined) {
        admission = 'busy';
        return undefined;
      }
      current.followUps.shift();
    }
    await configure(tx, subagent.id, { tools: [...tools] });
    await subagent.admit(tx, draft);
    return undefined;
  }, context);
  return admission;
}

const parkedOn = (task: TaskId) =>
  ({ status: 'waiting', on: [task], policy: 'allSettled', checkpoint: { phase: 'deliver' } }) as const;

const reportOf = (report?: Report) =>
  ({
    status: 'running',
    checkpoint: report === undefined ? { phase: 'report' as const } : { phase: 'report' as const, report },
  }) as const;

async function settle(
  subagent: ConversationHandle,
  submission: Submission,
  context: Context,
): Promise<SettledSubmissionRecord | 'stranded'> {
  const settled = submission.wait(context);
  const idle = subagent.waitForIdle(context).then(() => 'idle' as const);
  if ((await Promise.race([settled, idle])) !== 'idle') return settled;
  return (await submission.status(context)).status === 'queued' ? 'stranded' : settled;
}

async function decide(
  input: ReporterInput,
  settled: SettledSubmissionRecord,
  stranded: string | undefined,
  runtime: ReporterRuntime,
  context: Context,
): Promise<void> {
  await runtime.commit(async (tx) => {
    const agent = sentTo((await tx.doc(Subagents)).agents, input);
    if (agent === undefined) return reportOf();
    if (settled.status === 'unanswered') {
      if (agent.generation !== input.generation) return reportOf();
      return reportOf({
        intent: 'failed',
        text:
          stranded ??
          (settled.reason === 'aborted'
            ? WITHDRAWN
            : settled.reason === 'turn_limit'
              ? STOPPED
              : settled.reason),
      });
    }
    if (settled.type !== 'input') return reportOf();
    const { answer } = settled;
    if (agent.reported.includes(answer)) return reportOf();
    agent.reported = [...agent.reported, answer].slice(-32);
    return reportOf({
      intent: 'answered',
      text: textOf((await tx.entry(AssistantEntry, answer))?.model?.[0] as AssistantMessage | undefined),
    });
  }, context);
}

function finish(runtime: ReporterRuntime, context: Context): Promise<void> {
  return runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: null } }), context);
}
