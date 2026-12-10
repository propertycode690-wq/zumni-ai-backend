import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { config } from '../config/index.js';
import { VIDEO_UPLOAD_DIR } from '../middleware/videoUploadMiddleware.js';
import { VideoGatewayClient, VideoGatewayError } from '../services/video/videoGatewayClient.js';
import {
  VideoService,
  extractVideoThumbnail,
  inspectVideoWithFfprobe,
  validateImageFileContent,
  validateVideoMagicBytes,
  verifyVideoStreamToken
} from '../services/video/videoService.js';
import { VideoStorageService } from '../services/video/videoStorageService.js';
import {
  VideoProjectError,
  VideoProjectService,
  checkLocalFfmpegAvailability,
  checkVideoSchemaReady
} from '../services/video/videoProjectService.js';
import {
  cancelProjectExport,
  enqueueProjectExport
} from '../services/video/videoExportQueue.js';
import { isRedisReady } from '../services/queue/redisConnection.js';

function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {}
}

function handleControllerError(res, err, fallbackMsg) {
  if (err instanceof VideoGatewayError) {
    return res.status(err.statusCode).json({
      success: false,
      error: err.message,
      details: err.details || undefined
    });
  }
  if (err instanceof VideoProjectError) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code,
      error: err.message
    });
  }
  const status = err?.status || err?.statusCode || 500;
  return res.status(status).json({
    success: false,
    error: err?.message || fallbackMsg
  });
}

async function resolveAuthorizedStreamAsset(req, res, assetId) {
  let effectiveUserId = null;
  let isAdmin = false;

  if (req.user && !req.user.isGuest && req.user.id) {
    effectiveUserId = req.user.id;
    isAdmin = req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN';
  } else if (typeof req.query?.st === 'string') {
    const verified = verifyVideoStreamToken(req.query.st, assetId);
    if (!verified) {
      res.status(401).json({ success: false, error: 'Invalid or expired video stream token.' });
      return null;
    }
    effectiveUserId = verified.userId;
  } else {
    res.status(401).json({ success: false, error: 'Authentication required to stream video.' });
    return null;
  }

  const found = await VideoService.getOwnedVideoAsset(assetId, isAdmin ? null : effectiveUserId);
  if (!found) {
    res.status(404).json({ success: false, error: 'Video asset not found.' });
    return null;
  }
  return found;
}

async function streamVideoFileOrBuffer(req, res, { storageProvider, storageKey, filename, mimeType, download = false }) {
  const localPath = VideoStorageService.getLocalPathIfAvailable({ storageProvider, storageKey });
  const rangeHeader = req.headers.range;
  const safeName = path.basename(filename || storageKey || 'video.mp4');

  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Content-Type', mimeType || 'video/mp4');
  res.setHeader('Cache-Control', 'private, max-age=300');
  if (download) {
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(safeName)}"`);
  }

  if (localPath) {
    const stat = fs.statSync(localPath);
    const fileSize = stat.size;
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (!match) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).end();
      }
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? Math.min(parseInt(match[2], 10), fileSize - 1) : fileSize - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
        res.setHeader('Content-Range', `bytes */${fileSize}`);
        return res.status(416).end();
      }
      const chunkSize = end - start + 1;
      res.status(206);
      res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
      res.setHeader('Content-Length', chunkSize);
      return fs.createReadStream(localPath, { start, end }).pipe(res);
    }

    res.status(200);
    res.setHeader('Content-Length', fileSize);
    return fs.createReadStream(localPath).pipe(res);
  }

  // MinIO / remote storage stream fallback
  const buffer = await VideoStorageService.readAssetBuffer({ storageProvider, storageKey });
  const fileSize = buffer.length;
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match) {
      res.setHeader('Content-Range', `bytes */${fileSize}`);
      return res.status(416).end();
    }
    const start = match[1] ? parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(parseInt(match[2], 10), fileSize - 1) : fileSize - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
      res.setHeader('Content-Range', `bytes */${fileSize}`);
      return res.status(416).end();
    }
    const slice = buffer.subarray(start, end + 1);
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', slice.length);
    return res.send(slice);
  }

  res.status(200);
  res.setHeader('Content-Length', fileSize);
  return res.send(buffer);
}

export const VideoController = {
  /**
   * GET /api/videos/health
   */
  async health(req, res) {
    const localFf = await checkLocalFfmpegAvailability();
    const schemaReady = await checkVideoSchemaReady();
    const redisConnected = Boolean(config.redis?.enabled) && isRedisReady();

    try {
      const engineHealth = await VideoGatewayClient.getHealth();
      let gpu = null;
      let models = [];
      try { gpu = await VideoGatewayClient.getGpuHealth(); } catch {}
      try {
        const modelsRes = await VideoGatewayClient.getModelsHealth();
        models = modelsRes?.models || [];
      } catch {}

      return res.json({
        success: true,
        engineReachable: true,
        engine: engineHealth,
        gpu,
        models,
        exportInfrastructure: {
          ffmpegAvailable: Boolean((localFf.ffmpegAvailable && localFf.ffprobeAvailable) || (engineHealth?.ffmpeg_available && engineHealth?.ffprobe_available)),
          redisConnected,
          storageProvider: VideoStorageService.getProvider(),
          schemaReady
        },
        upload: {
          maxVideoUploadMb: config.video?.maxVideoUploadMb || 250,
          maxSourceImageMb: config.video?.maxSourceImageMb || 20,
          ffprobeAvailable: Boolean(localFf.ffprobeAvailable || engineHealth?.ffprobe_available)
        }
      });
    } catch (err) {
      return res.json({
        success: true,
        engineReachable: false,
        error: err.message,
        engine: null,
        gpu: null,
        models: [],
        exportInfrastructure: {
          ffmpegAvailable: Boolean(localFf.ffmpegAvailable && localFf.ffprobeAvailable),
          redisConnected,
          storageProvider: VideoStorageService.getProvider(),
          schemaReady
        },
        upload: {
          maxVideoUploadMb: config.video?.maxVideoUploadMb || 250,
          maxSourceImageMb: config.video?.maxSourceImageMb || 20,
          ffprobeAvailable: Boolean(localFf.ffprobeAvailable)
        }
      });
    }
  },

  /**
   * GET /api/videos/assets
   */
  async listAssets(req, res) {
    try {
      const assets = await VideoService.listUserVideoAssets(req.user.id);
      return res.json({ success: true, assets, count: assets.length });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to load video assets.');
    }
  },

  /**
   * POST /api/videos/generate/text
   */
  async generateTextToVideo(req, res) {
    try {
      const {
        prompt,
        negativePrompt,
        model = 'wan-t2v-1.3b',
        durationSeconds = 3,
        fps = 16,
        aspectRatio = '16:9',
        resolution = '480p',
        numInferenceSteps = 30,
        guidanceScale = 5.0,
        seed,
        projectId
      } = req.body || {};

      if (!prompt || typeof prompt !== 'string' || prompt.trim().length < 3) {
        return res.status(400).json({ success: false, error: 'Prompt must be at least 3 characters long.' });
      }
      if (prompt.trim().length > 2000) {
        return res.status(400).json({ success: false, error: 'Prompt must not exceed 2000 characters.' });
      }

      const ownedProjectId = await VideoProjectService.assertOwnedProjectIfProvided(req.user.id, projectId);

      const payload = {
        prompt: prompt.trim(),
        negative_prompt: typeof negativePrompt === 'string' && negativePrompt.trim() ? negativePrompt.trim() : null,
        model,
        duration_seconds: Number(durationSeconds),
        fps: Number(fps),
        aspect_ratio: aspectRatio,
        resolution,
        num_inference_steps: Number(numInferenceSteps),
        guidance_scale: Number(guidanceScale),
        seed: seed !== undefined && seed !== null && seed !== '' ? Number(seed) : null,
        project_id: ownedProjectId || null
      };

      const job = await VideoGatewayClient.submitT2VJob(payload);
      VideoService.saveJobOwnershipRecord({
        jobId: job.job_id,
        userId: req.user.id,
        projectId: ownedProjectId || null,
        jobType: 't2v',
        model: job.model,
        prompt: payload.prompt
      });
      await VideoProjectService.recordGenerationJob({
        jobId: job.job_id,
        userId: req.user.id,
        projectId: ownedProjectId || null,
        jobType: 't2v',
        modelName: job.model,
        prompt: payload.prompt,
        negativePrompt: payload.negative_prompt,
        params: {
          durationSeconds: payload.duration_seconds,
          fps: payload.fps,
          aspectRatio: payload.aspect_ratio,
          resolution: payload.resolution
        }
      });
      await VideoService.recordUsage(req.user.id, 'VIDEO_T2V', {
        jobId: job.job_id,
        model: job.model,
        projectId: ownedProjectId || null
      });

      return res.status(202).json({
        success: true,
        job: {
          jobId: job.job_id,
          jobType: job.job_type,
          model: job.model,
          status: job.status,
          progress: job.progress,
          statusMessage: job.status_message,
          createdAt: job.created_at
        }
      });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to start Text-to-Video generation.');
    }
  },

  /**
   * POST /api/videos/generate/image
   */
  async generateImageToVideo(req, res) {
    const uploadedPath = req.file?.path;
    try {
      const {
        prompt,
        negativePrompt,
        model = 'wan-i2v-14b-480p',
        durationSeconds = 3,
        fps = 16,
        resolution = '480p',
        numInferenceSteps = 30,
        guidanceScale = 5.0,
        seed,
        projectId
      } = req.body || {};

      if (!req.file || !uploadedPath) {
        return res.status(400).json({
          success: false,
          error: 'A valid source image file (PNG, JPEG, or WEBP) is required for Image-to-Video.'
        });
      }

      if (!prompt || typeof prompt !== 'string' || prompt.trim().length < 3) {
        safeUnlink(uploadedPath);
        return res.status(400).json({ success: false, error: 'Motion prompt must be at least 3 characters long.' });
      }

      let imgInfo;
      try {
        imgInfo = validateImageFileContent(uploadedPath);
      } catch (valErr) {
        safeUnlink(uploadedPath);
        return res.status(400).json({ success: false, error: valErr.message });
      }

      const ownedProjectId = await VideoProjectService.assertOwnedProjectIfProvided(req.user.id, projectId);

      const uploadedAsset = await VideoGatewayClient.uploadSourceImage(
        imgInfo.buffer,
        req.file.originalname || `source.${imgInfo.format.toLowerCase()}`,
        imgInfo.mimeType
      );

      const payload = {
        prompt: prompt.trim(),
        negative_prompt: typeof negativePrompt === 'string' && negativePrompt.trim() ? negativePrompt.trim() : null,
        source_image_key: uploadedAsset.storage_key,
        model,
        duration_seconds: Number(durationSeconds),
        fps: Number(fps),
        resolution,
        num_inference_steps: Number(numInferenceSteps),
        guidance_scale: Number(guidanceScale),
        seed: seed !== undefined && seed !== null && seed !== '' ? Number(seed) : null,
        project_id: ownedProjectId || null
      };

      const job = await VideoGatewayClient.submitI2VJob(payload);
      VideoService.saveJobOwnershipRecord({
        jobId: job.job_id,
        userId: req.user.id,
        projectId: ownedProjectId || null,
        jobType: 'i2v',
        model: job.model,
        prompt: payload.prompt,
        sourceImageKey: uploadedAsset.storage_key
      });
      await VideoProjectService.recordGenerationJob({
        jobId: job.job_id,
        userId: req.user.id,
        projectId: ownedProjectId || null,
        jobType: 'i2v',
        modelName: job.model,
        prompt: payload.prompt,
        negativePrompt: payload.negative_prompt,
        params: {
          durationSeconds: payload.duration_seconds,
          fps: payload.fps,
          resolution: payload.resolution
        }
      });
      await VideoService.recordUsage(req.user.id, 'VIDEO_I2V', {
        jobId: job.job_id,
        model: job.model,
        projectId: ownedProjectId || null
      });

      return res.status(202).json({
        success: true,
        sourceImage: {
          storageKey: uploadedAsset.storage_key,
          width: imgInfo.width,
          height: imgInfo.height,
          format: imgInfo.format
        },
        job: {
          jobId: job.job_id,
          jobType: job.job_type,
          model: job.model,
          status: job.status,
          progress: job.progress,
          statusMessage: job.status_message,
          createdAt: job.created_at
        }
      });
    } catch (err) {
      safeUnlink(uploadedPath);
      return handleControllerError(res, err, 'Failed to start Image-to-Video generation.');
    }
  },

  /**
   * POST /api/videos/upload
   */
  async uploadVideo(req, res) {
    const filePath = req.file?.path;
    try {
      if (!req.file || !filePath) {
        return res.status(400).json({ success: false, error: 'Video file is required.' });
      }

      try {
        validateVideoMagicBytes(filePath);
      } catch (valErr) {
        safeUnlink(filePath);
        return res.status(400).json({ success: false, error: valErr.message });
      }

      let probeMeta;
      try {
        probeMeta = await inspectVideoWithFfprobe(filePath);
      } catch (probeErr) {
        safeUnlink(filePath);
        return res.status(400).json({ success: false, error: probeErr.message || 'Invalid video file.' });
      }

      const ownedProjectId = await VideoProjectService.assertOwnedProjectIfProvided(
        req.user.id,
        req.body?.projectId
      );

      const title =
        (typeof req.body?.title === 'string' && req.body.title.trim()) ||
        req.file.originalname ||
        'Uploaded Video';

      const thumbKey = await extractVideoThumbnail(
        filePath,
        path.parse(req.file.filename).name
      );

      const asset = await VideoService.createVideoAssetRecord({
        userId: req.user.id,
        projectId: ownedProjectId || null,
        title,
        kind: 'uploaded',
        filename: req.file.filename,
        mimeType: req.file.mimetype || 'video/mp4',
        sizeBytes: req.file.size,
        width: probeMeta.width,
        height: probeMeta.height,
        fps: probeMeta.fps,
        durationSeconds: probeMeta.durationSeconds,
        codec: probeMeta.codec,
        thumbnailKey: thumbKey
      });

      await VideoService.recordUsage(req.user.id, 'VIDEO_UPLOAD', {
        assetId: asset.id,
        projectId: ownedProjectId || null,
        sizeBytes: req.file.size
      });

      return res.status(201).json({
        success: true,
        asset,
        ffprobeAvailable: probeMeta.ffprobeAvailable
      });
    } catch (err) {
      safeUnlink(filePath);
      return handleControllerError(res, err, 'Failed to upload video.');
    }
  },

  /**
   * GET /api/videos/jobs/:jobId
   */
  async getJobStatus(req, res) {
    try {
      const { jobId } = req.params;
      const ownership = VideoService.getJobOwnershipRecord(jobId);
      const isAdmin = req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';

      if (!ownership || (!isAdmin && ownership.userId !== req.user.id)) {
        return res.status(404).json({ success: false, error: 'Video generation job not found.' });
      }

      const gatewayJob = await VideoGatewayClient.getJobStatus(jobId);
      let asset = null;

      if (gatewayJob.status === 'completed' && gatewayJob.output_asset?.storage_key) {
        if (ownership.persistedAssetId) {
          const existing = await VideoService.getOwnedVideoAsset(ownership.persistedAssetId, ownership.userId);
          if (existing) {
            asset = VideoService.buildAssetResponse(existing.row, ownership.userId);
          }
        }

        if (!asset) {
          const { buffer, contentType } = await VideoGatewayClient.fetchStoredAssetBuffer(
            gatewayJob.output_asset.storage_key
          );
          const localFilename = `gen_${Date.now()}_${crypto.randomBytes(8).toString('hex')}.mp4`;
          const localGenPath = path.join(VIDEO_UPLOAD_DIR, localFilename);
          fs.writeFileSync(localGenPath, buffer);
          const localThumbKey = await extractVideoThumbnail(
            localGenPath,
            path.parse(localFilename).name
          );

          const meta = gatewayJob.output_asset.metadata || {};
          asset = await VideoService.createVideoAssetRecord({
            userId: ownership.userId,
            projectId: ownership.projectId || null,
            title: ownership.prompt?.slice(0, 80) || 'AI Generated Video',
            kind: 'generated',
            filename: localFilename,
            mimeType: gatewayJob.output_asset.mime_type || contentType || 'video/mp4',
            sizeBytes: buffer.length,
            width: meta.width ?? null,
            height: meta.height ?? null,
            fps: meta.fps ?? null,
            durationSeconds: meta.duration_seconds ?? null,
            codec: meta.video_codec ?? null,
            model: gatewayJob.model,
            prompt: ownership.prompt,
            jobId,
            engineStorageKey: gatewayJob.output_asset.storage_key,
            thumbnailKey: localThumbKey || gatewayJob.output_asset.thumbnail_key || null
          });

          VideoService.updateJobOwnershipRecord(jobId, { persistedAssetId: asset.id });
        }
      }

      await VideoProjectService.updateGenerationJob(jobId, ownership.userId, {
        status: gatewayJob.status,
        progress: gatewayJob.progress,
        statusMessage: gatewayJob.status_message,
        errorMessage: gatewayJob.error,
        outputAssetId: asset?.id || ownership.persistedAssetId || null
      });

      return res.json({
        success: true,
        job: {
          jobId: gatewayJob.job_id,
          jobType: gatewayJob.job_type,
          model: gatewayJob.model,
          status: gatewayJob.status,
          progress: gatewayJob.progress,
          statusMessage: gatewayJob.status_message,
          error: gatewayJob.error,
          createdAt: gatewayJob.created_at,
          updatedAt: gatewayJob.updated_at,
          completedAt: gatewayJob.completed_at
        },
        asset
      });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to check video job status.');
    }
  },

  /**
   * POST /api/videos/jobs/:jobId/cancel
   */
  async cancelJob(req, res) {
    try {
      const { jobId } = req.params;
      const ownership = VideoService.getJobOwnershipRecord(jobId);
      const isAdmin = req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';

      if (!ownership || (!isAdmin && ownership.userId !== req.user.id)) {
        return res.status(404).json({ success: false, error: 'Video generation job not found.' });
      }

      const gatewayJob = await VideoGatewayClient.cancelJob(jobId);
      await VideoProjectService.updateGenerationJob(jobId, ownership.userId, {
        status: gatewayJob.status,
        statusMessage: gatewayJob.status_message
      });
      return res.json({
        success: true,
        job: {
          jobId: gatewayJob.job_id,
          status: gatewayJob.status,
          statusMessage: gatewayJob.status_message
        }
      });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to cancel video job.');
    }
  },

  /**
   * GET /api/videos/assets/:assetId
   */
  async getAsset(req, res) {
    try {
      const { assetId } = req.params;
      const isAdmin = req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';
      const found = await VideoService.getOwnedVideoAsset(assetId, isAdmin ? null : req.user.id);
      if (!found) {
        return res.status(404).json({ success: false, error: 'Video asset not found.' });
      }
      return res.json({
        success: true,
        asset: VideoService.buildAssetResponse(found.row, req.user.id)
      });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to retrieve video asset.');
    }
  },

  /**
   * GET /api/videos/assets/:assetId/stream
   */
  async streamAsset(req, res) {
    try {
      const { assetId } = req.params;
      const found = await resolveAuthorizedStreamAsset(req, res, assetId);
      if (!found) return;

      const storageProvider = found.meta.storageProvider || 'local';
      const storageKey = found.meta.storageKey || path.basename(found.meta.filename || '');
      if (!storageKey) {
        return res.status(404).json({ success: false, error: 'Video file reference missing.' });
      }

      const exists = await VideoStorageService.exists({ storageProvider, storageKey });
      if (!exists) {
        return res.status(404).json({ success: false, error: 'Video file not found on storage.' });
      }

      return await streamVideoFileOrBuffer(req, res, {
        storageProvider,
        storageKey,
        filename: found.meta.filename || storageKey,
        mimeType: found.meta.mimeType || 'video/mp4',
        download: req.query?.download === '1'
      });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to stream video.');
    }
  },

  /**
   * GET /api/videos/assets/:assetId/thumbnail
   */
  async streamThumbnail(req, res) {
    try {
      const { assetId } = req.params;
      const found = await resolveAuthorizedStreamAsset(req, res, assetId);
      if (!found) return;

      const thumbKey = found.meta.thumbnailKey;
      if (!thumbKey) {
        return res.status(404).json({ success: false, error: 'Video thumbnail not available.' });
      }
      const thumbPath = path.resolve(VIDEO_UPLOAD_DIR, path.normalize(String(thumbKey)).replace(/^\/+/, ''));
      if (!thumbPath.startsWith(VIDEO_UPLOAD_DIR + path.sep) || !fs.existsSync(thumbPath)) {
        return res.status(404).json({ success: false, error: 'Video thumbnail not found.' });
      }

      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=300');
      return fs.createReadStream(thumbPath).pipe(res);
    } catch (err) {
      return handleControllerError(res, err, 'Failed to load video thumbnail.');
    }
  },

  // ===========================================================================
  // MP-04: VIDEO PROJECTS, PROJECT ASSETS, EDITING & FFMPEG EXPORTS
  // ===========================================================================

  async createProject(req, res) {
    try {
      const { title, description } = req.body || {};
      const project = await VideoProjectService.createProject(req.user.id, { title, description });
      return res.status(201).json({ success: true, project });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to create video project.');
    }
  },

  async listProjects(req, res) {
    try {
      await VideoProjectService.ensureLegacyAssetsSynced(req.user.id);
      const projects = await VideoProjectService.listProjects(req.user.id);
      return res.json({ success: true, projects, count: projects.length });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to load video projects.');
    }
  },

  async getProject(req, res) {
    try {
      const { projectId } = req.params;
      const detail = await VideoProjectService.getProjectDetail(req.user.id, projectId);
      if (!detail) {
        return res.status(404).json({ success: false, error: 'Video project not found.' });
      }
      return res.json({ success: true, ...detail });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to load video project.');
    }
  },

  async updateProject(req, res) {
    try {
      const { projectId } = req.params;
      const project = await VideoProjectService.updateProject(req.user.id, projectId, req.body || {});
      if (!project) {
        return res.status(404).json({ success: false, error: 'Video project not found.' });
      }
      return res.json({ success: true, project });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to update video project.');
    }
  },

  async deleteProject(req, res) {
    try {
      const { projectId } = req.params;
      const deleted = await VideoProjectService.deleteProject(req.user.id, projectId);
      if (!deleted) {
        return res.status(404).json({ success: false, error: 'Video project not found.' });
      }
      return res.json({ success: true, deletedId: projectId });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to delete video project.');
    }
  },

  async listProjectAssets(req, res) {
    try {
      const { projectId } = req.params;
      const assets = await VideoProjectService.listProjectAssets(req.user.id, projectId);
      if (assets === null) {
        return res.status(404).json({ success: false, error: 'Video project not found.' });
      }
      return res.json({ success: true, assets, count: assets.length });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to load project assets.');
    }
  },

  async addProjectAsset(req, res) {
    const filePath = req.file?.path;
    try {
      const { projectId } = req.params;

      // Mode 1: Attach an existing user-owned asset ID to this project
      if (!req.file && req.body?.assetId) {
        const asset = await VideoProjectService.attachExistingAssetToProject(
          req.user.id,
          projectId,
          String(req.body.assetId)
        );
        return res.status(200).json({ success: true, asset });
      }

      // Mode 2: Direct multipart video upload into project
      if (!req.file || !filePath) {
        return res.status(400).json({
          success: false,
          error: 'Either a video file upload or an existing assetId is required.'
        });
      }

      const projDetail = await VideoProjectService.getProjectDetail(req.user.id, projectId);
      if (!projDetail) {
        safeUnlink(filePath);
        return res.status(404).json({ success: false, error: 'Video project not found.' });
      }

      try {
        validateVideoMagicBytes(filePath);
      } catch (valErr) {
        safeUnlink(filePath);
        return res.status(400).json({ success: false, error: valErr.message });
      }

      let probeMeta;
      try {
        probeMeta = await inspectVideoWithFfprobe(filePath);
      } catch (probeErr) {
        safeUnlink(filePath);
        return res.status(400).json({ success: false, error: probeErr.message || 'Invalid video file.' });
      }

      const thumbKey = await extractVideoThumbnail(
        filePath,
        path.parse(req.file.filename).name
      );

      const stored = await VideoStorageService.saveUploadedFile({
        localTempPath: filePath,
        originalName: req.file.originalname,
        mimeType: req.file.mimetype || 'video/mp4'
      });

      const title =
        (typeof req.body?.title === 'string' && req.body.title.trim()) ||
        req.file.originalname ||
        'Project Video';

      const asset = await VideoProjectService.createProjectAssetRecord({
        userId: req.user.id,
        projectId,
        assetRole: 'uploaded_video',
        title,
        storageProvider: stored.storageProvider,
        storageKey: stored.storageKey,
        originalName: req.file.originalname,
        mimeType: req.file.mimetype || 'video/mp4',
        sizeBytes: stored.sizeBytes,
        width: probeMeta.width,
        height: probeMeta.height,
        fps: probeMeta.fps,
        durationSeconds: probeMeta.durationSeconds,
        codec: probeMeta.codec,
        metadataSource: probeMeta.ffprobeAvailable ? 'ffprobe' : 'magic-bytes',
        metadata: thumbKey ? { thumbnailKey: thumbKey } : {}
      });

      await VideoService.recordUsage(req.user.id, 'VIDEO_UPLOAD', {
        assetId: asset.id,
        projectId,
        sizeBytes: stored.sizeBytes
      });

      return res.status(201).json({
        success: true,
        asset,
        ffprobeAvailable: probeMeta.ffprobeAvailable
      });
    } catch (err) {
      safeUnlink(filePath);
      return handleControllerError(res, err, 'Failed to add asset to project.');
    }
  },

  async deleteProjectAsset(req, res) {
    try {
      const { projectId, assetId } = req.params;
      const deleted = await VideoProjectService.deleteProjectAsset(req.user.id, projectId, assetId);
      if (!deleted) {
        return res.status(404).json({ success: false, error: 'Project asset not found.' });
      }
      return res.json({ success: true, deletedId: assetId });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to delete project asset.');
    }
  },

  async createExport(req, res) {
    try {
      const { projectId } = req.params;
      const exp = await enqueueProjectExport(req.user.id, projectId, req.body || {});
      return res.status(202).json({ success: true, exportJob: exp });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to create video export job.');
    }
  },

  async listProjectExports(req, res) {
    try {
      const { projectId } = req.params;
      const exportsList = await VideoProjectService.listProjectExports(req.user.id, projectId);
      if (exportsList === null) {
        return res.status(404).json({ success: false, error: 'Video project not found.' });
      }
      return res.json({ success: true, exports: exportsList, count: exportsList.length });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to load project exports.');
    }
  },

  async getExport(req, res) {
    try {
      const { exportId } = req.params;
      const row = await VideoProjectService.getExportRecord(req.user.id, exportId);
      if (!row) {
        return res.status(404).json({ success: false, error: 'Video export not found.' });
      }
      return res.json({
        success: true,
        exportJob: VideoProjectService.formatExportRow(row, req.user.id)
      });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to retrieve video export.');
    }
  },

  async downloadExport(req, res) {
    try {
      const { exportId } = req.params;
      const row = await VideoProjectService.getExportRecord(req.user.id, exportId);
      if (!row) {
        return res.status(404).json({ success: false, error: 'Video export not found.' });
      }
      if (row.status !== 'completed' || !row.output_asset_id) {
        return res.status(409).json({
          success: false,
          error: `Export is not ready for download (status: ${row.status}).`
        });
      }

      const found = await VideoService.getOwnedVideoAsset(row.output_asset_id, req.user.id);
      if (!found) {
        return res.status(404).json({ success: false, error: 'Exported video asset not found.' });
      }

      const storageProvider = found.meta.storageProvider || 'local';
      const storageKey = found.meta.storageKey || found.meta.filename;
      const exists = await VideoStorageService.exists({ storageProvider, storageKey });
      if (!exists) {
        return res.status(404).json({ success: false, error: 'Exported video file missing from storage.' });
      }

      await VideoProjectService.incrementExportDownload(exportId);
      return await streamVideoFileOrBuffer(req, res, {
        storageProvider,
        storageKey,
        filename: `zunme_export_${exportId}.mp4`,
        mimeType: found.meta.mimeType || 'video/mp4',
        download: true
      });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to download exported video.');
    }
  },

  async cancelExport(req, res) {
    try {
      const { exportId } = req.params;
      const exp = await cancelProjectExport(req.user.id, exportId);
      if (!exp) {
        return res.status(404).json({ success: false, error: 'Video export not found.' });
      }
      return res.json({ success: true, exportJob: exp });
    } catch (err) {
      return handleControllerError(res, err, 'Failed to cancel video export.');
    }
  }
};
