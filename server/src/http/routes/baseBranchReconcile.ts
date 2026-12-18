// server/src/http/routes/baseBranchReconcile.ts
//
// The base branch moved on GitHub, and nothing in this workspace did it: a
// pull request merged on github.com, a push straight to `main`. The workspace's
// LOCAL checkout of that branch is what the project's preview serves and what
// every new ticket branch is cut from, so it must follow — the same fast-forward
// the UI's Merge button performs, just without a client waiting for the result.
//
// Shared by the two BE→workspace notifications that carry such a move:
// `pr-linked` (state `merged`) and `base-branch-pushed`.
import type { BaseBranchSyncResult, BaseBranchSyncedPayload } from '@runhq/server-protocol';
import type { ServerEventBus } from '../../events/ServerEventBus.js';

/** A project linked to a GitHub repo — enough to re-sync its base after a move. */
export interface LinkedProject {
  id: string;
  /** Computed effective base branch (override ?? github default mirror ?? null). */
  baseBranch?: string | null;
  /**
   * The user's explicit base choice, set on THIS workspace (Project Settings →
   * GitHub). Authoritative here: the BE only holds a mirror of it, pushed up
   * asynchronously, so on this question the BE's word is never taken over ours.
   */
  baseBranchOverride?: string | null;
  github?: {
    defaultBranch?: string | null;
    repoOwner?: string | null;
    repoName?: string | null;
  } | null;
}

/** The project lookup a base move needs. Listing is what matters: a move is an
 *  event about a REPOSITORY, and every project linked to it is affected. */
export interface LinkedProjectService {
  list(serverId: string): LinkedProject[];
}

/** Re-syncs the workspace's local base branch with origin. */
export interface BaseSyncRepoService {
  syncBaseAfterMerge(projectId: string, baseBranch: string): Promise<BaseBranchSyncResult>;
}

/** Same branch charset every other branch-taking path in the repo enforces. */
const SAFE_BRANCH = /^[\w./-]+$/;

/** Every project linked to this repository, matched the way GitHub names repos: case-insensitively. */
export function projectsForRepo(projects: LinkedProject[], repo: { owner: string; repo: string }): LinkedProject[] {
  return projects.filter((p) => {
    const link = p.github;
    if (!link?.repoOwner || !link.repoName) return false;
    return (
      link.repoOwner.toLowerCase() === repo.owner.toLowerCase() &&
      link.repoName.toLowerCase() === repo.repo.toLowerCase()
    );
  });
}

/** What the reconcile needs of the in-flight merge registry. */
export interface InFlightMergeSource {
  listForProject(projectId: string): ReadonlyArray<{ headRef: string | null; startedAt: number }>;
}

interface ReconcileArgs {
  serverId: string;
  /** What moved the base — carried on the broadcast so the UI can say so. */
  trigger: BaseBranchSyncedPayload['trigger'];
  /** Log-only: what this reconciliation is for ("PR #4", "push 1a2b3c4"). */
  why: string;
  /** The merged PR's head branch, for a `pr_merged` move — carried on the
   *  broadcast so a viewer can hand the local fix to that branch's job. */
  branch?: string | null;
  /**
   * The merges THIS workspace is running right now. A move that names no
   * branch (a push) landing in a project while a merge of a PR is in flight
   * for it is a merge's push — GitHub's push webhook regularly arrives before
   * the merge's own response — and is attributed to a head branch, so the
   * failure it may leave stems from that branch's job from the first report
   * rather than popping over whatever job a viewer is looking at. With
   * several in flight it is the one that STARTED first: the local base has
   * been stuck since that merge, and every later report of the same failure
   * keeps the owner the first one named (see `foldBaseSyncArrival`). None in
   * flight names nothing.
   */
  prMergeRegistry?: InFlightMergeSource;
  projectService: LinkedProjectService;
  projectRepoService: BaseSyncRepoService;
  eventBus: ServerEventBus;
}

export interface ReconcileBaseBranchesArgs extends ReconcileArgs {
  repo: { owner: string; repo: string };
  /**
   * When set, only projects whose effective base IS this branch are touched. A
   * push tells us exactly which branch moved; a project based elsewhere has
   * nothing to fast-forward and no branch status that shifted.
   */
  onlyBase?: string;
  /**
   * With `onlyBase`: the projects the CALLER (the BE) judged to be based on that
   * branch. Each side is believed on what it actually knows:
   *   - GitHub's DEFAULT branch: the BE reads it live off every webhook; this
   *     workspace only has the default it mirrored at link time, which lags a
   *     rename on GitHub. So a named project with NO override is synced on
   *     `onlyBase` even if the local mirror still says otherwise.
   *   - The user's OVERRIDE: set on this workspace; the BE only has a mirror
   *     pushed up asynchronously. So a named project WITH an override is synced
   *     only if that override IS `onlyBase` — the BE naming it from a stale
   *     mirror must not fast-forward a branch the user has moved off.
   * Projects not linked to `repo` are ignored regardless — nobody's word
   * covers which repository a project belongs to but this workspace's link.
   */
  projectIds?: string[];
}

/**
 * Fast-forward the local base of every project the move affects, then tell
 * clients what happened.
 *
 * Best-effort throughout: a git failure on one project must never stop the
 * others, and never fails the notification that triggered this.
 *
 * Two broadcasts per project:
 *   - `branch-status:invalidated` — ONLY honest if the FETCH landed. `origin/<base>`
 *     is what the conflict probe diffs against, and it is the fetch, not the
 *     local fast-forward, that moves it. A refused fast-forward (dirty tree,
 *     diverged local base) still fetched, so the signal holds. A failed fetch
 *     did NOT, and claiming otherwise would send the auto-resolve sweep to probe
 *     stale refs, conclude "no conflicts", and reset its round budget on a branch
 *     that is in fact conflicting.
 *   - `base-branch:synced` — the sync result itself, so a viewer learns when
 *     their checkout could NOT follow (and why) without having clicked anything.
 */
export async function reconcileBaseBranches(args: ReconcileBaseBranchesArgs): Promise<ReconcileOutcome> {
  const { repo, onlyBase, projectIds, ...rest } = args;
  const tag = logTag(args.trigger);
  const linked = projectsForRepo(args.projectService.list(args.serverId), repo);
  if (linked.length === 0) {
    console.log(`${tag} ${args.why} belongs to no linked project — nothing to reconcile`);
    return { invalidated: [] };
  }
  if (onlyBase !== undefined && projectIds) {
    const named = new Set(projectIds);
    const chosen = linked
      .filter((p) => named.has(p.id))
      .filter((p) => !p.baseBranchOverride || p.baseBranchOverride === onlyBase)
      .map((p) => ({ ...p, baseBranch: onlyBase }));
    return reconcileProjects(chosen, onlyBase, rest);
  }
  return reconcileProjects(linked, onlyBase, rest);
}

/**
 * Catch up EVERY linked project's base — for a workspace that has just booted.
 * While it was off (idle-suspended, redeployed) the BE did not notify it of
 * pushes (a request would have woken it, and the bill), so whatever moved on
 * GitHub in the meantime is applied here, on the same fast-forward-only terms.
 */
export async function reconcileAllLinkedBases(args: ReconcileArgs): Promise<void> {
  const linked = args.projectService.list(args.serverId).filter((p) => p.github?.repoOwner && p.github.repoName);
  if (linked.length === 0) return;
  console.log(`${logTag(args.trigger)} ${args.why}: reconciling ${linked.length} linked project(s)`);
  await reconcileProjects(linked, undefined, args);
}

function logTag(trigger: BaseBranchSyncedPayload['trigger']): string {
  return trigger === 'push' ? '[base-branch-pushed]' : trigger === 'boot' ? '[base-branch-boot]' : '[pr-linked]';
}

/**
 * Which projects a reconcile actually broadcast `branch-status:invalidated`
 * for — i.e. whose `origin/<base>` was fetched. A caller announcing the event
 * that triggered the reconcile uses this to say whether its announcement
 * follows a fetch (`PrLinkedPayload.refsFetched`).
 */
export interface ReconcileOutcome {
  invalidated: string[];
}

/**
 * The branch a move of `projectId`'s base is attributed to, and so what the
 * broadcast says moved it: the caller's, when it named one; else the head of
 * the one merge this workspace has in flight for the project; else none.
 */
function attributeMove(
  projectId: string,
  args: Pick<ReconcileArgs, 'trigger' | 'branch' | 'prMergeRegistry'>,
): { branch: string | null; trigger: BaseBranchSyncedPayload['trigger'] } {
  const named = args.branch && SAFE_BRANCH.test(args.branch) ? args.branch : null;
  if (named) return { branch: named, trigger: args.trigger };
  // Two merges in flight used to name NEITHER: the owner-less failure was then
  // raised over whatever job was on screen, and its "Sync in a job" wrote the
  // work order into that job (merge A, switch to B and merge
  // it too). The earliest claim owns it; one whose head was not vouched for
  // still owns it, so a later merge is never named in its place.
  const inFlight = args.prMergeRegistry?.listForProject(projectId) ?? [];
  const first = inFlight.reduce<(typeof inFlight)[number] | null>(
    (earliest, m) => (!earliest || m.startedAt < earliest.startedAt ? m : earliest), null);
  const head = first?.headRef ?? null;
  return head && SAFE_BRANCH.test(head)
    ? { branch: head, trigger: 'pr_merged' }
    : { branch: null, trigger: args.trigger };
}

async function reconcileProjects(projects: LinkedProject[], onlyBase: string | undefined, args: ReconcileArgs): Promise<ReconcileOutcome> {
  const { why, projectRepoService, eventBus } = args;
  const tag = logTag(args.trigger);
  const invalidated: string[] = [];

  for (const project of projects) {
    const baseBranch = project.baseBranch ?? project.github?.defaultBranch ?? null;
    if (!baseBranch || !SAFE_BRANCH.test(baseBranch)) continue;
    if (onlyBase !== undefined && baseBranch !== onlyBase) continue;

    // Attributed NOW, as the move lands — not after the sync below, which
    // queues behind the merge's own post-merge sync and may only run once
    // that merge has released its claim.
    const { branch, trigger } = attributeMove(project.id, args);

    let sync: BaseBranchSyncResult;
    try {
      sync = await projectRepoService.syncBaseAfterMerge(project.id, baseBranch);
    } catch (err) {
      console.warn(`${tag} local base sync of ${project.id} (${baseBranch}) after ${why} failed:`, err);
      continue;
    }

    const fetched = sync.outcome !== 'fetch_failed' && sync.outcome !== 'not_a_repo';
    if (fetched) {
      console.log(`${tag} ${why} moved ${project.id}'s base (${baseBranch}): ${sync.outcome} — invalidating branch statuses`);
      eventBus.emit('branch-status:invalidated', { projectId: project.id, branches: null });
      invalidated.push(project.id);
    } else {
      console.warn(`${tag} could not refresh origin/${baseBranch} for ${project.id} after ${why} — not signalling a base move on stale refs`);
    }
    eventBus.emit('base-branch:synced', { projectId: project.id, trigger, sync, branch });
  }
  return { invalidated };
}
