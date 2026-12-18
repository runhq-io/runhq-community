/**
 * Boot-path migration: `jobs.reopened_from` (the marker that makes reopening a
 * SHIPPED ticket reversible — see services/resumedRoundTicketSync.ts).
 * Databases created before the column existed must gain it on the next boot,
 * with every existing row holding "no reopen outstanding".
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

describe('jobs.reopened_from migration', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'jobs-reopened-from-migration-'));
    dbPath = join(tmpDir, 'test.db');
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('adds reopened_from to a legacy jobs table, with existing rows carrying no marker', () => {
    // Boot once to lay down the current schema, seed a job, then strip the
    // column to emulate a database from before the feature.
    initDb({ path: dbPath });
    const seeded = new JobService(getDb()).create({ agentId: 'ae_1', projectId: 'p1', name: 'legacy' }, 'ws_1');
    closeDb();
    raw((db) => db.exec('ALTER TABLE jobs DROP COLUMN reopened_from'));
    expect(columnNames()).not.toContain('reopened_from');

    initDb({ path: dbPath });

    expect(columnNames()).toContain('reopened_from');
    expect(new JobService(getDb()).getReopenedFrom(seeded.id)).toBeNull();
  });

  it('round-trips a marker through the column and clears it again', () => {
    initDb({ path: dbPath });
    const jobService = new JobService(getDb());
    const job = jobService.create({ agentId: 'ae_1', projectId: 'p1', name: 'resumed' }, 'ws_1');

    const marker = {
      status: 'deployed:denv_9afc8fcfda8d4651' as const,
      branch: 'ticket-e0000028',
      anchorSha: 'c'.repeat(40),
      at: 1_700_000_000_000,
    };
    jobService.setReopenedFrom(job.id, marker);
    expect(jobService.getReopenedFrom(job.id)).toEqual(marker);

    jobService.setReopenedFrom(job.id, null);
    expect(jobService.getReopenedFrom(job.id)).toBeNull();
  });

  it('degrades a hand-mangled marker to null rather than throwing', () => {
    initDb({ path: dbPath });
    const jobService = new JobService(getDb());
    const job = jobService.create({ agentId: 'ae_1', projectId: 'p1', name: 'mangled' }, 'ws_1');
    raw((db) => db.prepare('UPDATE jobs SET reopened_from = ? WHERE id = ?').run('{not json', job.id));

    expect(jobService.getReopenedFrom(job.id)).toBeNull();
  });
});
