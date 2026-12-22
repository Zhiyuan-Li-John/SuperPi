import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai'
import { afterEach, describe, expect, test } from 'vitest'
import { llm } from '../src/llm.ts'
import { extract } from '../src/memory/keeper.ts'

describe('the models the agents think with, and which one thinks where', () => {
  const closing: (() => void)[] = []
  afterEach(() => closing.splice(0).forEach((close) => close()))

  /** A service that speaks OpenAI's chat completions, and keeps what it was asked. */
  const service = async (content = '你好！', rejectSchema = false) => {
    const asked: { url: string; authorization: string | undefined; body: Record<string, unknown> }[] = []
    const server = createServer(async (request: IncomingMessage, response) => {
      let text = ''
      for await (const chunk of request) text += chunk
      asked.push({ url: request.url ?? '', authorization: request.headers.authorization, body: JSON.parse(text) as Record<string, unknown> })
      if (rejectSchema && asked.at(-1)!.body.response_format) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'Unsupported response_format' } }))
        return
      }
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
        `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', model: 'Qwen3.6', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(chunk({ role: 'assistant', reasoning_content: 'thinking' }) + chunk({ content }) + chunk({}, 'stop') + 'data: [DONE]\n\n')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    closing.push(() => server.close())
    return { asked, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` }
  }
  const KEYS = { DEEPSEEK_API_KEY: 'd', OPENAI_API_KEY: 'o' }

  test('only personal local extraction requests a strict record, with a plain fallback on the existing retry', async () => {
    const record = { record: 'Saved "log"\nsecond line', line: 'Saved', person: '' }
    const { asked, url } = await service(JSON.stringify(record), true)
    const { models, minds } = llm({ LLM_DEFAULT: 'local/writer', LLM_LOCAL_URL: url })
    const writer = { models, mind: minds.memory }
    const task = { ticketId: 'abc', title: 'Log', state: 'completed', machine: '', folder: '', createdAt: '', updatedAt: '' }
    expect(await extract(writer, task, 'test')).toBeUndefined()
    expect(asked[0]!.body.response_format).toMatchObject({ type: 'json_schema', json_schema: { strict: true, schema: {
      type: 'object', additionalProperties: false, required: ['record', 'line', 'person'],
      properties: { record: { type: 'string' }, line: { type: 'string' }, person: { type: 'string' } },
    } } })
    expect(await extract(writer, task, 'test', undefined, true)).toEqual(record)
    expect(asked).toHaveLength(2)
    for (const { body } of asked.slice(1)) expect(body.response_format).toBeUndefined()
  })

  test('every place has DeepSeek\'s model, not thinking, where nothing says otherwise', () => {
    const { models, minds } = llm({ DEEPSEEK_API_KEY: 'd' }), flash = { provider: 'deepseek', modelId: 'deepseek-flash', thinking: 'off' }
    expect(minds).toEqual({ router: flash, worker: flash, subagent: flash, lead: flash, member: flash, memory: flash })
    expect(models.getModel('deepseek', 'deepseek-flash')).toBeDefined()
    // What no place uses is not there to be called.
    expect(models.getProvider('openai')).toBeUndefined()
  })

  test('the personal Worker can use Astra 6.3 without changing project or subagent models', () => {
    const { models, minds } = llm({ ...KEYS, LLM_WORKER: 'openai/gpt-6.2-astra:high', LLM_PERSONAL_WORKER: 'openai/gpt-6.3-astra:high' })
    expect(minds.personalWorker).toEqual({ provider: 'openai', modelId: 'gpt-6.3-astra', thinking: 'high' })
    expect(minds.worker.modelId).toBe('gpt-6.2-astra')
    expect(minds.lead).toEqual(minds.worker)
    expect(minds.member).toEqual(minds.worker)
    expect(minds.subagent).toEqual(minds.worker)
    const native = openaiProvider().getModels().find(model => model.id === 'gpt-6.3-astra')
    expect(native).toMatchObject({ api: 'openai-responses', id: 'gpt-6.3-astra', reasoning: true })
    expect(models.getModel('openai', 'gpt-6.3-astra')).toEqual(native)
  })

  test('a place has the model its variable names, thinking as hard as it says: the others the default\'s; the subagents, a project\'s lead and its members the worker\'s', () => {
    const astra = { provider: 'openai', modelId: 'gpt-6.2-astra', thinking: 'high' }, flash = { provider: 'deepseek', modelId: 'deepseek-flash', thinking: 'off' }
    const { models, minds } = llm({ ...KEYS, LLM_WORKER: 'openai/gpt-6.2-astra:high' })
    expect(minds).toEqual({ router: flash, worker: astra, subagent: astra, lead: astra, member: astra, memory: flash })
    expect(models.getModel('openai', 'gpt-6.2-astra')).toMatchObject({ api: 'openai-responses', reasoning: true })

    const each = llm({ ...KEYS, LLM_LOCAL_URL: 'http://127.0.0.1:9/v1', LLM_LOCAL_THINKING: '1', LLM_DEFAULT: 'deepseek/deepseek-flash:high', LLM_ROUTER: 'local/qwen4-35b-a3b',
      LLM_WORKER: 'openai/gpt-6.2-astra:xhigh', LLM_SUBAGENT: 'deepseek/deepseek-flash', LLM_LEAD: 'openai/gpt-6.2-astra:high', LLM_MEMBER: 'deepseek/deepseek-flash:high', LLM_MEMORY: 'local/qwen4-35b-a3b:low' }).minds
    expect(each).toEqual({ router: { provider: 'local', modelId: 'qwen4-35b-a3b', thinking: 'off' }, worker: { ...astra, thinking: 'xhigh' },
      subagent: flash, lead: astra, member: { ...flash, thinking: 'high' }, memory: { provider: 'local', modelId: 'qwen4-35b-a3b', thinking: 'low' } })
    // A model that cannot do without thinking thinks as little as it can.
    expect(llm({ ...KEYS, LLM_DEFAULT: 'openai/gpt-6.2-astra' }).minds.router.thinking).toBe('low')
  })

  test('a model at LLM_LOCAL_URL is any that speaks OpenAI\'s chat completions, at its base URL or its full one, with its key and what the variables say of it', async () => {
    const { asked, url } = await service()
    for (const base of [url, `${url}/chat/completions`, `${url}/`]) {
      const { models, minds } = llm({ LLM_LOCAL_URL: base, LLM_LOCAL_KEY: 'secret', LLM_DEFAULT: 'local/Qwen/Qwen3.6', LLM_LOCAL_CONTEXT: '262144', LLM_LOCAL_PRICE: '0.1,0.4,0.01', LLM_LOCAL_IMAGES: '1' })
      expect(minds.worker).toEqual({ provider: 'local', modelId: 'Qwen/Qwen3.6', thinking: 'off' })
      const found = models.getModel('local', 'Qwen/Qwen3.6')!
      expect(found).toMatchObject({ baseUrl: url, contextWindow: 262_144, maxTokens: 32_768, reasoning: false, input: ['text', 'image'], cost: { input: 0.1, output: 0.4, cacheRead: 0.01 } })
      const answer = await models.complete(found, { messages: [{ role: 'user', content: '你好', timestamp: Date.now() }] })
      expect(answer.content.filter((part) => part.type === 'text').map((part) => part.text).join('')).toBe('你好！')
    }
    expect(asked.map((one) => [one.url, one.authorization, one.body.model])).toEqual(Array(3).fill(['/v1/chat/completions', 'Bearer secret', 'Qwen/Qwen3.6']))
  })

  test('a model there that thinks is told how hard with `reasoning_effort`, and `none` for not at all', async () => {
    const { asked, url } = await service()
    const { models, minds } = llm({ LLM_LOCAL_URL: url, LLM_LOCAL_THINKING: '1', LLM_DEFAULT: 'local/qwen:high', LLM_ROUTER: 'local/qwen', LLM_MEMORY: 'local/qwen:xhigh' })
    const model = models.getModel('local', 'qwen')!, context = { messages: [{ role: 'user' as const, content: 'hi', timestamp: Date.now() }] }
    for (const mind of [minds.worker, minds.router, minds.memory]) {
      const answer = await models.completeSimple(model, context, mind.thinking === 'off' ? {} : { reasoning: mind.thinking })
      expect(answer.content.map((part) => part.type)).toEqual(['thinking', 'text'])
    }
    expect(asked.map((one) => one.body.reasoning_effort)).toEqual(['high', 'none', 'xhigh'])
  })

  test('what is written wrong is refused as the process starts, naming the variable', () => {
    expect(() => llm({})).toThrow('DEEPSEEK_API_KEY is not set: LLM_DEFAULT names a model of DeepSeek')
    expect(() => llm({ DEEPSEEK_API_KEY: 'd', LLM_WORKER: 'openai/gpt-6.2-astra:high' })).toThrow('OPENAI_API_KEY is not set: LLM_WORKER names a model of OpenAI')
    expect(() => llm({ DEEPSEEK_API_KEY: 'd', LLM_ROUTER: 'local/qwen' })).toThrow('LLM_LOCAL_URL is not set: LLM_ROUTER names a model of the service there')
    expect(() => llm({ ...KEYS, LLM_MEMORY: 'deepseek-flash' })).toThrow('LLM_MEMORY is provider/model')
    expect(() => llm({ ...KEYS, LLM_ROUTER: 'anthropic/claude' })).toThrow('LLM_ROUTER names the provider anthropic: there are deepseek, openai, and local')
    expect(() => llm({ ...KEYS, LLM_WORKER: 'openai/gpt-7' })).toThrow('LLM_WORKER names openai/gpt-7: openai has no such model')
    expect(() => llm({ ...KEYS, LLM_WORKER: 'openai/gpt-6.2-astra:off' })).toThrow('LLM_WORKER has openai/gpt-6.2-astra think off: it thinks low, medium, high, xhigh, max')
    expect(() => llm({ ...KEYS, LLM_SUBAGENT: 'deepseek/deepseek-flash:medium' })).toThrow('LLM_SUBAGENT has deepseek/deepseek-flash think medium: it thinks off, low, high, max')
    const local = { LLM_LOCAL_URL: 'http://127.0.0.1:9/v1', LLM_DEFAULT: 'local/qwen' }
    expect(() => llm({ ...local, LLM_DEFAULT: 'local/qwen:high' })).toThrow('LLM_DEFAULT has local/qwen think high: it thinks off')
    expect(() => llm({ ...local, LLM_LOCAL_THINKING: '1', LLM_DEFAULT: 'local/qwen:max' })).toThrow('it thinks off, minimal, low, medium, high, xhigh')
    expect(() => llm({ ...local, LLM_LOCAL_CONTEXT: 'lots' })).toThrow('LLM_LOCAL_CONTEXT is a whole number of tokens')
    expect(() => llm({ ...local, LLM_LOCAL_THINKING: 'yes' })).toThrow('LLM_LOCAL_THINKING is 1 or 0')
    expect(() => llm({ ...local, LLM_LOCAL_PRICE: '1,2' })).toThrow('LLM_LOCAL_PRICE is input,output,cacheRead')
  })
})
