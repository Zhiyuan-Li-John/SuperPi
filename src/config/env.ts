import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export type ModelProvider = 'openai' | 'deepseek' | 'openai-compatible';

export type ModelChoice = {
  provider: ModelProvider;
  modelId: string;
};

export type CompatibleLlmConfig = {
  baseUrl: string;
  apiKey: string;
  modelId: string;
  contextWindow: number;
  maxTokens: number;
};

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
  compatibleLlm?: CompatibleLlmConfig;
  routerModel: ModelChoice;
  workerModel: ModelChoice;
  memoryModel: ModelChoice;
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
};

function parseModel(raw: string, fallback: ModelChoice): ModelChoice {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const idx = trimmed.indexOf(':');
  if (idx === -1) return { provider: fallback.provider, modelId: trimmed };
  const provider = trimmed.slice(0, idx).trim();
  const modelId = trimmed.slice(idx + 1).trim();
  if ((provider !== 'openai' && provider !== 'deepseek' && provider !== 'openai-compatible') || !modelId) {
    throw new Error(`Invalid model spec "${raw}". Expected "openai:<id>", "deepseek:<id>", or "openai-compatible:<id>".`);
  }
  return { provider, modelId };
}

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
  const rawCompatBaseUrl = (env.LLM_BASE_URL ?? '').trim();
  const compatibleLlm: CompatibleLlmConfig | undefined = rawCompatBaseUrl
    ? {
        baseUrl: rawCompatBaseUrl.replace(/\/+$/, '').replace(/\/chat\/completions$/, ''),
        apiKey: (env.LLM_API_KEY ?? '').trim(),
        modelId: (env.LLM_MODEL ?? 'gpt-4o-mini').trim(),
        contextWindow: parsePositiveInt(env.LLM_CONTEXT_WINDOW, 128_000, 'LLM_CONTEXT_WINDOW'),
        maxTokens: parsePositiveInt(env.LLM_MAX_TOKENS, 32_768, 'LLM_MAX_TOKENS'),
      }
    : undefined;

  if (!openaiApiKey && !deepseekApiKey && !compatibleLlm) {
    throw new Error('At least one of OPENAI_API_KEY, DEEPSEEK_API_KEY, or LLM_BASE_URL must be set.');
  }

  const defaultWorker: ModelChoice = openaiApiKey
    ? { provider: 'openai', modelId: 'gpt-5.4-mini' }
    : deepseekApiKey
      ? { provider: 'deepseek', modelId: 'deepseek-flash' }
      : { provider: 'openai-compatible', modelId: compatibleLlm!.modelId };
  const defaultFast: ModelChoice = deepseekApiKey
    ? { provider: 'deepseek', modelId: 'deepseek-flash' }
    : openaiApiKey
      ? { provider: 'openai', modelId: 'gpt-5.4-mini' }
      : { provider: 'openai-compatible', modelId: compatibleLlm!.modelId };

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
    ...(compatibleLlm ? { compatibleLlm } : {}),
    routerModel: parseModel(env.ROUTER_MODEL ?? '', defaultFast),
    workerModel: parseModel(env.WORKER_MODEL ?? '', defaultWorker),
    memoryModel: parseModel(env.MEMORY_MODEL ?? '', defaultFast),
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
  };
}
