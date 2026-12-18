import { useEffect } from 'react';
import { useWorkflowStore } from '@/stores/workflowStore';

export interface RunDrawerProps {
  jobId: string;
  activeRunId?: string | null;
  onSelectRun?: (runId: string | null) => void;
}

export function RunDrawer({ jobId, activeRunId, onSelectRun }: RunDrawerProps) {
  const fetchRuns = useWorkflowStore(s => s.fetchRuns);
  const runs = useWorkflowStore(s =>
    Array.from(s.runs.values())
      .filter(r => r.jobId === jobId)
      .sort((a, b) => b.startedAt - a.startedAt),
  );

  useEffect(() => { fetchRuns(jobId); }, [jobId, fetchRuns]);

  return (
    <div className="flex items-center gap-2 overflow-x-auto border-t border-slate-700/70 bg-slate-900 px-4 py-2.5">
      <span className="mr-1 shrink-0 text-xs font-medium text-slate-400">Recent runs</span>
      {runs.length === 0 ? (
        <span className="text-xs text-slate-400">No runs yet</span>
      ) : (
        runs.map(r => {
          const isActive = r.id === activeRunId;
          return (
            <span
              key={r.id}
              role="button"
              tabIndex={0}
              onClick={() => onSelectRun?.(isActive ? null : r.id)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') onSelectRun?.(isActive ? null : r.id); }}
              className={`cursor-pointer select-none whitespace-nowrap rounded-full px-2.5 py-0.5 font-mono text-xs ${
                r.status === 'completed' ? 'bg-emerald-400/15 text-emerald-300' :
                r.status === 'failed' ? 'bg-rose-400/15 text-rose-300' :
                r.status === 'running' || r.status === 'queued' ? 'bg-amber-400/15 text-amber-300' :
                'bg-slate-700/60 text-slate-300'
              } ${isActive ? 'ring-1 ring-blue-300' : ''}`}
              title={r.error?.message ?? ''}
            >
              {r.id.slice(-6)} · {r.status}
            </span>
          );
        })
      )}
    </div>
  );
}
