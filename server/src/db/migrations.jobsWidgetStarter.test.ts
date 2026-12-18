/**
 * `jobs.started_by_widget_user_{id,name}` — the widget user (not a member) who
 * started a job from their ticket, whom the Jobs list groups it under instead
 * of "System" and the job header names. A database from before the columns
 * gains them on the next boot with existing jobs read as having no widget
 * starter; a member's own job never records one.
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

describe('jobs.started_by_widget_user', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'jobs-widget-starter-'));
    dbPath = join(tmpDir, 'test.db');
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('adds the columns to a legacy jobs table, reading existing jobs as having no widget starter', () => {
    initDb({ path: dbPath });
    const seeded = new JobService(getDb()).create({ agentId: 'ae_1', projectId: 'p1', name: 'legacy' }, 'ws_1');
    closeDb();
    raw((db) => {
      db.exec('ALTER TABLE jobs DROP COLUMN started_by_widget_user_id');
      db.exec('ALTER TABLE jobs DROP COLUMN started_by_widget_user_name');
    });
    expect(columnNames()).not.toContain('started_by_widget_user_id');

    initDb({ path: dbPath });

    expect(columnNames()).toEqual(expect.arrayContaining(['started_by_widget_user_id', 'started_by_widget_user_name']));
    expect(new JobService(getDb()).get(seeded.id)?.startedByWidgetUser).toBeNull();
  });

  it('records the widget user who started a job, and attributes nothing to a member', () => {
    initDb({ path: dbPath });
    const jobs = new JobService(getDb());
    const job = jobs.create({ agentId: 'ae_1', projectId: 'p1', name: 'Navbar logo' }, 'ws_1', null, {
      startedByWidgetUser: { id: 'app:42', name: 'Jane Visitor' },
    });
    const read = jobs.get(job.id)!;
    expect(read.startedByWidgetUser).toEqual({ id: 'app:42', name: 'Jane Visitor' });
    expect(read.startedByUserId).toBeNull();
    expect(read.ownerUserId).toBeNull();
  });

  it('a member starting the job is its starter: no widget starter is recorded', () => {
    initDb({ path: dbPath });
    const jobs = new JobService(getDb());
    const job = jobs.create({ agentId: 'ae_1', projectId: 'p1', name: 'x' }, 'ws_1', 'u_1', {
      startedByWidgetUser: { id: 'app:42', name: 'Jane Visitor' },
    });
    expect(jobs.get(job.id)?.startedByWidgetUser).toBeNull();
    expect(jobs.get(job.id)?.startedByUserId).toBe('u_1');
  });
});
