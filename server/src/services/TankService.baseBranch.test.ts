import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { initDb, closeDb, getDb } from '../db/index.js';
import { ProjectService } from './TankService.js';

describe('Project.baseBranch (computed)', () => {
  let svc: ProjectService;
  beforeEach(() => { initDb({ path: ':memory:' }); svc = new ProjectService(getDb()); });
  afterEach(() => { closeDb(); });

  it('is the override when set, else the GitHub default mirror, else null', () => {
    const p = svc.create({ serverId: 's1', name: 'P', startingFolder: '/tmp/p' });
    expect(svc.get(p.id)!.baseBranch).toBeNull();

    svc.setGithubLink(p.id, { installationId: 1, repoOwner: 'o', repoName: 'r', defaultBranch: 'main', linkedAt: 1, linkedByUserId: null });
    expect(svc.get(p.id)!.baseBranch).toBe('main');

    svc.update(p.id, { baseBranchOverride: 'release' });
    expect(svc.get(p.id)!.baseBranchOverride).toBe('release');
    expect(svc.get(p.id)!.baseBranch).toBe('release');

    svc.update(p.id, { baseBranchOverride: null });
    expect(svc.get(p.id)!.baseBranch).toBe('main');
  });
});
