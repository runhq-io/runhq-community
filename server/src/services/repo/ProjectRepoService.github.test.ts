import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GitError, runGit } from '../git/gitExec.js';
import { ProjectRepoService } from './ProjectRepoService.js';

async function commit(dir: string, message: string) {
  fs.writeFileSync(path.join(dir, 'README.md'), message);
  await runGit(dir, ['add', '.']);
  await runGit(dir, ['-c', 'user.email=t@example.com', '-c', 'user.name=T', 'commit', '-m', message]);
}

describe('ProjectRepoService — linking', () => {
  let root: string, origin: string, projectFolder: string;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-link-'));
    const src = path.join(root, 'src'); fs.mkdirSync(src);
    await runGit(src, ['init', '-b', 'main']);
    await commit(src, 'hello');
    origin = path.join(root, 'origin.git');
    await runGit(root, ['clone', '--bare', src, origin]);
    projectFolder = path.join(root, 'project');
  });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

  function makeService(
    link: { startingFolder: string } | null,
    resolveSshHost?: (host: string) => Promise<string | null>,
  ) {
    const setGithubLink = vi.fn();
    const clearGithubLink = vi.fn();
    const projects = { get: () => link };
    const cloud = {
      tokenFor: vi.fn(async () => ({ token: 'TKN', expiresAt: null })),
      syncProjectRepo: vi.fn(async () => {}),
      removeProjectRepo: vi.fn(async () => {}),
    };
    const svc = new ProjectRepoService(projects, { setGithubLink, clearGithubLink } as any, cloud as any, resolveSshHost);
    return { svc, setGithubLink, clearGithubLink, cloud };
  }

  it('cloneAndLink clones into the folder, strips the token from origin, and persists the link', async () => {
    const { svc, setGithubLink } = makeService({ startingFolder: projectFolder });
    await svc.cloneAndLink('p1', {
      installationId: 5, owner: 'octo', repo: 'app',
      cloneUrl: `file://${origin}`, defaultBranch: 'main', linkedByUserId: 'user_1',
    });
    expect(fs.existsSync(path.join(projectFolder, 'README.md'))).toBe(true);
    const remote = (await runGit(projectFolder, ['remote', 'get-url', 'origin'])).trim();
    expect(remote).not.toContain('x-access-token');
    expect(setGithubLink).toHaveBeenCalledWith('p1', expect.objectContaining({
      installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedByUserId: 'user_1',
    }));
  });

  it('connect reads the existing origin remote and persists the link', async () => {
    await runGit(root, ['clone', origin, projectFolder]);
    await runGit(projectFolder, ['remote', 'set-url', 'origin', 'https://github.com/octo/app.git']);
    const { svc, setGithubLink } = makeService({ startingFolder: projectFolder });
    await svc.connect('p1', { installationId: 5, linkedByUserId: 'user_1' });
    expect(setGithubLink).toHaveBeenCalledWith('p1', expect.objectContaining({ repoOwner: 'octo', repoName: 'app' }));
  });

  it('connect links a folder whose origin uses a custom SSH host alias (resolves to github.com)', async () => {
    await runGit(root, ['clone', origin, projectFolder]);
    await runGit(projectFolder, ['remote', 'set-url', 'origin', 'git@github-work:acme/widgets.git']);
    const resolver = async (host: string) => (host === 'github-work' ? 'github.com' : null);
    const { svc, setGithubLink } = makeService({ startingFolder: projectFolder }, resolver);
    await svc.connect('p1', { installationId: 5, linkedByUserId: 'user_1', owner: 'acme', repo: 'widgets' });
    expect(setGithubLink).toHaveBeenCalledWith('p1', expect.objectContaining({ repoOwner: 'acme', repoName: 'widgets' }));
    // The deploy-key remote is preserved — connect must not rewrite origin.
    const remote = (await runGit(projectFolder, ['remote', 'get-url', 'origin'])).trim();
    expect(remote).toBe('git@github-work:acme/widgets.git');
  });

  it('connect records the caller-supplied default branch, not the checked-out branch', async () => {
    // The workspace is parked on a feature branch, but the repo's real default
    // (from the GitHub API, threaded in as opts.defaultBranch) is `main`. connect
    // must store `main` — otherwise every worktree would fork from, and every
    // post-merge base-sync would reconcile, the wrong branch.
    await runGit(root, ['clone', origin, projectFolder]);
    await runGit(projectFolder, ['remote', 'set-url', 'origin', 'https://github.com/octo/app.git']);
    await runGit(projectFolder, ['checkout', '-b', 'feat/wip']);
    const { svc, setGithubLink } = makeService({ startingFolder: projectFolder });
    await svc.connect('p1', { installationId: 5, linkedByUserId: 'user_1', defaultBranch: 'main' });
    expect(setGithubLink).toHaveBeenCalledWith('p1', expect.objectContaining({ defaultBranch: 'main' }));
  });

  it('connect falls back to origin/HEAD (never the checked-out branch) when no default branch is supplied', async () => {
    await runGit(root, ['clone', origin, projectFolder]); // clone sets origin/HEAD → main
    await runGit(projectFolder, ['remote', 'set-url', 'origin', 'https://github.com/octo/app.git']);
    await runGit(projectFolder, ['checkout', '-b', 'feat/wip']);
    const { svc, setGithubLink } = makeService({ startingFolder: projectFolder });
    await svc.connect('p1', { installationId: 5, linkedByUserId: 'user_1' });
    expect(setGithubLink).toHaveBeenCalledWith('p1', expect.objectContaining({ defaultBranch: 'main' }));
  });

  it('cloneAndLink reports when the folder already contains the selected GitHub repo', async () => {
    await runGit(root, ['clone', origin, projectFolder]);
    await runGit(projectFolder, ['remote', 'set-url', 'origin', 'https://github.com/octo/app.git']);
    const { svc, setGithubLink, cloud } = makeService({ startingFolder: projectFolder });
    await expect(svc.cloneAndLink('p1', {
      installationId: 5, owner: 'octo', repo: 'app',
      cloneUrl: `file://${origin}`, defaultBranch: 'main', linkedByUserId: null,
    })).rejects.toMatchObject({ code: 'same_repo_exists' });
    expect(cloud.tokenFor).not.toHaveBeenCalled();
    expect(setGithubLink).not.toHaveBeenCalled();
  });

  it('cloneAndLink refuses a folder linked to a different GitHub repo', async () => {
    await runGit(root, ['clone', origin, projectFolder]);
    await runGit(projectFolder, ['remote', 'set-url', 'origin', 'https://github.com/octo/other.git']);
    const { svc, cloud } = makeService({ startingFolder: projectFolder });
    await expect(svc.cloneAndLink('p1', {
      installationId: 5, owner: 'octo', repo: 'app',
      cloneUrl: `file://${origin}`, defaultBranch: 'main', linkedByUserId: null,
    })).rejects.toMatchObject({ code: 'different_repo' });
    expect(cloud.tokenFor).not.toHaveBeenCalled();
  });

  it('unlink clears the link and leaves the folder intact', async () => {
    await runGit(root, ['clone', origin, projectFolder]);
    const { svc, clearGithubLink } = makeService({ startingFolder: projectFolder });
    await svc.unlink('p1');
    expect(clearGithubLink).toHaveBeenCalledWith('p1');
    expect(fs.existsSync(path.join(projectFolder, 'README.md'))).toBe(true);
  });

  it('cloneAndLink refuses a non-empty folder', async () => {
    fs.mkdirSync(projectFolder); fs.writeFileSync(path.join(projectFolder, 'x'), 'y');
    const { svc } = makeService({ startingFolder: projectFolder });
    await expect(svc.cloneAndLink('p1', {
      installationId: 5, owner: 'octo', repo: 'app', cloneUrl: `file://${origin}`, defaultBranch: 'main', linkedByUserId: null,
    })).rejects.toMatchObject({ code: 'folder_not_empty' });
  });

  it('adoptAndLink initializes git in a non-empty, non-git folder, keeps the files, points HEAD at the repo, and persists the link', async () => {
    // The folder has the user's work but was never `git init`'d.
    fs.mkdirSync(projectFolder);
    fs.writeFileSync(path.join(projectFolder, 'local-only.txt'), 'my work');
    const { svc, setGithubLink } = makeService({ startingFolder: projectFolder });

    await svc.adoptAndLink('p1', {
      installationId: 5, owner: 'octo', repo: 'app',
      cloneUrl: `file://${origin}`, defaultBranch: 'main', linkedByUserId: 'user_1',
    });

    // Now a git repo, with the user's file preserved on disk.
    expect((await runGit(projectFolder, ['rev-parse', '--is-inside-work-tree'])).trim()).toBe('true');
    expect(fs.readFileSync(path.join(projectFolder, 'local-only.txt'), 'utf8')).toBe('my work');

    // HEAD is the repo's default-branch tip (history adopted, not discarded).
    const head = (await runGit(projectFolder, ['rev-parse', 'HEAD'])).trim();
    const originTip = (await runGit(origin, ['rev-parse', 'main'])).trim();
    expect(head).toBe(originTip);

    // Origin is the clean URL (any auth token stripped), and the link is saved.
    const remote = (await runGit(projectFolder, ['remote', 'get-url', 'origin'])).trim();
    expect(remote).not.toContain('x-access-token');
    expect(remote).toContain(origin);
    expect(setGithubLink).toHaveBeenCalledWith('p1', expect.objectContaining({
      installationId: 5, repoOwner: 'octo', repoName: 'app', defaultBranch: 'main', linkedByUserId: 'user_1',
    }));
  });

  it('adoptAndLink against an empty remote keeps the files as the unborn branch content', async () => {
    const emptyOrigin = path.join(root, 'empty.git');
    await runGit(root, ['init', '--bare', '-b', 'main', emptyOrigin]);
    fs.mkdirSync(projectFolder);
    fs.writeFileSync(path.join(projectFolder, 'index.html'), '<h1>hi</h1>');
    const { svc, setGithubLink } = makeService({ startingFolder: projectFolder });

    await svc.adoptAndLink('p1', {
      installationId: 5, owner: 'octo', repo: 'empty',
      cloneUrl: `file://${emptyOrigin}`, defaultBranch: 'main', linkedByUserId: null,
    });

    expect((await runGit(projectFolder, ['rev-parse', '--is-inside-work-tree'])).trim()).toBe('true');
    expect(fs.existsSync(path.join(projectFolder, 'index.html'))).toBe(true);
    // No remote default branch → unborn branch, file is brand-new untracked content.
    await expect(runGit(projectFolder, ['rev-parse', 'HEAD'])).rejects.toThrow();
    expect(setGithubLink).toHaveBeenCalledWith('p1', expect.objectContaining({ repoName: 'empty' }));
  });

  it('adoptAndLink refuses an empty folder (clone instead)', async () => {
    fs.mkdirSync(projectFolder);
    const { svc } = makeService({ startingFolder: projectFolder });
    await expect(svc.adoptAndLink('p1', {
      installationId: 5, owner: 'octo', repo: 'app', cloneUrl: `file://${origin}`, defaultBranch: 'main', linkedByUserId: null,
    })).rejects.toMatchObject({ code: 'folder_empty' });
  });

  it('adoptAndLink refuses a folder that is already a git repo (connect instead)', async () => {
    await runGit(root, ['clone', origin, projectFolder]);
    const { svc } = makeService({ startingFolder: projectFolder });
    await expect(svc.adoptAndLink('p1', {
      installationId: 5, owner: 'octo', repo: 'app', cloneUrl: `file://${origin}`, defaultBranch: 'main', linkedByUserId: null,
    })).rejects.toMatchObject({ code: 'already_git' });
  });

  describe('a folder with its own git repo but no GitHub origin', () => {
    const linkTo = (cloneUrl: string, repo = 'app') => ({
      installationId: 5, owner: 'octo', repo, cloneUrl, defaultBranch: 'main', linkedByUserId: 'user_1',
    });
    async function localRepo(branch = 'master') {
      fs.mkdirSync(projectFolder);
      await runGit(projectFolder, ['init', '-b', branch]);
    }
    async function emptyRemote() {
      const dir = path.join(root, 'empty.git');
      await runGit(root, ['init', '--bare', '-b', 'main', dir]);
      return dir;
    }

    it('publishAndLink pushes the commits to an empty repo, whose default branch becomes the pushed one', async () => {
      await localRepo();
      await commit(projectFolder, 'local work');
      fs.writeFileSync(path.join(projectFolder, 'wip.txt'), 'uncommitted');
      const head = (await runGit(projectFolder, ['rev-parse', 'HEAD'])).trim();
      const remote = await emptyRemote();
      const { svc, setGithubLink } = makeService({ startingFolder: projectFolder });

      await svc.publishAndLink('p1', linkTo(`file://${remote}`, 'empty'));

      expect((await runGit(remote, ['rev-parse', 'refs/heads/master'])).trim()).toBe(head);
      expect((await runGit(projectFolder, ['rev-parse', 'HEAD'])).trim()).toBe(head);
      expect(fs.readFileSync(path.join(projectFolder, 'wip.txt'), 'utf8')).toBe('uncommitted');
      expect((await runGit(projectFolder, ['remote'])).trim()).toBe('origin');
      expect((await runGit(projectFolder, ['remote', 'get-url', 'origin'])).trim()).toBe(`file://${remote}`);
      expect((await runGit(projectFolder, ['rev-parse', '--abbrev-ref', '@{u}'])).trim()).toBe('origin/master');
      expect(setGithubLink).toHaveBeenCalledWith('p1', expect.objectContaining({ repoName: 'empty', defaultBranch: 'master' }));
    });

    it('publishAndLink refuses a repo with commits of its own and leaves the folder untouched', async () => {
      await localRepo();
      await commit(projectFolder, 'local work');
      const { svc, setGithubLink } = makeService({ startingFolder: projectFolder });

      await expect(svc.publishAndLink('p1', linkTo(`file://${origin}`))).rejects.toMatchObject({ code: 'unrelated_history' });

      expect((await runGit(projectFolder, ['remote'])).trim()).toBe('');
      expect(setGithubLink).not.toHaveBeenCalled();
    });

    it('publishAndLink keeps a non-GitHub origin under another name', async () => {
      await localRepo();
      await commit(projectFolder, 'local work');
      await runGit(projectFolder, ['remote', 'add', 'origin', 'https://gitlab.com/octo/app.git']);
      const remote = await emptyRemote();
      const { svc } = makeService({ startingFolder: projectFolder });

      await svc.publishAndLink('p1', linkTo(`file://${remote}`, 'empty'));

      expect((await runGit(projectFolder, ['remote', 'get-url', 'origin'])).trim()).toBe(`file://${remote}`);
      expect((await runGit(projectFolder, ['remote', 'get-url', 'previous-origin'])).trim()).toBe('https://gitlab.com/octo/app.git');
    });

    it('publishAndLink refuses a GitHub checkout and a folder with no commits', async () => {
      await localRepo();
      const { svc } = makeService({ startingFolder: projectFolder });
      await expect(svc.publishAndLink('p1', linkTo(`file://${origin}`))).rejects.toMatchObject({ code: 'no_commits' });

      await runGit(projectFolder, ['remote', 'add', 'origin', 'https://github.com/octo/other.git']);
      await expect(svc.publishAndLink('p1', linkTo(`file://${origin}`))).rejects.toMatchObject({ code: 'different_repo' });
    });

    it('publishAndLink refuses a folder nested in another repo', async () => {
      await localRepo();
      await commit(projectFolder, 'parent');
      const nested = path.join(projectFolder, 'nested'); fs.mkdirSync(nested);
      const { svc } = makeService({ startingFolder: nested });
      await expect(svc.publishAndLink('p1', linkTo(`file://${origin}`))).rejects.toMatchObject({ code: 'not_repo_root' });
    });

    it('getStatus reports whether the repo has commits', async () => {
      await localRepo();
      const { svc } = makeService({ startingFolder: projectFolder });
      expect(await svc.getStatus('p1')).toMatchObject({ head: null, hasCommits: false, githubOrigin: null });
      await commit(projectFolder, 'local work');
      expect(await svc.getStatus('p1')).toMatchObject({ head: expect.any(String), hasCommits: true });
    });

    it('a ref git cannot resolve is an error, not "unrelated history"', async () => {
      await localRepo();
      await commit(projectFolder, 'local work');
      const { svc } = makeService({ startingFolder: projectFolder });
      const isAncestor = (ref: string) => (svc as any).isAncestor(projectFolder, ref, 'HEAD');
      await expect(isAncestor('HEAD')).resolves.toBe(true);
      await expect(isAncestor('no-such-ref')).rejects.toBeInstanceOf(GitError);
    });

    it('adoptAndLink takes a repo with no commits onto the repo\'s default branch, keeping the files', async () => {
      await localRepo();
      fs.writeFileSync(path.join(projectFolder, 'local-only.txt'), 'my work');
      const { svc, setGithubLink } = makeService({ startingFolder: projectFolder });

      await svc.adoptAndLink('p1', linkTo(`file://${origin}`));

      expect((await runGit(projectFolder, ['branch', '--show-current'])).trim()).toBe('main');
      expect((await runGit(projectFolder, ['rev-parse', 'HEAD'])).trim()).toBe((await runGit(origin, ['rev-parse', 'main'])).trim());
      expect(fs.readFileSync(path.join(projectFolder, 'local-only.txt'), 'utf8')).toBe('my work');
      expect(setGithubLink).toHaveBeenCalledWith('p1', expect.objectContaining({ repoName: 'app' }));
    });
  });

  it('replaceAndLink empties a non-empty folder, clones the repo fresh, and persists the link', async () => {
    fs.mkdirSync(projectFolder);
    fs.writeFileSync(path.join(projectFolder, 'junk.txt'), 'discard me');
    const { svc, setGithubLink } = makeService({ startingFolder: projectFolder });

    await svc.replaceAndLink('p1', {
      installationId: 5, owner: 'octo', repo: 'app',
      cloneUrl: `file://${origin}`, defaultBranch: 'main', linkedByUserId: 'user_1',
    });

    // The repo's content replaced the folder's prior files.
    expect(fs.existsSync(path.join(projectFolder, 'README.md'))).toBe(true);
    expect(fs.existsSync(path.join(projectFolder, 'junk.txt'))).toBe(false);
    const remote = (await runGit(projectFolder, ['remote', 'get-url', 'origin'])).trim();
    expect(remote).not.toContain('x-access-token');
    expect(setGithubLink).toHaveBeenCalledWith('p1', expect.objectContaining({ repoOwner: 'octo', repoName: 'app' }));
  });

  it('connect can guard against linking a different selected repo', async () => {
    await runGit(root, ['clone', origin, projectFolder]);
    await runGit(projectFolder, ['remote', 'set-url', 'origin', 'https://github.com/octo/other.git']);
    const { svc } = makeService({ startingFolder: projectFolder });
    await expect(svc.connect('p1', {
      installationId: 5,
      linkedByUserId: 'user_1',
      owner: 'octo',
      repo: 'app',
    })).rejects.toMatchObject({ code: 'different_repo' });
  });
});
