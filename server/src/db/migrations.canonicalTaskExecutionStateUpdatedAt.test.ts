/**
 * One-time data fix migration for `canonical_task_execution_states.updated_at`.
 *
 * The previous `syncCanonicalTaskExecutionState()` implementation rewrote
 * `updated_at` to `Date.now()` on every read. Every row's "last updated"
 * timestamp drifted to "right now," collapsing the Todo list's "Last updated"
 * sort. The migration resets `updated_at = created_at` for every row exactly
 * once per database, gated on `PRAGMA user_version`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, closeDb, getDb, LATEST_USER_VERSION } from './index.js';
import { canonicalTaskExecutionStates } from './schema.js';

let tmpDir: string;
let dbPath: string;

function rawHandle(): Database.Database {
  return new Database(dbPath);
}

function poisonAllUpdatedAt(value: number) {
  const raw = rawHandle();
  raw.prepare('UPDATE canonical_task_execution_states SET updated_at = ?').run(value);
  raw.close();
}

function setUserVersion(version: number) {
  const raw = rawHandle();
  raw.pragma(`user_version = ${version}`);
  raw.close();
}

function getUserVersion(): number {
  const raw = rawHandle();
  const v = raw.pragma('user_version', { simple: true }) as number;
  raw.close();
  return v;
}

describe('canonical_task_execution_states updated_at one-time data fix', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'canonical-task-migration-'));
    dbPath = join(tmpDir, 'test.db');
    initDb({ path: dbPath });
  });

  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('bumps user_version to the latest migration on a fresh database', () => {
    // user_version tracks the highest applied one-time migration; a fresh DB ends
    // at the latest. Asserted against the exported constant, not a literal — this
    // had silently rotted (it still said 3 after v4 and v5 shipped).
    expect(getUserVersion()).toBe(LATEST_USER_VERSION);
  });

  it('resets updated_at to created_at when re-running against a poisoned database', () => {
    const db = getDb();
    const createdAt = 1_000_000;
    const poisoned = Date.now();
    db.insert(canonicalTaskExecutionStates).values([
      {
        todoId: 'todo_a', canonicalTaskId: 'ct_a', serverId: 'srv', projectId: 'p',
        channelId: 'c', assignedAgentId: null, jobId: null, sortOrder: 0, isPinned: 0,
        createdAt, updatedAt: poisoned,
      },
      {
        todoId: 'todo_b', canonicalTaskId: 'ct_b', serverId: 'srv', projectId: 'p',
        channelId: 'c', assignedAgentId: null, jobId: null, sortOrder: 1, isPinned: 0,
        createdAt: createdAt + 5_000, updatedAt: poisoned,
      },
    ]).run();
    closeDb();

    // Roll user_version back so the next initDb runs the data-fix path.
    setUserVersion(0);

    initDb({ path: dbPath });
    const rows = getDb().select().from(canonicalTaskExecutionStates).all();
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.updatedAt).toBe(row.createdAt);
    }
    // Rolling back to 0 re-runs every one-time migration, leaving the DB at the
    // latest version once they have all applied.
    expect(getUserVersion()).toBe(LATEST_USER_VERSION);
  });

  it('does not touch existing rows on the second startup (idempotent)', () => {
    const db = getDb();
    const stableUpdatedAt = 2_222_222_222;
    db.insert(canonicalTaskExecutionStates).values({
      todoId: 'todo_x', canonicalTaskId: 'ct_x', serverId: 'srv', projectId: 'p',
      channelId: 'c', assignedAgentId: null, jobId: null, sortOrder: 0, isPinned: 0,
      createdAt: 1_111_111_111, updatedAt: stableUpdatedAt,
    }).run();
    closeDb();

    // Second startup: user_version is already 1, so the data fix must skip.
    initDb({ path: dbPath });
    const [row] = getDb().select().from(canonicalTaskExecutionStates).all();
    expect(row.updatedAt).toBe(stableUpdatedAt);
  });
});
