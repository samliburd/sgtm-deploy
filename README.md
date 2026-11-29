# sGTM Self-Hosted Deployment Bootstrap

Unattended & interactive Debian/Ubuntu deployment toolkit (`./bootstrap.sh`) for self-hosted **Server-Side Google Tag Manager (sGTM)** containers behind Host Nginx, Let's Encrypt (`certbot`), UFW, and an optional SQLite + TLS MITM **Logs Viewer** (`logs-viewer`).

---

## Prerequisites

- A fresh **Debian** or **Ubuntu** VPS with `sudo` access (`apt-get`, `systemd`, `ufw`).
- Your domain(s) managed in Cloudflare (or standard DNS).
- Base64 `CONTAINER_CONFIG` strings from **GTM Server Container -> Admin -> Container Settings -> Manually provision tagging server**.

---

## Option A: Stape-Style Drop-In Config (Recommended)

Drop in `sgtm-deploy.json` and let the server provision everything unattended in the background:

```bash
git clone git@github.com:samliburd/sgtm-deploy.git ~/sgtm-deploy
cd ~/sgtm-deploy
cp sgtm-deploy.example.json sgtm-deploy.json
# Edit sgtm-deploy.json with your domains, CONTAINER_CONFIG, and email
./bootstrap.sh --apply
```

What `--apply` does automatically:
1. Installs Docker, Nginx, Certbot, UFW, optional 2 GB swap, and Node.js 24 (if `logsViewer.enabled` is true).
2. Generates `docker-compose.yml` (`/opt/sgtm/docker-compose.yml`), `sgtm` (`~/.local/bin/sgtm`), `sync-nginx`, `logs-viewer/servers.json`, `sgtm-logs-viewer.service`, UFW rules, and HTTP Nginx vhosts, and starts all containers.
3. Checks DNS for every domain:
   - Any domain already pointing to the VPS gets Certbot TLS + HTTPS Nginx immediately.
   - Any domain still waiting on client DNS gets a lightweight **`sgtm-deploy-ssl.timer`** (checks every 60s and auto-disables once all SSL certs are issued — or run `./bootstrap.sh --ssl` manually anytime).
4. Saves ready-to-send client DNS/Cloudflare/GTM guides and website snippets in `./instructions/`.

Re-running `./bootstrap.sh --apply` after editing `sgtm-deploy.json` (e.g. adding another server) updates everything idempotently.

---

## Option B: Interactive 9-Stage Wizard

```bash
./bootstrap.sh
```

- Walks you step-by-step through all 9 stages, saving progress in `.env` (`COMPLETED_STAGE`) so you can exit and resume right where you left off.
- Useful flags:
  - `./bootstrap.sh --fresh` — ignore saved progress and restart at Stage 1
  - `./bootstrap.sh --base-port 8300 --local-only` — isolated side-by-side testing on a host that already runs sGTM on `:8080`
  - `./bootstrap.sh --ssl` — run Certbot + HTTPS Nginx cutover for newly propagated domains

---

## Port Allocation & Architecture

For each server `i = 0, 1, 2, ...` (`BASE_PORT` defaults to `8080`):

| Component | Bind Address & Port | Role |
| :--- | :--- | :--- |
| Tagging container (`sgtm-<slug>`) | `127.0.0.1:(BASE_PORT + 2*i)` | Production `gtm-cloud-image:stable` container |
| Preview container (`sgtm-<slug>-preview`) | `127.0.0.1:(BASE_PORT + 1 + 2*i)` | Paired preview server (`RUN_AS_PREVIEW_SERVER=true`) |
| Incoming tap (`logs-viewer`) | `127.0.0.1:(8100 + i)` | Loopback tap between Nginx and `sgtm-<slug>` (when Log UI is enabled) |
| Outgoing MITM proxy (`logs-viewer`) | `172.18.0.1:(8200 + i)` | Docker-bridge TLS MITM proxy (`HTTPS_PROXY`) for vendor API capture |
| Logs Viewer Web UI (`logs-viewer`) | `127.0.0.1:8090` (configurable) | Browser UI, SQLite WAL store (`data/logs.db`), and SSE `/api/stream` |

---

## Day-2 Operations

```bash
sgtm status                         # Container status & ports
sgtm test                           # Local & public /healthy + /gtm/debug checks
sgtm update                         # Pull latest gtm-cloud-image:stable & recreate
sgtm logs                           # Tail container logs

./bootstrap.sh --ssl                # Manually trigger deferred Certbot/HTTPS cutover
./sync-nginx --dry-run              # Preview Nginx diffs before applying
./sync-nginx --reload               # Install Nginx changes, test, and reload
sudo systemctl status sgtm-logs-viewer
```
