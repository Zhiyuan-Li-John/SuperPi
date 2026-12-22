import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Connection } from '@earendil-works/pi-env'
import { DeviceHub, SYSTEMS } from './hub.ts'
import { type Identity, identity } from './identity.ts'
import { zip } from './package.ts'
import { type Device, Devices } from './store.ts'

export type FleetOptions = {
  /** The data directory the pods share: the devices and the service's identity are kept in it. */
  root: string
  /** This pod's name. */
  pod: string
  /** Where a device reaches the service: a `wss://` or `ws://` URL of DEVICE_PATH, which what is installed there is told. */
  url: string
  /** Where a pod, this one too, answers the pods' requests for a daemon on a device: a `ws://` URL of PEER_PATH. */
  peer: (pod: string) => string
  /** The directory with the device's program for each system, as device/build.sh makes them. */
  programs: string
  report?: (error: unknown) => void
}

/** Something a machine takes from the service to become a device: what it is, and under which name it is kept there. */
export type Taken = { type: string; bytes: Buffer; name?: string }

/** Where on the page's port a machine takes what makes it a device, each under the code that was made for it. */
export const INSTALL_PATH = '/device/install'

/** What the script says, and ends on, when its code is no longer good: a machine was bound with it, a newer one was made, or a day went by. */
const VOID = '#!/bin/sh\necho "这条安装命令已经失效：它只能用一次，24 小时内有效，页面上重新生成后旧的也会失效。请回到页面复制新的命令。" >&2\nexit 1\n'
const VOID_PS1 = 'Write-Error "这条安装命令已经失效：它只能用一次，24 小时内有效，页面上重新生成后旧的也会失效。请回到页面复制新的命令。"\r\nexit 1\r\n'

/**
 * A deployment's devices as a pod has them: the list its pods share, where devices connect here, what a machine takes
 * to become one, and the way from any pod to a daemon on a device, whichever pod holds its connection.
 */
export class Fleet {
  readonly store: Devices
  readonly hub: DeviceHub
  readonly #identity: Identity
  readonly #options: FleetOptions
  /** The page's address as a machine reaches it: where devices connect, asked as a page is. */
  readonly #page: string

  constructor(options: FleetOptions) {
    const url = new URL(options.url)
    if (!/^wss?:$/.test(url.protocol)) throw new Error(`Devices connect to a ws:// or wss:// URL, not ${options.url}`)
    const dir = join(options.root, 'devices')
    this.#identity = identity(dir)
    this.#options = options
    this.#page = `${url.protocol === 'wss:' ? 'https' : 'http'}://${url.host}`
    this.store = Devices.open(join(dir, 'devices.sqlite'))
    this.hub = new DeviceHub({ store: this.store, identity: this.#identity, pod: options.pod, ...(options.report ? { report: options.report } : {}) })
  }

  close(): void {
    this.hub.close()
    this.store.close()
  }

  #program(system: string): string {
    return join(this.#options.programs, `superpi-device-${system}${system.startsWith('windows') ? '.exe' : ''}`)
  }

  /** The systems a machine can be made a device on: those the device's program was built for. */
  systems(): string[] {
    return SYSTEMS.filter((system) => existsSync(this.#program(system)))
  }

  /**
   * A connection to pi-env's daemon on the device, as pi-env has one to a machine over ssh: in place of ssh it starts
   * the device's program as a pipe to the pod that holds the device's connection, looked up at every start, since a
   * device that connects again may reach another pod.
   */
  connection(id: string): Connection {
    return new Connection({ command: async () => {
      const device = this.store.find(id)
      if (!device?.pod) throw new Error(device ? `Device ${device.name} is not connected` : 'The device was removed')
      const program = this.#program(`${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`)
      if (!existsSync(program)) throw new Error(`The device program is not built for this system: ${program}`)
      return [program, 'pipe', '--server', this.#options.peer(device.pod), '--identity', this.#identity.file, '--pin', this.#identity.fingerprint, '--device', id]
    } })
  }

  /**
   * Where a machine takes what makes it the device: an address of the page's port with a fresh code in it, which binds
   * the first machine that connects with it and no second; the code before it is void. Asked as it stands, it answers
   * the script that installs the program on macOS and Linux; with `/windows.zip` after it, the package for Windows.
   */
  offer(device: Device): string {
    return `${this.#page}${INSTALL_PATH}/${this.store.issue(device.id)}`
  }

  /**
   * What is asked for under INSTALL_PATH: the script; or after the code the program for a system (`/linux-x64`), the
   * settings that go beside it (`/device.json`), or the package for Windows, each for the device its code was made
   * for. Nothing for a path that is none of them, and for a code that is no longer good; but the script then says so,
   * to whoever ran it.
   */
  taken(path: string): Taken | undefined {
    const [, code, what] = new RegExp(`^${INSTALL_PATH}/([\\w-]{20,64})(?:/([\\w.-]{1,40}))?$`).exec(path) ?? []
    if (!code) return undefined
    const device = this.store.offered(code)
    if (!device) {
      if (what === undefined) return { type: 'text/x-shellscript; charset=utf-8', bytes: Buffer.from(VOID) }
      if (what === 'install.ps1') return { type: 'text/plain; charset=utf-8', bytes: Buffer.from(VOID_PS1) }
      return undefined
    }
    const settings = Buffer.from(`${JSON.stringify({ server: this.#options.url, pin: this.#identity.fingerprint, device: device.id, code, name: device.name,
      // A machine that takes the device over starts where its work was.
      ...(device.folder ? { folder: device.folder } : {}) }, null, 2)}\n`)
    if (what === undefined) return { type: 'text/x-shellscript; charset=utf-8', bytes: Buffer.from(script(`${this.#page}${INSTALL_PATH}/${code}`, settings.toString())) }
    if (what === 'install.ps1') return { type: 'text/plain; charset=utf-8', bytes: Buffer.from(ps1Script(`${this.#page}${INSTALL_PATH}/${code}`, settings.toString())) }
    if (what === 'device.json') return { type: 'application/json', bytes: settings }
    if (what === 'windows.zip') {
      const folder = `superpi-device-${device.name}`, built = this.systems().filter((system) => system.startsWith('windows'))
      if (!built.length) return undefined
      return { type: 'application/zip', name: `${folder}.zip`, bytes: zip([
        ...built.map((system) => ({ path: `${folder}/superpi-device-${system.slice('windows-'.length)}.exe`, bytes: readFileSync(this.#program(system)), program: true })),
        { path: `${folder}/device.json`, bytes: settings }, { path: `${folder}/install.cmd`, bytes: Buffer.from(INSTALL_CMD) }], Date.now()) }
    }
    return this.systems().includes(what) ? { type: 'application/octet-stream', bytes: readFileSync(this.#program(what)) } : undefined
  }
}

/**
 * The script a machine with macOS or Linux runs to become a device, as `curl … | sh` gives it to a shell: it takes the
 * program for the machine's own system from `from`, with curl or with wget, puts the settings beside it, and has the program install itself.
 * All of it is one function, called on the last line: a script that arrived in part does nothing.
 */
const script = (from: string, settings: string): string => `#!/bin/sh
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
`

/** One-line Windows PowerShell installer (`irm <from>/install.ps1 | iex`). */
const ps1Script = (from: string, settings: string): string => `$ErrorActionPreference = 'Stop'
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
`

/** What installs the package under Windows: the program for the machine's processor, under the one name it is known by once installed. */
const INSTALL_CMD = ['@echo off', 'setlocal', 'cd /d "%~dp0"', 'set "arch=x64"', 'if /i "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "arch=arm64"', 'if /i "%PROCESSOR_ARCHITEW6432%"=="ARM64" set "arch=arm64"',
  'copy /y "superpi-device-%arch%.exe" "superpi-device.exe" >nul', '"superpi-device.exe" install', 'pause', ''].join('\r\n')
