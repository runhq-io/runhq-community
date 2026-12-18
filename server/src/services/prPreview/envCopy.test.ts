import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { matchesAnyGlob, ignoredCandidateArgs, copyGlobPathspecs, copyIgnoredFiles, DEFAULT_COPY_GLOBS } from './envCopy.js';

/**
 * What a project would configure to get the OLD implicit behavior: the .env
 * family at the repo root and at any depth. Spelled out because the matcher is
 * path-relative now — a bare `.env` means the root file only.
 */
const ENV_GLOBS = ['.env', '.env.*', '**/.env', '**/.env.*'];

describe('matchesAnyGlob', () => {
  it('copies nothing by default — the list is opt-in', () => {
    // DEFAULT_COPY_GLOBS is now empty: a project that has not opted in copies
    // no files at all. See the preview-copy-paths design doc.
    expect(DEFAULT_COPY_GLOBS).toEqual([]);
    expect(matchesAnyGlob('.env', DEFAULT_COPY_GLOBS)).toBe(false);
  });

  it('matches the .env family when asked for explicitly', () => {
    const g = ['.env', '.env.*'];
    expect(matchesAnyGlob('.env', g)).toBe(true);
    expect(matchesAnyGlob('.env.local', g)).toBe(true);
    expect(matchesAnyGlob('.env.development.local', g)).toBe(true);
    expect(matchesAnyGlob('env', g)).toBe(false);
    expect(matchesAnyGlob('not.env', g)).toBe(false);
  });

  it('is PATH-relative: a bare name matches the repo root only', () => {
    // The old matcher compared basenames, so '.env' hit at every depth and
    // 'secrets/**' hit nothing — while Worktree Rules next to it uses path
    // globs. These now agree.
    expect(matchesAnyGlob('.env', ['.env'])).toBe(true);
    expect(matchesAnyGlob('client/.env', ['.env'])).toBe(false);
    expect(matchesAnyGlob('client/.env', ['**/.env'])).toBe(true);
    expect(matchesAnyGlob('a/b/c/.env', ['**/.env'])).toBe(true);
  });

  it('* stays within a segment, ** crosses them', () => {
    expect(matchesAnyGlob('secrets/key.pem', ['secrets/*.pem'])).toBe(true);
    expect(matchesAnyGlob('secrets/deep/key.pem', ['secrets/*.pem'])).toBe(false);
    expect(matchesAnyGlob('secrets/deep/key.pem', ['secrets/**'])).toBe(true);
    expect(matchesAnyGlob('other/key.pem', ['secrets/**'])).toBe(false);
  });

  it('treats glob metachars other than * literally (no regex injection)', () => {
    expect(matchesAnyGlob('a+b.key', ['a+b.*'])).toBe(true);
    expect(matchesAnyGlob('aab.key', ['a+b.*'])).toBe(false);
  });

  it('supports exact-name patterns like master.key', () => {
    expect(matchesAnyGlob('master.key', ['master.key'])).toBe(true);
    expect(matchesAnyGlob('master.keyx', ['master.key'])).toBe(false);
  });
});

describe('copyGlobPathspecs', () => {
  it('passes a path-relative glob through as a git pathspec', () => {
    // The matcher is path-relative and git-flavoured, so the glob IS the
    // pathspec: `.env` is the root file, `**/.env` is the file at any depth.
    expect(copyGlobPathspecs(ENV_GLOBS)).toEqual([
      ':(glob).env', ':(glob).env.*', ':(glob)**/.env', ':(glob)**/.env.*',
    ]);
    expect(copyGlobPathspecs(['secrets/**'])).toEqual([':(glob)secrets/**']);
  });

  it('widens a `**` that is not a whole path component — git calls that malformed', () => {
    // matchesAnyGlob spans segments with `x**y`; to git that pattern is
    // malformed and matches NOTHING. The pathspec has to stay a SUPERSET of
    // the copy rule, so such a segment widens to a bare `**`.
    expect(copyGlobPathspecs(['a/x**y/.env'])).toEqual([':(glob)a/**/.env']);
  });

  it('escapes the wildcards git has and the matcher does not', () => {
    // `?` and `[…]` are literals to matchesAnyGlob and wildcards to git, so
    // unescaped they ask git a different question than the copy rule asks —
    // `[abc]` becomes a one-character class. Escaping keeps the pathspec a
    // superset of the rule instead of a differently-shaped pattern.
    expect(copyGlobPathspecs(['[abc]/we?rd.env'])).toEqual([':(glob)\\[abc\\]/we\\?rd.env']);
  });

  it('normalises and de-duplicates, and drops empty globs', () => {
    expect(copyGlobPathspecs(['.env', ' .env ', './.env', '', '   '])).toEqual([':(glob).env']);
  });
});

/**
 * Regression gate for an enumeration blow-up: the old
 * implementation ran `git status --ignored -uall --porcelain`, which lists
 * EVERY ignored file. On the RunHQ monorepo that is 16.9 MB / 154 101 lines —
 * past the 10 MB `maxBuffer`, so env-copy (and with it the whole AI preview
 * setup) died with an opaque ENOBUFS, after ~1.2 s of blocking the event loop
 * to parse it. Git must do the filtering, so the output stays a handful of
 * paths no matter how large `node_modules` is.
 */
describe('ignoredCandidateArgs', () => {
  it('asks git for the matching ignored files only', () => {
    const args = ignoredCandidateArgs(['.env', '**/.env']);
    expect(args).toEqual([
      'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--',
      ':(glob).env', ':(glob)**/.env',
    ]);
  });

  it('never enumerates the whole ignored tree', () => {
    const args = ignoredCandidateArgs(ENV_GLOBS);
    expect(args).not.toContain('status');
    expect(args).not.toContain('-uall');
    expect(args.filter((a) => a.startsWith(':(glob)')).length).toBe(ENV_GLOBS.length);
  });

  it('returns no args at all when nothing is opted in — so git is never spawned', () => {
    // The copy list is opt-in now, so this is the DEFAULT path: a project that
    // configured nothing must not pay for a scan that can only return nothing.
    expect(ignoredCandidateArgs(DEFAULT_COPY_GLOBS)).toEqual([]);
    expect(ignoredCandidateArgs([])).toEqual([]);
  });
});

describe('copyIgnoredFiles (real git repo in tmpdir)', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  function git(cwd: string, ...args: string[]): void {
    // 'pipe' keeps git's stderr (e.g. `init`'s default-branch hint) out of the
    // run's output; a failing command still throws with its stderr attached.
    execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
  }

  it('copies matching ignored files into the worktree, preserving relative paths', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envcopy-'));
    roots.push(root);
    const main = path.join(root, 'main');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(main); fs.mkdirSync(wt);
    git(main, 'init');
    fs.writeFileSync(path.join(main, '.gitignore'), '.env*\nnode_modules/\n');
    fs.writeFileSync(path.join(main, '.env'), 'A=1\n');
    fs.mkdirSync(path.join(main, 'client'));
    fs.writeFileSync(path.join(main, 'client', '.env.local'), 'B=2\n');
    fs.mkdirSync(path.join(main, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(main, 'node_modules', 'x', '.env'), 'NOPE=1\n');
    git(main, 'add', '.gitignore');
    git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');

    const copied = await copyIgnoredFiles(main, wt, ENV_GLOBS);

    expect(copied.sort()).toEqual(['.env', 'client/.env.local']);
    expect(fs.readFileSync(path.join(wt, '.env'), 'utf8')).toBe('A=1\n');
    expect(fs.readFileSync(path.join(wt, 'client', '.env.local'), 'utf8')).toBe('B=2\n');
    expect(fs.existsSync(path.join(wt, 'node_modules'))).toBe(false);
  });

  it('refuses to copy a secret into a worktree whose branch does NOT ignore it', async () => {
    // Ignore rules live in a TRACKED file, so they are per-BRANCH. A branch carrying
    // `!.env` un-ignores the file — and copying the workspace's real `.env` into that
    // worktree drops the user's API keys somewhere an agent's `git add -A` will commit
    // and push them. `.git/info/exclude` cannot save us here: a `.gitignore` rule
    // outranks it. The only safe move is to not place the secret there at all.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envcopy-negate-'));
    roots.push(root);
    const main = path.join(root, 'main');
    fs.mkdirSync(main);
    git(main, 'init', '-b', 'main');
    fs.writeFileSync(path.join(main, '.gitignore'), '.env*\n');
    git(main, 'add', '.gitignore');
    git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');
    // The workspace's live secrets.
    fs.writeFileSync(path.join(main, '.env'), 'ANTHROPIC_API_KEY=sk-real\n');
    fs.writeFileSync(path.join(main, '.env.local'), 'OK=1\n');

    // A ticket branch that un-ignores `.env` (and only `.env`).
    const wt = path.join(root, 'wt');
    git(main, 'worktree', 'add', '-q', '-b', 'ticket-x', wt);
    fs.writeFileSync(path.join(wt, '.gitignore'), '.env*\n!.env\n');
    git(wt, 'add', '.gitignore');
    git(wt, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'un-ignore .env');

    const copied = await copyIgnoredFiles(main, wt, ENV_GLOBS);

    // `.env` is refused; the file the branch still ignores is copied as normal.
    expect(copied).toEqual(['.env.local']);
    expect(fs.existsSync(path.join(wt, '.env'))).toBe(false);
    expect(fs.readFileSync(path.join(wt, '.env.local'), 'utf8')).toBe('OK=1\n');
  });

  it('refuses to copy when the destination repo cannot VOUCH for the ignore (fails closed)', async () => {
    // `git check-ignore` exits 1 for "not ignored" but 128 for "couldn't answer" — a
    // broken core.excludesFile, an unreadable config. Treating 128 as "fine, copy it"
    // fails OPEN, and what we'd be copying is the user's live API keys into a repo.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envcopy-128-'));
    roots.push(root);
    const main = path.join(root, 'main');
    fs.mkdirSync(main);
    git(main, 'init', '-b', 'main');
    fs.writeFileSync(path.join(main, '.gitignore'), '.env*\n');
    git(main, 'add', '.gitignore');
    git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');
    fs.writeFileSync(path.join(main, '.env'), 'ANTHROPIC_API_KEY=sk-real\n');

    const wt = path.join(root, 'wt');
    git(main, 'worktree', 'add', '-q', '-b', 'ticket-x', wt);
    // A config that makes check-ignore fail outright (excludesFile pointing at a dir),
    // scoped to THIS worktree — linked worktrees otherwise share the repo config, and
    // breaking that would break the source checkout too.
    git(wt, 'config', 'extensions.worktreeConfig', 'true');
    git(wt, 'config', '--worktree', 'core.excludesFile', root);

    const copied = await copyIgnoredFiles(main, wt, ENV_GLOBS);

    expect(copied).toEqual([]);
    expect(fs.existsSync(path.join(wt, '.env'))).toBe(false);
  });

  it('does not write the secret THROUGH a symlink in the destination worktree', async () => {
    // `copyFile` follows a symlink at the destination. An ignored `.env -> app.conf`
    // in the worktree, with `app.conf` TRACKED, would take the user's API keys
    // straight into a file git commits.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envcopy-symlink-'));
    roots.push(root);
    const main = path.join(root, 'main');
    fs.mkdirSync(main);
    git(main, 'init', '-b', 'main');
    fs.writeFileSync(path.join(main, '.gitignore'), '.env*\n');
    fs.writeFileSync(path.join(main, 'app.conf'), 'PLACEHOLDER=x\n');
    git(main, 'add', '.gitignore', 'app.conf');
    git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');
    fs.writeFileSync(path.join(main, '.env'), 'ANTHROPIC_API_KEY=sk-real\n');

    const wt = path.join(root, 'wt');
    git(main, 'worktree', 'add', '-q', '-b', 'ticket-x', wt);
    fs.symlinkSync('app.conf', path.join(wt, '.env')); // ignored symlink → tracked file

    const copied = await copyIgnoredFiles(main, wt, ENV_GLOBS);

    expect(copied).toEqual(['.env']);
    // The secret is in a real `.env`, and the tracked file is untouched.
    expect(fs.readFileSync(path.join(wt, '.env'), 'utf8')).toBe('ANTHROPIC_API_KEY=sk-real\n');
    expect(fs.lstatSync(path.join(wt, '.env')).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(wt, 'app.conf'), 'utf8')).toBe('PLACEHOLDER=x\n');
    expect(execFileSync('git', ['status', '--porcelain', '-uno'], { cwd: wt, encoding: 'utf8' }).trim()).toBe('');
  });

  it('refuses to write the secret OUTSIDE the worktree via a symlinked directory', async () => {
    // Every guard reasons about the path as if it were inside the worktree. One
    // symlinked component (`client -> /somewhere/else`) makes that false: both the
    // delete and the write land somewhere nobody vetted — and it would first DELETE
    // whatever file was there.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envcopy-parent-'));
    roots.push(root);
    const main = path.join(root, 'main');
    fs.mkdirSync(main);
    git(main, 'init', '-b', 'main');
    fs.writeFileSync(path.join(main, '.gitignore'), '.env*\n');
    git(main, 'add', '.gitignore');
    git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');
    fs.mkdirSync(path.join(main, 'client'));
    fs.writeFileSync(path.join(main, 'client', '.env.local'), 'ANTHROPIC_API_KEY=sk-real\n');

    const wt = path.join(root, 'wt');
    git(main, 'worktree', 'add', '-q', '-b', 'ticket-x', wt);
    // Somewhere outside the worktree, holding a file that must not be touched.
    const outside = path.join(root, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, '.env.local'), 'PRECIOUS=data\n');
    fs.symlinkSync(outside, path.join(wt, 'client')); // the worktree's `client` is a symlink

    const copied = await copyIgnoredFiles(main, wt, ENV_GLOBS);

    expect(copied).toEqual([]);
    // The file outside the worktree is neither deleted nor overwritten.
    expect(fs.readFileSync(path.join(outside, '.env.local'), 'utf8')).toBe('PRECIOUS=data\n');
  });

  it('regression: Vite-style *.local gitignore pattern — copies client/.env.local', async () => {
    // Vite's default .gitignore uses `*.local` (not `.env*`) to ignore env files.
    // The file `client/.env.local` has a basename matching copy glob `.env*`,
    // but the ignoring pattern is `*.local`. The old implementation wrongly
    // dropped this file because the pattern `*.local` did not match `.env*`.
    // The new implementation checks ancestor directories, not patterns.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envcopy-vite-'));
    roots.push(root);
    const main = path.join(root, 'main');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(main); fs.mkdirSync(wt);
    git(main, 'init');
    // .gitignore uses *.local and node_modules/ — NOT .env*
    fs.writeFileSync(path.join(main, '.gitignore'), '*.local\nnode_modules/\n');
    // client/ is a non-ignored directory (has a tracked file)
    fs.mkdirSync(path.join(main, 'client'));
    fs.writeFileSync(path.join(main, 'client', 'index.ts'), 'export {};\n');
    // The env file is ignored via *.local, but its basename matches .env*
    fs.writeFileSync(path.join(main, 'client', '.env.local'), 'VITE_API_URL=http://localhost\n');
    // node_modules should not be copied
    fs.mkdirSync(path.join(main, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(main, 'node_modules', 'x', '.env.local'), 'NOPE=1\n');
    git(main, 'add', '.gitignore', path.join('client', 'index.ts'));
    git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');

    const copied = await copyIgnoredFiles(main, wt, ENV_GLOBS);

    expect(copied).toEqual(['client/.env.local']);
    expect(fs.readFileSync(path.join(wt, 'client', '.env.local'), 'utf8'))
      .toBe('VITE_API_URL=http://localhost\n');
    expect(fs.existsSync(path.join(wt, 'node_modules'))).toBe(false);
  });

  it('regression: worktree-tracked .env is never overwritten by main checkout copy', async () => {
    // If the PR branch has a committed .env, the copy must not overwrite it.
    // The worktree is set up as a real git repo with the file tracked.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envcopy-tracked-'));
    roots.push(root);
    const main = path.join(root, 'main');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(main); fs.mkdirSync(wt);

    // Main checkout: .env is ignored, contains "A=1"
    git(main, 'init');
    fs.writeFileSync(path.join(main, '.gitignore'), '.env\n');
    fs.writeFileSync(path.join(main, '.env'), 'A=1\n');
    git(main, 'add', '.gitignore');
    git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');

    // Worktree: real git repo with .env COMMITTED (BRANCH=1)
    git(wt, 'init');
    fs.writeFileSync(path.join(wt, '.env'), 'BRANCH=1\n');
    git(wt, 'add', '.env');
    git(wt, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'branch env');

    const copied = await copyIgnoredFiles(main, wt, ENV_GLOBS);

    // The worktree's tracked .env must not appear in copied
    expect(copied).toEqual([]);
    // And its content must remain unchanged
    expect(fs.readFileSync(path.join(wt, '.env'), 'utf8')).toBe('BRANCH=1\n');
  });

  // ── The per-worktree-override invariant ────────────────────────────────────
  //
  // There is a documented recipe for giving a worktree preview its own
  // database: the one-time setup command writes an env
  // override file into the worktree, under a name the MAIN checkout does not
  // have. That recipe is only safe because the copy is driven by an enumeration
  // of the MAIN checkout — a worktree-only file is never a candidate, so nothing
  // deletes or overwrites it on the next preview start.
  //
  // If that ever stopped holding, the failure would be silent and expensive: the
  // override would vanish, the preview would fall back to the SHARED
  // DATABASE_URL, and a migration meant for a throwaway database would run
  // against the shared one. These two tests are the gate on that.

  it('invariant: a worktree-only env override survives repeated copies (per-worktree DB recipe)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envcopy-override-'));
    roots.push(root);
    const main = path.join(root, 'main');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(main);

    // Main checkout: the shared env, ignored via `.env*`.
    git(main, 'init', '-b', 'main');
    fs.writeFileSync(path.join(main, '.gitignore'), '.env*\n');
    fs.writeFileSync(path.join(main, '.env'), 'DATABASE_URL=postgres://shared\n');
    git(main, 'add', '.gitignore');
    git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');

    // A real worktree, so the branch's ignore rules genuinely apply.
    git(main, 'worktree', 'add', '-q', '-b', 'ticket-x', wt);

    // What the one-time setup command would leave behind: an override under a
    // name absent from the main checkout. Its basename still matches the copy
    // glob `.env*` — that is the whole point of the test. Matching the glob must
    // not be enough to put a worktree-only file in harm's way.
    const overrideRel = '.env.worktree.local';
    fs.writeFileSync(path.join(wt, overrideRel), 'DATABASE_URL=postgres://wt_ticket_x\n');

    // First start, then a restart — the copy runs on EVERY preview start, while
    // setup runs only once, so the restart is the case that would lose the file.
    const first = await copyIgnoredFiles(main, wt, ['.env*']);
    const second = await copyIgnoredFiles(main, wt, ['.env*']);

    // The override is never a copy candidate...
    expect(first).toEqual(['.env']);
    expect(second).toEqual(['.env']);
    // ...and survives byte-for-byte across restarts.
    expect(fs.readFileSync(path.join(wt, overrideRel), 'utf8'))
      .toBe('DATABASE_URL=postgres://wt_ticket_x\n');
    // The shared env is still refreshed from the main checkout, as designed.
    expect(fs.readFileSync(path.join(wt, '.env'), 'utf8')).toBe('DATABASE_URL=postgres://shared\n');
  });

  it('invariant: the same name PRESENT in the main checkout IS clobbered (why the recipe requires a novel name)', async () => {
    // The mirror of the test above, and the reason the recipe's "a name the main
    // checkout does not have" clause is load-bearing rather than stylistic: pick
    // a name the main checkout also uses and the override is overwritten on the
    // next start, silently restoring the shared connection string.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envcopy-override-collide-'));
    roots.push(root);
    const main = path.join(root, 'main');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(main);

    git(main, 'init', '-b', 'main');
    fs.writeFileSync(path.join(main, '.gitignore'), '.env*\n');
    fs.writeFileSync(path.join(main, '.env'), 'DATABASE_URL=postgres://shared\n');
    // The collision: the main checkout has this name too.
    fs.writeFileSync(path.join(main, '.env.local'), 'DATABASE_URL=postgres://shared\n');
    git(main, 'add', '.gitignore');
    git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');

    git(main, 'worktree', 'add', '-q', '-b', 'ticket-x', wt);
    fs.writeFileSync(path.join(wt, '.env.local'), 'DATABASE_URL=postgres://wt_ticket_x\n');

    await copyIgnoredFiles(main, wt, ['.env*']);

    // Overwritten by the main checkout's copy — the per-worktree DB is gone.
    expect(fs.readFileSync(path.join(wt, '.env.local'), 'utf8'))
      .toBe('DATABASE_URL=postgres://shared\n');
  });

  it('a path-shaped glob reaches a nested secret — the pathspec and the matcher agree', async () => {
    // The pathspec now carries the glob's own shape (it used to be reduced to a
    // basename, which made `secrets/**` ask git for files named `**`). It must
    // reach a nested match and must not drag in the same name elsewhere, which
    // the path rule rejects.
    //
    // The ignore rule is on the FILES, not the directory, because a file whose
    // ancestor directory is itself ignored is dropped by design — see
    // `dropFilesInIgnoredDirs` and the `node_modules/x/.env` case.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envcopy-pathglob-'));
    roots.push(root);
    const main = path.join(root, 'main');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(main); fs.mkdirSync(wt);
    git(main, 'init');
    fs.writeFileSync(path.join(main, '.gitignore'), '*.pem\n');
    fs.mkdirSync(path.join(main, 'secrets', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(main, 'secrets', 'key.pem'), 'K\n');
    fs.writeFileSync(path.join(main, 'secrets', 'deep', 'key.pem'), 'DEEP\n');
    fs.mkdirSync(path.join(main, 'other'));
    fs.writeFileSync(path.join(main, 'other', 'key.pem'), 'NOPE\n');
    git(main, 'add', '.gitignore');
    git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');

    const copied = await copyIgnoredFiles(main, wt, ['secrets/**']);

    expect(copied.sort()).toEqual(['secrets/deep/key.pem', 'secrets/key.pem']);
    expect(fs.readFileSync(path.join(wt, 'secrets', 'deep', 'key.pem'), 'utf8')).toBe('DEEP\n');
    expect(fs.existsSync(path.join(wt, 'other'))).toBe(false);
  });

  it('copies nothing — and never spawns git — when the project opted into nothing', async () => {
    // The default. `DEFAULT_COPY_GLOBS` is empty, and the scan this module
    // exists to avoid must not run just to discover it had nothing to copy.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'envcopy-optout-'));
    roots.push(root);
    const main = path.join(root, 'main');
    const wt = path.join(root, 'wt');
    fs.mkdirSync(main); fs.mkdirSync(wt);
    git(main, 'init');
    fs.writeFileSync(path.join(main, '.gitignore'), '.env*\n');
    fs.writeFileSync(path.join(main, '.env'), 'A=1\n');
    git(main, 'add', '.gitignore');
    git(main, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init');

    expect(await copyIgnoredFiles(main, wt, DEFAULT_COPY_GLOBS)).toEqual([]);
    expect(ignoredCandidateArgs(DEFAULT_COPY_GLOBS)).toEqual([]);
    expect(fs.existsSync(path.join(wt, '.env'))).toBe(false);
  });
});
