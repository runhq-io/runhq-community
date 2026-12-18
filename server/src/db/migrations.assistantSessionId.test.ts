/**
 * Boot-path migration: `chat_channels.assistant_session_id` (the engine's
 * resumable conversation for the room — a claude session id / codex thread
 * id). Databases from before the column gain it on the next boot with every
 * room on "none". And the column has exactly one writer:
 * `ChannelService.rememberAssistantSession`. `create`/`update` take request
 * bodies, and a body that could point a room at another conversation would
 * resume it there — so those ignore the field, whatever a caller puts in.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, closeDb, getDb } from './index.js';
import { ChannelService } from '../services/ChannelService.js';

let tmpDir: string;
let dbPath: string;

function raw<T>(fn: (db: Database.Database) => T): T {
  const db = new Database(dbPath);
  db.pragma('foreign_keys = OFF');
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const columnNames = () =>
  raw((db) => (db.pragma('table_info(chat_channels)') as { name: string }[]).map((c) => c.name));

describe('chat_channels.assistant_session_id', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'chat-channels-assistant-session-migration-'));
    dbPath = join(tmpDir, 'test.db');
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('is added to a legacy chat_channels table, with existing rooms on "none"', () => {
    initDb({ path: dbPath });
    const seeded = new ChannelService(getDb()).create({ name: 'general', serverId: 'ws_1', enabledFeatures: ['chat', 'assistant'] });
    closeDb();
    raw((db) => db.exec('ALTER TABLE chat_channels DROP COLUMN assistant_session_id'));
    expect(columnNames()).not.toContain('assistant_session_id');

    initDb({ path: dbPath });

    expect(columnNames()).toContain('assistant_session_id');
    expect(new ChannelService(getDb()).get(seeded.id)?.assistantSessionId).toBeNull();
  });

  it('is written only by rememberAssistantSession — never from a create or update input', () => {
    initDb({ path: dbPath });
    const channels = new ChannelService(getDb());
    // A body that names a session on create is ignored: the room starts with none.
    const room = channels.create({ name: 'plan', serverId: 'ws_1', enabledFeatures: ['chat', 'assistant'], assistantSessionId: 'hijack' } as any);
    expect(room.assistantSessionId).toBeNull();

    channels.rememberAssistantSession(room.id, 'sess_A');
    expect(channels.get(room.id)?.assistantSessionId).toBe('sess_A');

    // An update body cannot point the room elsewhere, nor clear it.
    expect(channels.update(room.id, { assistantSessionId: 'hijack' } as any)?.assistantSessionId).toBe('sess_A');
    expect(channels.update(room.id, { assistantSessionId: null } as any)?.assistantSessionId).toBe('sess_A');
    // An ordinary update leaves it alone.
    expect(channels.update(room.id, { description: 'x' })?.assistantSessionId).toBe('sess_A');

    channels.rememberAssistantSession(room.id, null);
    expect(channels.get(room.id)?.assistantSessionId).toBeNull();
  });
});
