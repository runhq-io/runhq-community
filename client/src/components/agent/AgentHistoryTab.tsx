import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AgentEntity } from '@runhq/server-protocol';
import { Loader, CheckCircle2, AlertCircle, XCircle, Square } from 'lucide-react';
import { useJobStore } from '@runhq/ui';

const PAST_JOBS_CAP = 100;

interface Props {
  agent: AgentEntity;
}

interface Job {
  id: string;
  agentId: string;
  name?: string | null;
  status: string;
  createdAt: number;
  startedAt?: number | null;
  completedAt?: number | null;
}

function relativeTime(ms: number): string {
  const diff = Date.now() - ms;
  const s = Math.floor(diff / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  return `${d}d ago`;
}

function durationLabel(start?: number | null, end?: number | null): string | null {
  if (!start || !end) return null;
  const ms = end - start;
  if (ms < 1000) return `${ms}ms`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

function StatusIcon({ status }: { status: string }) {
  switch (status) {
    case 'completed': return <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-300" />;
    case 'failed':    return <AlertCircle className="h-4 w-4 shrink-0 text-rose-300" />;
    case 'cancelled': return <XCircle className="h-4 w-4 shrink-0 text-slate-400" />;
    case 'needs_help':return <AlertCircle className="h-4 w-4 shrink-0 text-amber-300" />;
    case 'idle':      return <Square className="h-4 w-4 shrink-0 text-slate-500" />;
    default:          return <Loader className="h-4 w-4 shrink-0 animate-spin text-blue-300" />;
  }
}

function JobRow({ job, onClick }: { job: Job; onClick: () => void }) {
  const dur = durationLabel(job.startedAt, job.completedAt);
  return (
    <li>
      <button
        type="button"
        onClick={onClick}
        className="flex w-full items-center gap-3 px-5 py-3 text-left transition-colors hover:bg-slate-700/30"
      >
        <StatusIcon status={job.status} />
        <span className="min-w-0 flex-1 truncate text-sm text-slate-100">{job.name || job.id}</span>
        {dur && <span className="shrink-0 text-xs tabular-nums text-slate-400">{dur}</span>}
        <span className="w-16 shrink-0 text-right text-xs tabular-nums text-slate-400">{relativeTime(job.createdAt)}</span>
      </button>
    </li>
  );
}

export function AgentHistoryTab({ agent }: Props) {
  const { t } = useTranslation('agents');
  const [pastJobs, setPastJobs] = useState<Job[]>([]);
  const [loading, setLoading] = useState(true);
  const [truncated, setTruncated] = useState(false);

  const activeJobs = useJobStore(s =>
    Array.from(s.jobs.values())
      .filter(j => j.agentId === agent.id && j.status !== 'completed')
      .sort((a, b) => b.createdAt - a.createdAt)
  ) as unknown as Job[];

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    (async () => {
      try {
        const all = await (window as any).server.jobs.list({ agentId: agent.id });
        if (cancelled) return;
        const past = (all as Job[])
          .filter(j => j.status === 'completed' || j.status === 'failed' || j.status === 'cancelled')
          .sort((a, b) => b.createdAt - a.createdAt);
        setTruncated(past.length > PAST_JOBS_CAP);
        // TODO: cursor pagination once API supports `before=<createdAt>`
        setPastJobs(past.slice(0, PAST_JOBS_CAP));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [agent.id]);

  const select = (id: string) => useJobStore.getState().selectJob(id);

  const totalEmpty = !loading && activeJobs.length === 0 && pastJobs.length === 0;

  return (
    <div className="text-roomy h-full overflow-y-auto bg-slate-900">
      <div className="mx-auto max-w-4xl space-y-5 px-4 py-6 lg:px-6">
        {loading && activeJobs.length === 0 && pastJobs.length === 0 && (
          <p className="py-12 text-center text-sm text-slate-400" role="status">Loading…</p>
        )}

        {totalEmpty && (
          <p className="py-12 text-center text-sm text-slate-400">{t('historyEmptyState')}</p>
        )}

        {activeJobs.length > 0 && (
          <HistoryCard title={t('historyActiveSection')}>
            {activeJobs.map(j => <JobRow key={j.id} job={j} onClick={() => select(j.id)} />)}
          </HistoryCard>
        )}

        {(activeJobs.length > 0 || pastJobs.length > 0) && (
          <HistoryCard title={t('historyPastSection')}>
            {loading && pastJobs.length === 0 && (
              <li className="px-5 py-3 text-sm text-slate-400">Loading…</li>
            )}
            {!loading && pastJobs.length === 0 && activeJobs.length > 0 && (
              <li className="px-5 py-3 text-sm text-slate-400">{t('historyNoCompleted')}</li>
            )}
            {pastJobs.map(j => <JobRow key={j.id} job={j} onClick={() => select(j.id)} />)}
          </HistoryCard>
        )}

        {truncated && (
          <p className="text-center text-xs text-slate-400">
            {t('historyTruncated', { cap: PAST_JOBS_CAP })}
          </p>
        )}
      </div>
    </div>
  );
}

function HistoryCard({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-slate-700/70 bg-slate-800/50">
      <h3 className="border-b border-slate-700/70 px-5 py-3.5 text-[15px] font-semibold text-slate-100">{title}</h3>
      <ul className="divide-y divide-slate-700/60">{children}</ul>
    </section>
  );
}
