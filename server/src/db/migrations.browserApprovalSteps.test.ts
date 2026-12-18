/**
 * Migration 16: a job's browser steps also keep 'approval' (an action the member's browser helper held for their OK). The table v13
 * made only allowed call / ask / note, and SQLite cannot change a CHECK in place: it is made again, rows kept.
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
const insert = (db: Database.Database, kind: string) =>
  db.prepare("INSERT INTO job_browser_steps (job_id, at, kind, tool, summary, status) VALUES ('j1', 1, ?, NULL, 'x', 'running')").run(kind);

describe('job browser steps keep approvals (user_version 16)', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'browser-approval-steps-'));
    dbPath = join(tmpDir, 'test.db');
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('a database made before keeps its steps and their ids, and takes approval steps after', () => {
    boot();
    // As v13 made it.
    raw((db) => {
      db.exec(`DROP TABLE job_browser_steps;
        CREATE TABLE job_browser_steps (id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, at INTEGER NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('call', 'ask', 'note')), tool TEXT, summary TEXT NOT NULL, url TEXT, error TEXT,
          status TEXT NOT NULL CHECK (status IN ('running', 'done', 'error')), image TEXT);`);
      db.prepare("INSERT INTO job_browser_steps (job_id, at, kind, tool, summary, url, error, status, image) VALUES ('j1', 5, 'call', 'navigate', 'Opened github.com', 'github.com', NULL, 'done', 'jpeg')").run();
      expect(() => insert(db, 'approval')).toThrow(/CHECK/);
      db.pragma('user_version = 15');
    });
    boot();
    raw((db) => {
      expect(db.prepare('SELECT * FROM job_browser_steps').all()).toEqual([
        { id: 1, job_id: 'j1', at: 5, kind: 'call', tool: 'navigate', summary: 'Opened github.com', url: 'github.com', error: null, status: 'done', image: 'jpeg' },
      ]);
      // Ids go on from where they were (AUTOINCREMENT's sequence came along).
      expect(Number(insert(db, 'approval').lastInsertRowid)).toBe(2);
      expect(() => insert(db, 'nonsense')).toThrow(/CHECK/);
      expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_job_browser_steps_job'").get()).toBeTruthy();
      expect(db.pragma('user_version', { simple: true })).toBe(LATEST_USER_VERSION);
    });
  });

  it('a new database takes approval steps', () => {
    boot();
    raw((db) => expect(() => insert(db, 'approval')).not.toThrow());
  });
});
