import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WorktreeManager } from './WorktreeManager.js';

/*
 * createSnapshot: a worktree holding exactly what a checkout's working tree
 * holds — what a deploy ships — taken with real git, without moving anything
 * of the checkout.
 */

const dirs: string[] = [];
const tmp = (prefix: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

function makeRepo(): string {
  const repo = tmp('snap-repo-');
  git(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules/\n.env\n');
  fs.writeFileSync(path.join(repo, 'app.php'), 'v1\n');
  fs.writeFileSync(path.join(repo, 'gone.php'), 'to be deleted\n');
  fs.mkdirSync(path.join(repo, 'lib'));
  fs.writeFileSync(path.join(repo, 'lib', 'keep.php'), 'keep\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'init');
  return repo;
}

describe('WorktreeManager.createSnapshot', () => {
  it('holds HEAD plus uncommitted and untracked files, leaves ignored ones out, and moves nothing of the checkout', async () => {
    const repo = makeRepo();
    // The checkout as a deploy finds it: edited, staged, deleted, new, ignored.
    fs.writeFileSync(path.join(repo, 'app.php'), 'v2 uncommitted\n');
    fs.writeFileSync(path.join(repo, 'lib', 'keep.php'), 'staged edit\n');
    git(repo, 'add', 'lib/keep.php');
    fs.rmSync(path.join(repo, 'gone.php'));
    fs.mkdirSync(path.join(repo, 'new', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'new', 'deep', 'fresh.php'), 'untracked\n');
    fs.symlinkSync('/etc/passwd', path.join(repo, 'new', 'link'));
    fs.mkdirSync(path.join(repo, 'node_modules'));
    fs.writeFileSync(path.join(repo, 'node_modules', 'x.js'), 'ignored\n');
    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=1\n');

    const head = git(repo, 'rev-parse', 'HEAD');
    const statusBefore = git(repo, 'status', '--porcelain');
    const stashBefore = git(repo, 'stash', 'list');

    const root = tmp('snap-wt-');
    const wm = new WorktreeManager(root);
    const snap = await wm.createSnapshot('audit-1a2b3c4d', repo);

    expect(snap).toMatchObject({ branch: 'audit-1a2b3c4d', worktreePath: path.join(root, 'audit-1a2b3c4d'), baseCommit: head, dirty: true });
    const read = (rel: string) => fs.readFileSync(path.join(snap.worktreePath, rel), 'utf8');
    expect(read('app.php')).toBe('v2 uncommitted\n');
    expect(read('lib/keep.php')).toBe('staged edit\n');
    expect(fs.existsSync(path.join(snap.worktreePath, 'gone.php'))).toBe(false);
    expect(read('new/deep/fresh.php')).toBe('untracked\n');
    // A link is copied as a link, never followed.
    expect(fs.lstatSync(path.join(snap.worktreePath, 'new', 'link')).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(path.join(snap.worktreePath, 'new', 'link'))).toBe('/etc/passwd');
    expect(fs.existsSync(path.join(snap.worktreePath, 'node_modules'))).toBe(false);
    expect(fs.existsSync(path.join(snap.worktreePath, '.env'))).toBe(false);
    expect(git(snap.worktreePath, 'branch', '--show-current')).toBe('audit-1a2b3c4d');

    // The checkout is exactly as it was: same HEAD, same status (staged stays staged), no stash entry.
    expect(git(repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(repo, 'status', '--porcelain')).toBe(statusBefore);
    expect(git(repo, 'stash', 'list')).toBe(stashBefore);
    expect(git(repo, 'branch', '--show-current')).toBe('main');

    // Removed whole, branch and all.
    await wm.deleteAt(snap.worktreePath, snap.branch, repo);
    expect(fs.existsSync(snap.worktreePath)).toBe(false);
    expect(git(repo, 'branch', '--list', 'audit-1a2b3c4d')).toBe('');
  });

  it('is HEAD itself when the checkout is clean', async () => {
    const repo = makeRepo();
    const wm = new WorktreeManager(tmp('snap-wt-'));
    const snap = await wm.createSnapshot('audit-clean', repo);
    expect(snap.dirty).toBe(false);
    expect(snap.headCommit).toBe(git(repo, 'rev-parse', 'HEAD'));
  });

  it('refuses a key whose worktree already exists rather than reusing it', async () => {
    const repo = makeRepo();
    const wm = new WorktreeManager(tmp('snap-wt-'));
    await wm.createSnapshot('audit-twice', repo);
    await expect(wm.createSnapshot('audit-twice', repo)).rejects.toThrow(/already exists/);
  });
});
