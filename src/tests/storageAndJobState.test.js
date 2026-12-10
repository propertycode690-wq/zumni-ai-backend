import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { LocalStorageProvider } from '../services/storage/localStorageProvider.js';
import { S3StorageProvider } from '../services/storage/s3StorageProvider.js';
import { getStorageAdapter } from '../services/storage/storageAdapter.js';

test('024_job_state_and_storage_keys.sql defines image_jobs and storage key columns', async () => {
  const sqlPath = path.resolve(process.cwd(), 'src/db/migrations/024_job_state_and_storage_keys.sql');
  const sql = await fs.readFile(sqlPath, 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS image_jobs/i);
  assert.match(sql, /output_storage_provider/i);
  assert.match(sql, /output_storage_key/i);
});

test('LocalStorageProvider handles upload, read stream, exists, delete, missing file, and path traversal', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'zumni-local-storage-'));
  const local = new LocalStorageProvider({ rootDir: tmpRoot });

  try {
    const uploaded = await local.upload('jobs/test.txt', Buffer.from('hello-storage'));
    assert.equal(uploaded.provider, 'local');
    assert.equal(uploaded.key, 'jobs/test.txt');
    assert.equal(uploaded.url, '/uploads/jobs/test.txt');
    assert.equal(await local.exists('jobs/test.txt'), true);

    const stream = await local.getReadStream('jobs/test.txt');
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    assert.equal(Buffer.concat(chunks).toString('utf8'), 'hello-storage');

    assert.equal(await local.delete('jobs/test.txt'), true);
    assert.equal(await local.exists('jobs/test.txt'), false);
    assert.equal(await local.delete('jobs/missing.txt'), false);

    await assert.rejects(() => local.upload('../escape.txt', Buffer.from('x')), /Path traversal rejected/);
    await assert.rejects(() => local.getReadStream('../../etc/passwd'), /Path traversal rejected/);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});

test('S3StorageProvider fails clearly when unconfigured and works with controlled mock client', async () => {
  assert.throws(
    () => new S3StorageProvider({ bucket: '', accessKeyId: '', secretAccessKey: '' }),
    /S3 storage is not configured/
  );

  const calls = [];
  const mockClient = {
    async putObject(args) { calls.push(['put', args]); },
    async getObjectStream(args) { calls.push(['get', args]); return 'mock-stream'; },
    async headObject(args) { calls.push(['head', args]); return true; },
    async deleteObject(args) { calls.push(['del', args]); return true; },
  };

  const s3 = new S3StorageProvider({ bucket: 'test-bkt', region: 'us-east-1', client: mockClient });
  const up = await s3.upload('media/a.png', Buffer.from('png'));
  assert.equal(up.provider, 's3');
  assert.equal(up.url, 'https://test-bkt.s3.us-east-1.amazonaws.com/media/a.png');
  assert.equal(await s3.exists('media/a.png'), true);
  assert.equal(await s3.getReadStream('media/a.png'), 'mock-stream');
  assert.equal(await s3.delete('media/a.png'), true);
  assert.equal(calls.length, 4);
});

test('getStorageAdapter selects local or fails on unsupported provider', () => {
  const local = getStorageAdapter({ provider: 'local' });
  assert.equal(local.provider, 'local');
  assert.throws(() => getStorageAdapter({ provider: 'gcs' }), /Unsupported STORAGE_PROVIDER/);
});

test('CloudinaryStorageProvider handles upload, url, exists, delete, and explicit getReadStream error', async () => {
  const { CloudinaryStorageProvider } = await import('../services/storage/cloudinaryStorageProvider.js');
  const deleted = [];
  const provider = new CloudinaryStorageProvider({
    folder: 'zunme-ai/test',
    uploadFn: async (filePath, opts) => ({
      publicId: `${opts.folder}/${opts.publicId || 'img1'}`,
      url: 'https://res.cloudinary.com/demo/image/upload/img1.png',
    }),
    deleteFn: async (key) => {
      deleted.push(key);
    },
    isConfiguredFn: () => true,
  });

  const up = await provider.upload('img1.png', '/tmp/img1.png', 'image/png');
  assert.equal(up.provider, 'cloudinary');
  assert.equal(up.key, 'zunme-ai/test/img1.png');
  assert.equal(up.url, 'https://res.cloudinary.com/demo/image/upload/img1.png');
  assert.equal(await provider.exists(up.key), true);
  assert.equal(await provider.delete(up.key), true);
  assert.deepEqual(deleted, ['zunme-ai/test/img1.png']);
  await assert.rejects(() => provider.getReadStream(up.key), /does not support direct filesystem read streams/);
});

test('ImageController.serveFile enforces image_jobs ownership and redirects Cloudinary output_url', async () => {
  const { ImageController } = await import('../controllers/imageController.js');
  const { getPool } = await import('../db/pool.js');
  const pool = getPool();
  const origQuery = pool.query.bind(pool);

  pool.query = async () => [[{
    user_id: 'usr_owner',
    output_storage_provider: 'cloudinary',
    output_storage_key: 'zunme-ai/images/gen_1.png',
    output_url: 'https://res.cloudinary.com/demo/image/upload/gen_1.png',
  }], []];

  try {
    // Cross-user -> 404
    const crossRes = {
      statusCode: 200,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(d) { this.body = d; return this; },
    };
    await ImageController.serveFile({ params: { filename: 'gen_1.png' }, user: { id: 'usr_other', role: 'USER' } }, crossRes);
    assert.equal(crossRes.statusCode, 404);

    // Owner -> 302 redirect to Cloudinary URL
    let redirectedUrl = null;
    let redirectCode = null;
    const ownerRes = {
      redirect(code, url) { redirectCode = code; redirectedUrl = url; },
      status() { return this; },
      json() { return this; },
    };
    await ImageController.serveFile({ params: { filename: 'gen_1.png' }, user: { id: 'usr_owner', role: 'USER' } }, ownerRes);
    assert.equal(redirectCode, 302);
    assert.equal(redirectedUrl, 'https://res.cloudinary.com/demo/image/upload/gen_1.png');
  } finally {
    pool.query = origQuery;
    await pool.end();
  }
});
