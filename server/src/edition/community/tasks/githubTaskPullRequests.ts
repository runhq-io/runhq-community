/**
 * GitHubTaskPullRequests — Community's {@link TaskPullRequests}: opens, links
 * and promotes a ticket branch's pull request through this server's own GitHub
 * credentials (the edition's {@link PullRequestOpener}).
 *
 * A port of the cloud's `openPullRequestForReadyTask` and its helpers — same modes, same decisions, same
 * `pr_linked` / `branch_pushed` records, same answers — adapted to the one
 * thing Community lacks: a GitHub push webhook. In the cloud the webhook records
 * `branch_pushed` the moment a ticket branch reaches GitHub, and this flow only
 * falls back to asking GitHub when a ready signal names a branch the webhook
 * missed. Here nothing records a push unless this flow does, so every request
 * (the manual Open PR button too, which names no branch) first looks for its
 * branch on GitHub — the ready signal's `recoverBranch`, else the branch of
 * the job bound to the ticket — and records it the way the webhook would have
 * ({@link branchPushedEntry}).
 */
import { todoStatusRank, type CanonicalTask, type CanonicalTaskActivityEntry } from '@runhq/server-protocol';
import type { GitHubCredentials, PrOpenResult, PullRequestOpener, RepoRef } from '../../contracts.js';
import type { PullRequestOpenRequest, PullRequestTaskAccess, TaskPullRequests } from './pullRequests.js';

/** A project's GitHub link as it stands NOW: the repository, and the project's base-branch override (null = the repo's default). */
export interface ProjectRepoLink {
  repo: RepoRef;
  baseBranch: string | null;
}

/**
 * A pull request this flow opened, adopted or un-drafted for a ticket — what the
 * cloud pushes to the workspace as `pr-linked` (be `notifyPrLinked`), so the
 * job's "PR #N" chip and Merge button update live.
 */
export interface TaskPullRequestLinked {
  taskId: string;
  /** The ticket's project (null when it has none recorded). */
  projectId: string | null;
  /** The workspace job bound to the ticket, when one is. */
  jobId: string | null;
  branch: string;
  number: number;
  url: string;
  state: 'open';
  isDraft: boolean;
}

export interface GitHubTaskPullRequestsOptions {
  /** This server's GitHub access (Community: `LocalGitHubCredentials`). */
  github: PullRequestOpener & Pick<GitHubCredentials, 'getRepo'>;
  /** A project's CURRENT GitHub link, or null when the project has none (or does not exist). */
  repoOf: (projectId: string) => ProjectRepoLink | null;
  /** The git branch of a workspace job, or null (no such job, or it works in the shared checkout without one). */
  branchOfJob: (jobId: string) => string | null;
  /**
   * Told of every pull request linked or un-drafted (cloud: `notifyPrLinked`). Best-effort: a
   * failure is logged and never undoes or fails the pull request. Absent = nobody is told.
   */
  onPullRequestLinked?: (event: TaskPullRequestLinked) => void | Promise<void>;
}

// ---------------------------------------------------------------------------
// Shared rules (ported from be githubRoutes.ts)
// ---------------------------------------------------------------------------

const TICKET_RE = /ticket-([0-9a-f]{4,32})/i;

/** The ticket shortId a git branch names, or null when it names none (cloud: `extractTicketShortId`). */
export function extractTicketShortId(branch: string): string | null {
  const m = TICKET_RE.exec(branch);
  return m ? m[1].toLowerCase() : null;
}

/**
 * The `branch_pushed` activity row, built exactly as the cloud's push webhook and
 * its recovery build it (be `branchPushedEntry`), so every reader sees one shape.
 * `installationId` is the cloud's GitHub App installation: null in Community.
 */
export function branchPushedEntry(fields: {
  shortId: string;
  owner: string;
  repo: string;
  branch: string;
  base: string;
  installationId: number | null;
  projectId: string | null;
  title: string;
}): { content: string; metadata: Record<string, unknown> & { branch: string } } {
  return { content: `Branch ${fields.branch} pushed`, metadata: { ...fields } };
}

/**
 * The branch a project's pull requests target: its own base-branch override,
 * else the repository's default. Both inputs must be CURRENT — the PR follows
 * policy as it stands when it opens (be `resolveProjectBase`).
 */
export function resolveProjectBase(
  baseBranchOverride: string | null | undefined,
  githubDefaultBranch: string | null | undefined,
): string | null {
  return baseBranchOverride?.trim() || githubDefaultBranch?.trim() || null;
}

const TRANSIENT_GITHUB_PR_ERROR =
  'GitHub returned an unexpected HTML error page while opening the pull request. This is usually temporary. Retry opening the pull request in a minute.';

/** A GitHub failure as a sentence a person can act on (be `normalizeReadyPrError`). */
export function normalizeReadyPrError(raw: string | null | undefined): string {
  const text = (raw ?? '').trim();
  if (!text) return 'GitHub rejected the request.';
  if (/<!doctype\s+html\b|<html[\s>]|<!--\s*Hello future GitHubber!/i.test(text)) return TRANSIENT_GITHUB_PR_ERROR;
  return text;
}

export const NO_PUSHED_COMMITS_REASON =
  'No pushed commits found for this branch yet — commit and push your changes, then try again.';
export const NO_GITHUB_LINK_REASON =
  'This project isn’t connected to a GitHub repository, so a pull request can’t be opened. Link the project to a repository and try again.';
export const INVALID_BRANCH_REASON = "This branch can't be opened as a pull request (missing or invalid branch info).";
export const PR_ALREADY_OPEN_REASON = 'A pull request is already open for this branch.';
export const NO_PR_TO_MARK_READY_REASON = 'No open pull request to mark ready.';

type Activity = Pick<CanonicalTaskActivityEntry, 'type' | 'metadata'>;

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Did the coder EXPLICITLY signal ready for review for this branch? Only the
 * durable stamp counts — never `status === 'done'`, which a person marking the
 * ticket done or heuristic job completion also produce (be `readySignalled`).
 * A stamp for a different branch says nothing about this one; a stamp with no
 * branch (an older caller) is ticket-wide.
 */
function readySignalled(readyForReviewAt: number | null, stampedBranch: string | null, branch: string): boolean {
  if (readyForReviewAt == null) return false;
  return stampedBranch == null || stampedBranch === branch;
}

/** Whether the branch has a live (open) linked PR. PRs recorded before `state` existed count as open. */
function hasOpenLinkedPr(activity: Activity[], branch: string): boolean {
  return activity.some((a) =>
    a.type === 'pr_linked'
    && typeof a.metadata?.number === 'number'
    && (a.metadata?.state ?? 'open') === 'open'
    && a.metadata?.repoBranch === branch);
}

/** Whether a PR of this branch already MERGED: follow-up work on it is past its draft phase. */
function hasMergedLinkedPr(activity: Activity[], branch: string): boolean {
  return activity.some((a) =>
    a.type === 'pr_linked'
    && typeof a.metadata?.number === 'number'
    && a.metadata?.state === 'merged'
    && a.metadata?.repoBranch === branch);
}

function isLinked(activity: Activity[], prNumber: number): boolean {
  return activity.some((a) => a.type === 'pr_linked' && a.metadata?.number === prNumber);
}

/**
 * The status a ticket takes when a READY pull request opens for it (be
 * `taskStatusForPrStep(current, 'done')`): below `done` advances to `done`;
 * shipped (`merged`, `deployed:*`) restarts the round at `done`; `done` /
 * `reviewed` are left alone.
 */
function statusForOpenedReadyPr(current: string): 'done' | null {
  const rank = todoStatusRank(current);
  const doneRank = todoStatusRank('done');
  if (rank < doneRank) return 'done';
  const shipped = rank >= todoStatusRank('merged');
  return shipped && rank > doneRank ? 'done' : null;
}

const headKey = (owner: string, repo: string, head: string) =>
  JSON.stringify([owner.toLowerCase(), repo.toLowerCase(), head]);

/**
 * Runs work one at a time per key, in arrival order. A key's entry is dropped
 * once its last holder finishes, so the map holds only keys in use.
 */
class KeyedSerializer {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(fn);
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}

// ---------------------------------------------------------------------------
// The opener
// ---------------------------------------------------------------------------

/**
 * One per server: the per-(repo, head) serialization that keeps two callers
 * from opening two pull requests for one branch lives in the instance.
 */
export class GitHubTaskPullRequests implements TaskPullRequests {
  private readonly github: GitHubTaskPullRequestsOptions['github'];
  private readonly repoOf: GitHubTaskPullRequestsOptions['repoOf'];
  private readonly branchOfJob: GitHubTaskPullRequestsOptions['branchOfJob'];
  private readonly onPullRequestLinked: GitHubTaskPullRequestsOptions['onPullRequestLinked'];
  private readonly heads = new KeyedSerializer();

  constructor(opts: GitHubTaskPullRequestsOptions) {
    this.github = opts.github;
    this.repoOf = opts.repoOf;
    this.branchOfJob = opts.branchOfJob;
    this.onPullRequestLinked = opts.onPullRequestLinked;
  }

  /**
   * mode 'draft' (Open/New PR): ensure a PR exists. Born a draft, status left
   *   alone — EXCEPT when the branch's previous PR merged (follow-up work) or
   *   the coder already stamped the branch ready: then it opens (or is
   *   promoted) ready, and a follow-up restarts the ticket's round at `done`.
   * mode 'ready' (ready signal / done): un-draft the branch's open PR (or open
   *   one, when `createIfMissing`), make sure it is linked, keep the ticket
   *   `done`, and un-draft the ticket's other open draft PRs.
   */
  async open(request: PullRequestOpenRequest): Promise<PrOpenResult> {
    try {
      return await this.openOrPromote(request);
    } catch (err) {
      const message = normalizeReadyPrError((err as Error)?.message);
      console.warn('[GitHubTaskPullRequests] failed to open/ready the pull request', { taskId: request.task.id, mode: request.mode, err: message });
      return { status: 'error', message };
    }
  }

  private linkOf(projectId: string | null | undefined): ProjectRepoLink | null {
    return projectId ? this.repoOf(projectId) : null;
  }

  /** The base the link's PRs target now: its override, else the repo's live default, else `fallback`. */
  private async liveBase(link: ProjectRepoLink, fallback: string | null, taskId: string): Promise<string | null> {
    if (link.baseBranch?.trim()) return resolveProjectBase(link.baseBranch, null);
    const liveDefault = await this.github.getRepo(link.repo)
      .then((r) => r.default_branch)
      .catch((err) => {
        console.warn('[GitHubTaskPullRequests] live default-branch lookup failed — using the recorded base', {
          owner: link.repo.owner, repo: link.repo.repo, taskId, err: (err as Error)?.message,
        });
        return null;
      });
    return resolveProjectBase(null, readString(liveDefault) ?? fallback);
  }

  private async openOrPromote(req: PullRequestOpenRequest): Promise<PrOpenResult> {
    const { task, tasks, mode, createIfMissing } = req;
    const taskId = task.id;
    const taskLink = this.linkOf(task.workspaceProjectId);
    let activity = await tasks.listActivity(taskId);

    // Community has no push webhook: the branch this request is about is recorded here, if GitHub has it.
    const candidate = readString(req.recoverBranch)
      ?? (req.workspaceJobId ? readString(this.branchOfJob(req.workspaceJobId)) : null);
    if (candidate
      && !activity.some((a) => a.type === 'branch_pushed' && a.metadata?.branch === candidate)
      && await this.recoverUnrecordedPush(task, candidate, taskLink, tasks)) {
      activity = await tasks.listActivity(taskId);
    }

    const metadata = [...activity].reverse().find((a) => a.type === 'branch_pushed' && a.metadata)?.metadata ?? null;
    if (!metadata) return { status: 'skipped', reason: NO_PUSHED_COMMITS_REASON };

    const branch = readString(metadata.branch);
    const recordedBase = readString(metadata.base);
    const title = readString(metadata.title) ?? 'RunHQ ticket';
    const shortId = readString(metadata.shortId) ?? taskId.slice(0, 8);
    const projectId = task.workspaceProjectId ?? readString(metadata.projectId);

    // WHERE the PR opens is the project's link as it stands NOW, never the repo recorded with the push:
    // a project can be relinked after its branch was pushed. The branch and title are history.
    const link = taskLink ?? this.linkOf(readString(metadata.projectId));
    if (!link) return { status: 'skipped', reason: NO_GITHUB_LINK_REASON };
    const { owner, repo } = link.repo;
    const base = await this.liveBase(link, recordedBase, taskId);
    if (!owner || !repo || !branch || !base || branch === base) {
      return { status: 'skipped', reason: INVALID_BRANCH_REASON };
    }

    const announce = (number: number, url: string, isDraft: boolean, onBranch = branch) =>
      this.announce({ taskId, projectId, jobId: req.workspaceJobId, branch: onBranch, number, url, state: 'open', isDraft });

    // Find-or-create is serialized per (repo, head): GitHub accepts concurrent creates for one head, so
    // "no open PR? → create" is only safe when one caller at a time asks it.
    const ensurePullRequest = async (): Promise<PrOpenResult> => {
      // Re-read under the lock: a caller that waited must see what the holder linked.
      activity = await tasks.listActivity(taskId);
      const existing = await this.github.findOpenPullRequestByHead(link.repo, branch);

      if (mode === 'draft') {
        const afterMerge = hasMergedLinkedPr(activity, branch);
        // The coder already declared this branch ready (the stamp, never the status): it must not be born locked.
        const openReady = afterMerge || readySignalled(req.readyForReviewAt, req.readyForReviewBranch, branch);
        if (existing) {
          // Linked only AFTER any promotion succeeded: an open row for a PR still in draft would stop the
          // promotion from ever being retried.
          const linkExisting = async () => {
            if (!isLinked(activity, existing.number)) await this.writePrLinked(tasks, taskId, branch, existing.number, existing.url);
          };
          if (existing.isDraft && openReady) {
            await this.github.markPullRequestReady(link.repo, existing.number);
            await linkExisting();
            if (afterMerge) await this.restartRoundForFollowupPr(tasks, taskId);
            await announce(existing.number, existing.url, false);
            console.info(
              afterMerge
                ? '[GitHubTaskPullRequests] promoted the existing draft PR to ready (a previous PR already merged)'
                : '[GitHubTaskPullRequests] promoted the existing draft PR to ready (the ticket had already signalled ready for review)',
              { owner, repo, branch, taskId, pr: existing.number },
            );
            return { status: 'marked_ready', prNumber: existing.number, url: existing.url };
          }
          await linkExisting();
          if (afterMerge) await this.restartRoundForFollowupPr(tasks, taskId);
          return { status: 'linked_existing', prNumber: existing.number, url: existing.url };
        }
        if (hasOpenLinkedPr(activity, branch)) return { status: 'skipped', reason: PR_ALREADY_OPEN_REASON };
        const pr = await this.github.createPullRequest(link.repo, {
          title,
          head: branch,
          base,
          draft: !openReady,
          body: openReady
            ? `Automated pull request for ticket \`${shortId}\`: ${title}\n\nOpened by RunHQ ${afterMerge ? "for new commits pushed after this ticket's previous pull request was merged" : 'for a ticket branch whose agent had already signalled it was ready for review'}.`
            : `Automated draft pull request for ticket \`${shortId}\`: ${title}\n\nOpened by RunHQ for the ticket branch. It is marked ready for review when the agent signals completion.`,
        });
        await this.writePrLinked(tasks, taskId, branch, pr.number, pr.url);
        if (afterMerge) await this.restartRoundForFollowupPr(tasks, taskId);
        await announce(pr.number, pr.url, !openReady);
        console.info(
          openReady
            ? afterMerge
              ? '[GitHubTaskPullRequests] opened a READY follow-up PR (a previous PR already merged)'
              : '[GitHubTaskPullRequests] opened a READY PR (the ticket had already signalled ready for review)'
            : '[GitHubTaskPullRequests] opened a draft PR for the ticket branch',
          { owner, repo, branch, taskId, pr: pr.number },
        );
        return { status: 'opened', prNumber: pr.number, url: pr.url };
      }

      // READY: un-draft (or open), make sure it is linked, keep the ticket done.
      let number: number;
      let url: string;
      let resultStatus: 'opened' | 'marked_ready';
      if (existing) {
        ({ number, url } = existing);
        if (existing.isDraft) await this.github.markPullRequestReady(link.repo, existing.number);
        resultStatus = 'marked_ready';
      } else {
        // A plain `done` (no ready declaration) only promotes a PR that exists; it never opens one.
        if (!createIfMissing) return { status: 'skipped', reason: NO_PR_TO_MARK_READY_REASON };
        try {
          ({ number, url } = await this.github.createPullRequest(link.repo, {
            title,
            head: branch,
            base,
            draft: false,
            body: `Automated pull request for ticket \`${shortId}\`: ${title}\n\nOpened by RunHQ after the coding agent marked its ticket branch ready for review.`,
          }));
          resultStatus = 'opened';
        } catch (createErr) {
          // The lock orders this server's callers; a PR opened by hand on GitHub can still land between the
          // look and the create (GitHub then answers 422). Adopt it rather than strand it, possibly as a draft.
          const raced = await this.github.findOpenPullRequestByHead(link.repo, branch).catch(() => null);
          if (!raced) throw createErr;
          console.info('[GitHubTaskPullRequests] a pull request appeared on the branch during create — adopting and promoting it', { owner, repo, branch, taskId, pr: raced.number });
          if (raced.isDraft) await this.github.markPullRequestReady(link.repo, raced.number);
          ({ number, url } = raced);
          resultStatus = 'marked_ready';
        }
      }

      if (!isLinked(await tasks.listActivity(taskId), number)) await this.writePrLinked(tasks, taskId, branch, number, url);
      await tasks.setStatus(taskId, 'done');
      await announce(number, url, false);
      // A ticket can push more than one branch (work spanning repos), each with its own draft PR:
      // one "ready" clears them all.
      await this.promoteOtherTaskDraftPrs(activity, headKey(owner, repo, branch), req, projectId);
      console.info(existing
        ? '[GitHubTaskPullRequests] marked the PR ready for review for the ticket branch'
        : '[GitHubTaskPullRequests] opened a PR for the ready ticket branch', { owner, repo, branch, taskId, pr: number });
      return { status: resultStatus, prNumber: number, url };
    };

    return this.heads.run(headKey(owner, repo, branch), ensurePullRequest);
  }

  /**
   * Record a ticket branch GitHub has but the ticket does not (be
   * `recoverUnrecordedPush`, here the only way a push is ever recorded). True
   * when a push of `branch` is now recorded — by this call, or by a concurrent
   * one in the same instant.
   */
  private async recoverUnrecordedPush(
    task: CanonicalTask,
    branch: string,
    link: ProjectRepoLink | null,
    tasks: PullRequestTaskAccess,
  ): Promise<boolean> {
    // Only a ticket branch gets a pull request opened for it, exactly as on the cloud's push.
    const shortId = extractTicketShortId(branch);
    if (!shortId || !link || !task.workspaceProjectId || !task.title) return false;
    const { owner, repo } = link.repo;

    const head = await this.github.getBranchHead(link.repo, branch);
    if (!head) return false; // not on GitHub: genuinely nothing pushed yet

    // Recorded only as the fallback; the PR's base is resolved live again when it opens.
    const base = await this.liveBase(link, null, task.id);
    if (!base || branch === base) return false;

    const recorded = await tasks.recordBranchPushed(task.id, branchPushedEntry({
      shortId, owner, repo, branch, base,
      installationId: link.repo.installationId ?? null,
      projectId: task.workspaceProjectId,
      title: task.title,
    }));
    console.info(
      recorded
        ? '[GitHubTaskPullRequests] recorded the ticket branch push found on GitHub'
        : '[GitHubTaskPullRequests] the ticket branch push was recorded concurrently',
      { owner, repo, branch, taskId: task.id, head },
    );
    return true;
  }

  private async writePrLinked(tasks: PullRequestTaskAccess, taskId: string, branch: string, number: number, url: string): Promise<void> {
    await tasks.addActivity(taskId, {
      type: 'pr_linked',
      content: `Pull request #${number} opened`,
      metadata: { number, url, state: 'open', repoBranch: branch },
      createdByType: 'system',
    });
  }

  /**
   * A READY follow-up PR on a ticket whose previous PR merged starts a new round:
   * `merged` / `deployed:*` go back to `done` (be `restartRoundForFollowupPr`).
   * Read the status now — a caller that waited for the head lock must not act on
   * the one its request carried.
   */
  private async restartRoundForFollowupPr(tasks: PullRequestTaskAccess, taskId: string): Promise<void> {
    const current = await tasks.getTask(taskId);
    const status = statusForOpenedReadyPr(current.status);
    if (status) await tasks.setStatus(taskId, status);
  }

  /**
   * Un-draft every OTHER open draft PR the ticket's recorded pushes have (be
   * `promoteOtherTaskDraftPrs`). Best-effort and additive: never opens a PR,
   * and one branch failing is logged, never fatal — the primary result stands.
   */
  private async promoteOtherTaskDraftPrs(
    activity: Activity[],
    primaryKey: string,
    req: PullRequestOpenRequest,
    projectId: string | null,
  ): Promise<void> {
    const taskId = req.task.id;
    const handled = new Set<string>([primaryKey]);
    for (const a of activity) {
      if (a.type !== 'branch_pushed' || !a.metadata) continue;
      const owner = readString(a.metadata.owner);
      const repo = readString(a.metadata.repo);
      const branch = readString(a.metadata.branch);
      const base = readString(a.metadata.base);
      if (!owner || !repo || !branch || !base || branch === base) continue;
      const key = headKey(owner, repo, branch);
      if (handled.has(key)) continue;
      handled.add(key);
      const ref: RepoRef = { owner, repo };
      try {
        const pr = await this.github.findOpenPullRequestByHead(ref, branch);
        if (!pr || !pr.isDraft) continue;
        await this.github.markPullRequestReady(ref, pr.number);
        if (!isLinked(await req.tasks.listActivity(taskId), pr.number)) {
          await this.writePrLinked(req.tasks, taskId, branch, pr.number, pr.url);
        }
        await this.announce({ taskId, projectId, jobId: req.workspaceJobId, branch, number: pr.number, url: pr.url, state: 'open', isDraft: false });
        console.info('[GitHubTaskPullRequests] un-drafted an additional PR of a multi-branch ticket', { owner, repo, branch, taskId, pr: pr.number });
      } catch (err) {
        console.warn('[GitHubTaskPullRequests] failed to promote an additional draft PR', { owner, repo, branch, taskId, err: (err as Error)?.message });
      }
    }
  }

  private async announce(event: TaskPullRequestLinked): Promise<void> {
    if (!this.onPullRequestLinked) return;
    try {
      await this.onPullRequestLinked(event);
    } catch (err) {
      console.warn('[GitHubTaskPullRequests] pull-request-linked notification failed', { branch: event.branch, err: (err as Error)?.message });
    }
  }
}
