import React from 'react';
import { X } from 'lucide-react';
import TerminalViewport from '../TerminalViewport';
import { TerminalToolIcon } from '../icons/TerminalToolIcon';

/**
 * Live terminal for a PR audit that is currently running on a coder CLI.
 *
 * When the audit engine is `claude` or `codex`, the review is carried out by
 * the CLI in a real server-owned PTY session (see the server's
 * `terminalCoderRun.ts`). That session belongs to a synthetic `pr-audit:<project>`
 * channel, so it is never listed as a tab anywhere — this modal renders
 * {@link TerminalViewport} straight against the session id the audit carries,
 * the same approach {@link PrPreviewLogsModal} uses for preview sessions. The
 * result is that every place the audit badge appears (Pull Requests tab, job
 * header, task panel) can show the review as it happens with no tab plumbing.
 *
 * The session is destroyed the moment the CLI exits, which is also the moment
 * the audit stops being 'running' — so this is only ever opened from a running
 * audit, and the badge that opened it becomes a verdict underneath.
 */
export const PrAuditTerminalModal: React.FC<{
  prNumber: number;
  sessionId: string;
  /** Which CLI is doing the review, from the audit's `model` stamp. Header only. */
  engineLabel?: string | null;
  onClose: () => void;
}> = ({ prNumber, sessionId, engineLabel, onClose }) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
    <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />

    <div
      role="dialog"
      aria-label={`Audit terminal for pull request #${prNumber}`}
      className="relative flex h-[80vh] w-[90vw] max-w-5xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-xl"
    >
      <div className="flex items-center gap-2 border-b border-slate-700 bg-slate-800 px-4 py-3">
        <TerminalToolIcon className="h-4 w-4 text-slate-400" />
        <span className="text-sm font-medium text-white">Audit terminal</span>
        <span className="font-mono text-xs text-slate-400">PR #{prNumber}</span>
        {engineLabel && (
          <span className="truncate rounded bg-slate-700/60 px-2 py-0.5 font-mono text-xs text-slate-300" title={engineLabel}>
            {engineLabel}
          </span>
        )}
        <button
          type="button"
          onClick={onClose}
          aria-label="Close audit terminal"
          className="ml-auto rounded p-1.5 transition-colors hover:bg-slate-700"
        >
          <X className="h-5 w-5 text-slate-400" />
        </button>
      </div>

      <div className="min-h-0 flex-1">
        <TerminalViewport terminalId={sessionId} isActive />
      </div>

      <p className="border-t border-slate-700 bg-slate-800/60 px-4 py-2 text-xs text-slate-500">
        The reviewer reads the pull request’s diff only — it never touches your working tree. This
        terminal closes itself when the review finishes.
      </p>
    </div>
  </div>
);

export default PrAuditTerminalModal;
