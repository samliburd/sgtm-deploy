import fs from 'node:fs';
import path from 'node:path';
import type {
  DeployConfig,
  LogsAuthMode,
  NginxPreviewResult,
  ServerPortAllocation,
  SgtmServerConfig,
} from '../types.ts';

export function sanitizeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function defaultDeployConfig(): DeployConfig {
  return {
    certbotEmail: '',
    vpsIp: '',
    appUser: '',
    basePort: 8080,
    localOnly: false,
    createSwap: true,
    cloudflareApiToken: '',
    logsViewer: {
      enabled: true,
      domain: '',
      port: 8090,
      retentionHours: 0,
      authMode: 'cloudflare-access',
      basicAuth: {
        username: 'admin',
        password: '',
      },
    },
    servers: [
      {
        slug: 'site1',
        domain: '',
        previewDomain: '',
        containerConfig: '',
        cloudflareProxied: true,
        webGtmId: '',
        tagServingPath: '/gtm.js',
      },
    ],
  };
}

export function normalizeDeployConfig(input: unknown): DeployConfig {
  if (!input || typeof input !== 'object') {
    throw new Error('Config payload must be a JSON object.');
  }
  const obj = input as Record<string, unknown>;
  const defaults = defaultDeployConfig();

  const basePortRaw = typeof obj['basePort'] === 'number' ? obj['basePort'] : Number(obj['basePort'] ?? defaults.basePort);
  const basePort = Number.isInteger(basePortRaw) && basePortRaw >= 1024 && basePortRaw <= 65000 ? basePortRaw : 8080;

  const lvRaw = (obj['logsViewer'] && typeof obj['logsViewer'] === 'object' ? obj['logsViewer'] : {}) as Record<string, unknown>;
  const baRaw = (lvRaw['basicAuth'] && typeof lvRaw['basicAuth'] === 'object' ? lvRaw['basicAuth'] : {}) as Record<string, unknown>;
  const authMode: LogsAuthMode = lvRaw['authMode'] === 'basic-auth' ? 'basic-auth' : 'cloudflare-access';

  const lvPortRaw = typeof lvRaw['port'] === 'number' ? lvRaw['port'] : Number(lvRaw['port'] ?? defaults.logsViewer.port);
  const lvPort = Number.isInteger(lvPortRaw) && lvPortRaw >= 1024 && lvPortRaw <= 65535 ? lvPortRaw : 8090;

  const retentionRaw = typeof lvRaw['retentionHours'] === 'number' ? lvRaw['retentionHours'] : Number(lvRaw['retentionHours'] ?? 0);
  const retentionHours = Number.isFinite(retentionRaw) && retentionRaw >= 0 ? Math.floor(retentionRaw) : 0;

  const serversRaw = Array.isArray(obj['servers']) ? obj['servers'] : [];
  const seenSlugs = new Set<string>();
  const servers: SgtmServerConfig[] = serversRaw.map((item, idx) => {
    const s = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
    const rawSlug = typeof s['slug'] === 'string' ? s['slug'] : `site${idx + 1}`;
    let slug = sanitizeSlug(rawSlug) || `site${idx + 1}`;
    if (seenSlugs.has(slug)) {
      slug = `${slug}-${idx + 1}`;
    }
    seenSlugs.add(slug);

    const tagPathRaw = typeof s['tagServingPath'] === 'string' && s['tagServingPath'].trim() ? s['tagServingPath'].trim() : '/gtm.js';
    const tagServingPath = tagPathRaw.startsWith('/') ? tagPathRaw : `/${tagPathRaw}`;

    return {
      slug,
      domain: typeof s['domain'] === 'string' ? s['domain'].trim() : '',
      previewDomain: typeof s['previewDomain'] === 'string' ? s['previewDomain'].trim() : '',
      containerConfig: typeof s['containerConfig'] === 'string' ? s['containerConfig'].trim() : '',
      cloudflareProxied: typeof s['cloudflareProxied'] === 'boolean' ? s['cloudflareProxied'] : true,
      webGtmId: typeof s['webGtmId'] === 'string' ? s['webGtmId'].trim() : '',
      tagServingPath,
    };
  });

  return {
    certbotEmail: typeof obj['certbotEmail'] === 'string' ? obj['certbotEmail'].trim() : '',
    vpsIp: typeof obj['vpsIp'] === 'string' ? obj['vpsIp'].trim() : '',
    appUser: typeof obj['appUser'] === 'string' ? obj['appUser'].trim() : '',
    basePort,
    localOnly: typeof obj['localOnly'] === 'boolean' ? obj['localOnly'] : false,
    createSwap: typeof obj['createSwap'] === 'boolean' ? obj['createSwap'] : true,
    cloudflareApiToken: typeof obj['cloudflareApiToken'] === 'string' ? obj['cloudflareApiToken'].trim() : '',
    logsViewer: {
      enabled: typeof lvRaw['enabled'] === 'boolean' ? lvRaw['enabled'] : true,
      domain: typeof lvRaw['domain'] === 'string' ? lvRaw['domain'].trim() : '',
      port: lvPort,
      retentionHours,
      authMode,
      basicAuth: {
        username: typeof baRaw['username'] === 'string' && baRaw['username'].trim() ? baRaw['username'].trim() : 'admin',
        password: typeof baRaw['password'] === 'string' ? baRaw['password'] : '',
      },
    },
    servers,
  };
}

export function validateForApply(config: DeployConfig): string[] {
  const errors: string[] = [];
  if (!config.certbotEmail) {
    errors.push('Certbot Email is required before applying.');
  }
  if (config.servers.length === 0) {
    errors.push('At least one sGTM server must be configured.');
  }
  config.servers.forEach((srv, idx) => {
    const label = srv.slug || `Server #${idx + 1}`;
    if (!srv.slug) errors.push(`${label}: slug is required.`);
    if (!srv.domain) errors.push(`${label}: tagging domain is required.`);
    if (!srv.containerConfig || srv.containerConfig === 'PASTE_BASE64_CONTAINER_CONFIG_HERE') {
      errors.push(`${label}: CONTAINER_CONFIG (base64 provisioning string) is required.`);
    }
  });
  if (config.logsViewer.enabled && !config.logsViewer.domain) {
    errors.push('Logs Viewer domain is required when Logs Viewer is enabled.');
  }
  return errors;
}

export class ConfigStore {
  readonly #repoRoot: string;
  readonly #configPath: string;
  readonly #examplePath: string;

  constructor(repoRoot: string, configPath?: string) {
    this.#repoRoot = repoRoot;
    this.#configPath = configPath ?? path.join(repoRoot, 'sgtm-deploy.json');
    this.#examplePath = path.join(repoRoot, 'sgtm-deploy.example.json');
  }

  get configPath(): string {
    return this.#configPath;
  }

  get repoRoot(): string {
    return this.#repoRoot;
  }

  load(): { config: DeployConfig; existsOnDisk: boolean } {
    if (fs.existsSync(this.#configPath)) {
      const raw = JSON.parse(fs.readFileSync(this.#configPath, 'utf8')) as unknown;
      return { config: normalizeDeployConfig(raw), existsOnDisk: true };
    }
    if (fs.existsSync(this.#examplePath)) {
      const raw = JSON.parse(fs.readFileSync(this.#examplePath, 'utf8')) as unknown;
      return { config: normalizeDeployConfig(raw), existsOnDisk: false };
    }
    return { config: defaultDeployConfig(), existsOnDisk: false };
  }

  save(input: unknown): DeployConfig {
    const normalized = normalizeDeployConfig(input);
    fs.writeFileSync(this.#configPath, JSON.stringify(normalized, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(this.#configPath, 0o600);
    return normalized;
  }
}

function renderServerVhost(domain: string, upstreamPort: number, comment: string, authBlock = '', sse = false): string {
  const sseDirectives = sse
    ? `
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 86400s;`
    : '';

  return `# ${comment}
server {
    listen 80;
    server_name ${domain};
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    http2 on;
    server_name ${domain};

    ssl_certificate /etc/letsencrypt/live/${domain}/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/${domain}/privkey.pem;
${authBlock}
    location / {
        proxy_pass http://127.0.0.1:${upstreamPort};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";${sseDirectives}
    }
}
`;
}

export function buildNginxPreview(config: DeployConfig): NginxPreviewResult {
  const ports: ServerPortAllocation[] = [];
  const vhosts: NginxPreviewResult['vhosts'] = [];

  config.servers.forEach((srv, idx) => {
    const prodPort = config.basePort + 2 * idx;
    const previewPort = config.basePort + 2 * idx + 1;
    const tapPort = 8100 + idx;
    const mitmPort = 8200 + idx;

    ports.push({
      index: idx,
      slug: srv.slug,
      domain: srv.domain,
      previewDomain: srv.previewDomain,
      prodPort,
      previewPort,
      tapPort,
      mitmPort,
    });

    if (srv.domain) {
      const upstreamPort = config.logsViewer.enabled ? tapPort : prodPort;
      vhosts.push({
        filename: `nginx/sites-available/${srv.domain}`,
        domain: srv.domain,
        content: renderServerVhost(
          srv.domain,
          upstreamPort,
          `sGTM Tagging (${srv.slug})${config.logsViewer.enabled ? ' via logs-viewer tap' : ''}`
        ),
      });
    }

    if (srv.previewDomain) {
      vhosts.push({
        filename: `nginx/sites-available/${srv.previewDomain}`,
        domain: srv.previewDomain,
        content: renderServerVhost(srv.previewDomain, previewPort, `sGTM Preview (${srv.slug})`),
      });
    }
  });

  if (config.logsViewer.enabled && config.logsViewer.domain) {
    const authBlock =
      config.logsViewer.authMode === 'cloudflare-access'
        ? `
    ssl_client_certificate /etc/ssl/cloudflare-origin-pull.pem;
    ssl_verify_client on;
`
        : `
    auth_basic "sGTM Logs Viewer";
    auth_basic_user_file /etc/nginx/.htpasswd-sgtm-logs;
`;
    vhosts.push({
      filename: `nginx/sites-available/${config.logsViewer.domain}`,
      domain: config.logsViewer.domain,
      content: renderServerVhost(
        config.logsViewer.domain,
        config.logsViewer.port,
        `sGTM Logs Viewer (${config.logsViewer.authMode})`,
        authBlock,
        true
      ),
    });
  }

  return { ports, vhosts };
}
