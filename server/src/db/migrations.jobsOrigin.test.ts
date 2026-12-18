/**
 * `jobs.origin` — the tool that started a job (a system job), which the Jobs
 * list marks with that tool's icon. A database from before the column gains
 * it on the next boot with every existing job read as a person's own; a job
 * records its origin at creation, and only a tool id the catalog knows.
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

describe('jobs.origin', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'jobs-origin-'));
    dbPath = join(tmpDir, 'test.db');
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('adds origin to a legacy jobs table, reading existing jobs as a person\'s own', () => {
    initDb({ path: dbPath });
    const seeded = new JobService(getDb()).create({ agentId: 'ae_1', projectId: 'p1', name: 'legacy' }, 'ws_1');
    closeDb();
    raw((db) => db.exec('ALTER TABLE jobs DROP COLUMN origin'));
    expect(columnNames()).not.toContain('origin');

    initDb({ path: dbPath });

    expect(columnNames()).toContain('origin');
    expect(new JobService(getDb()).get(seeded.id)?.origin).toBeNull();
  });

  it('records the tool that started a job', () => {
    initDb({ path: dbPath });
    const jobs = new JobService(getDb());
    const job = jobs.create({ agentId: 'ae_1', projectId: 'p1', name: 'Fix the failed deploy', origin: 'deploy' }, 'ws_1', 'u_1');
    expect(jobs.get(job.id)?.origin).toBe('deploy');
    // Who pressed the button is still the person; the origin is which tool's work it is.
    expect(jobs.get(job.id)?.startedByUserId).toBe('u_1');
  });

  it('reads an id the catalog does not know as no origin', () => {
    initDb({ path: dbPath });
    const jobs = new JobService(getDb());
    const job = jobs.create({ agentId: 'ae_1', projectId: 'p1', name: 'x', origin: 'nonsense' as never }, 'ws_1');
    expect(job.origin).toBeNull();
    raw((db) => db.prepare('UPDATE jobs SET origin = ? WHERE id = ?').run('retired-tool', job.id));
    expect(jobs.get(job.id)?.origin).toBeNull();
  });
});
