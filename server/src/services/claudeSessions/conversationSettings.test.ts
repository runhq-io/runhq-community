import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, getDb, closeDb } from '../../db/index.js';
import { SqliteConversationSettingsLedger } from './conversationSettings.js';

const ID = 'aaaaaaaa-1111-2222-3333-444444444444';
const OTHER = 'bbbbbbbb-1111-2222-3333-444444444444';

describe('SqliteConversationSettingsLedger', () => {
  let sqlite: Database.Database;
  beforeEach(() => {
    // The table comes from the boot schema, not from this test.
    initDb({ path: ':memory:' });
    sqlite = (getDb() as unknown as { $client: Database.Database }).$client;
  });
  afterEach(() => closeDb());

  it('knows nothing of a conversation nobody chose for', () => {
    expect(new SqliteConversationSettingsLedger(sqlite).get(ID)).toEqual({ model: null, effort: null });
  });

  it('keeps the latest model and effort per conversation, each without clearing the other', () => {
    const ledger = new SqliteConversationSettingsLedger(sqlite);
    ledger.record(ID, { effort: 'high' });
    ledger.record(ID, { model: 'haiku' });
    expect(ledger.get(ID)).toEqual({ model: 'haiku', effort: 'high' });
    ledger.record(ID, { effort: 'xhigh' });
    ledger.record(ID, { model: 'sonnet' });
    expect(ledger.get(ID)).toEqual({ model: 'sonnet', effort: 'xhigh' });
    ledger.record(ID, {});
    expect(ledger.get(ID)).toEqual({ model: 'sonnet', effort: 'xhigh' });
    expect(ledger.get(OTHER)).toEqual({ model: null, effort: null });
  });

  it('reads a level this build does not know as no effort — an unknown --effort kills the CLI at startup', () => {
    sqlite.prepare('INSERT INTO claude_conversation_settings (claude_session_id, model, effort, set_at) VALUES (?, ?, ?, ?)').run(ID, 'haiku', 'ultra', 1);
    expect(new SqliteConversationSettingsLedger(sqlite).get(ID)).toEqual({ model: 'haiku', effort: null });
  });
});

describe('claude_conversation_settings migration', () => {
  let dir: string;
  afterEach(() => {
    closeDb();
    rmSync(dir, { recursive: true, force: true });
  });

  it('carries every recorded effort over from claude_conversation_efforts, then drops that table', () => {
    dir = mkdtempSync(join(tmpdir(), 'conv-settings-'));
    const path = join(dir, 'runhq.db');
    const old = new Database(path);
    old.exec('CREATE TABLE claude_conversation_efforts (claude_session_id TEXT PRIMARY KEY, effort TEXT NOT NULL, set_at INTEGER NOT NULL)');
    old.prepare('INSERT INTO claude_conversation_efforts VALUES (?, ?, ?)').run(ID, 'max', 111);
    old.prepare('INSERT INTO claude_conversation_efforts VALUES (?, ?, ?)').run(OTHER, 'low', 222);
    old.close();

    initDb({ path });
    const sqlite = (getDb() as unknown as { $client: Database.Database }).$client;
    expect(sqlite.prepare('SELECT claude_session_id, model, effort, set_at FROM claude_conversation_settings ORDER BY set_at').all()).toEqual([
      { claude_session_id: ID, model: null, effort: 'max', set_at: 111 },
      { claude_session_id: OTHER, model: null, effort: 'low', set_at: 222 },
    ]);
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='claude_conversation_efforts'").all()).toEqual([]);

    // A second boot finds nothing left to move and changes nothing.
    closeDb();
    initDb({ path });
    const again = (getDb() as unknown as { $client: Database.Database }).$client;
    expect(new SqliteConversationSettingsLedger(again).get(ID)).toEqual({ model: null, effort: 'max' });
  });
});
