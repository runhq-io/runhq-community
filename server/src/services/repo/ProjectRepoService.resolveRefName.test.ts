/**
 * resolveRefName — the full ref git reads a name as, which the privacy checks
 * (RepoPrivacy.branchReadable) ask for every branch of every `branch-statuses`
 * request. Driven against real git: on git 2.39 (the workspace image's)
 * `rev-parse` echoed `--end-of-options` back as output, so every branch read as
 * "not a ref" and fell through to the commit walk (`readable`), four git
 * processes per branch instead of one (ticket e0100024).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../git/gitExec.js';
import { ProjectRepoService } from './ProjectRepoService.js';

async function git(dir: string, args: string[]) {
  return runGit(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args]);
}

describe('ProjectRepoService.resolveRefName', () => {
  let dir: string;
  let svc: ProjectRepoService;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-refname-'));
    await runGit(dir, ['init', '-b', 'main']);
    await git(dir, ['commit', '--allow-empty', '-m', 'c']);
    await git(dir, ['branch', 'ticket-1']);
    await git(dir, ['tag', 'v1']);
    await git(dir, ['update-ref', 'refs/remotes/origin/ticket-2', 'HEAD']);
    svc = new ProjectRepoService({ get: (id: string) => (id === 'p1' ? { startingFolder: dir } : null) });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reads a local branch as its refs/heads ref', async () => {
    expect(await svc.resolveRefName('p1', 'ticket-1')).toBe('refs/heads/ticket-1');
    expect(await svc.resolveRefName('p1', 'heads/ticket-1')).toBe('refs/heads/ticket-1');
  });

  it('reads a remote-tracking name as its refs/remotes ref', async () => {
    expect(await svc.resolveRefName('p1', 'origin/ticket-2')).toBe('refs/remotes/origin/ticket-2');
  });

  it('reads a tag as its refs/tags ref', async () => {
    expect(await svc.resolveRefName('p1', 'v1')).toBe('refs/tags/v1');
  });

  it('is null for what names no ref: a sha, an unknown name, an option', async () => {
    const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
    expect(await svc.resolveRefName('p1', head)).toBeNull();
    expect(await svc.resolveRefName('p1', 'no-such-branch')).toBeNull();
    expect(await svc.resolveRefName('p1', '--all')).toBeNull();
  });
});
