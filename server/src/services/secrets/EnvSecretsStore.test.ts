// server/src/services/secrets/EnvSecretsStore.test.ts
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, symlinkSync, linkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvSecretsStore, EnvSecretsError } from './EnvSecretsStore.js';

let dir: string;
let store: EnvSecretsStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'secrets-'));
  store = new EnvSecretsStore();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const envPath = () => join(dir, '.env');

describe('EnvSecretsStore.read', () => {
  it('returns [] when the file does not exist', () => {
    expect(store.read(envPath())).toEqual([]);
  });

  it('parses KEY=value pairs preserving file order', () => {
    writeFileSync(envPath(), 'GH_TOKEN=abc123\nAPI_KEY=secretval\n');
    expect(store.read(envPath())).toEqual([
      { name: 'GH_TOKEN', value: 'abc123' },
      { name: 'API_KEY', value: 'secretval' },
    ]);
  });

  it('parses quoted values with spaces and escaped newlines', () => {
    writeFileSync(envPath(), 'MSG="hello world"\nMULTI="a\\nb"\n');
    expect(store.read(envPath())).toEqual([
      { name: 'MSG', value: 'hello world' },
      { name: 'MULTI', value: 'a\nb' },
    ]);
  });
});

describe('EnvSecretsStore.write', () => {
  it('round-trips through read', () => {
    store.write(envPath(), [
      { name: 'GH_TOKEN', value: 'abc123' },
      { name: 'MSG', value: 'hello world' },
    ], { ensureGitignore: false });
    expect(store.read(envPath())).toEqual([
      { name: 'GH_TOKEN', value: 'abc123' },
      { name: 'MSG', value: 'hello world' },
    ]);
  });

  it('rejects an invalid name', () => {
    expect(() =>
      store.write(envPath(), [{ name: 'lower-case', value: 'x' }], { ensureGitignore: false }),
    ).toThrow(EnvSecretsError);
  });

  it('rejects duplicate names', () => {
    expect(() =>
      store.write(envPath(), [
        { name: 'DUP', value: 'a' },
        { name: 'DUP', value: 'b' },
      ], { ensureGitignore: false }),
    ).toThrow(EnvSecretsError);
  });

  it('creates a .gitignore with .env when ensureGitignore=true and none exists', () => {
    store.write(envPath(), [{ name: 'A', value: 'b' }], { ensureGitignore: true });
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('.env');
  });

  it('appends .env to an existing .gitignore that lacks it', () => {
    writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
    store.write(envPath(), [{ name: 'A', value: 'b' }], { ensureGitignore: true });
    const gi = readFileSync(join(dir, '.gitignore'), 'utf8');
    expect(gi).toContain('node_modules');
    expect(gi.split('\n')).toContain('.env');
  });

  it('does not duplicate the .env entry when already present', () => {
    writeFileSync(join(dir, '.gitignore'), '.env\n');
    store.write(envPath(), [{ name: 'A', value: 'b' }], { ensureGitignore: true });
    const lines = readFileSync(join(dir, '.gitignore'), 'utf8').split('\n').filter(l => l.trim() === '.env');
    expect(lines).toHaveLength(1);
  });

  it('does not touch .gitignore when ensureGitignore=false', () => {
    store.write(envPath(), [{ name: 'A', value: 'b' }], { ensureGitignore: false });
    expect(existsSync(join(dir, '.gitignore'))).toBe(false);
  });
});

/**
 * Inside a git repo, the leak-guard must NEVER modify the user's repository.
 *
 * Appending `.env` to a TRACKED `.gitignore` leaves an uncommitted change in the
 * workspace's shared checkout forever — the user never asked for it, never sees
 * it, and never commits it. That permanent dirt is what made every post-merge
 * base-branch sync report `dirty` and nag the user (ticket e0100003). The guard
 * belongs in `.git/info/exclude`: repo-local, never tracked, never committed —
 * the same mechanism PreviewSlotService already uses for `.runhq/`.
 */
describe('EnvSecretsStore.write — git-leak guard inside a repo', () => {
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });

  const initRepo = (gitignore: string | null) => {
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.com');
    git('config', 'user.name', 'T');
    if (gitignore !== null) writeFileSync(join(dir, '.gitignore'), gitignore);
    writeFileSync(join(dir, 'app.js'), 'x');
    git('add', '-A');
    git('commit', '-qm', 'init');
  };

  /** exit 0 ⟺ git ignores the path. */
  const gitIgnores = (p: string) => {
    try { execFileSync('git', ['check-ignore', '-q', p], { cwd: dir }); return true; }
    catch { return false; }
  };
  /** No uncommitted changes to TRACKED files. */
  const isClean = () => git('status', '--porcelain', '--untracked-files=no').trim() === '';

  it('ignores .env WITHOUT dirtying the tracked .gitignore', () => {
    initRepo('node_modules/\n'); // tracked .gitignore that does NOT cover .env
    store.write(envPath(), [{ name: 'A', value: 'b' }], { ensureGitignore: true });

    expect(gitIgnores('.env')).toBe(true);   // the leak guard still holds...
    expect(isClean()).toBe(true);            // ...and the user's repo is untouched
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('node_modules/\n');
  });

  it('never touches the repo when it already ignores .env by a pattern', () => {
    // `.env*` is the common form — the old exact-line check missed it and appended
    // a redundant `.env` line to the TRACKED .gitignore, dirtying the repo for zero
    // benefit. (The repo-local exclude entry is still written — it is per-repo, not
    // per-branch, and costs nothing. See the per-branch test below.)
    initRepo('.env*\n');
    store.write(envPath(), [{ name: 'A', value: 'b' }], { ensureGitignore: true });

    expect(gitIgnores('.env')).toBe(true);
    expect(isClean()).toBe(true);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('.env*\n'); // untouched
  });

  it('still ignores .env when a tracked .gitignore NEGATES it (info/exclude alone loses)', () => {
    // Precedence: a rule in `.gitignore` beats `.git/info/exclude`. So a repo
    // carrying `!.env` un-ignores the file no matter what we put in exclude — and
    // the user's API keys become `git add -A` fodder. The guard must VERIFY it
    // actually took effect, and escalate to the only thing that can win (the
    // .gitignore itself) when it didn't. Dirtying the repo is the lesser evil than
    // leaking credentials; the plain case still never touches it.
    initRepo('.env*\n!.env\n');
    store.write(envPath(), [{ name: 'A', value: 'b' }], { ensureGitignore: true });

    expect(gitIgnores('.env')).toBe(true); // THE assertion: the keys are not exposed
  });

  it('re-ignores .env when a literal .env line is FOLLOWED by a !.env negation', () => {
    // `.env` then `!.env` nets to NOT ignored (last match wins). A dedup that sees the
    // earlier `.env` line and stops would leave the secret exposed. The escalation must
    // append `.env` at the very END so it wins, and then VERIFY it did.
    initRepo('.env\n!.env\n');
    store.write(envPath(), [{ name: 'A', value: 'sk-real' }], { ensureGitignore: true });

    expect(gitIgnores('.env')).toBe(true); // THE assertion: keys are not committable
  });

  it('writes the exclude entry even when the CURRENT branch already ignores .env', () => {
    // Ignore rules are per-branch (they live in a tracked file). Agents work in
    // linked worktrees on `ticket-*` branches, and RunHQ copies the .env into them.
    // If the guard no-ops just because `main` happens to ignore .env, a ticket
    // branch that drops the rule leaves the secrets exposed there. `info/exclude`
    // is shared across every worktree of the repo — so always ensure it.
    initRepo('.env\n');
    store.write(envPath(), [{ name: 'A', value: 'b' }], { ensureGitignore: true });

    const exclude = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split('\n').map((l) => l.trim())).toContain('.env');
    expect(isClean()).toBe(true); // and still not a byte of the user's repo touched
  });

  it('refuses to write secrets into a .env the repo TRACKS', () => {
    // No ignore rule can hide a tracked file. Writing the user's live API keys into
    // it means the next `git add -A && git commit` publishes them to GitHub. Fail
    // loudly with the fix, instead of silently arming a credential leak.
    initRepo(null);
    writeFileSync(join(dir, '.env'), 'PLACEHOLDER=x\n');
    git('add', '-f', '.env');
    git('commit', '-qm', 'oops, committed a .env');

    expect(() => store.write(envPath(), [{ name: 'A', value: 'real-secret' }], { ensureGitignore: true }))
      .toThrow(/tracked by git/i);
    // The real secret never reached the file.
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('PLACEHOLDER=x\n');
  });

  it('refuses to write through a .env SYMLINK (it can point at a tracked file)', () => {
    // `.env` is ignored, so the tracked-file guard passes — but if it is a SYMLINK to
    // a tracked file, `writeFileSync` follows it and the user's live API keys land in
    // a file git is watching. The write must never follow the link.
    initRepo('.env\n');
    writeFileSync(join(dir, 'app.conf'), 'PLACEHOLDER=x\n');
    git('add', 'app.conf');
    git('commit', '-qm', 'add tracked config');
    symlinkSync('app.conf', join(dir, '.env'));

    expect(() => store.write(envPath(), [{ name: 'A', value: 'sk-real-secret' }], { ensureGitignore: true }))
      .toThrow(/symlink/i);

    expect(readFileSync(join(dir, 'app.conf'), 'utf8')).toBe('PLACEHOLDER=x\n'); // secret never landed
    expect(isClean()).toBe(true);
  });

  it('refuses to write through a .env HARDLINK (same inode as a tracked file)', () => {
    // A hardlink is the same file under a second name, so O_NOFOLLOW sees nothing
    // wrong: `.env` IS `app.conf`. Writing here writes there — into a file git tracks.
    initRepo('.env\n');
    writeFileSync(join(dir, 'app.conf'), 'PLACEHOLDER=x\n');
    git('add', 'app.conf');
    git('commit', '-qm', 'add tracked config');
    linkSync(join(dir, 'app.conf'), join(dir, '.env')); // hardlink, not a symlink

    expect(() => store.write(envPath(), [{ name: 'A', value: 'sk-real-secret' }], { ensureGitignore: true }))
      .toThrow(/hard link/i);

    expect(readFileSync(join(dir, 'app.conf'), 'utf8')).toBe('PLACEHOLDER=x\n'); // untouched
    expect(isClean()).toBe(true);
  });

  it('refuses to write when git cannot be queried about a repo that plainly exists', () => {
    // A corrupt `.git/config` makes every git call fail. Reading that as "not a repo"
    // skips the tracked-.env guard entirely and writes the secret into a file git will
    // happily commit the moment the config is fixed. Not-a-repo and cannot-tell are
    // different answers.
    initRepo(null);
    writeFileSync(join(dir, '.env'), 'PLACEHOLDER=x\n');
    git('add', '-f', '.env');
    git('commit', '-qm', 'tracked .env');
    writeFileSync(join(dir, '.git', 'config'), '[[[ this is not valid git config\n');

    expect(() => store.write(envPath(), [{ name: 'A', value: 'sk-real-secret' }], { ensureGitignore: true }))
      .toThrow(/git couldn't be queried|isn't safe/i);

    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('PLACEHOLDER=x\n'); // secret never landed
  });

  it('is idempotent — repeated writes do not stack up exclude entries', () => {
    initRepo('node_modules/\n');
    store.write(envPath(), [{ name: 'A', value: 'b' }], { ensureGitignore: true });
    store.write(envPath(), [{ name: 'A', value: 'c' }], { ensureGitignore: true });

    const exclude = readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split('\n').filter((l) => l.trim() === '.env')).toHaveLength(1);
    expect(isClean()).toBe(true);
  });
});

describe('EnvSecretsStore serializer round-trips', () => {
  const cases: Array<[string, string]> = [
    ['BACKSLASH', 'a\\b'],
    ['LITERAL_BACKSLASH_N', 'a\\nb'],   // backslash + n, NOT a newline
    ['BACKTICK', '`x`'],
    ['DQUOTE', 'a"b'],
    ['HASH', 'a#b'],
    ['DOLLAR', 'a$b'],
    ['SQUOTE', "a'b"],
    ['SPACE', 'hello world'],
    ['NEWLINE', 'line1\nline2'],
    ['CRLF', 'a\r\nb'],
    ['EMPTY', ''],
    ['EQUALS', 'a=b'],
  ];
  it.each(cases)('round-trips %s', (name, value) => {
    store.write(envPath(), [{ name, value }], { ensureGitignore: false });
    expect(store.read(envPath())).toEqual([{ name, value }]);
  });

  it('rejects a value containing both single and double quotes', () => {
    expect(() =>
      store.write(envPath(), [{ name: 'BOTH', value: `a'"b` }], { ensureGitignore: false }),
    ).toThrow(EnvSecretsError);
  });
});
