/**
 * One-time migration (user_version 11): settle the tool strips every client
 * used to store on every save.
 *
 * Before 2026-10-23 a layout save — a tab click included — wrote the whole
 * strip, so a project anyone had opened stored that day's defaults (every
 * tool) and kept showing them after the defaults were slimmed to Overview ·
 * Jobs · Preview · Todo · Settings. A strip still in catalog order is such a
 * snapshot and is dropped; one the user dragged into an order of its own is
 * marked `stripArranged` and kept. The decision is unit-tested on the pure
 * function; the boot path is run on rows as they were actually stored.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, closeDb, LATEST_USER_VERSION } from './index.js';
import { TOOL_IDS } from '@runhq/server-protocol';
import { settleStoredStripTabs } from './migrateUntouchedStripTabs.js';

/** A strip a project stored in October: the defaults from before Reports existed. */
const SNAPSHOT_OCT = ['overview', 'jobs', 'preview', 'todo', 'commits', 'files', 'users', 'deploy', 'errors', 'evolve', 'analytics', 'settings'];
/** A September-era snapshot: retired Sales / Support tabs, the old Pull Requests tab, and the briefly-a-tab `chat`. */
const SNAPSHOT_SEPT = ['overview', 'jobs', 'chat', 'preview', 'todo', 'pulls', 'files', 'users', 'sales', 'support', 'deploy', 'evolve', 'settings'];

const layout = (extra: Record<string, unknown>) =>
  JSON.stringify({ openTabs: ['jobs'], activeTab: 'jobs', selection: { kind: 'tab', tab: 'jobs' }, pinnedTabs: ['overview', 'jobs', 'preview'], ...extra });

describe('settleStoredStripTabs', () => {
  it('drops a strip that is a snapshot of the defaults, keeping everything else in the row', () => {
    for (const snapshot of [SNAPSHOT_OCT, SNAPSHOT_SEPT]) {
      const next = JSON.parse(settleStoredStripTabs(layout({ stripTabs: snapshot, pinnedChats: ['ch_1'] }))!);
      expect(next).toEqual({
        openTabs: ['jobs'], activeTab: 'jobs', selection: { kind: 'tab', tab: 'jobs' },
        pinnedTabs: ['overview', 'jobs', 'preview'], pinnedChats: ['ch_1'],
      });
    }
  });

  it('ranks a parked, superseded tool at its own place, not its successor\'s', () => {
    // Every tool in catalog order is the defaults, whichever of them a later tool supersedes.
    expect(JSON.parse(settleStoredStripTabs(layout({ stripTabs: [...TOOL_IDS] }))!).stripTabs).toBeUndefined();
  });

  it('treats a strip that only lost tabs as untouched — it is still in catalog order', () => {
    expect(JSON.parse(settleStoredStripTabs(layout({ stripTabs: ['overview', 'jobs', 'deploy', 'settings'] }))!).stripTabs).toBeUndefined();
  });

  it('marks and keeps a strip the user dragged into an order of its own', () => {
    const dragged = ['jobs', 'overview', 'preview', 'deploy', 'todo'];
    expect(JSON.parse(settleStoredStripTabs(layout({ stripTabs: dragged }))!)).toMatchObject({ stripTabs: dragged, stripArranged: true });
    // A tab added from the library goes LAST, past Settings: that is an arrangement too.
    const added = [...SNAPSHOT_OCT, 'reports'];
    expect(JSON.parse(settleStoredStripTabs(layout({ stripTabs: added }))!)).toMatchObject({ stripTabs: added, stripArranged: true });
  });

  it('leaves a row with no strip, an already-marked strip, or corrupt JSON alone', () => {
    expect(settleStoredStripTabs(layout({}))).toBeNull();
    expect(settleStoredStripTabs(layout({ stripTabs: SNAPSHOT_OCT, stripArranged: true }))).toBeNull();
    expect(settleStoredStripTabs('{not json')).toBeNull();
    expect(settleStoredStripTabs('[]')).toBeNull();
  });
});

let tmpDir: string;
let dbPath: string;

function raw<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}
const insertLayout = (projectId: string, json: string) =>
  raw((db) => db.prepare(
    'INSERT INTO project_tab_layouts (id, server_id, project_id, user_id, layout, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)',
  ).run(`tl_${projectId}`, 's1', projectId, 'u1', json));
const readLayout = (projectId: string) =>
  JSON.parse(raw((db) => (db.prepare('SELECT layout FROM project_tab_layouts WHERE project_id = ?').get(projectId) as { layout: string }).layout));
const setUserVersion = (v: number) => raw((db) => db.pragma(`user_version = ${v}`));
const boot = () => { initDb({ path: dbPath }); closeDb(); };

describe('untouched tool strips, one-time boot migration (user_version 11)', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'strip-tabs-'));
    dbPath = join(tmpDir, 'test.db');
    boot();
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('drops the snapshots and marks the arrangements, through every boot migration', () => {
    insertLayout('untouched', layout({ stripTabs: SNAPSHOT_OCT }));
    insertLayout('dragged', layout({ stripTabs: ['jobs', 'overview', 'deploy'] }));
    setUserVersion(0);
    boot();
    expect('stripTabs' in readLayout('untouched')).toBe(false);
    expect(readLayout('dragged')).toMatchObject({ stripTabs: ['jobs', 'overview', 'deploy'], stripArranged: true });
    expect(raw((db) => db.pragma('user_version', { simple: true }))).toBe(LATEST_USER_VERSION);
  });

  it('runs exactly once: an unmarked strip an older client writes later is not migrated again', () => {
    setUserVersion(10);
    boot();
    insertLayout('later', layout({ stripTabs: SNAPSHOT_OCT }));
    boot();
    expect(readLayout('later').stripTabs).toEqual(SNAPSHOT_OCT);
  });
});
