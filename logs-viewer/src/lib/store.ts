import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  PLATFORM_LABELS,
  type ActiveServer,
  type Direction,
  type LogEntry,
  type LogQuery,
  type LogStats,
  type NewLogEntry,
  type PlatformId,
  type ResourceHealth,
} from '../types.ts';

const DEFAULT_WARN_DISK_MB = 512;
const DEFAULT_WARN_MEMORY_MB = 512;

export interface LogStoreOptions {
  readonly legacyJsonlPath?: string;
  readonly retentionHours?: number;
  readonly diskWarnBytes?: number;
  readonly memoryWarnBytes?: number;
}

interface SqlLogRow {
  readonly id: string;
  readonly ts: string;
  readonly server: string;
  readonly direction: string;
  readonly platform: string;
  readonly method: string;
  readonly url: string;
  readonly host: string;
  readonly path: string;
  readonly event_name: string;
  readonly status: number;
  readonly duration_ms: number;
  readonly headers_json: string;
  readonly request_body: string;
  readonly response_body: string;
  readonly note: string;
}

function statBytes(filePath: string): number {
  try {
    return fs.statSync(filePath).size;
  } catch {
    return 0;
  }
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function asServer(value: string): ActiveServer {
  const cleaned = value.trim();
  return cleaned || 'sgtm-default';
}

function asDirection(value: string): Direction {
  return value === 'outgoing' ? 'outgoing' : 'incoming';
}

function asPlatform(value: string): PlatformId {
  return value in PLATFORM_LABELS ? (value as PlatformId) : 'other';
}

function parseHeadersJson(raw: string): Readonly<Record<string, string | string[] | undefined>> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Readonly<Record<string, string | string[] | undefined>>;
    }
  } catch {
    // Ignore malformed JSON
  }
  return {};
}

function rowToEntry(row: SqlLogRow): LogEntry {
  return {
    id: row.id,
    ts: row.ts,
    server: asServer(row.server),
    direction: asDirection(row.direction),
    platform: asPlatform(row.platform),
    method: row.method,
    url: row.url,
    host: row.host,
    path: row.path,
    eventName: row.event_name,
    status: row.status,
    durationMs: row.duration_ms,
    headers: parseHeadersJson(row.headers_json),
    requestBody: row.request_body,
    responseBody: row.response_body,
    note: row.note,
  };
}

function isLegacyJsonlEntry(value: unknown): value is LogEntry {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  return (
    typeof obj.id === 'string' &&
    typeof obj.ts === 'string' &&
    typeof obj.server === 'string' &&
    obj.server.length > 0 &&
    (obj.direction === 'incoming' || obj.direction === 'outgoing') &&
    typeof obj.platform === 'string'
  );
}

function buildWhereClause({
  server = 'all',
  direction = 'all',
  platform = 'all',
  status = 'all',
  q = '',
  sinceTs = '',
  hideInternals = false,
  hideOther = false,
}: LogQuery): { readonly whereSql: string; readonly params: SQLInputValue[] } {
  const clauses: string[] = [];
  const params: SQLInputValue[] = [];

  if (server !== 'all') {
    clauses.push('server = ?');
    params.push(server);
  }
  if (direction !== 'all') {
    clauses.push('direction = ?');
    params.push(direction);
  }
  if (platform !== 'all') {
    clauses.push('platform = ?');
    params.push(platform);
  }
  if (sinceTs) {
    clauses.push('ts >= ?');
    params.push(sinceTs);
  }
  if (hideInternals) {
    clauses.push(
      "NOT (direction = 'outgoing' AND host = 'www.googletagmanager.com' AND (path LIKE '/sgtm/a%' OR path LIKE '/server.js%'))",
    );
  }
  if (hideOther) {
    clauses.push("platform != 'other'");
  }

  switch (status) {
    case 'all':
      break;
    case '2xx':
      clauses.push('status >= 200 AND status < 300');
      break;
    case '4xx':
      clauses.push('status >= 400 AND status < 500');
      break;
    case '5xx':
      clauses.push('status >= 500');
      break;
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }

  const search = q.trim().toLowerCase();
  if (search) {
    const pattern = `%${search}%`;
    clauses.push(
      '(LOWER(url) LIKE ? OR LOWER(host) LIKE ? OR LOWER(path) LIKE ? OR LOWER(event_name) LIKE ? OR LOWER(request_body) LIKE ? OR LOWER(response_body) LIKE ?)',
    );
    params.push(pattern, pattern, pattern, pattern, pattern, pattern);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return { whereSql, params };
}

export class LogStore extends EventEmitter {
  readonly dbPath: string;
  readonly legacyJsonlPath: string | null;
  readonly retentionHours: number;
  readonly diskWarnBytes: number;
  readonly memoryWarnBytes: number;
  readonly #db: DatabaseSync;
  #pruneTimer: ReturnType<typeof setInterval> | undefined;

  constructor(dbPath: string, options: LogStoreOptions = {}) {
    super();
    this.dbPath = dbPath;
    this.legacyJsonlPath = options.legacyJsonlPath ?? null;
    this.retentionHours = Math.max(0, options.retentionHours ?? 0);
    this.diskWarnBytes = options.diskWarnBytes ?? DEFAULT_WARN_DISK_MB * 1024 * 1024;
    this.memoryWarnBytes = options.memoryWarnBytes ?? DEFAULT_WARN_MEMORY_MB * 1024 * 1024;

    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.#db = new DatabaseSync(dbPath, { timeout: 5000 });
    this.#initSchema();
    this.#migrateLegacyJsonl();

    if (this.retentionHours > 0) {
      this.pruneExpired();
      this.#pruneTimer = setInterval(() => this.pruneExpired(), 15 * 60 * 1000);
      this.#pruneTimer.unref();
    }
  }

  #initSchema(): void {
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS logs (
        id TEXT PRIMARY KEY,
        ts TEXT NOT NULL,
        server TEXT NOT NULL,
        direction TEXT NOT NULL,
        platform TEXT NOT NULL,
        method TEXT NOT NULL,
        url TEXT NOT NULL,
        host TEXT NOT NULL,
        path TEXT NOT NULL,
        event_name TEXT NOT NULL,
        status INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        headers_json TEXT NOT NULL,
        request_body TEXT NOT NULL,
        response_body TEXT NOT NULL,
        note TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_logs_ts ON logs(ts DESC);
      CREATE INDEX IF NOT EXISTS idx_logs_filter ON logs(server, direction, platform, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_logs_status ON logs(status);

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  #migrateLegacyJsonl(): void {
    if (!this.legacyJsonlPath || !fs.existsSync(this.legacyJsonlPath)) {
      return;
    }

    const done = this.#db.prepare("SELECT value FROM meta WHERE key = 'migrated_jsonl'").get() as
      | { readonly value: string }
      | undefined;
    if (done?.value === '1') {
      return;
    }

    const raw = fs.readFileSync(this.legacyJsonlPath, 'utf8').trim();
    if (raw) {
      const insertStmt = this.#db.prepare(`
        INSERT OR IGNORE INTO logs (
          id, ts, server, direction, platform, method, url, host, path,
          event_name, status, duration_ms, headers_json, request_body, response_body, note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      this.#db.exec('BEGIN');
      try {
        for (const line of raw.split('\n')) {
          if (!line.trim()) continue;
          try {
            const parsed: unknown = JSON.parse(line);
            if (!isLegacyJsonlEntry(parsed)) continue;
            insertStmt.run(
              parsed.id,
              parsed.ts,
              parsed.server,
              parsed.direction,
              parsed.platform,
              parsed.method || 'GET',
              parsed.url || '',
              parsed.host || '',
              parsed.path || '',
              parsed.eventName || '',
              Number(parsed.status || 0),
              Number(parsed.durationMs || 0),
              JSON.stringify(parsed.headers || {}),
              parsed.requestBody || '',
              parsed.responseBody || '',
              parsed.note || '',
            );
          } catch {
            // Skip corrupt JSONL lines
          }
        }
        this.#db.exec('COMMIT');
      } catch (err) {
        this.#db.exec('ROLLBACK');
        throw err;
      }
    }

    this.#db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('migrated_jsonl', '1')").run();
  }

  append(entry: NewLogEntry): LogEntry {
    const record: LogEntry = {
      id: entry.id ?? crypto.randomUUID(),
      ts: entry.ts ?? new Date().toISOString(),
      server: entry.server,
      direction: entry.direction,
      platform: entry.platform ?? 'other',
      method: entry.method ?? 'GET',
      url: entry.url ?? '',
      host: entry.host ?? '',
      path: entry.path ?? '',
      eventName: entry.eventName ?? '',
      status: Number(entry.status ?? 0),
      durationMs: Number(entry.durationMs ?? 0),
      headers: entry.headers ?? {},
      requestBody: entry.requestBody ?? '',
      responseBody: entry.responseBody ?? '',
      note: entry.note ?? '',
    };

    this.#db
      .prepare(`
        INSERT INTO logs (
          id, ts, server, direction, platform, method, url, host, path,
          event_name, status, duration_ms, headers_json, request_body, response_body, note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        record.id,
        record.ts,
        record.server,
        record.direction,
        record.platform,
        record.method,
        record.url,
        record.host,
        record.path,
        record.eventName,
        record.status,
        record.durationMs,
        JSON.stringify(record.headers),
        record.requestBody,
        record.responseBody,
        record.note,
      );

    this.emit('entry', record);
    return record;
  }

  query(filter: LogQuery = {}): LogEntry[] {
    return this.queryPage(filter).entries;
  }

  queryPage(filter: LogQuery = {}): { readonly entries: LogEntry[]; readonly totalMatching: number } {
    const limit = Math.min(Math.max(filter.limit ?? 200, 1), 1000);
    const offset = Math.max(filter.offset ?? 0, 0);
    const { whereSql, params } = buildWhereClause(filter);

    const countRow = this.#db
      .prepare(`SELECT COUNT(*) AS cnt FROM logs ${whereSql}`)
      .get(...params) as { readonly cnt: number } | undefined;

    const rows = this.#db
      .prepare(`SELECT * FROM logs ${whereSql} ORDER BY ts DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as unknown as SqlLogRow[];

    return {
      entries: rows.map(rowToEntry),
      totalMatching: countRow?.cnt ?? 0,
    };
  }

  stats(sinceTs = '', hideInternals = false, hideOther = false): LogStats {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (sinceTs) {
      clauses.push('ts >= ?');
      params.push(sinceTs);
    }
    if (hideInternals) {
      clauses.push(
        "NOT (direction = 'outgoing' AND host = 'www.googletagmanager.com' AND (path LIKE '/sgtm/a%' OR path LIKE '/server.js%'))",
      );
    }
    if (hideOther) {
      clauses.push("platform != 'other'");
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';

    const summary = this.#db
      .prepare(`
        SELECT
          COUNT(*) AS total,
          COALESCE(SUM(CASE WHEN direction = 'incoming' THEN 1 ELSE 0 END), 0) AS incoming,
          COALESCE(SUM(CASE WHEN direction = 'outgoing' THEN 1 ELSE 0 END), 0) AS outgoing,
          COALESCE(SUM(CASE WHEN status >= 400 THEN 1 ELSE 0 END), 0) AS errors
        FROM logs ${whereSql}
      `)
      .get(...params) as
      | {
          readonly total: number;
          readonly incoming: number;
          readonly outgoing: number;
          readonly errors: number;
        }
      | undefined;

    const platformRows = this.#db
      .prepare(`SELECT platform, COUNT(*) AS cnt FROM logs ${whereSql} GROUP BY platform`)
      .all(...params) as unknown as Array<{ readonly platform: string; readonly cnt: number }>;

    const byPlatform: Record<string, number> = {};
    for (const row of platformRows) {
      byPlatform[row.platform] = row.cnt;
    }

    return {
      total: summary?.total ?? 0,
      incoming: summary?.incoming ?? 0,
      outgoing: summary?.outgoing ?? 0,
      errors: summary?.errors ?? 0,
      byPlatform,
    };
  }

  health(): ResourceHealth {
    const dbBytes = statBytes(this.dbPath);
    const walBytes = statBytes(`${this.dbPath}-wal`) + statBytes(`${this.dbPath}-shm`);
    const legacyJsonlBytes = this.legacyJsonlPath ? statBytes(this.legacyJsonlPath) : 0;
    const totalDiskBytes = dbBytes + walBytes + legacyJsonlBytes;

    const mem = process.memoryUsage();
    const warnings: string[] = [];

    if (totalDiskBytes >= this.diskWarnBytes) {
      warnings.push(
        `Log storage on disk (${formatMiB(totalDiskBytes)}) exceeds ${formatMiB(this.diskWarnBytes)} threshold.`,
      );
    }
    if (mem.rss >= this.memoryWarnBytes) {
      warnings.push(
        `Process memory RSS (${formatMiB(mem.rss)}) exceeds ${formatMiB(this.memoryWarnBytes)} threshold.`,
      );
    }

    return {
      dbBytes,
      walBytes,
      legacyJsonlBytes,
      totalDiskBytes,
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      diskWarnBytes: this.diskWarnBytes,
      memoryWarnBytes: this.memoryWarnBytes,
      retentionHours: this.retentionHours,
      warnings,
    };
  }

  pruneExpired(nowMs = Date.now()): number {
    if (this.retentionHours <= 0) return 0;
    const cutoff = new Date(nowMs - this.retentionHours * 3600 * 1000).toISOString();
    const result = this.#db.prepare('DELETE FROM logs WHERE ts < ?').run(cutoff);
    return Number(result.changes);
  }

  seedDemo(): number {
    const now = Date.now();
    const samples: readonly NewLogEntry[] = [
      {
        ts: new Date(now - 24000).toISOString(),
        server: 'sgtm-dulltakes',
        direction: 'incoming',
        platform: 'ga4',
        method: 'POST',
        host: 'go.dulltakes.golf',
        path: '/g/collect?v=2&tid=G-DULLTAKES&en=page_view',
        url: 'https://go.dulltakes.golf/g/collect?v=2&tid=G-DULLTAKES&en=page_view',
        eventName: 'page_view',
        status: 200,
        durationMs: 11,
        headers: { host: 'go.dulltakes.golf', 'user-agent': 'Mozilla/5.0' },
        requestBody: JSON.stringify({ client_id: '123456.7890', events: [{ name: 'page_view' }] }, null, 2),
      },
      {
        ts: new Date(now - 23500).toISOString(),
        server: 'sgtm-dulltakes',
        direction: 'outgoing',
        platform: 'ga4',
        method: 'POST',
        host: 'www.google-analytics.com',
        path: '/g/collect?v=2&tid=G-DULLTAKES&en=page_view',
        url: 'https://www.google-analytics.com/g/collect?v=2&tid=G-DULLTAKES&en=page_view',
        eventName: 'page_view',
        status: 204,
        durationMs: 42,
        headers: { 'content-type': 'text/plain;charset=UTF-8' },
      },
      {
        ts: new Date(now - 18000).toISOString(),
        server: 'sgtm-dulltakes',
        direction: 'outgoing',
        platform: 'google-ads',
        method: 'GET',
        host: 'www.googleadservices.com',
        path: '/pagead/conversion/123456789/?label=abcDEF',
        url: 'https://www.googleadservices.com/pagead/conversion/123456789/?label=abcDEF',
        eventName: 'purchase',
        status: 200,
        durationMs: 38,
      },
      {
        ts: new Date(now - 12000).toISOString(),
        server: 'sgtm-imagejoin',
        direction: 'incoming',
        platform: 'ga4',
        method: 'POST',
        host: 'go.imagejoin.app',
        path: '/g/collect?v=2&tid=G-IMAGEJOIN&en=sign_up',
        url: 'https://go.imagejoin.app/g/collect?v=2&tid=G-IMAGEJOIN&en=sign_up',
        eventName: 'sign_up',
        status: 200,
        durationMs: 9,
      },
      {
        ts: new Date(now - 11500).toISOString(),
        server: 'sgtm-imagejoin',
        direction: 'outgoing',
        platform: 'meta-capi',
        method: 'POST',
        host: 'graph.facebook.com',
        path: '/v21.0/1122334455/events',
        url: 'https://graph.facebook.com/v21.0/1122334455/events',
        eventName: 'CompleteRegistration',
        status: 400,
        durationMs: 118,
        requestBody: JSON.stringify({ data: [{ event_name: 'CompleteRegistration', user_data: { em: '[REDACTED]' } }] }, null, 2),
        responseBody: JSON.stringify({ error: { message: 'Invalid parameter: user_data.em must be SHA-256 hashed', code: 100 } }, null, 2),
      },
      {
        ts: new Date(now - 5000).toISOString(),
        server: 'sgtm-imagejoin',
        direction: 'outgoing',
        platform: 'tiktok-capi',
        method: 'POST',
        host: 'business-api.tiktok.com',
        path: '/open_api/v1.3/event/track/',
        url: 'https://business-api.tiktok.com/open_api/v1.3/event/track/',
        eventName: 'CompleteRegistration',
        status: 200,
        durationMs: 64,
        responseBody: JSON.stringify({ code: 0, message: 'OK' }, null, 2),
      },
    ];

    for (const s of samples) {
      this.append({ ...s, note: 'demo' });
    }
    return samples.length;
  }

  close(): void {
    if (this.#pruneTimer) {
      clearInterval(this.#pruneTimer);
      this.#pruneTimer = undefined;
    }
    if (this.#db.isOpen) {
      this.#db.close();
    }
  }
}
