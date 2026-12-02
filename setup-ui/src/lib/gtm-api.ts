import type { GtmAccount, GtmContainer, GtmUsageContext, GtmWorkspace } from '../types.ts';
import type { GtmOAuthManager } from './gtm-oauth.ts';

const GTM_API_BASE = 'https://tagmanager.googleapis.com/tagmanager/v2';

export interface CreateContainerInput {
  name: string;
  usageContext: GtmUsageContext[];
  domainName?: string[];
  taggingServerUrls?: string[];
}

export interface UpdateContainerInput {
  name?: string;
  domainName?: string[];
  taggingServerUrls?: string[];
}

export class GtmApiClient {
  readonly #oauth: GtmOAuthManager;

  constructor(oauth: GtmOAuthManager) {
    this.#oauth = oauth;
  }

  async #request<T>(method: string, apiPath: string, body?: unknown): Promise<T> {
    const token = await this.#oauth.getValidAccessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };
    const init: RequestInit = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const res = await fetch(`${GTM_API_BASE}${apiPath}`, init);
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { message: text };
      }
    }

    if (!res.ok) {
      const errObj = parsed as { error?: { message?: string }; message?: string } | null;
      const msg = errObj?.error?.message || errObj?.message || `GTM API error (${res.status})`;
      throw new Error(msg);
    }

    return parsed as T;
  }

  async listAccounts(): Promise<GtmAccount[]> {
    const data = await this.#request<{ account?: GtmAccount[] }>('GET', '/accounts');
    return data.account ?? [];
  }

  async listContainers(accountId: string): Promise<GtmContainer[]> {
    const data = await this.#request<{ container?: GtmContainer[] }>(
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/containers`
    );
    return data.container ?? [];
  }

  async getContainer(accountId: string, containerId: string): Promise<GtmContainer> {
    return this.#request<GtmContainer>(
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/containers/${encodeURIComponent(containerId)}`
    );
  }

  async createContainer(accountId: string, input: CreateContainerInput): Promise<GtmContainer> {
    const payload: Record<string, unknown> = {
      name: input.name,
      usageContext: input.usageContext,
    };
    if (input.domainName && input.domainName.length > 0) {
      payload['domainName'] = input.domainName;
    }
    if (input.taggingServerUrls && input.taggingServerUrls.length > 0) {
      payload['taggingServerUrls'] = input.taggingServerUrls;
    }
    return this.#request<GtmContainer>(
      'POST',
      `/accounts/${encodeURIComponent(accountId)}/containers`,
      payload
    );
  }

  async updateContainer(accountId: string, containerId: string, input: UpdateContainerInput): Promise<GtmContainer> {
    const existing = await this.getContainer(accountId, containerId);
    const payload: Record<string, unknown> = {
      ...existing,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.domainName !== undefined ? { domainName: input.domainName } : {}),
      ...(input.taggingServerUrls !== undefined ? { taggingServerUrls: input.taggingServerUrls } : {}),
    };
    return this.#request<GtmContainer>(
      'PUT',
      `/accounts/${encodeURIComponent(accountId)}/containers/${encodeURIComponent(containerId)}`,
      payload
    );
  }

  async listWorkspaces(accountId: string, containerId: string): Promise<GtmWorkspace[]> {
    const data = await this.#request<{ workspace?: GtmWorkspace[] }>(
      'GET',
      `/accounts/${encodeURIComponent(accountId)}/containers/${encodeURIComponent(containerId)}/workspaces`
    );
    return data.workspace ?? [];
  }
}
