# 001 Domain Model

- **Message (Timeline):** Single unified conversation stream between you and the Router (plus inline Ticket status cards and approval prompts).
- **Ticket (Session):** One concrete unit of background work owned by a durable **Worker** (`pi-durable` Harness backed by its own SQLite file). Lifecycle: `queued` -> `working` -> `waiting_human` | `completed` | `failed` | `stopped`.
- **Project:** Optional long-running container grouping a shared workspace directory on the execution node, a living project brief (`document.md`), a rolling progress summary, and related Tickets linked by `parentIds`.
- **Memory:** Two-stage Codex-style long-term memory stored in SQLite:
  - Per-ticket structured `record` + one-line `summary` extracted when a Ticket rests.
  - Persistent personal `profile` continuously merged from task observations and explicit `note` requests.
- **Machine:** An execution environment reachable over `@earendil-works/pi-env` (`sshConnection` or local `NodeExecutionEnv` during local dev).
