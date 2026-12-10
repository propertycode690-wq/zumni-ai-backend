import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { Queue, Worker } from 'bullmq';
import { getSharedRedisClient, isRedisReady, redisManager } from '../queue/redisConnection.js';
import { config } from '../../config/index.js';
import { getPool } from '../../db/pool.js';
import {
  EXPORT_DIMENSION_MAP,
  VideoProjectError,
  VideoProjectService,
  checkLocalFfmpegAvailability
} from './videoProjectService.js';
import { VideoStorageService, VIDEO_EXPORT_DIR } from './videoStorageService.js';
import { VideoGatewayClient } from './videoGatewayClient.js';
import { inspectVideoWithFfprobe } from './videoService.js';

const execFileAsync = promisify(execFile);

export const VIDEO_EXPORT_QUEUE_NAME = 'kiaanai-video-export';

let videoExportQueue = null;
let videoExportWorker = null;
let videoBootListenerAttached = false;

export function registerVideoExportWorkerBootListener() {
  if (videoBootListenerAttached) return;
  videoBootListenerAttached = true;
  redisManager.on('ready', () => {
    try {
      initVideoExportWorker();
    } catch (err) {
      console.warn('[Video Export Worker] Failed to boot on Redis ready:', err.message);
    }
  });
}

registerVideoExportWorkerBootListener();

async function checkExportInfrastructure() {
  const localFf = await checkLocalFfmpegAvailability();
  let engineFf = { ffmpegAvailable: false, ffprobeAvailable: false };
  if (!localFf.ffmpegAvailable || !localFf.ffprobeAvailable) {
    try {
      const h = await VideoGatewayClient.getHealth();
      engineFf = {
        ffmpegAvailable: Boolean(h?.ffmpeg_available),
        ffprobeAvailable: Boolean(h?.ffprobe_available)
      };
    } catch {}
  }

  const ffmpegReady =
    (localFf.ffmpegAvailable && localFf.ffprobeAvailable) ||
    (engineFf.ffmpegAvailable && engineFf.ffprobeAvailable);
  const redisReady = Boolean(config.redis?.enabled) && isRedisReady();

  return {
    ffmpegReady,
    useLocalFfmpeg: localFf.ffmpegAvailable && localFf.ffprobeAvailable,
    useEngineFfmpeg: engineFf.ffmpegAvailable && engineFf.ffprobeAvailable,
    redisReady
  };
}

export function getOrCreateVideoExportQueue() {
  if (videoExportQueue) return videoExportQueue;
  const redis = getSharedRedisClient();
  if (!redis) return null;

  try {
    videoExportQueue = new Queue(VIDEO_EXPORT_QUEUE_NAME, {
      connection: redis,
      defaultJobOptions: {
        attempts: 1,
        removeOnComplete: { age: 86400, count: 200 },
        removeOnFail: { age: 86400, count: 200 }
      }
    });
    videoExportQueue.on('error', (err) => {
      console.warn('[BullMQ Video Export Queue Error]:', err.message);
    });
    return videoExportQueue;
  } catch (err) {
    console.warn('[Queue] Failed to create Video Export Queue:', err.message);
    return null;
  }
}

async function processExportJob({ exportId, userId, projectId, sourceAssetId }) {
  const pool = getPool();
  let tempInputPath = null;
  let tempOutputPath = null;

  try {
    const [expRows] = await pool.query(
      `SELECT * FROM video_exports WHERE id = ? AND user_id = ? LIMIT 1`,
      [exportId, userId]
    );
    if (expRows.length === 0) return;
    const exp = expRows[0];
    if (exp.status === 'cancelled') return;

    await pool.query(
      `UPDATE video_exports SET status = 'processing', progress = 15 WHERE id = ?`,
      [exportId]
    );

    const [assetRows] = await pool.query(
      `SELECT * FROM video_assets WHERE id = ? AND user_id = ? LIMIT 1`,
      [sourceAssetId, userId]
    );
    if (assetRows.length === 0) {
      throw new Error('Source video asset no longer exists.');
    }
    const srcAsset = assetRows[0];

    const [width, height] = EXPORT_DIMENSION_MAP[exp.resolution]?.[exp.aspect_ratio] || [832, 480];
    const localFf = await checkLocalFfmpegAvailability();

    let outputStorageProvider = VideoStorageService.getProvider();
    let outputStorageKey = null;
    let outputSizeBytes = 0;
    let outputMeta = { width, height, fps: Number(exp.fps), durationSeconds: null, codec: 'h264' };

    if (localFf.ffmpegAvailable && localFf.ffprobeAvailable) {
      const srcPathOnDisk = VideoStorageService.getLocalPathIfAvailable({
        storageProvider: srcAsset.storage_provider,
        storageKey: srcAsset.storage_key
      });

      if (srcPathOnDisk) {
        tempInputPath = srcPathOnDisk;
      } else {
        const buf = await VideoStorageService.readAssetBuffer({
          storageProvider: srcAsset.storage_provider,
          storageKey: srcAsset.storage_key
        });
        const tmpInName = `exp_in_${exportId}.mp4`;
        tempInputPath = path.join(VIDEO_EXPORT_DIR, tmpInName);
        fs.writeFileSync(tempInputPath, buf);
      }

      const outFilename = `export_${exportId}_${Date.now()}.mp4`;
      tempOutputPath = path.join(VIDEO_EXPORT_DIR, outFilename);

      const srcProbe = await inspectVideoWithFfprobe(tempInputPath);
      const startSec = Number(exp.trim_start_sec || 0);
      const endSec = exp.trim_end_sec !== null ? Number(exp.trim_end_sec) : null;

      const args = ['-y'];
      if (startSec > 0) args.push('-ss', startSec.toFixed(3));
      args.push('-i', tempInputPath);
      if (endSec !== null && endSec > startSec) {
        args.push('-t', (endSec - startSec).toFixed(3));
      }
      args.push(
        '-vf',
        `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=black`,
        '-r',
        String(Number(exp.fps)),
        '-c:v',
        'libx264',
        '-pix_fmt',
        'yuv420p',
        '-preset',
        'medium',
        '-crf',
        '18',
        '-movflags',
        '+faststart',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        tempOutputPath
      );

      await pool.query(`UPDATE video_exports SET progress = 50 WHERE id = ?`, [exportId]);
      const ffmpegBin = process.env.FFMPEG_PATH || config.video?.ffmpegPath || 'ffmpeg';
      try {
        await execFileAsync(ffmpegBin, args, { timeout: 300000 });
      } catch {
        // Retry without audio stream if source video has no audio track
        const noAudioArgs = args.filter((a, idx) => a !== '-c:a' && a !== 'aac' && a !== '-b:a' && a !== '192k');
        noAudioArgs.splice(noAudioArgs.length - 1, 0, '-an');
        await execFileAsync(ffmpegBin, noAudioArgs, { timeout: 300000 });
      }

      if (!fs.existsSync(tempOutputPath)) {
        throw new Error('FFmpeg completed without writing output MP4 file.');
      }

      const outProbe = await inspectVideoWithFfprobe(tempOutputPath);
      outputMeta = {
        width: outProbe.width || width,
        height: outProbe.height || height,
        fps: outProbe.fps || Number(exp.fps),
        durationSeconds: outProbe.durationSeconds || srcProbe.durationSeconds,
        codec: outProbe.codec || 'h264'
      };

      const stored = await VideoStorageService.saveUploadedFile({
        localTempPath: tempOutputPath,
        originalName: outFilename,
        mimeType: 'video/mp4',
        subFolder: 'exports'
      });
      outputStorageProvider = stored.storageProvider;
      outputStorageKey = stored.storageKey;
      outputSizeBytes = stored.sizeBytes;
      tempOutputPath = null; // Moved/stored safely
    } else {
      // Delegate to MP-02 FastAPI /v1/process/export
      const buf = await VideoStorageService.readAssetBuffer({
        storageProvider: srcAsset.storage_provider,
        storageKey: srcAsset.storage_key
      });
      await pool.query(`UPDATE video_exports SET progress = 50 WHERE id = ?`, [exportId]);
      const engineAsset = await VideoGatewayClient.processExport({
        fileBuffer: buf,
        filename: srcAsset.original_name || 'source.mp4',
        mimeType: srcAsset.mime_type || 'video/mp4',
        trimStartSec: Number(exp.trim_start_sec || 0),
        trimEndSec: exp.trim_end_sec !== null ? Number(exp.trim_end_sec) : null,
        resolution: exp.resolution,
        aspectRatio: exp.aspect_ratio,
        fps: Number(exp.fps)
      });

      if (outputStorageProvider === 'local') {
        const fetched = await VideoGatewayClient.fetchStoredAssetBuffer(engineAsset.storage_key);
        const saved = await VideoStorageService.saveLocalBuffer('exports', '.mp4', fetched.buffer);
        outputStorageKey = saved.storageKey;
        outputSizeBytes = saved.sizeBytes;
      } else {
        outputStorageKey = engineAsset.storage_key;
        outputSizeBytes = engineAsset.size_bytes;
      }
      outputMeta = {
        width: engineAsset.metadata?.width || width,
        height: engineAsset.metadata?.height || height,
        fps: engineAsset.metadata?.fps || Number(exp.fps),
        durationSeconds: engineAsset.metadata?.duration_seconds || null,
        codec: engineAsset.metadata?.video_codec || 'h264'
      };
    }

    const exportedAsset = await VideoProjectService.createProjectAssetRecord({
      userId,
      projectId,
      assetRole: 'exported_video',
      title: `Export (${exp.resolution} ${exp.aspect_ratio} ${exp.fps}fps)`,
      storageProvider: outputStorageProvider,
      storageKey: outputStorageKey,
      originalName: `${exportId}.mp4`,
      mimeType: 'video/mp4',
      sizeBytes: outputSizeBytes,
      width: outputMeta.width,
      height: outputMeta.height,
      fps: outputMeta.fps,
      durationSeconds: outputMeta.durationSeconds,
      codec: outputMeta.codec,
      metadataSource: 'ffprobe',
      metadata: {
        exportId,
        sourceAssetId,
        trimStartSec: Number(exp.trim_start_sec || 0),
        trimEndSec: exp.trim_end_sec !== null ? Number(exp.trim_end_sec) : null
      }
    });

    await pool.query(
      `UPDATE video_exports
       SET status = 'completed', progress = 100, output_asset_id = ?, completed_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      [exportedAsset.id, exportId]
    );
  } catch (err) {
    await pool.query(
      `UPDATE video_exports SET status = 'failed', error_message = ? WHERE id = ?`,
      [String(err?.message || 'Export processing failed.').slice(0, 1000), exportId]
    );
  } finally {
    if (tempInputPath && tempInputPath.includes(`exp_in_${exportId}`)) {
      try { fs.unlinkSync(tempInputPath); } catch {}
    }
    if (tempOutputPath && fs.existsSync(tempOutputPath)) {
      try { fs.unlinkSync(tempOutputPath); } catch {}
    }
  }
}

export function initVideoExportWorker() {
  if (videoExportWorker) return videoExportWorker;
  if (!config.redis?.enabled || !isRedisReady()) {
    return null;
  }
  const redis = getSharedRedisClient();
  if (!redis) return null;

  try {
    videoExportWorker = new Worker(
      VIDEO_EXPORT_QUEUE_NAME,
      async (job) => processExportJob(job.data),
      { connection: redis, concurrency: 1 }
    );
    videoExportWorker.on('error', (err) => {
      console.warn('[BullMQ Video Export Worker Error]:', err.message);
    });
    return videoExportWorker;
  } catch (err) {
    console.warn('[Video Export Worker] Init error:', err.message);
    return null;
  }
}

export async function closeVideoExportQueue() {
  if (videoExportWorker) {
    try { await videoExportWorker.close(); } catch {}
    videoExportWorker = null;
  }
  if (videoExportQueue) {
    try { await videoExportQueue.close(); } catch {}
    videoExportQueue = null;
  }
}

export async function enqueueProjectExport(userId, projectId, body) {
  const pool = getPool();
  const [projRows] = await pool.query(
    `SELECT * FROM video_projects WHERE id = ? AND user_id = ? LIMIT 1`,
    [projectId, userId]
  );
  if (projRows.length === 0) {
    throw new VideoProjectError('Video project not found.', 404, 'PROJECT_NOT_FOUND');
  }

  const sourceAssetId = body?.sourceAssetId || projRows[0].active_asset_id;
  if (!sourceAssetId) {
    throw new VideoProjectError('Select a source video asset before exporting.');
  }

  const [assetRows] = await pool.query(
    `SELECT * FROM video_assets WHERE id = ? AND project_id = ? AND user_id = ? LIMIT 1`,
    [sourceAssetId, projectId, userId]
  );
  if (assetRows.length === 0) {
    throw new VideoProjectError('Source video asset not found in this project.', 404, 'ASSET_NOT_FOUND');
  }
  const srcAsset = assetRows[0];
  if (!['uploaded_video', 'generated_video', 'exported_video'].includes(srcAsset.asset_role)) {
    throw new VideoProjectError('Only video assets can be exported.');
  }

  const srcExists = await VideoStorageService.exists({
    storageProvider: srcAsset.storage_provider,
    storageKey: srcAsset.storage_key
  });
  if (!srcExists) {
    throw new VideoProjectError('Source video file is missing from storage.', 404, 'SOURCE_FILE_MISSING');
  }

  const duration = srcAsset.duration_seconds !== null ? Number(srcAsset.duration_seconds) : null;
  const editCfg = VideoProjectService.validateEditConfig(body, duration);
  const outputFormat = String(body?.outputFormat || 'mp4').toLowerCase();
  if (outputFormat !== 'mp4') {
    throw new VideoProjectError("Unsupported output format. Only 'mp4' is supported.");
  }

  // Verify real FFmpeg & Redis infrastructure BEFORE creating/claiming an export job
  const infra = await checkExportInfrastructure();
  if (!infra.ffmpegReady) {
    throw new VideoProjectError(
      'FFmpeg/FFprobe processing engine is unavailable on this server. Export cannot run without FFmpeg.',
      503,
      'FFMPEG_UNAVAILABLE'
    );
  }
  if (!infra.redisReady) {
    throw new VideoProjectError(
      'Redis job queue is unavailable (AI_QUEUE_ENABLED=false or Redis disconnected). Configure Redis to run async video exports.',
      503,
      'REDIS_UNAVAILABLE'
    );
  }

  const queue = getOrCreateVideoExportQueue();
  if (!queue) {
    throw new VideoProjectError('Unable to initialize BullMQ export queue.', 503, 'QUEUE_UNAVAILABLE');
  }
  initVideoExportWorker();

  // Prevent duplicate active export for the same project + source + config
  const [dupRows] = await pool.query(
    `SELECT id FROM video_exports
     WHERE project_id = ? AND user_id = ? AND source_asset_id = ? AND status IN ('pending', 'processing')
     LIMIT 1`,
    [projectId, userId, sourceAssetId]
  );
  if (dupRows.length > 0) {
    throw new VideoProjectError(
      'An export job is already pending or processing for this video asset.',
      409,
      'DUPLICATE_EXPORT_IN_PROGRESS'
    );
  }

  const exportId = `vexp_${crypto.randomBytes(8).toString('hex')}`;
  await pool.query(
    `INSERT INTO video_exports (
      id, user_id, project_id, source_asset_id, queue_job_id,
      trim_start_sec, trim_end_sec, resolution, aspect_ratio, fps, output_format, status, progress
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'mp4', 'pending', 0)`,
    [
      exportId,
      userId,
      projectId,
      sourceAssetId,
      exportId,
      editCfg.trimStartSec,
      editCfg.trimEndSec,
      editCfg.resolution,
      editCfg.aspectRatio,
      editCfg.fps
    ]
  );

  await queue.add(
    'export-video',
    { exportId, userId, projectId, sourceAssetId },
    { jobId: exportId }
  );

  const row = await VideoProjectService.getExportRecord(userId, exportId);
  return VideoProjectService.formatExportRow(row, userId);
}

export async function cancelProjectExport(userId, exportId) {
  const pool = getPool();
  const row = await VideoProjectService.getExportRecord(userId, exportId);
  if (!row) return null;

  if (row.status === 'completed' || row.status === 'failed' || row.status === 'cancelled') {
    return VideoProjectService.formatExportRow(row, userId);
  }

  if (row.status === 'processing') {
    throw new VideoProjectError(
      'Export is already executing in FFmpeg and cannot be cancelled mid-encode.',
      409,
      'EXPORT_ALREADY_PROCESSING'
    );
  }

  const queue = getOrCreateVideoExportQueue();
  if (queue && row.queue_job_id) {
    try {
      const job = await queue.getJob(row.queue_job_id);
      if (job) {
        const state = await job.getState();
        if (state === 'waiting' || state === 'delayed') {
          await job.remove();
        }
      }
    } catch {}
  }

  await pool.query(
    `UPDATE video_exports SET status = 'cancelled', completed_at = CURRENT_TIMESTAMP WHERE id = ? AND user_id = ? AND status = 'pending'`,
    [exportId, userId]
  );
  const updated = await VideoProjectService.getExportRecord(userId, exportId);
  return VideoProjectService.formatExportRow(updated, userId);
}
