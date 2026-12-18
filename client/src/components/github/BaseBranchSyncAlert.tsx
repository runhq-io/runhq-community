import React, { useEffect, useState } from 'react';
import {
  BASE_SYNC_MESSAGES,
  baseSyncFailureTitle,
  requestProjectBaseSync,
  runConflictResolution,
  serverSupportsGithubJobDispatch,
  useConnectionStore,
  useJobStore,
  useServerStatusStore,
  useTabStore,
} from '@runhq/ui';
import { useBaseBranchSyncStore, pendingAlertFor } from '../../stores/baseBranchSyncStore';
import { BaseSyncModal, baseSyncNote } from './BaseSyncFeedback';

/** A job as this modal needs it: who to dispatch to, and what to call it. */
interface JobRef {
  id: string;
  /** Its display name, or its branch when it has none. May be null for neither. */
  label: string | null;
  gitBranch: string | null;
  /**
   * Whether it can be handed the work order: only a job with a coder channel
   * can, and the workspace skips one without it. Naming such a job in the modal
   * would promise something the dispatch then doesn't do — the very surprise
   * this closes — so it is named as the target only when this holds.
   */
  dispatchable: boolean;
}

/**
 * The job on screen in this project, or null when none is: the project's
 * selected job, with the project's pane on the Jobs tab (the Jobs pane is kept
 * mounted behind the other tabs, so the selection alone does not mean the job
 * is in view).
 *
 * Read field by field rather than as one selected object: a selector that
 * builds an object returns a new identity on every store read, which zustand
 * treats as a change (re-render on every unrelated job update, and React's
 * cached-snapshot warning).
 */
function useViewedJob(projectId: string): JobRef | null {
  const id = useJobStore((s) => {
    const job = s.selectedJobId ? s.jobs.get(s.selectedJobId) : undefined;
    return job && job.projectId === projectId ? job.id : null;
  });
  const gitBranch = useJobStore((s) => (id ? s.jobs.get(id)?.gitBranch ?? null : null));
  const name = useJobStore((s) => (id ? s.jobs.get(id)?.name ?? null : null));
  const dispatchable = useJobStore((s) => (id ? !!s.jobs.get(id)?.channelId : false));
  const onJobsTab = useTabStore((s) => {
    const selection = s.layouts[projectId]?.selection;
    return selection?.kind === 'tab' && selection.tab === 'jobs';
  });
  if (!onJobsTab || !id) return null;
  return { id, label: name ?? gitBranch, gitBranch, dispatchable };
}

/**
 * This project's job on `branch` — how a failure that names a merged branch is
 * turned into the job it stems from, so the dispatch can name that job outright
 * instead of leaving the workspace to re-derive it from the branch string. Null
 * when no branch is named or this browser holds no job for it (the workspace
 * still resolves it from the branch then).
 */
function useProjectJobOnBranch(projectId: string, branch: string | null): JobRef | null {
  const id = useJobStore((s) => {
    if (!branch) return null;
    for (const job of s.jobs.values()) {
      if (job.projectId === projectId && job.gitBranch === branch && job.channelId) return job.id;
    }
    return null;
  });
  const name = useJobStore((s) => (id ? s.jobs.get(id)?.name ?? null : null));
  if (!id || !branch) return null;
  return { id, label: name ?? branch, gitBranch: branch, dispatchable: true };
}

/**
 * Raises the "local base wasn't updated" modal for a project whose base moved
 * on GitHub WITHOUT a UI merge — a push straight to the base (an agent told to
 * "merge to main and push", a laptop, a bot) or a pull request merged on
 * github.com — when the workspace could not fast-forward its checkout.
 *
 * That checkout is what the project's Preview tab serves from. When the sync
 * fails silently the preview keeps showing old code with nothing to explain
 * why, which is exactly the frustration this exists to end. A successful sync
 * is silent: the preview simply shows the new code.
 *
 * Mounted once per selected project (the desktop tab shell), NOT per tab. A
 * failure that stems from a job — a merge, whose PR head names the job — is
 * raised AT that job: shown while that job is the one on screen, and there
 * when the user switches to it, never over the job they happened to switch to
 * while the merge ran. A failure no job stems from (a push, the boot catch-up)
 * is raised wherever the user is looking. Dismissing it silences repeats of
 * the same failure; a different one (other files in the way) is raised again.
 *
 * Offers the same one-click "Sync in a job" the merge-click modal always had:
 * a job's coder is reopened with the instruction in its chat and opened on
 * screen. It has to — the clicker sees THIS modal first (the broadcast beats
 * the merge's HTTP response), and a teammate only ever sees this one.
 *
 * Which job: THE ONE THE FAILURE STEMS FROM, whenever one does — the merged
 * branch's — wherever the modal is shown. The chip lives on every surface of
 * the project, so the modal can be summoned over job B while the failure is
 * job A's merge; B is then in the middle of its own work, and writing A's
 * work order into B's coder hijacks it (after an earlier
 * round had sent it to "the job on screen" on purpose). The ID of A's job is
 * sent outright, so the workspace never re-derives a job from the branch
 * (that is how an order once landed in "the job above").
 * When A's job has no coder channel to drive, its BRANCH goes — the workspace
 * then offers A's task a new coder — and still never the job on screen. Only a
 * failure no job stems from (a push, the boot catch-up) falls to the job in
 * view, else the workspace picks the project's most recently worked coder. The
 * target is named in the modal either way: this action must never be a guess
 * about where the work order lands.
 */
export const BaseBranchSyncAlert: React.FC<{
  projectId: string;
  /** The connected workspace — the job the fix goes to is opened within it. */
  serverId: string;
  /** Open a job on its canonical route (project + job). Without it the action
   *  still dispatches; the user just isn't taken to the coder. */
  onOpenJob?: (projectId: string, jobId: string) => void;
}> = ({ projectId, serverId, onOpenJob }) => {
  // The job on screen, if it is this project's: where a job-owned failure is
  // shown, and — only for a failure no job stems from — the job that carries
  // out the sync. Read from the stores, not plumbed from each surface, so the
  // modal — mounted once per page — is right wherever it is raised.
  const viewedJob = useViewedJob(projectId);
  const alert = useBaseBranchSyncStore((s) => pendingAlertFor(s, projectId, viewedJob?.gitBranch ?? null));
  // The job the failure stems from (the merged branch's): it takes the sync.
  const owningJob = useProjectJobOnBranch(projectId, alert?.branch ?? null);
  const dismiss = useBaseBranchSyncStore((s) => s.dismiss);
  const resolveIfStanding = useBaseBranchSyncStore((s) => s.resolveIfStanding);
  const hydrate = useBaseBranchSyncStore((s) => s.hydrate);
  const connected = useConnectionStore((s) => s.connected);
  // Offered only when the connected server advertises it can reopen a job and
  // drive its coder (its own /info capability map) — never dispatch into a 404.
  const canDispatchJob = useServerStatusStore((s) => serverSupportsGithubJobDispatch(s.features));
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  // The broadcast is only heard while connected; whatever landed before this
  // browser (re)connected — the workspace's boot-time catch-up above all — is
  // fetched here. Re-runs on every reconnect so a missed success clears a
  // stale alert and a missed failure raises one.
  useEffect(() => {
    if (connected) void hydrate(projectId);
  }, [projectId, connected, hydrate]);
  // A new failure is a new conversation: don't carry the last attempt's error.
  // (`sync` is the failure's identity: a repeat, attributed or not, keeps it.)
  useEffect(() => { setSyncError(null); }, [alert?.sync]);
  if (!alert) return null;
  const detail = baseSyncNote(alert.sync);
  if (!detail) return null;
  // The job this modal acts on: the one the failure stems from; only when no
  // job does, the one it is shown over. Its ID is what the dispatch is keyed on
  // — the branch goes along so a workspace too old to read the ID (or one whose
  // job the browser doesn't hold) resolves the same coder. A failure that stems
  // from a job whose coder this browser can't drive goes by that job's branch
  // alone: the job on screen is never its stand-in. A job with no coder channel
  // is not named: the workspace would pass it over, so claiming it here would
  // be a lie about where the order lands.
  const target = alert.branch ? owningJob : (viewedJob?.dispatchable ? viewedJob : null);
  const branch = alert.branch ?? target?.gitBranch ?? undefined;

  const syncInJob = async () => {
    // The failure this request is about — the answer may land after another has replaced it.
    const askedAbout = alert.sync;
    setSyncError(null);
    setSyncing(true);
    await runConflictResolution(
      () => requestProjectBaseSync(projectId, alert.sync.baseBranch, alert.sync.outcome, branch, target?.id),
      {
        wsId: serverId,
        setError: setSyncError,
        // The fix is in a coder's hands: this warning has done its job.
        navigateToCoder: ({ jobId }) => {
          dismiss(projectId);
          onOpenJob?.(projectId, jobId);
        },
        messages: BASE_SYNC_MESSAGES,
        // The workspace re-measured the checkout and it is current: it has been
        // caught up since this was raised (and this browser missed the clear).
        // Its verdict ends that warning here too — chip and modal — but never a
        // newer one that arrived while the request was in flight.
        onAlreadyCurrent: () => resolveIfStanding(projectId, askedAbout),
      },
    );
    setSyncing(false);
  };

  return (
    <BaseSyncModal
      sync={alert.sync}
      detail={detail}
      title={baseSyncFailureTitle(alert.sync.baseBranch, alert.trigger)}
      targetJob={target?.label ?? null}
      onClose={() => dismiss(projectId)}
      onResolveInJob={canDispatchJob ? () => { void syncInJob(); } : undefined}
      resolving={syncing}
      resolveError={syncError}
    />
  );
};

export default BaseBranchSyncAlert;
