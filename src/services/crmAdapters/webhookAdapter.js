import { BaseCrmAdapter } from './baseAdapter.js';
import { validateOutboundUrl, secureFetchJson } from '../crmSyncHttp.js';

export class WebhookCrmAdapter extends BaseCrmAdapter {
  async validateConfig() {
    const endpointUrl = this.connection?.config?.endpointUrl || this.credentials?.endpointUrl;
    if (!endpointUrl) {
      throw new Error('Webhook adapter requires config.endpointUrl or credentials.endpointUrl.');
    }
    await validateOutboundUrl(endpointUrl);
    return { valid: true };
  }

  async testConnection() {
    await this.validateConfig();
    const endpointUrl = this.connection?.config?.endpointUrl || this.credentials?.endpointUrl;
    const headers = { 'Content-Type': 'application/json' };
    if (this.credentials?.apiKey) {
      headers.Authorization = `Bearer ${this.credentials.apiKey}`;
    }
    const res = await secureFetchJson(endpointUrl, { method: 'GET', headers });
    return { ok: res.ok, status: res.status };
  }
}

export function createCrmAdapter(connection, credentials) {
  const provider = String(connection?.provider || '').toLowerCase();
  if (provider === 'webhook' || provider === 'rest') {
    return new WebhookCrmAdapter(connection, credentials);
  }
  throw new Error(`Unsupported CRM provider: ${provider || 'unknown'}`);
}
