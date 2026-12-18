/**
 * useTicketClose — take a cockpit ticket out of the working set, in either of
 * the two flavors the board distinguishes:
 *
 *  - 'reject' — cancel + rejection stamp (fires the BE's voter-refund
 *    economics; a moderation verdict on the ticket).
 *  - 'cancel' — plain withdrawal (status → cancelled, no stamp, no
 *    economics; the author quietly pulling it).
 *
 * Mirrors useTicketMerge: the owning server's session is minted lazily ON RUN
 * (works in both selected-project and All-projects mode, no page-load
 * stampede). On success the row flips to a local closed state and `onClosed`
 * refetches the overview, which drops the row once the task is cancelled.
 * Needs no PR — any ticket can be closed.
 */
import { useCallback, useState } from 'react';
import type { ShipTicket } from '@/lib/shipOverview';
import { getWorkspaceConn } from '@/lib/serverSessions';
import { cancelTodo, rejectTodo } from '@/lib/workspaceShip';

export type TicketCloseMode = 'reject' | 'cancel';

export interface TicketClose {
  busy: boolean;
  /** Set once a close succeeded — which flavor it was. */
  closed: TicketCloseMode | null;
  error: string | null;
  run: (mode: TicketCloseMode) => Promise<void>;
}

export function useTicketClose(ticket: ShipTicket, serverId: string, onClosed: () => void): TicketClose {
  const [busy, setBusy] = useState(false);
  const [closed, setClosed] = useState<TicketCloseMode | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = useCallback(
    async (mode: TicketCloseMode) => {
      setBusy(true);
      setError(null);
      try {
        const conn = await getWorkspaceConn(serverId);
        await (mode === 'reject' ? rejectTodo(conn, ticket.id) : cancelTodo(conn, ticket.id));
        setClosed(mode);
        onClosed();
      } catch (e) {
        setError(e instanceof Error ? e.message : mode === 'reject' ? 'Reject failed' : 'Cancel failed');
      } finally {
        setBusy(false);
      }
    },
    [serverId, ticket.id, onClosed],
  );

  return { busy, closed, error, run };
}
