import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { migrateLegacyManualTrigger } from './index.js';

function setupDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE agent_workflows (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL UNIQUE,
      version INTEGER NOT NULL DEFAULT 1,
      definition TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE job_workflows (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL UNIQUE,
      agent_id TEXT NOT NULL,
      definition TEXT NOT NULL,
      forked_from_version INTEGER NOT NULL,
      forked_at INTEGER NOT NULL
    );
  `);
  return db;
}

const legacyDef = JSON.stringify({
  nodes: [
    { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'manual' } },
    { id: 'a', type: 'terminal', position: { x: 100, y: 0 }, data: { command: 'echo ok' } },
  ],
  edges: [{ id: 'e', source: 't', target: 'a' }],
});

describe('migrateLegacyManualTrigger', () => {
  it("rewrites manual trigger to job-started in agent_workflows", () => {
    const db = setupDb();
    db.prepare(
      `INSERT INTO agent_workflows (id, agent_id, version, definition, created_at, updated_at)
       VALUES ('aw_1', 'ae_1', 1, ?, 0, 0)`,
    ).run(legacyDef);

    migrateLegacyManualTrigger(db);

    const row = db.prepare('SELECT definition FROM agent_workflows WHERE agent_id = ?').get('ae_1') as { definition: string };
    const def = JSON.parse(row.definition) as { nodes: Array<{ data: { kind: string } }> };
    expect(def.nodes[0].data.kind).toBe('job-started');
  });

  it("rewrites manual trigger to job-started in job_workflows", () => {
    const db = setupDb();
    db.prepare(
      `INSERT INTO job_workflows (id, job_id, agent_id, definition, forked_from_version, forked_at)
       VALUES ('jw_1', 'job_1', 'ae_1', ?, 1, 0)`,
    ).run(legacyDef);

    migrateLegacyManualTrigger(db);

    const row = db.prepare('SELECT definition FROM job_workflows WHERE job_id = ?').get('job_1') as { definition: string };
    const def = JSON.parse(row.definition) as { nodes: Array<{ data: { kind: string } }> };
    expect(def.nodes[0].data.kind).toBe('job-started');
  });

  it('leaves cron and webhook trigger kinds untouched', () => {
    const db = setupDb();
    const cronDef = JSON.stringify({
      nodes: [{ id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { kind: 'cron', schedule: '0 * * * *' } }],
      edges: [],
    });
    db.prepare(
      `INSERT INTO agent_workflows (id, agent_id, version, definition, created_at, updated_at)
       VALUES ('aw_1', 'ae_1', 1, ?, 0, 0)`,
    ).run(cronDef);

    migrateLegacyManualTrigger(db);

    const row = db.prepare('SELECT definition FROM agent_workflows WHERE agent_id = ?').get('ae_1') as { definition: string };
    const def = JSON.parse(row.definition) as { nodes: Array<{ data: { kind: string } }> };
    expect(def.nodes[0].data.kind).toBe('cron');
  });

  it('is idempotent', () => {
    const db = setupDb();
    db.prepare(
      `INSERT INTO agent_workflows (id, agent_id, version, definition, created_at, updated_at)
       VALUES ('aw_1', 'ae_1', 1, ?, 0, 0)`,
    ).run(legacyDef);

    migrateLegacyManualTrigger(db);
    migrateLegacyManualTrigger(db);

    const row = db.prepare('SELECT definition FROM agent_workflows WHERE agent_id = ?').get('ae_1') as { definition: string };
    const def = JSON.parse(row.definition) as { nodes: Array<{ data: { kind: string } }> };
    expect(def.nodes[0].data.kind).toBe('job-started');
  });

  it('skips gracefully when tables do not exist', () => {
    const db = new Database(':memory:');
    expect(() => migrateLegacyManualTrigger(db)).not.toThrow();
  });
});
