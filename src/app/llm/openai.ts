import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { createModels, createProvider, type Models } from '@earendil-works/pi-ai/models';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { AppConfig, ModelChoice } from '../../config/env.ts';

/**
 * Registers OpenAI, DeepSeek, and optional OpenAI-compatible (`LLM_BASE_URL`) providers
 * into Pi 1.8.0's unified Models registry.
 */
export function createModelRegistry(
  config: Pick<AppConfig, 'openaiApiKey' | 'deepseekApiKey' | 'compatibleLlm'>,
): Models {
  const models = createModels();
  if (config.openaiApiKey) {
    models.setProvider(openaiProvider());
  }
  if (config.deepseekApiKey) {
    models.setProvider(deepseekProvider());
  }
  if (config.compatibleLlm) {
    const compat = config.compatibleLlm;
    models.setProvider(
      createProvider({
        id: 'openai-compatible',
        baseUrl: compat.baseUrl,
        auth: {
          apiKey: {
            name: 'LLM_API_KEY',
            resolve: async () => ({ auth: { apiKey: compat.apiKey }, source: 'LLM_API_KEY' }),
          },
        },
        models: [
          {
            id: compat.modelId,
            name: compat.modelId,
            api: 'openai-completions',
            provider: 'openai-compatible',
            baseUrl: compat.baseUrl,
            reasoning: false,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: compat.contextWindow,
            maxTokens: compat.maxTokens,
          },
        ],
        api: openAICompletionsApi(),
      }),
    );
  }
  return models;
}

/**
 * Validates that a configured model exists in the pi-ai 1.8.0 catalog, falling back to the
 * provider's first available chat model if a newer/custom alias is not matched.
 */
export function resolveModelChoice(models: Models, desired: ModelChoice): ModelChoice {
  if (models.getModel(desired.provider, desired.modelId)) return desired;
  const available = models.getModels(desired.provider);
  if (available.length > 0) {
    return { provider: desired.provider, modelId: available[0]!.id };
  }
  const all = models.getAllModels();
  if (all.length > 0) {
    return { provider: all[0]!.provider as ModelChoice['provider'], modelId: all[0]!.id };
  }
  throw new Error(`No models available in registry for ${desired.provider}:${desired.modelId}`);
}
