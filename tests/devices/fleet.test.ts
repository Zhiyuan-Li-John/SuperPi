import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Fleet, INSTALL_PATH } from '../../src/devices/fleet.ts';

const cleanups: string[] = [];
afterEach(() => {
  while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true });
});

describe('Phase 2: Fleet WebSocket device binding, install.ps1, and windows.zip', () => {
  it('issues 24h one-time install offers for Unix sh, Windows PowerShell ps1, and Windows zip', () => {
    const root = mkdtempSync(join(tmpdir(), 'superpi-fleet-'));
    cleanups.push(root);
    const programs = join(root, 'bins');
    mkdirSync(programs, { recursive: true });
    writeFileSync(join(programs, 'superpi-device-darwin-arm64'), Buffer.from('FAKE-MAC-BIN'));
    writeFileSync(join(programs, 'superpi-device-windows-x64.exe'), Buffer.from('FAKE-WIN-EXE'));

    const fleet = new Fleet({
      root,
      url: 'ws://198.51.100.10:3080/device/connect',
      peerUrl: 'ws://127.0.0.1:3080/device/peer',
      programs,
    });

    const dev = fleet.store.add('win-lab');
    const offer = fleet.offer(dev);
    expect(offer.unixCommand).toMatch(/^curl -fsSL http:\/\/198\.51\.100\.10:3080\/device\/install\/.+ \| sh$/);
    expect(offer.windowsCommand).toMatch(/^irm http:\/\/198\.51\.100\.10:3080\/device\/install\/.+\/install\.ps1 \| iex$/);

    const code = offer.baseUrl.slice(offer.baseUrl.lastIndexOf('/') + 1);

    // 1. Unix shell script
    const sh = fleet.taken(`${INSTALL_PATH}/${code}`);
    expect(sh?.bytes.toString('utf8')).toContain('superpi-device');
    expect(sh?.bytes.toString('utf8')).toContain('ws://198.51.100.10:3080/device/connect');

    // 2. Windows PowerShell one-line installer
    const ps1 = fleet.taken(`${INSTALL_PATH}/${code}/install.ps1`);
    expect(ps1?.bytes.toString('utf8')).toContain('Invoke-WebRequest');
    expect(ps1?.bytes.toString('utf8')).toContain('windows-$arch');
    expect(ps1?.bytes.toString('utf8')).toContain('& $exe install --config $cfg');

    // 3. Direct Windows binary download (needed by install.ps1)
    const winBin = fleet.taken(`${INSTALL_PATH}/${code}/windows-x64`);
    expect(winBin?.bytes.toString('utf8')).toBe('FAKE-WIN-EXE');

    // 4. Windows fallback zip
    const winZip = fleet.taken(`${INSTALL_PATH}/${code}/windows.zip`);
    expect(winZip?.name).toBe('superpi-device-win-lab.zip');
    expect(winZip?.bytes.subarray(0, 2).toString('utf8')).toBe('PK');

    // 5. One-time code binds first key and rejects any second machine
    const admitted = fleet.store.admit(dev.id, 'fingerprint-machine-A', code);
    expect(admitted.bound).toBe(true);
    expect(() => fleet.store.admit(dev.id, 'fingerprint-machine-B', code)).toThrow();
    // Used code now returns expired/void notice
    expect(fleet.taken(`${INSTALL_PATH}/${code}/install.ps1`)?.bytes.toString('utf8')).toContain('已经失效');

    fleet.close();
  });
});
