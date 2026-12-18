/**
 * One-time migration (user_version 29): the agents the first-boot seed made lose
 * their persona names. An owner's own agent, or one they renamed, stays as it is.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { initDb, closeDb, LATEST_USER_VERSION } from './index.js';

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

const insertAgent = (id: string, name: string, createdBy: string, prompt: string | null) =>
  raw((db) => db.prepare(
    `INSERT INTO agent_entities (id, server_id, name, created_by, starter_template, system_prompt, created_at, updated_at)
     VALUES (?, 'srv', ?, ?, 'support', ?, 0, 0)`,
  ).run(id, name, createdBy, prompt));
const read = (id: string) =>
  raw((db) => db.prepare('SELECT name, system_prompt AS prompt FROM agent_entities WHERE id = ?').get(id) as
    { name: string; prompt: string | null });
const boot = () => { initDb({ path: dbPath }); closeDb(); };

describe('seeded agent names (user_version 29)', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'built-in-names-'));
    dbPath = join(tmpDir, 'test.db');
    boot();
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  const migrate = () => {
    raw((db) => db.pragma('user_version = 28'));
    boot();
  };

  it('renames the seed’s own agents and rewords the seeded prompt', () => {
    insertAgent('suha', 'Suha', 'system', 'You are Suha, the friendly support agent for this project.');
    insertAgent('coder', 'claude coder', 'system', null);
    migrate();
    expect(read('suha')).toEqual({ name: 'Support', prompt: 'You are the friendly support agent for this project.' });
    expect(read('coder').name).toBe('Claude Coder');
    expect(raw((db) => db.pragma('user_version', { simple: true }))).toBe(LATEST_USER_VERSION);
  });

  it('keeps a prompt the owner rewrote', () => {
    insertAgent('suha', 'Suha', 'system', 'Answer only in haiku.');
    migrate();
    expect(read('suha')).toEqual({ name: 'Support', prompt: 'Answer only in haiku.' });
  });

  it('leaves agents the seed did not name alone', () => {
    insertAgent('member', 'Suha', 'usr_1', 'You are Suha, the friendly support agent.');
    insertAgent('renamed', 'Help desk', 'system', 'You are Suha, the friendly support agent.');
    migrate();
    expect(read('member').name).toBe('Suha');
    expect(read('renamed')).toEqual({ name: 'Help desk', prompt: 'You are Suha, the friendly support agent.' });
  });
});
