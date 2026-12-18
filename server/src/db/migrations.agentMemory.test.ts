import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from './index.js';
import { sql } from 'drizzle-orm';

describe('agent_memory migration', () => {
  beforeEach(() => { closeDb(); initDb({ path: ':memory:' }); });
  afterEach(() => { closeDb(); });

  it('creates agent_memory with the expected columns and composite PK', () => {
    const db = getDb();
    const cols = db.all(sql`PRAGMA table_info(agent_memory)`) as Array<{ name: string; pk: number }>;
    const names = cols.map(c => c.name).sort();
    expect(names).toEqual(['agent_id', 'created_at', 'key', 'namespace', 'updated_at', 'value', 'written_by_run_id'].sort());
    // composite PK across agent_id, namespace, key
    const pkCols = cols.filter(c => c.pk > 0).map(c => c.name).sort();
    expect(pkCols).toEqual(['agent_id', 'key', 'namespace'].sort());
  });
});
