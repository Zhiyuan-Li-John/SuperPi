import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context';
import {
  type Conversation,
  type Harness,
  LiveDoc,
  type LiveState,
  type RunFailure,
  type TaskGraph,
} from '@earendil-works/pi-durable';

export type HarnessActivityState = 'working' | 'waiting' | 'failed' | 'settled';

export function activityOf(graph: TaskGraph, live: Pick<LiveState, 'runFailure'> | undefined): HarnessActivityState {
  const tasks = Object.values(graph.tasks).filter((task) => task.blocked === undefined);
  if (tasks.length > 0) {
    return tasks.every((task) => task.state.status === 'sleeping' && (task.state.signals?.length ?? 0) > 0)
      ? 'waiting'
      : 'working';
  }
  return live?.runFailure === undefined ? 'settled' : 'failed';
}

/**
 * Resolves once the entire harness (root Worker + any foreground subagent tool calls) settles,
 * returning any RunFailure (such as `turn_limit`) from the root Worker conversation.
 */
export async function waitUntilHarnessRests(
  harness: Harness,
  root: Conversation,
  onWaiting?: (waiting: boolean) => void,
): Promise<RunFailure | undefined> {
  const watch = await harness.watchTaskGraph(CONTEXT);
  let was: HarnessActivityState = 'working';
  const isSettled = (graph: TaskGraph): boolean => {
    const now = activityOf(graph, undefined);
    if ((now === 'waiting') !== (was === 'waiting')) onWaiting?.(now === 'waiting');
    was = now;
    return now === 'settled';
  };
  try {
    if (!isSettled(watch.value)) {
      await new Promise<void>((resolve, reject) => {
        watch.start(async (call) => {
          if (call.kind === 'value' && isSettled(call.value)) resolve();
        });
        void watch.closed.then((end) => reject(new Error(`Harness closed while work was running (${end.kind})`)));
      });
    }
  } finally {
    void watch.stop();
  }
  return (await harness.snapshot(LiveDoc, root.id, CONTEXT))?.runFailure;
}
