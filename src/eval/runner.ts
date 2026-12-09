import { execSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context';
import {
  AgentDoc,
  AssistantEntry,
  CompactionTask,
  createRegistry,
  defineExtension,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  ROOT_CONVERSATION_ID,
  section,
  type ToolRegistration,
  ToolTask,
  type UsageState,
} from '@earendil-works/pi-durable';
import { createNodePiImages } from '@earendil-works/pi-durable/images/pi-images/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { createEditTool, createReadTool, createWriteTool, type ImageProcessor } from '@earendil-works/pi-durable/tools';
import { obj, str } from '@earendil-works/pi-schema';
import { createDeepSeekToolsClient } from '../app/llm/deepseek.ts';
import { buildLlmRegistry, formatMinds, type Mind } from '../app/llm/registry.ts';
import { WORKER_PROMPT } from '../app/prompts.ts';
import { createBoundedBashTool } from '../app/tools/bash.ts';
import { createWebFetchTool } from '../app/tools/deepseek-fetch.ts';
import { createOcrTool } from '../app/tools/deepseek-ocr.ts';
import { createWebSearchTool } from '../app/tools/deepseek-search.ts';
import { waitUntilHarnessRests } from '../app/worker/activity.ts';
import { createSubagentExtension } from '../app/worker/subagents.ts';
import {
  ensureRemotePiEnvBinary,
  gradeBenchmarkContainer,
  type RemoteDockerConfig,
  removeBenchmarkContainer,
  startBenchmarkContainer,
} from './docker-env.ts';
import { loadTb2Tasks, selectStratifiedTasks, type Tb2Task } from './tb2.ts';

type CliArgs = {
  dataset: string;
  out: string;
  tasks?: string[];
  count: number;
  concurrency: number;
  maxCostUsd: number;
  evalHost: string;
  wslDistro: string;
  proxyUrl?: string;
  maxTurns: number;
  bashTimeoutSeconds: number;
  maxTaskTimeoutSec: number;
};

type TaskResult = {
  taskId: string;
  difficulty: Tb2Task['difficulty'];
  category: string;
  dockerImage: string;
  passed: boolean;
  reward: string;
  status: 'passed' | 'failed' | 'infra_error';
  failureTags: string[];
  error?: string;
  startedAt: string;
  finishedAt: string;
  durationSec: number;
  gradeDurationSec: number;
  turns: number;
  toolCalls: number;
  subagentCalls: number;
  bashTimeouts: number;
  truncatedOutputs: number;
  compactionCount: number;
  turnLimitHit: boolean;
  agentTimedOut: boolean;
  costUsd: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  modelsUsage: Record<string, { costUsd: number; input: number; cacheRead: number; output: number }>;
  finalAnswerPreview: string;
};

function parseCli(argv: string[]): CliArgs {
  const get = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const nowTag = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const rawTasks = get('--tasks');
  const evalHost = get('--eval-host') || process.env.EVAL_SSH_TARGET || '';
  if (!evalHost) {
    throw new Error('Missing --eval-host (or EVAL_SSH_TARGET env var, e.g. user@eval-host)');
  }
  return {
    dataset: resolve(get('--dataset') || '/srv/superpi/eval/terminal-bench-2'),
    out: resolve(get('--out') || `/srv/superpi/eval-runs/tb2-${nowTag}`),
    tasks: rawTasks ? rawTasks.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    count: Number(get('--count') || '50'),
    concurrency: Math.max(1, Number(get('--concurrency') || '4')),
    maxCostUsd: Math.max(0.5, Number(get('--max-cost') || '50')),
    evalHost,
    wslDistro: get('--wsl-distro') || process.env.EVAL_WSL_DISTRO || 'Ubuntu-24.04',
    proxyUrl: get('--proxy') ?? process.env.EVAL_PROXY_URL ?? undefined,
    maxTurns: Math.max(10, Number(get('--max-turns') || '200')),
    bashTimeoutSeconds: Math.max(15, Number(get('--bash-timeout') || '120')),
    maxTaskTimeoutSec: Math.max(120, Number(get('--max-task-timeout') || '1200')),
  };
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return String(tokens);
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((b: { type?: string; text?: string }) => (b.type === 'text' && b.text ? [b.text] : []))
    .join('\n')
    .trim();
}

function summarizeUsage(state: UsageState) {
  let costUsd = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  const modelsUsage: TaskResult['modelsUsage'] = {};
  for (const [key, u] of Object.entries(state.models)) {
    const cost = u.cost?.total ?? 0;
    const inp = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    const cr = u.cacheRead ?? 0;
    const out = u.output ?? 0;
    costUsd += cost;
    inputTokens += inp;
    cacheReadTokens += cr;
    outputTokens += out;
    modelsUsage[key] = { costUsd: Number(cost.toFixed(6)), input: inp, cacheRead: cr, output: out };
  }
  for (const u of Object.values(state.tools)) {
    costUsd += u.cost?.total ?? 0;
  }
  return { costUsd, inputTokens, cacheReadTokens, outputTokens, modelsUsage };
}

function isLikelyTruncated(tool: string, text: string): boolean {
  if (!text) return false;
  if (tool === 'web_search' && text.length >= 23_500) return true;
  if (tool === 'web_fetch' && text.length >= 39_500) return true;
  if (tool === 'ocr' && text.length >= 47_500) return true;
  if ((tool === 'bash' || tool === 'read') && (text.includes('truncated') || text.includes('spilled') || text.includes('omitted'))) {
    return true;
  }
  return false;
}

function classifyFailureTags(r: Omit<TaskResult, 'failureTags'>): string[] {
  if (r.passed) return [];
  const tags: string[] = [];
  if (r.status === 'infra_error') tags.push('env_infra');
  if (r.agentTimedOut) tags.push('agent_timeout');
  if (r.turnLimitHit) tags.push('turn_limit');
  if (r.bashTimeouts > 0) tags.push('bash_timeout');
  if (r.truncatedOutputs > 0) tags.push('truncated_output');
  if (r.compactionCount > 0) tags.push('compaction_triggered');
  if (!tags.length) tags.push('reasoning_or_verification');
  return tags;
}

function gitCommitShort(): string {
  try {
    return execSync('git rev-parse --short HEAD', { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

function writeSummary(outDir: string, meta: Record<string, unknown>, results: TaskResult[], state: string) {
  const passed = results.filter((r) => r.passed).length;
  const infraErrors = results.filter((r) => r.status === 'infra_error').length;
  const graded = results.length - infraErrors;
  const totalCost = results.reduce((s, r) => s + r.costUsd, 0);
  const totalIn = results.reduce((s, r) => s + r.inputTokens, 0);
  const totalCache = results.reduce((s, r) => s + r.cacheReadTokens, 0);
  const avgTurns = results.length ? results.reduce((s, r) => s + r.turns, 0) / results.length : 0;
  const avgSec = results.length ? results.reduce((s, r) => s + r.durationSec, 0) / results.length : 0;
  const subagentUsed = results.filter((r) => r.subagentCalls > 0).length;
  const compacted = results.filter((r) => r.compactionCount > 0).length;
  const truncated = results.filter((r) => r.truncatedOutputs > 0).length;

  const byDifficulty: Record<string, { total: number; passed: number; costUsd: number }> = {};
  const byTag: Record<string, number> = {};
  for (const r of results) {
    const d = (byDifficulty[r.difficulty] ??= { total: 0, passed: 0, costUsd: 0 });
    d.total += 1;
    if (r.passed) d.passed += 1;
    d.costUsd += r.costUsd;
    for (const tag of r.failureTags) byTag[tag] = (byTag[tag] ?? 0) + 1;
  }

  const summary = {
    state,
    updatedAt: new Date().toISOString(),
    ...meta,
    counts: {
      completed: results.length,
      passed,
      failed: results.length - passed - infraErrors,
      infraErrors,
      passRate: results.length ? Number(((passed / results.length) * 100).toFixed(2)) : 0,
      passRateExclInfra: graded ? Number(((passed / graded) * 100).toFixed(2)) : 0,
    },
    efficiency: {
      totalCostUsd: Number(totalCost.toFixed(4)),
      avgCostUsd: results.length ? Number((totalCost / results.length).toFixed(4)) : 0,
      avgTurns: Number(avgTurns.toFixed(1)),
      avgDurationSec: Number(avgSec.toFixed(1)),
      cacheHitRatio: totalIn ? Number(((totalCache / totalIn) * 100).toFixed(1)) : 0,
      tasksUsingSubagent: subagentUsed,
      tasksWithCompaction: compacted,
      tasksWithTruncation: truncated,
    },
    byDifficulty,
    failureTags: byTag,
  };

  writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));

  const slowest = [...results].sort((a, b) => b.durationSec - a.durationSec).slice(0, 8);
  const costliest = [...results].sort((a, b) => b.costUsd - a.costUsd).slice(0, 8);
  const failedList = results.filter((r) => !r.passed);

  const md = [
    `# SuperPi Terminal-Bench 2.0 Eval Summary (${state})`,
    '',
    `- Updated: ${summary.updatedAt}`,
    `- Commit: \`${meta.commit}\` | Models: \`${meta.modelsLabel}\``,
    `- Pass Rate: **${passed}/${results.length} (${summary.counts.passRate}%)** (excl. ${infraErrors} infra errors: ${passed}/${graded} = ${summary.counts.passRateExclInfra}%)`,
    `- Total Cost: **$${summary.efficiency.totalCostUsd.toFixed(4)}** (avg $${summary.efficiency.avgCostUsd.toFixed(4)}/task) | Avg Turns: ${summary.efficiency.avgTurns} | Avg Time: ${summary.efficiency.avgDurationSec}s`,
    `- Prompt Cache Hit Ratio: ${summary.efficiency.cacheHitRatio}% | Subagent Used: ${subagentUsed}/${results.length} | Compaction Triggered: ${compacted} | Output Truncated: ${truncated}`,
    '',
    '## By Difficulty',
    '| Difficulty | Passed | Total | Pass Rate | Cost (USD) |',
    '| :--- | :---: | :---: | :---: | :---: |',
    ...Object.entries(byDifficulty).map(
      ([k, v]) => `| ${k} | ${v.passed} | ${v.total} | ${((v.passed / v.total) * 100).toFixed(1)}% | $${v.costUsd.toFixed(4)} |`,
    ),
    '',
    '## Failure Root-Cause Tags',
    ...(Object.keys(byTag).length
      ? Object.entries(byTag)
          .sort((a, b) => b[1] - a[1])
          .map(([k, v]) => `- \`${k}\`: ${v}`)
      : ['- (none)']),
    '',
    '## Costliest Tasks',
    '| Task | Status | Cost | Turns | Time | Subagents | Truncated | Compacted | Tags |',
    '| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |',
    ...costliest.map(
      (r) =>
        `| ${r.taskId} | ${r.status} | $${r.costUsd.toFixed(4)} | ${r.turns} | ${r.durationSec.toFixed(0)}s | ${r.subagentCalls} | ${r.truncatedOutputs} | ${r.compactionCount} | ${r.failureTags.join(', ')} |`,
    ),
    '',
    '## Slowest Tasks',
    ...slowest.map((r) => `- \`${r.taskId}\` (${r.status}): ${r.durationSec.toFixed(0)}s, ${r.turns} turns, $${r.costUsd.toFixed(4)}`),
    '',
    `## Failed / Errored Tasks (${failedList.length})`,
    ...failedList.map(
      (r) =>
        `- \`${r.taskId}\` [${r.difficulty}/${r.category}] (${r.status}) — tags: ${r.failureTags.join(', ')} | ${r.turns} turns | $${r.costUsd.toFixed(4)}${r.error ? ` | err: ${r.error.slice(0, 140)}` : ''}`,
    ),
    '',
  ].join('\n');

  writeFileSync(join(outDir, 'summary.md'), md);
}

async function runSingleTask(options: {
  task: Tb2Task;
  outDir: string;
  dockerCfg: RemoteDockerConfig;
  models: ReturnType<typeof buildLlmRegistry>['models'];
  workerMind: Mind;
  subagentMind: Mind;
  deepseekApiKey: string;
  images: ImageProcessor;
  maxTurns: number;
  bashTimeoutSeconds: number;
  maxTaskTimeoutSec: number;
  runTag: string;
}): Promise<TaskResult> {
  const { task, outDir, dockerCfg, models, workerMind, subagentMind, deepseekApiKey, images } = options;
  const taskOutDir = join(outDir, 'tasks', task.id);
  mkdirSync(taskOutDir, { recursive: true });
  const tracePath = join(taskOutDir, 'trace.jsonl');
  const dbPath = join(taskOutDir, 'ticket.sqlite');
  const logTrace = (evt: Record<string, unknown>) => {
    appendFileSync(tracePath, `${JSON.stringify({ at: new Date().toISOString(), ...evt })}\n`);
  };

  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const safeId = task.id.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 36);
  const containerName = `sp-eval-${options.runTag}-${safeId}`;

  let turns = 0;
  let toolCalls = 0;
  let subagentCalls = 0;
  let bashTimeouts = 0;
  let truncatedOutputs = 0;
  let compactionCount = 0;
  let turnLimitHit = false;
  let agentTimedOut = false;
  let finalAnswer = '';
  let usageSummary = { costUsd: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, modelsUsage: {} as TaskResult['modelsUsage'] };
  let gradeDurationSec = 0;

  let container: Awaited<ReturnType<typeof startBenchmarkContainer>> | undefined;
  let harness: Harness | undefined;

  try {
    logTrace({ event: 'container_start', image: task.dockerImage, containerName });
    container = await startBenchmarkContainer(dockerCfg, {
      taskId: task.id,
      containerName,
      image: task.dockerImage,
      cpus: task.cpus,
      memoryMb: task.memoryMb,
      allowInternet: task.allowInternet,
    });
    logTrace({ event: 'container_ready', workDir: container.workDir });

    const registry = createRegistry();
    const codingTools: ToolRegistration[] = [
      createReadTool({ images }),
      createWriteTool(),
      createEditTool(),
      createBoundedBashTool(options.bashTimeoutSeconds),
    ] as ToolRegistration[];
    registry.install(defineExtension({ name: 'coding-tools', tools: codingTools }));

    const cloudTools: ToolRegistration[] = [];
    if (deepseekApiKey && task.allowInternet) {
      const ds = createDeepSeekToolsClient({ apiKey: deepseekApiKey });
      cloudTools.push(createWebSearchTool(ds), createWebFetchTool(ds), createOcrTool(ds));
      registry.install(defineExtension({ name: 'toolbox', tools: cloudTools }));
    }

    const sharedTools: ToolRegistration[] = [...codingTools, ...cloudTools];
    const subagentExt = createSubagentExtension({
      mind: subagentMind,
      machineName: `eval-docker:${task.id}`,
      homeFolder: container.workDir,
      tools: sharedTools,
      turns: options.maxTurns,
    });
    registry.install(subagentExt.extension);

    const askHumanStub = defineTool({
      name: 'ask_human',
      description: 'Pause this Ticket and ask the user a concrete question or approval request.',
      parameters: obj({ question: str({ minLength: 1, maxLength: 2000 }) }),
      execute: async ({ question }) => {
        logTrace({ event: 'ask_human_blocked', question });
        return {
          output: [
            {
              type: 'text' as const,
              text: 'No human is available in this automated benchmark environment. Make your best judgment and complete the task autonomously.',
            },
          ],
        };
      },
    }) as ToolRegistration;

    let ownConversationId: number | undefined;
    const ownOnly = (render: () => string | undefined) => (input: { conversationId: number }) =>
      input.conversationId === ownConversationId ? render() : undefined;

    const meter = { startedAt: Date.now(), turn: 0, lastInputTokens: 0, runCostUsd: 0 };
    const toolStarts = new Map<string, number>();

    registry.install(
      defineExtension({
        name: 'superpi-eval-worker',
        tools: [askHumanStub],
        sections: [
          section('worker', ownOnly(() => WORKER_PROMPT)),
          section(
            'machine',
            ownOnly(
              () =>
                `## Execution Machine: eval-docker (${task.id})\nMode: docker\nWorkspace: ${container!.workDir}`,
            ),
          ),
        ],
        hooks: [
          hook(GenerationTask, {
            beforeRequest: (request, api) => {
              if (api.conversationId !== ownConversationId) return undefined;
              meter.turn += 1;
              turns = meter.turn;
              const lastIdx = request.messages.length - 1;
              const last = request.messages[lastIdx];
              if (!last || (last.role !== 'user' && last.role !== 'toolResult')) return undefined;
              const elapsedSec = Math.max(0, Math.round((Date.now() - meter.startedAt) / 1000));
              const estCtx =
                meter.lastInputTokens > 0
                  ? meter.lastInputTokens
                  : Math.round(JSON.stringify(request.messages).length / 4);
              const ctxWindow = models.getModel(workerMind.provider, workerMind.modelId)?.contextWindow;
              const ctxLabel = `${meter.lastInputTokens > 0 ? '' : '~'}${formatCompactTokens(estCtx)}${
                ctxWindow ? `/${formatCompactTokens(ctxWindow)}` : ''
              }`;
              const meterLine = `[meter: turn ${meter.turn}/${options.maxTurns} | ctx ${ctxLabel} | elapsed ${elapsedSec}s | cost $${meter.runCostUsd.toFixed(4)}]`;
              const existing =
                typeof last.content === 'string'
                  ? [{ type: 'text' as const, text: last.content }]
                  : last.content;
              return {
                messages: request.messages.map((msg, idx) =>
                  idx === lastIdx
                    ? ({ ...msg, content: [...existing, { type: 'text' as const, text: `\n\n${meterLine}` }] } as typeof msg)
                    : msg,
                ),
              };
            },
            afterResponse: (message, api) => {
              const agentTag = api.conversationId === ownConversationId ? 'worker' : `subagent-${api.conversationId}`;
              const u = message.usage;
              if (api.conversationId === ownConversationId && u) {
                const inp = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
                if (inp > 0) meter.lastInputTokens = inp;
                meter.runCostUsd += u.cost?.total ?? 0;
              }
              logTrace({
                event: 'generation',
                agent: agentTag,
                turn: api.conversationId === ownConversationId ? meter.turn : undefined,
                model: `${message.provider}/${message.model}`,
                stopReason: message.stopReason,
                input: u ? (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) : 0,
                cacheRead: u?.cacheRead ?? 0,
                output: u?.output ?? 0,
                costUsd: u?.cost?.total ?? 0,
              });
            },
          }),
          hook(CompactionTask, {
            beforeCompact: (_input, api) => {
              compactionCount += 1;
              logTrace({
                event: 'compaction',
                agent: api.conversationId === ownConversationId ? 'worker' : `subagent-${api.conversationId}`,
                turn: meter.turn,
                lastInputTokens: meter.lastInputTokens,
              });
              return undefined;
            },
          }),
          hook(ToolTask, {
            beforeTool: (call, api) => {
              const { id, name, arguments: args } = call as {
                id?: string;
                name?: string;
                arguments?: Record<string, unknown>;
              };
              toolCalls += 1;
              if (name === 'subagent') subagentCalls += 1;
              const callKey = `${api.conversationId}:${id ?? toolCalls}`;
              toolStarts.set(callKey, Date.now());
              logTrace({
                event: 'tool_start',
                agent: api.conversationId === ownConversationId ? 'worker' : `subagent-${api.conversationId}`,
                turn: meter.turn,
                tool: name,
                args: JSON.stringify(args ?? {}).slice(0, 400),
              });
              return undefined;
            },
            afterTool: (call, result, api) => {
              const { id, name } = call as { id?: string; name?: string };
              const callKey = `${api.conversationId}:${id ?? ''}`;
              const started = toolStarts.get(callKey);
              toolStarts.delete(callKey);
              const outText = extractText((result as { output?: unknown }).output);
              const isErr = Boolean((result as { isError?: boolean }).isError);
              const truncated = isLikelyTruncated(name ?? '', outText);
              if (truncated) truncatedOutputs += 1;
              if (name === 'bash' && (outText.includes('Command stopped after') || outText.includes('Command timed out'))) {
                bashTimeouts += 1;
              }
              logTrace({
                event: 'tool_end',
                agent: api.conversationId === ownConversationId ? 'worker' : `subagent-${api.conversationId}`,
                turn: meter.turn,
                tool: name,
                durationMs: started ? Date.now() - started : undefined,
                outputChars: outText.length,
                truncated,
                isError: isErr,
              });
              return undefined;
            },
          }),
        ],
      }),
    );

    harness = await Harness.open(
      await openNodeSqliteStorage(dbPath),
      {
        models,
        registry,
        env: async (target) => {
          const agentState = await target.read.snapshot(AgentDoc, target.conversationId, CONTEXT);
          const folder = (agentState as { cwd?: string } | undefined)?.cwd || container!.workDir;
          return container!.envAt(folder);
        },
      },
      CONTEXT,
    );

    const allWorkerTools = [...sharedTools, askHumanStub, subagentExt.tool];
    const agentCfg = {
      model: { provider: workerMind.provider, modelId: workerMind.modelId },
      thinkingLevel: workerMind.thinking,
      cwd: container.workDir,
      maxTurns: options.maxTurns,
      tools: allWorkerTools,
    };
    const root = await harness.root(CONTEXT, { agent: agentCfg });
    ownConversationId = root.id;
    await root.configure({ ...agentCfg, instructions: null }, CONTEXT);
    harness.resume();

    const firstMsg = JSON.stringify({
      kind: 'ticket',
      ticket_id: `eval-${task.id}`,
      title: task.id,
      machine: `eval-docker:${task.id}`,
      cwd: container.workDir,
      user_message: task.instruction,
    });

    const submission = await root.submit(
      { type: 'input', content: firstMsg, requestId: `eval-${task.id}-1` },
      CONTEXT,
    );

    const timeoutSec = Math.min(task.agentTimeoutSec, options.maxTaskTimeoutSec);
    const timeoutTimer = setTimeout(() => {
      agentTimedOut = true;
      logTrace({ event: 'agent_timeout', timeoutSec });
      void root.abort(CONTEXT, { background: true }).catch(() => {});
    }, timeoutSec * 1000);

    let settled: Awaited<ReturnType<typeof submission.wait>>;
    try {
      settled = await submission.wait(CONTEXT);
      const failure = await waitUntilHarnessRests(harness, root);
      if (failure?.reason === 'turn_limit') turnLimitHit = true;
    } finally {
      clearTimeout(timeoutTimer);
    }

    if (settled.status === 'done' && settled.answer !== undefined) {
      const entry = await harness.commit((tx) => tx.entry(AssistantEntry, settled.answer!), CONTEXT);
      finalAnswer = extractText(entry?.model?.at(-1)?.content);
    }
    usageSummary = summarizeUsage(await harness.usage(CONTEXT));

    await harness.close(CONTEXT);
    harness = undefined;
    container.closeConnection();

    // Grade with official Terminal-Bench 2.0 test.sh
    const g0 = Date.now();
    logTrace({ event: 'grade_start' });
    const grade = await gradeBenchmarkContainer(dockerCfg, {
      containerName,
      taskDir: task.dir,
      workDir: container.workDir,
      timeoutSec: task.verifierTimeoutSec,
    });
    gradeDurationSec = (Date.now() - g0) / 1000;
    writeFileSync(join(taskOutDir, 'grader.log'), grade.output);
    logTrace({ event: 'grade_end', passed: grade.passed, reward: grade.reward, exitCode: grade.exitCode, gradeDurationSec });

    const base: Omit<TaskResult, 'failureTags'> = {
      taskId: task.id,
      difficulty: task.difficulty,
      category: task.category,
      dockerImage: task.dockerImage,
      passed: grade.passed,
      reward: grade.reward,
      status: grade.passed ? 'passed' : 'failed',
      startedAt,
      finishedAt: new Date().toISOString(),
      durationSec: Number(((Date.now() - t0) / 1000).toFixed(2)),
      gradeDurationSec: Number(gradeDurationSec.toFixed(2)),
      turns,
      toolCalls,
      subagentCalls,
      bashTimeouts,
      truncatedOutputs,
      compactionCount,
      turnLimitHit,
      agentTimedOut,
      ...usageSummary,
      finalAnswerPreview: finalAnswer.slice(0, 500),
    };
    const result: TaskResult = { ...base, failureTags: classifyFailureTags(base) };
    writeFileSync(join(taskOutDir, 'eval.json'), JSON.stringify(result, null, 2));
    return result;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logTrace({ event: 'infra_error', error: msg });
    if (harness) {
      usageSummary = summarizeUsage(await harness.usage(CONTEXT).catch(() => ({ models: {}, tools: {} })));
      await harness.close(CONTEXT).catch(() => {});
    }
    container?.closeConnection();
    const base: Omit<TaskResult, 'failureTags'> = {
      taskId: task.id,
      difficulty: task.difficulty,
      category: task.category,
      dockerImage: task.dockerImage,
      passed: false,
      reward: '0',
      status: 'infra_error',
      error: msg,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationSec: Number(((Date.now() - t0) / 1000).toFixed(2)),
      gradeDurationSec: Number(gradeDurationSec.toFixed(2)),
      turns,
      toolCalls,
      subagentCalls,
      bashTimeouts,
      truncatedOutputs,
      compactionCount,
      turnLimitHit,
      agentTimedOut,
      ...usageSummary,
      finalAnswerPreview: finalAnswer.slice(0, 500),
    };
    const result: TaskResult = { ...base, failureTags: classifyFailureTags(base) };
    writeFileSync(join(taskOutDir, 'eval.json'), JSON.stringify(result, null, 2));
    return result;
  } finally {
    await removeBenchmarkContainer(dockerCfg, containerName);
  }
}

async function main(): Promise<void> {
  const args = parseCli(process.argv.slice(2));
  mkdirSync(args.out, { recursive: true });

  const { models, minds } = buildLlmRegistry(process.env);
  const deepseekApiKey = (process.env.DEEPSEEK_API_KEY ?? '').trim();
  const allTasks = loadTb2Tasks(args.dataset);
  const selectedTasks = args.tasks?.length
    ? args.tasks
        .map((id) => allTasks.find((t) => t.id === id))
        .filter((t): t is Tb2Task => Boolean(t))
    : selectStratifiedTasks(allTasks, args.count);

  if (!selectedTasks.length) {
    throw new Error(`No matching TB2 tasks found in ${args.dataset}`);
  }

  const dockerCfg: RemoteDockerConfig = {
    sshTarget: args.evalHost,
    wslDistro: args.wslDistro,
    proxyUrl: args.proxyUrl,
  };

  console.log(`[eval] Staging pi-env linux-x64 daemon on ${args.evalHost} (${args.wslDistro})...`);
  await ensureRemotePiEnvBinary(dockerCfg);

  const images = await createNodePiImages();
  const commit = gitCommitShort();
  const modelsLabel = formatMinds(minds);
  const runTag = String(Date.now()).slice(-6);
  const startedAt = new Date().toISOString();

  const meta = {
    commit,
    modelsLabel,
    minds,
    dataset: args.dataset,
    outDir: args.out,
    concurrency: args.concurrency,
    maxCostUsd: args.maxCostUsd,
    maxTurns: args.maxTurns,
    bashTimeoutSeconds: args.bashTimeoutSeconds,
    totalTasks: selectedTasks.length,
    taskIds: selectedTasks.map((t) => t.id),
  };
  writeFileSync(join(args.out, 'config.json'), JSON.stringify(meta, null, 2));

  // Resume support if results.jsonl already exists
  const resultsPath = join(args.out, 'results.jsonl');
  const results: TaskResult[] = [];
  const doneIds = new Set<string>();
  if (existsSync(resultsPath)) {
    for (const line of readFileSync(resultsPath, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      const r = JSON.parse(line) as TaskResult;
      results.push(r);
      doneIds.add(r.taskId);
    }
  }

  const queue = selectedTasks.filter((t) => !doneIds.has(t.id));
  const runningSet = new Set<string>();
  let totalCostUsd = results.reduce((s, r) => s + r.costUsd, 0);
  let stoppedByBudget = false;

  const writeStatus = (state: 'running' | 'completed' | 'stopped_budget') => {
    const passed = results.filter((r) => r.passed).length;
    const infraErrors = results.filter((r) => r.status === 'infra_error').length;
    writeFileSync(
      join(args.out, 'status.json'),
      JSON.stringify(
        {
          state,
          startedAt,
          updatedAt: new Date().toISOString(),
          commit,
          models: modelsLabel,
          total: selectedTasks.length,
          completed: results.length,
          passed,
          failed: results.length - passed - infraErrors,
          infraErrors,
          running: [...runningSet],
          costUsd: Number(totalCostUsd.toFixed(4)),
          maxCostUsd: args.maxCostUsd,
        },
        null,
        2,
      ),
    );
  };

  writeStatus('running');
  console.log(
    `[eval] Starting run in ${args.out}: ${queue.length} pending (${doneIds.size} resumed), concurrency=${args.concurrency}, maxCost=$${args.maxCostUsd}`,
  );
  console.log(`[eval] Models: ${modelsLabel}`);

  const workerLoop = async (slot: number) => {
    while (true) {
      if (totalCostUsd >= args.maxCostUsd) {
        stoppedByBudget = true;
        return;
      }
      const task = queue.shift();
      if (!task) return;
      runningSet.add(task.id);
      writeStatus('running');
      console.log(`[eval][slot ${slot}] START ${task.id} (${task.difficulty}/${task.category})`);

      const result = await runSingleTask({
        task,
        outDir: args.out,
        dockerCfg,
        models,
        workerMind: minds.worker,
        subagentMind: minds.subagent,
        deepseekApiKey,
        images,
        maxTurns: args.maxTurns,
        bashTimeoutSeconds: args.bashTimeoutSeconds,
        maxTaskTimeoutSec: args.maxTaskTimeoutSec,
        runTag,
      });

      runningSet.delete(task.id);
      results.push(result);
      totalCostUsd += result.costUsd;
      appendFileSync(resultsPath, `${JSON.stringify(result)}\n`);
      writeStatus(totalCostUsd >= args.maxCostUsd ? 'stopped_budget' : 'running');
      writeSummary(args.out, meta, results, 'running');

      console.log(
        `[eval][slot ${slot}] DONE ${task.id} -> ${result.status.toUpperCase()} | ${result.turns} turns | ${result.durationSec}s | $${result.costUsd.toFixed(4)} | total $${totalCostUsd.toFixed(4)}/$${args.maxCostUsd}`,
      );
    }
  };

  await Promise.all(Array.from({ length: Math.min(args.concurrency, Math.max(1, queue.length)) }, (_, i) => workerLoop(i + 1)));

  const finalState = stoppedByBudget && results.length < selectedTasks.length ? 'stopped_budget' : 'completed';
  writeStatus(finalState);
  writeSummary(args.out, meta, results, finalState);
  console.log(`[eval] Finished (${finalState}): ${results.filter((r) => r.passed).length}/${results.length} passed, total cost $${totalCostUsd.toFixed(4)}`);
}

main().catch((err) => {
  console.error('[eval] Fatal error:', err);
  process.exit(1);
});
