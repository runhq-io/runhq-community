/**
 * The project roster must not read `deploy_history`.
 *
 * Regression: one project carried 100 deploy records
 * with a `logTail` + `testLogTail` each — 2.17 MB in that one column — and
 * `list()` selected every column, so each call pulled 2 MB through SQLite
 * into JS strings and then dropped them (`toProject` never mapped the
 * field; history is read on demand by `getDeployHistory`). That was ~27 ms
 * of blocking work per call, and the preview proxy made that call on every
 * request. The roster queries pin their column set here.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ProjectService } from './TankService.js';

describe('ProjectService roster queries', () => {
  let svc: ProjectService;
  let sqlSeen: string[];
  beforeEach(() => {
    initDb({ path: ':memory:' });
    const db = getDb();
    svc = new ProjectService(db);
    // Capture every statement drizzle prepares on the underlying client.
    sqlSeen = [];
    const client = (db as unknown as { $client: { prepare: (sql: string) => unknown } }).$client;
    const prepare = client.prepare.bind(client);
    client.prepare = (sql: string) => { sqlSeen.push(sql); return prepare(sql); };
  });
  afterEach(() => { closeDb(); });

  it('list()/get()/lookups never select deploy_history, which only getDeployHistory reads', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/tmp/p' });
    svc.setGithubLink(p.id, { installationId: 1, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 1, linkedByUserId: null });
    svc.addDeployRecord(p.id, { id: 'd1', logTail: 'x'.repeat(20_000) } as never);
    sqlSeen = [];

    expect(svc.list('s1').map((x) => x.id)).toEqual([p.id]);
    expect(svc.get(p.id)?.id).toBe(p.id);
    expect(svc.getByGithubRepo('o', 'r')?.id).toBe(p.id);
    expect(svc.getAllByGithubRepo('o', 'r').map((x) => x.id)).toEqual([p.id]);

    expect(sqlSeen.length).toBeGreaterThanOrEqual(4);
    for (const sql of sqlSeen) expect(sql, sql).not.toMatch(/deploy_history/);

    // The one reader that wants it still gets it.
    sqlSeen = [];
    expect(svc.getDeployHistory(p.id).map((r) => r.id)).toEqual(['d1']);
    expect(sqlSeen.some((sql) => /deploy_history/.test(sql))).toBe(true);
  });
});
