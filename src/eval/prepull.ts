import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  ensureRemoteGraderCache,
  ensureRemotePiEnvBinary,
  listRemoteDockerImages,
  pullRemoteDockerImage,
  type RemoteDockerConfig,
} from './docker-env.ts';
import { loadTb2Tasks, selectStratifiedTasks } from './tb2.ts';

function parseCli(argv: string[]) {
  const get = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    return idx >= 0 ? argv[idx + 1] : undefined;
  };
  const evalHost = get('--eval-host') || process.env.EVAL_SSH_TARGET || '';
  if (!evalHost) {
    throw new Error('Missing --eval-host (or EVAL_SSH_TARGET env var)');
  }
  const rawTasks = get('--tasks');
  return {
    dataset: resolve(get('--dataset') || '/srv/superpi/eval/terminal-bench-2'),
    out: resolve(get('--out') || '/srv/superpi/eval-runs/prepull'),
    tasks: rawTasks ? rawTasks.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
    count: Number(get('--count') || '50'),
    concurrency: Math.max(1, Math.min(3, Number(get('--concurrency') || '2'))),
    retries: Math.max(1, Number(get('--retries') || '2')),
    evalHost,
    wslDistro: get('--wsl-distro') || process.env.EVAL_WSL_DISTRO || 'Ubuntu-24.04',
    proxyUrl: get('--proxy') ?? process.env.EVAL_PROXY_URL ?? undefined,
  };
}

async function main(): Promise<void> {
  const args = parseCli(process.argv.slice(2));
  mkdirSync(args.out, { recursive: true });

  const cfg: RemoteDockerConfig = {
    sshTarget: args.evalHost,
    wslDistro: args.wslDistro,
    proxyUrl: args.proxyUrl,
  };

  console.log('[prepull] Ensuring pi-env binary and pre-warmed grader uv/pytest cache...');
  await ensureRemotePiEnvBinary(cfg);
  await ensureRemoteGraderCache(cfg);
  console.log('[prepull] Grader cache ready.');

  const allTasks = loadTb2Tasks(args.dataset);
  const selected = args.tasks?.length
    ? args.tasks.map((id) => allTasks.find((t) => t.id === id)).filter((t): t is NonNullable<typeof t> => Boolean(t))
    : selectStratifiedTasks(allTasks, args.count);

  const uniqueImages = [...new Set(selected.map((t) => t.dockerImage))];
  const present = await listRemoteDockerImages(cfg);
  const missing = uniqueImages.filter((img) => !present.has(img));

  console.log(`[prepull] ${uniqueImages.length} total images: ${uniqueImages.length - missing.length} already cached, ${missing.length} to pull (concurrency=${args.concurrency}).`);

  const done: string[] = uniqueImages.filter((img) => present.has(img));
  const failed: Array<{ image: string; error: string }> = [];
  const pulling = new Set<string>();
  const startedAt = new Date().toISOString();

  const writeStatus = (state: 'running' | 'completed') => {
    writeFileSync(
      join(args.out, 'prepull-status.json'),
      JSON.stringify(
        {
          state,
          startedAt,
          updatedAt: new Date().toISOString(),
          totalImages: uniqueImages.length,
          readyCount: done.length,
          failedCount: failed.length,
          pulling: [...pulling],
          failed,
        },
        null,
        2,
      ),
    );
  };

  writeStatus('running');
  const queue = [...missing];

  const worker = async (slot: number) => {
    while (true) {
      const image = queue.shift();
      if (!image) return;
      pulling.add(image);
      writeStatus('running');
      let lastErr = '';
      let ok = false;
      for (let attempt = 1; attempt <= args.retries; attempt++) {
        console.log(`[prepull][slot ${slot}] Pulling ${image} (attempt ${attempt}/${args.retries})...`);
        try {
          const res = await pullRemoteDockerImage(cfg, image, 2_100_000);
          console.log(`[prepull][slot ${slot}] READY ${image} (${res.alreadyCached ? 'cached' : `${res.durationSec}s`})`);
          ok = true;
          break;
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
          console.error(`[prepull][slot ${slot}] WARN ${image} attempt ${attempt} failed: ${lastErr.slice(0, 180)}`);
        }
      }
      pulling.delete(image);
      if (ok) done.push(image);
      else failed.push({ image, error: lastErr.slice(0, 300) });
      writeStatus('running');
    }
  };

  await Promise.all(Array.from({ length: Math.min(args.concurrency, Math.max(1, queue.length)) }, (_, i) => worker(i + 1)));
  writeStatus('completed');
  console.log(`[prepull] Finished: ${done.length}/${uniqueImages.length} ready, ${failed.length} failed.`);
}

main().catch((err) => {
  console.error('[prepull] Fatal:', err);
  process.exit(1);
});
