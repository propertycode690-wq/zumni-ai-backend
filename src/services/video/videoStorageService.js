import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { config } from '../../config/index.js';
import { VIDEO_UPLOAD_DIR } from '../../middleware/videoUploadMiddleware.js';
import { VideoGatewayClient } from './videoGatewayClient.js';

export const VIDEO_EXPORT_DIR = path.resolve(VIDEO_UPLOAD_DIR, 'exports');
if (!fs.existsSync(VIDEO_EXPORT_DIR)) {
  fs.mkdirSync(VIDEO_EXPORT_DIR, { recursive: true });
}

function resolveSafeLocalPath(storageKey) {
  const cleaned = String(storageKey || '').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('..') || cleaned.includes('\0')) {
    throw new Error('Invalid storage key.');
  }
  const base = path.resolve(VIDEO_UPLOAD_DIR);
  const target = path.resolve(base, cleaned);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error('Storage key resolves outside video storage directory.');
  }
  return target;
}

export const VideoStorageService = {
  getProvider() {
    return (process.env.VIDEO_STORAGE_PROVIDER || config.video?.storageProvider || 'local').toLowerCase() === 'minio'
      ? 'minio'
      : 'local';
  },

  async saveLocalBuffer(subFolder, ext, buffer) {
    const safeSub = subFolder.replace(/[^a-zA-Z0-9_-]/g, '');
    const dir = safeSub ? path.join(VIDEO_UPLOAD_DIR, safeSub) : VIDEO_UPLOAD_DIR;
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const cleanExt = ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    const filename = `v_${Date.now()}_${crypto.randomBytes(8).toString('hex')}${cleanExt}`;
    const targetPath = path.join(dir, filename);
    fs.writeFileSync(targetPath, buffer);
    const storageKey = safeSub ? `${safeSub}/${filename}` : filename;
    return {
      storageProvider: 'local',
      storageKey,
      filename,
      localPath: targetPath,
      sizeBytes: buffer.length
    };
  },

  async saveUploadedFile({ localTempPath, originalName, mimeType, subFolder = '' }) {
    const provider = this.getProvider();
    if (provider === 'minio') {
      const buf = fs.readFileSync(localTempPath);
      const uploaded = await VideoGatewayClient.uploadVideoAssetToEngine(
        buf,
        originalName || path.basename(localTempPath),
        mimeType || 'video/mp4',
        subFolder ? `videos/${subFolder}` : 'videos/uploads'
      );
      try {
        fs.unlinkSync(localTempPath);
      } catch {}
      return {
        storageProvider: 'minio',
        storageKey: uploaded.storage_key,
        filename: path.basename(uploaded.storage_key),
        sizeBytes: uploaded.size_bytes
      };
    }

    // Local provider keeps file inside VIDEO_UPLOAD_DIR (moving into subFolder if requested)
    const baseName = path.basename(localTempPath);
    if (subFolder) {
      const safeSub = subFolder.replace(/[^a-zA-Z0-9_-]/g, '');
      const targetDir = path.join(VIDEO_UPLOAD_DIR, safeSub);
      if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });
      const dest = path.join(targetDir, baseName);
      if (path.resolve(localTempPath) !== path.resolve(dest)) {
        fs.renameSync(localTempPath, dest);
      }
      const stat = fs.statSync(dest);
      return {
        storageProvider: 'local',
        storageKey: `${safeSub}/${baseName}`,
        filename: baseName,
        localPath: dest,
        sizeBytes: stat.size
      };
    }

    const stat = fs.statSync(localTempPath);
    return {
      storageProvider: 'local',
      storageKey: baseName,
      filename: baseName,
      localPath: localTempPath,
      sizeBytes: stat.size
    };
  },

  async exists({ storageProvider, storageKey }) {
    if (!storageKey) return false;
    if (storageProvider === 'minio') {
      try {
        await VideoGatewayClient.fetchStoredAssetBuffer(storageKey);
        return true;
      } catch {
        return false;
      }
    }
    try {
      const p = resolveSafeLocalPath(storageKey);
      return fs.existsSync(p);
    } catch {
      return false;
    }
  },

  getLocalPathIfAvailable({ storageProvider, storageKey }) {
    if (storageProvider === 'minio' || !storageKey) return null;
    try {
      const p = resolveSafeLocalPath(storageKey);
      return fs.existsSync(p) ? p : null;
    } catch {
      return null;
    }
  },

  async readAssetBuffer({ storageProvider, storageKey }) {
    if (storageProvider === 'minio') {
      const { buffer } = await VideoGatewayClient.fetchStoredAssetBuffer(storageKey);
      return buffer;
    }
    const p = resolveSafeLocalPath(storageKey);
    if (!fs.existsSync(p)) {
      throw new Error('Video asset file not found on storage.');
    }
    return fs.readFileSync(p);
  },

  async deleteAsset({ storageProvider, storageKey }) {
    if (!storageKey) return false;
    if (storageProvider === 'minio') {
      try {
        await VideoGatewayClient.deleteStoredAsset(storageKey);
        return true;
      } catch {
        return false;
      }
    }
    try {
      const p = resolveSafeLocalPath(storageKey);
      if (fs.existsSync(p)) fs.unlinkSync(p);
      if (fs.existsSync(`${p}.meta.json`)) fs.unlinkSync(`${p}.meta.json`);
      return true;
    } catch {
      return false;
    }
  }
};
