import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  WorktreeAccessGuard,
  WorktreeAccessDeniedError,
  isPathDenied,
  type WorktreeAccessGuardDeps,
} from './WorktreeAccessGuard.js';

const DEFAULT_DENY_GLOBS = ['.env', '.env.*', '**/.env', '**/.env.*'];

describe('isPathDenied', () => {
  it('denies .env at the root (via literal glob and via **/.env)', () => {
    expect(isPathDenied('.env', DEFAULT_DENY_GLOBS)).toBe(true);
  });

  it('denies a nested .env via the **/.env glob', () => {
    expect(isPathDenied('packages/web/.env', DEFAULT_DENY_GLOBS)).toBe(true);
  });

  it('allows an ordinary source file', () => {
    expect(isPathDenied('src/app.ts', DEFAULT_DENY_GLOBS)).toBe(false);
  });

  it('denies a variant .env file (.env.local) via .env.*', () => {
    expect(isPathDenied('.env.local', DEFAULT_DENY_GLOBS)).toBe(true);
  });

  it('denies files inside a denied directory (dir-glob semantics)', () => {
    expect(isPathDenied('secrets/k.pem', ['secrets'])).toBe(true);
    expect(isPathDenied('secrets/nested/k.pem', ['secrets'])).toBe(true);
  });

  it('does not deny an unrelated top-level directory sharing a prefix', () => {
    expect(isPathDenied('secretsomething/k.pem', ['secrets'])).toBe(false);
  });
});

describe('WorktreeAccessGuard.assertPathAllowed', () => {
  // A REAL on-disk directory: `evaluateDenied` now existence-gates
  // startingFolder exactly like `jobRoot()` does (Fix pass), so a project
  // root that doesn't actually exist on disk fails closed (denies
  // everything) rather than being lexically checked. Tests below that expect
  // an ALLOW for a non-denied path need a root that's really there.
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'assertallowed-root-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeGuard(overrides: Partial<WorktreeAccessGuardDeps> = {}): WorktreeAccessGuard {
    const deps: WorktreeAccessGuardDeps = {
      getJob: (jobId: string) =>
        jobId === 'job-untrusted'
          ? { untrusted: true, projectId: 'proj-1' }
          : jobId === 'job-trusted'
            ? { untrusted: false, projectId: 'proj-1' }
            : null,
      getProjectStartingFolder: () => root,
      isRulesEnabled: () => true,
      getDeniedGlobs: () => DEFAULT_DENY_GLOBS,
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
      ...overrides,
    };
    return new WorktreeAccessGuard(deps);
  }

  it('throws WorktreeAccessDeniedError for an untrusted job reading a denied path', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', `${root}/.env`)).toThrow(WorktreeAccessDeniedError);
  });

  it('does not throw for a trusted job on the same path', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-trusted', `${root}/.env`)).not.toThrow();
  });

  it('does not throw when rules are disabled for the project', () => {
    const guard = makeGuard({ isRulesEnabled: () => false });
    expect(() => guard.assertPathAllowed('job-untrusted', `${root}/.env`)).not.toThrow();
  });

  it('does not throw for an unknown job', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-does-not-exist', `${root}/.env`)).not.toThrow();
  });

  it('does not throw for a null/undefined jobId', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed(null, `${root}/.env`)).not.toThrow();
    expect(() => guard.assertPathAllowed(undefined, `${root}/.env`)).not.toThrow();
  });

  it('does not throw for a path outside the project root (resolveSafePath already owns that)', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', '/etc/passwd')).not.toThrow();
  });

  it('does not throw for an untrusted job on a non-denied path', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', `${root}/src/app.ts`)).not.toThrow();
  });

  it('resolves a relative candidate path against the project root', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', '.env')).toThrow(WorktreeAccessDeniedError);
  });

  it('fails closed (denies) when the project has no resolvable starting folder and no worktree (Fix pass)', () => {
    // An untrusted job with NO resolvable root cannot be safely confined, so
    // it must be denied rather than treated as a no-op allow — see the
    // dedicated "fail closed when untrusted job has no resolvable root"
    // describe block below for the full rationale.
    const guard = makeGuard({ getProjectStartingFolder: () => null });
    expect(() => guard.assertPathAllowed('job-untrusted', `${root}/.env`)).toThrow(WorktreeAccessDeniedError);
  });

  it('propagates the relative denied path on the thrown error', () => {
    const guard = makeGuard();
    try {
      guard.assertPathAllowed('job-untrusted', `${root}/.env`);
      expect.unreachable('expected assertPathAllowed to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(WorktreeAccessDeniedError);
      expect((err as WorktreeAccessDeniedError).relPath).toBe('.env');
      expect((err as Error).message).toBe('Access denied by worktree rules: .env');
    }
  });

  it('calls getDeniedGlobs/isRulesEnabled with the job projectId, not some other id', () => {
    const isRulesEnabled = vi.fn(() => true);
    const getDeniedGlobs = vi.fn(() => DEFAULT_DENY_GLOBS);
    const guard = makeGuard({ isRulesEnabled, getDeniedGlobs });
    expect(() => guard.assertPathAllowed('job-untrusted', `${root}/.env`)).toThrow(WorktreeAccessDeniedError);
    expect(isRulesEnabled).toHaveBeenCalledWith('proj-1');
    expect(getDeniedGlobs).toHaveBeenCalledWith('proj-1');
  });
});

// ---------------------------------------------------------------------------
// Task 17 (P2) — worktree-aware root list. The File node executor now prefers
// a worktree-backed job's `gitWorktreePath` over the project's shared
// `startingFolder` (wireWorkflowSubsystem.ts). If the guard only ever checked
// candidates against `startingFolder`, a `<worktree>/.env` candidate would
// compute as "outside root" (relative to startingFolder starts with `..`)
// and the guard's out-of-root branch would silently ALLOW it — a bypass.
// These tests prove the guard now checks candidates against EITHER root.
// ---------------------------------------------------------------------------
describe('WorktreeAccessGuard — worktree-aware root list (Task 17)', () => {
  // REAL on-disk directories: `evaluateDenied` now existence-gates both
  // candidate roots exactly like `jobRoot()` does (Fix pass), so a
  // startingFolder/worktree that doesn't exist on disk is excluded from the
  // root list entirely rather than lexically checked.
  let startingFolder: string;
  let worktree: string;

  beforeEach(() => {
    startingFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'task17-startingfolder-'));
    worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'task17-worktree-'));
  });

  afterEach(() => {
    fs.rmSync(startingFolder, { recursive: true, force: true });
    fs.rmSync(worktree, { recursive: true, force: true });
  });

  function makeGuard(overrides: Partial<WorktreeAccessGuardDeps> = {}): WorktreeAccessGuard {
    const deps: WorktreeAccessGuardDeps = {
      getJob: (jobId: string) =>
        jobId === 'job-untrusted'
          ? { untrusted: true, projectId: 'proj-1', gitWorktreePath: worktree }
          : jobId === 'job-trusted'
            ? { untrusted: false, projectId: 'proj-1', gitWorktreePath: worktree }
            : jobId === 'job-untrusted-no-worktree'
              ? { untrusted: true, projectId: 'proj-1', gitWorktreePath: null }
              : null,
      getProjectStartingFolder: () => startingFolder,
      isRulesEnabled: () => true,
      getDeniedGlobs: () => DEFAULT_DENY_GLOBS,
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
      ...overrides,
    };
    return new WorktreeAccessGuard(deps);
  }

  it('denies a candidate at <worktree>/.env (previously would have been allowed as out-of-root)', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', `${worktree}/.env`)).toThrow(WorktreeAccessDeniedError);
  });

  it('allows a non-denied candidate at <worktree>/src/app.ts', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', `${worktree}/src/app.ts`)).not.toThrow();
  });

  it('still denies a candidate at <startingFolder>/.env (worktree root does not eclipse the project root)', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', `${startingFolder}/.env`)).toThrow(WorktreeAccessDeniedError);
  });

  it('allows a candidate under neither root', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', '/etc/passwd')).not.toThrow();
  });

  it('is a no-op (all allowed) for a trusted job even with a worktree set', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-trusted', `${worktree}/.env`)).not.toThrow();
    expect(() => guard.assertPathAllowed('job-trusted', `${startingFolder}/.env`)).not.toThrow();
  });

  it('falls back to startingFolder-only checking when the job has no gitWorktreePath', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted-no-worktree', `${startingFolder}/.env`)).toThrow(
      WorktreeAccessDeniedError,
    );
    // Not under startingFolder and there's no worktree root to match either.
    expect(() => guard.assertPathAllowed('job-untrusted-no-worktree', `${worktree}/.env`)).not.toThrow();
  });

  it('existence-gates the worktree root (Fix pass): a stale (deleted) worktree no longer functions as a checked root at all', () => {
    // Superseded spec: the guard now MUST existsSync-gate gitWorktreePath,
    // mirroring `jobRoot()` exactly. A stale worktree isn't just "denied
    // conservatively" — it's excluded from the root list entirely, same as
    // `jobRoot()` falls back past it. See the dedicated "stale worktree"
    // describe block below for why the OLD "always deny under a nonexistent
    // worktree" behavior was itself the bypass: it let a stale worktree keep
    // acting as the RELATIVE-resolution base (`roots[0]`) even though no live
    // file operation ever resolves anything there.
    const deadWorktree = path.join(os.tmpdir(), 'task17-dead-worktree-does-not-exist-xyz');
    const guard = makeGuard({
      getJob: (jobId: string) =>
        jobId === 'job-untrusted' ? { untrusted: true, projectId: 'proj-1', gitWorktreePath: deadWorktree } : null,
    });
    // The dead worktree is no longer a candidate root, so an absolute path
    // under it resolves to "outside every candidate root" — resolveSafePath's
    // concern, not this guard's.
    expect(() => guard.assertPathAllowed('job-untrusted', `${deadWorktree}/.env`)).not.toThrow();
    // startingFolder is still live and still enforced.
    expect(() => guard.assertPathAllowed('job-untrusted', `${startingFolder}/.env`)).toThrow(
      WorktreeAccessDeniedError,
    );
  });

  it('isDenied agrees with assertPathAllowed across both roots', () => {
    const guard = makeGuard();
    for (const p of [`${worktree}/.env`, `${worktree}/src/app.ts`, `${startingFolder}/.env`, '/etc/passwd']) {
      let threw = false;
      try {
        guard.assertPathAllowed('job-untrusted', p);
      } catch {
        threw = true;
      }
      expect(guard.isDenied('job-untrusted', p)).toBe(threw);
    }
  });
});

// ---------------------------------------------------------------------------
// P1 fix — HOST-TOOL twin of the PTY `.git`-control-file escalation. `.git`
// (the linked worktree's own gitdir-link FILE) was not covered by any
// user-configured deny-glob, so `write_project_file('.git', ...)` (or
// `.git/config`, `.git/hooks/*`) could overwrite it before a later host-side
// git op (PR-preflight commit, WorktreeManager.commit) runs against the
// coder-controlled repo UNSANDBOXED. The fix ALWAYS denies `.git`/`.git/**`
// for untrusted jobs, regardless of the project's own deny-glob config —
// these tests use an EMPTY deny-glob list to prove the deny is not merely
// inherited from user config.
// ---------------------------------------------------------------------------
describe('WorktreeAccessGuard — .git control dir is always denied for untrusted jobs (P1 fix)', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitdeny-root-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeGuard(overrides: Partial<WorktreeAccessGuardDeps> = {}): WorktreeAccessGuard {
    const deps: WorktreeAccessGuardDeps = {
      getJob: (jobId: string) =>
        jobId === 'job-untrusted'
          ? { untrusted: true, projectId: 'proj-1' }
          : jobId === 'job-trusted'
            ? { untrusted: false, projectId: 'proj-1' }
            : null,
      getProjectStartingFolder: () => root,
      isRulesEnabled: () => true,
      getDeniedGlobs: () => [], // deliberately empty — proves the .git deny is NOT user-config-derived
      isGitControlProtected: () => false, // this suite covers the UNTRUSTED path; the sandbox-enabled path has its own suite
      getSandboxSecretGlobs: () => [],
      ...overrides,
    };
    return new WorktreeAccessGuard(deps);
  }

  it('denies `.git` itself for an untrusted job even with an empty deny-glob config', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', '.git')).toThrow(WorktreeAccessDeniedError);
    expect(guard.isDenied('job-untrusted', '.git')).toBe(true);
  });

  it('denies `.git/config` for an untrusted job', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', '.git/config')).toThrow(WorktreeAccessDeniedError);
    expect(guard.isDenied('job-untrusted', '.git/config')).toBe(true);
  });

  it('denies `.git/hooks/pre-commit` for an untrusted job', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', '.git/hooks/pre-commit')).toThrow(WorktreeAccessDeniedError);
    expect(guard.isDenied('job-untrusted', '.git/hooks/pre-commit')).toBe(true);
  });

  it('does NOT deny `.gitignore` (exact-name match only, not a `.git`-prefix glob)', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', '.gitignore')).not.toThrow();
    expect(guard.isDenied('job-untrusted', '.gitignore')).toBe(false);
  });

  it('does NOT deny `.github/workflows/x.yml`', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', '.github/workflows/x.yml')).not.toThrow();
    expect(guard.isDenied('job-untrusted', '.github/workflows/x.yml')).toBe(false);
  });

  it('allows `.git` for a trusted job (untrusted-gated)', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-trusted', '.git')).not.toThrow();
    expect(() => guard.assertPathAllowed('job-trusted', '.git/config')).not.toThrow();
  });
});

describe('isPathDenied — .git control-glob exact semantics (P1 fix)', () => {
  const GIT_CONTROL_GLOBS = ['.git', '.git/**'];

  it('denies .git itself', () => {
    expect(isPathDenied('.git', GIT_CONTROL_GLOBS)).toBe(true);
  });

  it('denies .git/config and nested .git paths', () => {
    expect(isPathDenied('.git/config', GIT_CONTROL_GLOBS)).toBe(true);
    expect(isPathDenied('.git/hooks/pre-commit', GIT_CONTROL_GLOBS)).toBe(true);
  });

  it('does not deny .gitignore or .github/**', () => {
    expect(isPathDenied('.gitignore', GIT_CONTROL_GLOBS)).toBe(false);
    expect(isPathDenied('.github/workflows/x.yml', GIT_CONTROL_GLOBS)).toBe(false);
  });
});

describe('WorktreeAccessGuard.isDenied (non-throwing sibling, used to filter search/find results)', () => {
  // A REAL on-disk directory — see the existence-gating note in the
  // `assertPathAllowed` describe block above for why this can no longer be a
  // fake, nonexistent path.
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'isdenied-root-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeGuard(overrides: Partial<WorktreeAccessGuardDeps> = {}): WorktreeAccessGuard {
    const deps: WorktreeAccessGuardDeps = {
      getJob: (jobId: string) =>
        jobId === 'job-untrusted'
          ? { untrusted: true, projectId: 'proj-1' }
          : jobId === 'job-trusted'
            ? { untrusted: false, projectId: 'proj-1' }
            : null,
      getProjectStartingFolder: () => root,
      isRulesEnabled: () => true,
      getDeniedGlobs: () => DEFAULT_DENY_GLOBS,
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
      ...overrides,
    };
    return new WorktreeAccessGuard(deps);
  }

  it('returns true (never throws) for an untrusted job on a denied path', () => {
    const guard = makeGuard();
    expect(guard.isDenied('job-untrusted', '.env')).toBe(true);
  });

  it('returns false for a trusted job on the same path', () => {
    const guard = makeGuard();
    expect(guard.isDenied('job-trusted', '.env')).toBe(false);
  });

  it('returns false for an untrusted job on a non-denied path', () => {
    const guard = makeGuard();
    expect(guard.isDenied('job-untrusted', 'src/app.ts')).toBe(false);
  });

  it('returns false for every no-op case (rules-off, null jobId, unknown job)', () => {
    expect(makeGuard({ isRulesEnabled: () => false }).isDenied('job-untrusted', '.env')).toBe(false);
    expect(makeGuard().isDenied(null, '.env')).toBe(false);
    expect(makeGuard().isDenied('job-does-not-exist', '.env')).toBe(false);
  });

  it('returns true (fails closed) when the project has no resolvable starting folder and no worktree (Fix pass)', () => {
    expect(makeGuard({ getProjectStartingFolder: () => null }).isDenied('job-untrusted', '.env')).toBe(true);
  });

  it('agrees with assertPathAllowed on the same inputs (shared evaluation core)', () => {
    const guard = makeGuard();
    for (const p of ['.env', '.env.local', 'packages/web/.env', 'src/app.ts', '/etc/passwd']) {
      let threw = false;
      try {
        guard.assertPathAllowed('job-untrusted', p);
      } catch {
        threw = true;
      }
      expect(guard.isDenied('job-untrusted', p)).toBe(threw);
    }
  });
});

// ---------------------------------------------------------------------------
// Task 19 (P1) — jobRoot: the single-root confinement boundary ServerToolExecutor
// passes to FileService's project-file/search tools, so an untrusted job's
// read_project_file/search_project can't reach a SIBLING project under the
// shared dataDir (previously FileService rooted at config.dataDir, which
// contains every project). Mirrors the File-executor resolveRoot semantics:
// worktree-if-exists, else startingFolder, else undefined.
// ---------------------------------------------------------------------------
describe('WorktreeAccessGuard.jobRoot', () => {
  let realWorktree: string;
  // A real on-disk directory standing in for `startingFolder` — jobRoot now
  // existence-checks startingFolder the same way it already did the
  // worktree (Fix pass), so tests asserting a startingFolder is RETURNED
  // must back it with a real directory, not a string literal.
  let realStartingFolder: string;

  beforeEach(() => {
    realWorktree = fs.mkdtempSync(path.join(os.tmpdir(), 'jobroot-worktree-'));
    realStartingFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'jobroot-startingfolder-'));
  });

  afterEach(() => {
    fs.rmSync(realWorktree, { recursive: true, force: true });
    fs.rmSync(realStartingFolder, { recursive: true, force: true });
  });

  function makeGuard(overrides: Partial<WorktreeAccessGuardDeps> = {}): WorktreeAccessGuard {
    const deps: WorktreeAccessGuardDeps = {
      getJob: () => null,
      getProjectStartingFolder: () => realStartingFolder,
      isRulesEnabled: () => true,
      getDeniedGlobs: () => [],
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
      ...overrides,
    };
    return new WorktreeAccessGuard(deps);
  }

  it('returns undefined for a null/undefined jobId', () => {
    const guard = makeGuard();
    expect(guard.jobRoot(null)).toBeUndefined();
    expect(guard.jobRoot(undefined)).toBeUndefined();
  });

  it('returns undefined for an unknown job', () => {
    const guard = makeGuard({ getJob: () => null });
    expect(guard.jobRoot('job-does-not-exist')).toBeUndefined();
  });

  it('prefers the worktree path when it exists on disk', () => {
    const guard = makeGuard({
      getJob: () => ({ untrusted: true, projectId: 'proj-1', gitWorktreePath: realWorktree }),
    });
    expect(guard.jobRoot('job-1')).toBe(realWorktree);
  });

  it('falls back to startingFolder when gitWorktreePath is unset', () => {
    const guard = makeGuard({
      getJob: () => ({ untrusted: true, projectId: 'proj-1', gitWorktreePath: null }),
      getProjectStartingFolder: () => realStartingFolder,
    });
    expect(guard.jobRoot('job-1')).toBe(realStartingFolder);
  });

  it('falls back to startingFolder when the recorded worktree no longer exists on disk', () => {
    const guard = makeGuard({
      getJob: () => ({ untrusted: true, projectId: 'proj-1', gitWorktreePath: '/tmp/definitely-does-not-exist-xyz' }),
      getProjectStartingFolder: () => realStartingFolder,
    });
    expect(guard.jobRoot('job-1')).toBe(realStartingFolder);
  });

  it('returns undefined when the job has no projectId and no usable worktree', () => {
    const guard = makeGuard({
      getJob: () => ({ untrusted: true, projectId: null, gitWorktreePath: null }),
    });
    expect(guard.jobRoot('job-1')).toBeUndefined();
  });

  it('returns undefined when the project has no resolvable starting folder', () => {
    const guard = makeGuard({
      getJob: () => ({ untrusted: true, projectId: 'proj-1', gitWorktreePath: null }),
      getProjectStartingFolder: () => null,
    });
    expect(guard.jobRoot('job-1')).toBeUndefined();
  });

  it('computes a root for a TRUSTED job too — jobRoot is not gated on untrusted (fixes the dataDir bug for everyone)', () => {
    const guard = makeGuard({
      getJob: () => ({ untrusted: false, projectId: 'proj-1', gitWorktreePath: null }),
      getProjectStartingFolder: () => realStartingFolder,
    });
    expect(guard.jobRoot('job-1')).toBe(realStartingFolder);
  });

  // -------------------------------------------------------------------------
  // Fix pass — startingFolder must be existence-checked too (Important
  // finding). Before this fix, `assertRealpathWithin` threw "sandbox root
  // does not exist" when a project's `startingFolder` was configured but not
  // yet on disk (e.g. checkout never ran), turning what used to be a
  // dataDir-fallback into a hard crash for any project-file tool. jobRoot
  // must treat a missing startingFolder the same as a missing worktree: fall
  // through to `undefined` rather than handing back a path nothing can
  // realpath.
  // -------------------------------------------------------------------------
  it('returns undefined when startingFolder is set but does not exist on disk', () => {
    const guard = makeGuard({
      getJob: () => ({ untrusted: true, projectId: 'proj-1', gitWorktreePath: null }),
      getProjectStartingFolder: () => '/tmp/jobroot-missing-starting-folder-xyz',
    });
    expect(guard.jobRoot('job-1')).toBeUndefined();
  });

  it('still returns startingFolder when it exists on disk', () => {
    const guard = makeGuard({
      getJob: () => ({ untrusted: true, projectId: 'proj-1', gitWorktreePath: null }),
      getProjectStartingFolder: () => realStartingFolder,
    });
    expect(guard.jobRoot('job-1')).toBe(realStartingFolder);
  });
});

// ---------------------------------------------------------------------------
// Fix pass — fail closed when an untrusted job has NO resolvable root (no
// worktree, no project startingFolder). Previously `evaluateDenied` returned
// `null` (allow) in this state, and `jobRoot()` returns `undefined` for the
// same job — which makes `ServerToolExecutor` pass `root: undefined` to
// `FileService`, which falls back to `config.projectDir || config.dataDir`
// (the shared parent of every project): an unrestricted sibling-project leak
// with the deny-glob guard silently a no-op. An untrusted job that cannot be
// confined to any root must be denied everything, not allowed everything.
// ---------------------------------------------------------------------------
describe('WorktreeAccessGuard — fail closed when untrusted job has no resolvable root (Fix pass)', () => {
  function makeGuard(overrides: Partial<WorktreeAccessGuardDeps> = {}): WorktreeAccessGuard {
    const deps: WorktreeAccessGuardDeps = {
      getJob: (jobId: string) =>
        jobId === 'job-untrusted-no-root'
          ? { untrusted: true, projectId: 'proj-1', gitWorktreePath: null }
          : jobId === 'job-trusted-no-root'
            ? { untrusted: false, projectId: 'proj-1', gitWorktreePath: null }
            : null,
      getProjectStartingFolder: () => null, // no startingFolder configured for the project
      isRulesEnabled: () => true,
      getDeniedGlobs: () => DEFAULT_DENY_GLOBS,
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
      ...overrides,
    };
    return new WorktreeAccessGuard(deps);
  }

  it('assertPathAllowed throws for an untrusted job with no worktree and no startingFolder, for ANY path', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted-no-root', 'anything')).toThrow(WorktreeAccessDeniedError);
    expect(() => guard.assertPathAllowed('job-untrusted-no-root', '/some/absolute/path.ts')).toThrow(
      WorktreeAccessDeniedError,
    );
  });

  it('isDenied is true (non-throwing) for the same no-root untrusted job', () => {
    const guard = makeGuard();
    expect(guard.isDenied('job-untrusted-no-root', 'anything')).toBe(true);
  });

  it('does NOT deny a trusted job in the same no-root state (no-op preserved for trusted jobs)', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-trusted-no-root', 'anything')).not.toThrow();
    expect(guard.isDenied('job-trusted-no-root', 'anything')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Task 19 (P2) — root normalization: a stored root with a trailing slash
// (e.g. `/proj/`) must not defeat the `abs.startsWith(root + path.sep)`
// membership check. Without path.resolve() normalization, `/proj/` + sep
// produces the literal prefix `/proj//`, which `/proj/.env` does NOT start
// with — silently skipping the deny-glob check (bypass).
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Fix pass (Finding 2) — requiresRootButHasNone: the pre-flight short-circuit
// search/find handlers must call BEFORE touching fileService, so a no-root
// untrusted job never triggers a dataDir scan that's only cleaned up
// afterward by filterDeniedResults. See ServerToolExecutor.accessGuard.test.ts
// for the search_project/find_project_files/search_files/find_files
// call-site tests that assert fileService is never invoked in this state.
// ---------------------------------------------------------------------------
describe('WorktreeAccessGuard.requiresRootButHasNone', () => {
  // A real on-disk directory standing in for a resolvable startingFolder —
  // jobRoot (which requiresRootButHasNone delegates to) now existence-checks
  // startingFolder, so "has a root" tests must back it with a real directory.
  let realHasRoot: string;

  beforeEach(() => {
    realHasRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'requiresroot-has-root-'));
  });

  afterEach(() => {
    fs.rmSync(realHasRoot, { recursive: true, force: true });
  });

  function makeGuard(overrides: Partial<WorktreeAccessGuardDeps> = {}): WorktreeAccessGuard {
    const deps: WorktreeAccessGuardDeps = {
      getJob: (jobId: string) =>
        jobId === 'job-untrusted-no-root'
          ? { untrusted: true, projectId: 'proj-1', gitWorktreePath: null }
          : jobId === 'job-untrusted-with-root'
            ? { untrusted: true, projectId: 'proj-1', gitWorktreePath: null }
            : jobId === 'job-trusted-no-root'
              ? { untrusted: false, projectId: 'proj-1', gitWorktreePath: null }
              : null,
      getProjectStartingFolder: (pid: string) => (pid === 'proj-1-with-root' ? realHasRoot : null),
      isRulesEnabled: () => true,
      getDeniedGlobs: () => [],
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
      ...overrides,
    };
    return new WorktreeAccessGuard(deps);
  }

  it('is true for an untrusted, rules-enabled job with no worktree and no startingFolder', () => {
    const guard = makeGuard();
    expect(guard.requiresRootButHasNone('job-untrusted-no-root')).toBe(true);
  });

  it('is false for a trusted job in the same no-root state', () => {
    const guard = makeGuard();
    expect(guard.requiresRootButHasNone('job-trusted-no-root')).toBe(false);
  });

  it('is false for an untrusted job that DOES have a resolvable root', () => {
    const guard = makeGuard({
      getJob: () => ({ untrusted: true, projectId: 'proj-1', gitWorktreePath: null }),
      getProjectStartingFolder: () => realHasRoot,
    });
    expect(guard.requiresRootButHasNone('job-untrusted-with-root')).toBe(false);
  });

  it('is true for an untrusted job whose startingFolder is set but does not exist on disk (Fix pass)', () => {
    const guard = makeGuard({
      getJob: () => ({ untrusted: true, projectId: 'proj-1', gitWorktreePath: null }),
      getProjectStartingFolder: () => '/tmp/requiresroot-missing-xyz',
    });
    expect(guard.requiresRootButHasNone('job-untrusted-with-root')).toBe(true);
  });

  it('is false when rules are disabled for the project', () => {
    const guard = makeGuard({ isRulesEnabled: () => false });
    expect(guard.requiresRootButHasNone('job-untrusted-no-root')).toBe(false);
  });

  it('is false for a null/undefined jobId', () => {
    const guard = makeGuard();
    expect(guard.requiresRootButHasNone(null)).toBe(false);
    expect(guard.requiresRootButHasNone(undefined)).toBe(false);
  });

  it('is false for an unknown job', () => {
    const guard = makeGuard();
    expect(guard.requiresRootButHasNone('job-does-not-exist')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Fix pass (Finding 1, P1) — in-root symlink ALIAS defeats the deny-glob
// check. `ln -s .env alias.txt` inside the project root: the lexical
// candidate is `alias.txt` (not deny-glob-matched), and
// `assertRealpathWithin` (FileService) only verifies the REAL target stays
// INSIDE the root (it does — `.env` lives in the same root) — so a host tool
// following the symlink reads/writes the real `.env` unchecked. These tests
// use a REAL temp directory + a REAL symlink (not fakes), since the fix
// depends on `fs.realpathSync` actually resolving the alias.
// ---------------------------------------------------------------------------
describe('WorktreeAccessGuard — in-root symlink alias defeats deny-glob (Fix pass, Finding 1)', () => {
  const DEFAULT_DENY_GLOBS = ['.env', '.env.*', '**/.env', '**/.env.*'];
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-alias-test-'));
    fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(root, 'readme.txt'), 'hello');
    fs.symlinkSync(path.join(root, '.env'), path.join(root, 'alias.txt'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function makeGuard(overrides: Partial<WorktreeAccessGuardDeps> = {}): WorktreeAccessGuard {
    const deps: WorktreeAccessGuardDeps = {
      getJob: (jobId: string) =>
        jobId === 'job-untrusted'
          ? { untrusted: true, projectId: 'proj-1' }
          : jobId === 'job-trusted'
            ? { untrusted: false, projectId: 'proj-1' }
            : null,
      getProjectStartingFolder: () => root,
      isRulesEnabled: () => true,
      getDeniedGlobs: () => DEFAULT_DENY_GLOBS,
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
      ...overrides,
    };
    return new WorktreeAccessGuard(deps);
  }

  it('assertPathAllowed throws for an untrusted job on alias.txt (symlink to denied .env)', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', 'alias.txt')).toThrow(WorktreeAccessDeniedError);
  });

  it('isDenied is true for alias.txt (used to filter search/find/list results)', () => {
    const guard = makeGuard();
    expect(guard.isDenied('job-untrusted', 'alias.txt')).toBe(true);
  });

  it('.env itself is still denied directly (no regression)', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', '.env')).toThrow(WorktreeAccessDeniedError);
  });

  it('a non-alias file (readme.txt) is still allowed', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', 'readme.txt')).not.toThrow();
    expect(guard.isDenied('job-untrusted', 'readme.txt')).toBe(false);
  });

  it('does not throw for a trusted job on the same alias (no-op preserved)', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-trusted', 'alias.txt')).not.toThrow();
  });

  it('propagates the REAL relative path (.env) on the thrown error, not the alias name', () => {
    const guard = makeGuard();
    try {
      guard.assertPathAllowed('job-untrusted', 'alias.txt');
      expect.unreachable('expected assertPathAllowed to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(WorktreeAccessDeniedError);
      expect((err as WorktreeAccessDeniedError).relPath).toBe('.env');
    }
  });

  it('a NEW (not-yet-existing) path is still allowed — lexical check covers it, realpath is skipped (ENOENT)', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', 'brand-new-file.txt')).not.toThrow();
  });

  it('an intra-project symlinked directory whose target is NOT denied is unaffected', () => {
    fs.mkdirSync(path.join(root, 'real-dir'));
    fs.writeFileSync(path.join(root, 'real-dir', 'x.txt'), 'x');
    fs.symlinkSync(path.join(root, 'real-dir'), path.join(root, 'dir-alias'));
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', 'dir-alias/x.txt')).not.toThrow();
  });

  it('a NEW file under a directory symlink-aliasing a DENIED directory is still denied (deepest-ancestor realpath)', () => {
    const guard = makeGuard({ getDeniedGlobs: () => ['secrets', ...DEFAULT_DENY_GLOBS] });
    fs.mkdirSync(path.join(root, 'secrets'));
    fs.symlinkSync(path.join(root, 'secrets'), path.join(root, 'secrets-alias'));
    // new-file.txt does not exist yet under secrets-alias/secrets.
    expect(() => guard.assertPathAllowed('job-untrusted', 'secrets-alias/new-file.txt')).toThrow(
      WorktreeAccessDeniedError,
    );
  });
});

// ---------------------------------------------------------------------------
// Fix pass (P1, real-world reported bypass) — STALE `gitWorktreePath`. A
// worktree-backed job records `job.gitWorktreePath`, but the worktree can be
// lost out from under the job (e.g. a container recreate) while the job row
// still points at it. `jobRoot()` already falls back to `startingFolder` once
// the worktree is gone, so every REAL file operation runs against
// `startingFolder`. Before this fix, `evaluateDenied` did NOT existsSync-gate
// `gitWorktreePath`, so `roots[0]` (the base a RELATIVE candidatePath
// resolves against) stayed pinned to the stale worktree. A RELATIVE alias
// candidate (e.g. `alias.txt` — a symlink to `.env` living in
// `startingFolder`) then resolved to `<stale-worktree>/alias.txt`: a path
// under a directory that doesn't exist, so `fs.realpathSync` throws, the
// realpath alias-deny-check is silently skipped, and the lexical name
// `alias.txt` isn't itself deny-globbed — an outright ALLOW for a path whose
// real content is the denied `.env`. These tests use REAL directories (the
// fix depends on `fs.existsSync`/`fs.realpathSync` behaving as they really
// do) and a nonexistent worktree path (never created on disk).
// ---------------------------------------------------------------------------
describe('WorktreeAccessGuard — stale gitWorktreePath no longer bypasses the deny filter (Fix pass, P1)', () => {
  let startingFolder: string;
  let staleWorktree: string;

  beforeEach(() => {
    startingFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'stale-worktree-startingfolder-'));
    fs.writeFileSync(path.join(startingFolder, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(startingFolder, 'readme.txt'), 'hello');
    fs.symlinkSync(path.join(startingFolder, '.env'), path.join(startingFolder, 'alias.txt'));
    // Recorded on the job but never actually created on disk — simulates a
    // worktree that existed once and was since deleted (container recreate).
    staleWorktree = path.join(os.tmpdir(), `stale-worktree-does-not-exist-${process.hrtime.bigint()}`);
  });

  afterEach(() => {
    fs.rmSync(startingFolder, { recursive: true, force: true });
  });

  function makeGuard(overrides: Partial<WorktreeAccessGuardDeps> = {}): WorktreeAccessGuard {
    const deps: WorktreeAccessGuardDeps = {
      getJob: (jobId: string) =>
        jobId === 'job-untrusted'
          ? { untrusted: true, projectId: 'proj-1', gitWorktreePath: staleWorktree }
          : jobId === 'job-trusted'
            ? { untrusted: false, projectId: 'proj-1', gitWorktreePath: staleWorktree }
            : null,
      getProjectStartingFolder: () => startingFolder,
      isRulesEnabled: () => true,
      getDeniedGlobs: () => DEFAULT_DENY_GLOBS,
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
      ...overrides,
    };
    return new WorktreeAccessGuard(deps);
  }

  it('RELATIVE alias.txt (symlink to denied .env) is denied even with a stale worktree recorded on the job', () => {
    const guard = makeGuard();
    // RED before the fix: roots[0] resolved against the stale worktree,
    // fs.realpathSync on the dead path threw, the alias check was skipped,
    // and 'alias.txt' isn't itself deny-globbed -> allowed. GREEN after the
    // fix: roots[0] falls back to the live startingFolder, exactly where the
    // real file op (jobRoot() fallback) actually operates.
    expect(() => guard.assertPathAllowed('job-untrusted', 'alias.txt')).toThrow(WorktreeAccessDeniedError);
    expect(guard.isDenied('job-untrusted', 'alias.txt')).toBe(true);
  });

  it('RELATIVE .env is still denied directly with a stale worktree recorded', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', '.env')).toThrow(WorktreeAccessDeniedError);
    expect(guard.isDenied('job-untrusted', '.env')).toBe(true);
  });

  it('a normal, non-denied RELATIVE file (readme.txt) is still allowed with a stale worktree recorded', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', 'readme.txt')).not.toThrow();
    expect(guard.isDenied('job-untrusted', 'readme.txt')).toBe(false);
  });

  it('is a no-op (allowed) for a trusted job even with the same stale worktree recorded', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-trusted', 'alias.txt')).not.toThrow();
  });

  it('fails closed (denies every path) when BOTH the worktree is stale AND startingFolder no longer exists', () => {
    const guard = makeGuard({ getProjectStartingFolder: () => '/tmp/also-does-not-exist-xyz-startingfolder' });
    expect(() => guard.assertPathAllowed('job-untrusted', 'alias.txt')).toThrow(WorktreeAccessDeniedError);
    expect(guard.isDenied('job-untrusted', 'alias.txt')).toBe(true);
    expect(guard.isDenied('job-untrusted', 'readme.txt')).toBe(true);
    expect(guard.isDenied('job-untrusted', 'anything-at-all.txt')).toBe(true);
  });
});

describe('WorktreeAccessGuard — trailing-slash root normalization (Task 19/P2)', () => {
  const DEFAULT_DENY_GLOBS = ['.env', '.env.*', '**/.env', '**/.env.*'];
  // A REAL on-disk directory — see the existence-gating note above. The
  // trailing slash is appended when handing it to getProjectStartingFolder
  // (the actual scenario under test), not baked into the temp dir's own name.
  let realRoot: string;

  beforeEach(() => {
    realRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'trailing-slash-root-'));
  });

  afterEach(() => {
    fs.rmSync(realRoot, { recursive: true, force: true });
  });

  function makeGuard(overrides: Partial<WorktreeAccessGuardDeps> = {}): WorktreeAccessGuard {
    const deps: WorktreeAccessGuardDeps = {
      getJob: (jobId: string) =>
        jobId === 'job-untrusted' ? { untrusted: true, projectId: 'proj-1' } : null,
      getProjectStartingFolder: () => `${realRoot}/`,
      isRulesEnabled: () => true,
      getDeniedGlobs: () => DEFAULT_DENY_GLOBS,
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
      ...overrides,
    };
    return new WorktreeAccessGuard(deps);
  }

  it('still denies <root>/.env when startingFolder is stored with a trailing slash', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', `${realRoot}/.env`)).toThrow(WorktreeAccessDeniedError);
  });

  it('still allows a non-denied path under the trailing-slash root', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', `${realRoot}/src/app.ts`)).not.toThrow();
  });

  it('isDenied agrees (non-throwing sibling)', () => {
    const guard = makeGuard();
    expect(guard.isDenied('job-untrusted', `${realRoot}/.env`)).toBe(true);
    expect(guard.isDenied('job-untrusted', `${realRoot}/src/app.ts`)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Fix pass (Minor, defense-in-depth) — the confinement ROOT ITSELF reachable
// via a symlinked component. `evaluateDenied`'s realpath deny-loop compares
// the fully-canonical `realAbs` (from `resolveRealTolerant`/realpathSync)
// against `roots`, which is only LEXICALLY `path.resolve`d — it never
// resolves symlinks in the root's own path. If `startingFolder` (or
// `gitWorktreePath`) is itself a symlink to another directory, `realAbs`
// canonicalizes past the root entirely and never lexically prefix-matches
// it, so the realpath check is silently skipped — even though the direct
// `.env` is still caught (lexical loop matches by name), an in-root symlink
// ALIAS to it (`alias.txt -> .env`) sails through unchecked. These tests use
// a REAL symlinked directory (not fakes) so the bug/fix depend on actual
// `fs.realpathSync` behavior.
// ---------------------------------------------------------------------------
describe('WorktreeAccessGuard — symlinked confinement-root component (Fix pass, Minor)', () => {
  const DEFAULT_DENY_GLOBS = ['.env', '.env.*', '**/.env', '**/.env.*'];
  let realRoot: string;
  let symlinkParent: string;
  let symlinkedRoot: string;

  beforeEach(() => {
    realRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-symroot-real-'));
    symlinkParent = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-symroot-link-'));
    symlinkedRoot = path.join(symlinkParent, 'link');
    fs.symlinkSync(realRoot, symlinkedRoot);

    fs.writeFileSync(path.join(realRoot, '.env'), 'SECRET=1');
    fs.writeFileSync(path.join(realRoot, 'readme.txt'), 'hello');
    fs.symlinkSync(path.join(realRoot, '.env'), path.join(realRoot, 'alias.txt'));
  });

  afterEach(() => {
    fs.rmSync(symlinkParent, { recursive: true, force: true });
    fs.rmSync(realRoot, { recursive: true, force: true });
  });

  function makeGuard(overrides: Partial<WorktreeAccessGuardDeps> = {}): WorktreeAccessGuard {
    const deps: WorktreeAccessGuardDeps = {
      getJob: (jobId: string) =>
        jobId === 'job-untrusted'
          ? { untrusted: true, projectId: 'proj-1' }
          : jobId === 'job-trusted'
            ? { untrusted: false, projectId: 'proj-1' }
            : null,
      // The project's startingFolder is configured as the SYMLINKED path,
      // not the real directory — this is the scenario under test.
      getProjectStartingFolder: () => symlinkedRoot,
      isRulesEnabled: () => true,
      getDeniedGlobs: () => DEFAULT_DENY_GLOBS,
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
      ...overrides,
    };
    return new WorktreeAccessGuard(deps);
  }

  it('denies alias.txt (symlink to .env) accessed through the symlinked root — RED before the fix', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', 'alias.txt')).toThrow(WorktreeAccessDeniedError);
    expect(guard.isDenied('job-untrusted', 'alias.txt')).toBe(true);
  });

  it('.env itself is still denied directly through the symlinked root (no regression)', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', '.env')).toThrow(WorktreeAccessDeniedError);
  });

  it('a non-alias file (readme.txt) is still allowed through the symlinked root', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted', 'readme.txt')).not.toThrow();
    expect(guard.isDenied('job-untrusted', 'readme.txt')).toBe(false);
  });

  it('does not throw for a trusted job on the same alias through the symlinked root (no-op preserved)', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-trusted', 'alias.txt')).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// Fix pass (Finding 2) — an untrusted job with NO projectId must fail closed,
// not revert to legacy allow. `backfillUntrustedJobs` flips `untrusted=1` for
// any widget-origin todo without filtering on projectId, so an untrusted job
// with a null projectId is reachable. The pre-fix guard folded `!projectId`
// into the trusted-job early return (allow-all), which — for an untrusted job —
// let every file-tool path skip the deny check entirely. Once `untrusted` is
// true, a missing project means we can't establish ANY confinement, so deny.
// ---------------------------------------------------------------------------
describe('WorktreeAccessGuard — fail closed for an untrusted job with no projectId (Fix pass, Finding 2)', () => {
  function makeGuard(overrides: Partial<WorktreeAccessGuardDeps> = {}): WorktreeAccessGuard {
    const deps: WorktreeAccessGuardDeps = {
      getJob: (jobId: string) =>
        jobId === 'job-untrusted-no-proj'
          ? { untrusted: true, projectId: null, gitWorktreePath: null }
          : jobId === 'job-trusted-no-proj'
            ? { untrusted: false, projectId: null, gitWorktreePath: null }
            : null,
      getProjectStartingFolder: () => null,
      isRulesEnabled: () => true,
      getDeniedGlobs: () => DEFAULT_DENY_GLOBS,
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
      ...overrides,
    };
    return new WorktreeAccessGuard(deps);
  }

  it('assertPathAllowed throws for an untrusted job with no projectId, for ANY path', () => {
    const guard = makeGuard();
    expect(() => guard.assertPathAllowed('job-untrusted-no-proj', 'anything')).toThrow(WorktreeAccessDeniedError);
    expect(() => guard.assertPathAllowed('job-untrusted-no-proj', '/abs/path.ts')).toThrow(WorktreeAccessDeniedError);
  });

  it('isDenied is true for an untrusted job with no projectId', () => {
    const guard = makeGuard();
    expect(guard.isDenied('job-untrusted-no-proj', 'anything')).toBe(true);
  });

  it('requiresRootButHasNone is true for an untrusted job with no projectId', () => {
    const guard = makeGuard();
    expect(guard.requiresRootButHasNone('job-untrusted-no-proj')).toBe(true);
  });

  it('preserves the no-op for a TRUSTED job with no projectId (allowed)', () => {
    const guard = makeGuard();
    expect(guard.isDenied('job-trusted-no-proj', 'anything')).toBe(false);
    expect(() => guard.assertPathAllowed('job-trusted-no-proj', 'anything')).not.toThrow();
    expect(guard.requiresRootButHasNone('job-trusted-no-proj')).toBe(false);
  });
});

describe('WorktreeAccessGuard — assertFileToolsPermitted / isConfined (Option A: host file tools denied when confined)', () => {
  const guardFor = (job: { untrusted: boolean; projectId: string | null }, rulesOn = true): WorktreeAccessGuard =>
    new WorktreeAccessGuard({
      getJob: () => ({ ...job, gitWorktreePath: null }),
      getProjectStartingFolder: () => '/x',
      isRulesEnabled: () => rulesOn,
      getDeniedGlobs: () => [],
      isGitControlProtected: () => false,
      getSandboxSecretGlobs: () => [],
    });

  it('throws for a confined (untrusted + rules-on) job', () => {
    const g = guardFor({ untrusted: true, projectId: 'p1' });
    expect(g.isConfined('j')).toBe(true);
    expect(() => g.assertFileToolsPermitted('j')).toThrow(WorktreeAccessDeniedError);
  });
  it('is a no-op for a trusted/native job', () => {
    const g = guardFor({ untrusted: false, projectId: 'p1' });
    expect(g.isConfined('j')).toBe(false);
    expect(() => g.assertFileToolsPermitted('j')).not.toThrow();
  });
  it('is a no-op when rules are disabled for the project', () => {
    const g = guardFor({ untrusted: true, projectId: 'p1' }, false);
    expect(() => g.assertFileToolsPermitted('j')).not.toThrow();
  });
  it('throws for an untrusted job with no project (fail closed)', () => {
    const g = guardFor({ untrusted: true, projectId: null });
    expect(() => g.assertFileToolsPermitted('j')).toThrow(WorktreeAccessDeniedError);
  });
  it('is a no-op for null/undefined jobId', () => {
    const g = guardFor({ untrusted: true, projectId: 'p1' });
    expect(() => g.assertFileToolsPermitted(null)).not.toThrow();
    expect(() => g.assertFileToolsPermitted(undefined)).not.toThrow();
  });
});
