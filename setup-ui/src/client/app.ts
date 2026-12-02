import type {
  ApplyJobState,
  DeployConfig,
  GtmAccount,
  GtmAuthStatus,
  GtmContainer,
  GtmUsageContext,
  GtmWorkspace,
  NginxPreviewResult,
  SgtmServerConfig,
} from '../types.ts';

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing DOM element #${id}`);
  return node as T;
}

let currentConfig: DeployConfig | null = null;
let gtmAccounts: GtmAccount[] = [];
let gtmContainers: GtmContainer[] = [];
let gtmWorkspaces: GtmWorkspace[] = [];
let activeTab: 'nginx' | 'console' = 'nginx';
let applyEventSource: EventSource | null = null;

function showBanner(message: string, kind: 'ok' | 'err'): void {
  const banner = el<HTMLDivElement>('statusBanner');
  banner.textContent = message;
  banner.className = `status-banner ${kind}`;
}

function clearBanner(): void {
  const banner = el<HTMLDivElement>('statusBanner');
  banner.className = 'status-banner hidden';
  banner.textContent = '';
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function readFormIntoConfig(): DeployConfig {
  if (!currentConfig) {
    throw new Error('Config not loaded yet.');
  }

  const basePort = Number(el<HTMLInputElement>('basePort').value) || 8080;
  const logsPort = Number(el<HTMLInputElement>('logsPort').value) || 8090;
  const retentionHours = Math.max(0, Number(el<HTMLInputElement>('logsRetentionHours').value) || 0);
  const authMode = el<HTMLSelectElement>('logsAuthMode').value === 'basic-auth' ? 'basic-auth' : 'cloudflare-access';

  return {
    certbotEmail: el<HTMLInputElement>('certbotEmail').value.trim(),
    vpsIp: el<HTMLInputElement>('vpsIp').value.trim(),
    appUser: el<HTMLInputElement>('appUser').value.trim(),
    basePort,
    localOnly: el<HTMLInputElement>('localOnly').checked,
    createSwap: el<HTMLInputElement>('createSwap').checked,
    cloudflareApiToken: el<HTMLInputElement>('cloudflareApiToken').value.trim(),
    logsViewer: {
      enabled: el<HTMLInputElement>('logsEnabled').checked,
      domain: el<HTMLInputElement>('logsDomain').value.trim(),
      port: logsPort,
      retentionHours,
      authMode,
      basicAuth: {
        username: el<HTMLInputElement>('basicUsername').value.trim() || 'admin',
        password: el<HTMLInputElement>('basicPassword').value,
      },
    },
    servers: currentConfig.servers.map((srv) => ({ ...srv })),
  };
}

function renderGlobalForm(cfg: DeployConfig): void {
  el<HTMLInputElement>('certbotEmail').value = cfg.certbotEmail;
  el<HTMLInputElement>('vpsIp').value = cfg.vpsIp;
  el<HTMLInputElement>('appUser').value = cfg.appUser;
  el<HTMLInputElement>('basePort').value = String(cfg.basePort);
  el<HTMLInputElement>('localOnly').checked = cfg.localOnly;
  el<HTMLInputElement>('createSwap').checked = cfg.createSwap;
  el<HTMLInputElement>('cloudflareApiToken').value = cfg.cloudflareApiToken;

  el<HTMLInputElement>('logsEnabled').checked = cfg.logsViewer.enabled;
  el<HTMLInputElement>('logsDomain').value = cfg.logsViewer.domain;
  el<HTMLInputElement>('logsPort').value = String(cfg.logsViewer.port);
  el<HTMLInputElement>('logsRetentionHours').value = String(cfg.logsViewer.retentionHours);
  el<HTMLSelectElement>('logsAuthMode').value = cfg.logsViewer.authMode;
  el<HTMLInputElement>('basicUsername').value = cfg.logsViewer.basicAuth.username;
  el<HTMLInputElement>('basicPassword').value = cfg.logsViewer.basicAuth.password;

  const isBasic = cfg.logsViewer.authMode === 'basic-auth';
  el<HTMLDivElement>('basicUserField').classList.toggle('hidden', !isBasic);
  el<HTMLDivElement>('basicPassField').classList.toggle('hidden', !isBasic);
}

function renderTargetServerSelect(servers: SgtmServerConfig[]): void {
  const select = el<HTMLSelectElement>('targetServerIndexSelect');
  const prev = select.value;
  select.innerHTML = servers
    .map((srv, idx) => `<option value="${idx}">Target: ${escapeHtml(srv.slug || `Server #${idx + 1}`)}</option>`)
    .join('');
  if (prev && Number(prev) < servers.length) {
    select.value = prev;
  }
}

function renderServers(cfg: DeployConfig): void {
  const container = el<HTMLDivElement>('serversList');
  renderTargetServerSelect(cfg.servers);

  container.innerHTML = cfg.servers
    .map((srv, idx) => {
      const prodPort = cfg.basePort + 2 * idx;
      const previewPort = cfg.basePort + 2 * idx + 1;
      const tapPort = 8100 + idx;
      const mitmPort = 8200 + idx;

      return `
        <div class="server-card" data-server-index="${idx}">
          <div class="server-card-head">
            <div class="port-badges">
              <strong>#${idx + 1} ${escapeHtml(srv.slug || 'unnamed')}</strong>
              <span class="pill mono">prod :${prodPort}</span>
              <span class="pill mono">preview :${previewPort}</span>
              <span class="pill mono">tap :${tapPort}</span>
              <span class="pill mono">mitm :${mitmPort}</span>
            </div>
            <button type="button" class="btn sm danger remove-server-btn" data-index="${idx}">Remove</button>
          </div>
          <div class="form-grid">
            <div class="field">
              <label>Slug</label>
              <input type="text" data-field="slug" data-index="${idx}" value="${escapeHtml(srv.slug)}" placeholder="site1" />
            </div>
            <div class="field">
              <label>Tagging Domain</label>
              <input type="text" data-field="domain" data-index="${idx}" value="${escapeHtml(srv.domain)}" placeholder="go.example.com" />
            </div>
            <div class="field">
              <label>Preview Domain (optional)</label>
              <input type="text" data-field="previewDomain" data-index="${idx}" value="${escapeHtml(srv.previewDomain)}" placeholder="preview.example.com" />
            </div>
            <div class="field">
              <label>Web GTM ID (optional)</label>
              <input type="text" data-field="webGtmId" data-index="${idx}" value="${escapeHtml(srv.webGtmId)}" placeholder="GTM-XXXXXXX" />
            </div>
            <div class="field">
              <label>Tag Serving Path</label>
              <input type="text" data-field="tagServingPath" data-index="${idx}" value="${escapeHtml(srv.tagServingPath)}" placeholder="/gtm.js" />
            </div>
            <div class="field" style="justify-content: flex-end">
              <label class="checkbox-row">
                <input type="checkbox" data-field="cloudflareProxied" data-index="${idx}" ${srv.cloudflareProxied ? 'checked' : ''} />
                Cloudflare Proxied (orange cloud after Certbot)
              </label>
            </div>
            <div class="field full">
              <label>CONTAINER_CONFIG (Base64 from GTM Admin → Container Settings → Manually provision tagging server)</label>
              <textarea rows="2" data-field="containerConfig" data-index="${idx}" placeholder="Paste base64 CONTAINER_CONFIG...">${escapeHtml(srv.containerConfig)}</textarea>
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  container.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-field]').forEach((input) => {
    input.addEventListener('input', () => {
      if (!currentConfig) return;
      const idx = Number(input.dataset['index']);
      const field = input.dataset['field'] as keyof SgtmServerConfig | undefined;
      const target = currentConfig.servers[idx];
      if (!target || !field) return;

      if (field === 'cloudflareProxied' && input instanceof HTMLInputElement) {
        target.cloudflareProxied = input.checked;
      } else if (field !== 'cloudflareProxied') {
        target[field] = input.value;
      }
      void refreshNginxPreview();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('.remove-server-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!currentConfig) return;
      const idx = Number(btn.dataset['index']);
      currentConfig.servers.splice(idx, 1);
      renderServers(currentConfig);
      void refreshNginxPreview();
    });
  });
}

async function refreshNginxPreview(): Promise<void> {
  try {
    const cfg = readFormIntoConfig();
    const preview = await apiJson<NginxPreviewResult>('/api/nginx-preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cfg),
    });

    el<HTMLDivElement>('portSummary').textContent =
      preview.ports
        .map((p) => `${p.slug}: prod=${p.prodPort}, preview=${p.previewPort}, tap=${p.tapPort}, mitm=${p.mitmPort}`)
        .join(' | ') || 'No servers configured.';

    el<HTMLDivElement>('nginxPreviewList').innerHTML = preview.vhosts
      .map(
        (v) => `
          <div style="margin-bottom: 12px">
            <div class="help-text mono" style="margin-bottom: 4px">${escapeHtml(v.filename)}</div>
            <pre class="code-block">${escapeHtml(v.content)}</pre>
          </div>
        `
      )
      .join('');
  } catch {
    // Ignore transient preview errors while typing
  }
}

async function loadConfig(): Promise<void> {
  const data = await apiJson<{ config: DeployConfig; existsOnDisk: boolean; configPath: string }>('/api/config');
  currentConfig = data.config;
  el<HTMLSpanElement>('configPathLabel').textContent = `${data.configPath}${data.existsOnDisk ? '' : ' (template)'}`;
  renderGlobalForm(currentConfig);
  renderServers(currentConfig);
  await refreshNginxPreview();
}

async function saveConfig(): Promise<DeployConfig> {
  const payload = readFormIntoConfig();
  const res = await apiJson<{ config: DeployConfig; configPath: string; preview: NginxPreviewResult }>('/api/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  currentConfig = res.config;
  el<HTMLSpanElement>('configPathLabel').textContent = res.configPath;
  renderGlobalForm(currentConfig);
  renderServers(currentConfig);
  await refreshNginxPreview();
  showBanner(`Saved ${res.configPath}`, 'ok');
  return res.config;
}

// ── GCP OAuth & GTM API ───────────────────────────────────────────────────────
async function refreshGtmAuthStatus(): Promise<void> {
  const status = await apiJson<GtmAuthStatus>('/api/gtm/auth/status');
  el<HTMLElement>('redirectUriLabel').textContent = status.redirectUri;

  const pill = el<HTMLSpanElement>('gtmStatusPill');
  const connectBtn = el<HTMLAnchorElement>('gtmConnectBtn');
  const disconnectBtn = el<HTMLButtonElement>('gtmDisconnectBtn');
  const pickerPanel = el<HTMLDivElement>('gtmPickerPanel');
  const setupPanel = el<HTMLDivElement>('oauthSetupPanel');

  if (status.authenticated) {
    pill.textContent = 'GTM: Connected';
    pill.className = 'pill ok';
    connectBtn.classList.add('hidden');
    disconnectBtn.classList.remove('hidden');
    pickerPanel.classList.remove('hidden');
    await loadGtmAccounts();
  } else if (status.configured) {
    pill.textContent = `GTM: Ready (${status.clientIdPreview})`;
    pill.className = 'pill warn';
    connectBtn.classList.remove('hidden');
    disconnectBtn.classList.add('hidden');
    pickerPanel.classList.add('hidden');
  } else {
    pill.textContent = 'GTM: OAuth not configured';
    pill.className = 'pill';
    connectBtn.classList.add('hidden');
    disconnectBtn.classList.add('hidden');
    pickerPanel.classList.add('hidden');
    setupPanel.classList.remove('hidden');
  }
}

async function loadGtmAccounts(): Promise<void> {
  const data = await apiJson<{ accounts: GtmAccount[] }>('/api/gtm/accounts');
  gtmAccounts = data.accounts;
  const select = el<HTMLSelectElement>('gtmAccountSelect');
  select.innerHTML = gtmAccounts.length
    ? gtmAccounts.map((a) => `<option value="${escapeHtml(a.accountId)}">${escapeHtml(a.name)} (${escapeHtml(a.accountId)})</option>`).join('')
    : '<option value="">No GTM accounts found</option>';
  if (gtmAccounts[0]) {
    await loadGtmContainers(gtmAccounts[0].accountId);
  }
}

async function loadGtmContainers(accountId: string): Promise<void> {
  const data = await apiJson<{ containers: GtmContainer[] }>(`/api/gtm/accounts/${encodeURIComponent(accountId)}/containers`);
  gtmContainers = data.containers;

  const serverContainers = gtmContainers.filter((c) => c.usageContext.includes('server'));
  const webContainers = gtmContainers.filter((c) => c.usageContext.includes('web'));

  const serverSelect = el<HTMLSelectElement>('gtmServerSelect');
  serverSelect.innerHTML = serverContainers.length
    ? serverContainers
        .map((c) => `<option value="${escapeHtml(c.containerId)}">${escapeHtml(c.name)} (${escapeHtml(c.publicId)})</option>`)
        .join('')
    : '<option value="">No server containers</option>';

  const webSelect = el<HTMLSelectElement>('gtmWebSelect');
  webSelect.innerHTML =
    '<option value="">(none)</option>' +
    webContainers
      .map((c) => `<option value="${escapeHtml(c.containerId)}">${escapeHtml(c.name)} (${escapeHtml(c.publicId)})</option>`)
      .join('');

  if (serverContainers[0]) {
    await loadGtmWorkspaces(accountId, serverContainers[0].containerId);
  } else {
    el<HTMLSelectElement>('gtmWorkspaceSelect').innerHTML = '<option value="">(none)</option>';
  }
}

async function loadGtmWorkspaces(accountId: string, containerId: string): Promise<void> {
  const data = await apiJson<{ workspaces: GtmWorkspace[] }>(
    `/api/gtm/accounts/${encodeURIComponent(accountId)}/containers/${encodeURIComponent(containerId)}/workspaces`
  );
  gtmWorkspaces = data.workspaces;
  el<HTMLSelectElement>('gtmWorkspaceSelect').innerHTML = gtmWorkspaces
    .map((w) => `<option value="${escapeHtml(w.workspaceId)}">${escapeHtml(w.name)}</option>`)
    .join('');
}

function pullSelectedGtmValues(): void {
  if (!currentConfig) return;
  const targetIdx = Number(el<HTMLSelectElement>('targetServerIndexSelect').value) || 0;
  const target = currentConfig.servers[targetIdx];
  if (!target) {
    showBanner('Add a server first before pulling GTM values.', 'err');
    return;
  }

  const serverId = el<HTMLSelectElement>('gtmServerSelect').value;
  const webId = el<HTMLSelectElement>('gtmWebSelect').value;
  const serverContainer = gtmContainers.find((c) => c.containerId === serverId);
  const webContainer = gtmContainers.find((c) => c.containerId === webId);

  if (serverContainer) {
    if (!target.slug || target.slug.startsWith('site')) {
      const derivedSlug = serverContainer.name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
      if (derivedSlug) target.slug = derivedSlug;
    }
    const firstUrl = serverContainer.taggingServerUrls?.[0] || serverContainer.domainName?.[0];
    if (firstUrl) {
      try {
        target.domain = firstUrl.startsWith('http') ? new URL(firstUrl).hostname : firstUrl;
      } catch {
        target.domain = firstUrl;
      }
    }
  }

  if (webContainer) {
    target.webGtmId = webContainer.publicId;
  }

  renderServers(currentConfig);
  void refreshNginxPreview();
  showBanner(
    `Pulled GTM metadata into server "${target.slug}". Paste the base64 CONTAINER_CONFIG from GTM Admin if provisioning a new container.`,
    'ok'
  );
}

// ── Apply Runner & Tabs ───────────────────────────────────────────────────────
function switchTab(tab: 'nginx' | 'console'): void {
  activeTab = tab;
  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset['tab'] === activeTab);
  });
  el<HTMLDivElement>('tabNginx').classList.toggle('hidden', activeTab !== 'nginx');
  el<HTMLDivElement>('tabConsole').classList.toggle('hidden', activeTab !== 'console');
}

function updateApplyStateUI(state: ApplyJobState): void {
  const pill = el<HTMLSpanElement>('applyStatusPill');
  const applyBtn = el<HTMLButtonElement>('applyConfigBtn');
  pill.textContent = state.status === 'idle' ? 'Idle' : `${state.status}${state.exitCode !== null ? ` (${state.exitCode})` : ''}`;
  pill.className =
    state.status === 'succeeded'
      ? 'pill ok'
      : state.status === 'failed'
        ? 'pill err'
        : state.status === 'running'
          ? 'pill warn'
          : 'pill';
  applyBtn.disabled = state.status === 'running';

  const consoleEl = el<HTMLDivElement>('applyConsole');
  if (state.logs.length > 0) {
    consoleEl.textContent = state.logs.join('\n');
    consoleEl.scrollTop = consoleEl.scrollHeight;
  }
}

function subscribeApplyStream(): void {
  if (applyEventSource) {
    applyEventSource.close();
  }
  const es = new EventSource('/api/apply/stream');
  applyEventSource = es;

  es.addEventListener('state', (ev) => {
    const state = JSON.parse((ev as MessageEvent<string>).data) as ApplyJobState;
    updateApplyStateUI(state);
  });

  es.addEventListener('log', (ev) => {
    const payload = JSON.parse((ev as MessageEvent<string>).data) as { line: string };
    const consoleEl = el<HTMLDivElement>('applyConsole');
    consoleEl.textContent += (consoleEl.textContent ? '\n' : '') + payload.line;
    consoleEl.scrollTop = consoleEl.scrollHeight;
  });
}

// ── Wire Events ───────────────────────────────────────────────────────────────
function wireEvents(): void {
  document.querySelectorAll<HTMLButtonElement>('.tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      switchTab(btn.dataset['tab'] === 'console' ? 'console' : 'nginx');
    });
  });

  el<HTMLSelectElement>('logsAuthMode').addEventListener('change', () => {
    const isBasic = el<HTMLSelectElement>('logsAuthMode').value === 'basic-auth';
    el<HTMLDivElement>('basicUserField').classList.toggle('hidden', !isBasic);
    el<HTMLDivElement>('basicPassField').classList.toggle('hidden', !isBasic);
    void refreshNginxPreview();
  });

  ['basePort', 'logsEnabled', 'logsDomain', 'logsPort'].forEach((id) => {
    el<HTMLElement>(id).addEventListener('input', () => void refreshNginxPreview());
    el<HTMLElement>(id).addEventListener('change', () => void refreshNginxPreview());
  });

  el<HTMLButtonElement>('addServerBtn').addEventListener('click', () => {
    if (!currentConfig) return;
    const nextIdx = currentConfig.servers.length + 1;
    currentConfig.servers.push({
      slug: `site${nextIdx}`,
      domain: '',
      previewDomain: '',
      containerConfig: '',
      cloudflareProxied: true,
      webGtmId: '',
      tagServingPath: '/gtm.js',
    });
    renderServers(currentConfig);
    void refreshNginxPreview();
  });

  el<HTMLButtonElement>('saveConfigBtn').addEventListener('click', async () => {
    clearBanner();
    try {
      await saveConfig();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), 'err');
    }
  });

  el<HTMLButtonElement>('applyConfigBtn').addEventListener('click', async () => {
    clearBanner();
    try {
      const payload = readFormIntoConfig();
      await apiJson<ApplyJobState>('/api/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ config: payload }),
      });
      switchTab('console');
      subscribeApplyStream();
      showBanner('Started ./bootstrap.sh --apply', 'ok');
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), 'err');
    }
  });

  el<HTMLButtonElement>('toggleOAuthSetupBtn').addEventListener('click', () => {
    el<HTMLDivElement>('oauthSetupPanel').classList.toggle('hidden');
  });

  el<HTMLButtonElement>('saveOAuthCredsBtn').addEventListener('click', async () => {
    clearBanner();
    try {
      await apiJson<GtmAuthStatus>('/api/gtm/auth/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: el<HTMLInputElement>('gcpClientId').value,
          clientSecret: el<HTMLInputElement>('gcpClientSecret').value,
        }),
      });
      el<HTMLDivElement>('oauthSetupPanel').classList.add('hidden');
      showBanner('GCP OAuth credentials saved. Click "Connect Google" to sign in.', 'ok');
      await refreshGtmAuthStatus();
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), 'err');
    }
  });

  el<HTMLButtonElement>('gtmDisconnectBtn').addEventListener('click', async () => {
    await apiJson<GtmAuthStatus>('/api/gtm/auth/logout', { method: 'POST' });
    await refreshGtmAuthStatus();
  });

  el<HTMLSelectElement>('gtmAccountSelect').addEventListener('change', async () => {
    const accountId = el<HTMLSelectElement>('gtmAccountSelect').value;
    if (accountId) await loadGtmContainers(accountId);
  });

  el<HTMLSelectElement>('gtmServerSelect').addEventListener('change', async () => {
    const accountId = el<HTMLSelectElement>('gtmAccountSelect').value;
    const containerId = el<HTMLSelectElement>('gtmServerSelect').value;
    if (accountId && containerId) await loadGtmWorkspaces(accountId, containerId);
  });

  el<HTMLButtonElement>('refreshGtmBtn').addEventListener('click', () => {
    void loadGtmAccounts().catch((err) => showBanner(err instanceof Error ? err.message : String(err), 'err'));
  });

  el<HTMLButtonElement>('pullFromGtmBtn').addEventListener('click', pullSelectedGtmValues);

  el<HTMLButtonElement>('toggleCreateContainerBtn').addEventListener('click', () => {
    el<HTMLDivElement>('createContainerPanel').classList.toggle('hidden');
  });

  el<HTMLButtonElement>('createContainerBtn').addEventListener('click', async () => {
    clearBanner();
    try {
      const accountId = el<HTMLSelectElement>('gtmAccountSelect').value;
      const name = el<HTMLInputElement>('newContainerName').value.trim();
      const usageContext = el<HTMLSelectElement>('newContainerContext').value as GtmUsageContext;
      const taggingUrl = el<HTMLInputElement>('newContainerTaggingUrl').value.trim();
      if (!accountId || !name) {
        throw new Error('Select a GTM account and enter a container name.');
      }
      const res = await apiJson<{ container: GtmContainer }>(
        `/api/gtm/accounts/${encodeURIComponent(accountId)}/containers`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name,
            usageContext: [usageContext],
            ...(taggingUrl && usageContext === 'server' ? { taggingServerUrls: [taggingUrl] } : {}),
          }),
        }
      );
      showBanner(`Created GTM container ${res.container.name} (${res.container.publicId})`, 'ok');
      await loadGtmContainers(accountId);
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), 'err');
    }
  });

  el<HTMLButtonElement>('updateSelectedContainerBtn').addEventListener('click', async () => {
    clearBanner();
    try {
      const accountId = el<HTMLSelectElement>('gtmAccountSelect').value;
      const containerId = el<HTMLSelectElement>('gtmServerSelect').value;
      const taggingUrl = el<HTMLInputElement>('newContainerTaggingUrl').value.trim();
      if (!accountId || !containerId || !taggingUrl) {
        throw new Error('Select a server container and enter a Tagging Server URL.');
      }
      const res = await apiJson<{ container: GtmContainer }>(
        `/api/gtm/accounts/${encodeURIComponent(accountId)}/containers/${encodeURIComponent(containerId)}`,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taggingServerUrls: [taggingUrl] }),
        }
      );
      showBanner(`Updated ${res.container.name} taggingServerUrls to ${taggingUrl}`, 'ok');
      await loadGtmContainers(accountId);
    } catch (err) {
      showBanner(err instanceof Error ? err.message : String(err), 'err');
    }
  });
}

async function init(): Promise<void> {
  wireEvents();
  subscribeApplyStream();
  await loadConfig();
  await refreshGtmAuthStatus().catch((err) => {
    showBanner(err instanceof Error ? err.message : String(err), 'err');
  });
}

void init();
