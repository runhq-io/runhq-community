/**
 * Migration 28: @everyone may see everyone's jobs (`view_jobs`).
 *
 * Opening a teammate's job used to take `view_agent`, which @everyone lacks, so a
 * member saw every job's row in the list and a blank pane when they opened one.
 * Team jobs are the team's to read: every existing
 * @everyone role is switched on, and a role that already says something about
 * `view_jobs` keeps what it says.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, closeDb, LATEST_USER_VERSION } from './index.js';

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
const insertRole = (db: Database.Database, id: string, isEveryone: boolean, permissions: Record<string, boolean>) =>
  db.prepare('INSERT INTO server_roles (id, server_id, name, color, position, permissions, is_everyone, created_at, updated_at) VALUES (?, ?, ?, NULL, 0, ?, ?, 1, 1)')
    .run(id, 's1', id, JSON.stringify(permissions), isEveryone ? 1 : 0);
const permissionsOf = (db: Database.Database, id: string) =>
  JSON.parse((db.prepare('SELECT permissions FROM server_roles WHERE id = ?').get(id) as { permissions: string }).permissions);

describe("@everyone sees everyone's jobs (user_version 28)", () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'everyone-sees-jobs-'));
    dbPath = join(tmpDir, 'test.db');
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('switches @everyone on, leaves other roles alone, and keeps a role that already decided', () => {
    boot();
    raw((db) => {
      insertRole(db, 'everyone', true, { view_channel: true, send_messages: true, view_agent: false });
      insertRole(db, 'decided', true, { view_channel: true, view_jobs: false });
      insertRole(db, 'staff', false, { manage_todos: true });
      db.pragma('user_version = 27');
    });
    boot();
    raw((db) => {
      expect(db.pragma('user_version', { simple: true })).toBe(LATEST_USER_VERSION);
      expect(permissionsOf(db, 'everyone')).toEqual({ view_channel: true, send_messages: true, view_agent: false, view_jobs: true });
      expect(permissionsOf(db, 'decided').view_jobs).toBe(false);
      expect(permissionsOf(db, 'staff')).toEqual({ manage_todos: true });
    });
  });
});
