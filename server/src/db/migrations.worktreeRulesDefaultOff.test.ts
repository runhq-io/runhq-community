import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { migrateWorktreeRulesDefaultOff } from './index.js';

/**
 * Worktree Rules ship OFF by default. Existing projects were defaulted ON by the
 * original ADD COLUMN (DEFAULT 1) rather than by anyone opting in, so a one-time
 * data migration flips them off — but it must run EXACTLY once, or it would
 * re-disable confinement for any project whose owner later enables it.
 */
function setupDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      worktree_rules_enabled INTEGER NOT NULL DEFAULT 1
    );
  `);
  return db;
}

const insert = (db: Database.Database, id: string, enabled: number): void => {
  db.prepare(`INSERT INTO projects (id, name, worktree_rules_enabled) VALUES (?, ?, ?)`).run(id, id, enabled);
};
const enabledOf = (db: Database.Database, id: string): number =>
  (db.prepare(`SELECT worktree_rules_enabled AS e FROM projects WHERE id = ?`).get(id) as { e: number }).e;

describe('migrateWorktreeRulesDefaultOff', () => {
  it('flips pre-existing enabled projects to off', () => {
    const db = setupDb();
    insert(db, 'p1', 1);
    insert(db, 'p2', 1);

    migrateWorktreeRulesDefaultOff(db);

    expect(enabledOf(db, 'p1')).toBe(0);
    expect(enabledOf(db, 'p2')).toBe(0);
  });

  it('does NOT clobber a project the owner enables AFTER the migration ran', () => {
    const db = setupDb();
    insert(db, 'p1', 1);

    migrateWorktreeRulesDefaultOff(db); // first boot — flips p1 off
    expect(enabledOf(db, 'p1')).toBe(0);

    // owner turns confinement back ON from Settings
    db.prepare(`UPDATE projects SET worktree_rules_enabled = 1 WHERE id = 'p1'`).run();

    // subsequent boots must leave that choice alone — the ledger guard is what
    // makes this hold; without it every restart would silently re-disable it.
    migrateWorktreeRulesDefaultOff(db);
    migrateWorktreeRulesDefaultOff(db);

    expect(enabledOf(db, 'p1')).toBe(1);
  });

  it('applies the flip and the ledger write atomically', () => {
    const db = setupDb();
    insert(db, 'p1', 1);

    // Force the ledger INSERT to fail mid-migration by pre-creating the table
    // with a schema the insert can't satisfy (extra NOT NULL column, no default).
    db.exec(`
      CREATE TABLE applied_inline_migrations (
        key TEXT PRIMARY KEY,
        applied_at INTEGER NOT NULL,
        must_be_set TEXT NOT NULL
      );
    `);

    expect(() => migrateWorktreeRulesDefaultOff(db)).toThrow();

    // The UPDATE must have rolled back with the failed ledger write — otherwise
    // we'd be left "flipped but not recorded", and the next boot would re-flip.
    expect(enabledOf(db, 'p1')).toBe(1);
    const n = db
      .prepare(`SELECT COUNT(*) AS n FROM applied_inline_migrations WHERE key = ?`)
      .get('worktree_rules_default_off_2026_07_13') as { n: number };
    expect(n.n).toBe(0);
  });

  it('is idempotent and records itself in the run-once ledger', () => {
    const db = setupDb();
    insert(db, 'p1', 1);

    migrateWorktreeRulesDefaultOff(db);
    migrateWorktreeRulesDefaultOff(db);

    const rows = db
      .prepare(`SELECT COUNT(*) AS n FROM applied_inline_migrations WHERE key = ?`)
      .get('worktree_rules_default_off_2026_07_13') as { n: number };
    expect(rows.n).toBe(1);
    expect(enabledOf(db, 'p1')).toBe(0);
  });
});
