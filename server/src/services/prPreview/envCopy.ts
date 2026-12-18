/**
 * Env-file inheritance for PR previews.
 *
 * A job worktree is a clean checkout of the PR branch — gitignored config
 * (.env and friends) only exists in the main checkout. We ask git for the main
 * checkout's ignored files **whose path can match a configured glob**
 * (`git ls-files --others --ignored --exclude-standard -- :(glob)…`) and copy
 * them into the worktree at the same relative path.
 *
 * ## Why git does the filtering
 *
 * This used to run `git status --ignored -uall --porcelain` and filter the
 * result in JS. `-uall` expands every ignored directory into its individual
 * files, so the output scales with `node_modules`: measured on the RunHQ
 * monorepo it is **16.9 MB across 154 101 lines**, which
 *   (a) blows past `execFile`'s 10 MB `maxBuffer` — the call rejects with
 *       ENOBUFS and every preview boot on a large repo fails opaquely, and
 *   (b) costs ~1.2 s of blocked event loop to parse, on the same thread that
 *       owes the cloud API a heartbeat every 30 s.
 * A pathspec makes git return the handful of paths we actually want, so the
 * cost no longer depends on how big the ignored tree is.
 *
 * Before copying, any candidate whose relative path is already tracked in the
 * WORKTREE (via `git ls-files -z`) is skipped — so the PR branch's own
 * committed files (e.g. a checked-in `.env`) are never overwritten. Untracked
 * destinations are refreshed on every copy, so restarting a preview picks up
 * the latest secrets from the main checkout.
 *
 * ## Implementation note on ancestor-directory filtering
 *
 * The listing is of individual file paths, which means files inside
 * explicitly-ignored directories (e.g. `node_modules/x/.env`) also appear even
 * though the directory itself is what is ignored rather than the file directly.
 *
 * We resolve this with a second pass that collects the unique ancestor
 * directories of every glob-matched candidate and asks git which of those
 * directories are themselves ignored. A candidate is dropped iff any of its
 * ancestor directories is in the ignored set. This correctly handles:
 *
 *   - `node_modules/x/.env`  → ancestor `node_modules` is ignored → dropped
 *   - `client/.env.local`    → ancestor `client` is NOT ignored    → kept
 *
 * Critically, the discriminator is whether an ancestor DIRECTORY is ignored,
 * NOT whether the ignoring PATTERN matches our copy globs. The pattern-based
 * approach fails for Vite-style .gitignores that ignore env files via `*.local`
 * rather than `.env*` — the file should still be copied because the file's own
 * PATH matches the copy glob, and no ancestor directory is ignored.
 */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gitInvocation, runGitExit } from '../git/gitExec.js';
import { applyHomePlan } from '../homePlan.js';

const execFileAsync = promisify(execFile);

/**
 * @deprecated Kept only so older callers still compile. The copy is opt-in now:
 * a project with no `previewCopyPaths` copies NOTHING.
 */
export const DEFAULT_COPY_GLOBS: string[] = [];

/**
 * PATH-relative glob match, matching the syntax of Settings → Worktree Rules:
 *
 *   `*`  matches within one path segment (never `/`)
 *   `**` matches across segments
 *
 * Deliberately NOT basename matching, which is what this used to do. A
 * basename matcher makes `.env` hit at every depth while `secrets/**` hits
 * nothing — and the Worktree Rules field sitting next to this one in the UI
 * accepts exactly `secrets/**`. Two lists that look identical and disagree
 * silently is worse than either behavior on its own.
 */
export function matchesAnyGlob(relPath: string, globs: string[]): boolean {
  const norm = relPath.replace(/^\.\//, '');
  return globs.some((glob) => {
    const g = glob.trim().replace(/^\.\//, '');
    if (!g) return false;
    // Tokenize on ** first so it can be distinguished from a single *.
    const pattern = g
      .split('**')
      .map((chunk) =>
        chunk
          .split('*')
          .map((lit) => lit.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
          .join('[^/]*'),
      )
      .join('.*');
    return new RegExp(`^${pattern}$`).test(norm);
  });
}

/**
 * Pure: one git pathspec per glob, selecting a SUPERSET of what that glob can
 * match.
 *
 * {@link matchesAnyGlob} is path-relative with git-flavoured wildcards, so a
 * glob is very nearly a `:(glob)` pathspec already — but not quite, and
 * wherever the two disagree the pathspec has to be the WIDER of the pair or
 * git silently stops handing us a file the copy rule would have accepted:
 *
 *   - `**` only means "any number of directories" to git when it is a whole
 *     path component. `x**y` is a malformed pattern git refuses to match at
 *     all, while the matcher spans segments with it quite happily — so any
 *     segment containing `**` widens to a bare `**`.
 *   - `?`, `[`, `]` and `\` are wildcards to git and literals to the matcher,
 *     so they are escaped: the glob `[abc]` must keep selecting the file
 *     literally named `[abc]`.
 *   - `*` means the same on both sides (within one segment), so it passes
 *     through untouched.
 *
 * git narrows the listing; `matchesAnyGlob` still makes the final decision.
 */
export function copyGlobPathspecs(globs: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const glob of globs) {
    const g = glob.trim().replace(/^\.\//, '');
    if (!g) continue;
    const pattern = g
      .split('/')
      .map((seg) => (seg.includes('**') ? '**' : seg.replace(/[\\?\[\]]/g, '\\$&')))
      .join('/');
    const spec = `:(glob)${pattern}`;
    if (seen.has(spec)) continue;
    seen.add(spec);
    out.push(spec);
  }
  return out;
}

/**
 * Pure: the full `git` argv that lists candidate ignored files for `globs`.
 * Empty when no glob could match anything, so the caller can skip the call.
 *
 * `--others --ignored --exclude-standard` is the ignored-and-untracked set —
 * the same set the old `!!` porcelain prefix selected — and `-z` returns raw
 * NUL-separated paths, so there is no C-quoting to unescape.
 */
export function ignoredCandidateArgs(globs: string[]): string[] {
  const pathspecs = copyGlobPathspecs(globs);
  if (pathspecs.length === 0) return [];
  return ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ...pathspecs];
}

/**
 * From a list of candidate relative paths, return only those where no ancestor
 * directory is itself gitignored. This filters out files such as
 * `node_modules/x/.env` that appear in the ignored-files listing solely
 * because an ancestor directory (e.g. `node_modules/`) is ignored.
 *
 * Strategy:
 *  1. Collect the unique ancestor directories of every candidate (all parents
 *     up to but not including the repo root).
 *  2. If there are no ancestor dirs, return all candidates unchanged.
 *  3. Run `git check-ignore --stdin -z` (no -v) on those directories.
 *     Exit code 1 = none ignored (not an error); >1 = real error.
 *  4. Drop any candidate whose ancestor is in the ignored-dir set.
 */
async function dropFilesInIgnoredDirs(
  cwd: string,
  candidates: string[],
): Promise<string[]> {
  if (candidates.length === 0) return [];

  // Collect unique ancestor directories for all candidates
  const ancestorSet = new Set<string>();
  for (const candidate of candidates) {
    let dir = path.dirname(candidate);
    while (dir && dir !== '.') {
      ancestorSet.add(dir);
      const parent = path.dirname(dir);
      if (parent === dir) break; // reached root — shouldn't happen with relative paths
      dir = parent;
    }
  }

  if (ancestorSet.size === 0) {
    // All candidates are at the repo root — no ancestor dirs to check
    return candidates;
  }

  const ancestorDirs = Array.from(ancestorSet);

  // Through gitExec: git in a tree jobs can write runs as the account that owns it, never root.
  const inv = await gitInvocation(cwd, ['check-ignore', '--stdin', '-z']);
  const ignoredDirs = await new Promise<Set<string>>((resolve, reject) => {
    const child = spawn(inv.command, inv.args, {
      cwd,
      env: inv.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Guard against EPIPE if git exits early before we finish writing
    child.stdin.on('error', () => {});
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on('data', () => {}); // ignore stderr
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 && code !== 1) {
        // exit 1 = no matches found (not an error), >1 = real error
        reject(new Error(`git check-ignore exited with code ${code}`));
        return;
      }
      const output = Buffer.concat(chunks).toString('utf8');
      // Output is NUL-separated pathnames of the ignored subset
      const ignored = new Set(output.split('\0').filter((s) => s.length > 0));
      resolve(ignored);
    });
    // Write NUL-terminated ancestor directory paths, then close stdin
    for (const dir of ancestorDirs) {
      child.stdin.write(dir + '\0');
    }
    child.stdin.end();
  });

  // Keep a candidate only if none of its ancestor directories is ignored
  return candidates.filter((candidate) => {
    let dir = path.dirname(candidate);
    while (dir && dir !== '.') {
      if (ignoredDirs.has(dir)) return false;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return true;
  });
}

/**
 * Return the set of relative paths tracked by git in the given directory.
 * Returns an empty set if `worktreePath` is not a git repo (e.g. bare tmpdir
 * used in unit tests), so callers never need to special-case the absence of a
 * git repo.
 */
async function trackedFilesInWorktree(worktreePath: string): Promise<Set<string>> {
  try {
    const inv = await gitInvocation(worktreePath, ['ls-files', '-z']);
    const { stdout } = await execFileAsync(inv.command, inv.args, { cwd: worktreePath, env: inv.env, maxBuffer: 10 * 1024 * 1024 });
    const files = stdout.split('\0').filter((s) => s.length > 0);
    return new Set(files);
  } catch (err) {
    // Treat "not a git repository" or missing git binary (ENOENT) as nothing
    // tracked — this is the expected case for bare tmp directories in tests.
    // Any other error (permissions, I/O, etc.) is re-thrown to surface real
    // problems rather than silently swallowing them.
    const msg = err instanceof Error ? err.message : String(err);
    const isNotARepo = /not a git repo/i.test(msg) || (err as NodeJS.ErrnoException).code === 'ENOENT';
    if (isNotARepo) return new Set();
    throw err;
  }
}

/**
 * The main checkout's git-ignored files matching `globs`, repo-root-relative.
 *
 * Every caller goes through here, so no call site can drift back to
 * enumerating the whole ignored tree — the failure this module exists to
 * avoid. Returns [] without spawning git when no glob could match anything
 * (the default: the copy list is opt-in, so `DEFAULT_COPY_GLOBS` is empty).
 */
async function listIgnoredCandidates(mainRepoPath: string, globs: string[]): Promise<string[]> {
  const listArgs = ignoredCandidateArgs(globs);
  if (listArgs.length === 0) return [];
  // GIT_LITERAL_PATHSPECS turns `:(glob)…` into a literal filename to look for, which would silently match nothing
  // and quietly stop copying every secret. Pin it off rather than trust the ambient environment.
  const inv = await gitInvocation(mainRepoPath, listArgs, { GIT_LITERAL_PATHSPECS: '0' });
  const { stdout } = await execFileAsync(inv.command, inv.args, { cwd: mainRepoPath, env: inv.env, maxBuffer: 10 * 1024 * 1024 });
  // First pass: the path-relative glob rule. The pathspec above is only a
  // SUPERSET of it (see {@link copyGlobPathspecs}), so this is what decides.
  const candidates = stdout
    .split('\0')
    .filter((rel) => rel.length > 0 && matchesAnyGlob(rel, globs));
  // Second pass: drop files whose ancestor directories are themselves ignored
  // (e.g. node_modules/x/.env — node_modules/ is ignored, not the file directly).
  return dropFilesInIgnoredDirs(mainRepoPath, candidates);
}

/**
 * Env-ish files the MAIN checkout has (git-ignored) that the worktree lacks.
 *
 * Diagnosis only — this copies nothing. Because {@link copyIgnoredFiles} is
 * opt-in, an app that needs `.env` now fails to boot with whatever error the
 * app itself prints, and nothing connects that to a preview setting the user
 * has never seen. This turns that into a specific, actionable message.
 *
 * Returns [] on any error: a failing diagnostic must never mask the real
 * failure it is trying to explain.
 */
export async function findMissingEnvFiles(
  mainRepoPath: string,
  worktreePath: string,
  limit = 5,
): Promise<string[]> {
  const PROBE = ['.env', '.env.*', '**/.env', '**/.env.*'];
  try {
    const candidates = await listIgnoredCandidates(mainRepoPath, PROBE);
    const missing: string[] = [];
    for (const rel of candidates) {
      if (missing.length >= limit) break;
      if (!fs.existsSync(path.join(worktreePath, rel))) missing.push(rel);
    }
    return missing;
  } catch {
    return [];
  }
}

/**
 * Copy matching ignored files from `mainRepoPath` into `worktreePath`,
 * preserving relative paths. Returns the relative paths actually copied.
 *
 * Files already tracked in the worktree (i.e. committed on the PR branch) are
 * skipped so that branch content is never overwritten. Untracked destinations
 * are refreshed on every call.
 */
export async function copyIgnoredFiles(
  mainRepoPath: string,
  worktreePath: string,
  globs: string[],
  /**
   * `asOwner`: the worktree is a private job's own tree: the files are written AS ITS
   * OWNER (homePlan), never by root through a path inside a directory the job controls.
   */
  opts: { asOwner?: boolean } = {},
): Promise<string[]> {
  const files = await listIgnoredCandidates(mainRepoPath, globs);
  if (files.length === 0) return [];

  // Third pass: skip files already tracked in the worktree (PR branch owns them)
  const tracked = await trackedFilesInWorktree(worktreePath);

  const copied: string[] = [];
  for (const rel of files) {
    if (tracked.has(rel)) continue; // worktree's own committed file — don't clobber
    // Fourth pass: the DESTINATION must ignore it too. Ignore rules live in a tracked
    // file, so they are per-BRANCH: a branch carrying `!.env` un-ignores the file, and
    // dropping the workspace's real secrets there leaves them for the next `git add -A`
    // an agent runs — committed, pushed, public. `.git/info/exclude` can't rescue this
    // (a `.gitignore` rule outranks it), so the only safe move is not to place the file.
    if (!(await worktreeIgnores(worktreePath, rel))) {
      console.warn(
        `[envCopy] refusing to copy ${rel} into ${worktreePath}: the branch checked out there does NOT ignore it ` +
        `(a .gitignore negation, most likely), so the file would be committable. Fix the branch's .gitignore.`,
      );
      continue;
    }
    // The source sits in a checkout jobs can write: a job could have made it a link to a root-only file (the
    // workspace's keys), and root would copy that secret into a worktree. Read it only as a regular, single-link file
    // that really is inside the checkout (checked on the opened descriptor, not on the name).
    const source = await readRegularFileInside(mainRepoPath, rel);
    if (!source) {
      console.warn(`[envCopy] refusing to copy ${rel}: in ${mainRepoPath} it is not a plain file of the checkout (a link, or a second name of another file).`);
      continue;
    }
    if (opts.asOwner) {
      applyHomePlan(worktreePath, [{ op: 'write', rel, b64: source.data.toString('base64'), mode: source.mode, when: 'always' }]);
      copied.push(rel);
      continue;
    }
    const dest = path.join(worktreePath, rel);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    // Every check above reasoned about `rel` as a path INSIDE the worktree. A symlinked
    // directory component makes that false: `client -> /somewhere/else` sends both the
    // delete and the write clean out of the worktree, into a directory nobody vetted.
    // Resolve where the write would really land, and refuse if it isn't where we think.
    if (!(await resolvesInside(worktreePath, path.dirname(dest)))) {
      console.warn(
        `[envCopy] refusing to copy ${rel} into ${worktreePath}: a symlinked directory would place it outside the worktree.`,
      );
      continue;
    }
    // `copyFile` FOLLOWS a symlink at the destination and writes through a hardlink,
    // so a `.env` in the worktree that points at (or shares an inode with) a TRACKED
    // file would take the secret straight into git's hands. Removing the destination
    // entry first breaks the link without touching whatever it pointed at — and the
    // destination is known-untracked here, so there is nothing of git's to remove.
    await fs.promises.rm(dest, { force: true });
    await fs.promises.writeFile(dest, source.data, { mode: source.mode, flag: 'wx' });
    copied.push(rel);
  }
  return copied;
}

/**
 * True ⟺ `dir`, with every symlink resolved, is really inside `worktreePath`.
 *
 * A path being under the worktree lexically means nothing: one symlinked component
 * (`client -> /var/data`) and both the delete and the write happen somewhere else
 * entirely. The realpath is the only thing that answers where the bytes actually go.
 */
/**
 * `root/rel` read as a regular file with ONE link that really lies inside `root`: opened without following a final
 * link, then judged on the descriptor (its type and link count, and — on Linux — the path the kernel says it opened),
 * so a link swapped in between a check and the open cannot redirect the read. Null otherwise.
 */
async function readRegularFileInside(root: string, rel: string): Promise<{ data: Buffer; mode: number } | null> {
  let realRoot: string;
  try {
    realRoot = await fs.promises.realpath(root);
  } catch {
    return null;
  }
  let fh: fs.promises.FileHandle;
  try {
    fh = await fs.promises.open(path.join(root, rel), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.nlink !== 1) return null;
    let opened: string;
    try {
      opened = await fs.promises.readlink(`/proc/self/fd/${fh.fd}`);
    } catch {
      opened = await fs.promises.realpath(path.join(root, rel)).catch(() => '');
    }
    if (!opened.startsWith(realRoot + path.sep)) return null;
    return { data: await fh.readFile(), mode: st.mode & 0o777 };
  } finally {
    await fh.close();
  }
}

async function resolvesInside(worktreePath: string, dir: string): Promise<boolean> {
  try {
    const root = await fs.promises.realpath(worktreePath);
    const target = await fs.promises.realpath(dir);
    return target === root || target.startsWith(root + path.sep);
  } catch {
    return false; // can't resolve it → don't write a secret into it
  }
}

/**
 * True ⟺ it is safe to place `rel` in `worktreePath` — i.e. git ignores it there, or
 * there is no git there to leak into.
 *
 * The distinction matters: `git check-ignore` exits 1 for "not ignored" but 128 for
 * "couldn't answer" — a broken `core.excludesFile`, an unreadable config, a corrupt
 * index. Treating 128 as "fine, copy it" fails OPEN, and the thing we'd be copying is
 * the user's live API keys into a repository. So only a destination we can POSITIVELY
 * identify as not-a-repo passes without an ignore rule; inside a repo, anything short
 * of a definite "yes, ignored" is a refusal.
 */
async function worktreeIgnores(worktreePath: string, rel: string): Promise<boolean> {
  // Hardened, and run as the account that owns the worktree when jobs are isolated (never root in a job-writable
  // preview worktree, whose config a job could have planted — see gitExec/IsolationPolicy).
  const ignore = await runGitExit(worktreePath, ['check-ignore', '-q', '--', rel]);
  if (ignore.code === 0) return true; // ignored
  if (ignore.code === 1) return false; // definitively NOT ignored
  // Anything else: is this even a git repo? Only then is "no ignore rule" harmless.
  const inside = await runGitExit(worktreePath, ['rev-parse', '--is-inside-work-tree']);
  return inside.code !== 0; // a repo but check-ignore couldn't vouch → refuse; not a repo → nothing can commit it
}
