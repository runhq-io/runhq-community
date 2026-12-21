/**
 * sortBySavedServerOrder — the member's own order of their servers.
 *
 * The order is the one they dragged the desktop's server rail into: each
 * membership's `sortOrder`, stored by `PUT /api/servers/order` and listed back
 * by `GET /api/servers`. The rail and the app's server drawer both list
 * servers through this, so a server sits in the same place on every device.
 *
 * A server with no saved place (joined since the last drag, or never dragged)
 * goes after the placed ones, keeping the order it came in.
 */
export interface OrderableServer {
  id: string;
  sortOrder?: number | null;
}

export function sortBySavedServerOrder<T extends OrderableServer>(servers: readonly T[]): T[] {
  const place = (s: T) => s.sortOrder ?? Number.POSITIVE_INFINITY;
  // Array.prototype.sort is stable: unplaced servers keep their arrival order.
  return [...servers].sort((a, b) => {
    const pa = place(a);
    const pb = place(b);
    return pa === pb ? 0 : pa < pb ? -1 : 1;
  });
}
