import { useState, useCallback, useEffect, useRef } from 'react';
import type { PreviewDiagnosticsReport } from '@runhq/server-protocol';
import { fetchPreviewDiagnostics, restartPreview } from '../api/previewDiagnosticsApi';

/** How often we re-check the last boot report while the card is mounted — no
 * push channel for boot progress, so polling is the only way it picks up a
 * running or just-finished boot. Matches {@link useProjectGithubHealth}'s
 * poll cadence for other settings-card live status. */
const POLL_MS = 5_000;

/** The restart endpoint only stops the current baseline cycle — it doesn't
 * wait for the next boot to start, so an immediate refetch would almost
 * always still show the old (now-stale) report. Give the pipeline a moment
 * to actually kick off a fresh boot before refetching, per the brief. */
const RESTART_REFETCH_DELAY_MS = 3_000;

/**
 * Last preview boot report for a project's diagnostics card, plus a
 * "Restart preview" action. Mirrors {@link useProjectBaseBranch}'s
 * stale-response guard: `PreviewDiagnosticsCard`'s host (the PR Preview
 * settings sub-tab) is rendered without a remounting key as the user
 * switches projects, so an in-flight fetch for the OLD project must not be
 * allowed to clobber the NEW project's state if it resolves after the
 * switch.
 */
export function usePreviewDiagnostics(projectId: string) {
  const [report, setReport] = useState<PreviewDiagnosticsReport | null>(null);
  const [restarting, setRestarting] = useState(false);
  const currentProjectIdRef = useRef(projectId);
  currentProjectIdRef.current = projectId;

  // Flipped false on unmount so an already-in-flight fetch (a poll tick, the
  // initial load, or — critically — the restart's delayed refetch, which is
  // scheduled via a bare setTimeout with no owning effect of its own — see
  // `restartTimeoutRef` below) can never call setState after the hook is
  // gone. A plain boolean ref rather than an AbortController since none of
  // these fetches support cancellation at the transport layer.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const reload = useCallback(async () => {
    const requestedFor = projectId;
    const data = await fetchPreviewDiagnostics(requestedFor).catch(() => null);
    if (!mountedRef.current) return; // unmounted while the fetch was in flight — discard
    if (requestedFor !== currentProjectIdRef.current) return; // project changed since this call was made — discard
    setReport(data);
  }, [projectId]);

  // Initial load on mount / project switch.
  useEffect(() => {
    void reload();
  }, [reload]);

  // Poll while mounted; cleared on unmount or when `reload` changes identity
  // (i.e. the project switched, so a fresh cadence starts for the new one).
  useEffect(() => {
    const id = setInterval(() => { void reload(); }, POLL_MS);
    return () => clearInterval(id);
  }, [reload]);

  // `restart()` schedules its delayed refetch via a bare `setTimeout` outside
  // any effect's own lifecycle, so — unlike the poll interval above — nothing
  // would otherwise cancel it if the card unmounts (or the project changes)
  // before the 3s delay elapses: the timer would still fire, still issue the
  // network call, and still try to setState on a gone/superseded hook. This
  // ref lets both the unmount cleanup AND a project switch cancel it
  // outright (a single cleanup effect covers both, since a cleanup runs on
  // every dependency change as well as on unmount).
  //
  // Cancelling the timer alone isn't enough on a project switch, though: this
  // hook instance is reused across projects (`PreviewDiagnosticsCard`'s host
  // renders it without a remounting key — see the class doc above), so
  // `restarting` is state that OUTLIVES the timer that was its only resetter.
  // If the project changes mid-restart, this same cleanup must also flip
  // `restarting` back to false — otherwise the new project's card renders
  // with its Restart button permanently disabled, since nothing else would
  // ever clear a flag left over from the OLD project's restart. (On a true
  // unmount this extra setState is harmless — React discards it.)
  //
  // This cleanup runs UNCONDITIONALLY (not just when a timer happens to be
  // pending): a restart POST that's still in flight — awaited, no timer
  // scheduled yet — when the project switches used to slip past the old
  // `if (restartTimeoutRef.current)` guard entirely, leaving `restarting`
  // stuck true on the new project until the POST eventually resolved and
  // scheduled a stale timer for the OLD project. See `restart()`'s own
  // `requestedFor` guard below for the other half of that fix — cancelling
  // here isn't enough by itself, since the POST is already past the point
  // where a `clearTimeout` could reach it.
  const restartTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (restartTimeoutRef.current) clearTimeout(restartTimeoutRef.current);
      restartTimeoutRef.current = null;
      setRestarting(false);
    };
  }, [projectId]);

  const restart = useCallback(async () => {
    // Captured once, up front: this is the project the click was FOR. Every
    // check below compares against this, not the live `projectId` closure
    // value, which would silently drift to whatever project the hook
    // currently tracks.
    const requestedFor = projectId;
    // A fresh restart click always supersedes any timer left over from a
    // previous restart (e.g. a rapid double-click).
    if (restartTimeoutRef.current) {
      clearTimeout(restartTimeoutRef.current);
      restartTimeoutRef.current = null;
    }
    setRestarting(true);
    try {
      await restartPreview(requestedFor);
    } catch (err) {
      // The restart POST itself failed — there's no boot to wait on, so
      // don't hold the button disabled through the full 3s delay window.
      // Re-enable immediately; only a successful POST schedules the delayed
      // refetch below (and only THAT path keeps `restarting` true until it
      // settles).
      if (mountedRef.current && currentProjectIdRef.current === requestedFor) setRestarting(false);
      throw err;
    }
    // The POST can still be in flight when the card unmounts, or the project
    // switches, before it resolves — the `[projectId]` cleanup effect above
    // only cancels a timer that's already been SCHEDULED, and at this point
    // none has been (the await above hadn't yet returned). Bail here instead:
    // no timer, no state touched, for a call that's already been superseded.
    if (!mountedRef.current || currentProjectIdRef.current !== requestedFor) return;
    restartTimeoutRef.current = setTimeout(() => {
      restartTimeoutRef.current = null;
      void reload().finally(() => { if (mountedRef.current) setRestarting(false); });
    }, RESTART_REFETCH_DELAY_MS);
  }, [projectId, reload]);

  return { report, restart, restarting };
}
