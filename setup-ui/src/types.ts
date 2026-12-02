export type LogsAuthMode = 'cloudflare-access' | 'basic-auth';

export interface LogsViewerBasicAuth {
  username: string;
  password: string;
}

export interface LogsViewerConfig {
  enabled: boolean;
  domain: string;
  port: number;
  retentionHours: number;
  authMode: LogsAuthMode;
  basicAuth: LogsViewerBasicAuth;
}

export interface SgtmServerConfig {
  slug: string;
  domain: string;
  previewDomain: string;
  containerConfig: string;
  cloudflareProxied: boolean;
  webGtmId: string;
  tagServingPath: string;
}

export interface DeployConfig {
  certbotEmail: string;
  vpsIp: string;
  appUser: string;
  basePort: number;
  localOnly: boolean;
  createSwap: boolean;
  cloudflareApiToken: string;
  logsViewer: LogsViewerConfig;
  servers: SgtmServerConfig[];
}

export interface ServerPortAllocation {
  index: number;
  slug: string;
  domain: string;
  previewDomain: string;
  prodPort: number;
  previewPort: number;
  tapPort: number;
  mitmPort: number;
}

export interface NginxPreviewResult {
  ports: ServerPortAllocation[];
  vhosts: Array<{
    filename: string;
    domain: string;
    content: string;
  }>;
}

export interface GcpOAuthClientConfig {
  clientId: string;
  clientSecret: string;
}

export interface GtmAuthStatus {
  configured: boolean;
  authenticated: boolean;
  clientIdPreview: string;
  redirectUri: string;
  scopes: string[];
  expiresAt: number | null;
}

export interface GtmAccount {
  accountId: string;
  name: string;
  path: string;
}

export type GtmUsageContext = 'web' | 'android' | 'ios' | 'amp' | 'server' | 'androidSdk5' | 'iosSdk5';

export interface GtmContainer {
  accountId: string;
  containerId: string;
  name: string;
  publicId: string;
  usageContext: GtmUsageContext[];
  domainName?: string[];
  taggingServerUrls?: string[];
  tagIds?: string[];
  path: string;
}

export interface GtmWorkspace {
  accountId: string;
  containerId: string;
  workspaceId: string;
  name: string;
  description?: string;
  path: string;
}

export type ApplyJobStatus = 'idle' | 'running' | 'succeeded' | 'failed';

export interface ApplyJobState {
  status: ApplyJobStatus;
  command: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  logs: string[];
}
