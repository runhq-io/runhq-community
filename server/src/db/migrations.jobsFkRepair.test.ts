import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initDb, getDb, closeDb } from './index.js';
import { jobs, jobWorkflows } from './schema.js';

/**
 * Regression coverage for the `job_workflows` → `jobs_old` dangling-FK
 * corruption. An earlier (pre-`legacy_alter_table=ON`) version of the
 * jobs.status CHECK migrations renamed `jobs` → `jobs_old`, which silently
 * rewrote `job_workflows.job_id REFERENCES jobs(id)` to point at `jobs_old`,
 * then dropped `jobs_old`. Every subsequent `forkForJob` INSERT then failed
 * with "no such table: main.jobs_old", so the Graph tab hung forever at
 * "Loading graph…" and no workflow ever ran.
 */
describe('job_workflows jobs_old FK corruption', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'runhq-jobsfk-'));
    dbPath = path.join(dir, 'server.db');
  });

  afterEach(() => {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  });

  /**
   * Faithfully replays the buggy migration against a healthy DB: rename
   * `jobs` → `jobs_old` WITHOUT legacy mode, recreate `jobs`, copy, drop
   * `jobs_old`. Leaves `job_workflows` with a dangling FK exactly as observed
   * in production. Operates on a raw handle so it does not touch the singleton.
   */
  function corruptJobWorkflowsFk(file: string): void {
    const raw = new Database(file);
    try {
      const jobsSql = (raw.prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='jobs'"
      ).get() as { sql: string }).sql;
      // No legacy_alter_table=ON here — this is the bug being reproduced.
      raw.exec('PRAGMA foreign_keys=OFF');
      raw.exec('BEGIN');
      raw.exec('ALTER TABLE jobs RENAME TO jobs_old');
      raw.exec(jobsSql);
      raw.exec('INSERT INTO jobs SELECT * FROM jobs_old');
      raw.exec('DROP TABLE jobs_old');
      raw.exec('COMMIT');
      raw.exec('PRAGMA foreign_keys=ON');
    } finally {
      raw.close();
    }
  }

  function jobWorkflowsDdl(file: string): string {
    const raw = new Database(file, { readonly: true });
    try {
      return (raw.prepare(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='job_workflows'"
      ).get() as { sql: string }).sql;
    } finally {
      raw.close();
    }
  }

  it('reproduces the corruption: rename without legacy mode dangles the FK', () => {
    initDb({ path: dbPath });
    closeDb();

    corruptJobWorkflowsFk(dbPath);

    expect(jobWorkflowsDdl(dbPath)).toContain('jobs_old');

    // Prove the failing behaviour: an INSERT now hits the dropped table.
    const raw = new Database(dbPath);
    raw.exec('PRAGMA foreign_keys=ON');
    raw.prepare(
      "INSERT INTO jobs (id, server_id, project_id, status, created_at, updated_at) VALUES (?,?,?,?,?,?)"
    ).run('job_repro', 'srv', 'proj', 'idle', 1, 1);
    expect(() => {
      raw.prepare(
        'INSERT INTO job_workflows (id, job_id, agent_id, definition, forked_from_version, forked_at, updated_at) VALUES (?,?,?,?,?,?,?)'
      ).run('wf_repro', 'job_repro', null, '{}', 0, 1, 1);
    }).toThrow(/no such table.*jobs_old/);
    raw.close();
  });

  it('repairs a corrupted DB on the next migration run', () => {
    initDb({ path: dbPath });
    closeDb();
    corruptJobWorkflowsFk(dbPath);
    expect(jobWorkflowsDdl(dbPath)).toContain('jobs_old');

    // Re-open through the normal init path → migrateRepairOldJobsFkRefs runs.
    const db = initDb({ path: dbPath });

    // FK target restored; no dangling reference remains.
    expect(jobWorkflowsDdl(dbPath)).not.toContain('jobs_old');

    // The fork INSERT that previously threw now succeeds end-to-end.
    const now = Date.now();
    db.insert(jobs).values({
      id: 'job_fixed', serverId: 'srv', projectId: 'proj', status: 'idle',
      createdAt: now, updatedAt: now,
    }).run();
    expect(() => {
      db.insert(jobWorkflows).values({
        id: 'wf_fixed', jobId: 'job_fixed', agentId: null, definition: '{}',
        forkedFromVersion: 0, forkedAt: now, updatedAt: now,
      }).run();
    }).not.toThrow();
    expect(db.select().from(jobWorkflows).all()).toHaveLength(1);
  });

  it('preserves existing job_workflows rows across the repair', () => {
    const db = initDb({ path: dbPath });
    const now = Date.now();
    db.insert(jobs).values({
      id: 'job_keep', serverId: 'srv', projectId: 'proj', status: 'idle',
      createdAt: now, updatedAt: now,
    }).run();
    db.insert(jobWorkflows).values({
      id: 'wf_keep', jobId: 'job_keep', agentId: null, definition: '{"nodes":[]}',
      forkedFromVersion: 0, forkedAt: now, updatedAt: now,
    }).run();
    closeDb();

    corruptJobWorkflowsFk(dbPath);

    const db2 = initDb({ path: dbPath });
    expect(jobWorkflowsDdl(dbPath)).not.toContain('jobs_old');
    const rows = db2.select().from(jobWorkflows).all();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe('wf_keep');
    expect(rows[0].definition).toBe('{"nodes":[]}');
  });

  it('is idempotent and a no-op on a healthy database', () => {
    initDb({ path: dbPath });
    const healthy = jobWorkflowsDdl(dbPath);
    expect(healthy).not.toContain('jobs_old');
    closeDb();

    // Re-run migrations on the already-healthy DB; DDL must be unchanged.
    initDb({ path: dbPath });
    expect(jobWorkflowsDdl(dbPath)).toBe(healthy);
    expect(existsSync(dbPath)).toBe(true);
  });
});
