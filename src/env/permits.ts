import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BACKGROUND_CONTEXT as CONTEXT } from '@earendil-works/chord/context';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { defineSignal, type TaskId } from '@earendil-works/pi-durable';
import { bool, obj } from '@earendil-works/pi-schema';
import { isRooted, type Location, type NotedFolder } from './locations.ts';
import { MachineError, type MachineRegistry } from './machines.ts';
import { parent, plain, within, written } from './writes.ts';

/** Pi Durable signal carrying the user's decision for a suspended write tool call. */
export const PermitDecision = defineSignal({ name: 'superpi.permit', version: 1, schema: obj({ allow: bool() }) });
export const PERMIT_DECISION_KEY = 'decision';
export const PERMIT_WAIT_MS = 24 * 60 * 60 * 1000;

export const PERMIT_DENIED =
  'The person did not allow this step, and it was not carried out. Do not try to reach the same end another way: go on with what does not need it, or tell the person what could not be done and why it was needed.';
export const PERMIT_UNANSWERED =
  'The person was asked to allow this step and did not answer within a day: it was not carried out. Go on with what does not need it, and tell the person what waits for their word.';

/** Free temporary folder on POSIX (macOS/Linux) external devices; Windows has no single `/tmp`. */
export const POSIX_TEMP = ['/tmp'];
export const WRITER_TOOLS = new Set(['bash', 'write', 'edit']);

const SHOWN_DETAIL_CHARS = 2000;
const LOOKED_PATHS = 8;

export type DeviceAccess = { auto: boolean; folders: string[] };
export type PermitChoice = 'once' | 'always' | 'deny';

export type PermitFolderRow = {
  path: string;
  note: string;
  write: boolean;
  inside?: string;
};

export type PermitAsk = {
  id: string;
  ticketId: string;
  agent?: string;
  machine: string;
  tool: string;
  detail: string;
  system?: string;
  paths: string[];
  folders: string[];
  at: string;
};

export type PermitCall = {
  task: TaskId;
  agent?: string;
  place: Location;
  tool: string;
  args: Record<string, unknown>;
};

export type TicketPermit = {
  waits: (call: PermitCall) => Promise<boolean>;
  over: (task: TaskId) => void;
};

type HeldAsk = PermitAsk & Pick<PermitCall, 'task' | 'place' | 'args'>;
type PersistedPermits = { auto: boolean; devices: Record<string, DeviceAccess> };

/**
 * Interactive write-approval guardrails for EXTERNAL devices only.
 * The primary execution node (`superpi-mini`, i.e. `machines.isPrimary(name)`) is ALWAYS
 * unrestricted and never pauses for approval.
 */
export class Permits {
  readonly #machines: MachineRegistry;
  readonly #storePath: string;
  readonly #signal: (ticketId: string, task: TaskId, allow: boolean) => Promise<boolean>;
  readonly #changed: () => void;
  readonly #held = new Map<string, Map<string, HeldAsk>>();
  readonly #homes = new Map<string, string>();
  readonly #real = new Map<string, string>();
  #state: PersistedPermits;

  constructor(options: {
    dataDir: string;
    machines: MachineRegistry;
    signal: (ticketId: string, task: TaskId, allow: boolean) => Promise<boolean>;
    changed: () => void;
  }) {
    this.#machines = options.machines;
    this.#storePath = join(options.dataDir, 'permits.json');
    this.#signal = options.signal;
    this.#changed = options.changed;
    this.#state = this.#load();
  }

  get auto(): boolean {
    return this.#state.auto;
  }

  access(machine: string): DeviceAccess {
    return this.#state.devices[machine] ?? { auto: false, folders: [] };
  }

  all(): { auto: boolean; devices: Record<string, DeviceAccess> } {
    const devices: Record<string, DeviceAccess> = {};
    for (const d of this.#machines.devices()) {
      const acc = this.access(d.name);
      const win = this.#machines.isWindows(d.name);
      devices[d.name] = {
        auto: acc.auto,
        folders: acc.folders.map((f) => nativePath(f, win)),
      };
    }
    return { auto: this.auto, devices };
  }

  /** Unified view of noted folders + writable folders for an external device (with `inside` inheritance). */
  folders(machine: string, noted: readonly NotedFolder[]): PermitFolderRow[] {
    const win = this.#machines.isWindows(machine);
    const allowed = this.access(machine).folders;
    const own = this.#machines.places().find((p) => p.machine === machine)?.folder;
    const free = [...(own ? [plain(own, win)] : []), ...(win ? [] : POSIX_TEMP), ...allowed];
    const one = (p: string, note: string): PermitFolderRow => {
      const inside = free.find((f) => f !== p && within(p, f, win));
      return {
        path: nativePath(p, win),
        note,
        write: allowed.includes(p),
        ...(inside ? { inside: nativePath(inside, win) } : {}),
      };
    };
    const named = new Set(noted.map(({ path }) => plain(path, win)));
    return [
      ...noted.map(({ path, note }) => ({ ...one(plain(path, win), note), path })),
      ...allowed.filter((p) => !named.has(p)).map((p) => one(p, '')),
    ];
  }

  async setAuto(auto: boolean): Promise<void> {
    this.#state.auto = auto;
    this.#save();
    await this.#release();
  }

  async set(machine: string, change: Partial<DeviceAccess>): Promise<DeviceAccess> {
    if (this.#machines.isPrimary(machine)) {
      throw new MachineError(400, '主执行端默认免审批，无需单独设置写入权限');
    }
    if (!this.#machines.devices().some((d) => d.name === machine)) {
      throw new MachineError(404, `没有叫 ${machine} 的设备`);
    }
    const win = this.#machines.isWindows(machine);
    const folders = change.folders?.map((folder) => {
      const p = folder.trim();
      if (!isRooted(p)) throw new MachineError(400, '可直接写的目录要用这台电脑上的完整路径');
      if (isWholeDisk(plain(p, win), win)) {
        throw new MachineError(400, '不能把整块磁盘设为免审批目录；需要全放行请打开该设备的 Auto');
      }
      return plain(p, win);
    });
    const prev = this.access(machine);
    const next: DeviceAccess = {
      auto: change.auto !== undefined ? change.auto : prev.auto,
      folders: folders ? distinctFolders(folders, win) : prev.folders,
    };
    this.#state.devices[machine] = next;
    this.#save();
    await this.#release();
    return { auto: next.auto, folders: next.folders.map((f) => nativePath(f, win)) };
  }

  forget(machine: string): void {
    delete this.#state.devices[machine];
    this.#save();
    this.#homes.delete(machine);
    for (const key of this.#real.keys()) {
      if (key.startsWith(`${machine}\n`)) this.#real.delete(key);
    }
  }

  of(ticketId: string): TicketPermit {
    return {
      waits: async (call) => {
        const need = await this.#needs(call.place, call.tool, call.args);
        const held = this.#held.get(ticketId);
        const id = String(call.task);
        if (!need) {
          if (held?.delete(id)) this.#changed();
          return false;
        }
        if (!held?.has(id)) {
          const detail = String(call.tool === 'bash' ? call.args.command ?? '' : call.args.path ?? '');
          const map = held ?? new Map<string, HeldAsk>();
          map.set(id, {
            id,
            ticketId,
            ...(call.agent ? { agent: call.agent } : {}),
            machine: call.place.machine,
            tool: call.tool,
            detail: detail.length > SHOWN_DETAIL_CHARS ? `${detail.slice(0, SHOWN_DETAIL_CHARS)}…` : detail,
            ...need,
            at: new Date().toISOString(),
            task: call.task,
            place: call.place,
            args: call.args,
          });
          this.#held.set(ticketId, map);
          this.#changed();
        }
        return true;
      },
      over: (task) => {
        if (this.#held.get(ticketId)?.delete(String(task))) this.#changed();
      },
    };
  }

  asks(ticketId?: string): PermitAsk[] {
    const list = ticketId
      ? [...(this.#held.get(ticketId)?.values() ?? [])]
      : [...this.#held.values()].flatMap((m) => [...m.values()]);
    return list.map(({ task: _, place: __, args: ___, ...ask }) => {
      const win = this.#machines.isWindows(ask.machine);
      return {
        ...ask,
        paths: ask.paths.map((p) => nativePath(p, win)),
        folders: ask.folders.map((f) => nativePath(f, win)),
      };
    });
  }

  clear(ticketId: string): void {
    if (this.#held.delete(ticketId)) this.#changed();
  }

  async decide(ticketId: string, askId: string, choice: PermitChoice): Promise<void> {
    const held = this.#held.get(ticketId)?.get(askId);
    if (!held) throw new MachineError(404, '这个审批请求已经处理过了');
    if (choice === 'always') {
      if (!held.folders.length) throw new MachineError(400, '这一步涉及系统改动，不能按目录长期放行');
      await this.set(held.machine, { folders: [...this.access(held.machine).folders, ...held.folders] });
    }
    if (!this.#held.get(ticketId)?.has(askId)) return;
    await this.#signal(ticketId, held.task, choice !== 'deny');
    if (this.#held.get(ticketId)?.delete(askId)) this.#changed();
  }

  async #release(): Promise<void> {
    let changed = false;
    for (const [ticketId, held] of this.#held) {
      for (const [id, ask] of held) {
        if (await this.#needs(ask.place, ask.tool, ask.args).catch(() => true)) continue;
        await this.#signal(ticketId, ask.task, true);
        held.delete(id);
        changed = true;
      }
    }
    if (changed) this.#changed();
  }

  async #needs(
    place: Location,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<Pick<PermitAsk, 'system' | 'paths' | 'folders'> | undefined> {
    // Primary Mac mini (`superpi-mini`) is ALWAYS unrestricted (equivalent to super_pi's cloud)!
    if (this.#machines.isPrimary(place.machine) || !WRITER_TOOLS.has(tool)) return undefined;
    const device = this.#machines.devices().find((d) => d.name === place.machine);
    if (!device?.folder || this.auto || this.access(place.machine).auto) return undefined;

    const win = this.#machines.isWindows(place.machine);
    const env = this.#machines.at(place);
    const free = (
      await Promise.all(
        [device.folder, ...(win ? [] : POSIX_TEMP), ...this.access(place.machine).folders].map((folder) =>
          this.#both(place.machine, env, folder, win),
        ),
      )
    ).flat();
    const outside = (p: string) => !free.some((folder) => within(p, folder, win));

    if (tool !== 'bash') {
      if (typeof args.path !== 'string' || !args.path.trim()) return undefined;
      const resolved = await resolveRealPath(env, args.path.replace(/^@/, ''), win);
      return outside(resolved)
        ? { paths: [resolved], folders: isWholeDisk(parent(resolved), win) ? [] : [parent(resolved)] }
        : undefined;
    }

    const { targets, system } = written(typeof args.command === 'string' ? args.command : '', {
      cwd: place.folder,
      home: await this.#home(place.machine, env),
      windows: win,
    });
    const out = targets.filter((t) => outside(t.path));
    if (system) return { system, paths: out.map((t) => t.path), folders: [] };
    if (!out.length) return undefined;

    const folders = await Promise.all(
      out.slice(0, LOOKED_PATHS).map(async (target) => {
        if (target.folder) return target.path;
        const info = await env.fileInfo(nativePath(target.path, win), CONTEXT);
        return info.ok && info.value.kind === 'directory' ? target.path : parent(target.path);
      }),
    );
    return {
      paths: out.map((t) => t.path),
      folders:
        out.length > LOOKED_PATHS || folders.some((f) => isWholeDisk(f, win))
          ? []
          : distinctFolders(folders, win),
    };
  }

  async #home(machine: string, env: ExecutionEnv): Promise<string> {
    let home = this.#homes.get(machine);
    if (home === undefined) {
      const told = await env.absolutePath('~', CONTEXT);
      if (!told.ok) throw new Error(`Machine ${machine} did not report home directory: ${told.error.message}`);
      home = told.value;
      this.#homes.set(machine, home);
    }
    return home;
  }

  async #both(machine: string, env: ExecutionEnv, folder: string, win: boolean): Promise<string[]> {
    const named = plain(folder, win);
    const key = `${machine}\n${named}`;
    let actual = this.#real.get(key);
    if (actual === undefined) {
      const told = await env.canonicalPath(nativePath(named, win), CONTEXT);
      if (!told.ok) return [named];
      actual = plain(told.value, win);
      this.#real.set(key, actual);
    }
    return actual === named ? [named] : [named, actual];
  }

  #load(): PersistedPermits {
    if (!existsSync(this.#storePath)) return { auto: false, devices: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.#storePath, 'utf8')) as Partial<PersistedPermits>;
      return {
        auto: Boolean(parsed.auto),
        devices: parsed.devices && typeof parsed.devices === 'object' ? parsed.devices : {},
      };
    } catch {
      return { auto: false, devices: {} };
    }
  }

  #save(): void {
    mkdirSync(dirname(this.#storePath), { recursive: true, mode: 0o700 });
    writeFileSync(this.#storePath, JSON.stringify(this.#state, null, 2), { mode: 0o600 });
  }
}

const nativePath = (p: string, win: boolean): string => (win ? p.replace(/^\/([A-Za-z])(\/|$)/, '$1:/') : p);
const isWholeDisk = (p: string, win: boolean): boolean => p === '/' || (win && /^\/[A-Za-z]$/.test(p));
const distinctFolders = (folders: string[], win: boolean): string[] =>
  [...new Set(folders)].filter((f, _, all) => !all.some((other) => other !== f && within(f, other, win)));

async function resolveRealPath(env: ExecutionEnv, p: string, win: boolean): Promise<string> {
  const absolute = await env.absolutePath(p, CONTEXT);
  if (!absolute.ok) throw new Error(`Cannot resolve path ${p}: ${absolute.error.message}`);
  const tail: string[] = [];
  for (let head = absolute.value; ; ) {
    const told = await env.canonicalPath(head, CONTEXT);
    if (told.ok) return plain([told.value, ...tail].join('/'), win);
    const cut = Math.max(head.lastIndexOf('/'), head.lastIndexOf('\\'));
    if (cut < 0 || head.length === 1 || /^[A-Za-z]:[\\/]?$/.test(head)) return plain(absolute.value, win);
    tail.unshift(head.slice(cut + 1));
    head = cut === 0 ? '/' : head.slice(0, cut);
  }
}
