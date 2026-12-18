import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Clock, Loader, RefreshCw } from 'lucide-react';
import type { BaseBranchSyncResult } from '@runhq/server-protocol';
import { baseSyncNote, baseSyncFailureTitle } from '@runhq/ui';
import { InstantTooltip } from '../InstantTooltip';
import { useBaseBranchSyncStore, standingAlertIn, deferredSyncIn, type BaseSyncScope } from '../../stores/baseBranchSyncStore';

// The outcome classification and the human-facing note live in `@runhq/ui`
// (`git/baseSync.ts`) so the phone's PR screen says exactly what this does.
// Re-exported: `BaseBranchSyncAlert` and the tests import the note from here.
export { baseSyncNote };

/**
 * Center-screen "your checkout still needs a pull" modal. Exported so the
 * push-driven alert (`BaseBranchSyncAlert`) can raise the exact same one — a
 * base that moved without a UI merge is the same problem for the user, just
 * with a different first line.
 */
export const BaseSyncModal: React.FC<{
  sync: BaseBranchSyncResult;
  detail: string;
  onClose: () => void;
  /** Headline. Defaults to the UI-merge wording. */
  title?: string;
  /** When provided, the modal offers a one-click "Sync in a job" action that
   *  dispatches a coder to reconcile the local base branch with origin. */
  onResolveInJob?: () => void;
  /** Name of the job that action hands the work order to, when it is known.
   *  Said out loud: a one-click action that starts work somewhere the user
   *  can't see is a surprise, and was reported as one. */
  targetJob?: string | null;
  resolving?: boolean;
  resolveError?: string | null;
}> = ({ sync, detail, onClose, title, onResolveInJob, targetJob, resolving, resolveError }) => {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  return createPortal(
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/60 p-4"
      role="dialog"
      aria-modal="true"
      onClick={onClose}
    >
      <div
        className="w-full max-w-md rounded-lg border border-slate-700 bg-slate-800 shadow-2xl p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-amber-500/15">
            <AlertTriangle className="h-4 w-4 text-amber-400" />
          </span>
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-slate-100">
              {title ?? baseSyncFailureTitle(sync.baseBranch)}
            </h3>
            <p className="mt-1.5 text-[13px] leading-relaxed text-slate-300">{detail}</p>
            {onResolveInJob && (
              <p className="mt-2 text-[13px] leading-relaxed text-slate-400">
                {targetJob
                  ? `The coder in “${targetJob}” can fetch, rebase, and push it for you — or do it by hand.`
                  : 'Start a job to fetch, rebase, and push it for you — or do it by hand.'}
              </p>
            )}
            {resolveError && (
              <p className="mt-2 text-[13px] leading-relaxed text-amber-300">{resolveError}</p>
            )}
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded bg-slate-700 px-3 py-1.5 text-xs font-medium text-slate-100 hover:bg-slate-600 transition-colors"
          >
            Got it
          </button>
          {onResolveInJob && (
            <button
              type="button"
              onClick={onResolveInJob}
              disabled={resolving}
              className="inline-flex items-center gap-1.5 rounded bg-amber-500/90 px-3 py-1.5 text-xs font-medium text-slate-900 hover:bg-amber-400 transition-colors disabled:opacity-60 disabled:cursor-default"
            >
              {resolving ? <Loader className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              {resolving ? 'Starting job…' : 'Sync in a job'}
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
};

/**
 * The project's standing "local base wasn't updated" as a compact header chip
 * (full detail on hover). Reads the ONE store every arrival feeds — the merge
 * button's response, the workspace's broadcast, the read on connect — so it
 * survives a tab switch and a reload, and goes away only when the workspace
 * says the base is current again. `scope` says which failure the surface
 * speaks for: a job's or PR's header shows only the one its own merge left
 * (see {@link BaseSyncScope}); the Git tab shows the project's, whatever moved
 * the base. Clicking it re-raises the modal ({@link BaseBranchSyncAlert}),
 * which carries the "Sync in a job" action. Renders nothing otherwise.
 */
export const BaseSyncChip: React.FC<{ projectId: string | null | undefined; scope: BaseSyncScope }> = ({ projectId, scope }) => {
  const alert = useBaseBranchSyncStore((s) => (projectId ? standingAlertIn(s, projectId, scope) : null));
  const deferred = useBaseBranchSyncStore((s) => (projectId ? deferredSyncIn(s, projectId, scope) : null));
  const raise = useBaseBranchSyncStore((s) => s.raise);
  if (!projectId) return null;
  if (!alert && deferred) {
    // Not a problem, a wait: the merge is applied to the local checkout the
    // moment the deploy running in it finishes (DeferredBaseSyncs).
    const note = baseSyncNote(deferred.sync);
    return (
      <InstantTooltip label={note ?? ''}>
        <span className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-sky-300 bg-sky-500/10" role="status">
          <Clock className="h-3 w-3 shrink-0" aria-hidden />
          <span>Local {deferred.sync.baseBranch} updates after the deploy</span>
        </span>
      </InstantTooltip>
    );
  }
  if (!alert) return null;
  const detail = baseSyncNote(alert.sync);
  if (!detail) return null;
  return (
    <InstantTooltip label={detail}>
      <button
        type="button"
        onClick={() => raise(projectId)}
        className="inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-amber-300 bg-amber-500/10 hover:bg-amber-500/20 transition-colors cursor-pointer"
      >
        <AlertTriangle className="h-3 w-3 shrink-0" />
        <span>Local {alert.sync.baseBranch} not updated</span>
      </button>
    </InstantTooltip>
  );
};
