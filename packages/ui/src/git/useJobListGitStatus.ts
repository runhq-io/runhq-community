import { useCallback, useEffect, useRef } from 'react';
import { useConnectionStore } from '../stores/connectionStore';
import { useJobStore } from '../stores/jobStore';
import { useBranchStatusStore } from './branchStatusStore';
import { usePrAuditStore } from './prAuditStore';
import { appForeground } from '../platform/foreground';

/**
 * Backstop refresh cadence for a project's job LIST. Deliberately the same
 * 60s as {@link useLiveBranchPr} uses for the branch on screen: the list now
 * shows the same PR/review verdicts the job header does, so it must not be
 * allowed to lag behind the header a user can open beside it.
 *
 * As there, this only has to cover changes the server never observes — the
 * instant signals are its `pr:linked` / `branch-status:invalidated` /
 * `pr-audit:updated` pushes, plus focus/visibility.
 */
const POLL_MS = 60_000;

/**
 * Returning to a tab fires `visibilitychange` AND `focus` — one user action,
 * two events — and each would otherwise issue every read again. `ensurePulls`
 * and `ensureAudits` happen to survive that on their in-flight slot, and so,
 * now, does `warm` (it claims its branches while it reads them); this window
 * still fuses the pair before any of it starts. It was added when `warm` did not
 * claim: a live-workspace HAR showed two identical 14-branch `branch-statuses`
 * POSTs 16ms apart, 2.2s and 2.7s of workspace CPU for the same answer. Long
 * enough to fuse the pair, far shorter than any deliberate refresh.
 */
const COALESCE_MS = 1_000;

/**
 * Keep a project's PR list, branch statuses and review verdicts fresh for
 * every job in it — not just the one that happens to be open.
 *
 * Before this existed, that freshness was owned entirely by the OPEN job's
 * `useLiveBranchPr` / `usePrAudit`, and the list had a single warm-once pass at
 * hydration. That was sufficient while the job list showed nothing about a
 * job's pull request; it stopped being sufficient the moment the rows started
 * carrying PR + audit state, because "you have to select a job to see its
 * current state" is exactly what showing it in the list is meant to fix.
 *
 * All three reads are project-wide or bulk, and every store skips what it
 * already holds fresh, so the cost of watching a whole list is a couple of
 * requests a minute — the same order as watching one job:
 *  - the PR list is ONE request per project (`ensurePulls`),
 *  - branch statuses are one bounded bulk request (`warm`), memoised server-side
 *    against each branch's ref SHAs, and deliberately WITHOUT the expensive
 *    `merge-tree` conflict probe (only the branch actually on screen asks for
 *    that, via `useLiveBranchPr`),
 *  - audits are ONE request per project (`ensureAudits`).
 *
 * Nothing runs while the tab is hidden, and a project with no branch-carrying
 * job is skipped outright — no row there can show a PR badge, so there is
 * nothing worth reading.
 *
 * `poll: false` declares interest WITHOUT the backstop timer, for a list that
 * is mounted but not necessarily on screen (the mobile drawer renders every
 * project's jobs and stays mounted while closed). Those rows still go live on
 * the server's pushes, which patch the stores for any project they hold —
 * they simply don't pay for a timer nobody is watching.
 */
export function useJobListGitStatus(
  projectId: string | null | undefined,
  opts?: { poll?: boolean },
): void {
  const poll = opts?.poll ?? true;
  const ensurePulls = useBranchStatusStore((s) => s.ensurePulls);
  const warm = useBranchStatusStore((s) => s.warm);
  const ensureAudits = usePrAuditStore((s) => s.ensureAudits);

  // A stable primitive, so this only changes when the project's set of job
  // branches actually changes — not on every unrelated job-store write (a
  // status tick, a rename, a token count). Sorted so ordering churn is invisible.
  //
  // LIVE jobs only, the list's own contract (`useJobsByProject`): the store also
  // holds every archived job once the Archived section is opened or a search
  // runs, and watching those turned 47 branches into 594 — a sweep longer than
  // the poll, so the workspace ran git for it without pause. The open job's
  // header keeps its own branch fresh (`useLiveBranchPr`), archived or not.
  const branchesKey = useJobStore((s) => {
    if (!projectId) return '';
    const out: string[] = [];
    for (const job of s.jobs.values()) {
      if (job.projectId === projectId && job.archivedAt == null && job.gitBranch) out.push(job.gitBranch);
    }
    return [...new Set(out)].sort().join('\n');
  });

  // Timestamp of the last refresh, so the paired tab-return events fuse into
  // one. A ref, not state: it must not re-render or re-create the callback.
  const lastRefreshAt = useRef(0);

  const refresh = useCallback((force: boolean) => {
    if (!projectId || !branchesKey) return;
    if (appForeground().isHidden()) return;
    // Only the backstop signals can arrive in pairs; the mount read is a
    // distinct question (a new project / a new branch set) and always runs.
    if (force) {
      const now = Date.now();
      if (now - lastRefreshAt.current < COALESCE_MS) return;
      lastRefreshAt.current = now;
    }
    void ensurePulls(projectId, { force });
    void ensureAudits(projectId, { force });
    // `warm` has no force: it re-reads whatever is stale or past its TTL, which
    // on the poll cadence is everything. Forcing it would re-run git for every
    // branch on every focus event — the one genuinely per-branch cost here.
    void warm(projectId, branchesKey.split('\n'));
  }, [projectId, branchesKey, ensurePulls, ensureAudits, warm]);

  // Declare interest: load anything missing/stale for this project's list.
  useEffect(() => { refresh(false); }, [refresh]);

  // A reconnect is a gap in the server's pushes, not just a slow moment: the
  // listeners were torn down for its whole duration, so every `pr:linked` /
  // `branch-status:invalidated` / `pr-audit:updated` that fired while the
  // socket was down is simply gone. The workspace used to be rebuilt around
  // that gap, which re-read all of this as a side effect; it deliberately is
  // not any more (a blip must not unmount the user's drafts), so the re-read
  // has to be asked for here. Without it a merged PR keeps offering Merge, and
  // a failed audit still reads green, until the 60s backstop comes round.
  //
  // This is the ONE place that re-read is armed. It is project-wide — the PR
  // list, every job branch's status, every audit — so the open job's header
  // (useLiveBranchPr, reading these same stores for one of those branches) is
  // refreshed by it too and does not arm a second, redundant listener.
  const connected = useConnectionStore((s) => s.connected);
  const wasConnected = useRef(connected);
  useEffect(() => {
    const reconnected = connected && !wasConnected.current;
    wasConnected.current = connected;
    if (reconnected) refresh(true);
  }, [connected, refresh]);

  // Backstops for changes the server can't push (an agent committing inside its
  // worktree; a PR merged on github.com in another tab).
  useEffect(() => {
    if (!poll || !projectId) return;
    const unsubscribe = appForeground().subscribe(() => refresh(true));
    const interval = setInterval(() => refresh(true), POLL_MS);
    return () => {
      unsubscribe();
      clearInterval(interval);
    };
  }, [poll, projectId, refresh]);
}
