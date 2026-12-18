/**
 * Boot-path migration: `chat_channels.assistant_agent_id` (which of the
 * server's agents an agent chat runs on; null = no choice, the server's
 * default agent). Databases created before the column existed must gain it
 * on the next boot, with every existing room left on "no choice".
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

describe('chat_channels.assistant_agent_id migration', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'chat-channels-assistant-agent-migration-'));
    dbPath = join(tmpDir, 'test.db');
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('adds assistant_agent_id to a legacy chat_channels table and leaves existing rooms on "no choice"', () => {
    // Boot once to lay down the current schema, seed a room, then strip the
    // column to emulate a database from before the per-chat agent choice.
    initDb({ path: dbPath });
    const seeded = new ChannelService(getDb()).create({ name: 'general', serverId: 'ws_1', enabledFeatures: ['chat', 'assistant'] });
    closeDb();
    raw((db) => db.exec('ALTER TABLE chat_channels DROP COLUMN assistant_agent_id'));
    expect(columnNames()).not.toContain('assistant_agent_id');

    initDb({ path: dbPath });

    expect(columnNames()).toContain('assistant_agent_id');
    expect(new ChannelService(getDb()).get(seeded.id)?.assistantAgentId).toBeNull();
  });

  it('persists the choice once the column exists', () => {
    initDb({ path: dbPath });
    const channels = new ChannelService(getDb());
    const room = channels.create({ name: 'plan', serverId: 'ws_1', enabledFeatures: ['chat', 'assistant'], assistantAgentId: 'ae_1' });
    expect(room.assistantAgentId).toBe('ae_1');
    expect(channels.update(room.id, { assistantAgentId: null })?.assistantAgentId).toBeNull();
    expect(channels.update(room.id, { assistantAgentId: 'ae_2' })?.assistantAgentId).toBe('ae_2');
    // An update that says nothing about the agent leaves it alone.
    expect(channels.update(room.id, { description: 'x' })?.assistantAgentId).toBe('ae_2');
  });
});
