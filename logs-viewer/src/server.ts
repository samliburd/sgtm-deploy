import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LogStore } from './lib/store.ts';
import { MitmCertificateAuthority } from './lib/mitm-ca.ts';
import { startIncomingTap, startOutgoingMitmProxy } from './lib/proxy.ts';
import {
  parseDirectionFilter,
  parseNonNegativeInt,
  parsePlatformFilter,
  parsePositiveInt,
  parseServerFilter,
  parseStatusFilter,
  type LogEntry,
  type ServerConfig,
} from './types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const DB_FILE = path.join(DATA_DIR, 'logs.db');
const LEGACY_JSONL_FILE = path.join(DATA_DIR, 'requests.jsonl');
const CERTS_DIR = path.join(ROOT_DIR, 'certs');
const SERVERS_FILE = process.env.LOGS_SERVERS_FILE ?? path.join(ROOT_DIR, 'servers.json');

function loadServersConfig(filePath: string): readonly ServerConfig[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is ServerConfig =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as Record<string, unknown>).name === 'string' &&
        typeof (item as Record<string, unknown>).publicHost === 'string' &&
        typeof (item as Record<string, unknown>).targetPort === 'number' &&
        typeof (item as Record<string, unknown>).tapPort === 'number' &&
        typeof (item as Record<string, unknown>).mitmPort === 'number',
    );
  } catch (err) {
    console.error(`[ui] Failed to parse servers config (${filePath}):`, err);
    return [];
  }
}

const configuredServers = loadServersConfig(SERVERS_FILE);

const UI_PORT = Number(process.env.LOGS_UI_PORT ?? 8090);
const ENABLE_PROXIES = process.env.LOGS_ENABLE_PROXIES === '1';

function parseEnvPositiveNumber(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

const RETENTION_HOURS = parseEnvPositiveNumber(process.env.LOGS_RETENTION_HOURS, 0);
const DISK_WARN_BYTES = parseEnvPositiveNumber(process.env.LOGS_WARN_DISK_MB, 512) * 1024 * 1024;
const MEMORY_WARN_BYTES = parseEnvPositiveNumber(process.env.LOGS_WARN_MEMORY_MB, 512) * 1024 * 1024;

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const store = new LogStore(DB_FILE, {
  legacyJsonlPath: LEGACY_JSONL_FILE,
  retentionHours: RETENTION_HOURS,
  diskWarnBytes: DISK_WARN_BYTES,
  memoryWarnBytes: MEMORY_WARN_BYTES,
});

if (process.argv.includes('--init-ca')) {
  const ca = new MitmCertificateAuthority(CERTS_DIR);
  console.log(`Initialized MITM CA at ${ca.caCertPath}`);
  store.close();
  process.exit(0);
}

if (process.argv.includes('--seed')) {
  const count = store.seedDemo();
  console.log(`Seeded ${count} sample log entries to ${DB_FILE}`);
  store.close();
  process.exit(0);
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function serveStatic(res: http.ServerResponse, reqPath: string): void {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
  if (!resolved.startsWith(PUBLIC_DIR) || !fs.existsSync(resolved)) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }
  const ext = path.extname(resolved);
  res.writeHead(200, { 'content-type': MIME_TYPES[ext] ?? 'application/octet-stream' });
  fs.createReadStream(resolved).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');

  if (req.method === 'GET' && url.pathname === '/api/logs') {
    const sinceTs = url.searchParams.get('sinceTs') ?? '';
    const hideInternals = url.searchParams.get('hideInternals') === '1';
    const hideOther = url.searchParams.get('hideOther') === '1';
    const { entries, totalMatching } = store.queryPage({
      server: parseServerFilter(url.searchParams.get('server')),
      direction: parseDirectionFilter(url.searchParams.get('direction')),
      platform: parsePlatformFilter(url.searchParams.get('platform')),
      status: parseStatusFilter(url.searchParams.get('status')),
      q: url.searchParams.get('q') ?? '',
      sinceTs,
      hideInternals,
      hideOther,
      limit: parsePositiveInt(url.searchParams.get('limit'), 250, 1000),
      offset: parseNonNegativeInt(url.searchParams.get('offset'), 0),
    });
    sendJson(res, 200, {
      entries,
      totalMatching,
      stats: store.stats(sinceTs, hideInternals, hideOther),
      health: store.health(),
      servers: configuredServers,
    });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/servers') {
    sendJson(res, 200, { servers: configuredServers });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/stats') {
    const sinceTs = url.searchParams.get('sinceTs') ?? '';
    const hideInternals = url.searchParams.get('hideInternals') === '1';
    const hideOther = url.searchParams.get('hideOther') === '1';
    sendJson(res, 200, { stats: store.stats(sinceTs, hideInternals, hideOther), health: store.health() });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/stream') {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write('event: ready\ndata: {}\n\n');

    const onEntry = (entry: LogEntry): void => {
      res.write(`event: entry\ndata: ${JSON.stringify(entry)}\n\n`);
    };
    const keepalive = setInterval(() => res.write(': ping\n\n'), 15000);

    store.on('entry', onEntry);

    req.on('close', () => {
      clearInterval(keepalive);
      store.off('entry', onEntry);
    });
    return;
  }

  if (req.method === 'GET') {
    serveStatic(res, url.pathname);
    return;
  }

  res.writeHead(405);
  res.end('Method Not Allowed');
});

const servers: http.Server[] = [server];

server.listen(UI_PORT, '127.0.0.1', () => {
  console.log(`[ui] sGTM Logs Viewer listening on http://127.0.0.1:${UI_PORT} (SQLite: ${DB_FILE}, retention: ${RETENTION_HOURS > 0 ? `${RETENTION_HOURS}h` : 'infinite'})`);
});

if (ENABLE_PROXIES) {
  const ca = new MitmCertificateAuthority(CERTS_DIR);
  const proxyHost = process.env.LOGS_PROXY_HOST ?? '172.18.0.1';

  if (configuredServers.length === 0) {
    console.warn(`[ui] LOGS_ENABLE_PROXIES=1 set, but no servers found in ${SERVERS_FILE}`);
  }

  for (const s of configuredServers) {
    servers.push(
      startIncomingTap({
        listenPort: s.tapPort,
        targetPort: s.targetPort,
        serverName: s.name,
        publicHost: s.publicHost,
        store,
      }),
      startOutgoingMitmProxy({
        listenHost: proxyHost,
        listenPort: s.mitmPort,
        serverName: s.name,
        ca,
        store,
      }),
    );
  }
}

function shutdown(signal: string): void {
  console.log(`[ui] Received ${signal}, shutting down...`);
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
  store.close();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
