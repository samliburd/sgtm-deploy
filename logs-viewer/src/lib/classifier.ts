import type { PlatformId } from '../types.ts';

interface PlatformRule {
  readonly id: PlatformId;
  readonly patterns: readonly RegExp[];
}

const PLATFORM_RULES: readonly PlatformRule[] = [
  {
    id: 'ga4',
    patterns: [
      /google-analytics\.com/i,
      /analytics\.google\.com/i,
      /\/g\/collect\b/i,
      /\/mp\/collect\b/i,
    ],
  },
  {
    id: 'google-ads',
    patterns: [
      /googleadservices\.com/i,
      /doubleclick\.net/i,
      /googlesyndication\.com/i,
      /ads\.google\.com/i,
      /\/pagead\//i,
      /\/ccm\/collect\b/i,
    ],
  },
  {
    id: 'meta-capi',
    patterns: [
      /graph\.facebook\.com/i,
      /connect\.facebook\.net/i,
      /facebook\.com\/tr/i,
      /conversions-api/i,
    ],
  },
  {
    id: 'tiktok-capi',
    patterns: [
      /business-api\.tiktok\.com/i,
      /analytics\.tiktok\.com/i,
    ],
  },
  {
    id: 'snapchat-capi',
    patterns: [
      /tr\.snapchat\.com/i,
      /adsapi\.snapchat\.com/i,
    ],
  },
  {
    id: 'pinterest-capi',
    patterns: [
      /api\.pinterest\.com/i,
      /ct\.pinterest\.com/i,
    ],
  },
  {
    id: 'linkedin-capi',
    patterns: [
      /api\.linkedin\.com/i,
      /px\.ads\.linkedin\.com/i,
    ],
  },
];

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'proxy-authorization',
]);

const SENSITIVE_KEYS = new Set([
  'access_token',
  'gtm_auth',
  'em',
  'ph',
  'fn',
  'ln',
  'email',
  'phone',
  'first_name',
  'last_name',
]);

const SENSITIVE_QUERY_KEYS = new Set(['gtm_auth', 'access_token', 'auth', 'api_secret']);

export function redactUrl(urlStr = ''): string {
  if (!urlStr) return '';
  try {
    const isAbsolute = /^https?:\/\//i.test(urlStr);
    const parsed = new URL(urlStr, 'http://localhost');
    let changed = false;
    for (const key of [...parsed.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEYS.has(key.toLowerCase())) {
        parsed.searchParams.set(key, '[REDACTED]');
        changed = true;
      }
    }
    if (!changed) return urlStr;
    return isAbsolute ? parsed.toString() : `${parsed.pathname}${parsed.search}`;
  } catch {
    return urlStr;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function classifyPlatform(urlOrHost = '', body = ''): PlatformId {
  const haystack = `${urlOrHost}\n${body}`;
  for (const rule of PLATFORM_RULES) {
    if (rule.patterns.some((re) => re.test(haystack))) {
      return rule.id;
    }
  }
  return 'other';
}

export function extractEventName(urlStr = '', bodyStr = ''): string {
  try {
    const parsed = new URL(urlStr, 'http://localhost');
    const en = parsed.searchParams.get('en') ?? parsed.searchParams.get('event_name');
    if (en) return en;
  } catch {
    // Ignore malformed URLs
  }

  if (bodyStr) {
    try {
      const json: unknown = JSON.parse(bodyStr);
      if (isPlainRecord(json)) {
        if (typeof json.event_name === 'string') return json.event_name;
        if (Array.isArray(json.events) && isPlainRecord(json.events[0]) && typeof json.events[0].name === 'string') {
          return json.events[0].name;
        }
        if (Array.isArray(json.data) && isPlainRecord(json.data[0]) && typeof json.data[0].event_name === 'string') {
          return json.data[0].event_name;
        }
      }
    } catch {
      const match = /(?:^|&)en=([^&\s]+)/.exec(bodyStr);
      if (match?.[1]) return decodeURIComponent(match[1]);
    }
  }

  return '';
}

export function redactHeaders(
  headers: Readonly<Record<string, string | string[] | undefined>> = {},
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SENSITIVE_HEADERS.has(k.toLowerCase()) ? '[REDACTED]' : v;
  }
  return out;
}

export function redactBody(bodyStr = ''): string {
  if (!bodyStr) return '';
  try {
    const json: unknown = JSON.parse(bodyStr);
    const scrub = (val: unknown): unknown => {
      if (Array.isArray(val)) return val.map(scrub);
      if (isPlainRecord(val)) {
        const next: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val)) {
          next[k] = SENSITIVE_KEYS.has(k.toLowerCase()) ? '[REDACTED]' : scrub(v);
        }
        return next;
      }
      return val;
    };
    return JSON.stringify(scrub(json), null, 2);
  } catch {
    return bodyStr.slice(0, 4096);
  }
}
