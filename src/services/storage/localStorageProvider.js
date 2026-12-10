import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';

export class LocalStorageProvider {
  constructor(options = {}) {
    this.provider = 'local';
    this.rootDir = path.resolve(options.rootDir || path.join(process.cwd(), 'uploads'));
    this.publicBaseUrl = options.publicBaseUrl || '/uploads';
  }

  resolveSafePath(storageKey) {
    if (!storageKey || typeof storageKey !== 'string') {
      throw new Error('Invalid storageKey.');
    }
    const normalized = storageKey.replace(/\\/g, '/').replace(/^\/+/, '');
    if (normalized.includes('..') || path.isAbsolute(normalized)) {
      throw new Error('Path traversal rejected.');
    }
    const fullPath = path.resolve(this.rootDir, normalized);
    if (!fullPath.startsWith(this.rootDir + path.sep) && fullPath !== this.rootDir) {
      throw new Error('Path traversal rejected.');
    }
    return { normalized, fullPath };
  }

  async upload(storageKey, data, _contentType = 'application/octet-stream') {
    const { normalized, fullPath } = this.resolveSafePath(storageKey);
    await fsp.mkdir(path.dirname(fullPath), { recursive: true });
    if (Buffer.isBuffer(data) || typeof data === 'string') {
      await fsp.writeFile(fullPath, data);
    } else if (data instanceof Readable || (data && typeof data.pipe === 'function')) {
      await new Promise((resolve, reject) => {
        const ws = fs.createWriteStream(fullPath);
        data.pipe(ws);
        ws.on('finish', resolve);
        ws.on('error', reject);
        data.on('error', reject);
      });
    } else {
      throw new Error('Unsupported upload payload.');
    }
    return { provider: this.provider, key: normalized, url: this.getUrl(normalized) };
  }

  async getReadStream(storageKey) {
    const { fullPath } = this.resolveSafePath(storageKey);
    await fsp.access(fullPath, fs.constants.R_OK);
    return fs.createReadStream(fullPath);
  }

  async exists(storageKey) {
    const { fullPath } = this.resolveSafePath(storageKey);
    try {
      await fsp.access(fullPath, fs.constants.F_OK);
      return true;
    } catch {
      return false;
    }
  }

  async delete(storageKey) {
    const { fullPath } = this.resolveSafePath(storageKey);
    try {
      await fsp.unlink(fullPath);
      return true;
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      throw err;
    }
  }

  getUrl(storageKey) {
    const clean = String(storageKey || '').replace(/\\/g, '/').replace(/^\/+/, '');
    return `${this.publicBaseUrl}/${clean}`;
  }
}
