/**
 * Regression: the reviewed/merged status-vocabulary migration removes
 * `'needs_review'` from the todos CHECK constraint — which re-armed the older
 * migrateAddNeedsReviewStatus (guard: "CHECK lacks 'needs_review'") on every
 * subsequent boot. That old migration rebuilds todos with a hardcoded 2025-era
 * column list, silently destroying canonical_task_id, type/schedule/timezone,
 * is_pinned, is_published and resetting visibility to 'private' — then the
 * reviewed/merged migration stripped 'needs_review' again, looping forever.
 * Symptom in boot/preflight logs:
 *   [DB] Failed to backfill canonical_task_execution_states: SqliteError:
 *   no such column: canonical_task_id
 *
 * Also covers: the auto_archive_jobs backfill used to query
 * chat_channels.todo_config before the migration that adds that column runs,
 * warning "no such column: todo_config" on every fresh DB.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, closeDb } from './index.js';

let tmpDir: string;
let dbPath: string;

function boot(): void {
  initDb({ path: dbPath });
  closeDb();
}

function todosSchema(): { cols: string[]; createSql: string } {
  const raw = new Database(dbPath);
  const cols = (raw.pragma('table_info(todos)') as { name: string }[]).map(c => c.name);
  const { sql } = raw
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='todos'")
    .get() as { sql: string };
  raw.close();
  return { cols, createSql: sql };
}

describe('todos schema reaches a steady state across boots', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'todo-vocab-steady-state-'));
    dbPath = join(tmpDir, 'test.db');
  });

  afterEach(() => {
    closeDb();
    vi.restoreAllMocks();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('re-booting an initialized DB never rebuilds todos or drops its columns', () => {
    boot();
    const after1 = todosSchema();
    // Sanity: the fresh schema carries the modern columns.
    for (const col of ['canonical_task_id', 'type', 'schedule', 'timezone', 'is_pinned', 'is_published']) {
      expect(after1.cols).toContain(col);
    }

    // Seed a row exercising every column the hardcoded rebuild used to drop.
    {
      const raw = new Database(dbPath);
      raw.pragma('foreign_keys = OFF');
      raw.prepare(
        `INSERT INTO todos (id, server_id, canonical_task_id, visibility, project_id, title, status, type, schedule, timezone, is_pinned, created_at, updated_at)
         VALUES ('todo_1', 'srv_1', 'ct_123', 'public', 'proj_1', 'scheduled task', 'pending', 'scheduled', '0 9 * * *', 'America/New_York', 1, 1, 1)`,
      ).run();
      raw.close();
    }

    boot();
    boot();

    const after3 = todosSchema();
    expect(after3.cols).toEqual(after1.cols);
    expect(after3.createSql).toBe(after1.createSql);
    // The retired vocabulary must not have been re-added by the old migration.
    expect(after3.createSql).not.toContain("'needs_review'");

    const raw = new Database(dbPath);
    const row = raw
      .prepare(
        'SELECT canonical_task_id, visibility, type, schedule, timezone, is_pinned FROM todos WHERE id = ?',
      )
      .get('todo_1') as Record<string, unknown>;
    raw.close();
    expect(row).toEqual({
      canonical_task_id: 'ct_123',
      visibility: 'public',
      type: 'scheduled',
      schedule: '0 9 * * *',
      timezone: 'America/New_York',
      is_pinned: 1,
    });
  });

  it('re-boots run the canonical_task_execution_states backfill without error', () => {
    // The destructive rebuild happened at the END of boot 2, so the backfill
    // first failed on boot 3 — spy there.
    boot();
    boot();
    const warn = vi.spyOn(console, 'warn');
    boot();
    const backfillFailures = warn.mock.calls.filter(args =>
      String(args[0]).includes('Failed to backfill canonical_task_execution_states'),
    );
    expect(backfillFailures).toEqual([]);
  });

  it('a fresh DB boots without the auto_archive_jobs todo_config warning', () => {
    const warn = vi.spyOn(console, 'warn');
    boot();
    const skipped = warn.mock.calls.filter(args =>
      String(args[0]).includes('auto_archive_jobs backfill skipped'),
    );
    expect(skipped).toEqual([]);
  });
});
