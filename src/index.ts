import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context';
import { createModelRegistry, resolveModelChoice } from './app/llm/openai.ts';
import { SuperPiRouter } from './app/router/index.ts';
import { WorkerManager } from './app/worker/index.ts';
import { type AppConfig, loadConfig } from './config/env.ts';
import { SuperPiEngine } from './core/engine.ts';
import { MemoryManager } from './core/memory/recall.ts';
import { SafetyPolicy } from './core/policy.ts';
import { Watchdog } from './core/watchdog.ts';
import { PiEnvExecutionHost } from './env/ssh-transport.ts';

const COOKIE_NAME = 'superpi_owner';
const CLIENT_DIR = fileURLToPath(new URL('./client', import.meta.url));
const STATIC_ASSETS: Record<string, { file: string; type: string }> = {
  '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
};
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

function loadOrCreateOwnerSecret(dataDir: string, explicit?: string): string {
  if (explicit) return explicit;
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const keyFile = join(dataDir, 'owner-token.txt');
  if (existsSync(keyFile)) {
    const existing = readFileSync(keyFile, 'utf8').trim();
    if (existing.length >= 16) return existing;
  }
  const fresh = randomBytes(24).toString('hex');
  writeFileSync(keyFile, `${fresh}\n`, { mode: 0o600 });
  return fresh;
}

function signCookie(secret: string): string {
  const sig = createHmac('sha256', secret).update('superpi-owner-v1').digest('hex');
  return `v1.${sig}`;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const header = req.headers.cookie ?? '';
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

async function readRawBody(req: IncomingMessage, maxBytes = MAX_UPLOAD_BYTES): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) throw new Error(`Body exceeds ${Math.round(maxBytes / 1024 / 1024)} MB limit`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = (await readRawBody(req, 1024 * 1024)).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Expected JSON object');
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(payload);
}

export async function startSuperPi(config: AppConfig = loadConfig()) {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const ownerSecret = loadOrCreateOwnerSecret(config.dataDir, config.ownerToken);
  const expectedCookie = signCookie(ownerSecret);

  const models = createModelRegistry(config);
  const routerModel = resolveModelChoice(models, config.routerModel);
  const workerModel = resolveModelChoice(models, config.workerModel);
  const memoryModel = resolveModelChoice(models, config.memoryModel);

  const engine = new SuperPiEngine(join(config.dataDir, 'engine.sqlite'));
  const policy = new SafetyPolicy({ maxDailyCostUsd: config.maxDailyCostUsd, dryRun: config.dryRun });
  const host = new PiEnvExecutionHost(config.exec);
  const memory = new MemoryManager({
    path: join(config.dataDir, 'memory', 'memory.sqlite'),
    models,
    model: memoryModel,
    onChanged: () => engine.emit({ type: 'memory_updated' }),
  });

  let router!: SuperPiRouter;
  const workers = new WorkerManager({
    config,
    engine,
    models,
    model: workerModel,
    host,
    memory,
    policy,
    callbacks: {
      onTicketNotice: (ticket, kind, text) => router.recordTicketNotice(ticket, kind, text),
    },
  });
  await workers.init();

  router = new SuperPiRouter({
    config,
    engine,
    models,
    model: routerModel,
    host,
    memory,
    policy,
    workers,
  });
  await router.init();

  const watchdog = new Watchdog({
    engine,
    checkMachineOnline: async () => (await host.probe()).online,
    onMachineRecovered: () => workers.resumeAll(),
    report: (err) => console.error('[watchdog]', err),
  });
  watchdog.start();
  await workers.resumeAll();

  const isAuthorized = (req: IncomingMessage): boolean => {
    if (config.allowNoAuthLoopback) return true;
    const auth = req.headers.authorization ?? '';
    if (auth.startsWith('Bearer ') && safeEqual(auth.slice(7).trim(), ownerSecret)) return true;
    const cookies = parseCookies(req);
    if (cookies[COOKIE_NAME] && safeEqual(cookies[COOKIE_NAME], expectedCookie)) return true;
    return false;
  };

  const sseClients = new Set<ServerResponse>();
  const sseBeat = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': keep-alive\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 15_000);
  sseBeat.unref();
  const unsubscribe = engine.subscribe((event) => {
    const line = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(line);
      } catch {
        sseClients.delete(res);
      }
    }
  });

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      const method = req.method ?? 'GET';

      if (method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          env: config.appEnv,
          models: { router: routerModel, worker: workerModel, memory: memoryModel },
          machine: host.lastStatus(),
        });
      }

      const asset = method === 'GET' ? STATIC_ASSETS[url.pathname] : undefined;
      if (asset) {
        const content = readFileSync(join(CLIENT_DIR, asset.file), 'utf8');
        res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store' });
        res.end(content);
        return;
      }

      if (method === 'POST' && url.pathname === '/api/auth') {
        const body = await readJsonBody(req);
        const token = typeof body.token === 'string' ? body.token.trim() : '';
        if (!token || !safeEqual(token, ownerSecret)) {
          return sendJson(res, 401, { error: 'Owner Token 无效，请核对后重试。' });
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'set-cookie': `${COOKIE_NAME}=${encodeURIComponent(expectedCookie)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`,
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (method === 'POST' && url.pathname === '/api/auth/logout') {
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'set-cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`,
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if (method === 'GET' && url.pathname === '/api/auth/status') {
        return sendJson(res, 200, { authenticated: isAuthorized(req), requiresAuth: !config.allowNoAuthLoopback });
      }

      if (!isAuthorized(req)) {
        return sendJson(res, 401, { error: 'Unauthorized. Sign in with your owner token.' });
      }

      if (method === 'GET' && url.pathname === '/api/events') {
        res.setTimeout(0);
        req.socket.setKeepAlive(true, 15_000);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        res.write('retry: 1500\n: connected\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (method === 'GET' && url.pathname === '/api/state') {
        return sendJson(res, 200, {
          messages: engine.listMessages('main', 200),
          tickets: engine.listTickets(100),
          projects: engine.listProjects(),
          memory: {
            profile: memory.store.getProfile(),
            notes: memory.store.listNotes(false),
            records: memory.store.listRecords(undefined, 50),
          },
          machine: host.lastStatus(),
          watchdog: watchdog.status(),
          usage: engine.getDailyUsage(),
          budgetUsd: config.maxDailyCostUsd,
          models: { router: routerModel, worker: workerModel, memory: memoryModel },
        });
      }

      if (method === 'POST' && url.pathname === '/api/machine/probe') {
        const status = await host.probe(true);
        return sendJson(res, 200, { machine: status });
      }

      if (method === 'POST' && url.pathname === '/api/chat') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null;
        if (!text) return sendJson(res, 400, { error: 'text is required' });
        if (projectId && !engine.getProject(projectId)) return sendJson(res, 404, { error: '没有这个项目' });
        void router.handleUserMessage(text, projectId);
        return sendJson(res, 202, { ok: true });
      }

      if (method === 'POST' && url.pathname === '/api/sessions') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null;
        if (!text) return sendJson(res, 400, { error: 'text is required' });
        const project = projectId ? engine.getProject(projectId) : undefined;
        const title = text.replace(/\s+/g, ' ').slice(0, 48) || '新会话';
        const ticket = engine.createTicket({
          title,
          prompt: text,
          projectId: project?.id ?? null,
          machine: host.machineName,
          folder: project ? project.folder : host.defaultWorkDir,
        });
        engine.addMessage({ scope: ticket.id, role: 'user', kind: 'chat', ticketId: ticket.id, text });
        void workers.launch(ticket.id, { direct: true });
        return sendJson(res, 201, { ticket });
      }

      if (method === 'POST' && url.pathname === '/api/projects') {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const description = typeof body.description === 'string' ? body.description : '';
        if (!name) return sendJson(res, 400, { error: '请先填写项目名称' });
        const safe = name.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/g, '-');
        const folder = `${host.defaultWorkDir.replace(/\/$/, '')}/projects/${safe}`;
        const project = engine.createProject({ name, description, folder });
        return sendJson(res, 201, { project });
      }

      const projectMatch = url.pathname.match(/^\/api\/projects\/([^/]+)(?:\/(messages))?$/);
      if (projectMatch) {
        const projectId = projectMatch[1]!;
        const sub = projectMatch[2];
        const project = engine.getProject(projectId);
        if (!project) return sendJson(res, 404, { error: '没有这个项目' });

        if (method === 'GET' && sub === 'messages') {
          return sendJson(res, 200, { project, messages: engine.listMessages(`project:${project.id}`, 200) });
        }
        if (method === 'GET' && !sub) {
          return sendJson(res, 200, { project });
        }
        if (method === 'PUT' && !sub) {
          const body = await readJsonBody(req);
          const description = typeof body.description === 'string' ? body.description : undefined;
          const updated = engine.updateProject(project.id, { description });
          return sendJson(res, 200, { project: updated });
        }
        if (method === 'DELETE' && !sub) {
          engine.deleteProject(project.id);
          return sendJson(res, 200, { ok: true });
        }
      }

      if (url.pathname === '/api/files' || url.pathname.startsWith('/api/files/')) {
        const status = await host.probe();
        if (!status.online) return sendJson(res, 503, { error: `执行节点 ${host.machineName} 当前离线` });
        await host.ensureDir(status.workDir);
        const env = host.envAt(status.workDir);
        const reqPath = (url.searchParams.get('path') ?? '').trim() || status.workDir;
        const resolved = reqPath.startsWith('~/')
          ? `${status.workDir.replace(/\/SuperPi-work$/, '')}/${reqPath.slice(2)}`
          : reqPath;

        if (method === 'GET' && url.pathname === '/api/files') {
          const listed = await env.listDir(resolved, CONTEXT);
          if (!listed.ok) return sendJson(res, 400, { error: listed.error.message });
          const entries = [...listed.value].sort((a, b) => {
            if (a.kind === 'directory' && b.kind !== 'directory') return -1;
            if (a.kind !== 'directory' && b.kind === 'directory') return 1;
            return a.name.localeCompare(b.name);
          });
          return sendJson(res, 200, { machine: status.name, path: resolved, entries });
        }
        if (method === 'GET' && url.pathname === '/api/files/download') {
          const data = await env.readBinaryFile(resolved, CONTEXT);
          if (!data.ok) return sendJson(res, 404, { error: data.error.message });
          const name = resolved.split('/').pop() || 'file';
          res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'content-length': data.value.byteLength,
            'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
          });
          res.end(Buffer.from(data.value));
          return;
        }
        if (method === 'PUT' && url.pathname === '/api/files/upload') {
          const buf = await readRawBody(req);
          const written = await env.writeFile(resolved, new Uint8Array(buf), CONTEXT);
          if (!written.ok) return sendJson(res, 400, { error: written.error.message });
          return sendJson(res, 200, { ok: true, path: resolved, size: buf.byteLength });
        }
        if (method === 'POST' && url.pathname === '/api/files/rename') {
          const body = await readJsonBody(req);
          const from = typeof body.from === 'string' ? body.from : '';
          const to = typeof body.to === 'string' ? body.to : '';
          if (!from || !to) return sendJson(res, 400, { error: 'from and to are required' });
          const renamed = await env.renameFile(from, to, CONTEXT);
          if (!renamed.ok) return sendJson(res, 400, { error: renamed.error.message });
          return sendJson(res, 200, { ok: true });
        }
        if (method === 'DELETE' && url.pathname === '/api/files') {
          const removed = await env.remove(resolved, { recursive: true, force: true }, CONTEXT);
          if (!removed.ok) return sendJson(res, 400, { error: removed.error.message });
          return sendJson(res, 200, { ok: true });
        }
      }

      if (method === 'PUT' && url.pathname === '/api/memory/profile') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text : '';
        memory.store.setProfile(text);
        engine.emit({ type: 'memory_updated' });
        return sendJson(res, 200, { ok: true, profile: memory.store.getProfile() });
      }

      const messageMatch = url.pathname.match(/^\/api\/messages\/([^/]+)$/);
      if (messageMatch && method === 'DELETE') {
        const msgId = messageMatch[1]!;
        const existing = engine.getMessage(msgId);
        if (!existing) return sendJson(res, 404, { error: 'Message not found' });
        if (existing.scope !== 'main' && !existing.scope.startsWith('project:')) {
          return sendJson(res, 400, { error: '仅支持删除主界面或项目聊天中的消息' });
        }
        engine.deleteMessage(existing.id);
        return sendJson(res, 200, { ok: true, id: existing.id, scope: existing.scope });
      }

      const ticketMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)(?:\/(message|stop|transcript))?$/);
      if (ticketMatch) {
        const ticketId = ticketMatch[1]!;
        const action = ticketMatch[2];
        const ticket = engine.getTicket(ticketId);
        if (!ticket) return sendJson(res, 404, { error: `Ticket ${ticketId} not found` });

        if (method === 'GET' && !action) {
          return sendJson(res, 200, {
            ticket,
            messages: engine.listMessages(ticketId, 200),
            memoryRecord: memory.store.getRecord(ticketId) ?? null,
          });
        }
        if (method === 'GET' && action === 'transcript') {
          const entries = await workers.readTranscript(ticketId);
          return sendJson(res, 200, { ticket, entries });
        }
        if (method === 'POST' && action === 'message') {
          const body = await readJsonBody(req);
          const text = typeof body.text === 'string' ? body.text.trim() : '';
          if (!text) return sendJson(res, 400, { error: 'text is required' });
          engine.addMessage({ scope: ticketId, role: 'user', kind: 'chat', ticketId, text });
          void workers.launch(ticketId, { followUp: text, direct: true });
          return sendJson(res, 202, { ok: true });
        }
        if (method === 'POST' && action === 'stop') {
          await workers.stop(ticketId);
          return sendJson(res, 200, { ok: true });
        }
        if (method === 'DELETE' && !action) {
          await workers.deleteTicket(ticketId);
          memory.forgetTicket(ticketId);
          engine.deleteTicket(ticketId);
          return sendJson(res, 200, { ok: true });
        }
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });

  server.requestTimeout = 0;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolve());
  });

  const url = `http://${config.host}:${config.port}`;
  console.log(`SuperPi listening on ${url}`);
  console.log(`  Models: router=${routerModel.provider}:${routerModel.modelId}, worker=${workerModel.provider}:${workerModel.modelId}`);
  console.log(`  Exec node: ${host.machineName} (${host.mode}, cwd=${host.defaultWorkDir})`);
  if (!config.allowNoAuthLoopback) {
    console.log(`  Owner token file: ${join(config.dataDir, 'owner-token.txt')}`);
  }

  const close = async () => {
    clearInterval(sseBeat);
    unsubscribe();
    for (const res of sseClients) res.end();
    sseClients.clear();
    watchdog.stop();
    await new Promise<void>((r) => server.close(() => r()));
    await router.close();
    await workers.close();
    host.close();
    memory.close();
    engine.close();
  };

  return { server, url, ownerSecret, engine, memory, host, workers, router, close };
}

// Run directly when executed as main entry point
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const app = await startSuperPi();
  let shuttingDown = false;
  for (const sig of ['SIGINT', 'SIGTERM'] as const) {
    process.on(sig, () => {
      if (shuttingDown) return;
      shuttingDown = true;
      console.log(`\nReceived ${sig}, shutting down gracefully...`);
      void app.close().finally(() => process.exit(0));
    });
  }
}
