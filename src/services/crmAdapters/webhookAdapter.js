import { BaseCrmAdapter } from './baseAdapter.js';
import { validateOutboundUrl, secureFetchJson } from '../crmSyncHttp.js';

export class WebhookCrmAdapter extends BaseCrmAdapter {
  constructor(connection, credentials, httpOptions = {}) {
    super(connection, credentials);
    this.httpOptions = httpOptions;
  }

  async validateConfig() {
    const endpointUrl = this.connection?.config?.endpointUrl || this.credentials?.endpointUrl;
    if (!endpointUrl) {
      throw new Error('Webhook adapter requires config.endpointUrl or credentials.endpointUrl.');
    }
    await validateOutboundUrl(endpointUrl, this.httpOptions);
    return { valid: true };
  }

  async testConnection() {
    await this.validateConfig();
    const endpointUrl = this.connection?.config?.endpointUrl || this.credentials?.endpointUrl;
    const headers = { 'Content-Type': 'application/json' };
    if (this.credentials?.apiKey) {
      headers.Authorization = `Bearer ${this.credentials.apiKey}`;
    }
    const res = await secureFetchJson(endpointUrl, { ...this.httpOptions, method: 'GET', headers });
    return { ok: res.ok, status: res.status };
  }

  async syncRecords(payload) {
    await this.validateConfig();
    const endpointUrl = this.connection?.config?.endpointUrl || this.credentials?.endpointUrl;
    const headers = { 'Content-Type': 'application/json' };
    if (this.credentials?.apiKey) {
      headers.Authorization = `Bearer ${this.credentials.apiKey}`;
    }
    const res = await secureFetchJson(endpointUrl, {
      ...this.httpOptions,
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    });
    return { ok: res.ok, status: res.status, data: res.data || null };
  }
}

export function createCrmAdapter(connection, credentials, httpOptions) {
  const provider = String(connection?.provider || '').toLowerCase();
  if (provider === 'webhook' || provider === 'rest') {
    return new WebhookCrmAdapter(connection, credentials, httpOptions);
  }
  throw new Error(`Unsupported CRM provider: ${provider || 'unknown'}`);
}
