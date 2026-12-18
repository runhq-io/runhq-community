/**
 * What a background command printed — the panel a row of the background-work
 * list opens. The CLI answers `get_task_output` with the last 8 KiB the
 * command wrote (the tail the terminal's task view shows), so the panel
 * polls it while the task runs and reads it once more when the task ends.
 * Stop ends the task (`stop_task`), as the terminal's task list does.
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Loader2, Square, TerminalSquare, X } from 'lucide-react';
import { ansiPlainText, formatClaudeElapsed, renderAnsi, type ClaudeBackgroundTask } from '@runhq/ui';
import { copyTextToClipboard } from '../../lib/clipboard';
import { AnsiOutput } from './AnsiOutput';

/** How often a running task's output is read again. */
export const TASK_OUTPUT_POLL_MS = 1000;

interface TaskOutputRead {
  output: string;
  totalBytes: number;
  truncated: boolean;
}

/**
 * The task's output, read now and every {@link TASK_OUTPUT_POLL_MS} while
 * `running`; one last read when it stops running. One read in flight at a time.
 */
export function useTaskOutput(instanceId: string, taskId: string, running: boolean): { read: TaskOutputRead | null; error: string | null } {
  const [read, setRead] = useState<TaskOutputRead | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    const tick = async () => {
      const result = await window.server?.claudeCode?.taskOutput(instanceId, taskId);
      if (cancelled) return;
      if (result?.success) {
        setError(null);
        setRead({ output: result.output ?? '', totalBytes: result.totalBytes ?? 0, truncated: result.truncated === true });
      } else {
        setError(result?.error || 'The output could not be read.');
      }
      if (running) timer = window.setTimeout(tick, TASK_OUTPUT_POLL_MS);
    };
    void tick();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [instanceId, taskId, running]);
  return { read, error };
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export interface ClaudeTaskOutputPanelProps {
  instanceId: string;
  task: ClaudeBackgroundTask;
  /** Still in the CLI's list of background tasks. */
  running: boolean;
  /** This surface may stop it (not a read-only view). */
  canStop: boolean;
  onClose: () => void;
}

export const ClaudeTaskOutputPanel: React.FC<ClaudeTaskOutputPanelProps> = ({ instanceId, task, running, canStop, onClose }) => {
  const { read, error } = useTaskOutput(instanceId, task.id, running);
  const lines = useMemo(() => (read ? renderAnsi(read.output, { truncated: read.truncated }) : null), [read]);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const scrollRef = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);

  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [running]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  // Follow the end of the output, unless the reader scrolled up to read.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [lines]);

  const stop = useCallback(async () => {
    setStopping(true);
    setStopError(null);
    const result = await window.server?.claudeCode?.stopTask(instanceId, task.id);
    setStopping(false);
    if (!result?.success) setStopError(result?.error || 'Could not stop it.');
  }, [instanceId, task.id]);

  const copy = useCallback(async () => {
    if (!lines) return;
    setCopied(await copyTextToClipboard(ansiPlainText(lines)));
    window.setTimeout(() => setCopied(false), 1500);
  }, [lines]);

  return createPortal(
    <div className="fixed inset-0 z-[100] flex items-end justify-center bg-black/50 sm:items-center sm:px-4" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={`Output of ${task.description || 'background task'}`}
        data-testid="task-output-panel"
        className="flex w-full max-w-3xl flex-col max-h-[85vh] sm:max-h-[80vh] rounded-t-xl sm:rounded-xl border border-slate-700 bg-slate-900 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 border-b border-slate-700/70 px-3 py-2 min-w-0">
          <TerminalSquare className="h-4 w-4 shrink-0 text-slate-500" />
          <span className="min-w-0 truncate text-[13px] text-slate-200" title={task.description}>{task.description || 'Background task'}</span>
          <span className="shrink-0 text-[11px] tabular-nums text-slate-500">
            {running ? (task.startedAt !== null ? formatClaudeElapsed(now - task.startedAt) : 'Running') : 'Ended'}
          </span>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            <button type="button" onClick={copy} disabled={!lines} aria-label={copied ? 'Copied' : 'Copy output'} title={copied ? 'Copied' : 'Copy output'} className="rounded-md p-1.5 text-slate-400 hover:bg-slate-700/60 hover:text-slate-100 disabled:opacity-40">
              <Copy className="h-3.5 w-3.5" />
            </button>
            {running && canStop && (
              <button type="button" onClick={stop} disabled={stopping} className="flex items-center gap-1 rounded-md px-2 py-1 text-[12px] text-rose-300 hover:bg-rose-500/10 disabled:opacity-50">
                {stopping ? <Loader2 className="h-3 w-3 animate-spin" /> : <Square className="h-3 w-3" />}
                Stop
              </button>
            )}
            <button type="button" aria-label="Close" onClick={onClose} className="rounded-md p-1.5 text-slate-400 hover:bg-slate-700/60 hover:text-slate-100">
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
          className="min-h-[8rem] flex-1 overflow-y-auto overscroll-contain bg-slate-950/60 px-3 py-2"
        >
          {lines === null ? (
            error ? <p className="text-[12px] text-rose-300">{error}</p> : <Loader2 className="h-4 w-4 animate-spin text-slate-500" />
          ) : read && read.output === '' ? (
            <p className="text-[12px] text-slate-500">No output yet</p>
          ) : (
            <AnsiOutput lines={lines} />
          )}
        </div>
        {(read?.truncated || stopError || (error && lines)) && (
          <div className="flex items-center gap-2 border-t border-slate-700/70 px-3 py-1.5 text-[11px] text-slate-500">
            {read?.truncated && <span>Last 8 KB of {formatBytes(read.totalBytes)}</span>}
            {(stopError || (error && lines)) && <span className="ml-auto text-rose-300">{stopError ?? error}</span>}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
};
