import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';

import { createApp } from '../app.js';
import { VisionController } from '../controllers/visionController.js';
import { AuthService } from '../services/authService.js';
import { config } from '../config/index.js';
import { getPool, closePool } from '../db/pool.js';

const MOCK_USERS = {
  vis_user_a: { id: 'vis_user_a', name: 'User A', email: 'vis_a@test.local', role: 'USER', plan_badge: 'Workspace Member' },
  vis_user_b: { id: 'vis_user_b', name: 'User B', email: 'vis_b@test.local', role: 'USER', plan_badge: 'Workspace Member' },
  vis_admin: { id: 'vis_admin', name: 'Admin', email: 'vis_admin@test.local', role: 'ADMIN', plan_badge: 'Admin' },
  vis_super: { id: 'vis_super', name: 'SuperAdmin', email: 'vis_super@test.local', role: 'SUPER_ADMIN', plan_badge: 'Super Admin' }
};

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function stopServer(server) {
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') {
    server.closeAllConnections();
  }
  await new Promise((resolve) => server.close(() => resolve()));
}

describe('TASK-003: Vision Attachment IDOR Security (POST /api/ai/image/analyze)', () => {
  let pool;
  let originalQuery;
  let originalOllamaBaseUrl;
  let originalReadFile;
  let mainServer;
  let mainBaseUrl;
  let directServer;
  let directBaseUrl;
  let ollamaServer;
  let ollamaBaseUrl;
  let tempDir;
  let userAImagePath;
  let userBImagePath;
  let userAToken;
  let adminToken;
  let superAdminToken;

  let readFileCalls = [];
  let ollamaCallCount = 0;

  before(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zunmi-vision-idor-'));
    const tinyPng = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC',
      'base64'
    );
    userAImagePath = path.join(tempDir, 'user_a_secret.png');
    userBImagePath = path.join(tempDir, 'user_b_private.png');
    await fs.writeFile(userAImagePath, tinyPng);
    await fs.writeFile(userBImagePath, tinyPng);

    // Mock Ollama Vision server
    const startedOllama = await startServer((req, res) => {
      if (req.url === '/api/chat' && req.method === 'POST') {
        ollamaCallCount += 1;
        let raw = '';
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            message: { role: 'assistant', content: 'Mocked vision analysis result.' },
            prompt_eval_count: 10,
            eval_count: 8
          }));
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    ollamaServer = startedOllama.server;
    ollamaBaseUrl = startedOllama.baseUrl;

    originalOllamaBaseUrl = config.ai.ollamaBaseUrl;
    config.ai.ollamaBaseUrl = ollamaBaseUrl;

    // Spy on fs.readFile to prove unauthorized requests never read disk
    originalReadFile = fs.readFile;
    fs.readFile = async (filePath, ...rest) => {
      readFileCalls.push(String(filePath));
      return originalReadFile.call(fs, filePath, ...rest);
    };

    // Mock MySQL pool.query for users + attachments JOIN conversations ownership
    pool = getPool();
    originalQuery = pool.query.bind(pool);
    const attachmentStore = {
      att_user_a: {
        id: 'att_user_a',
        conversation_id: 'conv_a',
        user_id: 'vis_user_a',
        storage_path: userAImagePath,
        mime_type: 'image/png'
      },
      att_user_b: {
        id: 'att_user_b',
        conversation_id: 'conv_b',
        user_id: 'vis_user_b',
        storage_path: userBImagePath,
        mime_type: 'image/png'
      }
    };

    pool.query = async (sql, params = []) => {
      const sqlStr = String(sql);

      if (sqlStr.includes('FROM users WHERE id = ?')) {
        const u = MOCK_USERS[params[0]];
        return [u ? [u] : []];
      }
      if (sqlStr.includes('INSERT IGNORE INTO users')) {
        return [{ affectedRows: 1 }];
      }
      if (sqlStr.includes('FROM attachments a') && sqlStr.includes('JOIN conversations c')) {
        const [attId, reqUserId] = params;
        const row = attachmentStore[attId];
        if (row && row.user_id === reqUserId) {
          return [[row]];
        }
        return [[]];
      }
      if (sqlStr.includes('SELECT * FROM attachments WHERE id = ?')) {
        throw new Error('SECURITY REGRESSION: Unscoped attachments query must not be executed!');
      }
      return [[]];
    };

    userAToken = AuthService.generateToken(MOCK_USERS.vis_user_a);
    adminToken = AuthService.generateToken(MOCK_USERS.vis_admin);
    superAdminToken = AuthService.generateToken(MOCK_USERS.vis_super);

    const startedMain = await startServer(createApp());
    mainServer = startedMain.server;
    mainBaseUrl = startedMain.baseUrl;

    // Direct controller harness to test defense-in-depth guest/missing req.user
    const directApp = express();
    directApp.use(express.json());
    directApp.post('/no-user', VisionController.analyzeImage);
    directApp.post(
      '/guest-user',
      (req, _res, next) => {
        req.user = { id: 'guest_abc', role: 'USER', isGuest: true };
        next();
      },
      VisionController.analyzeImage
    );
    const startedDirect = await startServer(directApp);
    directServer = startedDirect.server;
    directBaseUrl = startedDirect.baseUrl;
  });

  after(async () => {
    config.ai.ollamaBaseUrl = originalOllamaBaseUrl;
    if (originalReadFile) fs.readFile = originalReadFile;
    if (pool && originalQuery) pool.query = originalQuery;
    await stopServer(mainServer);
    await stopServer(directServer);
    await stopServer(ollamaServer);
    await closePool().catch(() => {});
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  beforeEach(() => {
    readFileCalls = [];
    ollamaCallCount = 0;
  });

  it('1. owner can analyze their own attachmentId', async () => {
    const res = await fetch(`${mainBaseUrl}/api/ai/image/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAToken}`
      },
      body: JSON.stringify({ attachmentId: 'att_user_a', prompt: 'Describe this' })
    });
    const data = await res.json();

    assert.equal(res.status, 200);
    assert.equal(data.success, true);
    assert.equal(data.analysis, 'Mocked vision analysis result.');
    assert.equal(ollamaCallCount, 1);
    assert.ok(readFileCalls.includes(userAImagePath));
  });

  it('2. User A cannot analyze User B attachment (404, zero disk read, zero Ollama call)', async () => {
    const res = await fetch(`${mainBaseUrl}/api/ai/image/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAToken}`
      },
      body: JSON.stringify({ attachmentId: 'att_user_b' })
    });
    const data = await res.json();

    assert.equal(res.status, 404);
    assert.equal(data.success, false);
    assert.equal(readFileCalls.length, 0);
    assert.equal(ollamaCallCount, 0);
  });

  it('3. unauthenticated and guest requests return 401 with zero disk/Ollama access', async () => {
    const unauthRes = await fetch(`${mainBaseUrl}/api/ai/image/analyze`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attachmentId: 'att_user_b' })
    });
    assert.equal(unauthRes.status, 401);

    const noUserRes = await fetch(`${directBaseUrl}/no-user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attachmentId: 'att_user_b' })
    });
    assert.equal(noUserRes.status, 401);

    const guestRes = await fetch(`${directBaseUrl}/guest-user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ attachmentId: 'att_user_b' })
    });
    assert.equal(guestRes.status, 401);

    assert.equal(readFileCalls.length, 0);
    assert.equal(ollamaCallCount, 0);
  });

  it('4. invalid attachmentId returns 404 and missing image input returns 400', async () => {
    const invalidRes = await fetch(`${mainBaseUrl}/api/ai/image/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAToken}`
      },
      body: JSON.stringify({ attachmentId: 'att_nonexistent' })
    });
    assert.equal(invalidRes.status, 404);

    const missingRes = await fetch(`${mainBaseUrl}/api/ai/image/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAToken}`
      },
      body: JSON.stringify({ prompt: 'No image here' })
    });
    assert.equal(missingRes.status, 400);

    assert.equal(readFileCalls.length, 0);
    assert.equal(ollamaCallCount, 0);
  });

  it('5. ADMIN and SUPER_ADMIN cannot bypass ownership to access another user attachment (404)', async () => {
    for (const token of [adminToken, superAdminToken]) {
      const res = await fetch(`${mainBaseUrl}/api/ai/image/analyze`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify({ attachmentId: 'att_user_b' })
      });
      const data = await res.json();
      assert.equal(res.status, 404);
      assert.equal(data.success, false);
    }

    assert.equal(readFileCalls.length, 0);
    assert.equal(ollamaCallCount, 0);
  });

  it('6. preserves direct imageBase64 and multipart file upload functionality', async () => {
    // imageBase64
    const b64Res = await fetch(`${mainBaseUrl}/api/ai/image/analyze`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${userAToken}`
      },
      body: JSON.stringify({
        imageBase64: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC'
      })
    });
    const b64Data = await b64Res.json();
    assert.equal(b64Res.status, 200);
    assert.equal(b64Data.success, true);

    // Multipart upload ('image')
    const pngBytes = await originalReadFile(userAImagePath);
    const form = new FormData();
    form.append('image', new Blob([pngBytes], { type: 'image/png' }), 'direct.png');
    form.append('prompt', 'Analyze uploaded file');

    const uploadRes = await fetch(`${mainBaseUrl}/api/ai/image/analyze`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userAToken}` },
      body: form
    });
    const uploadData = await uploadRes.json();
    // Clean up Multer's temporary upload file from uploads/ so test leaves zero artifacts
    for (const f of readFileCalls) {
      if (f !== userAImagePath && f !== userBImagePath) {
        await fs.unlink(f).catch(() => {});
      }
    }
    assert.equal(uploadRes.status, 200);
    assert.equal(uploadData.success, true);
    assert.equal(ollamaCallCount, 2);
  });
});
