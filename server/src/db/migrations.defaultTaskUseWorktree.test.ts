/**
 * Migration: server_settings.default_task_use_worktree.
 *
 * The setting is opt-out, so the column has to land on existing databases with
 * a default of 1 — a workspace that has been running since before the setting
 * existed must keep its pre-checked "Run on an isolated branch" behaviour, not
 * silently lose it.
 *
 * Drives the real path: seed a legacy-shaped `server_settings` table into a
 * DB file, then let `initDb()` run the migrations over it.
 */
import { describe, it, expect, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { initDb, closeDb, getDb } from './index.js';
import { ServerSettingsService } from '../services/ServerSettingsService.js';

let dir: string | undefined;

afterEach(() => {
  closeDb();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

/** A server_settings table as it existed before default_task_use_worktree. */
function seedLegacyDb(): string {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runhq-worktree-mig-'));
  const dbPath = path.join(dir, 'legacy.db');
  const raw = new Database(dbPath);
  raw.exec(`
    CREATE TABLE server_settings (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL UNIQUE,
      default_system_prompt TEXT,
      enabled_tool_categories TEXT,
      browser_backend TEXT,
      browser_domain_rules TEXT,
      log_channel_id TEXT,
      default_pinned_chat INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  raw.prepare(
    `INSERT INTO server_settings (id, server_id, default_pinned_chat, created_at, updated_at)
     VALUES ('ss_legacy', 'ws_legacy', 0, 0, 0)`,
  ).run();
  raw.close();
  return dbPath;
}

describe('migration: server_settings.default_task_use_worktree', () => {
  it('adds the column to a pre-existing settings row and defaults it ON', () => {
    const dbPath = seedLegacyDb();

    const raw = new Database(dbPath);
    const before = raw.pragma('table_info(server_settings)') as { name: string }[];
    expect(before.some((c) => c.name === 'default_task_use_worktree')).toBe(false);
    raw.close();

    initDb({ path: dbPath });

    // The legacy row keeps isolated branches on — the setting is opt-out.
    const service = new ServerSettingsService(getDb());
    expect(service.getDefaultTaskUseWorktree('ws_legacy')).toBe(true);
  });

  it('is idempotent — a second init over the migrated DB is a no-op', () => {
    const dbPath = seedLegacyDb();

    initDb({ path: dbPath });
    new ServerSettingsService(getDb()).update('ws_legacy', { defaultTaskUseWorktree: false });
    closeDb();

    initDb({ path: dbPath });

    // The re-run must not re-add the column or reset the owner's choice.
    expect(new ServerSettingsService(getDb()).getDefaultTaskUseWorktree('ws_legacy')).toBe(false);
  });

  it('a fresh database gets the column ON without any migration', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runhq-worktree-fresh-'));
    initDb({ path: path.join(dir, 'fresh.db') });

    expect(new ServerSettingsService(getDb()).getDefaultTaskUseWorktree('ws_new')).toBe(true);
  });
});
