/**
 * Migration: server_settings.default_job_agent_id.
 *
 * Existing workspaces get the column NULL — no job agent — so every agent
 * picker stays exactly as it was until the owner chooses one.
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

describe('migration: server_settings.default_job_agent_id', () => {
  it('adds the column to a pre-existing settings row as unset, and keeps a choice across re-inits', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runhq-job-agent-mig-'));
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
        default_task_use_worktree INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    raw.prepare(`INSERT INTO server_settings (id, server_id, created_at, updated_at) VALUES ('ss_legacy', 'ws_legacy', 0, 0)`).run();
    raw.close();

    initDb({ path: dbPath });
    const service = new ServerSettingsService(getDb());
    expect(service.getDefaultJobAgentId('ws_legacy')).toBeNull();
    service.update('ws_legacy', { defaultJobAgentId: 'ae_dev' });
    closeDb();

    initDb({ path: dbPath });
    expect(new ServerSettingsService(getDb()).getDefaultJobAgentId('ws_legacy')).toBe('ae_dev');
  });
});
