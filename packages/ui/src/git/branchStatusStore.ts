import { create } from 'zustand';
import type {
  RepoPullRequest,
  RepoBranchStatus,
  BranchStatusInvalidatedPayload,
  PrLinkedPayload,
  PrMergeChangePayload,
} from '@runhq/server-protocol';
import { fetchBranchStatuses, bulkStatusUnsupported, resetRepoApiCapabilities } from './repoApi';
import { githubCall } from './githubApi';
import { usePrMergeStore } from './prMergeStore';
import { useConnectionStore } from '../stores/connectionStore';
import { useProjectStore } from '../stores/projectStore';
import { serverBridge } from '../api/bridge';
import { appForeground } from '../platform/foreground';

/**
 * Project-scoped cache of everything the job/task header needs to decide which
 * PR affordance to show, so opening a job paints from memory instead of blocking
 * on the network.
 *
 * It holds two very differently-shaped things, and the distinction is the whole
 * reason this store exists:
 *
 *  - **The PR list** is *project-wide*: one `GET …/github/pulls?state=all` returns
 *    every PR in the project. Fetching it per-job (as the old per-branch hook did)
 *    re-downloaded the same list once per job opened. Here it is fetched once,
 *    indexed by `headRef`, and shared by every branch in the project.
 *
 *  - **The git status** (merged / ahead / conflicts) is genuinely *per-branch* and
 *    cannot be derived from the PR list: a branch can land via cherry-pick, squash,
 *    `gh`, or a direct push while its GitHub PR still reads "open"; a merged PR is
 *    frozen forever even as new commits pile onto the branch; and GitHub's
 *    `mergeable` flag is async, often null, and absent without an open PR.
 *
 * Freshness model (stale-while-revalidate):
 *  - Reads never block. A branch we've seen is served from cache immediately and
 *    revalidated in the background; only a genuinely first-seen branch reports
 *    `loading`.
 *  - The server pushes `branch-status:invalidated` whenever IT moves a ref, which
 *    marks entries stale and triggers a quiet revalidate.
 *  - Focus/visibility + a slow poll remain the backstop for ref moves the server
 *    never observes — above all a coding agent committing inside its worktree,
 *    which changes `ahead` with nothing to hook.
 */

/** How long a PR list is served without revalidating on an `ensure` call. */
const PULLS_TTL_MS = 15_000;
/** How long a branch status is served without revalidating on an `ensure` call. */
const STATUS_TTL_MS = 15_000;
/** Concurrent bulk requests while warming; warming must never starve the UI. */
const WARM_CONCURRENCY = 1;
/** Branches per bulk request when warming (the server caps at 200). */
const WARM_BATCH_SIZE = 25;

/**
 * NUL separator: neither a projectId nor a git branch name can contain it, so
 * `key.startsWith(projectId + KEY_SEP)` can never match a different project.
 */
const KEY_SEP = '\u0000';
/** The `branches` map key. Exported so selectors index the map the same way. */
export const branchKey = (projectId: string, branch: string) => `${projectId}${KEY_SEP}${branch}`;

/** A branch's git signals plus the bookkeeping that drives stale-while-revalidate. */
export interface BranchStatusEntry {
  status: RepoBranchStatus | null;
  /** null until the first successful read — `loading` is derived from this. */
  fetchedAt: number | null;
  /** True while a fetch is in flight (whether or not we already have a value). */
  fetching: boolean;
  /** Set by a server invalidation; the next `ensure` revalidates regardless of TTL. */
  stale: boolean;
  /** Whether the value we hold includes the (opt-in) `merge-tree` conflict probe. */
  hasConflicts: boolean;
  /**
   * Bumped every time the truth moves out from under a read already in flight:
   * a server invalidation (the refs moved) or a merge we learned of by push. A
   * bulk read remembers the epoch it was issued under and, when its answer
   * lands, applies it ONLY if the epoch is unchanged — otherwise the answer
   * describes refs that no longer exist and is discarded, and the branch is
   * read again. Without this, a status read that left a beat before a merge
   * would land after it and overwrite what we know with the pre-merge picture.
   */
  epoch: number;
}

interface PullsEntry {
  /** headRef → that branch's PRs, most relevant first (open, else most recent). */
  byHeadRef: Map<string, RepoPullRequest[]>;
  fetchedAt: number | null;
  fetching: boolean;
  stale: boolean;
  /**
   * PR number → the {@link pushSeq} of the latest `pr:linked` push about it, for
   * every pushed PR GitHub's list has not yet been seen to carry.
   *
   * A list read replaces the project's PRs wholesale, and it is SLOW — it pages
   * through the repo's whole PR history (21 pages, ~15s, on a repo with 1000+
   * PRs). A read issued before a push lands after it with the world as it was
   * when it left: no PR for a branch "New PR" just opened, a draft that was just
   * un-drafted. Taken as-is it erased the push, and the header offered "New PR"
   * again until the next poll a minute later. So a pushed PR outranks any read
   * issued before its push, and stays held until a list carries it — a PR is
   * never deleted, so a later list without it is lagging, not news.
   */
  pushed: Map<number, number>;
}

/**
 * Orders `pr:linked` pushes against PR-list reads: a read records the value at
 * issue, and a push stamps its PR with the next one, so "did this push arrive
 * after the read left?" is `pushSeq > issuedSeq`. Monotonic for the page's
 * lifetime — never reset, so a value from before `clearAll()` cannot collide.
 */
let pushSeq = 0;

interface BranchStatusState {
  pulls: Map<string, PullsEntry>;
  branches: Map<string, BranchStatusEntry>;

  /** Load the project's PR list if missing/stale; dedupes concurrent callers. */
  ensurePulls: (projectId: string, opts?: { force?: boolean }) => Promise<void>;
  /**
   * Load a branch's git status if missing/stale. Calls made in the same tick are
   * coalesced into ONE bulk request per project — so a screen that mounts five
   * branch headers issues one round-trip, not five.
   */
  ensureStatus: (projectId: string, branch: string, opts?: { conflicts?: boolean; force?: boolean }) => Promise<void>;
  /**
   * Optimistically fold a just-succeeded in-app merge into both caches.
   * `prNumber` names the pull request that ACTUALLY merged: a branch can carry
   * several open PRs (to different bases), and marking them all merged would —
   * with the `merged`-is-terminal rule in `ensurePulls` — permanently stick a
   * PR that was never merged.
   */
  markMerged: (projectId: string, branch: string, prNumber: number) => void;
  /** Apply the server's authoritative `pr:linked` push (project-guarded). */
  applyPrLinked: (payload: PrLinkedPayload) => void;
  /** Mark branches stale and quietly revalidate the ones we already track. */
  invalidate: (payload: BranchStatusInvalidatedPayload) => void;
  /**
   * Warm statuses for branches likely to be opened, at low concurrency and never
   * while the tab is hidden. `conflictsFor` opts specific branches into the
   * server's expensive `merge-tree` probe — pass the branches whose cached value
   * already carried it, so a revalidate doesn't downgrade them to "unknown".
   */
  warm: (projectId: string, branches: string[], conflictsFor?: string[]) => Promise<void>;
  /** Subscribe to the server pushes. Idempotent; returns a teardown. */
  setupListeners: () => () => void;
  /** Drop everything (sign-out / workspace switch). */
  clearAll: () => void;
}

/**
 * Whether a pull request URL (`https://github.com/<owner>/<repo>/pull/<n>`) is
 * in the repository the project is linked to — matched case-insensitively, as
 * GitHub names repos. True when either side is unknown: absence of a link here
 * is no evidence the PR is foreign.
 */
function prBelongsToProject(url: string, projectId: string): boolean {
  const link = useProjectStore.getState().projects.get(projectId)?.github;
  const m = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/pull\/\d+/.exec(url);
  if (!link?.repoOwner || !link.repoName || !m) return true;
  return link.repoOwner.toLowerCase() === m[1].toLowerCase() && link.repoName.toLowerCase() === m[2].toLowerCase();
}

/** Pick the PR the header should show: the live (open) one, else the most recent. */
export function pickHeaderPr(prs: RepoPullRequest[] | undefined): RepoPullRequest | null {
  if (!prs?.length) return null;
  return prs.find((p) => p.state === 'open') ?? prs[0];
}

const EMPTY_BRANCH_ENTRY: BranchStatusEntry = {
  status: null, fetchedAt: null, fetching: false, stale: false, hasConflicts: false, epoch: 0,
};

/**
 * Hold a branch to the workspace's OWN landing rule, whatever this particular
 * workspace answered.
 *
 * `mergedIntoBase` is two measurements wearing one name, and the split is the
 * branch's own commit count. While it is AHEAD of base the question is patch
 * equivalence (`--cherry-pick`) and only the workspace can answer it. At zero
 * ahead there is nothing to compare: the branch either LANDED — leaving a
 * commit on base that brought it in, which is exactly what `mergedIntoBaseAt`
 * records — or was cut from base and never committed. So at `ahead === 0` the
 * landing time IS the answer, and it travels in the same payload.
 *
 * Applied here because the fleet is never on one image: a workspace runs a Fly
 * machine image upgraded independently of this client, and servers that predate
 * the rule (`ProjectRepoService.landingSignals`) answer `false` for every
 * merge-commit land — the commonest merge there is — while still reporting the
 * landing time they measured. Taken literally that is "not in base, nothing
 * ahead": no Merge button, no Already-merged chip, no "New PR", and a job
 * header with nothing in it. Deriving it from what the payload already carries
 * fixes every such workspace the moment the client ships, and is a no-op
 * against one that applies the rule itself.
 *
 * Deliberately narrow: it only ever turns "not merged" into "merged" for a
 * branch with NO commits of its own and positive evidence it came in. It never
 * contradicts a workspace that says `true`, never invents an answer where there
 * is none (`null` ahead → untouched), and never touches a branch that still has
 * unmerged work — "merged, then new commits" must keep reading as not merged.
 */
export function applyLandingRule(status: RepoBranchStatus): RepoBranchStatus {
  if (status.mergedIntoBase === true) return status;
  if (status.ahead !== 0 || status.mergedIntoBaseAt == null) return status;
  return { ...status, mergedIntoBase: true };
}

/**
 * The branch entry for a branch whose pull request has JUST merged, as far as
 * this client can tell before the workspace has re-measured: in base, nothing
 * ahead, no conflict, landed now. Optimistic by design — the workspace's git
 * is the authority, and the entry is marked `stale` so the next quiet
 * revalidate (above all the server's own `branch-status:invalidated`, pushed
 * once it has fetched origin) reconciles it with the real refs. Until then it
 * is what keeps a merged PR from sitting next to a bogus "New PR" button.
 *
 * It also advances the entry's `epoch`, so a status read that left BEFORE the
 * merge cannot land afterwards and paint the pre-merge picture over this. A
 * read issued AFTER the push measures the merge: both producers of a merged
 * `pr:linked` (the in-app merge route and the webhook route) fetch origin
 * before they broadcast, so the push and the refs it describes arrive together.
 *
 * Known to be wrong, transiently, until that revalidate — accepted because the
 * alternative (trusting pre-merge signals next to a merged PR) is wrong for
 * longer and in the common case: a PR merged into a base other than the
 * project's (its work is not in THE base); a branch that also carries a second,
 * still-open PR (reads "already merged" until re-measured); and a merge whose
 * branch was pushed to again before the push reached us (real divergence is
 * hidden for the beat it takes the server to re-measure).
 *
 * Not covered, by design: a merge the client learns of from the PR LIST rather
 * than a push — merge on github.com, switch back to the tab before the webhook
 * has reached the workspace, and the focus refresh reads GitHub's `merged` next
 * to a status the workspace measured before it fetched. No client-side flip
 * can help there (the same refresh's status read would simply re-measure the
 * unfetched refs), so that window lasts until the workspace's post-fetch
 * invalidation — the length of one `git fetch`.
 *
 * Shared by the in-app merge (`markMerged`) and the pushed merge
 * (`applyPrLinked`), so the two paths cannot drift.
 */
function landedBranchEntry(prev: BranchStatusEntry | undefined, branch: string, now: number): BranchStatusEntry {
  const base = prev ?? EMPTY_BRANCH_ENTRY;
  return {
    ...base,
    status: {
      branch,
      baseBranch: base.status?.baseBranch ?? null,
      ahead: 0,
      mergedIntoBase: true,
      mergedIntoBaseAt: now,
      conflictsWithBase: false,
    },
    fetchedAt: now,
    stale: true,
    hasConflicts: true,
    epoch: base.epoch + 1,
  };
}

// ── In-flight coordination ───────────────────────────────────────────────────
// Kept OUTSIDE zustand state: these are promises and timers, not renderable data,
// and writing them into the store would re-render every subscriber for nothing.

/** projectId → the PR-list fetch currently in flight. */
const pullsInFlight = new Map<string, Promise<void>>();
/** projectId → branches queued for the next coalesced bulk status request. */
const statusQueue = new Map<string, { branches: Set<string>; conflictsFor: Set<string>; promise: Promise<void>; resolve: () => void }>();
/** `projectId\0branch` → the bulk request currently covering that branch. */
const statusInFlight = new Map<string, Promise<void>>();

/**
 * Bumped by {@link BranchStatusState.clearAll}. Every request stamps the
 * generation it was issued under and drops its result if the store has since
 * been reset — otherwise a read still in flight when the user switches workspace
 * servers would repopulate the fresh store with the OLD server's private git
 * state (project ids are per-workspace, but nothing guarantees they don't collide).
 */
let generation = 0;
const currentGeneration = () => generation;

let listenersInitialized = false;
let unsubscribers: Array<() => void> = [];

/**
 * Force a PR-list read that is guaranteed to START after any read already in
 * flight for the project. `ensurePulls({ force })` dedupes onto an in-flight
 * request — correct for callers that merely want *a* fresh list, wrong for a
 * caller reacting to a push about a PR that may not have existed when that
 * request left: the in-flight answer would paint the list without it, and the
 * push's news would be lost until the next poll.
 */
async function refetchPulls(projectId: string, get: () => BranchStatusState): Promise<void> {
  // Stamp the generation NOW: if the store is reset while we wait (a workspace
  // switch), this project id belongs to the workspace we left, and reading it
  // again would go out over the NEW workspace's connection — repainting it
  // with the old one's PRs if the ids collide. Same guard every read applies
  // to its own result; here it has to be applied before the read is issued.
  const issuedAt = currentGeneration();
  const inFlight = pullsInFlight.get(projectId);
  if (inFlight) await inFlight.catch(() => undefined);
  if (issuedAt !== currentGeneration()) return;
  await get().ensurePulls(projectId, { force: true });
}

export const useBranchStatusStore = create<BranchStatusState>((set, get) => ({
  pulls: new Map(),
  branches: new Map(),

  ensurePulls: async (projectId, opts) => {
    if (!projectId) return;
    const entry = get().pulls.get(projectId);
    const fresh = entry?.fetchedAt != null && !entry.stale && Date.now() - entry.fetchedAt < PULLS_TTL_MS;
    if (fresh && !opts?.force) return;

    const existing = pullsInFlight.get(projectId);
    if (existing) return existing; // dedupe: one PR-list fetch per project at a time

    set((s) => {
      const pulls = new Map(s.pulls);
      pulls.set(projectId, {
        byHeadRef: entry?.byHeadRef ?? new Map(),
        fetchedAt: entry?.fetchedAt ?? null,
        fetching: true,
        stale: false,
        pushed: entry?.pushed ?? new Map(),
      });
      return { pulls };
    });

    const issuedAt = currentGeneration();
    // Pushes stamped after this value arrived while the read was out, and the
    // read's answer cannot overrule them. See `PullsEntry.pushed`.
    const issuedSeq = pushSeq;
    // Pin the workspace this read belongs to NOW. Reading it back after the
    // await would key a slow response from workspace A under whatever workspace
    // is connected by the time it lands, letting A's merge state show up — or
    // clear a real one — in B.
    const issuedFor = useConnectionStore.getState().serverId;
    // Holds this request's own promise so its `finally` can prove ownership of the
    // in-flight slot without referencing `run` before it is assigned.
    const slot: { promise?: Promise<void> } = {};
    const run = (async () => {
      try {
        const list = await githubCall<RepoPullRequest[]>('GET', `/api/projects/${projectId}/github/pulls?state=all`);
        if (issuedAt !== currentGeneration()) return; // store was reset mid-flight
        // A read that never happened. `githubCall` answers `null` when there is
        // no workspace connection to ask through — a reconnect, a machine that
        // has just restarted, a header that mounted before the session came up
        // — and an ANSWERED list is `[]`, never null. Recorded as an answer it
        // becomes "this project has no pull requests": `prLoading` drops, the
        // merge controls unlock, and the header states with confidence that the
        // branch has no PR — no Merge button and, on a branch with nothing
        // ahead, nothing at all. Treat it as the failure it is (below): keep the
        // last-known list, leave `fetchedAt` alone so the controls stay withheld
        // behind the "checking / unavailable" chip, and retry.
        if (list == null) throw new Error('pull request list unavailable');
        // `merged` is the one TERMINAL pull-request state, and it ABSORBS every
        // other: GitHub can close and reopen a PR, but never un-merges one. So a
        // list read reporting anything else for a PR we already know is merged
        // (our `pr:linked` push, or our own optimistic `markMerged`, beat GitHub's
        // list — which lags by a beat) is stale. Keep merged rather than flapping
        // the chip and re-offering a Merge button for work that already landed.
        const knownMerged = new Set<number>();
        for (const prs of get().pulls.get(projectId)?.byHeadRef.values() ?? []) {
          for (const pr of prs) if (pr.state === 'merged') knownMerged.add(pr.number);
        }
        const byHeadRef = new Map<string, RepoPullRequest[]>();
        for (const fetched of list ?? []) {
          const pr = fetched.state !== 'merged' && knownMerged.has(fetched.number)
            ? { ...fetched, state: 'merged' as const }
            : fetched;
          // The server stamps who is merging onto each PR, so a client that
          // reloaded mid-merge repaints the busy button from this load instead
          // of waiting for the next broadcast (which only reaches clients that
          // were already connected). `undefined` — a source that doesn't report
          // it, like the BE's cross-server listings — is passed through and
          // treated as no information rather than as "nobody is merging".
          usePrMergeStore.getState().applyServerState(
            { serverId: issuedFor, projectId, prNumber: pr.number },
            pr.mergeInFlight,
          );
          const forRef = byHeadRef.get(pr.headRef);
          if (forRef) forRef.push(pr);
          else byHeadRef.set(pr.headRef, [pr]);
        }
        // Hold what the server pushed over what this read could not have seen
        // (see `PullsEntry.pushed`): a push that arrived after the read left
        // outranks the read's version of that PR, and a PR the list does not
        // carry at all is GitHub's list lagging. Only a read issued after the
        // push that DOES carry the PR retires the hold — from then on GitHub's
        // list is the truth for it again, closes and title edits included.
        const current = get().pulls.get(projectId);
        const listed = new Set((list ?? []).map((pr) => pr.number));
        const pushed = new Map<number, number>();
        for (const [number, seq] of current?.pushed ?? []) {
          if (seq <= issuedSeq && listed.has(number)) continue; // the list has caught up
          let held: RepoPullRequest | undefined;
          for (const prs of current?.byHeadRef.values() ?? []) {
            held = prs.find((pr) => pr.number === number);
            if (held) break;
          }
          if (!held) continue;
          pushed.set(number, seq);
          const forRef = byHeadRef.get(held.headRef) ?? [];
          const at = forRef.findIndex((pr) => pr.number === number);
          if (at >= 0) forRef[at] = held;
          else forRef.unshift(held);
          byHeadRef.set(held.headRef, forRef);
        }
        // Open PR first, then most-recent-resolved — so `pickHeaderPr` is a lookup,
        // not a scan, and the order is deterministic regardless of GitHub's paging.
        for (const prs of byHeadRef.values()) {
          prs.sort((a, b) => (a.state === 'open' ? -1 : 0) - (b.state === 'open' ? -1 : 0));
        }
        set((s) => {
          const pulls = new Map(s.pulls);
          pulls.set(projectId, { byHeadRef, fetchedAt: Date.now(), fetching: false, stale: false, pushed });
          return { pulls };
        });
      } catch {
        // Transient — keep the last-known list rather than flicker the header to
        // "no PR". `stale` makes the next ensure retry at once instead of
        // serving a list we failed to refresh for the rest of its TTL; a read
        // that has never succeeded keeps `fetchedAt: null`, which is what holds
        // the merge controls behind their "checking / unavailable" chip rather
        // than letting them state that the branch has no pull request.
        if (issuedAt !== currentGeneration()) return;
        set((s) => {
          const pulls = new Map(s.pulls);
          const prev = pulls.get(projectId);
          if (prev) pulls.set(projectId, { ...prev, fetching: false, stale: true });
          return { pulls };
        });
      } finally {
        // Deregister only OUR OWN registration: after a `clearAll()` a new fetch
        // for the same project id may already have taken the slot, and deleting
        // by key alone would drop it and let a duplicate request through.
        if (pullsInFlight.get(projectId) === slot.promise) pullsInFlight.delete(projectId);
      }
    })();
    slot.promise = run;
    pullsInFlight.set(projectId, run);
    return run;
  },

  ensureStatus: async (projectId, branch, opts) => {
    if (!projectId || !branch) return;
    const key = branchKey(projectId, branch);
    const entry = get().branches.get(key);
    const fresh = entry?.fetchedAt != null && !entry.stale && Date.now() - entry.fetchedAt < STATUS_TTL_MS;
    const conflictsSatisfied = !opts?.conflicts || !!entry?.hasConflicts;
    if (fresh && conflictsSatisfied && !opts?.force) return;

    // Already covered by an in-flight batch that asked for at least as much.
    const inFlight = statusInFlight.get(key);
    if (inFlight && !opts?.force && conflictsSatisfied) return inFlight;

    if (!entry?.fetchedAt) {
      set((s) => {
        const branches = new Map(s.branches);
        branches.set(key, { ...(branches.get(key) ?? EMPTY_BRANCH_ENTRY), fetching: true });
        return { branches };
      });
    }

    // Coalesce every branch requested this tick into one bulk call per project.
    let queued = statusQueue.get(projectId);
    if (!queued) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      queued = { branches: new Set(), conflictsFor: new Set(), promise, resolve };
      statusQueue.set(projectId, queued);
      queueMicrotask(() => void flushStatusQueue(projectId, set));
    }
    queued.branches.add(branch);
    if (opts?.conflicts) queued.conflictsFor.add(branch);
    statusInFlight.set(key, queued.promise);
    return queued.promise;
  },

  markMerged: (projectId, branch, prNumber) => {
    if (!projectId || !branch) return;
    const now = Date.now();
    set((s) => {
      const key = branchKey(projectId, branch);
      // A merge is async: it can resolve after the user switched workspace servers
      // and `clearAll()` wiped the store. Patch only a project we still track —
      // never resurrect the old workspace's branch state into the fresh one.
      if (!s.pulls.has(projectId) && !s.branches.has(key)) return {};

      // Already resolved by the merge route's own `pr:linked` broadcast, which
      // beats this HTTP response to the client and applied this very flip (see
      // `applyPrLinked`). Same transition rule as there: only the change into
      // `merged` is news about git. Flipping again would advance the entry's
      // epoch and retire the REAL post-merge read the server's invalidation
      // has already issued — discarding the right answer to re-ask for it.
      const held = s.pulls.get(projectId)?.byHeadRef.get(branch)?.find((pr) => pr.number === prNumber);
      if (held?.state === 'merged') return {};

      // Branch signals: merged, in base, nothing left to PR, no conflict. Flipping
      // only the PR would leave a stale summary offering a bogus "New PR" button.
      const branches = new Map(s.branches);
      branches.set(key, landedBranchEntry(branches.get(key), branch, now));

      // PR list: resolve this branch's open PR to `merged`.
      const pulls = new Map(s.pulls);
      const project = pulls.get(projectId);
      if (project) {
        const byHeadRef = new Map(project.byHeadRef);
        const prs = byHeadRef.get(branch);
        if (prs?.length) {
          byHeadRef.set(branch, prs.map((pr) => (
            pr.number === prNumber && pr.state === 'open'
              ? { ...pr, state: 'merged' as const, mergedAt: pr.mergedAt ?? new Date(now).toISOString() }
              : pr
          )));
          pulls.set(projectId, { ...project, byHeadRef });
        }
      }
      return { branches, pulls };
    });
  },

  applyPrLinked: (payload) => {
    // Guard on projectId as well as branch: this push is broadcast workspace-wide
    // on the 'jobs' channel, and two projects can hold same-named branches.
    if (!payload.projectId || !payload.branch) return;
    const project = get().pulls.get(payload.projectId);
    if (!project) return; // not tracking this project — nothing to patch
    // A workspace server that predates repo-aware job resolution names the
    // project by branch alone, and branch names are unique only within a
    // project — so the push can carry another repository's PR. Painted here it
    // would offer a Merge that sends that PR number to this project's repo, and
    // be held until this project's list carries it: never. The project's own
    // link is the authority on which repo its PRs live in.
    if (!prBelongsToProject(payload.url, payload.projectId)) return;
    const known = (project.byHeadRef.get(payload.branch) ?? []).find((pr) => pr.number === payload.number);

    // An OPEN pull request we have never seen, from a push that doesn't say
    // whether it is a draft (a workspace server that predates the field). The
    // draft flag is what locks the Merge button, so there is nothing safe to
    // paint: inventing `false` is an enabled Merge on a draft, inventing `true`
    // is a bogus "Mark ready". Don't guess — read the list, and let GitHub's
    // answer paint the PR one round-trip later. Closed/merged PRs never show
    // Merge, so for them the flag is moot and the push applies as-is.
    if (!known && payload.isDraft === undefined && payload.state === 'open') {
      void refetchPulls(payload.projectId, get);
      return;
    }

    set((s) => {
      const pulls = new Map(s.pulls);
      const project = pulls.get(payload.projectId);
      if (!project) return {};
      const byHeadRef = new Map(project.byHeadRef);
      const existing = byHeadRef.get(payload.branch) ?? [];
      const rest = existing.filter((pr) => pr.number !== payload.number);
      const known = existing.find((pr) => pr.number === payload.number);
      // A pull request we did not know as merged just did. Everything we hold
      // about the branch's git state was measured BEFORE that merge — so it
      // reads "not in base, ahead N", which next to a merged PR is the exact
      // "merged, then new commits" verdict that puts a "New PR" button in the
      // header for work that landed seconds ago. The in-app Merge button folds
      // its own success into the branch signals for this very reason
      // (`markMerged`); a merge that arrives by push (merged on github.com, or
      // our own merge route's broadcast beating its HTTP response) has to do
      // the same, or the header lies until the workspace has fetched origin
      // and pushed `branch-status:invalidated`.
      //
      // Only a TRANSITION into `merged` is news about git. A repeat delivery
      // for a PR we already hold as merged (a webhook retry, a second
      // producer) says nothing about commits pushed since, and must not knock
      // a real `ahead` back to 0.
      const landed = payload.state === 'merged' && known?.state !== 'merged';
      // The push is authoritative for the PR (the server just acted on it), so take
      // it directly — GitHub's list can lag the push by a beat and would otherwise
      // momentarily revert the chip. Preserve fields the push doesn't carry.
      //
      // …with one exception: `merged` is terminal and ABSORBS every other state.
      // GitHub never un-merges a PR, so ANY push reporting a merged PR as open or
      // closed is a stale/out-of-order delivery, not news — taking it would flap
      // the chip and re-offer Merge. (A PR that is merely `closed` may reopen.)
      const state = known?.state === 'merged' ? 'merged' : payload.state;
      // The draft flag decides whether the Merge button is locked, and the
      // pushes that matter most are exactly the ones that flip it: the draft
      // opened on push, and the un-draft after "Mark ready" / task Done. Take
      // it from the push when it says; when it doesn't (an older workspace
      // server), keep what we have — the next list read settles it. The only
      // way to reach the `false` fallback is a closed/merged PR we have never
      // seen, where no Merge button depends on it (the open case bailed above).
      const isDraft = payload.isDraft ?? known?.isDraft ?? false;
      const next: RepoPullRequest = {
        ...(known ?? { title: '', author: '', baseRef: '' }),
        number: payload.number,
        url: payload.url,
        state,
        headRef: payload.branch,
        isDraft,
      } as RepoPullRequest;
      byHeadRef.set(payload.branch, [next, ...rest].sort(
        (a, b) => (a.state === 'open' ? -1 : 0) - (b.state === 'open' ? -1 : 0),
      ));
      // Stamped so a list read already in flight — issued before this PR (or
      // this state of it) existed — cannot land afterwards and erase it.
      const pushed = new Map(project.pushed);
      pushed.set(payload.number, ++pushSeq);
      pulls.set(payload.projectId, { ...project, byHeadRef, pushed });
      if (!landed) return { pulls };
      // The placeholder stands in for a read we are OWED, never over one we
      // have. A producer that fetched the merge and invalidated the project
      // BEFORE announcing it says so (`refsFetched`): then an entry that is
      // fresh here was applied from a read issued after that invalidation,
      // i.e. measured against the fetched refs — the truth this flip only
      // guesses at (a PR merged into some other base is NOT in this project's
      // base), and nothing would re-read it for up to a poll. Without the
      // field there is no such guarantee — every producer that predates it
      // announced before it fetched, as does one whose fetch failed — so a
      // fresh-looking entry is pre-merge by construction and the flip applies
      // regardless. The client ships independently of the workspace fleet;
      // keying this on the wire, not on an assumed order, is what keeps the
      // fix working against servers that have not updated.
      const key = branchKey(payload.projectId, payload.branch);
      const held = s.branches.get(key);
      if (payload.refsFetched && held && held.fetchedAt != null && !held.stale) return { pulls };
      const branches = new Map(s.branches);
      branches.set(key, landedBranchEntry(held, payload.branch, Date.now()));
      return { pulls, branches };
    });
  },

  invalidate: ({ projectId, branches }) => {
    if (!projectId) return;
    const tracked: string[] = [];
    // Any branch whose cached value INCLUDED the conflict probe must be revalidated
    // with it again. Re-reading without `conflictsFor` would return
    // `conflictsWithBase: null` and silently strip the "Resolve conflicts"
    // affordance from the header the user is looking at.
    const conflictsFor: string[] = [];
    set((s) => {
      const next = new Map(s.branches);
      for (const [key, entry] of next) {
        if (!key.startsWith(`${projectId}${KEY_SEP}`)) continue;
        const branch = key.slice(projectId.length + KEY_SEP.length);
        if (branches && !branches.includes(branch)) continue;
        // `epoch` retires any read of this branch already in flight: it was
        // issued against refs that just moved, so its answer is not an answer.
        next.set(key, { ...entry, stale: true, epoch: entry.epoch + 1 });
        tracked.push(branch);
        if (entry.hasConflicts) conflictsFor.push(branch);
      }
      return { branches: next };
    });

    // Deliberately does NOT touch the PR list. This event means a REF moved, not
    // that GitHub's PR objects changed — and re-reading `…/github/pulls` here
    // would clobber the authoritative `pr:linked` push with GitHub's list, which
    // routinely lags it by a beat (a just-merged PR would flip back to "open").
    // The PR list has its own freshness path: the push, plus TTL/focus/poll.
    //
    // Revalidate quietly, and ONLY what we already track — recomputing status for
    // branches nobody is looking at is exactly the git work this design avoids.
    if (tracked.length) void get().warm(projectId, tracked, conflictsFor);
  },

  warm: async (projectId, branches, conflictsFor) => {
    if (!projectId || !branches.length) return;
    // Warming exists to make a bulk read cheap. On a workspace server too old to
    // have the bulk endpoint it degrades to one request per branch, so don't.
    if (bulkStatusUnsupported()) return;

    const wantConflicts = new Set(conflictsFor ?? []);
    const tracked = get().branches;
    // A branch whose cached value CARRIES the conflict probe must keep carrying
    // it: re-reading without `conflictsFor` returns `conflictsWithBase: null`,
    // silently stripping "Resolve conflicts" from the branch on screen.
    for (const branch of branches) {
      if (tracked.get(branchKey(projectId, branch))?.hasConflicts) wantConflicts.add(branch);
    }

    // Only warm what's actually due. Without this, every job switch (which
    // re-runs the warm effect) would re-request every branch in the project.
    // Branches already covered by an in-flight read are skipped, so a warm can
    // never race the foreground request for the branch being opened.
    const now = Date.now();
    const unique = [...new Set(branches)].filter((branch) => {
      if (statusInFlight.has(branchKey(projectId, branch))) return false;
      const entry = tracked.get(branchKey(projectId, branch));
      if (!entry || entry.fetchedAt == null || entry.stale) return true;
      if (wantConflicts.has(branch) && !entry.hasConflicts) return true;
      return now - entry.fetchedAt >= STATUS_TTL_MS;
    });
    if (!unique.length) return;
    // Claim the whole sweep up front, each branch until its own batch answers: a
    // warm that starts while this one is still going (the poll, a focus) skips
    // what this one will read rather than reading it a second time beside it.
    // Released by owner only, as `flushStatusQueue` does.
    let releaseClaim!: () => void;
    const claim = new Promise<void>((resolve) => { releaseClaim = resolve; });
    for (const branch of unique) statusInFlight.set(branchKey(projectId, branch), claim);
    const release = (released: string[]) => {
      for (const branch of released) {
        const key = branchKey(projectId, branch);
        if (statusInFlight.get(key) === claim) statusInFlight.delete(key);
      }
    };
    const superseded: string[] = [];
    try {
      for (let i = 0; i < unique.length; i += WARM_BATCH_SIZE * WARM_CONCURRENCY) {
        // Never warm a backgrounded tab — the workspace machine has better things to
        // do than run git for a screen nobody is looking at.
        if (appForeground().isHidden()) return;
        const slice = unique.slice(i, i + WARM_BATCH_SIZE * WARM_CONCURRENCY);
        const batches: string[][] = [];
        for (let j = 0; j < slice.length; j += WARM_BATCH_SIZE) batches.push(slice.slice(j, j + WARM_BATCH_SIZE));
        const results = await Promise.all(batches.map((batch) =>
          runBulkStatus(projectId, batch, batch.filter((b) => wantConflicts.has(b)), set),
        ));
        release(slice);
        superseded.push(...results.flat());
      }
    } finally {
      release(unique);
      releaseClaim();
    }
    // A branch whose refs moved (or whose merge we learned of by push) while
    // its read was out got no answer from it — ask again, now against the new
    // refs. Bounded: each round consumes one epoch bump, and bumps are finite.
    if (superseded.length) await get().warm(projectId, superseded, superseded.filter((b) => wantConflicts.has(b)));
  },

  setupListeners: () => {
    if (listenersInitialized) return () => undefined;
    listenersInitialized = true;
    const github = serverBridge()?.github;
    const onPrLinked = github?.onPrLinked?.((p: PrLinkedPayload) => get().applyPrLinked(p));
    const onInvalidated = github?.onBranchStatusInvalidated?.((p: BranchStatusInvalidatedPayload) => get().invalidate(p));
    // A merge started or ended somewhere — possibly in someone else's browser.
    // Lives here rather than in a view because the button showing it may not be
    // mounted when the event lands.
    const onMergeChange = github?.onPrMergeChange?.((p: PrMergeChangePayload) =>
      usePrMergeStore.getState().applyServerState(
        { serverId: useConnectionStore.getState().serverId, projectId: p.projectId, prNumber: p.prNumber },
        p.inFlight,
      ));
    if (onPrLinked) unsubscribers.push(onPrLinked);
    if (onInvalidated) unsubscribers.push(onInvalidated);
    if (onMergeChange) unsubscribers.push(onMergeChange);
    return () => {
      unsubscribers.forEach((u) => u());
      unsubscribers = [];
      listenersInitialized = false;
    };
  },

  clearAll: () => {
    // Invalidate every in-flight read: their results belong to the workspace we
    // just left and must never be written into the fresh store.
    generation += 1;
    pullsInFlight.clear();
    for (const queued of statusQueue.values()) queued.resolve();
    statusQueue.clear();
    statusInFlight.clear();
    resetRepoApiCapabilities();
    set({ pulls: new Map(), branches: new Map() });
  },
}));

type Setter = (fn: (s: BranchStatusState) => Partial<BranchStatusState>) => void;
/** The live store, for the module-level request helpers below. */
const stateOf = () => useBranchStatusStore.getState();

/**
 * Issue one bulk request and fold the results (and misses) into the store.
 *
 * Returns the branches whose answer was DISCARDED because their entry's `epoch`
 * moved while the request was out (a server invalidation, or a merge learned of
 * by push): what came back describes refs that no longer exist. The caller
 * owes those branches a fresh read.
 */
async function runBulkStatus(
  projectId: string,
  branches: string[],
  conflictsFor: string[],
  set: Setter,
): Promise<string[]> {
  const issuedAt = currentGeneration();
  // The epoch each branch was read under. A branch with no entry yet is epoch 0
  // — an entry seeded while we wait (a merge push for a never-opened branch)
  // starts at 1 and so retires this read for it, exactly as it should.
  const issuedEpoch = new Map(branches.map((b) => [b, stateOf().branches.get(branchKey(projectId, b))?.epoch ?? 0]));
  const superseded: string[] = [];
  /**
   * Whether the answer for `branch` is to be DISCARDED. A moved epoch retires
   * it — with one exception: a branch that has never resolved keeps its first
   * answer, marked `stale`. Discarding that would leave the entry at
   * `fetchedAt: null, fetching: true` ("Checking…") for as long as the re-read
   * cannot go out (a hidden tab, a server without the bulk endpoint), and a
   * first answer beats no answer even against refs that have since moved.
   * Either way the branch is reported back, and read again.
   */
  const outdated = (branch: string, entry: BranchStatusEntry | undefined): 'apply' | 'apply-stale' | 'discard' => {
    if ((entry?.epoch ?? 0) === issuedEpoch.get(branch)) return 'apply';
    superseded.push(branch);
    return entry?.fetchedAt == null ? 'apply-stale' : 'discard';
  };
  try {
    const result = await fetchBranchStatuses(projectId, branches, { conflictsFor });
    if (issuedAt !== currentGeneration()) return []; // store was reset mid-flight
    const now = Date.now();
    const computedConflicts = new Set(result?.conflictsComputedFor ?? []);
    set((s) => {
      const next = new Map(s.branches);
      for (const wire of result?.statuses ?? []) {
        // Every branch status enters the store through here (foreground read,
        // warm, and the old-server per-branch fallback alike), so this is the
        // one place the landing rule has to be applied for the whole client to
        // agree — header, task panel and job-list glyph read the same value.
        const status = applyLandingRule(wire);
        const key = branchKey(projectId, status.branch);
        const prev = next.get(key);
        const verdict = outdated(status.branch, prev);
        if (verdict === 'discard') continue;
        // NEVER downgrade the conflict answer. A read that didn't ask for the
        // probe reports `conflictsWithBase: null`; letting that overwrite a value
        // we already hold would strip "Resolve conflicts" from the header (a warm
        // and the foreground read can land in either order).
        const keepPrevConflicts = !computedConflicts.has(status.branch) && !!prev?.hasConflicts && !!prev.status;
        next.set(key, {
          status: keepPrevConflicts ? { ...status, conflictsWithBase: prev!.status!.conflictsWithBase } : status,
          fetchedAt: now,
          fetching: false,
          stale: verdict === 'apply-stale',
          hasConflicts: computedConflicts.has(status.branch) || keepPrevConflicts,
          epoch: prev?.epoch ?? 0,
        });
      }
      // A branch the server couldn't resolve (deleted ref, bad name) is a real
      // answer — "no status" — not a perpetual spinner.
      for (const branch of result?.unknown ?? []) {
        const key = branchKey(projectId, branch);
        const prev = next.get(key);
        const verdict = outdated(branch, prev);
        if (verdict === 'discard') continue;
        next.set(key, { status: null, fetchedAt: now, fetching: false, stale: verdict === 'apply-stale', hasConflicts: true, epoch: prev?.epoch ?? 0 });
      }
      return { branches: next };
    });
    return superseded;
  } catch {
    if (issuedAt !== currentGeneration()) return [];
    const now = Date.now();
    set((s) => {
      const next = new Map(s.branches);
      for (const branch of branches) {
        const key = branchKey(projectId, branch);
        const prev = next.get(key);
        if (prev?.fetchedAt != null) {
          // Transient failure over a value we already have: keep showing it.
          next.set(key, { ...prev, fetching: false, stale: true });
        } else if (prev) {
          // Never resolved (e.g. the project has no repo folder → 409). Settle it
          // as "no status" so the header stops spinning and simply hides the
          // merge affordances — the old code reached the same end state by
          // clearing `loading` on a failed read. `stale` makes the next ensure
          // retry immediately rather than wait out the TTL.
          next.set(key, { ...prev, status: null, fetchedAt: now, fetching: false, stale: true, hasConflicts: true });
        }
      }
      return { branches: next };
    });
    // A failed read left every entry `stale`; the next ensure retries anyway.
    return [];
  }
  // NOTE: `runBulkStatus` does NOT touch `statusInFlight`. Only the coalescing
  // queue registers there, and only it may deregister — see `flushStatusQueue`.
}

/** Drain the tick's queued branches for a project into a single bulk request. */
async function flushStatusQueue(projectId: string, set: Setter): Promise<void> {
  const queued = statusQueue.get(projectId);
  if (!queued) return;
  // Detach BEFORE reading (synchronously, no await between) so branches requested
  // after this point start a fresh batch rather than racing this one's fan-out.
  statusQueue.delete(projectId);
  const batch = [...queued.branches];
  let superseded: string[] = [];
  try {
    superseded = await runBulkStatus(projectId, batch, [...queued.conflictsFor], set);
  } finally {
    // Deregister only OUR OWN registrations: a later request for the same branch
    // may already have replaced the entry with its own promise, and blindly
    // deleting by key would drop that live registration and let a duplicate
    // request through.
    for (const branch of batch) {
      const key = branchKey(projectId, branch);
      if (statusInFlight.get(key) === queued.promise) statusInFlight.delete(key);
    }
    queued.resolve();
  }
  // Read again — AFTER deregistering, or `warm` would see these branches as
  // still in flight and skip them — whatever the request could not answer
  // because its refs moved while it was out. See `runBulkStatus`.
  if (superseded.length) {
    void stateOf().warm(projectId, superseded, superseded.filter((b) => queued.conflictsFor.has(b)));
  }
}
