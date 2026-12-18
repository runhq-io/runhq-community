/**
 * Boot-path migration: `jobs.unarchived_at` (when a job last came back from
 * the archive — the record that lets an un-archive hold against the
 * deployed-jobs reaper's next tick). Databases created before the column
 * existed must gain it on the next boot, with every existing row reading
 * "never un-archived".
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, closeDb, getDb } from './index.js';
import { JobService } from '../services/JobService.js';

let tmpDir: string;
let dbPath: string;

function raw<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(dbPath);
  db.pragma('foreign_keys = OFF');
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const columnNames = () =>
  raw((db) => (db.pragma('table_info(jobs)') as { name: string }[]).map((c) => c.name));

describe('jobs.unarchived_at migration', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'jobs-unarchived-at-migration-'));
    dbPath = join(tmpDir, 'test.db');
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('adds unarchived_at to a legacy jobs table, with existing rows reading as never un-archived', () => {
    // Boot once to lay down the current schema, seed a job, then strip the
    // column to emulate a database from before the feature.
    initDb({ path: dbPath });
    const seeded = new JobService(getDb()).create({ agentId: 'ae_1', projectId: 'p1', name: 'legacy' }, 'ws_1');
    closeDb();
    raw((db) => db.exec('ALTER TABLE jobs DROP COLUMN unarchived_at'));
    expect(columnNames()).not.toContain('unarchived_at');

    initDb({ path: dbPath });

    expect(columnNames()).toContain('unarchived_at');
    expect(new JobService(getDb()).get(seeded.id)?.unarchivedAt).toBeNull();
  });

  it('is idempotent across boots', () => {
    initDb({ path: dbPath });
    closeDb();
    initDb({ path: dbPath });

    expect(columnNames().filter((c) => c === 'unarchived_at')).toHaveLength(1);
  });
});
