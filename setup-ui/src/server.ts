import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildNginxPreview, ConfigStore, normalizeDeployConfig, validateForApply } from './lib/config-store.ts';
import { GtmApiClient } from './lib/gtm-api.ts';
import { GtmOAuthManager } from './lib/gtm-oauth.ts';
import { BootstrapRunner } from './lib/runner.ts';
import type { GtmUsageContext } from './types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(APP_ROOT, '..');
const PUBLIC_DIR = path.join(APP_ROOT, 'public');

function parsePort(): number {
  const argIdx = process.argv.indexOf('--port');
  if (argIdx !== -1 && process.argv[argIdx + 1]) {
    const parsed = Number(process.argv[argIdx + 1]);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) return parsed;
  }
  const envPort = Number(process.env['SETUP_UI_PORT'] ?? 8095);
  return Number.isInteger(envPort) && envPort > 0 && envPort <= 65535 ? envPort : 8095;
}

const PORT = parsePort();
const HOST = '127.0.0.1';
const BASE_URL = `http://${HOST}:${PORT}`;

const configStore = new ConfigStore(REPO_ROOT, process.env['SGTM_CONFIG_PATH']);
const oauthManager = new GtmOAuthManager(APP_ROOT, `${BASE_URL}/auth/callback`);
const gtmClient = new GtmApiClient(oauthManager);
const runner = new BootstrapRunner(REPO_ROOT);

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

function sendError(res: http.ServerResponse, status: number, message: string): void {
  sendJson(res, status, { error: message });
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 2 * 1024 * 1024) {
      throw new Error('Request body exceeds 2 MB limit.');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw) as unknown;
}

function serveStatic(res: http.ServerResponse, reqPath: string): boolean {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!resolved.startsWith(PUBLIC_DIR) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
    return false;
  }
  const ext = path.extname(resolved);
  const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-cache' });
  fs.createReadStream(resolved).pipe(res);
  return true;
}

const server = http.createServer(async (req, res) => {
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', BASE_URL);
  const pathname = url.pathname;

  try {
    // ── Config & Nginx Preview ──────────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/config') {
      const { config, existsOnDisk } = configStore.load();
      return sendJson(res, 200, {
        config,
        existsOnDisk,
        configPath: configStore.configPath,
      });
    }

    if (method === 'PUT' && pathname === '/api/config') {
      const body = await readJsonBody(req);
      const saved = configStore.save(body);
      return sendJson(res, 200, {
        config: saved,
        configPath: configStore.configPath,
        preview: buildNginxPreview(saved),
      });
    }

    if (method === 'POST' && pathname === '/api/nginx-preview') {
      const body = await readJsonBody(req);
      const normalized = normalizeDeployConfig(body);
      return sendJson(res, 200, buildNginxPreview(normalized));
    }

    if (method === 'GET' && pathname === '/api/nginx-preview') {
      const { config } = configStore.load();
      return sendJson(res, 200, buildNginxPreview(config));
    }

    // ── Apply Runner (bootstrap.sh --apply) ─────────────────────────────────
    if (method === 'GET' && pathname === '/api/apply/status') {
      return sendJson(res, 200, runner.getState());
    }

    if (method === 'POST' && pathname === '/api/apply') {
      const body = (await readJsonBody(req)) as { config?: unknown; noSslTimer?: boolean };
      const toSave = body.config !== undefined ? body.config : configStore.load().config;
      const saved = configStore.save(toSave);
      const validationErrors = validateForApply(saved);
      if (validationErrors.length > 0) {
        return sendJson(res, 400, {
          error: validationErrors.join(' '),
          validationErrors,
        });
      }
      const extraArgs = body.noSslTimer ? ['--no-ssl-timer'] : [];
      const job = runner.startApply(configStore.configPath, extraArgs);
      return sendJson(res, 202, job);
    }

    if (method === 'GET' && pathname === '/api/apply/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      const sendEvent = (event: string, data: unknown) => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      sendEvent('state', runner.getState());

      const onLog = (line: string) => sendEvent('log', { line });
      const onState = (state: unknown) => sendEvent('state', state);
      runner.on('log', onLog);
      runner.on('state', onState);

      req.on('close', () => {
        runner.off('log', onLog);
        runner.off('state', onState);
      });
      return;
    }

    // ── GCP OAuth 2.0 ───────────────────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/gtm/auth/status') {
      return sendJson(res, 200, oauthManager.getStatus());
    }

    if (method === 'POST' && pathname === '/api/gtm/auth/config') {
      const body = (await readJsonBody(req)) as { clientId?: string; clientSecret?: string };
      oauthManager.saveClientConfig({
        clientId: body.clientId ?? '',
        clientSecret: body.clientSecret ?? '',
      });
      return sendJson(res, 200, oauthManager.getStatus());
    }

    if (method === 'GET' && pathname === '/api/gtm/auth/start') {
      const authUrl = oauthManager.createAuthorizationUrl();
      res.writeHead(302, { Location: authUrl });
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/auth/callback') {
      const oauthError = url.searchParams.get('error');
      if (oauthError) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<p>Google OAuth error: ${oauthError}. <a href="/">Return to Setup UI</a></p>`);
        return;
      }
      const code = url.searchParams.get('code') ?? '';
      const state = url.searchParams.get('state') ?? '';
      await oauthManager.handleCallback(code, state);
      res.writeHead(302, { Location: '/?gtmAuth=connected' });
      res.end();
      return;
    }

    if (method === 'POST' && pathname === '/api/gtm/auth/logout') {
      oauthManager.clearTokens();
      return sendJson(res, 200, oauthManager.getStatus());
    }

    // ── GTM API v2 Proxy ────────────────────────────────────────────────────
    if (method === 'GET' && pathname === '/api/gtm/accounts') {
      const accounts = await gtmClient.listAccounts();
      return sendJson(res, 200, { accounts });
    }

    const containersMatch = pathname.match(/^\/api\/gtm\/accounts\/([^/]+)\/containers$/);
    if (containersMatch && containersMatch[1]) {
      const accountId = decodeURIComponent(containersMatch[1]);
      if (method === 'GET') {
        const containers = await gtmClient.listContainers(accountId);
        return sendJson(res, 200, { containers });
      }
      if (method === 'POST') {
        const body = (await readJsonBody(req)) as {
          name?: string;
          usageContext?: GtmUsageContext[];
          domainName?: string[];
          taggingServerUrls?: string[];
        };
        if (!body.name || !body.name.trim()) {
          return sendError(res, 400, 'Container name is required.');
        }
        const usageContext: GtmUsageContext[] =
          Array.isArray(body.usageContext) && body.usageContext.length > 0 ? body.usageContext : ['server'];
        const created = await gtmClient.createContainer(accountId, {
          name: body.name.trim(),
          usageContext,
          ...(body.domainName ? { domainName: body.domainName } : {}),
          ...(body.taggingServerUrls ? { taggingServerUrls: body.taggingServerUrls } : {}),
        });
        return sendJson(res, 201, { container: created });
      }
    }

    const containerDetailMatch = pathname.match(/^\/api\/gtm\/accounts\/([^/]+)\/containers\/([^/]+)$/);
    if (containerDetailMatch && containerDetailMatch[1] && containerDetailMatch[2]) {
      const accountId = decodeURIComponent(containerDetailMatch[1]);
      const containerId = decodeURIComponent(containerDetailMatch[2]);
      if (method === 'PUT') {
        const body = (await readJsonBody(req)) as {
          name?: string;
          domainName?: string[];
          taggingServerUrls?: string[];
        };
        const updated = await gtmClient.updateContainer(accountId, containerId, body);
        return sendJson(res, 200, { container: updated });
      }
    }

    const workspacesMatch = pathname.match(/^\/api\/gtm\/accounts\/([^/]+)\/containers\/([^/]+)\/workspaces$/);
    if (method === 'GET' && workspacesMatch && workspacesMatch[1] && workspacesMatch[2]) {
      const accountId = decodeURIComponent(workspacesMatch[1]);
      const containerId = decodeURIComponent(workspacesMatch[2]);
      const workspaces = await gtmClient.listWorkspaces(accountId, containerId);
      return sendJson(res, 200, { workspaces });
    }

    // ── Static Assets ───────────────────────────────────────────────────────
    if (method === 'GET' && serveStatic(res, pathname)) {
      return;
    }

    return sendError(res, 404, `Not found: ${method} ${pathname}`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const status = message.includes('already running') ? 409 : 500;
    return sendError(res, status, message);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[setup-ui] Listening on ${BASE_URL}`);
  console.log(`[setup-ui] Config file: ${configStore.configPath}`);
  console.log(`[setup-ui] GCP OAuth Redirect URI: ${oauthManager.redirectUri}`);
});
