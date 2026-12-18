/**
 * SwitchCoderModal — confirm a job's coder switch (Claude Code ⇄ Codex), and run it.
 *
 * Reached from the coder chip in the Formatted view's composer. See
 * POST /jobs/:id/coder for what a switch does.
 */
import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { EditorButton } from './users/crmControls';
import { CODER_KIND_LABEL } from '@runhq/server-protocol';
import { useJobStore } from '@runhq/ui';

/**
 * Confirm a coder switch, and run it.
 *
 * What the person is agreeing to is spelled out, because it is easy to
 * misread as "hand the conversation over": the running coder is stopped, and
 * the other one starts on the task in the same worktree WITHOUT the first
 * one's conversation (each CLI's transcript is its own). The server's
 * refusal (the target CLI not signed in, a run in flight) is shown here, in
 * the dialog that asked, rather than lost behind a closed menu.
 */
export const SwitchCoderModal: React.FC<{
  jobId: string;
  from: 'claude' | 'codex';
  to: 'claude' | 'codex';
  /**
   * Whether the server will set the new coder to work as part of the switch
   * (the job's coder is, or should be, at work). A finished or queued job is
   * switched without a start. Read from the same status set the server uses,
   * so the dialog promises exactly what will happen.
   */
  willStart: boolean;
  onClose: () => void;
}> = ({ jobId, from, to, willStart, onClose }) => {
  const switchJobCoder = useJobStore((s) => s.switchJobCoder);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The switch went through but nothing started (the server said so): the
  // dialog says that instead of closing as if the coder were at work.
  const [notStarted, setNotStarted] = useState(false);
  const fromLabel = CODER_KIND_LABEL[from];
  const toLabel = CODER_KIND_LABEL[to];

  const confirm = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const outcome = await switchJobCoder(jobId, to);
    if ('error' in outcome) {
      setError(outcome.error);
      setBusy(false);
      return;
    }
    if (willStart && !outcome.started) {
      setNotStarted(true);
      setBusy(false);
      return;
    }
    onClose();
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/60"
      onClick={busy ? undefined : onClose}
      // Escape cancels. Enter is NOT handled here: it would fire the switch
      // from a focused Cancel button too. The confirm button has focus, so
      // Enter activates it — and nothing else.
      onKeyDown={(e) => { if (e.key === 'Escape' && !busy) onClose(); }}
    >
      <div
        role="dialog"
        aria-labelledby="switch-coder-title"
        data-testid="switch-coder-dialog"
        aria-modal="true"
        className="bg-slate-800 rounded-xl border border-slate-700 shadow-xl p-5 max-w-sm w-full mx-4"
        onClick={(e) => e.stopPropagation()}
      >
        {notStarted ? (
          <>
            <h3 id="switch-coder-title" className="text-[15px] font-semibold text-slate-100 mb-1">Switched to {toLabel}</h3>
            <p className="text-[13px] text-slate-400 mb-5" role="status">
              {toLabel} is not running yet. It starts on this job the next time it is run or messaged.
            </p>
            <div className="flex gap-2 justify-end">
              <EditorButton primary autoFocus onClick={onClose}>
                Done
              </EditorButton>
            </div>
          </>
        ) : (
          <>
            <h3 id="switch-coder-title" className="text-[15px] font-semibold text-slate-100 mb-1">Switch this job to {toLabel}?</h3>
            <p className="text-[13px] text-slate-300 mb-2">
              {fromLabel} will be stopped. {willStart
                ? `${toLabel} starts on the task in the same worktree, on the same branch.`
                : `${toLabel} takes over the next time this job is run or messaged, in the same worktree.`}
            </p>
            <p className="text-xs text-slate-400 mb-5">
              {toLabel} cannot read {fromLabel}&apos;s conversation; it works from the task and the code as they stand.
              The job&apos;s coder launch command is reset to {toLabel}&apos;s default.
            </p>
            {error && (
              <p role="alert" className="text-rose-300 text-xs mb-4 rounded-lg bg-rose-900/40 px-2.5 py-2">
                {error}
              </p>
            )}
            <div className="flex gap-2 justify-end">
              <EditorButton onClick={onClose} disabled={busy}>
                Cancel
              </EditorButton>
              <EditorButton primary autoFocus busy={busy} onClick={() => void confirm()} disabled={busy}>
                {busy ? 'Switching…' : `Switch to ${toLabel}`}
              </EditorButton>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
};

