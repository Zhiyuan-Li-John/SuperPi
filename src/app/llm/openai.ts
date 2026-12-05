import { createModels, type Models } from '@earendil-works/pi-ai/models';
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import type { AppConfig, ModelChoice } from '../../config/env.ts';

/**
 * Registers both OpenAI (primary reasoning/worker model) and DeepSeek (fast router/memory/backup)
 * into Pi 1.8.0's unified Models registry.
 */
export function createModelRegistry(config: Pick<AppConfig, 'openaiApiKey' | 'deepseekApiKey'>): Models {
  const models = createModels();
  if (config.openaiApiKey) {
    models.setProvider(openaiProvider());
  }
  if (config.deepseekApiKey) {
    models.setProvider(deepseekProvider());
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
