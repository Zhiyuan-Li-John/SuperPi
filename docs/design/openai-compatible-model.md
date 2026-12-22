# 模型：几家同时配置，按位置指定

**状态：** 已实现  
**日期：** 2026-12-09（替换 12 月 5 日的单模型方案）

## 背景

服务进程原来全局只有一个模型：DeepSeek，或者用 `LLM_BASE_URL` 换成一个 OpenAI 兼容接口。Router、Worker、子代理、记忆用的都是它，思考强度固定为关。要对比模型、要让不同位置用不同档次的模型，都做不到。

## 方案

三个 provider 可以同时配置：

| provider | 接口 | 需要的变量 |
| --- | --- | --- |
| `deepseek` | DeepSeek 官方，模型目录来自 pi-ai | `DEEPSEEK_API_KEY` |
| `openai` | OpenAI 官方（Responses 接口），模型目录来自 pi-ai | `OPENAI_API_KEY` |
| `local` | 任何 OpenAI 兼容的 `/v1/chat/completions`（自建的 sglang、vLLM 等） | `LLM_LOCAL_URL`，可选 `LLM_LOCAL_KEY` |

哪个位置用哪个模型，写作 `provider/模型名`，后面可以加 `:思考强度`：

| 变量 | 位置 | 不设置时 |
| --- | --- | --- |
| `LLM_DEFAULT` | 所有位置的默认 | `deepseek/deepseek-flash` |
| `LLM_ROUTER` | Router | 用 `LLM_DEFAULT` |
| `LLM_WORKER` | Worker | 用 `LLM_DEFAULT` |
| `LLM_SUBAGENT` | Worker 的子代理 | 用 Worker 的 |
| `LLM_LEAD` | 项目的负责人 | 用 Worker 的 |
| `LLM_MEMBER` | 项目的成员 | 用 Worker 的 |
| `LLM_MEMORY` | 记忆 | 用 `LLM_DEFAULT` |

不写思考强度时，用这个模型支持的最低一档：能关的关掉，不能关的（如 GPT-6.3 Astra）用 `low`。

`local` 上的模型 pi-ai 不认识，由变量说明：

| 变量 | 默认值 | 含义 |
| --- | --- | --- |
| `LLM_LOCAL_URL` | 空 | 接口地址，写到 `/v1`；写成完整的 `…/v1/chat/completions` 也可以 |
| `LLM_LOCAL_KEY` | 空 | 接口的 key，以 `Authorization: Bearer` 发送；没有鉴权的服务可以不填 |
| `LLM_LOCAL_CONTEXT` | `128000` | 上下文长度（token），用于判断何时压缩对话 |
| `LLM_LOCAL_MAX_TOKENS` | `32768` | 单次回复的 token 上限 |
| `LLM_LOCAL_THINKING` | `0` | 模型会不会思考。`1` 时用 OpenAI 的 `reasoning_effort` 控制强度（`minimal`、`low`、`medium`、`high`、`xhigh`），不思考时发 `none` |
| `LLM_LOCAL_IMAGES` | `0` | 模型能不能看图 |
| `LLM_LOCAL_PRICE` | `0,0,0` | 每百万 token 的价格：输入、输出、缓存命中的输入，只用于统计费用 |

只有被某个位置用到的 provider 才会注册，所以没用到的那家不需要 key。

### 写错时

服务启动时检查，报错里带变量名：provider 不存在、模型不存在、模型不支持所写的思考强度、缺 key 或地址、数值格式不对。`deploy/install.sh` 在镜像构建好之后先用镜像做同样的检查，配置有错时安装停在这里，不会滚动重启 Pod。

### 已有的对话

Worker 和子代理的模型是每次启动对话时按当前配置设的。改了配置重启之后，已有的 Worker 和它已有的子代理都换成新的模型接着做。

### 工具

`web_search`、`web_fetch`、`ocr` 调用的是 DeepSeek 的专有应用接口，与对话模型无关：配置了 `DEEPSEEK_API_KEY` 时提供，没有配置时不提供。

## 范围

服务进程、单机 `compose.yaml`、`deploy/install.sh` 和 `.env.example` 都认这些变量。安装脚本把 `.env` 里的 `LLM_*` 写进 ConfigMap，三个 key 写进 Secret。

由 Worker 自己决定某个子代理用哪个模型（比如做不出来时换更强的）不在这里，见 `plans/plan.md` 2.2。

## 验证

- L0：`npx tsc`、`npx vitest run`。
- L1：`tests/llm.spec.ts`（解析、缺省、回退、报错、兼容接口的请求）；`tests/cell/minds.spec.ts`（每个位置实际用的模型和思考强度，换配置后已有对话跟着换）。
- L2：在服务器的服务 Pod 里三家模型各调一次；Router 评测换模型跑；Worker 换模型跑一道评测题。
