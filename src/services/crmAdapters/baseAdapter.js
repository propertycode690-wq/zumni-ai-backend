export class BaseCrmAdapter {
  constructor(connection, credentials = {}) {
    this.connection = connection;
    this.credentials = credentials;
  }

  validateConfig() {
    throw new Error('validateConfig() must be implemented by adapter.');
  }

  async testConnection() {
    throw new Error('testConnection() must be implemented by adapter.');
  }

  async fetchRecords() {
    throw new Error('fetchRecords() must be implemented by adapter.');
  }

  async sendRecords() {
    throw new Error('sendRecords() must be implemented by adapter.');
  }
}
