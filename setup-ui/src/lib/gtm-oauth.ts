import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { GcpOAuthClientConfig, GtmAuthStatus } from '../types.ts';

export const GTM_SCOPES = [
  'https://www.googleapis.com/auth/tagmanager.readonly',
  'https://www.googleapis.com/auth/tagmanager.edit.containers',
  'https://www.googleapis.com/auth/tagmanager.edit.containerversions',
];

interface StoredTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  scopes: string[];
}

interface PendingAuthState {
  codeVerifier: string;
  createdAt: number;
}

export class GtmOAuthManager {
  readonly #oauthConfigPath: string;
  readonly #tokensPath: string;
  readonly #redirectUri: string;
  readonly #pendingStates = new Map<string, PendingAuthState>();

  constructor(baseDir: string, redirectUri: string) {
    this.#oauthConfigPath = path.join(baseDir, '.gcp-oauth.json');
    this.#tokensPath = path.join(baseDir, '.gtm-tokens.json');
    this.#redirectUri = redirectUri;
  }

  get redirectUri(): string {
    return this.#redirectUri;
  }

  getClientConfig(): GcpOAuthClientConfig | null {
    const envClientId = process.env['GCP_OAUTH_CLIENT_ID']?.trim();
    const envClientSecret = process.env['GCP_OAUTH_CLIENT_SECRET']?.trim();
    if (envClientId && envClientSecret) {
      return { clientId: envClientId, clientSecret: envClientSecret };
    }

    if (!fs.existsSync(this.#oauthConfigPath)) {
      return null;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.#oauthConfigPath, 'utf8')) as Partial<GcpOAuthClientConfig>;
      if (typeof raw.clientId === 'string' && raw.clientId.trim() && typeof raw.clientSecret === 'string' && raw.clientSecret.trim()) {
        return { clientId: raw.clientId.trim(), clientSecret: raw.clientSecret.trim() };
      }
      return null;
    } catch {
      return null;
    }
  }

  saveClientConfig(config: GcpOAuthClientConfig): void {
    const clientId = config.clientId.trim();
    const clientSecret = config.clientSecret.trim();
    if (!clientId || !clientSecret) {
      throw new Error('Both GCP OAuth Client ID and Client Secret are required.');
    }
    fs.writeFileSync(this.#oauthConfigPath, JSON.stringify({ clientId, clientSecret }, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(this.#oauthConfigPath, 0o600);
  }

  #readTokens(): StoredTokens | null {
    if (!fs.existsSync(this.#tokensPath)) {
      return null;
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.#tokensPath, 'utf8')) as Partial<StoredTokens>;
      if (typeof raw.accessToken === 'string' && typeof raw.expiresAt === 'number') {
        return {
          accessToken: raw.accessToken,
          refreshToken: typeof raw.refreshToken === 'string' ? raw.refreshToken : '',
          expiresAt: raw.expiresAt,
          scopes: Array.isArray(raw.scopes) ? raw.scopes.filter((s): s is string => typeof s === 'string') : GTM_SCOPES,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  #writeTokens(tokens: StoredTokens): void {
    fs.writeFileSync(this.#tokensPath, JSON.stringify(tokens, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(this.#tokensPath, 0o600);
  }

  clearTokens(): void {
    if (fs.existsSync(this.#tokensPath)) {
      fs.rmSync(this.#tokensPath);
    }
  }

  getStatus(): GtmAuthStatus {
    const cfg = this.getClientConfig();
    const tokens = this.#readTokens();
    const clientIdPreview = cfg
      ? cfg.clientId.length > 20
        ? `${cfg.clientId.slice(0, 12)}...${cfg.clientId.slice(-16)}`
        : cfg.clientId
      : '';
    const authenticated = Boolean(tokens && (tokens.refreshToken || tokens.expiresAt > Date.now() + 10_000));
    return {
      configured: Boolean(cfg),
      authenticated,
      clientIdPreview,
      redirectUri: this.#redirectUri,
      scopes: tokens?.scopes ?? GTM_SCOPES,
      expiresAt: tokens?.expiresAt ?? null,
    };
  }

  createAuthorizationUrl(): string {
    const cfg = this.getClientConfig();
    if (!cfg) {
      throw new Error('GCP OAuth Client ID and Secret must be configured before signing in.');
    }

    // Prune stale states older than 15 minutes
    const now = Date.now();
    for (const [key, value] of this.#pendingStates.entries()) {
      if (now - value.createdAt > 15 * 60 * 1000) {
        this.#pendingStates.delete(key);
      }
    }

    const state = crypto.randomBytes(24).toString('hex');
    const codeVerifier = crypto.randomBytes(32).toString('base64url');
    const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');

    this.#pendingStates.set(state, { codeVerifier, createdAt: now });

    const params = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: this.#redirectUri,
      response_type: 'code',
      scope: GTM_SCOPES.join(' '),
      access_type: 'offline',
      prompt: 'consent',
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
    });

    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  async handleCallback(code: string, state: string): Promise<void> {
    const pending = this.#pendingStates.get(state);
    if (!pending) {
      throw new Error('Invalid or expired OAuth state parameter.');
    }
    this.#pendingStates.delete(state);

    const cfg = this.getClientConfig();
    if (!cfg) {
      throw new Error('GCP OAuth client configuration is missing.');
    }

    const body = new URLSearchParams({
      code,
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      redirect_uri: this.#redirectUri,
      grant_type: 'authorization_code',
      code_verifier: pending.codeVerifier,
    });

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
      error_description?: string;
    };

    if (!res.ok || !data.access_token) {
      throw new Error(data.error_description || data.error || `Token exchange failed (${res.status})`);
    }

    const existing = this.#readTokens();
    this.#writeTokens({
      accessToken: data.access_token,
      refreshToken: data.refresh_token || existing?.refreshToken || '',
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
      scopes: data.scope ? data.scope.split(' ') : GTM_SCOPES,
    });
  }

  async getValidAccessToken(): Promise<string> {
    const tokens = this.#readTokens();
    if (!tokens) {
      throw new Error('Not signed in to Google Tag Manager. Connect your GCP OAuth client first.');
    }

    if (tokens.expiresAt > Date.now() + 60_000) {
      return tokens.accessToken;
    }

    if (!tokens.refreshToken) {
      this.clearTokens();
      throw new Error('Google OAuth token expired and no refresh token is available. Please sign in again.');
    }

    const cfg = this.getClientConfig();
    if (!cfg) {
      throw new Error('GCP OAuth client configuration is missing.');
    }

    const body = new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      refresh_token: tokens.refreshToken,
      grant_type: 'refresh_token',
    });

    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });

    const data = (await res.json()) as {
      access_token?: string;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };

    if (!res.ok || !data.access_token) {
      this.clearTokens();
      throw new Error(data.error_description || data.error || `Failed to refresh OAuth token (${res.status})`);
    }

    const updated: StoredTokens = {
      accessToken: data.access_token,
      refreshToken: tokens.refreshToken,
      expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000,
      scopes: tokens.scopes,
    };
    this.#writeTokens(updated);
    return updated.accessToken;
  }
}
