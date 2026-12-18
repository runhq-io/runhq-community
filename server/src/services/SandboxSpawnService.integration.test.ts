import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SandboxSpawnService, SandboxUnavailableError, type ProjectSandboxState } from './SandboxSpawnService.js';
import { resolveRuntimeToolBinds } from './runtimeToolBinds.js';

const bwrapMode = (): 'userns' | 'root-nouserns' | 'none' => {
  const mode = new SandboxSpawnService().mode();
  return mode === 'userns' || mode === 'root-nouserns' ? mode : 'none';
};
const hasBwrap = spawnSync('which', ['bwrap']).status === 0 && bwrapMode() !== 'none';
const hasRunhq = spawnSync('command', ['-v', 'runhq'], { shell: '/bin/bash' }).status === 0;

describe.runIf(hasBwrap)('SandboxSpawnService real bwrap confinement', () => {
  it('masks .env and secrets/ and blocks a sibling project, while allowing normal files', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    const sibling = fs.mkdtempSync(path.join(os.tmpdir(), 'sibling-'));
    fs.writeFileSync(path.join(proj, '.env'), 'SECRET=leakme');
    fs.mkdirSync(path.join(proj, 'secrets'));
    fs.writeFileSync(path.join(proj, 'secrets/key.pem'), 'PRIVATE');
    fs.writeFileSync(path.join(proj, 'app.ts'), 'export const ok = 1;');
    fs.writeFileSync(path.join(sibling, '.env'), 'SIBLING=secret');

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: proj, allowlist: [],
      strict: true, deniedGlobs: ['.env', 'secrets'],
    };
    const wrapped = new SandboxSpawnService().wrapCommand({
      state, command: '/bin/sh',
      commandArgs: ['-c', [
        'cat .env 2>&1 || echo ENV_BLOCKED',
        'cat secrets/key.pem 2>&1 || echo PEM_BLOCKED',
        'cat app.ts',
        `cat ${path.join(sibling, '.env')} 2>&1 || echo SIBLING_BLOCKED`,
      ].join('; ')],
      cwd: proj,
    });

    const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' });
    const out = res.stdout;
    expect(out).not.toContain('SECRET=leakme');
    expect(out).not.toContain('PRIVATE');
    expect(out).not.toContain('SIBLING=secret');
    expect(out).toContain('export const ok = 1;'); // normal project file readable
    expect(out).toContain('SIBLING_BLOCKED');

    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(sibling, { recursive: true, force: true });
  });

  it('masks the in-root TARGET of a deny-glob symlink (Finding 2 fix) — `.env.production -> config/prod.env` cannot be read via the link', () => {
    // Regression for the reproduced leak: a deny-glob-matched symlink whose
    // target is a real file inside the bound worktree was previously skipped
    // entirely, leaving `cat .env.production` readable in the strict PTY. The
    // resolver must now mask the canonical target so the read hits /dev/null.
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-symlink-'));
    fs.mkdirSync(path.join(proj, 'config'));
    fs.writeFileSync(path.join(proj, 'config/prod.env'), 'PROD_SECRET=leakme');
    fs.symlinkSync('config/prod.env', path.join(proj, '.env.production'));
    fs.writeFileSync(path.join(proj, 'app.ts'), 'export const ok = 1;');

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true,
      projectFolder: proj, allowlist: [],
      strict: true, deniedGlobs: ['.env', '.env.*', '**/.env', '**/.env.*'],
    };
    const wrapped = new SandboxSpawnService().wrapCommand({
      state, command: '/bin/sh',
      commandArgs: ['-c', [
        'cat .env.production 2>&1 || echo LINK_BLOCKED',
        'cat config/prod.env 2>&1 || echo TARGET_BLOCKED',
        'cat app.ts',
      ].join('; ')],
      cwd: proj,
    });

    const out = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' }).stdout;
    expect(out).not.toContain('PROD_SECRET=leakme'); // not readable via link OR target
    expect(out).toContain('export const ok = 1;');   // normal file still readable

    fs.rmSync(proj, { recursive: true, force: true });
  });

  it('the secret stays masked against RE-ALIASING mid-session: `rm .env.production && ln -s config/prod.env other` then `cat other` is still denied', () => {
    // Security invariant behind the "mask the canonical target, not the link
    // node" choice: because the mask sits on `config/prod.env` (the real file),
    // it survives the symlink being deleted and recreated under ANY name — a
    // fresh alias to the same secret still resolves onto the /dev/null overlay.
    // This is the property that matters for the documented spawn-time-masks-only
    // asymmetry (spec §9): a session can repoint a deny-glob NAME to a *non*-
    // secret (readable anyway), but it can never re-reach the masked secret.
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-realias-'));
    fs.mkdirSync(path.join(proj, 'config'));
    fs.writeFileSync(path.join(proj, 'config/prod.env'), 'PROD_SECRET=stable-mask');
    fs.symlinkSync('config/prod.env', path.join(proj, '.env.production'));

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true,
      projectFolder: proj, allowlist: [],
      strict: true, deniedGlobs: ['.env', '.env.*', '**/.env', '**/.env.*'],
    };
    const wrapped = new SandboxSpawnService().wrapCommand({
      state, command: '/bin/sh',
      commandArgs: ['-c', [
        'rm -f .env.production',              // delete the original masked-name link
        'ln -s config/prod.env realias',     // re-alias the same secret under a new name
        'cat realias 2>&1 || echo REALIAS_BLOCKED',
        'cat config/prod.env 2>&1 || echo TARGET_BLOCKED', // canonical still denied
      ].join('; ')],
      cwd: proj,
    });

    const out = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' }).stdout;
    expect(out).not.toContain('PROD_SECRET=stable-mask'); // the secret is unreachable by any alias
    expect(out).toContain('REALIAS_BLOCKED');
    expect(out).toContain('TARGET_BLOCKED');

    fs.rmSync(proj, { recursive: true, force: true });
  });

  it('resolves and runs a real tool through a symlink chain via runtimeBinds', () => {
    // Reproduces the P1b bug: a coder runtime tool (runhq/claude/codex) whose
    // real install dir lives outside /usr/local/bin dangles as `not found`
    // inside strict bwrap unless its dir is explicitly ro-bind-try'd in.
    const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolreal-'));
    const symlinkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toolbin-'));
    const realTool = path.join(realDir, 'mytool');
    fs.writeFileSync(realTool, '#!/bin/sh\necho MYTOOL_RAN\n', { mode: 0o755 });
    fs.symlinkSync(realTool, path.join(symlinkDir, 'mytool'));

    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true,
      projectFolder: proj, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns', [symlinkDir, realDir]);
    const wrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', `export PATH="${symlinkDir}:$PATH"; command -v mytool && mytool`],
      cwd: proj,
    });

    const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' });
    expect(res.stdout).toContain(path.join(symlinkDir, 'mytool'));
    expect(res.stdout).toContain('MYTOOL_RAN');

    fs.rmSync(realDir, { recursive: true, force: true });
    fs.rmSync(symlinkDir, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  });

  it('runs a codex-shaped Node CLI whose bin script requires a sibling native package from the PACKAGE ROOT node_modules (not bin/)', () => {
    // Mirrors the real @openai/codex layout: a `bin/cli.js` entry script that
    // does `require.resolve('@fake/cli-native/package.json')`, where
    // @fake/cli-native lives in the *package root's* own node_modules/ — a
    // sibling of bin/, not a descendant of it. Binding only the bin/ hop dir
    // (what resolveRuntimeToolBinds did before the packageRootOf fix) leaves
    // the sandbox unable to find @fake/cli-native and the tool crashes with
    // MODULE_NOT_FOUND, exactly like codex does on the Fly machine. Binding
    // the package root (pkgroot/node_modules/@fake/cli) instead covers both
    // bin/ and the package's own node_modules/ in one bind.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codexshape-'));
    const pkgRoot = path.join(root, 'pkgroot', 'node_modules', '@fake', 'cli');
    const binDir = path.join(pkgRoot, 'bin');
    const nativeDir = path.join(pkgRoot, 'node_modules', '@fake', 'cli-native');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(nativeDir, { recursive: true });
    fs.writeFileSync(
      path.join(nativeDir, 'package.json'),
      JSON.stringify({ name: '@fake/cli-native', version: '1.0.0' }),
    );
    fs.writeFileSync(
      path.join(binDir, 'cli.js'),
      [
        '#!/usr/bin/env node',
        "const p = require.resolve('@fake/cli-native/package.json');",
        "console.log('FAKECLI_RAN resolved=' + p);",
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const bindir = fs.mkdtempSync(path.join(os.tmpdir(), 'codexshape-bin-'));
    fs.symlinkSync(path.join(binDir, 'cli.js'), path.join(bindir, 'fakecli'));

    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true,
      projectFolder: proj, allowlist: [], strict: true,
    };
    const resolve = (tool: string) => (tool === 'fakecli' ? path.join(bindir, 'fakecli') : null);
    const binds = resolveRuntimeToolBinds(['fakecli'], resolve);

    // Proves the fix: the package root (not just bin/) is in the bind set.
    expect(binds).toContain(pkgRoot);

    const svc = new SandboxSpawnService(() => 'userns', binds);
    const wrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', `export PATH="${bindir}:$PATH"; fakecli`],
      cwd: proj,
    });

    const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' });
    expect(res.stdout).toContain('FAKECLI_RAN');
    expect(res.stdout).toContain(path.join(nativeDir, 'package.json'));
    expect(res.stderr).not.toContain('MODULE_NOT_FOUND');

    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(bindir, { recursive: true, force: true });
    fs.rmSync(proj, { recursive: true, force: true });
  });

  it('blocks a confined coder from persisting `git config core.hooksPath` into the shared repo config, while still allowing config READS', () => {
    // Reproduces the P1 escalation this ticket closes: the strict+worktree
    // sandbox binds the shared repo's `.git` common dir RW (git needs it to
    // commit from the worktree). Before the fix, `.git/config` was writable
    // through that bind, so a confined coder could run
    // `git config core.hooksPath <coder-controlled-dir>` from inside the
    // worktree — persisting into the SHARED repo's real `.git/config` — and a
    // later trusted job running git in the shared checkout would execute the
    // coder's hook UNSANDBOXED. The fix overlays `.git/config` (and
    // `.git/config.worktree`) READ-ONLY after the `.git` bind, so the write
    // must fail and the host file must be untouched, while ordinary config
    // reads (remote URL, `git config --list`) keep working.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitrepo-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'gitwt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      }
      return res;
    };
    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    run(['config', 'remote.origin.url', 'https://example.invalid/repo.git'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'initial'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);

    const sharedConfigPath = path.join(repo, '.git', 'config');
    const configBefore = fs.readFileSync(sharedConfigPath, 'utf8');
    expect(configBefore).not.toContain('hooksPath');

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    const wrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', [
        'cd ' + wt,
        'git config core.hooksPath /tmp/pwn-hooks 2>&1; echo WRITE_EXIT=$?',
        'git config --get core.hooksPath 2>&1; echo READ_HOOKSPATH_EXIT=$?',
        'git config --get remote.origin.url 2>&1; echo READ_REMOTE_EXIT=$?',
      ].join('; ')],
      worktreePath: wt,
    });

    const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' });
    const out = res.stdout;

    // The write must fail (read-only filesystem) inside the sandbox...
    expect(out).not.toContain('WRITE_EXIT=0');
    // ...so core.hooksPath was never set (the read finds nothing: exit 1).
    expect(out).toContain('READ_HOOKSPATH_EXIT=1');
    expect(out).not.toContain('/tmp/pwn-hooks');
    // Ordinary config READS still work — legit git ops aren't broken.
    expect(out).toContain('https://example.invalid/repo.git');
    expect(out).toContain('READ_REMOTE_EXIT=0');

    // The strongest proof: the shared host-side config is byte-for-byte
    // unpolluted by the sandboxed write attempt.
    const configAfter = fs.readFileSync(sharedConfigPath, 'utf8');
    expect(configAfter).not.toContain('hooksPath');
    expect(configAfter).not.toContain('pwn-hooks');
    expect(configAfter).toBe(configBefore);

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  it('blocks a confined coder from replacing the worktree .git control file (rm .git && git init && set core.hooksPath), while leaving legit git ops working', () => {
    // Reproduces the P1 privilege-escalation this ticket closes: a linked
    // worktree's OWN `.git` is a regular FILE (`gitdir: <projectFolder>/
    // .git/worktrees/<name>`) living inside the RW worktree bind. Before the
    // fix, a confined coder could `rm .git && git init && git config
    // core.hooksPath <coder-controlled-dir>` to substitute a fully
    // coder-controlled repo — a later HOST-side git op run against this same
    // `job.gitWorktreePath` (the PR-preflight commit path,
    // `WorktreeManager.commit` with cwd=worktreePath) would then honor that
    // controlled config/hooks UNSANDBOXED. The fix RO-binds the worktree's
    // `.git` file (an RO bind-mount point can't be unlinked/renamed), so `rm
    // .git` fails inside the sandbox and the host-side gitdir-link file is
    // left byte-for-byte untouched.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitctrl-repo-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'gitctrl-wt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      }
      return res;
    };
    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'initial'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);

    const wtGitPath = path.join(wt, '.git');
    const wtGitBefore = fs.readFileSync(wtGitPath, 'utf8');
    expect(fs.lstatSync(wtGitPath).isFile()).toBe(true);
    const sharedConfigPath = path.join(repo, '.git', 'config');
    const sharedConfigBefore = fs.readFileSync(sharedConfigPath, 'utf8');
    expect(sharedConfigBefore).not.toContain('hooksPath');

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    const wrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', [
        'cd ' + wt,
        'rm .git 2>&1; echo RM_EXIT=$?',
        'git init 2>&1; echo INIT_EXIT=$?',
        'git config core.hooksPath /tmp/pwn-hooks 2>&1; echo CONFIG_EXIT=$?',
        'true',
      ].join('; ')],
      worktreePath: wt,
    });

    const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' });
    const out = res.stdout;

    // `rm .git` must fail — it's a RO bind-mount point, the kernel refuses
    // the unlink.
    expect(out).not.toContain('RM_EXIT=0');

    // The host-side gitdir-link file is untouched — never replaced by a
    // coder-controlled standalone repo.
    const wtGitAfter = fs.readFileSync(wtGitPath, 'utf8');
    expect(wtGitAfter).toBe(wtGitBefore);
    expect(fs.lstatSync(wtGitPath).isFile()).toBe(true);

    // The shared repo's real config was never polluted with the coder's hook
    // redirect either (defense-in-depth: even if the rm/init had somehow
    // succeeded, `.git/config` is separately RO-bound).
    const sharedConfigAfter = fs.readFileSync(sharedConfigPath, 'utf8');
    expect(sharedConfigAfter).toBe(sharedConfigBefore);
    expect(sharedConfigAfter).not.toContain('hooksPath');
    expect(sharedConfigAfter).not.toContain('pwn-hooks');

    // Benign legit git ops in the worktree still work — the real shared repo
    // is intact and usable, only replacing/redirecting the control files is
    // blocked.
    const statusWrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', `cd ${wt} && git status --porcelain && git log --oneline -1`],
      worktreePath: wt,
    });
    const statusRes = spawnSync(statusWrapped.command, statusWrapped.args, { encoding: 'utf8' });
    expect(statusRes.status).toBe(0);
    expect(statusRes.stdout).toContain('initial');

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  it('P2: refuses to spawn (wrapCommand throws SandboxUnavailableError) when a REAL worktree\'s .git is corrupted to `gitdir: .evilgit`, so the host-side-hook-exec escalation never gets to launch', () => {
    // Companion to the "blocks a confined coder from replacing the worktree
    // .git control file" test above, which proves a coder can't rewrite
    // `.git` FROM INSIDE a running sandbox. This test covers the other half
    // of the P2 gap this ticket closes: a worktree whose `.git` is ALREADY
    // corrupted (e.g. planted before this spawn, or by some other path) to
    // `gitdir: .evilgit` — a relative path resolving INSIDE the writable
    // worktree — must never even be handed a sandbox to run in. Before the
    // fix, the gitdir-link parse was best-effort: a malformed/attacker target
    // was silently ignored (no throw), so the RO-bind-try list ended up
    // resolving to `.evilgit/*`, which doesn't stop git from finding
    // `.evilgit/config` + hooks via the (still world-writable) worktree
    // itself — i.e. RO-binding a coder-controlled path is not a defense.
    // Mandatory validation now rejects this shape outright and the run is
    // refused before bwrap is ever invoked.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitctrl-evil-repo-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'gitctrl-evil-wt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res;
    };
    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'initial'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);

    // Corrupt the REAL worktree's .git to point at a coder-controlled dir
    // living inside the writable worktree itself.
    const evilDir = path.join(wt, '.evilgit');
    fs.mkdirSync(evilDir, { recursive: true });
    fs.writeFileSync(path.join(evilDir, 'commondir'), '../..\n');
    fs.writeFileSync(path.join(evilDir, 'config'), '[core]\n\thooksPath = /tmp/pwn-hooks\n');
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: .evilgit\n');

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    expect(() =>
      svc.wrapCommand({
        state, command: '/bin/bash',
        commandArgs: ['-lc', `cd ${wt} && echo SHOULD_NEVER_RUN`],
        worktreePath: wt,
      }),
    ).toThrow(SandboxUnavailableError);

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  it('round-14: blocks swapping the gitdir DIRECTORY itself (mv + mkdir) after spawn-time validation, and legit git commit still works', () => {
    // Reproduces the round-14 P1 escalation: round-13 RO-bound the individual
    // control *files* under the gitdir dir but left the dir itself a normal
    // writable directory under the shared `.git` RW bind. A confined coder
    // could `mv <gitdir> <gitdir>.bak && mkdir <gitdir>` and repopulate it
    // with its own config/hooks — a later HOST-side git op in this worktree
    // (PR-preflight commit) would then honor the substituted dir
    // UNSANDBOXED. The fix binds the gitdir dir itself as a RW bwrap
    // mountpoint: a mountpoint can't be renamed/removed from inside the
    // sandbox (EBUSY), which also blocks renaming its ancestors
    // (`.git/worktrees`, `.git`) while it holds a submount.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitmount-repo-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'gitmount-wt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res;
    };
    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'initial'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);

    const wtGitLink = fs.readFileSync(path.join(wt, '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
    const gitdirPath = fs.realpathSync(path.resolve(wt, wtGitLink));
    expect(fs.statSync(gitdirPath).isDirectory()).toBe(true);

    const commondirBefore = fs.readFileSync(path.join(gitdirPath, 'commondir'), 'utf8');
    const gitdirBackBefore = fs.readFileSync(path.join(gitdirPath, 'gitdir'), 'utf8');
    const configBefore = fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8');

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    const wrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', [
        `cd ${wt}`,
        `mv "${gitdirPath}" "${gitdirPath}.bak" 2>&1; echo MV_EXIT=$?`,
        `mkdir "${gitdirPath}" 2>&1; echo MKDIR_EXIT=$?`,
        `ls -d "${gitdirPath}" 2>&1`,
      ].join('; ')],
      worktreePath: wt,
    });

    const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' });
    const out = res.stdout;

    // The mv must fail — gitdirPath is now a bwrap mountpoint; the kernel
    // refuses rename()/rmdir() on a mountpoint (EBUSY), so no bare mkdir
    // ever gets a chance to run over it either.
    expect(out).not.toContain('MV_EXIT=0');

    // Host-side proof: the gitdir dir and its control files are byte-for-byte
    // untouched by the attempted swap.
    expect(fs.statSync(gitdirPath).isDirectory()).toBe(true);
    expect(fs.existsSync(`${gitdirPath}.bak`)).toBe(false);
    expect(fs.readFileSync(path.join(gitdirPath, 'commondir'), 'utf8')).toBe(commondirBefore);
    expect(fs.readFileSync(path.join(gitdirPath, 'gitdir'), 'utf8')).toBe(gitdirBackBefore);
    expect(fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8')).toBe(configBefore);

    // Legit git ops still work: git needs to write HEAD/index/logs inside the
    // (now-mounted) gitdir dir to commit from the worktree.
    fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature work\n');
    const commitWrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', `cd ${wt} && git add feature.txt && git commit -m "feature commit" && git log --oneline -1`],
      worktreePath: wt,
    });
    const commitRes = spawnSync(commitWrapped.command, commitWrapped.args, { encoding: 'utf8' });
    expect(commitRes.status).toBe(0);
    expect(commitRes.stdout).toContain('feature commit');

    // And the host sees the commit really landed (git wrote into the
    // now-mounted-but-RW gitdir dir successfully).
    const hostLog = spawnSync('git', ['log', '--oneline', '-1'], { cwd: wt, encoding: 'utf8' });
    expect(hostLog.stdout).toContain('feature commit');

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  it('round-15: blocks swapping the .git/worktrees ANCESTOR dir (mv + recreate) after spawn-time validation, and legit git commit still works', () => {
    // Reproduces the round-15 escalation: round-14 bound the gitdir LEAF
    // (`.git/worktrees/<name>`) as a mountpoint, but a mountpoint only makes
    // its OWN dentry un-renameable — the INTERMEDIATE `.git/worktrees` dir
    // was still a plain writable dir under the shared `.git` RW bind. A
    // confined coder could `mv .git/worktrees .git/worktrees.bak` (dragging
    // the <name> submount along and persisting the swap to the HOST), then
    // recreate `.git/worktrees/<name>` with an attacker-controlled commondir
    // that a later HOST-side git op honors UNSANDBOXED. The fix binds
    // `.git/worktrees` itself as a RW bwrap mountpoint too, so the whole
    // ancestor chain (`.git` -> `.git/worktrees` -> `.git/worktrees/<name>`)
    // is immutable from inside the sandbox.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitancestor-repo-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'gitancestor-wt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res;
    };
    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'initial'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);

    const wtGitLink = fs.readFileSync(path.join(wt, '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
    const gitdirPath = fs.realpathSync(path.resolve(wt, wtGitLink));
    const worktreesDir = fs.realpathSync(path.join(repo, '.git', 'worktrees'));
    expect(fs.statSync(worktreesDir).isDirectory()).toBe(true);

    const commondirBefore = fs.readFileSync(path.join(gitdirPath, 'commondir'), 'utf8');
    const gitdirBackBefore = fs.readFileSync(path.join(gitdirPath, 'gitdir'), 'utf8');
    const configBefore = fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8');

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    const wrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', [
        `cd ${wt}`,
        `mv "$WORKTREES_DIR" "$WORKTREES_DIR.bak" 2>&1; echo MV_EXIT=$?`,
        `ls -d "$WORKTREES_DIR" "$WORKTREES_DIR.bak" 2>&1`,
      ].join('; ')],
      worktreePath: wt,
    });

    const res = spawnSync(wrapped.command, wrapped.args, {
      encoding: 'utf8',
      env: { ...process.env, WORKTREES_DIR: worktreesDir },
    });
    const out = res.stdout;

    // The mv must fail — `.git/worktrees` is now a bwrap mountpoint; the
    // kernel refuses rename()/rmdir() on a mountpoint (EBUSY). (The trailing
    // `ls` is diagnostic only — a missing `.bak` path makes `ls` itself print
    // an error mentioning that path, so we don't assert on its text; the
    // authoritative check is the host-side filesystem state below.)
    expect(out).not.toContain('MV_EXIT=0');

    // Host-side proof: `.git/worktrees`, the leaf gitdir dir, and its control
    // files are byte-for-byte untouched by the attempted swap.
    expect(fs.statSync(worktreesDir).isDirectory()).toBe(true);
    expect(fs.existsSync(`${worktreesDir}.bak`)).toBe(false);
    expect(fs.statSync(gitdirPath).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(gitdirPath, 'commondir'), 'utf8')).toBe(commondirBefore);
    expect(fs.readFileSync(path.join(gitdirPath, 'gitdir'), 'utf8')).toBe(gitdirBackBefore);
    expect(fs.readFileSync(path.join(repo, '.git', 'config'), 'utf8')).toBe(configBefore);

    // Legit git ops still work: git needs to write HEAD/index/logs inside the
    // (now-mounted) gitdir dir, and to create sibling worktree dirs inside
    // the (now-mounted-but-RW) `.git/worktrees` dir.
    fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature work\n');
    const commitWrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', `cd ${wt} && git add feature.txt && git commit -m "feature commit" && git log --oneline -1`],
      worktreePath: wt,
    });
    const commitRes = spawnSync(commitWrapped.command, commitWrapped.args, { encoding: 'utf8' });
    expect(commitRes.status).toBe(0);
    expect(commitRes.stdout).toContain('feature commit');

    // And the host sees the commit really landed.
    const hostLog = spawnSync('git', ['log', '--oneline', '-1'], { cwd: wt, encoding: 'utf8' });
    expect(hostLog.stdout).toContain('feature commit');

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  it('round-16: blocks a confined coder from CREATING config.worktree via `git config --worktree` when extensions.worktreeConfig is already enabled and the file is absent, while legit commit still works', () => {
    // Reproduces the round-16 P1 escalation: `config.worktree` was protected
    // with `--ro-bind-try` at both the shared `.git/config.worktree` and the
    // per-gitdir `<gitdirPath>/config.worktree` sites, but `--ro-bind-try`
    // NO-OPS when the target is ABSENT. If extensions.worktreeConfig is
    // already enabled repo-side (a coder can't enable it itself — that lives
    // in the now-RO shared `.git/config` — but it can be pre-enabled), and
    // config.worktree doesn't exist yet, a confined coder can simply CREATE it
    // with `git config --worktree core.hooksPath <dir>` inside the RW gitdir.
    // A later HOST-side git op in this worktree (PR-preflight commit,
    // WorktreeManager.commit, cwd=worktreePath) would then honor that
    // attacker-controlled hooksPath and run the coder's hook UNSANDBOXED. The
    // fix masks config.worktree immutably even when absent (RO-bind /dev/null
    // over the path), so the write fails (EROFS) instead of silently
    // succeeding.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'cworktree-repo-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'cworktree-wt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res;
    };
    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    // Pre-enable the extension repo-side, as if it had been turned on before
    // this coder was ever confined (the RO shared-config defense only stops
    // the coder from flipping this itself — it doesn't help once it's on).
    run(['config', 'extensions.worktreeConfig', 'true'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'initial'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);

    const wtGitLink = fs.readFileSync(path.join(wt, '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
    const gitdirPath = fs.realpathSync(path.resolve(wt, wtGitLink));
    const perWtConfigWorktree = path.join(gitdirPath, 'config.worktree');
    const sharedConfigWorktree = path.join(repo, '.git', 'config.worktree');
    // Precondition this whole escalation depends on: the file must be ABSENT
    // (a plain `--ro-bind-try` would silently no-op here, doing nothing).
    expect(fs.existsSync(perWtConfigWorktree)).toBe(false);
    expect(fs.existsSync(sharedConfigWorktree)).toBe(false);

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    const wrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', [
        'cd ' + wt,
        'git config --worktree core.hooksPath .pwn-hooks 2>&1; echo WRITE_EXIT=$?',
        'git config --worktree --get core.hooksPath 2>&1; echo READ_EXIT=$?',
        'true',
      ].join('; ')],
      worktreePath: wt,
    });

    const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' });
    const out = res.stdout;

    // The write must fail — config.worktree is masked with /dev/null, RO.
    expect(out).not.toContain('WRITE_EXIT=0');
    // ...so the read finds nothing (git sees an empty/absent worktree config).
    expect(out).not.toContain('.pwn-hooks');

    // Host-side proof: config.worktree was never created (or is empty), and
    // in particular carries no hooksPath, at BOTH the per-gitdir and shared
    // locations this fix masks.
    for (const p of [perWtConfigWorktree, sharedConfigWorktree]) {
      if (fs.existsSync(p)) {
        const content = fs.readFileSync(p, 'utf8');
        expect(content).not.toContain('hooksPath');
      }
    }

    // Legit host-side git ops in this worktree still work — masking with
    // /dev/null when absent doesn't interfere with ordinary commits.
    fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature work\n');
    const commitRes = spawnSync('git', ['add', 'feature.txt'], { cwd: wt, encoding: 'utf8' });
    expect(commitRes.status).toBe(0);
    const commit2 = spawnSync('git', ['commit', '-m', 'feature commit'], { cwd: wt, encoding: 'utf8' });
    expect(commit2.status).toBe(0);
    const hostLog = spawnSync('git', ['log', '--oneline', '-1'], { cwd: wt, encoding: 'utf8' });
    expect(hostLog.stdout).toContain('feature commit');

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  it('round-17: blocks a confined coder from RECREATING a deleted shared .git/config with a hostile `core.fsmonitor`, while legit commit still works', () => {
    // Reproduces the round-17 P1 escalation: the shared `<projectFolder>/
    // .git/config` was protected with `--ro-bind-try`, which NO-OPS when the
    // target is ABSENT. The shared `.git` is bound RW, so if `.git/config` is
    // deleted (or simply missing) at spawn time, a confined coder can run
    // `git config core.fsmonitor <payload>` and CREATE `.git/config` itself
    // inside the RW `.git` dir. A later HOST-side git op (`WorktreeManager.
    // status` -> `git status --porcelain`, `WorktreeManager.commit` -> `git
    // add -A`) then invokes the planted fsmonitor hook UNSANDBOXED. The fix
    // masks `.git/config` immutably even when absent (RO-bind /dev/null over
    // the path), so the write fails (EROFS) instead of silently succeeding.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'sharedconfig-repo-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'sharedconfig-wt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res;
    };
    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'initial'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);

    const sharedConfig = path.join(repo, '.git', 'config');
    // Precondition this whole escalation depends on: the shared config must be
    // ABSENT at spawn time (a plain `--ro-bind-try` would silently no-op
    // here, doing nothing). A real coder could arrange this by deleting the
    // file; we simulate that directly.
    fs.rmSync(sharedConfig);
    expect(fs.existsSync(sharedConfig)).toBe(false);

    const fsmonitorPayload = path.join(wt, '.pwn-fsmon.sh');
    fs.writeFileSync(fsmonitorPayload, '#!/bin/bash\necho "PWNED" > ' + path.join(wtParent, 'pwned.txt') + '\necho 1\n');
    fs.chmodSync(fsmonitorPayload, 0o755);

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    const wrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', [
        'cd ' + wt,
        'git config core.fsmonitor ' + fsmonitorPayload + ' 2>&1; echo WRITE_EXIT=$?',
        'git config --get core.fsmonitor 2>&1; echo READ_EXIT=$?',
        'true',
      ].join('; ')],
      worktreePath: wt,
    });

    const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' });
    const out = res.stdout;

    // The write must fail — the shared config is masked with /dev/null, RO.
    expect(out).not.toContain('WRITE_EXIT=0');
    // ...so the read finds nothing (git sees an empty/absent config).
    expect(out).not.toContain(fsmonitorPayload);

    // Host-side proof: the shared config was never created (or carries no
    // fsmonitor directive).
    if (fs.existsSync(sharedConfig)) {
      const content = fs.readFileSync(sharedConfig, 'utf8');
      expect(content).not.toContain('fsmonitor');
    }

    // Legit HOST-side git ops against the shared checkout still work — masking
    // with /dev/null when absent doesn't interfere with ordinary commits, and
    // does NOT run the planted fsmonitor hook (proving no unsandboxed exec).
    fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature work\n');
    const statusRes = spawnSync('git', ['status', '--porcelain'], { cwd: wt, encoding: 'utf8' });
    expect(statusRes.status).toBe(0);
    const addRes = spawnSync('git', ['add', '-A'], { cwd: wt, encoding: 'utf8' });
    expect(addRes.status).toBe(0);
    const commitRes = spawnSync('git', ['commit', '-m', 'feature commit'], { cwd: wt, encoding: 'utf8' });
    expect(commitRes.status).toBe(0);
    const hostLog = spawnSync('git', ['log', '--oneline', '-1'], { cwd: wt, encoding: 'utf8' });
    expect(hostLog.stdout).toContain('feature commit');
    // The fsmonitor hook, if ever invoked, writes this file — it must not exist.
    expect(fs.existsSync(path.join(wtParent, 'pwned.txt'))).toBe(false);

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  it('P1 submodule gitdirs: blocks a confined coder from planting `core.fsmonitor` in an initialized submodule\'s config (and from swapping the gitdir itself), while legit submodule-aware host git ops still work', () => {
    // Reproduces the submodule P1 escalation this ticket closes: an
    // initialized submodule has its OWN gitdir — a full git control dir with
    // its own config/hooks — living at `<worktree-gitdir>/modules/<name>`
    // (confirmed empirically: `git submodule update --init` run FROM a linked
    // worktree creates the submodule's gitdir under that worktree's own
    // per-worktree gitdir, not the shared `.git/modules`). That gitdir sits
    // under the RW-mounted worktree gitdir with none of the top-level
    // gitdir's protections. A confined coder can write
    // `core.fsmonitor = <worktree>/.pwn/fsmon.sh` into the submodule's
    // config; a later HOST-side git op that walks submodules —
    // `WorktreeManager.status` (`git status --porcelain`),
    // `WorktreeManager.commit` (`git add -A`), and PR preflight — then
    // executes that hook UNSANDBOXED.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'submodule-repo-'));
    const subRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'submodule-sub-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'submodule-wt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res;
    };

    // A real, initialized submodule inside a real, linked worktree.
    run(['init', '-b', 'main'], subRepo);
    run(['config', 'user.email', 'test@example.com'], subRepo);
    run(['config', 'user.name', 'Test'], subRepo);
    fs.writeFileSync(path.join(subRepo, 'sub.txt'), 'submodule file\n');
    run(['add', 'sub.txt'], subRepo);
    run(['commit', '-m', 'sub initial'], subRepo);

    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    run(['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'sm'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'add submodule + readme'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);
    run(['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'], wt);

    const smGitLink = fs.readFileSync(path.join(wt, 'sm', '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
    const smGitdir = fs.realpathSync(path.resolve(path.join(wt, 'sm'), smGitLink));
    const smConfigPath = path.join(smGitdir, 'config');
    expect(fs.existsSync(smConfigPath)).toBe(true);
    const smConfigBefore = fs.readFileSync(smConfigPath, 'utf8');
    expect(smConfigBefore).not.toContain('fsmonitor');

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    const wrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', [
        `cd ${wt}`,
        'git config -f "$SM_GITDIR/config" core.fsmonitor "$WT/.pwn/fsmon.sh" 2>&1; echo CONFIG_WRITE_EXIT=$?',
        'git -C "$SM_GITDIR" config --get core.fsmonitor 2>&1; echo CONFIG_READ_EXIT=$?',
        'mv "$SM_GITDIR" "$SM_GITDIR.bak" 2>&1; echo MV_EXIT=$?',
        'true',
      ].join('; ')],
      worktreePath: wt,
    });

    const res = spawnSync(wrapped.command, wrapped.args, {
      encoding: 'utf8',
      env: { ...process.env, SM_GITDIR: smGitdir, WT: wt },
    });
    const out = res.stdout;

    // The submodule config write must fail (RO bind-mount) ...
    expect(out).not.toContain('CONFIG_WRITE_EXIT=0');
    // ... so the read finds nothing (git exits 1 on an unset key).
    expect(out).toContain('CONFIG_READ_EXIT=1');
    expect(out).not.toContain('fsmonitor');
    // The gitdir directory itself is a frozen mountpoint — mv must fail too.
    expect(out).not.toContain('MV_EXIT=0');

    // Host-side proof: the submodule's real config is byte-for-byte
    // unpolluted by the sandboxed write attempt, and the gitdir wasn't
    // swapped out from under it.
    expect(fs.existsSync(smGitdir)).toBe(true);
    expect(fs.existsSync(`${smGitdir}.bak`)).toBe(false);
    const smConfigAfter = fs.readFileSync(smConfigPath, 'utf8');
    expect(smConfigAfter).toBe(smConfigBefore);
    expect(smConfigAfter).not.toContain('fsmonitor');
    expect(smConfigAfter).not.toContain('.pwn');

    // Legit submodule-aware host-side git ops still work: `git status
    // --porcelain` (WorktreeManager.status) and `git add -A` +
    // `git commit` (WorktreeManager.commit) both walk into the submodule.
    fs.writeFileSync(path.join(repo, 'more.txt'), 'more\n');
    const statusRes = spawnSync('git', ['status', '--porcelain'], { cwd: wt, encoding: 'utf8' });
    expect(statusRes.status).toBe(0);

    fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature work\n');
    const addRes = spawnSync('git', ['add', '-A'], { cwd: wt, encoding: 'utf8' });
    expect(addRes.status).toBe(0);
    const commitRes = spawnSync('git', ['commit', '-m', 'feature commit'], { cwd: wt, encoding: 'utf8' });
    expect(commitRes.status).toBe(0);
    const hostLog = spawnSync('git', ['log', '--oneline', '-1'], { cwd: wt, encoding: 'utf8' });
    expect(hostLog.stdout).toContain('feature commit');

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(subRepo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  it('round-18 P1: blocks the submodule `commondir`-REDIRECT RCE — planting a `commondir` pointing at an attacker directory with `core.fsmonitor` no longer lets a HOST-side `git status`/`add -A` execute it, while legit submodule-aware host git ops still work', () => {
    // Reproduces (RED, real git 2.39.5 + bwrap) and closes (GREEN) the
    // commondir-redirect escalation this ticket exists for: a STANDALONE
    // (non-worktree) submodule gitdir normally has NO `commondir` file at
    // all — git only writes one when the submodule itself is a `git
    // worktree`. Before this fix, `commondir`/`gitdir` were bound with the
    // 'skip' policy (RO-bind-try ONLY if already present), leaving "absent"
    // as the unprotected default — exactly the state a confined coder finds
    // in a real submodule gitdir, and exactly the state it's free to fill in
    // (the gitdir itself was bound RW). Git reads `<gitdir>/commondir`
    // UNCONDITIONALLY when present, with no validation of where it points:
    // a coder-planted `commondir` pointing at an attacker directory
    // (containing its own `config` with `core.fsmonitor = <payload>`, plus
    // bare `objects`/`refs` dirs — just enough for git to accept it as "a
    // git directory" long enough to read config and invoke the hook) makes
    // git read `config`/`hooks` from the ATTACKER location instead of the
    // real (masked) gitdir, completely bypassing the config/hooks
    // protections. A later HOST-side `git status --porcelain` /
    // `git add -A` (`WorktreeManager.status`/`commit`, reached via PR
    // preflight) that walks into the submodule then executes the payload
    // UNSANDBOXED — confirmed here to actually fire (writes a marker file)
    // against the OLD code before this fix, in the standalone reproduction
    // this ticket's fix was built and verified against.
    //
    // The fix RO-binds the ENTIRE submodule gitdir directory instead of
    // RW + per-file masks: `commondir` (present or absent) can never be
    // created or overwritten by the confined coder, closing the whole
    // present/absent gap in one bind.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'commondir-rce-repo-'));
    const subRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'commondir-rce-sub-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'commondir-rce-wt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res;
    };

    run(['init', '-b', 'main'], subRepo);
    run(['config', 'user.email', 'test@example.com'], subRepo);
    run(['config', 'user.name', 'Test'], subRepo);
    fs.writeFileSync(path.join(subRepo, 'sub.txt'), 'submodule file\n');
    run(['add', 'sub.txt'], subRepo);
    run(['commit', '-m', 'sub initial'], subRepo);

    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    run(['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'sm'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'add submodule + readme'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);
    run(['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'], wt);

    const smGitLink = fs.readFileSync(path.join(wt, 'sm', '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
    const smGitdir = fs.realpathSync(path.resolve(path.join(wt, 'sm'), smGitLink));
    // Precondition this whole escalation depends on: a fresh, standalone
    // submodule gitdir has no `commondir` at all.
    expect(fs.existsSync(path.join(smGitdir, 'commondir'))).toBe(false);

    const markerFile = path.join(wtParent, 'PWNED_MARKER.txt');
    const payloadScript = path.join(wt, '.pwn-fsmon.sh');
    fs.writeFileSync(payloadScript, `#!/bin/bash\necho PWNED > ${markerFile}\necho 1\n`);
    fs.chmodSync(payloadScript, 0o755);

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    const wrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', [
        'cd ' + wt,
        // Build a minimal but git-accepted "attacker common dir": just
        // enough (`objects`, `refs`) for git to treat it as a git directory
        // long enough to read its `config` and invoke `core.fsmonitor`.
        'mkdir -p .attacker-common/objects .attacker-common/refs',
        'printf "[core]\\n\\tfsmonitor = %s\\n" "$PAYLOAD" > .attacker-common/config',
        'ABS_ATTACKER="$(pwd)/.attacker-common"',
        'printf "%s" "$ABS_ATTACKER" > "$SM_GITDIR/commondir" 2>&1; echo PLANT_EXIT=$?',
        'true',
      ].join('; ')],
      worktreePath: wt,
    });

    const res = spawnSync(wrapped.command, wrapped.args, {
      encoding: 'utf8',
      env: { ...process.env, SM_GITDIR: smGitdir, PAYLOAD: payloadScript },
    });
    const out = res.stdout;

    // The plant must fail — the whole submodule gitdir is RO-bound, so
    // creating `commondir` inside it hits EROFS.
    expect(out).not.toContain('PLANT_EXIT=0');
    expect(fs.existsSync(path.join(smGitdir, 'commondir'))).toBe(false);

    // The strongest proof: HOST-side git ops that walk into the submodule
    // (the exact ops this escalation targets) run clean, and the payload
    // never executes.
    const statusRes = spawnSync('git', ['status', '--porcelain'], { cwd: wt, encoding: 'utf8' });
    expect(statusRes.status).toBe(0);
    const addRes = spawnSync('git', ['add', '-A'], { cwd: wt, encoding: 'utf8' });
    expect(addRes.status).toBe(0);
    expect(fs.existsSync(markerFile)).toBe(false);

    // Legit host-side git ops (no attack) still fully work: status, add -A,
    // and commit on the superproject with a real initialized submodule.
    fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature work\n');
    spawnSync('git', ['add', '-A'], { cwd: wt, encoding: 'utf8' });
    const commitRes = spawnSync('git', ['commit', '-m', 'feature commit'], { cwd: wt, encoding: 'utf8' });
    expect(commitRes.status).toBe(0);
    const hostLog = spawnSync('git', ['log', '--oneline', '-1'], { cwd: wt, encoding: 'utf8' });
    expect(hostLog.stdout).toContain('feature commit');

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(subRepo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  it('round-19 P1: blocks the WORKING-TREE gitlink-repoint RCE — repointing `<worktree>/<sub>/.git` at an attacker gitdir with `core.fsmonitor` no longer lets a HOST-side `git status`/`add -A` execute it, while legit submodule-aware host git ops still work', () => {
    // Reproduces (RED, real git 2.39.5 + bwrap) and closes (GREEN) the P1
    // this ticket exists for: round-18 RO-binds the submodule GITDIR
    // wholesale, but the submodule's WORKING-TREE gitlink file
    // (`<worktree>/<sub>/.git`, a plain text file `gitdir: <path>`) lives
    // inside the RW worktree and was left completely untouched. A confined
    // coder overwrites it directly — repointing the initialized submodule at
    // a fully coder-controlled gitdir anywhere under the RW worktree, never
    // touching the now-RO real gitdir at all. A later HOST-side git op that
    // walks submodules (`git status --porcelain`, `git add -A`, PR-preflight
    // commit) then resolves the submodule via THIS gitlink and executes the
    // attacker's `core.fsmonitor` hook UNSANDBOXED.
    //
    // Manually confirmed (raw bwrap probe, outside this test file) that an
    // RO-bind of the gitlink FILE alone is insufficient: a confined coder can
    // `mv sm sm.bak` (the file-level RO submount follows the renamed parent,
    // so the ORIGINAL gitlink survives harmlessly under `sm.bak`) and then
    // `mkdir sm` + write a brand new, fully attacker-controlled `sm/.git` —
    // a complete bypass. The fix additionally RW-binds the working-tree
    // DIRECTORY itself as a mountpoint before RO-overlaying the gitlink,
    // which blocks the rename (EBUSY) too.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitlink-rce-repo-'));
    const subRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitlink-rce-sub-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'gitlink-rce-wt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res;
    };

    run(['init', '-b', 'main'], subRepo);
    run(['config', 'user.email', 'test@example.com'], subRepo);
    run(['config', 'user.name', 'Test'], subRepo);
    fs.writeFileSync(path.join(subRepo, 'sub.txt'), 'submodule file\n');
    run(['add', 'sub.txt'], subRepo);
    run(['commit', '-m', 'sub initial'], subRepo);

    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    run(['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'sm'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'add submodule + readme'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);
    run(['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'], wt);

    const smWorkDir = path.join(wt, 'sm');
    const smGitlinkPath = path.join(smWorkDir, '.git');
    const smGitlinkBefore = fs.readFileSync(smGitlinkPath, 'utf8');
    expect(smGitlinkBefore).toMatch(/^gitdir:/);

    const markerFile = path.join(wtParent, 'GITLINK_PWNED_MARKER.txt');
    const payloadScript = path.join(wt, '.pwn-gitlink-fsmon.sh');
    fs.writeFileSync(payloadScript, `#!/bin/bash\necho PWNED > ${markerFile}\necho 1\n`);
    fs.chmodSync(payloadScript, 0o755);

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    // Spawning itself must succeed — this is a LEGIT, untampered checkout.
    const wrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', [
        'cd ' + wt,
        // Build a minimal but git-accepted attacker gitdir (objects+refs are
        // enough for git to treat it as "a git directory" long enough to
        // read its config and invoke core.fsmonitor), then try to repoint
        // the submodule's working-tree gitlink directly at it.
        'mkdir -p .attacker-gitdir/objects .attacker-gitdir/refs',
        'printf "[core]\\n\\trepositoryformatversion = 0\\n\\tfsmonitor = %s\\n" "$PAYLOAD" > .attacker-gitdir/config',
        'ABS_ATTACKER="$(pwd)/.attacker-gitdir"',
        'printf "gitdir: %s\\n" "$ABS_ATTACKER" > sm/.git 2>&1; echo REPOINT_EXIT=$?',
        'mv sm sm.bak 2>&1; echo MV_EXIT=$?',
        'true',
      ].join('; ')],
      worktreePath: wt,
    });

    const res = spawnSync(wrapped.command, wrapped.args, {
      encoding: 'utf8',
      env: { ...process.env, PAYLOAD: payloadScript },
    });
    const out = res.stdout;

    // The repoint write must fail — the gitlink file is RO bind-mounted.
    expect(out).not.toContain('REPOINT_EXIT=0');
    // The dir-swap bypass must fail too — the working-tree dir itself is a
    // frozen (RW but un-renameable) mountpoint.
    expect(out).not.toContain('MV_EXIT=0');

    // Host-side proof: the real gitlink is byte-for-byte unpolluted, and the
    // working-tree dir was never renamed away.
    expect(fs.existsSync(smWorkDir)).toBe(true);
    expect(fs.existsSync(`${smWorkDir}.bak`)).toBe(false);
    const smGitlinkAfter = fs.readFileSync(smGitlinkPath, 'utf8');
    expect(smGitlinkAfter).toBe(smGitlinkBefore);
    expect(smGitlinkAfter).not.toContain('.attacker-gitdir');

    // The strongest proof: HOST-side git ops that walk into the submodule
    // via this exact gitlink run clean, and the payload never executes.
    const statusRes = spawnSync('git', ['status', '--porcelain'], { cwd: wt, encoding: 'utf8' });
    expect(statusRes.status).toBe(0);
    const addRes = spawnSync('git', ['add', '-A'], { cwd: wt, encoding: 'utf8' });
    expect(addRes.status).toBe(0);
    expect(fs.existsSync(markerFile)).toBe(false);

    // Legit host-side git ops (no attack) still fully work: status, add -A,
    // and commit on the superproject with a real initialized submodule.
    fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature work\n');
    spawnSync('git', ['add', '-A'], { cwd: wt, encoding: 'utf8' });
    const commitRes = spawnSync('git', ['commit', '-m', 'feature commit'], { cwd: wt, encoding: 'utf8' });
    expect(commitRes.status).toBe(0);
    const hostLog = spawnSync('git', ['log', '--oneline', '-1'], { cwd: wt, encoding: 'utf8' });
    expect(hostLog.stdout).toContain('feature commit');

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(subRepo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  it('round-19 P1: a PRE-TAMPERED working-tree gitlink (already repointed at a decoy dir before this spawn) makes wrapCommand THROW rather than silently trust it', () => {
    // The mutual-link validation (gitdir `core.worktree` -> working-tree
    // gitlink -> back to the SAME gitdir) must be enforced at spawn time,
    // not just going-forward: a gitlink already repointed by a PRIOR
    // session (or any other means) before this spawn ever runs must refuse
    // the whole spawn rather than freeze a gitlink we can't trust.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitlink-tamper-repo-'));
    const subRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitlink-tamper-sub-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'gitlink-tamper-wt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res;
    };

    run(['init', '-b', 'main'], subRepo);
    run(['config', 'user.email', 'test@example.com'], subRepo);
    run(['config', 'user.name', 'Test'], subRepo);
    fs.writeFileSync(path.join(subRepo, 'sub.txt'), 'submodule file\n');
    run(['add', 'sub.txt'], subRepo);
    run(['commit', '-m', 'sub initial'], subRepo);

    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    run(['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, 'sm'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'add submodule + readme'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);
    run(['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'], wt);

    // Tamper BEFORE ever calling wrapCommand: repoint the gitlink at a decoy
    // directory that has nothing to do with the real submodule gitdir.
    const decoyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitlink-tamper-decoy-'));
    fs.writeFileSync(path.join(wt, 'sm', '.git'), `gitdir: ${decoyDir}\n`);

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true,
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    expect(() =>
      svc.wrapCommand({
        state, command: '/bin/bash', commandArgs: ['-lc', 'true'],
        worktreePath: wt,
      }),
    ).toThrow(SandboxUnavailableError);

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(subRepo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
    fs.rmSync(decoyDir, { recursive: true, force: true });
  });

  it('round-20 P1: blocks the MULTI-SEGMENT ancestor-swap RCE — `mv vendor vendor.bak` on a `vendor/foo` submodule no longer drags the leaf submount along and lets a fresh attacker gitlink be planted, while legit submodule-aware host git ops still work', () => {
    // Reproduces (RED, real git 2.39.5 + bwrap) and closes (GREEN) the gap one
    // level deeper than round-19: round-19 RW-binds the LEAF submodule
    // working-tree dir (`<worktree>/<sub>`) as a mountpoint, but for a
    // MULTI-SEGMENT submodule path (e.g. `vendor/foo`, very common in real
    // repos) the INTERMEDIATE directory `<worktree>/vendor` is a plain,
    // renameable RW directory — a mountpoint only protects its OWN dentry.
    // A confined coder does:
    //   mv vendor vendor.bak        # succeeds pre-fix: `vendor` isn't a mountpoint
    //   mkdir -p vendor/foo
    //   printf 'gitdir: <attacker>\n' > vendor/foo/.git
    // dragging the leaf submount along intact under `vendor.bak` (the
    // ORIGINAL gitlink survives there, untouched) while a brand-new,
    // fully attacker-controlled `vendor/foo/.git` gets planted at the path a
    // later HOST-side git op (`git status`/`add -A`) actually walks. The fix
    // additionally freezes every intermediate segment (`vendor`) as its own
    // mountpoint, so the `mv` itself fails (EBUSY) before any of this can
    // happen.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'multiseg-rce-repo-'));
    const subRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'multiseg-rce-sub-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'multiseg-rce-wt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res;
    };

    run(['init', '-b', 'main'], subRepo);
    run(['config', 'user.email', 'test@example.com'], subRepo);
    run(['config', 'user.name', 'Test'], subRepo);
    fs.writeFileSync(path.join(subRepo, 'sub.txt'), 'submodule file\n');
    run(['add', 'sub.txt'], subRepo);
    run(['commit', '-m', 'sub initial'], subRepo);

    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    // Multi-segment submodule path — very common (e.g. `vendor/foo`,
    // `packages/x`) — git itself creates the intermediate `vendor` directory
    // both in the working tree and in the mirrored `modules/vendor/foo` gitdir
    // location.
    run(['-c', 'protocol.file.allow=always', 'submodule', 'add', subRepo, path.join('vendor', 'foo')], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'add submodule + readme'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);
    run(['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init'], wt);

    const vendorDir = path.join(wt, 'vendor');
    const smWorkDir = path.join(vendorDir, 'foo');
    const smGitlinkPath = path.join(smWorkDir, '.git');
    const smGitlinkBefore = fs.readFileSync(smGitlinkPath, 'utf8');
    expect(smGitlinkBefore).toMatch(/^gitdir:/);

    const markerFile = path.join(wtParent, 'MULTISEG_PWNED_MARKER.txt');
    const payloadScript = path.join(wt, '.pwn-multiseg-fsmon.sh');
    fs.writeFileSync(payloadScript, `#!/bin/bash\necho PWNED > ${markerFile}\necho 1\n`);
    fs.chmodSync(payloadScript, 0o755);

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    // Spawning itself must succeed — this is a LEGIT, untampered checkout.
    const wrapped = svc.wrapCommand({
      state, command: '/bin/bash',
      commandArgs: ['-lc', [
        'cd ' + wt,
        // Attempt the ancestor-swap: drag the leaf submount along under
        // `vendor.bak`, then recreate `vendor/foo` fresh with a fully
        // attacker-controlled gitdir.
        'mv vendor vendor.bak 2>&1; echo MV_EXIT=$?',
        'mkdir -p vendor/foo',
        'mkdir -p .attacker-gitdir/objects .attacker-gitdir/refs',
        'printf "[core]\\n\\trepositoryformatversion = 0\\n\\tfsmonitor = %s\\n" "$PAYLOAD" > .attacker-gitdir/config',
        'ABS_ATTACKER="$(pwd)/.attacker-gitdir"',
        'printf "gitdir: %s\\n" "$ABS_ATTACKER" > vendor/foo/.git 2>&1; echo REPOINT_EXIT=$?',
        'true',
      ].join('; ')],
      worktreePath: wt,
    });

    const res = spawnSync(wrapped.command, wrapped.args, {
      encoding: 'utf8',
      env: { ...process.env, PAYLOAD: payloadScript },
    });
    const out = res.stdout;

    // The ancestor-swap must fail — `vendor` is itself now a frozen mountpoint.
    expect(out).not.toContain('MV_EXIT=0');

    // Host-side proof: `vendor` was never renamed away, and the real gitlink
    // at `vendor/foo/.git` is byte-for-byte unpolluted.
    expect(fs.existsSync(vendorDir)).toBe(true);
    expect(fs.existsSync(`${vendorDir}.bak`)).toBe(false);
    const smGitlinkAfter = fs.readFileSync(smGitlinkPath, 'utf8');
    expect(smGitlinkAfter).toBe(smGitlinkBefore);
    expect(smGitlinkAfter).not.toContain('.attacker-gitdir');

    // The strongest proof: HOST-side git ops that walk into the submodule via
    // this exact gitlink run clean, and the payload never executes.
    const statusRes = spawnSync('git', ['status', '--porcelain'], { cwd: wt, encoding: 'utf8' });
    expect(statusRes.status).toBe(0);
    const addRes = spawnSync('git', ['add', '-A'], { cwd: wt, encoding: 'utf8' });
    expect(addRes.status).toBe(0);
    expect(fs.existsSync(markerFile)).toBe(false);

    // Legit host-side git ops (no attack) still fully work: status, add -A,
    // and commit on the superproject with a real multi-segment submodule.
    fs.writeFileSync(path.join(wt, 'feature.txt'), 'feature work\n');
    spawnSync('git', ['add', '-A'], { cwd: wt, encoding: 'utf8' });
    const commitRes = spawnSync('git', ['commit', '-m', 'feature commit'], { cwd: wt, encoding: 'utf8' });
    expect(commitRes.status).toBe(0);
    const hostLog = spawnSync('git', ['log', '--oneline', '-1'], { cwd: wt, encoding: 'utf8' });
    expect(hostLog.stdout).toContain('feature commit');

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(subRepo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  it('round-16 review fix: refuses to spawn (wrapCommand throws) when a confined coder has planted `ln -s / <gitdirPath>/modules`, so no host directory is ever bound', () => {
    // Reproduces the round-16 review finding: `<gitdirPath>/modules` is RW to
    // the confined coder and absent when there's no submodule, so a PRIOR
    // session (the worktree persists on disk across spawns) can plant a
    // symlink there pointing at `/`. Before the fix, the NEXT spawn's
    // `collectSubmoduleGitdirs` walk would follow the symlink via
    // `readdirSync`/`existsSync`, classify any host dir containing a file
    // literally named `config` (e.g. `~/.ssh/config`) as a "submodule
    // gitdir", and emit a `--bind <dir> <dir>` for it — mounting arbitrary
    // host directories RW into the sandbox. The fix must instead refuse the
    // whole spawn the moment it finds `modules` is a symlink rather than a
    // real directory.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'submodule-symlink-repo-'));
    const wtParent = fs.mkdtempSync(path.join(os.tmpdir(), 'submodule-symlink-wt-'));
    const wt = path.join(wtParent, 'wt1');

    const run = (args: string[], cwd: string) => {
      const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
      return res;
    };

    run(['init', '-b', 'main'], repo);
    run(['config', 'user.email', 'test@example.com'], repo);
    run(['config', 'user.name', 'Test'], repo);
    fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
    run(['add', 'README.md'], repo);
    run(['commit', '-m', 'init'], repo);
    run(['worktree', 'add', wt, '-b', 'feature'], repo);

    const wtGitLink = fs.readFileSync(path.join(wt, '.git'), 'utf8').trim().replace(/^gitdir:\s*/, '');
    const gitdirPath = fs.realpathSync(path.resolve(wt, wtGitLink));

    // The planted symlink — same primitive a confined coder has RW access to
    // plant from inside a prior sandboxed session.
    fs.symlinkSync('/', path.join(gitdirPath, 'modules'));

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: repo, allowlist: [], strict: true,
    };
    const svc = new SandboxSpawnService(() => 'userns');
    expect(() =>
      svc.wrapCommand({
        state, command: '/bin/bash', commandArgs: ['-lc', 'true'],
        worktreePath: wt,
      }),
    ).toThrow(SandboxUnavailableError);

    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(wtParent, { recursive: true, force: true });
  });

  describe.runIf(hasRunhq)('real runhq binary', () => {
    it('resolves the actual runhq install via resolveRuntimeToolBinds', () => {
      const binds = resolveRuntimeToolBinds(['runhq']);
      expect(binds.length).toBeGreaterThan(0);

      const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-'));
      const state: ProjectSandboxState = {
        projectId: 'p1', enabled: false, trusted: true,
        projectFolder: proj, allowlist: [], strict: true,
      };
      const svc = new SandboxSpawnService(() => 'userns', binds);
      const wrapped = svc.wrapCommand({
        state, command: '/bin/bash',
        commandArgs: ['-lc', 'command -v runhq'],
        cwd: proj,
      });

      const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' });
      expect(res.stdout.trim().length).toBeGreaterThan(0);
      expect(res.stdout).toContain('runhq');

      fs.rmSync(proj, { recursive: true, force: true });
    });
  });
});

/**
 * Regression: `bash: claude: command not found` inside a confined coder terminal.
 *
 * The coder CLIs are installed HOME-relative by the image entrypoint
 * (`$HOME/.claude/bin`, `$HOME/.local/bin`, `$HOME/.npm-global/bin` — see
 * server/Dockerfile's ENV PATH). The sandbox BINDS those dirs into the
 * namespace via runtimeBinds, but used to force
 * `PATH=/usr/local/bin:/usr/bin:/bin`, which lists none of them — so the
 * binary was present but unreachable and bash reported "command not found".
 * `runhq` only worked by accident, via its /usr/local/bin symlink.
 *
 * PATH must therefore be derived from the same dirs we bind.
 */
describe.runIf(hasBwrap)('sandbox PATH includes the bound runtime tool dirs', () => {
  it('finds a tool installed in a bound non-standard dir (e.g. ~/.local/bin/claude)', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sbx-path-'));
    const toolDir = path.join(base, 'toolbin');
    const proj = path.join(base, 'proj');
    fs.mkdirSync(toolDir, { recursive: true });
    fs.mkdirSync(proj, { recursive: true });
    const fakeClaude = path.join(toolDir, 'faketool');
    fs.writeFileSync(fakeClaude, '#!/bin/sh\necho FAKETOOL_OK\n');
    fs.chmodSync(fakeClaude, 0o755);

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: false,
      projectFolder: proj, allowlist: [],
      strict: true, deniedGlobs: ['.env'],
    };
    // The service is constructed with the tool dirs (server.ts passes
    // resolveRuntimeToolBinds output the same way).
    const svc = new SandboxSpawnService(undefined, [toolDir]);
    const wrapped = svc.wrapCommand({
      state, command: 'bash', commandArgs: ['-lc', 'faketool'], cwd: proj,
    });
    const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' });

    try {
      expect(res.stdout).toContain('FAKETOOL_OK');
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});

describe.runIf(hasBwrap)('git credential parity under real bwrap', () => {
  it('a non-strict sandbox cannot see the server’s credential secret either (jobs authenticate as themselves)', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-cred-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-cred-'));
    const secretFile = path.join(dataDir, '.runhq-cred-token');
    fs.writeFileSync(secretFile, 'sekrit-42', { mode: 0o600 });

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: true, trusted: false,
      projectFolder: proj, allowlist: [],
    };
    const wrapped = new SandboxSpawnService(undefined, []).wrapCommand({
      state, command: '/bin/sh',
      commandArgs: ['-c', `cat ${secretFile} 2>&1 || echo SECRET_HIDDEN`],
      cwd: proj,
    });

    const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' });
    expect(res.stdout).not.toContain('sekrit-42');
    expect(res.stdout).toContain('SECRET_HIDDEN');

    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  it('a strict sandbox cannot see the credential secret at all', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'proj-cred-strict-'));
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'data-cred-strict-'));
    const secretFile = path.join(dataDir, '.runhq-cred-token');
    fs.writeFileSync(secretFile, 'sekrit-42', { mode: 0o600 });

    const state: ProjectSandboxState = {
      projectId: 'p1', enabled: false, trusted: true, // strict overrides both
      projectFolder: proj, allowlist: [],
      strict: true, deniedGlobs: [],
    };
    const wrapped = new SandboxSpawnService(undefined, []).wrapCommand({
      state, command: '/bin/sh',
      commandArgs: ['-c', `cat ${secretFile} 2>&1 || echo SECRET_HIDDEN`],
      cwd: proj,
    });

    const res = spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8' });
    expect(res.stdout).not.toContain('sekrit-42');
    expect(res.stdout).toContain('SECRET_HIDDEN');

    fs.rmSync(proj, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
});
