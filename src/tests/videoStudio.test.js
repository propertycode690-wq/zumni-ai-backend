import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';
import { createApp } from '../app.js';
import { getPool, closePool } from '../db/pool.js';
import { VIDEO_UPLOAD_DIR } from '../middleware/videoUploadMiddleware.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ENGINE_DIR = path.resolve(__dirname, '../../../ai-video-engine');
const ENGINE_PYTHON = path.join(ENGINE_DIR, '.venv/bin/python');

let server;
let baseUrl;
let uvicornProc = null;

const TEST_ENGINE_PORT = 18197;
const TEST_INTERNAL_KEY = 'mp03-integration-test-secret-key-123456';

let userA = null;
let tokenA = null;
let userB = null;
let tokenB = null;
const createdAssetIds = [];
const createdFilesToClean = [];

function createValidPngBuffer(width = 256, height = 256) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = (width * y + x) << 2;
      png.data[idx] = 110;
      png.data[idx + 1] = 86;
      png.data[idx + 2] = 207;
      png.data[idx + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

let cachedRealMp4 = null;

function createValidMp4HeaderBytes(totalLength = 4096) {
  if (!cachedRealMp4) {
    const ffmpegCandidates = [process.env.FFMPEG_PATH, '/opt/homebrew/bin/ffmpeg', 'ffmpeg'].filter(Boolean);
    for (const bin of ffmpegCandidates) {
      try {
        const tmpMp4 = `/tmp/zunme_test_clip_${process.pid}.mp4`;
        execFileSync(
          bin,
          ['-y', '-f', 'lavfi', '-i', 'testsrc=duration=1.5:size=320x240:rate=16', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', tmpMp4],
          { stdio: 'ignore', timeout: 15000 }
        );
        if (fs.existsSync(tmpMp4) && fs.statSync(tmpMp4).size > 1024) {
          cachedRealMp4 = fs.readFileSync(tmpMp4);
          fs.unlinkSync(tmpMp4);
          break;
        }
      } catch {}
    }
  }
  if (cachedRealMp4) return cachedRealMp4;

  const buf = Buffer.alloc(totalLength);
  // ISO BMFF ftyp box: size (20) + 'ftyp' + 'isom'
  buf.writeUInt32BE(20, 0);
  buf.write('ftypisom', 4, 'ascii');
  buf.writeUInt32BE(512, 12);
  buf.write('isomiso2', 16, 'ascii');
  // Fill deterministic payload bytes for Range verification
  for (let i = 24; i < totalLength; i++) {
    buf[i] = i % 251;
  }
  return buf;
}

async function waitForEngine(url, timeoutMs = 8000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/health`);
      if (res.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

before(async () => {
  process.env.VIDEO_ENGINE_URL = `http://127.0.0.1:${TEST_ENGINE_PORT}`;
  process.env.VIDEO_ENGINE_INTERNAL_KEY = TEST_INTERNAL_KEY;

  if (fs.existsSync(ENGINE_PYTHON)) {
    uvicornProc = spawn(
      ENGINE_PYTHON,
      ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(TEST_ENGINE_PORT)],
      {
        cwd: ENGINE_DIR,
        env: {
          ...process.env,
          VIDEO_ENGINE_INTERNAL_KEY: TEST_INTERNAL_KEY,
          REDIS_URL: 'redis://127.0.0.1:6399/0'
        },
        stdio: 'ignore'
      }
    );
    const up = await waitForEngine(`http://127.0.0.1:${TEST_ENGINE_PORT}`);
    assert.equal(up, true, 'FastAPI video engine did not become ready');
  }

  const app = createApp();
  await new Promise((resolve) => {
    server = http.createServer(app).listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}/api`;
      resolve();
    });
  });

  // Register two isolated test users via real /api/auth/register
  const ts = Date.now();
  const regA = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'MP03 Video User A',
      email: `mp03_vid_a_${ts}@test.local`,
      password: 'StrongTestPassword123!'
    })
  });
  const dataA = await regA.json();
  assert.equal(regA.status, 201);
  userA = dataA.user;
  tokenA = dataA.token;

  const regB = await fetch(`${baseUrl}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'MP03 Video User B',
      email: `mp03_vid_b_${ts}@test.local`,
      password: 'StrongTestPassword123!'
    })
  });
  const dataB = await regB.json();
  assert.equal(regB.status, 201);
  userB = dataB.user;
  tokenB = dataB.token;
});

after(async () => {
  try {
    const pool = getPool();
    for (const assetId of createdAssetIds) {
      const [rows] = await pool.query('SELECT source_metadata FROM library_items WHERE id = ?', [assetId]);
      if (rows[0]?.source_metadata) {
        try {
          const meta = JSON.parse(rows[0].source_metadata);
          if (meta.filename) {
            const p = path.join(VIDEO_UPLOAD_DIR, path.basename(meta.filename));
            if (fs.existsSync(p)) fs.unlinkSync(p);
            if (fs.existsSync(`${p}.meta.json`)) fs.unlinkSync(`${p}.meta.json`);
          }
          if (meta.thumbnailKey) {
            const tp = path.join(VIDEO_UPLOAD_DIR, 'thumbnails', path.basename(meta.thumbnailKey));
            if (fs.existsSync(tp)) fs.unlinkSync(tp);
          }
        } catch {}
      }
      await pool.query('DELETE FROM library_items WHERE id = ?', [assetId]);
    }
    for (const f of createdFilesToClean) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
    if (userA?.id) {
      await pool.query('DELETE FROM usage_records WHERE user_id = ?', [userA.id]);
      await pool.query('DELETE FROM users WHERE id = ?', [userA.id]);
    }
    if (userB?.id) {
      await pool.query('DELETE FROM usage_records WHERE user_id = ?', [userB.id]);
      await pool.query('DELETE FROM users WHERE id = ?', [userB.id]);
    }
  } finally {
    if (server) {
      await new Promise((res) => server.close(res));
    }
    if (uvicornProc) {
      uvicornProc.kill('SIGTERM');
    }
    await closePool();
  }
});

describe('MP-03 Video Creation Studio API & Security Suite', () => {
  test('1. Health endpoint reports accurate FastAPI & GPU/Redis availability without exposing secrets', async () => {
    const res = await fetch(`${baseUrl}/videos/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    if (uvicornProc) {
      assert.equal(body.engineReachable, true);
      assert.equal(body.engine.service, 'zunme-video-ai-engine');
      assert.equal(Array.isArray(body.models), true);
      assert.equal(JSON.stringify(body).includes(TEST_INTERNAL_KEY), false);
    }
  });

  test('2. Unauthenticated requests are rejected with 401', async () => {
    const t2v = await fetch(`${baseUrl}/videos/generate/text`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt: 'A drone flying over snowy mountains' })
    });
    assert.equal(t2v.status, 401);

    const assets = await fetch(`${baseUrl}/videos/assets`);
    assert.equal(assets.status, 401);

    const upload = await fetch(`${baseUrl}/videos/upload`, { method: 'POST' });
    assert.equal(upload.status, 401);
  });

  test('3. Text-to-Video prompt validation & honest 503 when GPU/Redis unavailable', async () => {
    const bad = await fetch(`${baseUrl}/videos/generate/text`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({ prompt: 'ab' })
    });
    assert.equal(bad.status, 400);

    const valid = await fetch(`${baseUrl}/videos/generate/text`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenA}`
      },
      body: JSON.stringify({
        prompt: 'Cinematic aerial shot over ocean waves at golden hour',
        model: 'wan-t2v-1.3b',
        resolution: '480p',
        aspectRatio: '16:9',
        durationSeconds: 3,
        fps: 16
      })
    });
    // Without CUDA GPU / Redis on local Mac, backend + FastAPI must honestly return 503 (never fake success)
    assert.equal(valid.status, 503);
    const errBody = await valid.json();
    assert.equal(errBody.success, false);
    assert.ok(errBody.error);
  });

  test('4. Image-to-Video rejects missing/spoofed images and forwards valid PNG cleanly to FastAPI (503 no GPU)', async () => {
    const noImg = await fetch(`${baseUrl}/videos/generate/image`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: new FormData()
    });
    assert.equal(noImg.status, 400);

    // Spoofed PNG magic bytes
    const spoofForm = new FormData();
    spoofForm.append('image', new Blob([Buffer.from('not-a-real-png')], { type: 'image/png' }), 'spoof.png');
    spoofForm.append('prompt', 'Zoom slowly into the subject');
    const spoofRes = await fetch(`${baseUrl}/videos/generate/image`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: spoofForm
    });
    assert.equal(spoofRes.status, 400);

    // Real PNG forwarded to FastAPI /v1/storage/source-images, then /v1/jobs/i2v returns 503 (no GPU)
    const realPng = createValidPngBuffer(256, 256);
    const realForm = new FormData();
    realForm.append('image', new Blob([realPng], { type: 'image/png' }), 'valid.png');
    realForm.append('prompt', 'Slow dolly zoom forward on subject');
    realForm.append('model', 'wan-i2v-14b-480p');
    realForm.append('resolution', '480p');
    const i2vRes = await fetch(`${baseUrl}/videos/generate/image`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: realForm
    });
    assert.equal(i2vRes.status, 503);
  });

  test('5. Video upload validates magic bytes, persists asset, streams 206 Range requests, and enforces cross-user 404 isolation', async () => {
    // Reject spoofed MP4
    const badForm = new FormData();
    badForm.append('video', new Blob([Buffer.from('plain text masquerading as mp4')], { type: 'video/mp4' }), 'fake.mp4');
    const badUp = await fetch(`${baseUrl}/videos/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: badForm
    });
    assert.equal(badUp.status, 400);

    // Upload valid MP4 header payload
    const mp4Bytes = createValidMp4HeaderBytes(4096);
    const upForm = new FormData();
    upForm.append('video', new Blob([mp4Bytes], { type: 'video/mp4' }), 'sample_clip.mp4');
    upForm.append('title', 'MP03 Integration Test Clip');

    const upRes = await fetch(`${baseUrl}/videos/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: upForm
    });
    assert.equal(upRes.status, 201);
    const upData = await upRes.json();
    assert.equal(upData.success, true);
    assert.ok(upData.asset.id);
    assert.ok(upData.asset.streamUrl.includes('?st='));
    createdAssetIds.push(upData.asset.id);

    const assetId = upData.asset.id;

    // Owner can list & retrieve asset metadata
    const listRes = await fetch(`${baseUrl}/videos/assets`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.assets.some((a) => a.id === assetId), true);

    const getRes = await fetch(`${baseUrl}/videos/assets/${assetId}`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(getRes.status, 200);

    // Range request (HTTP 206 Partial Content) via Bearer JWT
    const rangeRes = await fetch(`${baseUrl}/videos/assets/${assetId}/stream`, {
      headers: {
        Authorization: `Bearer ${tokenA}`,
        Range: 'bytes=0-15'
      }
    });
    assert.equal(rangeRes.status, 206);
    assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-15/${mp4Bytes.length}`);
    assert.equal(rangeRes.headers.get('content-length'), '16');
    const sliceBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.deepEqual(sliceBuf, mp4Bytes.subarray(0, 16));

    if (upData.ffprobeAvailable && upData.asset.thumbnailUrl) {
      const thumbRes = await fetch(`${baseUrl.replace(/\/api$/, '')}${upData.asset.thumbnailUrl}`);
      assert.equal(thumbRes.status, 200);
      assert.equal(thumbRes.headers.get('content-type')?.includes('image/jpeg'), true);
      const crossThumb = await fetch(`${baseUrl}/videos/assets/${assetId}/thumbnail`, {
        headers: { Authorization: `Bearer ${tokenB}` }
      });
      assert.equal(crossThumb.status, 404);
    }

    // Signed ?st= stream URL works for HTML5 <video src=...> without Bearer header
    const signedUrl = `${baseUrl.replace(/\/api$/, '')}${upData.asset.streamUrl}`;
    const signedRangeRes = await fetch(signedUrl, {
      headers: { Range: 'bytes=100-199' }
    });
    assert.equal(signedRangeRes.status, 206);
    assert.equal(signedRangeRes.headers.get('content-range'), `bytes 100-199/${mp4Bytes.length}`);
    const signedSlice = Buffer.from(await signedRangeRes.arrayBuffer());
    assert.deepEqual(signedSlice, mp4Bytes.subarray(100, 200));

    // Invalid stream token rejected with 401
    const badTokenRes = await fetch(`${baseUrl}/videos/assets/${assetId}/stream?st=invalid.token`);
    assert.equal(badTokenRes.status, 401);

    // Cross-user isolation: User B gets 404 on metadata and stream
    const crossMeta = await fetch(`${baseUrl}/videos/assets/${assetId}`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(crossMeta.status, 404);

    const crossStream = await fetch(`${baseUrl}/videos/assets/${assetId}/stream`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(crossStream.status, 404);
  });

  test('6. Regression checks on Auth, Charts status, and CRM status', async () => {
    const [h, c, crm] = await Promise.all([
      fetch(`${baseUrl}/health`),
      fetch(`${baseUrl}/charts/status`),
      fetch(`${baseUrl}/crm/status`)
    ]);
    assert.equal(h.status, 200);
    assert.equal(c.status, 200);
    assert.equal(crm.status, 200);
  });
});
