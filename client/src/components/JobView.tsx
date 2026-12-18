import React, { useState, useEffect, useLayoutEffect, useRef, useMemo, useCallback } from 'react';
import { createPortal } from 'react-dom';
import type { Job, AgentEntity, Todo, TodoStatus } from '@runhq/server-protocol';
import { deployFixLoopOfTask, describeJobArchiveReason, isTerminalStatus, todoStatusRank, MERGE_UNCONFIRMED_CODE, undeployedMergeBranch } from '@runhq/server-protocol';
import { buildTodoStatusOptions, StatusOptionRow, STATUS_MENU_CLASS, todoStatusMeta, type DeployEnvLite } from './TodoView.constants';
import { useProjectGithub } from '../hooks/useProjectGithub';
import { useLiveBranchPr } from '../hooks/useLiveBranchPr';
import { usePrAudit } from '../hooks/usePrAudit';
import { isAutoAuditPending } from './github/autoAuditPending';
import { PrAuditChip } from './github/PrAuditBadge';
import { autoMergeStatusView, type AutoMergeAction } from './github/autoMergeStatusView';
import { AutoMergeStatusChip } from './github/AutoMergeStatusChip';
import { DeployFixLoopNote } from './deploy/DeployFixLoopNote';
import { JobAuditingIndicator } from './github/JobAuditingIndicator';
import { autoMergeStatusKey, useAutoMergeStatusStore } from '../stores/autoMergeStatusStore';
import { openProjectSettingsSection } from '../lib/openProjectGithubSettings';
import { useJobLifecycleOp, useJobStore } from '@runhq/ui';
import { useAgentEntityStore } from '@runhq/ui';
import { useAgentStore } from '@runhq/ui';
import { formatCost } from '../utils/formatCost';
import { JobStartedAgo } from './JobStartedAgo';
import { JobQueuedBadge } from './JobQueued';
import { JobPreviewControl, jobPreviewAvailable } from './JobPreviewControl';
import { useTodoStore } from '../stores/todoStore';
import { useChannelStore } from '@runhq/ui';
import { useConnectionStore } from '@runhq/ui';
import { useProjectStore } from '@runhq/ui';
import { useServerHomeNav } from '../pages/useServerHomeNav';
import { useOpenPullRequest } from '../pages/useOpenPullRequest';
import { ChannelView } from './ChannelView';
import { useJobBackingChannel } from '@runhq/ui';
import { TerminateJobPrompt, isJobSessionLive } from './TerminateJobPrompt';
import {
  Archive,
  ArchiveRestore,
  Pin,
  PinOff,
  Square,
  Trash2,
  GitBranch,
  Loader,
  X,
  AlertOctagon,
  ChevronDown,
  ChevronLeft,
  ExternalLink,
  GitPullRequest,
  RefreshCw,
  HelpCircle,
  Globe,
  Sparkles,
  Terminal as TerminalIcon,
  Link2,
} from 'lucide-react';
import { useIsMobile } from '../hooks/useIsMobile';
import { JobHeaderMenu, HEADER_CONTROL, type JobHeaderMenuItem } from './JobHeaderMenu';
import { API_URL } from '@/lib/env';
import { copyShareLink } from '../lib/shareLink';
import { mintJobSharePath, type JobLinkTarget } from '../utils/jobLink';
import { useTranslation } from 'react-i18next';
import { JobConfirmDialog, deleteJobConfirm, endSessionConfirm, type JobConfirm } from './sidebar/JobConfirmDialog';
import { lifecycleOpLabel } from './sidebar/JobLifecycleBadge';
import { MergeButton, MergeErrorChip, OpenPrErrorChip, AlreadyMergedChip, UndeployedBranchChip, MergeStatusHint, MergeStatusPendingChip, mergeErrorIsConflict, type MergeMethod } from './github/MergeButton';
import { useMarkPrReady } from '../hooks/useMarkPrReady';
import { useJobMergeControlStore } from '../stores/jobMergeControlStore';
import { usePrMerge, usePrMergeStore, runPrMerge, useMergeBusyLabel } from '../stores/prMergeStore';
import { OpenPrPrepareModal } from './github/OpenPrPrepareModal';
import type { BranchWorkState } from '@runhq/server-protocol';
import { BaseSyncChip } from './github/BaseSyncFeedback';
import { useBaseBranchSyncStore } from '../stores/baseBranchSyncStore';
import { runConflictResolution, serverSupportsGithubJobDispatch, shouldOfferConflictResolutionJob } from '../hooks/resolveConflicts';
import { coderPaneMenuRow, useCoderPaneControl, useServerStatusStore } from '@runhq/ui';
import { useAuthStore, useUserDirectoryFor, useHasPermission, useMayManageJob } from '@runhq/ui';
import { jobRowPrStatus, shouldOfferOpenPr, shouldShowHeaderPrVerdict, shouldShowMergeHint } from './jobPrStatus';
import { PrVerdictChip } from './github/PrVerdictChip';
import { formatCompactDuration, formatRelativeTime } from '../utils/relativeTime';
import { useBrowserJobMember } from './remoteBrowser/jobAccess';
import { BrowserTeamNote } from './remoteBrowser/BrowserTeamNote';

interface JobViewProps {
  job: Job;
  isAdmin: boolean;
  onClose?: () => void;
  /**
   * Leave the job for the list it was picked from. The jobs pane hands this
   * down only when the list is NOT beside the job (a narrow viewport shows
   * one or the other); with it the header leads with a back control.
   */
  onBack?: () => void;
}

// Stable empty reference so the project-store selector below never returns a
// fresh array (which would re-render every tick).
const EMPTY_ENVIRONMENTS: DeployEnvLite[] = [];

export const JobView: React.FC<JobViewProps> = ({ job, isAdmin, onClose, onBack }) => {
  const agent = useAgentEntityStore((s) => job.agentId ? s.entities.get(job.agentId) : undefined);
  const todoId = job.todoId;
  const todo = useTodoStore((s) => todoId ? s.todos.get(todoId) : undefined);
  // The job's task may be older than the hydration window: fetch its row.
  const ensureTodoBody = useTodoStore((s) => s.ensureTodoBody);
  useEffect(() => { if (todoId && !todo) void ensureTodoBody(todoId); }, [todoId, todo, ensureTodoBody]);
  // Deploy environments for this job's project drive the per-env "Deployed → <env>"
  // rows in the status picker.
  const environments = useProjectStore((s) =>
    (job.projectId ? s.projects.get(job.projectId)?.deployConfig?.environments : undefined) ?? EMPTY_ENVIRONMENTS,
  ) as DeployEnvLite[];
  const endJob = useJobStore((s) => s.endJob);
  // "Deploy until it works" on this job's task: its line and controls stand here
  // too, where the job reports on it — not only on the Deploy tab.
  const project = useProjectStore((s) => (job.projectId ? s.projects.get(job.projectId) : undefined));
  const deployFixLoop = project && todoId ? deployFixLoopOfTask(project, todoId) : null;
  const mayManageDeploys = useHasPermission('manage_project') || isAdmin;
  const deployFixLoopNote = project && deployFixLoop ? (
    <div className="shrink-0 border-b border-slate-700/60 px-3 py-1.5">
      <DeployFixLoopNote project={project} canStop={mayManageDeploys} todoId={todoId} />
    </div>
  ) : null;

  const { channel, fetchFailed, channelsLoaded } = useJobBackingChannel(job, agent);
  const { t } = useTranslation('sidebar');
  // The member's own browser job: told once what the team sees of it (BrowserTeamNote).
  const ownBrowserJob = useBrowserJobMember(job).isMe;
  const teamNote = ownBrowserJob ? (
    <div className="shrink-0 px-3 pt-2">
      <BrowserTeamNote where="job" />
    </div>
  ) : null;

  // The job's lifecycle — pin, archive, end, delete — is the same set
  // the job row's right-click menu offers (JobContextMenu), confirmed by the
  // same dialog: the header's close button and its ⋯ menu are two more ways
  // in, not a second, thinner version of it.
  const [confirm, setConfirm] = useState<JobConfirm | null>(null);
  const handleClose = () => setConfirm(endSessionConfirm(job.id, t));
  // The job's own people (its owner, who started it) act on it whatever their
  // roles, as the server lets them; anyone else needs `manage_jobs`. Deleting
  // reaches past one person's work, so it stays with `manage_jobs`.
  const mayManage = useMayManageJob(job);
  const mayDelete = useHasPermission('manage_jobs') || isAdmin;
  const lifecycle: JobLifecycleActions | undefined = mayManage
    ? {
        endSession: handleClose,
        deleteJob: mayDelete ? () => setConfirm(deleteJobConfirm(job.id, t)) : undefined,
      }
    : undefined;

  // Modal state for "close job?" prompt after terminal status change
  const [closePrompt, setClosePrompt] = useState<{ statusLabel: string } | null>(null);

  const handleTodoStatusChange = async (newStatus: TodoStatus) => {
    if (!todo) return;
    await useTodoStore.getState().updateTodo(todo.id, { status: newStatus });
    if (isTerminalStatus(newStatus) && isJobSessionLive(job)) {
      const label = todoStatusMeta(newStatus, environments).label;
      setClosePrompt({ statusLabel: label });
    }
  };

  const handleClosePromptConfirm = () => {
    setClosePrompt(null);
    void endJob(job.id);
    onClose?.();
  };

  // The task-status dropdown is the job's ONE status. It leads the header's
  // right-hand cluster (`statusSlot`), ahead of the merge status and the ⋯
  // menu (`actions`), rather than sitting glued to the job name on the left.
  // Beside it, while the job's pull request is being audited: a finished job
  // waits on that audit before it merges, and "Done" alone read as stuck.
  const statusSlot = todo ? (
    <span className="inline-flex items-center gap-1">
      <TodoStatusDropdown todo={todo} environments={environments} onStatusChange={handleTodoStatusChange} />
      <JobAuditingIndicator job={job} />
    </span>
  ) : undefined;
  // Every job gets the cluster, task or not: the ⋯ menu's coder switch,
  // preview and API cost are the job's, and a job started without a task
  // otherwise had no menu at all. Only the merge status inside it is the
  // task's — see {@link JobHeaderActions}.
  const tabBarRight = <JobHeaderActions job={job} todo={todo} channelId={channel?.id} lifecycle={lifecycle} />;

  if (!channel) {
    // Channel is unavailable if:
    // - The explicit fetch returned 404/error, OR
    // - The job has no channelId AND channels are loaded (so fallback lookups had a chance)
    const channelUnavailable = fetchFailed || (!job.channelId && channelsLoaded);

    return (
      <div className="flex flex-col h-full">
        <JobHeader
          job={job}
          agent={agent}
          onClose={handleClose}
          onBack={onBack}
        />
        <div className="flex-1 flex flex-col items-center justify-center text-slate-500 text-sm gap-2">
          {channelUnavailable ? (
            <>
              <AlertOctagon className="w-8 h-8 text-slate-600" />
              <span>Job channel is unavailable</span>
              <span className="text-xs text-slate-600">The backing channel for this job could not be found</span>
            </>
          ) : (
            <>
              <Loader className="w-5 h-5 animate-spin text-slate-600" />
              <span>Loading job...</span>
            </>
          )}
        </div>
        {closePrompt && (
          <TerminateJobPrompt
            statusLabel={closePrompt.statusLabel}
            onCloseJob={handleClosePromptConfirm}
            onKeepRunning={() => setClosePrompt(null)}
          />
        )}
        {confirm && <JobConfirmDialog confirm={confirm} onDone={() => setConfirm(null)} />}
      </div>
    );
  }

  // Render full ChannelView with the job's backing channel
  return (
    <div className="flex flex-col h-full">
      <JobHeader
        job={job}
        agent={agent}
        onClose={handleClose}
        onBack={onBack}
        statusSlot={statusSlot}
        actions={tabBarRight}
      />
      {teamNote}
      {deployFixLoopNote}
      <div className="flex-1 min-h-0 relative">
        <ChannelView channel={channel} hideHeader jobId={job.id} />
      </div>
      {closePrompt && (
        <TerminateJobPrompt
          statusLabel={closePrompt.statusLabel}
          onCloseJob={handleClosePromptConfirm}
          onKeepRunning={() => setClosePrompt(null)}
        />
      )}
      {confirm && <JobConfirmDialog confirm={confirm} onDone={() => setConfirm(null)} />}
    </div>
  );
};

// --- Todo Status Dropdown ---

const TodoStatusDropdown: React.FC<{
  todo: Todo;
  environments: DeployEnvLite[];
  onStatusChange: (status: TodoStatus) => void;
}> = ({ todo, environments, onStatusChange }) => {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      if (
        btnRef.current?.contains(e.target as Node) ||
        menuRef.current?.contains(e.target as Node)
      ) return;
      setOpen(false);
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [open]);

  const options = useMemo(() => buildTodoStatusOptions(environments), [environments]);
  const current = todoStatusMeta(todo.status, environments);

  // Position the portal dropdown below the button
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useEffect(() => {
    if (open && btnRef.current) {
      const rect = btnRef.current.getBoundingClientRect();
      setPos({ top: rect.bottom + 4, left: rect.left });
    }
  }, [open]);

  // The menu is as wide as its widest status row, so left-aligning it under the
  // button can run it past the right edge. Measure and pull it back in.
  useLayoutEffect(() => {
    if (!open || !pos || !menuRef.current) return;
    const margin = 8;
    const { width } = menuRef.current.getBoundingClientRect();
    const maxLeft = Math.max(margin, window.innerWidth - width - margin);
    if (pos.left > maxLeft) setPos({ ...pos, left: maxLeft });
  }, [open, pos]);

  return (
    <>
      <button
        ref={btnRef}
        onClick={() => setOpen(!open)}
        className={`${HEADER_CONTROL} gap-1.5 px-2.5 font-medium text-slate-200`}
        title="Update job status"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        <span className={`shrink-0 flex ${current.color}`}>{current.icon}</span>
        {/* A phone-width header shows the status by its icon (each status has
            its own) — a label like "Deployed → homepage - prod" alone would
            push the merge status onto a second row. See JobHeader. */}
        <span className="sr-only [@container(min-width:30rem)]:not-sr-only whitespace-nowrap">{current.label}</span>
        <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
      </button>
      {open && pos && createPortal(
        <>
          <div className="fixed inset-0 z-50" onClick={() => setOpen(false)} />
          <div
            ref={menuRef}
            className={`fixed z-50 ${STATUS_MENU_CLASS}`}
            style={{ top: pos.top, left: pos.left }}
          >
            {options.map((s) => (
              <button
                key={s.value}
                onClick={() => {
                  setOpen(false);
                  if (s.value !== todo.status) onStatusChange(s.value as TodoStatus);
                }}
                className={`w-full flex items-center gap-2 px-3 py-1.5 text-[13px] text-slate-200 hover:bg-slate-600/60 transition-colors ${
                  s.value === todo.status ? 'bg-slate-600/50 font-medium' : ''
                }`}
              >
                <StatusOptionRow option={s} />
              </button>
            ))}
          </div>
        </>,
        document.body
      )}
    </>
  );
};

// --- Job header actions ---

/**
 * The job header's right-hand cluster, after the task status: the MERGE
 * STATUS — one chip saying where this branch stands — and a [⋯] menu holding
 * every secondary affordance.
 *
 * It used to be a flat run of chips (branch, refresh, audit, merge state,
 * view task, preview, cost). Together they were wider than the header on any
 * pane narrower than ~850px, so the header habitually ran to two or three
 * rows of controls above a chat — "such a waste of space". A job header
 * answers two questions: what is this task's status, and can this land. Those
 * two keep their chips; the rest is one click away in {@link JobHeaderMenu},
 * which hosts the live controls themselves rather than stand-ins for them.
 *
 * Failures stay on the row beside the merge status, never in the menu: a
 * merge that was refused, a PR that could not be opened and a base checkout
 * that could not be fast-forwarded are things that just happened to the user,
 * and a notice nobody opens the menu to find is a notice nobody reads. They
 * are also the only chips here that can push the header onto a second row,
 * which is the right trade for an error and wrong for everything else.
 *
 * The merge status is the TASK's: its draft PR un-drafts when the task is
 * marked done, and its "not mergeable yet" checklist is that task's checklist.
 * A job started without a task (or whose task row hasn't loaded yet) gets the
 * ⋯ menu alone.
 */
export const JobHeaderActions: React.FC<{
  job: Job;
  /** The job's task; absent for a job started without one. */
  todo?: Todo;
  /** The job's backing channel — the conversation the API cost is summed from. */
  channelId?: string;
  /** The job's lifecycle rows — offered to admins only, as the right-click menu is. */
  lifecycle?: JobLifecycleActions;
}> = ({ job, todo, channelId, lifecycle: lifecycleRows }) => {
  // A job that uses a member's own browser: only that member instructs it. Everyone else
  // reads it, and may still end its session (the server refuses them every other write: 403 job_private), so they
  // are offered nothing that dispatches, renames, pins, archives or deletes it.
  const browserMember = useBrowserJobMember(job);
  const instruct = browserMember.mayInstruct;
  const lifecycle = lifecycleRows;
  const lifecycleOp = useJobLifecycleOp(job.id);
  const coderPane = useCoderPaneControl(job.id);
  const { t } = useTranslation('serverConfig');
  const { t: tSidebar } = useTranslation('sidebar');
  const wsId = useConnectionStore((s) => s.serverId);
  // Canonical "open a job" navigation (select project + Jobs tab + job + URL).
  const homeNav = useServerHomeNav(wsId ?? undefined);
  const conversation = useAgentStore((s) => (channelId ? s.conversations.get(channelId) : undefined));

  // If this job ran on a git branch (worktree coder) and a pull request was
  // opened for that branch, surface a clickable link straight to it on GitHub.
  const { link, loading: linkLoading, mergePullRequest, requestConflictResolution, requestAuditFix } = useProjectGithub(job.projectId ?? '');
  const canDispatchGithubJob = useServerStatusStore((s) => serverSupportsGithubJobDispatch(s.features));
  // "Fix issues" straight from the audit chip popover — reopens this job's coder
  // in place (no trip to the Pull Requests tab). The chip flips to "Fixing…" via
  // the server's pr-audit event once the coder is dispatched.
  const [fixingAudit, setFixingAudit] = useState(false);
  const [fixAuditError, setFixAuditError] = useState<string | null>(null);
  const [resolvingConflicts, setResolvingConflicts] = useState(false);
  const [openingPr, setOpeningPr] = useState(false);
  const [openPrError, setOpenPrError] = useState<string | null>(null);
  // Locally dismissed value of the PERSISTED `job.error` PR-open warning (set by
  // the server's ready-for-review path when a finished branch job couldn't open a
  // PR). Keyed on the message text so a new/different warning re-shows.
  const [dismissedJobError, setDismissedJobError] = useState<string | null>(null);
  // When the branch has work that isn't pushed yet, the "Open PR" click opens
  // this dialog (instead of erroring) so the user can commit + push + open in one
  // step. Holds the branch's git state; `null` means closed.
  const [prPrepare, setPrPrepare] = useState<{ workState: BranchWorkState | null } | null>(null);


  // Keep the branch's PR state + "already merged into base" signal live so the
  // Merge button reflects merges done elsewhere (GitHub UI, `gh`, a direct push
  // or cherry-pick) in near real time instead of going stale on the mount-time
  // snapshot. Backed by the project-scoped branch-status store, so re-opening a
  // job paints from cache instead of blocking on the network — see useLiveBranchPr.
  const { pr, markMerged, mergedIntoBase, mergedIntoBaseAt, conflictsWithBase, ahead, prsPending, statusLoading, mergeControlsReady, refresh: refreshBranchPr, probeConflicts } = useLiveBranchPr({
    projectId: job.projectId,
    gitBranch: job.gitBranch,
  });

  // The branch's PR verdict, computed by the very function the job list's row
  // glyph uses, so the two surfaces are the same sentence about the same branch
  // rather than two derivations that can drift. The readiness flag it wants is
  // "may we conclude anything from the ABSENCE of a PR?", and `mergeControlsReady`
  // is this view's (slightly stricter) answer — the same gate `AlreadyMergedChip`
  // below sits behind, so the two can never disagree about a landed branch.
  const prVerdict = useMemo(
    () => jobRowPrStatus(pr ?? null, { mergedIntoBase, ahead, mergedIntoBaseAt }, formatRelativeTime, mergeControlsReady),
    [pr, mergedIntoBase, ahead, mergedIntoBaseAt, mergeControlsReady],
  );
  // Drawn only when the task status beside it doesn't already say the same
  // thing. The project's deploy environments are deliberately not threaded in:
  // the rule only asks whether the status outranks `merged`, and every
  // `deployed:*` does so with or without them.
  const showPrVerdict = !!todo && shouldShowHeaderPrVerdict(prVerdict, todo.status);
  // A ticket Merged into a branch no deploy environment ships stays Merged
  // through every deploy (see undeployedMergeBranch): say so beside its status.
  const project = useProjectStore((s) => (job.projectId ? s.projects.get(job.projectId) : undefined));
  const undeployed = todo?.status === 'merged' && pr?.state === 'merged'
    ? undeployedMergeBranch(project?.deployConfig?.environments ?? [], project, pr.baseRef)
    : null;

  // The merge's in-flight flag and last failure, keyed by the PULL REQUEST
  // rather than by this view. A merge takes seconds to tens of seconds, and this
  // component is reused (not remounted) across job switches, so view-local state
  // meant switching away and back showed an enabled "Merge" button for a PR that
  // was still merging. See `prMergeStore`.
  const mergeRef = useMemo(
    () => ({ serverId: wsId, projectId: job.projectId ?? '', prNumber: pr?.number ?? 0 }),
    [wsId, job.projectId, pr?.number],
  );
  const { merging, mergedBy, error: mergeError, errorCode: mergeErrorCode } = usePrMerge(mergeRef);
  const mergeBusyLabel = useMergeBusyLabel(mergedBy);
  const setMergeError = useCallback(
    (message: string | null) => usePrMergeStore.getState().setError(mergeRef, message),
    [mergeRef],
  );

  // This component is reused (not remounted) as the user switches between jobs,
  // so clear the per-job action feedback that is genuinely view-local — the
  // open-PR error — when the viewed job changes. Otherwise the previous job's
  // error would linger on the new job's header. Merge state is deliberately
  // NOT reset here: it lives in `prMergeStore`, keyed by the pull request, so
  // it neither leaks onto another job nor gets thrown away while the merge it
  // describes is still running. Nor is the local base-sync notice: it lives in
  // `baseBranchSyncStore`, keyed by the project, because "local main is behind"
  // is a fact about the project's checkout, not about this view.
  useEffect(() => {
    setOpenPrError(null);
  }, [job.id]);

  // Un-draft the branch's PR straight from the locked Merge button — the shared
  // action (when it is offered, what it sends) lives in useMarkPrReady so the
  // task panel's copy of this button behaves identically.
  const markPrReady = useMarkPrReady(todo, !!pr?.isDraft);

  // The merge routine, shared by the Merge button and the Ctrl+Shift+M shortcut.
  // Extracted from the button's inline handler so both fire the exact same path —
  // the optimistic `markMerged`, the base-sync feedback, the conflict probe on
  // failure, and the viewed-job guard that keeps a late merge from stamping its
  // outcome onto whatever job the user switched to mid-merge.
  const doMerge = useCallback(async (method: MergeMethod) => {
    if (!pr || !job.projectId) return;
    // `runPrMerge` owns the spinner and the failure message: it publishes both
    // against the PR, so they survive this view being reused for another job
    // mid-merge, and it refuses to start a second merge for a PR that is already
    // merging (the job header, task panel and Git tab all show the same button).
    const outcome = await runPrMerge(mergeRef, async () => {
      const res = await mergePullRequest(pr.number, method, { baseRef: pr.baseRef, headRef: pr.headRef });
      if (!res?.merged) throw new Error(res?.message || 'GitHub refused the merge');
      return res;
    });
    if (outcome.status === 'busy') return;
    if (outcome.status === 'failed') {
      // NOW find out whether the branch actually conflicts. GitHub's 405 is
      // a catch-all ("not mergeable") that can equally mean a failing check
      // or a missing approval, so the failure popover needs the local
      // `merge-tree` answer to decide whether to offer "Resolve conflicts".
      // Fetched here rather than on every job open, where nothing shows it.
      probeConflicts();
      return;
    }
    // Reflect the merge across ALL branch signals (PR + mergedIntoBase +
    // ahead), not just the PR — otherwise the stale summary keeps the
    // header offering a bogus "New PR" button until the next poll. This
    // is keyed by the BRANCH it merged, so it's safe (and correct) even
    // if the user has since switched jobs: the result lands on that
    // branch's entry in the store, never on the job now on screen.
    markMerged({ projectId: job.projectId, gitBranch: job.gitBranch, prNumber: pr.number });
    // How the local base checkout was reconciled (or why it wasn't) goes to the
    // project-keyed store — the same place the workspace's broadcast of this
    // very merge lands, so the two arrivals are one failure, one modal, one
    // chip, wherever in the project the user is looking by now. Success clears
    // whatever stood for the project.
    if (outcome.result.baseSync) {
      useBaseBranchSyncStore.getState().apply(
        { projectId: job.projectId, trigger: 'pr_merged', sync: outcome.result.baseSync, branch: job.gitBranch ?? null },
        { live: true },
      );
    }
  }, [pr, job.projectId, job.gitBranch, mergeRef, mergePullRequest, markMerged, probeConflicts]);

  // Publish this job's merge gate so surfaces outside JobView — today the global
  // Ctrl+Shift+M shortcut — can fire a merge without re-deriving whether it's
  // possible. `canMerge` mirrors exactly the condition under which the Merge
  // button renders enabled below: controls ready, an open non-draft PR, and the
  // branch not already merged into base.
  const publishMergeGate = useJobMergeControlStore((s) => s.publishGate);
  useEffect(() => {
    const canMerge =
      mergeControlsReady && !!pr && pr.state === 'open' && !mergedIntoBase && !!job.projectId && !pr.isDraft;
    publishMergeGate(job.id, { canMerge, busy: merging });
  }, [publishMergeGate, job.id, mergeControlsReady, pr, mergedIntoBase, job.projectId, merging]);
  // Retract the gate and drop any undispatched merge request when this job goes
  // away (unmount, or — since JobView is reused, not remounted — a job switch),
  // so a request can't fire against a job the user has navigated off.
  useEffect(() => () => {
    useJobMergeControlStore.getState().publishGate(job.id, null);
    useJobMergeControlStore.getState().clearRequest(job.id);
  }, [job.id]);

  // Dispatch a merge as soon as one is requested (e.g. the Ctrl+Shift+M shortcut
  // writes into the store). The request is TAKEN — read and removed in one step —
  // so it dispatches exactly once even when React re-runs the effect (StrictMode),
  // and a press while this job's merge runs is refused by its busy gate. Nothing
  // here is held for the merge's duration: this view is reused across job
  // switches, and the next job's request must dispatch while the previous job's
  // merge is still running.
  const hasMergeRequest = useJobMergeControlStore((s) => s.requestedMerge.has(job.id));
  useEffect(() => {
    if (!hasMergeRequest) return;
    const method = useJobMergeControlStore.getState().takeRequest(job.id);
    if (method) void doMerge(method);
  }, [hasMergeRequest, job.id, doMerge]);

  // Spin up the coder to rebase the branch and resolve its conflicts with base,
  // then push — offered on the "Merge failed" chip when the failure is a conflict.
  const handleResolveConflicts = async () => {
    if (!pr || !job.gitBranch) return;
    setResolvingConflicts(true);
    await runConflictResolution(
      () => requestConflictResolution(pr.number, job.gitBranch!, pr.baseRef || undefined),
      {
        wsId,
        setError: setMergeError,
        // The coder that picks up the conflict-resolution order runs in a job in
        // THIS project. When that's the job already on screen (the common case —
        // it's this job's own branch), STAY: the instruction lands in the very
        // chat we're looking at, so navigating away only refreshed the page for
        // no reason. Only hop when the coder is genuinely a different job, and do
        // it on the canonical job route so we land in the right project — never
        // the old bare-channel navigation that dumped the user into an unrelated
        // project + job when the coder channel wasn't loaded client-side.
        navigateToCoder: ({ jobId }) => {
          if (jobId !== job.id && job.projectId) homeNav?.onOpenJobById(job.projectId, jobId);
        },
      },
    );
    setResolvingConflicts(false);
  };

  // "Fix issues" from the audit chip popover: reopen this PR's coder in place.
  // The job on screen is almost always the one that produced the branch, so the
  // server reuses it (no assign-agent needed) and the chip flips to "Fixing…"
  // via the pr-audit event. We deliberately DON'T navigate — the instruction
  // lands in this job's own chat, so leaving would just be a pointless refresh.
  const handleFixAudit = async () => {
    if (!pr) return;
    setFixingAudit(true);
    setFixAuditError(null);
    try {
      const result = await requestAuditFix(pr.number);
      if (result && 'needsAgent' in result) {
        // No coder to reuse (e.g. the job was unassigned) — the assign-agent
        // flow only lives on the Pull Requests tab, so point the user there.
        setFixAuditError('No agent is assigned to this pull request — open it in the Git tab to assign one.');
      }
    } catch (err) {
      setFixAuditError(err instanceof Error ? err.message : 'Could not start the fix');
    } finally {
      setFixingAudit(false);
    }
  };

  // Live AI-audit status for this PR, so the auto-audit (running → passed /
  // issues) is visible right on the chip without opening the Pull Requests tab.
  const { audit: prAudit, loaded: prAuditLoaded, refresh: refreshAudit } = usePrAudit(job.projectId, pr?.number ?? null);

  // Manual "refresh merge status" — re-reads the branch's merge-ability (PR
  // state + conflicts/merged/ahead from branch-summary) and re-reads the stored
  // audit, on demand. The background poll/focus refresh already keeps these live
  // while the job is open; this is the explicit lever for "update it now" (e.g.
  // right after resolving something on GitHub). A brief spin gives click feedback
  // even when the round-trip is fast.
  const [refreshingStatus, setRefreshingStatus] = useState(false);

  // "Share link" copies the job's own URL — the one its row in the Jobs list
  // opens — and says how that went in place for a moment. The outcome belongs
  // to the job it was copied for: switching jobs starts clean.
  const [shareOutcome, setShareOutcome] = useState<'copied' | 'failed' | null>(null);
  const shareTimer = useRef<number | null>(null);
  useEffect(() => {
    setShareOutcome(null);
    return () => { if (shareTimer.current !== null) window.clearTimeout(shareTimer.current); };
  }, [job.id]);
  // The link is the short <web app>/job/<token> the cloud mints for this
  // job (utils/jobLink.ts); opening it lands on the job's own address.
  const shareTarget = wsId && job.projectId ? { serverId: wsId, projectId: job.projectId, jobId: job.id } : null;
  const handleShareLink = (target: JobLinkTarget) => {
    void copyShareLink(mintJobSharePath(target, { apiUrl: API_URL })).then((ok) => {
      if (shareTimer.current !== null) window.clearTimeout(shareTimer.current);
      setShareOutcome(ok ? 'copied' : 'failed');
      shareTimer.current = window.setTimeout(() => { shareTimer.current = null; setShareOutcome(null); }, 1200);
    });
  };
  const handleRefreshStatus = () => {
    setRefreshingStatus(true);
    refreshBranchPr();
    refreshAudit();
    window.setTimeout(() => setRefreshingStatus(false), 600);
  };

  // Where a pull request lives in RunHQ: the project's Git tab, on its Pull
  // Requests sub-tab, deep-linked to one PR's diff. One function, because two
  // affordances in this header go there — the ⋯ menu's "View pull request #N"
  // row and the audit chip's own popover — and a PR's address should not be
  // spelled out twice.
  const { open: openPullRequestIn, openBranch } = useOpenPullRequest();
  const openPullRequest = useCallback((prNumber: number) => {
    if (job.projectId) openPullRequestIn(job.projectId, prNumber);
  }, [job.projectId, openPullRequestIn]);

  // The last merge failure is stored against the PR, so it survives a job switch
  // — but it stops being true the moment the PR lands (merged here, on GitHub, or
  // by a direct push). Gate it on the same "still mergeable" signals the Merge
  // button uses, so a stale refusal can never sit next to a "Merged" task status.
  const showMergeError = !!mergeError && !mergedIntoBase && pr?.state === 'open';

  // The entire GitHub/PR action cluster is meaningful only once the project has a
  // linked GitHub repo — `link` is the same signal MergeStatusHint's "GitHub
  // repository linked" checklist row reads. A fresh template project has no link,
  // so the whole cluster (branch-status/refresh, audit chip, Merge /
  // Open-PR buttons, conflict + base-sync UI) would otherwise render as dead,
  // repo-less controls. Hide it until a repo is linked; it reappears the moment
  // one is (useProjectGithub reloads `link` on link/unlink). The "View task"
  // and preview affordances in the ⋯ menu are unrelated to GitHub and are
  // always offered.
  const githubLinked = !!link;

  // What "Merge when ready" is doing with this branch, in the SERVER's words
  // (AutoMergeService decides; this only shows it). It used to be re-derived
  // here from the client's own copies of the link, job and task — and when one
  // copy was off it said nothing, so a job sat "Done" beside a Merge button
  // through a failed audit, a fix round and a re-audit with no word on why.
  const autoMergeKey = job.projectId && job.gitBranch ? autoMergeStatusKey(job.projectId, job.gitBranch) : null;
  const autoMergeStatus = useAutoMergeStatusStore((s) => (autoMergeKey ? s.byBranch.get(autoMergeKey)?.status ?? null : null));
  useEffect(() => {
    if (githubLinked && job.projectId && job.gitBranch) void useAutoMergeStatusStore.getState().ensure(job.projectId, job.gitBranch);
  }, [githubLinked, job.projectId, job.gitBranch]);
  const directory = useUserDirectoryFor(job.serverId);
  const autoMergeView = !mergedIntoBase && (pr?.state === 'open' || autoMergeStatus?.prNumber != null)
    ? autoMergeStatusView({
      status: autoMergeStatus,
      audit: prAudit,
      prHeadSha: pr?.headSha,
      link,
      nameOf: (id) => directory.get(id)?.name ?? null,
      relative: (at) => {
        const d = formatCompactDuration(at - Date.now());
        return d ? `in ${d}` : 'within a minute';
      },
    })
    : null;
  const autoMergeHeldFor = autoMergeStatus ? formatCompactDuration(Date.now() - autoMergeStatus.since) : null;
  const autoMergePrNumber = pr?.number ?? autoMergeStatus?.prNumber ?? null;
  const autoMergeActions: Partial<Record<AutoMergeAction, () => void | Promise<void>>> = {
    ...(autoMergePrNumber != null ? { open_audit: () => openPullRequest(autoMergePrNumber) } : {}),
    ...(canDispatchGithubJob && instruct && pr ? { fix_audit: handleFixAudit } : {}),
    ...(todo ? { mark_task_done: () => useTodoStore.getState().updateTodo(todo.id, { status: 'done' }).then(() => undefined) } : {}),
    ...(job.projectId ? { open_settings: () => openProjectSettingsSection(job.projectId!, 'jobs') } : {}),
    ...(canDispatchGithubJob && instruct && pr ? { resolve_conflicts: handleResolveConflicts } : {}),
    ...(job.projectId && job.gitBranch ? { retry: () => useAutoMergeStatusStore.getState().retry(job.projectId!, job.gitBranch!) } : {}),
    ...(pr?.url ? { open_on_github: () => { window.open(pr.url, '_blank', 'noopener,noreferrer'); } } : {}),
  };

  // Total API cost for this job — summed from the backing channel's
  // conversation, the same source the Agent tab's per-job cost readout uses.
  // A reading, not a control: it belongs in the ⋯ menu with the rest of what
  // the header used to spend a row on.
  const totalCostCents = useMemo(
    () => (conversation || []).reduce((sum, msg) => sum + (msg.costCents || 0), 0),
    [conversation],
  );

  // --- The ⋯ menu: everything that is not the task status or the merge status.
  // Built in the order it reads: what you can DO, then the live controls, then
  // what there is to KNOW. JobHeaderMenu rules off between the three.
  //
  // It holds what you do to the JOB. What there is to look at about its WORK —
  // the pull request, the branch's commits, the merge-status refresh, the PR
  // audit, the preview — lives in Details (the task's own ⋯ menu,
  // TodoDetailPanel), one click away and out of a menu opened for Pin, Archive
  // and Delete. A job with no task has no Details, so it keeps those rows here:
  // otherwise they would have no home at all.
  const menuItems: JobHeaderMenuItem[] = [];
  const detailsTodoId = todo?.channelId && wsId ? todo.id : null;
  if (detailsTodoId) {
    menuItems.push({
      kind: 'action',
      id: 'view-task',
      label: 'Details',
      title: 'Details — the pull request, commits, PR audit and preview',
      icon: <ExternalLink className="w-3.5 h-3.5" />,
      // Open the task detail over the job in place — the page-level
      // ViewTaskModal (mounted in ServerPage) renders through a body portal,
      // so the job stays put behind it and closing simply returns here. No
      // navigating off to the Todo tab and back.
      onClick: () => useTodoStore.getState().requestViewTask(detailsTodoId),
    });
  }
  if (shareTarget) {
    menuItems.push({
      kind: 'action',
      id: 'share-link',
      label: shareOutcome === 'copied' ? 'Link copied' : shareOutcome === 'failed' ? "Couldn't copy link" : 'Share link',
      title: 'Copy the link to this job',
      icon: <Link2 className="w-3.5 h-3.5" />,
      keepOpen: true,
      onClick: () => handleShareLink(shareTarget),
    });
  }
  if (!detailsTodoId && githubLinked && job.gitBranch && job.projectId && wsId) {
    // Manual refresh of the merge status + audit. Always available once the
    // job has a branch (even before a PR exists — a refresh can surface a
    // just-opened one). The background poll keeps this live; this is the
    // "now" lever.
    menuItems.push({
      kind: 'action',
      id: 'refresh-merge-status',
      label: refreshingStatus ? 'Refreshing merge status…' : 'Refresh merge status',
      icon: <RefreshCw className={`w-3.5 h-3.5 ${refreshingStatus ? 'animate-spin' : ''}`} />,
      onClick: handleRefreshStatus,
      disabled: refreshingStatus,
    });
  }
  if (!detailsTodoId && githubLinked && pr && job.projectId && wsId) {
    // The pull request itself, by number, in-app — the GitHub link is on the
    // Merge popover, for the people who want to leave.
    menuItems.push({
      kind: 'action',
      id: 'view-pr',
      label: `View pull request #${pr.number}`,
      title: `View pull request #${pr.number} (${pr.state}) in Pull Requests`,
      icon: <GitPullRequest className="w-3.5 h-3.5" />,
      onClick: () => openPullRequest(pr.number),
    });
  }
  if (!detailsTodoId && job.gitBranch) {
    const branchLabel = `View commits on ${job.gitBranch}`;
    menuItems.push(
      job.projectId && wsId
        ? {
            kind: 'action',
            id: 'branch',
            label: branchLabel,
            icon: <GitBranch className="w-3.5 h-3.5" />,
            onClick: () => openBranch(job.projectId!, job.gitBranch!),
          }
        : { kind: 'info', id: 'branch', label: 'Branch', value: job.gitBranch, title: `Branch ${job.gitBranch}` },
    );
  }
  // The coder pane's other view: every job opens on Formatted, and the raw
  // terminal is here for whoever wants to look at it.
  if (coderPane) {
    const row = coderPaneMenuRow(coderPane);
    const toTerminal = row.target === 'terminal';
    menuItems.push({
      kind: 'action',
      id: 'coder-pane-view',
      label: toTerminal ? 'Show terminal' : 'Show formatted',
      title: row.reason ?? undefined,
      icon: toTerminal ? <TerminalIcon className="w-3.5 h-3.5" /> : <Sparkles className="w-3.5 h-3.5" />,
      disabled: row.disabled,
      onClick: () => coderPane.show(row.target),
    });
  }
  if (lifecycle) {
    // The rows the job's right-click menu (JobContextMenu) has always had.
    // The header is where the job is open, so it must not offer less than its
    // row in the list does. Pin and archive are one-shot store writes; ending
    // and deleting go through the shared JobConfirmDialog the host mounts.
    // Another member's browser job keeps only End session (see `instruct`).
    const pinned = job.pinnedAt != null;
    const archived = job.archivedAt != null;
    if (instruct) {
      menuItems.push(
        {
          kind: 'action',
          id: 'pin',
          label: pinned ? 'Unpin' : 'Pin',
          title: pinned ? 'Unpin — let automatic cleanup close this job again' : 'Pin — never close this job automatically',
          icon: pinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />,
          onClick: () => { void useJobStore.getState().setJobPinned(job.id, !pinned); },
        },
        {
          kind: 'action',
          id: 'archive',
          label: archived ? 'Unarchive' : 'Archive',
          icon: archived ? <ArchiveRestore className="w-3.5 h-3.5" /> : <Archive className="w-3.5 h-3.5" />,
          onClick: () => { void useJobStore.getState().setJobArchived(job.id, !archived); },
        },
      );
    }
    if (lifecycleOp) {
      // Already being ended or deleted from this client: nothing to confirm twice.
      menuItems.push({
        kind: 'action',
        id: lifecycleOp === 'ending' ? 'end-session' : 'delete',
        label: lifecycleOpLabel(lifecycleOp, tSidebar),
        icon: <Loader className="w-3.5 h-3.5 animate-spin" />,
        tone: 'danger',
        disabled: true,
        onClick: () => {},
      });
    } else if (job.status !== 'completed') {
      menuItems.push({
        kind: 'action',
        id: 'end-session',
        label: 'End session',
        icon: <Square className="w-3.5 h-3.5" />,
        tone: 'danger',
        onClick: lifecycle.endSession,
      });
    } else if (instruct && lifecycle.deleteJob) {
      menuItems.push({
        kind: 'action',
        id: 'delete',
        label: 'Delete',
        icon: <Trash2 className="w-3.5 h-3.5" />,
        tone: 'danger',
        onClick: lifecycle.deleteJob,
      });
    }
  }
  if (!detailsTodoId && githubLinked && pr && job.projectId && wsId) {
    // The real audit chip, not a summary of it: its popover (the findings,
    // "Open in Pull Requests", "Fix issues") is the whole point of having it
    // here rather than making the user go to the Pull Requests tab.
    menuItems.push({
      kind: 'control',
      id: 'pr-audit',
      label: 'PR audit',
      control: (
        <PrAuditChip
          size="md"
          audit={prAudit ?? undefined}
          pending={isAutoAuditPending({
            prState: pr.state,
            autoAuditEnabled: !!link?.autoAuditEnabled,
            settled: !linkLoading && prAuditLoaded,
            audit: prAudit,
            // This view's job is the one on the PR's branch (the PR is looked up
            // by `job.gitBranch`), so its status is the audit trigger directly.
            branchJobStatus: job.status,
          })}
          onOpen={() => {
            useJobStore.getState().selectJob(null);
            openPullRequest(pr.number);
          }}
          onFix={canDispatchGithubJob && instruct ? () => void handleFixAudit() : undefined}
          fixing={fixingAudit}
        />
      ),
    });
  }
  if (!detailsTodoId && jobPreviewAvailable(job)) {
    // Preview control — the shared affordance, mounted identically in the task
    // detail panel (TodoDetailPanel). See {@link JobPreviewControl}: a branch
    // job delegates to the Pull Requests tab's own preview button, and every
    // path opens through the workspace proxy rather than at a loopback URL that
    // would resolve on the viewer's own machine.
    menuItems.push({
      kind: 'control',
      id: 'preview',
      label: 'Preview',
      control: (
        <JobPreviewControl
          projectId={job.projectId}
          gitBranch={job.gitBranch}
          previewUrl={job.previewUrl}
          jobId={job.id}
        />
      ),
    });
  }
  if (totalCostCents > 0) {
    menuItems.push({
      kind: 'info',
      id: 'cost',
      label: 'API cost',
      value: formatCost(totalCostCents),
      title: 'Total API cost for this job',
    });
  }

  return (
    <>
      {githubLinked && todo && (
      <>
      {/* Stands in for the merge controls for exactly as long as they are withheld
          — no longer, and never nothing. It is still the LAST resort: a branch
          we've seen before (or warmed) paints from the store immediately, so on
          the common path `mergeControlsReady` is true on the first frame and this
          never renders.

          It is NOT gated on `!pr`, which is the bug it fixes. Knowing the pull
          request tells you nothing about the branch's git signals, and it is the
          git signals every merge control below is gated on — so a job with a
          known PR and an unreadable status rendered the audit chip and then
          silence where the Merge button belonged. */}
      {job.gitBranch && !mergeControlsReady && (
        <MergeStatusPendingChip pending={statusLoading || prsPending} onRetry={handleRefreshStatus} />
      )}
      {/* The branch's PR verdict — the SAME verdict, in the same words and
          colours, that this job's row draws in the job list. Shown only when the
          task-status dropdown beside it does not already say as much, which is
          what keeps the "two Merged badges" this header used to show from coming
          back: see {@link shouldShowHeaderPrVerdict}. A task with a second round
          of work in flight sits back at `done` while the branch it landed keeps
          its merged PR — that is the case where the list said "PR merged" and
          this header said only "Done". */}
      {prVerdict && showPrVerdict && <PrVerdictChip verdict={prVerdict} />}
      {mergeControlsReady && pr && pr.state === 'open' && !mergedIntoBase && job.projectId && (
        <MergeButton
          size="md"
          busy={merging}
          busyLabel={mergeBusyLabel}
          disabled={pr.isDraft}
          disabledReason={markPrReady.disabledReason}
          // Offered whenever the PR is a draft and the task's status admits it —
          // INCLUDING a task that is already done. "Done" does not imply
          // un-drafted: a task that reaches done before its branch is pushed gets
          // a PR born as a draft that nothing promotes (the BE, by design, only
          // promotes on a `done` that lands while a PR exists). That stuck state
          // is exactly where this button is needed; gating it on `status < done`
          // hid the only way out. See canMarkDraftPrReady for the full rule.
          onMarkReady={markPrReady.onMarkReady}
          markReadyBusy={markPrReady.busy}
          onMerge={(method) => void doMerge(method)}
        />
      )}
      {autoMergeView && !merging && !showMergeError && (
        <AutoMergeStatusChip
          view={autoMergeView}
          heldFor={autoMergeHeldFor ? `for ${autoMergeHeldFor}` : null}
          onAction={autoMergeActions}
        />
      )}
      {showMergeError && (
        <MergeErrorChip
          message={mergeError}
          onDismiss={() => setMergeError(null)}
          prUrl={pr?.url}
          unconfirmed={mergeErrorCode === MERGE_UNCONFIRMED_CODE}
          onResolveConflicts={instruct && shouldOfferConflictResolutionJob({
            canDispatchGithubJob,
            conflictsWithBase,
            mergeErrorIndicatesConflict: mergeErrorIsConflict(mergeError),
          }) ? handleResolveConflicts : undefined}
          resolving={resolvingConflicts}
        />
      )}
      {!showMergeError && <BaseSyncChip projectId={job.projectId} scope={{ branch: job.gitBranch }} />}
      {/* The branch's work is all in base: merged here, on github.com, or by a
          path no PR drove (cherry-pick, local merge, a direct push). Show that
          instead of a Merge / Open-PR button that would only fail.

          Gated on the PR VERDICT beside it rather than on the pull request's
          state, because the verdict is the thing that would repeat it. It used
          to be `!pr || pr.state === 'open'` — "a resolved PR has a verdict chip
          of its own, let that speak" — but that chip has a condition too: it
          stands down when the TASK status already claims the work landed
          (see {@link shouldShowHeaderPrVerdict}). A job continued after it
          shipped is exactly where both are true — task `merged`/`deployed:*`,
          branch landed again under a second, merged PR — and the two deferred
          to each other, leaving the merge slot blank. Blank is the one thing it
          may never be: it reads as a Merge button that was taken away. */}
      {mergeControlsReady && job.gitBranch && wsId && mergedIntoBase === true && !(prVerdict && showPrVerdict) && (
        <AlreadyMergedChip />
      )}
      {undeployed && pr && <UndeployedBranchChip mergedInto={pr.baseRef} {...undeployed} />}
      {/* Offer to open a PR only when the branch actually has unmerged work to
          open one for (see {@link shouldOfferOpenPr}): a *new* PR after a merge
          needs positive evidence of new commits (`ahead > 0`), so a merged branch
          whose summary is unavailable (`ahead === null` — e.g. the branch was
          deleted on merge) shows a plain "Merged" pill with NO contradictory
          "New PR" button. Only the very first PR is offered on unknown `ahead`.
          When new commits land the live branch-summary poll flips `ahead` back
          > 0 and the button reappears on its own. Once the BE opens the PR, the
          `pr:linked` push (handled in useLiveBranchPr) swaps this for the Merge
          button; an already-merged branch is covered by AlreadyMergedChip. */}
      {instruct && mergeControlsReady && job.gitBranch && job.projectId && wsId && shouldOfferOpenPr(pr, { mergedIntoBase, ahead }) && (
        <button
          onClick={async () => {
            setOpeningPr(true);
            setOpenPrError(null);
            try {
              const res = await window.server?.jobs?.openPr?.(job.id);
              if (res?.success) {
                // Opened — the live poll / `pr:linked` swaps in the Merge button.
              } else if (res?.code === 'needs_push' || res?.code === 'empty') {
                // The branch has unpushed work (or none yet) — resolve it in the
                // dialog rather than dead-ending on an error chip.
                setPrPrepare({ workState: res.workState ?? null });
              } else {
                setOpenPrError(res?.error || 'Failed to open pull request');
              }
            } catch {
              setOpenPrError('Failed to open pull request');
            } finally {
              setOpeningPr(false);
            }
          }}
          disabled={openingPr}
          className={`${HEADER_CONTROL} gap-1.5 px-2.5 font-medium text-slate-200 disabled:opacity-50`}
          title={pr
            ? 'Open a new pull request for the work pushed since the last one was resolved'
            : "Open a pull request for this job's branch"}
        >
          <GitPullRequest className="w-3.5 h-3.5 text-slate-400" />
          <span className="hidden sm:inline">{openingPr ? 'Opening…' : pr ? 'New PR' : 'Open PR'}</span>
        </button>
      )}
      {openPrError && (
        <OpenPrErrorChip message={openPrError} onDismiss={() => setOpenPrError(null)} />
      )}
      {fixAuditError && (
        <OpenPrErrorChip message={fixAuditError} onDismiss={() => setFixAuditError(null)} />
      )}
      {/* Persisted PR-open failure from the ready-for-review path — the job is
          done but no PR opened (e.g. a broken GitHub link). Hidden once a PR
          actually exists or the branch merged, so a stale warning can't linger
          next to a Merge button. */}
      {job.gitBranch && job.error && !pr && !mergedIntoBase && job.error !== dismissedJobError && (
        <OpenPrErrorChip message={job.error} onDismiss={() => setDismissedJobError(job.error ?? null)} />
      )}
      {/* Fill the states every affordance above is silent about — a branch with
          nothing pushed to merge or to open a PR for — with an actionable
          "Not mergeable yet" checklist instead of a blank header that reads as a
          broken/missing Merge button. Complement of the controls above (see
          {@link shouldShowMergeHint}), so it never sits beside them — including
          the PR verdict chip, which is why the verdict's own visibility is an
          input: a job resumed after shipping carries last round's merged PR on
          a branch re-cut from base, and that PR's verdict says nothing about
          this round. */}
      {mergeControlsReady && job.gitBranch && job.projectId && wsId && shouldShowMergeHint(pr, { mergedIntoBase, ahead }, !!(prVerdict && showPrVerdict)) && (
        <MergeStatusHint
          githubLinked={!!link}
          ahead={ahead}
          taskDone={todoStatusRank(todo.status) >= todoStatusRank('done')}
        />
      )}
      {prPrepare && (
        <OpenPrPrepareModal
          jobId={job.id}
          taskTitle={todo.title}
          workState={prPrepare.workState}
          onClose={() => setPrPrepare(null)}
          onOpened={() => setPrPrepare(null)}
        />
      )}
      </>
      )}
      {browserMember.memberId && (
        <span
          className="inline-flex shrink-0 items-center gap-1 rounded-full border border-slate-600 px-2 py-0.5 text-[11px] text-slate-300"
          title={
            browserMember.isMe
              ? t('browserJobBadgeYoursHint', 'Your team can read this job. Only you can instruct it.')
              : t('browserJobBadgeMemberHint', 'Its member’s own browser. You can read this job, stop it or end its session; only they can instruct it.')
          }
          data-testid="job-browser-badge"
        >
          <Globe className="h-3 w-3" aria-hidden />
          {browserMember.isMe
            ? t('browserJobBadgeYours', 'Using your browser')
            : browserMember.memberName
              ? t('browserJobBadgeNamed', 'Using {{name}}’s browser', { name: browserMember.memberName })
              : t('browserJobBadgeMember', 'Using its member’s browser')}
        </span>
      )}
      <JobHeaderMenu items={menuItems} />
    </>
  );
};

/** The job lifecycle rows of the header's ⋯ menu; the host owns their dialogs. */
export interface JobLifecycleActions {
  endSession: () => void;
  /** Absent when the viewer may act on this job but not delete it: deleting takes `manage_jobs`, whoever's job it is. */
  deleteJob?: (() => void) | undefined;
}

// --- Job Header ---

/**
 * ONE ROW: the title, the task status, the merge status, [⋯].
 *
 * The header used to carry the whole cluster — task status, branch, refresh,
 * audit, merge state, view task, cost, preview — and it did not fit. Below
 * ~850px of HEADER width (a 1470px desktop leaves this pane ~560px once the
 * jobs list, the project sidebar and the chat dock have taken theirs) the
 * chips took a second row of their own, and a fat cluster took a third: a
 * third of the job pane's height spent on controls above the chat. The two
 * questions a job header answers are what the task's status is and whether
 * the work can land, so those two keep their chips and everything else moved
 * into {@link JobHeaderMenu} — see {@link JobHeaderActions}.
 *
 * The shape is no longer decided by a THRESHOLD but by whether the content
 * fits, which `flex-wrap` alone does: the chip block joins the title's line
 * whenever there is room and takes a line of its own when there is not. The
 * old rule ("stack below 64rem of header width") was written when the cluster
 * was seven chips wide and always lost that bet; keeping it cost a second row
 * on every pane under 1024px for three chips that need ~230px.
 *
 * What a line can hold is decided by the TITLE yielding first: the title group
 * offers the line only `basis-40` — the least title worth keeping a row for —
 * and grows into whatever the chips leave, truncating; the chip block offers
 * its full one-row width (`flex-initial`). So the chips leave the title's line
 * only once the title would drop below that floor, not the moment the title
 * is longer than the gap. Before this the title group offered its whole
 * max-content width and a phone gave the chips a second row with half the
 * first one empty ("the job header consuming two rows because content
 * squeezing"). On a phone-width header the "Needs your input" badge and the
 * task status also go to their icons (label kept for screen readers and in
 * the hover text) — see the container queries on each. Measured in Chromium
 * with a needs-input badge, Done and Merge: one row from 375px of header
 * width up; two at 360px and under, where the title would be a stub.
 *
 * The second row still happens on the one case that deserves it at any width:
 * a FAILURE (a refused merge, a PR that would not open, a base checkout that
 * would not fast-forward) is reported on the row beside the merge status
 * rather than buried in the menu, and those chips carry a sentence.
 *
 * `min-w-min` is what keeps that honest: a wrapping flex block's min-content
 * width IS its widest item, so the block can never be squeezed narrower than
 * its widest chip and a chip can never overflow out of its start edge over
 * the title (`justify-end` pushes overflow left). The space comes out of the
 * title, which truncates.
 *
 * The header is still a `container-type: inline-size` query container, for
 * its padding: a job pane shares the window with the jobs list, the project
 * sidebar and the chat dock, so a 1470px desktop routinely leaves this header
 * ~560px and the VIEWPORT says nothing about how much room it has. The
 * container must be an ANCESTOR of what queries it (a container cannot query
 * itself), hence the wrapper; its containment is inline-size only, so the
 * header still grows as tall as its rows, and the popovers the chips open are
 * portalled to `document.body` and so outside it entirely.
 *
 * `pr-10` reserves the top-right corner for the close button on every row —
 * a PANEL control that never rides along with wrapping content.
 */
const HEADER_QUERY_CONTAINER = '[container-type:inline-size]';
const HEADER_ROW =
  'min-h-12 flex flex-wrap items-center gap-y-1 py-1 pl-2 pr-10 [@container(min-width:64rem)]:pl-4 [@container(min-width:64rem)]:pr-12 min-w-0 relative';
const HEADER_TITLE_GROUP =
  'flex items-center grow basis-40 min-w-0 max-w-full';
const HEADER_CHIP_BLOCK =
  'flex-initial min-w-min ml-auto flex flex-wrap items-center justify-end gap-1';

export const JobHeader: React.FC<{
  job: Job;
  agent?: AgentEntity;
  onClose: () => void;
  /** See JobView's `onBack`: present only when the list is off screen. */
  onBack?: () => void;
  statusSlot?: React.ReactNode;
  /** The merge status and the ⋯ menu — see {@link JobHeaderActions}. */
  actions?: React.ReactNode;
}> = ({ job, agent, onClose, onBack, statusSlot, actions }) => {
  const isMobile = useIsMobile();
  // Being ended or deleted already: the close button waits for that request.
  const lifecycleOp = useJobLifecycleOp(job.id);
  const { t: tSidebar } = useTranslation('sidebar');
  // Renamed by double-clicking the title (the job row's right-click menu has
  // Rename too); the header's ⋯ menu does not repeat it.
  const [isRenaming, setIsRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const renameInputRef = useRef<HTMLInputElement>(null);
  const renameJob = useJobStore((s) => s.renameJob);

  const displayName = job.name || agent?.name || 'Job';

  // Who started the job: a member, or the widget user whose ticket started it.
  // A member missing from the directory (removed from the team) is left
  // unnamed rather than shown as a raw id.
  const currentUserId = useAuthStore((s) => s.user?.id) ?? null;
  const userDirectory = useUserDirectoryFor(job.serverId);
  const startedBy = job.startedByUserId
    ? job.startedByUserId === currentUserId ? 'you' : userDirectory.get(job.startedByUserId)?.name ?? null
    : job.startedByWidgetUser?.name ?? null;

  // Acting on the job — rename, close, unarchive — is its own people's whatever
  // their roles, else `manage_jobs` (the server's rule, requireJobPermission).
  // Another member's browser job is theirs to rename or bring back;
  // closing it is the safe direction anyone may take.
  const mayManage = useMayManageJob(job);
  const instruct = useBrowserJobMember(job).mayInstruct;
  const canRename = mayManage && instruct;
  const handleDoubleClick = () => {
    if (canRename) setIsRenaming(true);
  };

  // Entering rename starts from the
  // current name, selected, so typing replaces it.
  useEffect(() => {
    if (!isRenaming) return;
    setRenameValue(job.name || agent?.name || '');
    setTimeout(() => renameInputRef.current?.select(), 0);
    // Only on entering: a rename in progress must not be reset by the job's
    // own updates arriving underneath it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isRenaming]);

  const handleRenameSubmit = async () => {
    const trimmed = renameValue.trim();
    if (trimmed && trimmed !== job.name) {
      await renameJob(job.id, trimmed);
    }
    setIsRenaming(false);
  };

  const handleRenameKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') handleRenameSubmit();
    if (e.key === 'Escape') setIsRenaming(false);
  };

  // Regenerate the name from what the job has been doing lately (the server
  // reads its recent conversation, not all of it). While the name is being
  // edited the answer lands in the field, for the person to keep or change;
  // otherwise the server's rename is the result.
  const generateJobName = useJobStore((s) => s.generateJobName);
  const [naming, setNaming] = useState(false);
  const [namingError, setNamingError] = useState<string | null>(null);
  const handleGenerateName = async () => {
    if (naming) return;
    setNaming(true);
    setNamingError(null);
    const outcome = await generateJobName(job.id);
    setNaming(false);
    if ('error' in outcome) {
      setNamingError(outcome.error);
      return;
    }
    if (isRenaming) {
      setRenameValue(outcome.name);
      setTimeout(() => renameInputRef.current?.select(), 0);
    }
  };

  return (
    // The wrapper exists only to be the query container the row below measures
    // itself against — see HEADER_QUERY_CONTAINER.
    <div className={`${HEADER_QUERY_CONTAINER} border-b border-slate-700 shrink-0`}>
    {/*
      Two groups: the title group (back, name, needs-input, started-ago) and
      the chip block (task status, merge status, ⋯). They share one line until
      the title would shrink below its floor, then the chip block takes a line
      of its own — see the comment on HEADER_ROW. `min-h` rather than a fixed
      h-12, so a wrapped header grows instead of clipping.

      `relative` + the right padding reserve the corner for the close button, a
      PANEL control that never rides along with wrapping content.
    */}
    <div className={HEADER_ROW}>
      <div className={HEADER_TITLE_GROUP}>
      {/* The way back to the list when the list is not beside the job. A
          PANEL control like the close button — it leads the header rather
          than riding with the title, and it is a touch target. Distinct from
          the red X, which CLOSES the job (deletes it), not the panel. */}
      {onBack && (
        <button
          type="button"
          onClick={onBack}
          aria-label="Back to jobs"
          title="Back to jobs"
          className="shrink-0 -ml-1 mr-1 p-1.5 rounded-lg text-slate-300 hover:text-slate-100 hover:bg-slate-700/60 active:bg-slate-700 transition-colors"
        >
          <ChevronLeft className="w-5 h-5" />
        </button>
      )}
      {isRenaming ? (
        <div className="flex items-center gap-1 min-w-0" style={{ maxWidth: isMobile ? '20ch' : '40ch' }}>
          <input
            ref={renameInputRef}
            value={renameValue}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={handleRenameKeyDown}
            onBlur={handleRenameSubmit}
            aria-label="Job name"
            className="h-8 w-full min-w-0 rounded-lg border border-blue-300 bg-slate-900 px-2 text-[15px] font-semibold text-slate-100 outline-none"
            autoFocus
          />
        </div>
      ) : (
        <span
          className="text-[15px] font-semibold tracking-tight text-slate-100 truncate min-w-0 cursor-default"
          style={{ maxWidth: isMobile ? '20ch' : '40ch' }}
          onDoubleClick={handleDoubleClick}
          title={displayName + (canRename ? ' (double-click to rename)' : '')}
        >
          {displayName}
        </span>
      )}
      {canRename && (
        <button
          type="button"
          // Keeps focus in the name field: its blur would commit the rename
          // before the new name arrived.
          onMouseDown={(e) => e.preventDefault()}
          onClick={handleGenerateName}
          disabled={naming}
          aria-label="Regenerate job name"
          title={namingError ?? 'Regenerate name from recent work'}
          className={`ml-1 shrink-0 p-1 rounded-md transition-colors hover:bg-slate-700/60 disabled:cursor-wait ${namingError ? 'text-amber-400' : 'text-slate-400 hover:text-slate-100'}`}
        >
          <RefreshCw className={`w-3.5 h-3.5 ${naming ? 'animate-spin' : ''}`} />
        </button>
      )}

      {/*
        Whether this job works on its own isolated branch (a worktree) or
        straight in the project's checkout. Only worktree provisioning sets
        `gitBranch`, so its presence IS the answer. One glyph — most people
        never need it; the branch name is on hover.
      */}
      {job.gitBranch && (
        <span
          className="ml-1.5 shrink-0 inline-flex items-center text-slate-500 cursor-default"
          title={`Isolated branch ${job.gitBranch}`}
          data-testid="job-isolated-branch"
        >
          <GitBranch className="w-3.5 h-3.5" aria-hidden />
          <span className="sr-only">Isolated branch {job.gitBranch}</span>
        </span>
      )}

      {/*
        The agent is blocked and wants an answer. Until the agent chat pane was
        removed this was a chat line ("❓ Needs your input — <summary>", posted
        by the server's agentChatStatusLine); the job header is now the only
        place it can appear while the job itself is on screen. The sidebar job
        row carries the same signal for jobs you are NOT looking at.
      */}
      {job.status === 'needs_help' && (
        <span
          className="ml-2.5 shrink-0 flex items-center gap-1 rounded-md bg-amber-900/50 px-1.5 py-[3px] text-[11px] font-semibold leading-none text-amber-300"
          // The agent's own summary of what it is waiting on is hover text,
          // not inline: it can run long, and the header's width is better
          // spent on the actions to its right.
          title={job.statusSummary || 'The agent needs your input'}
        >
          <HelpCircle className="w-3 h-3 shrink-0" />
          <span className="whitespace-nowrap sr-only [@container(min-width:36rem)]:not-sr-only">Needs your input</span>
        </span>
      )}

      {/*
        A queued job has NOT started — the server is holding it until the box has
        room — so "Started 5m ago" would be a straight contradiction of the only
        fact that matters here. The chip takes that slot instead and says the
        thing in words, on screen, rather than waiting to be hovered.
      */}
      {job.status === 'queued' ? (
        <JobQueuedBadge queuedAt={job.queuedAt} statusSummary={job.statusSummary} />
      ) : (
        <JobStartedAgo
          createdAt={job.createdAt}
          startedBy={startedBy}
          className="ml-2.5 text-xs text-slate-400 shrink-0 cursor-default hidden md:inline whitespace-nowrap"
        />
      )}
      </div>

      {/*
        Every chip on the right is its OWN item of this wrapping block — the
        cluster passed as `actions` is a fragment of chips, not a nested row.
        A nested non-wrapping row is one atomic item: once it is wider than
        the block it overflows out of the START edge — `justify-end` pushes
        overflow left — and paints over "Started 16h ago". Horizontal spacing
        therefore lives here (`gap-x-1`), so chips read the same whichever row
        they land on. In the ordinary case there are three items (status,
        merge status, ⋯) and one row; a failure notice is what can still make
        it two.

        `flex-initial` offers the line the block's full one-row width, so the
        title — which grows into the rest — is what yields first. `ml-auto`
        keeps it right-aligned on a line of its own, so the ⋯ never drifts
        from the corner it belongs in.

        `min-w-min` is the floor under all of that: a wrapping flex block's
        min-content width IS its widest item, so the block can never be
        narrower than the widest chip in it — and a chip can therefore never
        overflow out of the start edge over the title, whatever the header's
        width or how fat the cluster grows. The space comes out of the title
        group instead, which truncates. (`min-w-0` there let the block be
        squeezed to nothing and the chips spill leftwards.)
      */}
      <div className={HEADER_CHIP_BLOCK} data-testid="job-header-chips">

      {/* The task status leads the right cluster: it is the job's one status
          (a merge advances it to "Merged" — there is no separate PR pill), and
          it keeps this spot whether or not a GitHub repo is linked, so the
          GitHub cluster after it can come and go without the status moving. */}
      {statusSlot && <div className="shrink-0 mr-1">{statusSlot}</div>}

      {/* The merge status, any failure notice, and the ⋯ menu that holds
          everything else this header used to spell out. */}
      {actions}
      </div>
      {mayManage && job.status !== 'completed' && (
        <button
          onClick={onClose}
          disabled={!!lifecycleOp}
          className="absolute right-2 top-2 flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 hover:text-rose-300 hover:bg-slate-700/60 transition-colors disabled:cursor-default disabled:hover:bg-transparent disabled:hover:text-slate-400"
          title={lifecycleOp ? lifecycleOpLabel(lifecycleOp, tSidebar) : 'Close job'}
          aria-label={lifecycleOp ? lifecycleOpLabel(lifecycleOp, tSidebar) : 'Close job'}
        >
          {lifecycleOp ? <Loader className="w-4 h-4 animate-spin" /> : <X className="w-4 h-4" />}
        </button>
      )}
    </div>
    {/*
      Archived, and open on screen. The row above says nothing about it — and
      until this existed nothing did: a job archived by a deploy simply left
      every list, so the reported experience was an open job with no explanation
      and no way back ("I have no clue why this job got archived").
      `archiveReason` is what the archiver recorded at the time, so the sentence
      is the real cause rather than something inferred from the timestamp.
    */}
    {job.archivedAt != null && (
      <div
        data-testid="job-archived-notice"
        className="flex items-center gap-2 px-3 [@container(min-width:64rem)]:px-4 py-2 border-t border-slate-700/60 bg-slate-800/50"
      >
        <Archive className="w-3.5 h-3.5 shrink-0 text-slate-400" aria-hidden />
        <span className="flex-1 min-w-0 text-[13px] leading-snug text-slate-300">
          {describeJobArchiveReason(job.archiveReason)}
        </span>
        {mayManage && instruct && (
          <button
            type="button"
            onClick={() => { void useJobStore.getState().setJobArchived(job.id, false); }}
            className="shrink-0 text-[13px] font-medium text-blue-300 hover:text-blue-200 transition-colors"
          >
            Unarchive
          </button>
        )}
      </div>
    )}
    </div>
  );
};

export default JobView;
