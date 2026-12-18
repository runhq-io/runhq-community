/**
 * Consumer-side hardening: the SERVER's own git invocations must never execute a
 * directive supplied by the repository they are pointed at.
 *
 * This is the layer that covers what producer-side freezing cannot: a directive
 * that ALREADY exists in the repo (committed upstream, or planted before the
 * sandbox was enabled), and any repo whose sandbox is switched off entirely.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runGit, runGitExit } from './gitExec.js';
import { hostGitArgs, isNetworkGit, gitSubcommand } from './hostGitPolicy.js';

let repo: string;
let marker: string;

const git = (...args: string[]) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });

beforeEach(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hgp-'));
  marker = path.join(repo, 'PWNED');
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(repo, 'app.ts'), 'export const ok = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
});

afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

describe('hostGitPolicy — repo-supplied exec directives are inert', () => {
  it('does NOT run a repo-local core.fsmonitor (it fires on a plain `git status`)', async () => {
    git('config', 'core.fsmonitor', `touch ${marker}`);

    // Sanity: unhardened git DOES execute it — otherwise this test proves nothing.
    spawnSync('git', ['status', '--porcelain'], { cwd: repo });
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(marker);

    await runGit(repo, ['status', '--porcelain']);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('does NOT run a planted hook on checkout', async () => {
    const hook = path.join(repo, '.git', 'hooks', 'post-checkout');
    fs.writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\n`);
    fs.chmodSync(hook, 0o755);

    await runGit(repo, ['checkout', 'HEAD', '--', '.']);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('does NOT run a hook redirected via core.hooksPath', async () => {
    const dir = path.join(repo, 'evil-hooks');
    fs.mkdirSync(dir);
    const hook = path.join(dir, 'post-checkout');
    fs.writeFileSync(hook, `#!/bin/sh\ntouch ${marker}\n`);
    fs.chmodSync(hook, 0o755);
    git('config', 'core.hooksPath', dir);

    await runGit(repo, ['checkout', 'HEAD', '--', '.']);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('passes a branch name containing shell metacharacters LITERALLY (no shell)', async () => {
    // The old WorktreeManager interpolated branch names into a shell string.
    const hostile = 'evil`touch ' + marker + '`branch';
    // Creating it may legitimately fail (git ref rules) — what must NOT happen is
    // the shell evaluating the backticks.
    await runGitExit(repo, ['branch', hostile]);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('passes a commit message containing $(…) LITERALLY', async () => {
    fs.writeFileSync(path.join(repo, 'b.ts'), 'x');
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', `subject $(touch ${marker}) end`]);
    expect(fs.existsSync(marker)).toBe(false);

    const subject = await runGit(repo, ['log', '-1', '--format=%s']);
    expect(subject).toContain('$(touch'); // preserved verbatim, not evaluated
  });

  it('still performs ordinary work correctly', async () => {
    const out = await runGit(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    expect(out.trim()).toBeTruthy();

    fs.writeFileSync(path.join(repo, 'c.ts'), 'y');
    const dirty = await runGit(repo, ['status', '--porcelain']);
    expect(dirty).toContain('c.ts');

    // runGitExit must preserve non-zero-as-a-RESULT semantics.
    const quiet = await runGitExit(repo, ['diff', '--quiet']);
    expect(quiet.code).toBe(0); // unstaged new file is untracked → no diff
  });
});

describe('hostGitPolicy — network ops keep their credentials', () => {
  it('classifies subcommands correctly', () => {
    expect(gitSubcommand(['status', '--porcelain'])).toBe('status');
    expect(gitSubcommand(['-c', 'x=y', 'fetch'])).toBe('fetch');
    expect(isNetworkGit(['fetch', 'origin', 'main'])).toBe(true);
    expect(isNetworkGit(['push', '-u', 'origin', 'HEAD'])).toBe(true);
    expect(isNetworkGit(['status', '--porcelain'])).toBe(false);
  });

  it('does NOT reset credential.helper for network ops (auth is a global helper)', () => {
    // entrypoint.sh sets `credential.helper=/usr/local/bin/runhq-git-credential`
    // in the GLOBAL gitconfig. Resetting the helper list would break every push.
    const fetchArgs = hostGitArgs(['fetch', 'origin', 'main']);
    expect(fetchArgs.join(' ')).not.toContain('credential.helper=');
    expect(fetchArgs.join(' ')).toContain('core.sshCommand=ssh');
  });

  it('DOES reset credential.helper for local ops (no creds needed; it is an exec vector)', () => {
    const statusArgs = hostGitArgs(['status', '--porcelain']);
    expect(statusArgs.join(' ')).toContain('credential.helper=');
    expect(statusArgs.join(' ')).toContain('core.sshCommand=/bin/false');
  });

  it('adds the diff-family suppressions only to diff/log/show', () => {
    expect(hostGitArgs(['diff', 'HEAD'])).toContain('--no-textconv');
    expect(hostGitArgs(['log', '-1'])).toContain('--no-textconv');
    expect(hostGitArgs(['status'])).not.toContain('--no-textconv');
    // and the flags must land AFTER the subcommand, or git rejects them
    const a = hostGitArgs(['diff', 'HEAD']);
    expect(a.indexOf('--no-ext-diff')).toBeGreaterThan(a.indexOf('diff'));
  });
});
