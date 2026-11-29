import { escapeHtml, highlightJson, highlightPayload } from './highlight.ts';
import { formatExport, parseExportFormat } from './export.ts';
import {
  buildCurlCommand,
  extractQueryParams,
  findCorrelatedEntries,
  formatRelativeTime,
} from './inspector-helpers.ts';
import {
  PLATFORM_LABELS,
  parseDirectionFilter,
  parsePlatformFilter,
  parseServerFilter,
  parseStatusFilter,
  parseTimeRangePreset,
  type DirectionFilter,
  type LogEntry,
  type LogStats,
  type LogsResponse,
  type PlatformFilter,
  type ResourceHealth,
  type ServerConfig,
  type ServerFilter,
  type StatusFilter,
  type TimeRangePreset,
} from '../types.ts';

const PAGE_SIZE = 250;
const SINCE_STORAGE_KEY = 'sgtm_logs_since_ts';
const HIDE_INTERNALS_STORAGE_KEY = 'sgtm_logs_hide_internals';
const HIDE_OTHER_STORAGE_KEY = 'sgtm_logs_hide_other';

interface ViewerState {
  server: ServerFilter;
  direction: DirectionFilter;
  platform: PlatformFilter;
  status: StatusFilter;
  range: TimeRangePreset;
  hideInternals: boolean;
  hideOther: boolean;
  q: string;
  sinceTs: string;
  limit: number;
  totalMatching: number;
  paused: boolean;
  pendingCount: number;
  selectedId: string | null;
  correlatedIds: Set<string>;
  entries: readonly LogEntry[];
}

function loadInitialState(): ViewerState {
  const params = new URLSearchParams(window.location.search);
  const hideParam = params.get('hideInternals');
  const hideStored = window.localStorage.getItem(HIDE_INTERNALS_STORAGE_KEY);
  const hideOtherParam = params.get('hideOther');
  const hideOtherStored = window.localStorage.getItem(HIDE_OTHER_STORAGE_KEY);

  return {
    server: parseServerFilter(params.get('server')),
    direction: parseDirectionFilter(params.get('direction')),
    platform: parsePlatformFilter(params.get('platform')),
    status: parseStatusFilter(params.get('status')),
    range: parseTimeRangePreset(params.get('range')),
    hideInternals: hideParam !== null ? hideParam === '1' : hideStored === '1',
    hideOther: hideOtherParam !== null ? hideOtherParam === '1' : hideOtherStored === '1',
    q: params.get('q') ?? '',
    sinceTs: window.localStorage.getItem(SINCE_STORAGE_KEY) ?? '',
    limit: PAGE_SIZE,
    totalMatching: 0,
    paused: false,
    pendingCount: 0,
    selectedId: null,
    correlatedIds: new Set<string>(),
    entries: [],
  };
}

const state: ViewerState = loadInitialState();

function requireElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing required DOM element: #${id}`);
  }
  return el as T;
}

const workspaceEl = document.querySelector<HTMLElement>('.workspace');
if (!workspaceEl) {
  throw new Error('Missing required .workspace element');
}

const els = {
  tableWrap: requireElement<HTMLDivElement>('tableWrap'),
  body: requireElement<HTMLTableSectionElement>('logsBody'),
  empty: requireElement<HTMLDivElement>('emptyState'),
  loadMoreWrap: requireElement<HTMLDivElement>('loadMoreWrap'),
  loadMoreBtn: requireElement<HTMLButtonElement>('loadMoreBtn'),
  resourceWarning: requireElement<HTMLDivElement>('resourceWarning'),
  workspace: workspaceEl,
  inspector: requireElement<HTMLElement>('inspector'),
  inspectorBody: requireElement<HTMLDivElement>('inspectorBody'),
  copyCurlBtn: requireElement<HTMLButtonElement>('copyCurlBtn'),
  closeInspector: requireElement<HTMLButtonElement>('closeInspector'),
  serverFilter: requireElement<HTMLSelectElement>('serverFilter'),
  serverSubtitle: requireElement<HTMLParagraphElement>('serverSubtitle'),
  directionFilter: requireElement<HTMLSelectElement>('directionFilter'),
  statusFilter: requireElement<HTMLSelectElement>('statusFilter'),
  rangeFilter: requireElement<HTMLSelectElement>('rangeFilter'),
  searchInput: requireElement<HTMLInputElement>('searchInput'),
  controlsBar: requireElement<HTMLElement>('controlsBar'),
  filtersToggleBtn: requireElement<HTMLButtonElement>('filtersToggleBtn'),
  hideInternals: requireElement<HTMLInputElement>('hideInternals'),
  hideOtherBtn: requireElement<HTMLButtonElement>('hideOtherBtn'),
  platformPills: requireElement<HTMLElement>('platformPills'),
  pendingPill: requireElement<HTMLButtonElement>('pendingPill'),
  pauseBtn: requireElement<HTMLButtonElement>('pauseBtn'),
  exportFormat: requireElement<HTMLSelectElement>('exportFormat'),
  exportBtn: requireElement<HTMLButtonElement>('exportBtn'),
  showAllBtn: requireElement<HTMLButtonElement>('showAllBtn'),
  clearBtn: requireElement<HTMLButtonElement>('clearBtn'),
  liveDot: requireElement<HTMLSpanElement>('liveDot'),
  statTotal: requireElement<HTMLElement>('statTotal'),
  statIn: requireElement<HTMLElement>('statIn'),
  statOut: requireElement<HTMLElement>('statOut'),
  statErr: requireElement<HTMLElement>('statErr'),
  statResources: requireElement<HTMLElement>('statResources'),
};

function updateFiltersToggleBadge(): void {
  const activeCount =
    Number(state.server !== 'all') +
    Number(state.direction !== 'all') +
    Number(state.status !== 'all') +
    Number(state.range !== 'all') +
    Number(state.hideInternals) +
    Number(state.hideOther);
  els.filtersToggleBtn.textContent = activeCount > 0 ? `Filters (${activeCount})` : 'Filters';
  els.filtersToggleBtn.classList.toggle('active', activeCount > 0);
}

function syncControlsFromState(): void {
  els.serverFilter.value = state.server;
  els.directionFilter.value = state.direction;
  els.statusFilter.value = state.status;
  els.rangeFilter.value = state.range;
  els.searchInput.value = state.q;
  els.hideInternals.checked = state.hideInternals;
  els.hideOtherBtn.classList.toggle('active', state.hideOther);
  els.hideOtherBtn.setAttribute('aria-pressed', state.hideOther ? 'true' : 'false');
  updateFiltersToggleBadge();

  for (const pill of els.platformPills.querySelectorAll<HTMLButtonElement>('button[data-platform]')) {
    pill.classList.toggle('active', pill.dataset.platform === state.platform);
  }
}

function syncUrlFromState(): void {
  const params = new URLSearchParams();
  if (state.server !== 'all') params.set('server', state.server);
  if (state.direction !== 'all') params.set('direction', state.direction);
  if (state.platform !== 'all') params.set('platform', state.platform);
  if (state.status !== 'all') params.set('status', state.status);
  if (state.range !== 'all') params.set('range', state.range);
  if (state.hideInternals) params.set('hideInternals', '1');
  if (state.hideOther) params.set('hideOther', '1');
  if (state.q.trim()) params.set('q', state.q.trim());

  const qs = params.toString();
  const nextUrl = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
  window.history.replaceState(null, '', nextUrl);
}

function computeEffectiveSinceTs(): string {
  const now = Date.now();
  let rangeSince = '';
  if (state.range === '15m') rangeSince = new Date(now - 15 * 60 * 1000).toISOString();
  else if (state.range === '1h') rangeSince = new Date(now - 60 * 60 * 1000).toISOString();
  else if (state.range === '24h') rangeSince = new Date(now - 24 * 60 * 60 * 1000).toISOString();

  if (!rangeSince) return state.sinceTs;
  if (!state.sinceTs) return rangeSince;
  return rangeSince > state.sinceTs ? rangeSince : state.sinceTs;
}

function statusClass(code: number): string {
  if (code >= 500) return 'status-err';
  if (code >= 400) return 'status-warn';
  return 'status-ok';
}

function formatMb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function updateStats(stats: LogStats | undefined): void {
  if (!stats) return;
  els.statTotal.textContent = String(stats.total);
  els.statIn.textContent = String(stats.incoming);
  els.statOut.textContent = String(stats.outgoing);
  els.statErr.textContent = String(stats.errors);

  for (const pill of els.platformPills.querySelectorAll<HTMLButtonElement>('button[data-platform]')) {
    const plat = pill.dataset.platform ?? 'all';
    const baseLabel = pill.dataset.label ?? pill.textContent ?? plat;
    const count = plat === 'all' ? stats.total : (stats.byPlatform[plat] ?? 0);
    pill.textContent = `${baseLabel} (${count})`;
    pill.classList.toggle('empty-pill', plat !== 'all' && count === 0);
  }
}

function updateHealth(health: ResourceHealth | undefined): void {
  if (!health) return;
  els.statResources.textContent = `${formatMb(health.totalDiskBytes)} / ${formatMb(health.rssBytes)}`;

  if (health.warnings.length > 0) {
    els.resourceWarning.innerHTML = health.warnings.map((w) => escapeHtml(w)).join('<br />');
    els.resourceWarning.classList.remove('hidden');
  } else {
    els.resourceWarning.textContent = '';
    els.resourceWarning.classList.add('hidden');
  }
}

function syncPendingUi(): void {
  if (state.pendingCount > 0) {
    els.pendingPill.textContent = `${state.pendingCount} new`;
    els.pendingPill.classList.remove('hidden');
  } else {
    els.pendingPill.classList.add('hidden');
  }
}

function renderTable(): void {
  const prevScrollTop = els.tableWrap.scrollTop;
  els.exportBtn.disabled = state.entries.length === 0;
  els.showAllBtn.classList.toggle('hidden', !state.sinceTs);
  syncPendingUi();

  if (!state.entries.length) {
    els.body.innerHTML = '';
    els.empty.classList.remove('hidden');
    els.loadMoreWrap.classList.add('hidden');
    return;
  }
  els.empty.classList.add('hidden');

  const nowMs = Date.now();
  els.body.innerHTML = state.entries
    .map((e) => {
      const relTime = formatRelativeTime(e.ts, nowMs);
      const target = `${e.host}${e.path}` || e.url;
      const classes: string[] = [];
      if (e.id === state.selectedId) classes.push('selected');
      else if (state.correlatedIds.has(e.id)) classes.push('correlated');
      return `
        <tr class="${classes.join(' ')}" tabindex="0" data-id="${escapeHtml(e.id)}">
          <td class="mono" title="${escapeHtml(e.ts)}">${escapeHtml(relTime)}</td>
          <td class="mono">${escapeHtml(e.server)}</td>
          <td><span class="badge dir-${escapeHtml(e.direction)}">${escapeHtml(e.direction)}</span></td>
          <td><span class="badge">${escapeHtml(PLATFORM_LABELS[e.platform])}</span></td>
          <td class="mono">${escapeHtml(e.method)}</td>
          <td class="mono ${statusClass(e.status)}">${escapeHtml(e.status || '-')}</td>
          <td class="mono">${escapeHtml(e.eventName || '-')}</td>
          <td class="mono truncate" title="${escapeHtml(e.url)}">${escapeHtml(target)}</td>
          <td class="mono">${escapeHtml(e.durationMs)}ms</td>
        </tr>`;
    })
    .join('');

  els.tableWrap.scrollTop = prevScrollTop;

  const remaining = Math.max(state.totalMatching - state.entries.length, 0);
  if (remaining > 0) {
    els.loadMoreBtn.textContent = `Load More (${remaining} older)`;
    els.loadMoreWrap.classList.remove('hidden');
  } else {
    els.loadMoreWrap.classList.add('hidden');
  }
}

async function copyTextWithFeedback(btn: HTMLButtonElement, text: string): Promise<void> {
  const original = btn.textContent ?? 'Copy';
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied';
  } catch {
    btn.textContent = 'Failed';
  }
  window.setTimeout(() => {
    btn.textContent = original;
  }, 1200);
}

let currentCopyPayloads: Readonly<Record<string, string>> = {};

function showInspector(entry: LogEntry | null): void {
  if (!entry) {
    state.correlatedIds = new Set<string>();
    els.workspace.classList.remove('has-inspector');
    els.inspector.classList.add('hidden');
    return;
  }

  state.selectedId = entry.id;
  const related = findCorrelatedEntries(entry, state.entries, 3000);
  state.correlatedIds = new Set(related.map((r) => r.id));

  els.workspace.classList.add('has-inspector');
  els.inspector.classList.remove('hidden');

  const summaryJson = JSON.stringify(
    {
      timestamp: entry.ts,
      server: entry.server,
      direction: entry.direction,
      platform: PLATFORM_LABELS[entry.platform],
      method: entry.method,
      status: entry.status,
      durationMs: entry.durationMs,
      eventName: entry.eventName || null,
      url: entry.url,
      note: entry.note || null,
    },
    null,
    2,
  );
  const headersJson = JSON.stringify(entry.headers, null, 2);
  const queryParams = extractQueryParams(entry.url);

  currentCopyPayloads = {
    summary: summaryJson,
    headers: headersJson,
    requestBody: entry.requestBody,
    responseBody: entry.responseBody,
    curl: buildCurlCommand(entry),
  };

  const querySection =
    queryParams.length > 0
      ? `
      <div class="section-head"><h3>Query Parameters</h3></div>
      <table class="kv-table">
        <tbody>
          ${queryParams
            .map(
              ([k, v]) =>
                `<tr><td class="kv-key">${escapeHtml(k)}</td><td class="kv-val">${escapeHtml(v)}</td></tr>`,
            )
            .join('')}
        </tbody>
      </table>`
      : '';

  const relatedSection =
    related.length > 0
      ? `
      <div class="section-head"><h3>Related Requests (±3s)</h3></div>
      <div class="related-list">
        ${related
          .map(
            (r) => `
            <button class="related-item" type="button" data-related-id="${escapeHtml(r.id)}">
              <span><span class="badge dir-${escapeHtml(r.direction)}">${escapeHtml(r.direction)}</span> <span class="badge">${escapeHtml(PLATFORM_LABELS[r.platform])}</span> <span class="mono">${escapeHtml(r.method)} ${escapeHtml(r.host)}${escapeHtml(r.path)}</span></span>
              <span class="mono ${statusClass(r.status)}">${escapeHtml(r.status)}</span>
            </button>`,
          )
          .join('')}
      </div>`
      : '';

  els.inspectorBody.innerHTML = `
    <div class="section-head">
      <h3>Summary</h3>
      <button class="btn secondary small" type="button" data-copy-key="summary">Copy</button>
    </div>
    <pre><code>${highlightJson(summaryJson)}</code></pre>
    ${querySection}
    <div class="section-head">
      <h3>Headers</h3>
      <button class="btn secondary small" type="button" data-copy-key="headers">Copy</button>
    </div>
    <pre><code>${highlightJson(headersJson)}</code></pre>
    <div class="section-head">
      <h3>Request Body</h3>
      <button class="btn secondary small" type="button" data-copy-key="requestBody">Copy</button>
    </div>
    <pre><code>${highlightPayload(entry.requestBody)}</code></pre>
    <div class="section-head">
      <h3>Response Body</h3>
      <button class="btn secondary small" type="button" data-copy-key="responseBody">Copy</button>
    </div>
    <pre><code>${highlightPayload(entry.responseBody)}</code></pre>
    ${relatedSection}
  `;
  els.inspectorBody.scrollTop = 0;
  els.inspector.scrollTop = 0;
  renderTable();
}

function syncServers(servers: readonly ServerConfig[] | undefined): void {
  if (!servers) return;
  const current = state.server;
  els.serverFilter.innerHTML = '';

  const allOpt = document.createElement('option');
  allOpt.value = 'all';
  allOpt.textContent = 'All active servers';
  els.serverFilter.append(allOpt);

  for (const s of servers) {
    const opt = document.createElement('option');
    opt.value = s.name;
    opt.textContent = `${s.name} (${s.publicHost})`;
    els.serverFilter.append(opt);
  }
  els.serverFilter.value = current;
  if (els.serverFilter.value !== current) {
    els.serverFilter.value = 'all';
  }

  if (servers.length > 0) {
    els.serverSubtitle.textContent = `Active tagging servers (${servers.map((s) => s.name).join(', ')})`;
  } else {
    els.serverSubtitle.textContent = 'Active tagging servers';
  }
}

async function fetchLogs(): Promise<void> {
  syncUrlFromState();
  const params = new URLSearchParams({
    server: state.server,
    direction: state.direction,
    platform: state.platform,
    status: state.status,
    q: state.q,
    sinceTs: computeEffectiveSinceTs(),
    hideInternals: state.hideInternals ? '1' : '0',
    hideOther: state.hideOther ? '1' : '0',
    limit: String(state.limit),
  });
  const res = await fetch(`/api/logs?${params}`);
  const data = (await res.json()) as LogsResponse;
  state.entries = data.entries;
  state.totalMatching = data.totalMatching;
  state.pendingCount = 0;
  syncServers(data.servers);
  updateStats(data.stats);
  updateHealth(data.health);
  els.inspectorBody.scrollTop = 0;
  els.inspector.scrollTop = 0;
  renderTable();
}

function selectRowById(id: string | undefined): void {
  if (!id) return;
  const found = state.entries.find((item) => item.id === id) ?? null;
  showInspector(found);
}

els.filtersToggleBtn.addEventListener('click', () => {
  const open = els.controlsBar.classList.toggle('filters-open');
  els.filtersToggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
});

els.serverFilter.addEventListener('change', () => {
  state.server = parseServerFilter(els.serverFilter.value);
  state.limit = PAGE_SIZE;
  updateFiltersToggleBadge();
  void fetchLogs();
});

els.directionFilter.addEventListener('change', () => {
  state.direction = parseDirectionFilter(els.directionFilter.value);
  state.limit = PAGE_SIZE;
  updateFiltersToggleBadge();
  void fetchLogs();
});

els.statusFilter.addEventListener('change', () => {
  state.status = parseStatusFilter(els.statusFilter.value);
  state.limit = PAGE_SIZE;
  updateFiltersToggleBadge();
  void fetchLogs();
});

els.rangeFilter.addEventListener('change', () => {
  state.range = parseTimeRangePreset(els.rangeFilter.value);
  state.limit = PAGE_SIZE;
  updateFiltersToggleBadge();
  void fetchLogs();
});

els.hideInternals.addEventListener('change', () => {
  state.hideInternals = els.hideInternals.checked;
  window.localStorage.setItem(HIDE_INTERNALS_STORAGE_KEY, state.hideInternals ? '1' : '0');
  state.limit = PAGE_SIZE;
  updateFiltersToggleBadge();
  void fetchLogs();
});

els.hideOtherBtn.addEventListener('click', () => {
  state.hideOther = !state.hideOther;
  window.localStorage.setItem(HIDE_OTHER_STORAGE_KEY, state.hideOther ? '1' : '0');
  if (state.hideOther && state.platform === 'other') {
    state.platform = 'all';
    syncControlsFromState();
  } else {
    els.hideOtherBtn.classList.toggle('active', state.hideOther);
    els.hideOtherBtn.setAttribute('aria-pressed', state.hideOther ? 'true' : 'false');
    updateFiltersToggleBadge();
  }
  state.limit = PAGE_SIZE;
  void fetchLogs();
});

let searchTimer: number | undefined;
els.searchInput.addEventListener('input', () => {
  window.clearTimeout(searchTimer);
  searchTimer = window.setTimeout(() => {
    state.q = els.searchInput.value;
    state.limit = PAGE_SIZE;
    void fetchLogs();
  }, 180);
});

els.platformPills.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const btn = target.closest<HTMLButtonElement>('button[data-platform]');
  if (!btn) return;
  for (const pill of els.platformPills.querySelectorAll('.pill')) {
    pill.classList.remove('active');
  }
  btn.classList.add('active');
  state.platform = parsePlatformFilter(btn.dataset.platform ?? null);
  if (state.platform === 'other' && state.hideOther) {
    state.hideOther = false;
    window.localStorage.setItem(HIDE_OTHER_STORAGE_KEY, '0');
    syncControlsFromState();
  }
  state.limit = PAGE_SIZE;
  void fetchLogs();
});

els.body.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const row = target.closest<HTMLTableRowElement>('tr[data-id]');
  if (!row) return;
  selectRowById(row.dataset.id);
});

els.body.addEventListener('keydown', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;
  const row = target.closest<HTMLTableRowElement>('tr[data-id]');
  if (!row) return;

  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    selectRowById(row.dataset.id);
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    const next = row.nextElementSibling;
    if (next instanceof HTMLTableRowElement) {
      next.focus();
      selectRowById(next.dataset.id);
    }
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    const prev = row.previousElementSibling;
    if (prev instanceof HTMLTableRowElement) {
      prev.focus();
      selectRowById(prev.dataset.id);
    }
  }
});

els.inspectorBody.addEventListener('click', (event) => {
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;

  const copyBtn = target.closest<HTMLButtonElement>('button[data-copy-key]');
  if (copyBtn) {
    const key = copyBtn.dataset.copyKey ?? '';
    void copyTextWithFeedback(copyBtn, currentCopyPayloads[key] ?? '');
    return;
  }

  const relatedBtn = target.closest<HTMLButtonElement>('button[data-related-id]');
  if (relatedBtn) {
    selectRowById(relatedBtn.dataset.relatedId);
  }
});

els.copyCurlBtn.addEventListener('click', () => {
  void copyTextWithFeedback(els.copyCurlBtn, currentCopyPayloads.curl ?? '');
});

els.closeInspector.addEventListener('click', () => {
  state.selectedId = null;
  showInspector(null);
  els.inspectorBody.scrollTop = 0;
  els.inspector.scrollTop = 0;
  renderTable();
});

els.pendingPill.addEventListener('click', () => {
  els.tableWrap.scrollTop = 0;
  void fetchLogs();
});

els.pauseBtn.addEventListener('click', () => {
  state.paused = !state.paused;
  els.pauseBtn.textContent = state.paused ? 'Resume Live' : 'Pause Live';
  els.liveDot.classList.toggle('paused', state.paused);
  if (!state.paused) void fetchLogs();
});

els.exportBtn.addEventListener('click', () => {
  if (!state.entries.length) return;
  const format = parseExportFormat(els.exportFormat.value);
  const { content, mimeType, extension } = formatExport(state.entries, format, {
    server: state.server,
    direction: state.direction,
    platform: state.platform,
    status: state.status,
    q: state.q,
  });

  const stamp = new Date().toISOString().replaceAll(':', '-').slice(0, 19);
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `sgtm-logs-${stamp}.${extension}`;
  document.body.append(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
});

els.clearBtn.addEventListener('click', () => {
  state.sinceTs = new Date().toISOString();
  window.localStorage.setItem(SINCE_STORAGE_KEY, state.sinceTs);
  state.selectedId = null;
  state.limit = PAGE_SIZE;
  showInspector(null);
  void fetchLogs();
});

els.showAllBtn.addEventListener('click', () => {
  state.sinceTs = '';
  window.localStorage.removeItem(SINCE_STORAGE_KEY);
  state.limit = PAGE_SIZE;
  void fetchLogs();
});

els.loadMoreBtn.addEventListener('click', () => {
  state.limit = Math.min(state.limit + PAGE_SIZE, 1000);
  void fetchLogs();
});

document.addEventListener('keydown', (event) => {
  const active = document.activeElement;
  const isTyping = active instanceof HTMLInputElement || active instanceof HTMLSelectElement || active instanceof HTMLTextAreaElement;

  if (event.key === '/' && !isTyping) {
    event.preventDefault();
    els.searchInput.focus();
    els.searchInput.select();
  } else if (event.key === 'Escape' && state.selectedId !== null) {
    state.selectedId = null;
    showInspector(null);
    renderTable();
  }
});

const stream = new EventSource('/api/stream');
stream.addEventListener('entry', () => {
  if (state.paused) return;
  if (els.tableWrap.scrollTop > 20) {
    state.pendingCount += 1;
    syncPendingUi();
    return;
  }
  void fetchLogs();
});

syncControlsFromState();
void fetchLogs();
