import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../git/gitExec.js';
import { ProjectRepoService } from './ProjectRepoService.js';

function lookup(map: Record<string, { startingFolder?: string | null }>) {
  return { get: (id: string) => map[id] ?? null };
}

const AUTHOR = ['-c', 'user.email=t@example.com', '-c', 'user.name=T'];

async function commit(dir: string, message: string, file = 'f.txt', content = 'x') {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  await runGit(dir, ['add', '.']);
  await runGit(dir, [...AUTHOR, 'commit', '-m', message]);
}

/**
 * Bare origin with two branches (`trunk`, `feature/x`) plus a project folder
 * cloned from it — the exact shape ProjectRepoService.folder() resolves via
 * the injected ProjectFolderLookup.
 */
async function makeOriginAndClone(root: string) {
  const bare = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(bare, { recursive: true });
  await runGit(bare, ['init', '--bare', '-b', 'trunk']);

  fs.mkdirSync(seed, { recursive: true });
  await runGit(seed, ['init', '-b', 'trunk']);
  await runGit(seed, ['remote', 'add', 'origin', bare]);
  await commit(seed, 'base commit', 'base.txt', 'base');
  await runGit(seed, ['push', '-u', 'origin', 'trunk']);
  await runGit(seed, ['checkout', '-b', 'feature/x']);
  await commit(seed, 'feature commit', 'feature.txt', 'feature');
  await runGit(seed, ['push', '-u', 'origin', 'feature/x']);

  await runGit(root, ['clone', bare, workspace]);
  await runGit(workspace, ['config', 'user.email', 't@example.com']);
  await runGit(workspace, ['config', 'user.name', 'T']);
  return { bare, seed, workspace };
}

describe('ProjectRepoService remote-branch helpers (real git)', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-branches-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  it('listRemoteBranches returns sorted branch names from origin', async () => {
    const { workspace } = await makeOriginAndClone(root);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    expect(await svc.listRemoteBranches('p1')).toEqual(['feature/x', 'trunk']);
  });

  it('remoteBranchExists is true for a branch that exists on origin', async () => {
    const { workspace } = await makeOriginAndClone(root);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    expect(await svc.remoteBranchExists('p1', 'trunk')).toBe(true);
  });

  it('remoteBranchExists is false for a branch that does not exist on origin', async () => {
    const { workspace } = await makeOriginAndClone(root);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    expect(await svc.remoteBranchExists('p1', 'nope')).toBe(false);
  });

  it(
    'remoteBranchExists is false for a tail-matching pattern that is not an exact ref (Finding 3): ' +
    '`ls-remote --heads origin <pattern>` tail-matches, so submitting "heads/trunk" against a repo ' +
    'that only has `trunk` would otherwise validate and persist a nonexistent branch',
    async () => {
      const { workspace } = await makeOriginAndClone(root);
      const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

      expect(await svc.remoteBranchExists('p1', 'heads/trunk')).toBe(false);
    },
  );

  it('remoteBranchExists is false for a syntactically invalid ref (check-ref-format guard)', async () => {
    const { workspace } = await makeOriginAndClone(root);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    expect(await svc.remoteBranchExists('p1', 'a..b')).toBe(false);
  });

  it('remoteBranchExists is still true for the real branch (exact-ref match, unchanged)', async () => {
    const { workspace } = await makeOriginAndClone(root);
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    expect(await svc.remoteBranchExists('p1', 'trunk')).toBe(true);
    expect(await svc.remoteBranchExists('p1', 'feature/x')).toBe(true);
  });

  it('remoteBranchExists is null (unknown, not missing) when origin cannot be reached', async () => {
    const { bare, workspace } = await makeOriginAndClone(root);
    await fs.promises.rm(bare, { recursive: true, force: true });
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    expect(await svc.remoteBranchExists('p1', 'trunk')).toBeNull();
  });

  it('listRemoteBranches returns null (unknown, not missing) when origin cannot be reached', async () => {
    const { bare, workspace } = await makeOriginAndClone(root);
    await fs.promises.rm(bare, { recursive: true, force: true });
    const svc = new ProjectRepoService(lookup({ p1: { startingFolder: workspace } }));

    expect(await svc.listRemoteBranches('p1')).toBeNull();
  });
});
