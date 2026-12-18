import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { registerStatusRegressionConfirmer, type StatusRegressionRequest } from '@runhq/ui';
import { pushEscape, popEscape } from './TodoModalShell';

/**
 * "You're about to discard a shipping record — are you sure?" confirmation.
 *
 * A task's later statuses (`merged`, `deployed:<env>`) are facts the system
 * OBSERVED: GitHub reported the PR merged, deploy run N succeeded. Moving a task
 * back below `merged` throws that away, and nothing restores it — the next
 * deploy's promotion sweep only picks up tasks already at or past `merged`, and
 * its merged-branch safety net only scans commits inside that deploy's own
 * range. A shipped ticket knocked down to "Done" therefore reads "Done" forever
 * while its code is live in production. A single click on "Done" in the
 * task-list status menu is enough to get there.
 *
 * The move stays available — a user may genuinely decide a shipped task is only
 * "Done" after all — so this asks rather than blocks, and names the specific
 * status being discarded instead of a generic "are you sure?".
 *
 * Mounted ONCE (in Layout). It registers itself as the store's confirmer, so
 * every status picker on every surface — task rows, detail panel, job header,
 * sidebar menus, kanban drag — is covered without each one knowing about it.
 */
export const StatusRegressionPrompt: React.FC = () => {
  const [pending, setPending] = useState<
    { request: StatusRegressionRequest; resolve: (confirmed: boolean) => void } | null
  >(null);

  useEffect(() => {
    registerStatusRegressionConfirmer(
      (request) => new Promise<boolean>((resolve) => setPending({ request, resolve })),
    );
  }, []);

  const answer = useCallback((confirmed: boolean) => {
    setPending((current) => {
      current?.resolve(confirmed);
      return null;
    });
  }, []);

  const cancel = useCallback(() => answer(false), [answer]);

  useEffect(() => {
    if (!pending) return;
    pushEscape(cancel);
    return () => popEscape(cancel);
  }, [pending, cancel]);

  if (!pending) return null;
  const { fromLabel, toLabel, title } = pending.request;

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-center justify-center">
      <div className="absolute inset-0 bg-black/70" onClick={cancel} aria-label="Cancel" />
      <div
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="status-regression-title"
        className="relative bg-slate-800 rounded-xl border border-slate-700 shadow-xl p-6 max-w-md w-full mx-4"
      >
        <h3 id="status-regression-title" className="text-white font-semibold text-sm mb-2">
          Move this task back to {toLabel}?
        </h3>
        <p className="text-slate-400 text-sm mb-2">
          <span className="text-slate-200">{title}</span> is currently{' '}
          <span className="text-cyan-400">{fromLabel}</span> — a record that this work actually shipped.
        </p>
        <p className="text-slate-400 text-sm mb-5">
          Setting it to {toLabel} discards that record permanently. No future deploy will restore it, even
          though the code stays live.
        </p>
        <div className="flex gap-2 justify-end">
          <button
            autoFocus
            onClick={cancel}
            className="px-3 py-1.5 text-sm text-slate-200 hover:text-white bg-slate-700 hover:bg-slate-600 rounded transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            Keep {fromLabel}
          </button>
          <button
            onClick={() => answer(true)}
            className="px-3 py-1.5 text-sm font-medium bg-red-300 hover:bg-red-200 text-slate-950 rounded transition-colors focus:outline-none focus:ring-2 focus:ring-red-500"
          >
            Set to {toLabel}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
};

export default StatusRegressionPrompt;
