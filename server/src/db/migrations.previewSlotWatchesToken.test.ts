import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { initDb, closeDb } from './index.js';

/**
 * A short-lived revision of the preview-notifications branch created
 * preview_slot_watches with a NOT NULL `token` column. The schema has since
 * dropped it, so a database created by that revision would reject every
 * watch insert (`NOT NULL constraint failed`) unless boot drops the column.
 */
describe('preview_slot_watches token-column drop', () => {
  it('drops a leftover token column so tokenless inserts work again', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watch-token-mig-'));
    const dbPath = path.join(dir, 'db.sqlite');
    try {
      // Simulate a database created by the intermediate revision: the token
      // table shape, holding a pending watch (which must survive migration).
      const raw = new Database(dbPath);
      raw.exec(`
        CREATE TABLE preview_slot_watches (
          user_id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          job_id TEXT,
          token TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        INSERT INTO preview_slot_watches (user_id, project_id, job_id, token, created_at)
          VALUES ('user_a', 'proj_1', NULL, 'tok', 42);
      `);
      raw.close();

      // Boot: createTables no-ops on the existing table; the migration must
      // drop the column, keep the row, and leave tokenless inserts working.
      initDb({ path: dbPath });
      closeDb();

      const check = new Database(dbPath);
      const cols = check.pragma('table_info(preview_slot_watches)') as { name: string }[];
      expect(cols.some((c) => c.name === 'token')).toBe(false);
      const kept = check.prepare('SELECT user_id FROM preview_slot_watches').all() as { user_id: string }[];
      expect(kept).toEqual([{ user_id: 'user_a' }]);
      check
        .prepare('INSERT INTO preview_slot_watches (user_id, project_id, job_id, created_at) VALUES (?, ?, ?, ?)')
        .run('user_b', 'proj_1', null, 43);
      check.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
