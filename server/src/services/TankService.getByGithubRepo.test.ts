import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ProjectService } from './TankService.js';

describe('ProjectService.getByGithubRepo', () => {
  let svc: ProjectService;
  beforeEach(() => { initDb({ path: ':memory:' }); svc = new ProjectService(getDb()); });
  afterEach(() => { closeDb(); });

  it('finds a project by its linked owner/repo', () => {
    const p = svc.create({ serverId: 'ws', name: 'P' });
    svc.setGithubLink(p.id, { installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedAt: 1, linkedByUserId: 'u' });
    const found = svc.getByGithubRepo('octo', 'app');
    expect(found?.id).toBe(p.id);
    expect(found?.github?.installationId).toBe(5);
  });

  it('returns null when no project matches', () => {
    expect(svc.getByGithubRepo('octo', 'nope')).toBeNull();
  });

  it('getAllByGithubRepo returns every linked project, most-recently-linked first', () => {
    const older = svc.create({ serverId: 'ws', name: 'older' });
    svc.setGithubLink(older.id, { installationId: 111, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedAt: 100, linkedByUserId: 'u' });
    const newer = svc.create({ serverId: 'ws', name: 'newer' });
    svc.setGithubLink(newer.id, { installationId: 222, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedAt: 200, linkedByUserId: 'u' });

    const all = svc.getAllByGithubRepo('octo', 'app');
    expect(all.map((p) => p.id)).toEqual([newer.id, older.id]);
    expect(all.map((p) => p.github?.installationId)).toEqual([222, 111]);
  });

  it('getAllByGithubRepo returns [] when no project matches', () => {
    expect(svc.getAllByGithubRepo('octo', 'nope')).toEqual([]);
  });
});
