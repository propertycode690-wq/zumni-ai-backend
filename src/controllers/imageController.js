import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { generateComfyUIImage, checkComfyUIHealth } from '../services/image/comfyUIService.js';
import { enqueueImageJob, inMemoryImageQueue, getOrCreateImageQueue } from '../services/queue/imageQueue.js';
import { processNextInMemoryImageJob } from '../services/queue/imageWorker.js';
import { isRedisReady } from '../services/queue/redisConnection.js';
import { QuotaService, QuotaExceededError } from '../services/quotaService.js';
import { MessageService } from '../services/messageService.js';
import { ConversationService } from '../services/conversationService.js';
import { getPrisma } from '../db/prisma.js';
import { config } from '../config/index.js';

export const ImageController = {
  /**
   * Health and Status endpoint for ComfyUI integration.
   * GET /api/images/health
   */
  async health(req, res) {
    try {
      const comfyHealth = await checkComfyUIHealth();
      return res.json({
        success: true,
        comfyUI: comfyHealth,
        config: {
          url: config.comfyUI?.baseUrl,
          defaultModel: config.comfyUI?.defaultModel,
          concurrency: config.comfyUI?.concurrency
        }
      });
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  },

  /**
   * Generate an image from a prompt.
   * POST /api/images/generate
   * Body: { prompt, negativePrompt, conversationId, width, height, steps, cfg }
   */
  async generateImage(req, res) {
    try {
      const { prompt, negativePrompt, conversationId, width, height, steps, cfg } = req.body;

      if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
        return res.status(400).json({
          success: false,
          error: 'Please provide a valid image prompt.'
        });
      }

      const trimmedPrompt = prompt.trim();
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      // 1. Verify ComfyUI server is reachable before consuming quota or queuing
      const health = await checkComfyUIHealth();
      if (!health.healthy) {
        return res.status(503).json({
          success: false,
          error: `ComfyUI Stable Diffusion engine is offline or not reachable at ${config.comfyUI?.baseUrl || 'http://127.0.0.1:8188'}. Please ensure ComfyUI is running on the server.`
        });
      }

      let quotaReservation = null;
      let quotaReleased = false;
      const releaseReservedQuota = async () => {
        if (!quotaReservation || quotaReservation.duplicate || quotaReleased) return;
        quotaReleased = true;
        await QuotaService.releaseQuota(userId, 'chat', 1, { recordId: quotaReservation.recordId }).catch(() => {});
      };

      if (!req.user?.isGuest) {
        try {
          const rawKey = req.headers['idempotency-key'];
          const idempotencyKey = rawKey ? `img:${userId}:${String(rawKey)}` : null;
          quotaReservation = await QuotaService.consumeQuota(userId, 'chat', 1, {
            idempotencyKey,
            details: { endpoint: '/api/images/generate', model: req.body?.model || null }
          });
        } catch (qErr) {
          if (qErr instanceof QuotaExceededError) {
            return res.status(429).json({ success: false, code: qErr.code, error: qErr.message, limit: qErr.limit, used: qErr.used, remaining: qErr.remaining });
          }
          throw qErr;
        }
      }

      try {
        // 2. Enqueue async image generation job (BullMQ or in-memory fallback)
        const job = await enqueueImageJob({
          prompt: trimmedPrompt,
          negativePrompt,
          conversationId: conversationId || null,
          userId,
          width: width ? parseInt(width, 10) : 512,
          height: height ? parseInt(height, 10) : 512,
          steps: steps ? parseInt(steps, 10) : 20,
          cfg: cfg ? parseFloat(cfg) : 7.0
        });

        // Persist authoritative job state in MySQL image_jobs
        const prisma = getPrisma();
        await prisma.$executeRawUnsafe(
          `INSERT IGNORE INTO image_jobs (id, user_id, prompt, model, status)
           VALUES (?, ?, ?, ?, 'PENDING')`,
          String(job.id), userId, trimmedPrompt, req.body?.model || null
        );

        if (!isRedisReady()) {
          processNextInMemoryImageJob().catch((err) => {
            console.warn('[ImageController] In-memory worker error:', err.message);
          });
        }

        return res.status(202).json({
          success: true,
          jobId: String(job.id),
          status: 'PENDING'
        });
      } catch (execErr) {
        await releaseReservedQuota();
        throw execErr;
      }

      return res.status(202).json({
        success: true,
        jobId: job.id,
        status: 'queued'
      });
    } catch (err) {
      console.error('[ImageController Generate Error]:', err);
      return res.status(500).json({
        success: false,
        error: 'Failed to queue image generation.'
      });
    }
  },

  /**
   * Poll image generation job status.
   * GET /api/images/status/:jobId
   */
  async getJobStatus(req, res) {
    try {
      const userId = req.user?.id;
      if (!userId) {
        return res.status(401).json({ success: false, error: 'Authentication required.' });
      }

      if (!req.user?.isGuest) {
        try {
          await QuotaService.checkQuota(userId, 'chat', 1);
        } catch (qErr) {
          if (qErr instanceof QuotaExceededError) {
            return res.status(429).json({ success: false, code: qErr.code, error: qErr.message, limit: qErr.limit, used: qErr.used, remaining: qErr.remaining });
          }
          throw qErr;
        }
      }

      const { jobId } = req.params;
      if (!jobId) {
        return res.status(404).json({ success: false, error: 'Image job not found.' });
      }

      let job = null;
      let isBullMq = false;
      if (isRedisReady()) {
        const queue = getOrCreateImageQueue();
        if (queue) {
          job = await queue.getJob(jobId);
          isBullMq = Boolean(job);
        }
      }
      if (!job) {
        job = await inMemoryImageQueue.getJob(jobId);
      }

      if (!job || job.data?.userId !== userId) {
        return res.status(404).json({ success: false, error: 'Image job not found.' });
      }

      let rawState = job.status || 'waiting';
      let progress = 0;
      let result = job.result || null;
      let safeError = null;

      if (isBullMq && typeof job.getState === 'function') {
        rawState = await job.getState();
        progress = typeof job.progress === 'number' ? job.progress : 0;
        result = job.returnvalue || null;
      }

      const statusMap = {
        waiting: 'queued',
        delayed: 'queued',
        active: 'processing',
        completed: 'completed',
        failed: 'failed'
      };
      const status = statusMap[rawState] || 'queued';
      if (status === 'completed') progress = 100;
      if (status === 'failed') {
        safeError = 'Image generation failed. Please try again.';
      }

      return res.json({
        success: true,
        jobId: job.id,
        status,
        progress,
        result,
        error: safeError
      });
    } catch (err) {
      console.error('[ImageController Status Error]:', err.message);
      return res.status(500).json({
        success: false,
        error: 'Failed to retrieve image job status.'
      });
    }
  },

  /**
   * Serve a generated image file.
   * GET /api/images/file/:filename
   */
  async serveFile(req, res) {
    try {
      const { filename } = req.params;
      // Prevent path traversal
      const safeFilename = path.basename(filename);
      const userId = req.user?.id;
      const isAdmin = req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';

      const uploadsDir = path.resolve(config.upload?.dir || 'uploads', 'generated');
      const filePath = path.join(uploadsDir, safeFilename);
      const sidecarPath = path.join(uploadsDir, `${safeFilename}.meta.json`);

      // Check MySQL image_jobs first (authoritative store)
      const prisma = getPrisma();
      const dbJob = await prisma.image_jobs.findFirst({
        where: {
          OR: [
            { output_storage_key: safeFilename },
            { output_url: { endsWith: `/${safeFilename}` } }
          ]
        },
        select: {
          user_id: true,
          output_storage_provider: true,
          output_storage_key: true,
          output_url: true
        }
      });
      if (dbJob) {
        if (!isAdmin && dbJob.user_id !== userId) {
          return res.status(404).json({ success: false, error: 'Generated image not found.' });
        }
        if (dbJob.output_storage_provider === 'cloudinary' && dbJob.output_url) {
          return res.redirect(302, dbJob.output_url);
        }
      }

      if (!fs.existsSync(filePath)) {
        return res.status(404).json({ success: false, error: 'Generated image not found.' });
      }

      if (fs.existsSync(sidecarPath)) {
        const sidecar = JSON.parse(fs.readFileSync(sidecarPath, 'utf8'));
        if (!isAdmin && sidecar.userId !== userId) {
          return res.status(404).json({ success: false, error: 'Generated image not found.' });
        }
      } else {
        const prisma = getPrisma();
        const rows = await prisma.$queryRawUnsafe(
          `SELECT user_id FROM library_items
           WHERE content_type = 'IMAGE'
             AND JSON_UNQUOTE(JSON_EXTRACT(source_metadata, '$.filename')) = ?
           ORDER BY created_at ASC
           LIMIT 1`,
          safeFilename
        );

        if (rows.length === 0 || (!isAdmin && rows[0].user_id !== userId)) {
          return res.status(404).json({ success: false, error: 'Generated image not found.' });
        }
      }

      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      return res.sendFile(filePath);
    } catch (err) {
      return res.status(500).json({ success: false, error: err.message });
    }
  }
};
