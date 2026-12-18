import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { migrateToTypedChannels } from './index.js';

/**
 * Builds a raw better-sqlite3 DB in the OLD pre-migration shape that the
 * projectTabs fold step expects: a `projects` table with a `tabs` column and a
 * `chat_channels` table carrying the preview-related columns. Mirrors the raw
 * harness used by migrations.legacyManualTrigger.test.ts — seed old rows,
 * invoke the exported migration entrypoint, assert.
 *
 * migrateToTypedChannels short-circuits unless chat_channels has `type` and the
 * project FK column, and todos has channel_id, so the schema includes all of
 * those. Step 7 (projectTabs fold) only runs when projects has a `tabs` column.
 */
function setupDb(): Database.Database {
  const db = new Database(':memory:');
  const ddl = `
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      name TEXT NOT NULL,
      preview_url TEXT,
      starting_folder TEXT,
      tabs TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE chat_channels (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      preview_url TEXT,
      enabled_features TEXT,
      is_private INTEGER NOT NULL DEFAULT 0,
      category_id TEXT,
      type TEXT NOT NULL DEFAULT 'chat',
      project_id TEXT,
      agent_config TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_by_name TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER
    );
    CREATE TABLE todos (
      id TEXT PRIMARY KEY,
      project_id TEXT,
      job_id TEXT,
      channel_id TEXT
    );
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      channel_id TEXT
    );
  `;
  db.exec(ddl);
  return db;
}

const PROJECT_ID = 'proj_test_1';
const BROWSER_CH_ID = 'ch_browser_owned';
const ORPHAN_CH_ID = 'ch_browser_orphan';
const TODO_CH_ID = 'ch_todo_owned';
const FILES_CH_ID = 'ch_files_owned';

// P2: legacy project with a non-empty projects.preview_url but NO browser/preview
// channel of its own. Step 3 synthesizes a browser channel for it mid-transaction
// (after the pre-Step-0 snapshot), so the snapshot-based fold gate must NOT
// exclude it or the legacy URL is permanently lost.
const PROJECT2_ID = 'proj_test_2';
const LEGACY_PREVIEW_URL = 'http://legacy.example';

function seed(db: Database.Database): void {
  const now = 1_000_000;
  db.prepare(
    `INSERT INTO projects (id, server_id, name, preview_url, tabs, sort_order, created_at, updated_at)
     VALUES (?, 'srv_test', 'P', NULL, NULL, 0, ?, ?)`,
  ).run(PROJECT_ID, now, now);

  // Browser/preview channel owned by P: previewStartups absent so resolution
  // falls back to previewUrl -> one browser entry.
  db.prepare(
    `INSERT INTO chat_channels
       (id, server_id, name, type, project_id, preview_url, enabled_features, agent_config, is_private, sort_order, created_at, updated_at)
     VALUES (?, 'srv_test', 'browser', 'browser', ?, 'http://localhost:3000', '["chat","preview"]', '{}', 0, 1, ?, ?)`,
  ).run(BROWSER_CH_ID, PROJECT_ID, now, now);

  // Standalone orphan browser channel (project FK NULL) — must be preserved.
  db.prepare(
    `INSERT INTO chat_channels
       (id, server_id, name, type, project_id, preview_url, enabled_features, is_private, sort_order, created_at, updated_at)
     VALUES (?, 'srv_test', 'browser', 'browser', NULL, 'http://orphan.example', '["chat","preview"]', 0, 0, ?, ?)`,
  ).run(ORPHAN_CH_ID, now, now);

  // todo + files channels for P — must be left untouched.
  db.prepare(
    `INSERT INTO chat_channels
       (id, server_id, name, type, project_id, enabled_features, is_private, sort_order, created_at, updated_at)
     VALUES (?, 'srv_test', 'todo', 'todo', ?, '[]', 0, 0, ?, ?)`,
  ).run(TODO_CH_ID, PROJECT_ID, now, now);
  db.prepare(
    `INSERT INTO chat_channels
       (id, server_id, name, type, project_id, enabled_features, is_private, sort_order, created_at, updated_at)
     VALUES (?, 'srv_test', 'files', 'files', ?, '[]', 0, 2, ?, ?)`,
  ).run(FILES_CH_ID, PROJECT_ID, now, now);

  // P2: legacy project carrying a preview_url, with NO browser/preview channel.
  // Step 3 will synthesize a browser channel from this column mid-transaction.
  db.prepare(
    `INSERT INTO projects (id, server_id, name, preview_url, tabs, sort_order, created_at, updated_at)
     VALUES (?, 'srv_test', 'P2', ?, NULL, 1, ?, ?)`,
  ).run(PROJECT2_ID, LEGACY_PREVIEW_URL, now, now);
}

describe('projectTabs migration (Step 7 of migrateToTypedChannels)', () => {
  it('folds owned preview channels into projects.tabs and deletes them; preserves orphan/todo/files; idempotent', () => {
    const db = setupDb();
    seed(db);

    migrateToTypedChannels(db);

    const proj = db.prepare('SELECT tabs FROM projects WHERE id = ?').get(PROJECT_ID) as { tabs: string };
    expect(proj.tabs).toBeTruthy();
    const tabs = JSON.parse(proj.tabs);
    expect(tabs[0]).toEqual({ id: 'folder', type: 'folder' });
    expect(tabs[1]).toEqual({ id: 'activity', type: 'activity' });
    const browserTab = tabs.find((t: { type: string }) => t.type === 'browser');
    expect(browserTab).toBeTruthy();
    expect(browserTab.url).toBe('http://localhost:3000');

    // Folded preview channel deleted.
    expect(
      db.prepare('SELECT COUNT(*) c FROM chat_channels WHERE id = ?').get(BROWSER_CH_ID),
    ).toMatchObject({ c: 0 });
    // Project-less browser channel preserved.
    expect(
      db.prepare('SELECT COUNT(*) c FROM chat_channels WHERE id = ?').get(ORPHAN_CH_ID),
    ).toMatchObject({ c: 1 });
    // todo + files untouched.
    expect(
      db.prepare('SELECT COUNT(*) c FROM chat_channels WHERE id = ?').get(TODO_CH_ID),
    ).toMatchObject({ c: 1 });
    expect(
      db.prepare('SELECT COUNT(*) c FROM chat_channels WHERE id = ?').get(FILES_CH_ID),
    ).toMatchObject({ c: 1 });

    // Idempotent: run again — tabs unchanged, no resurrection of channels.
    const tabsBefore = proj.tabs;
    migrateToTypedChannels(db);
    const projAfter = db.prepare('SELECT tabs FROM projects WHERE id = ?').get(PROJECT_ID) as { tabs: string };
    expect(projAfter.tabs).toBe(tabsBefore);
    expect(
      db.prepare('SELECT COUNT(*) c FROM chat_channels WHERE id = ?').get(BROWSER_CH_ID),
    ).toMatchObject({ c: 0 });
    expect(
      db.prepare('SELECT COUNT(*) c FROM chat_channels WHERE id = ?').get(ORPHAN_CH_ID),
    ).toMatchObject({ c: 1 });
  });

  // Regression: a todo channel that happens
  // to carry a non-empty preview_url was matched by the fold predicate's
  // `preview_url != ''` clause — REGARDLESS of type — then folded into tabs as
  // a browser entry and DELETEd, orphaning hundreds of todos. todo/files
  // channels must never be folded/deleted, even with a preview_url set.
  it('NEVER folds/deletes a todo or files channel that has a non-empty preview_url (regression)', () => {
    const db = setupDb();
    seed(db);

    const TODO_PREVIEW_CH = 'ch_todo_with_preview';
    const FILES_PREVIEW_CH = 'ch_files_with_preview';
    db.prepare(
      `INSERT INTO chat_channels
         (id, server_id, name, type, project_id, preview_url, enabled_features, is_private, sort_order, created_at, updated_at)
       VALUES (?, 'srv_test', 'todo', 'todo', ?, 'http://ws-x.example.com:3000', '[]', 0, 3, 1000000, 1000000)`,
    ).run(TODO_PREVIEW_CH, PROJECT_ID);
    db.prepare(
      `INSERT INTO chat_channels
         (id, server_id, name, type, project_id, preview_url, enabled_features, is_private, sort_order, created_at, updated_at)
       VALUES (?, 'srv_test', 'files', 'files', ?, 'http://ws-x.example.com:3001', '[]', 0, 4, 1000000, 1000000)`,
    ).run(FILES_PREVIEW_CH, PROJECT_ID);
    // 334-todos-style data hanging off the todo channel.
    db.prepare(`INSERT INTO todos (id, project_id, channel_id) VALUES ('td_1', ?, ?)`).run(
      PROJECT_ID,
      TODO_PREVIEW_CH,
    );

    migrateToTypedChannels(db);

    // The todo + files channels MUST survive — never folded, never deleted.
    expect(
      db.prepare('SELECT COUNT(*) c FROM chat_channels WHERE id = ?').get(TODO_PREVIEW_CH),
    ).toMatchObject({ c: 1 });
    expect(
      db.prepare('SELECT COUNT(*) c FROM chat_channels WHERE id = ?').get(FILES_PREVIEW_CH),
    ).toMatchObject({ c: 1 });
    // The todo row still resolves to a live channel (not orphaned).
    const row = db
      .prepare(
        `SELECT COUNT(*) c FROM todos t JOIN chat_channels c ON c.id = t.channel_id WHERE t.id = 'td_1'`,
      )
      .get() as { c: number };
    expect(row.c).toBe(1);
    // And the todo channel was NOT smeared into the project's tab strip.
    const tabs = JSON.parse(
      (db.prepare('SELECT tabs FROM projects WHERE id = ?').get(PROJECT_ID) as { tabs: string }).tabs,
    ) as Array<{ id: string }>;
    expect(tabs.some((t) => String(t.id).includes(TODO_PREVIEW_CH))).toBe(false);
  });

  it('folds the Step-3-synthesized browser channel (from projects.preview_url) into tabs; no leftover channel; idempotent', () => {
    const db = setupDb();
    seed(db);

    migrateToTypedChannels(db);

    // P2 had no preview channel at entry; Step 3 synthesizes one from
    // projects.preview_url. Step 7 must fold that synthesized channel into
    // P2.tabs rather than discarding the legacy URL.
    const p2 = db.prepare('SELECT tabs, preview_url FROM projects WHERE id = ?').get(PROJECT2_ID) as {
      tabs: string;
      preview_url: string | null;
    };
    expect(p2.tabs).toBeTruthy();
    const tabs2 = JSON.parse(p2.tabs);
    expect(tabs2[0]).toEqual({ id: 'folder', type: 'folder' });
    expect(tabs2[1]).toEqual({ id: 'activity', type: 'activity' });
    expect(tabs2).toHaveLength(3);
    expect(tabs2[2].type).toBe('browser');
    expect(tabs2[2].url).toBe(LEGACY_PREVIEW_URL);

    // No leftover browser channel for P2 (the Step-3 channel was folded+deleted).
    expect(
      db
        .prepare(`SELECT COUNT(*) c FROM chat_channels WHERE project_id = ? AND type = 'browser'`)
        .get(PROJECT2_ID),
    ).toMatchObject({ c: 0 });

    // Idempotent: a second run leaves P2.tabs byte-identical.
    const tabs2Before = p2.tabs;
    migrateToTypedChannels(db);
    const p2After = db.prepare('SELECT tabs FROM projects WHERE id = ?').get(PROJECT2_ID) as {
      tabs: string;
    };
    expect(p2After.tabs).toBe(tabs2Before);
    expect(
      db
        .prepare(`SELECT COUNT(*) c FROM chat_channels WHERE project_id = ? AND type = 'browser'`)
        .get(PROJECT2_ID),
    ).toMatchObject({ c: 0 });
  });
});
