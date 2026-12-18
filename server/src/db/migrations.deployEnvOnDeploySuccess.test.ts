import { describe, it, expect } from 'vitest';
import Database from 'better-sqlite3';
import { migrateDeployEnvOnDeploySuccess } from './index.js';

/**
 * Raw harness mirroring migrations.projectStartingFolder.test.ts: build an
 * in-memory DB with just the projects table, seed deploy_config JSON, invoke
 * the exported migration, assert on the rewritten JSON.
 */
function setupDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      deploy_config TEXT
    );
  `);
  return db;
}

function seed(db: Database.Database, id: string, config: unknown): void {
  db.prepare(`INSERT INTO projects (id, deploy_config) VALUES (?, ?)`)
    .run(id, config === null ? null : JSON.stringify(config));
}

function readEnvs(db: Database.Database, id: string): Array<Record<string, unknown>> {
  const row = db.prepare(`SELECT deploy_config FROM projects WHERE id = ?`).get(id) as { deploy_config: string };
  return JSON.parse(row.deploy_config).environments;
}

function readRaw(db: Database.Database, id: string): string | null {
  const row = db.prepare(`SELECT deploy_config FROM projects WHERE id = ?`).get(id) as { deploy_config: string | null };
  return row.deploy_config;
}

const ENV = (over: Record<string, unknown>) => ({
  id: 'e1', name: 'prod', branch: 'main', command: 'deploy', ...over,
});

describe('migrateDeployEnvOnDeploySuccess', () => {
  it('maps a legacy `autoUpdateStatus: true` to promote_and_close and drops the dead key', () => {
    const db = setupDb();
    seed(db, 'p1', { environments: [ENV({ autoUpdateStatus: true })] });

    migrateDeployEnvOnDeploySuccess(db);

    const [env] = readEnvs(db, 'p1');
    expect(env.onDeploySuccess).toBe('promote_and_close');
    expect(env).not.toHaveProperty('autoUpdateStatus');
  });

  it('maps a legacy `autoUpdateStatus: false` to none', () => {
    const db = setupDb();
    seed(db, 'p1', { environments: [ENV({ autoUpdateStatus: false })] });

    migrateDeployEnvOnDeploySuccess(db);

    const [env] = readEnvs(db, 'p1');
    expect(env.onDeploySuccess).toBe('none');
    expect(env).not.toHaveProperty('autoUpdateStatus');
  });

  it('treats a missing flag as none', () => {
    const db = setupDb();
    seed(db, 'p1', { environments: [ENV({})] });

    migrateDeployEnvOnDeploySuccess(db);

    expect(readEnvs(db, 'p1')[0].onDeploySuccess).toBe('none');
  });

  it('preserves every other environment field, including color and testCommand', () => {
    const db = setupDb();
    seed(db, 'p1', {
      environments: [ENV({ autoUpdateStatus: true, color: '#22d3ee', testCommand: 'npm test' })],
    });

    migrateDeployEnvOnDeploySuccess(db);

    expect(readEnvs(db, 'p1')[0]).toEqual({
      id: 'e1', name: 'prod', branch: 'main', command: 'deploy',
      color: '#22d3ee', testCommand: 'npm test', onDeploySuccess: 'promote_and_close',
    });
  });

  it('migrates every environment of every project, preserving order', () => {
    const db = setupDb();
    seed(db, 'p1', {
      environments: [
        ENV({ id: 'stg', name: 'staging', autoUpdateStatus: false }),
        ENV({ id: 'prod', name: 'production', autoUpdateStatus: true }),
      ],
    });
    seed(db, 'p2', { environments: [ENV({ id: 'only', autoUpdateStatus: true })] });

    migrateDeployEnvOnDeploySuccess(db);

    expect(readEnvs(db, 'p1').map((e) => [e.id, e.onDeploySuccess])).toEqual([
      ['stg', 'none'],
      ['prod', 'promote_and_close'],
    ]);
    expect(readEnvs(db, 'p2')[0].onDeploySuccess).toBe('promote_and_close');
  });

  it('leaves an already-migrated config byte-for-byte untouched (idempotent)', () => {
    const db = setupDb();
    const config = { environments: [ENV({ onDeploySuccess: 'promote' })] };
    seed(db, 'p1', config);
    const before = readRaw(db, 'p1');

    migrateDeployEnvOnDeploySuccess(db);
    expect(readRaw(db, 'p1')).toBe(before);

    // A second pass over freshly-migrated data is also a no-op.
    migrateDeployEnvOnDeploySuccess(db);
    expect(readRaw(db, 'p1')).toBe(before);
  });

  it('running twice over legacy data converges (idempotent)', () => {
    const db = setupDb();
    seed(db, 'p1', { environments: [ENV({ autoUpdateStatus: true })] });

    migrateDeployEnvOnDeploySuccess(db);
    const once = readRaw(db, 'p1');
    migrateDeployEnvOnDeploySuccess(db);
    expect(readRaw(db, 'p1')).toBe(once);
  });

  it('lets the new field win over a contradicting leftover boolean, and strips it', () => {
    const db = setupDb();
    seed(db, 'p1', { environments: [ENV({ onDeploySuccess: 'promote', autoUpdateStatus: true })] });

    migrateDeployEnvOnDeploySuccess(db);

    const [env] = readEnvs(db, 'p1');
    expect(env.onDeploySuccess).toBe('promote');
    expect(env).not.toHaveProperty('autoUpdateStatus');
  });

  it('rewrites an unrecognized action to the inert none', () => {
    const db = setupDb();
    seed(db, 'p1', { environments: [ENV({ onDeploySuccess: 'PROMOTE' })] });

    migrateDeployEnvOnDeploySuccess(db);

    expect(readEnvs(db, 'p1')[0].onDeploySuccess).toBe('none');
  });

  it('preserves sibling keys on the deploy config object', () => {
    const db = setupDb();
    seed(db, 'p1', { environments: [ENV({ autoUpdateStatus: true })], somethingElse: 42 });

    migrateDeployEnvOnDeploySuccess(db);

    expect(JSON.parse(readRaw(db, 'p1')!).somethingElse).toBe(42);
  });

  it('skips unparseable JSON without throwing, leaving the row as-is', () => {
    const db = setupDb();
    db.prepare(`INSERT INTO projects (id, deploy_config) VALUES (?, ?)`).run('p1', '{not json');
    seed(db, 'p2', { environments: [ENV({ autoUpdateStatus: true })] });

    expect(() => migrateDeployEnvOnDeploySuccess(db)).not.toThrow();

    expect(readRaw(db, 'p1')).toBe('{not json');
    // A poison row must not stop the sweep from migrating healthy ones.
    expect(readEnvs(db, 'p2')[0].onDeploySuccess).toBe('promote_and_close');
  });

  it('ignores null / empty / environment-less configs', () => {
    const db = setupDb();
    seed(db, 'p1', null);
    db.prepare(`INSERT INTO projects (id, deploy_config) VALUES (?, ?)`).run('p2', '');
    seed(db, 'p3', { environments: [] });
    seed(db, 'p4', { notEnvironments: true });

    expect(() => migrateDeployEnvOnDeploySuccess(db)).not.toThrow();
    expect(readRaw(db, 'p1')).toBeNull();
    expect(readRaw(db, 'p2')).toBe('');
    expect(JSON.parse(readRaw(db, 'p3')!).environments).toEqual([]);
  });

  it('is a no-op when the projects table has no deploy_config column', () => {
    const db = new Database(':memory:');
    db.exec(`CREATE TABLE projects (id TEXT PRIMARY KEY);`);
    expect(() => migrateDeployEnvOnDeploySuccess(db)).not.toThrow();
  });

  it('is a no-op when the projects table does not exist', () => {
    const db = new Database(':memory:');
    expect(() => migrateDeployEnvOnDeploySuccess(db)).not.toThrow();
  });
});
