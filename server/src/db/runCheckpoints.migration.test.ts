import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, getDb, closeDb } from './index.js';
import { sql } from 'drizzle-orm';

describe('workflow_run_checkpoints migration', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  it('creates the workflow_run_checkpoints table on init', () => {
    const db = getDb();
    const rows = db.all(
      sql`SELECT name FROM sqlite_master WHERE type='table' AND name='workflow_run_checkpoints'`,
    ) as Array<{ name: string }>;
    expect(rows.length).toBe(1);
  });

  it('has the expected columns', () => {
    const db = getDb();
    const cols = (
      db.all(sql`PRAGMA table_info(workflow_run_checkpoints)`) as Array<{ name: string }>
    )
      .map(c => c.name)
      .sort();
    expect(cols).toEqual(['ctx_json', 'cursor_node_id', 'job_id', 'run_id', 'updated_at'].sort());
  });
});
