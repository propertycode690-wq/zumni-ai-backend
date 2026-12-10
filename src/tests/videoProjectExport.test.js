import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BACKEND_ROOT = path.resolve(__dirname, '../..');
const TEMP_DB = 'ai_jonny_mp04_test';

// Load backend .env first so credentials & DB_PORT match local MySQL, then isolate DB_NAME
const envPath = path.join(BACKEND_ROOT, '.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}
process.env.DB_NAME = TEMP_DB;
process.env.REDIS_HOST = '127.0.0.1';
process.env.REDIS_PORT = '6399';
process.env.FFMPEG_PATH = 'nonexistent-ffmpeg-binary';
process.env.FFPROBE_PATH = 'nonexistent-ffprobe-binary';
process.env.VIDEO_ENGINE_URL = 'http://127.0.0.1:65432';
process.env.VIDEO_ENGINE_INTERNAL_KEY = 'mp04-test-internal-key-secret-value';

const { getPool, closePool } = await import('../db/pool.js');
const { runMigrations } = await import('../db/migrate.js');
const { createApp } = await import('../app.js');
const { VIDEO_UPLOAD_DIR } = await import('../middleware/videoUploadMiddleware.js');

let server;
let baseUrl;
let userA = null;
let tokenA = null;
let userB = null;
let tokenB = null;
const filesToCleanup = [];

function createValidMp4Buffer(byteLength = 4096) {
  const buf = Buffer.alloc(byteLength);
  buf.writeUInt32BE(20, 0);
  buf.write('ftypisom', 4, 'ascii');
  buf.writeUInt32BE(512, 12);
  buf.write('isomiso2', 16, 'ascii');
  for (let i = 24; i < byteLength; i++) {
    buf[i] = (i * 7) % 251;
  }
  return buf;
}

function stripSqlCommentsAndSplit(sqlContent) {
  const noBlock = sqlContent.replace(/\/\*[\s\S]*?\*\//g, '');
  const lines = noBlock
    .split('\n')
    .map((line) => {
      const t = line.trim();
      return t.startsWith('--') || t.startsWith('#') ? '' : line;
    })
    .join('\n');
  return lines
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

before(async () => {
  const dbConfig = {
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT || 3307),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || ''
  };

  // 1. Create clean isolated temporary database (live ai-jonny database is untouched)
  const adminConn = await mysql.createConnection(dbConfig);
  await adminConn.query(`DROP DATABASE IF EXISTS \`${TEMP_DB}\``);
  await adminConn.query(
    `CREATE DATABASE \`${TEMP_DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
  );
  await adminConn.end();

  // 2. Apply migrations 001..009 via runMigrations(), then apply staged migration 010
  const pool = getPool();
  await runMigrations(pool);

  const migration010Path = path.resolve(
    __dirname,
    '../db/migrations/pending/010_video_studio_schema.sql'
  );
  const sql010 = await fsp.readFile(migration010Path, 'utf8');
  for (const stmt of stripSqlCommentsAndSplit(sql010)) {
    await pool.query(stmt);
  }

  // 3. Boot Express app bound to isolated temporary database
  const app = createApp();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;

  // 4. Register two isolated test users
  const ts = Date.now();
  const regA = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `mp04-usera-${ts}@zunme.test`,
      password: 'Password123!',
      name: 'MP04 User A'
    })
  });
  assert.equal(regA.status, 201);
  const bodyA = await regA.json();
  userA = bodyA.user;
  tokenA = bodyA.token;

  const regB = await fetch(`${baseUrl}/api/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      email: `mp04-userb-${ts}@zunme.test`,
      password: 'Password123!',
      name: 'MP04 User B'
    })
  });
  assert.equal(regB.status, 201);
  const bodyB = await regB.json();
  userB = bodyB.user;
  tokenB = bodyB.token;

  // 5. Seed a legacy MP-03 VIDEO row in library_items for User A to test idempotent backfill
  await pool.query(
    `INSERT INTO library_items (id, user_id, title, content_type, preview_text, content, source_metadata)
     VALUES (?, ?, ?, 'VIDEO', ?, ?, ?)`,
    [
      `vid_legacy_${ts}`,
      userA.id,
      'Legacy MP03 Clip',
      'VIDEO uploaded',
      `legacy_${ts}.mp4`,
      JSON.stringify({
        kind: 'uploaded',
        filename: `legacy_${ts}.mp4`,
        mimeType: 'video/mp4',
        sizeBytes: 4096,
        durationSeconds: 12.5,
        width: 1280,
        height: 720,
        fps: 24,
        codec: 'h264'
      })
    ]
  );
});

after(async () => {
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await closePool();

  // Drop isolated temp DB
  try {
    const adminConn = await mysql.createConnection({
      host: process.env.DB_HOST || 'localhost',
      port: Number(process.env.DB_PORT || 3307),
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || ''
    });
    await adminConn.query(`DROP DATABASE IF EXISTS \`${TEMP_DB}\``);
    await adminConn.end();
  } catch {}

  for (const filePath of filesToCleanup) {
    try {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {}
  }
});

describe('MP-04 Video Projects, Editing, Database Schema, Storage & Export Suite', () => {
  let projectIdA = null;
  let uploadedProjectAssetId = null;
  let uploadedStorageKey = null;
  let sharedStandaloneAssetId = null;
  let sharedStorageKey = null;
  let standaloneFilePath = null;

  test('1. Schema check & Auth enforcement on MP-04 project and export endpoints', async () => {
    const pool = getPool();
    const [tables] = await pool.query('SHOW TABLES');
    const tableNames = tables.map((r) => Object.values(r)[0]);
    for (const reqTable of ['video_projects', 'video_assets', 'video_jobs', 'video_exports']) {
      assert.equal(tableNames.includes(reqTable), true, `Missing table ${reqTable}`);
    }

    const r1 = await fetch(`${baseUrl}/api/videos/projects`);
    assert.equal(r1.status, 401);

    const r2 = await fetch(`${baseUrl}/api/videos/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Unauthorized Project' })
    });
    assert.equal(r2.status, 401);

    const r3 = await fetch(`${baseUrl}/api/videos/exports/vexp_fake/download`);
    assert.equal(r3.status, 401);
  });

  test('2. Video Project CRUD, validation, legacy MP-03 backfill, and cross-user isolation', async () => {
    // Reject too-short title
    const rBad = await fetch(`${baseUrl}/api/videos/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'X' })
    });
    assert.equal(rBad.status, 400);

    // Create project as User A
    const rCreate = await fetch(`${baseUrl}/api/videos/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Q4 Product Launch Reel', description: 'Main campaign cut' })
    });
    assert.equal(rCreate.status, 201);
    const created = await rCreate.json();
    assert.equal(created.success, true);
    assert.equal(created.project.title, 'Q4 Product Launch Reel');
    projectIdA = created.project.id;

    // Listing projects also backfills legacy library_items VIDEO records idempotently
    const rListA = await fetch(`${baseUrl}/api/videos/projects`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(rListA.status, 200);
    const listBodyA = await rListA.json();
    assert.equal(listBodyA.projects.length, 1);

    const rAssetsA = await fetch(`${baseUrl}/api/videos/assets`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    const assetsBodyA = await rAssetsA.json();
    assert.equal(assetsBodyA.assets.some((a) => a.title === 'Legacy MP03 Clip'), true);

    // Cross-user isolation: User B cannot view or modify User A's project
    const rCrossGet = await fetch(`${baseUrl}/api/videos/projects/${projectIdA}`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(rCrossGet.status, 404);

    const rCrossPatch = await fetch(`${baseUrl}/api/videos/projects/${projectIdA}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenB}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Hijacked' })
    });
    assert.equal(rCrossPatch.status, 404);
  });

  test('3. Project asset upload, standalone asset attach, metadata persistence, and editor config validation', async () => {
    // Direct multipart video upload into project
    const fd = new FormData();
    fd.append('title', 'Hero Shot Raw.mp4');
    fd.append('video', new Blob([createValidMp4Buffer(8192)], { type: 'video/mp4' }), 'hero_shot.mp4');

    const rUpload = await fetch(`${baseUrl}/api/videos/projects/${projectIdA}/assets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: fd
    });
    assert.equal(rUpload.status, 201);
    const upBody = await rUpload.json();
    assert.equal(upBody.success, true);
    assert.equal(upBody.asset.projectId, projectIdA);
    assert.equal(upBody.asset.storageProvider, 'local');
    uploadedProjectAssetId = upBody.asset.id;
    uploadedStorageKey = upBody.asset.storageKey;
    filesToCleanup.push(path.join(VIDEO_UPLOAD_DIR, uploadedStorageKey));

    // Also upload standalone MP-03 asset and attach to project
    const fd2 = new FormData();
    fd2.append('title', 'B-Roll Clip');
    fd2.append('video', new Blob([createValidMp4Buffer(4096)], { type: 'video/mp4' }), 'broll.mp4');
    const rStandalone = await fetch(`${baseUrl}/api/videos/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: fd2
    });
    assert.equal(rStandalone.status, 201);
    const stBody = await rStandalone.json();
    sharedStandaloneAssetId = stBody.asset.id;

    const rAttach = await fetch(`${baseUrl}/api/videos/projects/${projectIdA}/assets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ assetId: sharedStandaloneAssetId })
    });
    assert.equal(rAttach.status, 200);
    const attachBody = await rAttach.json();
    assert.equal(attachBody.asset.projectId, projectIdA);
    sharedStorageKey = attachBody.asset.storageKey;
    standaloneFilePath = path.join(VIDEO_UPLOAD_DIR, sharedStorageKey);
    filesToCleanup.push(standaloneFilePath);

    // Invalid editor config rejected (trimEnd <= trimStart, bad resolution, bad FPS)
    const rBadTrim = await fetch(`${baseUrl}/api/videos/projects/${projectIdA}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        activeAssetId: uploadedProjectAssetId,
        editConfig: { trimStartSec: 5, trimEndSec: 2, resolution: '720p', aspectRatio: '16:9', fps: 24 }
      })
    });
    assert.equal(rBadTrim.status, 400);

    const rBadRes = await fetch(`${baseUrl}/api/videos/projects/${projectIdA}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        editConfig: { trimStartSec: 0, trimEndSec: 4, resolution: '4k', aspectRatio: '16:9', fps: 24 }
      })
    });
    assert.equal(rBadRes.status, 400);

    const rBadFps = await fetch(`${baseUrl}/api/videos/projects/${projectIdA}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        editConfig: { trimStartSec: 0, trimEndSec: 4, resolution: '1080p', aspectRatio: '16:9', fps: 60 }
      })
    });
    assert.equal(rBadFps.status, 400);

    // Valid editor config & rename persists cleanly
    const rSaveEdit = await fetch(`${baseUrl}/api/videos/projects/${projectIdA}`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Q4 Launch Final Cut',
        activeAssetId: uploadedProjectAssetId,
        editConfig: { trimStartSec: 1.5, trimEndSec: 6.0, resolution: '1080p', aspectRatio: '9:16', fps: 30 }
      })
    });
    assert.equal(rSaveEdit.status, 200);
    const savedBody = await rSaveEdit.json();
    assert.equal(savedBody.project.title, 'Q4 Launch Final Cut');
    assert.equal(savedBody.project.activeAssetId, uploadedProjectAssetId);
    assert.equal(savedBody.project.editConfig.resolution, '1080p');
    assert.equal(savedBody.project.editConfig.aspectRatio, '9:16');
    assert.equal(savedBody.project.editConfig.fps, 30);
    assert.equal(savedBody.project.editConfig.trimStartSec, 1.5);
    assert.equal(savedBody.project.editConfig.trimEndSec, 6.0);
  });

  test('4. Export fails honestly with 503 when FFmpeg/Redis unavailable & download enforces ownership/ready status', async () => {
    const rHealth = await fetch(`${baseUrl}/api/videos/health`);
    assert.equal(rHealth.status, 200);
    const health = await rHealth.json();
    assert.equal(health.exportInfrastructure.ffmpegAvailable, false);
    assert.equal(health.exportInfrastructure.redisConnected, false);
    assert.equal(health.exportInfrastructure.storageProvider, 'local');

    // Export creation MUST NOT fake queueing/rendering when FFmpeg & Redis are absent
    const rExp = await fetch(`${baseUrl}/api/videos/projects/${projectIdA}/exports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sourceAssetId: uploadedProjectAssetId,
        resolution: '720p',
        aspectRatio: '16:9',
        fps: 24
      })
    });
    assert.equal(rExp.status, 503);
    const expErr = await rExp.json();
    assert.equal(expErr.code, 'FFMPEG_UNAVAILABLE');

    // Insert a pending and a completed export directly in temp DB to verify download status/ownership guards
    const pool = getPool();
    const pendingExpId = 'vexp_test_pending';
    const readyExpId = 'vexp_test_ready';
    const exportedAssetId = 'vid_test_exported';

    await pool.query(
      `INSERT INTO video_assets
        (id, user_id, project_id, asset_role, title, storage_provider, storage_key, original_name, mime_type, file_size, metadata_source)
       VALUES (?, ?, ?, 'exported_video', 'Rendered Output', 'local', ?, 'rendered.mp4', 'video/mp4', 8192, 'ffprobe')`,
      [exportedAssetId, userA.id, projectIdA, uploadedStorageKey]
    );
    await pool.query(
      `INSERT INTO video_exports
        (id, user_id, project_id, source_asset_id, output_asset_id, resolution, aspect_ratio, fps, status, progress)
       VALUES
        (?, ?, ?, ?, NULL, '720p', '16:9', 24, 'pending', 0),
        (?, ?, ?, ?, ?, '720p', '16:9', 24, 'completed', 100)`,
      [
        pendingExpId, userA.id, projectIdA, uploadedProjectAssetId,
        readyExpId, userA.id, projectIdA, uploadedProjectAssetId, exportedAssetId
      ]
    );

    // Downloading non-completed export -> 409
    const rPendingDl = await fetch(`${baseUrl}/api/videos/exports/${pendingExpId}/download`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(rPendingDl.status, 409);

    // Cross-user export download -> 404
    const rCrossDl = await fetch(`${baseUrl}/api/videos/exports/${readyExpId}/download`, {
      headers: { Authorization: `Bearer ${tokenB}` }
    });
    assert.equal(rCrossDl.status, 404);

    // Authorized completed export download -> 200 with Content-Disposition attachment & increments downloadCount
    const rReadyDl = await fetch(`${baseUrl}/api/videos/exports/${readyExpId}/download`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(rReadyDl.status, 200);
    assert.equal(rReadyDl.headers.get('content-disposition')?.includes('attachment'), true);
    const bytes = Buffer.from(await rReadyDl.arrayBuffer());
    assert.equal(bytes.length, 8192);

    const rExpGet = await fetch(`${baseUrl}/api/videos/exports/${readyExpId}`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(rExpGet.status, 200);
    const expGetBody = await rExpGet.json();
    assert.equal(expGetBody.exportJob.downloadCount, 1);
  });

  test('5. Deleting project asset and project cleans up DB rows via cascade and storage safely', async () => {
    // Delete standalone asset via project endpoint & confirm deletion
    const rDelAsset = await fetch(
      `${baseUrl}/api/videos/projects/${projectIdA}/assets/${sharedStandaloneAssetId}`,
      { method: 'DELETE', headers: { Authorization: `Bearer ${tokenA}` } }
    );
    assert.equal(rDelAsset.status, 200);

    // Delete full project
    const rDelProj = await fetch(`${baseUrl}/api/videos/projects/${projectIdA}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(rDelProj.status, 200);

    // Verify cascade cleared project, assets, and exports cleanly
    const pool = getPool();
    const [pRows] = await pool.query('SELECT id FROM video_projects WHERE id = ?', [projectIdA]);
    const [aRows] = await pool.query('SELECT id FROM video_assets WHERE project_id = ?', [projectIdA]);
    const [eRows] = await pool.query('SELECT id FROM video_exports WHERE project_id = ?', [projectIdA]);
    assert.equal(pRows.length, 0);
    assert.equal(aRows.length, 0);
    assert.equal(eRows.length, 0);
    assert.equal(fs.existsSync(path.join(VIDEO_UPLOAD_DIR, uploadedStorageKey)), false);
  });

  test('6. MP-05 integration: projectId association, cross-user project rejection, spoofed file block, and gateway error sanitization', async () => {
    // Create a second project for User A to test direct upload with projectId
    const rProj = await fetch(`${baseUrl}/api/videos/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'MP05 Direct Upload Association Project' })
    });
    assert.equal(rProj.status, 201);
    const proj2 = (await rProj.json()).project;

    // Cross-user projectId injection on upload MUST return 404
    const fdCross = new FormData();
    fdCross.append('title', 'Cross User Video');
    fdCross.append('projectId', proj2.id);
    fdCross.append('video', new Blob([createValidMp4Buffer(4096)], { type: 'video/mp4' }), 'cross.mp4');
    const rCrossUpload = await fetch(`${baseUrl}/api/videos/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenB}` },
      body: fdCross
    });
    assert.equal(rCrossUpload.status, 404);

    // Spoofed video file (invalid magic bytes) MUST return 400
    const fdSpoof = new FormData();
    fdSpoof.append('title', 'Spoofed File');
    fdSpoof.append('video', new Blob([Buffer.from('MZ\x90\x00not-really-an-mp4')], { type: 'video/mp4' }), 'evil.mp4');
    const rSpoof = await fetch(`${baseUrl}/api/videos/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: fdSpoof
    });
    assert.equal(rSpoof.status, 400);

    // Direct /api/videos/upload with User A's projectId associates video_assets & auto-activates project
    const fdValid = new FormData();
    fdValid.append('title', 'Associated MP4 Clip');
    fdValid.append('projectId', proj2.id);
    fdValid.append('video', new Blob([createValidMp4Buffer(4096)], { type: 'video/mp4' }), 'associated.mp4');
    const rDirect = await fetch(`${baseUrl}/api/videos/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}` },
      body: fdValid
    });
    assert.equal(rDirect.status, 201);
    const directBody = await rDirect.json();
    assert.equal(directBody.asset.projectId, proj2.id);

    const rDetail = await fetch(`${baseUrl}/api/videos/projects/${proj2.id}`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(rDetail.status, 200);
    const detail = await rDetail.json();
    assert.equal(detail.project.activeAssetId, directBody.asset.id);
    assert.equal(detail.assets.length, 1);

    // Verify Range 206 playback on project-associated upload
    const rRange = await fetch(`${baseUrl}${directBody.asset.streamUrl}`, {
      headers: { Range: 'bytes=0-1023' }
    });
    assert.equal(rRange.status, 206);
    const chunk = Buffer.from(await rRange.arrayBuffer());
    assert.equal(chunk.length, 1024);

    // Gateway unreachable error must return 503 and MUST NOT expose internal host/port or internal key
    const rGw = await fetch(`${baseUrl}/api/videos/generate/text`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${tokenA}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: 'A futuristic neon cityscape at dusk',
        model: 'wan-t2v-1.3b',
        projectId: proj2.id
      })
    });
    assert.equal(rGw.status, 503);
    const gwErr = await rGw.json();
    assert.match(gwErr.error, /unreachable/i);
    assert.equal(gwErr.error.includes('65432'), false);
    assert.equal(gwErr.error.includes('mp04-test-internal-key'), false);

    // Cleanup second project
    const rClean = await fetch(`${baseUrl}/api/videos/projects/${proj2.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(rClean.status, 200);
  });

  test('7. Regression checks on Auth, Charts status, and CRM status', async () => {
    const rHealth = await fetch(`${baseUrl}/api/health`);
    assert.equal(rHealth.status, 200);

    const rCharts = await fetch(`${baseUrl}/api/charts/status`);
    assert.equal(rCharts.status, 200);

    const rCrm = await fetch(`${baseUrl}/api/crm/status`);
    assert.equal(rCrm.status, 200);
  });
});
