# sGTM Self-Hosted Deployment Bootstrap

Interactive Debian/Ubuntu setup wizard for self-hosted **Server-Side Google Tag Manager (sGTM)** containers behind Host Nginx, Let's Encrypt (Certbot), UFW, and an optional SQLite + TLS MITM **Logs Viewer** (`logs-viewer`).

## Quick Start

```bash
git clone <your-repo-url> ~/sgtm-deploy
cd ~/sgtm-deploy
./bootstrap.sh
```

## What `bootstrap.sh` Configures

1. **Host Prerequisites**: Docker + Compose plugin, Nginx, Certbot (`python3-certbot-nginx`), OpenSSL, UFW, optional 2 GB swapfile, and Node.js 24.
2. **Optional Agentic Skills, MCPs, & Cloudflare API DNS**: Optionally installs `cloudflare/skills` (`npx skills add cloudflare/skills`), registers `cloudflare-api` + `google-tag-manager` MCPs in `~/.gemini/config/mcp_config.json`, and accepts a Cloudflare API token to automate creating **unproxied** `A` records before Certbot and switching them to **Proxied + Full (strict) + Authenticated Origin Pulls** afterwards.
3. **Dynamic sGTM Servers**: Loops to configure 1 or more tagging servers (`sgtm-<slug>`) with optional paired preview containers (`RUN_AS_PREVIEW_SERVER=true`), `CONTAINER_CONFIG`, and port allocation.
4. **Optional Logs Viewer UI (`logs-viewer/`)**: Generates `logs-viewer/servers.json`, initializes a local MITM CA (`certs/ca.crt`), sets up either **Cloudflare Access + Authenticated Origin Pulls** or **Nginx Basic Auth**, and installs `sgtm-logs-viewer.service`.
5. **TLS & Firewall**: Bootstraps HTTP Nginx vhosts, runs `certbot --nginx`, upgrades to HTTPS (`http2 on`, SSE buffering disabled), and locks down UFW (`80`/`443` + `172.18.0.0/16` -> MITM ports).
6. **CLI & Instructions**: Generates `docker-compose.yml`, `./sgtm` (symlinked to `~/.local/bin/sgtm`), `./sync-nginx`, and saves website GTM snippets, Cloudflare cutover steps, GTM checklists, and AI agent MCP prompts in `./instructions/`.

Re-running `./bootstrap.sh` remembers previously saved values in `.env`.
