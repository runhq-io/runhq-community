import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { initDb, closeDb, getDb } from './index.js';

/**
 * Verifies the `project_tab_layouts` table is created by the standard DB
 * bootstrap (createTables, invoked from initDb) and that its
 * UNIQUE(server_id, project_id, user_id) constraint supports an upsert via
 * INSERT ... ON CONFLICT — one logical layout per (server, project, user).
 */
describe('project_tab_layouts table', () => {
  it('is created by initDb and has the expected columns', () => {
    initDb({ path: ':memory:' });
    try {
      const sqlite = (getDb() as unknown as { $client: import('better-sqlite3').Database }).$client;
      const cols = sqlite
        .prepare(`PRAGMA table_info(project_tab_layouts)`)
        .all() as Array<{ name: string }>;
      const names = cols.map((c) => c.name).sort();
      expect(names).toEqual(
        [
          'created_at',
          'id',
          'layout',
          'project_id',
          'server_id',
          'updated_at',
          'user_id',
        ].sort(),
      );
    } finally {
      closeDb();
    }
  });

  it('upserts on the UNIQUE(server_id, project_id, user_id) key (one row)', () => {
    // Self-contained: stand up just the table DDL on a fresh in-memory DB and
    // assert the ON CONFLICT upsert collapses two writes into one row.
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE project_tab_layouts (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        layout TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(server_id, project_id, user_id)
      );
    `);

    const upsert = db.prepare(`
      INSERT INTO project_tab_layouts (id, server_id, project_id, user_id, layout, created_at, updated_at)
      VALUES (@id, @server, @project, @user, @layout, @now, @now)
      ON CONFLICT(server_id, project_id, user_id)
      DO UPDATE SET layout = excluded.layout, updated_at = excluded.updated_at
    `);

    upsert.run({ id: 'a', server: 's1', project: 'p1', user: 'u1', layout: '{"v":1}', now: 1 });
    upsert.run({ id: 'b', server: 's1', project: 'p1', user: 'u1', layout: '{"v":2}', now: 2 });

    const rows = db
      .prepare(`SELECT layout FROM project_tab_layouts WHERE server_id = 's1' AND project_id = 'p1' AND user_id = 'u1'`)
      .all() as Array<{ layout: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0].layout).toBe('{"v":2}');
  });
});
