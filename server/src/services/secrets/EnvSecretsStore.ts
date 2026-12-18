// server/src/services/secrets/EnvSecretsStore.ts
/**
 * EnvSecretsStore — read/write a `.env` file of NAME=value "Secret Variables".
 *
 * The `.env` file is the source of truth (see the Secret Variables design spec).
 * Parsing uses the `dotenv` library for correctness (quoting, escaped newlines);
 * writing uses a serializer that round-trips back through dotenv.parse.
 *
 * Name order is preserved by scanning the raw file for the first appearance of
 * each NAME — dotenv.parse alone returns an unordered object.
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync, openSync, closeSync, fstatSync, ftruncateSync, constants } from 'node:fs';
import { runGitSync } from '../git/gitExec.js';
import { basename, dirname, join } from 'node:path';
import { parse } from 'dotenv';

/** Valid secret-variable name: env-var convention, SCREAMING_SNAKE_CASE. */
export const SECRET_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;

export interface SecretVar {
  name: string;
  value: string;
}

/** Thrown on invalid name / duplicate name. Carries a user-facing message. */
export class EnvSecretsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EnvSecretsError';
  }
}

/**
 * The Secret Variables naming rules, shared by every backend (the `.env` file and
 * the encrypted vault): each name UPPER_SNAKE_CASE, no name twice.
 */
export function assertValidSecretVars(vars: readonly SecretVar[]): void {
  const seen = new Set<string>();
  for (const { name } of vars) {
    if (!SECRET_NAME_RE.test(name)) {
      throw new EnvSecretsError(
        `Invalid secret name "${name}" — use UPPER_SNAKE_CASE (letters, digits, underscore; not starting with a digit).`,
      );
    }
    if (seen.has(name)) {
      throw new EnvSecretsError(`Duplicate secret name "${name}".`);
    }
    seen.add(name);
  }
}

export class EnvSecretsStore {
  /** Read and parse a `.env`. Returns [] if the file does not exist. */
  read(filePath: string): SecretVar[] {
    if (!existsSync(filePath)) return [];
    const raw = readFileSync(filePath, 'utf8');
    const parsed = parse(raw); // Record<string, string>
    const order = this.nameOrder(raw);
    // Emit known names in file order; any parsed key not matched by the line
    // scan (exotic formatting) is appended afterwards in object order.
    const seen = new Set<string>();
    const out: SecretVar[] = [];
    for (const name of order) {
      if (name in parsed && !seen.has(name)) {
        out.push({ name, value: parsed[name] });
        seen.add(name);
      }
    }
    for (const [name, value] of Object.entries(parsed)) {
      if (!seen.has(name)) out.push({ name, value });
    }
    return out;
  }

  /**
   * Write the full secret set to `filePath`, replacing the file's contents.
   * Validates names (regex + uniqueness) before writing anything.
   *
   * When `ensureGitignore` is true, guarantees a sibling `.gitignore` ignores
   * `.env` (creating or appending as needed) — the git-leak guard for project
   * folders. Pass false for the server data dir (not a repo).
   */
  write(filePath: string, vars: SecretVar[], opts: { ensureGitignore: boolean }): void {
    assertValidSecretVars(vars);

    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true });

    // The guard goes up BEFORE the secret lands, never after. A tracked `.env` cannot
    // be ignored by any rule, so writing to it would arm a credential leak on the next
    // `git add -A` — refuse outright. And if establishing the ignore rule throws (a
    // read-only `.git`, a full disk), the write must not have happened yet: a secret on
    // disk with no guard is the exact state this code exists to prevent.
    if (opts.ensureGitignore) {
      this.assertEnvNotTracked(filePath);
      this.ensureEnvIgnored(dir);
    }

    this.writeNoFollow(filePath, this.serialize(vars));
  }

  /**
   * Write, refusing to follow a symlink at the destination.
   *
   * Every guard above reasons about the PATH `.env` — is it tracked, is it ignored.
   * A symlink makes the path and the file two different things: `.env` can be an
   * ignored, untracked symlink that POINTS AT a tracked file, sail through both
   * guards, and then `writeFileSync` follows it and lands the user's live API keys
   * inside a file git is watching. `O_NOFOLLOW` closes the gap at the only place it
   * can be closed — the write itself — and the kernel, not a check-then-write race,
   * is what enforces it.
   */
  private writeNoFollow(filePath: string, contents: string): void {
    const name = basename(filePath);
    let fd: number;
    try {
      // NOTE: no O_TRUNC. The file must not be modified until we have inspected what
      // we actually opened — truncating first would destroy the target of a hardlink
      // before we ever got to reject it.
      // eslint-disable-next-line no-bitwise
      fd = openSync(filePath, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ELOOP') {
        throw new EnvSecretsError(
          `${name} is a symlink. Secrets are not written through symlinks — the link can point at a file git tracks, ` +
          `which would commit your keys. Replace it with a real file (or remove it) and save again.`,
        );
      }
      throw err;
    }
    try {
      // A hardlink is the same inode under a second name, so O_NOFOLLOW says nothing
      // about it: `.env` can BE the tracked `app.conf`, and writing here writes there.
      // `nlink > 1` is the only thing that shows it, and we ask the OPEN FILE, not the
      // path — no window between the check and the write.
      if (fstatSync(fd).nlink > 1) {
        throw new EnvSecretsError(
          `${name} has more than one name on disk (a hard link), so writing secrets to it would also write them into the other file — ` +
          `which may be one git tracks. Replace ${name} with a regular file and save again.`,
        );
      }
      ftruncateSync(fd, 0);
      writeFileSync(fd, contents);
    } finally {
      closeSync(fd);
    }
  }

  /** Serialize to `NAME=value\n`, quoting values that need it. */
  private serialize(vars: SecretVar[]): string {
    if (vars.length === 0) return '';
    return vars.map(({ name, value }) => `${name}=${this.formatValue(value)}`).join('\n') + '\n';
  }

  private formatValue(v: string): string {
    if (v === '') return '';
    // Bare when the value has no whitespace, comment char, quote, backslash,
    // dollar, or newline — safe to emit unquoted.
    if (!/[\s#"'`$\\]/.test(v)) return v;
    // Single-quoted dotenv values are fully literal: backslashes, $, #, ",
    // backtick, spaces, and newlines all round-trip exactly. Use it whenever the
    // value contains no single-quote AND no carriage-return (dotenv strips bare
    // \r inside single-quoted blocks, so \r must go through double-quote escapes).
    if (!v.includes("'") && !v.includes('\r')) return `'${v}'`;
    // Value contains a single-quote or a carriage-return. Fall back to double
    // quotes, where dotenv only re-expands \n and \r, so escape those. A literal
    // double-quote cannot be represented in this mode (dotenv won't un-escape \"),
    // so reject rather than silently corrupt.
    if (v.includes('"')) {
      throw new EnvSecretsError('Secret value cannot contain both single and double quotes.');
    }
    return `"${v.replace(/\r/g, '\\r').replace(/\n/g, '\\n')}"`;
  }

  /** First-appearance order of NAME= keys in the raw file. */
  private nameOrder(raw: string): string[] {
    const order: string[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
      if (m) order.push(m[1]);
    }
    return order;
  }

  /**
   * Guarantee git ignores `<dir>/.env` — preferring never to modify the user's repo,
   * but NEVER at the cost of the guarantee itself.
   *
   * Inside a git repo the guard goes in `.git/info/exclude`: repo-local, never
   * tracked, never committed, invisible to `git status`, and SHARED by every linked
   * worktree of the repo (so the `ticket-*` worktrees agents work in are covered
   * too, whatever their branch's `.gitignore` happens to say). It must not go in
   * `.gitignore`, a TRACKED file in virtually every real project: appending to it
   * leaves an uncommitted change in the shared checkout that the user never made,
   * never sees, and never commits — the permanent dirt that made every post-merge
   * sync report `dirty` and nag them after each merge.
   *
   * Two rules make this safe rather than merely tidy:
   *
   *   · ALWAYS write the exclude entry, even if the current branch's `.gitignore`
   *     already covers `.env`. Ignore rules live in a tracked file, so they are
   *     per-BRANCH; a ticket branch that drops the rule would otherwise expose the
   *     secrets RunHQ copied into that worktree. The exclude entry costs nothing —
   *     it dirties nothing.
   *   · VERIFY, then escalate, then VERIFY again and FAIL CLOSED. `.gitignore`
   *     outranks `info/exclude`, so a repo carrying `!.env` un-ignores the file no
   *     matter what we write there. If git still doesn't ignore `.env`, append `.env`
   *     to `.gitignore` as the LAST line (last-match-wins re-ignores it, even past a
   *     `!.env` negation) — accepting the dirt, because a dirty file is a nuisance and
   *     a leaked key is not. Then check ONE more time: if a rule we can't outrank from
   *     here still exposes `.env`, THROW rather than let the caller write an unguarded
   *     secret. The guarantee outranks both the tidiness and the convenience.
   */
  private ensureEnvIgnored(dir: string): void {
    const gitDir = this.gitCommonDir(dir);
    if (gitDir === null) {
      this.ensureEnvInGitignoreFile(dir); // not a repo: legacy fallback
      return;
    }

    const excludePath = join(gitDir, 'info', 'exclude');
    const current = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : '';
    if (!current.split(/\r?\n/).some((l) => l.trim() === '.env')) {
      mkdirSync(dirname(excludePath), { recursive: true });
      const sep = current === '' || current.endsWith('\n') ? '' : '\n';
      writeFileSync(excludePath, `${current}${sep}.env\n`);
    }

    // Did it actually take? A negation in a tracked `.gitignore` (`!.env`) wins over
    // info/exclude. Only then do we touch the user's file — the guarantee outranks
    // the tidiness. And because `.gitignore` is LAST-MATCH-WINS, the fix is to append
    // `.env` at the very end (unconditionally — a `.env` line already present but
    // followed by `!.env` is precisely why we're here, so a dedup that sees it and
    // stops would leave the file exposed).
    if (this.gitIgnores(dir, '.env')) return;
    this.appendEnvLine(join(dir, '.gitignore'));

    // Verify the escalation actually worked. If git STILL doesn't ignore `.env` (a
    // more specific rule elsewhere — a parent `.gitignore`, a later negation we can't
    // outrank from here), we must NOT let the caller write the secret: an unguarded
    // key on disk is the one outcome this whole guard exists to prevent. Fail closed.
    if (!this.gitIgnores(dir, '.env')) {
      throw new EnvSecretsError(
        `Couldn't make git ignore .env in this repository — a .gitignore rule keeps un-ignoring it (look for a \`!.env\` line). ` +
        `Remove that rule so .env stays ignored, then save your secrets again.`,
      );
    }
  }

  /**
   * Refuse to write secrets into a `.env` that the repository TRACKS.
   *
   * No ignore rule can hide a tracked file — `.gitignore` and `info/exclude` apply
   * only to untracked ones. Writing the user's live API keys into a tracked `.env`
   * means the next `git add -A` an agent runs commits them, and the next push
   * publishes them to GitHub. There is no safe way to proceed, so fail loudly and
   * say exactly how to fix it, rather than silently arming a credential leak.
   */
  private assertEnvNotTracked(filePath: string): void {
    const dir = dirname(filePath);
    const name = basename(filePath);
    if (this.gitCommonDir(dir) === null) {
      // `gitCommonDir` returns null for BOTH "not a repo" and "git couldn't answer"
      // (a corrupt `.git/config`, a broken include, git missing). Those are not the
      // same thing: the first means there is nothing to leak into, the second means
      // we have no idea — and a repo with a broken config still commits and pushes
      // just fine once the user fixes it. If a `.git` exists anywhere above us, we
      // are in a repository and must not pretend otherwise.
      if (this.findDotGit(dir)) {
        throw new EnvSecretsError(
          `This project looks like a git repository, but git couldn't be queried about it, so it isn't safe to write secrets here yet ` +
          `(a corrupt .git/config would do this). Fix the repository, then save again.`,
        );
      }
      return; // genuinely not a repo — nothing to commit into
    }
    // Hardened, and run as the account that owns the tree when jobs are isolated (never root in a job-writable repo:
    // reading the index can run a planted core.fsmonitor — see gitExec/IsolationPolicy).
    const res = runGitSync(dir, ['ls-files', '--error-unmatch', '--', name]);
    // Exit 1 is git's answer: "no such tracked path". That — and ONLY that — is a clean bill of health. Any other
    // failure means we could not determine whether the file is tracked, and a credential guard that fails open is not one.
    if (res.code === 1) return;
    if (res.code !== 0) {
      throw new EnvSecretsError(
        `Couldn't verify whether ${name} is tracked by git, so it isn't safe to write secrets there yet. ` +
        `Check the repository in this project's folder, then save again.`,
      );
    }
    throw new EnvSecretsError(
      `${name} is tracked by git in this repository, so secrets written to it would be committed and pushed. ` +
      `Remove it from version control first (\`git rm --cached ${name}\` and commit), then save your secrets again.`,
    );
  }

  /** True ⟺ a `.git` exists at `dir` or any ancestor — i.e. we are inside a working
   *  tree, whatever git itself is currently able to tell us. Pure filesystem, so it
   *  still answers when git is broken or absent. */
  private findDotGit(dir: string): boolean {
    let current = dir;
    for (;;) {
      if (existsSync(join(current, '.git'))) return true;
      const parent = dirname(current);
      if (parent === current) return false; // hit the filesystem root
      current = parent;
    }
  }

  /** Absolute path of the repo's common git dir, or null when `dir` isn't a repo
   *  (or git can't be run). `--git-common-dir` — not `--git-dir` — so a linked
   *  worktree resolves to the MAIN repo's dir, where `info/exclude` actually lives. */
  private gitCommonDir(dir: string): string | null {
    const res = runGitSync(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
    if (res.code !== 0) return null;
    const out = res.stdout.trim();
    return out || null;
  }

  /** True ⟺ git already ignores `p` by ANY rule (exit 0 from check-ignore). */
  private gitIgnores(dir: string, p: string): boolean {
    return runGitSync(dir, ['check-ignore', '-q', '--', p]).code === 0;
  }

  /** Legacy, non-repo path: ensure a plain `<dir>/.gitignore` lists `.env`. Dedup is
   *  fine here — with no git to consult, a present `.env` line is the best we can do. */
  private ensureEnvInGitignoreFile(dir: string): void {
    const giPath = join(dir, '.gitignore');
    if (!existsSync(giPath)) {
      writeFileSync(giPath, '.env\n');
      return;
    }
    const current = readFileSync(giPath, 'utf8');
    const lines = current.split(/\r?\n/).map(l => l.trim());
    if (lines.includes('.env')) return;
    this.appendEnvLine(giPath);
  }

  /** Append `.env` as the LAST line of `<giPath>` (creating it if absent), with NO
   *  dedup. Last-match-wins in gitignore, so appending at the end re-ignores `.env`
   *  even past a `!.env` negation that an earlier `.env` line couldn't survive. */
  private appendEnvLine(giPath: string): void {
    const current = existsSync(giPath) ? readFileSync(giPath, 'utf8') : '';
    const sep = current === '' || current.endsWith('\n') ? '' : '\n';
    writeFileSync(giPath, `${current}${sep}.env\n`);
  }
}
