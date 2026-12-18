import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { initDb, getDb, closeDb } from './index.js';

/**
 * Drizzle's BetterSQLite3Database exposes the underlying better-sqlite3
 * handle via `$client`. Cast through unknown to keep the test typed.
 */
function rawSqlite(): Database.Database {
  return (getDb() as unknown as { $client: Database.Database }).$client;
}

/**
 * Helper to run raw DDL/DML on the better-sqlite3 handle. Wraps the call
 * to keep it explicit that this is the better-sqlite3 synchronous API
 * (NOT child_process); inputs in this test file are constants only.
 */
function runSql(sql: string): void {
  rawSqlite().exec(sql);
}

describe('messages table — seq column (control-room M3 migration)', () => {
  beforeEach(() => {
    closeDb();
    initDb({ path: ':memory:' });
  });

  afterEach(() => {
    closeDb();
  });

  it('table_info(messages) reports the seq column', () => {
    const cols = rawSqlite().pragma('table_info(messages)') as { name: string }[];
    expect(cols.map(c => c.name)).toContain('seq');
  });

  it('idx_messages_conv_seq exists', () => {
    const idx = rawSqlite().pragma("index_list('messages')") as { name: string }[];
    expect(idx.map(i => i.name)).toContain('idx_messages_conv_seq');
  });

  it('seq column accepts NULL (legacy rows) and integers', () => {
    runSql(
      "INSERT INTO conversations (id, agent_id, title, created_at) VALUES ('cv_a', NULL, NULL, 0)",
    );
    runSql(
      "INSERT INTO messages (id, conversation_id, role, content, seq, created_at)\n" +
        " VALUES ('m_legacy', 'cv_a', 'user', 'old', NULL, 1),\n" +
        "        ('m_new',    'cv_a', 'user', 'new', 1, 2)",
    );
    const rows = rawSqlite()
      .prepare('SELECT id, seq FROM messages WHERE conversation_id = ?')
      .all('cv_a') as { id: string; seq: number | null }[];
    expect(rows).toHaveLength(2);
    expect(rows.find(r => r.id === 'm_legacy')!.seq).toBeNull();
    expect(rows.find(r => r.id === 'm_new')!.seq).toBe(1);
  });
});
