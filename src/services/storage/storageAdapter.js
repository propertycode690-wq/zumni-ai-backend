import { LocalStorageProvider } from './localStorageProvider.js';
import { S3StorageProvider } from './s3StorageProvider.js';
import { CloudinaryStorageProvider } from './cloudinaryStorageProvider.js';

export function getStorageAdapter(options = {}) {
  const provider = String(options.provider || process.env.STORAGE_PROVIDER || 'local').toLowerCase();
  if (provider === 'local') {
    return new LocalStorageProvider(options);
  }
  if (provider === 'cloudinary') {
    return new CloudinaryStorageProvider(options);
  }
  if (provider === 's3') {
    return new S3StorageProvider(options);
  }
  throw new Error(`Unsupported STORAGE_PROVIDER: ${provider}`);
}
