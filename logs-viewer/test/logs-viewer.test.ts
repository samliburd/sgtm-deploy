import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { classifyPlatform, extractEventName, redactBody, redactHeaders, redactUrl } from '../src/lib/classifier.ts';
import { highlightPayload } from '../src/client/highlight.ts';
import { formatExport } from '../src/client/export.ts';
import {
  buildCurlCommand,
  extractQueryParams,
  findCorrelatedEntries,
  formatRelativeTime,
} from '../src/client/inspector-helpers.ts';
import { LogStore } from '../src/lib/store.ts';
import { MitmCertificateAuthority } from '../src/lib/mitm-ca.ts';
import { startIncomingTap, startOutgoingMitmProxy } from '../src/lib/proxy.ts';

const execFileAsync = promisify(execFile);

test('classifier detects platforms, event names, and redacts PII', () => {
  assert.equal(classifyPlatform('https://www.google-analytics.com/g/collect?en=purchase'), 'ga4');
  assert.equal(classifyPlatform('https://www.googleadservices.com/pagead/conversion/123'), 'google-ads');
  assert.equal(classifyPlatform('https://graph.facebook.com/v21.0/123/events'), 'meta-capi');
  assert.equal(classifyPlatform('https://business-api.tiktok.com/open_api/v1.3/event/track/'), 'tiktok-capi');

  assert.equal(extractEventName('https://go.dulltakes.golf/g/collect?en=page_view'), 'page_view');
  assert.equal(
    extractEventName('https://graph.facebook.com/v21.0/123/events', JSON.stringify({ data: [{ event_name: 'Purchase' }] })),
    'Purchase',
  );

  const headers = redactHeaders({ Authorization: 'Bearer secret', Host: 'go.dulltakes.golf' });
  assert.equal(headers.Authorization, '[REDACTED]');
  assert.equal(headers.Host, 'go.dulltakes.golf');

  const body = JSON.parse(redactBody(JSON.stringify({ access_token: 'abc', em: 'a@b.com', event: 'Purchase' })));
  assert.equal(body.access_token, '[REDACTED]');
  assert.equal(body.em, '[REDACTED]');
  assert.equal(body.event, 'Purchase');

  assert.equal(
    redactUrl('https://www.googletagmanager.com/server.js?id=GTM-123&gtm_auth=secretToken'),
    'https://www.googletagmanager.com/server.js?id=GTM-123&gtm_auth=%5BREDACTED%5D',
  );
  assert.equal(redactUrl('/server.js?id=GTM-123&gtm_auth=secretToken'), '/server.js?id=GTM-123&gtm_auth=%5BREDACTED%5D');
});

test('highlightPayload renders XSS-safe tokens for JSON, query strings, and empty values', () => {
  assert.equal(highlightPayload(''), '<span class="hl-empty">(empty)</span>');

  const jsonHtml = highlightPayload(JSON.stringify({ ok: true, count: 2, em: '[REDACTED]', msg: '<script>' }));
  assert.match(jsonHtml, /<span class="hl-key">&quot;ok&quot;<\/span>/);
  assert.match(jsonHtml, /<span class="hl-boolean">true<\/span>/);
  assert.match(jsonHtml, /<span class="hl-number">2<\/span>/);
  assert.match(jsonHtml, /<span class="hl-redacted">&quot;\[REDACTED\]&quot;<\/span>/);
  assert.ok(!jsonHtml.includes('<script>'));
  assert.match(jsonHtml, /&lt;script&gt;/);

  const formHtml = highlightPayload('v=2&tid=G-123&en=page_view');
  assert.match(formHtml, /<span class="hl-key">en<\/span><span class="hl-punct">=<\/span><span class="hl-string">page_view<\/span>/);
});

test('formatExport produces JSON, JSONL, CSV, TXT, and LLM-friendly Markdown exports', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgtm-export-test-'));
  const store = new LogStore(path.join(tmpDir, 'logs.db'));
  try {
    store.append({
      server: 'sgtm-imagejoin',
      direction: 'outgoing',
      platform: 'meta-capi',
      method: 'POST',
      host: 'graph.facebook.com',
      path: '/v21.0/123/events',
      url: 'https://graph.facebook.com/v21.0/123/events',
      eventName: 'Purchase',
      status: 400,
      durationMs: 75,
      headers: { 'content-type': 'application/json' },
      requestBody: JSON.stringify({ data: [{ event_name: 'Purchase' }] }),
      responseBody: 'error with "quotes", commas\nand ```backticks```',
    });

    const entries = store.query();
    const filters = { server: 'all', direction: 'all', platform: 'all', status: 'all', q: '' } as const;

    const jsonOut = formatExport(entries, 'json', filters, '2026-11-27T20:50:00.000Z');
    const parsedJson = JSON.parse(jsonOut.content);
    assert.equal(parsedJson.count, 1);
    assert.equal(parsedJson.entries[0].platform, 'meta-capi');

    const jsonlOut = formatExport(entries, 'jsonl', filters);
    const jsonlLines = jsonlOut.content.trim().split('\n');
    assert.equal(jsonlLines.length, 1);
    assert.equal(JSON.parse(jsonlLines[0] ?? '{}').eventName, 'Purchase');

    const csvOut = formatExport(entries, 'csv', filters);
    assert.match(csvOut.content, /^id,ts,server,direction,platform,method,status,/);
    assert.match(csvOut.content, /"error with ""quotes"", commas\nand ```backticks```"/);

    const txtOut = formatExport(entries, 'txt', filters, '2026-11-27T20:50:00.000Z');
    assert.match(txtOut.content, /sgtm-imagejoin \| OUTGOING \| Meta CAPI \| POST 400 \(75ms\)/);

    const mdOut = formatExport(entries, 'md', filters, '2026-11-27T20:50:00.000Z');
    assert.match(mdOut.content, /^# sGTM Request Logs/);
    assert.match(mdOut.content, /````text\nerror with "quotes", commas\nand ```backticks```\n````/);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('LogStore persists to SQLite, migrates legacy JSONL, supports sinceTs/pagination, and reports resource warnings', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgtm-sqlite-test-'));
  const dbPath = path.join(tmpDir, 'logs.db');
  const legacyPath = path.join(tmpDir, 'requests.jsonl');

  const legacyEntry = {
    id: 'legacy-1',
    ts: '2026-11-26T10:00:00.000Z',
    server: 'sgtm-dulltakes',
    direction: 'incoming',
    platform: 'ga4',
    method: 'POST',
    url: 'https://go.dulltakes.golf/g/collect?en=legacy_event',
    host: 'go.dulltakes.golf',
    path: '/g/collect?en=legacy_event',
    eventName: 'legacy_event',
    status: 200,
    durationMs: 5,
    headers: {},
    requestBody: '',
    responseBody: '',
    note: '',
  };
  fs.writeFileSync(legacyPath, `${JSON.stringify(legacyEntry)}\n`, 'utf8');

  const store = new LogStore(dbPath, {
    legacyJsonlPath: legacyPath,
    retentionHours: 0,
    diskWarnBytes: 1,
    memoryWarnBytes: 1,
  });
  try {
    assert.equal(store.retentionHours, 0);
    assert.equal(store.stats().total, 1);

    assert.equal(store.seedDemo(), 6);
    assert.equal(store.stats().total, 7);

    // Searchable across entire history + pagination
    const page1 = store.queryPage({ limit: 3, offset: 0 });
    const page2 = store.queryPage({ limit: 3, offset: 3 });
    assert.equal(page1.entries.length, 3);
    assert.equal(page1.totalMatching, 7);
    assert.equal(page2.entries.length, 3);
    assert.notEqual(page1.entries[0]?.id, page2.entries[0]?.id);

    assert.equal(store.query({ q: 'legacy_event' }).length, 1);
    assert.equal(store.query({ sinceTs: '2026-11-27T00:00:00.000Z' }).length, 6);

    // Infinite retention by default: pruneExpired(0) deletes nothing
    assert.equal(store.pruneExpired(), 0);
    assert.equal(store.stats().total, 7);

    // Health warnings fire when thresholds exceeded
    const health = store.health();
    assert.equal(health.warnings.length, 2);

    // hideInternals excludes GTM beacons & server.js polls
    store.append({
      server: 'sgtm-dulltakes',
      direction: 'outgoing',
      platform: 'other',
      method: 'POST',
      host: 'www.googletagmanager.com',
      path: '/sgtm/a',
      url: 'https://www.googletagmanager.com/sgtm/a',
      status: 200,
    });
    assert.equal(store.stats('', false).total, 8);
    assert.equal(store.stats('', true).total, 7);
    assert.equal(store.query({ hideInternals: true }).length, 7);

    // hideOther excludes all platform='other' entries
    assert.equal(store.stats('', false, true).total, 7);
    assert.equal(store.query({ hideOther: true }).length, 7);
  } finally {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('inspector helpers parse query params, build safe cURL, correlate ±3s entries, and format relative time', () => {
  assert.deepEqual(extractQueryParams('https://go.dulltakes.golf/g/collect?v=2&en=purchase'), [
    ['v', '2'],
    ['en', 'purchase'],
  ]);

  const now = Date.parse('2026-11-27T21:40:10.000Z');
  assert.equal(formatRelativeTime('2026-11-27T21:40:00.000Z', now), '10s ago');
  assert.equal(formatRelativeTime('2026-11-27T21:35:10.000Z', now), '5m ago');

  const incoming = {
    id: 'in-1',
    ts: '2026-11-27T21:40:00.000Z',
    server: 'sgtm-imagejoin' as const,
    direction: 'incoming' as const,
    platform: 'ga4' as const,
    method: 'POST',
    url: 'https://go.imagejoin.app/g/collect?en=purchase',
    host: 'go.imagejoin.app',
    path: '/g/collect?en=purchase',
    eventName: 'purchase',
    status: 200,
    durationMs: 10,
    headers: { 'content-type': 'application/json' },
    requestBody: '{"en":"purchase"}',
    responseBody: '',
    note: '',
  };
  const outgoingClose = { ...incoming, id: 'out-1', ts: '2026-11-27T21:40:01.200Z', direction: 'outgoing' as const };
  const outgoingFar = { ...incoming, id: 'out-2', ts: '2026-11-27T21:40:20.000Z', direction: 'outgoing' as const };
  assert.deepEqual(
    findCorrelatedEntries(incoming, [incoming, outgoingClose, outgoingFar], 3000).map((e) => e.id),
    ['out-1'],
  );

  const curl = buildCurlCommand(incoming);
  assert.match(curl, /^curl -X POST/);
  assert.match(curl, /--data-raw '\{"en":"purchase"\}'/);
});

test('incoming tap and outgoing TLS MITM proxy record live requests', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgtm-proxy-test-'));
  const dbPath = path.join(tmpDir, 'logs.db');
  const ca = new MitmCertificateAuthority(path.join(tmpDir, 'certs'));
  const store = new LogStore(dbPath);

  const originHttp = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  await new Promise<void>((resolve) => originHttp.listen(0, '127.0.0.1', resolve));
  const httpAddr = originHttp.address();
  assert.ok(httpAddr && typeof httpAddr !== 'string');

  const tap = startIncomingTap({
    listenPort: 0,
    targetPort: httpAddr.port,
    serverName: 'sgtm-dulltakes',
    publicHost: 'go.dulltakes.golf',
    store,
  });
  await new Promise<void>((resolve) => tap.once('listening', resolve));
  const tapAddr = tap.address();
  assert.ok(tapAddr && typeof tapAddr !== 'string');

  const tapRes = await fetch(`http://127.0.0.1:${tapAddr.port}/g/collect?en=view_item`);
  assert.equal(tapRes.status, 200);
  assert.equal(store.query({ direction: 'incoming', platform: 'ga4' }).length, 1);

  try {
    const script = `
      import https from 'node:https';
      import fs from 'node:fs';
      import { execFile } from 'node:child_process';
      import { promisify } from 'node:util';
      import { MitmCertificateAuthority } from '${path.resolve('src/lib/mitm-ca.ts').replaceAll("'", "\\'")}';
      import { LogStore } from '${path.resolve('src/lib/store.ts').replaceAll("'", "\\'")}';
      import { startOutgoingMitmProxy } from '${path.resolve('src/lib/proxy.ts').replaceAll("'", "\\'")}';

      const execFileAsync = promisify(execFile);
      const ca = new MitmCertificateAuthority('${path.join(tmpDir, 'certs').replaceAll("'", "\\'")}');
      const store = new LogStore('${path.join(tmpDir, 'child.db').replaceAll("'", "\\'")}');
      const origin = https.createServer({
        SNICallback: (h, cb) => cb(null, ca.getContextForHost(h || 'localhost')),
        key: fs.readFileSync(ca.caKeyPath),
        cert: fs.readFileSync(ca.caCertPath),
      }, (req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
      await new Promise((r) => origin.listen(0, '127.0.0.1', r));
      const mitm = startOutgoingMitmProxy({ listenHost: '127.0.0.1', listenPort: 0, serverName: 'sgtm-imagejoin', ca, store });
      await new Promise((r) => mitm.once('listening', r));
      const { stdout } = await execFileAsync('curl', [
        '-s',
        '--cacert', ca.caCertPath,
        '--proxy', \`http://127.0.0.1:\${mitm.address().port}\`,
        '--resolve', \`localhost:\${origin.address().port}:127.0.0.1\`,
        \`https://localhost:\${origin.address().port}/g/collect?en=purchase\`
      ]);
      if (!stdout.includes('"ok":true')) throw new Error('Unexpected curl output: ' + stdout);
      if (store.query({ server: 'sgtm-imagejoin', direction: 'outgoing', platform: 'ga4' }).length !== 1) {
        throw new Error('Expected logged MITM entry');
      }
      mitm.closeAllConnections(); mitm.close();
      origin.closeAllConnections(); origin.close();
      store.close();
    `;
    await execFileAsync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: ca.caCertPath },
    });
  } finally {
    tap.closeAllConnections();
    tap.close();
    originHttp.closeAllConnections();
    originHttp.close();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
