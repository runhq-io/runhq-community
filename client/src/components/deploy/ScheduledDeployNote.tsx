import React, { useEffect, useState } from 'react';
import { Clock, Loader } from 'lucide-react';
import { scheduledDeployCountdown, scheduledDeployDueLabel, serverBridge, useProjectStore } from '@runhq/ui';
import type { Project } from '@runhq/server-protocol';
import { LinkButton } from '../settings/settingsForm';

/**
 * The deploy merges have scheduled — when it runs, what it carries, and the
 * one thing to do about it (Cancel). Shown on the Deploy tab and under the
 * "Deploy after merging" switch. Renders nothing when nothing is scheduled.
 *
 * "Deploy now" is not offered: pressing Deploy for the environment IS that,
 * and it drops the scheduled deploy, since the run carries everything it was
 * going to.
 */
export const ScheduledDeployNote: React.FC<{ project: Project; canCancel: boolean; className?: string }> = ({ project, canCancel, className }) => {
  const scheduled = project.scheduledDeploy;
  const [now, setNow] = useState(() => Date.now());
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!scheduled) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [scheduled]);

  if (!scheduled) return null;
  const env = project.deployConfig?.environments.find((e) => e.id === scheduled.environmentId);
  const envName = env?.name ?? 'the environment';
  const merges = `${scheduled.landings} merge${scheduled.landings === 1 ? '' : 's'}`;

  const cancel = async () => {
    setCancelling(true);
    setError(null);
    try {
      const api = serverBridge()?.deploy;
      if (!api?.cancelScheduled) throw new Error('Not connected to the workspace');
      useProjectStore.getState().applyProject(await api.cancelScheduled(project.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not cancel the scheduled deploy');
    } finally {
      setCancelling(false);
    }
  };

  return (
    <div
      className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-300 ${className ?? ''}`}
      data-testid="scheduled-deploy"
      title={scheduled.branches.length ? `Carries: ${scheduled.branches.join(', ')}` : undefined}
    >
      <Clock className="h-3.5 w-3.5 shrink-0 text-blue-300" aria-hidden />
      <span className="min-w-0">
        {scheduled.testFix ? (
          // A merged test fix: due at once, so no countdown — just what it is.
          <>
            Redeploys <span className="font-semibold text-slate-100">{envName}</span> after the fix
            {scheduled.waitingForRun ? ' when the deploy running now ends' : ' now'}
          </>
        ) : scheduled.waitingForRun ? (
          <>Deploys <span className="font-semibold text-slate-100">{envName}</span> when the deploy running now ends</>
        ) : (
          <>
            Deploys <span className="font-semibold text-slate-100">{envName}</span> at {scheduledDeployDueLabel(scheduled.dueAt, now)}{' '}
            <span className="text-slate-400">({scheduledDeployCountdown(scheduled.dueAt, now)})</span>
          </>
        )}
        <span className="text-slate-400"> · {merges} waiting</span>
      </span>
      {canCancel && (
        <LinkButton onClick={() => void cancel()} disabled={cancelling} className="!h-6">
          {cancelling ? <Loader className="h-3 w-3 animate-spin" aria-hidden /> : null}
          Cancel
        </LinkButton>
      )}
      {error && <span className="basis-full text-rose-300" role="alert">{error}</span>}
    </div>
  );
};
