import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { MutableModels } from '@earendil-works/pi-ai/models';
import { buildLlmRegistry, type Minds } from '../app/llm/registry.ts';

export type { Mind, Minds } from '../app/llm/registry.ts';

export type AppConfig = {
  appEnv: 'local' | 'production';
  dryRun: boolean;
  host: string;
  port: number;
  dataDir: string;
  ownerToken?: string;
  allowNoAuthLoopback: boolean;
  maxDailyCostUsd: number;
  openaiApiKey: string;
  deepseekApiKey: string;
  models: MutableModels;
  minds: Minds;
  limits: {
    bashTimeoutSeconds: number;
    maxTurns: number;
    subagentMaxTurns: number;
    subagentTimeoutSeconds: number;
  };
  exec: {
    mode: 'ssh' | 'local';
    machineName: string;
    host: string;
    port: number;
    user: string;
    identityFile?: string;
    knownHostsFile: string;
    hostKeyAlias: string;
    workDir: string;
    browserProfileDir: string;
    enableBrowserMcp: boolean;
  };
  devices: {
    wsUrl: string;
    peerUrl: string;
    programsDir: string;
  };
};

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  const val = Number(raw || fallback);
  if (!Number.isSafeInteger(val) || val <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return val;
}

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const appEnv = env.APP_ENV === 'production' ? 'production' : 'local';
  const openaiApiKey = (env.OPENAI_API_KEY ?? '').trim();
  const deepseekApiKey = (env.DEEPSEEK_API_KEY ?? '').trim();

  const { models, minds } = buildLlmRegistry(env);

  const defaultDataDir = appEnv === 'production' ? '/srv/superpi/data' : join(homedir(), '.local/share/superpi');
  const dataDir = resolve(expandHome(env.SUPERPI_DATA_DIR || defaultDataDir));

  const execMode = env.PI_ENV_MODE === 'local' || (appEnv === 'local' && !env.PI_ENV_MODE) ? 'local' : 'ssh';
  const defaultWorkDir = execMode === 'local' ? join(dataDir, 'workspace') : '~/SuperPi-work';
  const defaultBrowserDir =
    execMode === 'local' ? join(dataDir, 'browser') : '~/.local/share/superpi/browser';

  const host = (env.HOST ?? '127.0.0.1').trim();
  const port = Number(env.PORT ?? '3080');
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${env.PORT}`);
  }

  const maxDailyCostUsd = Number(env.MAX_DAILY_COST_USD ?? (appEnv === 'production' ? '5' : '2'));
  if (!Number.isFinite(maxDailyCostUsd) || maxDailyCostUsd <= 0) {
    throw new Error(`Invalid MAX_DAILY_COST_USD: ${env.MAX_DAILY_COST_USD}`);
  }

  return {
    appEnv,
    dryRun: env.DRY_RUN === 'true',
    host,
    port,
    dataDir,
    ownerToken: env.OWNER_TOKEN?.trim() || undefined,
    allowNoAuthLoopback: env.SUPERPI_NO_AUTH === '1' && (host === '127.0.0.1' || host === 'localhost'),
    maxDailyCostUsd,
    openaiApiKey,
    deepseekApiKey,
    models,
    minds,
    limits: {
      bashTimeoutSeconds: parsePositiveInt(env.BASH_TIMEOUT_SECONDS, 120, 'BASH_TIMEOUT_SECONDS'),
      maxTurns: parsePositiveInt(env.WORKER_MAX_TURNS, 200, 'WORKER_MAX_TURNS'),
      subagentMaxTurns: parsePositiveInt(env.SUBAGENT_MAX_TURNS, 50, 'SUBAGENT_MAX_TURNS'),
      subagentTimeoutSeconds: parsePositiveInt(env.SUBAGENT_TIMEOUT_SECONDS, 300, 'SUBAGENT_TIMEOUT_SECONDS'),
    },
    exec: {
      mode: execMode,
      machineName: (env.PI_ENV_NAME ?? (execMode === 'local' ? 'local-dev' : 'superpi-mini')).trim(),
      host: (env.PI_ENV_HOST ?? 'superpi-mini').trim(),
      port: Number(env.PI_ENV_PORT ?? '22'),
      user: (env.PI_ENV_USER ?? 'zhiyuanli').trim(),
      identityFile: env.PI_ENV_KEY ? resolve(expandHome(env.PI_ENV_KEY)) : undefined,
      knownHostsFile: resolve(expandHome(env.PI_ENV_KNOWN_HOSTS || join(homedir(), '.ssh/known_hosts'))),
      hostKeyAlias: (env.PI_ENV_HOST_KEY_ALIAS ?? env.PI_ENV_HOST ?? 'superpi-mini').trim(),
      workDir: execMode === 'local' ? resolve(expandHome(env.PI_ENV_WORKDIR || defaultWorkDir)) : (env.PI_ENV_WORKDIR || defaultWorkDir),
      browserProfileDir:
        execMode === 'local'
          ? resolve(expandHome(env.PI_ENV_BROWSER_DIR || defaultBrowserDir))
          : (env.PI_ENV_BROWSER_DIR || defaultBrowserDir),
      enableBrowserMcp: env.ENABLE_BROWSER_MCP !== 'false',
    },
    devices: {
      wsUrl: (env.DEVICE_WS_URL ?? `ws://${host}:${port}/device/connect`).trim(),
      peerUrl: (env.DEVICE_PEER_URL ?? `ws://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/device/peer`).trim(),
      programsDir: resolve(expandHome(env.DEVICE_PROGRAMS_DIR || join(dataDir, 'device-bins'))),
    },
  };
}
