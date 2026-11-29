export type ActiveServer = string;
export type ServerFilter = 'all' | ActiveServer;

export interface ServerConfig {
  readonly name: string;
  readonly publicHost: string;
  readonly targetPort: number;
  readonly tapPort: number;
  readonly mitmPort: number;
}

export type Direction = 'incoming' | 'outgoing';
export type DirectionFilter = 'all' | Direction;

export type PlatformId =
  | 'ga4'
  | 'google-ads'
  | 'meta-capi'
  | 'tiktok-capi'
  | 'snapchat-capi'
  | 'pinterest-capi'
  | 'linkedin-capi'
  | 'other';
export type PlatformFilter = 'all' | PlatformId;

export type StatusFilter = 'all' | '2xx' | '4xx' | '5xx';
export type TimeRangePreset = 'all' | '15m' | '1h' | '24h';

export interface LogEntry {
  readonly id: string;
  readonly ts: string;
  readonly server: ActiveServer;
  readonly direction: Direction;
  readonly platform: PlatformId;
  readonly method: string;
  readonly url: string;
  readonly host: string;
  readonly path: string;
  readonly eventName: string;
  readonly status: number;
  readonly durationMs: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly requestBody: string;
  readonly responseBody: string;
  readonly note: string;
}

export interface NewLogEntry {
  readonly id?: string;
  readonly ts?: string;
  readonly server: ActiveServer;
  readonly direction: Direction;
  readonly platform?: PlatformId;
  readonly method?: string;
  readonly url?: string;
  readonly host?: string;
  readonly path?: string;
  readonly eventName?: string;
  readonly status?: number;
  readonly durationMs?: number;
  readonly headers?: Readonly<Record<string, string | string[] | undefined>>;
  readonly requestBody?: string;
  readonly responseBody?: string;
  readonly note?: string;
}

export interface LogQuery {
  readonly server?: ServerFilter;
  readonly direction?: DirectionFilter;
  readonly platform?: PlatformFilter;
  readonly status?: StatusFilter;
  readonly q?: string;
  readonly sinceTs?: string;
  readonly hideInternals?: boolean;
  readonly hideOther?: boolean;
  readonly limit?: number;
  readonly offset?: number;
}

export interface LogStats {
  readonly total: number;
  readonly incoming: number;
  readonly outgoing: number;
  readonly errors: number;
  readonly byPlatform: Readonly<Record<string, number>>;
}

export interface ResourceHealth {
  readonly dbBytes: number;
  readonly walBytes: number;
  readonly legacyJsonlBytes: number;
  readonly totalDiskBytes: number;
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  readonly diskWarnBytes: number;
  readonly memoryWarnBytes: number;
  readonly retentionHours: number;
  readonly warnings: readonly string[];
}

export interface LogsResponse {
  readonly entries: readonly LogEntry[];
  readonly totalMatching: number;
  readonly stats: LogStats;
  readonly health: ResourceHealth;
  readonly servers?: readonly ServerConfig[];
}

export const PLATFORM_LABELS = {
  ga4: 'GA4',
  'google-ads': 'Google Ads',
  'meta-capi': 'Meta CAPI',
  'tiktok-capi': 'TikTok CAPI',
  'snapchat-capi': 'Snapchat CAPI',
  'pinterest-capi': 'Pinterest CAPI',
  'linkedin-capi': 'LinkedIn CAPI',
  other: 'Other',
} as const satisfies Record<PlatformId, string>;

const SAFE_SERVER_RE = /^[a-zA-Z0-9._-]+$/;

export function parseServerFilter(value: string | null): ServerFilter {
  if (!value || value === 'all') return 'all';
  return SAFE_SERVER_RE.test(value) ? value : 'all';
}

export function parseDirectionFilter(value: string | null): DirectionFilter {
  if (value === 'incoming' || value === 'outgoing') return value;
  return 'all';
}

export function parsePlatformFilter(value: string | null): PlatformFilter {
  if (value !== null && value in PLATFORM_LABELS) {
    return value as PlatformId;
  }
  return 'all';
}

export function parseStatusFilter(value: string | null): StatusFilter {
  if (value === '2xx' || value === '4xx' || value === '5xx') return value;
  return 'all';
}

export function parseTimeRangePreset(value: string | null): TimeRangePreset {
  if (value === '15m' || value === '1h' || value === '24h') return value;
  return 'all';
}

export function parsePositiveInt(value: string | null, fallback: number, max = 1000): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return Math.min(Math.floor(parsed), max);
}

export function parseNonNegativeInt(value: string | null, fallback = 0): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.floor(parsed);
}
