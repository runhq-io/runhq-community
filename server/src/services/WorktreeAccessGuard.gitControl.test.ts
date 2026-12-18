/**
 * The agent's file tools run in the UNSANDBOXED host process. The PTY sandbox can
 * make `.git/config` and `.git/hooks` immutable inside the mount namespace, but
 * that mount does not exist for the host process — so without a guard here,
 * `write_file('.git/hooks/pre-commit')` bypasses the whole producer-side fix and
 * lands a payload the server's next git op runs as root.
 *
 * These pin the git-control deny for TRUSTED jobs in sandbox-enabled projects (the
 * ordinary Filesystem Sandbox), which is strictly wider than the pre-existing
 * untrusted/worktree-rules deny.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { WorktreeAccessGuard, WorktreeAccessDeniedError } from './WorktreeAccessGuard.js';

function makeGuard(opts: {
  sandboxProtected: boolean;
  startingFolder: string;
  secretGlobs?: string[];
}) {
  return new WorktreeAccessGuard({
    // A TRUSTED job (untrusted: false) — the case the old guard skipped entirely.
    getJob: () => ({ untrusted: false, projectId: 'p1', gitWorktreePath: null }),
    getProjectStartingFolder: () => opts.startingFolder,
    isRulesEnabled: () => false,
    getDeniedGlobs: () => [],
    isGitControlProtected: () => opts.sandboxProtected,
    getSandboxSecretGlobs: () => opts.secretGlobs ?? ['.env', '.env.*', '**/.env', '**/.env.*'],
  });
}

describe('WorktreeAccessGuard — git-control deny for sandbox-enabled projects', () => {
  it('DENIES writing a hook via the host file tools in a sandbox-enabled project', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wtag-'));
    try {
      const guard = makeGuard({ sandboxProtected: true, startingFolder: proj });
      expect(() => guard.assertPathAllowed('j1', '.git/hooks/pre-commit')).toThrow(
        WorktreeAccessDeniedError,
      );
      expect(() => guard.assertPathAllowed('j1', '.git/config')).toThrow(WorktreeAccessDeniedError);
      expect(() => guard.assertPathAllowed('j1', path.join(proj, '.git', 'config'))).toThrow(
        WorktreeAccessDeniedError,
      );
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('DENIES reaching .git through an in-project symlink alias', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wtag-'));
    try {
      fs.mkdirSync(path.join(proj, '.git', 'hooks'), { recursive: true });
      fs.symlinkSync(path.join(proj, '.git'), path.join(proj, 'alias'));

      const guard = makeGuard({ sandboxProtected: true, startingFolder: proj });
      // Lexically `alias/hooks/pre-commit` is not `.git/**`; its realpath is.
      expect(() => guard.assertPathAllowed('j1', 'alias/hooks/pre-commit')).toThrow(
        WorktreeAccessDeniedError,
      );
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('ALLOWS ordinary project files — the deny is scoped to .git + secret globs', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wtag-'));
    try {
      const guard = makeGuard({ sandboxProtected: true, startingFolder: proj });
      expect(() => guard.assertPathAllowed('j1', 'src/app.ts')).not.toThrow();
      expect(() => guard.assertPathAllowed('j1', 'gitignore-like.txt')).not.toThrow();
      // `.environment.ts` is NOT `.env`/`.env.*` — must not be over-denied.
      expect(() => guard.assertPathAllowed('j1', 'src/.environment.ts')).not.toThrow();
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('DENIES the agent file tools access to secret globs (.env) in a sandbox-enabled project', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wtag-'));
    try {
      const guard = makeGuard({ sandboxProtected: true, startingFolder: proj });
      // read/write single-path — assertPathAllowed throws
      expect(() => guard.assertPathAllowed('j1', '.env')).toThrow(WorktreeAccessDeniedError);
      expect(() => guard.assertPathAllowed('j1', '.env.production')).toThrow(WorktreeAccessDeniedError);
      expect(() => guard.assertPathAllowed('j1', 'server/.env')).toThrow(WorktreeAccessDeniedError); // **/.env
      expect(() => guard.assertPathAllowed('j1', path.join(proj, '.env'))).toThrow(WorktreeAccessDeniedError);
      // search/find result filtering — isDenied is true (so filterDeniedResults strips them)
      expect(guard.isDenied('j1', '.env')).toBe(true);
      expect(guard.isDenied('j1', 'packages/api/.env.local')).toBe(true);
      expect(guard.isDenied('j1', 'src/app.ts')).toBe(false);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('ALLOWS committed env TEMPLATES (.env.example/.sample/.template/.dist) — not secrets', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wtag-'));
    try {
      const guard = makeGuard({ sandboxProtected: true, startingFolder: proj });
      // These match the broad `.env.*` glob but are non-secret templates.
      for (const p of ['.env.example', '.env.sample', '.env.template', '.env.dist',
                       'config/.env.example', 'packages/api/.env.sample']) {
        expect(guard.isDenied('j1', p), `${p} should be allowed`).toBe(false);
        expect(() => guard.assertPathAllowed('j1', p)).not.toThrow();
      }
      // Real secret variants stay denied.
      for (const p of ['.env', '.env.local', '.env.production', 'server/.env']) {
        expect(guard.isDenied('j1', p), `${p} should be denied`).toBe(true);
      }
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('DENIES a secret reached through an alias when the ROOT itself has a symlinked component', () => {
    // Parity with evaluateDenied: the realpath-alias check must resolve the roots
    // too, or a project whose startingFolder is reached via a symlink slips aliases.
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wtag-base-'));
    const realProj = path.join(base, 'real-proj');
    fs.mkdirSync(realProj);
    const linkedRoot = path.join(base, 'link-to-proj');
    fs.symlinkSync(realProj, linkedRoot); // the confinement root is a symlink
    fs.writeFileSync(path.join(realProj, '.env'), 'SECRET=1');
    fs.symlinkSync(path.join(realProj, '.env'), path.join(realProj, 'alias.txt'));
    try {
      const guard = makeGuard({ sandboxProtected: true, startingFolder: linkedRoot });
      expect(() => guard.assertPathAllowed('j1', 'alias.txt')).toThrow(WorktreeAccessDeniedError);
      expect(guard.isDenied('j1', 'alias.txt')).toBe(true);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('DENIES .env reached through an in-project symlink alias', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wtag-'));
    try {
      fs.writeFileSync(path.join(proj, '.env'), 'SECRET=1');
      fs.symlinkSync(path.join(proj, '.env'), path.join(proj, 'alias.txt'));
      const guard = makeGuard({ sandboxProtected: true, startingFolder: proj });
      // Lexically alias.txt is allowed; its realpath is the denied .env.
      expect(() => guard.assertPathAllowed('j1', 'alias.txt')).toThrow(WorktreeAccessDeniedError);
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });

  it('does NOT deny .git or .env when the project sandbox is off (no behaviour change)', () => {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'wtag-'));
    try {
      const guard = makeGuard({ sandboxProtected: false, startingFolder: proj });
      expect(() => guard.assertPathAllowed('j1', '.git/hooks/pre-commit')).not.toThrow();
      expect(() => guard.assertPathAllowed('j1', '.env')).not.toThrow();
    } finally {
      fs.rmSync(proj, { recursive: true, force: true });
    }
  });
});
