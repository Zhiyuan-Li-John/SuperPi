import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context';
import { formatMinds } from './app/llm/registry.ts';
import { SuperPiRouter } from './app/router/index.ts';
import { WorkerManager } from './app/worker/index.ts';
import { type AppConfig, loadConfig } from './config/env.ts';
import { SuperPiEngine } from './core/engine.ts';
import { MemoryManager } from './core/memory/recall.ts';
import { SafetyPolicy } from './core/policy.ts';
import { Watchdog } from './core/watchdog.ts';
import { Fleet, INSTALL_PATH } from './devices/fleet.ts';
import { MachineError, MachineRegistry } from './env/machines.ts';
import { type PermitChoice, Permits } from './env/permits.ts';
import { PiEnvExecutionHost } from './env/ssh-transport.ts';
import { imageType, UploadError, Uploads } from './env/uploads.ts';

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

  const { models, minds } = config;

  const engine = new SuperPiEngine(join(config.dataDir, 'engine.sqlite'));
  const policy = new SafetyPolicy({ maxDailyCostUsd: config.maxDailyCostUsd, dryRun: config.dryRun });
  const host = new PiEnvExecutionHost(config.exec);
  let workers!: WorkerManager;

  const fleet = new Fleet({
    root: config.dataDir,
    url: config.devices.wsUrl,
    peerUrl: config.devices.peerUrl,
    programs: config.devices.programsDir,
    report: (err) => console.error('[devices]', err),
    onStatus: (ev) => {
      engine.emit({ type: 'machines_updated' });
      if (ev.online && ev.firstConnect && workers) {
        void workers.launchMachineCheck(ev.name).catch((err) => console.error('[machine-check]', err));
      }
    },
  });

  const machines = new MachineRegistry({
    dataDir: config.dataDir,
    primary: host,
    fleet,
  });

  const uploads = new Uploads({
    dataDir: config.dataDir,
    machines,
  });

  const permits = new Permits({
    dataDir: config.dataDir,
    machines,
    signal: (ticketId, taskId, allow) => workers.signalPermit(ticketId, taskId, allow),
    changed: () => engine.emit({ type: 'permits_updated' }),
  });

  const memory = new MemoryManager({
    path: join(config.dataDir, 'memory', 'memory.sqlite'),
    models,
    mind: minds.memory,
    onChanged: () => engine.emit({ type: 'memory_updated' }),
  });

  let router!: SuperPiRouter;
  workers = new WorkerManager({
    config,
    engine,
    models,
    workerMind: minds.worker,
    subagentMind: minds.subagent,
    machines,
    uploads,
    permits,
    memory,
    policy,
    callbacks: {
      onTicketNotice: (ticket, kind, text, files) => router.recordTicketNotice(ticket, kind, text, files),
    },
  });
  await workers.init();

  router = new SuperPiRouter({
    config,
    engine,
    models,
    mind: minds.router,
    machines,
    memory,
    policy,
    workers,
  });
  await router.init();

  const buildMachinesPayload = () => {
    const pStatus = host.lastStatus();
    const primarySettled = machines.settled(machines.primaryName);
    const primaryFound = machines.found(machines.primaryName);
    const primaryItem = {
      name: machines.primaryName,
      primary: true,
      bound: true,
      online: pStatus.online,
      mode: pStatus.mode,
      host: pStatus.host,
      system: pStatus.platform && pStatus.arch ? `${pStatus.platform}-${pStatus.arch}` : undefined,
      folder: machines.primaryWorkDir,
      settled: primarySettled ?? { folders: [], requirements: '', at: '' },
      found: primaryFound ?? null,
      auto: true,
      folders: (primarySettled?.folders ?? []).map((f) => ({ path: f.path, note: f.note, write: true })),
      unrestricted: true,
    };
    const extraItems = machines.devices().map((d) => {
      const s = machines.settled(d.name);
      const f = machines.found(d.name);
      const acc = permits.access(d.name);
      return {
        id: d.id,
        name: d.name,
        primary: false,
        bound: d.bound,
        online: Boolean(d.bound && d.pod),
        host: d.host,
        system: d.system,
        version: d.version,
        seen: d.seen,
        folder: d.folder ?? '',
        settled: s ?? { folders: [], requirements: '', at: '' },
        found: f ?? null,
        auto: acc.auto,
        folders: permits.folders(d.name, s?.folders ?? []),
        unrestricted: false,
      };
    });
    return {
      primary: machines.primaryName,
      systems: machines.systems(),
      wsUrl: config.devices.wsUrl,
      autoAll: permits.auto,
      items: [primaryItem, ...extraItems],
    };
  };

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

      if (method === 'GET' && url.pathname.startsWith(`${INSTALL_PATH}/`)) {
        const taken = fleet.taken(url.pathname);
        if (!taken) return sendJson(res, 404, { error: 'Install asset not found or expired' });
        res.writeHead(200, {
          'content-type': taken.type,
          'content-length': taken.bytes.byteLength,
          'cache-control': 'no-store',
          ...(taken.name ? { 'content-disposition': `attachment; filename="${taken.name}"` } : {}),
        });
        res.end(taken.bytes);
        return;
      }

      if (method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          env: config.appEnv,
          models: minds,
          limits: config.limits,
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
          machines: buildMachinesPayload(),
          permits: { ...permits.all(), asks: permits.asks() },
          watchdog: watchdog.status(),
          usage: engine.getDailyUsage(),
          budgetUsd: config.maxDailyCostUsd,
          models: minds,
          limits: config.limits,
        });
      }

      // --- Cloud Uploads & Delivered File Snapshots ---
      if (method === 'POST' && url.pathname === '/api/uploads') {
        const name = (url.searchParams.get('name') ?? 'file').trim() || 'file';
        const upload = await uploads.add(name, req as AsyncIterable<Uint8Array>);
        return sendJson(res, 201, { upload });
      }
      const uploadMatch = url.pathname.match(/^\/api\/uploads\/([^/]+)$/);
      if (uploadMatch) {
        const uploadId = decodeURIComponent(uploadMatch[1]!);
        if (method === 'DELETE') {
          uploads.removeUnsent(uploadId);
          return sendJson(res, 200, { ok: true });
        }
        if (method === 'GET') {
          const item = uploads.file(uploadId);
          const mime = imageType(item.name) ?? (item.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'application/octet-stream');
          const inline = url.searchParams.get('inline') === '1' && mime !== 'application/octet-stream';
          res.writeHead(200, {
            'content-type': mime,
            'content-length': item.size,
            'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(item.name)}`,
            'cache-control': 'private, max-age=3600',
          });
          createReadStream(item.path).pipe(res);
          return;
        }
      }

      // --- Multi-Machine & External Device Management ---
      if (method === 'GET' && url.pathname === '/api/machines') {
        return sendJson(res, 200, buildMachinesPayload());
      }
      if (method === 'POST' && url.pathname === '/api/machines') {
        const body = await readJsonBody(req);
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        const { device, offer } = machines.addDevice(name);
        engine.emit({ type: 'machines_updated' });
        return sendJson(res, 201, { device, offer, machines: buildMachinesPayload() });
      }
      const machineRoute = url.pathname.match(
        /^\/api\/machines\/([^/]+)(?:\/(offer|probe|check|browse|mkdir|folder|settle))?$/,
      );
      if (machineRoute) {
        const name = decodeURIComponent(machineRoute[1]!);
        const sub = machineRoute[2];
        if (method === 'DELETE' && !sub) {
          machines.removeDevice(name);
          permits.forget(name);
          engine.emit({ type: 'machines_updated' });
          engine.emit({ type: 'permits_updated' });
          return sendJson(res, 200, { ok: true, machines: buildMachinesPayload() });
        }
        if (method === 'POST' && sub === 'offer') {
          const offer = machines.offerDevice(name);
          return sendJson(res, 200, { offer });
        }
        if (method === 'POST' && sub === 'probe') {
          const result = await machines.test(name);
          engine.emit({ type: 'machines_updated' });
          return sendJson(res, 200, { result, machines: buildMachinesPayload() });
        }
        if (method === 'POST' && sub === 'check') {
          const ticket = await workers.launchMachineCheck(name);
          return sendJson(res, 202, { ticket });
        }
        if (method === 'GET' && sub === 'browse') {
          const pathParam = url.searchParams.get('path') ?? undefined;
          const browsed = await machines.browse(name, pathParam);
          return sendJson(res, 200, browsed);
        }
        if (method === 'POST' && sub === 'mkdir') {
          const body = await readJsonBody(req);
          const withinDir = typeof body.within === 'string' ? body.within : '';
          const folderName = typeof body.name === 'string' ? body.name : '';
          const createdPath = await machines.make(name, withinDir, folderName);
          return sendJson(res, 201, { path: createdPath });
        }
        if (method === 'PUT' && sub === 'folder') {
          const body = await readJsonBody(req);
          const folder = typeof body.folder === 'string' ? body.folder : '';
          const real = await machines.move(name, folder);
          machines.settle(name, {}, true);
          engine.emit({ type: 'machines_updated' });
          if (machines.connected(name)) {
            void workers.launchMachineCheck(name).catch((err) => console.error('[machine-check]', err));
          }
          return sendJson(res, 200, { folder: real, machines: buildMachinesPayload() });
        }
        if (method === 'PUT' && sub === 'settle') {
          const body = await readJsonBody(req);
          const folders = Array.isArray(body.folders)
            ? (body.folders as { path?: unknown; note?: unknown }[]).map((f) => ({
                path: typeof f.path === 'string' ? f.path : '',
                note: typeof f.note === 'string' ? f.note : '',
              }))
            : undefined;
          const requirements = typeof body.requirements === 'string' ? body.requirements : undefined;
          const { settled, foldersChanged } = machines.settle(name, {
            ...(folders !== undefined ? { folders } : {}),
            ...(requirements !== undefined ? { requirements } : {}),
          });
          engine.emit({ type: 'machines_updated' });
          if (foldersChanged && machines.connected(name)) {
            void workers.launchMachineCheck(name).catch((err) => console.error('[machine-check]', err));
          }
          return sendJson(res, 200, { settled, foldersChanged, machines: buildMachinesPayload() });
        }
      }

      // --- External Device Write Permits & Auto Switch ---
      if (method === 'GET' && url.pathname === '/api/permits') {
        return sendJson(res, 200, { ...permits.all(), asks: permits.asks() });
      }
      if (method === 'PUT' && url.pathname === '/api/permits/auto') {
        const body = await readJsonBody(req);
        await permits.setAuto(Boolean(body.auto));
        engine.emit({ type: 'machines_updated' });
        return sendJson(res, 200, { ...permits.all(), asks: permits.asks() });
      }
      const permitDeviceMatch = url.pathname.match(/^\/api\/permits\/([^/]+)$/);
      if (permitDeviceMatch && method === 'PUT') {
        const name = decodeURIComponent(permitDeviceMatch[1]!);
        const body = await readJsonBody(req);
        const access = await permits.set(name, {
          ...(typeof body.auto === 'boolean' ? { auto: body.auto } : {}),
          ...(Array.isArray(body.folders) ? { folders: body.folders.map(String) } : {}),
        });
        engine.emit({ type: 'machines_updated' });
        return sendJson(res, 200, { access, permits: { ...permits.all(), asks: permits.asks() }, machines: buildMachinesPayload() });
      }

      if (method === 'POST' && url.pathname === '/api/machine/probe') {
        const status = await host.probe(true);
        engine.emit({ type: 'machines_updated' });
        return sendJson(res, 200, { machine: status, machines: buildMachinesPayload() });
      }

      if (method === 'POST' && url.pathname === '/api/chat') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null;
        const fileIds = Array.isArray(body.fileIds) ? body.fileIds.map(String).filter(Boolean) : [];
        if (!text && !fileIds.length) return sendJson(res, 400, { error: 'text or fileIds is required' });
        if (projectId && !engine.getProject(projectId)) return sendJson(res, 404, { error: '没有这个项目' });
        const files = fileIds.length ? uploads.claim(fileIds) : [];
        void router.handleUserMessage(text, projectId, files);
        return sendJson(res, 202, { ok: true });
      }

      if (method === 'POST' && url.pathname === '/api/sessions') {
        const body = await readJsonBody(req);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : null;
        const fileIds = Array.isArray(body.fileIds) ? body.fileIds.map(String).filter(Boolean) : [];
        const reqMachine = typeof body.machine === 'string' && body.machine.trim() ? body.machine.trim() : undefined;
        if (!text && !fileIds.length) return sendJson(res, 400, { error: 'text or fileIds is required' });
        const project = projectId ? engine.getProject(projectId) : undefined;
        const place = reqMachine ? machines.places().find((p) => p.machine === reqMachine) : machines.main;
        if (!place) return sendJson(res, 404, { error: `没有叫 ${reqMachine} 的设备` });
        const files = fileIds.length ? uploads.claim(fileIds) : [];
        const effectiveText = text || `发送了 ${files.length} 个文件：${files.map((f) => f.name).join('、')}`;
        const title = effectiveText.replace(/\s+/g, ' ').slice(0, 48) || '新会话';
        const ticket = engine.createTicket({
          title,
          prompt: effectiveText,
          projectId: project?.id ?? null,
          machine: place.machine,
          folder: project ? project.folder : place.folder,
        });
        engine.addMessage({
          scope: ticket.id,
          role: 'user',
          kind: 'chat',
          ticketId: ticket.id,
          text: effectiveText,
          ...(files.length ? { files } : {}),
        });
        void workers.launch(ticket.id, { direct: true, ...(files.length ? { files } : {}) });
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

      const ticketPermitMatch = url.pathname.match(/^\/api\/tickets\/([^/]+)\/permits\/([^/]+)$/);
      if (ticketPermitMatch && method === 'POST') {
        const ticketId = ticketPermitMatch[1]!;
        const askId = decodeURIComponent(ticketPermitMatch[2]!);
        const body = await readJsonBody(req);
        const choice = body.choice as PermitChoice;
        if (choice !== 'once' && choice !== 'always' && choice !== 'deny') {
          return sendJson(res, 400, { error: 'choice must be once, always, or deny' });
        }
        await permits.decide(ticketId, askId, choice);
        return sendJson(res, 200, { ok: true, permits: { ...permits.all(), asks: permits.asks() } });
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
            asks: permits.asks(ticketId),
          });
        }
        if (method === 'GET' && action === 'transcript') {
          const entries = await workers.readTranscript(ticketId);
          return sendJson(res, 200, { ticket, entries, asks: permits.asks(ticketId) });
        }
        if (method === 'POST' && action === 'message') {
          const body = await readJsonBody(req);
          const text = typeof body.text === 'string' ? body.text.trim() : '';
          const fileIds = Array.isArray(body.fileIds) ? body.fileIds.map(String).filter(Boolean) : [];
          if (!text && !fileIds.length) return sendJson(res, 400, { error: 'text or fileIds is required' });
          const files = fileIds.length ? uploads.claim(fileIds) : [];
          const effectiveText = text || `发送了 ${files.length} 个文件：${files.map((f) => f.name).join('、')}`;
          engine.addMessage({
            scope: ticketId,
            role: 'user',
            kind: 'chat',
            ticketId,
            text: effectiveText,
            ...(files.length ? { files } : {}),
          });
          void workers.launch(ticketId, {
            followUp: effectiveText,
            direct: true,
            ...(files.length ? { files } : {}),
          });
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
          router.recordTicketRemoved(ticketId);
          return sendJson(res, 200, { ok: true });
        }
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      if (err instanceof MachineError || err instanceof UploadError) {
        return sendJson(res, err.status, { error: err.message });
      }
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });

  server.requestTimeout = 0;
  server.on('upgrade', (req, socket, head) => {
    if (!fleet.hub.upgrade(req, socket, head)) socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => resolve());
  });

  const url = `http://${config.host}:${config.port}`;
  console.log(`SuperPi listening on ${url}`);
  console.log(`  Models: ${formatMinds(minds)}`);
  console.log(
    `  Limits: bashTimeout=${config.limits.bashTimeoutSeconds}s, maxTurns=${config.limits.maxTurns}, subagent=${config.limits.subagentMaxTurns} turns/${config.limits.subagentTimeoutSeconds}s`,
  );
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
    uploads.close();
    machines.close();
    memory.close();
    engine.close();
  };

  return { server, url, ownerSecret, engine, memory, host, machines, fleet, uploads, permits, workers, router, close };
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
