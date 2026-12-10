import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.resolve(__dirname, '../db/migrations');

test('TASK-045: ad_campaigns Zero Defaults & Migration Safety Suite', async (t) => {
  await t.test('1. 006_full_platform_schema.sql sets ad_campaigns defaults to 0 / 0.00', () => {
    const sql = fs.readFileSync(path.join(migrationsDir, '006_full_platform_schema.sql'), 'utf8');
    assert.match(sql, /impressions INT DEFAULT 0/);
    assert.match(sql, /clicks INT DEFAULT 0/);
    assert.match(sql, /spend DECIMAL\(10,2\) DEFAULT 0\.00/);
    assert.doesNotMatch(sql, /48200/);
    assert.doesNotMatch(sql, /840\.50/);
  });

  await t.test('2. 020_ad_campaigns_zero_defaults.sql alters only column defaults without UPDATE statements', () => {
    const sql = fs.readFileSync(path.join(migrationsDir, '020_ad_campaigns_zero_defaults.sql'), 'utf8');
    assert.match(sql, /ALTER TABLE ad_campaigns/i);
    assert.match(sql, /impressions INT DEFAULT 0/i);
    assert.match(sql, /clicks INT DEFAULT 0/i);
    assert.match(sql, /spend DECIMAL\(10,2\) DEFAULT 0\.00/i);
    assert.doesNotMatch(sql, /\bUPDATE\b/i);
  });
});
