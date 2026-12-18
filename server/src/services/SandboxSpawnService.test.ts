import { describe, it, expect } from 'vitest';
import { SandboxSpawnService, SandboxUnavailableError, type ProjectSandboxState } from './SandboxSpawnService.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const disabled: ProjectSandboxState = {
  projectId: 'p1',
  enabled: false,
  trusted: false,
  projectFolder: '/projects/p1',
  allowlist: [],
};

describe('SandboxSpawnService passthrough', () => {
  it('returns command unchanged when sandbox is disabled', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({
      state: disabled,
      command: '/bin/bash',
      commandArgs: ['--login', '-i'],
    });
    expect(result.command).toBe('/bin/bash');
    expect(result.args).toEqual(['--login', '-i']);
  });

  it('returns command unchanged when project is marked trusted', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({
      state: { ...disabled, enabled: true, trusted: true },
      command: '/bin/bash',
      commandArgs: [],
    });
    expect(result.command).toBe('/bin/bash');
    expect(result.args).toEqual([]);
  });
});

const enabledState = (overrides?: Partial<ProjectSandboxState>): ProjectSandboxState => ({
  projectId: 'p1',
  enabled: true,
  trusted: false,
  projectFolder: '/data/projects/myproj',
  allowlist: [],
  ...overrides,
});

describe('SandboxSpawnService bwrap invocation (host-path bind model)', () => {
  it('returns bwrap as command with --unshare-* and --cap-drop ALL', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({
      state: enabledState(),
      command: '/bin/bash',
      commandArgs: ['--login'],
    });
    expect(result.command).toBe('bwrap');
    expect(result.args).toContain('--unshare-user');
    expect(result.args).toContain('--unshare-pid');
    expect(result.args).toContain('--unshare-ipc');
    expect(result.args).toContain('--unshare-uts');
    expect(result.args).toContain('--unshare-cgroup');
    expect(result.args).toContain('--die-with-parent');
    expect(result.args).toContain('--cap-drop');
    expect(result.args).toContain('ALL');
  });

  it("unsets every server secret inside the sandbox, whatever env the spawner passed (the coder chat inherits the server's)", () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const { args } = svc.wrapCommand({ state: enabledState(), command: 'claude', commandArgs: [] });
    for (const name of ['SERVER_TOKEN', 'FLY_API_TOKEN', 'ANTHROPIC_API_KEY', 'TUNNEL_TOKEN']) {
      const i = args.findIndex((a, j) => a === '--unsetenv' && args[j + 1] === name);
      expect(i, name).toBeGreaterThan(-1);
      // bwrap options, before the command.
      expect(i).toBeLessThan(args.indexOf('--'));
    }
  });

  it('uses --ro-bind-try for /lib64 (Alpine compat)', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({
      state: enabledState(),
      command: '/bin/bash',
      commandArgs: [],
    });
    expect(result.args.join(' ')).toMatch(/--ro-bind-try \/lib64 \/lib64/);
  });

  it('binds project folder RW at the SAME host path (no translation)', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({
      state: enabledState({ projectFolder: '/data/projects/myproj' }),
      command: '/bin/bash',
      commandArgs: [],
    });
    expect(result.args.join(' ')).toMatch(/--bind \/data\/projects\/myproj \/data\/projects\/myproj/);
  });

  it('binds worktreePath RW at host path when provided', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({
      state: enabledState(),
      command: '/bin/bash',
      commandArgs: [],
      worktreePath: '/data/home/sessions/abc',
    });
    expect(result.args.join(' ')).toMatch(/--bind \/data\/home\/sessions\/abc \/data\/home\/sessions\/abc/);
  });

  it('does not bind worktreePath if not provided', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({
      state: enabledState(),
      command: '/bin/bash',
      commandArgs: [],
    });
    expect(result.args.join(' ')).not.toMatch(/--bind .*\/sessions\//);
  });

  it('binds session and scrollback dirs at host paths when provided', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({
      state: enabledState(),
      command: '/bin/bash',
      commandArgs: [],
      sessionDir: '/data/sessions/c1',
      scrollbackDir: '/data/scrollback/j1',
    });
    const argsStr = result.args.join(' ');
    expect(argsStr).toMatch(/--bind \/data\/sessions\/c1 \/data\/sessions\/c1/);
    expect(argsStr).toMatch(/--bind \/data\/scrollback\/j1 \/data\/scrollback\/j1/);
  });

  it('appends allowlist entries with the right mode at host paths', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({
      state: enabledState({
        allowlist: [
          { hostPath: '/root/.gitconfig', sandboxPath: '/root/.gitconfig', mode: 'ro', tier: 2 },
          { hostPath: '/data/shared', sandboxPath: '/data/shared', mode: 'rw', tier: 3 },
        ],
      }),
      command: '/bin/bash',
      commandArgs: [],
    });
    const argsStr = result.args.join(' ');
    expect(argsStr).toMatch(/--ro-bind \/root\/\.gitconfig \/root\/\.gitconfig/);
    expect(argsStr).toMatch(/--bind \/data\/shared \/data\/shared/);
  });

  it('places command + args after a -- separator', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({
      state: enabledState(),
      command: '/bin/bash',
      commandArgs: ['--login', '-i'],
    });
    const sepIdx = result.args.indexOf('--');
    expect(sepIdx).toBeGreaterThan(-1);
    expect(result.args.slice(sepIdx + 1)).toEqual(['/bin/bash', '--login', '-i']);
  });

  it('chdirs to projectFolder when no cwd or worktreePath', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({
      state: enabledState({ projectFolder: '/data/projects/myproj' }),
      command: '/bin/bash',
      commandArgs: [],
    });
    expect(result.args.join(' ')).toMatch(/--chdir \/data\/projects\/myproj/);
  });

  it('chdirs to worktreePath when set, otherwise cwd, otherwise projectFolder', () => {
    const svc = new SandboxSpawnService(() => 'userns');

    const r1 = svc.wrapCommand({
      state: enabledState({ projectFolder: '/p' }),
      command: '/bin/bash',
      commandArgs: [],
      worktreePath: '/wt',
    });
    expect(r1.args.join(' ')).toMatch(/--chdir \/wt/);

    const r2 = svc.wrapCommand({
      state: enabledState({ projectFolder: '/p' }),
      command: '/bin/bash',
      commandArgs: [],
      cwd: '/p/sub',
    });
    expect(r2.args.join(' ')).toMatch(/--chdir \/p\/sub/);
  });

  it('emits --setenv HOME and PATH', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({
      state: enabledState(),
      command: '/bin/bash',
      commandArgs: [],
    });
    const argsStr = result.args.join(' ');
    expect(argsStr).toMatch(/--setenv HOME /);
    expect(argsStr).toMatch(/--setenv PATH \/usr\/local\/bin:\/usr\/bin:\/bin/);
  });

  it('binds coder-CLI credentials (writable-tmpfs dir + RO auth) so a confined coder can authenticate', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'coderhome-'));
    fs.mkdirSync(path.join(home, '.codex'));
    fs.writeFileSync(path.join(home, '.codex', 'auth.json'), '{"token":"x"}');
    fs.writeFileSync(path.join(home, '.claude.json'), '{}');
    const prevHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const svc = new SandboxSpawnService(() => 'userns');
      const result = svc.wrapCommand({ state: enabledState(), command: '/bin/bash', commandArgs: [] });
      // ~/.codex mounted as a writable, ephemeral tmpfs …
      const tmpfsIdx = result.args.indexOf(path.join(home, '.codex'));
      expect(tmpfsIdx).toBeGreaterThan(0);
      expect(result.args[tmpfsIdx - 1]).toBe('--tmpfs');
      // … with auth.json RO-bound (src === dest) back in from the host
      // `--ro-bind SRC DEST` with SRC===DEST===<auth>; indexOf finds SRC.
      const authIdx = result.args.indexOf(path.join(home, '.codex', 'auth.json'));
      expect(authIdx).toBeGreaterThan(0);
      expect(result.args[authIdx - 1]).toBe('--ro-bind');
      expect(result.args[authIdx + 1]).toBe(path.join(home, '.codex', 'auth.json'));
      // the tmpfs must precede its RO-bind (later mount overlays into the dir)
      expect(tmpfsIdx).toBeLessThan(authIdx);
      // the owner's ~/.claude.json is NEVER exposed (holds MCP/config/trust state)
      expect(result.args).not.toContain(path.join(home, '.claude.json'));
      // a credential dir that doesn't exist (~/.claude) contributes NO tmpfs
      expect(result.args).not.toContain(path.join(home, '.claude'));
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('SandboxSpawnService FAILS CLOSED when bwrap is inoperable', () => {
  it('REFUSES to spawn when the sandbox is enabled but the probe reports bwrap cannot confine', () => {
    // This used to fall back to an UNSANDBOXED spawn with only a console.error —
    // the settings UI showed a ticked "Enable sandbox" box while delivering zero
    // protection. Worse, that fallback also skipped the git-control protections
    // (appendRepoControlBinds), reopening the host-root code-exec escalation an
    // enabled sandbox exists to prevent. An enabled sandbox that cannot confine
    // must refuse; "Trusted project" is the explicit, deliberate opt-out.
    const svc = new SandboxSpawnService(() => 'none');
    expect(() =>
      svc.wrapCommand({
        state: enabledState(),
        command: '/bin/bash',
        commandArgs: ['--login', '-i'],
      }),
    ).toThrow(SandboxUnavailableError);
  });

  it('still wraps in bwrap when the probe reports it is operational', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const result = svc.wrapCommand({ state: enabledState(), command: '/bin/bash', commandArgs: [] });
    expect(result.command).toBe('bwrap');
  });

  it('probes at most once (cached across calls)', () => {
    let calls = 0;
    const svc = new SandboxSpawnService(() => { calls++; return 'none'; });
    // Each of these now refuses; the point of the test is the probe CACHE, so
    // swallow the refusals and assert the probe ran exactly once.
    expect(() => svc.wrapCommand({ state: enabledState(), command: '/bin/bash', commandArgs: [] })).toThrow();
    expect(() => svc.wrapCommand({ state: enabledState(), command: '/bin/bash', commandArgs: [] })).toThrow();
    svc.mode();
    expect(calls).toBe(1);
  });

  it('never probes for disabled/trusted projects (passthrough short-circuits)', () => {
    let calls = 0;
    const svc = new SandboxSpawnService(() => { calls++; return 'userns'; });
    svc.wrapCommand({ state: enabledState({ enabled: false }), command: '/bin/bash', commandArgs: [] });
    svc.wrapCommand({ state: enabledState({ trusted: true }), command: '/bin/bash', commandArgs: [] });
    expect(calls).toBe(0);
  });
});

const baseState = (over: Partial<ProjectSandboxState> = {}): ProjectSandboxState => ({
  projectId: 'p1', enabled: true, trusted: false,
  projectFolder: '/proj', allowlist: [], ...over,
});

/**
 * Builds a REAL linked-worktree control-file layout that satisfies the
 * mandatory gitdir-validation checks (P2 fix): `<wtRoot>/.git` is a gitdir-link
 * file pointing at `<projectRoot>/.git/worktrees/<name>`, whose `commondir`
 * resolves back to the shared `<projectRoot>/.git` and whose `gitdir`
 * back-pointer resolves back to `<wtRoot>/.git` — the same mutual-link shape
 * `git worktree add` produces. Tests that need a genuinely VALID worktree (as
 * opposed to specifically testing a malformed/corrupted one) should use this
 * instead of hand-rolling a bare `gitdir: <dir>` file with no commondir/gitdir
 * siblings, which the mandatory P2 checks now correctly reject as unverifiable.
 */
function makeLinkedWorktree(prefix = 'gitprotect'): { projectRoot: string; wtRoot: string; gitdirPath: string } {
  const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-proj-`));
  const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-wt-`));
  const sharedGitDir = path.join(projectRoot, '.git');
  const gitdirPath = path.join(sharedGitDir, 'worktrees', 'abc');
  fs.mkdirSync(gitdirPath, { recursive: true });
  const wtGitFile = path.join(wtRoot, '.git');
  fs.writeFileSync(wtGitFile, `gitdir: ${gitdirPath}\n`);
  fs.writeFileSync(path.join(gitdirPath, 'commondir'), `${path.relative(gitdirPath, sharedGitDir)}\n`);
  fs.writeFileSync(path.join(gitdirPath, 'gitdir'), `${wtGitFile}\n`);
  return { projectRoot, wtRoot, gitdirPath };
}

/**
 * Fixture for the round-19 (worktree-side submodule gitlink) fix: an
 * initialized submodule gitdir under `modulesRoot/<name>`, with a matching
 * WORKING-TREE checkout at `wtRoot/<name>` whose `.git` gitlink file points
 * back at the gitdir, and whose gitdir `config` records `core.worktree`
 * (relative to the gitdir) pointing at that working tree — the exact shape
 * confirmed empirically against real `git submodule update --init` output.
 */
function makeSubmoduleGitlink(
  modulesRoot: string,
  wtRoot: string,
  name: string,
): { smGitdir: string; smWorkDir: string } {
  const smGitdir = path.join(modulesRoot, name);
  fs.mkdirSync(smGitdir, { recursive: true });
  const smWorkDir = path.join(wtRoot, name);
  fs.mkdirSync(smWorkDir, { recursive: true });
  const worktreeRel = path.relative(smGitdir, smWorkDir);
  fs.writeFileSync(
    path.join(smGitdir, 'config'),
    `[core]\n\trepositoryformatversion = 0\n\tworktree = ${worktreeRel}\n`,
  );
  fs.writeFileSync(path.join(smWorkDir, '.git'), `gitdir: ${smGitdir}\n`);
  return { smGitdir, smWorkDir };
}

describe('SandboxSpawnService probe modes', () => {
  it('uses --unshare-user when mode is userns', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const out = svc.wrapCommand({ state: baseState(), command: 'bash', commandArgs: ['-i'] });
    expect(out.command).toBe('bwrap');
    expect(out.args).toContain('--unshare-user');
    expect(out.args).toContain('--bind'); // project folder bound
  });

  it('omits --unshare-user in root-nouserns mode but still wraps', () => {
    const svc = new SandboxSpawnService(() => 'root-nouserns');
    const out = svc.wrapCommand({ state: baseState(), command: 'bash', commandArgs: ['-i'] });
    expect(out.command).toBe('bwrap');
    expect(out.args).not.toContain('--unshare-user');
    expect(out.args).toContain('--unshare-pid');
  });

  it('REFUSES (does not degrade to unwrapped) for an enabled non-strict project when mode is none', () => {
    const svc = new SandboxSpawnService(() => 'none');
    expect(() => svc.wrapCommand({ state: baseState(), command: 'bash', commandArgs: ['-i'] })).toThrow(
      SandboxUnavailableError,
    );
  });

  it('still passes through untouched for a DISABLED or TRUSTED project when mode is none', () => {
    // Fail-closed applies only where the sandbox is actually switched on. A project
    // that never opted in (or explicitly opted out via "Trusted") must keep working
    // on a host that cannot confine — otherwise this change bricks every terminal.
    const svc = new SandboxSpawnService(() => 'none');
    const off = svc.wrapCommand({ state: baseState({ enabled: false }), command: 'bash', commandArgs: ['-i'] });
    expect(off.command).toBe('bash');
    const trusted = svc.wrapCommand({ state: baseState({ trusted: true }), command: 'bash', commandArgs: ['-i'] });
    expect(trusted.command).toBe('bash');
  });
});

describe('SandboxSpawnService strict mode', () => {
  it('throws SandboxUnavailableError for strict run when mode is none', () => {
    const svc = new SandboxSpawnService(() => 'none');
    expect(() =>
      svc.wrapCommand({
        state: baseState({ enabled: false, trusted: true, strict: true }),
        command: 'bash', commandArgs: ['-i'],
      }),
    ).toThrow(SandboxUnavailableError);
  });

  it('wraps a strict run even when enabled=false and trusted=true', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const out = svc.wrapCommand({
      state: baseState({ enabled: false, trusted: true, strict: true }),
      command: 'bash', commandArgs: ['-i'],
    });
    expect(out.command).toBe('bwrap');
  });

  it('appends /dev/null file mask and tmpfs dir mask for deniedGlobs, after the folder bind', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-'));
    fs.writeFileSync(path.join(root, '.env'), 'S');
    fs.mkdirSync(path.join(root, 'secrets'));
    const svc = new SandboxSpawnService(() => 'userns');
    const out = svc.wrapCommand({
      state: baseState({ projectFolder: root, strict: true, deniedGlobs: ['.env', 'secrets'] }),
      command: 'bash', commandArgs: ['-i'],
    });
    const joined = out.args.join(' ');
    expect(joined).toContain(`--ro-bind /dev/null ${path.join(root, '.env')}`);
    expect(joined).toContain(`--tmpfs ${path.join(root, 'secrets')}`);
    // mask must come after the project-folder --bind pair (not merely after any
    // bare occurrence of `root` — --chdir also carries the bare root path when
    // no cwd/worktreePath is given, so a naive lastIndexOf(root) false-positives
    // on that unrelated, non-mount argument).
    const projectBindIdx = out.args.findIndex(
      (a, i) => a === '--bind' && out.args[i + 1] === root && out.args[i + 2] === root,
    );
    expect(projectBindIdx).toBeGreaterThan(-1);
    expect(projectBindIdx).toBeLessThan(out.args.indexOf(path.join(root, '.env')));
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Regression: strict PTY confinement must not also bind the shared
  // `startingFolder` checkout when a worktree is live — otherwise a confined
  // coder can `cd` out of the worktree into the main working tree and read/
  // write non-denied uncommitted/generated source (the PTY twin of the
  // File-node shared-checkout fix).
  it('strict run WITH a worktree binds ONLY the worktree + the main repo .git metadata, not the shared checkout', () => {
    // A real temp worktree whose `.git` is a genuine gitdir-link FILE, with a
    // genuinely valid commondir/gitdir mutual-link shape — the fail-closed
    // `.git`-shape check AND the mandatory gitdir-validation checks (P1/P2
    // fixes, below) both require this to resolve, not just look plausible.
    const { projectRoot, wtRoot } = makeLinkedWorktree('strict');

    const svc = new SandboxSpawnService(() => 'userns');
    const out = svc.wrapCommand({
      state: baseState({ projectFolder: projectRoot, strict: true }),
      command: 'bash', commandArgs: ['-i'],
      worktreePath: wtRoot,
    });
    const projectBindIdx = out.args.findIndex(
      (a, i) => a === '--bind' && out.args[i + 1] === projectRoot && out.args[i + 2] === projectRoot,
    );
    expect(projectBindIdx).toBe(-1);
    expect(out.args.join(' ')).toContain(`--bind ${wtRoot} ${wtRoot}`);
    expect(out.args.join(' ')).toContain(`--bind-try ${path.join(projectRoot, '.git')} ${path.join(projectRoot, '.git')}`);

    // Privilege-escalation hardening: the shared `.git/hooks` dir is bound RW
    // via the `.git` bind above (git needs the common dir to commit), so a
    // confined coder could otherwise plant a hook (post-commit, pre-push, ...)
    // that later runs UNSANDBOXED as the server user when a trusted job or the
    // server itself runs git against the shared checkout. Shadow it with an
    // ephemeral tmpfs so writes never persist to the real hooks dir.
    const gitBindIdx = out.args.findIndex(
      (a, i) => a === '--bind-try' && out.args[i + 1] === path.join(projectRoot, '.git') && out.args[i + 2] === path.join(projectRoot, '.git'),
    );
    const hooksTmpfsIdx = out.args.findIndex(
      (a, i) => a === '--tmpfs' && out.args[i + 1] === path.join(projectRoot, '.git', 'hooks'),
    );
    expect(hooksTmpfsIdx).toBeGreaterThan(-1);
    expect(hooksTmpfsIdx).toBeGreaterThan(gitBindIdx);

    // Privilege-escalation hardening (round 2): `.git/config` is the ONLY place
    // git reads command-EXECUTION directives (core.hooksPath, core.sshCommand,
    // core.fsmonitor, core.pager, alias.*). The `.git` bind above is RW, so
    // without an overlay a confined coder could `git config core.hooksPath
    // <somewhere-it-controls>` and redirect hooks around the tmpfs shadow above,
    // persisting into the shared repo's real config — later executed
    // UNSANDBOXED when a trusted job runs git in the shared checkout. Overlay
    // `.git/config` READ-ONLY, after the `.git` bind so the RO mount wins.
    //
    // Round 17: `.git/config` is masked IMMUTABLY even when absent, same as
    // `config.worktree` below. `--ro-bind-try` no-ops on a missing target,
    // which would let a confined coder DELETE the shared config then RECREATE
    // it (`git config core.fsmonitor <payload>`) in the RW `.git` dir — a
    // later host-side git op (`WorktreeManager.status`/`commit`) then executes
    // the injected directive UNSANDBOXED. makeLinkedWorktree never creates
    // this file, so it must be masked with /dev/null, not a plain (no-op)
    // --ro-bind-try.
    const configMaskIdx = out.args.findIndex(
      (a, i) =>
        a === '--ro-bind' &&
        out.args[i + 1] === '/dev/null' &&
        out.args[i + 2] === path.join(projectRoot, '.git', 'config'),
    );
    expect(configMaskIdx).toBeGreaterThan(-1);
    expect(configMaskIdx).toBeGreaterThan(gitBindIdx);
    // No plain --ro-bind-try targeting the shared .git/config anywhere (it
    // must always go through the immutable-mask helper).
    expect(
      out.args.some(
        (a, i) =>
          a === '--ro-bind-try' &&
          out.args[i + 1] === path.join(projectRoot, '.git', 'config') &&
          out.args[i + 2] === path.join(projectRoot, '.git', 'config'),
      ),
    ).toBe(false);

    // `.git/config.worktree` (extensions.worktreeConfig) is masked IMMUTABLY
    // even when absent (round-15/16 fix): `--ro-bind-try` no-ops on a missing
    // target, which would let a confined coder CREATE the file (`git config
    // --worktree core.hooksPath …`) once the extension is enabled repo-side.
    // makeLinkedWorktree never creates this file, so it must be masked with
    // /dev/null, not a plain (no-op) --ro-bind-try.
    const configWorktreeMaskIdx = out.args.findIndex(
      (a, i) =>
        a === '--ro-bind' &&
        out.args[i + 1] === '/dev/null' &&
        out.args[i + 2] === path.join(projectRoot, '.git', 'config.worktree'),
    );
    expect(configWorktreeMaskIdx).toBeGreaterThan(-1);
    expect(configWorktreeMaskIdx).toBeGreaterThan(gitBindIdx);
    // No plain --ro-bind-try targeting config.worktree anywhere (it must always
    // go through the immutable-mask helper).
    expect(
      out.args.some(
        (a, i) => a === '--ro-bind-try' && out.args[i + 1]?.endsWith('config.worktree'),
      ),
    ).toBe(false);

    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(wtRoot, { recursive: true, force: true });
  });

  it('strict run WITHOUT a worktree, projectFolder has NO .git (non-git project), still binds the full projectFolder (unchanged), and does NOT shadow .git/hooks or overlay .git/config', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-nogit-'));
    const svc = new SandboxSpawnService(() => 'userns');
    const out = svc.wrapCommand({
      state: baseState({ projectFolder: root, strict: true }),
      command: 'bash', commandArgs: ['-i'],
    });
    expect(out.args.join(' ')).toMatch(new RegExp(`--bind ${root} ${root}`));
    expect(out.args).not.toContain(path.join(root, '.git', 'hooks'));
    expect(out.args).not.toContain(path.join(root, '.git', 'config'));
    expect(out.args).not.toContain(path.join(root, '.git', 'config.worktree'));
    fs.rmSync(root, { recursive: true, force: true });
  });

  // P1 fix: a strict (untrusted) run in a GIT project with NO live worktree
  // (e.g. worktree provisioning failed and the launcher fell back to
  // startingFolder) cannot be safely confined — binding the shared checkout
  // RW would expose `.git/config`/`.git/hooks`/control files with none of the
  // strictWorktree branch's protections. Must fail closed rather than run
  // unprotected.
  it('P1: strict run WITHOUT a worktree, projectFolder HAS a .git (git project) — throws SandboxUnavailableError (fail closed)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-hasgit-'));
    fs.mkdirSync(path.join(root, '.git'));
    const svc = new SandboxSpawnService(() => 'userns');
    expect(() =>
      svc.wrapCommand({
        state: baseState({ projectFolder: root, strict: true }),
        command: 'bash', commandArgs: ['-i'],
      }),
    ).toThrow(SandboxUnavailableError);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('P1: strict run WITHOUT a worktree, projectFolder .git is a FILE (worktree-shaped, not just a dir) — also throws', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-hasgitfile-'));
    fs.writeFileSync(path.join(root, '.git'), 'gitdir: /somewhere\n');
    const svc = new SandboxSpawnService(() => 'userns');
    expect(() =>
      svc.wrapCommand({
        state: baseState({ projectFolder: root, strict: true }),
        command: 'bash', commandArgs: ['-i'],
      }),
    ).toThrow(SandboxUnavailableError);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('P1: non-strict run WITHOUT a worktree still binds projectFolder even when .git exists (unchanged — only strict fails closed)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nonstrict-hasgit-'));
    fs.mkdirSync(path.join(root, '.git'));
    const svc = new SandboxSpawnService(() => 'userns');
    const out = svc.wrapCommand({
      state: baseState({ projectFolder: root, strict: false }),
      command: 'bash', commandArgs: ['-i'],
    });
    expect(out.args.join(' ')).toMatch(new RegExp(`--bind ${root} ${root}`));
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('NON-strict run with a worktree still binds BOTH the projectFolder and the worktree (unchanged), and does NOT shadow .git/hooks or overlay .git/config', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const out = svc.wrapCommand({
      state: baseState({ projectFolder: '/proj', strict: false }),
      command: 'bash', commandArgs: ['-i'],
      worktreePath: '/wt/abc',
    });
    const argsStr = out.args.join(' ');
    expect(argsStr).toMatch(/--bind \/proj \/proj/);
    expect(argsStr).toMatch(/--bind \/wt\/abc \/wt\/abc/);
    expect(out.args).not.toContain('/proj/.git/hooks');
    expect(out.args).not.toContain('/proj/.git/config');
    expect(out.args).not.toContain('/proj/.git/config.worktree');
  });

  it('deny masks for a strict+worktree run resolve under the worktree root, not the shared checkout', () => {
    // A genuinely valid linked-worktree layout — required by both the
    // fail-closed `.git`-shape check and the mandatory gitdir-validation
    // checks (P1/P2 fixes).
    const { projectRoot, wtRoot } = makeLinkedWorktree('strict');
    fs.writeFileSync(path.join(wtRoot, '.env'), 'S');
    const svc = new SandboxSpawnService(() => 'userns');
    const out = svc.wrapCommand({
      state: baseState({ projectFolder: projectRoot, strict: true, deniedGlobs: ['.env'] }),
      command: 'bash', commandArgs: ['-i'],
      worktreePath: wtRoot,
    });
    const joined = out.args.join(' ');
    expect(joined).toContain(`--ro-bind /dev/null ${path.join(wtRoot, '.env')}`);
    expect(joined).not.toContain(path.join(projectRoot, '.env'));
    fs.rmSync(projectRoot, { recursive: true, force: true });
    fs.rmSync(wtRoot, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // P1 fix: the linked worktree's own `.git` is a regular FILE (`gitdir: ...`)
  // living inside the RW worktree bind. Before this fix, a confined coder
  // could `rm .git && git init` to substitute a controlled repo (its own
  // core.hooksPath), which a later HOST-side git op in this same worktree
  // (WorktreeManager.commit, cwd=worktreePath) would honor UNSANDBOXED. The
  // fix RO-binds the worktree's `.git` file itself (can't be unlinked/
  // replaced under a RO bind-mount point) and, best-effort, the redirect
  // control files (`commondir`/`gitdir`/`config`/`config.worktree`) the
  // gitdir link resolves to, and fails closed (throws) if the worktree's
  // `.git` isn't the expected regular file.
  // -------------------------------------------------------------------------
  describe('strict+worktree .git control-file protection (P1 fix)', () => {
    it('RO-binds the worktree .git file and RO-bind-trys the resolved gitdir redirect files', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('gitprotect');
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const joined = out.args.join(' ');
      const wtGit = path.join(wtRoot, '.git');
      expect(joined).toContain(`--ro-bind ${wtGit} ${wtGit}`);
      expect(joined).toContain(`--ro-bind-try ${path.join(gitdirPath, 'commondir')} ${path.join(gitdirPath, 'commondir')}`);
      expect(joined).toContain(`--ro-bind-try ${path.join(gitdirPath, 'gitdir')} ${path.join(gitdirPath, 'gitdir')}`);
      // `config` (like `config.worktree` below) is masked IMMUTABLY even when
      // absent (lstat-guard fix): makeLinkedWorktree never creates this file,
      // so a plain --ro-bind-try would no-op and let the coder CREATE it as a
      // symlink to an arbitrary host file on a later spawn. Expect the
      // /dev/null mask, never a plain --ro-bind-try.
      expect(joined).toContain(`--ro-bind /dev/null ${path.join(gitdirPath, 'config')}`);
      expect(joined).not.toContain(`--ro-bind-try ${path.join(gitdirPath, 'config')} `);
      // config.worktree is masked IMMUTABLY even when absent (round-15/16 fix):
      // makeLinkedWorktree never creates this file, so a plain --ro-bind-try
      // would no-op and let the coder CREATE it. Expect the /dev/null mask.
      expect(joined).toContain(`--ro-bind /dev/null ${path.join(gitdirPath, 'config.worktree')}`);
      expect(joined).not.toContain(`--ro-bind-try ${path.join(gitdirPath, 'config.worktree')}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('throws SandboxUnavailableError when the worktree .git is a DIRECTORY instead of the expected gitdir-link file', () => {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitprotect-proj-'));
      const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitprotect-wt-'));
      fs.mkdirSync(path.join(wtRoot, '.git')); // wrong shape: a directory, not a gitdir-link file
      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('throws SandboxUnavailableError when the worktree has no .git at all', () => {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitprotect-proj-'));
      const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitprotect-wt-')); // no .git created
      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('does not affect non-strict runs with a worktree (no .git existence check, no RO-bind)', () => {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitprotect-proj-'));
      const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitprotect-wt-')); // no .git created — must not throw
      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: false }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).not.toThrow();

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('does not affect strict runs WITHOUT a worktree (no .git existence check, no RO-bind)', () => {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitprotect-proj-')); // no .git created — must not throw
      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
        }),
      ).not.toThrow();

      fs.rmSync(projectRoot, { recursive: true, force: true });
    });
  });

  // -------------------------------------------------------------------------
  // Round-17 fix: the shared `<projectFolder>/.git/config` was the LAST
  // control file still relying on `--ro-bind-try`, on the assumption it
  // always exists in a real repo. `--ro-bind-try` NO-OPS when the target is
  // absent — a confined coder can DELETE it (the shared `.git` is bound RW)
  // and then CREATE a hostile replacement (`git config core.fsmonitor
  // <payload>`), which a later HOST-side git op (`WorktreeManager.status`/
  // `commit`) then executes UNSANDBOXED. The fix masks it immutably
  // regardless of existence, exactly like `config.worktree`.
  // -------------------------------------------------------------------------
  describe('strict+worktree shared .git/config immutable mask (round-17 fix)', () => {
    it('shared .git/config: masks with /dev/null when ABSENT (not a no-op --ro-bind-try)', () => {
      const { projectRoot, wtRoot } = makeLinkedWorktree('sharedconfig-absent');
      // makeLinkedWorktree never creates projectRoot/.git/config.
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const joined = out.args.join(' ');
      const p = path.join(projectRoot, '.git', 'config');
      expect(joined).toContain(`--ro-bind /dev/null ${p}`);
      expect(out.args.some((a, i) => a === '--ro-bind-try' && out.args[i + 1] === p && out.args[i + 2] === p)).toBe(false);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('shared .git/config: RO-binds the real file when PRESENT (unchanged happy path)', () => {
      const { projectRoot, wtRoot } = makeLinkedWorktree('sharedconfig-present');
      const p = path.join(projectRoot, '.git', 'config');
      fs.writeFileSync(p, '[core]\n\trepositoryformatversion = 0\n');
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      // Use exact arg-index matching rather than substring search: `p` is a
      // path PREFIX of the sibling `config.worktree` file, so a naive
      // `joined.includes(...)` string check would false-positive against
      // that sibling's own /dev/null mask.
      expect(out.args.some((a, i) => a === '--ro-bind' && out.args[i + 1] === p && out.args[i + 2] === p)).toBe(true);
      expect(out.args.some((a, i) => a === '--ro-bind' && out.args[i + 1] === '/dev/null' && out.args[i + 2] === p)).toBe(false);
      expect(out.args.some((a, i) => a === '--ro-bind-try' && out.args[i + 1] === p && out.args[i + 2] === p)).toBe(false);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });
  });

  // -------------------------------------------------------------------------
  // Round-16 fix: `--ro-bind-try` NO-OPS when the target is absent. Both
  // `config.worktree` sites (shared `.git/config.worktree` and the per-gitdir
  // `<gitdirPath>/config.worktree`) used to rely on `--ro-bind-try`, so if
  // extensions.worktreeConfig was already enabled repo-side and the file
  // didn't exist yet, a confined coder could CREATE it (`git config
  // --worktree core.hooksPath …`) in the RW gitdir/`.git` dir — a later
  // HOST-side git op then honors it UNSANDBOXED. The fix masks the path
  // immutably regardless of existence: RO-bind the real file if present,
  // else RO-bind /dev/null over the (absent) path so creation fails (EROFS).
  // -------------------------------------------------------------------------
  describe('strict+worktree config.worktree immutable mask (round-16 fix)', () => {
    it('shared .git/config.worktree: masks with /dev/null when absent', () => {
      const { projectRoot, wtRoot } = makeLinkedWorktree('cwmask-shared-absent');
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const p = path.join(projectRoot, '.git', 'config.worktree');
      expect(out.args.join(' ')).toContain(`--ro-bind /dev/null ${p}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('shared .git/config.worktree: RO-binds the real file when present', () => {
      const { projectRoot, wtRoot } = makeLinkedWorktree('cwmask-shared-present');
      const sharedConfigWorktree = path.join(projectRoot, '.git', 'config.worktree');
      fs.writeFileSync(sharedConfigWorktree, '[core]\n\thooksPath = .pwn-hooks\n');
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      expect(out.args.join(' ')).toContain(`--ro-bind ${sharedConfigWorktree} ${sharedConfigWorktree}`);
      expect(out.args.join(' ')).not.toContain(`/dev/null ${sharedConfigWorktree}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('per-gitdir config.worktree: masks with /dev/null when absent', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('cwmask-gitdir-absent');
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const p = path.join(gitdirPath, 'config.worktree');
      expect(out.args.join(' ')).toContain(`--ro-bind /dev/null ${p}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('per-gitdir config.worktree: RO-binds the real file when present', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('cwmask-gitdir-present');
      const perWtConfigWorktree = path.join(gitdirPath, 'config.worktree');
      fs.writeFileSync(perWtConfigWorktree, '[core]\n\thooksPath = .pwn-hooks\n');
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      expect(out.args.join(' ')).toContain(`--ro-bind ${perWtConfigWorktree} ${perWtConfigWorktree}`);
      expect(out.args.join(' ')).not.toContain(`/dev/null ${perWtConfigWorktree}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('no --ro-bind-try is ever emitted for any config.worktree path', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('cwmask-nobindtry');
      // Pre-create the shared one so both existent and absent cases are exercised
      // in the same run.
      fs.writeFileSync(path.join(projectRoot, '.git', 'config.worktree'), '');
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const offenders = out.args.some(
        (a, i) => a === '--ro-bind-try' && out.args[i + 1]?.endsWith('config.worktree'),
      );
      expect(offenders).toBe(false);
      void gitdirPath;

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });
  });

  // -------------------------------------------------------------------------
  // P2 fix: the gitdir-link parse used to be BEST-EFFORT — a `.git` file
  // shaped like `gitdir: .evilgit` (a path INSIDE the writable worktree)
  // passed the "is it a regular file" check and was silently skipped rather
  // than rejected, so the RO-bind of the "resolved" control files just bound
  // nothing useful. Git itself, unsandboxed, then honors `.evilgit/config` +
  // hooks — a coder-controlled, host-side code-exec escalation. The fix makes
  // every step of the resolution MANDATORY: the gitdir target must exist
  // under the real shared `.git/worktrees/`, its `commondir` must resolve
  // back to the real shared `.git`, and its `gitdir` back-pointer must
  // resolve back to this worktree's own `.git` file. Any mismatch throws
  // `SandboxUnavailableError` (fail closed) instead of silently no-op'ing.
  // -------------------------------------------------------------------------
  describe('strict+worktree mandatory gitdir validation (P2 fix)', () => {
    it('a REAL, uncorrupted linked worktree passes validation: wraps without throwing and RO-binds the control files', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('p2valid');
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const joined = out.args.join(' ');
      expect(joined).toContain(`--ro-bind-try ${path.join(gitdirPath, 'commondir')} ${path.join(gitdirPath, 'commondir')}`);
      expect(joined).toContain(`--ro-bind-try ${path.join(gitdirPath, 'gitdir')} ${path.join(gitdirPath, 'gitdir')}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('RED→GREEN: a worktree .git corrupted to `gitdir: .evilgit` (pointing INSIDE the writable worktree) — wrapCommand THROWS SandboxUnavailableError', () => {
      const { projectRoot, wtRoot } = makeLinkedWorktree('p2evil');
      // Corrupt the worktree's `.git` gitdir-link to point at a coder-controlled
      // dir living INSIDE the writable worktree itself, mimicking a coder that
      // planted this before (or a prior escape). A coder-controlled `.evilgit`
      // could contain its own `config`/hooks that git — unsandboxed, host-side —
      // would honor the next time a trusted job runs git here.
      const evilDir = path.join(wtRoot, '.evilgit');
      fs.mkdirSync(evilDir, { recursive: true });
      fs.writeFileSync(path.join(evilDir, 'commondir'), '../..\n');
      fs.writeFileSync(path.join(evilDir, 'config'), '[core]\n\thooksPath = /tmp/pwn\n');
      fs.writeFileSync(path.join(wtRoot, '.git'), 'gitdir: .evilgit\n');

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('throws when commondir points somewhere other than the real shared .git', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('p2badcommon');
      // A rogue commondir pointing at a coder-controlled dir instead of the
      // shared repo's real `.git`.
      const rogueCommon = fs.mkdtempSync(path.join(os.tmpdir(), 'p2badcommon-rogue-'));
      fs.writeFileSync(path.join(gitdirPath, 'commondir'), `${rogueCommon}\n`);

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(rogueCommon, { recursive: true, force: true });
    });

    it('throws when commondir is missing', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('p2nocommon');
      fs.rmSync(path.join(gitdirPath, 'commondir'));

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('throws when gitdir back-pointer is missing', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('p2nogitdir');
      fs.rmSync(path.join(gitdirPath, 'gitdir'));

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('throws when gitdir back-pointer resolves to a DIFFERENT worktree .git than the one being spawned in', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('p2mismatch');
      const otherWt = fs.mkdtempSync(path.join(os.tmpdir(), 'p2mismatch-other-'));
      fs.writeFileSync(path.join(otherWt, '.git'), 'not a real gitdir link, just needs to exist\n');
      // Back-pointer points at a DIFFERENT worktree's `.git`, not this one's.
      fs.writeFileSync(path.join(gitdirPath, 'gitdir'), `${path.join(otherWt, '.git')}\n`);

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(otherWt, { recursive: true, force: true });
    });

    it('throws when the gitdir target does not live under the real shared .git/worktrees/', () => {
      const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p2outside-proj-'));
      const wtRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p2outside-wt-'));
      // The real `.git/worktrees/` dir DOES exist (so this test isolates the
      // "target lives outside it" check from the "worktrees/ doesn't exist at
      // all" case covered elsewhere) — it's just empty; the gitdir link below
      // points somewhere else entirely.
      fs.mkdirSync(path.join(projectRoot, '.git', 'worktrees'), { recursive: true });
      // Points at a real, well-formed control-file dir, but one that lives
      // OUTSIDE `<projectFolder>/.git/worktrees/` entirely.
      const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p2outside-dir-'));
      const wtGitFile = path.join(wtRoot, '.git');
      fs.writeFileSync(wtGitFile, `gitdir: ${outsideDir}\n`);
      fs.writeFileSync(path.join(outsideDir, 'commondir'), `${path.join(projectRoot, '.git')}\n`);
      fs.writeFileSync(path.join(outsideDir, 'gitdir'), `${wtGitFile}\n`);

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    });
  });

  // -------------------------------------------------------------------------
  // Round-14 fix: round-13 validated the gitdir link and RO-bound the
  // individual *control files* under it, but left the gitdir DIRECTORY itself
  // (`gitdirPath`) a normal writable directory under the shared `.git` RW
  // bind. A confined coder could `mv gitdirPath gitdirPath.bak && mkdir
  // gitdirPath` AFTER spawn-time validation and repopulate it with its own
  // config/hooks — a later HOST-side git op in the worktree would then honor
  // the substituted dir UNSANDBOXED. The fix binds `gitdirPath` itself as a
  // RW mountpoint (a mountpoint dir can't be renamed/removed from inside the
  // sandbox) before RO-overlaying the control files on top, and separately
  // rejects gitdir links that resolve through a symlink (a swappable alias
  // that could be re-pointed after validation even though it realpaths to
  // the correct target).
  // -------------------------------------------------------------------------
  describe('strict+worktree gitdir mountpoint immutability (round-14 fix)', () => {
    it('binds the gitdir DIRECTORY as a RW mountpoint BEFORE the RO control-file overlays', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('p3mount');
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });

      const dirBindIdx = out.args.findIndex(
        (a, i) => a === '--bind' && out.args[i + 1] === gitdirPath && out.args[i + 2] === gitdirPath,
      );
      expect(dirBindIdx).toBeGreaterThanOrEqual(0);

      const commondirOverlayIdx = out.args.findIndex(
        (a, i) =>
          a === '--ro-bind-try' &&
          out.args[i + 1] === path.join(gitdirPath, 'commondir') &&
          out.args[i + 2] === path.join(gitdirPath, 'commondir'),
      );
      expect(commondirOverlayIdx).toBeGreaterThanOrEqual(0);
      expect(dirBindIdx).toBeLessThan(commondirOverlayIdx);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('RED→GREEN: a worktree .git gitdir link that resolves through a SYMLINK is rejected even though it realpaths to the real gitdir', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('p3symlink');
      // Repoint the worktree's `.git` at a symlink alias INSIDE the writable
      // worktree that happens to point at the real, valid gitdir. Round-13's
      // realpath-only check would accept this (realpath resolves to the
      // legit dir), but the symlink itself lives in the RW worktree and could
      // be re-pointed at anything after this validation runs.
      const aliasPath = path.join(wtRoot, '.evilgit');
      fs.symlinkSync(gitdirPath, aliasPath, 'dir');
      fs.writeFileSync(path.join(wtRoot, '.git'), 'gitdir: .evilgit\n');

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('a legit non-symlinked worktree (absolute gitdir link, direct path) still wraps without throwing', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('p3legit');
      const svc = new SandboxSpawnService(() => 'userns');
      let out: ReturnType<typeof svc.wrapCommand> | undefined;
      expect(() => {
        out = svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        });
      }).not.toThrow();
      const joined = out!.args.join(' ');
      expect(joined).toContain(`--bind ${gitdirPath} ${gitdirPath}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });
  });

  // -------------------------------------------------------------------------
  // Round-15 fix: round-14 bound the gitdir LEAF (`.git/worktrees/<name>`) as
  // a mountpoint, but a bind-mountpoint only makes its OWN dentry
  // un-renameable — the INTERMEDIATE `.git/worktrees` dir stays a plain
  // writable dir under the RW shared `.git` bind. A confined coder could
  // `mv .git/worktrees .git/worktrees.bak` (dragging the <name> submount
  // along and persisting the swap to the host), then recreate
  // `.git/worktrees/<name>` with an attacker-controlled commondir/config that
  // a later HOST-side git op honors UNSANDBOXED. The fix binds
  // `.git/worktrees` itself (`worktreesReal`) as a RW mountpoint too, after
  // the shared `.git` bind and before the leaf `gitdirPath` bind, closing the
  // whole ancestor chain.
  // -------------------------------------------------------------------------
  describe('strict+worktree ancestor (.git/worktrees) mountpoint immutability (round-15 fix)', () => {
    it('binds .git/worktrees as a RW mountpoint, AFTER the shared .git bind and BEFORE the leaf gitdirPath bind', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('p4ancestor');
      const worktreesReal = path.join(projectRoot, '.git', 'worktrees');
      const gitCommonDir = path.join(projectRoot, '.git');
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });

      const sharedGitBindIdx = out.args.findIndex(
        (a, i) => a === '--bind-try' && out.args[i + 1] === gitCommonDir && out.args[i + 2] === gitCommonDir,
      );
      expect(sharedGitBindIdx).toBeGreaterThanOrEqual(0);

      const worktreesBindIdx = out.args.findIndex(
        (a, i) => a === '--bind' && out.args[i + 1] === worktreesReal && out.args[i + 2] === worktreesReal,
      );
      expect(worktreesBindIdx).toBeGreaterThanOrEqual(0);

      const leafBindIdx = out.args.findIndex(
        (a, i) => a === '--bind' && out.args[i + 1] === gitdirPath && out.args[i + 2] === gitdirPath,
      );
      expect(leafBindIdx).toBeGreaterThanOrEqual(0);

      expect(sharedGitBindIdx).toBeLessThan(worktreesBindIdx);
      expect(worktreesBindIdx).toBeLessThan(leafBindIdx);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('a legit worktree still wraps without throwing and both the ancestor and leaf dirs are bound', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('p4legit');
      const worktreesReal = path.join(projectRoot, '.git', 'worktrees');
      const svc = new SandboxSpawnService(() => 'userns');
      let out: ReturnType<typeof svc.wrapCommand> | undefined;
      expect(() => {
        out = svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        });
      }).not.toThrow();
      const joined = out!.args.join(' ');
      expect(joined).toContain(`--bind ${worktreesReal} ${worktreesReal}`);
      expect(joined).toContain(`--bind ${gitdirPath} ${gitdirPath}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });
  });

  // -------------------------------------------------------------------------
  // P1 fix: an INITIALIZED submodule has its OWN gitdir — a full git control
  // dir with its own config/hooks/etc. — living at `modules/<name>` under the
  // (RW-bound) worktree gitdir or shared `.git`. Before this fix, that control
  // dir had none of the protections applied to the top-level gitdir, so a
  // confined coder could write `core.fsmonitor`/`core.hooksPath` into a
  // submodule's `config` and have it executed UNSANDBOXED the next time a
  // host-side git op that walks submodules (`git status`, `git add -A`, PR
  // preflight commit) ran against the shared checkout. The fix recursively
  // applies the SAME protections (frozen mountpoint chain, RO config,
  // immutably-masked config.worktree, tmpfs hooks) to every initialized
  // submodule gitdir it finds under `<gitdir>/modules` and
  // `<projectFolder>/.git/modules`.
  // -------------------------------------------------------------------------
  describe('strict+worktree submodule gitdir protection (P1 fix)', () => {
    it('protects a submodule gitdir under <gitdirPath>/modules: RO-binds the ENTIRE gitdir (round-18: closes the commondir-redirect RCE)', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('submodule');
      const smGitdir = path.join(gitdirPath, 'modules', 'sm');
      fs.mkdirSync(smGitdir, { recursive: true });
      fs.writeFileSync(path.join(smGitdir, 'config'), '[core]\n\trepositoryformatversion = 0\n');
      // config.worktree/commondir/gitdir/hooks deliberately absent — the
      // whole-dir RO-bind covers them regardless of presence.

      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const joined = out.args.join(' ');
      const modulesRoot = path.join(gitdirPath, 'modules');

      // The module root (an ancestor path segment, not itself a gitdir)
      // stays a RW mountpoint (frozen against rename, still writable so git
      // could create sibling submodule dirs); the gitdir itself is RO-bound
      // WHOLESALE instead of RW + per-file masks/overlays.
      expect(joined).toContain(`--bind ${modulesRoot} ${modulesRoot}`);
      expect(joined).toContain(`--ro-bind ${smGitdir} ${smGitdir}`);
      expect(joined).not.toContain(`--bind ${smGitdir} ${smGitdir}`);
      // No more per-file overlays for a submodule gitdir — the whole
      // directory bind supersedes them.
      expect(joined).not.toContain(`--ro-bind /dev/null ${path.join(smGitdir, 'config.worktree')}`);
      expect(joined).not.toContain(`--tmpfs ${path.join(smGitdir, 'hooks')}`);

      // Mountpoint ancestor must come before the RO gitdir bind that nests
      // inside it.
      const modulesBindIdx = out.args.findIndex(
        (a, i) => a === '--bind' && out.args[i + 1] === modulesRoot && out.args[i + 2] === modulesRoot,
      );
      const smRoBindIdx = out.args.findIndex(
        (a, i) => a === '--ro-bind' && out.args[i + 1] === smGitdir && out.args[i + 2] === smGitdir,
      );
      expect(modulesBindIdx).toBeGreaterThanOrEqual(0);
      expect(smRoBindIdx).toBeGreaterThan(modulesBindIdx);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('protects a NESTED submodule gitdir (modules/sm/modules/inner)', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('submodule-nested');
      const smGitdir = path.join(gitdirPath, 'modules', 'sm');
      const innerGitdir = path.join(smGitdir, 'modules', 'inner');
      fs.mkdirSync(innerGitdir, { recursive: true });
      fs.writeFileSync(path.join(smGitdir, 'config'), '[core]\n');
      fs.writeFileSync(path.join(innerGitdir, 'config'), '[core]\n');

      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const joined = out.args.join(' ');

      // Both the outer submodule gitdir and the nested one are RO-bound in
      // full. The intermediate `sm/modules` dir (not itself a gitdir) needs
      // NO separate RW mountpoint anymore: it lives entirely inside the
      // outer `sm` gitdir's RO bind, so it — and `inner` underneath it — are
      // already immutable via that single parent bind (verified empirically
      // against real bwrap: a `--ro-bind` nested inside an already RO-bound
      // parent still refuses writes). The nested `--ro-bind` on `inner`
      // itself is redundant-but-explicit defense in depth.
      expect(joined).toContain(`--ro-bind ${smGitdir} ${smGitdir}`);
      expect(joined).toContain(`--ro-bind ${innerGitdir} ${innerGitdir}`);
      expect(joined).not.toContain(`--bind ${path.join(smGitdir, 'modules')} ${path.join(smGitdir, 'modules')}`);
      expect(joined).not.toContain(`--tmpfs ${path.join(innerGitdir, 'hooks')}`);

      // Outer RO-bind must precede the nested inner RO-bind.
      const outerIdx = out.args.findIndex(
        (a, i) => a === '--ro-bind' && out.args[i + 1] === smGitdir && out.args[i + 2] === smGitdir,
      );
      const innerIdx = out.args.findIndex(
        (a, i) => a === '--ro-bind' && out.args[i + 1] === innerGitdir && out.args[i + 2] === innerGitdir,
      );
      expect(outerIdx).toBeGreaterThanOrEqual(0);
      expect(innerIdx).toBeGreaterThan(outerIdx);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('no submodules present: emits no submodule-related args', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('submodule-none');
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      expect(out.args).not.toContain(path.join(gitdirPath, 'modules'));
      expect(out.args).not.toContain(path.join(projectRoot, '.git', 'modules'));

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('protects a submodule gitdir under <projectFolder>/.git/modules (the more common on-disk location)', () => {
      const { projectRoot, wtRoot } = makeLinkedWorktree('submodule-sharedroot');
      const smGitdir = path.join(projectRoot, '.git', 'modules', 'sm');
      fs.mkdirSync(smGitdir, { recursive: true });
      fs.writeFileSync(path.join(smGitdir, 'config'), '[core]\n');

      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const joined = out.args.join(' ');
      const modulesRoot = path.join(projectRoot, '.git', 'modules');
      expect(joined).toContain(`--bind ${modulesRoot} ${modulesRoot}`);
      expect(joined).toContain(`--ro-bind ${smGitdir} ${smGitdir}`);
      expect(joined).not.toContain(`--bind ${smGitdir} ${smGitdir}`);
      expect(joined).not.toContain(`--tmpfs ${path.join(smGitdir, 'hooks')}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('fails closed (SandboxUnavailableError) when the number of submodule gitdirs exceeds the bound', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('submodule-overflow');
      const modulesRoot = path.join(gitdirPath, 'modules');
      // MAX_SUBMODULE_GITDIRS is 512 — create one more than that.
      for (let i = 0; i < 513; i++) {
        const dir = path.join(modulesRoot, `sm${i}`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'config'), '[core]\n');
      }

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    // -----------------------------------------------------------------------
    // Round-16 review finding: `collectSubmoduleGitdirs` walked `modules` on
    // HOST paths without a symlink guard at the directory level. Both module
    // roots are RW to the confined coder and absent when there's no
    // submodule, so a PRIOR session can plant `ln -s / <gitdirPath>/modules`
    // — the NEXT spawn then follows the symlink, walks the host filesystem,
    // classifies any dir with a `config` file (e.g. `~/.ssh/config`) as a
    // "submodule gitdir", and bind-mounts it RW into the sandbox (confinement
    // break), with no depth/count bound applied until AFTER the full,
    // unbounded walk (spawn-time DoS). The fix refuses to scan a symlinked
    // module/gitdir directory at all, enforces realpath containment, and
    // bounds depth/count DURING the walk — all failing closed via
    // SandboxUnavailableError (caught by the caller, which refuses the spawn).
    // -----------------------------------------------------------------------
    describe('symlink-safe + bounded enumeration (round-16 review fix)', () => {
      it('refuses when <gitdirPath>/modules is a SYMLINK (e.g. to /) instead of a real directory', () => {
        const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('submodule-symlink-root');
        const evilTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'submodule-symlink-target-'));
        fs.mkdirSync(path.join(evilTarget, 'ssh'));
        fs.writeFileSync(path.join(evilTarget, 'ssh', 'config'), 'Host *\n');
        fs.symlinkSync(evilTarget, path.join(gitdirPath, 'modules'));

        const svc = new SandboxSpawnService(() => 'userns');
        expect(() =>
          svc.wrapCommand({
            state: baseState({ projectFolder: projectRoot, strict: true }),
            command: 'bash', commandArgs: ['-i'],
            worktreePath: wtRoot,
          }),
        ).toThrow(SandboxUnavailableError);

        fs.rmSync(projectRoot, { recursive: true, force: true });
        fs.rmSync(wtRoot, { recursive: true, force: true });
        fs.rmSync(evilTarget, { recursive: true, force: true });
      });

      it('refuses when <projectFolder>/.git/modules is a SYMLINK', () => {
        const { projectRoot, wtRoot } = makeLinkedWorktree('submodule-symlink-sharedroot');
        const evilTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'submodule-symlink-target2-'));
        fs.writeFileSync(path.join(evilTarget, 'config'), '[core]\n');
        fs.symlinkSync(evilTarget, path.join(projectRoot, '.git', 'modules'));

        const svc = new SandboxSpawnService(() => 'userns');
        expect(() =>
          svc.wrapCommand({
            state: baseState({ projectFolder: projectRoot, strict: true }),
            command: 'bash', commandArgs: ['-i'],
            worktreePath: wtRoot,
          }),
        ).toThrow(SandboxUnavailableError);

        fs.rmSync(projectRoot, { recursive: true, force: true });
        fs.rmSync(wtRoot, { recursive: true, force: true });
        fs.rmSync(evilTarget, { recursive: true, force: true });
      });

      it('refuses when a NESTED modules dir (modules/sm/modules) is a SYMLINK', () => {
        const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('submodule-symlink-nested');
        const smGitdir = path.join(gitdirPath, 'modules', 'sm');
        fs.mkdirSync(smGitdir, { recursive: true });
        fs.writeFileSync(path.join(smGitdir, 'config'), '[core]\n');
        const evilTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'submodule-symlink-target3-'));
        fs.writeFileSync(path.join(evilTarget, 'config'), '[core]\n');
        fs.symlinkSync(evilTarget, path.join(smGitdir, 'modules'));

        const svc = new SandboxSpawnService(() => 'userns');
        expect(() =>
          svc.wrapCommand({
            state: baseState({ projectFolder: projectRoot, strict: true }),
            command: 'bash', commandArgs: ['-i'],
            worktreePath: wtRoot,
          }),
        ).toThrow(SandboxUnavailableError);

        fs.rmSync(projectRoot, { recursive: true, force: true });
        fs.rmSync(wtRoot, { recursive: true, force: true });
        fs.rmSync(evilTarget, { recursive: true, force: true });
      });

      it('SKIPS (does not descend, does not bind, does not throw) when an intermediate multi-segment path component is a SYMLINK', () => {
        // Unlike the scan-root/nested-modules-root cases above (where the
        // symlinked PATH itself is handed straight to readdirSync/realpath and
        // so is explicitly lstat-checked and fails closed), a symlink
        // encountered as an ordinary directory ENTRY during the walk is
        // reported accurately by Dirent.isSymbolicLink()/isDirectory() without
        // ever being followed — readdirSync never opens it. The enumerator
        // simply skips it (same as it already skips non-directory entries),
        // so nothing behind the symlink is ever enumerated, bound, or
        // protected, and the spawn is not refused over it.
        const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('submodule-symlink-intermediate');
        const modulesRoot = path.join(gitdirPath, 'modules');
        fs.mkdirSync(modulesRoot, { recursive: true });
        const evilTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'submodule-symlink-target4-'));
        fs.mkdirSync(path.join(evilTarget, 'b'));
        fs.writeFileSync(path.join(evilTarget, 'b', 'config'), '[core]\n');
        // `modules/a` (an intermediate, non-gitdir path segment) is a symlink
        // to a dir OUTSIDE modulesRoot's realpath.
        fs.symlinkSync(evilTarget, path.join(modulesRoot, 'a'));

        const svc = new SandboxSpawnService(() => 'userns');
        let out: { command: string; args: string[] };
        expect(() => {
          out = svc.wrapCommand({
            state: baseState({ projectFolder: projectRoot, strict: true }),
            command: 'bash', commandArgs: ['-i'],
            worktreePath: wtRoot,
          });
        }).not.toThrow();
        const joined = out!.args.join(' ');
        expect(joined).not.toContain(path.join(evilTarget, 'b'));
        expect(joined).not.toContain(path.join(modulesRoot, 'a'));

        fs.rmSync(projectRoot, { recursive: true, force: true });
        fs.rmSync(wtRoot, { recursive: true, force: true });
        fs.rmSync(evilTarget, { recursive: true, force: true });
      });

      it('refuses a chain deeper than MAX_SUBMODULE_DEPTH (in-walk depth cap, not just the post-walk count cap)', () => {
        const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('submodule-depth-overflow');
        const modulesRoot = path.join(gitdirPath, 'modules');
        // A chain of 70 non-gitdir intermediate segments (> MAX_SUBMODULE_DEPTH
        // = 64) with no `config` anywhere, so the ONLY way this can fail is the
        // depth cap — never the count cap (there are zero gitdirs).
        let acc = modulesRoot;
        for (let i = 0; i < 70; i++) {
          acc = path.join(acc, `seg${i}`);
        }
        fs.mkdirSync(acc, { recursive: true });

        const svc = new SandboxSpawnService(() => 'userns');
        expect(() =>
          svc.wrapCommand({
            state: baseState({ projectFolder: projectRoot, strict: true }),
            command: 'bash', commandArgs: ['-i'],
            worktreePath: wtRoot,
          }),
        ).toThrow(SandboxUnavailableError);

        fs.rmSync(projectRoot, { recursive: true, force: true });
        fs.rmSync(wtRoot, { recursive: true, force: true });
      });

      it('refuses IMMEDIATELY once the gitdir count exceeds MAX_SUBMODULE_GITDIRS, during a single root walk', () => {
        const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('submodule-count-overflow-inwalk');
        const modulesRoot = path.join(gitdirPath, 'modules');
        for (let i = 0; i < 513; i++) {
          const dir = path.join(modulesRoot, `sm${i}`);
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'config'), '[core]\n');
        }

        const svc = new SandboxSpawnService(() => 'userns');
        expect(() =>
          svc.wrapCommand({
            state: baseState({ projectFolder: projectRoot, strict: true }),
            command: 'bash', commandArgs: ['-i'],
            worktreePath: wtRoot,
          }),
        ).toThrow(SandboxUnavailableError);

        fs.rmSync(projectRoot, { recursive: true, force: true });
        fs.rmSync(wtRoot, { recursive: true, force: true });
      });

      it('happy path UNCHANGED: real non-symlinked nested modules/sm/modules/inner still enumerates and gets protected', () => {
        const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('submodule-symlink-happy');
        const smGitdir = path.join(gitdirPath, 'modules', 'sm');
        const innerGitdir = path.join(smGitdir, 'modules', 'inner');
        fs.mkdirSync(innerGitdir, { recursive: true });
        fs.writeFileSync(path.join(smGitdir, 'config'), '[core]\n');
        fs.writeFileSync(path.join(innerGitdir, 'config'), '[core]\n');

        const svc = new SandboxSpawnService(() => 'userns');
        const out = svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        });
        const joined = out.args.join(' ');
        expect(joined).toContain(`--ro-bind ${smGitdir} ${smGitdir}`);
        expect(joined).toContain(`--ro-bind ${innerGitdir} ${innerGitdir}`);

        fs.rmSync(projectRoot, { recursive: true, force: true });
        fs.rmSync(wtRoot, { recursive: true, force: true });
      });
    });
  });

  // -------------------------------------------------------------------------
  // Round-19 fix (closes a PROVEN unsandboxed-RCE): round-18 RO-binds each
  // submodule GITDIR wholesale, but the submodule's WORKING-TREE gitlink file
  // (`<worktree>/<sub>/.git`) is a small text file living inside the RW
  // worktree and was left completely unprotected. A confined coder can
  // repoint it directly at a fully coder-controlled gitdir, without ever
  // touching the now-RO real gitdir. The fix locates the working tree via
  // `core.worktree` in the (already-validated-regular) gitdir `config`,
  // validates the gitlink mutually resolves back to that exact gitdir, then
  // freezes it: RW-binds the working-tree DIRECTORY as its own mountpoint
  // (blocking `mv`/`mkdir`-replace of the whole dir — verified empirically
  // that the file-level RO-bind alone does NOT block this) and RO-binds the
  // gitlink file on top.
  // -------------------------------------------------------------------------
  describe('strict+worktree submodule working-tree gitlink freeze (round-19 fix)', () => {
    it('protects an initialized submodule working-tree gitlink: RW-binds the working dir as a mountpoint, then RO-binds the gitlink file, in that order', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('gitlink');
      const modulesRoot = path.join(gitdirPath, 'modules');
      const { smWorkDir } = makeSubmoduleGitlink(modulesRoot, wtRoot, 'sm');
      const smGitlink = path.join(smWorkDir, '.git');

      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const joined = out.args.join(' ');

      expect(joined).toContain(`--bind ${smWorkDir} ${smWorkDir}`);
      expect(joined).toContain(`--ro-bind ${smGitlink} ${smGitlink}`);

      const workDirBindIdx = out.args.findIndex(
        (a, i) => a === '--bind' && out.args[i + 1] === smWorkDir && out.args[i + 2] === smWorkDir,
      );
      const gitlinkRoBindIdx = out.args.findIndex(
        (a, i) => a === '--ro-bind' && out.args[i + 1] === smGitlink && out.args[i + 2] === smGitlink,
      );
      expect(workDirBindIdx).toBeGreaterThanOrEqual(0);
      expect(gitlinkRoBindIdx).toBeGreaterThan(workDirBindIdx);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('protects a NESTED submodule working-tree gitlink (<wt>/sm/inner/.git)', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('gitlink-nested');
      const modulesRoot = path.join(gitdirPath, 'modules');
      const { smGitdir, smWorkDir } = makeSubmoduleGitlink(modulesRoot, wtRoot, 'sm');
      const innerModulesRoot = path.join(smGitdir, 'modules');
      const { smWorkDir: innerWorkDir } = makeSubmoduleGitlink(innerModulesRoot, smWorkDir, 'inner');
      const innerGitlink = path.join(innerWorkDir, '.git');

      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const joined = out.args.join(' ');

      expect(joined).toContain(`--bind ${innerWorkDir} ${innerWorkDir}`);
      expect(joined).toContain(`--ro-bind ${innerGitlink} ${innerGitlink}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('no core.worktree recorded in the gitdir config: skips the freeze, no throw, no gitlink-related args', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('gitlink-none');
      const modulesRoot = path.join(gitdirPath, 'modules');
      const smGitdir = path.join(modulesRoot, 'sm');
      fs.mkdirSync(smGitdir, { recursive: true });
      fs.writeFileSync(path.join(smGitdir, 'config'), '[core]\n\trepositoryformatversion = 0\n');

      const svc = new SandboxSpawnService(() => 'userns');
      let out: ReturnType<typeof svc.wrapCommand> | undefined;
      expect(() => {
        out = svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        });
      }).not.toThrow();
      expect(out!.args.join(' ')).not.toContain('.git .git');

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('core.worktree points at a directory that was never checked out: skips the freeze, no throw', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('gitlink-not-checked-out');
      const modulesRoot = path.join(gitdirPath, 'modules');
      const smGitdir = path.join(modulesRoot, 'sm');
      fs.mkdirSync(smGitdir, { recursive: true });
      // core.worktree points at a sibling dir that is never created — the
      // submodule was added to the superproject's index but never
      // `submodule update --init`'d in this worktree.
      fs.writeFileSync(
        path.join(smGitdir, 'config'),
        `[core]\n\trepositoryformatversion = 0\n\tworktree = ${path.join('..', '..', '..', '..', '..', 'sm')}\n`,
      );

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).not.toThrow();

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('core.worktree resolves OUTSIDE the worktree (the shared <projectFolder>/.git/modules root case): skips, does NOT throw (legit — that working tree lives in the unbound main checkout)', () => {
      const { projectRoot, wtRoot } = makeLinkedWorktree('gitlink-outside');
      // A submodule initialized against the MAIN checkout (not the worktree)
      // lives at <projectFolder>/.git/modules/<name> with core.worktree
      // pointing at <projectFolder>/<name> — outside worktreePath entirely,
      // and never bound into a strict+worktree sandbox. This must be a
      // silent no-op, not a spawn refusal.
      const sharedModulesRoot = path.join(projectRoot, '.git', 'modules');
      const { smWorkDir } = makeSubmoduleGitlink(sharedModulesRoot, projectRoot, 'sm');
      const smGitlink = path.join(smWorkDir, '.git');

      const svc = new SandboxSpawnService(() => 'userns');
      let out: ReturnType<typeof svc.wrapCommand> | undefined;
      expect(() => {
        out = svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        });
      }).not.toThrow();
      expect(out!.args).not.toContain(smGitlink);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('RED→GREEN: working-tree gitlink is a SYMLINK — wrapCommand THROWS rather than following it', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('gitlink-symlink');
      const modulesRoot = path.join(gitdirPath, 'modules');
      const { smWorkDir } = makeSubmoduleGitlink(modulesRoot, wtRoot, 'sm');
      const hostSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitlink-symlink-secret-'));
      const hostSecret = path.join(hostSecretDir, 'secret.txt');
      fs.writeFileSync(hostSecret, 'HOST SECRET\n');
      fs.rmSync(path.join(smWorkDir, '.git'));
      fs.symlinkSync(hostSecret, path.join(smWorkDir, '.git'));

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(hostSecretDir, { recursive: true, force: true });
    });

    it('RED→GREEN: a PRE-TAMPERED gitlink already repoints at a DIFFERENT gitdir before this spawn — wrapCommand THROWS', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('gitlink-mismatch');
      const modulesRoot = path.join(gitdirPath, 'modules');
      const { smWorkDir } = makeSubmoduleGitlink(modulesRoot, wtRoot, 'sm');
      // A second, decoy gitdir the attacker repointed the gitlink at instead
      // of the real submodule gitdir `core.worktree` claims to belong to.
      const decoyGitdir = path.join(modulesRoot, 'decoy');
      fs.mkdirSync(decoyGitdir, { recursive: true });
      fs.writeFileSync(path.join(decoyGitdir, 'config'), '[core]\n');
      fs.writeFileSync(path.join(smWorkDir, '.git'), `gitdir: ${decoyGitdir}\n`);

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('a legit setup (no tampering) still wraps without throwing, with both dir and gitlink frozen', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('gitlink-legit');
      const modulesRoot = path.join(gitdirPath, 'modules');
      const { smWorkDir } = makeSubmoduleGitlink(modulesRoot, wtRoot, 'sm');
      const smGitlink = path.join(smWorkDir, '.git');

      const svc = new SandboxSpawnService(() => 'userns');
      let out: ReturnType<typeof svc.wrapCommand> | undefined;
      expect(() => {
        out = svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        });
      }).not.toThrow();
      const joined = out!.args.join(' ');
      expect(joined).toContain(`--bind ${smWorkDir} ${smWorkDir}`);
      expect(joined).toContain(`--ro-bind ${smGitlink} ${smGitlink}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });
  });

  // -------------------------------------------------------------------------
  // Round-20 fix: round-19 RW-binds the LEAF submodule working-tree dir as a
  // mountpoint, but for a MULTI-SEGMENT submodule path (e.g. `vendor/foo`)
  // the INTERMEDIATE directory `<worktree>/vendor` was left a plain,
  // renameable RW directory — a mountpoint only protects its OWN dentry, so
  // `mv vendor vendor.bak` drags the leaf submount along intact (the rename
  // succeeds because `vendor` itself isn't a mountpoint) and a fresh
  // `vendor/foo/.git` can be recreated pointing at an attacker gitdir,
  // exactly as if the leaf bind never existed. The fix freezes every
  // intermediate segment from the worktree root down to the working tree,
  // not just the leaf.
  // -------------------------------------------------------------------------
  describe('strict+worktree submodule working-tree MULTI-SEGMENT ancestor freeze (round-20 fix)', () => {
    it('freezes every intermediate segment (parents before the leaf) before RO-binding the gitlink', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('multiseg');
      const modulesRoot = path.join(gitdirPath, 'modules');
      const { smWorkDir } = makeSubmoduleGitlink(modulesRoot, wtRoot, path.join('vendor', 'foo'));
      const smGitlink = path.join(smWorkDir, '.git');
      const vendorDir = path.join(wtRoot, 'vendor');

      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });

      const vendorBindIdx = out.args.findIndex(
        (a, i) => a === '--bind' && out.args[i + 1] === vendorDir && out.args[i + 2] === vendorDir,
      );
      const leafBindIdx = out.args.findIndex(
        (a, i) => a === '--bind' && out.args[i + 1] === smWorkDir && out.args[i + 2] === smWorkDir,
      );
      const gitlinkRoBindIdx = out.args.findIndex(
        (a, i) => a === '--ro-bind' && out.args[i + 1] === smGitlink && out.args[i + 2] === smGitlink,
      );

      expect(vendorBindIdx).toBeGreaterThanOrEqual(0);
      expect(leafBindIdx).toBeGreaterThan(vendorBindIdx);
      expect(gitlinkRoBindIdx).toBeGreaterThan(leafBindIdx);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('two submodules sharing an intermediate segment (vendor/foo, vendor/bar) bind `vendor` exactly once', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('multiseg-dedup');
      const modulesRoot = path.join(gitdirPath, 'modules');
      makeSubmoduleGitlink(modulesRoot, wtRoot, path.join('vendor', 'foo'));
      makeSubmoduleGitlink(modulesRoot, wtRoot, path.join('vendor', 'bar'));
      const vendorDir = path.join(wtRoot, 'vendor');

      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });

      const vendorBindCount = out.args.filter(
        (a, i) => a === '--bind' && out.args[i + 1] === vendorDir && out.args[i + 2] === vendorDir,
      ).length;
      expect(vendorBindCount).toBe(1);
      expect(out.args.join(' ')).toContain(`--bind ${path.join(wtRoot, 'vendor', 'foo')} ${path.join(wtRoot, 'vendor', 'foo')}`);
      expect(out.args.join(' ')).toContain(`--bind ${path.join(wtRoot, 'vendor', 'bar')} ${path.join(wtRoot, 'vendor', 'bar')}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('RED→GREEN: a SYMLINKED intermediate segment (planted before this spawn) makes wrapCommand THROW rather than silently trust it', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('multiseg-symlink');
      const modulesRoot = path.join(gitdirPath, 'modules');
      const { smGitdir, smWorkDir } = makeSubmoduleGitlink(modulesRoot, wtRoot, path.join('vendor', 'foo'));
      // Simulate a PRIOR session having replaced the intermediate `vendor`
      // directory with a symlink to a DIFFERENT real directory still inside
      // the worktree (`.decoy`), then recreated the leaf there. `core.worktree`'s
      // LEXICAL resolution (`<wt>/vendor/foo`, plain string-join) and its
      // REALPATH resolution (`<wt>/.decoy/foo`, following the symlink) now
      // disagree — a symlinked intermediate hidden inside an otherwise
      // legitimate-looking (still-contained) working-tree path. The
      // ancestor-freeze must reject this rather than silently freeze
      // whatever the symlink currently happens to resolve to.
      const decoyDir = path.join(wtRoot, '.decoy');
      fs.mkdirSync(path.join(decoyDir, 'foo'), { recursive: true });
      fs.rmSync(smWorkDir, { recursive: true, force: true }); // remove <wt>/vendor/foo
      fs.rmSync(path.join(wtRoot, 'vendor'), { recursive: true, force: true }); // remove <wt>/vendor
      fs.symlinkSync(decoyDir, path.join(wtRoot, 'vendor'));
      fs.writeFileSync(path.join(decoyDir, 'foo', '.git'), `gitdir: ${smGitdir}\n`);

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('single-segment submodule (round-19 shape) is unaffected: no intermediate segments to freeze beyond the leaf itself', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('multiseg-single');
      const modulesRoot = path.join(gitdirPath, 'modules');
      const { smWorkDir } = makeSubmoduleGitlink(modulesRoot, wtRoot, 'sm');
      const smGitlink = path.join(smWorkDir, '.git');

      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const joined = out.args.join(' ');
      expect(joined).toContain(`--bind ${smWorkDir} ${smWorkDir}`);
      expect(joined).toContain(`--ro-bind ${smGitlink} ${smGitlink}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });
  });

  // -------------------------------------------------------------------------
  // Review finding: control files (`config`, `config.worktree`, `commondir`,
  // `gitdir`) at every gitdir site were classified/bound using
  // `statSync`/`existsSync`/`--ro-bind-try`, all of which FOLLOW symlinks. The
  // worktree/gitdir/modules trees are RW-writable by the confined coder and
  // PERSIST across sessions, so a PRIOR session can replant any of these
  // control paths as a symlink to an arbitrary host file (e.g. `~/.ssh/
  // id_rsa`, a server `.env`) — the NEXT spawn then follows the link and
  // either (a) misclassifies a directory as a submodule gitdir (the `config`
  // sentinel check) or (b) RO-binds the real host target readable inside the
  // sandbox (every other control-file bind). The fix routes every one of
  // these sites through `lstat` (never follows a symlink): the classifier
  // simply doesn't recognize a symlinked `config` as a gitdir (skip, not
  // throw — indistinguishable from "no config here"), while every bind site
  // fails CLOSED (`SandboxUnavailableError`) on a symlink/non-regular type
  // rather than binding whatever it resolves to.
  // -------------------------------------------------------------------------
  describe('strict+worktree control-file lstat guard (block symlinked-control-file host disclosure)', () => {
    it('RED→GREEN: submodule config sentinel is a SYMLINK to a host file — NOT classified a gitdir, never bound, host target never exposed', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('lstat-submodule-config-symlink');
      const evilGitdir = path.join(gitdirPath, 'modules', 'evil');
      fs.mkdirSync(evilGitdir, { recursive: true });
      const hostSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lstat-host-secret-config-'));
      const hostSecretFile = path.join(hostSecretDir, 'secret');
      fs.writeFileSync(hostSecretFile, 'TOP SECRET HOST DATA\n');
      fs.symlinkSync(hostSecretFile, path.join(evilGitdir, 'config'));

      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const joined = out.args.join(' ');
      // `evil` was never classified a gitdir: no bind of its `config` path...
      expect(joined).not.toContain(path.join(evilGitdir, 'config'));
      // ...and no bind exposing the symlink TARGET either (the actual host
      // secret file must never appear as a bind source/dest anywhere).
      expect(joined).not.toContain(hostSecretFile);
      // The dir itself is also never frozen as a mountpoint — it was never
      // enumerated as a gitdir in the first place, so none of its ancestor-
      // freezing machinery runs for it.
      expect(joined).not.toContain(`--bind ${evilGitdir} ${evilGitdir}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(hostSecretDir, { recursive: true, force: true });
    });

    it('RED→GREEN: a real submodule gitdir whose config.worktree is a SYMLINK to a host file — wrapCommand THROWS', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('lstat-submodule-configworktree-symlink');
      const smGitdir = path.join(gitdirPath, 'modules', 'sm');
      fs.mkdirSync(smGitdir, { recursive: true });
      fs.writeFileSync(path.join(smGitdir, 'config'), '[core]\n');
      const hostSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lstat-host-secret-cw-'));
      const hostSecretFile = path.join(hostSecretDir, 'secret');
      fs.writeFileSync(hostSecretFile, 'TOP SECRET HOST DATA\n');
      fs.symlinkSync(hostSecretFile, path.join(smGitdir, 'config.worktree'));

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(hostSecretDir, { recursive: true, force: true });
    });

    it('RED→GREEN: a real submodule gitdir whose commondir is a SYMLINK to a host file — wrapCommand THROWS', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('lstat-submodule-commondir-symlink');
      const smGitdir = path.join(gitdirPath, 'modules', 'sm');
      fs.mkdirSync(smGitdir, { recursive: true });
      fs.writeFileSync(path.join(smGitdir, 'config'), '[core]\n');
      const hostSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lstat-host-secret-commondir-'));
      const hostSecretFile = path.join(hostSecretDir, 'secret');
      fs.writeFileSync(hostSecretFile, 'TOP SECRET HOST DATA\n');
      fs.symlinkSync(hostSecretFile, path.join(smGitdir, 'commondir'));

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(hostSecretDir, { recursive: true, force: true });
    });

    it('RED→GREEN: a real submodule gitdir whose gitdir back-pointer file is a SYMLINK to a host file — wrapCommand THROWS', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('lstat-submodule-gitdir-symlink');
      const smGitdir = path.join(gitdirPath, 'modules', 'sm');
      fs.mkdirSync(smGitdir, { recursive: true });
      fs.writeFileSync(path.join(smGitdir, 'config'), '[core]\n');
      const hostSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lstat-host-secret-gitdir-'));
      const hostSecretFile = path.join(hostSecretDir, 'secret');
      fs.writeFileSync(hostSecretFile, 'TOP SECRET HOST DATA\n');
      fs.symlinkSync(hostSecretFile, path.join(smGitdir, 'gitdir'));

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(hostSecretDir, { recursive: true, force: true });
    });

    it('round-18: a real submodule gitdir whose `hooks` is a SYMLINK to a host directory — wrapCommand THROWS', () => {
      // Round-18 removed the unconditional `--tmpfs hooks` overlay for
      // submodule gitdirs (superseded by RO-binding the whole gitdir), which
      // used to neutralize a pre-planted `hooks` symlink for free by
      // replacing it outright. Without that overlay, a `hooks` entry that is
      // ALREADY a symlink (planted before this spawn) would still resolve
      // through the RO-bound parent to wherever it points — the same
      // lstat-never-follow discipline as every other submodule control file
      // must apply here too.
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('lstat-submodule-hooks-symlink');
      const smGitdir = path.join(gitdirPath, 'modules', 'sm');
      fs.mkdirSync(smGitdir, { recursive: true });
      fs.writeFileSync(path.join(smGitdir, 'config'), '[core]\n');
      const hostSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lstat-host-secret-hooks-'));
      fs.symlinkSync(hostSecretDir, path.join(smGitdir, 'hooks'));

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(hostSecretDir, { recursive: true, force: true });
    });

    it('RED→GREEN: top-level per-gitdir config.worktree is a SYMLINK to a host file — wrapCommand THROWS (maskConfigWorktreeImmutable/roBindControlFile path)', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('lstat-top-configworktree-symlink');
      const hostSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lstat-host-secret-top-cw-'));
      const hostSecretFile = path.join(hostSecretDir, 'secret');
      fs.writeFileSync(hostSecretFile, 'TOP SECRET HOST DATA\n');
      fs.symlinkSync(hostSecretFile, path.join(gitdirPath, 'config.worktree'));

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(hostSecretDir, { recursive: true, force: true });
    });

    it('absent top-level per-gitdir config.worktree still masks with /dev/null (round-15 behavior preserved)', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('lstat-top-configworktree-absent');
      const svc = new SandboxSpawnService(() => 'userns');
      const out = svc.wrapCommand({
        state: baseState({ projectFolder: projectRoot, strict: true }),
        command: 'bash', commandArgs: ['-i'],
        worktreePath: wtRoot,
      });
      const p = path.join(gitdirPath, 'config.worktree');
      expect(out.args.join(' ')).toContain(`--ro-bind /dev/null ${p}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });

    it('RED→GREEN: top-level per-gitdir config is a SYMLINK to a host file — wrapCommand THROWS', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('lstat-top-config-symlink');
      const hostSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lstat-host-secret-top-config-'));
      const hostSecretFile = path.join(hostSecretDir, 'secret');
      fs.writeFileSync(hostSecretFile, 'TOP SECRET HOST DATA\n');
      fs.symlinkSync(hostSecretFile, path.join(gitdirPath, 'config'));

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(hostSecretDir, { recursive: true, force: true });
    });

    it('RED→GREEN: shared main .git/config is a SYMLINK to a host file — wrapCommand THROWS', () => {
      const { projectRoot, wtRoot } = makeLinkedWorktree('lstat-shared-config-symlink');
      const hostSecretDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lstat-host-secret-shared-config-'));
      const hostSecretFile = path.join(hostSecretDir, 'secret');
      fs.writeFileSync(hostSecretFile, 'TOP SECRET HOST DATA\n');
      fs.symlinkSync(hostSecretFile, path.join(projectRoot, '.git', 'config'));

      const svc = new SandboxSpawnService(() => 'userns');
      expect(() =>
        svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        }),
      ).toThrow(SandboxUnavailableError);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
      fs.rmSync(hostSecretDir, { recursive: true, force: true });
    });

    it('happy path (all submodule control files regular) UNCHANGED: the whole gitdir is RO-bound, no throw, legit control files present', () => {
      const { projectRoot, wtRoot, gitdirPath } = makeLinkedWorktree('lstat-submodule-happy');
      const smGitdir = path.join(gitdirPath, 'modules', 'sm');
      fs.mkdirSync(smGitdir, { recursive: true });
      fs.writeFileSync(path.join(smGitdir, 'config'), '[core]\n');
      fs.writeFileSync(path.join(smGitdir, 'commondir'), '../..\n');
      fs.writeFileSync(path.join(smGitdir, 'gitdir'), 'somewhere\n');

      const svc = new SandboxSpawnService(() => 'userns');
      let out: ReturnType<typeof svc.wrapCommand> | undefined;
      expect(() => {
        out = svc.wrapCommand({
          state: baseState({ projectFolder: projectRoot, strict: true }),
          command: 'bash', commandArgs: ['-i'],
          worktreePath: wtRoot,
        });
      }).not.toThrow();
      const joined = out!.args.join(' ');
      // Round-18: no more per-file overlays — the whole gitdir (config,
      // config.worktree, commondir, gitdir all included) is RO-bound in one
      // mount, which is what actually closes the commondir-redirect RCE.
      expect(joined).toContain(`--ro-bind ${smGitdir} ${smGitdir}`);
      expect(joined).not.toContain(`--ro-bind ${path.join(smGitdir, 'config')} ${path.join(smGitdir, 'config')}`);
      expect(joined).not.toContain(`--ro-bind-try ${path.join(smGitdir, 'commondir')} ${path.join(smGitdir, 'commondir')}`);
      expect(joined).not.toContain(`--ro-bind-try ${path.join(smGitdir, 'gitdir')} ${path.join(smGitdir, 'gitdir')}`);

      fs.rmSync(projectRoot, { recursive: true, force: true });
      fs.rmSync(wtRoot, { recursive: true, force: true });
    });
  });
});

describe('SandboxSpawnService — env staging bind', () => {
  it('binds ONLY the per-session env dir it is handed, never a shared root', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const { args } = svc.wrapCommand({
      state: {
        projectId: 'p1', enabled: true, trusted: false,
        projectFolder: '/proj', allowlist: [], strict: true, deniedGlobs: [],
      },
      command: '/bin/bash',
      commandArgs: ['-i'],
      envDir: '/data/terminal-env/42/terminal-7',
    });

    // The caller is responsible for passing a SESSION-scoped path — strict mode
    // exists to confine untrusted (widget-origin) agents, and the staging root
    // holds every live session's secret files. Binding the root would hand a
    // confined agent every other job's credentials.
    const i = args.indexOf('/data/terminal-env/42/terminal-7');
    expect(i).toBeGreaterThan(-1);
    expect(args[i - 1]).toBe('--bind');
    expect(args).not.toContain('/data/terminal-env/42');
    expect(args).not.toContain('/data/terminal-env');
  });

  it('omits the bind entirely when no env dir is given', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const { args } = svc.wrapCommand({
      state: {
        projectId: 'p1', enabled: true, trusted: false,
        projectFolder: '/proj', allowlist: [], strict: true, deniedGlobs: [],
      },
      command: '/bin/bash',
      commandArgs: ['-i'],
    });
    expect(args.join(' ')).not.toContain('terminal-env');
  });
});

describe('SandboxSpawnService git credential parity (transparent GitHub auth)', () => {
  const home = process.env.HOME || '/root';
  const gitconfig = path.join(home, '.gitconfig');
  const secret = '/data/.runhq-cred-token';

  it('RO-binds the global gitconfig into a non-strict sandbox, and never the server-only credential secret', () => {
    // The helper inside authenticates as the job (RUNHQ_JOB_ID + RUNHQ_READY_TOKEN), scoped to its project: the
    // server's own secret (which also signs every job's token) is never a job's to read.
    // Even handed the secret's path the way the server used to hand it (a third constructor argument): never bound.
    const Ctor = SandboxSpawnService as unknown as new (...a: unknown[]) => SandboxSpawnService;
    const svc = new Ctor(() => 'userns', [], secret);
    const { args } = svc.wrapCommand({
      state: enabledState(),
      command: '/bin/bash',
      commandArgs: [],
    });
    const joined = args.join(' ');
    expect(joined).toContain(`--ro-bind-try ${gitconfig} ${gitconfig}`);
    expect(joined).not.toContain('.runhq-cred-token');
  });

  it('does NOT expose the credential secret or global gitconfig to a strict (untrusted) sandbox', () => {
    const svc = new SandboxSpawnService(() => 'userns', []);
    const { args } = svc.wrapCommand({
      state: enabledState({ strict: true, deniedGlobs: [] }),
      command: '/bin/bash',
      commandArgs: [],
    });
    const joined = args.join(' ');
    expect(joined).not.toContain('.runhq-cred-token');
    expect(joined).not.toContain('.gitconfig');
  });

  it('still binds the gitconfig when no secret path is configured, but omits the secret bind', () => {
    const svc = new SandboxSpawnService(() => 'userns');
    const { args } = svc.wrapCommand({
      state: enabledState(),
      command: '/bin/bash',
      commandArgs: [],
    });
    const joined = args.join(' ');
    expect(joined).toContain(`--ro-bind-try ${gitconfig} ${gitconfig}`);
    expect(joined).not.toContain('.runhq-cred-token');
  });
});
