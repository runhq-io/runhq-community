/**
 * executeMergePullRequest — the merge-execution core shared by the
 * `POST /projects/:projectId/github/pulls/:number/merge` route and the
 * assistant's merge action, so the paths cannot drift: GitHub merge →
 * best-effort local base fast-forward →
 * `branch-status:invalidated` → authoritative `pr:linked {merged}` broadcasts
 * (in that order; see the note at the emits).
 *
 * Throws whatever the GitHub client throws on merge failure (conflict,
 * validation) — callers own the presentation.
 */
import type { BaseBranchSyncResult, Job } from '@runhq/server-protocol';
import type { ServerEventBus } from '../../events/ServerEventBus.js';
import type { PrMergeRegistry } from './PrMergeRegistry.js';
import { assertMayActOnBranch, type JobActGuard } from '../privacy/JobPrivacy.js';
import type { GitHubCredentials, RepoRef } from '../../edition/contracts.js';

export interface MergeExecutorDeps {
  /** The GitHub access the merge goes through (any edition's `GitHubCredentials`). */
  github: Pick<GitHubCredentials, 'mergePullRequest' | 'getPullRequest'>;
  projectRepoService?: { syncBaseAfterMerge(projectId: string, baseRef: string): Promise<BaseBranchSyncResult> } | undefined;
  jobService?: { getByGitBranch(serverId: string, branch: string): Job | null; listByGitBranch?(serverId: string, branch: string): Job[] } | undefined;
  eventBus?: Pick<ServerEventBus, 'emit'> | undefined;
  /**
   * Publishes "this PR is being merged" to every viewer and refuses a second
   * merge of the same pull request. Owned HERE rather than by each caller so the
   * callers cannot drift — the whole reason this module exists. Optional so a caller without one still merges.
   */
  prMergeRegistry?: PrMergeRegistry | undefined;
  serverId: string;
  /**
   * Who may act on which job (services/privacy/JobPrivacy.ts): merging a private job's pull request is its member's
   * alone — not a teammate's, an administrator's, an automation's or RunHQ's own auto-merge. Required.
   */
  privacy: JobActGuard;
}

/**
 * Turn GitHub's raw merge-refusal message into an actionable sentence.
 *
 * The BE now surfaces GitHub's real status + message (octokit's RequestError)
 * instead of a bare 500, so the reason reaches us — but GitHub's wording is
 * terse and sometimes a noisy validation envelope. The merge endpoint
 * (`PUT /pulls/{n}/merge`) has a small, stable set of refusals:
 *
 *   - 405 "Pull Request is not mergeable" — a catch-all GitHub returns for
 *     merge conflicts, an out-of-date branch, OR unmet branch-protection
 *     (failing required checks / missing approvals). The bare phrase is
 *     useless on its own, so we name the likely causes and the next step.
 *   - 409 "Head branch was modified. Review and try the merge again." — the
 *     branch moved between our mergeability read and the merge; a retry fixes
 *     it. Passed through (it's already actionable) but kept explicit here.
 *   - branch-protection messages ("Required status check …", "… approving
 *     review is required …") are already actionable — unwrap and show as-is.
 */
export function humanizeMergeError(raw: string | null | undefined): string {
  const fallback = 'Couldn’t merge this pull request.';
  const text = (raw ?? '').trim();
  if (!text) return fallback;

  // The catch-all 405 — expand it into the three real causes + the next action,
  // since GitHub gives no detail and "not mergeable" alone is not actionable.
  if (/not mergeable/i.test(text)) {
    return 'GitHub won’t merge this PR as-is — it has merge conflicts, is missing required approvals, or its required status checks haven’t passed. Open the PR on GitHub to see which, resolve it, then merge again.';
  }

  // The transient sha race — the branch advanced under us; retrying re-reads it.
  if (/head branch was modified/i.test(text)) {
    return 'The branch changed while merging. Click Merge again to retry.';
  }

  // Unwrap GitHub's inner `"message":"…"` from an octokit validation envelope so
  // the user sees the cause, not the JSON wrapper.
  const inner = text.match(/"message":\s*"([^"]+)"/);
  if (inner) return inner[1];

  // Last resort: drop octokit's trailing ` - https://docs.github.com/…` link.
  return text.replace(/\s*-\s*https?:\/\/\S+$/, '') || fallback;
}

/** Thrown when the pull request is already being merged. Carries the holder. */
export class MergeInFlightError extends Error {
  constructor(readonly holderName: string | null) {
    super(holderName
      ? `${holderName} is already merging this pull request.`
      : 'A merge is already running for this pull request.');
    this.name = 'MergeInFlightError';
  }
}

/**
 * Thrown when GitHub never gave its answer and re-reading the pull request
 * could not settle whether the merge went through. Distinct from a refusal
 * (GitHub's own 4xx, rethrown as the client threw it): "we don't know" must
 * never be retried as if GitHub had said no. The message is already the
 * sentence a person should read.
 */
export class MergeUnconfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MergeUnconfirmedError';
  }
}

export interface MergeExecutionArgs {
  projectId: string;
  link: RepoRef;
  prNumber: number;
  method: 'merge' | 'squash' | 'rebase';
  /** The PR's base ref — authoritative for the local fast-forward; null skips the sync. */
  baseRef: string | null;
  /** The PR's head branch — enables the authoritative merged broadcast; null skips it. */
  headRef: string | null;
  /**
   * Who asked for this merge, for the other viewers' buttons. Absent (or null
   * fields) for an automated merge, or for a server running with
   * `authMode: 'none'` where an authorized request carries no user at all.
   */
  actor?: { userId: string | null; userName: string | null } | undefined;
}

/**
 * Does this failure leave us genuinely unsure whether GitHub merged?
 *
 * Three shapes mean "we never got GitHub's answer", and all three must trigger
 * the re-check:
 *   · our own `AbortSignal.timeout` fired (TimeoutError / AbortError);
 *   · the broker answered 5xx — most importantly a 504, which is the BROKER
 *     giving up on GitHub, not GitHub declining. Only checking the abort name
 *     misses this entirely, and it is the likelier of the two in practice;
 *   · the request never produced a status at all (transport failure).
 *
 * A 4xx is excluded deliberately: that is GitHub, via the broker, giving a real
 * answer ("not mergeable", "already merged", a validation error), and re-reading
 * the pull request would only cost a round-trip to learn what we already know.
 */
function isInconclusive(err: unknown): boolean {
  const e = err as { name?: string; status?: unknown } | null;
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return true;
  if (typeof e?.status === 'number') return e.status >= 500;
  return true; // no status: we never got a reply to interpret
}

/**
 * Merge, and if we time out, find out what actually happened instead of guessing.
 *
 * A timeout tells us nothing about the merge itself: GitHub may well have merged
 * the pull request and simply not answered us in time. Reporting that as a
 * failure would send the user off to re-merge a branch that already landed, so
 * on a timeout — and only on a timeout — we re-read the pull request and report
 * what is true. When even that read fails we say we don't know, which is the
 * honest answer and the only safe one.
 */
async function mergeWithRecheck(
  client: MergeExecutorDeps['github'],
  link: MergeExecutionArgs['link'],
  prNumber: number,
  method: 'merge' | 'squash' | 'rebase',
): Promise<{ merged: boolean; message: string }> {
  try {
    return await client.mergePullRequest(link, prNumber, method);
  } catch (err) {
    if (!isInconclusive(err)) throw err;
    let state: string;
    try {
      state = (await client.getPullRequest(link, prNumber)).state;
    } catch {
      throw new MergeUnconfirmedError(
        'We lost contact with GitHub while merging, so we can’t tell whether it went through. '
        + 'Check the pull request on GitHub before trying again.',
      );
    }
    if (state === 'merged') return { merged: true, message: 'Merged (GitHub was slow to confirm).' };
    // Deliberately not "try again": the merge we gave up on may still be running
    // at GitHub, and a retry landing after it completes gets a bare "not
    // mergeable" for a pull request that just merged. Say what we saw and let
    // the live PR state — which updates on its own — settle it.
    throw new MergeUnconfirmedError('We couldn’t confirm the merge with GitHub. The pull request still reads as open; check it before merging again.');
  }
}

export async function executeMergePullRequest(
  deps: MergeExecutorDeps,
  args: MergeExecutionArgs,
): Promise<{ merged: boolean; message: string; baseSync: BaseBranchSyncResult | null }> {
  const { github, projectRepoService, jobService, eventBus, prMergeRegistry, serverId } = deps;
  const { projectId, link, prNumber, method } = args;

  // A private job's pull request is its member's to merge. Decided by GitHub's own head for the PR, never by the
  // caller's `headRef` (a request names whatever it likes); asked only while some job is private at all. Whatever
  // project the job is in: the caller picks `projectId`, and two projects may link the same repository, so a project
  // match would let the check be stepped around. A same-named branch of an unrelated private job refuses too (fails closed).
  // Every job that EVER held the head is asked (the durable record of private jobs' branches), not just the newest job
  // on it now: a newer team job on the same branch must not hide the private one. An unreadable head refuses.
  if (deps.privacy.hasPrivateJobs()) {
    const head = (await github.getPullRequest(link, prNumber)).headRef ?? null;
    const holders = head
      ? (jobService?.listByGitBranch?.(serverId, head) ?? [jobService?.getByGitBranch(serverId, head)].filter((j): j is Job => !!j)).map((j) => j.id)
      : [];
    assertMayActOnBranch(deps.privacy, args.actor?.userId ?? null, head, holders);
  }

  // Claim the pull request before touching GitHub, and hold it until every
  // post-merge side effect has run. Claiming HERE rather than in each caller is
  // what stops the callers from drifting: an automated merge is just as capable
  // of racing a human's Merge button as another human is, and the PR is on
  // screen with that button next to it either way.
  // The PR's head, taken only as a validated ref: it is recorded on the claim,
  // broadcast to every viewer, and ends up in a coder's work order.
  const trimmedHead = args.headRef?.trim() || '';
  const headRef = trimmedHead && /^[\w./-]+$/.test(trimmedHead) ? trimmedHead : null;
  const claimed = prMergeRegistry?.claim({
    projectId,
    prNumber,
    method,
    headRef,
    startedAt: Date.now(),
    userId: args.actor?.userId ?? null,
    userName: args.actor?.userName ?? null,
  }) ?? true;
  if (!claimed) throw new MergeInFlightError(prMergeRegistry?.get(projectId, prNumber)?.userName ?? null);

  try {
    return await runMerge();
  } finally {
    // Load-bearing: runs on success, on GitHub's refusal, and on an unexpected
    // throw. A missed release pins the PR busy for every viewer until restart.
    prMergeRegistry?.release(projectId, prNumber);
  }

  async function runMerge(): Promise<{ merged: boolean; message: string; baseSync: BaseBranchSyncResult | null }> {
  const result = await mergeWithRecheck(github, link, prNumber, method);

  // The merge landed on GitHub but only on origin — the workspace's local base
  // checkout is now stale. Reconcile it (fast-forward only, never destructive).
  // Best-effort: a sync failure must never turn a successful merge into an error.
  let baseSync: BaseBranchSyncResult | null = null;
  const baseRef = args.baseRef?.trim() || null;
  if (result.merged && baseRef && projectRepoService && /^[\w./-]+$/.test(baseRef)) {
    try {
      baseSync = await projectRepoService.syncBaseAfterMerge(projectId, baseRef);
    } catch (err) {
      console.warn('[mergeExecutor] local base-branch sync after merge failed:', err);
    }
  }

  if (result.merged) {
    // The PR's URL is DERIVED from the linked repo, never taken from input —
    // it is broadcast to every viewer and rendered as an href (XSS guard).
    const prUrl = `https://github.com/${link.owner}/${link.repo}/pull/${prNumber}`;
    // A merge moves the BASE branch, so every branch's ahead-count and
    // merged-ness shifts — invalidate the whole project, not just the head.
    //
    // BEFORE the merged `pr:linked`, deliberately (the webhook route,
    // internal-pr-linked.ts, keeps the same order). The client paints an
    // optimistic "in base" placeholder for the merged branch only while it is
    // owed a read — and this invalidation is what tells it so. Announced the
    // other way round, the client would hold a fresh-looking pre-merge answer
    // at the moment it hears "merged", and keep it for one read's duration.
    eventBus?.emit('branch-status:invalidated', { projectId, branches: null });
    if (headRef) {
      // getByGitBranch searches the whole server; only attach the job when it
      // actually belongs to this project.
      const found = jobService?.getByGitBranch(serverId, headRef);
      const job = found?.projectId === projectId ? found : undefined;
      eventBus?.emit('pr:linked', {
        projectId,
        jobId: job?.id ?? null,
        todoId: job?.todoId ?? null,
        branch: headRef,
        number: prNumber,
        url: prUrl,
        state: 'merged',
        // The invalidation above precedes this push — the client's licence to
        // keep a status it measured since, over the optimistic placeholder.
        refsFetched: true,
      });
    }
    // The local sync's outcome goes back to the caller AND out to every viewer:
    // other viewers' previews are served from the same checkout, and the
    // registry behind `GET /projects/:id/base-branch-sync` must reflect the
    // latest truth (a success here clears an alert an earlier push left).
    // `branch` is the merged PR's head: the job a viewer's "Sync in a job" hands
    // the local fix to.
    if (baseSync) {
      eventBus?.emit('base-branch:synced', { projectId, trigger: 'pr_merged', sync: baseSync, branch: headRef });
    }
  }

  return { ...result, baseSync };
  }
}
