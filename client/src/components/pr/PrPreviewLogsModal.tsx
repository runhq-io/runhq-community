import React, { useState } from 'react';
import { X, Terminal as TerminalIcon, Loader2, AlertTriangle, CheckCircle2 } from 'lucide-react';
import type { PrPreviewStatePayload } from '@runhq/server-protocol';
import TerminalViewport from '../TerminalViewport';

interface PrPreviewLogsModalProps {
  branch: string;
  status: PrPreviewStatePayload['status'];
  /** Live PTY sessions running the start commands — rendered as terminals. */
  sessionIds: string[];
  /** Setup-phase output, the only signal before/instead of a live session. */
  logTail: string | null;
  onClose: () => void;
}

const STATUS_LABEL: Record<PrPreviewStatePayload['status'], string> = {
  preparing: 'Preparing',
  starting: 'Starting',
  ready: 'Ready',
  failed: 'Failed',
  stopped: 'Stopped',
};

/**
 * Live logs/terminal viewer for the workspace's PR preview.
 *
 * The PR preview runs its start command(s) in real server-owned PTY sessions
 * (see PrPreviewService) — the same session abstraction the Preview tab uses,
 * except those sessions live on the ephemeral PR-branch worktree's job channel,
 * so the Preview tab never lists them. This modal renders {@link TerminalViewport}
 * directly against each session id from the preview state payload, giving the
 * same live, scrollback-buffered terminal anywhere the PR preview button appears
 * (Pull Requests tab + JobView). Before a session exists (setup phase / setup
 * failure) it falls back to the captured `logTail`.
 */
export const PrPreviewLogsModal: React.FC<PrPreviewLogsModalProps> = ({
  branch,
  status,
  sessionIds,
  logTail,
  onClose,
}) => {
  const [active, setActive] = useState(0);
  const activeIndex = Math.min(active, Math.max(sessionIds.length - 1, 0));

  const StatusChip = (): React.ReactElement => {
    const base = 'inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs';
    if (status === 'preparing' || status === 'starting') {
      return (
        <span className={`${base} bg-blue-500/10 text-blue-300`}>
          <Loader2 className="h-3 w-3 animate-spin" />
          {STATUS_LABEL[status]}
        </span>
      );
    }
    if (status === 'ready') {
      return (
        <span className={`${base} bg-emerald-500/10 text-emerald-300`}>
          <CheckCircle2 className="h-3 w-3" />
          {STATUS_LABEL[status]}
        </span>
      );
    }
    if (status === 'failed') {
      return (
        <span className={`${base} bg-red-500/10 text-red-300`}>
          <AlertTriangle className="h-3 w-3" />
          {STATUS_LABEL[status]}
        </span>
      );
    }
    return <span className={`${base} bg-slate-700/60 text-slate-300`}>{STATUS_LABEL[status]}</span>;
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* Backdrop */}
      <div className="absolute inset-0 bg-black/70 backdrop-blur-sm" onClick={onClose} />

      {/* Modal */}
      <div
        role="dialog"
        aria-label="PR preview logs"
        className="relative flex h-[80vh] w-[90vw] max-w-5xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-xl"
      >
        {/* Header */}
        <div className="flex items-center gap-2 border-b border-slate-700 bg-slate-800 px-4 py-3">
          <TerminalIcon className="h-4 w-4 text-slate-400" />
          <span className="text-sm font-medium text-white">PR preview logs</span>
          <span className="truncate font-mono text-xs text-slate-400" title={branch}>
            {branch}
          </span>
          <StatusChip />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close logs"
            className="ml-auto rounded p-1.5 transition-colors hover:bg-slate-700"
          >
            <X className="h-5 w-5 text-slate-400" />
          </button>
        </div>

        {/* Session tabs (only when the preview runs more than one start command) */}
        {sessionIds.length > 1 && (
          <div className="flex items-center gap-1 border-b border-slate-700 bg-slate-800/60 px-3 py-2">
            {sessionIds.map((id, i) => (
              <button
                key={id}
                type="button"
                onClick={() => setActive(i)}
                className={`rounded-md px-3 py-1 text-xs transition-colors ${
                  i === activeIndex
                    ? 'bg-slate-700 text-white'
                    : 'text-slate-400 hover:bg-slate-700/50 hover:text-slate-200'
                }`}
              >
                Terminal {i + 1}
              </button>
            ))}
          </div>
        )}

        {/* Body */}
        <div className="min-h-0 flex-1">
          {sessionIds.length > 0 ? (
            // Keep every session mounted (display toggle) so its scrollback and
            // live subscription survive tab switches, mirroring the Preview tab.
            sessionIds.map((id, i) => (
              <div
                key={id}
                className="h-full"
                style={{ display: i === activeIndex ? 'block' : 'none' }}
              >
                <TerminalViewport terminalId={id} isActive={i === activeIndex} />
              </div>
            ))
          ) : logTail ? (
            <pre className="h-full overflow-auto whitespace-pre-wrap p-4 font-mono text-xs text-slate-300">
              {logTail}
            </pre>
          ) : (
            <div className="flex h-full items-center justify-center px-6 text-center text-sm text-slate-500">
              {status === 'preparing' || status === 'starting'
                ? 'Preparing the PR worktree — the start command’s terminal will appear here once it launches.'
                : 'No preview output yet.'}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

export default PrPreviewLogsModal;
