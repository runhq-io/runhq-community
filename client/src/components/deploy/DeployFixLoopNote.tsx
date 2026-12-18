import React, { useState } from 'react';
import { Loader, Repeat } from 'lucide-react';
import { deployFixLoopStatus, type DeployFixLoop, type Project } from '@runhq/server-protocol';
import { serverBridge, useProjectStore } from '@runhq/ui';
import { LinkButton } from '../settings/settingsForm';

type LoopAction = 'pause' | 'resume' | 'remove';

/**
 * "Deploy until it works" while it runs (Pause, Stop), while paused (Resume,
 * Stop) or after it stopped (Dismiss). Without this, deploys would start by
 * themselves with nothing saying why. Renders nothing when no job is under it.
 *
 * `todoId` narrows it to one job's loop (the job's own page); without it, every
 * loop of the project (the Deploy tab).
 */
export const DeployFixLoopNote: React.FC<{ project: Project; canStop: boolean; todoId?: string | null; className?: string }> = ({ project, canStop, todoId, className }) => {
  const [busy, setBusy] = useState<{ environmentId: string; action: LoopAction } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loops = (project.deployFixLoops ?? []).filter((l) => todoId === undefined || l.todoId === todoId);
  if (!loops.length) return null;

  const act = async (loop: DeployFixLoop, action: LoopAction) => {
    setBusy({ environmentId: loop.environmentId, action });
    setError(null);
    try {
      const api = serverBridge()?.deploy;
      if (!api) throw new Error('Not connected to server');
      const updated = action === 'remove'
        ? await api.removeFixLoop(project.id, loop.environmentId)
        : await api.pauseFixLoop(project.id, loop.environmentId, action === 'pause');
      useProjectStore.getState().applyProject(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : `Could not ${action === 'remove' ? 'stop' : action} it`);
    } finally {
      setBusy(null);
    }
  };

  const button = (loop: DeployFixLoop, action: LoopAction, label: string) => (
    <LinkButton onClick={() => void act(loop, action)} disabled={busy !== null} className="!h-6" data-testid={`deploy-fix-loop-${action}`}>
      {busy?.environmentId === loop.environmentId && busy.action === action ? <Loader className="h-3 w-3 animate-spin" aria-hidden /> : null}
      {label}
    </LinkButton>
  );

  return (
    <div className={`space-y-1 ${className ?? ''}`} data-testid="deploy-fix-loop">
      {loops.map((loop) => {
        const name = project.deployConfig?.environments.find((e) => e.id === loop.environmentId)?.name ?? 'the environment';
        const tone = loop.stoppedAt ? 'text-rose-300' : loop.pausedAt ? 'text-amber-300' : 'text-blue-300';
        return (
          <div key={loop.environmentId} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-300">
            <Repeat className={`h-3.5 w-3.5 shrink-0 ${tone}`} aria-hidden />
            <span className="min-w-0">{deployFixLoopStatus(loop, name)}</span>
            {canStop && !loop.stoppedAt && (loop.pausedAt ? button(loop, 'resume', 'Resume') : button(loop, 'pause', 'Pause'))}
            {canStop && button(loop, 'remove', loop.stoppedAt ? 'Dismiss' : 'Stop')}
          </div>
        );
      })}
      {error && <p role="alert" className="text-xs text-rose-300">{error}</p>}
    </div>
  );
};
