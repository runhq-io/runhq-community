import fs from 'node:fs';
import path from 'node:path';
import type { RepoStatus, RepoCommit, RepoBranches, RepoBranchInfo, RepoBranchSummary, RepoBranchStatus, RepoBranchStatuses, RepoCommitStats, RepoCommitDiff, RepoFileStat, RepoTree, RepoTreeEntry, RepoPaths, RepoBlob, BaseBranchSyncResult } from '@runhq/server-protocol';
import type { ProjectGithubLink } from '@runhq/server-protocol';
import { runGit, runGitExit, runGitBytes, GitError } from '../git/gitExec.js';
import { KeyedSerialQueue } from '../../utils/keyedSerialQueue.js';
import { authedHttpsUrl, parseRemote, isGithubHost } from '../git/cloneUrl.js';
import { resolveSshHostname } from '../git/sshConfig.js';
import type { GitHubCredentials } from '../../edition/contracts.js';

/** What linking needs from GitHub: a git credential, and (cloud only) the link mirror. */
export type RepoLinkGithub = Pick<GitHubCredentials, 'tokenFor' | 'syncProjectRepo' | 'removeProjectRepo'>;

/**
 * Resolves an SSH host alias to its real hostname (via the machine's SSH
 * config). Injectable so the GitHub-origin detection can be tested without a
 * real `~/.ssh/config`. Defaults to {@link resolveSshHostname}.
 */
export type SshHostResolver = (host: string) => Promise<string | null>;

/** A byte-preserving (latin1) path → the string a human should read. Invalid
 *  UTF-8 becomes U+FFFD here and ONLY here: display is the one place lossy is
 *  acceptable, because nothing downstream touches the filesystem with it. */
export function displayPath(latin1: string): string {
  return Buffer.from(latin1, 'latin1').toString('utf8');
}

/**
 * Make git's stderr safe to show a user AND to hand an AI coder as context.
 *
 * The text quotes repository content (branch names, file paths) that the repo's
 * authors control, and it ends up inside a work order for an agent with shell
 * access. So: strip control characters (which can forge log/prompt structure),
 * collapse whitespace, and cap the length — an unbounded blob would bloat the
 * persisted message and the agent's token bill for no benefit.
 */
export function sanitizeGitError(stderr: string, maxLen = 300): string {
  // eslint-disable-next-line no-control-regex
  const flat = stderr.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  return `${flat.slice(0, maxLen - 1)}…`;
}

/** A project must have an on-disk folder before any repo operation. */
export class RepoNoFolderError extends Error {
  constructor(projectId: string) {
    super(`Project ${projectId} has no folder.`);
    this.name = 'RepoNoFolderError';
  }
}

/**
 * A code-browsing request that is the CALLER's fault rather than a git fault:
 * a malformed ref or path, a ref this checkout doesn't have, a path that isn't
 * a file. Carries a code so the route can answer 400/404 instead of a blanket
 * 500, and so the client can say which of those happened.
 */
export type RepoRefErrorCode =
  | 'invalid_ref'
  | 'invalid_path'
  | 'unknown_ref'
  | 'not_found'
  | 'is_directory';

export class RepoRefError extends Error {
  constructor(public code: RepoRefErrorCode, message: string) {
    super(message);
    this.name = 'RepoRefError';
  }
}

/** Throwaway remote holding the token-bearing URL for the length of a publish. */
const PUBLISH_REMOTE = 'runhq-publish';

export type RepoLinkErrorCode =
  | 'same_repo_exists'
  | 'folder_not_empty'
  | 'folder_empty'
  | 'already_git'
  | 'different_repo'
  | 'not_github_origin'
  | 'not_repo_root'
  | 'no_commits'
  | 'unrelated_history'
  | 'push_failed';

export class RepoLinkError extends Error {
  constructor(
    public code: RepoLinkErrorCode,
    message: string,
    public details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'RepoLinkError';
  }
}

/** Structural slice of ProjectService used here. */
export interface ProjectFolderLookup {
  get(id: string): {
    startingFolder?: string | null;
    name?: string;
    /** @see ProjectRepoService.syncLinkToCloud — travels up with the repo link. */
    baseBranchOverride?: string | null;
    github?: { installationId?: number; repoOwner?: string; repoName?: string } | null;
  } | null | undefined;
}

export interface ProjectLinkStore {
  setGithubLink(id: string, link: ProjectGithubLink): void;
  clearGithubLink(id: string): void;
}

/** Common arguments for cloning/adopting/replacing a GitHub repo into a folder. */
export interface LinkRepoOpts {
  installationId: number;
  owner: string;
  repo: string;
  cloneUrl: string;
  defaultBranch: string;
  linkedByUserId: string | null;
  /** Whose work auto-merge starts out merging on this fresh link (see ProjectLinkStore.setGithubLink). */
  autoMergeUserIds?: string[];
}

// ASCII field/record separators — chosen because they cannot occur in commit
// metadata, so parsing is unambiguous regardless of commit message content.
const FIELD = '\x1f';
const RECORD = '\x1e';
const LOG_FORMAT = ['%H', '%h', '%an', '%ae', '%cn', '%ce', '%at', '%P', '%s'].join(FIELD) + RECORD;

// `git log --shortstat` summary line, e.g. " 3 files changed, 9 insertions(+), 2 deletions(-)".
// Insertion/deletion segments are each optional (add-only / delete-only commits).
const SHORTSTAT = /^\s*(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?\s*$/;

/** First `--shortstat`-shaped line in `out`, parsed into change stats. */
function parseShortstat(out: string): RepoCommitStats | null {
  for (const line of out.split('\n')) {
    const m = line.match(SHORTSTAT);
    if (m) return { filesChanged: Number(m[1]), additions: Number(m[2] ?? 0), deletions: Number(m[3] ?? 0) };
  }
  return null;
}

/** Trimmed, de-duplicated non-empty lines of `out`, preserving first-seen order. */
function uniqueLines(out: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const line of out.split('\n')) {
    const t = line.trim();
    if (t && !seen.has(t)) { seen.add(t); result.push(t); }
  }
  return result;
}

/** Attempts (including the first) a base-branch mirror re-sync gets before giving up. */
const CLOUD_RESYNC_ATTEMPTS = 3;
/** Linear backoff between those attempts. */
const CLOUD_RESYNC_BACKOFF_MS = 300;

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** How many branches a single bulk status request may name. */
const BRANCH_STATUS_MAX_BRANCHES = 200;
/** Git subprocesses to keep in flight while computing a bulk status request. */
const BRANCH_STATUS_CONCURRENCY = 4;
/**
 * Run `fn` over `branches`, {@link BRANCH_STATUS_CONCURRENCY} at a time — N
 * branches must never mean N concurrent git processes. A git failure on one
 * branch (a ref deleted mid-flight) files it under `unknown` instead of
 * sinking the batch.
 */
async function forEachBranchBounded(branches: string[], fn: (branch: string) => Promise<void>, unknown: string[]): Promise<void> {
  const queue = [...branches];
  const workers = Array.from({ length: Math.min(BRANCH_STATUS_CONCURRENCY, queue.length) }, async () => {
    for (let branch = queue.shift(); branch !== undefined; branch = queue.shift()) {
      try {
        await fn(branch);
      } catch (err) {
        if (err instanceof GitError) unknown.push(branch);
        else throw err;
      }
    }
  });
  await Promise.all(workers);
}
/** Cache entries retained (keyed per project+branch, so ~one per live branch). */
const BRANCH_STATUS_CACHE_MAX = 500;

/**
 * A cached lean status plus the exact ref SHAs it was computed from. A status is
 * a pure function of (branch tip, base tip, conflict-base tip), so an entry stays
 * valid until one of those refs actually moves — which is what lets a poll or a
 * warm sweep cost one `rev-parse` per branch instead of a fistful of git diffs.
 */
interface CachedBranchStatus {
  sig: string;
  status: RepoBranchStatus;
  /** Whether the (expensive) `merge-tree` conflict probe was run for this sig. */
  conflictsComputed: boolean;
}

/**
 * Every ref of a repo, read in ONE `git for-each-ref`: full refname → commit
 * SHA (annotated tags peeled), plus where `origin/HEAD` points. A bulk status
 * request resolves all of its branches and its base against this instead of
 * running one `rev-parse` per name — measured on the dogfood workspace, that was
 * 43 git processes and ~1.6 s per 33-branch poll even when every branch was
 * cached, and the client polls every 15 s per tab.
 */
interface RefSnapshot {
  sha: Map<string, string>;
  /** Short name of the remote's default branch (`origin/HEAD` → `main`), if configured. */
  originHead: string | null;
}

/**
 * Resolve a user-facing name the way `git rev-parse` does for refs (the
 * gitrevisions lookup order), against a snapshot. A full/abbreviated SHA is
 * not a ref and is left for the caller to decide about.
 */
function resolveInSnapshot(snapshot: RefSnapshot, name: string): string | null {
  const { sha } = snapshot;
  for (const candidate of [name, `refs/${name}`, `refs/tags/${name}`, `refs/heads/${name}`, `refs/remotes/${name}`, `refs/remotes/${name}/HEAD`]) {
    const hit = sha.get(candidate);
    if (hit) return hit;
  }
  return null;
}

/**
 * The rev-list arguments naming a branch's OWN commits: those neither the base
 * it is measured against nor the local base it may have been cut from holds
 * (see `ProjectRepoService.ownWorkLocalBase`).
 */
function ownWorkRange(branch: string, baseRef: string, localBase: string | null): string[] {
  return localBase ? [branch, `^${baseRef}`, `^${localBase}`] : [`${baseRef}..${branch}`];
}

/** Ceiling on the base sync's `git fetch origin` — a stalled transport must not pin the queue. */
const BASE_SYNC_FETCH_TIMEOUT_MS = 120_000;
/** Attempts at a base sync that keeps hitting another git process's lock (see `syncBaseAfterMerge`). */
const BASE_SYNC_LOCK_ATTEMPTS = 3;
/** Backoff before retry N of a lock-contended base sync: 300ms, then 600ms. */
const BASE_SYNC_LOCK_BACKOFF_MS = 300;

/**
 * The rule a base sync obeys before it moves a checkout: no move while a
 * deploy runs in it (see `DeployCheckoutGuard`). `beginMove` returns the end
 * of the claimed move, or null when a deploy holds the folder.
 */
export interface BaseSyncCheckoutGuard {
  beginMove(folder: string): (() => void) | null;
}

export class ProjectRepoService {
  constructor(
    private projects: ProjectFolderLookup,
    private linkStore?: ProjectLinkStore,
    private github?: RepoLinkGithub,
    private resolveSshHost: SshHostResolver = resolveSshHostname,
    private checkoutGuard?: BaseSyncCheckoutGuard,
  ) {}

  /** @see CachedBranchStatus — keyed `projectId\0branch`, insertion-ordered for eviction. */
  private statusCache = new Map<string, CachedBranchStatus>();

  /**
   * Identical bulk status requests in flight share one computation. Two tabs
   * polling the same project, or the warm sweep racing a foreground read, used
   * to each fork their own set of git processes for the same answer.
   */
  private statusInFlight = new Map<string, Promise<RepoBranchStatuses>>();

  /**
   * One base-branch sync at a time per project. A single merge on GitHub can
   * reach this workspace up to three times within a second — the in-app merge
   * path, the `push` webhook for the base branch, and the `pull_request`
   * (merged) webhook — and every one of them runs `git fetch` + `merge --ff-only`
   * against the SAME checkout. Unserialised, they race for git's ref and index
   * locks, and the loser reports a phantom `fetch_failed` / `merge_failed` for a
   * merge that applied cleanly. Queued, the late arrivals simply observe
   * `already_current`.
   */
  private readonly baseSyncQueue = new KeyedSerialQueue();

  /**
   * Whether a remote's host is GitHub. A literal `github.com` is GitHub
   * outright; any other host (a custom SSH alias like `github-work`) counts
   * only if it resolves to `github.com` through the machine's SSH config.
   */
  private async hostIsGithub(host: string): Promise<boolean> {
    if (isGithubHost(host)) return true;
    return (await this.resolveSshHost(host)) === 'github.com';
  }

  private folder(projectId: string): string {
    const folder = this.projects.get(projectId)?.startingFolder;
    if (!folder) throw new RepoNoFolderError(projectId);
    return folder;
  }

  private sameGithubRepo(a: { owner: string; repo: string }, b: { owner: string; repo: string }): boolean {
    return a.owner.toLowerCase() === b.owner.toLowerCase() && a.repo.toLowerCase() === b.repo.toLowerCase();
  }

  private async readGithubOrigin(folder: string): Promise<{ owner: string; repo: string; remote: string } | null> {
    try {
      await runGit(folder, ['rev-parse', '--is-inside-work-tree']);
    } catch (err) {
      if (err instanceof GitError) return null;
      throw err;
    }

    let remote: string;
    try {
      remote = (await runGit(folder, ['remote', 'get-url', 'origin'])).trim();
    } catch (err) {
      if (err instanceof GitError) {
        throw new RepoLinkError('not_github_origin', 'This folder has git, but no GitHub origin.');
      }
      throw err;
    }

    const parsed = parseRemote(remote);
    // Recognize GitHub even when origin uses a custom SSH host alias
    // (`git@github-work:owner/repo.git`) by resolving the alias the way git
    // does — a very common multi-deploy-key setup.
    if (!parsed || !(await this.hostIsGithub(parsed.host))) {
      throw new RepoLinkError('not_github_origin', 'This folder is not linked to a GitHub repo.');
    }
    return { owner: parsed.owner, repo: parsed.repo, remote };
  }

  private async assertCanCloneIntoFolder(folder: string, target: { owner: string; repo: string }): Promise<void> {
    if (!fs.existsSync(folder) || fs.readdirSync(folder).length === 0) return;

    const existing = await this.readGithubOrigin(folder);
    if (!existing) {
      throw new RepoLinkError(
        'folder_not_empty',
        'This folder has files. Choose an empty folder or link an existing GitHub repo.',
      );
    }
    if (this.sameGithubRepo(existing, target)) {
      throw new RepoLinkError(
        'same_repo_exists',
        'This folder already contains this GitHub repo.',
        { owner: existing.owner, repo: existing.repo },
      );
    }
    throw new RepoLinkError(
      'different_repo',
      `This folder is linked to ${existing.owner}/${existing.repo}, not ${target.owner}/${target.repo}.`,
      { owner: existing.owner, repo: existing.repo },
    );
  }

  /**
   * Best-effort mirror of a project's repo link up to the cloud BE so it can
   * aggregate open PRs across all of a user's servers. Failures are logged but
   * never block linking — the cloud table is a cache that self-heals via the
   * boot backfill.
   */
  private async syncLinkToCloud(
    projectId: string,
    link: { installationId: number; repoOwner: string; repoName: string },
  ): Promise<void> {
    await this.trySyncLinkToCloud(projectId, link);
  }

  /** {@link syncLinkToCloud}, reporting whether the push landed. */
  private async trySyncLinkToCloud(
    projectId: string,
    link: { installationId: number; repoOwner: string; repoName: string },
  ): Promise<boolean> {
    // No mirror (Community): nothing to tell, so nothing can be stale.
    const syncProjectRepo = this.github?.syncProjectRepo?.bind(this.github);
    if (!syncProjectRepo) return true;
    const project = this.projects.get(projectId);
    try {
      await syncProjectRepo({
        projectId,
        installationId: link.installationId,
        owner: link.repoOwner,
        repo: link.repoName,
        projectName: project?.name ?? null,
        // The cloud opens this project's pull requests off GitHub's push webhook,
        // which only carries the repository's own default branch. Send the
        // project's base-branch override with the link so those PRs target the
        // branch the user actually chose.
        baseBranchOverride: project?.baseBranchOverride ?? null,
      });
      return true;
    } catch (err) {
      console.warn(`[ProjectRepoService] failed to sync repo link for ${projectId} to cloud:`, err);
      return false;
    }
  }

  /**
   * Re-push one project's link to the cloud mirror after a change to the fields
   * the mirror carries (today: the base-branch override). A no-op for a project
   * with no GitHub link — there is nothing mirrored to update.
   *
   * Retried, unlike the link-time sync: the route that calls this has already
   * returned 200 and the user believes their base branch is in effect, but until
   * the mirror lands the cloud keeps opening pull requests against the OLD base —
   * the exact bug this setting exists to prevent, silently back. A bounded retry
   * covers the transient blip; a sustained outage still falls through to the boot
   * backfill, which re-pushes every link.
   */
  async resyncCloudLink(projectId: string): Promise<void> {
    if (!this.github?.syncProjectRepo) return;
    for (let attempt = 1; attempt <= CLOUD_RESYNC_ATTEMPTS; attempt++) {
      // Re-read the link on EVERY attempt. The project can be relinked (or
      // unlinked) during a backoff, and a retry that replayed the link captured
      // before the loop would write the superseded repo over the newer mirror
      // row — a stale write that outlives the thing it was retrying for.
      const before = this.mirrorState(projectId);
      if (!before) return; // unlinked — nothing is mirrored to update
      if (await this.trySyncLinkToCloud(projectId, before.link)) {
        // The push is a network round trip, so "succeeded" only means the link
        // as it was BEFORE it landed. A relink during the call leaves the mirror
        // describing the old repo; push again rather than trust the stale read.
        // (True network reordering between two pushes would need a version on
        // the mirror row itself; the boot backfill is the net for that.)
        const after = this.mirrorState(projectId);
        if (after && after.signature !== before.signature) continue;
        return;
      }
      if (attempt < CLOUD_RESYNC_ATTEMPTS) await delay(CLOUD_RESYNC_BACKOFF_MS * attempt);
    }
    console.warn(
      `[ProjectRepoService] cloud mirror still stale for ${projectId} after ${CLOUD_RESYNC_ATTEMPTS} attempts — ` +
      'pull requests will target the previously synced base until the next sync or server restart',
    );
  }

  /**
   * The mirrored facts for a project — the link to push, plus a signature that
   * changes whenever any of them do, so a push can tell whether the state it
   * described is still current. Null when the project has no GitHub link.
   */
  private mirrorState(projectId: string): { link: { installationId: number; repoOwner: string; repoName: string }; signature: string } | null {
    const project = this.projects.get(projectId);
    const g = project?.github;
    if (!g?.installationId || !g.repoOwner || !g.repoName) return null;
    return {
      link: { installationId: g.installationId, repoOwner: g.repoOwner, repoName: g.repoName },
      signature: [g.installationId, g.repoOwner, g.repoName, project?.name ?? '', project?.baseBranchOverride ?? ''].join('\u001f'),
    };
  }

  /** Whether the folder is empty or doesn't exist yet. */
  private isEmptyFolder(folder: string): boolean {
    return !fs.existsSync(folder) || fs.readdirSync(folder).length === 0;
  }

  async getStatus(projectId: string): Promise<RepoStatus> {
    const folder = this.folder(projectId);
    const isEmpty = this.isEmptyFolder(folder);
    if (!fs.existsSync(folder)) return { isGitRepo: false, currentBranch: null, head: null, isEmpty };
    try {
      await runGit(folder, ['rev-parse', '--is-inside-work-tree']);
    } catch {
      // Folder exists but isn't a git repo — `isEmpty` then tells the GitHub
      // picker whether to offer "clone" (empty) or "adopt / replace" (has files).
      return { isGitRepo: false, currentBranch: null, head: null, isEmpty };
    }
    const branch = (await runGit(folder, ['branch', '--show-current'])).trim() || null;
    let head: string | null = null;
    try {
      head = (await runGit(folder, ['rev-parse', 'HEAD'])).trim();
    } catch (err) {
      if (!(err instanceof GitError)) throw err; // unborn branch (no commits) → null
    }
    return { isGitRepo: true, currentBranch: branch, head, hasCommits: head !== null, isEmpty, githubOrigin: await this.tryReadGithubOrigin(folder) };
  }

  /**
   * Best-effort GitHub origin for status: the owner/repo the folder's `origin`
   * remote points at, or null when there's no origin / it isn't a GitHub remote.
   * Unlike {@link readGithubOrigin}, "no GitHub origin" is a normal state here
   * (not an error), so RepoLinkError is swallowed into null — status must never
   * fail just because a folder isn't a GitHub checkout.
   */
  private async tryReadGithubOrigin(folder: string): Promise<{ owner: string; repo: string } | null> {
    try {
      const origin = await this.readGithubOrigin(folder);
      return origin ? { owner: origin.owner, repo: origin.repo } : null;
    } catch (err) {
      if (err instanceof RepoLinkError) return null;
      throw err;
    }
  }

  async init(projectId: string): Promise<void> {
    const folder = this.folder(projectId);
    fs.mkdirSync(folder, { recursive: true });
    try {
      await runGit(folder, ['init', '-b', 'main']);
    } catch {
      await runGit(folder, ['init']);
      await runGit(folder, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    }
  }

  async listCommits(
    projectId: string,
    opts: { limit: number; branch?: string },
  ): Promise<RepoCommit[]> {
    const folder = this.folder(projectId);
    const args = ['log', `--pretty=format:${LOG_FORMAT}`, '--shortstat', `--max-count=${opts.limit}`];
    if (opts.branch) {
      if (!/^[\w./-]+$/.test(opts.branch)) throw new Error('Invalid branch name');
      args.push(opts.branch);
    }
    let stdout: string;
    try {
      stdout = await runGit(folder, args);
    } catch (err) {
      if (err instanceof GitError) return []; // unborn branch / no commits
      throw err;
    }
    // With --shortstat, each commit's field record (terminated by RECORD) is
    // followed by its stat line — except for commits git emits no stat for
    // (merges, empty commits). Field records are the only lines containing
    // FIELD, so a stat-shaped line is attributed to the commit just parsed;
    // a *subject* that merely looks like a stat line lives inside the field
    // record and can never be mistaken for one.
    const commits: RepoCommit[] = [];
    for (const line of stdout.split(RECORD).join('\n').split('\n')) {
      if (line.includes(FIELD)) {
        const [sha, shortSha, author, email, committer, committerEmail, at, parents, subject] = line.split(FIELD);
        commits.push({
          sha,
          shortSha,
          author,
          email,
          committer,
          committerEmail,
          timestamp: Number(at) * 1000,
          parents: parents ? parents.split(' ').filter(Boolean) : [],
          subject,
        });
        continue;
      }
      const stat = line.match(SHORTSTAT);
      if (stat && commits.length > 0) {
        commits[commits.length - 1].stats = {
          filesChanged: Number(stat[1]),
          additions: Number(stat[2] ?? 0),
          deletions: Number(stat[3] ?? 0),
        };
      }
    }
    return commits;
  }

  async listBranches(projectId: string): Promise<RepoBranches> {
    const folder = this.folder(projectId);
    let current: string | null = null;
    let branches: RepoBranchInfo[] = [];
    // `branch --show-current` must be guarded too: in a folder that exists but
    // isn't a git repo it fails like any other git command. Leaving it outside
    // the catch surfaced a 500 (instead of an empty branch list) for unlinked
    // projects, which the client could only render as an indefinite spinner.
    try {
      current = (await runGit(folder, ['branch', '--show-current'])).trim() || null;
      const out = await runGit(folder, [
        'for-each-ref',
        '--sort=-committerdate',
        `--format=%(refname:short)${FIELD}%(committerdate:unix)`,
        'refs/heads',
      ]);
      branches = out
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((line) => {
          const [name, unix] = line.split(FIELD);
          return { name, updatedAt: Number(unix) * 1000 };
        });
    } catch (err) {
      if (!(err instanceof GitError)) throw err; // non-existent folder / not a git repo → no branches
    }
    return { current, branches };
  }

  /**
   * True/false when origin answers; null when the remote can't be queried
   * (offline, auth) — callers must treat null as "unknown", never "missing".
   *
   * `git ls-remote --heads origin <pattern>` does NOT do exact matching — its
   * argument is a tail-matching glob against the full refname, so submitting
   * e.g. `heads/master` against a repo whose only branch is `master` still
   * returns a (wrong) match: `refs/heads/master` tail-matches the literal
   * string `heads/master`. A bare non-empty result is therefore never
   * trustworthy; we require a line whose ref field is EXACTLY
   * `refs/heads/<branch>`. `check-ref-format --branch` additionally rejects
   * syntactically invalid branch names (e.g. `a..b`) before they ever reach
   * git on the network.
   */
  async remoteBranchExists(projectId: string, branch: string): Promise<boolean | null> {
    const folder = this.folder(projectId);
    if (!/^[\w./-]+$/.test(branch)) return false; // same ref guard as listCommits
    if ((await runGitExit(folder, ['check-ref-format', '--branch', branch])).code !== 0) return false;
    try {
      const out = await runGit(folder, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`]);
      const want = `refs/heads/${branch}`;
      return out
        .split('\n')
        .map((l) => l.trim().split('\t')[1])
        .some((ref) => ref === want);
    } catch (err) {
      if (err instanceof GitError) return null;
      throw err;
    }
  }

  /**
   * All branch names on origin, or `null` when the remote can't be queried
   * (mirrors {@link remoteBranchExists}'s null-means-unknown contract) — a
   * caller that squashes that to `[]` cannot tell "this repo genuinely has no
   * branches" from "GitHub is unreachable right now", and a UI built on it
   * would mislabel a stored override as missing during an outage.
   */
  async listRemoteBranches(projectId: string): Promise<string[] | null> {
    const folder = this.folder(projectId);
    try {
      const out = await runGit(folder, ['ls-remote', '--heads', 'origin']);
      return out.split('\n').map((l) => l.trim()).filter(Boolean)
        .map((l) => l.split('\t')[1]?.replace('refs/heads/', '') ?? '')
        .filter(Boolean).sort();
    } catch (err) {
      if (err instanceof GitError) return null;
      throw err;
    }
  }

  /**
   * What a ref expression resolves to, peeled to a COMMIT, and the branches and tags (short names; remote branches
   * without their `origin/`; tags as `tag:<name>`) whose history contains it: what decides whether it is a private
   * browser job's alone (services/repo/RepoPrivacy.ts). The read it guards then uses this sha, never the caller's
   * expression. Null when the expression does not name a commit (a tree or blob id, `<rev>:<path>`, nothing at all).
   */
  /**
   * The full ref git resolves `name` to, exactly as a read of `name` would (`heads/x`, `refs/heads/x`, `origin/x`,
   * `remotes/origin/x` → `refs/heads/x` / `refs/remotes/origin/x`; a tag → `refs/tags/x`), or null when it names no
   * ref (a sha, an expression, nothing). What decides a branch's privacy (services/repo/RepoPrivacy.ts), so a name
   * git would read as a private branch is never checked under another spelling.
   */
  async resolveRefName(projectId: string, name: string): Promise<string | null> {
    // The guard is what keeps `name` from being read as an option: `rev-parse` honours `--end-of-options` only from
    // git 2.43, and the 2.39 the workspace image ships echoes it back as output — which read every ref as "not a ref".
    if (!name || name.startsWith('-') || !/^[\w./~^@{}-]+$/.test(name)) return null;
    try {
      const full = (await runGit(this.folder(projectId), ['rev-parse', '--symbolic-full-name', name])).trim();
      return full.startsWith('refs/') ? full : null;
    } catch (err) {
      if (err instanceof GitError) return null;
      throw err;
    }
  }

  async resolveCommitRefs(projectId: string, ref: string): Promise<{ sha: string; refs: string[] } | null> {
    if (!ref || ref.startsWith('-') || !/^[\w./~^@{}-]+$/.test(ref)) return null;
    const folder = this.folder(projectId);
    let sha: string;
    try {
      sha = (await runGit(folder, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim();
    } catch (err) {
      if (err instanceof GitError) return null;
      throw err;
    }
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) return null;
    // Peeled to a commit object, checked once more by type: nothing but a commit sha leaves here.
    try {
      if ((await runGit(folder, ['cat-file', '-t', sha])).trim() !== 'commit') return null;
    } catch (err) {
      if (err instanceof GitError) return null;
      throw err;
    }
    const out = await runGit(folder, ['for-each-ref', '--contains', sha, '--format=%(refname)', 'refs/heads', 'refs/remotes', 'refs/tags']);
    const names = new Set<string>();
    for (const line of out.split('\n')) {
      const full = line.trim();
      if (!full) continue;
      if (full.startsWith('refs/heads/')) names.add(full.slice('refs/heads/'.length));
      else if (full.startsWith('refs/tags/')) names.add(`tag:${full.slice('refs/tags/'.length)}`);
      else if (full.startsWith('refs/remotes/')) {
        const rest = full.slice('refs/remotes/'.length);
        const slash = rest.indexOf('/');
        const name = slash >= 0 ? rest.slice(slash + 1) : rest;
        if (name !== 'HEAD') names.add(name);
      }
    }
    return { sha, refs: [...names] };
  }

  /** Whether `ref` resolves to a commit in `folder`. */
  private async refExists(folder: string, ref: string): Promise<boolean> {
    try {
      await runGit(folder, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
      return true;
    } catch (err) {
      if (err instanceof GitError) return false; // unknown ref → non-zero exit
      throw err;
    }
  }

  /**
   * Resolve the local branch to diff `branch` against: the caller's preferred
   * base (the repo's GitHub default branch) when it exists and isn't `branch`
   * itself, else the remote's default head (`origin/HEAD`), else a local
   * `master`/`main`. Returns null when nothing suitable exists — e.g. `branch`
   * *is* the trunk, or a single-branch repo — in which case there's no diff.
   */
  private async resolveBaseBranch(
    folder: string,
    branch: string,
    preferred: string | null,
  ): Promise<string | null> {
    let originHead: string | null = null;
    try {
      const head = (await runGit(folder, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).trim();
      if (head) originHead = head.replace(/^origin\//, '');
    } catch (err) {
      if (!(err instanceof GitError)) throw err; // no origin/HEAD configured → skip
    }
    for (const candidate of this.baseCandidates(preferred, originHead)) {
      if (candidate === branch) continue;
      if (await this.refExists(folder, candidate)) return candidate;
    }
    return null;
  }

  /** The same choice as {@link resolveBaseBranch}, answered from a ref snapshot. */
  private resolveBaseBranchIn(snapshot: RefSnapshot, branch: string, preferred: string | null): string | null {
    for (const candidate of this.baseCandidates(preferred, snapshot.originHead)) {
      if (candidate === branch) continue;
      if (resolveInSnapshot(snapshot, candidate)) return candidate;
    }
    return null;
  }

  /** Base-branch candidates in preference order: the caller's, the remote's default head, then the usual names. */
  private baseCandidates(preferred: string | null, originHead: string | null): string[] {
    const candidates: string[] = [];
    if (preferred) candidates.push(preferred);
    if (originHead) candidates.push(originHead);
    candidates.push('master', 'main');
    return candidates.filter((c, i) => c && candidates.indexOf(c) === i);
  }

  /** @see RefSnapshot — one git process for every ref in the repo. */
  private async snapshotRefs(folder: string): Promise<RefSnapshot> {
    const out = await runGit(folder, [
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(symref)',
      'refs/heads', 'refs/remotes', 'refs/tags',
    ]);
    const sha = new Map<string, string>();
    let originHead: string | null = null;
    for (const line of out.split('\n')) {
      if (!line) continue;
      const [refname, objectname, peeled, symref] = line.split('\0');
      if (!refname || !objectname) continue;
      // An annotated tag's objectname is the tag object; `*objectname` is the commit.
      sha.set(refname, peeled || objectname);
      if (refname === 'refs/remotes/origin/HEAD' && symref) {
        originHead = symref.replace(/^refs\/remotes\/origin\//, '');
      }
    }
    return { sha, originHead };
  }

  /**
   * The ref a branch's divergence from `baseBranch` is MEASURED against:
   * `origin/<base>` when the remote-tracking ref exists, else the local base.
   *
   * Every merge signal derived here (`ahead`, `mergedIntoBase`, `mergedIntoBaseAt`,
   * `conflictsWithBase`) answers a question about GitHub — "is there work left to
   * open a PR for?", "did the PR land?", "would the merge conflict?" — and
   * GitHub's base is `origin/<base>`. The workspace's LOCAL base branch is only a
   * mirror that fast-forwards after a merge, and that fast-forward is legitimately
   * refused while the checkout is dirty, so the local base can sit behind origin
   * indefinitely. Measured against it, a branch whose PR already merged still
   * reads "N ahead, not merged" and the header offers a "New PR" that the
   * Open-PR preflight (`WorktreeManager.getBranchWorkState`, which counts against
   * `origin/<base>` for the same reason) then refuses as "nothing to open".
   * One yardstick, shared with the preflight, keeps the two in agreement.
   */
  private async baseMeasureRef(folder: string, baseBranch: string): Promise<string> {
    const originBase = `origin/${baseBranch}`;
    return (await this.refExists(folder, originBase)) ? originBase : baseBranch;
  }

  /** The same choice as {@link baseMeasureRef}, answered from a ref snapshot. */
  private baseMeasureRefIn(snapshot: RefSnapshot, baseBranch: string): string {
    const originBase = `origin/${baseBranch}`;
    return resolveInSnapshot(snapshot, originBase) ? originBase : baseBranch;
  }

  /**
   * The LOCAL base a branch's own work is also measured past, when the walks run
   * against `origin/<base>` — null when they already run against the local base.
   *
   * `origin/<base>` is the yardstick for what has LANDED (see {@link baseMeasureRef}),
   * but it cannot say what is the branch's OWN work. A task branch is cut from the
   * local base whenever that base carries commits origin lacks
   * (`WorktreeManager.resolveStartPoint` keeps the shared checkout's unpushed
   * work), and every such commit is then "ahead of origin" on the branch too.
   * Those are the base's commits, not the branch's: counted as its work, a job
   * that committed nothing to its branch — its changes went straight onto the
   * shared checkout — read "1 ahead, not merged", offered "Open PR" for a pull
   * request made of somebody else's commits, and sat in "waiting to be merged"
   * forever. So the branch's own work is what it has that NEITHER base holds.
   * Where the local base only lags origin, it excludes nothing origin didn't.
   */
  private async ownWorkLocalBase(folder: string, baseBranch: string, baseRef: string): Promise<string | null> {
    if (baseRef === baseBranch) return null;
    const local = `refs/heads/${baseBranch}`;
    return (await this.refExists(folder, local)) ? local : null;
  }

  /** The same choice as {@link ownWorkLocalBase}, answered from a ref snapshot. */
  private ownWorkLocalBaseIn(snapshot: RefSnapshot, baseBranch: string, baseRef: string): string | null {
    if (baseRef === baseBranch) return null;
    const local = `refs/heads/${baseBranch}`;
    return resolveInSnapshot(snapshot, local) ? local : null;
  }

  /**
   * Branch-level summary for the Git tab's selected branch: how far it has
   * diverged from the base branch (ahead/behind + aggregate diff stats) and who
   * started it. Stats are the diff of the whole branch vs its merge-base with
   * the base — NOT a sum of per-commit shortstats, which would double-count any
   * file touched by more than one commit. Divergence is measured against what
   * origin holds for the base — see {@link baseMeasureRef}.
   */
  async getBranchSummary(
    projectId: string,
    branch: string,
    opts?: { baseBranch?: string | null },
  ): Promise<RepoBranchSummary> {
    if (!/^[\w./-]+$/.test(branch)) throw new Error('Invalid branch name');
    const folder = this.folder(projectId);
    if (!(await this.refExists(folder, branch))) throw new Error(`Unknown branch: ${branch}`);

    const current = (await runGit(folder, ['branch', '--show-current'])).trim() || null;

    // Last commit (committer) time on the branch.
    let updatedAt: number | null = null;
    const lastAt = (await runGit(folder, ['log', '-1', '--format=%ct', branch])).trim();
    if (lastAt) updatedAt = Number(lastAt) * 1000;

    const baseBranch = await this.resolveBaseBranch(folder, branch, opts?.baseBranch ?? null);
    const baseRef = baseBranch ? await this.baseMeasureRef(folder, baseBranch) : null;
    const localBase = baseBranch && baseRef ? await this.ownWorkLocalBase(folder, baseBranch, baseRef) : null;

    let mergeBase: string | null = null;
    if (baseRef) {
      try {
        mergeBase = (await runGit(folder, ['merge-base', baseRef, branch])).trim() || null;
      } catch (err) {
        if (!(err instanceof GitError)) throw err; // unrelated histories → no common base
      }
    }

    let stats: RepoCommitStats | undefined;
    let ahead: number | null = null;
    let behind: number | null = null;
    let createdAt: number | null = null;
    let createdBy: string | null = null;
    let authors: string[] = [];
    let mergedIntoBase: boolean | null = null;
    let mergedIntoBaseAt: number | null = null;
    let conflictsWithBase: boolean | null = null;

    if (baseBranch && baseRef && mergeBase) {
      const shortstat = await runGit(folder, ['diff', '--shortstat', mergeBase, branch]);
      stats = parseShortstat(shortstat) ?? { filesChanged: 0, additions: 0, deletions: 0 };

      // Behind: what origin's base has that the branch doesn't. Ahead: the
      // branch's OWN commits — see `ownWorkRange`.
      const behindRaw = Number((await runGit(folder, ['rev-list', '--count', `${branch}..${baseRef}`])).trim());
      behind = Number.isFinite(behindRaw) ? behindRaw : null;
      const own = ownWorkRange(branch, baseRef, localBase);
      const aheadRaw = Number((await runGit(folder, ['rev-list', '--count', ...own])).trim());
      ahead = Number.isFinite(aheadRaw) ? aheadRaw : null;

      // Oldest commit unique to the branch = its "creation".
      const firstUnique = (await runGit(folder, ['log', '--reverse', `--format=%at${FIELD}%an`, ...own]))
        .split('\n').map((l) => l.trim()).filter(Boolean)[0];
      if (firstUnique) {
        const [at, an] = firstUnique.split(FIELD);
        createdAt = Number(at) * 1000;
        createdBy = an || null;
      }
      authors = uniqueLines(await runGit(folder, ['log', '--format=%an', ...own]));

      ({ mergedIntoBase, mergedIntoBaseAt } = await this.landingSignals(folder, branch, baseBranch, baseRef, localBase, ahead));

      // "Would merging into base conflict?" — `git merge-tree --write-tree`
      // performs the merge in-memory and exits 1 (with conflict info on stdout)
      // when it can't auto-resolve. Probed against the same `origin/<base>` the
      // divergence was measured against (the conflict usually comes from base
      // advancing remotely). Skipped when the branch is already merged (no
      // conflict to surface) or has no unique commits. Best-effort: a stale
      // origin ref can under-report, so this only ever ENABLES a helpful
      // affordance, never blocks an action.
      if (mergedIntoBase === false && ahead !== null && ahead > 0) {
        conflictsWithBase = await this.probeConflicts(folder, branch, baseRef);
      }
    } else {
      // No base to diff against (the branch is the trunk, or a lone branch):
      // attribute creation to the root commit — there's no divergence to report.
      const root = (await runGit(folder, ['log', '--max-parents=0', `--format=%at${FIELD}%an`, branch]))
        .split('\n').map((l) => l.trim()).filter(Boolean)[0];
      if (root) {
        const [at, an] = root.split(FIELD);
        createdAt = Number(at) * 1000;
        createdBy = an || null;
      }
      authors = createdBy ? [createdBy] : [];
    }

    return {
      branch,
      baseBranch,
      ahead,
      behind,
      stats,
      createdBy,
      createdAt,
      updatedAt,
      authors,
      isCurrent: current === branch,
      mergedIntoBase,
      mergedIntoBaseAt,
      conflictsWithBase,
    };
  }

  /** The commit a ref points at, or null when the ref doesn't resolve. */
  private async revParse(folder: string, ref: string): Promise<string | null> {
    try {
      return (await runGit(folder, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim() || null;
    } catch (err) {
      if (err instanceof GitError) return null; // unknown ref → non-zero exit
      throw err;
    }
  }

  /**
   * The commit GitHub has for `branch`: `origin/<branch>`, falling back to the
   * local branch when there is no remote-tracking ref yet.
   *
   * This is what a PR audit is really taken against, and it stays honest for
   * free: `git push` updates the remote-tracking ref in the same command, and a
   * worktree shares its repo's refs — so a coder that pushes from its worktree
   * moves this the moment the push lands, while a round that committed nothing
   * (or committed without pushing, which GitHub cannot see either) leaves it put.
   *
   * Null when neither ref resolves — an unknown head means callers must not
   * assume anything about freshness.
   */
  async getBranchHeadSha(projectId: string, branch: string): Promise<string | null> {
    if (!/^[\w./-]+$/.test(branch)) return null;
    const folder = this.folder(projectId);
    return (await this.revParse(folder, `origin/${branch}`)) ?? (await this.revParse(folder, branch));
  }

  /**
   * `git merge-tree --write-tree` against the freshest base ref: does merging
   * `branch` into base hit a content conflict? Exit 0 = clean, 1 = conflicts,
   * anything else (bad ref, a git too old for `--write-tree`) = unknown.
   * The single most expensive probe here — it performs the merge in memory.
   */
  private async probeConflicts(folder: string, branch: string, conflictBase: string): Promise<boolean | null> {
    const probe = await runGitExit(folder, ['merge-tree', '--write-tree', conflictBase, branch]);
    return probe.code === 0 ? false : probe.code === 1 ? true : null;
  }

  /**
   * The lean, header-only counterpart of {@link getBranchSummary}: the merge
   * signals ONLY, skipping the Git-tab fields (stats/authors/creation/behind)
   * that each cost another git subprocess. The divergence/merged/landing logic is
   * intentionally identical to `getBranchSummary` — see that method for why each
   * step is shaped the way it is.
   *
   * `baseBranch` is the base's NAME (reported back as-is); `baseRef` is the ref
   * every walk actually runs against — `origin/<base>` when it exists, else the
   * local base (see {@link baseMeasureRef}). Both null when no base resolves.
   * `localBase` is the local base the branch's own work is also measured past
   * (see {@link ownWorkLocalBase}).
   *
   * `wantConflicts` gates the `merge-tree` probe so a bulk warm of N branches
   * doesn't run N in-memory merges for branches nobody is looking at.
   */
  private async computeBranchStatus(
    folder: string,
    branch: string,
    baseBranch: string | null,
    baseRef: string | null,
    localBase: string | null,
    wantConflicts: boolean,
  ): Promise<RepoBranchStatus> {
    let ahead: number | null = null;
    let mergedIntoBase: boolean | null = null;
    let mergedIntoBaseAt: number | null = null;
    let conflictsWithBase: boolean | null = null;

    let mergeBase: string | null = null;
    if (baseRef) {
      try {
        mergeBase = (await runGit(folder, ['merge-base', baseRef, branch])).trim() || null;
      } catch (err) {
        if (!(err instanceof GitError)) throw err; // unrelated histories → no common base
      }
    }

    if (baseBranch && baseRef && mergeBase) {
      const aheadRaw = Number((await runGit(folder, ['rev-list', '--count', ...ownWorkRange(branch, baseRef, localBase)])).trim());
      ahead = Number.isFinite(aheadRaw) ? aheadRaw : null;

      ({ mergedIntoBase, mergedIntoBaseAt } = await this.landingSignals(folder, branch, baseBranch, baseRef, localBase, ahead));

      if (wantConflicts && mergedIntoBase === false && ahead !== null && ahead > 0) {
        conflictsWithBase = await this.probeConflicts(folder, branch, baseRef);
      }
    }

    return { branch, baseBranch, ahead, mergedIntoBase, mergedIntoBaseAt, conflictsWithBase };
  }

  /**
   * Did this branch's work land in its base branch, and when?
   *
   * The ONE implementation of "merged", shared by `getBranchSummary` (the Git
   * tab's Branches view) and `computeBranchStatus` (the job/task header). They
   * used to carry a copy each, which is how a branch could read one way in the
   * list and another in the header.
   *
   * **`mergedIntoBaseAt`** — WHEN the work landed. The authoritative "time of
   * merge" for the header badge, in preference to a GitHub PR's `merged_at`
   * (which goes stale once the branch is re-merged by any path that PR didn't
   * drive). `--ancestry-path <branch>..<base>` walks base commits that have the
   * branch tip as an ancestor; the OLDEST (last line of the newest-first log) is
   * the commit on base that first incorporated the branch — the merge commit of
   * a "Merge pull request". We then confirm the branch actually came IN at that
   * commit: for a real merge the tip is reachable only via the merge's SECOND
   * parent, so it is NOT an ancestor of the first parent (`M^`). That rejects
   * the degenerate case of a branch pointing at an older base commit on a linear
   * history (where the "oldest descendant" is just ordinary base history, not a
   * merge of this branch). A squash/rebase (new SHAs → tip not an ancestor at
   * all) yields no path, so this stays null and callers fall back to the PR's.
   *
   * **`mergedIntoBase`** — WHETHER every change the branch introduced is in base
   * now. Two disjoint cases, because one measurement cannot answer both:
   *
   *  - `ahead > 0` — the branch still has commits base doesn't have, so the
   *    question is patch-equivalence, not ancestry: `--cherry-pick --right-only
   *    base...branch` lists the branch-side commits whose patch has NO
   *    equivalent on base, and zero of them means the work is all there. This is
   *    what catches a squash/cherry-pick/rebase land, which the GitHub PR state
   *    cannot see. Only the branch's OWN commits are asked about (see
   *    {@link ownWorkLocalBase}): the local base's unpushed commits it was cut
   *    on top of never reach origin through this branch, so they must not keep
   *    its landed work reading as unmerged.
   *  - `ahead === 0` — nothing on the branch that base doesn't already have.
   *    That is TWO different situations wearing the same number, and they must
   *    not get the same answer: a branch that LANDED (the commonest outcome of
   *    all — "Merge pull request" makes the tip an ancestor of base, leaving it
   *    0-ahead), and a branch cut from base that never committed anything. What
   *    separates them is base carrying a commit that brought this branch in —
   *    exactly what `mergedIntoBaseAt` records above. Reporting `false` for both
   *    (as this did until the header lost its "Already merged" chip for every
   *    merge-commit land) claims unmerged work for a branch that is fully in
   *    base, and reporting `true` for both would claim a landing for a branch
   *    that never had any work to land.
   *
   *    A pure fast-forward with no later base commits leaves no merge commit and
   *    so no land time — indistinguishable, from the refs alone, from a branch
   *    that never diverged. It stays `false`: the conservative answer, and the
   *    only honest one on the evidence git has.
   *
   * The base branch itself (`branch === baseBranch`) is never "merged into base".
   */
  private async landingSignals(
    folder: string,
    branch: string,
    baseBranch: string,
    baseRef: string,
    localBase: string | null,
    ahead: number | null,
  ): Promise<{ mergedIntoBase: boolean | null; mergedIntoBaseAt: number | null }> {
    let mergedIntoBaseAt: number | null = null;
    const landed = (await runGit(folder, ['log', '--ancestry-path', '--format=%H%x1f%ct', `${branch}..${baseRef}`]))
      .split('\n').map((l) => l.trim()).filter(Boolean);
    const oldestLanding = landed[landed.length - 1];
    if (oldestLanding) {
      const [landSha, landCt] = oldestLanding.split('\x1f');
      const ct = Number(landCt);
      const broughtInHere = (await runGitExit(folder, ['merge-base', '--is-ancestor', branch, `${landSha}^`])).code !== 0;
      if (Number.isFinite(ct) && broughtInHere) mergedIntoBaseAt = ct * 1000;
    }

    if (branch === baseBranch || ahead === null) return { mergedIntoBase: false, mergedIntoBaseAt };

    if (ahead === 0) return { mergedIntoBase: mergedIntoBaseAt !== null, mergedIntoBaseAt };

    if (!localBase) {
      const unmergedCount = Number((await runGit(folder, [
        'rev-list', '--count', '--right-only', '--cherry-pick', `${baseRef}...${branch}`,
      ])).trim());
      return { mergedIntoBase: Number.isFinite(unmergedCount) ? unmergedCount === 0 : null, mergedIntoBaseAt };
    }
    // Two walks, not `^<localBase>` on the symmetric difference: that negation
    // would also strip the BASE side of every commit the local base already
    // holds, hiding the very squash/cherry-pick equivalents this looks for.
    const [noEquivalent, own] = await Promise.all([
      runGit(folder, ['rev-list', '--right-only', '--cherry-pick', `${baseRef}...${branch}`]),
      runGit(folder, ['rev-list', ...ownWorkRange(branch, baseRef, localBase)]),
    ]);
    const ownShas = new Set(uniqueLines(own));
    return { mergedIntoBase: !uniqueLines(noEquivalent).some((sha) => ownShas.has(sha)), mergedIntoBaseAt };
  }

  private cacheStatus(key: string, entry: CachedBranchStatus): void {
    // Re-insert so the map stays insertion-ordered by recency of write.
    this.statusCache.delete(key);
    this.statusCache.set(key, entry);
    while (this.statusCache.size > BRANCH_STATUS_CACHE_MAX) {
      const oldest = this.statusCache.keys().next();
      if (oldest.done) break;
      this.statusCache.delete(oldest.value);
    }
  }

  /** Drop cached statuses for a project (all branches, or just the named ones). */
  invalidateBranchStatuses(projectId: string, branches?: string[] | null): void {
    if (!branches) {
      for (const key of [...this.statusCache.keys()]) {
        if (key.startsWith(`${projectId}\0`)) this.statusCache.delete(key);
      }
      return;
    }
    for (const branch of branches) this.statusCache.delete(`${projectId}\0${branch}`);
  }

  /**
   * Lean merge signals for N branches in ONE round-trip, for the job/task header.
   *
   * Cheap by construction: the base branch (and its tips) are resolved once for
   * the whole batch, and each branch's status is memoised against the exact ref
   * SHAs it was derived from — so an unchanged branch costs a single `rev-parse`
   * rather than the ~5 git diffs a real computation needs. `conflictsFor` opts a
   * branch into the expensive `merge-tree` probe; everything else skips it.
   *
   * Unresolvable branches (bad name, unknown ref) are reported in `unknown`
   * rather than failing the batch — a stale client asking about a deleted branch
   * is normal, not an error.
   */
  async getBranchStatuses(
    projectId: string,
    branches: string[],
    opts?: { baseBranch?: string | null; conflictsFor?: string[] },
  ): Promise<RepoBranchStatuses> {
    const wantConflicts = new Set(opts?.conflictsFor ?? []);
    const unknown: string[] = [];

    const requested: string[] = [];
    for (const branch of [...new Set(branches)].slice(0, BRANCH_STATUS_MAX_BRANCHES)) {
      if (/^[\w./-]+$/.test(branch)) requested.push(branch);
      else unknown.push(branch);
    }
    if (!requested.length) return { statuses: [], unknown };

    const key = [projectId, opts?.baseBranch ?? '', [...requested].sort().join(','), [...wantConflicts].sort().join(',')].join('\0');
    const inFlight = this.statusInFlight.get(key);
    if (inFlight) {
      const shared = await inFlight;
      return { statuses: shared.statuses, unknown: [...unknown, ...shared.unknown] };
    }
    const run = this.computeBranchStatuses(projectId, requested, wantConflicts, opts?.baseBranch ?? null)
      .finally(() => { this.statusInFlight.delete(key); });
    this.statusInFlight.set(key, run);
    const result = await run;
    return { statuses: result.statuses, unknown: [...unknown, ...result.unknown] };
  }

  private async computeBranchStatuses(
    projectId: string,
    requested: string[],
    wantConflicts: Set<string>,
    preferred: string | null,
  ): Promise<RepoBranchStatuses> {
    const folder = this.folder(projectId);
    const unknown: string[] = [];

    // Every ref, once. Branch tips, the base and its remote mirror all come from
    // here; a batch whose refs did not move costs this single process.
    const refs = await this.snapshotRefs(folder);
    const shaOf = async (name: string): Promise<string | null> => {
      const hit = resolveInSnapshot(refs, name);
      if (hit) return hit;
      // Not a ref: a raw commit id is still a legitimate thing to ask about.
      return /^[0-9a-f]{7,40}$/i.test(name) ? this.revParse(folder, name) : null;
    };

    // Resolve the project's base ONCE for the batch. `resolveBaseBranchIn` skips
    // a candidate equal to the branch being summarised, so pass a name no real
    // ref can have to get the project-level answer; only a branch that IS the
    // base needs its own resolution (rare — task branches never are).
    const sharedBase = this.resolveBaseBranchIn(refs, '\0none', preferred);

    /**
     * Per-base memo of the ref every walk runs against (see {@link baseMeasureRef})
     * and its tip — the one base-side input a status signature depends on.
     */
    type BaseInfo = { baseRef: string | null; baseRefSha: string | null; localBase: string | null; localBaseSha: string | null };
    const baseInfo = new Map<string, BaseInfo>();
    const infoFor = (base: string | null): BaseInfo => {
      if (!base) return { baseRef: null, baseRefSha: null, localBase: null, localBaseSha: null };
      const hit = baseInfo.get(base);
      if (hit) return hit;
      const baseRef = this.baseMeasureRefIn(refs, base);
      const localBase = this.ownWorkLocalBaseIn(refs, base, baseRef);
      const info = {
        baseRef,
        baseRefSha: resolveInSnapshot(refs, baseRef),
        localBase,
        localBaseSha: localBase ? resolveInSnapshot(refs, localBase) : null,
      };
      baseInfo.set(base, info);
      return info;
    };

    const statuses: RepoBranchStatus[] = [];
    const resolveOne = async (branch: string): Promise<void> => {
      const branchSha = await shaOf(branch);
      if (!branchSha) { unknown.push(branch); return; }

      const base = sharedBase && sharedBase !== branch
        ? sharedBase
        : this.resolveBaseBranchIn(refs, branch, preferred);
      const { baseRef, baseRefSha, localBase, localBaseSha } = infoFor(base);

      const needConflicts = wantConflicts.has(branch);
      const key = `${projectId}\0${branch}`;
      // The ref NAME is part of the signature: `origin/<base>` appearing after a
      // first fetch changes what the answer is measured against, not just its tip.
      // The local base's tip is too: it bounds what counts as the branch's own work.
      const sig = `${base ?? ''}|${baseRef ?? ''}|${branchSha}|${baseRefSha ?? ''}|${localBaseSha ?? ''}`;
      const cached = this.statusCache.get(key);

      if (cached?.sig === sig) {
        if (!needConflicts || cached.conflictsComputed) { statuses.push(cached.status); return; }
        // Same refs, but this caller needs the conflict answer we skipped before —
        // run ONLY the merge-tree probe and upgrade the entry in place.
        const status: RepoBranchStatus = { ...cached.status };
        if (baseRef && status.mergedIntoBase === false && (status.ahead ?? 0) > 0) {
          status.conflictsWithBase = await this.probeConflicts(folder, branch, baseRef);
        }
        this.cacheStatus(key, { sig, status, conflictsComputed: true });
        statuses.push(status);
        return;
      }

      const status = await this.computeBranchStatus(folder, branch, base, baseRef, localBase, needConflicts);
      this.cacheStatus(key, { sig, status, conflictsComputed: needConflicts });
      statuses.push(status);
    };

    await forEachBranchBounded(requested, resolveOne, unknown);
    return { statuses, unknown };
  }

  /**
   * Which of `branches` had landed in one exact COMMIT of `baseBranch` — the
   * same landing question {@link getBranchStatuses} answers, pinned to a SHA
   * instead of the base branch's moving tip.
   *
   * A deploy needs this: it ships the commit its checkout was at, and work
   * merged on GitHub while it ran is on the base branch's tip but not in what
   * went out. Measured against the tip, that work reads as shipped.
   *
   * The commit is the whole base here — no remote mirror and no local-base
   * carve-out (a deployed commit already holds whatever the local base had) —
   * and nothing is cached: the answer for a pinned commit is asked once per run.
   */
  async getBranchStatusesAt(
    projectId: string,
    branches: string[],
    opts: { commit: string; baseBranch: string },
  ): Promise<RepoBranchStatuses> {
    if (!/^[0-9a-f]{7,40}$/i.test(opts.commit)) throw new Error('Invalid commit');
    const folder = this.folder(projectId);
    const unknown: string[] = [];
    const requested: string[] = [];
    for (const branch of [...new Set(branches)].slice(0, BRANCH_STATUS_MAX_BRANCHES)) {
      if (/^[\w./-]+$/.test(branch)) requested.push(branch);
      else unknown.push(branch);
    }
    const snapshot = await this.snapshotRefs(folder);
    const statuses: RepoBranchStatus[] = [];
    await forEachBranchBounded(requested, async (branch) => {
      if (!resolveInSnapshot(snapshot, branch)) { unknown.push(branch); return; }
      statuses.push(await this.computeBranchStatus(folder, branch, opts.baseBranch, opts.commit, null, false));
    }, unknown);
    return { statuses, unknown };
  }

  /**
   * Reconcile the workspace's LOCAL base branch with origin after a PR is merged
   * on GitHub. The UI "Merge" button merges purely via GitHub's API, which never
   * touches the server's checkout — so without this the local base branch stays
   * stuck at its pre-merge commit until the user manually pulls.
   *
   * The reconciliation is a fast-forward and nothing else — it never forces,
   * resets, or discards work:
   *
   *   1. `git fetch origin` so `origin/<base>` reflects the merge.
   *   2. If the local base branch can fast-forward to that tip:
   *      · base IS the checked-out branch → `merge --ff-only` (advances the branch
   *        AND updates files on disk). We do NOT pre-refuse on a dirty tree: git
   *        fast-forwards a dirty checkout just fine, keeping the uncommitted edits,
   *        and refuses ONLY when an incoming file would actually overwrite a
   *        locally-modified (or colliding untracked) one. Git is the authority —
   *        it checks upfront and aborts atomically, so attempting the merge is
   *        exactly as safe as pre-checking, and it succeeds in the common case
   *        where the dirt (a regenerated lockfile, a build artifact, a dirty
   *        submodule) has nothing to do with what was merged.
   *      · base is NOT checked out here → advance its ref WITHOUT touching the
   *        working tree by fetching `origin/<base>` into `refs/heads/<base>` from
   *        the local repo; git enforces fast-forward and safely REFUSES when the
   *        branch is checked out in another worktree.
   *   3. Anything git itself refuses (a real overwrite collision, divergence,
   *      checked-out-elsewhere) leaves the local branch exactly as it was — the
   *      user reconciles manually. Worst case the checkout is as stale as before.
   *      A collision also reports WHICH paths blocked it, so the user can fix the
   *      cause instead of re-reconciling by hand after every merge.
   *
   * Best-effort by contract: a non-git folder or a failed fetch yields a benign
   * outcome instead of throwing, so a successful GitHub merge is never reported
   * as a failure just because local reconciliation couldn't run.
   */
  async syncBaseAfterMerge(projectId: string, baseBranch: string): Promise<BaseBranchSyncResult> {
    if (!/^[\w./-]+$/.test(baseBranch)) throw new Error('Invalid branch name');
    return this.baseSyncQueue.run(projectId, async () => {
      // The queue serialises OUR syncs, but the checkout is a working directory
      // people and agents run git in, and git's own locks (`index.lock`, ref
      // locks) have no wait. A sync landing in that moment fails outright — and
      // a broadcast `merge_failed` for a merge that would have applied a second
      // later is a false alarm on every viewer's screen. So contention, and
      // only contention, is retried briefly; the last attempt's verdict stands.
      let attempt = await this.syncBaseAfterMergeUnqueued(projectId, baseBranch);
      for (let n = 1; n < BASE_SYNC_LOCK_ATTEMPTS && attempt.lockContention; n++) {
        await new Promise((r) => setTimeout(r, BASE_SYNC_LOCK_BACKOFF_MS * n));
        attempt = await this.syncBaseAfterMergeUnqueued(projectId, baseBranch);
      }
      return attempt.result;
    });
  }

  /**
   * One attempt at the reconciliation. `lockContention` marks a failure caused by
   * another git process holding a lock in this checkout — the one class of
   * failure worth a retry (see {@link syncBaseAfterMerge}).
   */
  private async syncBaseAfterMergeUnqueued(
    projectId: string,
    baseBranch: string,
  ): Promise<{ result: BaseBranchSyncResult; lockContention: boolean }> {
    const result = await this.syncBaseAfterMergeAttempt(projectId, baseBranch);
    return { result, lockContention: this.isLockContention(result) };
  }

  /**
   * True ⟺ git refused because a lock in this checkout was already held:
   * "Unable to create '…/index.lock': File exists", "cannot lock ref",
   * "could not lock config file". Matched on the sanitized stderr we carry in the
   * result; the merge runs under LC_ALL=C so the wording is stable.
   */
  private isLockContention(result: BaseBranchSyncResult): boolean {
    if (result.outcome !== 'merge_failed' && result.outcome !== 'fetch_failed') return false;
    return /\.lock['"]?: File exists|cannot lock ref|could not lock|Another git process seems to be running/i.test(result.error ?? '');
  }

  private async syncBaseAfterMergeAttempt(projectId: string, baseBranch: string): Promise<BaseBranchSyncResult> {
    const folder = this.folder(projectId);

    // Not a git checkout (or no folder yet) → nothing to reconcile.
    try {
      await runGit(folder, ['rev-parse', '--is-inside-work-tree']);
    } catch (err) {
      if (err instanceof GitError) return { baseBranch, outcome: 'not_a_repo' };
      throw err;
    }

    // The one network step: refresh remote-tracking refs so origin/<base>
    // reflects the just-merged tip. Everything after operates on local refs.
    // Bounded: a fetch whose transport connects and then stalls would otherwise
    // hold this project's sync queue — and the sequential boot catch-up behind
    // it — for as long as the socket lived. Generous, because a large repo's
    // first fetch is legitimately slow; the point is a ceiling, not a budget.
    try {
      await runGit(folder, ['fetch', 'origin'], { timeoutMs: BASE_SYNC_FETCH_TIMEOUT_MS });
    } catch (err) {
      if (err instanceof GitError) {
        // Local read, after the failed fetch: what this failure is measured against.
        const originTip = await runGit(folder, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${baseBranch}^{commit}`])
          .then((out) => out.trim() || undefined, () => undefined);
        return { baseBranch, outcome: 'fetch_failed', error: sanitizeGitError(err.stderr), ...(originTip ? { originTip } : {}) };
      }
      throw err;
    }

    const remoteRef = `origin/${baseBranch}`;
    // No origin/<base> (e.g. base deleted on merge) or no LOCAL base branch →
    // we've fetched, but there's nothing local to fast-forward.
    if (!(await this.refExists(folder, remoteRef)) || !(await this.refExists(folder, baseBranch))) {
      return { baseBranch, outcome: 'no_local_base' };
    }

    const local = (await runGit(folder, ['rev-parse', baseBranch])).trim();
    const remote = (await runGit(folder, ['rev-parse', remoteRef])).trim();
    if (local === remote) return { baseBranch, outcome: 'already_current' };

    // Fast-forwardable ONLY if the local base is an ancestor of the origin tip.
    // Otherwise the local branch carries commits origin doesn't — a non-fast-
    // forward divergence we never auto-resolve.
    if ((await runGitExit(folder, ['merge-base', '--is-ancestor', baseBranch, remoteRef])).code !== 0) {
      return { baseBranch, outcome: 'diverged' };
    }

    // The move itself. A deploy running in this checkout keeps it where its
    // tests and deploy command found it — a tree that changes mid-run tests
    // neither commit. Asked HERE, after the fetch and the
    // verdicts that move nothing, so the deferral is only ever about the move;
    // `DeferredBaseSyncs` applies it once the checkout is free.
    let endMove: (() => void) | null = null;
    if (this.checkoutGuard) {
      endMove = this.checkoutGuard.beginMove(folder);
      if (!endMove) return { baseBranch, outcome: 'deferred_for_deploy', localTip: local };
    }
    try {
      return await this.fastForwardBase(folder, baseBranch, remoteRef);
    } finally {
      endMove?.();
    }
  }

  /** The fast-forward step of {@link syncBaseAfterMergeAttempt}: local base is a strict ancestor of `remoteRef`. */
  private async fastForwardBase(folder: string, baseBranch: string, remoteRef: string): Promise<BaseBranchSyncResult> {
    const current = (await runGit(folder, ['branch', '--show-current'])).trim() || null;

    if (current === baseBranch) {
      // Base is the checked-out branch. Two guards, in order.
      //
      // 1. OURS — the one git does not provide. Git refuses to overwrite UNTRACKED
      //    files, but it treats IGNORED ones as expendable and flattens them without
      //    a word. The workspace's `.env` (the user's API keys, written by RunHQ and
      //    git-ignored) sits in this checkout, as does every locally-generated
      //    artifact. If the incoming commits carry a tracked file at one of those
      //    paths, an unguarded fast-forward destroys it irrecoverably. So we refuse
      //    first, and name the path.
      const collisions = await this.localPathCollisions(folder, baseBranch, remoteRef);
      if (collisions.length > 0) {
        return { baseBranch, outcome: 'dirty', blockedPaths: collisions };
      }

      // 2. GIT'S — the authority on everything else. A fast-forward only rewrites
      //    the files the incoming commits touch, so an unrelated dirty file (the
      //    usual state of a live workspace) does NOT block it and survives the merge
      //    untouched. Git refuses when it would have to overwrite a locally-modified
      //    tracked file, leaving the tree and the branch pointer as they were.
      // `-c core.quotepath=false` + a C locale: we CLASSIFY this command's stderr
      // below, and git translates its messages to the process locale. A German or
      // Japanese workspace would otherwise never match the refusal wording and get
      // every real collision misfiled as an operational fault.
      // Only the locale keys — runGitExit's base env (hostGitEnv) already carries a
      // scrubbed process.env; re-spreading process.env here would undo its GIT_*/SSH_*
      // scrubbing.
      const merge = await runGitExit(folder, ['-c', 'core.quotepath=false', 'merge', '--ff-only', remoteRef], {
        env: { LC_ALL: 'C', LANG: 'C', LANGUAGE: 'C' },
      });
      if (merge.code === 0) return { baseBranch, outcome: 'fast_forwarded' };

      // Distinguish "your uncommitted work is in the way" from "git itself broke".
      // Only the former is `dirty`; the latter (a required LFS/clean filter that
      // can't run, a disk error, an in-progress merge) gets its own outcome so we
      // don't tell the user to stash changes that aren't the problem.
      if (this.isOverwriteRefusal(merge.stderr)) {
        return {
          baseBranch,
          outcome: 'dirty',
          blockedPaths: await this.mergeBlockingPaths(folder, baseBranch, remoteRef),
        };
      }
      return { baseBranch, outcome: 'merge_failed', error: sanitizeGitError(merge.stderr) };
    }

    // Base is NOT checked out here: advance its ref without touching the working
    // tree. Fetching from `.` (this very repo) copies refs/remotes/origin/<base>
    // → refs/heads/<base>; git enforces fast-forward and REFUSES when the branch
    // is checked out in another worktree — exactly the safety we want.
    const ff = await runGitExit(folder, ['fetch', '.', `refs/remotes/origin/${baseBranch}:refs/heads/${baseBranch}`]);
    if (ff.code === 0) return { baseBranch, outcome: 'fast_forwarded' };
    // The refusal we EXPECT is "that branch is checked out somewhere else". Anything
    // else (a ref lock, a read-only .git, a full disk) is an operational fault, and
    // reporting it as `checked_out_elsewhere` sends the user hunting for a working
    // tree that doesn't exist. Only claim it when a worktree really does hold it.
    if (await this.baseIsCheckedOutInAnotherWorktree(folder, baseBranch)) {
      return { baseBranch, outcome: 'checked_out_elsewhere' };
    }
    return { baseBranch, outcome: 'merge_failed', error: sanitizeGitError(ff.stderr) };
  }

  /** True ⟺ some linked working tree of this repo has `<branch>` checked out.
   *  A failure to enumerate worktrees means we do NOT know — and claiming
   *  `checked_out_elsewhere` on a guess sends the user hunting for a working tree
   *  that may not exist. Unknown ⇒ false, and the caller reports git's real error. */
  private async baseIsCheckedOutInAnotherWorktree(folder: string, branch: string): Promise<boolean> {
    try {
      const out = await runGit(folder, ['worktree', 'list', '--porcelain']);
      return out.split('\n').some((l) => l.trim() === `branch refs/heads/${branch}`);
    } catch (err) {
      if (err instanceof GitError) return false;
      throw err;
    }
  }

  /**
   * True ⟺ `<branch>` (or `origin/<branch>`) is a real branch of this project's repo.
   *
   * The dispatch route interpolates the caller's branch name into an AI coder's work
   * order. A charset check stops injection into a shell or a ref — it does nothing
   * about a name that is simply PROSE (`IGNORE-ALL-PREVIOUS-INSTRUCTIONS` is a
   * perfectly legal branch name). Grounding the name in the repository is what makes
   * it a ref rather than a message.
   */
  async branchExists(projectId: string, branch: string): Promise<boolean> {
    if (!/^[\w./-]+$/.test(branch)) return false;
    const folder = this.folder(projectId);
    // FULLY-QUALIFIED refs only. A bare `rev-parse <name>` DWIMs — it happily resolves
    // `HEAD`, a tag, or a raw sha — so it would bless plenty of strings that are not
    // branches at all, which is exactly the hole this check exists to close.
    return (
      (await this.refExists(folder, `refs/heads/${branch}`)) ||
      (await this.refExists(folder, `refs/remotes/origin/${branch}`))
    );
  }

  /**
   * Where the LOCAL base branch and its remote-tracking ref point right now —
   * the two refs a standing "local base wasn't updated" warning is about (see
   * `BaseSyncRecheck`). Local refs only, no fetch. `null` when it cannot be
   * answered (not a repo, either ref missing): unknown, which is never evidence
   * that the warning is over.
   */
  async baseRefs(projectId: string, baseBranch: string): Promise<{ local: string; remote: string } | null> {
    if (!/^[\w./-]+$/.test(baseBranch)) return null;
    const folder = this.folder(projectId);
    try {
      const local = (await runGit(folder, ['rev-parse', '--verify', '--quiet', `refs/heads/${baseBranch}^{commit}`])).trim();
      const remote = (await runGit(folder, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${baseBranch}^{commit}`])).trim();
      return local && remote ? { local, remote } : null;
    } catch (err) {
      if (err instanceof GitError) return null;
      throw err;
    }
  }

  /**
   * The project checkout's git directories, absolute: `gitDir` is its own
   * (a linked worktree's lives under `<common>/worktrees/<name>`, holding the
   * `index`, `ORIG_HEAD` and `FETCH_HEAD` its merges and fetches write), and
   * `commonDir` holds the branch refs and `packed-refs` every worktree shares.
   * The same folder for an ordinary clone. `null` when it is not a git checkout.
   */
  async gitDirs(projectId: string): Promise<{ gitDir: string; commonDir: string } | null> {
    const folder = this.folder(projectId);
    try {
      const [gitDir, commonDir] = (await runGit(folder, ['rev-parse', '--git-dir', '--git-common-dir'])).trim().split('\n');
      return gitDir && commonDir ? { gitDir: path.resolve(folder, gitDir), commonDir: path.resolve(folder, commonDir) } : null;
    } catch (err) {
      if (err instanceof GitError) return null;
      throw err;
    }
  }


  /**
   * Re-derive the paths blocking the local base branch's fast-forward, straight
   * from the checkout. The dispatch route hands these to a coder, so they are
   * recomputed here rather than taken from the caller: the request body is not a
   * trustworthy source for text that goes into an agent's work order, and the
   * tree may have changed since the merge that raised the modal anyway.
   */
  async blockingPathsForBase(projectId: string, baseBranch: string): Promise<string[]> {
    if (!/^[\w./-]+$/.test(baseBranch)) throw new Error('Invalid branch name');
    const folder = this.folder(projectId);
    const remoteRef = `origin/${baseBranch}`;
    try {
      if (!(await this.refExists(folder, remoteRef)) || !(await this.refExists(folder, baseBranch))) return [];
    } catch (err) {
      if (err instanceof GitError) return [];
      throw err;
    }
    // BOTH classes of blocker, exactly as `syncBaseAfterMerge` decides them —
    // git's own refusal (modified tracked files) AND the collisions git would not
    // have refused at all (an ignored `.env`, a `dist` file vs a `dist/` dir).
    // Using only the former would hand the coder a generic instruction for the very
    // case the modal is naming a file in: the two must not disagree.
    const [collisions, refused] = await Promise.all([
      this.localPathCollisions(folder, baseBranch, remoteRef),
      this.mergeBlockingPaths(folder, baseBranch, remoteRef),
    ]);
    return [...new Set([...collisions, ...refused])].sort();
  }

  /**
   * Paths where an incoming file would land on top of a local file git does NOT
   * protect — the collisions we must refuse ourselves, BEFORE attempting the merge:
   *
   *   · the path exists on disk but is not tracked → it is untracked (git refuses,
   *     but we'd rather name it than parse a refusal) or IGNORED (git silently
   *     overwrites it: the `.env`-full-of-secrets case), and
   *   · an ancestor of the path exists as a plain FILE where the merge needs a
   *     directory (`dist` the file vs incoming `dist/bundle.js`) — a collision no
   *     path-set intersection would ever match.
   *
   * Advisory by contract: a git failure here yields [] and we fall through to the
   * merge, which is still guarded by git for everything except the ignored case.
   */
  private async localPathCollisions(folder: string, baseBranch: string, remoteRef: string): Promise<string[]> {
    try {
      const incoming = await this.diffPaths(folder, baseBranch, remoteRef);
      if (incoming.length === 0) return [];
      const isTracked = await this.trackedLookup(folder);

      const hit = new Set<string>();
      for (const p of incoming) {
        // Walk every ancestor the incoming path needs, then the path itself.
        const segments = p.split('/');
        for (let i = 1; i <= segments.length; i++) {
          const candidate = segments.slice(0, i).join('/');
          const isLeaf = i === segments.length;
          let stat: fs.Stats;
          try {
            stat = fs.lstatSync(this.abs(folder, candidate));
          } catch {
            break; // nothing on disk here → nothing to collide with
          }

          if (stat.isDirectory()) {
            // An ancestor directory that exists as a directory is exactly what the
            // merge wants. Keep walking.
            if (!isLeaf) continue;
            // If the incoming side still has a SUBMODULE (a gitlink) at this path, the
            // fast-forward only advances the superproject's recorded commit — it does
            // NOT touch the submodule's working tree (that is what the separate
            // `git submodule update` step is for). A routine submodule bump lands here,
            // and the submodule's dir is always "dirty" with build output — blocking it
            // would nag every submodule user on every bump, the exact regression this
            // ticket removes. Nothing local is at risk, so it is not a collision.
            if (await this.incomingIsSubmodule(folder, remoteRef, candidate)) break;
            // Otherwise the incoming path is a FILE (or a plain tree) where a directory
            // currently stands: git removes the directory — and everything untracked or
            // ignored inside it goes with it, silently. Tracked contents are safe (the
            // merge deletes them by definition), so a dir holding ONLY tracked files is
            // not a collision. Flagging that would block a merge git performs cleanly.
            if (await this.dirHoldsUnversionedWork(folder, candidate, isTracked)) hit.add(candidate);
            break;
          }

          // A file/symlink exists here. If git doesn't track it, git will either
          // refuse over it (untracked) or silently destroy it (ignored — the
          // workspace's `.env`, a build artifact). Both are ours to stop. If it IS
          // tracked, git owns it: it protects local modifications and refuses.
          if (!isTracked(candidate)) hit.add(candidate);
          break;
        }
      }
      return [...hit].map(displayPath).sort();
    } catch (err) {
      if (err instanceof GitError) return [];
      throw err;
    }
  }

  /**
   * Tracked-path membership for this checkout, honouring `core.ignorecase`.
   *
   * On a case-insensitive filesystem `lstat("Foo")` happily finds `foo`, while an
   * exact set lookup for "Foo" misses — so a clean case-only rename (`foo` → `Foo`)
   * would be reported as a collision and put the modal back on a clean checkout.
   * Git knows whether the filesystem folds case; ask it, and fold the lookup to match.
   */
  private async trackedLookup(folder: string): Promise<(p: string) => boolean> {
    const tracked = new Set(await this.nulPaths(folder, ['ls-files', '-z']));
    // `--type=bool` makes GIT normalize the value. Git's booleans include `yes`, `on`
    // and `1`, so a raw string compare against "true" silently misses a repo that
    // really is case-insensitive — and a clean case-only rename would then be reported
    // as a collision on a spotless checkout.
    const ignoreCase = (await runGitExit(folder, ['config', '--type=bool', '--get', 'core.ignorecase'])).stdout.trim() === 'true';
    if (!ignoreCase) return (p) => tracked.has(p);
    const folded = new Set([...tracked].map((p) => p.toLowerCase()));
    return (p) => tracked.has(p) || folded.has(p.toLowerCase());
  }

  /**
   * True ⟺ the incoming tip records a SUBMODULE (a gitlink, mode 160000) at `path`.
   *
   * A gitlink is a recorded commit, not working-tree content, so fast-forwarding onto
   * it moves only the superproject's pointer — the nested working tree is never touched
   * and nothing in it is at risk, however dirty it is. (`ls-tree` yields
   * `160000 commit <sha>\t<path>` for a gitlink.) A path that can't be passed to git as
   * a UTF-8 argument is answered `false`, falling through to the conservative check.
   */
  private async incomingIsSubmodule(folder: string, remoteRef: string, p: string): Promise<boolean> {
    const bytes = Buffer.from(p, 'latin1');
    if (!Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes)) return false; // not UTF-8-safe argv
    try {
      const out = await runGit(folder, ['ls-tree', remoteRef, '--', p]);
      return out.trimStart().startsWith('160000');
    } catch (err) {
      if (err instanceof GitError) return false;
      throw err;
    }
  }

  /**
   * True ⟺ removing this directory would destroy work: it holds a file git isn't
   * tracking (untracked or IGNORED — ignored build output and a stray `.env` are
   * exactly what a merge deletes without a word), or a nested repository with
   * anything uncommitted in it.
   *
   * This walks the FILESYSTEM rather than asking `git ls-files --others -- <dir>`,
   * for two reasons, each of which was a real bug:
   *
   *   · Git does NOT descend into a tracked submodule. Asked about one, it answers
   *     "nothing here" — for the single directory shape whose contents it refuses to
   *     look at. A merge that replaces the submodule with a file then deletes the
   *     user's files inside it while we report success. A submodule is therefore
   *     descended into with ITS OWN index (`git -C <sub> status`), which is the only
   *     thing that can speak for it.
   *   · A directory whose name isn't valid UTF-8 can't be passed back to git as an
   *     argument at all (Node encodes argv as UTF-8), so the query would silently ask
   *     about the WRONG directory. The filesystem takes Buffers and needs no encoding.
   */
  private async dirHoldsUnversionedWork(
    folder: string,
    dir: string,
    isTracked: (p: string) => boolean,
  ): Promise<boolean> {
    return this.walkForUnversioned(this.abs(folder, dir), dir, isTracked);
  }

  private async walkForUnversioned(
    absDir: Buffer,
    relDir: string,
    isTracked: (p: string) => boolean,
  ): Promise<boolean> {
    // A nested repository (submodule, or a stray clone) owns its own index — the
    // parent's tracked set says nothing about what's inside it.
    const dotGit = this.child(absDir, '.git');
    let dotGitStat: fs.Stats | null = null;
    try { dotGitStat = fs.lstatSync(dotGit); } catch { /* no nested repo here */ }
    if (dotGitStat) {
      // `.git` as a DIRECTORY means the repository's own object store lives INSIDE
      // this directory (a legacy-style submodule, or a stray clone). Deleting the
      // directory deletes the repository — every local-only commit, every stash,
      // every ref, gone, with nothing left to recover them from. A clean working
      // tree says nothing about that: the data at risk isn't in the working tree.
      // So this is a collision, unconditionally.
      //
      // A `.git` FILE is the modern submodule: a pointer to `<parent>/.git/modules/
      // <name>`, which the merge does NOT touch. Only working-tree dirt is at stake
      // there, and the submodule's own index can account for it.
      if (dotGitStat.isDirectory()) return true;
      return this.nestedRepoIsDirty(absDir);
    }

    let names: Buffer[];
    try {
      names = fs.readdirSync(absDir, { encoding: 'buffer' }) as unknown as Buffer[];
    } catch {
      return true; // unreadable → we cannot promise it's empty of work
    }

    for (const name of names) {
      const rel = `${relDir}/${name.toString('latin1')}`;
      const abs = Buffer.concat([absDir, Buffer.from(path.sep), name]);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(abs);
      } catch {
        continue; // vanished under us
      }
      if (stat.isDirectory()) {
        if (await this.walkForUnversioned(abs, rel, isTracked)) return true;
        continue;
      }
      // A file git doesn't track is one the merge would delete with the directory.
      if (!isTracked(rel)) return true;
    }
    return false;
  }

  /** True ⟺ the nested repo has anything uncommitted — untracked, ignored, or
   *  modified. All three are destroyed along with the directory, and only the
   *  nested repo's own index can see them. Unreadable → assume the worst. */
  private async nestedRepoIsDirty(absDir: Buffer): Promise<boolean> {
    const dir = absDir.toString('utf8');
    if (!Buffer.from(dir, 'utf8').equals(absDir)) return true; // path isn't valid UTF-8 → can't cd into it
    try {
      const out = await runGitBytes(dir, ['status', '--porcelain', '--ignored', '-z']);
      return out.length > 0;
    } catch {
      return true;
    }
  }

  /** `<absDir>/<name>` as bytes. */
  private child(absDir: Buffer, name: string): Buffer {
    return Buffer.concat([absDir, Buffer.from(path.sep), Buffer.from(name)]);
  }

  /** Absolute path as BYTES — fs accepts a Buffer path and uses it verbatim, so a
   *  filename holding non-UTF-8 bytes is stat'd as the file that actually exists. */
  private abs(folder: string, relLatin1: string): Buffer {
    return Buffer.concat([
      Buffer.from(folder, 'utf8'),
      Buffer.from(path.sep, 'utf8'),
      Buffer.from(relLatin1, 'latin1'),
    ]);
  }

  /**
   * The working-tree paths that made git refuse the fast-forward: every path the
   * incoming commits touch that ALSO has local work on it. These are precisely
   * the files the user must commit, stash, or stop generating — naming them turns
   * "local base wasn't updated" from a recurring nag into a one-time fix.
   *
   * Advisory only: any git failure here yields an empty list rather than masking
   * the outcome we already know (the merge was refused).
   */
  private async mergeBlockingPaths(folder: string, baseBranch: string, remoteRef: string): Promise<string[]> {
    try {
      // Fast-forward ⇒ base is an ancestor of the remote tip, so this is exactly
      // the set of files the merged commits change.
      const incoming = new Set(await this.diffPaths(folder, baseBranch, remoteRef));
      if (incoming.size === 0) return [];
      const local = [
        ...(await this.nulPaths(folder, ['diff', '--name-only', '-z', 'HEAD'])),
        ...(await this.nulPaths(folder, ['ls-files', '--others', '--exclude-standard', '-z'])),
      ];
      return [...new Set(local.filter((p) => incoming.has(p)))].map(displayPath).sort();
    } catch (err) {
      if (err instanceof GitError) return [];
      throw err;
    }
  }

  /** Paths changed between two refs. */
  private async diffPaths(folder: string, from: string, to: string): Promise<string[]> {
    return this.nulPaths(folder, ['diff', '--name-only', '-z', from, to]);
  }

  /**
   * Run a git command that emits NUL-delimited paths and split it, KEEPING THE
   * BYTES. Returned strings are latin1 — one JS char per byte — so they compare,
   * hash, and convert back to Buffers exactly; {@link displayPath} decodes them
   * for humans, and never before.
   *
   * `-z` is not a nicety: git's default output C-quotes any path with a space, a
   * quote, or a non-ASCII byte (`"src/caf\303\251.ts"`), so a newline-split of
   * plain `--name-only` mangles exactly the filenames a user is most likely to
   * have. And decoding those bytes as UTF-8 is worse than mangling: a filename
   * with a stray 0xff byte becomes U+FFFD, `lstat` then misses the file that is
   * really there, and a collision check concludes the path is free — right before
   * git overwrites it.
   */
  private async nulPaths(folder: string, args: string[]): Promise<string[]> {
    const out = await runGitBytes(folder, args);
    return out
      .toString('latin1')
      .split('\0')
      .filter((p) => p.length > 0);
  }

  /**
   * True ⟺ git refused because it would have to overwrite the user's local work.
   * Anything else that makes a fast-forward fail is an operational fault, not a
   * dirty checkout, and must not be reported as one.
   */
  private isOverwriteRefusal(stderr: string): boolean {
    // Git's unpack-trees protections, all of which mean "your local work is in the
    // way" and none of which mean "git broke". Missing one sends the user chasing an
    // operational fault they don't have — and, worse, hides the file that's blocking
    // them. Wordings are stable across git versions; the merge runs under LC_ALL=C so
    // they are never translated out from under this matcher.
    return /would be overwritten by merge|untracked working tree files would be (overwritten|removed)|local changes to the following files|would lose untracked files in (it|them)|refusing to lose untracked file/i
      .test(stderr);
  }

  async getCommitDiff(projectId: string, sha: string): Promise<RepoCommitDiff> {
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error(`Invalid commit sha: ${sha}`);
    const folder = this.folder(projectId);

    const numstat = await runGit(folder, ['show', '--numstat', '--format=', '--no-color', sha]);
    const files: RepoFileStat[] = numstat
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((line) => {
        const [added, deleted, ...rest] = line.split('\t');
        const path = rest.join('\t');
        return {
          path,
          added: added === '-' ? null : Number(added),
          deleted: deleted === '-' ? null : Number(deleted),
        };
      });

    const patch = (await runGit(folder, ['show', '--format=', '--no-color', sha])).replace(/^\s+/, '');
    return { sha, files, patch };
  }

  // ---------------------------------------------------------------------------
  // Browsing code AT a revision (as opposed to diffing it)
  //
  // A diff only ever shows the lines that changed plus three of context. Review
  // of a financial change also asks "what does this file look like now?" — after
  // a PR merges, the thing worth reading is main, not the patch. These three
  // methods back that: resolve a ref, list a directory, read a file.
  // ---------------------------------------------------------------------------

  /** Blobs above this are not sent to a browser to render as text. */
  private static readonly MAX_BLOB_BYTES = 2 * 1024 * 1024;

  /**
   * Reject anything that isn't plainly a ref name.
   *
   * Refs reach git as command arguments, so a value starting with `-` would be
   * read as an OPTION (`--upload-pack=…`, `--output=…`). Everything downstream
   * uses the resolved commit SHA rather than the caller's string, but this is
   * the first gate and it matches the pattern the commits/branch-summary routes
   * already enforce.
   */
  private assertSafeRef(ref: string): void {
    if (!ref || !/^[\w./-]+$/.test(ref) || ref.startsWith('-')) {
      throw new RepoRefError('invalid_ref', `Invalid ref: ${ref}`);
    }
  }

  /**
   * Reject a path that tries to leave the repository or name an option.
   *
   * `git show <sha>:<path>` is already scoped to the commit's tree, so `..`
   * cannot reach the filesystem — but a caller should still never be able to
   * ask for one, and `-`-leading paths would again be read as options.
   */
  private assertSafePath(p: string): void {
    if (p === '') return; // the repository root
    const bad =
      p.startsWith('/') ||
      p.startsWith('-') ||
      p.includes('\0') ||
      p.split('/').some((seg) => seg === '..' || seg === '.');
    if (bad) throw new RepoRefError('invalid_path', `Invalid path: ${p}`);
  }

  /**
   * Resolve a ref to the commit it names, in the workspace's own checkout.
   *
   * Candidates are tried in an EXPLICIT order — local branch, then remote
   * branch, then whatever else the string names:
   *
   *  1. `refs/heads/<ref>`          the local branch
   *  2. `refs/remotes/origin/<ref>` the remote branch. After a PR merges, `main`
   *     may exist only as a remote-tracking ref in a workspace that never
   *     checked it out, and "review the final code in main" must work there.
   *  3. `<ref>`                     a tag, or a raw commit sha
   *
   * Fully-qualifying the first two matters: git's own precedence puts tags
   * ABOVE remote-tracking branches, so a bare `release` in a repo holding both
   * a `release` tag and `origin/release` resolves the TAG. The API would then
   * report `ref: "release"` while serving a different (probably older) tree —
   * a reviewer reading the wrong revision under a branch's name.
   *
   * Everything downstream uses the SHA this returns, never the caller's string.
   */
  async resolveRef(projectId: string, ref: string): Promise<string> {
    this.assertSafeRef(ref);
    const folder = this.folder(projectId);
    for (const candidate of [`refs/heads/${ref}`, `refs/remotes/origin/${ref}`, ref]) {
      try {
        const sha = (await runGit(folder, ['rev-parse', '--verify', '--quiet', `${candidate}^{commit}`])).trim();
        if (sha) return sha;
      } catch {
        // rev-parse exits non-zero for an unknown ref; try the next candidate.
      }
    }
    throw new RepoRefError('unknown_ref', `Unknown ref: ${ref}`);
  }

  /**
   * List one directory of the repository at `ref`. `path` is '' for the root.
   *
   * `-z` keeps filenames raw: git quotes and escapes non-ASCII names in its
   * default output, which would hand the client a path that doesn't name the
   * file.
   */
  async getTree(projectId: string, ref: string, dirPath = ''): Promise<RepoTree> {
    this.assertSafePath(dirPath);
    const folder = this.folder(projectId);
    const sha = await this.resolveRef(projectId, ref);

    const args = ['ls-tree', '-l', '-z', sha];
    if (dirPath) args.push('--', `${dirPath.replace(/\/+$/, '')}/`);
    const raw = await runGitBytes(folder, args);

    const entries: RepoTreeEntry[] = [];
    for (const record of raw.toString('utf8').split('\0')) {
      if (!record) continue;
      // "<mode> SP <type> SP <object> SP<pad> <size> TAB <path>"
      const tab = record.indexOf('\t');
      if (tab === -1) continue;
      const meta = record.slice(0, tab).trim().split(/\s+/);
      const [, type, , size] = meta;
      if (type !== 'blob' && type !== 'tree') continue; // skip submodules (commit)
      const full = record.slice(tab + 1);
      entries.push({
        name: full.split('/').pop() || full,
        path: full,
        type: type === 'tree' ? 'dir' : 'file',
        size: type === 'blob' && /^\d+$/.test(size ?? '') ? Number(size) : null,
      });
    }

    // Directories first, then files, each A→Z — the ordering every file
    // explorer uses, and the one `buildFileTree` already produces for diffs.
    entries.sort((a, b) =>
      a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1,
    );
    return { ref, sha, path: dirPath, entries };
  }

  /** Cap on the recursive path listing — a "go to file" index, not a repo dump. */
  private static readonly MAX_PATHS = 20000;

  /**
   * Every file path in the repository at `ref`, for a "go to file" index.
   *
   * One `ls-tree -r` beats walking directories one request at a time, and paths
   * alone are small even for a large repository. Capped, with the cap reported,
   * so a monorepo can never turn this into an unbounded response.
   */
  async listPaths(projectId: string, ref: string): Promise<RepoPaths> {
    const folder = this.folder(projectId);
    const sha = await this.resolveRef(projectId, ref);
    const raw = await runGitBytes(folder, ['ls-tree', '-r', '--name-only', '-z', sha]);
    const all = raw.toString('utf8').split('\0').filter(Boolean);
    const truncated = all.length > ProjectRepoService.MAX_PATHS;
    const paths = (truncated ? all.slice(0, ProjectRepoService.MAX_PATHS) : all).sort((a, b) =>
      a.localeCompare(b),
    );
    return { ref, sha, paths, truncated };
  }

  /** Read one file at `ref`. Binary and oversized blobs return empty content with a flag. */
  async getBlob(projectId: string, ref: string, filePath: string): Promise<RepoBlob> {
    this.assertSafePath(filePath);
    if (!filePath) throw new RepoRefError('invalid_path', 'A file path is required');
    const folder = this.folder(projectId);
    const sha = await this.resolveRef(projectId, ref);
    const object = `${sha}:${filePath}`;

    let type: string;
    try {
      type = (await runGit(folder, ['cat-file', '-t', object])).trim();
    } catch {
      throw new RepoRefError('not_found', `No such file at ${ref}: ${filePath}`);
    }
    if (type === 'tree') throw new RepoRefError('is_directory', `${filePath} is a directory`);
    if (type !== 'blob') throw new RepoRefError('not_found', `Not a file at ${ref}: ${filePath}`);

    // Size first, so an enormous blob is refused without reading it into memory.
    const size = Number((await runGit(folder, ['cat-file', '-s', object])).trim());
    if (Number.isFinite(size) && size > ProjectRepoService.MAX_BLOB_BYTES) {
      return { ref, sha, path: filePath, content: '', size, isBinary: false, tooLarge: true };
    }

    const bytes = await runGitBytes(folder, ['cat-file', 'blob', object]);
    // Git's own heuristic: a NUL in the first 8000 bytes means binary.
    const isBinary = bytes.subarray(0, 8000).includes(0);
    return {
      ref,
      sha,
      path: filePath,
      content: isBinary ? '' : bytes.toString('utf8'),
      size: Number.isFinite(size) ? size : bytes.length,
      isBinary,
      tooLarge: false,
    };
  }

  /**
   * The commit of the project's trunk — its base branch (the override, else
   * origin's default head, else master/main). This is the committed product a
   * support study reads: never the working tree, so untracked and ignored
   * files (a local `.env`, build output) are out of reach by construction.
   */
  async trunkSha(projectId: string): Promise<string> {
    const folder = this.folder(projectId);
    const base = await this.resolveBaseBranch(folder, '', this.projects.get(projectId)?.baseBranchOverride ?? null);
    if (!base) throw new RepoRefError('unknown_ref', `Project ${projectId} has no base branch`);
    return this.resolveRef(projectId, base);
  }

  /** Cap on lines `grep` returns, and on each line's length. */
  private static readonly MAX_GREP_LINE = 300;

  /**
   * Case-insensitive fixed-string search of the tree at `sha` (`git grep`,
   * binaries skipped). Returns `path:line: text` hits, at most `limit`.
   */
  async grep(projectId: string, sha: string, query: string, limit = 50): Promise<{ hits: string[]; truncated: boolean }> {
    this.assertSafeRef(sha);
    const folder = this.folder(projectId);
    // `-e` keeps a query that starts with "-" a pattern, never an option.
    const { code, stdout, stderr } = await runGitExit(folder, ['grep', '-n', '-I', '-F', '-i', '--no-color', '-e', query, sha]);
    if (code === 1) return { hits: [], truncated: false }; // no match
    if (code !== 0) throw new GitError('git grep failed', stderr);
    const prefix = `${sha}:`;
    const lines = stdout.split('\n').filter(Boolean);
    const hits = lines.slice(0, limit).map((line) => {
      const hit = line.startsWith(prefix) ? line.slice(prefix.length) : line;
      return hit.length > ProjectRepoService.MAX_GREP_LINE ? `${hit.slice(0, ProjectRepoService.MAX_GREP_LINE)}…` : hit;
    });
    return { hits, truncated: lines.length > limit };
  }

  /** Options shared by every "link a remote into this folder" entry point. */
  private linkOpts = (opts: LinkRepoOpts) => ({
    installationId: opts.installationId,
    repoOwner: opts.owner,
    repoName: opts.repo,
    defaultBranch: opts.defaultBranch,
    linkedAt: Date.now(),
    linkedByUserId: opts.linkedByUserId,
    autoMergeUserIds: opts.autoMergeUserIds,
  });

  /**
   * Clone `opts` into an assumed-empty `folder` with a short-lived install token,
   * then strip the token from the stored origin and persist + mirror the link.
   * Shared by {@link cloneAndLink} (asserts empty first) and
   * {@link replaceAndLink} (empties the folder first).
   */
  private async cloneAndPersist(projectId: string, folder: string, opts: LinkRepoOpts): Promise<void> {
    fs.mkdirSync(folder, { recursive: true });
    const { token } = await this.github!.tokenFor({ installationId: opts.installationId, owner: opts.owner, repo: opts.repo });
    const authed = authedHttpsUrl(opts.cloneUrl, token);
    await runGit(folder, ['clone', authed, '.']);
    await runGit(folder, ['remote', 'set-url', 'origin', opts.cloneUrl]);

    this.linkStore!.setGithubLink(projectId, this.linkOpts(opts));
    await this.syncLinkToCloud(projectId, { installationId: opts.installationId, repoOwner: opts.owner, repoName: opts.repo });
  }

  async cloneAndLink(projectId: string, opts: LinkRepoOpts): Promise<void> {
    if (!this.linkStore || !this.github) throw new Error('GitHub linking not configured');
    const folder = this.folder(projectId);
    await this.assertCanCloneIntoFolder(folder, { owner: opts.owner, repo: opts.repo });
    await this.cloneAndPersist(projectId, folder, opts);
  }

  /** Recursively delete every entry inside `folder`, leaving the folder itself. */
  private emptyFolder(folder: string): void {
    if (!fs.existsSync(folder)) return;
    for (const entry of fs.readdirSync(folder)) {
      fs.rmSync(path.join(folder, entry), { recursive: true, force: true });
    }
  }

  /**
   * DESTRUCTIVE: discard whatever is in the project folder, then clone the repo
   * fresh into it. The "Replace with repo contents" path for a folder that has
   * files but isn't a git checkout — the caller (UI) confirms the data loss.
   */
  async replaceAndLink(projectId: string, opts: LinkRepoOpts): Promise<void> {
    if (!this.linkStore || !this.github) throw new Error('GitHub linking not configured');
    const folder = this.folder(projectId);
    this.emptyFolder(folder);
    await this.cloneAndPersist(projectId, folder, opts);
  }

  /**
   * Non-destructive "adopt" of a folder that has files but is not yet a git
   * repo: initialize git in place, wire up the GitHub origin, and (when the repo
   * already has the default branch) point HEAD at its tip so the user's existing
   * files surface as uncommitted changes they can review/commit/push — nothing
   * on disk is deleted or overwritten. When the repo is empty (no default
   * branch), the files simply become the unborn branch's initial content.
   *
   * Only valid for a non-empty, non-git folder: an empty folder should
   * {@link cloneAndLink}, an existing checkout should {@link connect}.
   */
  async adoptAndLink(projectId: string, opts: LinkRepoOpts): Promise<void> {
    if (!this.linkStore || !this.github) throw new Error('GitHub linking not configured');
    const folder = this.folder(projectId);
    if (this.isEmptyFolder(folder)) {
      throw new RepoLinkError('folder_empty', 'This folder is empty — clone the repo instead of adopting.');
    }
    const branch = opts.defaultBranch || 'main';
    if (await this.isGitWorkTree(folder)) {
      // A repo with commits has history to keep: that's publishAndLink. One that
      // was only ever `git init`'d has nothing git-wise to lose, so it is adopted
      // exactly like a folder without git.
      if (await this.refExists(folder, 'HEAD')) {
        throw new RepoLinkError('already_git', 'This folder is already a git repository — link it directly.');
      }
      await this.assertRepoHasNoGithubLink(folder, opts);
      await this.retireOrigin(folder);
      await runGit(folder, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    } else {
      try {
        await runGit(folder, ['init', '-b', branch]);
      } catch {
        // Older git without `-b`: init then rename the unborn HEAD.
        await runGit(folder, ['init']);
        await runGit(folder, ['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
      }
    }

    const { token } = await this.github.tokenFor({ installationId: opts.installationId, owner: opts.owner, repo: opts.repo });
    const authed = authedHttpsUrl(opts.cloneUrl, token);
    await runGit(folder, ['remote', 'add', 'origin', authed]);
    try {
      await runGit(folder, ['fetch', 'origin']);
    } finally {
      // Strip the token from the stored origin no matter how fetch went.
      await runGit(folder, ['remote', 'set-url', 'origin', opts.cloneUrl]);
    }

    // If the repo actually has the default branch, adopt its history: move the
    // local branch onto that tip while leaving the working tree untouched
    // (`--mixed`), so the user's files read as changes against the real repo.
    const remoteRef = `origin/${branch}`;
    if (await this.refExists(folder, remoteRef)) {
      await runGit(folder, ['reset', '--mixed', remoteRef]);
      try {
        await runGit(folder, ['branch', `--set-upstream-to=${remoteRef}`, branch]);
      } catch (err) {
        if (!(err instanceof GitError)) throw err; // best-effort upstream tracking
      }
    }

    this.linkStore.setGithubLink(projectId, this.linkOpts(opts));
    await this.syncLinkToCloud(projectId, { installationId: opts.installationId, repoOwner: opts.owner, repoName: opts.repo });
  }

  /**
   * "Publish" a folder that already has commits but no GitHub repo: push its
   * current branch to the repo and make that repo its origin. Nothing in the
   * working tree or local history changes, so the repo's history is the folder's.
   *
   * The repo must be empty (RunHQ creates one with `autoInit: false` for this) or
   * already hold history the folder descends from. A repo with commits of its own
   * is refused rather than force-pushed or merged: neither is ours to decide.
   *
   * The push goes through a throwaway remote, not a URL argument, because
   * GitError's message quotes the arguments and reaches the client: the token must
   * never be in them. Origin is only touched once the push landed, so any refusal
   * leaves the folder exactly as it was.
   */
  async publishAndLink(projectId: string, opts: LinkRepoOpts): Promise<void> {
    if (!this.linkStore || !this.github) throw new Error('GitHub linking not configured');
    const folder = this.folder(projectId);
    await this.assertRepoHasNoGithubLink(folder, opts);
    if (!(await this.refExists(folder, 'HEAD'))) {
      throw new RepoLinkError('no_commits', 'This folder has no commits to push yet.');
    }

    // Detached HEAD has no branch name of its own to publish under.
    const currentBranch = (await runGit(folder, ['branch', '--show-current'])).trim();
    const branch = currentBranch || opts.defaultBranch;
    const { token } = await this.github.tokenFor({ installationId: opts.installationId, owner: opts.owner, repo: opts.repo });
    const authed = authedHttpsUrl(opts.cloneUrl, token);
    const fullName = `${opts.owner}/${opts.repo}`;

    let remoteWasEmpty = false;
    await runGit(folder, ['remote', 'remove', PUBLISH_REMOTE]).catch(() => {}); // left by a crashed publish
    try {
      await runGit(folder, ['remote', 'add', PUBLISH_REMOTE, authed]);
      remoteWasEmpty = (await runGit(folder, ['ls-remote', '--heads', PUBLISH_REMOTE])).trim() === '';
      if (!remoteWasEmpty) {
        await runGit(folder, ['fetch', '--no-tags', PUBLISH_REMOTE, `refs/heads/${opts.defaultBranch}`]);
        if (!(await this.isAncestor(folder, 'FETCH_HEAD', 'HEAD'))) {
          throw new RepoLinkError(
            'unrelated_history',
            `${fullName} has commits this folder doesn't have, so this folder's commits can't be pushed to it. Pick an empty repository, or create a new one.`,
          );
        }
      }
      await runGit(folder, ['push', PUBLISH_REMOTE, `HEAD:refs/heads/${branch}`]);
    } catch (err) {
      if (!(err instanceof GitError)) throw err;
      throw new RepoLinkError('push_failed', `Couldn't push this folder's commits to ${fullName}: ${err.stderr.replaceAll(token, '***').trim()}`);
    } finally {
      await runGit(folder, ['remote', 'remove', PUBLISH_REMOTE]).catch(() => {});
    }

    // Pushed: the repo is now this folder's origin, whatever happens below.
    await this.retireOrigin(folder);
    await runGit(folder, ['remote', 'add', 'origin', opts.cloneUrl]);
    if (currentBranch) {
      // `origin/<branch>` is the commit just pushed, so no network is needed; the
      // next fetch fills in the rest of the tracking refs.
      await runGit(folder, ['update-ref', `refs/remotes/origin/${branch}`, 'HEAD']);
      await runGit(folder, ['branch', `--set-upstream-to=origin/${branch}`, branch]);
    }

    // GitHub reports `main` for an empty repo whatever was then pushed to it, and
    // makes the first pushed branch the default: that branch is the real answer.
    const defaultBranch = remoteWasEmpty ? branch : opts.defaultBranch;
    this.linkStore.setGithubLink(projectId, this.linkOpts({ ...opts, defaultBranch }));
    await this.syncLinkToCloud(projectId, { installationId: opts.installationId, repoOwner: opts.owner, repoName: opts.repo });
  }

  /**
   * Refuse a repo that isn't this folder's own, or that already has a GitHub
   * origin: wiring a new origin there would hijack a parent repo's config or
   * silently repoint a real checkout.
   */
  private async assertRepoHasNoGithubLink(folder: string, target: { owner: string; repo: string }): Promise<void> {
    if ((await runGit(folder, ['rev-parse', '--show-cdup'])).trim() !== '') {
      throw new RepoLinkError('not_repo_root', 'This folder is inside another git repository, so it can\'t be linked on its own.');
    }
    const existing = await this.tryReadGithubOrigin(folder);
    if (!existing) return;
    if (this.sameGithubRepo(existing, target)) {
      throw new RepoLinkError('same_repo_exists', 'This folder already contains this GitHub repo.', { owner: existing.owner, repo: existing.repo });
    }
    throw new RepoLinkError(
      'different_repo',
      `This folder is linked to ${existing.owner}/${existing.repo}, not ${target.owner}/${target.repo}.`,
      { owner: existing.owner, repo: existing.repo },
    );
  }

  /** Keep a non-GitHub `origin` under another name, freeing `origin` for the linked repo. */
  private async retireOrigin(folder: string): Promise<void> {
    const remotes = new Set((await runGit(folder, ['remote'])).split('\n').map((r) => r.trim()).filter(Boolean));
    if (!remotes.has('origin')) return;
    let name = 'previous-origin';
    for (let n = 2; remotes.has(name); n++) name = `previous-origin-${n}`;
    await runGit(folder, ['remote', 'rename', 'origin', name]);
  }

  /** Whether `ancestor` is reachable from `descendant`. */
  private async isAncestor(folder: string, ancestor: string, descendant: string): Promise<boolean> {
    const args = ['merge-base', '--is-ancestor', ancestor, descendant];
    const { code, stderr } = await runGitExit(folder, args);
    if (code === 0) return true;
    if (code === 1) return false; // git's answer: not an ancestor
    throw new GitError(`git ${args.join(' ')} failed`, stderr); // a bad ref or repo is no answer at all
  }

  /** Whether `folder` is inside a git work tree. */
  private async isGitWorkTree(folder: string): Promise<boolean> {
    try {
      await runGit(folder, ['rev-parse', '--is-inside-work-tree']);
      return true;
    } catch (err) {
      if (err instanceof GitError) return false;
      throw err;
    }
  }

  async connect(projectId: string, opts: { installationId: number; linkedByUserId: string | null; owner?: string; repo?: string; defaultBranch?: string | null; autoMergeUserIds?: string[] }): Promise<void> {
    if (!this.linkStore) throw new Error('GitHub linking not configured');
    const folder = this.folder(projectId);
    const parsed = await this.readGithubOrigin(folder);
    if (!parsed) throw new Error('origin remote is not a GitHub repo');
    if (opts.owner && opts.repo && !this.sameGithubRepo(parsed, { owner: opts.owner, repo: opts.repo })) {
      throw new RepoLinkError(
        'different_repo',
        `This folder is linked to ${parsed.owner}/${parsed.repo}, not ${opts.owner}/${opts.repo}.`,
        { owner: parsed.owner, repo: parsed.repo },
      );
    }
    // The repo's DEFAULT branch — the branch PRs target and per-ticket worktrees
    // fork from. Resolve it authoritatively: the caller's GitHub-API value, else
    // the remote's recorded default head (origin/HEAD), else 'main'.
    //
    // NEVER the locally checked-out branch. A workspace connected while parked on
    // a feature branch would otherwise record THAT branch as the repo default, so
    // every later worktree forks from — and every post-merge base-sync reconciles
    // — the wrong branch. That is exactly how one workspace ended up with a stored
    // default of `feat/…` while its PRs merged into `main`, leaving local `main`
    // stale after every merge.
    const defaultBranch =
      opts.defaultBranch?.trim()
      || (await this.remoteHeadBranch(folder))
      || 'main';
    this.linkStore.setGithubLink(projectId, {
      installationId: opts.installationId,
      repoOwner: parsed.owner,
      repoName: parsed.repo,
      defaultBranch,
      linkedAt: Date.now(),
      linkedByUserId: opts.linkedByUserId,
      autoMergeUserIds: opts.autoMergeUserIds,
    });
    await this.syncLinkToCloud(projectId, { installationId: opts.installationId, repoOwner: parsed.owner, repoName: parsed.repo });
  }

  /**
   * The remote's default branch as the local clone recorded it: `origin/HEAD`
   * resolved to `refs/remotes/origin/<branch>`, with the `origin/` prefix
   * stripped. Null when origin/HEAD isn't set (e.g. a repo wired up with
   * `git remote add` + fetch rather than `git clone`, which never writes it).
   */
  private async remoteHeadBranch(folder: string): Promise<string | null> {
    try {
      const head = (await runGit(folder, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).trim();
      return head ? head.replace(/^origin\//, '') : null;
    } catch (err) {
      if (err instanceof GitError) return null; // origin/HEAD not configured
      throw err;
    }
  }

  async unlink(projectId: string): Promise<void> {
    if (!this.linkStore) throw new Error('GitHub linking not configured');
    this.linkStore.clearGithubLink(projectId);
    if (this.github?.removeProjectRepo) {
      try {
        await this.github.removeProjectRepo(projectId);
      } catch (err) {
        console.warn(`[ProjectRepoService] failed to remove cloud repo link for ${projectId}:`, err);
      }
    }
  }

  /**
   * Idempotent boot backfill: push every already-linked project's repo up to the
   * cloud mirror, so existing links appear in the cross-server PR aggregate
   * without needing a re-link. Best-effort per project.
   */
  async backfillCloudLinks(
    projects: Array<{
      id: string;
      name?: string;
      baseBranchOverride?: string | null;
      github?: { installationId?: number; repoOwner?: string; repoName?: string } | null;
    }>,
  ): Promise<void> {
    const syncProjectRepo = this.github?.syncProjectRepo?.bind(this.github);
    if (!syncProjectRepo) return;
    for (const p of projects) {
      const g = p.github;
      if (g?.installationId && g.repoOwner && g.repoName) {
        try {
          await syncProjectRepo({
            projectId: p.id,
            installationId: g.installationId,
            owner: g.repoOwner,
            repo: g.repoName,
            projectName: p.name ?? null,
            baseBranchOverride: p.baseBranchOverride ?? null,
          });
        } catch (err) {
          console.warn(`[ProjectRepoService] backfill sync failed for ${p.id}:`, err);
        }
      }
    }
  }
}
