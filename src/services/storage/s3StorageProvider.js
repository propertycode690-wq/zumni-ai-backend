export class S3StorageProvider {
  constructor(options = {}) {
    this.provider = 's3';
    this.bucket = options.bucket || process.env.S3_BUCKET || '';
    this.region = options.region || process.env.S3_REGION || 'us-east-1';
    this.endpoint = options.endpoint || process.env.S3_ENDPOINT || '';
    this.accessKeyId = options.accessKeyId || process.env.S3_ACCESS_KEY_ID || '';
    this.secretAccessKey = options.secretAccessKey || process.env.S3_SECRET_ACCESS_KEY || '';
    this.client = options.client || null;

    if (!this.client && (!this.bucket || !this.accessKeyId || !this.secretAccessKey)) {
      throw new Error('S3 storage is not configured (S3_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY required).');
    }
  }

  validateKey(storageKey) {
    if (!storageKey || typeof storageKey !== 'string' || storageKey.includes('..')) {
      throw new Error('Invalid S3 storageKey.');
    }
    return storageKey.replace(/\\/g, '/').replace(/^\/+/, '');
  }

  async upload(storageKey, data, contentType = 'application/octet-stream') {
    const key = this.validateKey(storageKey);
    if (!this.client) throw new Error('S3 client not initialized.');
    await this.client.putObject({ Bucket: this.bucket, Key: key, Body: data, ContentType: contentType });
    return { provider: this.provider, key, url: this.getUrl(key) };
  }

  async getReadStream(storageKey) {
    const key = this.validateKey(storageKey);
    if (!this.client) throw new Error('S3 client not initialized.');
    return this.client.getObjectStream({ Bucket: this.bucket, Key: key });
  }

  async exists(storageKey) {
    const key = this.validateKey(storageKey);
    if (!this.client) throw new Error('S3 client not initialized.');
    return this.client.headObject({ Bucket: this.bucket, Key: key });
  }

  async delete(storageKey) {
    const key = this.validateKey(storageKey);
    if (!this.client) throw new Error('S3 client not initialized.');
    return this.client.deleteObject({ Bucket: this.bucket, Key: key });
  }

  getUrl(storageKey) {
    const key = this.validateKey(storageKey);
    if (this.endpoint) {
      return `${this.endpoint.replace(/\/+$/, '')}/${this.bucket}/${key}`;
    }
    return `https://${this.bucket}.s3.${this.region}.amazonaws.com/${key}`;
  }
}
