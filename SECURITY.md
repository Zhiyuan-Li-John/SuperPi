# SuperPi Security & Secret Management Architecture

> **Repository Visibility:** Public (`Zhiyuan-Li-John/SuperPi`)
> **Core Rule:** Zero real secrets, real server IPs, cookies, browser profiles, or SQLite databases may ever live inside this Git repository.

---

## 1. Three-Node Architecture & Trust Boundaries

| Node | Role | Components | Secrets Access |
| :--- | :--- | :--- | :--- |
| **GCP VM (`personal-agent`, `us-west1-b`)** | 7x24 Control Plane (Brain) | `pi-durable`, SQLite checkpoints, scheduler, LLM API calls | **GCP Secret Manager** via least-privilege SA `superpi-vm-sa` (**read-only** on `superpi-prod-core` & `superpi-prod-browser` ONLY; denied `superpi-dev`) |
| **M1 Mac mini (8 GB / 500 GB SSD)** | Execution Node (Hands) | `pi-env`, OrbStack (Docker), browser automation (Chromium/Playwright) | **Zero GCP credentials, zero LLM API keys.** Persistent browser profiles live outside Git in `~/.local/share/superpi/browser/` (`0700` + FileVault). Any site password is dispatched on-demand from GCP control plane over Tailscale into memory. |
| **Current Dev Mac** | Development & Local Testing | Code editing, unit tests, Git push | **GCP Secret Manager** via `gcloud` ADC (**no static JSON keys**), reading `superpi-dev` into memory only. |

---

## 2. GCP Secret Manager Organization ($0/month Always Free)

GCP Secret Manager Always Free tier includes **6 active secret versions** (`Enabled` + `Disabled`) and **10,000 access operations/month**.

To stay permanently within the free tier, secrets are grouped into **3 bundles**:

1. **`superpi-prod-core`** — Production LLM API keys, notification bot tokens, control-plane settings (readable ONLY by `superpi-vm-sa`).
2. **`superpi-prod-browser`** — Browser automation credentials or state encryption key (readable ONLY by `superpi-vm-sa`, dispatched to Mac mini on demand).
3. **`superpi-dev`** — Local testing keys and `DRY_RUN=true` flags (NOT readable by `superpi-vm-sa`; accessed by Dev Mac via `gcloud` ADC).

### Updating a Secret (Keep Active Versions <= 6)
Whenever you add a new version to any secret:
1. Add the new version (via GCP Console or `gcloud secrets versions add <name> --data-file=-`).
2. **Immediately destroy the previous version** (`gcloud secrets versions destroy <old_version> --secret=<name>`). Destroyed versions do not count toward the 6-version free quota.

---

## 3. Physical Directory Isolation (Out-of-Repo)

- **GCP VM (`personal-agent`)**
  - Git code: `~/SuperPi`
  - Persistent state (SQLite / logs): `/srv/superpi/data/` (`chmod 700`)
  - Diskless runtime secrets (`tmpfs` RAM-only): `/run/superpi/` (`chmod 700`, auto-created via `/etc/tmpfiles.d/superpi.conf`)
- **M1 Mac mini (`pi-env`)**
  - Git code (read-only HTTPS clone): `~/SuperPi`
  - Browser profiles & sandbox workspace: `~/.local/share/superpi/{browser,workspace,logs}` (`chmod 700`, FileVault recommended)
- **Dev Mac**
  - Git code: `~/Documents/SuperPi`
  - Local test state: `~/.local/share/superpi/` (`chmod 700`)

---

## 4. Network & Sandbox Hardening

### 4.1 Tailscale Unidirectional ACL Template
In the Tailscale Admin Console (**Access Controls**), restrict traffic so the control plane can dispatch work to execution nodes, while execution nodes **cannot** initiate connections back to the control plane or Dev Mac:

```json
{
  "tagOwners": {
    "tag:control-plane": ["autogroup:admin"],
    "tag:exec-node": ["autogroup:admin"]
  },
  "acls": [
    {
      "action": "accept",
      "src": ["autogroup:member"],
      "dst": ["tag:control-plane:*", "tag:exec-node:*"]
    },
    {
      "action": "accept",
      "src": ["tag:control-plane"],
      "dst": ["tag:exec-node:22", "tag:exec-node:8000-8999"]
    }
  ]
}
```

### 4.2 Block GCP Metadata Server from Containers
If Docker containers are ever run on the GCP VM (`personal-agent`), run `sudo ./scripts/block-gcp-metadata-docker.sh` so containers can **never** reach `169.254.169.254` to steal the VM Service Account token.

---

## 5. Multi-Layer Leak Prevention

1. **Physical Isolation:** Secrets live in GCP Secret Manager + RAM (`tmpfs`); state lives outside Git.
2. **Strict `.gitignore`:** Blocks `.env*`, keys, certificates, cookies, browser profiles, SQLite DBs, and logs.
3. **Local Pre-Commit Hook (`gitleaks`):** Runs `.gitleaks.toml` before every `git commit` to reject API keys, private key headers, and hardcoded IPs.
4. **GitHub Remote Protection:** Both **Secret scanning** and **Push protection** are enabled on `Zhiyuan-Li-John/SuperPi`.
