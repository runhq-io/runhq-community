/**
 * The Community ticket store's schema: applied once per database through its
 * own ledger keys (never the shared PRAGMA user_version), atomically per step,
 * and alongside the workspace server's real schema.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeDb, initDb } from '../../../db/index.js';
import {
  LOCAL_TASK_STORE_MIGRATIONS,
  appliedLocalTaskStoreMigrations,
  migrateLocalTaskStore,
} from './migrations.js';

const TABLES = [
  'local_tasks', 'local_task_comments', 'local_task_activity', 'local_task_attachments', 'local_task_votes',
  'local_task_search', 'local_deploys', 'local_deploy_tickets', 'local_pr_audit_records', 'local_notifications',
];

function tablesOf(sqlite: Database.Database): string[] {
  return (sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
}

/** The raw handle under the drizzle instance, as server.ts reads it. */
const rawOf = (db: unknown): Database.Database => (db as { $client: Database.Database }).$client;

const open: Database.Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});
function memory(): Database.Database {
  const db = new Database(':memory:');
  open.push(db);
  return db;
}

describe('migrateLocalTaskStore', () => {
  it('creates every table on a fresh database and records each step once', () => {
    const sqlite = memory();
    const keys = LOCAL_TASK_STORE_MIGRATIONS.map((m) => m.key);
    expect(migrateLocalTaskStore(sqlite)).toEqual(keys);
    expect(tablesOf(sqlite)).toEqual(expect.arrayContaining(TABLES));
    expect(appliedLocalTaskStoreMigrations(sqlite)).toEqual(keys);
    expect(sqlite.pragma('user_version', { simple: true })).toBe(0);
  });

  it('is a no-op on a current database', () => {
    const sqlite = memory();
    migrateLocalTaskStore(sqlite);
    expect(migrateLocalTaskStore(sqlite)).toEqual([]);
    expect(appliedLocalTaskStoreMigrations(sqlite)).toHaveLength(LOCAL_TASK_STORE_MIGRATIONS.length);
  });

  it('the full-text index is FTS5 and matches the normalized terms', () => {
    const sqlite = memory();
    migrateLocalTaskStore(sqlite);
    const sql = (sqlite.prepare("SELECT sql FROM sqlite_master WHERE name = 'local_task_search'").get() as { sql: string }).sql;
    expect(sql).toMatch(/fts5/i);
    sqlite.prepare('INSERT INTO local_task_search (rowid, terms) VALUES (?, ?)').run(7, 'login redirect loops');
    expect(sqlite.prepare("SELECT rowid FROM local_task_search WHERE local_task_search MATCH '\"redirect\"'").all()).toEqual([{ rowid: 7 }]);
  });

  it('a failing step leaves neither its tables nor its ledger row, and later steps do not run', () => {
    const sqlite = memory();
    const steps = [
      { key: 'community-tasks/9001-half', up: (db: Database.Database) => { db.exec('CREATE TABLE half_done (x INTEGER)'); throw new Error('boom'); } },
      { key: 'community-tasks/9002-after', up: (db: Database.Database) => db.exec('CREATE TABLE after_step (x INTEGER)') },
    ];
    expect(() => migrateLocalTaskStore(sqlite, steps)).toThrow('boom');
    expect(tablesOf(sqlite)).not.toContain('half_done');
    expect(tablesOf(sqlite)).not.toContain('after_step');
    expect(appliedLocalTaskStoreMigrations(sqlite)).toEqual([]);
  });

  it('a branch-push activity is unique per ticket and branch at the schema level', () => {
    const sqlite = memory();
    migrateLocalTaskStore(sqlite);
    sqlite.prepare("INSERT INTO local_tasks (id, title, created_at, updated_at) VALUES ('t1', 'T', 1, 1)").run();
    const insert = sqlite.prepare(`INSERT INTO local_task_activity (id, task_id, type, created_by_type, metadata, created_at)
      VALUES (?, 't1', 'branch_pushed', 'system', ?, 1)`);
    insert.run('a1', JSON.stringify({ branch: 'fix/login' }));
    expect(() => insert.run('a2', JSON.stringify({ branch: 'fix/login' }))).toThrow(/UNIQUE/);
    insert.run('a3', JSON.stringify({ branch: 'fix/logout' }));
  });
});

describe('beside the workspace server schema', () => {
  it('applies to the real server database, shares its ledger, and survives a reopen', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'community-tasks-'));
    const file = path.join(dir, 'server.db');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const db = initDb({ path: file });
      const sqlite = rawOf(db);
      const serverVersion = sqlite.pragma('user_version', { simple: true });
      const serverLedger = (sqlite.prepare("SELECT key FROM applied_inline_migrations WHERE key NOT LIKE 'community-tasks/%'").all() as unknown[]).length;

      expect(migrateLocalTaskStore(sqlite)).toHaveLength(LOCAL_TASK_STORE_MIGRATIONS.length);
      expect(sqlite.pragma('user_version', { simple: true })).toBe(serverVersion);
      expect((sqlite.prepare("SELECT key FROM applied_inline_migrations WHERE key NOT LIKE 'community-tasks/%'").all() as unknown[]).length).toBe(serverLedger);
      closeDb();

      const reopened = initDb({ path: file });
      expect(migrateLocalTaskStore(rawOf(reopened))).toEqual([]);
      expect(tablesOf(rawOf(reopened))).toEqual(expect.arrayContaining(TABLES));
      closeDb();
    } finally {
      log.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
