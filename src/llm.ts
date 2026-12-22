import type { ModelThinkingLevel } from '@earendil-works/pi-ai'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { createModels, createProvider, getSupportedThinkingLevels, type MutableModels } from '@earendil-works/pi-ai/models'
import { deepseekProvider } from '@earendil-works/pi-ai/providers/deepseek'
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'

/** A model, and how hard it thinks before it answers. */
export type Mind = { provider: string; modelId: string; thinking: ModelThinkingLevel }

/** Who thinks where: the Router, a ticket's worker, the worker's subagents, a project's lead, its team's members, and memory. */
export type Minds = { router: Mind; worker: Mind; personalWorker?: Mind; subagent: Mind; lead: Mind; member: Mind; memory: Mind }

/** One model in every place. */
export const everywhere = (model: { provider: string; modelId: string }, thinking: ModelThinkingLevel = 'off'): Minds => {
  const mind = { provider: model.provider, modelId: model.modelId, thinking }
  return { router: mind, worker: mind, subagent: mind, lead: mind, member: mind, memory: mind }
}

/** The provider id of the models served at LLM_LOCAL_URL. */
const LOCAL = 'local'
const LEVELS: readonly string[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** What a variable names: a model, and how hard it thinks where the variable says so. */
type Named = { from: string; provider: string; modelId: string; thinking?: ModelThinkingLevel }

const named = (from: string, value: string): Named => {
  const [, provider, rest] = /^([^/\s]+)\/(\S+)$/.exec(value.trim()) ?? []
  if (!provider || !rest) throw new Error(`${from} is provider/model, with :thinking after it where the model is to think, such as openai/gpt-6.3-astra:high`)
  const at = rest.lastIndexOf(':'), level = at > 0 ? rest.slice(at + 1) : ''
  return LEVELS.includes(level) ? { from, provider, modelId: rest.slice(0, at), thinking: level as ModelThinkingLevel } : { from, provider, modelId: rest }
}

/**
 * The models the agents think with, and which one thinks where, from the process's environment.
 *
 * LLM_DEFAULT names the model of every place, as `provider/model` or `provider/model:thinking`; LLM_ROUTER, LLM_WORKER,
 * LLM_SUBAGENT, LLM_LEAD, LLM_MEMBER and LLM_MEMORY name another for their place. A place without a variable has the
 * default's; the worker's subagents, a project's lead and its members have the worker's. LLM_PERSONAL_WORKER only overrides personal tasks. Without `:thinking` a model thinks as little as it can: not at all, where it can do without.
 *
 * The providers: `deepseek` (DEEPSEEK_API_KEY) and `openai` (OPENAI_API_KEY), whose models pi knows, and `local`, any
 * service that speaks OpenAI's chat completions at LLM_LOCAL_URL with the key LLM_LOCAL_KEY. Of a model there pi knows
 * nothing, so the LLM_LOCAL_ variables say it: CONTEXT and MAX_TOKENS its sizes, THINKING=1 that it thinks and takes
 * OpenAI's `reasoning_effort` (`none` for not at all), IMAGES=1 that it reads images, PRICE what a million tokens cost
 * as `input,output,cacheRead`.
 */
export function llm(env: Record<string, string | undefined>): { models: MutableModels; minds: Minds } {
  const at = (name: string, fallback: Named): Named => (env[name]?.trim() ? named(name, env[name]) : fallback)
  const main = named('LLM_DEFAULT', env.LLM_DEFAULT?.trim() || 'deepseek/deepseek-flash'), worker = at('LLM_WORKER', main)
  const places = { router: at('LLM_ROUTER', main), worker, subagent: at('LLM_SUBAGENT', worker), lead: at('LLM_LEAD', worker), member: at('LLM_MEMBER', worker), memory: at('LLM_MEMORY', main) }
  const personal = env.LLM_PERSONAL_WORKER?.trim() ? named('LLM_PERSONAL_WORKER', env.LLM_PERSONAL_WORKER) : undefined
  const models = createModels(), used = [...Object.values(places), ...(personal ? [personal] : [])]
  const first = (provider: string) => used.find((one) => one.provider === provider)
  const keyed = (provider: string, key: string, whose: string) => {
    if (first(provider) && !env[key]) throw new Error(`${key} is not set: ${first(provider)!.from} names a model of ${whose}`)
    return first(provider) !== undefined
  }
  if (keyed('deepseek', 'DEEPSEEK_API_KEY', 'DeepSeek')) models.setProvider(deepseekProvider())
  if (keyed('openai', 'OPENAI_API_KEY', 'OpenAI')) models.setProvider(openaiProvider())
  if (keyed(LOCAL, 'LLM_LOCAL_URL', 'the service there')) {
    const baseUrl = env.LLM_LOCAL_URL!.trim().replace(/\/+$/, '').replace(/\/chat\/completions$/, '')
    const tokens = (name: string, fallback: number) => {
      const value = Number(env[name] || fallback)
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} is a whole number of tokens`)
      return value
    }
    const yes = (name: string) => {
      const value = env[name]?.trim() || '0'
      if (value !== '0' && value !== '1') throw new Error(`${name} is 1 or 0`)
      return value === '1'
    }
    const price = (env.LLM_LOCAL_PRICE?.trim() || '0,0,0').split(',').map(Number)
    if (price.length !== 3 || price.some((part) => !Number.isFinite(part) || part < 0)) throw new Error('LLM_LOCAL_PRICE is input,output,cacheRead: what a million tokens cost')
    // A service of one's own may take no key: it is sent one all the same, which such a service does not read.
    const key = env.LLM_LOCAL_KEY || 'none', thinks = yes('LLM_LOCAL_THINKING'), images = yes('LLM_LOCAL_IMAGES')
    const contextWindow = tokens('LLM_LOCAL_CONTEXT', 128_000), maxTokens = tokens('LLM_LOCAL_MAX_TOKENS', 32_768)
    models.setProvider(createProvider({
      id: LOCAL,
      baseUrl,
      auth: { apiKey: { name: 'API key', resolve: async () => ({ auth: { apiKey: key }, source: 'LLM_LOCAL_KEY' }) } },
      models: [...new Set(used.filter((one) => one.provider === LOCAL).map((one) => one.modelId))].map((id) => ({ id, name: id, api: 'openai-completions' as const, provider: LOCAL, baseUrl,
        // Thinking there is OpenAI's `reasoning_effort`: none, or minimal to xhigh.
        reasoning: thinks, ...(thinks ? { thinkingLevelMap: { off: 'none', xhigh: 'xhigh' } } : {}),
        input: images ? ['text' as const, 'image' as const] : ['text' as const],
        cost: { input: price[0]!, output: price[1]!, cacheRead: price[2]!, cacheWrite: 0 }, contextWindow, maxTokens })),
      api: openAICompletionsApi(),
    }))
  }
  const mind = (one: Named): Mind => {
    if (!models.getProvider(one.provider)) throw new Error(`${one.from} names the provider ${one.provider}: there are deepseek, openai, and local, the service at LLM_LOCAL_URL`)
    const model = models.getModel(one.provider, one.modelId)
    if (!model) throw new Error(`${one.from} names ${one.provider}/${one.modelId}: ${one.provider} has no such model`)
    const levels = getSupportedThinkingLevels(model)
    if (one.thinking && !levels.includes(one.thinking)) throw new Error(`${one.from} has ${one.provider}/${one.modelId} think ${one.thinking}: it thinks ${levels.join(', ')}`)
    return { provider: one.provider, modelId: one.modelId, thinking: one.thinking ?? levels[0] ?? 'off' }
  }
  return { models, minds: { router: mind(places.router), worker: mind(places.worker), ...(personal ? { personalWorker: mind(personal) } : {}), subagent: mind(places.subagent), lead: mind(places.lead), member: mind(places.member), memory: mind(places.memory) } }
}

/** Who thinks where, in a line: for the log of a process that starts. */
export const minded = (minds: Minds): string => Object.entries(minds).map(([place, mind]) => `${place} ${mind.provider}/${mind.modelId}:${mind.thinking}`).join(', ')
