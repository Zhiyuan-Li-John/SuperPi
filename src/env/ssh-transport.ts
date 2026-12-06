import { mkdirSync } from 'node:fs';
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { type Connection, nodePlatform, RemoteExecutionEnv, sshConnection } from '@earendil-works/pi-env';
import type { AppConfig } from '../config/env.ts';
import type { ExecutionHost, MachineStatus } from './protocol.ts';

/**
 * Concrete ExecutionHost powered by `@earendil-works/pi-env@1.8.0`:
 * - `ssh` mode (GCP Control Plane -> M1 Mac mini over Tailscale): lazily deploys and talks to the
 *   official Rust `pi-env` daemon over SSH without any custom agent code on Mac mini.
 * - `local` mode (Dev Mac testing): uses Pi Durable's `NodeExecutionEnv` directly in workspace.
 */
const PROBE_CACHE_MS = 30_000;

export class PiEnvExecutionHost implements ExecutionHost {
  readonly machineName: string;
  readonly mode: 'ssh' | 'local';
  readonly defaultWorkDir: string;
  readonly browserProfileDir: string;

  readonly #execConfig: AppConfig['exec'];
  #connection: Connection | undefined;
  readonly #envs = new Map<string, ExecutionEnv>();
  #lastStatus: MachineStatus;
  #lastProbedAt = 0;

  constructor(execConfig: AppConfig['exec']) {
    this.#execConfig = execConfig;
    this.machineName = execConfig.machineName;
    this.mode = execConfig.mode;
    this.defaultWorkDir = execConfig.workDir;
    this.browserProfileDir = execConfig.browserProfileDir;
    this.#lastStatus = {
      name: this.machineName,
      mode: this.mode,
      host: execConfig.mode === 'local' ? 'localhost' : execConfig.host,
      workDir: this.defaultWorkDir,
      browserProfileDir: this.browserProfileDir,
      online: execConfig.mode === 'local',
    };
    if (this.mode === 'local') {
      mkdirSync(this.defaultWorkDir, { recursive: true, mode: 0o700 });
      mkdirSync(this.browserProfileDir, { recursive: true, mode: 0o700 });
    }
  }

  remoteConnection(): Connection | undefined {
    if (this.mode !== 'ssh') return undefined;
    if (!this.#connection) {
      this.#connection = sshConnection({
        host: this.#execConfig.host,
        port: this.#execConfig.port,
        user: this.#execConfig.user,
        knownHostsFile: this.#execConfig.knownHostsFile,
        hostKeyAlias: this.#execConfig.hostKeyAlias,
        ...(this.#execConfig.identityFile ? { identityFile: this.#execConfig.identityFile } : {}),
        loginShell: true,
      }).connection;
    }
    return this.#connection;
  }

  envAt(folder = this.defaultWorkDir): ExecutionEnv {
    let env = this.#envs.get(folder);
    if (!env) {
      if (this.mode === 'local') {
        mkdirSync(folder, { recursive: true, mode: 0o700 });
        env = new NodeExecutionEnv({ cwd: folder });
      } else {
        env = new RemoteExecutionEnv({
          connection: this.remoteConnection()!,
          id: `superpi:${this.machineName}`,
          cwd: folder,
        });
      }
      this.#envs.set(folder, env);
    }
    return env;
  }

  async ensureDir(folder: string): Promise<void> {
    if (this.mode === 'local') {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      return;
    }
    const env = this.envAt(this.defaultWorkDir);
    const res = await env.createDir(folder, { recursive: true }, CONTEXT);
    if (!res.ok) {
      throw new Error(`Failed to create remote directory ${folder}: ${res.error.message}`);
    }
  }

  async probe(force = false): Promise<MachineStatus> {
    if (this.mode === 'local') {
      this.#lastStatus = {
        name: this.machineName,
        mode: 'local',
        host: 'localhost',
        workDir: this.defaultWorkDir,
        browserProfileDir: this.browserProfileDir,
        online: true,
        platform: process.platform,
        arch: process.arch,
      };
      this.#lastProbedAt = Date.now();
      return this.#lastStatus;
    }

    if (!force && this.#lastStatus.online && Date.now() - this.#lastProbedAt < PROBE_CACHE_MS) {
      return this.#lastStatus;
    }

    try {
      const conn = this.remoteConnection()!;
      const info = await conn.info(AbortSignal.timeout(15_000));
      const { platform, arch } = nodePlatform(info);
      const resolvedWorkDir = this.defaultWorkDir.startsWith('~/')
        ? `${info.home}/${this.defaultWorkDir.slice(2)}`
        : this.defaultWorkDir;
      const resolvedBrowserDir = this.browserProfileDir.startsWith('~/')
        ? `${info.home}/${this.browserProfileDir.slice(2)}`
        : this.browserProfileDir;
      this.#lastStatus = {
        name: this.machineName,
        mode: 'ssh',
        host: this.#execConfig.host,
        workDir: resolvedWorkDir,
        browserProfileDir: resolvedBrowserDir,
        online: true,
        platform,
        arch,
      };
      this.#lastProbedAt = Date.now();
      return this.#lastStatus;
    } catch (err) {
      this.#lastProbedAt = 0;
      this.#lastStatus = {
        ...this.#lastStatus,
        online: false,
        lastError: err instanceof Error ? err.message : String(err),
      };
      return this.#lastStatus;
    }
  }

  lastStatus(): MachineStatus {
    return this.#lastStatus;
  }

  close(): void {
    this.#connection?.close();
    this.#connection = undefined;
    this.#envs.clear();
  }
}
