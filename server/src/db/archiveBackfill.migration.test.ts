/**
 * Verifies the one-time rest-anchor (closed_at) backfill migration that clears
 * the legacy "idle for a month and still polluting the sidebar" jobs — those
 * that came to rest as `idle` before the lifecycle started stamping closed_at.
 *
 * The migration is guarded by PRAGMA user_version so it runs exactly once. We
 * exercise the REAL migration by seeding a pre-migration database (an idle job
 * with no anchor, user_version rewound below the migration's version) and then
 * re-running initDb(), which invokes runMigrations().
 */

import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { initDb, closeDb, getDb } from './index.js';
import { JobService } from '../services/JobService.js';
import { jobs } from './schema.js';

const SERVER_ID = 'ws_backfill_test';

let seq = 0;
function tempDbPath(): string {
  seq += 1;
  return join(tmpdir(), `runhq-archive-backfill-${process.pid}-${seq}.db`);
}

/** Rewind user_version so the one-time backfill runs again on the next init. */
function rewindMigrationVersion(path: string, version: number): void {
  const raw = new Database(path);
  raw.pragma(`user_version = ${version}`);
  raw.close();
}

describe('rest-anchor (closed_at) backfill migration', () => {
  const created: string[] = [];

  afterEach(() => {
    closeDb();
    for (const p of created) {
      for (const suffix of ['', '-wal', '-shm']) {
        if (existsSync(p + suffix)) unlinkSync(p + suffix);
      }
    }
    created.length = 0;
  });

  it('stamps closed_at = last_seen for a legacy idle job that has no anchor', () => {
    const path = tempDbPath();
    created.push(path);

    // Seed: an idle job whose last real activity was at t=5000 but which never
    // got a rest-anchor (the pre-fix bug).
    initDb({ path });
    const job = new JobService(getDb()).create(
      { agentId: 'ae_1', projectId: 'p1', todoId: 'todo_1', name: 'Legacy idle job' },
      SERVER_ID,
    );
    getDb().update(jobs).set({ lastSeen: 5000, closedAt: null }).where(eq(jobs.id, job.id)).run();
    closeDb();
    rewindMigrationVersion(path, 1); // pretend the backfill has not run yet

    // Re-init runs the one-time migration.
    initDb({ path });

    expect(new JobService(getDb()).get(job.id)?.closedAt).toBe(5000);
  });

  it('leaves an idle job that already has an anchor untouched', () => {
    const path = tempDbPath();
    created.push(path);

    initDb({ path });
    const job = new JobService(getDb()).create(
      { agentId: 'ae_1', projectId: 'p1', todoId: 'todo_1', name: 'Already anchored' },
      SERVER_ID,
    );
    getDb().update(jobs).set({ lastSeen: 5000, closedAt: 1234 }).where(eq(jobs.id, job.id)).run();
    closeDb();
    rewindMigrationVersion(path, 1);

    initDb({ path });

    expect(new JobService(getDb()).get(job.id)?.closedAt).toBe(1234);
  });

  it('does not re-stamp a job that becomes anchorless AFTER the migration has run (one-time)', () => {
    const path = tempDbPath();
    created.push(path);

    // A fresh DB has the migration applied during the first init (user_version
    // advanced past it). A job created/left anchorless afterwards must NOT be
    // swept by a later init — the backfill only heals legacy data.
    initDb({ path });
    const job = new JobService(getDb()).create(
      { agentId: 'ae_1', projectId: 'p1', todoId: 'todo_1', name: 'Post-migration job' },
      SERVER_ID,
    );
    getDb().update(jobs).set({ lastSeen: 5000, closedAt: null }).where(eq(jobs.id, job.id)).run();
    closeDb();

    initDb({ path }); // user_version already past the backfill — it must not run again

    expect(new JobService(getDb()).get(job.id)?.closedAt).toBeNull();
  });
});
