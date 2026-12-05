# 002 Topology & Execution Environment

- **Control Plane (Cloud VM, 7x24):**
  - Runs the single Node.js (>= 22.19) SuperPi process under `systemd`.
  - Listens only on loopback / Tailscale private network (no public internet exposure).
  - Holds OpenAI & DeepSeek API keys in memory (`tmpfs`), SQLite state (`engine.sqlite`, `memory.sqlite`, per-session `pi-durable` DBs), and cloud HTTP tools (`web_search`, `web_fetch`, `ocr`, `pi-images`).
  - Never runs user shell commands or Docker containers.
- **Execution Node (Personal Mac / Linux over Tailscale):**
  - Connected lazily from the control plane via `@earendil-works/pi-env@1.8.0` `sshConnection`.
  - Runs `read`, `write`, `edit`, `bash` natively in your configured workspace, OrbStack/Docker containers on demand, and **Playwright MCP** (`@playwright/mcp`) over `pi-env` `openProcess()` + `@earendil-works/pi-mcp` `PipeTransport`.
  - Holds persistent browser profiles locally outside Git and **zero** cloud LLM API keys.
