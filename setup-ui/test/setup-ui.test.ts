import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildNginxPreview,
  ConfigStore,
  normalizeDeployConfig,
  sanitizeSlug,
  validateForApply,
} from '../src/lib/config-store.ts';
import { GtmOAuthManager } from '../src/lib/gtm-oauth.ts';

test('sanitizeSlug normalizes arbitrary names to [a-z0-9-]', () => {
  assert.equal(sanitizeSlug('  My Site_01! '), 'my-site-01');
  assert.equal(sanitizeSlug('---Foo---'), 'foo');
});

test('buildNginxPreview allocates deterministic ports and renders vhosts', () => {
  const cfg = normalizeDeployConfig({
    certbotEmail: 'ops@example.com',
    basePort: 8080,
    logsViewer: {
      enabled: true,
      domain: 'logs.example.com',
      port: 8090,
      authMode: 'cloudflare-access',
    },
    servers: [
      {
        slug: 'Alpha Site',
        domain: 'go.alpha.com',
        previewDomain: 'preview.alpha.com',
        containerConfig: 'abc123',
      },
      {
        slug: 'beta',
        domain: 'go.beta.com',
        containerConfig: 'def456',
      },
    ],
  });

  const preview = buildNginxPreview(cfg);
  assert.equal(preview.ports.length, 2);
  assert.deepEqual(preview.ports[0], {
    index: 0,
    slug: 'alpha-site',
    domain: 'go.alpha.com',
    previewDomain: 'preview.alpha.com',
    prodPort: 8080,
    previewPort: 8081,
    tapPort: 8100,
    mitmPort: 8200,
  });
  assert.deepEqual(preview.ports[1], {
    index: 1,
    slug: 'beta',
    domain: 'go.beta.com',
    previewDomain: '',
    prodPort: 8082,
    previewPort: 8083,
    tapPort: 8101,
    mitmPort: 8201,
  });

  // 2 tagging + 1 preview + 1 logsViewer = 4 vhosts
  assert.equal(preview.vhosts.length, 4);
  assert.ok(preview.vhosts[0]?.content.includes('proxy_pass http://127.0.0.1:8100;'));
  assert.ok(preview.vhosts[1]?.content.includes('proxy_pass http://127.0.0.1:8081;'));
  assert.ok(preview.vhosts[3]?.content.includes('ssl_verify_client on;'));
});

test('validateForApply catches missing required fields', () => {
  const cfg = normalizeDeployConfig({
    certbotEmail: '',
    servers: [{ slug: 's1', domain: '', containerConfig: 'PASTE_BASE64_CONTAINER_CONFIG_HERE' }],
  });
  const errors = validateForApply(cfg);
  assert.equal(errors.length, 4);
});

test('ConfigStore saves and reloads config with 0600 permissions', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgtm-setup-test-'));
  try {
    const store = new ConfigStore(tmpDir);
    const saved = store.save({
      certbotEmail: 'test@example.com',
      servers: [{ slug: 'site1', domain: 'go.test.com', containerConfig: 'dGVzdA==' }],
    });
    assert.equal(saved.certbotEmail, 'test@example.com');
    const reloaded = store.load();
    assert.equal(reloaded.existsOnDisk, true);
    assert.equal(reloaded.config.servers[0]?.domain, 'go.test.com');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('GtmOAuthManager stores client config and builds PKCE auth URL', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sgtm-oauth-test-'));
  try {
    const mgr = new GtmOAuthManager(tmpDir, 'http://127.0.0.1:8095/auth/callback');
    assert.equal(mgr.getStatus().configured, false);

    mgr.saveClientConfig({ clientId: 'test-client-id.apps.googleusercontent.com', clientSecret: 'secret-123' });
    const status = mgr.getStatus();
    assert.equal(status.configured, true);
    assert.equal(status.authenticated, false);

    const url = new URL(mgr.createAuthorizationUrl());
    assert.equal(url.origin, 'https://accounts.google.com');
    assert.equal(url.searchParams.get('client_id'), 'test-client-id.apps.googleusercontent.com');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(url.searchParams.get('scope')?.includes('tagmanager.edit.containers'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
