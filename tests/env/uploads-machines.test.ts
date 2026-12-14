import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MachineRegistry, notesOf } from '../../src/env/machines.ts';
import { PiEnvExecutionHost } from '../../src/env/ssh-transport.ts';
import { Uploads } from '../../src/env/uploads.ts';

const cleanups: string[] = [];
afterEach(() => {
  while (cleanups.length) rmSync(cleanups.pop()!, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(d);
  return d;
}

describe('Phase 1: MachineRegistry & Uploads/deliver bidirectional file flow', () => {
  it('supports structured settle/find/notesOf and remote browse/mkdir on primary machine', async () => {
    const dataDir = makeTempDir('superpi-p1-data-');
    const workDir = makeTempDir('superpi-p1-work-');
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
    const machines = new MachineRegistry({ dataDir, primary: host });

    expect(machines.isPrimary('superpi-mini')).toBe(true);
    expect(machines.places()[0]?.machine).toBe('superpi-mini');

    const created = await machines.make('superpi-mini', workDir, 'reports');
    const browsed = await machines.browse('superpi-mini', workDir);
    expect(browsed.folders).toContain('reports');

    const s1 = machines.settle('superpi-mini', {
      folders: [{ path: created, note: 'Quarterly PDF reports' }],
      requirements: 'Never delete raw source files.',
    });
    expect(s1.foldersChanged).toBe(true);
    const s2 = machines.settle('superpi-mini', { requirements: 'Never delete raw source files; prefer python3.' });
    expect(s2.foldersChanged).toBe(false);

    machines.find('superpi-mini', 'macOS Apple M1, 16GB RAM, 120GB free.\nPython 3.13, Node 25.');
    const notes = notesOf(machines.places()[0]!);
    expect(notes).toContain('Never delete raw source files; prefer python3.');
    expect(notes).toContain('Quarterly PDF reports');
    expect(notes).toContain('macOS Apple M1');

    machines.close();
  });

  it('keeps immutable deliver snapshots on cloud and stages inbound user attachments with fitted images', async () => {
    const dataDir = makeTempDir('superpi-p1-up-');
    const workDir = makeTempDir('superpi-p1-upwork-');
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
    const machines = new MachineRegistry({ dataDir, primary: host });
    const uploads = new Uploads({
      dataDir,
      machines,
      fitImage: async (_bytes, mime) => ({
        kind: 'fitted',
        image: { type: 'image', data: 'AAAA', mimeType: mime },
        notes: ['resized'],
      }),
    });

    // Outbound deliver snapshot
    const reportPath = join(workDir, 'summary.txt');
    writeFileSync(reportPath, 'v1 snapshot content', 'utf8');
    const delivered = await uploads.deliverFromMachine('t-1', 'superpi-mini', reportPath);
    // Mutate and remove original file on machine — cloud snapshot must remain intact!
    rmSync(reportPath);
    const stored = uploads.file(delivered.id);
    expect(readFileSync(stored.path, 'utf8')).toBe('v1 snapshot content');

    const bound = uploads.bindDelivered('t-1', 'msg-1');
    expect(bound).toHaveLength(1);
    expect(bound[0]?.name).toBe('summary.txt');
    expect(uploads.deliveredForTicket('t-1')).toHaveLength(1);

    // Inbound user attachment (image)
    const up = await uploads.add('chart.png', (async function* () { yield new Uint8Array([0x89, 0x50, 0x4e, 0x47]); })());
    const claimed = uploads.claim([up.id]);
    const blocks = await uploads.buildWorkerContent(claimed, 'superpi-mini');
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.type).toBe('text');
    expect((blocks[0] as { text: string }).text).toContain('"shown":true');
    expect(blocks[1]?.type).toBe('image');

    uploads.dropTicket('t-1');
    expect(() => uploads.file(delivered.id)).toThrow();

    uploads.close();
    machines.close();
  });
});
