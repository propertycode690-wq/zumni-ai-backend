import {
  isCloudinaryConfigured,
  uploadToCloudinary,
  deleteFromCloudinary,
} from '../cloudinaryService.js';

export class CloudinaryStorageProvider {
  constructor(options = {}) {
    this.provider = 'cloudinary';
    this.folder = options.folder || 'zunme-ai/images';
    this.uploadFn = options.uploadFn || uploadToCloudinary;
    this.deleteFn = options.deleteFn || deleteFromCloudinary;
    this.isConfiguredFn = options.isConfiguredFn || isCloudinaryConfigured;

    if (!options.uploadFn && !this.isConfiguredFn()) {
      throw new Error('Cloudinary is not configured in environment variables.');
    }
  }

  async upload(storageKey, filePath, _contentType = 'image/png') {
    if (!filePath || typeof filePath !== 'string') {
      throw new Error('CloudinaryStorageProvider.upload requires a local file path.');
    }
    const cleanKey = String(storageKey || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const res = await this.uploadFn(filePath, {
      folder: this.folder,
      resourceType: 'image',
      ...(cleanKey ? { publicId: cleanKey } : {}),
    });
    return {
      provider: this.provider,
      key: res.publicId,
      url: res.url,
    };
  }

  async getReadStream() {
    throw new Error('CloudinaryStorageProvider does not support direct filesystem read streams; use getUrl().');
  }

  async exists(storageKey) {
    return Boolean(storageKey && typeof storageKey === 'string' && storageKey.trim().length > 0);
  }

  async delete(storageKey) {
    if (!storageKey || typeof storageKey !== 'string') return false;
    await this.deleteFn(storageKey, 'image');
    return true;
  }

  getUrl(storageKey) {
    const clean = String(storageKey || '').replace(/^\/+/, '');
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME || '';
    if (!cloudName || !clean) return '';
    return `https://res.cloudinary.com/${cloudName}/image/upload/${clean}`;
  }
}
