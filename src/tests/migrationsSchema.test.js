import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { runMigrations } from '../db/migrate.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.resolve(__dirname, '../db/migrations');

describe('TASK-006: Video Studio & Notifications Migrations (018 & 019)', () => {
  it('1. 018_video_studio_schema.sql and 019_notifications_schema.sql exist in top-level migrations/', async () => {
    const files = (await fs.readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();
    assert.ok(files.includes('018_video_studio_schema.sql'));
    assert.ok(files.includes('019_notifications_schema.sql'));
    assert.ok(files.indexOf('018_video_studio_schema.sql') > files.indexOf('017_creator_zero_defaults.sql'));
    assert.ok(files.indexOf('019_notifications_schema.sql') > files.indexOf('018_video_studio_schema.sql'));
  });

  it('2. runMigrations() executes 018 & 019 idempotently on a fresh DB and skips already-applied migrations on rerun', async () => {
    const applied = new Set();
    const executedSql = [];

    const mockPool = {
      async query(sql, params = []) {
        const sqlStr = String(sql);
        if (sqlStr.includes('SELECT name FROM _migrations')) {
          return [Array.from(applied).map((name) => ({ name }))];
        }
        if (sqlStr.includes('INSERT INTO _migrations')) {
          applied.add(params[0]);
          return [{ affectedRows: 1 }];
        }
        if (!sqlStr.includes('CREATE TABLE IF NOT EXISTS _migrations')) {
          executedSql.push(sqlStr);
        }
        return [{ affectedRows: 0 }];
      }
    };

    // First run (fresh DB)
    await runMigrations(mockPool);

    assert.ok(applied.has('018_video_studio_schema.sql'));
    assert.ok(applied.has('019_notifications_schema.sql'));

    const allSql = executedSql.join('\n');
    assert.match(allSql, /CREATE TABLE IF NOT EXISTS video_projects/i);
    assert.match(allSql, /CREATE TABLE IF NOT EXISTS video_assets/i);
    assert.match(allSql, /CREATE TABLE IF NOT EXISTS video_jobs/i);
    assert.match(allSql, /CREATE TABLE IF NOT EXISTS video_exports/i);
    assert.match(allSql, /CREATE TABLE IF NOT EXISTS notifications/i);

    // Second run (idempotent: zero new statements executed)
    const countBeforeSecondRun = executedSql.length;
    await runMigrations(mockPool);
    assert.equal(executedSql.length, countBeforeSecondRun);
  });
});
