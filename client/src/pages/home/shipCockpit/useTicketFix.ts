/**
 * useTicketFix — dispatch the workspace's audit-fix for a cockpit ticket's PR
 * (the same `POST .../pulls/:n/audit/fix` behind the Git tab's "Fix issues"):
 * reopens the ticket's coder job with the failing audit's findings.
 *
 * Mirrors useTicketMerge: the owning server's session is minted lazily ON RUN,
 * so it works in both selected-project and All-projects mode. On dispatch the
 * workspace flips the audit to 'fixing' — `onDispatched` refetches the
 * overview (and, where loaded, the live enrichment) so the chip follows. A
 * `needsAgent` outcome becomes actionable guidance, not a silent no-op.
 */
import { useCallback, useState } from 'react';
import type { ShipTicket } from '@/lib/shipOverview';
import { getWorkspaceConn } from '@/lib/serverSessions';
import { fixAuditIssues } from '@/lib/workspaceShip';

export type TicketFixPhase = 'idle' | 'busy' | 'started' | 'error';

export interface TicketFix {
  phase: TicketFixPhase;
  /** Set when phase === 'error'. */
  message: string | null;
  run: () => Promise<void>;
}

export function useTicketFix(
  ticket: ShipTicket,
  serverId: string,
  projectId: string,
  onDispatched: () => void,
): TicketFix {
  const [phase, setPhase] = useState<TicketFixPhase>('idle');
  const [message, setMessage] = useState<string | null>(null);

  const prNumber = ticket.pr?.number;
  const run = useCallback(async () => {
    if (prNumber == null) return;
    setPhase('busy');
    setMessage(null);
    try {
      const conn = await getWorkspaceConn(serverId);
      const res = await fixAuditIssues(conn, projectId, prNumber);
      if (res && 'needsAgent' in res) {
        setPhase('error');
        setMessage('No job is linked to this PR — start a job on the ticket in its workspace first.');
        return;
      }
      setPhase('started');
      onDispatched();
    } catch (e) {
      setPhase('error');
      setMessage(e instanceof Error ? e.message : 'Fix failed to start');
    }
  }, [serverId, projectId, prNumber, onDispatched]);

  return { phase, message, run };
}
