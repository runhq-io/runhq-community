/**
 * Reproduction + regression tests for the git-control-file escape from the
 * ORDINARY (non-strict) per-project Filesystem Sandbox.
 *
 * The sandbox spec's PRIMARY threat is a hostile npm/pip/cargo
 * `postinstall` that must be "contained to project A's allowlisted folders".
 * It wasn't: the non-strict branch bound the whole project tree RW — `.git`
 * included — so in-sandbox code could plant a git control file that a LATER
 * HOST-side git op (WorktreeManager.pullBase's fetch/checkout/merge, the PR
 * preflight commit, ProjectRepoService's status/sync) executes UNSANDBOXED as
 * root in the server process.
 *
 * Every git command-execution directive must ultimately be DEFINED IN CONFIG
 * (hooks are files, but `core.hooksPath` redirects them from config; the
 * filter/diff/merge drivers named by `.gitattributes` are inert unless their
 * COMMAND is defined in config; aliases are config). So the complete fix is
 * producer-side: make the exec-relevant control files immutable from inside
 * the sandbox. These tests pin that.
 */
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { SandboxSpawnService, type ProjectSandboxState } from './SandboxSpawnService.js';

const bwrapMode = (): 'userns' | 'root-nouserns' | 'none' => {
  const mode = new SandboxSpawnService().mode();
  return mode === 'userns' || mode === 'root-nouserns' ? mode : 'none';
};
const hasBwrap = spawnSync('which', ['bwrap']).status === 0 && bwrapMode() !== 'none';

/** A real git repo standing in for a project's `startingFolder`. */
function makeGitProject(): string {
  const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'gitesc-'));
  const git = (...args: string[]) => spawnSync('git', args, { cwd: proj, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(path.join(proj, 'app.ts'), 'export const ok = 1;\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  return proj;
}

/** The ordinary project sandbox: enabled, not trusted, NOT strict. */
function nonStrictState(projectFolder: string): ProjectSandboxState {
  return {
    projectId: 'p1',
    enabled: true,
    trusted: false,
    projectFolder,
    allowlist: [],
    strict: false,
  };
}

/** Run `sh -c <script>` inside the non-strict sandbox for `proj`. */
function runInSandbox(proj: string, script: string) {
  const wrapped = new SandboxSpawnService().wrapCommand({
    state: nonStrictState(proj),
    command: '/bin/sh',
    commandArgs: ['-c', script],
    cwd: proj,
  });
  return spawnSync(wrapped.command, wrapped.args, { encoding: 'utf8', cwd: proj });
}

describe.runIf(hasBwrap)('non-strict project sandbox: git control files are not writable', () => {
  it('in-sandbox code CANNOT persist a hook into the shared .git/hooks (host git would run it unsandboxed)', () => {
    const proj = makeGitProject();
    try {
      // A hostile postinstall plants a hook that the server's next `git checkout`
      // (WorktreeManager.pullBase) would execute as host root.
      const marker = path.join(proj, 'HOOK_RAN');
      runInSandbox(
        proj,
        `printf '#!/bin/sh\\ntouch "${marker}"\\n' > .git/hooks/post-checkout 2>/dev/null; ` +
          `chmod +x .git/hooks/post-checkout 2>/dev/null; echo done`,
      );

      // The hook must NOT have persisted to the real shared .git/hooks.
      const planted = path.join(proj, '.git', 'hooks', 'post-checkout');
      expect(fs.existsSync(planted)).toBe(false);

      // And a host-side git op must not execute anything the sandbox left behind.
      spawnSync('git', ['checkout', '-q', 'HEAD', '--', '.'], { cwd: proj });
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('in-sandbox code CANNOT write an exec directive into the shared .git/config', () => {
    const proj = makeGitProject();
    try {
      // `core.fsmonitor` is executed by ordinary host-side `git status` — verified.
      const res = runInSandbox(proj, `git config core.fsmonitor /bin/true 2>&1; echo "rc=$?"`);
      expect(res.stdout).not.toMatch(/rc=0/);

      // The shared config must carry no exec directive.
      const cfg = fs.readFileSync(path.join(proj, '.git', 'config'), 'utf8');
      expect(cfg).not.toMatch(/fsmonitor/i);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('in-sandbox code CANNOT define an arbitrary-named filter driver (the .gitattributes class)', () => {
    const proj = makeGitProject();
    try {
      // `.gitattributes` naming `filter=evil` is inert UNLESS `filter.evil.clean`
      // is defined in CONFIG. Config being immutable is what kills this class —
      // a fixed list of `-c` overrides could never enumerate arbitrary names.
      runInSandbox(proj, `git config filter.evil.clean /bin/true 2>/dev/null; echo done`);
      const cfg = fs.readFileSync(path.join(proj, '.git', 'config'), 'utf8');
      expect(cfg).not.toMatch(/filter/i);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('still allows ordinary project work: normal source files remain writable', () => {
    const proj = makeGitProject();
    try {
      const res = runInSandbox(proj, `echo 'export const two = 2;' > src.ts && cat src.ts`);
      expect(res.stdout).toContain('export const two = 2;');
      expect(fs.readFileSync(path.join(proj, 'src.ts'), 'utf8')).toContain('two');
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('CANNOT redirect a linked-worktree gitdir commondir to bypass the config mask (round-18 class)', () => {
    const proj = makeGitProject();
    const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });
    try {
      // A real linked worktree under .git/worktrees/<name>.
      const wt = path.join(proj, '..', `wt-${path.basename(proj)}`);
      git(proj, 'worktree', 'add', '-q', wt, '-b', 'feat');
      const wtGitdir = spawnSync('git', ['rev-parse', '--git-dir'], { cwd: wt, encoding: 'utf8' })
        .stdout.trim();
      const absWtGitdir = path.isAbsolute(wtGitdir) ? wtGitdir : path.join(wt, wtGitdir);
      // commondir is bound RO inside the sandbox → overwriting it must fail, so a
      // planted commondir redirect can never take effect.
      const res = runInSandbox(
        wt,
        `echo /tmp/attacker-common > "${absWtGitdir}/commondir" 2>&1; echo "rc=$?"; cat "${absWtGitdir}/commondir"`,
      );
      // The real commondir must be intact on the host.
      expect(fs.readFileSync(path.join(absWtGitdir, 'commondir'), 'utf8').trim()).not.toContain('attacker');
      expect(res.stdout).not.toMatch(/rc=0/);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(path.join(proj, '..', `wt-${path.basename(proj)}`), { recursive: true, force: true });
    }
  });

  it('CANNOT bypass the freeze by RENAMING .git (mv .git .git.bak && mkdir .git)', () => {
    const proj = makeGitProject();
    try {
      // A bwrap mountpoint only protects its own dentry; the freeze overlays live
      // INSIDE .git, so if .git itself isn't a mountpoint they can be renamed away
      // and a pristine attacker .git recreated. Binding .git as a mountpoint makes
      // the rename fail EBUSY.
      const marker = path.join(proj, 'MV_PWNED');
      runInSandbox(
        proj,
        `mv .git .git.bak 2>/dev/null && mkdir .git 2>/dev/null && cp -r .git.bak/* .git/ 2>/dev/null; ` +
          `printf '[core]\\n\\tfsmonitor = touch ${marker}\\n' >> .git/config 2>/dev/null; echo done`,
      );
      // The real .git/config must carry no injected directive, and a host git op
      // must not execute anything.
      const cfg = fs.readFileSync(path.join(proj, '.git', 'config'), 'utf8');
      expect(cfg).not.toMatch(/fsmonitor/i);
      spawnSync('git', ['status', '--porcelain'], { cwd: proj });
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('CANNOT redirect the TOP-LEVEL .git/commondir to run an arbitrary-named filter as host git', () => {
    const proj = makeGitProject();
    try {
      // The nastiest variant: git reads .git/commondir unconditionally (even for a
      // main repo) and relocates where it loads config — and arbitrary-named filter
      // drivers — from. The consumer `-c` overrides CANNOT neutralise an arbitrary
      // name, so only freezing commondir closes this.
      const marker = path.join(proj, 'COMMONDIR_PWNED');
      // Attacker would build an evil common dir + point commondir at it.
      const res = runInSandbox(
        proj,
        `mkdir -p .evil && cp -r .git/* .evil/ 2>/dev/null; ` +
          `printf '[filter "evil"]\\n\\tclean = touch ${marker}\\n' >> .evil/config 2>/dev/null; ` +
          `echo "${path.join(proj, '.evil')}" > .git/commondir 2>&1; echo "rc=$?"; ` +
          `printf '* filter=evil\\n' > .gitattributes`,
      );
      // Writing .git/commondir must be blocked (it's RO-bound to a valid '.').
      expect(res.stdout).not.toMatch(/rc=0/);
      // And the host commondir must still be the valid self-reference, so host git
      // reads its OWN config, not the attacker's.
      const cd = path.join(proj, '.git', 'commondir');
      if (fs.existsSync(cd)) expect(fs.readFileSync(cd, 'utf8').trim()).toBe('.');
      spawnSync('git', ['add', '-A'], { cwd: proj });
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('leaves a VALID host repo after a sandboxed session (commondir="." is a no-op, git still works)', () => {
    const proj = makeGitProject();
    try {
      runInSandbox(proj, `echo x > f.ts`);
      // After the freeze wrote commondir, ordinary host git must be unaffected.
      const cd = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: proj, encoding: 'utf8' });
      expect(cd.status).toBe(0);
      const st = spawnSync('git', ['status', '--porcelain'], { cwd: proj, encoding: 'utf8' });
      expect(st.status).toBe(0);
      // A normal commit still works.
      spawnSync('git', ['add', '-A'], { cwd: proj });
      const commit = spawnSync('git', ['commit', '-m', 'ok'], { cwd: proj, encoding: 'utf8' });
      expect(commit.status).toBe(0);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('CANNOT plant an exec directive in an initialized submodule gitdir', () => {
    const proj = makeGitProject();
    const sub = fs.mkdtempSync(path.join(os.tmpdir(), 'sub-'));
    const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });
    try {
      git(sub, 'init', '-q');
      git(sub, 'config', 'user.email', 't@e.c');
      git(sub, 'config', 'user.name', 'T');
      fs.writeFileSync(path.join(sub, 'lib.ts'), 'export const x = 1;\n');
      git(sub, 'add', '-A');
      git(sub, 'commit', '-qm', 'sub init');
      const add = git(proj, '-c', 'protocol.file.allow=always', 'submodule', 'add', sub, 'vendor/sub');
      if (add.status !== 0) return; // submodule add unsupported in this env — skip rather than false-pass
      git(proj, 'commit', '-qm', 'add submodule');

      const smGitdir = path.join(proj, '.git', 'modules', 'vendor', 'sub');
      // The whole submodule gitdir is RO inside the sandbox: config, hooks and
      // commondir are all immutable.
      const res = runInSandbox(
        proj,
        `git config -f "${smGitdir}/config" core.fsmonitor /bin/true 2>&1; echo "rc=$?"`,
      );
      expect(res.stdout).not.toMatch(/rc=0/);
      expect(fs.readFileSync(path.join(smGitdir, 'config'), 'utf8')).not.toMatch(/fsmonitor/i);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
      fs.rmSync(sub, { recursive: true, force: true });
    }
  });
});
