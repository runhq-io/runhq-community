import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Database } from 'better-sqlite3';
import type { DeployEnvironment } from '@runhq/server-protocol';
import { initDb, closeDb, getDb } from '../../db/index.js';
import { DeployEnvironmentChangeLog } from './DeployEnvironmentChangeLog.js';

// The audit trail of deploy environments, on the real migrated schema: a save
// is diffed against what was stored before it, one record per environment it
// added, changed or removed, read back newest first with the person's name.

const staging: DeployEnvironment = {
  id: 'env-1', name: 'staging', branch: 'develop', command: 'bash scripts/deploy.sh staging',
  testCommand: 'pnpm install --frozen-lockfile; pnpm test', onDeploySuccess: 'promote', color: '#22d3ee',
};
const production: DeployEnvironment = {
  id: 'env-2', name: 'production', branch: '', command: 'bash scripts/deploy.sh production', testCommand: 'bash scripts/deploy-test.sh',
  onDeploySuccess: 'promote_and_close', url: 'https://example.com',
};

let now = 1_000;
let log: DeployEnvironmentChangeLog;

beforeEach(() => {
  initDb({ path: ':memory:' });
  const sqlite = (getDb() as unknown as { $client: Database }).$client;
  now = 1_000;
  log = new DeployEnvironmentChangeLog(sqlite, (id) => ({ u1: 'Ada' } as Record<string, string>)[id] ?? null, () => now);
});
afterEach(() => closeDb());

describe('DeployEnvironmentChangeLog', () => {
  it('records only the fields a save moved, with who made it, and reads them back newest first', () => {
    const first = log.recordSave('p1', [staging, production], [{ ...staging, testCommand: 'bash scripts/deploy-test.sh' }, production], {
      source: 'job', userId: 'u1', jobId: 'job-7',
    });
    expect(first).toEqual([{
      id: expect.stringMatching(/^dchg_/), projectId: 'p1', environmentId: 'env-1', environmentName: 'staging', kind: 'changed',
      changes: [{ field: 'testCommand', before: 'pnpm install --frozen-lockfile; pnpm test', after: 'bash scripts/deploy-test.sh' }],
      source: 'job', userId: 'u1', userName: 'Ada', jobId: 'job-7', at: 1_000,
    }]);

    now = 2_000;
    log.recordSave('p1', [{ ...staging, testCommand: 'bash scripts/deploy-test.sh' }], [{ ...staging, url: 'https://staging.example.com' }], {
      source: 'person', userId: 'u2',
    });
    const history = log.listForEnvironment('p1', 'env-1');
    expect(history.map((c) => [c.at, c.source, c.userName, c.changes.map((f) => f.field)])).toEqual([
      [2_000, 'person', null, ['testCommand', 'url']],
      [1_000, 'job', 'Ada', ['testCommand']],
    ]);
    // Another project's environment of the same id is not this one's.
    expect(log.listForEnvironment('p2', 'env-1')).toEqual([]);
  });

  it('lists every field of an added or removed environment, and records nothing for a save that moved no field', () => {
    const added = log.recordSave('p1', [staging], [staging, production], { source: 'assistant', userId: 'u1' });
    expect(added).toHaveLength(1);
    expect(added[0]).toMatchObject({ environmentId: 'env-2', kind: 'added' });
    expect(added[0].changes).toEqual([
      { field: 'name', before: null, after: 'production' },
      { field: 'command', before: null, after: 'bash scripts/deploy.sh production' },
      { field: 'testCommand', before: null, after: 'bash scripts/deploy-test.sh' },
      { field: 'url', before: null, after: 'https://example.com' },
      { field: 'onDeploySuccess', before: null, after: 'promote_and_close' },
    ]);

    // A reorder moves no field.
    expect(log.recordSave('p1', [staging, production], [production, staging], { source: 'person', userId: 'u1' })).toEqual([]);

    const removed = log.recordSave('p1', [staging, production], [production], { source: 'person', userId: 'u1' });
    expect(removed).toHaveLength(1);
    expect(removed[0]).toMatchObject({ environmentId: 'env-1', environmentName: 'staging', kind: 'removed' });
    expect(removed[0].changes.every((c) => c.after === null)).toBe(true);
    expect(log.listForEnvironment('p1', 'env-1').map((c) => c.kind)).toEqual(['removed']);
  });

  it('reads a legacy environment\'s success action through the legacy flag, so upgrading it in place is not a change', () => {
    const legacy = { ...staging, onDeploySuccess: undefined, autoUpdateStatus: true } as unknown as DeployEnvironment;
    expect(log.recordSave('p1', [legacy], [{ ...staging, onDeploySuccess: 'promote_and_close' }], { source: 'person', userId: 'u1' })).toEqual([]);
  });
});
