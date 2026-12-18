/**
 * One-time migration (user_version 25): the first-boot seed made its support
 * agent, Suha, from the 'general' template before 'support' existed. The boot
 * records it as made from 'support', and touches nothing else.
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

const insertAgent = (id: string, name: string, createdBy: string | null, template: string | null) =>
  raw((db) => db.prepare(
    `INSERT INTO agent_entities (id, server_id, name, created_by, starter_template, system_prompt, created_at, updated_at)
     VALUES (?, 'srv', ?, ?, ?, 'their own words', 0, 0)`,
  ).run(id, name, createdBy, template));
const read = (id: string) =>
  raw((db) => db.prepare('SELECT starter_template, system_prompt FROM agent_entities WHERE id = ?').get(id) as
    { starter_template: string | null; system_prompt: string });
const setUserVersion = (v: number) => raw((db) => db.pragma(`user_version = ${v}`));
const boot = () => { initDb({ path: dbPath }); closeDb(); };

describe('seeded Suha recorded as a support agent (user_version 25)', () => {
  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'support-template-'));
    dbPath = join(tmpDir, 'test.db');
    boot();
  });
  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('records the seeded Suha as support and keeps her prompt', () => {
    insertAgent('suha', 'Suha', 'system', 'general');
    setUserVersion(24);
    boot();
    expect(read('suha')).toEqual({ starter_template: 'support', system_prompt: 'their own words' });
    expect(raw((db) => db.pragma('user_version', { simple: true }))).toBe(LATEST_USER_VERSION);
  });

  it('leaves agents the seed did not make alone', () => {
    insertAgent('member-suha', 'Suha', 'usr_1', 'general');
    insertAgent('renamed', 'Help desk', 'system', 'general');
    insertAgent('coder', 'claude coder', 'system', 'claude-code');
    setUserVersion(24);
    boot();
    expect(read('member-suha').starter_template).toBe('general');
    expect(read('renamed').starter_template).toBe('general');
    expect(read('coder').starter_template).toBe('claude-code');
  });
});
