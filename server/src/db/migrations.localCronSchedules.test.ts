import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { initDb, getDb, closeDb } from './index.js';
import { localCronSchedules } from './schema.js';

const base = {
  ownerKind: 'agent' as const,
  ownerId: 'ag_1',
  triggerNodeId: 'tc',
  workflowVersion: 1,
  nextFireAt: 1_000,
  createdAt: 1,
  updatedAt: 1,
};

describe('local_cron_schedules migration', () => {
  const dirs: string[] = [];
  afterEach(() => {
    closeDb();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('creates the table with every column the scheduler writes', () => {
    initDb({ path: ':memory:' });
    const db = getDb();
    db.insert(localCronSchedules).values({
      ...base,
      id: 'r1',
      schedule: '0 * * * *',
      timezone: 'Europe/Berlin',
      startsAt: 10,
      endsAt: 20,
      oneShot: false,
      lastFiredAt: 5,
      lastOutcome: 'accepted',
      enabled: true,
    }).run();
    expect(db.select().from(localCronSchedules).all()[0]).toMatchObject({
      id: 'r1', ownerKind: 'agent', schedule: '0 * * * *', timezone: 'Europe/Berlin', oneShot: false, enabled: true,
    });
  });

  it('refuses a repeating row without a cron, an unknown owner kind, and a duplicate (owner, trigger)', () => {
    initDb({ path: ':memory:' });
    const db = getDb();
    expect(() => db.insert(localCronSchedules).values({ ...base, id: 'r1', oneShot: false, schedule: null }).run()).toThrow(/CHECK/);
    expect(() => db.insert(localCronSchedules).values({ ...base, id: 'r2', ownerKind: 'team' as never, schedule: '* * * * *' }).run()).toThrow(/CHECK/);
    // A one-shot carries no cron.
    db.insert(localCronSchedules).values({ ...base, id: 'r3', oneShot: true, schedule: null }).run();
    expect(() => db.insert(localCronSchedules).values({ ...base, id: 'r4', oneShot: true }).run()).toThrow(/UNIQUE/);
  });

  it('adds the table to a database created before it existed, and is idempotent across boots', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lcron-'));
    dirs.push(dir);
    const path = join(dir, 'server.db');

    initDb({ path });
    getDb().insert(localCronSchedules).values({ ...base, id: 'kept', schedule: '0 * * * *' }).run();
    closeDb();

    // A second boot keeps the rows.
    initDb({ path });
    expect(getDb().select().from(localCronSchedules).all().map((r) => r.id)).toEqual(['kept']);
    closeDb();

    // A database from before this table: the next boot creates it.
    const raw = new Database(path);
    raw.exec('DROP TABLE local_cron_schedules');
    raw.close();
    initDb({ path });
    expect(getDb().select().from(localCronSchedules).all()).toEqual([]);
    const sqlite = new Database(path, { readonly: true });
    const idx = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'local_cron_schedules'").all() as { name: string }[];
    sqlite.close();
    expect(idx.map((i) => i.name)).toContain('idx_local_cron_schedules_due');
  });
});
