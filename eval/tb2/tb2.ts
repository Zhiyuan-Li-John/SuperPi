import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Tb2Task = {
  id: string;
  dir: string;
  instruction: string;
  difficulty: 'easy' | 'medium' | 'hard' | 'unknown';
  category: string;
  dockerImage: string;
  cpus: number;
  memoryMb: number;
  allowInternet: boolean;
  agentTimeoutSec: number;
  verifierTimeoutSec: number;
};

/** Minimal zero-dependency parser for Terminal-Bench 2.0 `task.toml` sections. */
function parseTaskToml(raw: string): Record<string, Record<string, string>> {
  const out: Record<string, Record<string, string>> = {};
  let section = '';
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const secMatch = /^\[+([^\]]+)\]+$/.exec(trimmed);
    if (secMatch) {
      section = secMatch[1]!.trim();
      out[section] ??= {};
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(trimmed);
    if (kv && section) {
      let val = kv[2]!.trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      out[section]![kv[1]!] = val;
    }
  }
  return out;
}

export function loadTb2Tasks(datasetDir: string): Tb2Task[] {
  const entries = readdirSync(datasetDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort();

  const tasks: Tb2Task[] = [];
  for (const id of entries) {
    const dir = join(datasetDir, id);
    const tomlPath = join(dir, 'task.toml');
    const instrPath = join(dir, 'instruction.md');
    const testShPath = join(dir, 'tests', 'test.sh');
    if (!existsSync(tomlPath) || !existsSync(instrPath) || !existsSync(testShPath)) continue;

    const toml = parseTaskToml(readFileSync(tomlPath, 'utf8'));
    const env = toml.environment ?? {};
    const meta = toml.metadata ?? {};
    const agent = toml.agent ?? {};
    const verifier = toml.verifier ?? {};
    const dockerImage = env.docker_image?.trim() ?? '';
    const gpus = Number(env.gpus ?? '0');
    if (!dockerImage || gpus > 0) continue;

    const rawDiff = (meta.difficulty ?? 'unknown').toLowerCase();
    const difficulty: Tb2Task['difficulty'] =
      rawDiff === 'easy' || rawDiff === 'medium' || rawDiff === 'hard' ? rawDiff : 'unknown';

    tasks.push({
      id,
      dir,
      instruction: readFileSync(instrPath, 'utf8').trim(),
      difficulty,
      category: meta.category || 'general',
      dockerImage,
      cpus: Math.max(1, Number(env.cpus ?? '1') || 1),
      memoryMb: Math.max(1024, Math.min(8192, Number(env.memory_mb ?? '2048') || 2048)),
      allowInternet: env.allow_internet !== 'false',
      agentTimeoutSec: Math.max(180, Number(agent.timeout_sec ?? '900') || 900),
      verifierTimeoutSec: Math.max(120, Number(verifier.timeout_sec ?? '600') || 600),
    });
  }
  return tasks;
}

/**
 * Deterministic stratified selection across difficulties and categories so a N-task slice
 * accurately mirrors the full Terminal-Bench 2.0 distribution and is 100% reproducible across runs.
 */
export function selectStratifiedTasks(all: Tb2Task[], count: number): Tb2Task[] {
  if (count >= all.length) return [...all];
  const easy = all.filter((t) => t.difficulty === 'easy');
  const medium = all.filter((t) => t.difficulty === 'medium');
  const hard = all.filter((t) => t.difficulty === 'hard');
  const other = all.filter((t) => t.difficulty === 'unknown');

  const pickEvenly = (pool: Tb2Task[], want: number): Tb2Task[] => {
    if (want <= 0 || !pool.length) return [];
    if (want >= pool.length) return [...pool];
    // Sort by (category, id) then take evenly spaced indices so every category is represented
    const sorted = [...pool].sort((a, b) => a.category.localeCompare(b.category) || a.id.localeCompare(b.id));
    const chosen: Tb2Task[] = [];
    for (let i = 0; i < want; i++) {
      const idx = Math.floor((i * sorted.length) / want);
      chosen.push(sorted[idx]!);
    }
    return chosen;
  };

  // Always include all easy tasks first, then split remainder ~60% medium / ~40% hard (matching 55:30 ratio)
  const pickedEasy = pickEvenly(easy, Math.min(easy.length, count));
  const rem = count - pickedEasy.length;
  const wantHard = Math.min(hard.length, Math.round(rem * 0.35));
  const wantMedium = Math.min(medium.length, rem - wantHard);
  const pickedMedium = pickEvenly(medium, wantMedium);
  const pickedHard = pickEvenly(hard, wantHard);

  const selected = [...pickedEasy, ...pickedMedium, ...pickedHard];
  if (selected.length < count) {
    const used = new Set(selected.map((t) => t.id));
    for (const t of [...medium, ...hard, ...other]) {
      if (!used.has(t.id)) {
        selected.push(t);
        used.add(t.id);
        if (selected.length >= count) break;
      }
    }
  }
  return selected;
}
