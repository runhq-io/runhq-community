/**
 * What of the repository is a private browser job's (services/privacy/JobPrivacy.ts): its branches, the pull requests
 * whose head is one of them, and the commits only those branches hold. The one rule every repo- and GitHub-keyed read
 * or act asks (`/projects/:id/repo/*`, `/projects/:id/github/pulls/*`, the assistant's git tools):
 *
 * - A BRANCH is private when a private job holds or ever held it (`JobPrivacy.privateJobsOnBranch`, durable, which
 *   also covers a branch the job published with `publishPrivateBranch`) or a private job is on it now. Reading it
 *   needs `canSee` on every such job (its member; the team when shared), acting on it `canAct` (its member alone).
 * - A PULL REQUEST is its head branch's.
 * - A COMMIT (any ref expression: a sha, `branch~2`, a tag) is resolved once, peeled to a commit, and readable when
 *   some branch or tag containing it is readable: once merged into the base, it is the team's. A commit only private
 *   branches contain, or none (a dangling one), and anything that is not a commit at all (a tree or blob id,
 *   `<rev>:<path>`) are refused while any job is private: what cannot be told apart is not shown. The read then uses
 *   the resolved sha, never the caller's expression (`readable`).
 *
 * Remote branch names are matched without their remote (`origin/x` is `x`).
 */
import type { JobActAttempt } from '../privacy/JobPrivacy.js';

export interface RepoPrivacySource {
  hasPrivateJobs(): boolean;
  privateJobsOnBranch(branch: string | null | undefined): string[];
  canSee(userId: string | null | undefined, jobId: string): boolean;
  canAct(userId: string | null | undefined, jobId: string, attempt?: JobActAttempt): boolean;
  /** The member a job belongs to, or null when it is the team's. */
  holderOfJob(jobId: string | null | undefined): string | null;
}

export interface RepoPrivacyDeps {
  privacy?: RepoPrivacySource | null;
  /** The jobs on a branch now (every one: `JobService.listByGitBranch`). */
  jobsOnBranch?: (branch: string) => string[];
  /** A ref expression peeled to its commit, and the branches and tags containing it (`ProjectRepoService.resolveCommitRefs`). */
  resolveCommitRefs?: (projectId: string, ref: string) => Promise<{ sha: string; refs: string[] } | null>;
  /** The full ref git resolves a name to (`ProjectRepoService.resolveRefName`), or null when it names no ref. */
  resolveRefName?: (projectId: string, name: string) => Promise<string | null>;
}

export type RepoNeed = 'read' | 'act';

export const REPO_PRIVATE_MESSAGE = 'This belongs to a teammate’s private browser job, so only they can see it.';

/**
 * `refs/heads/x`, `heads/x`, `refs/remotes/origin/x`, `remotes/origin/x`, `origin/x` → `x`: every spelling git reads
 * as a branch. Names only: what git actually resolves a name to is decided by `branchReadable`, on the full ref.
 */
export function bareBranch(name: string): string {
  let b = name.trim();
  if (b.startsWith('refs/')) b = b.slice('refs/'.length);
  if (b.startsWith('heads/')) return b.slice('heads/'.length);
  if (b.startsWith('remotes/')) b = b.slice('remotes/'.length);
  else if (!b.startsWith('origin/')) return b;
  const slash = b.indexOf('/');
  return slash >= 0 ? b.slice(slash + 1) : b;
}

export class RepoPrivacy {
  constructor(private readonly deps: RepoPrivacyDeps) {}

  private active(): boolean {
    return !!this.deps.privacy?.hasPrivateJobs();
  }

  /** The private jobs a branch is (or was) held by. */
  privateJobsOf(branch: string | null | undefined): string[] {
    const privacy = this.deps.privacy;
    if (!branch || !privacy || !privacy.hasPrivateJobs()) return [];
    const name = bareBranch(branch);
    const jobs = new Set(privacy.privateJobsOnBranch(name));
    for (const id of this.deps.jobsOnBranch?.(name) ?? []) {
      if (privacy.holderOfJob(id) !== null) jobs.add(id);
    }
    return [...jobs];
  }

  /** May `userId` read (or act on) `branch`? Always, for a branch no private job holds or held. */
  mayBranch(userId: string | null | undefined, branch: string | null | undefined, need: RepoNeed): boolean {
    const privacy = this.deps.privacy;
    if (!privacy) return true;
    return this.privateJobsOf(branch).every((id) => (need === 'read' ? privacy.canSee(userId, id) : privacy.canAct(userId, id, 'act')));
  }

  /**
   * The items whose branch `userId` may read. While any job is private, an item whose branch is unknown (a pull
   * request or audit without a head) is left out: what cannot be told apart is not shown.
   */
  filterBranches<T>(userId: string | null | undefined, items: T[], branchOf: (item: T) => string | null | undefined): T[] {
    if (!this.active()) return items;
    return items.filter((item) => {
      const branch = branchOf(item);
      return !!branch && this.mayBranch(userId, branch, 'read');
    });
  }

  /**
   * May `userId` read (or act on) what git reads `name` as? While any job is private, by the name as given AND by the
   * full ref git resolves it to (`heads/x` is `refs/heads/x`), so no spelling reaches a private branch. A name that is
   * no branch (a sha, an expression) is decided as a commit (`readable`). Fails closed when it cannot be resolved.
   */
  async branchReadable(projectId: string, userId: string | null | undefined, name: string, need: RepoNeed): Promise<boolean> {
    if (!this.active()) return true;
    if (!this.mayBranch(userId, name, need)) return false;
    if (!this.deps.resolveRefName) return false;
    const full = await this.deps.resolveRefName(projectId, name).catch(() => undefined);
    if (full === undefined) return false;
    if (full && (full.startsWith('refs/heads/') || full.startsWith('refs/remotes/'))) return this.mayBranch(userId, full, need);
    if (full && full.startsWith('refs/tags/')) return (await this.readable(projectId, userId, full)).ok;
    // Not a ref at all: whatever commit it names must be readable.
    return need === 'read' ? (await this.readable(projectId, userId, name)).ok : false;
  }

  /**
   * What `ref` (a branch, a sha, any ref expression) may be read AS, for `userId`: while any job is private, the
   * expression is resolved ONCE, peeled to a commit, and readable only when some branch or tag containing that commit
   * is (a private branch named outright is decided by name first). The caller reads `ref` from the answer — that
   * canonical commit sha — never its own expression, so nothing git would resolve differently at read time (a tree
   * or blob id, `<rev>:<path>`) gets through. Anything that does not peel to a commit is refused (fails closed).
   * No private job at all: the expression is returned as given.
   */
  async readable(projectId: string, userId: string | null | undefined, ref: string): Promise<{ ok: true; ref: string } | { ok: false }> {
    if (!this.active()) return { ok: true, ref };
    if (!this.mayBranch(userId, ref, 'read')) return { ok: false };
    if (!this.deps.resolveCommitRefs) return { ok: false };
    const resolved = await this.deps.resolveCommitRefs(projectId, ref).catch(() => null);
    if (!resolved) return { ok: false };
    const visible = resolved.refs.some((name) => name.startsWith('tag:') || this.mayBranch(userId, name, 'read'));
    return visible ? { ok: true, ref: resolved.sha } : { ok: false };
  }
}
