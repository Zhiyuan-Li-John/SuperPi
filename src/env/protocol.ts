import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type { Connection } from '@earendil-works/pi-env';

export type MachineStatus = {
  name: string;
  mode: 'ssh' | 'local';
  host: string;
  workDir: string;
  browserProfileDir: string;
  online: boolean;
  platform?: string;
  arch?: string;
  lastError?: string;
};

/**
 * Minimalist execution environment host contract:
 * - Returns a Pi Durable `ExecutionEnv` rooted at any folder on the configured execution node
 *   (Mac mini via `@earendil-works/pi-env` `sshConnection`, or local `NodeExecutionEnv` during dev).
 * - Exposes the underlying `pi-env` `Connection` (when remote) so `@earendil-works/pi-mcp`
 *   `PipeTransport` can launch Playwright MCP directly on Mac mini via `openProcess()`.
 */
export interface ExecutionHost {
  readonly machineName: string;
  readonly mode: 'ssh' | 'local';
  readonly defaultWorkDir: string;
  readonly browserProfileDir: string;

  /** Returns an ExecutionEnv rooted at `folder` (defaults to the node's workspace). */
  envAt(folder?: string): ExecutionEnv;

  /** Underlying pi-env Connection when running remotely over SSH; undefined in local mode. */
  remoteConnection(): Connection | undefined;

  /** Ensures a workspace directory exists on the execution node. */
  ensureDir(folder: string): Promise<void>;

  /** Probes whether the execution node is currently reachable (uses short online cache unless force=true). */
  probe(force?: boolean): Promise<MachineStatus>;

  /** Returns the most recently observed execution node status without blocking on SSH. */
  lastStatus(): MachineStatus;

  /** Gracefully closes remote connections and cleans up child processes. */
  close(): void;
}
