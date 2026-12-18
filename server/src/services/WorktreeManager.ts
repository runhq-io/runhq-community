import { execFile } from 'child_process';
import { JobPrivacyError } from './privacy/JobPrivacy.js';
import { promisify } from 'util';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { BranchWorkState, ResumedRoundWork } from '@runhq/server-protocol';
import { runGit, runGitExit, GitError } from './git/gitExec.js';
import { isCoderRuntimeState } from './git/coderRuntimePaths.js';
import type { BaseSyncCheckoutGuard } from './repo/ProjectRepoService.js';
import type { GitIdentity } from '../edition/memberDirectory.js';

const execFileAsync = promisify(execFile);

/**
 * Full diagnostic text of a failed git call.
 *
 * This class used to run git through a SHELL (`promisify(exec)`), where the
 * rejection's `message` carried git's stderr inline, and several call sites branch
 * on it (`message.includes('already exists')`). `runGit` throws a `GitError` whose
 * `message` is only `git <args> failed` and whose stderr lives on `.stderr` — so
 * every one of those checks must consult BOTH, or an expected-and-handled failure
 * (branch already exists, worktree already gone) starts propagating as a hard error.
 */
function gitErrText(err: unknown): string {
  if (err instanceof GitError) return `${err.message}\n${err.stderr}`;
  return err instanceof Error ? err.message : String(err);
}

interface WorktreeInfo {
  branch: string;
  worktreePath: string;
  headCommit: string;
}

interface GitStatus {
  branch: string;
  ahead: number;
  behind: number;
  modified: number;
  added: number;
  deleted: number;
  untracked: number;
}

function sanitizeSlug(slug: string): string {
  return slug
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
}

function log(...args: unknown[]): void {
  console.log('[WorktreeManager]', ...args);
}

/**
 * A non-forced removal was refused because the working tree holds modified or
 * untracked files. Raised only when {@link WorktreeManager.deleteAt} is asked
 * NOT to force — the signal that "safe to remove" stopped being true between
 * a caller's check and the removal itself.
 */
export class WorktreeDirtyError extends Error {
  constructor(public readonly worktreePath: string) {
    super(`Worktree at ${worktreePath} contains modified or untracked files`);
    this.name = 'WorktreeDirtyError';
  }
}

export class WorktreeManager {
  /** Root the per-ticket worktrees live under. Injectable so tests can drive the
   *  real thing against a temp repo instead of the developer's home directory. */
  constructor(private readonly worktreeRoot: string = path.join(os.homedir(), 'worktrees')) {}

  private readonly removalListeners: Array<(worktreePath: string) => void> = [];

  /**
   * Whether a branch is a private browser job's (services/privacy/JobPrivacy.ts privateJobsOnBranch): a shared worktree
   * is never made on one, whoever asks (a job on the same task, a slug a request names, a workflow node). Private
   * jobs work in their own trees and never come through here.
   */
  private privateBranch: (branch: string) => boolean = () => false;

  /**
   * The rule every move of a shared checkout obeys: none while a deploy runs in it (`DeployCheckoutGuard`). Unset
   * (tests, tools) means nothing deploys from these checkouts.
   */
  private checkoutGuard: BaseSyncCheckoutGuard | null = null;

  setCheckoutGuard(guard: BaseSyncCheckoutGuard): void {
    this.checkoutGuard = guard;
  }

  setPrivateBranches(isPrivate: (branch: string) => boolean): void {
    this.privateBranch = isPrivate;
  }

  /** The root the per-ticket worktrees live under — what the Storage survey scans for leftover folders. */
  worktreeRootDir(): string {
    return this.worktreeRoot;
  }

  /**
   * Called with a worktree's path as it is about to be removed, whichever code
   * path removes it ({@link delete} for RunHQ's own `~/worktrees/<key>` layout,
   * {@link deleteAt} for arbitrary listed paths). Lets services that derive
   * state from a worktree drop it in one place rather than at every caller.
   */
  onWorktreeRemoved(listener: (worktreePath: string) => void): void {
    this.removalListeners.push(listener);
  }

  /**
   * Worktrees are keyed by TICKET, not job: the key is the deterministic
   * `ticket-<8hex>` slug (see strictCoderWorktreeSlug). Both the on-disk path
   * (`~/worktrees/<key>`) and the branch name (`<key>`) derive from it, so a
   * second job for the same ticket reuses the same worktree+branch. The
   * `ticket-` prefix is what the BE pull_request webhook auto-links PRs by.
   */
  private worktreeDir(key: string): string {
    return path.join(this.worktreeRoot, sanitizeSlug(key));
  }

  getBranchName(key: string): string {
    return sanitizeSlug(key);
  }

  /**
   * Where {@link create} would put (or {@link delete} would remove) the
   * worktree for `key`. Exposed so a caller can cheaply ask "is there anything
   * here?" before paying for git — boot-time orphan reclamation checks every
   * project and must cost nothing when, as usual, there is nothing to reclaim.
   */
  pathFor(key: string): string {
    return this.worktreeDir(key);
  }

  async create(
    key: string,
    tankProjectPath: string,
    baseBranch: string,
  ): Promise<WorktreeInfo> {
    const worktreePath = this.worktreeDir(key);
    const branch = this.getBranchName(key);
    if (this.privateBranch(branch)) {
      throw new JobPrivacyError(`Branch ${branch} belongs to a private browser job; it cannot be checked out in a shared worktree.`);
    }

    // If a worktree for this ticket already exists, reuse it (a later job on
    // the same ticket continues where the previous one left off).
    if (await this.isGitRepo(worktreePath)) {
      log(`Worktree already exists at ${worktreePath}, returning existing info`);
      const commitHash = await runGit(worktreePath, ['rev-parse', 'HEAD']);
      return {
        branch,
        worktreePath,
        headCommit: commitHash.trim(),
      };
    }

    // Refresh the shared checkout, then decide what this task should actually
    // start FROM. These are two different questions: pullBase may legitimately
    // fail (the checkout has uncommitted work colliding with what landed), but
    // that must NOT condemn the new task to stale code — `origin/<base>` is still
    // right there, already fetched.
    let startPoint = baseBranch;
    if (await this.isGitRepo(tankProjectPath)) {
      await this.pullBase(tankProjectPath, baseBranch);
      const effectiveBase = await this.resolveEffectiveBaseBranch(tankProjectPath, baseBranch);
      startPoint = await this.resolveStartPoint(tankProjectPath, effectiveBase);
    }

    // Create the branch from the resolved start point. execFile, NOT a shell: a ref
    // is a poor trust boundary (git happily accepts `main$(id)`, and the base branch
    // comes from project config), and inside a double-quoted shell string `$(…)`
    // executes. Passing argv directly means a ref can only ever be a ref.
    log(`Creating branch ${branch} from ${startPoint}`);
    try {
      await runGit(tankProjectPath, ['branch', branch, startPoint]);
    } catch (err: unknown) {
      // Branch may already exist from a previous attempt
      const message = gitErrText(err);
      if (!message.includes('already exists')) {
        throw err;
      }
      log(`Branch ${branch} already exists, reusing`);
    }

    // Create the worktree
    log(`Creating worktree at ${worktreePath}`);
    await fs.promises.mkdir(path.dirname(worktreePath), { recursive: true });
    await runGit(tankProjectPath, ['worktree', 'add', worktreePath, branch]);

    const commitHash = await runGit(worktreePath, ['rev-parse', 'HEAD']);

    log(`Worktree created: branch=${branch} path=${worktreePath} commit=${commitHash.trim()}`);
    return {
      branch,
      worktreePath,
      headCommit: commitHash.trim(),
    };
  }

  /**
   * Put a job's worktree back at the path it was recorded at, on its own
   * branch, after the directory disappeared from under the job (removed by
   * hand, by a coder's `git worktree remove`, by anything that did not go
   * through RunHQ's removal — which clears the job's pointer).
   *
   * The path is the recorded one, not one recomputed from a key: Claude files a
   * conversation under its cwd, so the job's coder resumes only from the same
   * directory. The branch is the job's own, never a fresh one cut from base —
   * restoring is "give the coder back its checkout", and a branch that no
   * longer exists anywhere has nothing to give back: that is an error, not a
   * new start.
   *
   * A path that is already a checkout is returned untouched.
   */
  async restore(worktreePath: string, branch: string, tankProjectPath: string): Promise<WorktreeInfo> {
    if (!(await this.isGitRepo(worktreePath))) {
      // The directory is gone but git may still list it; that registration
      // would refuse the add ("already registered") until pruned.
      await runGit(tankProjectPath, ['worktree', 'prune']);
      const refExists = async (ref: string) =>
        (await runGitExit(tankProjectPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).code === 0;
      await fs.promises.mkdir(path.dirname(worktreePath), { recursive: true });
      if (await refExists(`refs/heads/${branch}`)) {
        await runGit(tankProjectPath, ['worktree', 'add', worktreePath, branch]);
      } else {
        // Only the pushed copy survives (the local branch was deleted, e.g.
        // after its PR merged): check it out as the local branch again.
        // A fetch that fails (offline, branch deleted on origin too) is
        // answered by the ref check below.
        await runGit(tankProjectPath, ['fetch', 'origin', branch], { timeoutMs: 60_000 }).catch(() => undefined);
        if (!(await refExists(`refs/remotes/origin/${branch}`))) {
          throw new Error(`branch ${branch} no longer exists locally or on origin`);
        }
        await runGit(tankProjectPath, ['worktree', 'add', '-b', branch, worktreePath, `origin/${branch}`]);
      }
      log(`Restored worktree for ${branch} at ${worktreePath}`);
    }
    const commitHash = await runGit(worktreePath, ['rev-parse', 'HEAD']);
    return { branch, worktreePath, headCommit: commitHash.trim() };
  }

  async delete(key: string, tankProjectPath: string): Promise<void> {
    // The RunHQ-provisioned path (`~/worktrees/<key>`) and branch both derive
    // from the ticket key. Bulk deletion of arbitrary listed worktrees, whose
    // on-disk path may live outside `~/worktrees/`, goes through `deleteAt`.
    await this.deleteAt(this.worktreeDir(key), this.getBranchName(key), tankProjectPath);
  }

  /**
   * Remove a worktree at an explicit path (as reported by {@link list}), prune
   * the stale reference, delete its local branch, and clean up any leftover
   * directory. Unlike {@link delete}, the path is taken as-is rather than
   * recomputed from a ticket key, so this handles worktrees created anywhere
   * (`git worktree add <path>`), not just RunHQ's `~/worktrees/<key>` layout.
   */
  async deleteAt(
    worktreePath: string,
    /** The branch checked out in the tree, deleted with it; null for a detached HEAD. */
    branch: string | null,
    tankProjectPath: string,
    opts: { force?: boolean } = {},
  ): Promise<void> {
    // `--force` (the default, for the explicit "delete this worktree" actions)
    // discards whatever the tree holds. WITHOUT it, git re-checks the tree for
    // modified/untracked files at the moment of removal and refuses — the
    // guarded End Session cleanup relies on that: its safety assessment and the
    // removal can't disagree, because git makes the final call atomically.
    // Git-ignored files never block either mode.
    const force = opts.force ?? true;
    try {
      // `-c status.showUntrackedFiles=normal`: git's own dirtiness check honours
      // that config, so a repo that set it to `no` would let an unforced remove
      // delete untracked files it never looked at. Override it — a safety check
      // that a config can silence is not a safety check.
      await runGit(tankProjectPath, [
        '-c', 'status.showUntrackedFiles=normal',
        'worktree', 'remove', worktreePath, ...(force ? ['--force'] : []),
      ]);
      log(`Removed worktree at ${worktreePath}${force ? '' : ' (unforced)'}`);
    } catch (err: unknown) {
      const message = gitErrText(err);
      if (message.includes('is not a working tree') || message.includes('No such file')) {
        log(`Worktree at ${worktreePath} does not exist, skipping removal`);
      } else if (!force && message.includes('contains modified or untracked files')) {
        throw new WorktreeDirtyError(worktreePath);
      } else {
        // The tree is still there (e.g. locked) and still listed — anything
        // derived from it stays valid, so listeners are deliberately NOT told.
        throw err;
      }
    }
    // The tree is gone — anything derived from it (WorktreeMetricsService's
    // persisted size/divergence) must not answer for a future worktree
    // recreated at the same path. Told only now, once removal has actually
    // succeeded: telling them first would discard a still-listed worktree's
    // pending measurements when the removal fails.
    for (const listener of this.removalListeners) listener(worktreePath);

    // Prune stale worktree references
    try {
      await runGit(tankProjectPath, ['worktree', 'prune']);
    } catch {
      // Non-critical
    }

    // Delete the ticket branch (a detached tree has none).
    if (branch) {
      try {
        await runGit(tankProjectPath, ['branch', '-D', branch]);
        log(`Deleted branch ${branch}`);
      } catch (err: unknown) {
        const message = gitErrText(err);
        // Branch may already be gone, or never existed — non-fatal.
        if (!message.includes('not found') && !message.includes('No such') && !/not found|Cannot delete/i.test(message)) {
          log(`Could not delete branch ${branch}: ${message}`);
        }
      }
    }

    // Clean up the directory if it still exists
    try {
      await fs.promises.rm(worktreePath, { recursive: true, force: true });
    } catch {
      // Directory may already be gone
    }
  }

  /**
   * Garbage-collect the repo so space held by now-unreachable objects is
   * actually returned to the filesystem. Deleting a worktree removes its working
   * files immediately, but the commits that were only on its (now-deleted) branch
   * linger in the SHARED object store until a gc prunes them — so without this,
   * bulk-deleting worktrees frees the checkouts but not the branches' history,
   * and the disk barely moves. `--prune=now` drops git's default 2-week grace so
   * the space comes back now, which is the whole point of a user-initiated
   * cleanup. Best-effort: a gc failure never fails the delete that triggered it
   * (the worktrees are already gone), it just means the reclaim didn't run.
   *
   * One gc reclaims ALL currently-unreachable objects, not only the batch that
   * triggered it — so it also mops up anything orphaned by earlier deletes.
   */
  async reclaimSpace(tankProjectPath: string): Promise<void> {
    try {
      await runGit(tankProjectPath, ['gc', '--prune=now', '--quiet']);
      log(`Reclaimed space via gc in ${tankProjectPath}`);
    } catch (err: unknown) {
      log(`gc failed in ${tankProjectPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Linked worktrees of the repo at `tankProjectPath` — the isolated branch
   * checkouts a developer (or RunHQ) works in, NOT the primary checkout.
   *
   * `git worktree list --porcelain` always emits the main working tree first,
   * followed by each linked worktree (and any bare entry). We surface the
   * linked, branch-backed ones and drop:
   *   - the main checkout (the repo itself is not a "worktree" to act on),
   *   - bare entries (no working tree),
   *   - tooling-internal worktrees under `.claude/worktrees/` (Claude Code's
   *     ephemeral agent worktrees — churn the user doesn't manage).
   *
   * RunHQ-provisioned worktrees (under ~/worktrees/) are linked worktrees too,
   * so they continue to appear; the caller joins each branch back to its task.
   */
  async list(tankProjectPath: string): Promise<WorktreeInfo[]> {
    const stdout = await runGit(tankProjectPath, ['worktree', 'list', '--porcelain']);

    interface ParsedEntry extends WorktreeInfo {
      bare: boolean;
    }
    const entries: ParsedEntry[] = [];
    let current: Partial<ParsedEntry> = {};
    const flush = () => {
      if (current.worktreePath) {
        entries.push({
          branch: current.branch ?? '',
          worktreePath: current.worktreePath,
          headCommit: current.headCommit ?? '',
          bare: current.bare ?? false,
        });
      }
      current = {};
    };

    for (const line of stdout.split('\n')) {
      if (line.startsWith('worktree ')) {
        // A new `worktree` line begins the next entry — flush the previous one.
        flush();
        current.worktreePath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('HEAD ')) {
        current.headCommit = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        // refs/heads/feat/foo -> feat/foo
        current.branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      } else if (line.trim() === 'bare') {
        current.bare = true;
      }
    }
    flush();

    // The first entry is the main working tree (git lists it first). Everything
    // after it is a linked worktree.
    const linked = entries.slice(1);

    const claudeInternal = `${path.sep}.claude${path.sep}worktrees${path.sep}`;
    return linked
      .filter((wt) => !wt.bare)
      .filter((wt) => !wt.worktreePath.includes(claudeInternal))
      .map(({ branch, worktreePath, headCommit }) => ({ branch, worktreePath, headCommit }));
  }

  /**
   * A worktree of its own holding exactly what `repoPath`'s working tree holds
   * now — HEAD, plus its uncommitted changes to tracked files, plus its
   * untracked files (.gitignore'd ones excepted, as git itself leaves them out)
   * — on a local branch named after `key`. What a deploy ships is that working
   * tree as it is (DeployService runs the command in it), so a review of the
   * deploy must read this, not a commit.
   *
   * Nothing of `repoPath` moves: `git stash create` writes the tracked state as
   * a commit object without touching the working tree, the index or the stash
   * list, and the untracked files are copied (symlinks as links, never
   * followed). The branch is local and never pushed; it is not a `ticket-`
   * branch, so nothing opens a pull request for it. Removed with
   * {@link deleteAt} (force: the copied untracked files are not the tree's).
   */
  async createSnapshot(key: string, repoPath: string): Promise<WorktreeInfo & { baseCommit: string; dirty: boolean }> {
    const worktreePath = this.worktreeDir(key);
    const branch = this.getBranchName(key);
    if (this.privateBranch(branch)) {
      throw new JobPrivacyError(`Branch ${branch} belongs to a private browser job; it cannot be checked out in a shared worktree.`);
    }
    if (fs.existsSync(worktreePath)) throw new Error(`${worktreePath} already exists`);

    const baseCommit = (await runGit(repoPath, ['rev-parse', '--verify', 'HEAD^{commit}'])).trim();
    // Empty when no tracked file differs from HEAD.
    const stashCommit = (await runGit(repoPath, ['stash', 'create', `RunHQ snapshot of ${repoPath}`])).trim();
    const untracked = (await runGit(repoPath, ['ls-files', '--others', '--exclude-standard', '-z']))
      .split('\0')
      .filter(Boolean);

    await runGit(repoPath, ['branch', branch, stashCommit || baseCommit]);
    try {
      await fs.promises.mkdir(path.dirname(worktreePath), { recursive: true });
      await runGit(repoPath, ['worktree', 'add', worktreePath, branch]);
      for (const rel of untracked) {
        const target = path.resolve(worktreePath, rel);
        // ls-files names paths inside the tree; anything else is not copied.
        if (!target.startsWith(worktreePath + path.sep)) continue;
        await fs.promises.mkdir(path.dirname(target), { recursive: true });
        await fs.promises.cp(path.join(repoPath, rel), target, { dereference: false, verbatimSymlinks: true, force: true, recursive: false });
      }
    } catch (err) {
      await this.deleteAt(worktreePath, branch, repoPath).catch(() => undefined);
      throw err;
    }
    const headCommit = (await runGit(worktreePath, ['rev-parse', 'HEAD'])).trim();
    log(`Snapshot worktree: branch=${branch} path=${worktreePath} base=${baseCommit} head=${headCommit} untracked=${untracked.length}`);
    return { branch, worktreePath, headCommit, baseCommit, dirty: !!stashCommit || untracked.length > 0 };
  }

  /** The commit checked out in a worktree (its full sha). */
  async headSha(worktreePath: string): Promise<string> {
    return (await runGit(worktreePath, ['rev-parse', 'HEAD'])).trim();
  }

  async getDiff(worktreePath: string, baseBranch: string): Promise<string> {
    try {
      return await runGit(worktreePath, ['diff', `${baseBranch}...HEAD`]);
    } catch {
      // If the base branch isn't available in the worktree, fall back to diffing working tree
      return await runGit(worktreePath, ['diff', 'HEAD']);
    }
  }

  /** The worktree's checked-out branch, or `HEAD` when it is detached. */
  async currentBranch(worktreePath: string): Promise<string> {
    return (await runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
  }

  async getStatus(worktreePath: string): Promise<GitStatus> {
    const branchOut = await runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = branchOut.trim();

    let ahead = 0;
    let behind = 0;
    try {
      const aheadOut = await runGit(worktreePath, ['rev-list', '--count', '@{upstream}..HEAD']);
      ahead = parseInt(aheadOut.trim(), 10) || 0;

      const behindOut = await runGit(worktreePath, ['rev-list', '--count', 'HEAD..@{upstream}']);
      behind = parseInt(behindOut.trim(), 10) || 0;
    } catch {
      // No upstream configured
    }

    const statusOut = await runGit(worktreePath, ['status', '--porcelain']);

    let modified = 0;
    let added = 0;
    let deleted = 0;
    let untracked = 0;

    for (const line of statusOut.split('\n')) {
      if (!line) continue;
      const code = line.substring(0, 2);
      if (code === '??') {
        untracked++;
      } else if (code.includes('M')) {
        modified++;
      } else if (code.includes('A')) {
        added++;
      } else if (code.includes('D')) {
        deleted++;
      }
    }

    return { branch, ahead, behind, modified, added, deleted, untracked };
  }

  /**
   * Stage everything and commit. `author` is the full identity the commit is
   * attributed to (e.g. MemberDirectory.lookup()); absent, git uses the
   * checkout's own user.name/user.email. No address is ever made up from a name.
   */
  async commit(worktreePath: string, message: string, author?: GitIdentity): Promise<string> {
    // Stage all changes
    await runGit(worktreePath, ['add', '-A']);

    // `git diff --cached --quiet` exits 1 when there ARE staged changes — a
    // meaningful RESULT, not an error, so use the exit-code runner rather than
    // driving control flow through a thrown rejection.
    const staged = await runGitExit(worktreePath, ['diff', '--cached', '--quiet']);
    if (staged.code === 0) {
      log('No changes to commit');
      const head = await runGit(worktreePath, ['rev-parse', 'HEAD']);
      return head.trim();
    }

    // Array args: the message and author are passed to git LITERALLY. The old
    // shell form escaped only `"` in the message, so a commit message containing
    // a backtick or `$(…)` — and these come from agents and PR titles — was a
    // command-injection vector.
    const args = ['commit', '-m', message];
    if (author) {
      args.push(`--author=${author.name} <${author.email}>`);
    }
    await runGit(worktreePath, args);

    const commitHash = await runGit(worktreePath, ['rev-parse', 'HEAD']);
    log(`Committed ${commitHash.trim()}: ${message}`);
    return commitHash.trim();
  }

  async pullBase(tankProjectPath: string, baseBranch: string): Promise<void> {
    log(`Pulling latest for ${baseBranch} in ${tankProjectPath}`);
    let endMove: (() => void) | null = null;
    try {
      await runGit(tankProjectPath, ['fetch', 'origin', baseBranch]);
      // The fetch moves no file; the checkout and fast-forward do. A deploy running in this checkout keeps it where
      // its tests and deploy command found it (a job started mid-deploy moved it under a production
      // run). The task loses nothing — resolveStartPoint cuts it from the origin tip just fetched — and the base sync
      // the deploy deferred brings the checkout up to date when the deploy ends.
      if (this.checkoutGuard) {
        endMove = this.checkoutGuard.beginMove(tankProjectPath);
        if (!endMove) {
          log(`A deploy is running in ${tankProjectPath}; leaving its ${baseBranch} where it is (the task starts from origin/${baseBranch})`);
          return;
        }
      }
      await runGit(tankProjectPath, ['checkout', baseBranch]);
      await runGit(tankProjectPath, ['merge', '--ff-only', `origin/${baseBranch}`]);
    } catch (err: unknown) {
      // Non-fatal BY DESIGN: the checkout may hold uncommitted work that blocks a
      // fast-forward, and we never touch that. It used to be fatal in a subtler
      // way though — the task then silently branched from the stale local base.
      // resolveStartPoint() is what makes this survivable: the fetch above still
      // advanced `origin/<base>`, so the task starts from the merged code even
      // when the shared checkout itself can't move.
      const message = gitErrText(err);
      log(`Warning: failed to pull base branch (task will still start from origin/${baseBranch} if it is ahead): ${message}`);
    } finally {
      endMove?.();
    }
  }

  /**
   * The base branch this repo's worktrees should actually fork from.
   *
   * Normally the caller's `baseBranch`. But that value is a link-time snapshot
   * of the repo's default branch, and it can be wrong forever after: a repo
   * linked while still empty records GitHub's would-be default (`main`), then
   * the first push creates only other branches and GitHub silently makes one
   * of THOSE its default. A same-named stale local ref may still exist, so
   * resolveStartPoint would happily cut every worktree from it — silently
   * shipping old code (this is how a vanity-domain baseline preview served a
   * prototype with no start script and spun forever).
   *
   * So: when the configured base doesn't resolve to an EXACT ref on the
   * remote, ask the remote for its ACTUAL default branch (`ls-remote
   * --symref origin HEAD`), fetch it, and fork from that — UNLESS local
   * `<base>` carries commits that branch doesn't have, in which case local
   * wins so unpushed work is never silently dropped (see the divergence
   * guard below). Falls back to `baseBranch` whenever the remote is
   * unreachable, empty, or agrees with the configured base — preserving the
   * long-standing "local base is all we have" offline behavior.
   *
   * Two failure modes this deliberately guards against (both reproduced with
   * a real bare repo):
   *
   * 1. A branch deleted or renamed on the remote AFTER cloning leaves a STALE
   *    `refs/remotes/origin/<base>` tracking ref in place — a subsequent
   *    failed `git fetch origin <base>` does NOT prune it. Checking for that
   *    ref's mere LOCAL existence (the old approach) therefore never detects
   *    the deletion, and the fallback below never runs. So this asks the
   *    REMOTE directly (`ls-remote --heads origin refs/heads/<base>`) rather
   *    than trusting anything already on disk — and requires a line whose
   *    ref field is the EXACT `refs/heads/<base>`, never a bare non-empty
   *    result: `ls-remote`'s argument is a tail-matching PATTERN, so e.g.
   *    `heads/master` against a repo with only `master` still "matches".
   * 2. Rerouting to the remote's default branch can abandon LOCAL-ONLY
   *    commits sitting on the configured base (a RunHQ workspace's shared
   *    checkout may hold commits never pushed — previews/deploys run from
   *    it). So a reroute only happens when local `<base>` is absent or is a
   *    pure ANCESTOR of the remote's default branch (nothing to lose);
   *    otherwise local wins, exactly like {@link resolveStartPoint}'s own
   *    ahead/behind logic one level up.
   */
  private async resolveEffectiveBaseBranch(tankProjectPath: string, baseBranch: string): Promise<string> {
    const exists = async (ref: string) =>
      (await runGitExit(tankProjectPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).code === 0;

    let headsOut: string;
    try {
      headsOut = await runGit(tankProjectPath, ['ls-remote', '--heads', 'origin', `refs/heads/${baseBranch}`]);
    } catch {
      return baseBranch; // remote unreachable — the local base is all we have
    }
    const wantRef = `refs/heads/${baseBranch}`;
    const existsExactlyOnRemote = headsOut
      .split('\n')
      .map((line) => line.trim().split('\t')[1])
      .some((ref) => ref === wantRef);
    if (existsExactlyOnRemote) return baseBranch;

    let remoteHead: string | null = null;
    try {
      const out = await runGit(tankProjectPath, ['ls-remote', '--symref', 'origin', 'HEAD']);
      remoteHead = /^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m.exec(out)?.[1] ?? null;
    } catch {
      return baseBranch; // remote unreachable — the local base is all we have
    }
    if (!remoteHead || remoteHead === baseBranch) return baseBranch;

    try {
      await runGit(tankProjectPath, ['fetch', 'origin', remoteHead]);
    } catch (err: unknown) {
      log(`Could not fetch remote default branch ${remoteHead}: ${gitErrText(err)}`);
      return baseBranch;
    }
    if (!(await exists(`origin/${remoteHead}`))) return baseBranch;

    // Divergence guard (Finding 2): never silently drop local-only commits
    // sitting on the configured base. Only reroute when local `<base>` is
    // either absent or a pure ancestor of the remote's real default.
    if (await exists(baseBranch)) {
      const isAncestor = (
        await runGitExit(tankProjectPath, ['merge-base', '--is-ancestor', baseBranch, `origin/${remoteHead}`])
      ).code === 0;
      if (!isAncestor) {
        log(
          `Configured base branch '${baseBranch}' does not exist on origin, and local '${baseBranch}' has ` +
            `diverged from the remote's actual default branch '${remoteHead}' — starting this task from local ` +
            `'${baseBranch}' to preserve unpushed commits.`,
        );
        return baseBranch;
      }
    }

    log(
      `Configured base branch '${baseBranch}' does not exist on origin — ` +
        `using the remote's actual default branch '${remoteHead}' instead.`,
    );
    return remoteHead;
  }

  /**
   * The ref a new task branch should be cut from: the freshest commit that loses
   * nothing.
   *
   * - Local base merely BEHIND `origin/<base>` (an ancestor of it) → use
   *   `origin/<base>`. It contains every commit local has, plus what just merged.
   *   Branching from local here is pure loss: the agent re-implements landed work
   *   and its PR comes back conflicted, with nothing to show for it.
   * - Local base DIVERGED (carries commits origin doesn't have) → use local. In a
   *   RunHQ workspace the user may commit to the shared checkout without pushing
   *   (previews and deploys run from it), and `origin/<base>` would silently drop
   *   that work from every new task.
   * - No `origin/<base>` (never pushed / offline fetch failed) → use local; it's
   *   all we have.
   */
  private async resolveStartPoint(tankProjectPath: string, baseBranch: string): Promise<string> {
    const remoteRef = `origin/${baseBranch}`;
    const exists = async (ref: string) =>
      (await runGitExit(tankProjectPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).code === 0;
    if (!(await exists(remoteRef))) return baseBranch;
    if (!(await exists(baseBranch))) return remoteRef;

    // Exit 0 ⟺ local base is an ancestor of the remote tip ⟹ strictly behind (or
    // equal). Nothing local-only to preserve, so take the fresher ref.
    const isAncestor = (await runGitExit(tankProjectPath, ['merge-base', '--is-ancestor', baseBranch, remoteRef])).code === 0;
    if (!isAncestor) {
      // Diverged → keep the local-only commits.
      log(`Local ${baseBranch} has diverged from ${remoteRef} — starting this task from local ${baseBranch} to preserve unpushed commits.`);
      return baseBranch;
    }
    const [local, remote] = await Promise.all([
      runGit(tankProjectPath, ['rev-parse', baseBranch]),
      runGit(tankProjectPath, ['rev-parse', remoteRef]),
    ]);
    if (local.trim() !== remote.trim()) {
      log(`Local ${baseBranch} is behind ${remoteRef} (the shared checkout could not be fast-forwarded) — starting this task from ${remoteRef} so it does not build on stale code.`);
    }
    return remoteRef;
  }

  async cloneRepo(repoUrl: string, destPath: string, branch?: string): Promise<void> {
    if (await this.isGitRepo(destPath)) {
      log(`Repo already exists at ${destPath}, skipping clone`);
      return;
    }

    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });

    log(`Cloning ${repoUrl} to ${destPath}`);
    const args = ['clone'];
    if (branch) args.push('--branch', branch);
    args.push(repoUrl, destPath);
    // `cwd` is irrelevant for a clone into an absolute destPath, but runGit
    // requires one; the destination's parent exists (mkdir above).
    await runGit(path.dirname(destPath), args);
    log(`Clone complete`);
  }

  async isGitRepo(dirPath: string): Promise<boolean> {
    try {
      await runGit(dirPath, ['rev-parse', '--git-dir']);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Resolve the repo's trunk (base) branch for the checkout at `repoPath`, used
   * to compute each worktree's merged/ahead status. Mirrors
   * ProjectRepoService.resolveBaseBranch: prefer the caller's hint (the GitHub
   * default branch), then `origin/HEAD`, then `master`/`main` — returning the
   * first that actually exists. null when none resolve (e.g. an empty repo).
   */
  async resolveBaseBranch(repoPath: string, preferred: string | null): Promise<string | null> {
    const candidates: string[] = [];
    if (preferred) candidates.push(preferred);
    try {
      const stdout = await runGit(repoPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']);
      const head = stdout.trim();
      if (head) candidates.push(head.replace(/^origin\//, ''));
    } catch {
      // No origin/HEAD configured — fall through to the conventional names.
    }
    candidates.push('master', 'main');
    for (const candidate of candidates) {
      if (!candidate) continue;
      if (await this.refExists(repoPath, candidate)) return candidate;
    }
    return null;
  }

  /**
   * The ref a branch's divergence from `baseBranch` is MEASURED against:
   * `origin/<base>` when the remote-tracking ref exists, else the local base,
   * else null (neither resolves). Mirrors ProjectRepoService.baseMeasureRef and
   * exists for the same reason: every merged/ahead answer here is a question
   * about what GitHub holds, and the workspace's LOCAL base is only a mirror that
   * can lag origin (its post-merge fast-forward is refused on a dirty checkout).
   * Measured against a lagging local base, a branch whose PR already merged
   * keeps reading as unmerged work.
   */
  async baseMeasureRef(repoPath: string, baseBranch: string): Promise<string | null> {
    const originBase = `origin/${baseBranch}`;
    if (await this.refExists(repoPath, originBase)) return originBase;
    return (await this.refExists(repoPath, baseBranch)) ? baseBranch : null;
  }

  private async refExists(repoPath: string, ref: string): Promise<boolean> {
    try {
      await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Disk actually attributable to this worktree, in bytes: the summed apparent
   * size of files with a hard-link count of 1 (i.e. unique to this worktree).
   *
   * We deliberately do NOT use `du -sb <worktree>`. pnpm hard-links every
   * installed package from a single shared global store, so an installed
   * worktree's `node_modules` are hard links (nlink >= 2) into that store, not
   * private copies. Measuring each worktree in isolation with `du` re-counts
   * the full size of those shared files for every worktree that references
   * them, overstating each by ~30x (a source-only tree is ~27 MB; the same tree
   * after `pnpm install` reports ~960 MB, of which ~1 GB is shared store links).
   * That also makes the number actively misleading: deleting a worktree only
   * frees files with no other link — the store keeps its copy of every
   * hard-linked package — so the reported ~960 MB reclaims only ~30 MB.
   *
   * Counting only nlink==1 files yields exactly the disk that deleting this
   * worktree would free: its own checked-out source, build outputs, and caches,
   * with shared store-backed dependencies excluded. `find` prints readable
   * files' sizes to stdout even when it exits non-zero on an unreadable subpath,
   * so we sum stdout even on failure. null only when there's no parseable output.
   */
  async diskUsageBytes(worktreePath: string): Promise<number | null> {
    const sumSizes = (out: string): number => {
      let total = 0;
      for (const line of out.split('\n')) {
        const n = parseInt(line, 10);
        if (Number.isFinite(n)) total += n;
      }
      return total;
    };
    // One line per unique file; output is bounded by the count of nlink==1
    // files (source/build/cache), never the full hard-linked node_modules, but
    // raise maxBuffer well above the 1 MB default as a safety margin.
    const findArgs = [worktreePath, '-type', 'f', '-links', '1', '-printf', '%s\n'];
    // Lowest scheduling priority: the walk enumerates every file in the
    // checkout and, four-wide, saturates a small machine's cores. Under
    // `nice -n 19` it only consumes CPU nothing else wants, so the server
    // (and the user's interactive requests) always win the contention.
    const attempts: Array<[string, string[]]> = [
      ['nice', ['-n', '19', 'find', ...findArgs]],
      ['find', findArgs], // fallback for an image without coreutils' nice
    ];
    for (const [cmd, args] of attempts) {
      try {
        const { stdout } = await execFileAsync(cmd, args, { maxBuffer: 128 * 1024 * 1024 });
        return sumSizes(stdout);
      } catch (err: unknown) {
        if (cmd === 'nice' && (err as { code?: string })?.code === 'ENOENT') continue;
        const stdout = (err as { stdout?: string })?.stdout;
        if (typeof stdout === 'string' && stdout.trim()) return sumSizes(stdout);
        return null;
      }
    }
    return null;
  }

  /**
   * When the worktree was created (ms epoch). A linked worktree's `.git` pointer
   * file is written once at `git worktree add` and never rewritten, so its
   * birth/ctime is the worktree's creation time. Prefer birthtime, fall back to
   * ctime (always set, even where the FS doesn't report birthtime). null when the
   * pointer can't be stat'd.
   */
  async createdAtMs(worktreePath: string): Promise<number | null> {
    try {
      const st = await fs.promises.stat(path.join(worktreePath, '.git'));
      const ms = st.birthtimeMs || st.ctimeMs || st.mtimeMs;
      return Number.isFinite(ms) && ms > 0 ? Math.round(ms) : null;
    } catch {
      return null;
    }
  }

  /**
   * Commit times (ms epoch) for a batch of SHAs, resolved in ONE git process
   * against the shared object store. Replaces a `git log -1` per worktree in
   * the /repo/worktrees enrichment: worktrees share their repo's objects, so
   * their HEAD commits are all readable from the main checkout. Unknown SHAs
   * (e.g. gc'd after a stale porcelain read) are simply absent from the map.
   */
  async commitTimesMs(tankProjectPath: string, shas: string[]): Promise<Map<string, number>> {
    const unique = [...new Set(shas)].filter((s) => /^[0-9a-f]{4,40}$/i.test(s));
    const times = new Map<string, number>();
    if (unique.length === 0) return times;
    let stdout: string;
    try {
      // --no-walk: report exactly these commits, no ancestry traversal;
      // --ignore-missing: skip unknown SHAs instead of failing the whole batch.
      stdout = await runGit(tankProjectPath, [
        'log', '--no-walk=unsorted', '--ignore-missing', '--format=%H %ct', ...unique,
      ]);
    } catch {
      return times; // unreadable repo — enrichment is best-effort
    }
    for (const line of stdout.split('\n')) {
      const [sha, sec] = line.trim().split(/\s+/);
      const n = parseInt(sec ?? '', 10);
      if (sha && Number.isFinite(n) && n > 0) times.set(sha, n * 1000);
    }
    return times;
  }

  /**
   * Resolve a ref to its commit SHA in the checkout at `repoPath` (the main
   * checkout or a linked worktree — they share refs); null when the ref
   * doesn't exist. WorktreeMetricsService keys its divergence memo by the
   * base tip and the worktree head resolved this way.
   */
  async resolveCommit(repoPath: string, ref: string): Promise<string | null> {
    try {
      const out = await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
      const sha = out.trim();
      return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
    } catch {
      return null;
    }
  }

  /**
   * How far the worktree's current branch (HEAD) has diverged from `baseBranch`,
   * and whether it's already merged. Same two-case rule as the branch summary —
   * see {@link ProjectRepoService.landingSignals}, which owns the reasoning:
   *
   *  - `ahead > 0` → patch-id equivalence (`--cherry-pick --right-only` counting
   *    branch-side commits with no equivalent on base; zero ⟺ fully merged), so
   *    a squash/rebase merge still reads as merged.
   *  - `ahead === 0` → nothing here that base doesn't have, which is a branch
   *    that LANDED (a merge commit on base brought it in — the commonest case of
   *    all) or one that never diverged. {@link landedInBase} tells them apart;
   *    reporting both as unmerged left every merge-commit land with no status at
   *    all in the worktrees list.
   *
   * Both fields are null when the base ref isn't reachable.
   */
  async baseDivergence(
    worktreePath: string,
    baseBranch: string,
  ): Promise<{ aheadOfBase: number | null; mergedIntoBase: boolean | null }> {
    try {
      const stdout = await runGit(worktreePath, ['rev-list', '--count', `${baseBranch}..HEAD`]);
      const ahead = parseInt(stdout.trim(), 10);
      const aheadOfBase = Number.isFinite(ahead) ? ahead : null;

      if (aheadOfBase === null) return { aheadOfBase: null, mergedIntoBase: null };
      if (aheadOfBase === 0) {
        return { aheadOfBase: 0, mergedIntoBase: await this.landedInBase(worktreePath, baseBranch) };
      }

      const unmergedOut = await runGit(
        worktreePath,
        ['rev-list', '--count', '--right-only', '--cherry-pick', `${baseBranch}...HEAD`],
      );
      const unmerged = parseInt(unmergedOut.trim(), 10);
      const mergedIntoBase = Number.isFinite(unmerged) ? unmerged === 0 : null;
      return { aheadOfBase, mergedIntoBase };
    } catch {
      // Base ref not present in this worktree (e.g. unrelated history) — unknown.
      return { aheadOfBase: null, mergedIntoBase: null };
    }
  }

  /**
   * Did base take this branch IN? Asked only of a 0-ahead branch, where the
   * commit count alone cannot tell a landed branch from one that never
   * diverged — both have nothing base is missing.
   *
   * `--ancestry-path HEAD..<base>` walks the base commits that have HEAD as an
   * ancestor; the OLDEST of them (the log is newest-first) is the one that first
   * incorporated this branch. It really brought the branch in — rather than
   * being ordinary base history that happens to descend from it — iff HEAD is
   * NOT already an ancestor of its first parent, i.e. it arrived via a merge's
   * second parent. Same test as `ProjectRepoService.landingSignals`, which is
   * where this reasoning is written out in full.
   */
  private async landedInBase(worktreePath: string, baseBranch: string): Promise<boolean> {
    const walked = (await runGit(worktreePath, ['log', '--ancestry-path', '--format=%H', `HEAD..${baseBranch}`]))
      .split('\n').map((l) => l.trim()).filter(Boolean);
    const oldestLanding = walked[walked.length - 1];
    if (!oldestLanding) return false;
    return (await runGitExit(worktreePath, ['merge-base', '--is-ancestor', 'HEAD', `${oldestLanding}^`])).code !== 0;
  }

  /**
   * Count how many commits HEAD is ahead of a specific base branch.
   * Uses `git rev-list --count <baseBranch>..HEAD` (not @{upstream}) so the
   * result is always 0 on a freshly-created branch and non-zero only when
   * real commits have been made — independent of whether the branch has been
   * pushed and configured with an upstream.
   */
  async countAheadOfBase(worktreePath: string, baseBranch: string): Promise<number> {
    const stdout = await runGit(worktreePath, ['rev-list', '--count', `${baseBranch}..HEAD`]);
    return parseInt(stdout.trim(), 10) || 0;
  }

  /**
   * Push the worktree's current branch to origin, setting upstream — the exact
   * `git push -u origin HEAD` the autonomous coder runs at the end of a task,
   * exposed so the user can trigger it from the UI when the agent paused before
   * its own push. Relies on the remote auth already configured in the worktree
   * (the same credential the agent's push uses). Throws on failure so the caller
   * can surface the real git error.
   */
  async push(worktreePath: string): Promise<void> {
    await runGit(worktreePath, ['push', '-u', 'origin', 'HEAD']);
  }

  /**
   * Push a job's branch to origin on the job's behalf, as the server — for a job
   * that holds no git credential of its own (a customer ticket's job:
   * `gitCredential.ts` refuses it one, so its own `git push` cannot land).
   *
   * Exactly `refs/heads/<branch>` to the same-named remote branch: never `HEAD`
   * (whatever the job left checked out — the base branch, say — is not what the
   * server publishes), never forced (a remote branch that moved underneath is a
   * failure to report, not history to overwrite). Hooks never run (host git
   * policy). A branch with nothing over base is not pushed: there is no work to
   * open a pull request for.
   */
  async pushJobBranch(worktreePath: string, branch: string, baseBranch: string | null): Promise<'pushed' | 'empty'> {
    // A ref name, never an option or a refspec (`--force`, `a:b`) smuggled through the branch field.
    await runGit(worktreePath, ['check-ref-format', '--branch', branch]);
    const ref = `refs/heads/${branch}`;
    if (!(await this.refExists(worktreePath, ref))) throw new GitError(`git push ${branch} failed`, `The branch ${branch} does not exist in this worktree.`);
    const baseRef = baseBranch ? await this.baseMeasureRef(worktreePath, baseBranch) : null;
    if (baseRef) {
      const ahead = parseInt((await runGit(worktreePath, ['rev-list', '--count', ref, `^${baseRef}`])).trim(), 10) || 0;
      if (ahead === 0) return 'empty';
    }
    await runGit(worktreePath, ['push', '-u', 'origin', `${ref}:${ref}`], { timeoutMs: 120_000 });
    return 'pushed';
  }

  /**
   * Classify whether the worktree branch's work is ready to become a pull
   * request, measured from local git. Base divergence is counted against
   * `origin/<baseBranch>` when that ref exists (what the remote base actually
   * holds), else the local `<baseBranch>` — never `@{upstream}`, which is absent
   * on a branch the agent hasn't pushed yet. See {@link BranchWorkState} for the
   * classification meanings. `baseBranch` should be the resolved default branch;
   * when null (no base resolvable) divergence is treated as 0.
   */
  async getBranchWorkState(
    worktreePath: string,
    baseBranch: string | null,
  ): Promise<BranchWorkState> {
    const branchOut = await runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const branch = branchOut.trim();

    // `--untracked-files=normal` overrides a repo's `status.showUntrackedFiles=no`:
    // this count feeds safety decisions (PR preflight, worktree cleanup), and a
    // config must not be able to hide real files from them.
    const statusOut = await runGit(worktreePath, ['status', '--porcelain', '--untracked-files=normal']);
    const uncommittedFiles = statusOut.split('\n').filter((l) => l.trim().length > 0).length;

    // Measured against origin/<base> (see {@link baseMeasureRef}) so "ahead of
    // base" reflects what the branch adds over the base GitHub opens the PR against
    // — and past the local base too, whose unpushed commits a branch cut from it
    // carries without their being its work (`ProjectRepoService.ownWorkLocalBase`,
    // which the job header's `ahead` is held to).
    let aheadOfBase = 0;
    if (baseBranch) {
      const baseRef = await this.baseMeasureRef(worktreePath, baseBranch);
      if (baseRef) {
        const localBase = `refs/heads/${baseBranch}`;
        const alsoPast = baseRef !== baseBranch && (await this.refExists(worktreePath, localBase)) ? [`^${localBase}`] : [];
        const stdout = await runGit(worktreePath, ['rev-list', '--count', 'HEAD', `^${baseRef}`, ...alsoPast]);
        aheadOfBase = parseInt(stdout.trim(), 10) || 0;
      }
    }

    // Is the remote branch present and already holding HEAD? (nothing to push)
    let pushedUpToDate = false;
    if (await this.refExists(worktreePath, `origin/${branch}`)) {
      try {
        const stdout = await runGit(worktreePath, ['rev-list', '--count', `origin/${branch}..HEAD`]);
        pushedUpToDate = (parseInt(stdout.trim(), 10) || 0) === 0;
      } catch {
        pushedUpToDate = false;
      }
    }

    // What stands between this branch and a pull request? A PR is made of the
    // commits the REMOTE holds, so "the remote already has commits over base"
    // wins over a dirty tree: a branch the agent finished and pushed is PR-able
    // right now even while the worktree holds incidental edits (runtime lock
    // files, agent scratch, editor artifacts). Only when the remote does NOT
    // already have PR-able commits does dirt block the PR — there the working
    // tree is (part of) the work, and it must be committed and pushed first.
    const classification: BranchWorkState['classification'] =
      aheadOfBase > 0 && pushedUpToDate ? 'pushed'
        : uncommittedFiles > 0 ? 'uncommitted'
          : aheadOfBase === 0 ? 'empty'
            : 'unpushed';

    return { branch, uncommittedFiles, aheadOfBase, pushedUpToDate, classification };
  }

  /**
   * How much NEW work this worktree holds beyond the point its branch last
   * published — see {@link ResumedRoundWork} for why the anchor is
   * `origin/<branch>` (falling back to `HEAD`) rather than the base branch.
   *
   * Three sources are summed, because a round of work shows up in all three
   * and reading only one of them misses whole shapes of work:
   *   - commits made since the anchor (the agent committed but hasn't pushed),
   *   - the diff between the anchor and the WORKING TREE (`git diff <sha>`,
   *     which spans both those commits and the uncommitted edits on top),
   *   - untracked files, which no diff against a commit can see — an agent
   *     that adds one new module and nothing else has changed nothing at all
   *     as far as `git diff` is concerned.
   *
   * Coder-runtime state is excluded throughout (see `coderRuntimePaths.ts`):
   * the harness rewrites its own lock files as a session runs, and that must
   * never read as work.
   */
  async getResumedRoundWork(worktreePath: string): Promise<ResumedRoundWork> {
    const branch = (await runGit(worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();

    // The last tip the remote received for THIS branch is what the previous
    // round shipped. With no remote branch (never pushed) there is no published
    // round to measure against, so HEAD anchors to itself and only uncommitted
    // and untracked work counts.
    //
    // A detached HEAD reports the branch as the literal "HEAD", and a clone
    // usually HAS an `origin/HEAD` (a symbolic ref to the default branch) — so
    // resolving it would silently anchor on the base and read the branch's
    // whole history as new work. Detached means there is no published branch
    // to compare with; say so.
    const remoteBranch = `origin/${branch}`;
    const anchorRef = branch !== 'HEAD' && (await this.refExists(worktreePath, remoteBranch))
      ? remoteBranch
      : 'HEAD';
    const anchorSha = (await runGit(worktreePath, ['rev-parse', anchorRef])).trim();

    const commitsAhead = parseInt(
      (await runGit(worktreePath, ['rev-list', '--count', `${anchorSha}..HEAD`])).trim(),
      10,
    ) || 0;

    // `--no-renames` keeps every numstat line a single path, so the parse below
    // never has to understand git's `old => new` rename syntax.
    const numstat = await runGit(worktreePath, ['diff', '--numstat', '--no-renames', anchorSha]);
    let changedFiles = 0;
    let changedLines = 0;
    for (const line of numstat.split('\n')) {
      if (!line.trim()) continue;
      const [added, removed, ...rest] = line.split('\t');
      const file = rest.join('\t');
      if (!file || isCoderRuntimeState(file)) continue;
      changedFiles += 1;
      // git writes '-' for both counts on a binary file; it cannot count lines
      // there and neither can we.
      changedLines += (parseInt(added, 10) || 0) + (parseInt(removed, 10) || 0);
    }

    // `--untracked-files=all` lists files rather than collapsing a new
    // directory to one entry, and it overrides a repo's
    // `status.showUntrackedFiles=no` — a config must not hide real work from a
    // decision about the ticket's status. Ignored paths stay ignored.
    const untracked = await runGit(worktreePath, ['status', '--porcelain', '--untracked-files=all']);
    for (const line of untracked.split('\n')) {
      if (!line.startsWith('?? ')) continue;
      const file = unquoteGitPath(line.slice(3));
      if (!file || isCoderRuntimeState(file)) continue;
      changedFiles += 1;
      changedLines += countAddedLines(path.join(worktreePath, file));
    }

    return { branch, anchorSha, commitsAhead, changedFiles, changedLines };
  }
}

/** Largest prefix of an untracked file read to count its lines (see {@link countAddedLines}). */
const UNTRACKED_SCAN_BYTES = 1024 * 1024;

/**
 * Lines a brand-new untracked file would add, counted the way git counts them:
 * a file holding a NUL byte is binary and contributes none.
 *
 * Only the first megabyte is read. Anything larger is already past every
 * threshold a caller compares this against, so reading the rest could only
 * confirm what the prefix has already established — while an agent's stray
 * multi-gigabyte artifact would otherwise be pulled into memory.
 */
function countAddedLines(absPath: string): number {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile()) return 0;
    const size = Math.min(stat.size, UNTRACKED_SCAN_BYTES);
    if (size === 0) return 0;
    const buf = Buffer.allocUnsafe(size);
    fd = fs.openSync(absPath, 'r');
    const read = fs.readSync(fd, buf, 0, size, 0);
    const window = buf.subarray(0, read);
    if (window.includes(0)) return 0;
    let lines = 0;
    for (const byte of window) if (byte === 0x0a) lines += 1;
    // A final line with no trailing newline still counts, exactly as git's
    // "\ No newline at end of file" diff does.
    return read > 0 && window[read - 1] !== 0x0a ? lines + 1 : lines;
  } catch {
    // A file that vanished between `git status` and this read (the agent is
    // still working) simply contributes nothing.
    return 0;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* already gone */ } }
  }
}

/**
 * Decode a path as `git status --porcelain` prints it. Paths with unusual bytes
 * come back C-quoted (`"src/caf\303\251.ts"`); everything else is literal.
 */
function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed;
  const body = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') { bytes.push(...Buffer.from(body[i], 'utf8')); continue; }
    const next = body[++i];
    const escapes: Record<string, number> = { n: 0x0a, t: 0x09, r: 0x0d, '"': 0x22, '\\': 0x5c };
    if (next in escapes) { bytes.push(escapes[next]); continue; }
    if (next >= '0' && next <= '7') {
      bytes.push(parseInt(body.slice(i, i + 3), 8));
      i += 2;
      continue;
    }
    bytes.push(...Buffer.from(next, 'utf8'));
  }
  return Buffer.from(bytes).toString('utf8');
}
