import React, { useEffect, useState } from 'react';
import { Bot, Loader2, Sparkles, User } from 'lucide-react';
import type { DeployEnvironment, DeployEnvironmentChange, DeployEnvironmentField } from '@runhq/server-protocol';
import { formatRelativeTime, serverBridge, useJobStore } from '@runhq/ui';

/**
 * An environment's change history in Settings › Deploy: every save that moved
 * one of its fields — here, by the assistant, or by a job's coder for the
 * person who started it (`runhq deploy env update`) — newest first, each field
 * before and after. Read from the server's change log
 * (DeployEnvironmentChangeLog); refetched whenever the stored environment
 * changes, so a change made elsewhere shows up without a reload.
 */

const FIELD_LABEL: Record<DeployEnvironmentField, string> = {
  name: 'Name',
  branch: 'Branch',
  url: 'URL',
  color: 'Color',
  testCommand: 'Test command',
  command: 'Deploy command',
  onDeploySuccess: 'After a deploy',
};

const SUCCESS_LABEL: Record<string, string> = {
  none: 'Do nothing',
  promote: 'Promote tasks',
  promote_and_close: 'Promote tasks & close finished jobs',
};

const KIND_LABEL: Record<DeployEnvironmentChange['kind'], string> = { added: 'Added', changed: 'Changed', removed: 'Removed' };

function shown(field: DeployEnvironmentField, value: string | null): string {
  if (value === null) return field === 'branch' ? 'base branch' : 'none';
  return field === 'onDeploySuccess' ? SUCCESS_LABEL[value] ?? value : value;
}

/** Who made it: the person, and how. */
function Who({ change }: { change: DeployEnvironmentChange }) {
  const jobName = useJobStore((s) => (change.jobId ? s.jobs.get(change.jobId)?.name : null));
  const person = change.userName ?? (change.userId ? 'A former member' : 'Someone');
  if (change.source === 'job') {
    return (
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Bot className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden />
        <span className="truncate">
          {jobName ? <>Job “{jobName}”</> : 'A job'} for {person}
        </span>
      </span>
    );
  }
  if (change.source === 'assistant') {
    return (
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Sparkles className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden />
        <span className="truncate">Assistant for {person}</span>
      </span>
    );
  }
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <User className="h-3.5 w-3.5 shrink-0 text-slate-400" aria-hidden />
      <span className="truncate">{person}</span>
    </span>
  );
}

export const DeployEnvironmentHistory: React.FC<{
  projectId: string;
  environmentId: string;
  /** The environment as stored (not the unsaved draft): its changes are refetched when it changes. */
  stored: DeployEnvironment | null;
}> = ({ projectId, environmentId, stored }) => {
  const [changes, setChanges] = useState<DeployEnvironmentChange[] | null>(null);
  const [failed, setFailed] = useState(false);
  const storedKey = stored ? JSON.stringify(stored) : '';

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    const read = serverBridge()?.deploy?.environmentChanges;
    if (!read) { setFailed(true); return; }
    void read(projectId, environmentId).then((list) => {
      if (cancelled) return;
      if (list === null) setFailed(true);
      else setChanges(list);
    });
    return () => { cancelled = true; };
  }, [projectId, environmentId, storedKey]);

  if (failed) return <p className="text-xs text-slate-400">Couldn’t load this environment’s history.</p>;
  if (changes === null) {
    return (
      <p className="flex items-center gap-2 text-xs text-slate-400">
        <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden /> Loading…
      </p>
    );
  }
  if (changes.length === 0) return <p className="text-xs text-slate-400">No changes recorded yet.</p>;

  return (
    <ol className="w-full space-y-3" data-testid="deploy-env-history">
      {changes.map((change) => (
        <li key={change.id} className="space-y-1.5 text-xs" data-testid="deploy-env-change">
          <div className="flex items-center gap-2 text-slate-300">
            <span className="font-medium">{KIND_LABEL[change.kind]}</span>
            <span className="text-slate-500">·</span>
            <Who change={change} />
            <span className="text-slate-500">·</span>
            <time className="shrink-0 text-slate-400" dateTime={new Date(change.at).toISOString()} title={new Date(change.at).toLocaleString()}>
              {formatRelativeTime(change.at)}
            </time>
          </div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 pl-5">
            {change.changes.map((f) => (
              <React.Fragment key={f.field}>
                <dt className="text-slate-400">{FIELD_LABEL[f.field] ?? f.field}</dt>
                <dd className="min-w-0 space-y-0.5 font-mono">
                  {change.kind !== 'added' && (
                    <div className="whitespace-pre-wrap break-words text-rose-300/90 line-through decoration-rose-400/50">{shown(f.field, f.before)}</div>
                  )}
                  {change.kind !== 'removed' && (
                    <div className="whitespace-pre-wrap break-words text-emerald-300">{shown(f.field, f.after)}</div>
                  )}
                </dd>
              </React.Fragment>
            ))}
          </dl>
        </li>
      ))}
    </ol>
  );
};
