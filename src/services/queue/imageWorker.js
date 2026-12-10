import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { Worker } from 'bullmq';
import { getSharedRedisClient, isRedisReady, redisManager } from './redisConnection.js';
import { IMAGE_QUEUE_NAME, inMemoryImageQueue } from './imageQueue.js';
import { generateComfyUIImage } from '../image/comfyUIService.js';
import { MessageService } from '../messageService.js';
import { ConversationService } from '../conversationService.js';
import { getPool } from '../../db/pool.js';
import { QuotaService } from '../quotaService.js';
import { config } from '../../config/index.js';
import { getStorageAdapter } from '../storage/storageAdapter.js';

let imageWorker = null;
let isProcessingInMemory = false;
let bootListenerAttached = false;

/**
 * Core image job processor.
 */
async function processImageJob(job) {
  const { prompt, negativePrompt, width, height, steps, cfg, userId, conversationId } = job.data;
  const jobId = String(job.id);
  const pool = getPool();
  console.log(`[Image Worker] Starting Image Generation (Job ${jobId}): "${prompt}"`);

  await pool.query(
    `UPDATE image_jobs SET status = 'PROCESSING' WHERE id = ?`,
    [jobId]
  ).catch((err) => {
    console.warn('[Image Worker] Could not mark job PROCESSING:', err.message);
  });

  let result;
  try {
    result = await generateComfyUIImage(
      {
        prompt,
        negativePrompt,
        width: width || 512,
        height: height || 512,
        steps: steps || 20,
        cfg: cfg || 7.0
      },
      (progress) => {
        if (job.updateProgress) {
          job.updateProgress(progress).catch(() => {});
        }
      }
    );
  } catch (genErr) {
    await pool.query(
      `UPDATE image_jobs SET status = 'FAILED', error_message = ?, retry_count = retry_count + 1 WHERE id = ?`,
      [String(genErr?.message || 'Image generation failed').slice(0, 1000), jobId]
    ).catch(() => {});
    throw genErr;
  }

  if (userId) {
    try {
      await QuotaService.consumeQuota(userId, 'chat', 1, {
        idempotencyKey: `img_${jobId}`,
        details: { jobId, promptId: result.promptId }
      });
    } catch (qErr) {
      console.warn('[Image Worker] Quota usage recording notice:', qErr.message);
    }

    const uploadsDir = path.resolve(config.upload?.dir || 'uploads', 'generated');
    const safeName = path.basename(result.filename);
    const localFilePath = path.join(uploadsDir, safeName);

    let uploaded = null;
    try {
      const storage = getStorageAdapter({ provider: 'cloudinary' });
      uploaded = await storage.upload(safeName, localFilePath, 'image/png');
    } catch (uploadErr) {
      await pool.query(
        `UPDATE image_jobs SET status = 'FAILED', error_message = ?, retry_count = retry_count + 1 WHERE id = ?`,
        [String(uploadErr?.message || 'Cloudinary upload failed').slice(0, 1000), jobId]
      ).catch(() => {});
      throw uploadErr;
    }

    try {
      await pool.query(
        `UPDATE image_jobs
         SET status = 'COMPLETED',
             output_storage_provider = ?,
             output_storage_key = ?,
             output_url = ?,
             completed_at = NOW()
         WHERE id = ?`,
        [uploaded.provider, uploaded.key, uploaded.url, jobId]
      );
    } catch (dbErr) {
      await getStorageAdapter({ provider: 'cloudinary' }).delete(uploaded.key).catch(() => {});
      throw dbErr;
    } finally {
      fs.unlink(localFilePath, () => {});
    }

    try {
      const libId = `img_${crypto.randomUUID().slice(0, 12)}`;
      const meta = JSON.stringify({
        filename: result.filename,
        prompt,
        promptId: result.promptId,
        sizeBytes: result.sizeBytes
      });
      await pool.query(
        `INSERT INTO library_items (id, user_id, title, content_type, content, preview_text, source_metadata, tags)
         VALUES (?, ?, ?, 'IMAGE', ?, ?, ?, ?)`,
        [
          libId,
          userId,
          String(prompt || '').slice(0, 80),
          result.relativeUrl,
          String(prompt || '').slice(0, 140),
          meta,
          JSON.stringify(['generated-image', 'comfyui'])
        ]
      );
    } catch (libErr) {
      console.warn('[Image Worker] Could not persist image ownership to library_items:', libErr.message);
    }
  }

  let savedMessage = null;
  if (conversationId && userId) {
    try {
      const conversation = await ConversationService.getConversationById(conversationId, userId);
      if (conversation) {
        savedMessage = await MessageService.saveAssistantMessage({
          conversationId,
          content: `Here is your generated image for: **"${prompt}"**\n\n![Generated Image](${result.relativeUrl})`,
          model: `Stable Diffusion 1.5 (${config.comfyUI?.defaultModel || 'SD 1.5'})`
        });
      }
    } catch (dbErr) {
      console.warn('[Image Worker] Could not persist image message to DB:', dbErr.message);
    }
  }

  console.log(`[Image Worker] Completed Image Generation (Job ${job.id}) -> ${result.filename}`);
  return {
    url: result.relativeUrl,
    relativeUrl: result.relativeUrl,
    filename: result.filename,
    prompt,
    promptId: result.promptId,
    sizeBytes: result.sizeBytes,
    message: savedMessage
  };
}

/**
 * Initialize BullMQ Image Worker (Strict Concurrency 1 on CPU).
 */
export function initImageWorker() {
  if (imageWorker) return imageWorker;

  if (!config.redis?.enabled || !isRedisReady()) {
    console.log('[Image Worker] Redis server not connected. In-memory processor will handle image jobs.');
    return null;
  }

  const redis = getSharedRedisClient();
  if (!redis) {
    return null;
  }

  try {
    const concurrency = config.comfyUI?.concurrency || 1;

    imageWorker = new Worker(
      IMAGE_QUEUE_NAME,
      async (job) => {
        return await processImageJob(job);
      },
      {
        connection: redis,
        concurrency,
        limiter: {
          max: 1,
          duration: 1000
        }
      }
    );

    imageWorker.on('completed', (job, result) => {
      console.log(`[BullMQ Image Worker] Job ${job.id} completed successfully.`);
    });

    imageWorker.on('failed', (job, err) => {
      console.error(`[BullMQ Image Worker] Job ${job?.id} failed:`, err.message);
    });

    imageWorker.on('error', (err) => {
      console.warn('[BullMQ Image Worker Error]:', err.message);
    });

    console.log(`[Image Worker] BullMQ Image Worker active (Concurrency: ${concurrency})`);
    return imageWorker;
  } catch (err) {
    console.warn('[Image Worker] Failed to start BullMQ Image Worker:', err.message);
    return null;
  }
}

/**
 * Fallback processor for in-memory image jobs (when Redis is offline)
 */
export async function processNextInMemoryImageJob() {
  if (isProcessingInMemory) return;
  isProcessingInMemory = true;

  try {
    for (const [id, job] of inMemoryImageQueue.jobs.entries()) {
      if (job.status === 'waiting') {
        job.status = 'active';
        try {
          const result = await processImageJob(job);
          job.status = 'completed';
          job.result = result;
        } catch (err) {
          job.status = 'failed';
          job.error = err.message;
        }
      }
    }
  } finally {
    isProcessingInMemory = false;
  }
}

/**
 * Gracefully close the BullMQ Image Worker.
 */
export async function closeImageWorker() {
  if (imageWorker) {
    try {
      await imageWorker.close();
      imageWorker = null;
      console.log('[Image Worker] Closed BullMQ Image Worker.');
    } catch (err) {
      console.warn('[Image Worker Close Error]:', err.message);
    }
  }
}

export function registerImageWorkerBootListener() {
  if (bootListenerAttached) return;
  bootListenerAttached = true;
  redisManager.on('ready', () => {
    try {
      initImageWorker();
    } catch (err) {
      console.warn('[Image Worker] Failed to boot on Redis ready:', err.message);
    }
  });
}

registerImageWorkerBootListener();
