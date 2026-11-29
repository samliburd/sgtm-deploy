import {
  PLATFORM_LABELS,
  type DirectionFilter,
  type LogEntry,
  type PlatformFilter,
  type ServerFilter,
  type StatusFilter,
} from '../types.ts';

export type ExportFormat = 'json' | 'csv' | 'txt' | 'md' | 'jsonl';

export interface ExportFilters {
  readonly server: ServerFilter;
  readonly direction: DirectionFilter;
  readonly platform: PlatformFilter;
  readonly status: StatusFilter;
  readonly q: string;
}

export interface ExportResult {
  readonly content: string;
  readonly mimeType: string;
  readonly extension: ExportFormat;
}

export function parseExportFormat(value: string): ExportFormat {
  if (value === 'json' || value === 'csv' || value === 'txt' || value === 'md' || value === 'jsonl') {
    return value;
  }
  return 'json';
}

function csvCell(value: unknown): string {
  const str = String(value ?? '');
  if (/[",\r\n]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

function formatCsv(entries: readonly LogEntry[]): string {
  const columns = [
    'id',
    'ts',
    'server',
    'direction',
    'platform',
    'method',
    'status',
    'durationMs',
    'eventName',
    'host',
    'path',
    'url',
    'headers',
    'requestBody',
    'responseBody',
    'note',
  ] as const;

  const lines = [columns.join(',')];
  for (const e of entries) {
    lines.push(
      [
        e.id,
        e.ts,
        e.server,
        e.direction,
        PLATFORM_LABELS[e.platform],
        e.method,
        e.status,
        e.durationMs,
        e.eventName,
        e.host,
        e.path,
        e.url,
        JSON.stringify(e.headers),
        e.requestBody,
        e.responseBody,
        e.note,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return `${lines.join('\n')}\n`;
}

function formatTxt(entries: readonly LogEntry[], filters: ExportFilters, exportedAt: string): string {
  const lines: string[] = [
    `sGTM Request Logs Export (${exportedAt})`,
    `Count: ${entries.length} | Filters: server=${filters.server} direction=${filters.direction} platform=${filters.platform} status=${filters.status} q=${JSON.stringify(filters.q)}`,
    '='.repeat(80),
  ];

  entries.forEach((e, idx) => {
    lines.push(
      `[${idx + 1}] ${e.ts} | ${e.server} | ${e.direction.toUpperCase()} | ${PLATFORM_LABELS[e.platform]} | ${e.method} ${e.status} (${e.durationMs}ms)`,
    );
    lines.push(`URL: ${e.url}`);
    if (e.eventName) lines.push(`Event: ${e.eventName}`);
    if (e.note) lines.push(`Note: ${e.note}`);
    if (Object.keys(e.headers).length > 0) {
      lines.push(`Headers: ${JSON.stringify(e.headers)}`);
    }
    if (e.requestBody) {
      lines.push('Request Body:');
      lines.push(e.requestBody);
    }
    if (e.responseBody) {
      lines.push('Response Body:');
      lines.push(e.responseBody);
    }
    lines.push('-'.repeat(80));
  });

  return `${lines.join('\n')}\n`;
}

function fenceFor(content: string): string {
  const matches = content.match(/`{3,}/g);
  const maxLen = matches ? Math.max(...matches.map((m) => m.length)) : 2;
  return '`'.repeat(Math.max(3, maxLen + 1));
}

function fencedBlock(content: string, langHint = ''): string {
  const fence = fenceFor(content);
  return `${fence}${langHint}\n${content}\n${fence}`;
}

function inferBodyLang(body: string): string {
  const trimmed = body.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json';
  return 'text';
}

function mdTableCell(value: unknown): string {
  return String(value ?? '').replaceAll('|', '\\|').replaceAll(/[\r\n]+/g, ' ');
}

function formatMarkdown(entries: readonly LogEntry[], filters: ExportFilters, exportedAt: string): string {
  const lines: string[] = [
    '# sGTM Request Logs',
    '',
    `- **Exported:** ${exportedAt}`,
    `- **Count:** ${entries.length}`,
    `- **Filters:** \`server=${filters.server}\`, \`direction=${filters.direction}\`, \`platform=${filters.platform}\`, \`status=${filters.status}\`, \`q=${filters.q || '*'}\``,
    '',
    '## Summary',
    '',
    '| # | Time | Server | Dir | Platform | Method | Status | Event | URL | Latency |',
    '| ---: | :--- | :--- | :--- | :--- | :--- | ---: | :--- | :--- | ---: |',
  ];

  entries.forEach((e, idx) => {
    lines.push(
      `| ${idx + 1} | ${mdTableCell(e.ts)} | ${mdTableCell(e.server)} | ${mdTableCell(e.direction)} | ${mdTableCell(PLATFORM_LABELS[e.platform])} | ${mdTableCell(e.method)} | ${e.status} | ${mdTableCell(e.eventName || '-')} | ${mdTableCell(e.url)} | ${e.durationMs}ms |`,
    );
  });

  lines.push('', '## Request Details', '');

  entries.forEach((e, idx) => {
    lines.push(`### ${idx + 1}. ${e.method} ${e.host}${e.path} (${e.status} · ${e.direction})`);
    lines.push('');
    lines.push(`- **Server:** \`${e.server}\` | **Platform:** ${PLATFORM_LABELS[e.platform]} | **Timestamp:** \`${e.ts}\` | **Latency:** ${e.durationMs}ms`);
    if (e.eventName) lines.push(`- **Event:** \`${e.eventName}\``);
    if (e.note) lines.push(`- **Note:** ${e.note}`);

    if (Object.keys(e.headers).length > 0) {
      lines.push('', '**Headers**', '', fencedBlock(JSON.stringify(e.headers, null, 2), 'json'));
    }
    if (e.requestBody) {
      lines.push('', '**Request Body**', '', fencedBlock(e.requestBody, inferBodyLang(e.requestBody)));
    }
    if (e.responseBody) {
      lines.push('', '**Response Body**', '', fencedBlock(e.responseBody, inferBodyLang(e.responseBody)));
    }
    lines.push('');
  });

  return `${lines.join('\n')}\n`;
}

export function formatExport(
  entries: readonly LogEntry[],
  format: ExportFormat,
  filters: ExportFilters,
  exportedAt = new Date().toISOString(),
): ExportResult {
  switch (format) {
    case 'json':
      return {
        content: `${JSON.stringify({ exportedAt, count: entries.length, filters, entries }, null, 2)}\n`,
        mimeType: 'application/json; charset=utf-8',
        extension: 'json',
      };
    case 'jsonl':
      return {
        content: entries.length ? `${entries.map((e) => JSON.stringify(e)).join('\n')}\n` : '',
        mimeType: 'application/x-ndjson; charset=utf-8',
        extension: 'jsonl',
      };
    case 'csv':
      return {
        content: formatCsv(entries),
        mimeType: 'text/csv; charset=utf-8',
        extension: 'csv',
      };
    case 'txt':
      return {
        content: formatTxt(entries, filters, exportedAt),
        mimeType: 'text/plain; charset=utf-8',
        extension: 'txt',
      };
    case 'md':
      return {
        content: formatMarkdown(entries, filters, exportedAt),
        mimeType: 'text/markdown; charset=utf-8',
        extension: 'md',
      };
    default: {
      const _exhaustive: never = format;
      return _exhaustive;
    }
  }
}
