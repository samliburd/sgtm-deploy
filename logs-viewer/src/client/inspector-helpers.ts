import type { LogEntry } from '../types.ts';

export function extractQueryParams(urlStr: string): readonly (readonly [string, string])[] {
  if (!urlStr) return [];
  try {
    const parsed = new URL(urlStr, 'http://localhost');
    return [...parsed.searchParams.entries()];
  } catch {
    return [];
  }
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

export function buildCurlCommand(entry: LogEntry): string {
  const parts: string[] = [`curl -X ${entry.method}`];
  const skipHeaders = new Set(['host', 'content-length', 'connection', 'accept-encoding']);

  for (const [key, rawVal] of Object.entries(entry.headers)) {
    if (skipHeaders.has(key.toLowerCase()) || rawVal === undefined) continue;
    const val = Array.isArray(rawVal) ? rawVal.join(', ') : rawVal;
    parts.push(`-H ${shellSingleQuote(`${key}: ${val}`)}`);
  }

  if (entry.requestBody && entry.method !== 'GET' && entry.method !== 'HEAD') {
    parts.push(`--data-raw ${shellSingleQuote(entry.requestBody)}`);
  }

  parts.push(shellSingleQuote(entry.url));
  return parts.join(' \\\n  ');
}

export function findCorrelatedEntries(
  target: LogEntry,
  candidates: readonly LogEntry[],
  windowMs = 3000,
): readonly LogEntry[] {
  const targetMs = Date.parse(target.ts);
  if (!Number.isFinite(targetMs)) return [];

  return candidates.filter((item) => {
    if (item.id === target.id) return false;
    if (item.server !== target.server) return false;
    if (item.direction === target.direction) return false;
    const itemMs = Date.parse(item.ts);
    if (!Number.isFinite(itemMs)) return false;
    return Math.abs(itemMs - targetMs) <= windowMs;
  });
}

export function formatRelativeTime(isoTs: string, nowMs = Date.now()): string {
  const tsMs = Date.parse(isoTs);
  if (!Number.isFinite(tsMs)) return isoTs;

  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(tsMs).toLocaleDateString();
}
