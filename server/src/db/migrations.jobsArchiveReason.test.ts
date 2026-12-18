/**
 * Boot-path migration: `jobs.archive_reason` (WHY a job was archived).
 *
 * Every workspace runs migrations on boot, so a database written by a build
 * that predates the column has to gain it there — and the rows already in it,
 * archived by a sweep that had nowhere to say why, must keep reading as
 * archived with no reason recorded rather than breaking the job list.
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

describe('jobs.archive_reason migration', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'jobs-archive-reason-migration-'));
    dbPath = join(tmpDir, 'test.db');
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('adds archive_reason to a legacy jobs table, leaving already-archived rows without one', () => {
    initDb({ path: dbPath });
    const svc = new JobService(getDb());
    const seeded = svc.create({ agentId: 'ae_1', projectId: 'p1', name: 'legacy' }, 'ws_1');
    svc.updateStatus(seeded.id, 'completed');
    svc.archive(seeded.id, {
      kind: 'deploy_promotion',
      environmentId: 'denv_1',
      environmentName: 'production',
      deployId: 'dep_1',
      commitSha: 'abc1234',
      gitBranch: 'ticket-1',
      triggeredByUserId: null,
    });
    closeDb();
    // Emulate a database from before the column existed: the row stays
    // archived, its reason is gone with the column.
    raw((db) => db.exec('ALTER TABLE jobs DROP COLUMN archive_reason'));
    expect(columnNames()).not.toContain('archive_reason');

    initDb({ path: dbPath });

    expect(columnNames()).toContain('archive_reason');
    const after = new JobService(getDb()).get(seeded.id);
    expect(after?.archivedAt, 'the archive itself survives the migration').not.toBeNull();
    expect(after?.archiveReason).toBeNull();
  });

  it('is a no-op on a database that already has the column', () => {
    initDb({ path: dbPath });
    closeDb();
    initDb({ path: dbPath });
    expect(columnNames().filter((n) => n === 'archive_reason')).toHaveLength(1);
  });
});
