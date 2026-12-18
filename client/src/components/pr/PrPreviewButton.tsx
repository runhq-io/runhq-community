import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, Play, ExternalLink, Square, AlertTriangle, Settings, Terminal as TerminalIcon, Bell, BellRing } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useAppStore, useProjectStore, useConnectionStore, useJobStore, useTabStore } from '@runhq/ui';
import { startPrPreview, stopPrPreview, fetchPrPreviewWatch, watchPrPreview, unwatchPrPreview } from '../../api/prPreviewApi';
import { GithubApiError } from '../../api/githubApi';
import { usePrPreviewSlot } from '../../hooks/usePrPreviewSlot';
import { PrPreviewLogsModal } from './PrPreviewLogsModal';
import { withPreviewUrl } from '../../utils/proxyUrl';
import { timeAgo } from '../notifications/timeAgo';

/**
 * Start/open/stop control for the workspace's single PR preview, scoped to one
 * PR branch. Mounted in the Pull Requests tab's PR detail header (GitView's
 * `renderPrActions`), and — via {@link JobPreviewControl} — in both the job
 * header (JobView) and the task detail panel (TodoDetailPanel / the View Task
 * modal). Those last two are UNKEYED, so selecting another job (or another task)
 * re-renders this same instance with new props rather than remounting it. Hence
 * the rebinding reset and generation guard below.
 *
 * The server runs at most one PR preview, and the workspace is team-shared, so
 * starting here takes the slot from whichever worktree holds it. That is still
 * one click — but the button names the branch it would replace beforehand, and
 * names the branch that replaced this one afterwards, so a teammate's preview
 * never disappears without explanation. The slot is read from
 * `usePrPreviewSlot`, which tracks it WORKSPACE-wide: the single slot spans
 * every project on the server, so another project's preview is just as much a
 * takeover as another branch's.
 */
/** Identity of one preview. Branch alone aliases across projects. */
interface SlotRef {
  projectId: string;
  branch: string;
}

/** Same preview? `null` means "the slot was empty", which is itself a state. */
function sameSlot(a: SlotRef | null, b: SlotRef | null): boolean {
  if (a === null || b === null) return a === b;
  return a.projectId === b.projectId && a.branch === b.branch;
}

export const PrPreviewButton: React.FC<{
  projectId: string;
  branch: string;
  /**
   * The caller's own job, when this control sits in a job header / task panel.
   * A "notify me when free" watch records it so the eventual notification
   * deep-links back HERE — the place the user wanted to preview from — rather
   * than to the occupant that was in the way. Null in the Pull Requests tab.
   */
  jobId?: string | null;
}> = ({ projectId, branch, jobId = null }) => {
  const navigate = useNavigate();
  const slot = usePrPreviewSlot(projectId);
  // Destructured because `slot` is a fresh object every render; the two
  // callbacks are stable, so depending on them keeps handleStart/handleStop
  // memoized instead of re-created on every parent render.
  const { apply: applySlot, clearIfCurrent: clearSlot, liveSeq } = slot;
  // Ownership is (projectId, branch), never branch alone: the slot is
  // workspace-wide and branch names collide across projects, so matching on
  // branch would let another project's `main` masquerade as this one's.
  const isMine = !!slot.active && slot.active.projectId === projectId && slot.active.branch === branch;
  // State for THIS branch — null when the slot is free or held by someone else.
  const state = isMine ? slot.active : null;
  // The slot is held by a different worktree — possibly in another project on
  // the same workspace. Starting here replaces it either way.
  const heldByOther = !isMine && slot.active ? slot.active.branch : null;
  // Slot mode: this project's MAIN checkout can hold the slot. It has no branch,
  // so the heldByOther path above never fires for it — and it is the case that
  // most needs saying, because main is what a public preview URL serves.
  const heldByMainHere =
    !isMine && slot.active?.occupantKind === 'main' && slot.active.projectId === projectId;
  // This branch's preview was taken over — explains why it silently vanished.
  const replacedBy =
    slot.displaced && slot.displaced.projectId === projectId && slot.displaced.branch === branch
      ? slot.displaced.by
      : null;

  // A cross-project occupant must be named. "replaces main" is ambiguous the
  // moment two projects on this workspace both have a `main` — which is the
  // common case, not an exotic one — and the whole point of the notice is to
  // tell you exactly which worktree your click would displace.
  const projects = useProjectStore((s) => s.projects);
  const serverId = useConnectionStore((s) => s.serverId);
  const foreignProjectId =
    heldByOther && slot.active && slot.active.projectId !== projectId ? slot.active.projectId : null;
  // The displacing branch's project, for the same reason. `byProjectId` is null
  // on payloads from a server that predates it, in which case we cannot claim
  // to know and say nothing rather than guess.
  const foreignDisplacerId =
    replacedBy && slot.displaced?.byProjectId && slot.displaced.byProjectId !== projectId
      ? slot.displaced.byProjectId
      : null;
  // Fall back to a generic phrase rather than a raw id: the id is meaningless
  // to a reader, whereas "another project" is at least true and legible.
  const nameFor = (id: string | null): string | null =>
    id ? projects.get(id)?.name ?? 'another project' : null;
  const foreignProjectName = nameFor(foreignProjectId);
  const foreignDisplacerName = nameFor(foreignDisplacerId);

  // WHO holds the slot, and how fresh their preview is. Only meaningful for a
  // worktree occupant — main is the project's resting state, not a person's.
  // Null on payloads from a server that predates attribution; every render
  // site below treats null as "unknown" and simply says less.
  const occupantOwnerName =
    !isMine && slot.active && slot.active.occupantKind !== 'main'
      ? slot.active.startedByName ?? null
      : null;
  const occupantSince =
    !isMine && slot.active && slot.active.occupantKind !== 'main'
      ? slot.active.startedAt ?? null
      : null;
  /** "Started by Ada 40m ago." — appended to hover titles when known. */
  const occupantAttribution = occupantOwnerName
    ? ` Started by ${occupantOwnerName}${occupantSince ? ` ${timeAgo(new Date(occupantSince).toISOString())}` : ''}.`
    : '';

  // Human titles for the jobs behind the slot. A branch id like
  // ticket-e0000053 is illegible at a glance; the job's name (its ticket
  // title) is what a teammate recognises. The store may not hold a
  // cross-project job — the branch stays as the fallback and always lives on
  // in the tooltip for exact identification.
  const jobs = useJobStore((s: { jobs: Map<string, { id: string; name?: string | null; gitBranch?: string | null }> }) => s.jobs);
  const jobTitleById = (id: string | null): string | null =>
    (id ? jobs.get(id)?.name : null) ?? null;
  const jobTitleByBranch = (b: string | null): string | null => {
    if (!b) return null;
    for (const j of jobs.values()) if (j.gitBranch === b) return j.name ?? null;
    return null;
  };

  // Identity of whoever currently holds the slot, memoized so it is a stable
  // useCallback dependency while the slot itself has not changed.
  const activeProjectId = slot.active?.projectId ?? null;
  const activeBranch = slot.active?.branch ?? null;
  // The occupant's OWN job — what makes "replaces ticket-xyz" clickable. Both
  // notes below describe the current occupant (the one you would displace, or
  // the one that displaced you), so its jobId is the right target either way.
  // Built inline rather than via buildTabPath: that helper reads TOOLS from
  // @runhq/ui, and four unrelated suites mock that module without it. The
  // segment is TOOLS.jobs.segment === 'jobs'.
  const occupantJobId = slot.active?.jobId ?? null;
  const occupantProjectId = slot.active?.projectId ?? null;
  const occupantHref =
    serverId && occupantJobId && occupantProjectId
      ? `/server/${serverId}/project/${occupantProjectId}/jobs/${occupantJobId}`
      : null;

  /**
   * Route to the occupant's job INSIDE the SPA (a raw anchor reloads the
   * whole app); modified clicks keep native new-tab/copy-link semantics.
   * Shared by the occupant pill and the modal's clickable ticket title.
   */
  const goToOccupant = (e: React.MouseEvent): void => {
    e.stopPropagation();
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    e.preventDefault();
    setShowReplaceConfirm(false);
    if (occupantProjectId) useTabStore.getState().selectTab(occupantProjectId, 'jobs');
    if (occupantHref) navigate(occupantHref);
  };

  const occupant = React.useMemo<SlotRef | null>(
    () => (activeProjectId && activeBranch ? { projectId: activeProjectId, branch: activeBranch } : null),
    [activeProjectId, activeBranch],
  );

  const [busy, setBusy] = useState(false);
  // Replacing a RUNNING preview asks first — in a proper modal that names the
  // occupant, their ticket, and the consequence, with explicit Cancel/Replace
  // actions. Closed whenever the occupant changes (the question on screen
  // would no longer be about the thing it asks to replace).
  const [showReplaceConfirm, setShowReplaceConfirm] = useState(false);
  const [showLogs, setShowLogs] = useState(false);
  // WHO is waiting — opened from the 'N waiting' chip, or automatically when
  // a preview_waiting notification deep-links here with ?waiting=1.
  const [showWaitList, setShowWaitList] = useState(false);
  useEffect(() => {
    if (!isMine) return;
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get('waiting') === '1') {
        url.searchParams.delete('waiting');
        window.history.replaceState(null, '', url.toString());
        setShowWaitList(true);
      }
    } catch { /* leave the URL alone */ }
  }, [isMine]);
  const [actionError, setActionError] = useState<string | null>(null);
  // Server-supplied failure code (e.g. 'no_start_command') — drives whether we
  // offer a "Configure" affordance instead of a bare retry.
  const [errorCode, setErrorCode] = useState<string | null>(null);
  // A refused Stop describes a MOMENT: "X held the slot when you clicked".
  // Stored as the slot snapshot it referred to, not a boolean — a boolean has no
  // way to know when it stopped being true, so the message outlived the
  // situation (e.g. the new occupant stopped on their own and the banner still
  // claimed the click had done nothing). The banner below is derived from
  // whether this snapshot is STILL the slot, so it self-invalidates.
  const [refusedFor, setRefusedFor] = useState<SlotRef | null | undefined>(undefined);
  // Monotonic generation. Bumped whenever the control rebinds to another
  // (project, branch) AND whenever an action is issued, so every async result is
  // checked against the generation that requested it. An identity comparison
  // alone would not survive A → B → A: the revisit restores the same identity,
  // so a request still in flight from the first visit would be taken as current.
  const genRef = useRef(0);

  // Rebinding reset. This control is mounted unkeyed in the job header, so
  // selecting another job re-renders this same instance with new props.
  //
  // The preview state itself no longer needs clearing here: it is derived from
  // the shared slot against the CURRENT (projectId, branch) props, so a new
  // binding can never keep showing — or let you stop — the previous job's
  // preview. What does still need resetting is this instance's own UI, plus
  // the generation that invalidates work issued by the previous binding.
  useEffect(() => {
    genRef.current++; // outstanding work for the previous binding is now stale
    setShowLogs(false);
    setActionError(null);
    setErrorCode(null);
    setShowReplaceConfirm(false);
    setRefusedFor(undefined);
    // A start/stop still in flight for the PREVIOUS identity must not leave this
    // one disabled — its handler is guarded and will no longer clear this flag.
    setBusy(false);
  }, [projectId, branch]);

  // Both handlers can outlive the binding that issued them (the job header
  // re-renders this same instance for a different branch, and may come back). A
  // response from a superseded generation must not paint another branch's
  // preview — or its error — here, and must not clear a `busy` flag it no longer
  // owns, which would falsely re-enable the control while a newer request runs.
  const handleStart = useCallback(async () => {
    const gen = ++genRef.current;
    setBusy(true); setActionError(null); setErrorCode(null); setRefusedFor(undefined);
    try {
      // The websocket normally delivers this transition too, but fold the REST
      // response in directly: REST can succeed while the socket is
      // reconnecting, and dropping the response would leave the control saying
      // "Preview" after a start that actually worked.
      const since = liveSeq();
      const s = await startPrPreview(projectId, branch);
      // Two independent staleness questions, both of which must be answered:
      // `genRef` — is this control still bound to the branch that asked?
      // `since`  — did a newer websocket event for this slot already land?
      if (genRef.current !== gen) return;
      if (s) applySlot(s, since);
    } catch (err) {
      if (genRef.current !== gen) return;
      setActionError(err instanceof Error ? err.message : 'Failed to start preview');
      setErrorCode(err instanceof GithubApiError ? err.code ?? null : null);
    } finally {
      if (genRef.current === gen) setBusy(false);
    }
  }, [projectId, branch, applySlot, liveSeq]);

  const handleStop = useCallback(async (force = false) => {
    const gen = ++genRef.current;
    setBusy(true);
    if (force) setRefusedFor(undefined);
    // WHICH preview this click ends. A scoped stop ends our own; a force stop
    // ends the current occupant, who is by definition someone else — clearing
    // our own identity there would always be a no-op and leave the UI showing a
    // preview that is already gone. `occupant` is in this callback's deps for
    // exactly that reason: the deps are otherwise all stable, so a memoized
    // closure would capture a stale occupant.
    const target = force && occupant ? occupant : { projectId, branch };
    try {
      // Branch-scoped so the server refuses to stop a slot someone else has
      // since taken; `clearSlot` is likewise identity-based rather than
      // race-guarded, so the stop still shows on a dead socket without erasing
      // a preview that is now somebody else's. If the occupant changed again
      // between click and response, clearing the identity we aimed at simply
      // no-ops — which is the correct outcome, not a missed update.
      const res = force
        ? await stopPrPreview(projectId, branch, { force: true })
        : await stopPrPreview(projectId, branch);
      if (genRef.current !== gen) return;
      if (res && res.stopped === false) {
        // Refused: our view was behind. Adopt the slot the server reported so
        // the control immediately shows who really holds it, and record that
        // slot so the explanation below lives exactly as long as it is true.
        if (res.state) applySlot(res.state);
        else clearSlot(target.projectId, target.branch);
        setRefusedFor(
          res.state ? { projectId: res.state.projectId, branch: res.state.branch } : null,
        );
        return;
      }
      clearSlot(target.projectId, target.branch);
    } finally {
      if (genRef.current === gen) setBusy(false);
    }
  }, [projectId, branch, clearSlot, applySlot, occupant]);

  // ── "Notify me when it's free" ─────────────────────────────────────────────
  // The user's pending watch on the worktree-preview slot. USER-scoped, not
  // branch-scoped, so it deliberately survives the rebinding reset above.
  // `null` = unknown; the bell renders ONLY once the state is known, which is
  // also what keeps it off an older server whose watch endpoints 404.
  const [watching, setWatching] = useState<boolean | null>(null);
  const [watchBusy, setWatchBusy] = useState(false);
  // Never offer to watch your own preview: you started the thing you would be
  // waiting on, and the server would consume the watch without a ping anyway
  // (its freed event skips the ended preview's starter).
  const myUserId = useConnectionStore((s) => s.wsUserId);
  const occupantIsMine =
    !!myUserId && !!slot.active?.startedByUserId && slot.active.startedByUserId === myUserId;
  const wantsWatchState = heldByOther !== null && !occupantIsMine;
  // One occupancy = one epoch of watch state. The key is the occupant's
  // identity; the ref is bumped on every handover so ANY response captured
  // under a previous occupancy — a slow GET or a slow toggle POST — is
  // discarded rather than resurrecting state the server has since consumed.
  // JSON-encoded like usePrPreviewSlot's slotKey: injective without arguing
  // about which separator can never appear in a project id or ref name.
  const occupantKey = JSON.stringify([activeProjectId, activeBranch]);
  // Ordering rule for reads: only the LATEST issued GET may apply. Every
  // rerun of the fetch effect (occupant handover, forced relearn) claims a
  // new seq and resets the state to unknown, so no earlier in-flight
  // response — pre-handover or pre-mutation — can ever land.
  const watchFetchSeqRef = useRef(0);
  // Bumped to force a relearn when nothing in the effect's deps changed
  // (a toggle response from a superseded epoch — see handleToggleWatch).
  const [watchRefetchNonce, setWatchRefetchNonce] = useState(0);
  // The epoch a toggle response is judged against, readable from a handler.
  const occupantKeyRef = useRef(occupantKey);
  occupantKeyRef.current = occupantKey;
  useEffect(() => {
    if (!wantsWatchState) return;
    let alive = true;
    const seq = ++watchFetchSeqRef.current;
    // Entering a new epoch (or relearning): the cached state is unknown until
    // THIS fetch answers. A watch is one-shot and consumed server-side, so
    // state must never be carried across occupancies.
    setWatching(null);
    fetchPrPreviewWatch(projectId)
      .then((w) => {
        // `alive`/`seq`: a newer effect run supersedes this one. The
        // functional null-guard yields to a toggle that landed meanwhile —
        // a mutation response is fresher truth than this snapshot.
        if (!alive || seq !== watchFetchSeqRef.current || !w) return;
        setWatching((prev) => (prev === null ? w.watching : prev));
      })
      .catch(() => { /* endpoint missing/unreachable — the bell stays hidden */ });
    return () => { alive = false; };
  }, [wantsWatchState, projectId, occupantKey, watchRefetchNonce]);
  // The open confirmation is about ONE specific occupant; if the slot changes
  // hands meanwhile, the question in the modal is no longer true.
  useEffect(() => {
    setShowReplaceConfirm(false);
  }, [occupantKey]);

  const handleToggleWatch = useCallback(async () => {
    setWatchBusy(true);
    // A response from a superseded epoch is AMBIGUOUS, not merely stale: the
    // mutation may have executed before the handover (and been consumed by
    // it) or after (and still be live on the server). Neither the response
    // nor the epoch's refetch can be trusted over the other, so don't guess —
    // force a relearn: a fresh GET under the current epoch that supersedes
    // anything in flight. Cheap, loop-free, and always converges.
    const epoch = occupantKey;
    const applyOrRelearn = (value: boolean): void => {
      if (epoch === occupantKeyRef.current) setWatching(value);
      else setWatchRefetchNonce((n) => n + 1);
    };
    try {
      if (watching) {
        const w = await unwatchPrPreview(projectId);
        applyOrRelearn(w ? w.watching : false);
      } else {
        // `jobId` is the CALLER's job (this control's own context), never the
        // occupant's — the ping should bring the user back to where they
        // wanted to preview from, not to the preview that was in the way.
        const w = await watchPrPreview(projectId, jobId);
        // `alreadyFree` means the slot freed between render and click — no
        // watch was parked, and the live slot update will flip the UI over.
        applyOrRelearn(w ? w.watching : false);
      }
    } catch {
      // A rejected mutation is ambiguous too: the server may have applied it
      // and only the response was lost. Re-learn rather than assume the old
      // state — if the request truly never landed, the GET just re-confirms
      // what was already shown.
      setWatchRefetchNonce((n) => n + 1);
    } finally {
      setWatchBusy(false);
    }
    // occupantKey: `epoch` must be the occupancy AT CLICK TIME — a stale
    // closure after a handover would misjudge a current-epoch response as
    // superseded (safe, but a wasted relearn round-trip).
  }, [watching, projectId, jobId, occupantKey]);

  // Deep-link to Project Settings → Preview, where the per-project preview start
  // command is configured (same destination as the workspace tab editor).
  const handleConfigure = useCallback(() => {
    useProjectStore.getState().selectProject(projectId);
    useAppStore.getState().setProjectSettingsSection('tabs');
    useAppStore.getState().setCurrentPage('project-settings');
  }, [projectId]);

  const chip = 'inline-flex items-center gap-1 rounded border px-2 py-0.5 text-xs transition-colors';

  // Offered for the whole life of a preview attempt, not only once output has
  // landed. During `preparing`/`starting` there may be no PTY session and no log
  // tail yet — that is precisely when someone wants to watch it boot, and the
  // modal renders a live terminal the moment a session appears. Only the idle
  // state (`state === null`) has genuinely nothing to show, and it never renders
  // this button.
  const logsButton = state ? (
    <button type="button" onClick={() => setShowLogs(true)}
      className={`${chip} border-slate-600 bg-slate-800 text-slate-400 hover:text-slate-200`}
      title="View the PR preview's terminal output">
      <TerminalIcon className="h-3 w-3" />
      Logs
    </button>
  ) : null;

  const logsModal = showLogs && state ? (
    <PrPreviewLogsModal
      branch={branch}
      status={state.status}
      sessionIds={state.terminalSessionIds}
      logTail={state.logTail}
      onClose={() => setShowLogs(false)}
    />
  ) : null;

  if (state?.status === 'preparing' || state?.status === 'starting') {
    return (
      <span className="inline-flex items-center gap-1">
        <span className={`${chip} border-blue-500/30 bg-blue-500/10 text-blue-300`} title={`Branch ${branch}`}>
          <Loader2 className="h-3 w-3 animate-spin" />
          {state.status === 'preparing' ? 'Preparing…' : 'Starting…'}
        </span>
        {logsButton}
        <button type="button" onClick={() => void handleStop()} disabled={busy} aria-label="Stop preview"
          className={`${chip} border-slate-600 bg-slate-800 text-slate-400 hover:text-slate-200`}
          title="Stop preview">
          <Square className="h-3 w-3" />
        </button>
        {logsModal}
      </span>
    );
  }

  if (state?.status === 'ready' && state.port != null) {
    const open = (): void => {
      // `__runhq_for` marks WHICH ticket this link was opened for. If the
      // slot later serves a different ticket (or nothing), the preview page
      // itself explains that to whoever re-visits the link — bookmarks and
      // pasted URLs included — instead of silently showing someone else's app.
      const jobId = state.jobId;
      withPreviewUrl(`http://localhost:${state.port}`, (address) => {
        let url = address;
        if (jobId) {
          try {
            const u = new URL(url);
            u.searchParams.set('__runhq_for', jobId);
            url = u.toString();
          } catch { /* leave the URL as-is if it doesn't parse */ }
        }
        window.open(url, '_blank', 'noopener,noreferrer');
      });
    };
    // Teammates queued behind THIS preview. Previews never end on a timer, so
    // this is the pressure that keeps the slot moving — the owner must be
    // able to see a queue forming without waiting for a notification.
    const waiting = state.watchersCount ?? 0;
    return (
      <span className="inline-flex items-center gap-1">
        <span className={`${chip} border-emerald-500/30 bg-emerald-500/10 text-emerald-300`}
          title={`This workspace previews one worktree at a time — currently ${branch}`}>
          <span className="relative flex h-1.5 w-1.5" aria-hidden="true">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-75" />
            <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-emerald-400" />
          </span>
          Previewing
        </span>
        {waiting > 0 ? (
          <button
            type="button"
            data-testid="slot-waiting-count"
            onClick={() => setShowWaitList(true)}
            className={`${chip} border-amber-500/30 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20`}
            title={`${waiting} teammate${waiting === 1 ? '' : 's'} asked to be notified when this preview ends. Click to see who.`}
          >
            <BellRing className="h-3 w-3" />
            {waiting} waiting
          </button>
        ) : null}
        {showWaitList ? (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <div className="absolute inset-0 bg-slate-950/40" onClick={() => setShowWaitList(false)} />
            <div
              role="dialog"
              aria-label="Waiting for this preview"
              className="relative w-full max-w-sm rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-xl"
            >
              <h2 className="mb-3 text-sm font-semibold text-white">Waiting for this preview</h2>
              {(state.watchers ?? []).length > 0 ? (
                <ul className="mb-4 space-y-1.5">
                  {(state.watchers ?? []).map((w) => (
                    <li key={w.userId} className="flex items-baseline justify-between gap-3 text-sm">
                      <span className="font-medium text-slate-200 truncate">{w.name ?? 'A teammate'}</span>
                      <span className="shrink-0 text-xs text-slate-500">
                        waiting {timeAgo(new Date(w.since).toISOString()).replace(' ago', '')}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mb-4 text-sm text-slate-400">Nobody is waiting right now.</p>
              )}
              <p className="mb-4 text-xs text-slate-500">
                They get notified the moment this preview ends.
              </p>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setShowWaitList(false)}
                  className="rounded border border-slate-600 px-3 py-1.5 text-sm text-slate-300 hover:text-white hover:border-slate-500"
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        ) : null}
        <button type="button" onClick={open}
          className={`${chip} border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20`}
          title={`Open the live preview of ${branch}`}>
          <ExternalLink className="h-3 w-3" />
          <span className="hidden lg:inline">Open preview</span>
        </button>
        {logsButton}
        <button type="button" onClick={() => void handleStop()} disabled={busy} aria-label="Stop preview"
          className={`${chip} border-slate-600 bg-slate-800 text-slate-400 hover:text-slate-200`}
          title="Stop preview">
          <Square className="h-3 w-3" />
        </button>
        {logsModal}
      </span>
    );
  }

  if (state?.status === 'failed') {
    return (
      <span className="inline-flex items-center gap-1">
        <button type="button" onClick={() => void handleStart()} disabled={busy}
          className={`${chip} border-red-500/30 bg-red-500/10 text-red-300 hover:bg-red-500/20`}
          title={`${state.error ?? 'Unknown error'}${state.logTail ? `\n\n${state.logTail}` : ''} — click to retry`}>
          <AlertTriangle className="h-3 w-3" />
          Preview failed
        </button>
        {logsButton}
        {logsModal}
      </span>
    );
  }

  // The refusal explanation is only true while the slot is still what it
  // described. Deriving it (rather than holding a boolean) means it cannot
  // outlive the situation — if that occupant stops, or anyone else takes over,
  // it disappears on its own without needing a clearing site for every path.
  const stopRefused = refusedFor !== undefined && sameSlot(refusedFor, occupant);

  // No preview command configured isn't a failure to retry — it's a setup gap.
  // Offer a Configure shortcut to the settings page instead of a dead retry.
  const needsConfigure = errorCode === 'no_start_command';

  // The single-slot consequence, in the words that fit the situation. Being
  // displaced is the more specific story, so it wins over "you would replace X".
  // The slot note is a compact PILL describing the live occupant — a status
  // dot, whose it is, and the ticket's title — with the full consequence
  // sentence on hover. Branch ids only appear when no title resolves, and
  // always in the tooltip for exact identification.
  const occupantTitle = jobTitleById(occupantJobId) ?? heldByOther;
  const displacedByTitle = jobTitleByBranch(replacedBy) ?? replacedBy;
  // The occupant's actual phase. Holding the slot is not the same as serving:
  // a preview that died on boot (port conflict, start command exited) still
  // holds it with status 'failed', and one still probing its port is
  // 'starting'. Calling either "live" sent people looking for a preview that
  // wasn't there.
  const occupantPhase: 'live' | 'starting' | 'failed' =
    slot.active?.status === 'failed'
      ? 'failed'
      : slot.active?.status === 'preparing' || slot.active?.status === 'starting'
        ? 'starting'
        : 'live';
  const occupantFailure =
    occupantPhase === 'failed' && slot.active?.error ? ` It failed: ${slot.active.error}` : '';
  const slotNote = replacedBy
    ? {
        // Amber dot: something happened TO you — the occupant shown took your
        // slot. (The occupant pill content is the successor's, same as below.)
        tone: 'displaced' as const,
        who: occupantOwnerName,
        verb: 'took over with',
        verbAlone: 'Taken over by',
        what: displacedByTitle ?? 'another preview',
        title:
          `Your ${branch} preview was stopped when ${displacedByTitle}` +
          `${foreignDisplacerName ? ` in ${foreignDisplacerName}` : ''}` +
          ` took the workspace's single preview slot (branch ${replacedBy}).`,
      }
    : heldByMainHere
      ? {
          tone: occupantPhase === 'live' ? ('main' as const) : occupantPhase,
          who: null,
          verb: null,
          verbAlone: null,
          what:
            occupantPhase === 'failed'
              ? 'Main preview failed'
              : occupantPhase === 'starting'
                ? 'Main preview is starting…'
                : 'Main preview is live',
          title:
            `This project previews one thing at a time.${occupantFailure} Starting ${branch} ` +
            `${occupantPhase === 'failed' ? 'replaces' : 'stops'} the main checkout's preview and ` +
            `serves this branch on the same URL. Public access is suspended while it does — ` +
            `teammates stay signed in, anonymous visitors do not. The main preview comes back ` +
            `automatically when this one ends.`,
        }
      : heldByOther
        ? {
            tone: occupantPhase,
            who: occupantOwnerName,
            verb:
              occupantPhase === 'failed'
                ? 'has a failed preview of'
                : occupantPhase === 'starting'
                  ? 'is starting the preview of'
                  : 'started the preview of',
            verbAlone:
              occupantPhase === 'failed'
                ? 'Preview failed for'
                : occupantPhase === 'starting'
                  ? 'Starting a preview of'
                  : 'Now previewing',
            what: occupantTitle ?? heldByOther,
            title:
              `This workspace previews one worktree at a time.${occupantFailure} Starting ${branch} ` +
              `${occupantPhase === 'failed' ? 'replaces' : 'stops'} the ` +
              `preview of ${occupantTitle ?? heldByOther} (branch ${heldByOther}` +
              `${foreignProjectName ? `, in ${foreignProjectName}` : ''}).` +
              occupantAttribution +
              ((slot.active?.watchersCount ?? 0) > 0
                ? ` ${slot.active!.watchersCount} already waiting for the slot.`
                : ''),
          }
        : null;

  // Replacing a teammate's RUNNING preview is never a silent one-click: the
  // first click arms an explicit inline confirmation (auto-disarms after a
  // few seconds), the second click actually takes the slot. A free slot or
  // the main occupant (which restores itself) keeps the single click.
  const needsReplaceConfirm = heldByOther !== null;

  return (
    <span className="inline-flex items-center gap-1.5">
      <button type="button"
        onClick={() => {
          if (needsReplaceConfirm) {
            setShowReplaceConfirm(true);
            return;
          }
          void handleStart();
        }}
        disabled={busy}
        className={`${chip} ${actionError ? 'border-red-500/30 bg-red-500/10 text-red-300 hover:bg-red-500/20' : 'border-slate-600 bg-slate-800 text-slate-300 hover:text-white hover:border-slate-500'}`}
        title={actionError ?? slotNote?.title ?? `Run this PR's branch in a live preview`}>
        {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : actionError ? <AlertTriangle className="h-3 w-3" /> : <Play className="h-3 w-3" />}
        {actionError ? 'Retry preview' : 'Preview'}
      </button>
      {showReplaceConfirm ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-slate-950/40" onClick={() => setShowReplaceConfirm(false)} />
          <div
            role="dialog"
            aria-label="Replace the running preview?"
            className="relative w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-5 shadow-xl"
          >
            <h2 className="mb-2 text-sm font-semibold text-white">
              Replace the running preview?
            </h2>
            {(() => {
              const titleEl = occupantHref ? (
                <a
                  href={occupantHref}
                  onClick={goToOccupant}
                  data-testid="replace-modal-ticket"
                  className="text-slate-200 underline decoration-dotted underline-offset-2 hover:text-white"
                  title="Open that ticket's job. This does not stop the preview."
                >
                  “{slotNote?.what}”
                </a>
              ) : (
                <span className="text-slate-200">“{slotNote?.what}”</span>
              );
              return (
                <p className="text-sm text-slate-300">
                  {slotNote?.who ? (
                    <>
                      <span className="font-medium text-slate-200">{slotNote.who}</span> started the preview of{' '}
                      {titleEl}
                    </>
                  ) : (
                    <>The preview of {titleEl} is running</>
                  )}
                </p>
              );
            })()}
            {occupantSince || (slot.active?.watchersCount ?? 0) > 0 ? (
              // Metadata gets its OWN quiet line — glued to the sentence it
              // wrapped unpredictably, orphaning '· started just now'.
              <p className="mt-0.5 text-xs text-slate-500">
                {occupantSince ? timeAgo(new Date(occupantSince).toISOString()) : null}
                {occupantSince && (slot.active?.watchersCount ?? 0) > 0 ? ' · ' : ''}
                {(slot.active?.watchersCount ?? 0) > 0
                  ? `${slot.active!.watchersCount} waiting for this slot`
                  : ''}
              </p>
            ) : null}
            <p className="mt-3 mb-4 text-sm text-slate-400">
              Starting your preview stops theirs on the shared preview URL.
              {slotNote?.who ? ' They’ll be notified.' : ''}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowReplaceConfirm(false)}
                className="rounded border border-slate-600 px-3 py-1.5 text-sm text-slate-300 hover:text-white hover:border-slate-500"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="replace-confirm"
                onClick={() => {
                  setShowReplaceConfirm(false);
                  void handleStart();
                }}
                className="rounded border border-blue-500/40 bg-blue-500/15 px-3 py-1.5 text-sm font-medium text-blue-300 hover:bg-blue-500/25"
              >
                Replace preview
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {needsConfigure ? (
        <button type="button" onClick={handleConfigure}
          className={`${chip} border-blue-500/30 bg-blue-500/10 text-blue-300 hover:bg-blue-500/20`}
          title="No preview start command configured — set one up in Project Settings → Preview">
          <Settings className="h-3 w-3" />
          Configure
        </button>
      ) : actionError ? (
        <span className="max-w-[18rem] truncate text-xs text-red-300" title={actionError}>
          {actionError}
        </span>
      ) : stopRefused ? (
        // The click did nothing, and saying so is the whole point: a Stop that
        // silently no-ops reads as broken. `heldByOther` is now accurate
        // because the refusal corrected our view above.
        <span className="inline-flex items-center gap-1.5">
          <span className="max-w-[14rem] truncate text-xs text-amber-300/90">
            {heldByOther
              ? `${heldByOther}${foreignProjectName ? ` (${foreignProjectName})` : ''} has the slot now`
              : 'that preview had already stopped'}
          </span>
          {heldByOther ? (
            <button
              type="button"
              onClick={() => void handleStop(true)}
              disabled={busy}
              className={`${chip} border-slate-600 bg-slate-800 text-slate-400 hover:text-slate-200`}
              title={`Stop ${heldByOther} anyway — it is not yours, so only do this if you know it is finished with.`}
            >
              <Square className="h-3 w-3" />
              Stop it anyway
            </button>
          ) : null}
        </span>
      ) : slotNote ? (
        // The occupant PILL: status dot · owner · ticket title. Quiet by
        // design — the full consequence sentence lives on hover, and the pill
        // links to the occupant's job (a bare branch id is unfindable).
        // Hidden below `sm`: the job header is tight on phones and the same
        // wording is on the Preview button's own tooltip.
        (() => {
          const dot =
            slotNote.tone === 'displaced' || slotNote.tone === 'starting'
              ? 'bg-amber-400'
              : slotNote.tone === 'failed'
                ? 'bg-red-400'
                : 'bg-emerald-400';
          // A tiny SENTENCE, not a juxtaposition: "p2 is previewing “buggy
          // test”" says the relationship; "p2 · buggy test" made the reader
          // guess it. The ticket title is quoted so name and title can never
          // blur together.
          const inner = (
            <>
              <span className={`h-1.5 w-1.5 rounded-full ${dot} shrink-0`} aria-hidden="true" />
              {slotNote.verb === null ? (
                <span className="text-slate-300">{slotNote.what}</span>
              ) : (
                <span className="max-w-[18rem] truncate">
                  {slotNote.who ? (
                    <>
                      <span className="font-medium text-slate-200">{slotNote.who}</span>
                      <span className="text-slate-400"> {slotNote.verb} </span>
                    </>
                  ) : (
                    <span className="text-slate-400">{slotNote.verbAlone} </span>
                  )}
                  <span className="text-slate-300">“{slotNote.what}”</span>
                </span>
              )}
            </>
          );
          const pillClass =
            'hidden sm:inline-flex items-center gap-1.5 rounded-full border border-slate-600/60 ' +
            'bg-slate-800/70 pl-2 pr-2.5 py-0.5 text-xs transition-colors';
          return occupantHref ? (
            <a
              href={occupantHref}
              onClick={goToOccupant}
              data-testid="slot-note-link"
              className={`${pillClass} hover:border-slate-500`}
              title={`${slotNote.title}\n\nOpens that ticket's job. This does not stop the preview.`}
            >
              {inner}
            </a>
          ) : (
            <span data-testid="slot-note" className={pillClass} title={slotNote.title}>
              {inner}
            </span>
          );
        })()
      ) : null}
      {heldByOther && !occupantIsMine && watching !== null ? (
        // "Tell me when it's free" — the polite alternative to taking the slot.
        // Rendered when someone ELSE's worktree holds it (never over main —
        // the resting state — and never over your own preview) and only once
        // the user's watch state is actually known: an unfetched bell would
        // show a guess, and on an older server (endpoints 404) it would be a
        // dead control. The watch is user-scoped and fires once, server-side,
        // on whatever ends the current occupancy — stop, merge, or the reaper.
        <button
          type="button"
          onClick={() => void handleToggleWatch()}
          disabled={watchBusy}
          data-testid="slot-watch-toggle"
          className={`${chip} ${
            watching
              ? 'border-blue-500/30 bg-blue-500/10 text-blue-300 hover:bg-blue-500/20'
              : 'border-slate-600 bg-slate-800 text-slate-400 hover:text-slate-200'
          }`}
          title={
            watching
              ? 'You will be notified when the preview slot is free — click to cancel'
              : `Notify me when the preview slot is free${occupantOwnerName ? ` (currently ${occupantOwnerName}'s)` : ''}`
          }
        >
          {watching ? <BellRing className="h-3 w-3" /> : <Bell className="h-3 w-3" />}
          {watching ? 'Watching' : 'Notify me'}
        </button>
      ) : null}
    </span>
  );
};
