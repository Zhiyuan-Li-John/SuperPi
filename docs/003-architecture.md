# 003 Architecture

```text
Web Panel (Tailscale / Localhost, SSE + REST + Owner Token)
        │
        ▼
  src/index.ts (HTTP Server + Runtime Lifecycle)
        │
   ┌────┴────────────────────────────────────────┐
   ▼                                             ▼
src/app/router/ (Single Entry Router)     src/core/ (SQLite Store + Engine + Watchdog)
   │  • Direct answer                            │  • Tickets, Projects, Messages, Cost Cap
   │  • Spawn/Attach/Stop Ticket                 │  • Memory (memorize -> consolidate -> search)
   │  • Surface human_action                     ▼
   ▼                                      src/app/worker/ (Per-Ticket pi-durable Harness)
                                                 │
                      ┌──────────────────────────┼──────────────────────────┐
                      ▼                          ▼                          ▼
             src/app/llm/               src/app/tools/               src/env/ (pi-env 1.8.0)
         (OpenAI + DeepSeek)     (DeepSeek search/fetch/ocr      (SSH -> Mac mini daemon
                                  + Playwright MCP via Pipe)      + local fallback for dev)
```
