// What a Session's agent is doing, from the harness's committed state: its live tasks (the task graph) and why the
// agent's last run ended (`pi.live`'s `runFailure`). After p3's plugins/harness/activity.ts (2026-11-27). What is ours:
// background tasks count too, as a ticket's subagents and what waits for their answers are the ticket's work, and its
// worker has not settled while they go on.

import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context'
import { type Conversation, type Harness, LiveDoc, type LiveState, type RunFailure, type TaskGraph } from '@earendil-works/pi-durable'

/**
 * `working` while a task that can run here is live and not every such task sleeps on signals; `waiting` when every one
 * does (a question to a person); else `failed` when the agent's last run ended without an answer, `settled` otherwise.
 */
export type State = 'working' | 'waiting' | 'failed' | 'settled'

export function activityOf(graph: TaskGraph, live: Pick<LiveState, 'runFailure'> | undefined): State {
  const tasks = Object.values(graph.tasks).filter((task) => task.blocked === undefined)
  if (tasks.length > 0) return tasks.every((task) => task.state.status === 'sleeping' && (task.state.signals?.length ?? 0) > 0) ? 'waiting' : 'working'
  return live?.runFailure === undefined ? 'settled' : 'failed'
}

/**
 * Resolves once nothing of a harness is at work, with why its agent's last run ended without an answer, if it did.
 * `waits` is told when all that is live starts and stops waiting for a signal. Rejects when the harness closes first.
 */
export async function rests(harness: Harness, root: Conversation, waits: (waiting: boolean) => void): Promise<RunFailure | undefined> {
  const watch = await harness.watchTaskGraph(CONTEXT)
  let was: State = 'working'
  const over = (graph: TaskGraph): boolean => {
    const now = activityOf(graph, undefined)
    if ((now === 'waiting') !== (was === 'waiting')) waits(now === 'waiting')
    was = now
    return now === 'settled'
  }
  try {
    if (!over(watch.value)) {
      await new Promise<void>((resolve, reject) => {
        watch.start(async (call) => { if (call.kind === 'value' && over(call.value)) resolve() })
        void watch.closed.then((end) => reject(new Error(`The harness closed while its work went on (${end.kind})`)))
      })
    }
  } finally {
    void watch.stop()
  }
  return (await harness.snapshot(LiveDoc, root.id, CONTEXT))?.runFailure
}
