import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { migrateArchiveOrphanChatChannels } from './index.js';

/**
 * Raw better-sqlite3 harness for migrateArchiveOrphanChatChannels. A standalone
 * chat channel = type='chat' AND not referenced by any jobs.channel_id. Those
 * must be ARCHIVED (archived_at set to a timestamp), not deleted. Every other
 * channel (job-backing chat, todo, browser, files) must be left untouched.
 */
function setupDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE chat_channels (
      id TEXT PRIMARY KEY,
      server_id TEXT NOT NULL,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'chat',
      project_id TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    );
    CREATE TABLE jobs (
      id TEXT PRIMARY KEY,
      channel_id TEXT
    );
  `);
  return db;
}

const ORPHAN_CHAT = 'ch_orphan_chat';
const ORPHAN_CHAT_NO_PROJ = 'ch_orphan_chat_no_proj';
const JOB_BACKING_CHAT = 'ch_job_backing_chat';
const TODO_CH = 'ch_todo';
const BROWSER_CH = 'ch_browser';
const FILES_CH = 'ch_files';

function insertChannel(db: Database.Database, id: string, type: string, projectId: string | null): void {
  db.prepare(
    `INSERT INTO chat_channels (id, server_id, name, type, project_id, created_at, archived_at)
     VALUES (?, 'srv_test', ?, ?, ?, 1000000, NULL)`,
  ).run(id, id, type, projectId);
}

function seed(db: Database.Database): void {
  // (a) orphan standalone chat channel (no job references it) -> ARCHIVE
  insertChannel(db, ORPHAN_CHAT, 'chat', 'proj_1');
  // server-level standalone chat with NULL projectId -> ALSO archived (per product decision)
  insertChannel(db, ORPHAN_CHAT_NO_PROJ, 'chat', null);
  // (b) chat channel referenced by a job's channel_id -> NOT archived
  insertChannel(db, JOB_BACKING_CHAT, 'chat', null);
  db.prepare(`INSERT INTO jobs (id, channel_id) VALUES ('job_1', ?)`).run(JOB_BACKING_CHAT);
  // (c) todo channel -> NOT archived
  insertChannel(db, TODO_CH, 'todo', 'proj_1');
  // (d) browser + files channels -> NOT archived
  insertChannel(db, BROWSER_CH, 'browser', 'proj_1');
  insertChannel(db, FILES_CH, 'files', 'proj_1');
}

function archivedAt(db: Database.Database, id: string): number | null {
  return (db.prepare('SELECT archived_at FROM chat_channels WHERE id = ?').get(id) as { archived_at: number | null }).archived_at;
}

describe('migrateArchiveOrphanChatChannels', () => {
  it('archives orphan standalone chat channels (incl NULL projectId), leaves everything else untouched', () => {
    const db = setupDb();
    seed(db);

    migrateArchiveOrphanChatChannels(db);

    // (a) orphan chat -> archived
    expect(archivedAt(db, ORPHAN_CHAT)).toBeTypeOf('number');
    expect(archivedAt(db, ORPHAN_CHAT_NO_PROJ)).toBeTypeOf('number');
    // (b) job-backing chat -> NOT archived
    expect(archivedAt(db, JOB_BACKING_CHAT)).toBeNull();
    // (c) todo -> NOT archived
    expect(archivedAt(db, TODO_CH)).toBeNull();
    // (d) browser + files -> NOT archived
    expect(archivedAt(db, BROWSER_CH)).toBeNull();
    expect(archivedAt(db, FILES_CH)).toBeNull();

    // Nothing was deleted — all 6 rows still present.
    expect((db.prepare('SELECT COUNT(*) c FROM chat_channels').get() as { c: number }).c).toBe(6);
  });

  it('is idempotent: a second run does not change already-archived timestamps or touch other rows', () => {
    const db = setupDb();
    seed(db);

    migrateArchiveOrphanChatChannels(db);
    const tsOrphan = archivedAt(db, ORPHAN_CHAT);
    const tsOrphanNoProj = archivedAt(db, ORPHAN_CHAT_NO_PROJ);
    expect(tsOrphan).toBeTypeOf('number');

    migrateArchiveOrphanChatChannels(db);

    // Timestamps unchanged on the already-archived rows.
    expect(archivedAt(db, ORPHAN_CHAT)).toBe(tsOrphan);
    expect(archivedAt(db, ORPHAN_CHAT_NO_PROJ)).toBe(tsOrphanNoProj);
    // Others still null.
    expect(archivedAt(db, JOB_BACKING_CHAT)).toBeNull();
    expect(archivedAt(db, TODO_CH)).toBeNull();
  });

  it('does not throw when archived_at column is absent (older shape) and makes no change', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE chat_channels (
        id TEXT PRIMARY KEY, server_id TEXT NOT NULL, name TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'chat', project_id TEXT, created_at INTEGER NOT NULL
      );
      CREATE TABLE jobs (id TEXT PRIMARY KEY, channel_id TEXT);
    `);
    insertChannelNoArchive(db, ORPHAN_CHAT, 'chat');

    expect(() => migrateArchiveOrphanChatChannels(db)).not.toThrow();
    // Row still present, column still absent.
    expect((db.prepare('SELECT COUNT(*) c FROM chat_channels').get() as { c: number }).c).toBe(1);
  });
});

function insertChannelNoArchive(db: Database.Database, id: string, type: string): void {
  db.prepare(
    `INSERT INTO chat_channels (id, server_id, name, type, project_id, created_at)
     VALUES (?, 'srv_test', ?, ?, NULL, 1000000)`,
  ).run(id, id, type);
}
