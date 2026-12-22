import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { Connection, RemoteExecutionEnv } from '@earendil-works/pi-env';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..');
const LOCAL_PI_ENV_LINUX_X64 = join(REPO_ROOT, 'node_modules', '@earendil-works', 'pi-env', 'bin', 'pi-env-linux-x64', 'pi-env');
const REMOTE_PI_ENV_PATH = '/opt/superpi-eval/pi-env';
const REMOTE_GRADER_CACHE = '/opt/superpi-eval/grader-cache';
const DOMESTIC_PYPI_INDEX = 'https://mirrors.aliyun.com/pypi/simple/';
const NO_PROXY_LIST = 'localhost,127.0.0.1,mirrors.aliyun.com,pypi.tuna.tsinghua.edu.cn,mirrors.tuna.tsinghua.edu.cn';

export type RemoteDockerConfig = {
  /** SSH target for Windows eval host, e.g. `eval-user@superpi-eval` */
  sshTarget: string;
  /** WSL2 distro name on Windows, default `Ubuntu-24.04` */
  wslDistro: string;
  /** Tailscale-only safe outbound proxy URL, e.g. `http://superpi-gcp:18080` */
  proxyUrl?: string;
};

export type RunningContainer = {
  name: string;
  image: string;
  workDir: string;
  connection: Connection;
  envAt: (folder?: string) => ExecutionEnv;
  closeConnection: () => void;
};

type ExecOut = { code: number; stdout: string; stderr: string };

function runLocal(cmd: string, args: string[], opts: { timeoutMs?: number; stdin?: Buffer | string } = {}): Promise<ExecOut> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let timedOut = false;
    const timer =
      opts.timeoutMs && opts.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, opts.timeoutMs)
        : undefined;

    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', (e) => {
      if (timer) clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      const stdout = Buffer.concat(out).toString('utf8');
      const stderr = Buffer.concat(err).toString('utf8');
      if (timedOut) {
        resolve({ code: 124, stdout, stderr: `${stderr}\n[timed out after ${opts.timeoutMs}ms]`.trim() });
      } else {
        resolve({ code: code ?? 1, stdout, stderr });
      }
    });
    if (opts.stdin !== undefined) {
      child.stdin.end(opts.stdin);
    } else {
      child.stdin.end();
    }
  });
}

function sshArgs(target: string): string[] {
  return [
    '-T',
    '-o',
    'BatchMode=yes',
    '-o',
    'StrictHostKeyChecking=no',
    '-o',
    'ConnectTimeout=15',
    '-o',
    'ServerAliveInterval=15',
    '-o',
    'ServerAliveCountMax=4',
    target,
  ];
}

/** Runs a bash script inside Windows WSL2 via Tailscale SSH using stdin (zero quote escaping bugs). */
export function runWslScript(cfg: RemoteDockerConfig, script: string, timeoutMs = 120_000): Promise<ExecOut> {
  return runLocal(
    'ssh',
    [...sshArgs(cfg.sshTarget), `wsl -d ${cfg.wslDistro} -u root -- bash -s`],
    { stdin: script, timeoutMs },
  );
}

/** Ensures the official static linux-x64 `pi-env` binary is staged on Windows WSL2 for read-only container mounting. */
export async function ensureRemotePiEnvBinary(cfg: RemoteDockerConfig): Promise<void> {
  const check = await runWslScript(cfg, `test -x ${REMOTE_PI_ENV_PATH} && echo OK || echo MISSING`, 30_000);
  if (check.code === 0 && check.stdout.includes('OK')) return;
  if (!existsSync(LOCAL_PI_ENV_LINUX_X64)) {
    throw new Error(`Missing packaged pi-env binary at ${LOCAL_PI_ENV_LINUX_X64}`);
  }
  await runWslScript(cfg, `mkdir -p /opt/superpi-eval`, 30_000);
  const bin = readFileSync(LOCAL_PI_ENV_LINUX_X64);
  const upload = await runLocal(
    'ssh',
    [...sshArgs(cfg.sshTarget), `wsl -d ${cfg.wslDistro} -u root -- sh -c "cat > ${REMOTE_PI_ENV_PATH} && chmod 755 ${REMOTE_PI_ENV_PATH}"`],
    { stdin: bin, timeoutMs: 120_000 },
  );
  if (upload.code !== 0) {
    throw new Error(`Failed to stage pi-env binary on ${cfg.sshTarget}: ${upload.stderr}`);
  }
}

/**
 * Pre-warms `uv 0.9.5`, Python 3.13, and `pytest==8.4.1 / pytest-json-ctrf==0.3.5` ONCE on Windows WSL2.
 * Copied into containers ONLY during grading (never visible while the Agent is solving tasks),
 * cutting TB2 grading time from ~15m proxy timeouts down to ~5-15s with zero changes to test assertions.
 */
export async function ensureRemoteGraderCache(cfg: RemoteDockerConfig): Promise<void> {
  const check = await runWslScript(
    cfg,
    `test -x "${REMOTE_GRADER_CACHE}/bin/uv" && test -f "${REMOTE_GRADER_CACHE}/.warmed-v1" && echo READY || echo MISSING`,
    30_000,
  );
  if (check.code === 0 && check.stdout.includes('READY')) return;

  const proxyExports = cfg.proxyUrl
    ? `export HTTP_PROXY="${cfg.proxyUrl}" HTTPS_PROXY="${cfg.proxyUrl}" http_proxy="${cfg.proxyUrl}" https_proxy="${cfg.proxyUrl}" NO_PROXY="${NO_PROXY_LIST}"`
    : '';

  const warmScript = `
set -euo pipefail
${proxyExports}
mkdir -p "${REMOTE_GRADER_CACHE}/bin" "${REMOTE_GRADER_CACHE}/python" "${REMOTE_GRADER_CACHE}/uv-cache"
if [ ! -x "${REMOTE_GRADER_CACHE}/bin/uv" ]; then
  curl --http1.1 -LsSf https://astral.sh/uv/0.9.5/install.sh | env UV_INSTALL_DIR="${REMOTE_GRADER_CACHE}/bin" sh
fi
cat > "${REMOTE_GRADER_CACHE}/bin/env" <<'ENVEOF'
export PATH="/root/.local/bin:$PATH"
ENVEOF
chmod 755 "${REMOTE_GRADER_CACHE}/bin/uv" "${REMOTE_GRADER_CACHE}/bin/uvx" "${REMOTE_GRADER_CACHE}/bin/env" 2>/dev/null || true
export UV_CACHE_DIR="${REMOTE_GRADER_CACHE}/uv-cache"
export UV_PYTHON_INSTALL_DIR="${REMOTE_GRADER_CACHE}/python"
"${REMOTE_GRADER_CACHE}/bin/uvx" -p 3.13 -w pytest==8.4.1 -w pytest-json-ctrf==0.3.5 pytest --version
touch "${REMOTE_GRADER_CACHE}/.warmed-v1"
`;
  const res = await runWslScript(cfg, warmScript, 900_000);
  if (res.code !== 0) {
    throw new Error(`Failed to pre-warm grader uv cache: ${res.stderr || res.stdout}`);
  }
}

/** Lists Docker images already present locally on Windows WSL2. */
export async function listRemoteDockerImages(cfg: RemoteDockerConfig): Promise<Set<string>> {
  const res = await runWslScript(cfg, `docker images --format '{{.Repository}}:{{.Tag}}'`, 30_000);
  if (res.code !== 0) throw new Error(`Failed to list Docker images: ${res.stderr}`);
  return new Set(
    res.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/** Pulls one Docker image into Windows WSL2 local store (returns immediately if already cached). */
export async function pullRemoteDockerImage(
  cfg: RemoteDockerConfig,
  image: string,
  timeoutMs = 2_100_000,
): Promise<{ alreadyCached: boolean; durationSec: number }> {
  const t0 = Date.now();
  const res = await runWslScript(
    cfg,
    `set -euo pipefail
if docker image inspect "${image}" >/dev/null 2>&1; then
  echo "__CACHED__"
  exit 0
fi
docker pull "${image}"
`,
    timeoutMs,
  );
  if (res.code !== 0) {
    throw new Error(`docker pull ${image} failed (code ${res.code}): ${(res.stderr || res.stdout).slice(-600)}`);
  }
  return {
    alreadyCached: res.stdout.includes('__CACHED__'),
    durationSec: Number(((Date.now() - t0) / 1000).toFixed(1)),
  };
}

/** Pulls image (if absent), starts an isolated benchmark container with fast domestic apt mirrors, and attaches `pi-env`. */
export async function startBenchmarkContainer(
  cfg: RemoteDockerConfig,
  opts: {
    taskId: string;
    containerName: string;
    image: string;
    cpus: number;
    memoryMb: number;
    allowInternet: boolean;
  },
): Promise<RunningContainer> {
  const netEnvFlags: string[] = [];
  if (opts.allowInternet) {
    if (cfg.proxyUrl) {
      netEnvFlags.push(
        `-e HTTP_PROXY=${cfg.proxyUrl}`,
        `-e HTTPS_PROXY=${cfg.proxyUrl}`,
        `-e http_proxy=${cfg.proxyUrl}`,
        `-e https_proxy=${cfg.proxyUrl}`,
        `-e NO_PROXY=${NO_PROXY_LIST}`,
        `-e no_proxy=${NO_PROXY_LIST}`,
      );
    }
    netEnvFlags.push(
      `-e PIP_INDEX_URL=${DOMESTIC_PYPI_INDEX}`,
      `-e PIP_TRUSTED_HOST=mirrors.aliyun.com`,
      `-e PIP_DEFAULT_TIMEOUT=120`,
      `-e UV_INDEX_URL=${DOMESTIC_PYPI_INDEX}`,
      `-e UV_HTTP_TIMEOUT=300`,
      `-e GIT_HTTP_VERSION=HTTP/1.1`,
      `-e GIT_HTTP_LOW_SPEED_LIMIT=0`,
    );
  }
  const proxyEnv = netEnvFlags.join(' ');

  const startScript = `
set -euo pipefail
docker rm -f ${opts.containerName} >/dev/null 2>&1 || true
if ! docker image inspect "${opts.image}" >/dev/null 2>&1; then
  docker pull "${opts.image}" >&2
fi
WORKDIR="$(docker image inspect --format '{{.Config.WorkingDir}}' "${opts.image}" 2>/dev/null || true)"
if [ -z "$WORKDIR" ]; then WORKDIR="/app"; fi
docker run -d \\
  --name "${opts.containerName}" \\
  --cpus="${opts.cpus}" \\
  --memory="${opts.memoryMb}m" \\
  --pids-limit=512 \\
  -v "${REMOTE_PI_ENV_PATH}:/opt/pi-env:ro" \\
  ${proxyEnv} \\
  --entrypoint sh \\
  "${opts.image}" \\
  -c "mkdir -p '$WORKDIR' /logs/verifier && trap : TERM INT; while true; do sleep 3600; done" >/dev/null

# Rewrite Debian/Ubuntu apt mirrors to domestic Aliyun mirror (direct via NO_PROXY at 10-50 MB/s).
# Uses stdin heredoc + root user to avoid quote/backslash escaping bugs and non-root permission failures.
docker exec -i -u root "${opts.containerName}" sh -s <<'APTEOF' >/dev/null 2>&1 || true
for f in /etc/apt/sources.list /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do
  [ -f "$f" ] || continue
  sed -i -E \
    -e 's|https?://(deb|security)\.debian\.org|http://mirrors.aliyun.com|g' \
    -e 's|https?://([a-z0-9.-]+\.)?(archive|security)\.ubuntu\.com|http://mirrors.aliyun.com|g' \
    -e 's|https?://ports\.ubuntu\.com|http://mirrors.aliyun.com|g' \
    "$f" 2>/dev/null || true
done
if [ -d /etc/apt/apt.conf.d ]; then
  cat > /etc/apt/apt.conf.d/99-superpi-direct <<'CONF'
Acquire::http::Proxy::mirrors.aliyun.com "DIRECT";
Acquire::https::Proxy::mirrors.aliyun.com "DIRECT";
CONF
fi
APTEOF

echo "WORKDIR=$WORKDIR"
`;

  const started = await runWslScript(cfg, startScript, 1_800_000);
  if (started.code !== 0) {
    throw new Error(`Failed to start container ${opts.containerName} (${opts.image}): ${started.stderr || started.stdout}`);
  }
  const wdMatch = /WORKDIR=(.+)/.exec(started.stdout);
  const workDir = wdMatch?.[1]?.trim() || '/app';

  const connection = new Connection({
    command: [
      'ssh',
      ...sshArgs(cfg.sshTarget),
      'wsl',
      '-d',
      cfg.wslDistro,
      '-u',
      'root',
      '--',
      'docker',
      'exec',
      '-i',
      '-w',
      workDir,
      opts.containerName,
      '/opt/pi-env',
    ],
  });

  await connection.info(AbortSignal.timeout(25_000));

  const envs = new Map<string, ExecutionEnv>();
  const envAt = (folder = workDir): ExecutionEnv => {
    let env = envs.get(folder);
    if (!env) {
      env = new RemoteExecutionEnv({
        connection,
        id: `eval:${opts.taskId}`,
        cwd: folder,
      });
      envs.set(folder, env);
    }
    return env;
  };

  return {
    name: opts.containerName,
    image: opts.image,
    workDir,
    connection,
    envAt,
    closeConnection: () => {
      connection.close();
      envs.clear();
    },
  };
}

/**
 * Streams TB2 `tests/` into `/tests`, stages the pre-warmed `uv + Python 3.13 + pytest` cache
 * (grader-only, never exposed during Agent execution), and runs official `test.sh`.
 */
export async function gradeBenchmarkContainer(
  cfg: RemoteDockerConfig,
  opts: {
    containerName: string;
    taskDir: string;
    workDir: string;
    timeoutSec: number;
  },
): Promise<{ passed: boolean; reward: string; exitCode: number; output: string }> {
  const tarBuf = await new Promise<Buffer>((resolve, reject) => {
    const p = spawn('tar', ['-cf', '-', '-C', join(opts.taskDir, 'tests'), '.'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    const errs: Buffer[] = [];
    p.stdout.on('data', (c: Buffer) => chunks.push(c));
    p.stderr.on('data', (c: Buffer) => errs.push(c));
    p.on('error', reject);
    p.on('close', (c) => (c === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(Buffer.concat(errs).toString()))));
  });

  const copy = await runLocal(
    'ssh',
    [
      ...sshArgs(cfg.sshTarget),
      `wsl -d ${cfg.wslDistro} -u root -- docker exec -i ${opts.containerName} sh -c "mkdir -p /tests /logs/verifier && tar -xf - -C /tests && chmod +x /tests/test.sh"`,
    ],
    { stdin: tarBuf, timeoutMs: 60_000 },
  );
  if (copy.code !== 0) {
    throw new Error(`Failed to copy tests into ${opts.containerName}: ${copy.stderr}`);
  }

  const proxyExports = cfg.proxyUrl
    ? `export HTTP_PROXY="${cfg.proxyUrl}" HTTPS_PROXY="${cfg.proxyUrl}" http_proxy="${cfg.proxyUrl}" https_proxy="${cfg.proxyUrl}" NO_PROXY="${NO_PROXY_LIST}" no_proxy="${NO_PROXY_LIST}";`
    : '';

  const gradeScript = `
set -u
# Stage pre-warmed uv + Python 3.13 + pytest wheel cache directly from WSL2 disk (~0.3s)
if [ -x "${REMOTE_GRADER_CACHE}/bin/uv" ]; then
  docker exec -u root "${opts.containerName}" mkdir -p /root/.local/bin /root/.local/share/uv/python /root/.cache/uv >/dev/null 2>&1 || true
  docker cp "${REMOTE_GRADER_CACHE}/bin/." "${opts.containerName}:/root/.local/bin/" >/dev/null 2>&1 || true
  docker cp "${REMOTE_GRADER_CACHE}/python/." "${opts.containerName}:/root/.local/share/uv/python/" >/dev/null 2>&1 || true
  docker cp "${REMOTE_GRADER_CACHE}/uv-cache/." "${opts.containerName}:/root/.cache/uv/" >/dev/null 2>&1 || true
  # Skip only the redundant astral.sh uv downloader line when pre-warmed uv 0.9.5 is already staged;
  # every test assertion and test_outputs.py stays 100% untouched.
  # Uses stdin heredoc + single-quoted sed so $# is never shell-expanded.
  docker exec -i -u root "${opts.containerName}" sh -s <<'SEDEOF' >/dev/null 2>&1 || true
if [ -x /root/.local/bin/uv ] && [ -f /tests/test.sh ]; then
  sed -i -E 's#^[[:space:]]*curl[[:space:]].*astral\.sh/uv/.*sh[[:space:]]*$#echo "[superpi-eval] using pre-warmed uv 0.9.5"#' /tests/test.sh
fi
SEDEOF
fi

docker exec -w "${opts.workDir}" "${opts.containerName}" bash -lc '${proxyExports} export PATH="/root/.local/bin:$PATH" UV_CACHE_DIR="/root/.cache/uv" UV_PYTHON_INSTALL_DIR="/root/.local/share/uv/python" UV_INDEX_URL="${DOMESTIC_PYPI_INDEX}" UV_HTTP_TIMEOUT=300 UV_NO_PROGRESS=1 PIP_INDEX_URL="${DOMESTIC_PYPI_INDEX}" PIP_TRUSTED_HOST="mirrors.aliyun.com" PIP_DEFAULT_TIMEOUT=120 GIT_HTTP_VERSION=HTTP/1.1 GIT_HTTP_LOW_SPEED_LIMIT=0 GIT_HTTP_POSTBUFFER=524288000; bash /tests/test.sh' 2>&1
RC=$?
REWARD="$(docker exec "${opts.containerName}" sh -c 'cat /logs/verifier/reward.txt 2>/dev/null || true' | tr -d '[:space:]')"
echo ""
echo "__SUPERPI_GRADE_RC__=$RC"
echo "__SUPERPI_GRADE_REWARD__=$REWARD"
`;
  const res = await runWslScript(cfg, gradeScript, Math.max(120_000, opts.timeoutSec * 1000));
  const combined = `${res.stdout}\n${res.stderr}`.trim();
  const rcMatch = /__SUPERPI_GRADE_RC__=(\d+)/.exec(combined);
  const rewardMatch = /__SUPERPI_GRADE_REWARD__=([^\s]*)/.exec(combined);
  const exitCode = rcMatch ? Number(rcMatch[1]) : res.code;
  const reward = rewardMatch?.[1] ?? '';
  const passed = reward === '1' || (reward === '' && exitCode === 0);
  return { passed, reward: reward || (passed ? '1' : '0'), exitCode, output: combined };
}

export async function removeBenchmarkContainer(cfg: RemoteDockerConfig, containerName: string): Promise<void> {
  await runWslScript(cfg, `docker rm -f "${containerName}" >/dev/null 2>&1 || true`, 30_000).catch(() => {});
}
