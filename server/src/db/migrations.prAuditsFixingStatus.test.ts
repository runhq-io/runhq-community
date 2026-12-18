import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { migratePrAuditsAddFixingStatus } from './index.js';

/**
 * Verifies the pr_audits status-CHECK widening: an old-schema table (CHECK
 * without 'fixing') is rebuilt so it accepts the new 'fixing' state, existing
 * rows survive, and the migration is a no-op / idempotent on an already-widened
 * table or a missing table.
 */
function oldSchemaDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE pr_audits (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      pr_number INTEGER NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'error')),
      verdict TEXT CHECK (verdict IN ('pass', 'fail')),
      summary TEXT,
      issues TEXT,
      error TEXT,
      triggered_by TEXT NOT NULL CHECK (triggered_by IN ('auto', 'manual')),
      job_id TEXT,
      head_ref TEXT,
      model TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX pr_audits_project_pr_idx ON pr_audits(project_id, pr_number);
  `);
  return db;
}

function insertAudit(db: Database.Database, status: string): void {
  db.prepare(
    `INSERT INTO pr_audits (id, project_id, pr_number, status, verdict, summary, issues, triggered_by, created_at, updated_at)
     VALUES ('a1', 'p1', 7, ?, 'fail', 's', '[]', 'manual', 1, 2)`,
  ).run(status);
}

describe('migratePrAuditsAddFixingStatus', () => {
  it('rebuilds an old-schema table so it accepts the "fixing" status', () => {
    const db = oldSchemaDb();
    insertAudit(db, 'completed');

    // The old CHECK rejects 'fixing'.
    expect(() => db.prepare(`UPDATE pr_audits SET status = 'fixing' WHERE id = 'a1'`).run()).toThrow();

    migratePrAuditsAddFixingStatus(db);

    // After the migration the row survives and 'fixing' is now allowed.
    expect((db.prepare(`SELECT status FROM pr_audits WHERE id = 'a1'`).get() as { status: string }).status).toBe('completed');
    expect(() => db.prepare(`UPDATE pr_audits SET status = 'fixing' WHERE id = 'a1'`).run()).not.toThrow();
    expect((db.prepare(`SELECT status FROM pr_audits WHERE id = 'a1'`).get() as { status: string }).status).toBe('fixing');
  });

  it('preserves the unique (project, pr) index after the rebuild', () => {
    const db = oldSchemaDb();
    insertAudit(db, 'completed');
    migratePrAuditsAddFixingStatus(db);
    expect(() =>
      db.prepare(
        `INSERT INTO pr_audits (id, project_id, pr_number, status, triggered_by, created_at, updated_at)
         VALUES ('a2', 'p1', 7, 'running', 'manual', 1, 2)`,
      ).run(),
    ).toThrow(/UNIQUE/);
  });

  it('is idempotent — a second run on an already-widened table is a no-op', () => {
    const db = oldSchemaDb();
    insertAudit(db, 'completed');
    migratePrAuditsAddFixingStatus(db);
    // Second run should not throw and should keep the widened CHECK.
    migratePrAuditsAddFixingStatus(db);
    expect(() => db.prepare(`UPDATE pr_audits SET status = 'fixing' WHERE id = 'a1'`).run()).not.toThrow();
  });

  it('is a no-op when the table does not exist', () => {
    const db = new Database(':memory:');
    expect(() => migratePrAuditsAddFixingStatus(db)).not.toThrow();
  });
});
