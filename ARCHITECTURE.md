# Architecture Manual

## 1. Executive Summary

`sgtm-deploy` is a reusable, interactive Debian/Ubuntu bootstrap repository for deploying one or more self-hosted **Server-Side Google Tag Manager (sGTM)** containers behind Host Nginx, Let's Encrypt (`certbot`), UFW, systemd, and an optional config-driven observability application (`logs-viewer`).

Unlike single-host hardcoded deployments, `sgtm-deploy` separates **reusable repository templates and code** from **host-specific generated state**:

- **Interactive & Unattended Bootstrap (`bootstrap.sh`)**: Supports both a drop-in JSON config (`sgtm-deploy.json` via `--apply` / `--config`) with background deferred SSL (`--ssl` + `sgtm-deploy-ssl.timer`) and a 9-stage interactive `/wizard` (persisting state to `.env` with `COMPLETED_STAGE` resume, `--fresh`, `--base-port`, and `--local-only`). Generates `docker-compose.yml`, `sgtm`, `sync-nginx`, Nginx vhosts, systemd units, and client-ready guides in `instructions/`.
- **Config-Driven Traffic Observability (`logs-viewer/`)**: Generalized TypeScript + `node:sqlite` (`data/logs.db`) + Dart Sass web application that reads configured tagging servers dynamically from `logs-viewer/servers.json` (`GET /api/servers` and `/api/logs`), starts one loopback incoming tap and one Docker-bridge TLS MITM proxy per server, and streams decrypted hits to a responsive browser dashboard.

### Core Technologies & Tooling

| Technology | Version / Scope | Architectural Role |
| :--- | :--- | :--- |
| Bash (`/wizard` template) | `#!/usr/bin/env bash` (`set -euo pipefail` / `set -Eeuo pipefail`) | Interactive 9-stage setup wizard ([`bootstrap.sh`](./bootstrap.sh)) and generated CLI wrappers (`sgtm`, `sync-nginx`) |
| Docker & Docker Compose | Compose v2 CLI (`docker compose`) | Container runtime for dynamically generated `sgtm-<slug>` and `sgtm-<slug>-preview` services (`gtm-cloud-image:stable`) |
| Google `gtm-cloud-image` | `gcr.io/cloud-tagging-10302018/gtm-cloud-image:stable` | Distroless Node.js sGTM tagging and preview runtime (`/nodejs/bin/node`) |
| Host Nginx & Certbot | `nginx` + `python3-certbot-nginx` | Public HTTP/HTTPS termination, HTTP-01 ACME issuance, unknown-Host drops, Cloudflare real-IP restoration, Origin Pulls / Basic Auth, and upstream proxying |
| Node.js | `v24.21.0`+ | Backend runtime executing `.ts` files natively (`node src/server.ts`), built-in `node:sqlite`, HTTP taps, and TLS MITM proxies |
| SQLite (`node:sqlite`) | Built-in `DatabaseSync` (WAL mode) | Persistent log store (`logs-viewer/data/logs.db`) with infinite default retention and legacy JSONL import |
| TypeScript & Dart Sass | `typescript ^7.0.2`, `sass ^1.108.2`, `@types/node ^26.6.11` | Strict type checking (`tsconfig.json`), browser ESM compilation (`tsconfig.client.json`), and SCSS compilation (`main.scss` -> `public/styles.css`) |
| OpenSSL | System `openssl` | Generates local MITM root CA (`certs/ca.crt`, `certs/ca.key`) and cached per-host leaf certificates |
| Cloudflare REST API & MCPs | `api.cloudflare.com/client/v4` + `cloudflare-api` / `google-tag-manager` MCPs | Optional DNS `A` record unproxied/proxied automation in `bootstrap.sh`, plus agent-assisted GTM/Access inspection |
| Node Test Runner & Headless Chromium | `node --test` + Chromium CDP | Unit, proxy integration, SCSS/HTML contract, and desktop/mobile Chromium CDP layout tests |

### Module / Entry-Point / Subsystem Matrix

| Entry Point / Subsystem | Source File(s) | Primary Responsibility | Underlying Engine |
| :--- | :--- | :--- | :--- |
| Interactive Deployment Wizard | [`bootstrap.sh`](./bootstrap.sh) | 9-stage interactive provisioning, Cloudflare API DNS automation, file generation, Certbot, UFW, systemd, and `instructions/` export | Bash (`/wizard` lib), `apt-get`, `curl`, `node`, `certbot` |
| Static Nginx Security & Cloudflare Includes | [`nginx/conf.d/cloudflare.conf`](./nginx/conf.d/cloudflare.conf), [`nginx/conf.d/default-reject.conf`](./nginx/conf.d/default-reject.conf) | Cloudflare IP real-IP restoration and port `80`/`443` default catch-all rejection | Nginx `ngx_http_realip_module` & `ssl_reject_handshake` |
| Logs Viewer Server & Proxy Orchestrator | [`logs-viewer/src/server.ts`](./logs-viewer/src/server.ts) | Reads `servers.json`, serves UI + `/api/logs`, `/api/stats`, `/api/servers`, `/api/stream`, and starts per-server tap/MITM proxies | `node:http` & `EventEmitter` |
| Shared Types & Boundary Parsers | [`logs-viewer/src/types.ts`](./logs-viewer/src/types.ts) | `ServerConfig`, `ActiveServer` (`string`), `LogEntry`, `ResourceHealth`, and query/DOM parsers | TypeScript (`erasableSyntaxOnly`) |
| Classifier & Redactor | [`logs-viewer/src/lib/classifier.ts`](./logs-viewer/src/lib/classifier.ts) | Platform detection, event extraction, URL query/header/body PII & credential scrubbing | `URL`, `RegExp`, recursive JSON walker |
| SQLite Store & Health Monitor | [`logs-viewer/src/lib/store.ts`](./logs-viewer/src/lib/store.ts) | WAL-mode SQLite persistence, legacy JSONL import, parameterized SQL queries, retention pruning, and disk/RSS warning checks | `node:sqlite` (`DatabaseSync`) |
| Local MITM CA & Proxies | [`logs-viewer/src/lib/mitm-ca.ts`](./logs-viewer/src/lib/mitm-ca.ts), [`logs-viewer/src/lib/proxy.ts`](./logs-viewer/src/lib/proxy.ts) | Dynamic leaf certificate issuance and non-blocking inbound tap / outbound `CONNECT` TLS MITM forwarding | `node:http`, `node:https`, `node:tls`, `node:zlib`, `openssl` |
| Browser Dashboard & SCSS | [`logs-viewer/src/client/`](./logs-viewer/src/client/app.ts), [`logs-viewer/src/styles/main.scss`](./logs-viewer/src/styles/main.scss), [`logs-viewer/public/index.html`](./logs-viewer/public/index.html) | Dynamic `#serverFilter` dropdown (`syncServers`), SSE live stream, `Hide Other` / `Hide GTM internals`, multi-format export, and mobile responsive UI | DOM / `EventSource` / `fetch` / Sass |
| Automated Test Suites | [`logs-viewer/test/logs-viewer.test.ts`](./logs-viewer/test/logs-viewer.test.ts), [`logs-viewer/test/layout.test.ts`](./logs-viewer/test/layout.test.ts) | Classifier/SQLite/tap/MITM tests plus SCSS/HTML contract and live headless Chromium CDP desktop/mobile layout tests | `node:test`, `sass`, CDP WebSocket |

---

## 2. Repository Layout

```mermaid
graph TD
  Root["~/sgtm-deploy (Git Repo Root)"]
  Root --> Bootstrap["bootstrap.sh (9-stage /wizard script)"]
  Root --> GitIgnore[".gitignore (excludes generated host state)"]
  Root --> Readme["README.md"]
  Root --> ArchDoc["ARCHITECTURE.md"]
  Root --> NginxDir["nginx/conf.d/ (cloudflare.conf, default-reject.conf)"]
  Root --> LogsDir["logs-viewer/"]

  LogsDir --> PkgJson["package.json & package-lock.json"]
  LogsDir --> TsConfigs["tsconfig.json & tsconfig.client.json"]
  LogsDir --> SrcDir["src/"]
  LogsDir --> PublicDir["public/"]
  LogsDir --> TestDir["test/"]

  SrcDir --> TypesTs["types.ts"]
  SrcDir --> ServerTs["server.ts"]
  SrcDir --> LibDir["lib/ (classifier, store, mitm-ca, proxy)"]
  SrcDir --> ClientDir["client/ (app, export, highlight, inspector-helpers)"]
  SrcDir --> StylesDir["styles/ (main.scss + 6 partials)"]

  PublicDir --> StaticAssets["index.html, favicon.svg, styles.css"]
  PublicDir --> DistJs["dist/ (compiled client JS)"]

  TestDir --> UnitTests["logs-viewer.test.ts"]
  TestDir --> LayoutTests["layout.test.ts"]

  Root -.-> GeneratedEnv[".env (gitignored wizard state & secrets)"]
  Root -.-> GeneratedOps["docker-compose.yml, sgtm, sync-nginx (gitignored)"]
  Root -.-> GeneratedGuides["instructions/*.md (gitignored)"]
  LogsDir -.-> GeneratedServers["servers.json, data/, certs/ (gitignored)"]
```

### Configuration & Workspace Files

| File | Purpose & Key Settings |
| :--- | :--- |
| [`.gitignore`](./.gitignore) | Excludes host-specific secrets and generated artifacts (`.env`, `.mcp.json`, `.agents/`, `AGENTS.md`, `sgtm-deploy.json`, `bootstrap.log`, `docker-compose.yml`, `sgtm`, `sync-nginx`, `nginx/sites-available/`, `instructions/`, `logs-viewer/servers.json`, `logs-viewer/data/`, `logs-viewer/certs/`, `logs-viewer/node_modules/`). |
| [`sgtm-deploy.example.json`](./sgtm-deploy.example.json) | Tracked template for unattended `--apply` provisioning (`certbotEmail`, `cloudflareApiToken`, `logsViewer`, `servers[]`). |
| [`bootstrap.sh`](./bootstrap.sh) | Executable script containing the `/wizard` library above `# STAGES:`, plus unattended `--apply`, deferred `--ssl` / `sgtm-deploy-ssl.timer`, and interactive 9-stage mode. |
| [`README.md`](./README.md) | Quick-start guide, 9-stage summary, port allocation formula, generated file list, and day-2 operational commands. |
| [`nginx/conf.d/cloudflare.conf`](./nginx/conf.d/cloudflare.conf) | Trusted Cloudflare IPv4/IPv6 `set_real_ip_from` ranges and `real_ip_header CF-Connecting-IP`. |
| [`nginx/conf.d/default-reject.conf`](./nginx/conf.d/default-reject.conf) | Port `80` (`return 444`) and port `443` (`ssl_reject_handshake on`) catch-all blocks dropping raw-IP/unknown-Host scans. |
| [`logs-viewer/package.json`](./logs-viewer/package.json) | ESM package (`v0.2.0`) with `typecheck`, `build:ts`, `build:css`, `build`, `start`, `seed`, and `test` scripts. |
| [`logs-viewer/tsconfig.json`](./logs-viewer/tsconfig.json) | Strict backend/test TypeScript config (`target: es2024`, `module: nodenext`, `erasableSyntaxOnly`, `verbatimModuleSyntax`, `allowImportingTsExtensions`, `noEmit: true`). |
| [`logs-viewer/tsconfig.client.json`](./logs-viewer/tsconfig.client.json) | Browser client TypeScript config compiling `src/client/*.ts` + `src/types.ts` into `public/dist/` with `.ts` rewritten to `.js`. |

### Package & Namespace Wiring

- **Tracked Templates vs. Gitignored Host Outputs**: Only portable code (`bootstrap.sh`, `nginx/conf.d/*`, `logs-viewer/`) is tracked in Git. All host-specific files (`.env`, `docker-compose.yml`, `sgtm`, `sync-nginx`, `nginx/sites-available/*`, `logs-viewer/servers.json`, `instructions/*`) are synthesized at runtime by [`bootstrap.sh`](./bootstrap.sh) and ignored by [`.gitignore`](./.gitignore) so multiple VPS hosts can pull from the same Git repository without merge conflicts.
- **External Host Symlinks Created at Runtime**: [`bootstrap.sh`](./bootstrap.sh) links `/opt/sgtm/docker-compose.yml` -> `~/sgtm-deploy/docker-compose.yml` and `~/.local/bin/sgtm` -> `~/sgtm-deploy/sgtm`, while `sync-nginx` installs files into `/etc/nginx/` and symlinks `sites-enabled/*` -> `sites-available/*`.
- **Dynamic Server Binding via `servers.json`**: Rather than hardcoding server names or ports, `bootstrap.sh` writes `logs-viewer/servers.json` from the user's loop inputs, `logs-viewer/src/server.ts` loads it at startup (`SERVERS_FILE`), and `logs-viewer/src/client/app.ts` receives `servers` inside `/api/logs` to build `#serverFilter` dynamically.

---

## 3. System Context

```mermaid
flowchart LR
  Operator["Operator (Terminal + Browser)"] -->|"Interactive prompts"| Wizard["bootstrap.sh (/wizard)"]
  Wizard -->|"APT / Systemd / UFW"| HostOS["Debian / Ubuntu Host"]
  Wizard -.->|"Optional CF_API_TOKEN"| CFAPI["Cloudflare REST API (DNS + SSL + Origin Pulls)"]
  Wizard -.->|"Optional npx skills + mcp_config.json"| AgentTools["AI Agent Tools (cloudflare/skills, CF & GTM MCPs)"]

  Visitors["Website Browsers"] -->|"HTTPS (443)"| CFEdge["Cloudflare Edge (Proxied)"]
  CFEdge -->|"HTTPS (443, Origin Pulls / Strict TLS)"| HostNginx["Host Nginx (:80 / :443)"]

  subgraph HostRuntime["Host Runtime (Generated by bootstrap.sh)"]
    HostNginx -->|"127.0.0.1:(8100+i) [if Log UI enabled]"| Tap["logs-viewer Incoming Taps"]
    HostNginx -->|"127.0.0.1:(8081+2*i)"| PreviewC["sgtm-<slug>-preview"]
    HostNginx -->|"127.0.0.1:(8090) [Access / Basic Auth]"| ViewerUI["logs-viewer Web UI & SQLite"]
    Tap --> ViewerUI
    Tap -->|"127.0.0.1:(8080+2*i)"| ProdC["sgtm-<slug>"]
    ProdC -->|"HTTPS_PROXY 172.18.0.1:(8200+i)"| Mitm["logs-viewer Outgoing MITM"]
    Mitm --> ViewerUI
  end

  Mitm -->|"HTTPS (443)"| Vendors["GA4 / Google Ads / Meta / TikTok / CAPIs"]
```

### Cross-Subsystem & Cross-Layer Contract Matrix

| Subsystem | Privilege / Network Boundary | Config Source | Logging / I/O Stream Contract | Error & Signal Handling |
| :--- | :--- | :--- | :--- | :--- |
| [`bootstrap.sh`](./bootstrap.sh) | Host user + `sudo` for `apt`, `nginx`, `certbot`, `systemd`, `ufw`, `/opt/sgtm` | `.env` (read/written via `_existing()` and `write_env()`) | Formatted stage UI -> `stdout`; warnings -> `stderr`/`stdout` | `set -euo pipefail`; `Ctrl-C` safe re-runs via `.env` persistence; non-fatal `certbot`/`npx` failures append to `SKIPPED` |
| Generated `sgtm` CLI | Host user (auto-falls back to `sudo docker` if `docker info` fails) | `COMPOSE_FILE=/opt/sgtm/docker-compose.yml` | `[INFO]`/`[OK]`/`status`/`test` -> `stdout`; `[WARN]`/`[ERROR]` -> `stderr` | `set -Eeuo pipefail`; exits `1` on missing `docker`, missing Compose file, or invalid args |
| Generated `sync-nginx` | Host user for `cmp -s`/`diff -u`; `sudo` for `install`, `ln`, `nginx -t`, `systemctl reload` | `./nginx/sites-available/*`, `./nginx/conf.d/*` | Diffs & status -> `stdout`; warnings/errors -> `stderr` | `set -Eeuo pipefail`; runs `sudo nginx -t` before `systemctl reload nginx` |
| [`logs-viewer/`](./logs-viewer) | `systemd` (`sgtm-logs-viewer.service` as `APP_USER`); UI/taps on `127.0.0.1`; MITM on `172.18.0.1` | `logs-viewer/servers.json` + env vars (`LOGS_UI_PORT`, `LOGS_ENABLE_PROXIES`, `LOGS_PROXY_HOST`, `LOGS_RETENTION_HOURS`) | `[ui]`/`[tap]`/`[proxy]` -> journald; records -> SQLite WAL & `/api/stream` SSE | `SIGINT`/`SIGTERM` closes all HTTP servers and SQLite handle cleanly |

---

## 4. Execution Flow

### 4.1 9-Stage Bootstrap Wizard Lifecycle (`bootstrap.sh`)

```mermaid
sequenceDiagram
  participant User as "Operator"
  participant Wiz as "bootstrap.sh (run_wizard)"
  participant CF as "Cloudflare REST API"
  participant Host as "Host (apt, nginx, certbot, systemd, docker)"

  User->>Wiz: "Run ./bootstrap.sh"
  Wiz->>Host: "Stage 1: Verify apt-get, install Docker, Nginx, Certbot, UFW, optional 2G swap"
  opt "User opts into agentic tools or CF API automation"
    Wiz->>Host: "Stage 2: npx skills add cloudflare/skills + update mcp_config.json"
    Wiz->>User: "Ask optional CF_API_TOKEN (ask_secret -> .env)"
  end
  loop "Stage 3: For each sGTM server (i = 0, 1, ...)"
    Wiz->>User: "Prompt slug, domain, optional preview domain, CONTAINER_CONFIG, cf_proxied, web_id, tag_path"
    Wiz->>Wiz: "write_env SGTM_{i}_* and SGTM_COUNT"
  end
  opt "Stage 4: User enables logs-viewer"
    Wiz->>Host: "Install Node 24, configure Origin Pulls or htpasswd, write servers.json, npm ci && build, --init-ca"
  end
  alt "Stage 5: CF_AUTO_DNS == true"
    Wiz->>CF: "cf_upsert_a_record(domain, VPS_IP, proxied=false) for Certbot"
  else "Manual DNS"
    Wiz-->>User: "Display unproxied (grey cloud) A record instructions and pause"
  end
  Wiz->>Host: "Stage 6: Write docker-compose.yml, sgtm, sync-nginx, HTTP-only vhosts + reload Nginx"
  Wiz->>Host: "Stage 7: Run certbot --nginx, upgrade vhosts to HTTPS + reload Nginx"
  Wiz->>Host: "Stage 8: Install systemd unit, configure UFW (80, 443, MITM ports), sgtm start && sgtm test"
  opt "Stage 9: CF_AUTO_DNS == true"
    Wiz->>CF: "Set proxied=true, SSL/TLS strict, and Authenticated Origin Pulls"
  end
  Wiz->>Host: "Write instructions/*.md guides and call finish()"
```

1. **Stage 1 (Preflight & Host Dependencies)**: Verifies Debian/Ubuntu (`apt-get`), captures `APP_USER` and `VPS_IP` (defaulting from `ifconfig.me`), installs `docker.io`/`docker-compose-plugin`, `nginx`, `certbot`, `python3-certbot-nginx`, `openssl`, `ufw`, and `apache2-utils`, and offers a 2 GB `/swapfile` if no swap is active.
2. **Stage 2 (Agentic Skills, MCPs, & Cloudflare API Token)**: Optionally installs `cloudflare/skills` (`npx -y skills add cloudflare/skills`), merges `cloudflare-api` and `google-tag-manager` (`https://gtm-mcp.stape.ai/mcp`) into `~/.gemini/config/mcp_config.json`, and optionally captures `CF_API_TOKEN` for automated Cloudflare DNS/SSL calls.
3. **Stage 3 (Server Loop)**: Iterates `idx = 0, 1, ...` prompting for `slug` (sanitized to `[a-z0-9-]`), tagging `domain`, optional `preview_domain`, hidden `CONTAINER_CONFIG`, `cf_proxied`, and optional Web GTM ID + `tag_path`, writing each to `.env` until the user declines adding another server.
4. **Stage 4 (Optional Log Viewer UI)**: If enabled, records `LOGS_DOMAIN`, `LOGS_UI_PORT`, `LOGS_RETENTION_HOURS`, and `LOGS_AUTH_MODE` (`1` downloads `/etc/ssl/cloudflare-origin-pull.pem`, `2` generates `/etc/nginx/.htpasswd-sgtm-logs` via `htpasswd -bc`), installs Node 24 if `< 24`, generates `logs-viewer/servers.json`, builds `logs-viewer`, and runs `node src/server.ts --init-ca`.
5. **Stage 5 (Pre-Certbot Unproxied DNS)**: Ensures every domain has an **unproxied (grey cloud)** `A` record pointing to `VPS_IP` — automatically via `cf_upsert_a_record` if `CF_API_TOKEN` is set, or interactively via dashboard prompt — so Certbot HTTP-01 reaches port `80` directly.
6. **Stage 6 (Compose, CLI, & HTTP Bootstrap Nginx)**: Writes `docker-compose.yml` (linked to `/opt/sgtm/docker-compose.yml`), `sgtm` (linked to `~/.local/bin/sgtm`), `sync-nginx`, and port-`80` `nginx/sites-available/<domain>` files, then runs `sync-nginx --reload`.
7. **Stage 7 (Certbot & Final HTTPS Nginx)**: Captures `CERTBOT_EMAIL`, runs `sudo certbot --nginx --non-interactive` per domain (recording any failures in `SKIPPED`), upgrades vhosts with TLS + `http2 on` + proxy headers + Origin Pulls or Basic Auth, and reloads Nginx.
8. **Stage 8 (Systemd, UFW, & Container Launch)**: Installs and enables `sgtm-logs-viewer.service` (with `ExecStartPre` waiting on `172.18.0.1`), opens UFW ports `OpenSSH`, `80/tcp`, `443/tcp`, and `172.18.0.0/16` -> MITM ports, then runs `./sgtm start` and `./sgtm test`.
9. **Stage 9 (Cloudflare Cutover & `instructions/` Guides)**: Automatically flips proxied domains to `proxied: true`, `ssl: strict`, and `Authenticated Origin Pulls` (when `CF_AUTO_DNS=true`), writes `instructions/gtm-website-snippets.md`, `cloudflare-setup.md`, `gtm-server-container-checklist.md`, and optional `agent-automation.md`, prints the GTM snippets, and calls `finish()`.

### 4.2 Config-Driven Proxy & Dashboard Startup (`logs-viewer`)

```mermaid
flowchart TD
  Start["node src/server.ts (LOGS_ENABLE_PROXIES=1)"] --> LoadCfg["loadServersConfig(SERVERS_FILE)"]
  LoadCfg --> StartUI["Bind Web UI & REST/SSE API on 127.0.0.1:UI_PORT"]
  StartUI --> CheckProxies{"ENABLE_PROXIES == '1'?"}
  CheckProxies -- "No" --> Ready["UI/API only"]
  CheckProxies -- "Yes" --> EnsureCA["MitmCertificateAuthority(CERTS_DIR)"]
  EnsureCA --> LoopServers["For each ServerConfig in configuredServers"]
  LoopServers --> Tap["startIncomingTap(tapPort -> targetPort)"]
  LoopServers --> Mitm["startOutgoingMitmProxy(172.18.0.1:mitmPort)"]
  Tap --> Capture["Redact, classify, INSERT SQLite + emit SSE"]
  Mitm --> Capture
```

1. **Startup & Config Load**: `src/server.ts` opens `LogStore` (`data/logs.db`), reads `LOGS_SERVERS_FILE` (default `logs-viewer/servers.json`), and validates each `{ name, publicHost, targetPort, tapPort, mitmPort }` entry.
2. **Proxy Fan-Out**: When `LOGS_ENABLE_PROXIES=1`, it iterates `configuredServers`, starting one loopback incoming tap (`127.0.0.1:tapPort -> 127.0.0.1:targetPort`) and one Docker-bridge outgoing MITM proxy (`172.18.0.1:mitmPort`) per server.
3. **UI Synchronization**: On page load and live updates, `app.ts` calls `GET /api/logs`, passes `data.servers` into `syncServers()`, and dynamically builds `#serverFilter` options and `#serverSubtitle`.

---

## 5. Core Components

### 5.1 `bootstrap.sh` (Interactive Deployment Wizard)

- **Source File**: [`bootstrap.sh`](./bootstrap.sh)
- **Architectural Role**: Single-entry interactive provisioning wizard built verbatim on the `/wizard` library (`template.sh`).

#### Wizard Library & Custom Helper Functions

| Symbol | Scope / Params | Behavior |
| :--- | :--- | :--- |
| `/wizard` library (`banner`, `stage`, `say`, `step`, `note`, `warn`, `open_url`, `pause`, `confirm`, `ask`, `ask_secret`, `write_env`, `finish`) | Above `# STAGES:` marker | Unmodified `/wizard` library handling terminal UI, cross-platform URL opening, `.env` persistence (`_existing()`), and completion summary |
| `ensure_node24()` | Internal to `run_wizard()` | Checks `node -v` major version and installs Node.js 24 LTS via NodeSource `setup_24.x` if missing or `< 24` |
| `cf_api()` | `(method, path, body?)` | Authenticated wrapper calling `https://api.cloudflare.com/client/v4` with Bearer `$CF_API_TOKEN` |
| `cf_zone_id_for_domain()` | `(domain)` | Queries `/zones?per_page=50` and selects the longest matching zone suffix via `node` |
| `cf_upsert_a_record()` | `(domain, ip, proxied)` | Creates (`POST`) or updates (`PUT`) a Cloudflare DNS `A` record with explicit `proxied` boolean (`false` before Certbot, `true` after) |
| `cf_set_ssl_strict()` / `cf_enable_origin_pulls()` | `(domain)` | Sets zone SSL mode to `strict` (`PATCH /settings/ssl`) and enables Authenticated Origin Pulls (`PUT /origin_tls_client_auth/settings`) |
| `write_http_vhost()` / `write_https_vhost()` | `(domain, port, ...)` | Renders initial port-`80` ACME-ready Nginx vhosts and final HTTPS (`http2 on`, Let's Encrypt certs, Origin Pulls / Basic Auth, SSE buffering disabled) configs |

### 5.2 Generated Host Artifacts (Compose, `sgtm`, `sync-nginx`, systemd, `instructions/`)

- **Generated Paths** (gitignored): `./docker-compose.yml`, `./sgtm`, `./sync-nginx`, `./nginx/sites-available/*`, `./logs-viewer/servers.json`, `/opt/sgtm/docker-compose.yml`, `~/.local/bin/sgtm`, `/etc/systemd/system/sgtm-logs-viewer.service`, and `./instructions/*.md`.

#### Port & File Generation Contract

| Artifact | Generation Logic | Runtime Contract |
| :--- | :--- | :--- |
| `docker-compose.yml` | Emits `sgtm-<slug>` (`127.0.0.1:(8080+2*i):8080`) and optional `sgtm-<slug>-preview` (`127.0.0.1:(8081+2*i):8080`); attaches `HTTP_PROXY`/`HTTPS_PROXY=http://172.18.0.1:(8200+i)` and `certs/ca.crt:ro` when `ENABLE_LOGS_UI=true` | Healthchecked via `/nodejs/bin/node`, `restart: always`, `json-file` logs `20m` x `5` |
| `sgtm` CLI | Generates `resolve_services()` cases for `all` and every `<slug>`, `<slug>-prod`, `<slug>-preview`, plus `test_endpoints()` checks per server | `set -Eeuo pipefail`, commands `start\|stop\|restart\|update\|rm\|status\|test\|logs` |
| `sync-nginx` | Syncs `./nginx/sites-available/*` (and links into `sites-enabled/`), `./nginx/conf.d/*`, and optional core files | Flags `-n/--dry-run`, `-r/--reload`, `-a/--all`, `-h/--help`; runs `sudo nginx -t` before reload |
| `instructions/*.md` | Writes `gtm-website-snippets.md`, `cloudflare-setup.md`, `gtm-server-container-checklist.md`, and optional `agent-automation.md` | Self-contained operator & AI-agent post-setup guides |

### 5.3 `nginx/conf.d/` (Static Edge Security & Real-IP Includes)

- **Source Files**: [`nginx/conf.d/cloudflare.conf`](./nginx/conf.d/cloudflare.conf), [`nginx/conf.d/default-reject.conf`](./nginx/conf.d/default-reject.conf)
- **Architectural Role**: Automatically copied to `/etc/nginx/conf.d/` by `sync-nginx` to restore `CF-Connecting-IP` for Cloudflare IPv4/IPv6 ranges (`cloudflare.conf`) and drop raw-IP/unknown-Host scans on `:80` (`return 444`) and `:443` (`ssl_reject_handshake on`).

### 5.4 `logs-viewer/src/types.ts` (Generalized Domain Types & Parsers)

- **Source File**: [`logs-viewer/src/types.ts`](./logs-viewer/src/types.ts)
- **Architectural Role**: Shared type contracts and runtime input validators between backend, SQLite store, and browser UI.

| Symbol | Definition / Signature | Purpose |
| :--- | :--- | :--- |
| `ActiveServer` / `ServerFilter` | `string` / `'all' \| ActiveServer` | Allows arbitrary dynamic server names from `servers.json` |
| `ServerConfig` | `{ name, publicHost, targetPort, tapPort, mitmPort }` | Schema for entries in `logs-viewer/servers.json` and `/api/servers` |
| `SAFE_SERVER_RE` / `parseServerFilter()` | `/^[a-zA-Z0-9._-]+$/` | Validates `server` query filter safely without restricting to fixed server names |
| `LogsResponse` | `{ entries, totalMatching, stats, health, servers? }` | Includes optional `servers` list for dynamic UI filter dropdown population |
| `PLATFORM_LABELS` & `parse*()` | `parseDirectionFilter`, `parsePlatformFilter`, `parseStatusFilter`, `parseTimeRangePreset`, `parsePositiveInt`, `parseNonNegativeInt` | Boundary validators returning safe defaults on invalid inputs |

### 5.5 `logs-viewer/src/lib/classifier.ts` (Platform Classification & Redaction)

- **Source File**: [`logs-viewer/src/lib/classifier.ts`](./logs-viewer/src/lib/classifier.ts)
- **Architectural Role**: Pure classification and PII/credential scrubbing before DB persistence or SSE emission (`PLATFORM_RULES`, `classifyPlatform()`, `extractEventName()`, `redactUrl()`, `redactHeaders()`, `redactBody()` masking sensitive headers, query keys `gtm_auth`/`access_token`/`auth`/`api_secret`, and JSON keys `em`/`ph`/`fn`/`ln`/`email`/`phone`/`access_token`/`gtm_auth`).

### 5.6 `logs-viewer/src/lib/store.ts` (SQLite Store & Health Monitor)

- **Source File**: [`logs-viewer/src/lib/store.ts`](./logs-viewer/src/lib/store.ts)
- **Architectural Role**: Durable WAL-mode SQLite persistence (`node:sqlite` `DatabaseSync` at `data/logs.db`), one-time `requests.jsonl` migration, dynamic `asServer()` accepting any non-empty server slug, `buildWhereClause()` (`hideInternals`, `hideOther`, `sinceTs`, status switch, full-text `LIKE`), `queryPage()`, `stats()`, `health()`, and optional `pruneExpired()`.

### 5.7 `logs-viewer/src/lib/mitm-ca.ts` & `proxy.ts` (Local CA & Tap/MITM Proxies)

- **Source Files**: [`logs-viewer/src/lib/mitm-ca.ts`](./logs-viewer/src/lib/mitm-ca.ts), [`logs-viewer/src/lib/proxy.ts`](./logs-viewer/src/lib/proxy.ts)
- **Architectural Role**: `MitmCertificateAuthority` initializes a 2048-bit local root CA (`certs/ca.crt`, `certs/ca.key`) and issues cached (`MAX_CERT_CACHE = 500`) per-host leaf `tls.SecureContext` objects via `openssl` in isolated `os.tmpdir()` directories. `proxy.ts` provides `createForwardHandler()` (`MAX_BODY_BYTES = 64 KiB`, `gzip`/`deflate`/`br` decoding) backing `startIncomingTap()` and `startOutgoingMitmProxy()`.

### 5.8 `logs-viewer/src/server.ts` (HTTP Server & Config-Driven Proxy Orchestrator)

- **Source File**: [`logs-viewer/src/server.ts`](./logs-viewer/src/server.ts)
- **Architectural Role**: Serves UI assets (`PUBLIC_DIR` traversal guard), `GET /api/logs`, `GET /api/stats`, `GET /api/servers`, `GET /api/stream` (SSE + `15000ms` `: ping`), CLI modes `--init-ca` / `--seed`, and dynamically spawns `startIncomingTap` + `startOutgoingMitmProxy` for every entry loaded by `loadServersConfig(SERVERS_FILE)`.

### 5.9 `logs-viewer/src/client/` & `src/styles/` (Dashboard & Responsive SCSS)

- **Source Files**: [`app.ts`](./logs-viewer/src/client/app.ts), [`export.ts`](./logs-viewer/src/client/export.ts), [`highlight.ts`](./logs-viewer/src/client/highlight.ts), [`inspector-helpers.ts`](./logs-viewer/src/client/inspector-helpers.ts), [`index.html`](./logs-viewer/public/index.html), [`favicon.svg`](./logs-viewer/public/favicon.svg), [`main.scss`](./logs-viewer/src/styles/main.scss) (`_tokens.scss`, `_base.scss`, `_header.scss`, `_filters.scss`, `_workspace.scss`, `_inspector.scss`).
- **Architectural Role**: Renders the dark-mode UI (`#0d1117`), populates `#serverFilter` and `#serverSubtitle` dynamically via `syncServers()`, implements client-side **Clear View** (`sinceTs` in `localStorage`), `Hide GTM internals`, `Hide Other`, `±3s` correlation, cURL export, multi-format export (`json`, `jsonl`, `csv`, `txt`, `md`), and mobile UX (horizontal swipeable `.stats` / `.platform-pills`, collapsible `#controlsDrawer`, `>= 40px` touch targets, `16px` mobile inputs, and full-screen `100dvh` inspector sheet).

### 5.10 `logs-viewer/test/` (Functional & Chromium Layout Test Suites)

- **Source Files**: [`logs-viewer/test/logs-viewer.test.ts`](./logs-viewer/test/logs-viewer.test.ts), [`logs-viewer/test/layout.test.ts`](./logs-viewer/test/layout.test.ts)
- **Architectural Role**: Tests classifier/redaction, `highlightPayload`, `formatExport`, SQLite `LogStore`, `inspector-helpers`, live HTTP tap + TLS MITM proxy, compiled SCSS vs `public/styles.css` parity, and headless Chromium CDP desktop (`1440×900`) & mobile (`390×844`, `360×740`) layout invariants.

---

## 6. Design Decisions

| Decision | Rationale | Trade-off |
| :--- | :--- | :--- |
| Host-side setup via Git repo (`bootstrap.sh`) rather than Docker-in-Docker bootstrap image | Installing Docker, writing `/etc/nginx/`, running Certbot on `:80`/`:443`, configuring UFW, and creating systemd units directly on the host avoids privileged container hacks. | Requires Debian/Ubuntu (`apt-get`, `systemd`, `ufw`) on the target VPS. |
| Gitignoring generated host outputs (`.env`, `docker-compose.yml`, `sgtm`, `nginx/sites-available/*`, `servers.json`) | Keeps `sgtm-deploy` reusable across multiple independent VPS deployments from a single clean Git repo. | Host-specific Compose/Nginx configs live on the VPS rather than being committed back to the template repo. |
| Config-driven `logs-viewer/servers.json` + `/api/servers` ([`server.ts`](./logs-viewer/src/server.ts), [`app.ts`](./logs-viewer/src/client/app.ts)) | Supports any `N` servers entered during `bootstrap.sh`'s loop without modifying TypeScript or HTML source code. | Adding a new server after initial setup requires regenerating `servers.json` (re-running `./bootstrap.sh`) and restarting `sgtm-logs-viewer`. |
| Unproxied (`proxied: false`) DNS A records before Certbot -> Proxied + Full (strict) after ([`bootstrap.sh`](./bootstrap.sh)) | Prevents Let's Encrypt HTTP-01 challenge failures and Cloudflare `526` errors during first-time certificate issuance. | Briefly exposes origin port `80` during Stage 5–7 until Stage 9 enables orange-cloud proxy (automated when `CF_API_TOKEN` is given). |
| Deterministic port indexing (`8080+2*i`, `8081+2*i`, `8100+i`, `8200+i`) | Eliminates manual port-collision bookkeeping across unlimited looped servers. | Assumes ports `8080–82xx` on `127.0.0.1` / `172.18.0.1` are free on the host. |
| Cloudflare REST API for DNS/SSL automation + generated `instructions/agent-automation.md` for MCPs | Bash can deterministically execute Cloudflare DNS/SSL REST calls immediately during bootstrap while still wiring `cloudflare-api` + `google-tag-manager` MCPs for AI agent workflows. | `CONTAINER_CONFIG` and GTM UI actions still require either manual paste or an AI agent session with the registered MCPs. |

---

## 7. Deployment & Environment

### Prerequisites & Runtime Environment

- **Target OS**: Debian or Ubuntu (`apt-get`, `systemd`, `ufw`) with `sudo` privileges.
- **Bootstrap Invocation**: `git clone git@github.com:samliburd/sgtm-deploy.git ~/sgtm-deploy && cd ~/sgtm-deploy && ./bootstrap.sh`.
- **Development / Verification Commands**:
  - `bash -n bootstrap.sh` — validate shell syntax
  - `cd logs-viewer && npm ci && npm run build && npm test` — compile TypeScript + SCSS and run all unit, proxy, and Chromium CDP layout tests.

### Environment Variables & Configuration Matrix

| Variable | Consumed By | Default / Fallback | Description |
| :--- | :--- | :--- | :--- |
| `ENV_FILE` | [`bootstrap.sh`](./bootstrap.sh) | `.env` | Path where the `/wizard` library reads/writes captured setup values (`0600`) |
| `VPS_IP`, `APP_USER`, `CERTBOT_EMAIL` | [`bootstrap.sh`](./bootstrap.sh) | Auto-detected IP / `id -un` | Host IPv4, systemd service owner, and Let's Encrypt registration email |
| `INSTALL_AGENT_TOOLS`, `CF_AUTO_DNS`, `CF_API_TOKEN` | [`bootstrap.sh`](./bootstrap.sh) | `false` / `false` / unset | Controls installing `cloudflare/skills` + MCPs and automating Cloudflare DNS/SSL REST calls |
| `SGTM_COUNT`, `SGTM_{i}_*` | [`bootstrap.sh`](./bootstrap.sh) | Loop-captured | Per-server `SLUG`, `DOMAIN`, `PREVIEW_DOMAIN`, `CONFIG`, `CF_PROXIED`, `WEB_ID`, `TAG_PATH` |
| `ENABLE_LOGS_UI`, `LOGS_DOMAIN`, `LOGS_AUTH_MODE` | [`bootstrap.sh`](./bootstrap.sh) | `false` / unset / `1` | Enables `logs-viewer` and selects Origin Pulls (`1`) or Basic Auth (`2`) |
| `LOGS_SERVERS_FILE` | [`logs-viewer/src/server.ts`](./logs-viewer/src/server.ts) | `logs-viewer/servers.json` | JSON array of `ServerConfig` objects defining taps and MITM proxies |
| `LOGS_UI_PORT`, `LOGS_ENABLE_PROXIES`, `LOGS_PROXY_HOST` | [`logs-viewer/src/server.ts`](./logs-viewer/src/server.ts) | `8090` / unset / `'172.18.0.1'` | UI bind port, proxy activation flag (`'1'`), and MITM bind IP |
| `LOGS_RETENTION_HOURS`, `LOGS_WARN_DISK_MB`, `LOGS_WARN_MEMORY_MB` | [`logs-viewer/src/server.ts`](./logs-viewer/src/server.ts) | `0` (infinite) / `512` / `512` | SQLite retention window and UI disk/RSS warning thresholds |
| `CHROME_PATH` | [`logs-viewer/test/layout.test.ts`](./logs-viewer/test/layout.test.ts) | Auto-detects `/usr/bin/chromium`, etc. | Browser executable override for live CDP layout tests |

---

## 8. Security & Privacy

- **Secret Protection**: `.env` (holding `SGTM_*_CONFIG`, `CF_API_TOKEN`, `LOGS_BASIC_PASS`), `docker-compose.yml`, `logs-viewer/certs/`, and `logs-viewer/data/` are all gitignored, and `write_env()` creates `.env` with `umask 077` (`0600`).
- **Network Isolation**: All container ports (`8080+2*i`, `8081+2*i`), `logs-viewer` UI (`8090`), and taps (`8100+i`) bind strictly to `127.0.0.1`; MITM proxies (`8200+i`) bind strictly to `172.18.0.1` and are UFW-restricted to `172.18.0.0/16`. [`default-reject.conf`](./nginx/conf.d/default-reject.conf) drops raw-IP/unknown-Host scans.
- **Log UI Protection**: Supports either Cloudflare Zero Trust Access + Nginx `ssl_verify_client on` (`/etc/ssl/cloudflare-origin-pull.pem`) or `htpasswd` (`root:www-data 0640`).
- **Payload Scrubbing & SQL/XSS Safety**: [`classifier.ts`](./logs-viewer/src/lib/classifier.ts) redacts sensitive URL params, headers, and JSON fields; [`store.ts`](./logs-viewer/src/lib/store.ts) uses parameterized SQLite queries; [`highlight.ts`](./logs-viewer/src/client/highlight.ts) escapes all HTML before DOM insertion.

---

## 9. Performance Characteristics

- **Streaming HTTP Forwarding & Bounded Capture**: `createForwardHandler()` pipes upstream responses directly (`upstreamRes.pipe(res)`) while capping captured payloads at `64 KiB` (`MAX_BODY_BYTES`).
- **SQLite WAL & Paginated Queries**: [`store.ts`](./logs-viewer/src/lib/store.ts) indexes `ts`, `(server, direction, platform, ts)`, and `status` in WAL mode, keeping memory flat regardless of database history size.
- **Certificate Caching**: `MitmCertificateAuthority` caches up to `500` `tls.SecureContext` entries to avoid repeated `openssl` spawns.
- **Optional 2 GB Swap Guard**: [`bootstrap.sh`](./bootstrap.sh) offers a 2 GB `/swapfile` (`vm.swappiness=10`) during Stage 1 to prevent OOM kills on small VPS instances.

---

## 10. Troubleshooting

| Symptom | Cause | Fix |
| :--- | :--- | :--- |
| `certbot --nginx` fails in Stage 7 with timeout or unauthorized challenge | Domain `A` record is still proxied (orange cloud) or hasn't propagated to `VPS_IP` | Switch DNS record to **DNS only (grey cloud)**, wait for propagation, and re-run `sudo certbot --nginx -d <domain>` then `./sync-nginx --reload`. |
| `logs.example.com` shows `526` or `400 No required SSL certificate was sent` | SSL/TLS mode isn't **Full (strict)** or **Authenticated Origin Pulls** is off in Cloudflare | In Cloudflare **SSL/TLS -> Overview**, set **Full (strict)**, and under **SSL/TLS -> Origin Server** enable **Authenticated Origin Pulls**. |
| `logs-viewer` starts with `LOGS_ENABLE_PROXIES=1` but no taps/MITM ports open | `logs-viewer/servers.json` is missing or empty | Verify `logs-viewer/servers.json` exists with valid `ServerConfig` JSON and restart `sudo systemctl restart sgtm-logs-viewer`. |
| `docker compose` or `sgtm` fails with permission denied | Current shell hasn't picked up the `docker` group added in Stage 1 | Log out/in (or `newgrp docker`); `sgtm` also automatically falls back to `sudo docker`. |
| `bootstrap.sh` exited mid-run (e.g., Ctrl-C or DNS delay) | Interrupted during manual pause or network error | Re-run `./bootstrap.sh` — saved values in `.env` are preserved and offered as defaults (`[Enter keeps current]`). |

---

## 11. Appendices

### 11.1 Reading Paths

- **New Operator / VPS Deployer**:
  1. [`README.md`](./README.md) — Overview, prerequisites, and quick start.
  2. [`bootstrap.sh`](./bootstrap.sh) — Inspect the 9 stages and generated templates before running on a fresh VPS.
- **Developer Extending `logs-viewer`**:
  1. [`logs-viewer/src/types.ts`](./logs-viewer/src/types.ts) -> [`logs-viewer/src/server.ts`](./logs-viewer/src/server.ts) — Understand `ServerConfig` / `servers.json` wiring.
  2. [`logs-viewer/src/client/app.ts`](./logs-viewer/src/client/app.ts) & [`logs-viewer/test/layout.test.ts`](./logs-viewer/test/layout.test.ts) — Trace dynamic `#serverFilter` syncing and Chromium CDP layout tests.
- **Security / Infra Reviewer**:
  1. [`nginx/conf.d/default-reject.conf`](./nginx/conf.d/default-reject.conf) & [`nginx/conf.d/cloudflare.conf`](./nginx/conf.d/cloudflare.conf) — Review edge hardening and real-IP trust boundaries.
  2. [`bootstrap.sh`](./bootstrap.sh) (`write_https_vhost`, UFW rules, systemd service) — Audit loopback/bridge bindings and TLS/Origin Pull setup.

### 11.2 Glossary

| Term | Definition |
| :--- | :--- |
| **`/wizard` Template** | Standardized Bash helper library in [`bootstrap.sh`](./bootstrap.sh) providing `stage`, `ask`, `ask_secret`, `write_env`, `confirm`, and `open_url`. |
| **`servers.json`** | Generated JSON array in `logs-viewer/` mapping each configured `sgtm-<slug>` server to its `publicHost`, `targetPort`, `tapPort`, and `mitmPort`. |
| **Grey Cloud vs. Orange Cloud** | Cloudflare DNS states: grey cloud (`proxied: false`) exposes the VPS directly for Certbot HTTP-01 validation; orange cloud (`proxied: true`) routes traffic through Cloudflare's proxy. |
| **Authenticated Origin Pulls** | Mutual-TLS mechanism where Nginx (`ssl_verify_client on`) verifies Cloudflare's client certificate so attackers cannot bypass Cloudflare Access by hitting the VPS IP directly. |
| **CDP** | Chrome DevTools Protocol used in [`layout.test.ts`](./logs-viewer/test/layout.test.ts) against headless Chromium to verify desktop and mobile layouts. |
