# sGTM Self-Hosted Deployment Bootstrap

Interactive Debian/Ubuntu setup wizard (`./bootstrap.sh`) for self-hosted **Server-Side Google Tag Manager (sGTM)** containers behind Host Nginx, Let's Encrypt (`certbot`), UFW, and an optional SQLite + TLS MITM **Logs Viewer** (`logs-viewer`).

---

## Prerequisites

- A fresh **Debian** or **Ubuntu** VPS with `sudo` access (`apt-get`, `systemd`, `ufw`).
- Your domain(s) managed in Cloudflare (or standard DNS) pointing to the VPS.
- Base64 `CONTAINER_CONFIG` strings from **GTM Server Container -> Admin -> Container Settings -> Manually provision tagging server**.

---

## Quick Start

```bash
git clone git@github.com:samliburd/sgtm-deploy.git ~/sgtm-deploy
cd ~/sgtm-deploy
./bootstrap.sh
```

> Re-running `./bootstrap.sh` detects your last completed stage (`COMPLETED_STAGE` in `.env`) and offers to **resume right where you left off** (keeping saved values), or pass `./bootstrap.sh --fresh` (or `--restart`) to start over from Stage 1.

---

## The 9 Wizard Stages

| Stage | What It Does |
| :--- | :--- |
| **1. Preflight & Host Dependencies** | Verifies `apt-get`, records `APP_USER` & `VPS_IP`, installs Docker + Compose plugin, Nginx, Certbot (`python3-certbot-nginx`), OpenSSL, UFW, `apache2-utils`, and offers a 2 GB `/swapfile`. |
| **2. Optional Agentic Skills, MCPs & Cloudflare Automation** | Optionally installs `cloudflare/skills` (`npx skills add`), registers `cloudflare-api` + `google-tag-manager` MCP servers in `~/.gemini/config/mcp_config.json`, and accepts an optional `CF_API_TOKEN` to automate Cloudflare DNS & SSL settings. |
| **3. Configure sGTM Tagging Servers (Loop)** | Loops to add 1 or more servers (`slug`, tagging domain, optional preview domain, `CONTAINER_CONFIG`, Cloudflare proxy flag, optional Web GTM ID & custom tag serving path). |
| **4. Optional Log Viewer UI (`logs-viewer`)** | Installs Node.js 24 LTS (if needed), generates `logs-viewer/servers.json`, builds `logs-viewer`, initializes the MITM CA (`--init-ca`), and configures **Cloudflare Access + Authenticated Origin Pulls** or **Nginx Basic Auth**. |
| **5. Cloudflare DNS Setup (Before Certbot)** | Creates/updates DNS `A` records as **DNS only (grey cloud / unproxied)** automatically via `CF_API_TOKEN` (or guides you in the Cloudflare dashboard) so Certbot HTTP-01 validation succeeds cleanly. |
| **6. Generate Configs & Initial HTTP Nginx** | Writes `docker-compose.yml` (symlinked at `/opt/sgtm/docker-compose.yml`), `sgtm` CLI (symlinked at `~/.local/bin/sgtm`), `sync-nginx`, `nginx/conf.d/*` (`cloudflare.conf`, `default-reject.conf`), and initial port-80 vhosts linked into `/etc/nginx/sites-enabled/`. |
| **7. Run Certbot & Upgrade Nginx to HTTPS** | Runs `certbot --nginx` for every configured domain, upgrades Nginx vhosts to HTTPS (`http2 on`, SSE buffering disabled, `$http_cf_connecting_ip` when proxied, Origin Pulls or Basic Auth), and reloads via `./sync-nginx --reload`. |
| **8. Systemd, UFW Firewall, & Start Containers** | Installs and starts `sgtm-logs-viewer.service` (if enabled), configures UFW (`OpenSSH`, `80/tcp`, `443/tcp`, `172.18.0.0/16` -> MITM ports), and runs `sgtm start` + `sgtm test`. |
| **9. Cloudflare Cutover & Save Guides** | Switches proxied `A` records to **Proxied (orange cloud)**, sets zone SSL/TLS to **Full (strict)** + **Authenticated Origin Pulls** (when `CF_API_TOKEN` is set), and writes & prints ready-to-use files in `./instructions/`. |

---

## Port Allocation & Architecture

For each server `i = 0, 1, 2, ...` added in Stage 3:

| Component | Bind Address & Port | Role |
| :--- | :--- | :--- |
| Tagging container (`sgtm-<slug>`) | `127.0.0.1:(8080 + 2*i)` | Production `gtm-cloud-image:stable` container |
| Preview container (`sgtm-<slug>-preview`) | `127.0.0.1:(8081 + 2*i)` | Paired preview server (`RUN_AS_PREVIEW_SERVER=true`) |
| Incoming tap (`logs-viewer`) | `127.0.0.1:(8100 + i)` | Loopback tap between Nginx and `sgtm-<slug>` (when Log UI is enabled) |
| Outgoing MITM proxy (`logs-viewer`) | `172.18.0.1:(8200 + i)` | Docker-bridge TLS MITM proxy (`HTTPS_PROXY`) for vendor API capture |
| Logs Viewer Web UI (`logs-viewer`) | `127.0.0.1:8090` (configurable) | Browser UI, SQLite WAL store (`data/logs.db`), and SSE `/api/stream` |

---

## Generated Files & Guides

All host-specific outputs are gitignored and generated in `~/sgtm-deploy/`:

- `docker-compose.yml` (symlinked at `/opt/sgtm/docker-compose.yml`)
- `sgtm` (symlinked at `~/.local/bin/sgtm`) & `sync-nginx`
- `nginx/sites-available/*` (synced to `/etc/nginx/sites-available/` & `sites-enabled/`)
- `logs-viewer/servers.json` (when Log UI is enabled)
- `instructions/`:
  - `gtm-website-snippets.md` — `<head>` & `<body>` GTM tags + `server_container_url` per site
  - `cloudflare-setup.md` — Cloudflare DNS, **Full (strict)**, **Authenticated Origin Pulls**, & **Zero Trust Access** steps
  - `gtm-server-container-checklist.md` — GTM Server container URL settings & CLI reference
  - `agent-automation.md` — AI agent prompt using `cloudflare-api` + `google-tag-manager` MCPs (when agent tools are enabled)

---

## Day-2 Operations

```bash
sgtm status                         # Container status & ports
sgtm test                           # Local & public /healthy + /gtm/debug checks
sgtm update                         # Pull latest gtm-cloud-image:stable & recreate
sgtm logs                           # Tail container logs

./sync-nginx --dry-run              # Preview Nginx diffs before applying
./sync-nginx --reload               # Install Nginx changes, test, and reload
sudo systemctl status sgtm-logs-viewer
```
