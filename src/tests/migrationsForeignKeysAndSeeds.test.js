import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';

const MIGRATIONS_DIR = path.resolve('src/db/migrations');

test('Migration 022: exists after 021 and uses IF NOT EXISTS for all FKs and indexes', () => {
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  const idx21 = files.indexOf('021_design_brand_studio_schema.sql');
  const idx22 = files.indexOf('022_foreign_keys_and_indexes.sql');

  assert.ok(idx21 >= 0, '021_design_brand_studio_schema.sql must exist');
  assert.ok(idx22 > idx21, '022_foreign_keys_and_indexes.sql must be ordered after 021');

  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, '022_foreign_keys_and_indexes.sql'), 'utf8');
  const addConstraints = sql.match(/ADD CONSTRAINT\b/gi) || [];
  const addConstraintsSafe = sql.match(/FOREIGN KEY IF NOT EXISTS\b/gi) || [];
  assert.ok(addConstraints.length >= 20, 'Expected at least 20 FK constraints');
  assert.equal(addConstraints.length, addConstraintsSafe.length, 'Every FOREIGN KEY must use IF NOT EXISTS');

  const createIndexes = sql.match(/CREATE INDEX\b/gi) || [];
  const createIndexesSafe = sql.match(/CREATE INDEX IF NOT EXISTS\b/gi) || [];
  assert.ok(createIndexes.length >= 6, 'Expected at least 6 indexes');
  assert.equal(createIndexes.length, createIndexesSafe.length, 'Every CREATE INDEX must use IF NOT EXISTS');
});

test('Migration 007: seeds parent users (usr_creator, usr_2, usr_3) before referencing them', () => {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, '007_seed_platform_data.sql'), 'utf8');
  const usersInsertIdx = sql.indexOf('INSERT IGNORE INTO users');
  assert.ok(usersInsertIdx >= 0, '007 must seed parent users');

  for (const userId of ['usr_creator', 'usr_2', 'usr_3']) {
    const firstRefIdx = sql.indexOf(`'${userId}'`);
    assert.ok(firstRefIdx > usersInsertIdx, `${userId} must be seeded in users before being referenced`);
  }
});
