import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Rocket, Loader, Keyboard, CheckCircle2, XCircle, Settings as SettingsIcon, AlertTriangle, Square, Ticket as TicketIcon, ChevronLeft, ChevronRight, Copy as CopyIcon, Check, Link2 } from 'lucide-react';
import {
  useAppStore,
  useTabStore,
  useJobStore,
  useDeployPanel,
  useDeployTicketFiling,
  PENDING_DEPLOY_ID,
  hasTestPhase,
  hasAuditPhase,
  endedInAudits,
  auditPhaseDurationMs,
  haltedDuringTests,
  stoppedWithFailures,
  buildFixFailureDescription,
  buildDeployFailureDescription,
  assessTestOutput,
  describeTestOutputProblems,
  isDeployCommandFailure,
  deployRelativeTime as relativeTime,
  deployStartedBy,
  deployFailureLabel,
  deployTicketCount,
  formatDeployDuration,
  deployDurationMs,
  testPhaseDurationMs,
  deployPhaseDurationMs,
  showsPhaseBreakdown,
} from '@runhq/ui';
import { useIsMobile } from '@/hooks/useIsMobile';
import type { Project, DeployRecord, DeployEnvironment } from '@runhq/server-protocol';
import type { DeploySettingsTab, NewJobSeed, TestOutputAssessment } from '@runhq/ui';
import { TOOL_ICONS } from '@/tools/icons';
import { TerminalViewport } from '../TerminalViewport';
import { DeployLauncher } from '../deploy/DeployLauncher';
import { DeployAuditsPane } from '../deploy/DeployAuditsPane';
import { RunAuditToggles } from '../deploy/RunAuditToggles';
import { deployAuditOutcomeBlocks } from '@runhq/server-protocol';
import { PRIMARY_BUTTON, SECONDARY_BUTTON, StatusChip } from '../users/crmControls';
import { copyShareLink } from '@/lib/shareLink';
import { buildDeployRunPath } from '@/pages/serverPath';
import { useDeployRunLink } from './useDeployRunLink';

// Duration helpers live in @runhq/ui (shared with the mobile Deploy pane) but
// stay re-exported here: they were introduced alongside this view and its tests
// import them from it.
export { formatDeployDuration, deployDurationMs, testPhaseDurationMs, deployPhaseDurationMs };

// "Start job to fix …" wears the Jobs tool's own icon: it starts a job.
const JobIcon = TOOL_ICONS.jobs;

/**
 * A failure-panel button whose ticket is already filed for this run: it opens
 * that ticket instead of filing another, so it reads as handled, not as alarm.
 */
const FILED_TICKET_BUTTON = `${SECONDARY_BUTTON} !border-emerald-500/40 !text-emerald-300`;

/** A destructive secondary action — Stop a deploy, Delete worktrees: outlined in the warning colour. */
const DANGER_BUTTON =
  'inline-flex h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border border-rose-400/40 bg-slate-800/60 px-3.5 text-xs font-medium text-rose-300 transition-colors hover:border-rose-400/60 hover:bg-rose-900/30 disabled:cursor-not-allowed disabled:opacity-40';

/** A failure panel's main action: file the ticket that fixes it. */
const FIX_TICKET_BUTTON = PRIMARY_BUTTON;

/** A deploy's outcome, said one way in the history list and the detail header. */
const OutcomeBadge: React.FC<{ rec: DeployRecord }> = ({ rec }) => {
  const { outcome, exitCode, waitingForInput } = rec;
  if (outcome === 'running' && waitingForInput) {
    return (
      <StatusChip tone="warn" title={waitingForInput.prompt ?? undefined} testId="deploy-waiting-for-input">
        <Keyboard size={11} className="mr-1" /> Waiting for input
      </StatusChip>
    );
  }
  if (outcome === 'running') {
    return (
      <StatusChip tone="info">
        <Loader size={11} className="mr-1 animate-spin" /> Running
      </StatusChip>
    );
  }
  if (outcome === 'success') return <StatusChip tone="good">Success</StatusChip>;
  if (outcome === 'cancelled') return <StatusChip tone="warn">Cancelled</StatusChip>;
  return (
    <StatusChip tone="bad" title={typeof exitCode === 'number' ? `Exited with code ${exitCode}` : undefined}>
      {deployFailureLabel(rec) ?? 'Failed'}
    </StatusChip>
  );
};

/** A Tests/Deploy tab's mark for its phase running now — or, stopped on a question, waiting. */
const LivePhaseMark: React.FC<{ waiting: boolean; label: string }> = ({ waiting, label }) =>
  waiting ? (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-300">
      <Keyboard size={11} /> waiting for input
    </span>
  ) : (
    <span className="inline-flex items-center gap-1 text-xs font-medium text-sky-300">
      <Loader size={11} className="animate-spin" /> {label}
    </span>
  );

/** One tab of the open deploy (Tests · Deploy · Tickets): the CRM's sub-tab look, with room for a live mark and a duration. */
const DetailTab: React.FC<{ active: boolean; onClick: () => void; children: React.ReactNode }> = ({ active, onClick, children }) => (
  <button
    type="button"
    onClick={onClick}
    aria-current={active ? 'true' : undefined}
    className={`-mb-px inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap border-b-2 py-2.5 text-sm transition-colors ${
      active ? 'border-blue-300 font-semibold text-slate-100' : 'border-transparent text-slate-400 hover:text-slate-200'
    }`}
  >
    {children}
  </button>
);

/**
 * Over a live terminal whose command has stopped on a question: the question,
 * and that the answer is typed right below. The terminal stays the one place
 * to answer — the command reads it — so this only makes the wait impossible
 * to miss.
 */
const InputWaitBar: React.FC<{ wait: NonNullable<DeployRecord['waitingForInput']> }> = ({ wait }) => (
  <div
    className="shrink-0 flex items-center gap-2 border-b border-amber-400/30 bg-amber-500/10 px-4 py-2 text-sm"
    data-testid="deploy-input-wait-bar"
    role="status"
  >
    <Keyboard size={14} className="shrink-0 text-amber-300" aria-hidden />
    <span className="shrink-0 font-semibold text-amber-200">Waiting for your input</span>
    {wait.prompt && <span className="min-w-0 truncate font-mono text-xs text-slate-200" title={wait.prompt}>{wait.prompt}</span>}
    <span className="ml-auto shrink-0 text-xs text-slate-400">Type the answer in the terminal</span>
  </div>
);

/** A live phase terminal, with the input-wait bar over it while its command waits on a question. */
const LiveTerminal: React.FC<{ record: DeployRecord; isActive: boolean }> = ({ record, isActive }) => (
  <div className="h-full flex flex-col bg-slate-950">
    {record.waitingForInput && <InputWaitBar wait={record.waitingForInput} />}
    <div className="flex-1 min-h-0">
      <TerminalViewport terminalId={record.terminalId!} isActive={isActive} />
    </div>
  </div>
);

/** Captured command output — a finished phase's log tail. */
const LOG = 'whitespace-pre-wrap break-words rounded-lg border border-slate-700/70 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-slate-300';

/** A phone's way back from the launcher to the list. */
const BackBar: React.FC<{ onBack: () => void }> = ({ onBack }) => (
  <div className="shrink-0 flex items-center border-b border-slate-700/70 pl-1 pr-3 py-1">
    <button
      type="button"
      onClick={onBack}
      data-testid="deploy-detail-back"
      aria-label="Back to deploy history"
      className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-2 text-sm text-slate-300 hover:bg-slate-800 hover:text-slate-100"
    >
      <ChevronLeft size={16} /> History
    </button>
  </div>
);

/** A quiet, centred note in place of the panel's content. */
const PaneNote: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <div className="flex h-full items-center justify-center px-6 text-center text-sm text-slate-400">{children}</div>
);

export interface DeployViewProps {
  project: Project;
  isAdmin?: boolean;
  /** "View ticket": open a ticket filed for a run — in the Jobs tool, on its job (see ToolViewContext.onOpenTask). */
  onOpenTicket: (todoId: string) => void;
  /** Open a job in the Jobs tool — a whole-project audit's job (see ToolViewContext.onSelectJob). */
  onOpenJob?: (jobId: string) => void;
  /** The deploy the address names (`?run=`): opened when the history holds it. See useDeployRunLink. */
  linkedRunId?: string | null;
  /** Put the open deploy in the address; absent while the address isn't this tab's. See useDeployRunLink. */
  onLinkRun?: (deployId: string | null) => void;
}

/** The Deploy tool as the app mounts it: {@link DeployView} with its open deploy in the address. */
export const LinkedDeployView: React.FC<Omit<DeployViewProps, 'linkedRunId' | 'onLinkRun'>> = (props) => {
  const { linkedRunId, setLinkedRunId } = useDeployRunLink(props.project.id);
  return <DeployView {...props} linkedRunId={linkedRunId} onLinkRun={setLinkedRunId} />;
};

export const DeployView: React.FC<DeployViewProps> = ({ project, isAdmin, onOpenTicket, onOpenJob, linkedRunId = null, onLinkRun }) => {
  const projectId = project.id;
  const environments: DeployEnvironment[] = useMemo(
    () => project.deployConfig?.environments ?? [],
    [project.deployConfig],
  );

  // Everything about deploy history, selection, staged previews and the
  // trigger/stop lifecycle lives in the shared headless hook — this component is
  // the web rendering of it, and `apps/mobile`'s DeployPane is the native one.
  const {
    selectedEnvId, selectedEnv, selectEnv, envColorById,
    history, selectedDeployId, selectedDeploy, isPendingSelected, showPending, selectDeploy,
    detailTab, setDetailTab, showLiveTerminal, previewPending, selectedTasks, selectedTaskCount,
    runningForSelectedEnv, queuedForSelectedEnv, cancelQueued, cancellingQueued, stoppableRecord, triggering, stopRequestedId, error,
    plan, deploy: onDeploy, redeploy, setAuditSkipped, togglingAuditIds, stop: onStop, now,
  } = useDeployPanel({
    projectId, environments, audits: project.deployConfig?.audits, isAdmin: !!isAdmin, queuedDeploys: project.queuedDeploys,
    requestedDeployId: linkedRunId,
  });

  // Per-phase spans of the open deploy, surfaced on the Tests / Deploy tabs so
  // each command's cost is legible where its output is — the history row's
  // duration is the cumulative one. Null (hidden) when the phase has no honest
  // number: see testPhaseDurationMs / deployPhaseDurationMs.
  const selectedTestMs = selectedDeploy ? testPhaseDurationMs(selectedDeploy, now) : null;
  const testOutputAssessment = selectedDeploy ? assessTestOutput(selectedDeploy) : null;
  const selectedDeployMs = selectedDeploy ? deployPhaseDurationMs(selectedDeploy, now) : null;
  const selectedAuditMs = selectedDeploy ? auditPhaseDurationMs(selectedDeploy, now) : null;

  // "Start job to fix …" opens THE New job dialog (QuickTaskModal, mounted in
  // ServerPage, so it lands over the Deploy tab) pre-filled with the failure
  // brief; Start there files the task, links it to this run and starts its job.
  // A run that already has its ticket opens that ticket's job in the Jobs tool.
  // The rules are shared with the native Deploy pane — see useDeployTicketFiling.
  const startJob = useCallback(
    (seed: NewJobSeed) => useJobStore.getState().setQuickTaskProjectId(projectId, seed),
    [projectId],
  );
  const {
    filedTickets, startFixJob, startImproveOutputJob, startDeployFixJob, startAuditFixJob,
  } = useDeployTicketFiling({ projectId, record: selectedDeploy, onOpenTicket, onStartJob: startJob });

  // Transient "Copied" confirmation for the copy-failure-details button.
  const [copiedFailure, setCopiedFailure] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current); }, []);

  // --- Narrow-viewport master-detail ----------------------------------------
  //
  // The two panes below are a fixed 288px history column beside the detail. On
  // a phone that leaves the detail ~87px — in practice it was pushed clean off
  // the viewport, so the live output, the test failures and the shipped tickets
  // were unreachable on mobile entirely.
  //
  // Below `lg` (the breakpoint `useIsMobile` and the rest of the app share) the
  // split collapses to ONE pane at a time, the same drill-down the native
  // Deploy pane uses (`apps/mobile/.../DeployPane.tsx`): the history list owns
  // the width until a deploy is opened, then the detail owns it and its header
  // carries the way back.
  //
  // This is explicit navigation state rather than "is a deploy selected":
  // `useDeployPanel` DEFAULTS a selection on load (a live run, else the "Next
  // deploy" preview), which would otherwise drop a phone straight into the
  // detail with no list behind it and no obvious way out.
  const isMobile = useIsMobile();
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  // Widening puts both panes back side by side; the flag would otherwise keep
  // a now-meaningless "detail only" state around for the next narrowing.
  useEffect(() => { if (!isMobile) setMobileDetailOpen(false); }, [isMobile]);
  // Both panes stay MOUNTED and are hidden with `display: none` — a round trip
  // must not re-render every history row, and must not tear down the live
  // terminal (re-attaching replays the whole server-side buffer). `isActive`
  // below is told the truth so xterm refits when the detail comes back.
  const detailVisible = !isMobile || mobileDetailOpen;
  const listVisible = !isMobile || !mobileDetailOpen;

  const openDeploy = useCallback((id: string) => {
    selectDeploy(id);
    setMobileDetailOpen(true);
  }, [selectDeploy]);

  // --- The open deploy in the address ---------------------------------------
  //
  // `?run=<id>` names the open deploy, so its URL can be shared and a reload
  // reopens it. Reading is the panel's (`requestedDeployId` above); writing
  // follows the selection — whatever moved it: a click, a run starting, the
  // default on load. The "Next deploy" preview is no run: no `?run=`.
  //
  // The one write to hold back: a link just followed, still naming a deploy
  // the history holds but not yet open — the panel opens it this very commit,
  // so writing the old selection now would undo the link. Hence "the
  // selection moved" is tracked on its own, even while the tab is hidden,
  // so coming back to the tab isn't mistaken for a move.
  const lastSelectionRef = useRef(selectedDeployId);
  useEffect(() => {
    const moved = lastSelectionRef.current !== selectedDeployId;
    lastSelectionRef.current = selectedDeployId;
    if (!onLinkRun || !selectedDeployId) return;
    const open = selectedDeployId === PENDING_DEPLOY_ID ? null : selectedDeployId;
    if (linkedRunId === open) return;
    if (!moved && linkedRunId && history.some((r) => r.id === linkedRunId)) return;
    onLinkRun(open);
  }, [selectedDeployId, linkedRunId, onLinkRun, history]);

  // A link to a deploy opens on its detail — on a phone too, where the list
  // would otherwise be all it showed. Only an address change made elsewhere
  // (not our own write above, which the selection already matches) counts.
  useEffect(() => {
    if (linkedRunId && linkedRunId !== lastSelectionRef.current) setMobileDetailOpen(true);
  }, [linkedRunId]);

  // "Copy link": the open deploy's own URL, built for whoever it's sent to —
  // the desktop app has no address bar to copy from.
  const [linkCopy, setLinkCopy] = useState<'copied' | 'failed' | null>(null);
  const linkCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (linkCopyTimerRef.current) clearTimeout(linkCopyTimerRef.current); }, []);
  useEffect(() => { setLinkCopy(null); }, [selectedDeployId]);
  const copyRunLink = useCallback((deployId: string) => {
    void copyShareLink(buildDeployRunPath(project.serverId, projectId, deployId)).then((ok) => {
      if (linkCopyTimerRef.current) clearTimeout(linkCopyTimerRef.current);
      setLinkCopy(ok ? 'copied' : 'failed');
      linkCopyTimerRef.current = setTimeout(() => { linkCopyTimerRef.current = null; setLinkCopy(null); }, 1500);
    });
  }, [project.serverId, projectId]);

  // Copy the same failure write-up the fix ticket would carry — for pasting
  // into an already-open agent conversation (e.g. the job that claimed the fix)
  // instead of starting a fresh job.
  const copyFailureDetails = useCallback(async (writeUp: string) => {
    try {
      await navigator.clipboard.writeText(writeUp);
    } catch {
      return; // clipboard unavailable (permissions/insecure context) — the panel text stays selectable as fallback
    }
    setCopiedFailure(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopiedFailure(false), 2000);
  }, []);

  // "Start job to fix failures" + "Copy details" — offered for a run whose
  // tests failed, and for one stopped partway only when its output shows tests
  // that had already failed (stoppedWithFailures).
  const fixFailureButtons = (rec: DeployRecord) => (
    <>
      <button
        onClick={() => startFixJob(rec)}
        data-testid="deploy-fix-failures"
        className={filedTickets.fix ? FILED_TICKET_BUTTON : FIX_TICKET_BUTTON}
      >
        {filedTickets.fix ? (
          <><TicketIcon size={13} /> View ticket</>
        ) : (
          <><JobIcon size={13} /> Start job to fix failures</>
        )}
      </button>
      <button
        type="button"
        onClick={() => void copyFailureDetails(buildFixFailureDescription(rec))}
        data-testid="deploy-copy-failures"
        title="Copy the failure details to paste into an existing conversation instead of starting a new job"
        className={SECONDARY_BUTTON}
      >
        {copiedFailure ? (
          <><Check size={13} className="text-emerald-300" /> Copied</>
        ) : (
          <><CopyIcon size={13} /> Copy details</>
        )}
      </button>
    </>
  );
  // "Improve test output" — always offered beside a test failure; offered on a
  // passed or stopped run only when its output broke the rule (see
  // assessTestOutput), and emphasized whenever it did.
  const improveOutputButton = (rec: DeployRecord, assessment: TestOutputAssessment | null) => (
    <button
      onClick={() => startImproveOutputJob(rec)}
      data-testid="deploy-improve-output"
      title="Start a job to make the test output short while passing and specific when failing"
      className={
        filedTickets.improve
          ? FILED_TICKET_BUTTON
          : assessment
            ? 'inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg bg-amber-300 px-3.5 text-xs font-semibold text-slate-950 transition-colors hover:bg-amber-200 disabled:cursor-not-allowed disabled:opacity-50'
            : SECONDARY_BUTTON
      }
    >
      {filedTickets.improve ? (
        <><TicketIcon size={13} /> View test output ticket</>
      ) : (
        'Improve test output'
      )}
    </button>
  );
  // Why the button is emphasized — the same sentences the ticket carries.
  const testOutputNote = (assessment: TestOutputAssessment | null) =>
    assessment && (
      <div className="mt-3 flex items-start gap-1.5 text-xs text-amber-200" data-testid="deploy-test-output-note">
        <AlertTriangle size={13} className="mt-px shrink-0" aria-hidden />
        <span>Test output needs work. {describeTestOutputProblems(assessment).join(' ')}</span>
      </div>
    );

  // Reset the copy confirmation when the operator switches to a different deploy.
  useEffect(() => { setCopiedFailure(false); }, [selectedDeployId]);

  const openSettings = useCallback((tab?: DeploySettingsTab) => {
    useAppStore.getState().setProjectSettingsSection('deploy', tab);
    useTabStore.getState().selectTab(projectId, 'settings');
  }, [projectId]);

  if (environments.length === 0) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-slate-900 px-6 text-center">
        <Rocket size={28} className="mb-3 text-slate-500" aria-hidden />
        <h3 className="text-[15px] font-semibold text-slate-100">No deploy environments yet</h3>
        <p className="mt-1 max-w-sm text-sm text-slate-400">Add a branch and its deploy command to ship from here.</p>
        <button onClick={() => openSettings()} className={`${PRIMARY_BUTTON} mt-4`}>
          <SettingsIcon size={14} /> Open Deploy settings
        </button>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col bg-slate-900">
      {/* Master-detail: past/current deploys (left) + the open deploy's
          Tests / Deploy / Tickets panes (right). Below `lg` the two take turns
          owning the full width — see `mobileDetailOpen` above. */}
      <div className="flex-1 min-h-0 flex">
        {/* Deploy history — the next deploy pinned on top, then the most recent (and any in-flight) run. */}
        <div
          className={
            isMobile
              ? 'flex-1 min-w-0 overflow-y-auto'
              : 'w-80 shrink-0 border-r border-slate-700/70 overflow-y-auto'
          }
          style={listVisible ? undefined : { display: 'none' }}
          data-testid="deploy-history-pane"
        >
          {/* The launcher's row, pinned on top: what the next deploy does
              opens in the right panel. Styled as the tool's main entry, not as
              one more history row. */}
          {showPending && (
            <div className="p-3 pb-1">
              <button
                type="button"
                data-testid="deploy-row-pending"
                onClick={() => openDeploy(PENDING_DEPLOY_ID)}
                aria-current={isPendingSelected ? 'true' : undefined}
                className={`w-full rounded-xl border px-4 py-3 text-left transition-colors ${
                  isPendingSelected
                    ? 'border-blue-300/70 bg-blue-300/10'
                    : 'border-slate-700 bg-slate-800/50 hover:border-slate-500 hover:bg-slate-800'
                }`}
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <span
                    className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-slate-900/70"
                    aria-hidden
                  >
                    <Rocket size={16} style={{ color: envColorById(selectedEnvId) }} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="text-[15px] font-semibold text-slate-100">Deploy</div>
                    <div className="text-xs text-slate-400">
                      {selectedEnv?.name ?? '—'}
                      {selectedEnv?.branch && <span className="font-mono"> · {selectedEnv.branch}</span>}
                      {' · '}{previewPending?.tickets.length ?? 0} ticket{(previewPending?.tickets.length ?? 0) === 1 ? '' : 's'} staged
                    </div>
                  </div>
                  {runningForSelectedEnv ? (
                    <Loader size={14} className="shrink-0 animate-spin text-sky-300" aria-label="A deploy is running" />
                  ) : (
                    <ChevronRight size={16} className="shrink-0 text-slate-500" aria-hidden />
                  )}
                </div>
              </button>
            </div>
          )}
          {history.length === 0 ? (
            !showPending && <div className="px-5 py-6 text-sm text-slate-400">No deploys yet.</div>
          ) : (
            <>
              <div className="px-5 pb-1.5 pt-4 text-xs font-semibold text-slate-400">History</div>
              <ul>
                {history.map((rec) => {
                  const active = rec.id === selectedDeployId;
                  const taskCount = deployTicketCount(rec);
                  const durationMs = deployDurationMs(rec, now);
                  // Per-phase split, shown under the cumulative total — but only
                  // when it says something the total doesn't (`showsPhaseBreakdown`
                  // owns that rule, shared with the native history row).
                  const testMs = testPhaseDurationMs(rec, now);
                  const deployMs = deployPhaseDurationMs(rec, now);
                  const showBreakdown = showsPhaseBreakdown(rec, now);
                  return (
                    <li key={rec.id}>
                      <button
                        type="button"
                        data-testid={`deploy-row-${rec.id}`}
                        onClick={() => openDeploy(rec.id)}
                        aria-current={active ? 'true' : undefined}
                        className={`w-full border-l-2 px-4 py-3 text-left transition-colors ${
                          active ? 'border-blue-300 bg-slate-800/70' : 'border-transparent hover:bg-slate-800/40'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <Rocket size={13} className="shrink-0" style={{ color: envColorById(rec.environmentId) }} aria-hidden />
                          <span className="truncate text-sm font-semibold text-slate-100">{rec.environmentName}</span>
                          {rec.branch && <span className="truncate font-mono text-xs text-slate-400">{rec.branch}</span>}
                          <span className="ml-auto pl-2">
                            <OutcomeBadge rec={rec} />
                          </span>
                        </div>
                        <div className="mt-1 flex items-center gap-2 pl-[21px] text-xs text-slate-400">
                          <span className="min-w-0 truncate">
                            {deployStartedBy(rec)} · {relativeTime(rec.startedAt)}
                            {taskCount > 0 && <> · {taskCount} ticket{taskCount === 1 ? '' : 's'}</>}
                          </span>
                          {durationMs !== null && (
                            <span
                              className="ml-auto shrink-0 tabular-nums"
                              data-testid={`deploy-duration-${rec.id}`}
                              title={
                                rec.outcome === 'running'
                                  ? 'Elapsed so far'
                                  : showBreakdown
                                    ? 'Total — tests plus deploy'
                                    : 'How long this deploy took'
                              }
                            >
                              {formatDeployDuration(durationMs)}
                            </span>
                          )}
                        </div>
                        {showBreakdown && (
                          <div
                            className="mt-0.5 flex items-center gap-1.5 pl-[21px] text-xs text-slate-500 tabular-nums"
                            data-testid={`deploy-phase-durations-${rec.id}`}
                          >
                            {testMs !== null && hasTestPhase(rec) && (
                              <span data-testid={`deploy-test-duration-${rec.id}`} title="How long the test command took">
                                Tests {formatDeployDuration(testMs)}
                              </span>
                            )}
                            {auditPhaseDurationMs(rec, now) !== null && (
                              <>
                                {testMs !== null && hasTestPhase(rec) && <span aria-hidden>·</span>}
                                <span data-testid={`deploy-audit-duration-${rec.id}`} title="How long the audits took">
                                  Audits {formatDeployDuration(auditPhaseDurationMs(rec, now)!)}
                                </span>
                              </>
                            )}
                            {deployMs !== null && (
                              <>
                                <span aria-hidden>·</span>
                                <span data-testid={`deploy-deploy-duration-${rec.id}`} title="How long the deploy command took">
                                  Deploy {formatDeployDuration(deployMs)}
                                </span>
                              </>
                            )}
                          </div>
                        )}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>

        {/* Detail pane: Tests / Deploy / Tickets for the open deploy.
            `min-w-0` because a flex item's default `min-width: auto` floors it
            at its content's intrinsic width — without it the pane refuses to
            shrink and spills past the viewport instead. */}
        <div
          className="flex-1 min-w-0 min-h-0 flex flex-col"
          style={detailVisible ? undefined : { display: 'none' }}
          data-testid="deploy-detail-pane"
        >
          {isPendingSelected ? (
            <>
              {isMobile && <BackBar onBack={() => setMobileDetailOpen(false)} />}
              <div className="flex-1 min-h-0">
                <DeployLauncher
                  project={project}
                  environments={environments}
                  selectedEnvId={selectedEnvId}
                  selectedEnv={selectedEnv}
                  selectEnv={selectEnv}
                  envColorById={envColorById}
                  plan={plan}
                  stagedTickets={previewPending?.tickets ?? []}
                  runningForSelectedEnv={runningForSelectedEnv}
                  queuedForSelectedEnv={queuedForSelectedEnv}
                  onCancelQueued={() => void cancelQueued()}
                  cancellingQueued={cancellingQueued}
                  onViewRunning={openDeploy}
                  triggering={triggering}
                  isAdmin={!!isAdmin}
                  error={error}
                  onDeploy={() => void onDeploy()}
                  onOpenSettings={openSettings}
                />
              </div>
            </>
          ) : !selectedDeploy ? (
            <PaneNote>No deploys yet.</PaneNote>
          ) : (
            <>
              {/* The open run: which environment, how it stands, and — while it
                  runs — what it is doing and Stop. On a phone it also carries
                  the way back to the list. */}
              <div className="shrink-0 flex flex-wrap items-center gap-2 border-b border-slate-700/70 py-2 pl-1 pr-3 sm:px-5 sm:py-3" data-testid="deploy-run-header">
                {isMobile && (
                  <button
                    type="button"
                    onClick={() => setMobileDetailOpen(false)}
                    data-testid="deploy-detail-back"
                    aria-label="Back to deploy history"
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-2 text-sm text-slate-300 hover:bg-slate-800 hover:text-slate-100"
                  >
                    <ChevronLeft size={16} /> History
                  </button>
                )}
                <Rocket size={14} className="hidden sm:block shrink-0" style={{ color: envColorById(selectedDeploy.environmentId) }} aria-hidden />
                <span className="min-w-0 truncate text-sm font-semibold text-slate-100 sm:text-[15px]">{selectedDeploy.environmentName}</span>
                {selectedDeploy.branch && <span className="truncate font-mono text-xs text-slate-400">{selectedDeploy.branch}</span>}
                {stoppableRecord ? (
                  <span data-testid="deploy-phase-indicator">
                    {stoppableRecord.waitingForInput ? (
                      <StatusChip tone="warn" title={stoppableRecord.waitingForInput.prompt ?? undefined}>
                        <Keyboard size={11} className="mr-1" /> Waiting for input
                      </StatusChip>
                    ) : (
                      <StatusChip tone="info">
                        <Loader size={11} className="mr-1 animate-spin" />
                        {stoppableRecord.phase === 'testing' ? 'Running tests…' : stoppableRecord.phase === 'auditing' ? 'Auditing…' : 'Deploying…'}
                      </StatusChip>
                    )}
                  </span>
                ) : (
                  <OutcomeBadge rec={selectedDeploy} />
                )}
                {stoppableRecord && (
                  <RunAuditToggles
                    record={stoppableRecord}
                    canEdit={!!isAdmin}
                    toggling={togglingAuditIds}
                    onToggle={(rec, auditId, skipped) => void setAuditSkipped(rec, auditId, skipped)}
                  />
                )}
                <button
                  type="button"
                  onClick={() => copyRunLink(selectedDeploy.id)}
                  data-testid="deploy-copy-link"
                  title="Copy the link to this deploy"
                  aria-label={linkCopy === 'copied' ? 'Link copied' : linkCopy === 'failed' ? "Couldn't copy link" : 'Copy link'}
                  className="ml-auto inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs text-slate-400 hover:bg-slate-800 hover:text-slate-100"
                >
                  {linkCopy === 'copied' ? <Check size={13} className="text-emerald-300" /> : <Link2 size={13} />}
                  <span className="hidden sm:inline">{linkCopy === 'copied' ? 'Copied' : linkCopy === 'failed' ? "Couldn't copy" : 'Copy link'}</span>
                </button>
                {stoppableRecord && (
                  <button
                    onClick={onStop}
                    disabled={!isAdmin || stopRequestedId === stoppableRecord.id}
                    title={!isAdmin ? 'You need the Manage Project permission to stop a deploy' : 'Send Ctrl+C to the running deploy'}
                    className={DANGER_BUTTON}
                  >
                    {stopRequestedId === stoppableRecord.id ? (
                      <><Loader size={13} className="animate-spin" /> Stopping…</>
                    ) : (
                      <><Square size={11} className="fill-current" /> Stop</>
                    )}
                  </button>
                )}
              </div>
              {error && (
                <div className="shrink-0 flex items-center gap-1.5 px-5 pt-2 text-xs text-rose-300">
                  <AlertTriangle size={13} /> {error}
                </div>
              )}
              {/* Tabs: Tests · Audits · Deploy · Tickets.
                  A scroll container rather than a plain row: the labels carry
                  a phase duration and a live indicator, and at phone widths
                  that outran the row and wrapped each label onto two lines,
                  tearing the active underline off its tab. The border lives on
                  the scroller so the tabs' own `-mb-px` still lands on it. */}
              <div
                className="shrink-0 border-b border-slate-700/70 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
                style={{ WebkitOverflowScrolling: 'touch' }}
              >
                <div className="flex min-w-max items-center gap-6 px-5">
                  {hasTestPhase(selectedDeploy) && (
                    <DetailTab active={detailTab === 'tests'} onClick={() => setDetailTab('tests')}>
                      Tests
                      {selectedDeploy?.outcome === 'running' && selectedDeploy.phase === 'testing' && (
                        <LivePhaseMark waiting={!!selectedDeploy.waitingForInput} label="running" />
                      )}
                      {selectedTestMs !== null && (
                        <span
                          className="hidden sm:inline text-xs font-normal text-slate-400 tabular-nums"
                          data-testid="deploy-tab-test-duration"
                          title={
                            selectedDeploy?.outcome === 'running' && selectedDeploy.phase === 'testing'
                              ? 'Elapsed so far'
                              : 'How long the test command took'
                          }
                        >
                          {formatDeployDuration(selectedTestMs)}
                        </span>
                      )}
                    </DetailTab>
                  )}
                  {hasAuditPhase(selectedDeploy) && (
                    <DetailTab active={detailTab === 'audits'} onClick={() => setDetailTab('audits')}>
                      Audits
                      {selectedDeploy.outcome === 'running' && selectedDeploy.phase === 'auditing' && (
                        <LivePhaseMark waiting={false} label="running" />
                      )}
                      {selectedAuditMs !== null && (
                        <span className="hidden sm:inline text-xs font-normal text-slate-400 tabular-nums" data-testid="deploy-tab-audit-duration">
                          {formatDeployDuration(selectedAuditMs)}
                        </span>
                      )}
                    </DetailTab>
                  )}
                  <DetailTab active={detailTab === 'deploy'} onClick={() => setDetailTab('deploy')}>
                    Deploy
                    {selectedDeploy?.outcome === 'running' && selectedDeploy.phase === 'deploying' && (
                      <LivePhaseMark waiting={!!selectedDeploy.waitingForInput} label="live" />
                    )}
                    {selectedDeployMs !== null && (
                      <span
                        className="hidden sm:inline text-xs font-normal text-slate-400 tabular-nums"
                        data-testid="deploy-tab-deploy-duration"
                        title={
                          selectedDeploy?.outcome === 'running'
                            ? 'Elapsed so far'
                            : 'How long the deploy command took'
                        }
                      >
                        {formatDeployDuration(selectedDeployMs)}
                      </span>
                    )}
                  </DetailTab>
                  <DetailTab active={detailTab === 'tickets'} onClick={() => setDetailTab('tickets')}>
                    Tickets
                    {selectedTaskCount > 0 && <StatusChip tone="neutral">{selectedTaskCount}</StatusChip>}
                  </DetailTab>
                </div>
              </div>

              {/* Pane body */}
              <div className="flex-1 min-h-0">
                {detailTab === 'tests' ? (
                  showLiveTerminal && selectedDeploy!.phase === 'testing' ? (
                    <LiveTerminal record={selectedDeploy!} isActive={detailVisible} />
                  ) : selectedDeploy?.testOutcome === 'failed' ? (
                    <div className="h-full overflow-auto p-5" data-testid="deploy-test-failure-panel">
                      <div className="rounded-xl border border-slate-700/70 bg-slate-800/50 px-5 py-4">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <XCircle size={16} className="shrink-0 text-rose-300" aria-hidden />
                          <span className="text-[15px] font-semibold text-slate-100">Tests failed — deploy blocked</span>
                          {selectedTestMs !== null && (
                            <span className="text-xs text-slate-400 tabular-nums" data-testid="deploy-tests-failed-duration">
                              after {formatDeployDuration(selectedTestMs)}
                            </span>
                          )}
                        </div>
                        {/* Actions lead the panel — a long failure list would
                            otherwise push them below the fold. */}
                        <div className="mt-3 flex flex-wrap items-center gap-2">
                          {fixFailureButtons(selectedDeploy)}
                          {improveOutputButton(selectedDeploy, testOutputAssessment)}
                        </div>
                        {testOutputNote(testOutputAssessment)}
                        {selectedDeploy.testReportPending ? (
                          <div className="mt-3 inline-flex items-center gap-1.5 text-sm text-slate-400" data-testid="deploy-test-analyzing">
                            <Loader size={13} className="animate-spin" /> Analyzing test failures…
                          </div>
                        ) : (
                          <>
                            {selectedDeploy.testReport?.summary && (
                              <p className="mt-3 text-sm text-slate-300">{selectedDeploy.testReport.summary}</p>
                            )}
                            {(selectedDeploy.testReport?.failingTests?.length ?? 0) > 0 && (
                              <ul className="mt-3 divide-y divide-slate-700/60 border-y border-slate-700/60">
                                {selectedDeploy.testReport!.failingTests.map((t, i) => (
                                  <li key={i} className="py-2.5">
                                    <div className="text-sm">
                                      <span className="font-medium text-slate-100">{t.name}</span>
                                      {t.file && <span className="text-xs text-slate-400"> · {t.file}</span>}
                                    </div>
                                    <div className="mt-0.5 break-words font-mono text-xs text-rose-300">{t.error}</div>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </>
                        )}
                      </div>
                      {selectedDeploy.testLogTail && <pre className={`mt-4 ${LOG}`}>{selectedDeploy.testLogTail}</pre>}
                    </div>
                  ) : selectedDeploy?.testOutcome === 'passed' ? (
                    <div className="h-full overflow-auto p-5">
                      <div className="flex items-center gap-2 text-[15px] font-semibold text-slate-100">
                        <CheckCircle2 size={16} className="text-emerald-300" aria-hidden /> Tests passed
                        {selectedTestMs !== null && (
                          <span className="text-xs font-normal text-slate-400 tabular-nums" data-testid="deploy-tests-passed-duration">
                            in {formatDeployDuration(selectedTestMs)}
                          </span>
                        )}
                      </div>
                      {testOutputAssessment && (
                        <>
                          {testOutputNote(testOutputAssessment)}
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            {improveOutputButton(selectedDeploy, testOutputAssessment)}
                          </div>
                        </>
                      )}
                      {selectedDeploy.testLogTail && <pre className={`mt-3 ${LOG}`}>{selectedDeploy.testLogTail}</pre>}
                    </div>
                  ) : selectedDeploy && haltedDuringTests(selectedDeploy) ? (
                    // Stopped mid-test: no verdict, but the output the operator
                    // was reading — usually why they stopped it — stays put.
                    <div className="h-full overflow-auto p-5" data-testid="deploy-tests-halted-panel">
                      <div className="flex items-center gap-2 text-[15px] font-semibold text-slate-100">
                        <Square size={14} className="text-amber-300" aria-hidden />
                        {selectedDeploy.interrupted ? 'Tests interrupted' : 'Tests stopped'}
                        {selectedTestMs !== null && (
                          <span className="text-xs font-normal text-slate-400 tabular-nums">
                            after {formatDeployDuration(selectedTestMs)}
                          </span>
                        )}
                      </div>
                      {selectedDeploy.testLogTail ? (
                        <>
                          {(stoppedWithFailures(selectedDeploy) || testOutputAssessment) && (
                            <div className="mt-3 flex flex-wrap items-center gap-2">
                              {stoppedWithFailures(selectedDeploy) && fixFailureButtons(selectedDeploy)}
                              {testOutputAssessment && improveOutputButton(selectedDeploy, testOutputAssessment)}
                            </div>
                          )}
                          {selectedDeploy.testReportPending ? (
                            <div className="mt-3 inline-flex items-center gap-1.5 text-sm text-slate-400" data-testid="deploy-test-analyzing">
                              <Loader size={13} className="animate-spin" /> Checking for failures…
                            </div>
                          ) : selectedDeploy.testReport?.summary ? (
                            <p className="mt-3 text-sm text-slate-300" data-testid="deploy-tests-halted-summary">{selectedDeploy.testReport.summary}</p>
                          ) : null}
                          {testOutputNote(testOutputAssessment)}
                          <pre className={`mt-4 ${LOG}`}>{selectedDeploy.testLogTail}</pre>
                        </>
                      ) : (
                        <p className="mt-3 text-sm text-slate-400">The tests printed nothing before they stopped.</p>
                      )}
                    </div>
                  ) : (
                    <PaneNote>
                      {selectedDeploy?.outcome === 'running'
                        ? 'Waiting for the test phase to start…'
                        : 'No test results captured for this deploy.'}
                    </PaneNote>
                  )
                ) : detailTab === 'audits' ? (
                  <DeployAuditsPane
                    record={selectedDeploy}
                    isActive={detailVisible}
                    now={now}
                    filedTickets={filedTickets}
                    onStartFixJob={startAuditFixJob}
                    onRedeploy={isAdmin && !history.some((r) => r.outcome === 'running' && r.environmentId === selectedDeploy.environmentId)
                      ? (rec) => void redeploy(rec)
                      : undefined}
                    redeploying={triggering}
                    onOpenJob={onOpenJob}
                  />
                ) : detailTab === 'deploy' ? (
                  showLiveTerminal && selectedDeploy.phase !== 'testing' && selectedDeploy.phase !== 'auditing' ? (
                    // Any running phase other than an explicit 'testing' renders the
                    // deploy terminal here — including an undefined `phase` (a legacy
                    // record predating the test/deploy split), which otherwise fell
                    // through to "Waiting for tests to pass…" below despite having a
                    // live terminalId to show.
                    <LiveTerminal record={selectedDeploy!} isActive={detailVisible} />
                  ) : selectedDeploy.outcome === 'running' ? (
                    // Running, but not in (or not yet attached to) the deploy phase.
                    <PaneNote>
                      {selectedDeploy.phase === 'deploying'
                        ? 'Starting the deploy…'
                        : selectedDeploy.phase === 'auditing'
                          ? 'Waiting for the audits to pass…'
                          : 'Waiting for tests to pass…'}
                    </PaneNote>
                  ) : endedInAudits(selectedDeploy) ? (
                    <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center" data-testid="deploy-blocked-by-audit">
                      <div className="inline-flex items-center gap-2 text-[15px] font-semibold text-slate-100">
                        {selectedDeploy.outcome === 'cancelled' ? (
                          <><Square size={14} className="text-amber-300" aria-hidden /> Stopped during audits</>
                        ) : (
                          <>
                            <XCircle size={16} className="text-rose-300" aria-hidden /> Blocked by{' '}
                            {(selectedDeploy.audits ?? []).filter((a) => deployAuditOutcomeBlocks(a)).map((a) => a.name).join(', ') || 'an audit'}
                          </>
                        )}
                      </div>
                      <p className="max-w-sm text-sm text-slate-400">The deploy command never ran.</p>
                      <button onClick={() => setDetailTab('audits')} className={`${SECONDARY_BUTTON} mt-2`}>
                        View audits
                      </button>
                    </div>
                  ) : selectedDeploy?.testOutcome === 'failed' ? (
                    <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
                      <div className="inline-flex items-center gap-2 text-[15px] font-semibold text-slate-100">
                        <XCircle size={16} className="text-rose-300" aria-hidden /> Blocked — tests failed
                      </div>
                      <p className="max-w-sm text-sm text-slate-400">The deploy command never ran.</p>
                      <button onClick={() => setDetailTab('tests')} className={`${SECONDARY_BUTTON} mt-2`}>
                        View test failures
                      </button>
                    </div>
                  ) : selectedDeploy && haltedDuringTests(selectedDeploy) && !selectedDeploy.interrupted ? (
                    <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
                      <div className="inline-flex items-center gap-2 text-[15px] font-semibold text-slate-100">
                        <Square size={14} className="text-amber-300" aria-hidden /> Stopped during tests
                      </div>
                      <p className="max-w-sm text-sm text-slate-400">The deploy command never ran.</p>
                      <button onClick={() => setDetailTab('tests')} className={`${SECONDARY_BUTTON} mt-2`}>
                        View test output
                      </button>
                    </div>
                  ) : selectedDeploy && isDeployCommandFailure(selectedDeploy) ? (
                    <div className="h-full overflow-auto p-5" data-testid="deploy-command-failure-panel">
                      <div className="rounded-xl border border-slate-700/70 bg-slate-800/50 px-5 py-4">
                        <div className="flex items-center gap-2">
                          <XCircle size={16} className="shrink-0 text-rose-300" aria-hidden />
                          <span className="text-[15px] font-semibold text-slate-100">Deploy failed</span>
                          {typeof selectedDeploy.exitCode === 'number' && (
                            <span className="text-xs text-slate-400">exit {selectedDeploy.exitCode}</span>
                          )}
                        </div>
                        {selectedDeploy.deployFailureSummaryPending ? (
                          <div className="mt-2 inline-flex items-center gap-1.5 text-sm text-slate-400" data-testid="deploy-failure-summarizing">
                            <Loader size={13} className="animate-spin" /> Summarizing why it failed…
                          </div>
                        ) : selectedDeploy.deployFailureSummary ? (
                          <p className="mt-2 text-sm text-slate-300" data-testid="deploy-failure-summary">
                            {selectedDeploy.deployFailureSummary}
                          </p>
                        ) : null}
                        <div className="mt-4 flex flex-wrap items-center gap-2">
                          <button
                            onClick={() => startDeployFixJob(selectedDeploy)}
                            data-testid="deploy-fix-deploy"
                            className={filedTickets.deploy ? FILED_TICKET_BUTTON : FIX_TICKET_BUTTON}
                          >
                            {filedTickets.deploy ? (
                              <><TicketIcon size={13} /> View ticket</>
                            ) : (
                              <><JobIcon size={13} /> Start job to fix deploy</>
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => void copyFailureDetails(buildDeployFailureDescription(selectedDeploy))}
                            data-testid="deploy-copy-deploy-failure"
                            title="Copy the failure details to paste into an existing conversation instead of starting a new job"
                            className={SECONDARY_BUTTON}
                          >
                            {copiedFailure ? (
                              <><Check size={13} className="text-emerald-300" /> Copied</>
                            ) : (
                              <><CopyIcon size={13} /> Copy details</>
                            )}
                          </button>
                        </div>
                      </div>
                      {selectedDeploy.logTail ? (
                        <pre className={`mt-4 ${LOG}`}>{selectedDeploy.logTail}</pre>
                      ) : (
                        <p className="mt-4 text-sm text-slate-400">No captured output for this deploy.</p>
                      )}
                    </div>
                  ) : selectedDeploy?.logTail ? (
                    <div className="h-full overflow-auto p-5">
                      <pre className={LOG}>{selectedDeploy.logTail}</pre>
                    </div>
                  ) : (
                    <PaneNote>No captured output for this deploy.</PaneNote>
                  )
                ) : selectedTasks.length > 0 ? (
                  <div className="h-full overflow-y-auto p-5">
                    <div className="rounded-xl border border-slate-700/70 bg-slate-800/50">
                      <div className="border-b border-slate-700/70 px-5 py-3 text-[15px] font-semibold text-slate-100">
                        {selectedDeploy.outcome === 'running'
                            ? <span className="text-sky-300">Currently deploying</span>
                            : 'Shipped'}
                      </div>
                      <ul className="divide-y divide-slate-700/60">
                        {selectedTasks.map((t) => (
                          <li key={t.canonicalTaskId} className="flex items-start gap-2.5 px-5 py-3 text-sm text-slate-200">
                            <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-emerald-300/80" aria-hidden />
                            <span className="min-w-0 break-words">{t.title}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  </div>
                ) : (
                  <PaneNote>
                    {selectedDeploy.outcome === 'running'
                        ? 'No tickets are staged for this deploy.'
                        : selectedDeploy?.outcome === 'success'
                          ? 'No tickets were merged in this deploy.'
                          : 'Tickets merged in this deploy will be listed here once it succeeds.'}
                  </PaneNote>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
