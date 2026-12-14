import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { type Connection, nodePlatform, RemoteExecutionEnv } from '@earendil-works/pi-env';
import type { Fleet } from '../devices/fleet.ts';
import type { Device } from '../devices/store.ts';
import { isRooted, joinPath, type Location, type NotedFolder, type Place } from './locations.ts';
import type { ExecutionHost } from './protocol.ts';

export class MachineError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const MACHINE_LIMITS = {
  requirements: 4000,
  found: 6000,
  folders: 50,
  note: 200,
} as const;

export type Settled = {
  folders: NotedFolder[];
  requirements: string;
  at: string;
};

export type Browsed = {
  path: string;
  parent?: string;
  folders: string[];
  more: boolean;
  home: string;
};

const DEVICE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const ABOUT_PREVIEW = 200;
const BROWSE_SHOWN = 500;

/**
 * Formats what agents are told about a machine beyond its name & cwd:
 * 1. Person's requirements/constraints
 * 2. Noted folders with notes
 * 3. Read-only environment look report
 */
export function notesOf(place: Place): string | undefined {
  const lines = [
    ...(place.requirements?.trim()
      ? ['What the person asks of whoever works on this machine. It holds as it stands.', '', place.requirements.trim(), '']
      : []),
    ...(place.folders?.length
      ? [
          'Folders the person pointed out on this machine, with what they say of each:',
          '',
          ...place.folders.map(({ path, note }) => `- ${path}${note ? `: ${note}` : ''}`),
          '',
        ]
      : []),
    ...(place.found?.trim()
      ? [
          `What an agent found when it looked at the machine${place.foundAt ? `, on ${place.foundAt.slice(0, 10)}` : ''}: what it is, and what is in those folders.`,
          '',
          place.found.trim(),
        ]
      : []),
  ];
  return lines.length ? lines.join('\n').trim() : undefined;
}

/**
 * Unified multi-machine registry:
 * - Primary execution host (`superpi-mini` over Tailscale SSH, or local-dev):
 *   always unrestricted (never requires write permits), default home machine for tickets,
 *   and hosts Playwright MCP browser automation.
 * - Optional external devices connected via WebSocket reverse tunnel (`Fleet`):
 *   added via one-time bind code, settled on the web page, and protected by `Permits`.
 */
export class MachineRegistry {
  readonly #primary: ExecutionHost;
  readonly #fleet: Fleet | undefined;
  readonly #dir: string;
  readonly #connections = new Map<string, Connection>();
  readonly #envs = new Map<string, ExecutionEnv>();
  #primaryWorkDir: string;

  constructor(options: { dataDir: string; primary: ExecutionHost; fleet?: Fleet }) {
    this.#primary = options.primary;
    this.#fleet = options.fleet;
    this.#dir = join(options.dataDir, 'machines');
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    // Allow user to persist a customized primary workDir on the web page
    const override = this.#readText(join(this.#dir, `${this.#primary.machineName}.folder`));
    this.#primaryWorkDir = override || this.#primary.defaultWorkDir;
  }

  get primaryName(): string {
    return this.#primary.machineName;
  }

  get primaryHost(): ExecutionHost {
    return this.#primary;
  }

  get primaryWorkDir(): string {
    return this.#primaryWorkDir;
  }

  get fleet(): Fleet | undefined {
    return this.#fleet;
  }

  get main(): Place {
    return this.places()[0]!;
  }

  /** Primary Mac mini is equivalent to super_pi's `cloud`: unrestricted, zero write permits. */
  isPrimary(name: string): boolean {
    return name === this.#primary.machineName;
  }

  devices(): Device[] {
    return this.#fleet?.store.list() ?? [];
  }

  systems(): string[] {
    return this.#fleet?.systems() ?? [];
  }

  /** Lists all usable places: primary first, then bound external devices with a known folder. */
  places(): Place[] {
    const pStatus = this.#primary.lastStatus();
    const primarySys = pStatus.platform && pStatus.arch ? `${pStatus.platform}-${pStatus.arch}` : undefined;
    const primaryPlace: Place = {
      machine: this.#primary.machineName,
      folder: this.#primaryWorkDir,
      primary: true,
      online: pStatus.online,
      ...(primarySys ? { system: primarySys } : {}),
      host: pStatus.host,
      about: `primary always-on execution machine (${this.#primary.mode}, full access & browser automation); ${pStatus.online ? 'online now' : 'offline now'}`,
      ...this.#notes(this.#primary.machineName),
    };
    const extras: Place[] = this.devices().flatMap((device) =>
      device.bound && device.folder
        ? [
            {
              machine: device.name,
              folder: device.folder,
              primary: false,
              online: Boolean(device.pod),
              ...(device.system ? { system: device.system } : {}),
              ...(device.host ? { host: device.host } : {}),
              ...(device.seen ? { lastSeen: device.seen } : {}),
              about: `external device (${[device.host, device.system].filter(Boolean).join(', ')}); ${device.pod ? 'connected now' : 'not connected now'}`,
              ...this.#notes(device.name),
            },
          ]
        : [],
    );
    return [primaryPlace, ...extras];
  }

  /** Machine summary object returned to Worker's `machines` tool. */
  told(name?: string): object {
    const begins = (text: string) => (text.length > ABOUT_PREVIEW ? `${text.slice(0, ABOUT_PREVIEW)}…` : text);
    const one = (place: Place, whole: boolean) => {
      const req = place.requirements?.trim() ?? '';
      const firstLine = place.found?.split('\n').find((l) => l.trim())?.trim();
      return {
        name: place.machine,
        primary: Boolean(place.primary),
        online: place.online,
        ...(!place.online && place.lastSeen ? { last_seen: new Date(place.lastSeen).toISOString() } : {}),
        ...(place.system ? { system: place.system } : {}),
        ...(place.host ? { host: place.host } : {}),
        folder: place.folder,
        ...(place.folders?.length ? { folders: place.folders } : {}),
        ...(whole
          ? {
              requirements: req || null,
              looked: place.found ? { at: place.foundAt, found: place.found } : null,
            }
          : {
              about: begins(firstLine ?? place.about ?? 'No environment look yet.'),
              ...(req ? { requirements: begins(req) } : {}),
            }),
      };
    };
    const all = this.places();
    if (name === undefined) return { machines: all.map((p) => one(p, false)) };
    const found = all.find((p) => p.machine === name);
    if (!found) {
      throw new MachineError(
        404,
        `There is no machine "${name}". Available machines: ${all.map((p) => p.machine).join(', ')}.`,
      );
    }
    return one(found, true);
  }

  connected(name: string): boolean {
    if (this.isPrimary(name)) return this.#primary.lastStatus().online;
    const device = this.#fleet?.store.get(name);
    return Boolean(device?.bound && device.pod);
  }

  isWindows(name: string): boolean {
    if (this.isPrimary(name)) return this.#primary.lastStatus().platform === 'win32';
    return Boolean(this.#fleet?.store.get(name)?.system?.startsWith('windows'));
  }

  // --- Device management ---

  addDevice(name: string): { device: Device; offer: ReturnType<Fleet['offer']> } {
    const fleet = this.#requireFleet();
    const clean = name.trim();
    if (!DEVICE_NAME_RE.test(clean)) {
      throw new MachineError(400, '设备名称只能用小写字母、数字和连字符，最多 31 个字符');
    }
    if (clean === this.#primary.machineName || clean === 'cloud') {
      throw new MachineError(400, `名称 "${clean}" 已被保留，请换一个名称`);
    }
    if (fleet.store.get(clean)) {
      throw new MachineError(409, `已经有一台叫 ${clean} 的设备了`);
    }
    const device = fleet.store.add(clean);
    this.#unwrite(clean);
    const offer = fleet.offer(device);
    return { device, offer };
  }

  offerDevice(name: string): ReturnType<Fleet['offer']> {
    const fleet = this.#requireFleet();
    const device = fleet.store.get(name);
    if (!device) throw new MachineError(404, `没有叫 ${name} 的设备`);
    return fleet.offer(device);
  }

  removeDevice(name: string): void {
    if (this.isPrimary(name)) throw new MachineError(400, '主执行端不能删除');
    const fleet = this.#requireFleet();
    const existing = fleet.store.get(name);
    if (!existing) throw new MachineError(404, `没有叫 ${name} 的设备`);
    fleet.hub.disconnect(existing.id);
    fleet.store.remove(name);
    this.#unwrite(name);
    this.#forget(name);
  }

  async test(name: string): Promise<{ online: boolean; platform?: string; arch?: string; home?: string }> {
    if (this.isPrimary(name)) {
      const s = await this.#primary.probe(true);
      return { online: s.online, ...(s.platform ? { platform: s.platform } : {}), ...(s.arch ? { arch: s.arch } : {}) };
    }
    const device = this.#requireDevice(name);
    if (!device.bound) throw new MachineError(400, `设备 ${name} 还没有完成安装，请先在目标电脑运行安装命令`);
    if (!device.pod) throw new MachineError(400, `设备 ${name} 当前离线`);
    const info = await this.#deviceConnection(device).info(AbortSignal.timeout(20_000));
    return { online: true, ...nodePlatform(info), home: info.home };
  }

  // --- Settled configuration & environment look persistence ---

  settled(name: string): Settled | undefined {
    const raw = this.#readText(this.#notePath(name, false));
    if (!raw) return undefined;
    try {
      return JSON.parse(raw) as Settled;
    } catch {
      return undefined;
    }
  }

  /**
   * Saves noted folders and requirements for a machine (works for both primary Mac mini and external devices).
   * Returns `{ foldersChanged }` so callers know whether to trigger a fresh read-only environment look.
   */
  settle(
    name: string,
    change: { folders?: NotedFolder[]; requirements?: string },
    anew = false,
  ): { settled: Settled; foldersChanged: boolean } {
    this.#assertExists(name);
    const before = this.settled(name);
    const requirements = (change.requirements ?? before?.requirements ?? '').trim();
    if (Buffer.byteLength(requirements) > MACHINE_LIMITS.requirements) {
      throw new MachineError(400, `要求最多 ${MACHINE_LIMITS.requirements} 字节`);
    }
    const folders = (change.folders ?? before?.folders ?? []).map(({ path, note }) => ({
      path: path.trim(),
      note: (note ?? '').trim(),
    }));
    if (folders.length > MACHINE_LIMITS.folders) {
      throw new MachineError(400, `一台设备最多添加 ${MACHINE_LIMITS.folders} 个重点目录`);
    }
    if (folders.some(({ path }) => !isRooted(path))) {
      throw new MachineError(400, '目录必须是这台电脑上的完整绝对路径');
    }
    if (folders.some(({ note }) => note.length > MACHINE_LIMITS.note)) {
      throw new MachineError(400, `目录说明最多 ${MACHINE_LIMITS.note} 字`);
    }
    if (new Set(folders.map(({ path }) => path)).size < folders.length) {
      throw new MachineError(400, '同一个目录不能重复添加');
    }
    const pathsKey = (list: readonly NotedFolder[]) => JSON.stringify(list.map((f) => f.path));
    const same = !anew && Boolean(before) && pathsKey(before!.folders) === pathsKey(folders);
    const next: Settled = {
      folders,
      requirements,
      at: same ? before!.at : new Date().toISOString(),
    };
    writeFileSync(this.#notePath(name, false), JSON.stringify(next, null, 2), { mode: 0o600 });
    return { settled: next, foldersChanged: !same };
  }

  found(name: string): { text: string; at: string } | undefined {
    const file = this.#notePath(name, true);
    const text = this.#readText(file);
    if (!text) return undefined;
    return { text, at: statSync(file).mtime.toISOString() };
  }

  find(name: string, text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const kept = Buffer.from(trimmed).subarray(0, MACHINE_LIMITS.found).toString('utf8');
    writeFileSync(this.#notePath(name, true), kept.endsWith('\ufffd') ? kept.slice(0, -1) : kept, { mode: 0o600 });
  }

  // --- Remote directory browsing & working folder changes ---

  async move(name: string, folder: string): Promise<string> {
    const env = this.#onlineEnv(name);
    const path = folder.trim();
    if (!isRooted(path) && path !== '~' && !/^~[\\/]/.test(path)) {
      throw new MachineError(400, '工作目录必须是完整路径或以 ~/ 开头');
    }
    const absolute = await env.absolutePath(path, CONTEXT);
    if (!absolute.ok) throw new MachineError(400, `路径无效：${absolute.error.message}`);
    const made = await env.createDir(absolute.value, { recursive: true }, CONTEXT);
    if (!made.ok) throw new MachineError(400, `无法创建目录：${made.error.message}`);
    const canon = await env.canonicalPath(absolute.value, CONTEXT);
    const real = canon.ok ? canon.value : absolute.value;
    if (real === '/' || /^[A-Za-z]:[\\/]?$/.test(real)) {
      throw new MachineError(400, '不能把整块磁盘根目录设为工作目录');
    }
    if (this.isPrimary(name)) {
      this.#primaryWorkDir = real;
      writeFileSync(join(this.#dir, `${name}.folder`), real, { mode: 0o600 });
    } else {
      const device = this.#requireDevice(name);
      this.#requireFleet().store.move(device.id, real);
    }
    return real;
  }

  async browse(name: string, path?: string): Promise<Browsed> {
    const env = this.#onlineEnv(name);
    const home = await env.absolutePath('~', CONTEXT);
    const abs = await env.absolutePath(path?.trim() || '~', CONTEXT);
    const at = abs.ok ? await env.canonicalPath(abs.value, CONTEXT) : abs;
    const listed = at.ok ? await env.listDir(at.value, CONTEXT) : at;
    if (!at.ok || !listed.ok) {
      throw new MachineError(400, `无法打开目录：${path ?? '~'}`);
    }
    const folders = listed.value
      .filter((entry) => entry.kind === 'directory' && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b));
    const parent = joinPath(at.value, '..');
    return {
      path: at.value,
      ...(parent === at.value || at.value.startsWith('\\\\') ? {} : { parent }),
      folders: folders.slice(0, BROWSE_SHOWN),
      more: folders.length > BROWSE_SHOWN,
      home: home.ok ? home.value : at.value,
    };
  }

  async make(name: string, withinDir: string, folderName: string): Promise<string> {
    const env = this.#onlineEnv(name);
    const clean = folderName.trim();
    if (!isRooted(withinDir) || !clean || /[\\/\u0000-\u001f]/.test(clean) || clean === '.' || clean === '..') {
      throw new MachineError(400, '文件夹名称不合法');
    }
    const target = joinPath(withinDir, clean);
    const made = await env.createDir(target, { recursive: false }, CONTEXT);
    if (!made.ok) throw new MachineError(400, `创建目录失败：${made.error.message}`);
    const canon = await env.canonicalPath(target, CONTEXT);
    return canon.ok ? canon.value : target;
  }

  // --- ExecutionEnv lookup & folder validation ---

  at(location: Location): ExecutionEnv {
    if (this.isPrimary(location.machine)) {
      return this.#primary.envAt(location.folder || this.#primaryWorkDir);
    }
    const device = this.#requireDevice(location.machine);
    if (!device.bound) throw new MachineError(400, `设备 ${location.machine} 尚未完成绑定`);
    const folder = location.folder || device.folder || '~';
    const key = `${location.machine}\n${folder}`;
    let env = this.#envs.get(key);
    if (!env) {
      env = new RemoteExecutionEnv({
        connection: this.#deviceConnection(device),
        id: `device:${device.id}`,
        cwd: folder,
      });
      this.#envs.set(key, env);
    }
    return env;
  }

  async folder(target: { machine?: string; folder?: string }, from: Location): Promise<Location | string> {
    const name = target.machine?.trim() || from.machine;
    const start = this.places().find((p) => p.machine === name);
    if (!start) {
      return `There is no machine "${name}". Available machines: ${this.places().map((p) => p.machine).join(', ')}.`;
    }
    const base = name === from.machine ? from.folder : start.folder;
    const desired = !target.folder?.trim()
      ? base
      : isRooted(target.folder.trim())
        ? target.folder.trim()
        : joinPath(base, target.folder.trim());
    try {
      const env = this.at({ machine: name, folder: base });
      const real = await env.canonicalPath(desired, CONTEXT);
      const info = real.ok ? await env.fileInfo(real.value, CONTEXT) : real;
      if (!info.ok && info.error.code === 'unknown') return `Machine ${name} cannot be reached: ${info.error.message}`;
      if (!info.ok || info.value.kind !== 'directory') return `${name}:${desired} is not an existing directory.`;
      return { machine: name, folder: real.ok ? real.value : desired };
    } catch (err) {
      return `Machine ${name} cannot be reached: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async reachable(name: string): Promise<boolean> {
    try {
      if (this.isPrimary(name)) return (await this.#primary.probe()).online;
      const device = this.#fleet?.store.get(name);
      if (!device?.bound || !device.pod) return false;
      await this.#deviceConnection(device).info(AbortSignal.timeout(15_000));
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    for (const conn of this.#connections.values()) conn.close();
    this.#connections.clear();
    this.#envs.clear();
    this.#fleet?.close();
    this.#primary.close();
  }

  #requireFleet(): Fleet {
    if (!this.#fleet) throw new MachineError(400, '设备反向连接服务未启用');
    return this.#fleet;
  }

  #requireDevice(name: string): Device {
    const device = this.#requireFleet().store.get(name);
    if (!device) throw new MachineError(404, `没有叫 ${name} 的设备`);
    return device;
  }

  #assertExists(name: string): void {
    if (this.isPrimary(name)) return;
    this.#requireDevice(name);
  }

  #onlineEnv(name: string): ExecutionEnv {
    if (this.isPrimary(name)) {
      return this.#primary.envAt(this.#primaryWorkDir);
    }
    const device = this.#requireDevice(name);
    if (!device.bound || !device.folder) throw new MachineError(400, `设备 ${name} 尚未安装完成`);
    if (!device.pod) throw new MachineError(400, `设备 ${name} 当前离线`);
    return this.at({ machine: name, folder: device.folder });
  }

  #deviceConnection(device: Device): Connection {
    let conn = this.#connections.get(device.name);
    if (!conn) {
      conn = this.#requireFleet().connection(device.id);
      this.#connections.set(device.name, conn);
    }
    return conn;
  }

  #notes(name: string): Pick<Place, 'requirements' | 'folders' | 'found' | 'foundAt'> {
    const s = this.settled(name);
    const f = this.found(name);
    return {
      ...(s?.requirements ? { requirements: s.requirements } : {}),
      ...(s?.folders.length ? { folders: s.folders } : {}),
      ...(f ? { found: f.text, foundAt: f.at } : {}),
    };
  }

  #notePath(name: string, found: boolean): string {
    return join(this.#dir, `${name}${found ? '.checked.md' : '.json'}`);
  }

  #readText(path: string): string {
    return existsSync(path) ? readFileSync(path, 'utf8').trim() : '';
  }

  #unwrite(name: string): void {
    rmSync(this.#notePath(name, false), { force: true });
    rmSync(this.#notePath(name, true), { force: true });
  }

  #forget(name: string): void {
    this.#connections.get(name)?.close();
    this.#connections.delete(name);
    for (const key of this.#envs.keys()) {
      if (key.startsWith(`${name}\n`)) this.#envs.delete(key);
    }
  }
}
