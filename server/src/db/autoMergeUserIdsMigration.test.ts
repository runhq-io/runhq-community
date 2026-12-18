import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { initDb, closeDb, getDb } from './index.js';
import { ProjectService } from '../services/TankService.js';

/**
 * A workspace that turned auto-merge on before "whose work may merge" existed
 * must keep merging after the upgrade — not arrive with an empty list that
 * silently refuses everyone.
 */
describe('migration: github_auto_merge_user_ids', () => {
  let dir: string;
  afterEach(() => { closeDb(); rmSync(dir, { recursive: true, force: true }); });

  /** A database as the previous release left it: the column does not exist yet. */
  function previousRelease(rows: Array<{ enabled: 0 | 1; linkedBy: string | null }>): { path: string; ids: string[] } {
    dir = mkdtempSync(join(tmpdir(), 'automerge-mig-'));
    const path = join(dir, 'ws.db');
    initDb({ path });
    const svc = new ProjectService(getDb());
    const ids = rows.map((r, i) => {
      const p = svc.create({ serverId: 'ws', name: `P${i}` });
      svc.setGithubLink(p.id, { installationId: 5, repoOwner: 'o', repoName: `r${i}`, defaultBranch: 'main', linkedAt: 1, linkedByUserId: r.linkedBy });
      svc.setGithubAutoMerge(p.id, { enabled: r.enabled === 1 });
      return p.id;
    });
    closeDb();
    const raw = new Database(path);
    raw.prepare('ALTER TABLE projects DROP COLUMN github_auto_merge_user_ids').run();
    raw.close();
    return { path, ids };
  }

  it('lists the repo linker for projects that already had auto-merge on; leaves the rest empty', () => {
    const { path, ids } = previousRelease([
      { enabled: 1, linkedBy: 'owner-1' },
      { enabled: 0, linkedBy: 'owner-2' },
      { enabled: 1, linkedBy: null },
    ]);
    initDb({ path });
    const svc = new ProjectService(getDb());
    expect(svc.get(ids[0])!.github!.autoMergeUserIds).toEqual(['owner-1']);
    expect(svc.get(ids[1])!.github!.autoMergeUserIds).toEqual([]);
    expect(svc.get(ids[2])!.github!.autoMergeUserIds).toEqual([]);
  });

  it('runs once: a list the user later emptied is not re-seeded on the next start', () => {
    const { path, ids } = previousRelease([{ enabled: 1, linkedBy: 'owner-1' }]);
    initDb({ path });
    new ProjectService(getDb()).setGithubAutoMerge(ids[0], { userIds: [] });
    closeDb();
    initDb({ path });
    expect(new ProjectService(getDb()).get(ids[0])!.github!.autoMergeUserIds).toEqual([]);
  });
});
