import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TaskId } from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { afterEach, describe, expect, it } from 'vitest';
import { MeterTracker, Waits } from '../../src/app/worker/meter.ts';
import { Fleet } from '../../src/devices/fleet.ts';
import { MachineRegistry } from '../../src/env/machines.ts';
import { Permits } from '../../src/env/permits.ts';
import { PiEnvExecutionHost } from '../../src/env/ssh-transport.ts';

const cleanups: string[] = [];
afterEach(() => {
  while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true });
});

describe('Phase 3: External device write permits (primary unrestricted, /tmp POSIX-only, Waits)', () => {
  it('never restricts primary superpi-mini, enforces permits on external macOS & Windows devices', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'superpi-p3-'));
    cleanups.push(dataDir);
    const workDir = join(dataDir, 'primary-work');
    const extWorkDir = join(dataDir, 'ext-work');
    const extOtherDir = join(dataDir, 'ext-other');
    mkdirSync(workDir, { recursive: true });
    mkdirSync(extWorkDir, { recursive: true });
    mkdirSync(extOtherDir, { recursive: true });

    const host = new PiEnvExecutionHost({
      mode: 'local',
      machineName: 'superpi-mini',
      host: 'localhost',
      port: 22,
      user: 'tester',
      knownHostsFile: join(dataDir, 'known_hosts'),
      hostKeyAlias: 'localhost',
      workDir,
      browserProfileDir: join(dataDir, 'browser'),
      enableBrowserMcp: false,
    });
    const fleet = new Fleet({
      root: dataDir,
      url: 'ws://127.0.0.1:3080/device/connect',
      peerUrl: 'ws://127.0.0.1:3080/device/peer',
      programs: join(dataDir, 'bins'),
    });

    // Register two bound external devices (one macOS, one Windows)
    const macDev = fleet.store.add('macbook');
    const macCode = fleet.store.issue(macDev.id);
    fleet.store.admit(macDev.id, 'fp-mac', macCode);
    fleet.store.present(macDev.id, 'main', { system: 'darwin-arm64', host: 'mbp', version: '1', folder: extWorkDir });

    const winDev = fleet.store.add('win-pc');
    const winCode = fleet.store.issue(winDev.id);
    fleet.store.admit(winDev.id, 'fp-win', winCode);
    fleet.store.present(winDev.id, 'main', { system: 'windows-x64', host: 'win', version: '1', folder: 'C:\\Users\\me\\work' });

    const machines = new MachineRegistry({ dataDir, primary: host, fleet });
    // Stub machines.at() for external devices to local NodeExecutionEnv so tests need no real WS daemon
    const origAt = machines.at.bind(machines);
    machines.at = ((loc: { machine: string; folder: string }) => {
      if (loc.machine === 'macbook') return new NodeExecutionEnv({ cwd: extWorkDir });
      if (loc.machine === 'win-pc') return new NodeExecutionEnv({ cwd: extWorkDir });
      return origAt(loc);
    }) as typeof machines.at;

    const signaled: { ticketId: string; task: TaskId; allow: boolean }[] = [];
    const permits = new Permits({
      dataDir,
      machines,
      signal: async (ticketId, task, allow) => {
        signaled.push({ ticketId, task, allow });
        return true;
      },
      changed: () => {},
    });

    const tp = permits.of('t-1');

    // 1. Primary Mac mini (`superpi-mini`): NEVER waits even on system commands or outside paths!
    expect(
      await tp.waits({
        task: 'task-1' as unknown as TaskId,
        place: { machine: 'superpi-mini', folder: workDir },
        tool: 'bash',
        args: { command: 'brew install jq && echo hi > /etc/hosts' },
      }),
    ).toBe(false);

    // 2. External macOS device: free in workDir and /tmp; waits on outside dir & system commands
    expect(
      await tp.waits({
        task: 'task-2' as unknown as TaskId,
        place: { machine: 'macbook', folder: extWorkDir },
        tool: 'bash',
        args: { command: 'echo ok > /tmp/superpi-temp.txt' },
      }),
    ).toBe(false);

    expect(
      await tp.waits({
        task: 'task-3' as unknown as TaskId,
        place: { machine: 'macbook', folder: extWorkDir },
        tool: 'write',
        args: { path: join(extOtherDir, 'out.txt') },
      }),
    ).toBe(true);

    expect(
      await tp.waits({
        task: 'task-4' as unknown as TaskId,
        place: { machine: 'macbook', folder: extWorkDir },
        tool: 'bash',
        args: { command: 'brew install ripgrep' },
      }),
    ).toBe(true);

    const asks = permits.asks('t-1');
    expect(asks).toHaveLength(2);
    // System command offers no folder-level "always"
    const sysAsk = asks.find((a) => a.system);
    expect(sysAsk?.folders).toEqual([]);

    // Approving `always` on task-3 persists extOtherDir and signals true
    const fileAsk = asks.find((a) => !a.system)!;
    await permits.decide('t-1', fileAsk.id, 'always');
    expect(signaled.some((s) => s.task === ('task-3' as unknown as TaskId) && s.allow)).toBe(true);
    // Subsequent write to extOtherDir now passes without waiting
    expect(
      await tp.waits({
        task: 'task-5' as unknown as TaskId,
        place: { machine: 'macbook', folder: extWorkDir },
        tool: 'write',
        args: { path: join(extOtherDir, 'second.txt') },
      }),
    ).toBe(false);

    // Turning on global Auto releases the remaining system ask (task-4)
    await permits.setAuto(true);
    expect(signaled.some((s) => s.task === ('task-4' as unknown as TaskId) && s.allow)).toBe(true);
    expect(permits.asks('t-1')).toHaveLength(0);

    // 3. External Windows device: /tmp is NOT auto-allowed!
    await permits.setAuto(false);
    expect(
      await tp.waits({
        task: 'task-6' as unknown as TaskId,
        place: { machine: 'win-pc', folder: 'C:\\Users\\me\\work' },
        tool: 'bash',
        args: { command: 'echo ok > /tmp/foo.txt' },
      }),
    ).toBe(true);

    // 4. Waits tracker pauses elapsed clock
    const waits = new Waits();
    waits.begin('t-wait' as unknown as TaskId, 1);
    expect(waits.waiting(1)).toBe(true);
    waits.end('t-wait' as unknown as TaskId);
    expect(waits.waiting(1)).toBe(false);
    expect(waits.of(1)).toBeGreaterThanOrEqual(0);
    const tracker = new MeterTracker({
      models: { getModel: () => ({ contextWindow: 400_000 }) } as never,
      workerMind: { provider: 'openai', modelId: 'gpt-6.2-astra', thinking: 'high' },
      subagentMind: { provider: 'deepseek', modelId: 'deepseek-flash', thinking: 'high' },
      workerMaxTurns: 200,
      subagentMaxTurns: 50,
      subagentTimeoutSec: 300,
      waits,
    });
    tracker.setRootConversation(1);
    expect(tracker.formatLine(1)).toContain('elapsed 0s');

    machines.close();
  });
});
