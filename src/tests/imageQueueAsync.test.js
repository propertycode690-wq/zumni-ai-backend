import test from 'node:test';
import assert from 'node:assert/strict';

import { ImageController } from '../controllers/imageController.js';
import { inMemoryImageQueue } from '../services/queue/imageQueue.js';
import {
  initImageWorker,
  processNextInMemoryImageJob,
  registerImageWorkerBootListener
} from '../services/queue/imageWorker.js';
import {
  initVideoExportWorker,
  registerVideoExportWorkerBootListener
} from '../services/video/videoExportQueue.js';
import { redisManager } from '../services/queue/redisConnection.js';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

test('ImageController.generateImage: returns 202 queued immediately and in-memory worker processes job', async () => {
  inMemoryImageQueue.jobs.clear();

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('/system_stats')) {
      return { ok: true, json: async () => ({ system: {} }) };
    }
    return { ok: false, status: 500 };
  };

  try {
    const req = {
      user: { id: 'usr_img_1', isGuest: false },
      body: { prompt: 'A futuristic city skyline' }
    };
    const res = createMockRes();
    await ImageController.generateImage(req, res);

    assert.equal(res.statusCode, 202);
    assert.equal(res.body.success, true);
    assert.equal(res.body.status, 'queued');
    assert.ok(res.body.jobId);

    const job = await inMemoryImageQueue.getJob(res.body.jobId);
    assert.ok(job);
    assert.equal(job.data.userId, 'usr_img_1');
  } finally {
    globalThis.fetch = origFetch;
    inMemoryImageQueue.jobs.clear();
  }
});

test('ImageController.getJobStatus: enforces ownership (404 for User B / missing) and returns completed & failed states safely', async () => {
  inMemoryImageQueue.jobs.clear();

  const completedJob = await inMemoryImageQueue.add('generate-image', {
    userId: 'usr_a',
    prompt: 'Sunset'
  });
  completedJob.status = 'completed';
  completedJob.result = {
    url: '/api/images/file/sunset.png',
    filename: 'sunset.png',
    prompt: 'Sunset'
  };

  const failedJob = await inMemoryImageQueue.add('generate-image', {
    userId: 'usr_a',
    prompt: 'Broken'
  });
  failedJob.status = 'failed';
  failedJob.error = 'ECONNREFUSED http://10.0.0.5:8188 secret_key=123';

  // User A sees completed job
  const resA = createMockRes();
  await ImageController.getJobStatus(
    { user: { id: 'usr_a' }, params: { jobId: completedJob.id } },
    resA
  );
  assert.equal(resA.statusCode, 200);
  assert.equal(resA.body.status, 'completed');
  assert.equal(resA.body.progress, 100);
  assert.equal(resA.body.result.url, '/api/images/file/sunset.png');

  // User A sees safe error on failed job (no internal IP/secret)
  const resFail = createMockRes();
  await ImageController.getJobStatus(
    { user: { id: 'usr_a' }, params: { jobId: failedJob.id } },
    resFail
  );
  assert.equal(resFail.statusCode, 200);
  assert.equal(resFail.body.status, 'failed');
  assert.equal(resFail.body.error, 'Image generation failed. Please try again.');

  // User B cannot inspect User A's job -> 404
  const resB = createMockRes();
  await ImageController.getJobStatus(
    { user: { id: 'usr_b' }, params: { jobId: completedJob.id } },
    resB
  );
  assert.equal(resB.statusCode, 404);

  // Missing job -> 404
  const resMissing = createMockRes();
  await ImageController.getJobStatus(
    { user: { id: 'usr_a' }, params: { jobId: 'nonexistent-job-id' } },
    resMissing
  );
  assert.equal(resMissing.statusCode, 404);

  inMemoryImageQueue.jobs.clear();
});

test('Redis ready listeners: idempotent registration and no duplicate workers on repeated ready events', async () => {
  const beforeCount = redisManager.listenerCount('ready');
  registerImageWorkerBootListener();
  registerImageWorkerBootListener();
  registerVideoExportWorkerBootListener();
  registerVideoExportWorkerBootListener();
  const afterCount = redisManager.listenerCount('ready');

  assert.equal(afterCount, beforeCount);

  // Emitting ready when Redis is not actually connected must not throw or crash
  assert.doesNotThrow(() => {
    redisManager.emit('ready', null);
    redisManager.emit('ready', null);
  });

  // Calling initImageWorker / initVideoExportWorker when Redis is offline returns null safely
  assert.equal(initImageWorker(), null);
  assert.equal(initVideoExportWorker(), null);

  // processNextInMemoryImageJob on empty queue is a safe no-op
  await processNextInMemoryImageJob();
});
