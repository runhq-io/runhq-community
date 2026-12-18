import { useState } from 'react';
import { useToolEventsForNode } from './TraceOverlay';
import type { ToolEventRecord } from '../../stores/workflowStore';

interface Props {
  runId: string | null;
  nodeId: string | null;
}

/**
 * Live tool-call timeline for the selected node within the active workflow run.
 * Renders nothing when no run is active or the node hasn't fired any tools yet,
 * so the inspector sidebar stays compact for static editing.
 */
export function ToolEventsPanel({ runId, nodeId }: Props) {
  const events = useToolEventsForNode(runId, nodeId);
  if (events.length === 0) return null;

  return (
    <div className="border-t border-slate-700/70 px-5 py-4">
      <div className="mb-2 text-xs font-medium text-slate-300">
        Tool calls <span className="font-normal text-slate-500">· {events.length}</span>
      </div>
      <div className="flex flex-col gap-1">
        {events.map(ev => <ToolEventRow key={ev.id} ev={ev} />)}
      </div>
    </div>
  );
}

function ToolEventRow({ ev }: { ev: ToolEventRecord }) {
  const [open, setOpen] = useState(false);
  const inFlight = !ev.endedAt;
  const durationMs = ev.endedAt ? ev.endedAt - ev.startedAt : undefined;

  const statusColor = ev.failed
    ? 'text-rose-300'
    : inFlight
      ? 'text-amber-300'
      : 'text-emerald-300';

  const dot = ev.failed ? '✗' : inFlight ? '…' : '✓';

  return (
    <div className="flex flex-col">
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className="flex h-8 items-center gap-2 rounded-lg border border-slate-700 bg-slate-900/60 px-2.5 text-left font-mono text-xs text-slate-200 transition-colors hover:border-slate-500"
      >
        <span aria-hidden="true" className={statusColor}>{dot}</span>
        <span className="flex-1 truncate">{ev.toolName}</span>
        {durationMs !== undefined && (
          <span className="shrink-0 tabular-nums text-slate-400">{formatDuration(durationMs)}</span>
        )}
      </button>
      {open && (
        <div className="space-y-2 break-all py-2 pl-4 pr-2 font-mono text-xs text-slate-300">
          {ev.input !== undefined && (
            <div>
              <div className="mb-0.5 font-sans text-slate-400">Input</div>
              <pre className="whitespace-pre-wrap">{stringify(ev.input)}</pre>
            </div>
          )}
          {ev.output !== undefined && (
            <div>
              <div className="mb-0.5 font-sans text-slate-400">{ev.failed ? 'Error' : 'Output'}</div>
              <pre className="whitespace-pre-wrap">{stringify(ev.output)}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function stringify(v: unknown): string {
  if (typeof v === 'string') return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms / 1000)}s`;
}
