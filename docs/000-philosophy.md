# 000 Philosophy

SuperPi is a minimalist, single-user personal SuperAgent designed around four principles:

1. **Single Conversation, Low Attention Cost:** You talk to one always-on assistant (**Router**). Routine work runs asynchronously in background **Tickets**; you are interrupted only for final results or concrete decisions (`human_action`).
2. **Brain-Hands Physical Separation:** The 7x24 **Control Plane** (cloud VM) holds API keys, durable state, and model orchestration. Heavy file, shell, container, and browser automation work executes on your personal **Execution Node** (e.g., Apple Silicon Mac) via `@earendil-works/pi-env` over a private Tailscale network.
3. **Zero-Disk Secrets:** Real API keys never enter Git and never live on execution nodes. Cloud HTTP tools (`web_search`, `web_fetch`, `ocr`) run on the control plane and read remote files through `pi-env` when needed.
4. **Minimalist & Durable:** Built directly on `@earendil-works/pi-durable@1.8.0`, `@earendil-works/pi-env@1.8.0`, and `@earendil-works/pi-mcp@1.8.0` with zero multi-tenant bloat, zero external databases beyond SQLite, and crash-resumable checkpoints.
