import type { ModelThinkingLevel } from '@earendil-works/pi-ai';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import {
  createModels,
  createProvider,
  getSupportedThinkingLevels,
  type MutableModels,
} from '@earendil-works/pi-ai/models';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';

/** A model and how hard it thinks before answering. */
export type Mind = {
  provider: string;
  modelId: string;
  thinking: ModelThinkingLevel;
};

/** Independent model + thinking assignment for each role in SuperPi. */
export type Minds = {
  router: Mind;
  worker: Mind;
  subagent: Mind;
  memory: Mind;
};

const LOCAL = 'local';
const LEVELS: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

type Named = {
  from: string;
  provider: string;
  modelId: string;
  thinking?: ModelThinkingLevel;
};

function parseNamed(from: string, value: string): Named {
  const [, provider, rest] = /^([^/\s]+)\/(\S+)$/.exec(value.trim()) ?? [];
  if (!provider || !rest) {
    throw new Error(
      `${from} must be "provider/model" or "provider/model:thinking" (e.g. openai/gpt-6.2-astra:high, deepseek/deepseek-flash:high, local/qwen4-35b-a3b:low).`,
    );
  }
  const at = rest.lastIndexOf(':');
  const level = at > 0 ? rest.slice(at + 1) : '';
  return LEVELS.includes(level)
    ? { from, provider, modelId: rest.slice(0, at), thinking: level as ModelThinkingLevel }
    : { from, provider, modelId: rest };
}

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  const value = Number(raw || fallback);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function parseFlag(raw: string | undefined, name: string): boolean {
  const value = raw?.trim() || '0';
  if (value !== '0' && value !== '1') {
    throw new Error(`${name} must be 1 or 0`);
  }
  return value === '1';
}

/**
 * Configures up to three simultaneous providers (`deepseek`, `openai`, and OpenAI-compatible `local`)
 * and binds `LLM_DEFAULT`, `LLM_ROUTER`, `LLM_WORKER`, `LLM_SUBAGENT`, and `LLM_MEMORY` with strict
 * startup validation (provider keys, model IDs, and supported thinking levels).
 */
export function buildLlmRegistry(env: Record<string, string | undefined>): {
  models: MutableModels;
  minds: Minds;
} {
  const at = (name: string, fallback: Named): Named => (env[name]?.trim() ? parseNamed(name, env[name]!) : fallback);

  // Pick a sensible default if LLM_DEFAULT is omitted
  const inferredDefault = env.LLM_DEFAULT?.trim()
    ? env.LLM_DEFAULT.trim()
    : env.DEEPSEEK_API_KEY?.trim()
      ? 'deepseek/deepseek-flash'
      : env.OPENAI_API_KEY?.trim()
        ? 'openai/gpt-5.4-mini'
        : env.LLM_LOCAL_URL?.trim()
          ? `local/${(env.LLM_LOCAL_MODEL || env.LLM_MODEL || 'qwen4-35b-a3b').trim()}`
          : 'deepseek/deepseek-flash';

  const main = parseNamed('LLM_DEFAULT', inferredDefault);
  const worker = at('LLM_WORKER', main);
  const places = {
    router: at('LLM_ROUTER', main),
    worker,
    subagent: at('LLM_SUBAGENT', worker),
    memory: at('LLM_MEMORY', main),
  };

  const models = createModels();
  const used = Object.values(places);
  const firstUsing = (provider: string) => used.find((one) => one.provider === provider);
  const needKey = (provider: string, keyName: string, label: string) => {
    const hit = firstUsing(provider);
    if (hit && !env[keyName]?.trim()) {
      throw new Error(`${keyName} is not set, but ${hit.from} selects a ${label} model (${hit.provider}/${hit.modelId}).`);
    }
    return hit !== undefined;
  };

  if (needKey('deepseek', 'DEEPSEEK_API_KEY', 'DeepSeek')) {
    models.setProvider(deepseekProvider());
  }
  if (needKey('openai', 'OPENAI_API_KEY', 'OpenAI')) {
    models.setProvider(openaiProvider());
  }
  if (needKey(LOCAL, 'LLM_LOCAL_URL', 'local OpenAI-compatible')) {
    const baseUrl = env.LLM_LOCAL_URL!.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
    const apiKey = env.LLM_LOCAL_KEY?.trim() || 'none';
    const thinks = parseFlag(env.LLM_LOCAL_THINKING, 'LLM_LOCAL_THINKING');
    const images = parseFlag(env.LLM_LOCAL_IMAGES, 'LLM_LOCAL_IMAGES');
    const contextWindow = parsePositiveInt(env.LLM_LOCAL_CONTEXT, 128_000, 'LLM_LOCAL_CONTEXT');
    const maxTokens = parsePositiveInt(env.LLM_LOCAL_MAX_TOKENS, 32_768, 'LLM_LOCAL_MAX_TOKENS');
    const price = (env.LLM_LOCAL_PRICE?.trim() || '0,0,0').split(',').map(Number);
    if (price.length !== 3 || price.some((p) => !Number.isFinite(p) || p < 0)) {
      throw new Error('LLM_LOCAL_PRICE must be "input,output,cacheRead" (USD per million tokens)');
    }

    const localModelIds = [...new Set(used.filter((one) => one.provider === LOCAL).map((one) => one.modelId))];
    models.setProvider(
      createProvider({
        id: LOCAL,
        baseUrl,
        auth: {
          apiKey: {
            name: 'LLM_LOCAL_KEY',
            resolve: async () => ({ auth: { apiKey }, source: 'LLM_LOCAL_KEY' }),
          },
        },
        models: localModelIds.map((id) => ({
          id,
          name: id,
          api: 'openai-completions' as const,
          provider: LOCAL,
          baseUrl,
          reasoning: thinks,
          ...(thinks ? { thinkingLevelMap: { off: 'none', xhigh: 'xhigh' } } : {}),
          input: images ? (['text', 'image'] as const) : (['text'] as const),
          cost: { input: price[0]!, output: price[1]!, cacheRead: price[2]!, cacheWrite: 0 },
          contextWindow,
          maxTokens,
        })),
        api: openAICompletionsApi(),
      }),
    );
  }

  const resolveMind = (one: Named): Mind => {
    if (!models.getProvider(one.provider)) {
      throw new Error(
        `${one.from} names unsupported provider "${one.provider}". Supported providers: deepseek, openai, local.`,
      );
    }
    const model = models.getModel(one.provider, one.modelId);
    if (!model) {
      throw new Error(`${one.from} names "${one.provider}/${one.modelId}", which does not exist in ${one.provider}.`);
    }
    const levels = getSupportedThinkingLevels(model);
    if (one.thinking && !levels.includes(one.thinking)) {
      throw new Error(
        `${one.from} requests thinking="${one.thinking}" for ${one.provider}/${one.modelId}, which supports: ${levels.join(', ')}.`,
      );
    }
    return {
      provider: one.provider,
      modelId: one.modelId,
      thinking: one.thinking ?? levels[0] ?? 'off',
    };
  };

  return {
    models,
    minds: {
      router: resolveMind(places.router),
      worker: resolveMind(places.worker),
      subagent: resolveMind(places.subagent),
      memory: resolveMind(places.memory),
    },
  };
}

export function formatMinds(minds: Minds): string {
  return Object.entries(minds)
    .map(([place, mind]) => `${place}=${mind.provider}/${mind.modelId}:${mind.thinking}`)
    .join(', ');
}
