import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { initDb, getDb, closeDb } from '../../db/index.js';
import { SqliteConversationModeLedger, continuingPermissionMode } from './conversationModes.js';

const ID = 'aaaaaaaa-1111-2222-3333-444444444444';

describe('SqliteConversationModeLedger', () => {
  let sqlite: Database.Database;
  beforeEach(() => {
    // The table comes from the boot schema, not from this test.
    initDb({ path: ':memory:' });
    sqlite = (getDb() as unknown as { $client: Database.Database }).$client;
  });
  afterEach(() => closeDb());

  it('keeps the latest mode per conversation, and forgets it on request', () => {
    const ledger = new SqliteConversationModeLedger(sqlite);
    expect(ledger.get(ID)).toBeNull();
    ledger.record(ID, 'bypassPermissions', 1_000);
    ledger.record(ID, 'default', 2_000);
    expect(ledger.get(ID)).toEqual({ mode: 'default', setAt: 2_000 });
    ledger.forget(ID);
    expect(ledger.get(ID)).toBeNull();
  });
});

describe('continuingPermissionMode', () => {
  const recorded = { mode: 'default', setAt: 2_000 };

  it('continues in the mode RunHQ last ran — a live change the transcript never heard of', () => {
    // bypass on the last prompt (t=1000), switched to "Ask before acting" live
    // at t=2000 with no prompt after: the relaunch must not restore bypass.
    expect(continuingPermissionMode(recorded, { permissionMode: 'bypassPermissions', permissionModeAt: 1_000 })).toBe('default');
  });

  it('a mode recorded on file after that wins — a terminal claude ran it since', () => {
    expect(continuingPermissionMode(recorded, { permissionMode: 'plan', permissionModeAt: 3_000 })).toBe('plan');
  });

  it('an undated mode on file does not outvote a recorded one', () => {
    expect(continuingPermissionMode(recorded, { permissionMode: 'plan', permissionModeAt: null })).toBe('default');
  });

  it('with nothing recorded, the transcript is all there is', () => {
    expect(continuingPermissionMode(null, { permissionMode: 'bypassPermissions', permissionModeAt: 1_000 })).toBe('bypassPermissions');
    expect(continuingPermissionMode(null, null)).toBeNull();
    expect(continuingPermissionMode(recorded, null)).toBe('default');
  });
});
