import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { PNG } from 'pngjs';
import jpeg from 'jpeg-js';
import { getPool } from '../../db/pool.js';
import { QuotaService, QuotaExceededError } from '../quotaService.js';
import { config } from '../../config/index.js';
import {
  VIDEO_UPLOAD_DIR,
  VIDEO_JOB_META_DIR
} from '../../middleware/videoUploadMiddleware.js';

const execFileAsync = promisify(execFile);

function getStreamSigningSecret() {
  return (process.env.JWT_SECRET || config.auth?.jwtSecret || '').trim();
}

export function createVideoStreamToken(assetId, userId) {
  const secret = getStreamSigningSecret();
  if (!secret) return null;
  const exp = Math.floor(Date.now() / 1000) + (config.video?.streamTokenTtlSeconds || 900);
  const payload = Buffer.from(JSON.stringify({ assetId, userId, exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(`vstream:${payload}`).digest('base64url');
  return `${payload}.${sig}`;
}

export function verifyVideoStreamToken(token, expectedAssetId) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payloadB64, sigB64] = parts;
  const secret = getStreamSigningSecret();
  if (!secret || !payloadB64 || !sigB64) return null;

  const expectedSig = crypto.createHmac('sha256', secret).update(`vstream:${payloadB64}`).digest();
  let providedSig;
  try {
    providedSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return null;
  }
  if (
    providedSig.length !== expectedSig.length ||
    !crypto.timingSafeEqual(providedSig, expectedSig)
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!parsed || parsed.assetId !== expectedAssetId || !parsed.userId) return null;
    if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function validateImageFileContent(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length < 12) {
    throw new Error('Uploaded image file is empty or truncated.');
  }

  // PNG signature
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    const parsed = PNG.sync.read(buf);
    if (parsed.width < 128 || parsed.height < 128 || parsed.width > 4096 || parsed.height > 4096) {
      throw new Error(`Image dimensions ${parsed.width}x${parsed.height} must be between 128px and 4096px.`);
    }
    return { format: 'PNG', mimeType: 'image/png', width: parsed.width, height: parsed.height, buffer: buf };
  }

  // JPEG signature
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    const decoded = jpeg.decode(buf, { useTArray: true, maxMemoryUsageInMB: 256 });
    if (decoded.width < 128 || decoded.height < 128 || decoded.width > 4096 || decoded.height > 4096) {
      throw new Error(`Image dimensions ${decoded.width}x${decoded.height} must be between 128px and 4096px.`);
    }
    return { format: 'JPEG', mimeType: 'image/jpeg', width: decoded.width, height: decoded.height, buffer: buf };
  }

  // WEBP signature: RIFF....WEBP
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') {
    return { format: 'WEBP', mimeType: 'image/webp', width: null, height: null, buffer: buf };
  }

  throw new Error('Invalid image content: file signature does not match PNG, JPEG, or WEBP.');
}

export function validateVideoMagicBytes(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    if (bytesRead < 12) {
      throw new Error('Uploaded video file is too small or empty.');
    }

    // MP4 / MOV ISO BMFF: bytes 4..8 == 'ftyp'
    if (header.slice(4, 8).toString('ascii') === 'ftyp') {
      return true;
    }

    // WebM / MKV EBML header: 1A 45 DF A3
    if (header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3) {
      return true;
    }

    throw new Error('Invalid video file content: unrecognized MP4/MOV/WebM/MKV header.');
  } finally {
    fs.closeSync(fd);
  }
}

export async function inspectVideoWithFfprobe(filePath) {
  const ffprobeBin = process.env.FFPROBE_PATH || config.video?.ffprobePath || 'ffprobe';
  try {
    const { stdout } = await execFileAsync(
      ffprobeBin,
      ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', filePath],
      { timeout: 15000 }
    );
    const data = JSON.parse(stdout || '{}');
    const streams = Array.isArray(data.streams) ? data.streams : [];
    const videoStream = streams.find((s) => s.codec_type === 'video');
    if (!videoStream) {
      throw new Error('Uploaded file contains no video stream.');
    }
    const rate = String(videoStream.avg_frame_rate || videoStream.r_frame_rate || '0/1');
    let fps = null;
    if (rate.includes('/')) {
      const [n, d] = rate.split('/').map(Number);
      if (d) fps = Math.round((n / d) * 100) / 100;
    }
    const fmt = data.format || {};
    return {
      ffprobeAvailable: true,
      width: Number(videoStream.width) || null,
      height: Number(videoStream.height) || null,
      fps,
      durationSeconds: fmt.duration ? Math.round(Number(fmt.duration) * 100) / 100 : null,
      codec: videoStream.codec_name || null
    };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        ffprobeAvailable: false,
        width: null,
        height: null,
        fps: null,
        durationSeconds: null,
        codec: null
      };
    }
    throw err;
  }
}

export async function extractVideoThumbnail(filePath, thumbnailBaseName) {
  const ffmpegBin = process.env.FFMPEG_PATH || config.video?.ffmpegPath || 'ffmpeg';
  const thumbDir = path.resolve(VIDEO_UPLOAD_DIR, 'thumbnails');
  if (!fs.existsSync(thumbDir)) {
    fs.mkdirSync(thumbDir, { recursive: true });
  }
  const safeName = `${path.basename(thumbnailBaseName).replace(/[^a-zA-Z0-9_-]/g, '')}.jpg`;
  const thumbPath = path.join(thumbDir, safeName);

  for (const seekSec of ['0.2', '0']) {
    try {
      await execFileAsync(
        ffmpegBin,
        ['-y', '-ss', seekSec, '-i', filePath, '-vframes', '1', '-q:v', '4', thumbPath],
        { timeout: 15000 }
      );
      if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).size > 0) {
        return `thumbnails/${safeName}`;
      }
    } catch {
      // Fallback to t=0 or graceful skip if FFmpeg binary is absent
    }
  }
  return null;
}

export const VideoService = {
  buildAssetResponse(row, userId) {
    let meta = {};
    try {
      meta = typeof row.source_metadata === 'string' ? JSON.parse(row.source_metadata) : (row.source_metadata || {});
    } catch {}
    const assetId = row.id;
    const st = createVideoStreamToken(assetId, userId);
    return {
      id: assetId,
      title: row.title,
      kind: meta.kind || 'uploaded',
      mimeType: meta.mimeType || 'video/mp4',
      sizeBytes: meta.sizeBytes || 0,
      width: meta.width ?? null,
      height: meta.height ?? null,
      fps: meta.fps ?? null,
      durationSeconds: meta.durationSeconds ?? null,
      codec: meta.codec ?? null,
      model: meta.model ?? null,
      prompt: meta.prompt ?? null,
      jobId: meta.jobId ?? null,
      createdAt: row.created_at,
      streamUrl: `/api/videos/assets/${encodeURIComponent(assetId)}/stream${st ? `?st=${encodeURIComponent(st)}` : ''}`,
      thumbnailUrl: meta.thumbnailKey
        ? `/api/videos/assets/${encodeURIComponent(assetId)}/thumbnail${st ? `?st=${encodeURIComponent(st)}` : ''}`
        : null
    };
  },

  async createVideoAssetRecord({
    assetId,
    userId,
    projectId = null,
    title,
    kind,
    filename,
    mimeType,
    sizeBytes,
    width = null,
    height = null,
    fps = null,
    durationSeconds = null,
    codec = null,
    model = null,
    prompt = null,
    jobId = null,
    engineStorageKey = null,
    thumbnailKey = null
  }) {
    const id = assetId || `vid_${crypto.randomBytes(8).toString('hex')}`;
    const safeFilename = path.basename(filename);
    const streamPath = `/api/videos/assets/${id}/stream`;
    const meta = {
      assetId: id,
      projectId: projectId || null,
      kind,
      filename: safeFilename,
      mimeType,
      sizeBytes,
      width,
      height,
      fps,
      durationSeconds,
      codec,
      model,
      prompt,
      jobId,
      engineStorageKey,
      thumbnailKey
    };

    // Write local ownership sidecar
    const sidecarPath = path.join(VIDEO_UPLOAD_DIR, `${safeFilename}.meta.json`);
    fs.writeFileSync(sidecarPath, JSON.stringify({ assetId: id, userId, filename: safeFilename, createdAt: new Date().toISOString() }));

    const pool = getPool();
    await pool.query(
      `INSERT INTO library_items (id, user_id, title, content_type, content, preview_text, source_metadata, tags)
       VALUES (?, ?, ?, 'VIDEO', ?, ?, ?, ?)`,
      [
        id,
        userId,
        (title || 'Video Asset').slice(0, 250),
        streamPath,
        `${kind === 'generated' ? 'AI Generated Video' : 'Uploaded Video'} • ${mimeType}`,
        JSON.stringify(meta),
        JSON.stringify(['video', kind])
      ]
    );

    const [rows] = await pool.query('SELECT * FROM library_items WHERE id = ? AND user_id = ? LIMIT 1', [id, userId]);
    try {
      await pool.query(
        `INSERT IGNORE INTO video_assets (
          id, user_id, project_id, library_item_id, asset_role, title,
          storage_provider, storage_key, original_name, mime_type, file_size,
          width, height, fps, duration_seconds, codec, metadata_source, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, 'local', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          userId,
          projectId || null,
          id,
          kind === 'generated' ? 'generated_video' : 'uploaded_video',
          (title || 'Video Asset').slice(0, 250),
          safeFilename,
          safeFilename,
          mimeType,
          sizeBytes,
          width,
          height,
          fps,
          durationSeconds,
          codec,
          width ? 'ffprobe' : 'magic-bytes',
          JSON.stringify(meta)
        ]
      );
      if (projectId) {
        await pool.query(
          `UPDATE video_projects
           SET active_asset_id = COALESCE(active_asset_id, ?),
               status = CASE WHEN status = 'DRAFT' THEN 'ACTIVE' ELSE status END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND user_id = ?`,
          [id, projectId, userId]
        );
      }
    } catch (syncErr) {
      if (syncErr?.code !== 'ER_NO_SUCH_TABLE') {
        console.warn('[VideoService] Could not sync video_assets row:', syncErr.message);
      }
    }
    const built = this.buildAssetResponse(rows[0], userId);
    return { ...built, projectId: projectId || null };
  },

  async listUserVideoAssets(userId) {
    const pool = getPool();
    try {
      const [vaRows] = await pool.query(
        `SELECT * FROM video_assets
         WHERE user_id = ? AND asset_role IN ('uploaded_video', 'generated_video', 'exported_video')
         ORDER BY created_at DESC
         LIMIT 100`,
        [userId]
      );
      if (vaRows.length > 0) {
        return vaRows.map((r) => {
          const st = createVideoStreamToken(r.id, userId);
          let meta = {};
          try {
            meta = r.metadata_json ? JSON.parse(r.metadata_json) : {};
          } catch {}
          return {
            id: r.id,
            projectId: r.project_id,
            title: r.title,
            kind: r.asset_role === 'generated_video' ? 'generated' : r.asset_role === 'exported_video' ? 'exported' : 'uploaded',
            mimeType: r.mime_type,
            sizeBytes: Number(r.file_size || 0),
            width: r.width !== null ? Number(r.width) : null,
            height: r.height !== null ? Number(r.height) : null,
            fps: r.fps !== null ? Number(r.fps) : null,
            durationSeconds: r.duration_seconds !== null ? Number(r.duration_seconds) : null,
            codec: r.codec || null,
            model: meta.model ?? null,
            prompt: meta.prompt ?? null,
            jobId: meta.jobId ?? null,
            createdAt: r.created_at,
            streamUrl: `/api/videos/assets/${encodeURIComponent(r.id)}/stream${st ? `?st=${encodeURIComponent(st)}` : ''}`,
            thumbnailUrl: meta.thumbnailKey
              ? `/api/videos/assets/${encodeURIComponent(r.id)}/thumbnail${st ? `?st=${encodeURIComponent(st)}` : ''}`
              : null
          };
        });
      }
    } catch (err) {
      if (err?.code !== 'ER_NO_SUCH_TABLE') throw err;
    }

    const [rows] = await pool.query(
      `SELECT * FROM library_items
       WHERE user_id = ? AND content_type = 'VIDEO'
       ORDER BY created_at DESC
       LIMIT 50`,
      [userId]
    );
    return rows.map((r) => this.buildAssetResponse(r, userId));
  },

  async getOwnedVideoAsset(assetId, userId = null) {
    const pool = getPool();
    try {
      const [vaRows] = await pool.query(
        `SELECT * FROM video_assets WHERE id = ? LIMIT 1`,
        [assetId]
      );
      if (vaRows.length > 0) {
        const va = vaRows[0];
        if (userId && va.user_id !== userId) {
          return null;
        }
        let parsedMeta = {};
        try {
          parsedMeta = va.metadata_json ? JSON.parse(va.metadata_json) : {};
        } catch {}
        return {
          row: {
            id: va.id,
            user_id: va.user_id,
            title: va.title,
            created_at: va.created_at,
            source_metadata: parsedMeta
          },
          meta: {
            ...parsedMeta,
            kind: va.asset_role === 'generated_video' ? 'generated' : va.asset_role === 'exported_video' ? 'exported' : 'uploaded',
            filename: parsedMeta.filename || va.storage_key,
            storageProvider: va.storage_provider || 'local',
            storageKey: va.storage_key,
            mimeType: va.mime_type,
            sizeBytes: Number(va.file_size || 0),
            width: va.width !== null ? Number(va.width) : null,
            height: va.height !== null ? Number(va.height) : null,
            fps: va.fps !== null ? Number(va.fps) : null,
            durationSeconds: va.duration_seconds !== null ? Number(va.duration_seconds) : null,
            codec: va.codec || null
          }
        };
      }
    } catch (err) {
      if (err?.code !== 'ER_NO_SUCH_TABLE') throw err;
    }

    const [rows] = await pool.query(
      `SELECT * FROM library_items WHERE id = ? AND content_type = 'VIDEO' LIMIT 1`,
      [assetId]
    );
    if (rows.length === 0) return null;
    const row = rows[0];
    if (userId && row.user_id !== userId) {
      return null;
    }
    let meta = {};
    try {
      meta = JSON.parse(row.source_metadata || '{}');
    } catch {}
    if (!meta.storageProvider) meta.storageProvider = 'local';
    if (!meta.storageKey && meta.filename) meta.storageKey = meta.filename;
    return { row, meta };
  },

  saveJobOwnershipRecord({ jobId, userId, projectId = null, jobType, model, prompt, sourceImageKey = null }) {
    if (!fs.existsSync(VIDEO_JOB_META_DIR)) {
      fs.mkdirSync(VIDEO_JOB_META_DIR, { recursive: true });
    }
    const safeJobId = path.basename(jobId);
    const record = {
      jobId: safeJobId,
      userId,
      projectId: projectId || null,
      jobType,
      model,
      prompt,
      sourceImageKey,
      persistedAssetId: null,
      createdAt: new Date().toISOString()
    };
    fs.writeFileSync(path.join(VIDEO_JOB_META_DIR, `${safeJobId}.json`), JSON.stringify(record));
    return record;
  },

  getJobOwnershipRecord(jobId) {
    const safeJobId = path.basename(jobId);
    const p = path.join(VIDEO_JOB_META_DIR, `${safeJobId}.json`);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  },

  updateJobOwnershipRecord(jobId, updates) {
    const existing = this.getJobOwnershipRecord(jobId);
    if (!existing) return null;
    const updated = { ...existing, ...updates };
    const safeJobId = path.basename(jobId);
    fs.writeFileSync(path.join(VIDEO_JOB_META_DIR, `${safeJobId}.json`), JSON.stringify(updated));
    return updated;
  },

  async recordUsage(userId, operationType, details) {
    if (!userId) return;
    await QuotaService.consumeQuota(userId, 'chat', 1, {
      details: { operationType, ...(details || {}) },
    });
  }
};
