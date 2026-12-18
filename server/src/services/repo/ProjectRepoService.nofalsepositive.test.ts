import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../git/gitExec.js';
import { ProjectRepoService } from './ProjectRepoService.js';

/**
 * THE FALSE-POSITIVE FLOOR.
 *
 * `syncBaseAfterMerge` refuses a fast-forward when the merge would destroy local work
 * git itself doesn't protect (an ignored file, a nested repo, a dir/file collision).
 * Every one of those refusals raises the "local main wasn't updated" modal — the exact
 * nag ticket e0100003 exists to remove.
 *
 * So a FALSE POSITIVE here is worse than no guard at all: it puts the modal back on a
 * checkout where git would have merged cleanly, and the user is nagged forever again.
 * Adding a new collision rule without adding its clean counterpart to this table is how
 * that regression gets shipped.
 *
 * Every case below is one git fast-forwards happily. Every case must be `fast_forwarded`.
 */
const AUTHOR = ['-c', 'user.email=t@example.com', '-c', 'user.name=T'];

async function commit(dir: string, message: string, file: string, content: string) {
  const target = path.join(dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  await runGit(dir, ['add', '-A']);
  await runGit(dir, [...AUTHOR, 'commit', '-m', message]);
}

describe('syncBaseAfterMerge — states git merges cleanly must NEVER raise the modal', () => {
  let root: string;
  let seed: string;
  let workspace: string;
  let svc: ProjectRepoService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'nofp-'));
    const bare = path.join(root, 'origin.git');
    seed = path.join(root, 'seed');
    workspace = path.join(root, 'workspace');
    fs.mkdirSync(bare, { recursive: true });
    await runGit(bare, ['init', '--bare', '-b', 'main']);
    fs.mkdirSync(seed, { recursive: true });
    await runGit(seed, ['init', '-b', 'main']);
    await runGit(seed, ['remote', 'add', 'origin', bare]);
    fs.writeFileSync(path.join(seed, '.gitignore'), 'ignored-stuff/\n*.log\n.env\n');
    await commit(seed, 'base', 'base.txt', 'base');
    await runGit(seed, ['push', '-u', 'origin', 'main']);
    await runGit(root, ['clone', bare, workspace]);
    await runGit(workspace, ['config', 'user.email', 't@example.com']);
    await runGit(workspace, ['config', 'user.name', 'T']);
    svc = new ProjectRepoService({ get: () => ({ startingFolder: workspace }) });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  /** Land a merge on origin, then sync — returning the outcome. */
  async function mergeThenSync(prepareSeed: () => Promise<void>) {
    await prepareSeed();
    await runGit(seed, ['push', 'origin', 'main']);
    return svc.syncBaseAfterMerge('p1', 'main');
  }

  it('a spotless checkout', async () => {
    const r = await mergeThenSync(() => commit(seed, 'merge', 'new.txt', 'x'));
    expect(r.outcome).toBe('fast_forwarded');
  });

  it('an unrelated UNTRACKED file sitting in the checkout', async () => {
    fs.writeFileSync(path.join(workspace, 'scratch.txt'), 'agent scratch');
    const r = await mergeThenSync(() => commit(seed, 'merge', 'new.txt', 'x'));
    expect(r.outcome).toBe('fast_forwarded');
    expect(fs.existsSync(path.join(workspace, 'scratch.txt'))).toBe(true);
  });

  it('an unrelated IGNORED file (the .env RunHQ itself writes)', async () => {
    fs.writeFileSync(path.join(workspace, '.env'), 'ANTHROPIC_API_KEY=sk-real');
    const r = await mergeThenSync(() => commit(seed, 'merge', 'new.txt', 'x'));
    expect(r.outcome).toBe('fast_forwarded');
    expect(fs.readFileSync(path.join(workspace, '.env'), 'utf8')).toBe('ANTHROPIC_API_KEY=sk-real');
  });

  it('an unrelated IGNORED directory full of build output', async () => {
    fs.mkdirSync(path.join(workspace, 'ignored-stuff'), { recursive: true });
    for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(workspace, 'ignored-stuff', `chunk-${i}.js`), 'x');
    const r = await mergeThenSync(() => commit(seed, 'merge', 'new.txt', 'x'));
    expect(r.outcome).toBe('fast_forwarded');
  });

  it('an uncommitted change to a tracked file the merge does NOT touch', async () => {
    fs.writeFileSync(path.join(workspace, 'base.txt'), 'local edit that never gets committed');
    const r = await mergeThenSync(() => commit(seed, 'merge', 'new.txt', 'x'));
    expect(r.outcome).toBe('fast_forwarded');
    expect(fs.readFileSync(path.join(workspace, 'base.txt'), 'utf8')).toBe('local edit that never gets committed');
  });

  it('the merge turns a TRACKED directory into a tracked file (nothing unversioned inside)', async () => {
    await commit(seed, 'add dir', 'dist/old.js', 'old');
    await runGit(seed, ['push', 'origin', 'main']);
    await runGit(workspace, ['pull', '-q', 'origin', 'main']);
    const r = await mergeThenSync(async () => {
      await runGit(seed, ['rm', '-q', 'dist/old.js']);
      fs.writeFileSync(path.join(seed, 'dist'), 'now a file');
      await runGit(seed, ['add', 'dist']);
      await runGit(seed, [...AUTHOR, 'commit', '-m', 'dist becomes a file']);
    });
    expect(r.outcome).toBe('fast_forwarded');
  });

  it('the merge turns a tracked FILE into a directory', async () => {
    await commit(seed, 'add file', 'thing', 'a file');
    await runGit(seed, ['push', 'origin', 'main']);
    await runGit(workspace, ['pull', '-q', 'origin', 'main']);
    const r = await mergeThenSync(async () => {
      await runGit(seed, ['rm', '-q', 'thing']);
      await commit(seed, 'thing becomes a dir', 'thing/inner.txt', 'inner');
    });
    expect(r.outcome).toBe('fast_forwarded');
  });

  it('a CLEAN modern submodule the merge replaces with a file', async () => {
    const sub = path.join(root, 'sub-origin');
    fs.mkdirSync(sub, { recursive: true });
    await runGit(sub, ['init', '-q', '-b', 'main']);
    await commit(sub, 'sub', 'lib.js', 'lib');
    const allow = ['-c', 'protocol.file.allow=always'];
    await runGit(seed, [...allow, 'submodule', 'add', '-q', sub, 'vendor']);
    await runGit(seed, [...AUTHOR, 'commit', '-m', 'add submodule']);
    await runGit(seed, ['push', 'origin', 'main']);
    await runGit(workspace, ['pull', '-q', 'origin', 'main']);
    await runGit(workspace, [...allow, 'submodule', 'update', '-q', '--init']);
    // Nothing of the user's inside it — git can drop it cleanly.
    const r = await mergeThenSync(async () => {
      await runGit(seed, ['rm', '-q', 'vendor']);
      fs.writeFileSync(path.join(seed, 'vendor'), 'now a file');
      await runGit(seed, ['add', 'vendor']);
      await runGit(seed, [...AUTHOR, 'commit', '-m', 'submodule becomes a file']);
    });
    expect(r.outcome).toBe('fast_forwarded');
  });

  // Clones four times (one per boolean spelling), each doing a real fetch+merge — well
  // past the 5s default on a loaded box; the assertion is fast, the git setup is not.
  it('a case-only rename on a case-insensitive checkout (core.ignorecase in every spelling)', { timeout: 30000 }, async () => {
    for (const spelling of ['true', 'yes', 'on', '1']) {
      const local = path.join(root, `ci-${spelling}`);
      await runGit(root, ['clone', '-q', path.join(root, 'origin.git'), local]);
      await runGit(local, ['config', 'user.email', 't@example.com']);
      await runGit(local, ['config', 'user.name', 'T']);
      // Claim case-insensitivity the way a macOS/Windows checkout does.
      await runGit(local, ['config', 'core.ignorecase', spelling]);
      const s = new ProjectRepoService({ get: () => ({ startingFolder: local }) });

      await commit(seed, `add foo ${spelling}`, `foo-${spelling}.txt`, 'v1');
      await runGit(seed, ['push', 'origin', 'main']);
      await runGit(local, ['pull', '-q', 'origin', 'main']);
      // The merge renames it by case alone.
      await runGit(seed, ['mv', `foo-${spelling}.txt`, `FOO-${spelling}.txt`]);
      await runGit(seed, [...AUTHOR, 'commit', '-m', `case rename ${spelling}`]);
      await runGit(seed, ['push', 'origin', 'main']);

      const r = await s.syncBaseAfterMerge('p1', 'main');
      expect(r.outcome, `core.ignorecase=${spelling}`).toBe('fast_forwarded');
    }
  });

  it('an ignored directory that the merge does not touch at all', async () => {
    fs.mkdirSync(path.join(workspace, 'ignored-stuff', 'deep', 'deeper'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'ignored-stuff', 'deep', 'deeper', 'x.bin'), 'blob');
    const r = await mergeThenSync(() => commit(seed, 'merge', 'src/new.ts', 'x'));
    expect(r.outcome).toBe('fast_forwarded');
    expect(fs.existsSync(path.join(workspace, 'ignored-stuff', 'deep', 'deeper', 'x.bin'))).toBe(true);
  });

  it('a merge that only DELETES files', async () => {
    const r = await mergeThenSync(async () => {
      await runGit(seed, ['rm', '-q', 'base.txt']);
      await runGit(seed, [...AUTHOR, 'commit', '-m', 'delete base.txt']);
    });
    expect(r.outcome).toBe('fast_forwarded');
  });
});
