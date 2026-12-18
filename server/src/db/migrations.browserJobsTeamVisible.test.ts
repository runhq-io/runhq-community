/**
 * Migration 24: browser jobs are the team's to read. Every job a
 * member started with their browser before then was private to them (`shared_at` null) or shared read-only; from now
 * on all of them are visible to the team: `shared_at` becomes `team_visible_at`, set on every row. Who may ACT on a
 * job does not change (its member alone).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, closeDb, LATEST_USER_VERSION } from './index.js';
import { JobPrivacy } from '../services/privacy/JobPrivacy.js';

let tmpDir: string;
let dbPath: string;

function raw<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const boot = () => { initDb({ path: dbPath }); closeDb(); };

describe('browser jobs become team-visible (user_version 24)', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'browser-jobs-team-visible-'));
    dbPath = join(tmpDir, 'test.db');
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('opens every private job to the team, keeps when a shared one was shared, and keeps who it belongs to', () => {
    boot();
    // As migrations 13, 17 and 22 left it.
    raw((db) => {
      db.exec(`DROP TABLE job_privacy;
        CREATE TABLE job_privacy (job_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL,
          shared_at INTEGER, channel_id TEXT, launch_json TEXT);`);
      db.prepare("INSERT INTO job_privacy (job_id, user_id, reason, created_at, shared_at) VALUES ('private', 'u1', 'browser', 100, NULL)").run();
      db.prepare("INSERT INTO job_privacy (job_id, user_id, reason, created_at, shared_at) VALUES ('shared', 'u1', 'browser', 100, 250)").run();
      db.pragma('user_version = 23');
    });
    boot();
    raw((db) => {
      const columns = (db.prepare('PRAGMA table_info(job_privacy)').all() as { name: string }[]).map((c) => c.name);
      expect(columns).toContain('team_visible_at');
      expect(columns).not.toContain('shared_at');
      const rows = db.prepare('SELECT job_id, user_id, team_visible_at FROM job_privacy ORDER BY job_id').all() as { job_id: string; user_id: string; team_visible_at: number }[];
      expect(rows.map((r) => [r.job_id, r.user_id])).toEqual([['private', 'u1'], ['shared', 'u1']]);
      expect(rows.find((r) => r.job_id === 'shared')!.team_visible_at).toBe(250);
      expect(rows.find((r) => r.job_id === 'private')!.team_visible_at).toBeGreaterThan(100);
      expect(db.pragma('user_version', { simple: true })).toBe(LATEST_USER_VERSION);
      const privacy = new JobPrivacy(db);
      expect([privacy.canSee('u2', 'private'), privacy.canAct('u2', 'private'), privacy.canAct('u1', 'private')]).toEqual([true, false, true]);
    });
  });

  it('a new database makes browser jobs the team\'s from their creation', () => {
    boot();
    raw((db) => {
      const privacy = new JobPrivacy(db);
      privacy.makePrivate('j1', 'u1', 'browser');
      expect(new JobPrivacy(db).canSee('u2', 'j1')).toBe(true);
    });
  });
});
