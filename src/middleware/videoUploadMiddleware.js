import multer from 'multer';
import path from 'path';
import crypto from 'crypto';
import fs from 'fs';
import { config } from '../config/index.js';

export const VIDEO_UPLOAD_DIR = path.resolve(config.upload.dir, 'videos');
export const VIDEO_SOURCE_IMAGE_DIR = path.resolve(VIDEO_UPLOAD_DIR, 'sources');
export const VIDEO_JOB_META_DIR = path.resolve(VIDEO_UPLOAD_DIR, 'jobs');

for (const dir of [VIDEO_UPLOAD_DIR, VIDEO_SOURCE_IMAGE_DIR, VIDEO_JOB_META_DIR]) {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

const ALLOWED_VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm', '.mkv']);
const ALLOWED_VIDEO_MIMES = new Set([
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-matroska'
]);

const ALLOWED_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

function createUploadError(message, code) {
  const err = new Error(message);
  err.status = 400;
  err.statusCode = 400;
  err.code = code;
  return err;
}

const videoStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, VIDEO_UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const safeExt = ALLOWED_VIDEO_EXTENSIONS.has(ext) ? ext : '.mp4';
    cb(null, `vid_${Date.now()}_${crypto.randomBytes(10).toString('hex')}${safeExt}`);
  }
});

const sourceImageStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, VIDEO_SOURCE_IMAGE_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const safeExt = ALLOWED_IMAGE_EXTENSIONS.has(ext) ? ext : '.png';
    cb(null, `vimg_${Date.now()}_${crypto.randomBytes(10).toString('hex')}${safeExt}`);
  }
});

export const uploadVideoFile = multer({
  storage: videoStorage,
  limits: {
    fileSize: (config.video?.maxVideoUploadMb || 250) * 1024 * 1024
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
      return cb(
        createUploadError(
          `Unsupported video extension '${ext}'. Allowed: .mp4, .mov, .webm, .mkv.`,
          'INVALID_FILE_EXTENSION'
        ),
        false
      );
    }
    if (!ALLOWED_VIDEO_MIMES.has((file.mimetype || '').toLowerCase())) {
      return cb(
        createUploadError(
          `Unsupported video MIME type '${file.mimetype}'.`,
          'INVALID_MIME_TYPE'
        ),
        false
      );
    }
    cb(null, true);
  }
});

export const uploadVideoSourceImage = multer({
  storage: sourceImageStorage,
  limits: {
    fileSize: (config.video?.maxSourceImageMb || 20) * 1024 * 1024
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      return cb(
        createUploadError(
          `Unsupported image extension '${ext}'. Allowed: .png, .jpg, .jpeg, .webp.`,
          'INVALID_FILE_EXTENSION'
        ),
        false
      );
    }
    if (!ALLOWED_IMAGE_MIMES.has((file.mimetype || '').toLowerCase())) {
      return cb(
        createUploadError(
          `Unsupported image MIME type '${file.mimetype}'.`,
          'INVALID_MIME_TYPE'
        ),
        false
      );
    }
    cb(null, true);
  }
});
