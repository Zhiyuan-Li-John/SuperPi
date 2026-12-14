import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Connection } from '@earendil-works/pi-env';
import { DeviceHub, PEER_PATH, SYSTEMS } from './hub.ts';
import { type Identity, loadOrCreateIdentity } from './identity.ts';
import { zip } from './package.ts';
import { type Device, Devices } from './store.ts';

export type FleetOptions = {
  /** Data directory root (stores `devices/identity.pem` and `devices/devices.sqlite`). */
  root: string;
  /** Single-node identifier (default `'main'`). */
  pod?: string;
  /** WebSocket URL devices connect to, e.g. `ws://superpi-host:3080/device/connect` or `wss://...`. */
  url: string;
  /** Local loopback peer URL used by `superpi-device pipe`, e.g. `ws://127.0.0.1:3080/device/peer`. */
  peerUrl: string;
  /** Directory containing cross-compiled `superpi-device-<os>-<arch>[.exe]` binaries. */
  programs: string;
  report?: (error: unknown) => void;
  onStatus?: (event: { id: string; name: string; online: boolean; firstConnect: boolean }) => void;
};

export type Taken = { type: string; bytes: Buffer; name?: string };

export const INSTALL_PATH = '/device/install';

const VOID_SH =
  '#!/bin/sh\necho "这条安装命令已经失效：它只能用一次，24 小时内有效，页面上重新生成后旧的也会失效。请回到页面复制新的命令。" >&2\nexit 1\n';

const VOID_PS1 =
  'Write-Error "这条安装命令已经失效：它只能用一次，24 小时内有效，页面上重新生成后旧的也会失效。请回到页面复制新的命令。"\r\nexit 1\r\n';

export class Fleet {
  readonly store: Devices;
  readonly hub: DeviceHub;
  readonly #identity: Identity;
  readonly #options: FleetOptions;
  readonly #page: string;

  constructor(options: FleetOptions) {
    const url = new URL(options.url);
    if (!/^wss?:$/.test(url.protocol)) {
      throw new Error(`Devices connect to a ws:// or wss:// URL, not ${options.url}`);
    }
    const dir = join(options.root, 'devices');
    this.#identity = loadOrCreateIdentity(dir);
    this.#options = options;
    this.#page = `${url.protocol === 'wss:' ? 'https' : 'http'}://${url.host}`;
    this.store = Devices.open(join(dir, 'devices.sqlite'));
    this.hub = new DeviceHub({
      store: this.store,
      identity: this.#identity,
      pod: options.pod ?? 'main',
      ...(options.report ? { report: options.report } : {}),
      ...(options.onStatus ? { onStatus: options.onStatus } : {}),
    });
  }

  close(): void {
    this.hub.close();
    this.store.close();
  }

  #program(system: string): string {
    return join(this.#options.programs, `superpi-device-${system}${system.startsWith('windows') ? '.exe' : ''}`);
  }

  systems(): string[] {
    return SYSTEMS.filter((system) => existsSync(this.#program(system)));
  }

  /**
   * Opens a `pi-env` Connection to the remote device by spawning the local `superpi-device pipe`
   * process pointed at our loopback `PEER_PATH`.
   */
  connection(id: string): Connection {
    return new Connection({
      command: async () => {
        const device = this.store.find(id);
        if (!device?.pod) throw new Error(device ? `Device ${device.name} is not connected` : 'The device was removed');
        const localSys = `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;
        const program = this.#program(localSys);
        if (!existsSync(program)) {
          throw new Error(`Device pipe binary missing for control plane (${localSys}): ${program}`);
        }
        return [
          program,
          'pipe',
          '--server',
          this.#options.peerUrl || `ws://127.0.0.1:3080${PEER_PATH}`,
          '--identity',
          this.#identity.file,
          '--pin',
          this.#identity.fingerprint,
          '--device',
          id,
        ];
      },
    });
  }

  /** Issues a 24h single-use install base URL (`http(s)://<host>/device/install/<code>`). */
  offer(device: Device): { baseUrl: string; unixCommand: string; windowsCommand: string; windowsZipUrl: string } {
    const code = this.store.issue(device.id);
    const baseUrl = `${this.#page}${INSTALL_PATH}/${code}`;
    return {
      baseUrl,
      unixCommand: `curl -fsSL ${baseUrl} | sh`,
      windowsCommand: `irm ${baseUrl}/install.ps1 | iex`,
      windowsZipUrl: `${baseUrl}/windows.zip`,
    };
  }

  /**
   * Serves installer assets under `/device/install/<code>`:
   * - `<code>`: macOS / Linux shell installer (`curl ... | sh`)
   * - `<code>/install.ps1`: Windows PowerShell one-line installer (`irm ... | iex`)
   * - `<code>/windows.zip`: Windows fallback ZIP installer (`install.cmd` + `.exe` + `device.json`)
   * - `<code>/device.json`: device bootstrap settings JSON
   * - `<code>/<os>-<arch>`: platform binary (macOS, Linux, AND Windows!)
   */
  taken(path: string): Taken | undefined {
    const [, code, what] = new RegExp(`^${INSTALL_PATH}/([\\w-]{20,64})(?:/([\\w.-]{1,40}))?$`).exec(path) ?? [];
    if (!code) return undefined;
    const device = this.store.offered(code);
    if (!device) {
      if (what === undefined) return { type: 'text/x-shellscript; charset=utf-8', bytes: Buffer.from(VOID_SH) };
      if (what === 'install.ps1') return { type: 'text/plain; charset=utf-8', bytes: Buffer.from(VOID_PS1) };
      return undefined;
    }
    const settings = Buffer.from(
      `${JSON.stringify(
        {
          server: this.#options.url,
          pin: this.#identity.fingerprint,
          device: device.id,
          code,
          name: device.name,
          ...(device.folder ? { folder: device.folder } : {}),
        },
        null,
        2,
      )}\n`,
    );
    const base = `${this.#page}${INSTALL_PATH}/${code}`;
    if (what === undefined) {
      return { type: 'text/x-shellscript; charset=utf-8', bytes: Buffer.from(unixScript(base, settings.toString())) };
    }
    if (what === 'install.ps1') {
      return { type: 'text/plain; charset=utf-8', bytes: Buffer.from(windowsPs1Script(base, settings.toString())) };
    }
    if (what === 'device.json') {
      return { type: 'application/json; charset=utf-8', bytes: settings };
    }
    if (what === 'windows.zip') {
      const folder = `superpi-device-${device.name}`;
      const built = this.systems().filter((s) => s.startsWith('windows'));
      if (!built.length) return undefined;
      return {
        type: 'application/zip',
        name: `${folder}.zip`,
        bytes: zip(
          [
            ...built.map((s) => ({
              path: `${folder}/superpi-device-${s.slice('windows-'.length)}.exe`,
              bytes: readFileSync(this.#program(s)),
              program: true,
            })),
            { path: `${folder}/device.json`, bytes: settings },
            { path: `${folder}/install.cmd`, bytes: Buffer.from(INSTALL_CMD) },
          ],
          Date.now(),
        ),
      };
    }
    if (this.systems().includes(what)) {
      return { type: 'application/octet-stream', bytes: readFileSync(this.#program(what)) };
    }
    return undefined;
  }
}

const unixScript = (from: string, settings: string): string => `#!/bin/sh
main() {
  set -e
  case "$(uname -s)" in Linux) os=linux ;; Darwin) os=darwin ;; *) echo "这个系统（$(uname -s)）还不支持" >&2; exit 1 ;; esac
  case "$(uname -m)" in x86_64 | amd64) arch=x64 ;; arm64 | aarch64) arch=arm64 ;; *) echo "这种处理器（$(uname -m)）还不支持" >&2; exit 1 ;; esac
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  echo "正在下载连接程序（$os-$arch）…"
  if command -v curl >/dev/null 2>&1; then curl -fsSL "${from}/$os-$arch" -o "$dir/superpi-device"; else wget -qO "$dir/superpi-device" "${from}/$os-$arch"; fi
  chmod 755 "$dir/superpi-device"
  cat > "$dir/device.json" <<'SETTINGS'
${settings}SETTINGS
  "$dir/superpi-device" install
}
main
`;

/** One-line Windows PowerShell installer (`irm <base>/install.ps1 | iex`). */
const windowsPs1Script = (from: string, settings: string): string => `$ErrorActionPreference = 'Stop'
$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
$dir = Join-Path ([System.IO.Path]::GetTempPath()) ("superpi-device-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $dir -Force | Out-Null
try {
  Write-Host "正在下载连接程序（windows-$arch）…"
  $exe = Join-Path $dir "superpi-device.exe"
  Invoke-WebRequest -UseBasicParsing -Uri "${from}/windows-$arch" -OutFile $exe
  $cfg = Join-Path $dir "device.json"
  @'
${settings.trimEnd()}
'@ | Set-Content -Path $cfg -Encoding UTF8
  & $exe install --config $cfg
} finally {
  Remove-Item -Path $dir -Recurse -Force -ErrorAction SilentlyContinue
}
`;

const INSTALL_CMD = [
  '@echo off',
  'setlocal',
  'cd /d "%~dp0"',
  'set "arch=x64"',
  'if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "arch=arm64"',
  'if /i "%PROCESSOR_ARCHITEW6432%"=="ARM64" set "arch=arm64"',
  'copy /y "superpi-device-%arch%.exe" "superpi-device.exe" >nul',
  '"superpi-device.exe" install',
  'pause',
  '',
].join('\r\n');
