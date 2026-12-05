# SuperPi

Minimalist, single-user personal SuperAgent built in TypeScript on **Pi v1.8.0** (`@earendil-works/pi-durable`, `@earendil-works/pi-env`, `@earendil-works/pi-ai`, `@earendil-works/pi-mcp`).

## Architecture

- **7×24 Control Plane (Brain)**: Runs on a lightweight cloud VM or local host. Hosts the single conversational **Router**, **Pi Durable** task workers (`SQLite` event-sourced harnesses), personal long-term **Memory**, **SafetyPolicy** (daily USD budget cap + dangerous command guard), **Web Control Panel** (SSE + Owner Token auth), and cloud-side **DeepSeek Tools** (`web_search`, `web_fetch`, `ocr`).
- **Remote Execution Node (Hands)**: Connects over private SSH (e.g., Tailscale) via `@earendil-works/pi-env@1.8.0` (`sshConnection` + official Rust daemon) for native `read` / `write` / `edit` / `bash` execution and persistent browser automation via `@earendil-works/pi-mcp@1.8.0` + `@playwright/mcp`.
- **Zero-Key Edge**: LLM API keys stay strictly on the Control Plane; the Execution Node holds zero cloud credentials.

See [`docs/003-architecture.md`](docs/003-architecture.md) for the full design.

## Quick Start (Local Mode)

Requirements: **Node.js >= 22.19.0** (native TypeScript execution + `node:sqlite`).

```bash
npm install --ignore-scripts
export OPENAI_API_KEY="..."       # or DEEPSEEK_API_KEY
export DEEPSEEK_API_KEY="..."
export PI_ENV_MODE=local
export SUPERPI_NO_AUTH=1          # loopback-only dev convenience
npm start
```

Open `http://127.0.0.1:3080` in your browser.

## Remote Control Plane + Execution Node (`ssh` Mode)

```bash
export APP_ENV=production
export HOST=100.x.y.z             # private Tailscale / WireGuard IP (never 0.0.0.0)
export PORT=3080
export PI_ENV_MODE=ssh
export PI_ENV_HOST=my-exec-node
export PI_ENV_USER=myuser
export PI_ENV_WORKDIR=~/SuperPi-work
export PI_ENV_BROWSER_DIR=~/.local/share/superpi/browser
npm start
```

On first boot (without `OWNER_TOKEN` set), SuperPi generates a random Owner Token at `$SUPERPI_DATA_DIR/owner-token.txt` (`0600`) to unlock the Web Control Panel.

## Development

```bash
npm run check   # TypeScript type-check (tsc --noEmit)
npm test        # Vitest unit tests
```
