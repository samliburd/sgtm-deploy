import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import * as sass from 'sass';
import { LogStore } from '../src/lib/store.ts';
import {
  parseDirectionFilter,
  parseNonNegativeInt,
  parsePlatformFilter,
  parsePositiveInt,
  parseServerFilter,
  parseStatusFilter,
} from '../src/types.ts';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const SCSS_ENTRY = path.join(ROOT_DIR, 'src', 'styles', 'main.scss');
const COMPILED_CSS = path.join(PUBLIC_DIR, 'styles.css');

const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function findChromeExecutable(): string | null {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/bin/chromium',
  ];
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

class CdpSession {
  private readonly ws: WebSocket;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
      };
      if (typeof msg.id !== 'number') return;
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (msg.error) {
        entry.reject(new Error(msg.error.message ?? 'CDP error'));
      } else {
        entry.resolve(msg.result ?? {});
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', () => reject(new Error(`Failed to connect CDP WebSocket: ${wsUrl}`)), {
        once: true,
      });
    });
    const session = new CdpSession(ws);
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    return session;
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJson<T>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    const exception = res.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
    if (exception) {
      throw new Error(exception.exception?.description ?? exception.text ?? 'Runtime.evaluate exception');
    }
    const result = res.result as { value?: T } | undefined;
    return result?.value as T;
  }

  async setViewport(width: number, height: number, mobile: boolean): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: mobile ? 2 : 1,
      mobile,
    });
    await this.send('Emulation.setTouchEmulationEnabled', {
      enabled: mobile,
    });
  }

  close(): void {
    this.ws.close();
  }
}

async function launchHeadlessChrome(
  chromePath: string,
  targetUrl: string,
  userDataDir: string,
): Promise<{ proc: ChildProcess; debugPort: number }> {
  const proc = spawn(
    chromePath,
    [
      '--headless',
      '--disable-gpu',
      '--no-sandbox',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      targetUrl,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );

  const debugPort = await new Promise<number>((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools port. stderr:\n${stderr}`));
    }, 10_000);

    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
      if (match?.[1]) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });

    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely (${code}). stderr:\n${stderr}`));
    });
  });

  return { proc, debugPort };
}

async function waitForPageWsUrl(debugPort: number, targetHostPrefix: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    const targets = (await res.json()) as Array<{ type?: string; url?: string; webSocketDebuggerUrl?: string }>;
    const page = targets.find((t) => t.type === 'page' && t.url?.startsWith(targetHostPrefix) && t.webSocketDebuggerUrl);
    if (page?.webSocketDebuggerUrl) {
      return page.webSocketDebuggerUrl;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Timed out waiting for Chrome page target');
}

function startFixtureServer(store: LogStore): http.Server {
  return http.createServer((req, res) => {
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
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(
        JSON.stringify({
          entries,
          totalMatching,
          stats: store.stats(sinceTs, hideInternals, hideOther),
          health: store.health(),
          servers: [
            { name: 'sgtm-dulltakes', publicHost: 'go.dulltakes.golf', targetPort: 8080, tapPort: 8100, mitmPort: 8200 },
            { name: 'sgtm-imagejoin', publicHost: 'go.imagejoin.app', targetPort: 8082, tapPort: 8101, mitmPort: 8201 },
          ],
        }),
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/stream') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
      });
      res.write('event: ready\ndata: {}\n\n');
      return;
    }

    const safePath = url.pathname === '/' ? '/index.html' : url.pathname;
    const resolved = path.resolve(PUBLIC_DIR, `.${safePath}`);
    if (!resolved.startsWith(PUBLIC_DIR) || !fs.existsSync(resolved)) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const ext = path.extname(resolved);
    res.writeHead(200, { 'content-type': MIME_TYPES[ext] ?? 'application/octet-stream' });
    fs.createReadStream(resolved).pipe(res);
  });
}

test('compiled SCSS and HTML uphold theme tokens, accessibility, and mobile CSS rules', () => {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1" \/>/);
  assert.match(html, /id="filtersToggleBtn"/);
  assert.match(html, /id="hideOtherBtn"/);
  assert.match(html, /id="controlsDrawer"/);

  const sassOut = sass.compile(SCSS_ENTRY, { style: 'expanded', sourceMap: false }).css;
  const compiled = fs.readFileSync(COMPILED_CSS, 'utf8');
  assert.equal(compiled.trim(), sassOut.trim(), 'public/styles.css must match compiled SCSS (run npm run build)');

  assert.match(compiled, /color-scheme:\s*dark/);
  assert.match(compiled, /--bg:\s*#0d1117/);
  assert.match(compiled, /:focus-visible\s*\{/);
  assert.match(compiled, /@media \(max-width:\s*640px\)/);
  assert.match(compiled, /@media \(max-width:\s*960px\)/);
  assert.match(compiled, /min-height:\s*40px/);
  assert.match(compiled, /font-size:\s*16px/);
});

const chromePath = findChromeExecutable();

test('live Chromium renders desktop and mobile layouts cleanly without overflow or tiny touch targets', { skip: !chromePath }, async () => {
  assert.ok(chromePath);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgtm-layout-test-'));
  const store = new LogStore(path.join(tmpDir, 'logs.db'));
  store.seedDemo();
  // Seed extra rows with very long URLs and correlated ±3s entries to stress wrapping & Load More
  const longQuery = 'very_long_param_value='.repeat(8);
  for (let i = 0; i < 252; i++) {
    store.append({
      server: i % 2 === 0 ? 'sgtm-dulltakes' : 'sgtm-imagejoin',
      direction: i % 3 === 0 ? 'incoming' : 'outgoing',
      platform: i % 5 === 0 ? 'ga4' : 'other',
      method: 'POST',
      host: 'www.googletagmanager.com',
      path: `/server.js?id=GTM-LONG${i}&${longQuery}`,
      url: `https://www.googletagmanager.com/server.js?id=GTM-LONG${i}&${longQuery}`,
      eventName: i % 5 === 0 ? 'purchase' : '',
      status: i === 0 ? 500 : 200,
      durationMs: 42,
      headers: { 'content-type': 'application/json', 'x-very-long-header': 'abc'.repeat(30) },
      requestBody: JSON.stringify({ nested: { token: 'ok', url: `https://example.com/${longQuery}` } }),
      responseBody: '{"status":"ok"}',
    });
  }

  const server = startFixtureServer(store);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr !== 'string');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  let chromeProc: ChildProcess | null = null;
  let cdp: CdpSession | null = null;

  try {
    const profileDir = path.join(tmpDir, 'chrome-profile');
    const launched = await launchHeadlessChrome(chromePath, `${baseUrl}/`, profileDir);
    chromeProc = launched.proc;

    const wsUrl = await waitForPageWsUrl(launched.debugPort, baseUrl);
    cdp = await CdpSession.connect(wsUrl);

    // Wait until client fetches logs and populates table rows
    const deadline = Date.now() + 10_000;
    let rowCount = 0;
    while (Date.now() < deadline) {
      rowCount = await cdp.evalJson<number>(`document.querySelectorAll('#logsBody tr').length`);
      if (rowCount >= 250) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(rowCount, 250);

    // 1. Desktop (1440x900) layout & inspector verification
    await cdp.setViewport(1440, 900, false);
    const desktop = await cdp.evalJson<{
      overflowX: number;
      bodyBg: string;
      filtersBtnDisplay: string;
      tableTop: number;
      tableHeight: number;
      cols: string;
      tableRight: number;
      inspectorLeft: number;
      inspectorRight: number;
      preOverflowCount: number;
    }>(`(() => {
      document.querySelector('#logsBody tr')?.click();
      const docEl = document.documentElement;
      const t = document.querySelector('.table-wrap').getBoundingClientRect();
      const insp = document.querySelector('#inspector').getBoundingClientRect();
      const pres = Array.from(document.querySelectorAll('#inspectorBody pre'));
      return {
        overflowX: docEl.scrollWidth - docEl.clientWidth,
        bodyBg: getComputedStyle(document.body).backgroundColor,
        filtersBtnDisplay: getComputedStyle(document.querySelector('#filtersToggleBtn')).display,
        tableTop: Math.round(t.top),
        tableHeight: Math.round(t.height),
        cols: getComputedStyle(document.querySelector('.workspace')).gridTemplateColumns,
        tableRight: Math.round(t.right),
        inspectorLeft: Math.round(insp.left),
        inspectorRight: Math.round(insp.right),
        preOverflowCount: pres.filter((p) => p.scrollWidth > p.clientWidth + 2).length,
      };
    })()`);

    assert.equal(desktop.overflowX, 0, 'Desktop viewport must not horizontally overflow');
    assert.equal(desktop.bodyBg, 'rgb(13, 17, 23)');
    assert.equal(desktop.filtersBtnDisplay, 'none', 'Mobile Filters button must stay hidden on desktop');
    assert.ok(desktop.tableTop < 320 && desktop.tableHeight >= 400, 'Desktop table must fill viewport cleanly');
    assert.ok(desktop.inspectorLeft > desktop.tableRight, 'Desktop inspector must open side-by-side');
    assert.ok(desktop.inspectorRight <= 1440, 'Desktop inspector must fit inside 1440px viewport');
    assert.equal(desktop.preOverflowCount, 0, 'Inspector <pre> blocks must wrap long tokens');

    // Close inspector and test Hide Other interaction
    await cdp.evalJson<void>(`document.querySelector('#closeInspector').click()`);

    // 2. Mobile Portrait (390x844) layout, touch targets, drawer & fullscreen inspector
    await cdp.setViewport(390, 844, true);
    const mobileInitial = await cdp.evalJson<{
      overflowX: number;
      statsHeight: number;
      pillsHeight: number;
      tableTop: number;
      drawerCollapsedHeight: number;
      filtersBtnHeight: number;
      searchFontSizePx: number;
      selectFontSizePx: number;
      smallButtons: Array<{ id: string; h: number }>;
      smallPills: Array<{ text: string; h: number }>;
    }>(`(() => {
      const docEl = document.documentElement;
      const stats = document.querySelector('.stats').getBoundingClientRect();
      const pills = document.querySelector('.platform-pills').getBoundingClientRect();
      const tableWrap = document.querySelector('.table-wrap').getBoundingClientRect();
      const drawer = document.querySelector('#controlsDrawer').getBoundingClientRect();
      const filtersBtn = document.querySelector('#filtersToggleBtn').getBoundingClientRect();
      const searchFontSizePx = parseFloat(getComputedStyle(document.querySelector('#searchInput')).fontSize);
      const selectFontSizePx = parseFloat(getComputedStyle(document.querySelector('#serverFilter')).fontSize);
      const controls = Array.from(document.querySelectorAll('button:not(.pill):not(.small), #loadMoreBtn'))
        .filter((el) => el.offsetParent !== null)
        .map((el) => ({ id: el.id || el.className, h: Math.round(el.getBoundingClientRect().height) }));
      const pillList = Array.from(document.querySelectorAll('.pill'))
        .map((el) => ({ text: el.textContent?.trim() ?? '', h: Math.round(el.getBoundingClientRect().height) }));
      return {
        overflowX: docEl.scrollWidth - docEl.clientWidth,
        statsHeight: Math.round(stats.height),
        pillsHeight: Math.round(pills.height),
        tableTop: Math.round(tableWrap.top),
        drawerCollapsedHeight: Math.round(drawer.height),
        filtersBtnHeight: Math.round(filtersBtn.height),
        searchFontSizePx,
        selectFontSizePx,
        smallButtons: controls.filter((c) => c.h < 40),
        smallPills: pillList.filter((p) => p.h < 36),
      };
    })()`);

    assert.equal(mobileInitial.overflowX, 0, 'Mobile 390px must have zero horizontal page overflow');
    assert.ok(mobileInitial.statsHeight <= 85, `Mobile stats strip should be compact (got ${mobileInitial.statsHeight}px)`);
    assert.ok(mobileInitial.pillsHeight <= 65, `Mobile platform pills should scroll in 1 row (got ${mobileInitial.pillsHeight}px)`);
    assert.ok(mobileInitial.tableTop < 420, `Log table should appear above the fold on mobile (got top=${mobileInitial.tableTop}px)`);
    assert.equal(mobileInitial.drawerCollapsedHeight, 0, 'Mobile filter drawer should start collapsed');
    assert.ok(mobileInitial.filtersBtnHeight >= 40, 'Filters toggle button must meet >= 40px touch height');
    assert.ok(mobileInitial.searchFontSizePx >= 16, 'Mobile search input font-size must be >= 16px to prevent zoom');
    assert.ok(mobileInitial.selectFontSizePx >= 16, 'Mobile filter selects font-size must be >= 16px');
    assert.deepEqual(mobileInitial.smallButtons, [], 'All primary mobile buttons must be >= 40px tall');
    assert.deepEqual(mobileInitial.smallPills, [], 'All mobile platform pills must be >= 36px tall');

    // Open mobile Filters drawer, activate Hide Other, verify placement below search row & badge
    const mobileFilters = await cdp.evalJson<{
      overflowX: number;
      drawerHeight: number;
      drawerTop: number;
      searchBottom: number;
      hideOtherHeight: number;
      badgeText: string;
    }>(`(() => {
      document.querySelector('#filtersToggleBtn').click();
      document.querySelector('#hideOtherBtn').click();
      const docEl = document.documentElement;
      const drawer = document.querySelector('#controlsDrawer').getBoundingClientRect();
      const searchRow = document.querySelector('.controls-search-row').getBoundingClientRect();
      const hideOther = document.querySelector('#hideOtherBtn').getBoundingClientRect();
      return {
        overflowX: docEl.scrollWidth - docEl.clientWidth,
        drawerHeight: Math.round(drawer.height),
        drawerTop: Math.round(drawer.top),
        searchBottom: Math.round(searchRow.bottom),
        hideOtherHeight: Math.round(hideOther.height),
        badgeText: document.querySelector('#filtersToggleBtn').textContent?.trim() ?? '',
      };
    })()`);

    assert.equal(mobileFilters.overflowX, 0, 'Open mobile filter drawer must not overflow 390px width');
    assert.ok(mobileFilters.drawerHeight > 80, 'Mobile filter drawer must expand when Filters is clicked');
    assert.ok(mobileFilters.drawerTop >= mobileFilters.searchBottom - 1, 'Filter drawer must appear below the search row');
    assert.ok(mobileFilters.hideOtherHeight >= 40, 'Hide Other mobile button must be >= 40px tall');
    assert.equal(mobileFilters.badgeText, 'Filters (1)', 'Active filter count badge should update on Filters button');

    // Reset Hide Other and collapse drawer, then test mobile fullscreen Inspector sheet
    const mobileInspector = await cdp.evalJson<{
      overflowX: number;
      top: number;
      left: number;
      width: number;
      height: number;
      bodyOverflow: string;
      scrollWidth: number;
      closeBtnHeight: number;
    }>(`(() => {
      document.querySelector('#hideOtherBtn').click();
      document.querySelector('#filtersToggleBtn').click();
      document.querySelector('#logsBody tr')?.click();
      const insp = document.querySelector('#inspector');
      const r = insp.getBoundingClientRect();
      const closeBtn = document.querySelector('#closeInspector').getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        top: Math.round(r.top),
        left: Math.round(r.left),
        width: Math.round(r.width),
        height: Math.round(r.height),
        bodyOverflow: getComputedStyle(document.body).overflow,
        scrollWidth: insp.scrollWidth,
        closeBtnHeight: Math.round(closeBtn.height),
      };
    })()`);

    assert.equal(mobileInspector.overflowX, 0);
    assert.equal(mobileInspector.top, 0, 'Mobile inspector should open as a fullscreen sheet at top=0');
    assert.equal(mobileInspector.left, 0);
    assert.equal(mobileInspector.width, 390);
    assert.equal(mobileInspector.height, 844);
    assert.equal(mobileInspector.bodyOverflow, 'hidden', 'Background body scroll must lock while mobile inspector is open');
    assert.ok(mobileInspector.scrollWidth <= 390, `Mobile inspector content must wrap within 390px (got ${mobileInspector.scrollWidth})`);
    assert.ok(mobileInspector.closeBtnHeight >= 36, 'Close button inside mobile inspector must be easy to tap');

    await cdp.evalJson<void>(`document.querySelector('#closeInspector').click()`);

    // 3. Narrow Phone (360x740) zero-overflow check
    await cdp.setViewport(360, 740, true);
    const narrow = await cdp.evalJson<{ overflowX: number; tableTop: number }>(`(() => ({
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      tableTop: Math.round(document.querySelector('.table-wrap').getBoundingClientRect().top),
    }))()`);
    assert.equal(narrow.overflowX, 0, 'Narrow 360px phone must have zero horizontal overflow');
    assert.ok(narrow.tableTop < 420, `Table must still appear above fold on 360px width (got top=${narrow.tableTop})`);
  } finally {
    cdp?.close();
    chromeProc?.kill('SIGKILL');
    server.closeAllConnections();
    server.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
