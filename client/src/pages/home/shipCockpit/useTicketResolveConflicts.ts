/**
 * useTicketResolveConflicts — dispatch the workspace's conflict-resolution
 * follow-up for a cockpit ticket's PR (the same
 * `POST .../pulls/:n/resolve-conflicts` behind the Git tab's "Resolve conflicts
 * in a job"): reopens the PR's coder job and drives it to rebase the branch and
 * resolve its conflicts with base.
 *
 * Mirrors useTicketFix: the owning server's session is minted lazily ON RUN, so
 * it works in both selected-project and All-projects mode, and every
 * non-dispatched outcome becomes actionable guidance rather than a silent
 * no-op (needsAgent, reopened-but-not-driven, a pre-route server build). On
 * dispatch `onDispatched` refetches the overview (and, where loaded, the live
 * enrichment) so the row follows the reopened job.
 */
import { useCallback, useState } from 'react';
import { GithubApiError } from '@/api/githubApi';
import type { ShipTicket } from '@/lib/shipOverview';
import { getWorkspaceConn } from '@/lib/serverSessions';
import { resolvePullConflicts } from '@/lib/workspaceShip';

export type TicketResolveConflictsPhase = 'idle' | 'busy' | 'started' | 'error';

export interface TicketResolveConflicts {
  /** Whether the action can run at all — the PR's head branch must be known. */
  available: boolean;
  phase: TicketResolveConflictsPhase;
  /** Set when phase === 'error'. */
  message: string | null;
  run: () => Promise<void>;
  /** Back to idle (clears any error) — wired to the error chip's dismiss. */
  reset: () => void;
}

export function useTicketResolveConflicts(
  ticket: ShipTicket,
  target: { serverId: string; projectId: string; branch: string | null; baseBranch?: string },
  onDispatched: () => void,
): TicketResolveConflicts {
  const [phase, setPhase] = useState<TicketResolveConflictsPhase>('idle');
  const [message, setMessage] = useState<string | null>(null);

  const { serverId, projectId, branch, baseBranch } = target;
  const prNumber = ticket.pr?.number;

  const run = useCallback(async () => {
    if (prNumber == null || !branch) return;
    setPhase('busy');
    setMessage(null);
    try {
      const conn = await getWorkspaceConn(serverId);
      const res = await resolvePullConflicts(conn, projectId, prNumber, branch, baseBranch);
      if (res && 'needsAgent' in res) {
        setPhase('error');
        setMessage('No job is linked to this PR — start a job on the ticket in its workspace first.');
        return;
      }
      if (!res || !res.dispatched) {
        setPhase('error');
        setMessage(
          res
            ? 'Reopened the ticket’s job, but its agent couldn’t be started automatically — resolve the conflicts on GitHub or in its workspace instead.'
            : 'Couldn’t start a conflict-resolution job.',
        );
        return;
      }
      setPhase('started');
      onDispatched();
    } catch (e) {
      setPhase('error');
      setMessage(
        // A 404 means the workspace is on an older server build that predates
        // the dispatch route — restarting it picks up the deploy.
        e instanceof GithubApiError && e.status === 404
          ? 'This ticket’s workspace server can’t start conflict-resolution jobs yet — restart the server to update it, or resolve the conflicts on GitHub.'
          : e instanceof Error
            ? e.message
            : 'Couldn’t start a conflict-resolution job.',
      );
    }
  }, [serverId, projectId, prNumber, branch, baseBranch, onDispatched]);

  const reset = useCallback(() => {
    setPhase('idle');
    setMessage(null);
  }, []);

  return { available: prNumber != null && !!branch, phase, message, run, reset };
}
